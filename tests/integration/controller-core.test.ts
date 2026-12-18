/**
 * AO-007 Wave 2: Controller コア・状態機械・失敗分類・SQLite 永続化の統合テスト
 *
 * - RG-HIGH-4a: 終端の予約・意図は `not-started` 照合や再起動復旧でも再オープンしない
 * - RG-HIGH-4b: 未解決の attempt / 意図があるタスクへ、別の冪等キーで並行起動できない（Controller と SQLite の両方）
 * - 起動途中のクラッシュ（INTENT_RECORDED）・応答喪失（UNKNOWN_OUTCOME）からの再起動復旧で二重起動しない
 * - 保守的な失敗分類（MED-3）と、永続化された累積リトライ上限
 * - Dry run は AgentRunner を呼ばずに Mode A–E を判定して決定ログを残す
 * - 空白を含むパスでのファイル DB 永続化
 *
 * 実 LLM・プロバイダー認証は使わない（モックの AgentRunner のみ）。
 * 実行: node --test tests/integration/controller-core.test.ts
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadPolicyConfig } from '../../src/core/config/loader.ts';
import type {
  AgentLaunchRequest,
  AgentLaunchResult,
  AgentLookupResult,
  AgentRunner,
} from '../../src/core/contracts/ports.ts';
import {
  AttemptStatusSchema,
  DecisionRecordSchema,
  ReservationStatusSchema,
  RunStatusSchema,
  TaskStatusSchema,
} from '../../src/core/contracts/schemas.ts';
import type {
  DispatchIntentStatus,
  ExecutionEnvironment,
  FailureKind,
  PolicyConfig,
  ReservationStatus,
  RiskLevel,
  RouteKey,
  TaskAnalysis,
  TaskPacket,
} from '../../src/core/contracts/schemas.ts';
import { ControllerCore, InvalidTaskPacketError } from '../../src/core/controller.ts';
import type { DispatchResult, DispatchTaskAttemptInput } from '../../src/core/controller.ts';
import { level5 } from '../../src/core/mode-planner/planner.ts';
import type { PlanMetrics } from '../../src/core/mode-planner/planner.ts';
import { canonicalRouteId, classifyFailure, evaluateRetryBudget } from '../../src/core/recovery/failure-classifier.ts';
import { hashIdempotencyKey } from '../../src/core/redaction/redact.ts';
import {
  InvalidStateTransitionError,
  TaskConcurrencyConflictError,
  assertDispatchIntentTransition,
  assertReservationTransition,
  assertRunTransition,
  canTransitionAttempt,
  canTransitionDispatchIntent,
  canTransitionReservation,
  canTransitionRun,
  canTransitionTask,
  isTerminalAttemptStatus,
  isTerminalDispatchIntentStatus,
  isTerminalReservationStatus,
  isTerminalRunStatus,
  isTerminalTaskStatus,
  isUnresolvedDispatchIntentStatus,
} from '../../src/core/state-machine/state-machine.ts';
import { SqliteStorage, StorageValidationError } from '../../src/storage/index.ts';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const policy: PolicyConfig = loadPolicyConfig(join(repoRoot, 'config', 'policies.yaml'));
const NOW = '2026-12-18T00:00:00.000Z';

const tempDirs: string[] = [];
function tempDbPath(name: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'mochiya ao007 db '));
  tempDirs.push(dir);
  return join(dir, `${name} state.sqlite`);
}
after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// モック AgentRunner
// ---------------------------------------------------------------------------

type LaunchBehavior = 'ok' | 'throw' | 'hang';

class MockRunner implements AgentRunner {
  readonly launches: AgentLaunchRequest[] = [];
  readonly lookups: string[] = [];
  readonly lookupResults = new Map<string, AgentLookupResult>();
  behavior: LaunchBehavior = 'ok';

  launch(request: AgentLaunchRequest): Promise<AgentLaunchResult> {
    this.launches.push(request);
    if (this.behavior === 'hang') return new Promise<AgentLaunchResult>(() => {});
    if (this.behavior === 'throw') return Promise.reject(new Error('socket hang up while launching'));
    return Promise.resolve({ externalRunId: `ext-${this.launches.length}`, observedRoute: request.route, startedAt: NOW });
  }

  lookup(idempotencyKeyHash: string): Promise<AgentLookupResult> {
    this.lookups.push(idempotencyKeyHash);
    return Promise.resolve(
      this.lookupResults.get(idempotencyKeyHash) ?? { found: false, externalRunId: null, state: 'unknown', observedRoute: null },
    );
  }

  cancel(): Promise<void> {
    return Promise.resolve();
  }
}

// ---------------------------------------------------------------------------
// フィクスチャ
// ---------------------------------------------------------------------------

const ROUTE_A: RouteKey = { providerInstanceId: 'provider-a', modelId: 'model-a', reasoningEffort: 'high' };

function packet(taskId: string): TaskPacket {
  return {
    schemaVersion: 1,
    taskId,
    objective: 'sample objective',
    baseCommit: 'abc1234',
    allowedPaths: ['src/a'],
    readOnlyPaths: [],
    excludedPaths: [],
    constraints: [],
    acceptanceCriteria: ['tests pass'],
    requiredChecks: [],
    dependencies: [],
    permissions: { delegate: false, deploy: false, push: false },
    handoff: { decisions: [], changedFiles: [], testResults: [], unresolved: [] },
  };
}

interface Harness {
  storage: SqliteStorage;
  runner: MockRunner;
  controller: ControllerCore;
  runId: string;
  taskId: string;
}

/** ディスパッチ可能な状態（PLANNED）の Run と PENDING の Task を用意する。 */
function harness(dbPath = ':memory:', runner = new MockRunner()): Harness {
  const storage = new SqliteStorage({ dbPath });
  const controller = new ControllerCore({ storage, policy, runner, now: () => new Date(NOW) });
  const run = controller.createRun({ modifier: 'default' });
  controller.transitionRun(run.runId, 'ANALYZED');
  controller.transitionRun(run.runId, 'PLANNED');
  const task = controller.createTask({ runId: run.runId, objective: 'implement feature' });
  return { storage, runner, controller, runId: run.runId, taskId: task.taskId };
}

/** 外部実行の終了を確認済みとして失敗を記録する。 */
const CONFIRMED = { externalTerminationConfirmed: true } as const;

function reopen(dbPath: string, runner = new MockRunner()): { storage: SqliteStorage; runner: MockRunner; controller: ControllerCore } {
  const storage = new SqliteStorage({ dbPath });
  return { storage, runner, controller: new ControllerCore({ storage, policy, runner, now: () => new Date(NOW) }) };
}

function dispatch(h: Pick<Harness, 'controller' | 'runId' | 'taskId'>, key: string, route: RouteKey = ROUTE_A, internalRetryCount = 0) {
  return h.controller.dispatchTaskAttempt({
    runId: h.runId,
    taskId: h.taskId,
    idempotencyKey: key,
    route,
    packet: packet(h.taskId),
    internalRetryCount,
  });
}

function launched(result: DispatchResult): Extract<DispatchResult, { launched: true }> {
  assert.equal(result.launched, true, JSON.stringify(result));
  if (!result.launched) throw new Error('not launched');
  return result;
}

// ---------------------------------------------------------------------------
// 状態機械
// ---------------------------------------------------------------------------

describe('状態機械: Run の単調遷移', () => {
  it('正常系の前進遷移を許可し、後退・飛び越しを拒否する', () => {
    const path = ['RECEIVED', 'ANALYZED', 'PLANNED', 'RESERVED', 'RUNNING', 'VERIFYING', 'SUCCEEDED'] as const;
    for (let i = 1; i < path.length; i += 1) {
      const from = path[i - 1];
      const to = path[i];
      if (from === undefined || to === undefined) throw new Error('fixture');
      assert.equal(canTransitionRun(from, to), true, `${from} -> ${to}`);
      assert.equal(canTransitionRun(to, from), false, `${to} -> ${from}`);
    }
    assert.equal(canTransitionRun('RECEIVED', 'RUNNING'), false);
    assert.equal(canTransitionRun('PAUSED', 'RUNNING'), false, 'PAUSED からは REPLAN を経由する');
    assert.equal(canTransitionRun('PAUSED', 'REPLAN'), true);
  });

  it('終端（SUCCEEDED / CANCELLED / FAILED）からはどこへも遷移しない', () => {
    for (const from of RunStatusSchema.options.filter(isTerminalRunStatus)) {
      for (const to of RunStatusSchema.options) {
        assert.equal(canTransitionRun(from, to), false, `${from} -> ${to}`);
        assert.throws(() => assertRunTransition(from, to), InvalidStateTransitionError);
      }
    }
  });

  it('Controller 経由の遷移を永続化し、終端後の遷移は SQLite でも拒否される', () => {
    const h = harness();
    for (const s of ['RESERVED', 'RUNNING', 'VERIFYING', 'SUCCEEDED'] as const) {
      assert.equal(h.controller.transitionRun(h.runId, s).status, s);
    }
    assert.throws(() => h.controller.transitionRun(h.runId, 'REPLAN'), InvalidStateTransitionError);
    assert.throws(() => h.storage.runs.updateStatus(h.runId, 'RUNNING', NOW), InvalidStateTransitionError);
    h.storage.close();
  });
});

describe('RG-HIGH-4a: 終端の予約・意図は再オープンしない', () => {
  const TERMINAL_RESERVATIONS: ReservationStatus[] = ['settled', 'released'];
  const TERMINAL_INTENTS: DispatchIntentStatus[] = ['RECONCILED_COMPLETED', 'RECONCILED_FAILED', 'CANCELLED'];

  it('予約の遷移表: held → claimed → active → settled と解放のみ', () => {
    assert.equal(canTransitionReservation(null, 'held'), true);
    assert.equal(canTransitionReservation(null, 'claimed'), false);
    assert.equal(canTransitionReservation('held', 'claimed'), true);
    assert.equal(canTransitionReservation('claimed', 'unknown_outcome'), true);
    assert.equal(canTransitionReservation('unknown_outcome', 'active'), true);
    assert.equal(canTransitionReservation('active', 'settled'), true);
    assert.equal(canTransitionReservation('active', 'released'), false);
  });

  it('settled / released からはいかなる状態（not-started 照合の held を含む）へも遷移しない', () => {
    for (const from of TERMINAL_RESERVATIONS) {
      assert.equal(isTerminalReservationStatus(from), true);
      for (const to of ReservationStatusSchema.options) {
        assert.equal(canTransitionReservation(from, to), false, `${from} -> ${to}`);
        assert.throws(() => assertReservationTransition(from, to), InvalidStateTransitionError);
      }
    }
  });

  it('終端の意図からはいかなる状態へも遷移しない', () => {
    const all: DispatchIntentStatus[] = [
      'INTENT_RECORDED',
      'DISPATCHED',
      'UNKNOWN_OUTCOME',
      'RECONCILED_COMPLETED',
      'RECONCILED_FAILED',
      'CANCELLED',
    ];
    for (const from of TERMINAL_INTENTS) {
      assert.equal(isTerminalDispatchIntentStatus(from), true);
      assert.equal(isUnresolvedDispatchIntentStatus(from), false);
      for (const to of all) {
        assert.equal(canTransitionDispatchIntent(from, to), false, `${from} -> ${to}`);
        assert.throws(() => assertDispatchIntentTransition(from, to), InvalidStateTransitionError);
      }
    }
  });

  for (const terminal of TERMINAL_RESERVATIONS) {
    it(`Controller: ${terminal} の予約は not-started 照合（held へ戻す）でも再開しない（SQLite トリガーでも拒否）`, async () => {
      const dbPath = tempDbPath(`reservation ${terminal}`);
      const h = harness(dbPath);
      const { attempt } = launched(await dispatch(h, `res-${terminal}`));
      h.controller.transitionReservation(attempt.attemptId, 'held');
      if (terminal === 'settled') {
        h.controller.transitionReservation(attempt.attemptId, 'claimed');
        h.controller.transitionReservation(attempt.attemptId, 'active');
        h.controller.transitionReservation(attempt.attemptId, 'settled');
      } else {
        h.controller.transitionReservation(attempt.attemptId, 'released');
      }
      for (const to of ReservationStatusSchema.options) {
        assert.throws(() => h.controller.transitionReservation(attempt.attemptId, to), InvalidStateTransitionError, `${terminal} -> ${to}`);
        // リポジトリは同値の書込みだけを無変化として許し、異なる値への変更は拒否する
        if (to !== terminal) assert.throws(() => h.storage.attempts.update(attempt.attemptId, { reservationStatus: to }), InvalidStateTransitionError);
      }
      h.storage.close();

      // リポジトリを迂回した直接 UPDATE もトリガーが拒否する
      const raw = new DatabaseSync(dbPath);
      assert.throws(
        () => raw.prepare("UPDATE attempts SET reservation_status = 'held' WHERE attempt_id = ?").run(attempt.attemptId),
        /terminal reservation cannot be reopened/,
      );
      raw.close();

      // 再起動後も終端のまま
      const r = reopen(dbPath);
      assert.equal(r.storage.attempts.get(attempt.attemptId)?.reservationStatus, terminal);
      assert.throws(() => r.controller.transitionReservation(attempt.attemptId, 'held'), InvalidStateTransitionError);
      r.storage.close();
    });
  }

  for (const [observed, terminal] of [
    ['completed', 'RECONCILED_COMPLETED'],
    ['failed', 'RECONCILED_FAILED'],
    ['cancelled', 'CANCELLED'],
  ] as const) {
    it(`Controller: ${terminal} の意図は reconcile・not-started・再起動復旧で再オープンしない`, async () => {
      const dbPath = tempDbPath(`intent ${terminal}`);
      const h = harness(dbPath);
      launched(await dispatch(h, `intent-${terminal}`));
      assert.equal(h.controller.reconcileIntent(`intent-${terminal}`, { state: observed }).status, terminal);

      for (const state of ['running', 'completed', 'failed', 'cancelled', 'unknown'] as const) {
        assert.throws(() => h.controller.reconcileIntent(`intent-${terminal}`, { state }), InvalidStateTransitionError, state);
      }
      // not-started（外部に見つからない）照合でも再オープンしない
      assert.throws(
        () => h.controller.reconcileIntent(`intent-${terminal}`, { state: 'unknown', found: false }),
        InvalidStateTransitionError,
      );
      const intent = h.storage.dispatchIntents.getByIdempotencyKeyHash(hashIdempotencyKey(`intent-${terminal}`));
      assert.ok(intent);
      assert.throws(() => h.storage.dispatchIntents.updateStatus(intent.intentId, 'DISPATCHED', NOW), InvalidStateTransitionError);
      h.storage.close();

      const raw = new DatabaseSync(dbPath);
      assert.throws(
        () => raw.prepare("UPDATE dispatch_intents SET status = 'INTENT_RECORDED' WHERE intent_id = ?").run(intent.intentId),
        /terminal dispatch intent cannot be reopened/,
      );
      raw.close();

      const runner = new MockRunner();
      runner.lookupResults.set(intent.idempotencyKeyHash, { found: true, externalRunId: 'ext-x', state: 'running', observedRoute: null });
      const r = reopen(dbPath, runner);
      const report = await r.controller.recoverOnRestart();
      assert.equal(report.inspected, 0, '終端の意図は復旧対象にならない');
      assert.equal(r.storage.dispatchIntents.getByIdempotencyKeyHash(intent.idempotencyKeyHash)?.status, terminal);
      assert.equal(runner.launches.length, 0);
      r.storage.close();
    });
  }
});

