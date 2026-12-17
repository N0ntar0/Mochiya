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
import { ReservationStatusSchema, RunStatusSchema } from '../../src/core/contracts/schemas.ts';
import type {
  DispatchIntentStatus,
  ExecutionEnvironment,
  PolicyConfig,
  ReservationStatus,
  RiskLevel,
  RouteKey,
  TaskAnalysis,
  TaskPacket,
} from '../../src/core/contracts/schemas.ts';
import { ControllerCore } from '../../src/core/controller.ts';
import type { DispatchResult } from '../../src/core/controller.ts';
import { level5 } from '../../src/core/mode-planner/planner.ts';
import type { PlanMetrics } from '../../src/core/mode-planner/planner.ts';
import { classifyFailure, evaluateRetryBudget } from '../../src/core/recovery/failure-classifier.ts';
import { hashIdempotencyKey } from '../../src/core/redaction/redact.ts';
import {
  InvalidStateTransitionError,
  assertDispatchIntentTransition,
  assertReservationTransition,
  assertRunTransition,
  canTransitionDispatchIntent,
  canTransitionReservation,
  canTransitionRun,
  isTerminalDispatchIntentStatus,
  isTerminalReservationStatus,
  isTerminalRunStatus,
  isUnresolvedDispatchIntentStatus,
} from '../../src/core/state-machine/state-machine.ts';
import { SqliteStorage } from '../../src/storage/index.ts';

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

function harness(dbPath = ':memory:', runner = new MockRunner()): Harness {
  const storage = new SqliteStorage({ dbPath });
  const controller = new ControllerCore({ storage, policy, runner, now: () => new Date(NOW) });
  const run = controller.createRun({ modifier: 'default' });
  const task = controller.createTask({ runId: run.runId, objective: 'implement feature' });
  return { storage, runner, controller, runId: run.runId, taskId: task.taskId };
}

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
    for (const s of ['ANALYZED', 'PLANNED', 'RESERVED', 'RUNNING', 'VERIFYING', 'SUCCEEDED'] as const) {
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
      const intent = h.storage.dispatchIntents.getByIdempotencyKeyHash(`intent-${terminal}`);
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
      assert.equal(h.storage.dispatchIntents.getByIdempotencyKeyHash('key-attempt-1')?.status, state);

      h.runner.behavior = 'ok';
      const second = await dispatch(h, 'key-attempt-2-different');
      assert.equal(second.launched, false);
      if (second.launched) throw new Error('unexpected');
      assert.equal(second.reason, 'TASK_HAS_UNRESOLVED_ATTEMPT');
      assert.equal(h.runner.launches.length, 1, '2 回目の launch は呼ばれない');
      assert.equal(h.storage.dispatchIntents.getByIdempotencyKeyHash('key-attempt-2-different'), null);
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
    const recorded = h.storage.dispatchIntents.getByIdempotencyKeyHash('crash-key');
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
    const intent = r.storage.dispatchIntents.getByIdempotencyKeyHash('crash-key');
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
    const intent = r.storage.dispatchIntents.getByIdempotencyKeyHash('crash-missing');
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
    const intent = r.storage.dispatchIntents.getByIdempotencyKeyHash('lost-key');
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
      const intent = r.storage.dispatchIntents.getByIdempotencyKeyHash(`crash-terminal-${i}`);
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
    assert.equal(evaluateRetryBudget([], { routeId: 'r', internalRetryCount: 3 }, policy).allowed, true);
    const over = evaluateRetryBudget([], { routeId: 'r', internalRetryCount: 4 }, policy);
    assert.equal(over.allowed, false);
    assert.equal(over.exceededLimit, 'maxAttemptsPerTask');
    assert.equal(over.counts.effectiveAttempts, 5);
  });

  it('maxSameFailureRetries (1): 同種の失敗への 2 回目のリトライを再起動後も拒否する', async () => {
    const dbPath = tempDbPath('same failure');
    const h = harness(dbPath);
    const a1 = launched(await dispatch(h, 'sf-1'));
    const f1 = h.controller.classifyAndRecordFailure(h.taskId, a1.attempt.attemptId, { message: '2 tests failed' });
    assert.equal(f1.classification.kind, 'code_test_failure');
    assert.equal(f1.retryAllowed, true);
    assert.equal(f1.nextAction, 'retry_same_route');
    assert.equal(f1.intent?.status, 'RECONCILED_FAILED');

    const a2 = launched(await dispatch(h, 'sf-2'));
    const f2 = h.controller.classifyAndRecordFailure(h.taskId, a2.attempt.attemptId, { errorCode: 'test_failure' });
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
    assert.equal(r.storage.dispatchIntents.getByIdempotencyKeyHash('sf-3'), null, '拒否時は意図を記録しない');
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
      h.controller.classifyAndRecordFailure(h.taskId, a.attempt.attemptId, signal);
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
    h.controller.classifyAndRecordFailure(h.taskId, a1.attempt.attemptId, { errorCode: 'ETIMEDOUT' }, { internalRetryCount: 2 });
    assert.equal(h.storage.attempts.get(a1.attempt.attemptId)?.internalRetryCount, 2);

    const a2 = launched(await dispatch(h, 'ma-2'));
    assert.equal(a2.budget.counts.effectiveAttempts, 4, '1 + 2（内部）+ 1');
    h.controller.classifyAndRecordFailure(h.taskId, a2.attempt.attemptId, { message: 'lint failed' });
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
    const f = h.controller.classifyAndRecordFailure(h.taskId, a.attempt.attemptId, { rateLimitResetAt: '2026-12-18T05:00:00.000Z' });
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
  direct: { demandUpper: 100, wallClockMinutes: 100 },
  delegation: { demandUpper: 80, wallClockMinutes: 100 },
  parallel: { demandUpper: 85, wallClockMinutes: 55 },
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
    assert.equal(h.storage.runs.get(h.runId)?.status, 'RECEIVED', 'Run の状態を変えない');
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
    assert.throws(() => h.storage.transaction(() => Promise.resolve(1)), TypeError);
    h.storage.close();
  });
});

describe('空白を含むパスでのファイル DB 永続化', () => {
  it('mkdtemp("mochiya ao007 db ") 配下で書込み → close → 再オープンして読める', async () => {
    const dbPath = tempDbPath('persist');
    assert.match(dbPath, / /);
    const h = harness(dbPath);
    h.controller.transitionRun(h.runId, 'ANALYZED');
    const a = launched(await dispatch(h, 'persist-key'));
    h.controller.recordCheckpoint({ runId: h.runId, taskId: h.taskId, reason: 'persist', summary: 'checkpoint' });
    const approval = h.controller.requestApproval({ runId: h.runId, gate: 'G-RESULT' });
    h.storage.close();

    const r = reopen(dbPath);
    assert.equal(r.storage.runs.get(h.runId)?.status, 'ANALYZED');
    assert.equal(r.storage.tasks.get(h.taskId)?.objective, 'implement feature');
    assert.equal(r.storage.attempts.get(a.attempt.attemptId)?.status, 'RUNNING');
    assert.equal(r.storage.dispatchIntents.getByIdempotencyKeyHash('persist-key')?.status, 'DISPATCHED');
    assert.equal(r.storage.checkpoints.listByRun(h.runId)[0]?.reason, 'persist');
    assert.equal(r.storage.approvals.get(approval.approvalId)?.gate, 'G-RESULT');
    r.storage.close();
  });
});