// ---------------------------------------------------------------------------
// RG-HIGH-4b
// ---------------------------------------------------------------------------

describe('RG-HIGH-4b: 未解決の attempt があるタスクへ別キーで並行起動できない', () => {
  const cases: { state: DispatchIntentStatus; behavior: LaunchBehavior }[] = [
    { state: 'INTENT_RECORDED', behavior: 'hang' },
    { state: 'DISPATCHED', behavior: 'ok' },
    { state: 'UNKNOWN_OUTCOME', behavior: 'throw' },
  ];

  for (const { state, behavior } of cases) {
    it(`attempt 1 が ${state} の間、attempt 2（別の冪等キー）は Controller が拒否する`, async () => {
      const h = harness();
      h.runner.behavior = behavior;
      const first = dispatch(h, 'key-attempt-1');
      if (behavior !== 'hang') await first;
      assert.equal(h.storage.dispatchIntents.getByIdempotencyKeyHash(hashIdempotencyKey('key-attempt-1'))?.status, state);

      h.runner.behavior = 'ok';
      const second = await dispatch(h, 'key-attempt-2-different');
      assert.equal(second.launched, false);
      if (second.launched) throw new Error('unexpected');
      assert.equal(second.reason, 'TASK_HAS_UNRESOLVED_ATTEMPT');
      assert.equal(h.runner.launches.length, 1, '2 回目の launch は呼ばれない');
      assert.equal(h.storage.dispatchIntents.getByIdempotencyKeyHash(hashIdempotencyKey('key-attempt-2-different')), null);
      assert.equal(h.storage.attempts.listByTask(h.taskId).length, 1);
      h.storage.close();
    });
  }

  it('同じ冪等キーの再送は既存の意図を返し、盲目的に再起動しない', async () => {
    const h = harness();
    h.runner.behavior = 'throw';
    await dispatch(h, 'same-key');
    h.runner.behavior = 'ok';
    const again = await dispatch(h, 'same-key');
    assert.equal(again.launched, false);
    if (again.launched) throw new Error('unexpected');
    assert.equal(again.reason, 'IDEMPOTENCY_KEY_EXISTS');
    assert.equal(again.intent?.status, 'UNKNOWN_OUTCOME');
    assert.equal(h.runner.launches.length, 1);
    h.storage.close();
  });

  for (const state of ['INTENT_RECORDED', 'DISPATCHED', 'UNKNOWN_OUTCOME'] as const) {
    it(`SQLite 自身が拒否する: 未解決意図（${state}）がある task_id への別ハッシュの意図・未終了 attempt`, () => {
      const dbPath = tempDbPath(`constraint ${state}`);
      const h = harness(dbPath);
      const base = {
        runId: h.runId,
        taskId: h.taskId,
        routeId: 'route-a',
        status: 'PLANNED' as const,
        reservationStatus: null,
        failureKind: null,
        startedAt: null,
        endedAt: null,
      };
      h.storage.attempts.insert({ ...base, attemptId: 'attempt-1', ordinal: 1 });
      h.storage.dispatchIntents.insert({
        intentId: 'intent-1',
        idempotencyKeyHash: hashIdempotencyKey('constraint-key-1'),
        runId: h.runId,
        taskId: h.taskId,
        attemptId: 'attempt-1',
        routeId: 'route-a',
        status: state,
        externalRunId: null,
        createdAt: NOW,
        updatedAt: NOW,
      });
      // リポジトリ経由: 型付きの競合エラーに変換される
      assert.throws(() => h.storage.attempts.insert({ ...base, attemptId: 'attempt-2', ordinal: 2 }), { name: 'TaskConcurrencyConflictError' });
      h.storage.close();

      // リポジトリ・Controller を迂回した生 SQL でも部分 UNIQUE インデックスが拒否する
      const raw = new DatabaseSync(dbPath);
      assert.throws(
        () =>
          raw
            .prepare(
              `INSERT INTO dispatch_intents (intent_id, idempotency_key_hash, run_id, task_id, attempt_id, route_id, status,
                                             external_run_id, created_at, updated_at)
               VALUES ('intent-2', ?, ?, ?, 'attempt-1', 'route-a', 'INTENT_RECORDED', NULL, ?, ?)`,
            )
            .run(hashIdempotencyKey('constraint-key-2-different'), h.runId, h.taskId, NOW, NOW),
        /UNIQUE constraint failed: dispatch_intents\.task_id/,
      );
      assert.throws(
        () =>
          raw
            .prepare(
              `INSERT INTO attempts (attempt_id, run_id, task_id, ordinal, route_id, status, internal_retry_count)
               VALUES ('attempt-raw', ?, ?, 9, 'route-a', 'PLANNED', 0)`,
            )
            .run(h.runId, h.taskId),
        /UNIQUE constraint failed: attempts\.task_id/,
      );
      // 生の冪等キーは CHECK 制約で保存できない
      assert.throws(
        () =>
          raw
            .prepare(
              `INSERT INTO dispatch_intents (intent_id, idempotency_key_hash, run_id, task_id, attempt_id, route_id, status,
                                             external_run_id, created_at, updated_at)
               VALUES ('intent-3', 'raw-secret-key', ?, ?, 'attempt-1', 'route-a', 'RECONCILED_FAILED', NULL, ?, ?)`,
            )
            .run(h.runId, h.taskId, NOW, NOW),
        /CHECK constraint failed/,
      );
      raw.close();
    });
  }

  it('意図が終端になり attempt が終了すれば、同じタスクの次の attempt を起動できる', async () => {
    const h = harness();
    launched(await dispatch(h, 'seq-1'));
    h.controller.reconcileIntent('seq-1', { state: 'failed' });
    const next = launched(await dispatch(h, 'seq-2'));
    assert.equal(next.attempt.ordinal, 2);
    assert.equal(h.runner.launches.length, 2);
    h.storage.close();
  });
});

// ---------------------------------------------------------------------------
// クラッシュ・応答喪失からの再起動復旧
// ---------------------------------------------------------------------------

describe('再起動復旧: INTENT_RECORDED（クラッシュ）と UNKNOWN_OUTCOME（応答喪失）', () => {
  it('launch 中にクラッシュ → 同じ DB で再起動 → 外部で実行中なら DISPATCHED に照合し、二重起動しない', async () => {
    const dbPath = tempDbPath('crash running');
    const h = harness(dbPath);
    h.runner.behavior = 'hang';
    void dispatch(h, 'crash-key');
    const recorded = h.storage.dispatchIntents.getByIdempotencyKeyHash(hashIdempotencyKey('crash-key'));
    assert.equal(recorded?.status, 'INTENT_RECORDED', 'launch 前に write-ahead で記録済み');
    assert.equal(h.runner.launches.length, 1);
    h.storage.close(); // プロセス停止を模擬（launch の応答は永遠に来ない）

    const runner = new MockRunner();
    runner.lookupResults.set(hashIdempotencyKey('crash-key'), {
      found: true,
      externalRunId: 'ext-recovered',
      state: 'running',
      observedRoute: null,
    });
    const r = reopen(dbPath, runner);
    const report = await r.controller.recoverOnRestart();
    assert.equal(report.inspected, 1);
    assert.equal(report.relaunched, 0);
    assert.deepEqual(
      report.reconciliations.map((x) => [x.from, x.to, x.observed]),
      [['INTENT_RECORDED', 'DISPATCHED', 'running']],
    );
    const intent = r.storage.dispatchIntents.getByIdempotencyKeyHash(hashIdempotencyKey('crash-key'));
    assert.equal(intent?.status, 'DISPATCHED');
    assert.equal(intent?.externalRunId, 'ext-recovered');
    const attempt = r.storage.attempts.get(intent?.attemptId ?? '');
    assert.equal(attempt?.status, 'RUNNING');
    assert.equal(attempt?.endedAt, null, '実行中の attempt は開いたまま');
    assert.equal(runner.launches.length, 0, '復旧は launch を呼ばない');
    assert.deepEqual(runner.lookups, [hashIdempotencyKey('crash-key')], 'lookup には生キーではなくハッシュを渡す');

    // 再起動後も同じタスクへの別キー起動は拒否される
    const again = await r.controller.dispatchTaskAttempt({
      runId: recorded?.runId ?? '',
      taskId: recorded?.taskId ?? '',
      idempotencyKey: 'crash-key-2',
      route: ROUTE_A,
      packet: packet(recorded?.taskId ?? ''),
    });
    assert.equal(again.launched, false);
    assert.equal(runner.launches.length, 0);
    r.storage.close();
  });

  it('launch 中にクラッシュ → 外部で見つからない → UNKNOWN_OUTCOME に留め、自動再起動しない', async () => {
    const dbPath = tempDbPath('crash not found');
    const h = harness(dbPath);
    h.runner.behavior = 'hang';
    void dispatch(h, 'crash-missing');
    h.storage.close();

    const r = reopen(dbPath);
    const report = await r.controller.recoverOnRestart();
    assert.deepEqual(
      report.reconciliations.map((x) => [x.from, x.to, x.observed]),
      [['INTENT_RECORDED', 'UNKNOWN_OUTCOME', 'not-found']],
    );
    const second = await r.controller.recoverOnRestart();
    assert.deepEqual(second.reconciliations.map((x) => x.to), ['UNKNOWN_OUTCOME'], '何度復旧しても UNKNOWN_OUTCOME に留まる');
    assert.equal(r.runner.launches.length, 0);
    const intent = r.storage.dispatchIntents.getByIdempotencyKeyHash(hashIdempotencyKey('crash-missing'));
    assert.equal(r.storage.attempts.get(intent?.attemptId ?? '')?.endedAt, null, 'タスクの排他は解放しない');
    r.storage.close();
  });

  it('応答喪失（launch 例外）→ UNKNOWN_OUTCOME → 再起動 → 外部で完了なら RECONCILED_COMPLETED、二重起動なし', async () => {
    const dbPath = tempDbPath('lost response');
    const h = harness(dbPath);
    h.runner.behavior = 'throw';
    const result = await dispatch(h, 'lost-key');
    assert.equal(result.launched, false);
    if (result.launched) throw new Error('unexpected');
    assert.equal(result.reason, 'LAUNCH_OUTCOME_UNKNOWN');
    assert.equal(result.intent?.status, 'UNKNOWN_OUTCOME');
    const { runId, taskId } = h;
    h.storage.close();

    const runner = new MockRunner();
    runner.lookupResults.set(hashIdempotencyKey('lost-key'), { found: true, externalRunId: 'ext-done', state: 'completed', observedRoute: null });
    const r = reopen(dbPath, runner);
    const report = await r.controller.recoverOnRestart();
    assert.deepEqual(
      report.reconciliations.map((x) => [x.from, x.to]),
      [['UNKNOWN_OUTCOME', 'RECONCILED_COMPLETED']],
    );
    const intent = r.storage.dispatchIntents.getByIdempotencyKeyHash(hashIdempotencyKey('lost-key'));
    const attempt = r.storage.attempts.get(intent?.attemptId ?? '');
    assert.equal(attempt?.status, 'SUCCEEDED');
    assert.equal(attempt?.endedAt, NOW);
    assert.equal(runner.launches.length, 0);

    // 完了済みなら同じキーの再送は再起動しない
    const replay = await r.controller.dispatchTaskAttempt({ runId, taskId, idempotencyKey: 'lost-key', route: ROUTE_A, packet: packet(taskId) });
    assert.equal(replay.launched, false);
    if (replay.launched) throw new Error('unexpected');
    assert.equal(replay.reason, 'IDEMPOTENCY_KEY_EXISTS');
    assert.equal(runner.launches.length, 0);
    r.storage.close();
  });

  it('INTENT_RECORDED のまま外部で完了・失敗・取消していた場合も照合で終端にする', async () => {
    const dbPath = tempDbPath('crash terminal');
    const h = harness(dbPath);
    h.runner.behavior = 'hang';
    const tasks = [h.taskId, ...['t2', 't3'].map((o) => h.controller.createTask({ runId: h.runId, objective: o }).taskId)];
    const states = ['completed', 'failed', 'cancelled'] as const;
    tasks.forEach((taskId, i) => void dispatch({ ...h, taskId }, `crash-terminal-${i}`));
    h.storage.close();

    const runner = new MockRunner();
    states.forEach((state, i) =>
      runner.lookupResults.set(hashIdempotencyKey(`crash-terminal-${i}`), { found: true, externalRunId: `ext-${i}`, state, observedRoute: null }),
    );
    const r = reopen(dbPath, runner);
    const report = await r.controller.recoverOnRestart();
    assert.equal(report.inspected, 3);
    const expected = ['RECONCILED_COMPLETED', 'RECONCILED_FAILED', 'CANCELLED'];
    for (let i = 0; i < 3; i += 1) {
      const intent = r.storage.dispatchIntents.getByIdempotencyKeyHash(hashIdempotencyKey(`crash-terminal-${i}`));
      assert.equal(intent?.status, expected[i]);
      assert.notEqual(r.storage.attempts.get(intent?.attemptId ?? '')?.endedAt, null);
    }
    assert.equal(runner.launches.length, 0);
    r.storage.close();
  });
});

// ---------------------------------------------------------------------------
// 失敗分類・累積カウンタ
// ---------------------------------------------------------------------------

describe('失敗分類（保守的）', () => {
  it('needs-input / needs_input / waiting は同じ permission_or_input_required になる', () => {
    const variants = ['needs-input', 'needs_input', 'NEEDS INPUT', 'waiting'].map((status) => classifyFailure({ status }));
    for (const v of variants) {
      assert.equal(v.kind, 'permission_or_input_required');
      assert.equal(v.action, 'pause_for_user');
      assert.equal(v.assumeQuotaExhausted, false);
    }
    assert.deepEqual(variants[0], variants[1]);
    assert.equal(classifyFailure({ exitCode: 2 }).kind, 'permission_or_input_required');
    assert.equal(classifyFailure({ errorCode: 'approval_required' }).kind, 'permission_or_input_required');
  });

  it('MED-3: rateLimitResetAt だけでは quota_rate_limit にせず unknown（枯渇を仮定しない）', () => {
    const c = classifyFailure({ rateLimitResetAt: '2026-12-18T05:00:00.000Z', message: 'something went wrong' });
    assert.equal(c.kind, 'unknown');
    assert.equal(c.assumeQuotaExhausted, false);
    assert.equal(c.action, 'inspect_logs_no_quota_assumption');
    assert.equal(c.retryAfter, null);
  });

  it('明示的な証拠があるときだけ quota_rate_limit にする', () => {
    const byCode = classifyFailure({ errorCode: 'rate_limit_exceeded', rateLimitResetAt: '2026-12-18T05:00:00.000Z' });
    assert.equal(byCode.kind, 'quota_rate_limit');
    assert.equal(byCode.assumeQuotaExhausted, true);
    assert.equal(byCode.retryAfter, '2026-12-18T05:00:00.000Z');
    assert.equal(classifyFailure({ errorCode: 'usage_limit_exceeded' }).kind, 'quota_rate_limit');
    assert.equal(classifyFailure({ message: 'HTTP 429 Too Many Requests' }).kind, 'quota_rate_limit');
    assert.equal(classifyFailure({ message: 'usage limit reached for this window' }).kind, 'quota_rate_limit');
  });

  it('インフラ起因はモデルを昇格せず同一ルートで backoff、その他は該当種別・不明は unknown', () => {
    const t = classifyFailure({ errorCode: 'ECONNRESET' });
    assert.equal(t.kind, 'transient_infra');
    assert.equal(t.escalateModel, false);
    assert.equal(t.action, 'backoff_retry_same_route');
    assert.equal(classifyFailure({ message: 'request timed out after 30s' }).kind, 'transient_infra');
    assert.equal(classifyFailure({ message: 'upstream returned status 503' }).kind, 'transient_infra');
    assert.equal(classifyFailure({ message: '3 tests failed' }).kind, 'code_test_failure');
    assert.equal(classifyFailure({ errorCode: 'typecheck_failure' }).kind, 'code_test_failure');
    assert.equal(classifyFailure({ message: 'quality gate rejected the change' }).kind, 'design_quality_failure');
    assert.equal(classifyFailure({ status: 'interrupted' }).kind, 'cancelled');
    assert.equal(classifyFailure({ errorCode: 'cancelled' }).kind, 'cancelled');
    const u = classifyFailure({ exitCode: 1, message: 'segmentation fault' });
    assert.equal(u.kind, 'unknown');
    assert.equal(u.assumeQuotaExhausted, false);
  });

  it('分類結果に入力メッセージ本文を持ち込まない', () => {
    const c = classifyFailure({ message: 'tests failed: Authorization: Bearer synthLeak123' });
    assert.ok(!JSON.stringify(c).includes('synthLeak123'));
  });
});

describe('累積リトライ予算（永続化・再起動後も有効）', () => {
  it('純関数: maxAttemptsPerTask は内部リトライを含めて数える', () => {
    assert.equal(evaluateRetryBudget([], { route: ROUTE_A, internalRetryCount: 3 }, policy).allowed, true);
    const over = evaluateRetryBudget([], { route: ROUTE_A, internalRetryCount: 4 }, policy);
    assert.equal(over.allowed, false);
    assert.equal(over.exceededLimit, 'maxAttemptsPerTask');
    assert.equal(over.counts.effectiveAttempts, 5);
  });

  it('maxSameFailureRetries (1): 同種の失敗への 2 回目のリトライを再起動後も拒否する', async () => {
    const dbPath = tempDbPath('same failure');
    const h = harness(dbPath);
    const a1 = launched(await dispatch(h, 'sf-1'));
    const f1 = h.controller.classifyAndRecordFailure(h.taskId, a1.attempt.attemptId, { message: '2 tests failed' }, CONFIRMED);
    assert.equal(f1.classification.kind, 'code_test_failure');
    assert.equal(f1.retryAllowed, true);
    assert.equal(f1.nextAction, 'retry_same_route');
    assert.equal(f1.intent?.status, 'RECONCILED_FAILED');

    const a2 = launched(await dispatch(h, 'sf-2'));
    const f2 = h.controller.classifyAndRecordFailure(h.taskId, a2.attempt.attemptId, { errorCode: 'test_failure' }, CONFIRMED);
    assert.equal(f2.retryAllowed, false);
    assert.equal(f2.budget.exceededLimit, 'maxSameFailureRetries');
    const { runId, taskId } = h;
    h.storage.close();

    const r = reopen(dbPath);
    const a3 = await r.controller.dispatchTaskAttempt({ runId, taskId, idempotencyKey: 'sf-3', route: ROUTE_A, packet: packet(taskId) });
    assert.equal(a3.launched, false);
    if (a3.launched) throw new Error('unexpected');
    assert.equal(a3.reason, 'RETRY_LIMIT_EXCEEDED');
    assert.equal(a3.budget?.exceededLimit, 'maxSameFailureRetries');
    assert.equal(a3.budget?.counts.sameFailureRetries, 2);
    assert.equal(r.runner.launches.length, 0);
    assert.equal(r.storage.dispatchIntents.getByIdempotencyKeyHash(hashIdempotencyKey('sf-3')), null, '拒否時は意図を記録しない');
    r.storage.close();
  });

  it('maxModelSwitches (2): 3 回目のルート切替を拒否する', async () => {
    const h = harness();
    const routes: RouteKey[] = ['model-a', 'model-b', 'model-c'].map((modelId) => ({ ...ROUTE_A, modelId }));
    const signals = [{ errorCode: 'ECONNRESET' }, { errorCode: 'test_failure' }, { errorCode: 'spec_violation' }];
    for (let i = 0; i < 3; i += 1) {
      const route = routes[i];
      const signal = signals[i];
      if (route === undefined || signal === undefined) throw new Error('fixture');
      const a = launched(await dispatch(h, `ms-${i}`, route));
      h.controller.classifyAndRecordFailure(h.taskId, a.attempt.attemptId, signal, CONFIRMED);
    }
    const back = await dispatch(h, 'ms-3', ROUTE_A);
    assert.equal(back.launched, false);
    if (back.launched) throw new Error('unexpected');
    assert.equal(back.reason, 'RETRY_LIMIT_EXCEEDED');
    assert.equal(back.budget?.exceededLimit, 'maxModelSwitches');
    assert.equal(back.budget?.counts.modelSwitches, 3);
    assert.equal(back.budget?.counts.effectiveAttempts, 4);
    // 同じルートに留まるなら切替回数は増えない
    const stay = await dispatch(h, 'ms-4', routes[2]);
    assert.equal(stay.launched, true);
    h.storage.close();
  });

  it('maxAttemptsPerTask (4): 内部リトライ回数を永続化して累積に含める', async () => {
    const dbPath = tempDbPath('attempts');
    const h = harness(dbPath);
    const a1 = launched(await dispatch(h, 'ma-1'));
    h.controller.classifyAndRecordFailure(h.taskId, a1.attempt.attemptId, { errorCode: 'ETIMEDOUT' }, { ...CONFIRMED, internalRetryCount: 2 });
    assert.equal(h.storage.attempts.get(a1.attempt.attemptId)?.internalRetryCount, 2);

    const a2 = launched(await dispatch(h, 'ma-2'));
    assert.equal(a2.budget.counts.effectiveAttempts, 4, '1 + 2（内部）+ 1');
    h.controller.classifyAndRecordFailure(h.taskId, a2.attempt.attemptId, { message: 'lint failed' }, CONFIRMED);
    const { runId, taskId } = h;
    h.storage.close();

    const r = reopen(dbPath);
    const a3 = await r.controller.dispatchTaskAttempt({ runId, taskId, idempotencyKey: 'ma-3', route: ROUTE_A, packet: packet(taskId) });
    assert.equal(a3.launched, false);
    if (a3.launched) throw new Error('unexpected');
    assert.equal(a3.reason, 'RETRY_LIMIT_EXCEEDED');
    assert.equal(a3.budget?.exceededLimit, 'maxAttemptsPerTask');
    assert.equal(a3.budget?.counts.effectiveAttempts, 5);
    r.storage.close();
  });

  it('unknown・入力待ちは再試行を許可せず、チェックポイントを残す', async () => {
    const h = harness();
    const a = launched(await dispatch(h, 'unk-1'));
    const f = h.controller.classifyAndRecordFailure(h.taskId, a.attempt.attemptId, { rateLimitResetAt: '2026-12-18T05:00:00.000Z' }, CONFIRMED);
    assert.equal(f.classification.kind, 'unknown');
    assert.equal(f.retryAllowed, false);
    assert.equal(f.nextAction, 'inspect');
    assert.equal(f.checkpoint.reason, 'failure:unknown');
    assert.equal(h.storage.checkpoints.listByRun(h.runId).length, 1);
    h.storage.close();
  });
});

// ---------------------------------------------------------------------------
// Dry run
// ---------------------------------------------------------------------------

function env(over: Partial<ExecutionEnvironment> = {}): ExecutionEnvironment {
  return {
    isGitRepo: true,
    hasInitialCommit: true,
    baseCommit: 'abc1234',
    dirty: false,
    dirtyPaths: [],
    inProgressOperation: null,
    worktreeAvailable: true,
    freeChildSlots: 2,
    maxChildConcurrency: 2,
    observedAt: NOW,
    ...over,
  };
}

interface AnalysisOptions {
  taskId: string;
  complexity: number;
  load: number;
  risk?: RiskLevel;
  separability?: 'none' | 'partial' | 'independent';
  allowedPaths?: string[];
  readOnlyPaths?: string[];
  ambiguity?: 'low' | 'medium' | 'high';
  stage?: 'S0' | 'S1' | 'S2' | 'S2prime';
}

function analysis(o: AnalysisOptions): TaskAnalysis {
  return {
    schemaVersion: 1,
    taskId: o.taskId,
    objective: 'sample objective',
    kind: 'feature',
    complexity: { score: level5(o.complexity), rationale: 'r', confidence: 'high' },
    implementationLoad: { score: level5(o.load), rationale: 'r', confidence: 'high' },
    risk: { level: o.risk ?? 'normal', floorReasons: [] },
    scope: {
      repo: 'sample',
      allowedPaths: o.allowedPaths ?? ['src/a'],
      readOnlyPaths: o.readOnlyPaths ?? [],
      excludedPaths: [],
      dependencies: [],
      outOfScope: [],
    },
    separability: { level: o.separability ?? 'none' },
    ambiguity: { level: o.ambiguity ?? 'low', openQuestions: [] },
    requiredCapabilities: [],
    acceptanceCriteria: ['tests pass'],
    estimatedDemand: {
      entries: [
        { poolId: 'pool-a', role: 'parent-analysis', unit: 'window-percent', low: 0.1, high: 0.5, uncertainty: 'low', basis: 'heuristic' },
      ],
      totalUpperByPool: { 'pool-a': 1 },
    },
    assumptions: [],
    analysis: { method: 'parent-ai', stage: o.stage ?? 'S2', analyzedAt: NOW },
  };
}

const EXAMPLE_METRICS: PlanMetrics = {
  direct: { demandUpper: 100, wallClockMinutes: 100, score: 70 },
  delegation: { demandUpper: 80, wallClockMinutes: 100, score: 80 },
  parallel: { demandUpper: 85, wallClockMinutes: 55, score: 85 },
};
const ADAPTERS = { separability: 'independent', allowedPaths: ['adapters/a', 'adapters/b', 'adapters/c'], readOnlyPaths: ['contracts'] } as const;

describe('Dry run E2E: AgentRunner を呼ばずに Mode A–E を判定して記録する', () => {
  const cases = [
    { expected: 'A', a: analysis({ taskId: 'dry-a', complexity: 1, load: 1, stage: 'S0' }), extra: {} },
    {
      expected: 'B',
      a: analysis({ taskId: 'dry-b', complexity: 5, load: 2, ambiguity: 'medium', allowedPaths: ['src/state'] }),
      extra: { planMetrics: EXAMPLE_METRICS },
    },
    {
      expected: 'C',
      a: analysis({ taskId: 'dry-c', complexity: 3, load: 5, ...ADAPTERS, allowedPaths: [...ADAPTERS.allowedPaths], readOnlyPaths: [...ADAPTERS.readOnlyPaths] }),
      extra: { planMetrics: EXAMPLE_METRICS, environment: env({ dirty: true }) },
    },
    {
      expected: 'D',
      a: analysis({ taskId: 'dry-d', complexity: 3, load: 5, ...ADAPTERS, allowedPaths: [...ADAPTERS.allowedPaths], readOnlyPaths: [...ADAPTERS.readOnlyPaths] }),
      extra: { planMetrics: EXAMPLE_METRICS },
    },
    { expected: 'E', a: analysis({ taskId: 'dry-e', complexity: 2, load: 2, risk: 'high' }), extra: {} },
  ] as const;

  it('5 モードを判定し、決定ログを永続化し、launch を一度も呼ばない', () => {
    const h = harness();
    for (const c of cases) {
      const result = h.controller.planDryRun({
        runId: h.runId,
        plannerInput: { analysis: c.a, environment: env(), modifier: 'default', quotaHeadroomOk: true, ...c.extra },
        summary: `case ${c.expected}`,
      });
      assert.equal(result.dryRun, true);
      assert.notEqual(result.decision.action, 'clarify');
      if (result.decision.action === 'clarify') throw new Error('unexpected clarify');
      assert.equal(result.decision.decision.mode, c.expected, c.a.taskId);
      assert.equal(result.decisionRecord.taskId, c.a.taskId);
      assert.ok(['selected', 'needs-approval'].includes(result.decisionRecord.outcome));
      assert.match(result.decisionRecord.summary, new RegExp(`mode=${c.expected}`));
      assert.equal(result.decisionRecord.executed, 'pending');
      assert.equal(result.decisionRecord.billingPath.class, 'unknown');
      assert.deepEqual(h.storage.decisions.get(result.decisionRecord.decisionId), result.decisionRecord);
    }
    assert.equal(h.runner.launches.length, 0);
    assert.equal(h.storage.decisions.listByRun(h.runId).length, cases.length);
    assert.equal(h.storage.attempts.listByTask(h.taskId).length, 0, 'attempt を作らない');
    assert.equal(h.storage.runs.get(h.runId)?.status, 'PLANNED', 'Run の状態を変えない');
    h.storage.close();
  });

  it('明確化が必要なら outcome=paused で記録する。チェックポイントは要求時に記録する', () => {
    const h = harness();
    const a = { ...analysis({ taskId: 'dry-q', complexity: 2, load: 2 }), ambiguity: { level: 'high' as const, openQuestions: ['which API?'] } };
    const result = h.controller.planDryRun({
      runId: h.runId,
      plannerInput: { analysis: a, environment: env(), modifier: 'default', quotaHeadroomOk: true },
      recordCheckpoint: true,
    });
    assert.equal(result.decision.action, 'clarify');
    assert.equal(result.decisionRecord.outcome, 'paused');
    assert.equal(result.checkpoint?.reason, 'dry-run-plan');
    assert.equal(h.storage.checkpoints.listByRun(h.runId).length, 1);
    assert.equal(h.runner.launches.length, 0);
    h.storage.close();
  });
});

// ---------------------------------------------------------------------------
// 承認・トランザクション・空白を含むパス
// ---------------------------------------------------------------------------

describe('承認ゲートとトランザクション', () => {
  it('pending → approved は 1 回だけ。決定済みの承認は再決定できない', () => {
    const h = harness();
    const req = h.controller.requestApproval({ runId: h.runId, gate: 'G-PLAN', note: 'please review' });
    assert.equal(req.status, 'pending');
    const ok = h.controller.decideApproval(req.approvalId, 'approved', 'looks good');
    assert.equal(ok.status, 'approved');
    assert.equal(ok.decidedAt, NOW);
    assert.throws(() => h.controller.decideApproval(req.approvalId, 'rejected'), InvalidStateTransitionError);
    assert.throws(() => h.storage.approvals.decide(req.approvalId, 'rejected', NOW, null), InvalidStateTransitionError);
    h.storage.close();
  });

  it('入れ子トランザクションは外側に合流し、例外で巻き戻す', () => {
    const h = harness();
    assert.throws(() =>
      h.storage.transaction(() => {
        h.controller.recordCheckpoint({ runId: h.runId, reason: 'r1', summary: 's1' });
        throw new Error('abort');
      }),
    );
    assert.equal(h.storage.checkpoints.listByRun(h.runId).length, 0);
    h.storage.transaction(() => {
      h.controller.recordCheckpoint({ runId: h.runId, reason: 'kept', summary: 's' });
      assert.throws(() =>
        h.storage.transaction(() => {
          h.controller.recordCheckpoint({ runId: h.runId, reason: 'inner', summary: 's' });
          throw new Error('inner abort');
        }),
      );
    });
    assert.deepEqual(h.storage.checkpoints.listByRun(h.runId).map((c) => c.reason), ['kept']);
    assert.throws(() => h.storage.transaction(() => Promise.resolve(1)), /Async callbacks are not allowed/);
    h.storage.close();
  });
});

describe('空白を含むパスでのファイル DB 永続化', () => {
  it('mkdtemp("mochiya ao007 db ") 配下で書込み → close → 再オープンして読める', async () => {
    const dbPath = tempDbPath('persist');
    assert.match(dbPath, / /);
    const h = harness(dbPath);
    h.controller.transitionRun(h.runId, 'RESERVED');
    const a = launched(await dispatch(h, 'persist-key'));
    h.controller.recordCheckpoint({ runId: h.runId, taskId: h.taskId, reason: 'persist', summary: 'checkpoint' });
    const approval = h.controller.requestApproval({ runId: h.runId, gate: 'G-RESULT' });
    h.storage.close();

    const r = reopen(dbPath);
    assert.equal(r.storage.runs.get(h.runId)?.status, 'RESERVED');
    assert.equal(r.storage.tasks.get(h.taskId)?.objective, 'implement feature');
    assert.equal(r.storage.attempts.get(a.attempt.attemptId)?.status, 'RUNNING');
    assert.equal(r.storage.dispatchIntents.getByIdempotencyKeyHash(hashIdempotencyKey('persist-key'))?.status, 'DISPATCHED');
    assert.equal(r.storage.checkpoints.listByRun(h.runId)[0]?.reason, 'persist');
    assert.equal(r.storage.approvals.get(approval.approvalId)?.gate, 'G-RESULT');
    r.storage.close();
  });
});

// ---------------------------------------------------------------------------
// AO-007 Wave 2 独立レビュー指摘（H2–H7 / M3 / M6）の回帰テスト
// ---------------------------------------------------------------------------

describe('H2: 冪等キーは Controller 境界で 1 回だけハッシュ化し、ストレージは生キーを拒否する', () => {
  const SPOOFED = `idk_${'a'.repeat(32)}`;

  it('idk_<32 hex> を装った生キーもハッシュされ、偽装文字列そのものは保存・照合に使われない', async () => {
    const h = harness();
    const result = launched(await dispatch(h, SPOOFED));
    assert.equal(result.intent.idempotencyKeyHash, hashIdempotencyKey(SPOOFED));
    assert.notEqual(result.intent.idempotencyKeyHash, SPOOFED);
    assert.equal(h.runner.launches[0]?.idempotencyKeyHash, hashIdempotencyKey(SPOOFED));
    assert.equal(h.storage.dispatchIntents.getByIdempotencyKeyHash(SPOOFED), null, '偽装文字列は既存ハッシュと衝突しない');
    const dumped = JSON.stringify(h.storage.inspectPersistedTablesForTest());
    assert.ok(!dumped.includes(SPOOFED));
    // 照合も同じ生キーで行える（Controller がハッシュ化する）
    assert.equal(h.controller.reconcileIntent(SPOOFED, { state: 'completed' }).status, 'RECONCILED_COMPLETED');
    h.storage.close();
  });

  it('ストレージの insert / getByIdempotencyKeyHash は生キーを再ハッシュせずに拒否する（例外に値を含めない）', async () => {
    const h = harness();
    const a = launched(await dispatch(h, 'h2-key'));
    const raw = 'raw Authorization: Bearer synthH2RawKey';
    assert.throws(
      () => h.storage.dispatchIntents.getByIdempotencyKeyHash(raw),
      (e: unknown) => e instanceof StorageValidationError && !e.message.includes('synthH2RawKey'),
    );
    const t2 = h.controller.createTask({ runId: h.runId, objective: 'other' });
    h.storage.attempts.insert({ ...a.attempt, attemptId: 'attempt-h2', taskId: t2.taskId, ordinal: 1 });
    const intent = {
      ...a.intent,
      intentId: 'intent-h2',
      taskId: t2.taskId,
      attemptId: 'attempt-h2',
      idempotencyKeyHash: raw,
    };
    assert.throws(() => h.storage.dispatchIntents.insert(intent), StorageValidationError);
    assert.throws(() => h.storage.dispatchIntents.insert({ ...intent, idempotencyKeyHash: 'IDK_' + 'A'.repeat(32) }), StorageValidationError);
    h.storage.dispatchIntents.insert({ ...intent, idempotencyKeyHash: hashIdempotencyKey('h2-other') });
    assert.equal(h.storage.dispatchIntents.getByIdempotencyKeyHash(hashIdempotencyKey('h2-other'))?.intentId, 'intent-h2');
    h.storage.close();
  });
});

describe('H3: outbox は外部起動の前に必ずコミットされ、非同期コールバックのトランザクションは拒否される', () => {
  it('外側のトランザクション内から dispatchTaskAttempt を呼ぶと、意図を書かず launch もせずに拒否する', async () => {
    const h = harness();
    let pending: Promise<DispatchResult> | undefined;
    h.storage.transaction(() => {
      assert.equal(h.storage.isInTransaction(), true);
      pending = dispatch(h, 'h3-inside-tx');
      return null;
    });
    assert.equal(h.storage.isInTransaction(), false);
    assert.ok(pending);
    await assert.rejects(pending, /cannot run inside an outer transaction/);
    assert.equal(h.runner.launches.length, 0);
    assert.equal(h.storage.dispatchIntents.getByIdempotencyKeyHash(hashIdempotencyKey('h3-inside-tx')), null);
    assert.equal(h.storage.attempts.listByTask(h.taskId).length, 0);
    h.storage.close();
  });

  it('外側が後でロールバックしても、launch 済みなのに意図が消える経路が無い', async () => {
    const h = harness();
    let pending: Promise<DispatchResult> | undefined;
    assert.throws(() =>
      h.storage.transaction(() => {
        pending = dispatch(h, 'h3-rollback');
        throw new Error('outer abort');
      }),
    );
    assert.ok(pending);
    await assert.rejects(pending, /outer transaction/);
    assert.equal(h.runner.launches.length, 0);
    h.storage.close();
  });

  it('Promise / thenable を返すコールバックは即座にロールバックして拒否する（入れ子も同様）', async () => {
    const h = harness();
    assert.throws(
      () =>
        h.storage.transaction(() => {
          h.controller.recordCheckpoint({ runId: h.runId, reason: 'sync-before-async', summary: 's' });
          return Promise.reject(new Error('deferred'));
        }),
      /Async callbacks are not allowed inside synchronous SQLite transaction/,
    );
    assert.throws(
      () => h.storage.transaction(() => ({ then: (resolve: (v: number) => void) => resolve(1) })),
      /Async callbacks are not allowed/,
    );
    h.storage.transaction(() => {
      h.controller.recordCheckpoint({ runId: h.runId, reason: 'outer-kept', summary: 's' });
      assert.throws(
        () =>
          h.storage.transaction(async () => {
            h.controller.recordCheckpoint({ runId: h.runId, reason: 'inner-async', summary: 's' });
            await Promise.resolve();
          }),
        /Async callbacks are not allowed/,
      );
    });
    assert.deepEqual(h.storage.checkpoints.listByRun(h.runId).map((c) => c.reason), ['outer-kept']);
    assert.equal(h.storage.isInTransaction(), false);
    h.storage.close();
  });
});

describe('H4: 外部実行の終了が未確認の失敗ではタスク排他を解放しない', () => {
  it('INTENT_RECORDED 中の timeout は終了確認フラグがあっても意図を終端にせず endedAt も付けない', async () => {
    const h = harness();
    h.runner.behavior = 'hang';
    void dispatch(h, 'h4-recorded');
    const intent = h.storage.dispatchIntents.getByIdempotencyKeyHash(hashIdempotencyKey('h4-recorded'));
    assert.equal(intent?.status, 'INTENT_RECORDED');
    const f = h.controller.classifyAndRecordFailure(h.taskId, intent?.attemptId ?? '', { errorCode: 'timeout' }, CONFIRMED);
    assert.equal(f.classification.kind, 'transient_infra');
    assert.equal(f.finalized, false);
    assert.equal(f.retryAllowed, false);
    assert.equal(f.nextAction, 'await_termination');
    assert.equal(f.intent?.status, 'INTENT_RECORDED');
    assert.equal(f.attempt.endedAt, null);
    assert.equal(f.attempt.failureKind, 'transient_infra', '分類は暫定記録する');
    h.runner.behavior = 'ok';
    const second = await dispatch(h, 'h4-recorded-2');
    assert.equal(second.launched, false);
    if (second.launched) throw new Error('unexpected');
    assert.equal(second.reason, 'TASK_HAS_UNRESOLVED_ATTEMPT');
    h.storage.close();
  });

  it('UNKNOWN_OUTCOME 中の入力待ちは pause_for_user で、照合まで排他を保持する', async () => {
    const h = harness();
    h.runner.behavior = 'throw';
    const lost = await dispatch(h, 'h4-unknown');
    if (lost.launched || lost.reason !== 'LAUNCH_OUTCOME_UNKNOWN') throw new Error('expected unknown outcome');
    const f = h.controller.classifyAndRecordFailure(h.taskId, lost.attempt.attemptId, { status: 'needs-input' }, CONFIRMED);
    assert.equal(f.finalized, false);
    assert.equal(f.nextAction, 'pause_for_user');
    assert.equal(f.intent?.status, 'UNKNOWN_OUTCOME');
    assert.equal(f.attempt.endedAt, null);
    h.storage.close();
  });

  it('DISPATCHED でも終了未確認なら照合待ち。reconcileIntent で failed を確定すると暫定分類が記録され排他が解放される', async () => {
    const h = harness();
    const a = launched(await dispatch(h, 'h4-dispatched'));
    for (const signal of [{ errorCode: 'timeout' }, { message: 'segfault' }, { status: 'waiting' }, { message: '2 tests failed' }]) {
      const f = h.controller.classifyAndRecordFailure(h.taskId, a.attempt.attemptId, signal);
      assert.equal(f.finalized, false, JSON.stringify(signal));
      assert.equal(f.intent?.status, 'DISPATCHED');
      assert.equal(f.attempt.endedAt, null);
      assert.equal(f.attempt.status, 'RUNNING');
    }
    assert.equal(h.storage.attempts.get(a.attempt.attemptId)?.failureKind, 'code_test_failure');
    assert.equal(h.controller.reconcileIntent('h4-dispatched', { state: 'failed' }).status, 'RECONCILED_FAILED');
    const ended = h.storage.attempts.get(a.attempt.attemptId);
    assert.equal(ended?.status, 'FAILED');
    assert.equal(ended?.failureKind, 'code_test_failure');
    assert.equal(ended?.endedAt, NOW);
    launched(await dispatch(h, 'h4-dispatched-next'));
    h.storage.close();
  });

  it('AO-020: evaluateFinalizedFailure は確定済みの失敗種別から分類を復元し（全種別）、終端の記録を書き換えず、同じ attempt では同じ判断と同じチェックポイントを返す', async () => {
    // 'cancelled' は attempt が CANCELLED になるので FAILED の対象外
    const signals: Array<[FailureKind, Record<string, unknown>]> = [
      ['permission_or_input_required', { status: 'waiting' }],
      ['quota_rate_limit', { errorCode: 'rate_limit_exceeded' }],
      ['transient_infra', { errorCode: 'timeout' }],
      ['code_test_failure', { errorCode: 'test_failure' }],
      ['design_quality_failure', { errorCode: 'quality_gate_rejected' }],
      ['unknown', { message: 'segfault' }],
    ];
    for (const [kind, signal] of signals) {
      const h = harness();
      const a = launched(await dispatch(h, `ao020-${kind}`));
      const confirmed = h.controller.classifyAndRecordFailure(h.taskId, a.attempt.attemptId, signal, CONFIRMED);
      assert.equal(confirmed.finalized, true);
      assert.equal(confirmed.classification.kind, kind);
      const before = h.storage.attempts.get(a.attempt.attemptId);
      const res = h.controller.evaluateFinalizedFailure(h.taskId, a.attempt.attemptId);
      // 通常の失敗報告と同じ分類・次の行動・上限評価（保存済みの種別から復元する）
      assert.equal(res.classification.kind, kind);
      assert.equal(res.classification.action, confirmed.classification.action);
      assert.equal(res.classification.retryable, confirmed.classification.retryable);
      assert.equal(res.nextAction, confirmed.nextAction);
      assert.deepEqual(res.budget, confirmed.budget);
      assert.equal(res.finalized, true);
      assert.deepEqual(h.storage.attempts.get(a.attempt.attemptId), before, `${kind}: 終了済み attempt を書き換えない`);
      const again = h.controller.evaluateFinalizedFailure(h.taskId, a.attempt.attemptId);
      assert.equal(again.nextAction, res.nextAction);
      assert.equal(again.checkpoint.checkpointId, res.checkpoint.checkpointId, `${kind}: チェックポイントを重複して作らない`);
      h.storage.close();
    }
  });

  it('AO-020: evaluateFinalizedFailure は未終了・成功・取消の attempt と、RECONCILED_FAILED 以外の意図を拒否する（二重の終端記録をしない）', async () => {
    const h = harness();
    const running = launched(await dispatch(h, 'ao020-running'));
    assert.throws(() => h.controller.evaluateFinalizedFailure(h.taskId, running.attempt.attemptId), InvalidStateTransitionError);
    h.controller.classifyAndRecordFailure(h.taskId, running.attempt.attemptId, { status: 'cancelled' }, CONFIRMED);
    assert.equal(h.storage.attempts.get(running.attempt.attemptId)?.status, 'CANCELLED');
    assert.throws(() => h.controller.evaluateFinalizedFailure(h.taskId, running.attempt.attemptId), InvalidStateTransitionError);
    h.storage.close();
  });

  it('DISPATCHED かつ終了確認済みなら attempt を終了させる', async () => {
    const h = harness();
    const a = launched(await dispatch(h, 'h4-confirmed'));
    const f = h.controller.classifyAndRecordFailure(h.taskId, a.attempt.attemptId, { errorCode: 'test_failure' }, CONFIRMED);
    assert.equal(f.finalized, true);
    assert.equal(f.intent?.status, 'RECONCILED_FAILED');
    assert.equal(f.attempt.status, 'FAILED');
    assert.equal(f.attempt.endedAt, NOW);
    h.storage.close();
  });
});

describe('H5: Task / Attempt の終端単調性・PAUSED のディスパッチ拒否・replanCount', () => {
  it('Task / Attempt の遷移表: 終端からはどこへも遷移しない', () => {
    for (const from of TaskStatusSchema.options.filter(isTerminalTaskStatus)) {
      for (const to of TaskStatusSchema.options) assert.equal(canTransitionTask(from, to), false, `${from} -> ${to}`);
    }
    for (const from of AttemptStatusSchema.options.filter(isTerminalAttemptStatus)) {
      for (const to of AttemptStatusSchema.options) assert.equal(canTransitionAttempt(from, to), false, `${from} -> ${to}`);
    }
    assert.equal(canTransitionTask('PENDING', 'RUNNING'), true);
    assert.equal(canTransitionTask('PAUSED', 'RUNNING'), true);
    assert.equal(canTransitionAttempt('PLANNED', 'RUNNING'), true);
    assert.equal(canTransitionAttempt('UNKNOWN_OUTCOME', 'RUNNING'), true);
    assert.equal(canTransitionAttempt('RUNNING', 'PLANNED'), false);
  });

  it('リポジトリと SQLite トリガーの両方で、終端の Task / Attempt の再オープンと ended_at の変更を拒否する', async () => {
    const dbPath = tempDbPath('h5 monotonic');
    const h = harness(dbPath);
    const a = launched(await dispatch(h, 'h5-key'));
    h.controller.reconcileIntent('h5-key', { state: 'completed' });
    h.storage.tasks.update(h.taskId, { status: 'RUNNING' });
    h.storage.tasks.update(h.taskId, { status: 'SUCCEEDED' });
    assert.throws(() => h.storage.tasks.update(h.taskId, { status: 'PENDING' }), InvalidStateTransitionError);
    assert.throws(() => h.storage.attempts.update(a.attempt.attemptId, { status: 'RUNNING' }), InvalidStateTransitionError);
    assert.throws(() => h.storage.attempts.update(a.attempt.attemptId, { endedAt: '2027-01-01T00:00:00.000Z' }), StorageValidationError);
    assert.throws(() => h.storage.attempts.update(a.attempt.attemptId, { failureKind: 'unknown' }), StorageValidationError);
    h.storage.close();

    const raw = new DatabaseSync(dbPath);
    assert.throws(() => raw.prepare("UPDATE tasks SET status = 'PENDING' WHERE task_id = ?").run(h.taskId), /terminal task cannot be reopened/);
    assert.throws(
      () => raw.prepare("UPDATE attempts SET status = 'RUNNING' WHERE attempt_id = ?").run(a.attempt.attemptId),
      /terminal attempt cannot be reopened/,
    );
    assert.throws(
      () => raw.prepare("UPDATE attempts SET ended_at = '2027-01-01T00:00:00.000Z' WHERE attempt_id = ?").run(a.attempt.attemptId),
      /ended_at is immutable/,
    );
    assert.throws(
      () => raw.prepare("UPDATE attempts SET failure_kind = 'unknown' WHERE attempt_id = ?").run(a.attempt.attemptId),
      /failure kind of a finished attempt is immutable/,
    );
    raw.close();
  });

  for (const status of ['RECEIVED', 'ANALYZED', 'PAUSED'] as const) {
    it(`Run が ${status} ならディスパッチを拒否する（意図・attempt を書かない）`, async () => {
      const h = harness();
      if (status === 'PAUSED') h.controller.transitionRun(h.runId, 'PAUSED');
      const run = status === 'PAUSED' ? { runId: h.runId } : h.controller.createRun({ modifier: 'default' });
      if (status === 'ANALYZED') h.controller.transitionRun(run.runId, 'ANALYZED');
      const taskId = status === 'PAUSED' ? h.taskId : h.controller.createTask({ runId: run.runId, objective: 'x' }).taskId;
      const result = await dispatch({ controller: h.controller, runId: run.runId, taskId }, `h5-run-${status}`);
      assert.equal(result.launched, false);
      if (result.launched) throw new Error('unexpected');
      assert.equal(result.reason, 'RUN_NOT_DISPATCHABLE');
      assert.equal(h.runner.launches.length, 0);
      assert.equal(h.storage.attempts.listByTask(taskId).length, 0);
      h.storage.close();
    });
  }

  for (const status of ['PAUSED', 'SUCCEEDED', 'CANCELLED', 'FAILED'] as const) {
    it(`Task が ${status} ならディスパッチを拒否する`, async () => {
      const h = harness();
      if (status === 'SUCCEEDED') h.storage.tasks.update(h.taskId, { status: 'RUNNING' });
      h.storage.tasks.update(h.taskId, { status });
      const result = await dispatch(h, `h5-task-${status}`);
      assert.equal(result.launched, false);
      if (result.launched) throw new Error('unexpected');
      assert.equal(result.reason, 'TASK_NOT_DISPATCHABLE');
      assert.equal(h.runner.launches.length, 0);
      h.storage.close();
    });
  }

  it('完了済み（RECONCILED_COMPLETED / SUCCEEDED）や取消済みの attempt を失敗に書き換えない', async () => {
    const h = harness();
    const done = launched(await dispatch(h, 'h5-done'));
    h.controller.reconcileIntent('h5-done', { state: 'completed' });
    assert.throws(
      () => h.controller.classifyAndRecordFailure(h.taskId, done.attempt.attemptId, { errorCode: 'test_failure' }, CONFIRMED),
      InvalidStateTransitionError,
    );
    const after = h.storage.attempts.get(done.attempt.attemptId);
    assert.equal(after?.status, 'SUCCEEDED');
    assert.equal(after?.failureKind, null);
    assert.equal(h.storage.dispatchIntents.getByIdempotencyKeyHash(hashIdempotencyKey('h5-done'))?.status, 'RECONCILED_COMPLETED');

    const cancelled = launched(await dispatch(h, 'h5-cancel'));
    h.controller.reconcileIntent('h5-cancel', { state: 'cancelled' });
    assert.throws(
      () => h.controller.classifyAndRecordFailure(h.taskId, cancelled.attempt.attemptId, { message: 'lint failed' }),
      InvalidStateTransitionError,
    );
    assert.equal(h.storage.attempts.get(cancelled.attempt.attemptId)?.status, 'CANCELLED');
    h.storage.close();
  });

  it('REPLAN 遷移で replanCount を同じトランザクションで増やし、チェックポイントを残す（減少は SQLite が拒否）', () => {
    const dbPath = tempDbPath('h5 replan');
    const h = harness(dbPath);
    assert.equal(h.controller.transitionRun(h.runId, 'REPLAN').replanCount, 1);
    h.controller.transitionRun(h.runId, 'PLANNED');
    assert.equal(h.controller.transitionRun(h.runId, 'REPLAN').replanCount, 2);
    assert.deepEqual(
      h.storage.checkpoints.listByRun(h.runId).filter((c) => c.reason === 'replan').map((c) => c.summary).sort(),
      ['replan #1 from PLANNED', 'replan #2 from PLANNED'],
    );
    h.storage.close();
    const raw = new DatabaseSync(dbPath);
    assert.throws(() => raw.prepare('UPDATE runs SET replan_count = 0 WHERE run_id = ?').run(h.runId), /replan count cannot decrease/);
    raw.close();
  });
});

describe('H6: 累積上限を迂回させない（内部リトライの単調性・カノニカルなルート ID・照合失敗の種別）', () => {
  it('internalRetryCount は単調非減少: 0 の再記録で 3 を消せない（リポジトリ・トリガーとも拒否）', async () => {
    const dbPath = tempDbPath('h6 internal');
    const h = harness(dbPath);
    const a = launched(await dispatch(h, 'h6-internal'));
    h.controller.classifyAndRecordFailure(h.taskId, a.attempt.attemptId, { errorCode: 'timeout' }, { internalRetryCount: 3 });
    h.controller.classifyAndRecordFailure(h.taskId, a.attempt.attemptId, { errorCode: 'timeout' }, { internalRetryCount: 0 });
    assert.equal(h.storage.attempts.get(a.attempt.attemptId)?.internalRetryCount, 3);
    assert.throws(() => h.storage.attempts.update(a.attempt.attemptId, { internalRetryCount: 0 }), StorageValidationError);
    h.storage.close();
    const raw = new DatabaseSync(dbPath);
    assert.throws(
      () => raw.prepare('UPDATE attempts SET internal_retry_count = 0 WHERE attempt_id = ?').run(a.attempt.attemptId),
      /internal retry count cannot decrease/,
    );
    raw.close();
  });

  it('ルート ID は常に RouteKey から導出し、呼び出し元の任意文字列で複数モデルを 1 ルートに見せかけられない', async () => {
    const h = harness();
    const first = launched(
      await h.controller.dispatchTaskAttempt({
        ...({ routeId: 'same-fake-route' } as object),
        runId: h.runId,
        taskId: h.taskId,
        idempotencyKey: 'h6-route-0',
        route: ROUTE_A,
        packet: packet(h.taskId),
      } as DispatchTaskAttemptInput),
    );
    assert.equal(first.attempt.routeId, canonicalRouteId(ROUTE_A));
    assert.match(first.attempt.routeId ?? '', /^rt_[0-9a-f]{32}$/);
    assert.equal(first.intent.routeId, canonicalRouteId(ROUTE_A));
    h.controller.reconcileIntent('h6-route-0', { state: 'failed', failureKind: 'transient_infra' });
    let last: DispatchResult | undefined;
    for (const [i, modelId] of ['model-b', 'model-c', 'model-d'].entries()) {
      last = await h.controller.dispatchTaskAttempt({
        ...({ routeId: 'same-fake-route' } as object),
        runId: h.runId,
        taskId: h.taskId,
        idempotencyKey: `h6-route-${i + 1}`,
        route: { ...ROUTE_A, modelId },
        packet: packet(h.taskId),
      } as DispatchTaskAttemptInput);
      const failureKind = (['code_test_failure', 'design_quality_failure', 'unknown'] as const)[i];
      if (last.launched) h.controller.reconcileIntent(`h6-route-${i + 1}`, { state: 'failed', ...(failureKind === undefined ? {} : { failureKind }) });
    }
    assert.ok(last);
    assert.equal(last.launched, false);
    if (last.launched) throw new Error('unexpected');
    assert.equal(last.reason, 'RETRY_LIMIT_EXCEEDED');
    assert.equal(last.budget?.exceededLimit, 'maxModelSwitches');
    assert.equal(last.budget?.counts.modelSwitches, 3, '4 つの異なるモデルは同じ偽ルート ID でも 3 回の切替として数える');
    h.storage.close();
  });

  it('reconcileIntent / recoverOnRestart で failed を確定すると failureKind を必ず記録する（既定 unknown）', async () => {
    const dbPath = tempDbPath('h6 failure kind');
    const h = harness(dbPath);
    const a1 = launched(await dispatch(h, 'h6-fk-1'));
    h.controller.reconcileIntent('h6-fk-1', { state: 'failed' });
    assert.equal(h.storage.attempts.get(a1.attempt.attemptId)?.failureKind, 'unknown');
    const a2 = launched(await dispatch(h, 'h6-fk-2'));
    h.controller.reconcileIntent('h6-fk-2', { state: 'failed', failureKind: 'code_test_failure' });
    assert.equal(h.storage.attempts.get(a2.attempt.attemptId)?.failureKind, 'code_test_failure');
    h.runner.behavior = 'hang';
    void dispatch(h, 'h6-fk-3');
    h.storage.close();

    const runner = new MockRunner();
    runner.lookupResults.set(hashIdempotencyKey('h6-fk-3'), { found: true, externalRunId: 'ext-3', state: 'failed', observedRoute: null });
    const r = reopen(dbPath, runner);
    await r.controller.recoverOnRestart();
    const intent = r.storage.dispatchIntents.getByIdempotencyKeyHash(hashIdempotencyKey('h6-fk-3'));
    assert.equal(intent?.status, 'RECONCILED_FAILED');
    const attempt = r.storage.attempts.get(intent?.attemptId ?? '');
    assert.equal(attempt?.failureKind, 'unknown');
    assert.notEqual(attempt?.endedAt, null);
    // 照合で確定した失敗も maxSameFailureRetries の累積に入る（unknown が 2 件）
    const next = await r.controller.dispatchTaskAttempt({
      runId: intent?.runId ?? '',
      taskId: intent?.taskId ?? '',
      idempotencyKey: 'h6-fk-4',
      route: ROUTE_A,
      packet: packet(intent?.taskId ?? ''),
    });
    assert.equal(next.launched, false);
    if (next.launched) throw new Error('unexpected');
    assert.equal(next.reason, 'RETRY_LIMIT_EXCEEDED');
    assert.equal(next.budget?.counts.sameFailureRetries, 2);
    r.storage.close();
  });
});

describe('H7: ディスパッチ前に TaskPacket を実行時検証し、秘密値を含むパケットを拒否する', () => {
  function badDispatch(h: Harness, key: string, p: unknown) {
    return h.controller.dispatchTaskAttempt({
      runId: h.runId,
      taskId: h.taskId,
      idempotencyKey: key,
      route: ROUTE_A,
      packet: p as TaskPacket,
    });
  }

  function assertNothingWritten(h: Harness, key: string): void {
    assert.equal(h.runner.launches.length, 0);
    assert.equal(h.storage.dispatchIntents.getByIdempotencyKeyHash(hashIdempotencyKey(key)), null);
    assert.equal(h.storage.attempts.listByTask(h.taskId).length, 0);
  }

  for (const [name, mutate] of [
    ['permissions.delegate: true', (p: TaskPacket) => ({ ...p, permissions: { ...p.permissions, delegate: true } })],
    ['permissions.deploy: true', (p: TaskPacket) => ({ ...p, permissions: { ...p.permissions, deploy: true } })],
    ['permissions.push: true', (p: TaskPacket) => ({ ...p, permissions: { ...p.permissions, push: true } })],
    ['書込みロールで allowedPaths が空', (p: TaskPacket) => ({ ...p, allowedPaths: [] })],
    ['未知のプロパティ', (p: TaskPacket) => ({ ...p, stderr: 'x' })],
    ['acceptanceCriteria が空', (p: TaskPacket) => ({ ...p, acceptanceCriteria: [] })],
  ] as const) {
    it(`型を迂回した不正なパケット（${name}）は意図を書かず launch もしない`, async () => {
      const h = harness();
      await assert.rejects(badDispatch(h, `h7-${name}`, mutate(packet(h.taskId))), InvalidTaskPacketError);
      assertNothingWritten(h, `h7-${name}`);
      h.storage.close();
    });
  }

  it('packet.taskId がディスパッチ対象と一致しなければ拒否する', async () => {
    const h = harness();
    await assert.rejects(badDispatch(h, 'h7-mismatch', packet('task_other')), /taskId does not match/);
    assertNothingWritten(h, 'h7-mismatch');
    h.storage.close();
  });

  it('Issue #47: 未知キー・固定フィールド名と同名のキーを含むパケットのエラーに、利用者のキーを出さない（パスは safeIssuePath 経由）', async () => {
    const h = harness();
    const bad = { ...packet(h.taskId), permissions: { ...packet(h.taskId).permissions, zzIssue47SentinelKey: true, taskId: 1 }, zzIssue47SentinelKey: 1 };
    await assert.rejects(
      badDispatch(h, 'i47-keys', bad),
      (e: unknown) =>
        e instanceof InvalidTaskPacketError &&
        /^invalid task packet \(/.test(e.message) &&
        !e.message.includes('zzIssue47SentinelKey') &&
        // ルートスキーマを辿るので、固定フィールド名（permissions）とルートの表記 (root) が残る
        e.message.includes('(permissions:unrecognized_keys, (root):unrecognized_keys)'),
    );
    assertNothingWritten(h, 'i47-keys');
    h.storage.close();
  });

  it('秘密値を含むパケットは拒否し、エラーにも値を含めない', async () => {
    const h = harness();
    const leaky = { ...packet(h.taskId), constraints: ['use header Authorization: Bearer synthPacketSecretH7'] };
    await assert.rejects(
      badDispatch(h, 'h7-secret', leaky),
      (e: unknown) => e instanceof InvalidTaskPacketError && !e.message.includes('synthPacketSecretH7'),
    );
    assertNothingWritten(h, 'h7-secret');
    assert.ok(!JSON.stringify(h.storage.inspectPersistedTablesForTest()).includes('synthPacketSecretH7'));
    h.storage.close();
  });
});

describe('M3: 構造化された errorCode を自由文より優先する', () => {
  it("{ errorCode: 'test_failure', message: 'rate limit tests failed' } は code_test_failure（枯渇を仮定しない）", () => {
    const c = classifyFailure({ errorCode: 'test_failure', message: 'rate limit tests failed' });
    assert.equal(c.kind, 'code_test_failure');
    assert.equal(c.assumeQuotaExhausted, false);
    assert.deepEqual(c.evidence, ['errorCode:code-test']);
  });

  it('各種エラーコードは本文に別種のキーワードがあってもコードの種別になる', () => {
    const cases: [string, string, string][] = [
      ['test_failed', 'HTTP 429 too many requests', 'code_test_failure'],
      ['typecheck_failed', 'permission denied', 'code_test_failure'],
      ['lint_failed', 'connection reset', 'code_test_failure'],
      ['quality_gate_failed', 'usage limit reached', 'design_quality_failure'],
      ['rate_limit_exceeded', '3 tests failed', 'quota_rate_limit'],
      ['http_429', 'quality gate rejected', 'quota_rate_limit'],
      ['permission_denied', 'rate limited', 'permission_or_input_required'],
      ['approval_required', 'timed out', 'permission_or_input_required'],
      ['cancelled', 'rate limit exceeded', 'cancelled'],
      ['ETIMEDOUT', 'approval required', 'transient_infra'],
      ['timeout', 'tests failed', 'transient_infra'],
    ];
    for (const [errorCode, message, kind] of cases) {
      assert.equal(classifyFailure({ errorCode, message }).kind, kind, `${errorCode} / ${message}`);
    }
    // 未知のコードは本文のヒューリスティックへ縮退する
    assert.equal(classifyFailure({ errorCode: 'E_SOMETHING', message: 'rate limit exceeded' }).kind, 'quota_rate_limit');
  });
});

describe('M6: recoverOnRestart は DISPATCHED の意図も照合し、クラッシュ後に排他が残り続けない', () => {
  const cases = [
    { state: 'completed', found: true, to: 'RECONCILED_COMPLETED', ended: true },
    { state: 'failed', found: true, to: 'RECONCILED_FAILED', ended: true },
    { state: 'cancelled', found: true, to: 'CANCELLED', ended: true },
    { state: 'running', found: true, to: 'DISPATCHED', ended: false },
    { state: 'unknown', found: false, to: 'UNKNOWN_OUTCOME', ended: false },
  ] as const;

  for (const c of cases) {
    it(`DISPATCHED → 外部 ${c.found ? c.state : 'not-found'} → ${c.to}`, async () => {
      const dbPath = tempDbPath(`m6 ${c.state}`);
      const h = harness(dbPath);
      const a = launched(await dispatch(h, `m6-${c.state}`));
      const { runId, taskId } = h;
      h.storage.close(); // 実行中にクラッシュ

      const runner = new MockRunner();
      if (c.found) {
        runner.lookupResults.set(hashIdempotencyKey(`m6-${c.state}`), { found: true, externalRunId: 'ext-1', state: c.state, observedRoute: null });
      }
      const r = reopen(dbPath, runner);
      const report = await r.controller.recoverOnRestart();
      assert.equal(report.inspected, 1);
      assert.equal(report.relaunched, 0);
      assert.deepEqual(report.reconciliations.map((x) => [x.from, x.to]), [['DISPATCHED', c.to]]);
      assert.deepEqual(runner.lookups, [hashIdempotencyKey(`m6-${c.state}`)]);
      const attempt = r.storage.attempts.get(a.attempt.attemptId);
      assert.equal(attempt?.endedAt !== null, c.ended);
      if (c.state === 'failed') assert.equal(attempt?.failureKind, 'unknown');
      if (c.state === 'cancelled') assert.equal(attempt?.failureKind, 'cancelled');
      const next = await r.controller.dispatchTaskAttempt({ runId, taskId, idempotencyKey: `m6-${c.state}-next`, route: ROUTE_A, packet: packet(taskId) });
      assert.equal(next.launched, c.ended, '終端に照合できたときだけ次の attempt を起動できる');
      r.storage.close();
    });
  }
});

describe('M4: 決定ログの数値マップは秘密キー名の項目を落とし、読み戻しがスキーマに適合する', () => {
  it('components / planEpochs の秘密キーは "[REDACTED]" 文字列にせず項目ごと除く', () => {
    const h = harness();
    const record = {
      decisionId: 'decision-m4',
      runId: h.runId,
      taskId: h.taskId,
      attemptId: null,
      decidedAt: NOW,
      policyVersion: 1,
      catalogVersion: 'c1',
      weightPreset: 'balanced',
      snapshotIds: [],
      planEpochs: { 'pool-a': 1, api_key: 2 },
      requested: { routeId: null, source: 'router' as const },
      selected: null,
      executed: 'pending' as const,
      billingPath: { class: 'unknown' as const, verification: 'unverified' as const, evidence: [] },
      candidates: [{ planId: 'mode-A', score: 1, components: { suitability: 0.5, password: 2, client_secret: 3 } }],
      exclusions: [],
      outcome: 'selected' as const,
      summary: 's',
    };
    h.storage.decisions.insert(record);
    const stored = h.storage.decisions.get('decision-m4');
    assert.ok(stored);
    DecisionRecordSchema.parse(stored);
    assert.deepEqual(stored.candidates[0]?.components, { suitability: 0.5 });
    assert.deepEqual(stored.planEpochs, { 'pool-a': 1 });
    h.storage.close();
  });
});

// ---------------------------------------------------------------------------
// 独立再レビュー指摘（HIGH-1..5 / M-1 / M-2 / M-4）の回帰ゲート
// ---------------------------------------------------------------------------

describe('再レビュー回帰ゲート: HIGH-1..5 / M-1 / M-2 / M-4', () => {
  it('HIGH-1 (TaskPacket): 改行挟み JSON の client_secret を含む TaskPacket を起動前に拒否する', async () => {
    const h = harness();
    const badPacket: TaskPacket = { ...packet(h.taskId), objective: '{"client_secret":\n "LeakJson"}' };
    await assert.rejects(
      () => h.controller.dispatchTaskAttempt({ runId: h.runId, taskId: h.taskId, idempotencyKey: 'rr-h1-pkt', route: ROUTE_A, packet: badPacket }),
      (err: unknown) => err instanceof InvalidTaskPacketError && !err.message.includes('LeakJson'),
    );
    assert.equal(h.runner.launches.length, 0);
    h.storage.close();
  });

  it('HIGH-2: 未精算予約（active / held / unknown_outcome）を残した終了 attempt がある間は次 attempt と重複予約を拒否する', async () => {
    const dbPath = tempDbPath('rr-high2-reservation');
    const h = harness(dbPath);
    const a = launched(
      await h.controller.dispatchTaskAttempt({ runId: h.runId, taskId: h.taskId, idempotencyKey: 'rr-h2-a', route: ROUTE_A, packet: packet(h.taskId) }),
    );
    h.controller.transitionReservation(a.attempt.attemptId, 'held');
    h.controller.transitionReservation(a.attempt.attemptId, 'claimed');
    h.controller.transitionReservation(a.attempt.attemptId, 'active');
    h.controller.reconcileIntent('rr-h2-a', { state: 'failed', failureKind: 'transient_infra' });

    // A は FAILED だが reservationStatus=active（未精算）なので B の起動を拒否
    const blocked = await h.controller.dispatchTaskAttempt({ runId: h.runId, taskId: h.taskId, idempotencyKey: 'rr-h2-b', route: ROUTE_A, packet: packet(h.taskId) });
    assert.equal(blocked.launched, false);
    if (blocked.launched) throw new Error('unexpected');
    assert.equal(blocked.reason, 'TASK_HAS_UNRESOLVED_ATTEMPT');
    assert.equal(h.runner.launches.length, 1);

    // Storage 層でも同一タスクへ 2 件目の未精算予約を持つ attempt を挿入できない（SQLite 単一 UNIQUE インデックス）
    assert.throws(
      () =>
        h.storage.attempts.insert({
          attemptId: 'attempt-manual-b',
          runId: h.runId,
          taskId: h.taskId,
          ordinal: 2,
          routeId: canonicalRouteId(ROUTE_A),
          status: 'PLANNED',
          reservationStatus: 'held',
          failureKind: null,
          internalRetryCount: 0,
          startedAt: null,
          endedAt: NOW,
        }),
      TaskConcurrencyConflictError,
    );

    // A の予約を settled にすると次の attempt が起動できる
    h.controller.transitionReservation(a.attempt.attemptId, 'settled');
    const next = launched(
      await h.controller.dispatchTaskAttempt({ runId: h.runId, taskId: h.taskId, idempotencyKey: 'rr-h2-c', route: ROUTE_A, packet: packet(h.taskId) }),
    );
    assert.equal(next.attempt.ordinal, 2);
    h.storage.close();
  });

  it('HIGH-3: 拒否済みの非同期 transaction からの遅延継続（ネスト含む）は dispatch・外部起動できない', async () => {
    const h = harness();
    assert.throws(
      () =>
        h.storage.transaction(async () => {
          await Promise.resolve();
          await h.controller.dispatchTaskAttempt({ runId: h.runId, taskId: h.taskId, idempotencyKey: 'rr-h3-1', route: ROUTE_A, packet: packet(h.taskId) });
        }),
      /Async callbacks are not allowed/,
    );
    assert.throws(
      () =>
        h.storage.transaction(() =>
          h.storage.transaction(async () => {
            await Promise.resolve();
            await h.controller.dispatchTaskAttempt({ runId: h.runId, taskId: h.taskId, idempotencyKey: 'rr-h3-2', route: ROUTE_A, packet: packet(h.taskId) });
          }),
        ),
      /Async callbacks are not allowed/,
    );
    // マイクロタスクおよび次ティックを消化しても起動 0 件・意図 0 件のまま
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(h.runner.launches.length, 0);
    assert.equal(h.storage.attempts.listByTask(h.taskId).length, 0);

    // トランザクション外の正規呼出しは正常に起動できる
    const ok = launched(
      await h.controller.dispatchTaskAttempt({ runId: h.runId, taskId: h.taskId, idempotencyKey: 'rr-h3-ok', route: ROUTE_A, packet: packet(h.taskId) }),
    );
    assert.equal(ok.launched, true);
    h.storage.close();
  });

  it('HIGH-4: `::` を含む経路タプルが衝突せずモデル切替上限が効き、確定済み routeId の変更も拒否される', async () => {
    const dbPath = tempDbPath('rr-high4-route');
    const h = harness(dbPath);
    const routeX: RouteKey = { providerInstanceId: 'prov', modelId: 'sub::b', reasoningEffort: 'high' };
    const routeY: RouteKey = { providerInstanceId: 'prov::sub', modelId: 'b', reasoningEffort: 'high' };
    assert.notEqual(canonicalRouteId(routeX), canonicalRouteId(routeY));

    const kinds = ['transient_infra', 'code_test_failure', 'design_quality_failure'] as const;
    const sequence = [routeX, routeY, routeX, routeY];
    let last: DispatchResult | undefined;
    for (let i = 0; i < sequence.length; i += 1) {
      const route = sequence[i];
      if (!route) throw new Error('unreachable');
      last = await h.controller.dispatchTaskAttempt({
        runId: h.runId,
        taskId: h.taskId,
        idempotencyKey: `rr-h4-${i}`,
        route,
        packet: packet(h.taskId),
      });
      if (last.launched) {
        const fk = kinds[i];
        h.controller.reconcileIntent(`rr-h4-${i}`, { state: 'failed', ...(fk ? { failureKind: fk } : {}) });
      }
    }
    assert.ok(last);
    assert.equal(last.launched, false);
    if (last.launched) throw new Error('unexpected');
    assert.equal(last.reason, 'RETRY_LIMIT_EXCEEDED');
    assert.equal(last.budget?.exceededLimit, 'maxModelSwitches');
    assert.equal(last.budget?.counts.modelSwitches, 3);

    // 終了済み attempt の routeId を null へ書き換えて迂回できない（Storage API・生 SQLite 両方で拒否）
    const firstAttempt = h.storage.attempts.listByTask(h.taskId)[0];
    assert.ok(firstAttempt);
    assert.throws(() => h.storage.attempts.update(firstAttempt.attemptId, { routeId: null }), StorageValidationError);
    h.storage.close();

    const raw = new DatabaseSync(dbPath);
    assert.throws(
      () => raw.prepare('UPDATE attempts SET route_id = NULL WHERE attempt_id = ?').run(firstAttempt.attemptId),
      /attempt route_id is immutable once set/,
    );
    raw.close();
  });

  it('HIGH-5: review / plan 修飾子の Run は書込パケットやリポジトリ外パスを拒否し、正当な読取専用パケットのみ許可する', async () => {
    for (const modifier of ['review', 'plan'] as const) {
      const h = harness();
      const roRun = h.controller.createRun({ modifier });
      h.controller.transitionRun(roRun.runId, 'ANALYZED');
      h.controller.transitionRun(roRun.runId, 'PLANNED');
      const roTask = h.controller.createTask({ runId: roRun.runId, objective: 'read only' });

      // role: implement の書込パケットはスキーマおよび Controller の両方で拒否
      const writePacket: TaskPacket = {
        ...packet(roTask.taskId),
        meta: { mode: 'A', unitId: 'u1', role: 'implement', modifier },
      };
      await assert.rejects(
        () => h.controller.dispatchTaskAttempt({ runId: roRun.runId, taskId: roTask.taskId, idempotencyKey: `rr-h5-${modifier}-w`, route: ROUTE_A, packet: writePacket }),
        InvalidTaskPacketError,
      );

      // meta 省略＋allowedPaths 非空も読取専用 Run で拒否
      await assert.rejects(
        () => h.controller.dispatchTaskAttempt({ runId: roRun.runId, taskId: roTask.taskId, idempotencyKey: `rr-h5-${modifier}-nometa`, route: ROUTE_A, packet: packet(roTask.taskId) }),
        InvalidTaskPacketError,
      );

      // ../outside を含む allowedPaths も拒否
      const escapePacket: TaskPacket = { ...packet(h.taskId), allowedPaths: ['../outside'] };
      await assert.rejects(
        () => h.controller.dispatchTaskAttempt({ runId: h.runId, taskId: h.taskId, idempotencyKey: `rr-h5-${modifier}-esc`, route: ROUTE_A, packet: escapePacket }),
        InvalidTaskPacketError,
      );

      // 正当な読取専用パケットは許可
      const roPacket: TaskPacket = {
        ...packet(roTask.taskId),
        allowedPaths: [],
        readOnlyPaths: ['src/core'],
        meta: { mode: 'A', unitId: 'r1', role: modifier === 'review' ? 'review' : 'design', modifier },
      };
      const ok = await h.controller.dispatchTaskAttempt({ runId: roRun.runId, taskId: roTask.taskId, idempotencyKey: `rr-h5-${modifier}-ok`, route: ROUTE_A, packet: roPacket });
      assert.equal(ok.launched, true);
      assert.equal(h.runner.launches.length, 1);
      h.storage.close();
    }
  });

  it('M-1: baseCommit の 40 桁 Git SHA は正当なコミットハッシュとして受理し、秘密値入り baseCommit は拒否する', async () => {
    const h = harness();
    const realSha = 'ff7ae6d9e5e774a17f0736d0758b53f1086dd07a';
    const ok = await h.controller.dispatchTaskAttempt({
      runId: h.runId,
      taskId: h.taskId,
      idempotencyKey: 'rr-m1-sha',
      route: ROUTE_A,
      packet: { ...packet(h.taskId), baseCommit: realSha },
    });
    assert.equal(ok.launched, true);

    const secretBase = { ...packet(h.taskId), baseCommit: 'Bearer synthBaseCommitSecret' };
    await assert.rejects(
      () => h.controller.dispatchTaskAttempt({ runId: h.runId, taskId: h.taskId, idempotencyKey: 'rr-m1-sec', route: ROUTE_A, packet: secretBase }),
      InvalidTaskPacketError,
    );
    h.storage.close();
  });

  it('M-2: PLANNED → REPLAN → PLANNED の累積再計画回数を maxAttemptsPerTask 上限に含める', async () => {
    const h = harness();
    for (let i = 0; i < policy.maxAttemptsPerTask; i += 1) {
      h.controller.transitionRun(h.runId, 'REPLAN');
      h.controller.transitionRun(h.runId, 'PLANNED');
    }
    assert.equal(h.storage.runs.get(h.runId)?.replanCount, policy.maxAttemptsPerTask);
    const res = await h.controller.dispatchTaskAttempt({
      runId: h.runId,
      taskId: h.taskId,
      idempotencyKey: 'rr-m2-after-replans',
      route: ROUTE_A,
      packet: packet(h.taskId),
    });
    assert.equal(res.launched, false);
    if (res.launched) throw new Error('unexpected');
    assert.equal(res.reason, 'RETRY_LIMIT_EXCEEDED');
    assert.equal(res.budget?.exceededLimit, 'maxAttemptsPerTask');
    assert.equal(res.budget?.counts.effectiveAttempts, policy.maxAttemptsPerTask + 1);
    h.storage.close();
  });

  it('M-4: recoverOnRestart の lookup 待機中に別経路で終端確定しても例外で中断せず残りの意図を照合する', async () => {
    const h = harness();
    const task2 = h.controller.createTask({ runId: h.runId, objective: 'second task' });
    await h.controller.dispatchTaskAttempt({ runId: h.runId, taskId: h.taskId, idempotencyKey: 'rr-m4-1', route: ROUTE_A, packet: packet(h.taskId) });
    await h.controller.dispatchTaskAttempt({ runId: h.runId, taskId: task2.taskId, idempotencyKey: 'rr-m4-2', route: ROUTE_A, packet: packet(task2.taskId) });

    const hash1 = hashIdempotencyKey('rr-m4-1');
    const hash2 = hashIdempotencyKey('rr-m4-2');
    const keyByHash = new Map<string, string>([
      [hash1, 'rr-m4-1'],
      [hash2, 'rr-m4-2'],
    ]);
    const lookups: string[] = [];
    const racyRunner: AgentRunner = {
      launch: () => Promise.reject(new Error('must not launch during recovery')),
      lookup: async (keyHash) => {
        lookups.push(keyHash);
        if (lookups.length === 1) {
          // 1 件目の待機中に別経路で既に RECONCILED_COMPLETED へ確定し、lookup 自体は古い running 応答を返す
          const rawKey = keyByHash.get(keyHash);
          if (!rawKey) throw new Error('unexpected hash');
          h.controller.reconcileIntent(rawKey, { state: 'completed', externalRunId: 'ext-1' });
          return { found: true, externalRunId: 'ext-1', state: 'running', observedRoute: null };
        }
        return { found: true, externalRunId: 'ext-2', state: 'completed', observedRoute: null };
      },
      cancel: () => Promise.resolve(),
    };
    const recoveryController = new ControllerCore({ storage: h.storage, policy, runner: racyRunner, now: () => new Date(NOW) });
    const report = await recoveryController.recoverOnRestart();
    assert.equal(report.inspected, 2);
    assert.equal(report.relaunched, 0);
    assert.deepEqual(new Set(lookups), new Set([hash1, hash2]), '1 件目の競合で中断せず 2 件目も照合する');
    assert.equal(lookups.length, 2);
    assert.equal(h.storage.dispatchIntents.getByIdempotencyKeyHash(hash1)?.status, 'RECONCILED_COMPLETED');
    assert.equal(h.storage.dispatchIntents.getByIdempotencyKeyHash(hash2)?.status, 'RECONCILED_COMPLETED');
    h.storage.close();
  });

  it('第3ラウンド HIGH-1 (TaskPacket): 空行入り JSON と部分伏せ字 Cookie を TaskPacket の objective で拒否する', async () => {
    const h = harness();
    for (const [i, objective] of ['{"client_secret":\n\n "DoubleNlProbe"}', 'Cookie: [REDACTED]; pref=CookieProbe'].entries()) {
      await assert.rejects(
        () =>
          h.controller.dispatchTaskAttempt({
            runId: h.runId,
            taskId: h.taskId,
            idempotencyKey: `r3-h1-${i}`,
            route: ROUTE_A,
            packet: { ...packet(h.taskId), objective },
          }),
        InvalidTaskPacketError,
      );
    }
    assert.equal(h.runner.launches.length, 0);
    h.storage.close();
  });

  it('第3ラウンド HIGH-2: 未精算予約（4状態）と未終了 attempt の共存、および終了済み attempt への新規予約後付けを拒否する', async () => {
    // 1. 終了済み A に 4 種の未精算予約がある間、Storage 層でも未終了・予約なし B を挿入できない
    for (const resStatus of ['held', 'claimed', 'active', 'unknown_outcome'] as const) {
      const h = harness();
      h.storage.attempts.insert({
        attemptId: `a-${resStatus}`,
        runId: h.runId,
        taskId: h.taskId,
        ordinal: 1,
        routeId: canonicalRouteId(ROUTE_A),
        status: 'FAILED',
        reservationStatus: resStatus,
        failureKind: 'transient_infra',
        internalRetryCount: 0,
        startedAt: NOW,
        endedAt: NOW,
      });
      assert.throws(
        () =>
          h.storage.attempts.insert({
            attemptId: `b-${resStatus}`,
            runId: h.runId,
            taskId: h.taskId,
            ordinal: 2,
            routeId: canonicalRouteId(ROUTE_A),
            status: 'RUNNING',
            reservationStatus: null,
            failureKind: null,
            internalRetryCount: 0,
            startedAt: NOW,
            endedAt: null,
          }),
        TaskConcurrencyConflictError,
        resStatus,
      );
      h.storage.close();
    }

    // 2. Controller 公開 API: A 終了 → B 起動 → A に held 後付けを拒否
    const h = harness();
    const a = launched(
      await h.controller.dispatchTaskAttempt({ runId: h.runId, taskId: h.taskId, idempotencyKey: 'r3-h2-a', route: ROUTE_A, packet: packet(h.taskId) }),
    );
    h.controller.reconcileIntent('r3-h2-a', { state: 'failed', failureKind: 'transient_infra' });
    const b = launched(
      await h.controller.dispatchTaskAttempt({ runId: h.runId, taskId: h.taskId, idempotencyKey: 'r3-h2-b', route: ROUTE_A, packet: packet(h.taskId) }),
    );
    assert.equal(b.attempt.status, 'RUNNING');
    assert.throws(() => h.controller.transitionReservation(a.attempt.attemptId, 'held'), InvalidStateTransitionError);
    h.storage.close();
  });

  it('第3ラウンド HIGH-3: カスタム thenable の副作用実行と、別 SqliteStorage 接続経由の遅延起動をともに遮断する', async () => {
    const dbPath = tempDbPath('r3-high3-thenable');
    const h = harness(dbPath);
    const runner2 = new MockRunner();
    const storage2 = new SqliteStorage({ dbPath });
    const controller2 = new ControllerCore({ storage: storage2, policy, runner: runner2, now: () => new Date(NOW) });

    // 1. カスタム thenable の `.then()` は呼ばれない
    let thenInvoked = false;
    assert.throws(
      () =>
        h.storage.transaction(() => ({
          then(resolve: () => void) {
            thenInvoked = true;
            Promise.resolve()
              .then(() =>
                h.controller.dispatchTaskAttempt({
                  runId: h.runId,
                  taskId: h.taskId,
                  idempotencyKey: 'r3-h3-thenable',
                  route: ROUTE_A,
                  packet: packet(h.taskId),
                }),
              )
              .then(resolve);
          },
        })),
      /Async callbacks are not allowed/,
    );

    // 2. 同一 DB への別接続 controller2 を使う遅延継続も遮断される
    assert.throws(
      () =>
        h.storage.transaction(async () => {
          await Promise.resolve();
          await controller2.dispatchTaskAttempt({
            runId: h.runId,
            taskId: h.taskId,
            idempotencyKey: 'r3-h3-conn2',
            route: ROUTE_A,
            packet: packet(h.taskId),
          });
        }),
      /Async callbacks are not allowed/,
    );

    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.equal(thenInvoked, false);
    assert.equal(h.runner.launches.length, 0);
    assert.equal(runner2.launches.length, 0);
    assert.equal(h.storage.attempts.listByTask(h.taskId).length, 0);
    storage2.close();
    h.storage.close();
  });

  it('第3ラウンド HIGH-4: 異なる 40 桁 hex モデル ID が保存時の伏せ字化で同一経路に潰れず切替上限が効く', async () => {
    const h = harness();
    const routeHexA: RouteKey = { providerInstanceId: 'p', modelId: 'a'.repeat(40), reasoningEffort: 'high' };
    const routeHexB: RouteKey = { providerInstanceId: 'p', modelId: 'b'.repeat(40), reasoningEffort: 'high' };
    assert.notEqual(canonicalRouteId(routeHexA), canonicalRouteId(routeHexB));

    const kinds = ['transient_infra', 'code_test_failure', 'design_quality_failure'] as const;
    const seq = [routeHexA, routeHexB, routeHexA, routeHexB];
    let last: DispatchResult | undefined;
    for (let i = 0; i < seq.length; i += 1) {
      const route = seq[i];
      if (!route) throw new Error('unreachable');
      last = await h.controller.dispatchTaskAttempt({
        runId: h.runId,
        taskId: h.taskId,
        idempotencyKey: `r3-h4-hex-${i}`,
        route,
        packet: packet(h.taskId),
      });
      if (last.launched) {
        const fk = kinds[i];
        h.controller.reconcileIntent(`r3-h4-hex-${i}`, { state: 'failed', ...(fk ? { failureKind: fk } : {}) });
      }
    }
    assert.ok(last);
    assert.equal(last.launched, false);
    if (last.launched) throw new Error('unexpected');
    assert.equal(last.reason, 'RETRY_LIMIT_EXCEEDED');
    assert.equal(last.budget?.exceededLimit, 'maxModelSwitches');
    assert.equal(last.budget?.counts.modelSwitches, 3);
    h.storage.close();
  });

  it('第3ラウンド HIGH-5: `\\`+`..` 混在パスと矛盾スコープを拒否し、Runner へは正規化済みパスを渡す', async () => {
    const h = harness();
    // 1. OS 間で解釈が割れる `src\child/../../outside` は拒否
    await assert.rejects(
      () =>
        h.controller.dispatchTaskAttempt({
          runId: h.runId,
          taskId: h.taskId,
          idempotencyKey: 'r3-h5-bs',
          route: ROUTE_A,
          packet: { ...packet(h.taskId), allowedPaths: ['src\\child/../../outside'] },
        }),
      InvalidTaskPacketError,
    );
    // 2. allowedPaths と excludedPaths の矛盾は拒否
    await assert.rejects(
      () =>
        h.controller.dispatchTaskAttempt({
          runId: h.runId,
          taskId: h.taskId,
          idempotencyKey: 'r3-h5-contra',
          route: ROUTE_A,
          packet: { ...packet(h.taskId), allowedPaths: ['src/a'], excludedPaths: ['src/a'] },
        }),
      InvalidTaskPacketError,
    );
    assert.equal(h.runner.launches.length, 0);

    // 3. 正当な相対パス（`src/b/../a` 等）は正規化後の `src/a` として Runner へ渡される
    const ok = await h.controller.dispatchTaskAttempt({
      runId: h.runId,
      taskId: h.taskId,
      idempotencyKey: 'r3-h5-norm',
      route: ROUTE_A,
      packet: { ...packet(h.taskId), allowedPaths: ['src/b/../a'], readOnlyPaths: ['docs\\spec'] },
    });
    assert.equal(ok.launched, true);
    assert.deepEqual(h.runner.launches[0]?.packet.allowedPaths, ['src/a']);
    assert.deepEqual(h.runner.launches[0]?.packet.readOnlyPaths, ['docs/spec']);
    h.storage.close();
  });

  it('R4-HIGH-1 / R4-MED-1 / R4-MED-2 / R4-LOW-1 / R4-LOW-2 回帰ゲート', async () => {
    const h = harness();
    // R4-HIGH-1: JSON 文字列化ダブル改行・コロン前改行を TaskPacket で拒否
    for (const [i, objective] of [JSON.stringify('{"client_secret":\n\n "R4Str"}'), '{"client_secret"\n: "R4Pre"}'].entries()) {
      await assert.rejects(
        () =>
          h.controller.dispatchTaskAttempt({
            runId: h.runId,
            taskId: h.taskId,
            idempotencyKey: `r4-h1-${i}`,
            route: ROUTE_A,
            packet: { ...packet(h.taskId), objective },
          }),
        InvalidTaskPacketError,
      );
    }

    // R4-MED-1: 大文字小文字差・末尾ドット/空白・ADS 表記をすべて拒否
    const med1Cases: Partial<TaskPacket>[] = [
      { allowedPaths: ['Src/A'], excludedPaths: ['src/a'] },
      { allowedPaths: ['src/a./x'], excludedPaths: ['src/a'] },
      { allowedPaths: ['src/a /x'], excludedPaths: ['src/a'] },
      { allowedPaths: ['src/a::$DATA'], excludedPaths: ['src/a'] },
      { allowedPaths: ['src/b'], readOnlyPaths: ['Docs'], excludedPaths: ['docs'] },
    ];
    for (const [i, over] of med1Cases.entries()) {
      await assert.rejects(
        () =>
          h.controller.dispatchTaskAttempt({
            runId: h.runId,
            taskId: h.taskId,
            idempotencyKey: `r4-m1-${i}`,
            route: ROUTE_A,
            packet: { ...packet(h.taskId), ...over },
          }),
        InvalidTaskPacketError,
      );
    }

    // R4-MED-2: カーブアウト付き review パケット（readOnlyPaths=['src'], excludedPaths=['src/secret']）が受理される
    const revRun = h.controller.createRun({ modifier: 'review' });
    h.controller.transitionRun(revRun.runId, 'ANALYZED');
    h.controller.transitionRun(revRun.runId, 'PLANNED');
    const revTask = h.controller.createTask({ runId: revRun.runId, objective: 'review carve-out' });
    const revOk = await h.controller.dispatchTaskAttempt({
      runId: revRun.runId,
      taskId: revTask.taskId,
      idempotencyKey: 'r4-m2-rev',
      route: ROUTE_A,
      packet: {
        ...packet(revTask.taskId),
        allowedPaths: [],
        readOnlyPaths: ['src'],
        excludedPaths: ['src/secret'],
        meta: { mode: 'E', unitId: 'r1', role: 'review', modifier: 'review' },
      },
    });
    assert.equal(revOk.launched, true);

    // R4-LOW-1: Promise インスタンスの独自 then 上書きを呼ばない
    let overriddenThenCalled = false;
    assert.throws(
      () =>
        h.storage.transaction(() => {
          const p = Promise.resolve();
          Object.defineProperty(p, 'then', {
            value() {
              overriddenThenCalled = true;
            },
          });
          return p;
        }),
      /Async callbacks are not allowed/,
    );
    assert.equal(overriddenThenCalled, false);

    // R4-LOW-2: 終了と新規予約（null -> held）を同一パッチで同時更新する経路を拒否
    const a = launched(
      await h.controller.dispatchTaskAttempt({
        runId: h.runId,
        taskId: h.taskId,
        idempotencyKey: 'r4-l2-a',
        route: ROUTE_A,
        packet: packet(h.taskId),
      }),
    );
    assert.throws(
      () => h.storage.attempts.update(a.attempt.attemptId, { status: 'FAILED', endedAt: NOW, reservationStatus: 'held' }),
      InvalidStateTransitionError,
    );
    h.storage.close();

    // R5 INFO: 生 SQL の単一 UPDATE で終了＋新規予約（null -> held）を同時実行しても SQLite トリガーが拒否する
    const dbPath = tempDbPath('r5-trigger-simultaneous');
    const h2 = harness(dbPath);
    const a2 = launched(
      await h2.controller.dispatchTaskAttempt({
        runId: h2.runId,
        taskId: h2.taskId,
        idempotencyKey: 'r5-sim-a',
        route: ROUTE_A,
        packet: packet(h2.taskId),
      }),
    );
    h2.storage.close();
    const raw = new DatabaseSync(dbPath);
    assert.throws(
      () =>
        raw
          .prepare("UPDATE attempts SET status = 'FAILED', ended_at = ?, reservation_status = 'held' WHERE attempt_id = ?")
          .run(NOW, a2.attempt.attemptId),
      /cannot attach a new reservation to a finished attempt/,
    );
    raw.close();
  });
});
