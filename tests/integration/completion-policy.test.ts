/**
 * AO-025 統合テスト: 完遂ポリシー（run-to-completion）の保留と継続 × 実ファイル SQLite の秘密値非残留。
 *
 * - 入力待ち（INPUT_REQUIRED）で保留したステップ・依存先を含む実行の後、全永続テーブル（schema の DOMAIN_TABLES すべて）と
 *   DB / WAL の生バイトに、失敗ステップの Handoff・タスク目的へ混ぜた合成秘密値が残らない。
 * - 保留一覧（返却値）と、保留で書いた固定ラベルのチェックポイントにも残らない。
 *
 * 保留経路では実際に使用枠の予約・スロット・反映台帳を作り（終了確認済みの失敗で精算）、全ドメインテーブルに 1 行以上の実データを
 * 入れた状態で検証する（空テーブルを許容しない）。保留後に予約が精算済みでタスクが RUNNING のまま残らないことも確かめる。
 *
 * 実 LLM 呼出し・プロバイダー認証・契約使用量は一切使用しない（モックと一時 DB のみ）。
 * 実行: node --test tests/integration/completion-policy.test.ts
 */
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadPolicyConfig } from '../../src/core/config/loader.ts';
import type { AgentLaunchRequest, AgentLaunchResult, AgentLookupResult, AgentRunner } from '../../src/core/contracts/ports.ts';
import type { PolicyConfig, RouteKey, TaskPacket } from '../../src/core/contracts/schemas.ts';
import { ControllerCore } from '../../src/core/controller.ts';
import { QuotaReservationManager } from '../../src/core/quota/reservation.ts';
import { AutonomousDagRunner } from '../../src/core/orchestrator/index.ts';
import type { DagStep, StepExecutionContext, StepExecutionOutcome } from '../../src/core/orchestrator/index.ts';
import { DOMAIN_TABLES, SqliteStorage } from '../../src/storage/index.ts';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const policy: PolicyConfig = loadPolicyConfig(join(repoRoot, 'config', 'policies.yaml'));
const NOW = '2026-12-18T00:00:00.000Z';
const tempDir = mkdtempSync(join(tmpdir(), 'mochiya ao025 deferral '));
after(() => rmSync(tempDir, { recursive: true, force: true }));

// 合成秘密値（実在の値ではない）
const SECRET_SIGNAL = 'synthDeferSignalSecret0123456789';
const DEFERRED_STEP_ID = 'deferred-1';
const SECRET_OBJECTIVE = 'synthDeferObjectiveSecret0123456789';
const SECRET_QUOTA = 'synthDeferQuotaSecret0123456789';
const SECRET_DRIFT = 'synthDeferDriftSecret0123456789';
const SECRET_APPROVAL = 'synthDeferApprovalSecret0123456789';
const ALL_SECRETS = [SECRET_SIGNAL, SECRET_OBJECTIVE, SECRET_QUOTA, SECRET_DRIFT, SECRET_APPROVAL];

const ROUTE: RouteKey = { providerInstanceId: 'prov-a', modelId: 'model-a', reasoningEffort: 'medium' };

class QuietRunner implements AgentRunner {
  launch(request: AgentLaunchRequest): Promise<AgentLaunchResult> {
    return Promise.resolve({ externalRunId: 'ext-1', observedRoute: request.route, startedAt: NOW });
  }
  lookup(): Promise<AgentLookupResult> {
    return Promise.resolve({ found: false, externalRunId: null, state: 'unknown', observedRoute: null });
  }
  cancel(): Promise<void> {
    return Promise.resolve();
  }
}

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

describe('AO-025: 保留（deferred）の永続化と秘密値非残留', async () => {
  const dbPath = join(tempDir, 'deferral state.sqlite');
  const storage = new SqliteStorage({ dbPath, writerLease: {} });
  const controller = new ControllerCore({ storage, policy, runner: new QuietRunner(), now: () => new Date(NOW) });
  const run = controller.createRun({ modifier: 'default' });
  controller.transitionRun(run.runId, 'ANALYZED');
  controller.transitionRun(run.runId, 'PLANNED');

  // 使用枠（予約・スロット・反映台帳）。窓の観測元に合成秘密値を混ぜ、永続化境界で伏せ字化されることを確かめる
  const quota = new QuotaReservationManager({ storage, policy, now: () => new Date(NOW) });
  const POOL = 'pool-deferral';
  const binding = { accountPoolId: POOL, modelScopedPoolIds: [] };
  quota.registerPools([{ poolId: POOL, requiredWindowIds: ['session', 'weekly_all'] }]);
  const at = (offsetSeconds: number): string => new Date(Date.parse(NOW) + offsetSeconds * 1000).toISOString();
  const window = (windowId: string, remaining: number) => ({
    poolId: POOL,
    windowId,
    kind: windowId.startsWith('weekly') ? ('weekly' as const) : ('session' as const),
    scope: 'account' as const,
    remainingPercent: remaining,
    resetsAt: at(6 * 3600),
    observedAt: at(0),
    source: `status page Authorization: Bearer ${SECRET_QUOTA}`,
    confidence: 'verified' as const,
    required: true,
    planEpoch: 0,
  });
  quota.ingestSnapshot({
    snapshotId: 'snap-deferral',
    poolId: POOL,
    planEpoch: 0,
    observedPlanIdentity: null,
    observedAt: at(0),
    source: 'fixture',
    completeness: 'full',
    schemaStatus: 'ok',
    windows: [window('session', 80), window('weekly_all', 90)],
    errors: [],
  });
  const billing = { class: 'subscription-verified' as const, verifiedAt: NOW, evidence: ['auth-status:subscription'] };
  const estimate = {
    routeId: 'prov-a::model-a::medium',
    basis: 'prior',
    sampleSize: 0,
    perWindow: ['session', 'weekly_all'].map((windowId) => ({ poolId: POOL, windowId, lowerPercent: 1, expectedPercent: 2, upperPercent: 4 })),
  };
  /** 予約 → クレーム → 起動中。終了確認後に呼び出し側が `settle` する（アダプターの責務をテスト側で再現）。 */
  const reserveAndActivate = (taskId: string): string => {
    const reserved = quota.reserve({ runId: run.runId, taskId, route: ROUTE, usagePool: binding, estimate, billing });
    if (!reserved.ok) throw new Error(`reserve failed: ${reserved.reasons.join()}`);
    const claimed = quota.claimLaunch({ reservationId: reserved.reservation.reservationId, route: ROUTE, usagePool: binding, billing, onClaimed: () => {} });
    if (!claimed.ok) throw new Error(`claim failed: ${claimed.reasons.join()}`);
    quota.markActive(reserved.reservation.reservationId);
    return reserved.reservation.reservationId;
  };

  const task = (objective: string): string => controller.createTask({ runId: run.runId, objective }).taskId;
  const steps: DagStep[] = [
    { stepId: 'ok-1', taskId: task('independent work'), dependsOn: [] },
    { stepId: DEFERRED_STEP_ID, taskId: task(`needs input Authorization: Bearer ${SECRET_OBJECTIVE}`), dependsOn: ['ok-1'] },
    { stepId: 'blocked-1', taskId: task('depends on the deferred step'), dependsOn: [DEFERRED_STEP_ID] },
    { stepId: 'ok-2', taskId: task('another independent work'), dependsOn: [] },
  ];

  let keySeq = 0;
  const reservations = new Map<string, string>();
  let deferredAttemptId = '';
  let deferredIntentId = '';
  const executor = {
    async execute(step: DagStep, _context: StepExecutionContext): Promise<StepExecutionOutcome> {
      if (step.stepId !== DEFERRED_STEP_ID) {
        // 成功したステップも予約・スロットを使い、終了後に精算する
        const ok = reserveAndActivate(step.taskId);
        quota.settle(ok);
        reservations.set(step.stepId, ok);
        return { status: 'succeeded' };
      }
      keySeq += 1;
      const reservationId = reserveAndActivate(step.taskId);
      reservations.set(step.stepId, reservationId);
      const dispatched = await controller.dispatchTaskAttempt({ runId: run.runId, taskId: step.taskId, idempotencyKey: `defer-key-${keySeq}`, route: ROUTE, packet: packet(step.taskId) });
      assert.equal(dispatched.launched, true);
      if (!dispatched.launched) throw new Error('not launched');
      deferredAttemptId = dispatched.attempt.attemptId;
      deferredIntentId = dispatched.intent.intentId;
      // 外部実行の終了が確認できた失敗なので、予約・スロットを精算してから失敗を返す（未確認なら精算しない）
      quota.settle(reservationId);
      return {
        status: 'failed',
        attemptId: dispatched.attempt.attemptId,
        // 保留できるのは定型の入力待ちだけなので、秘密値は失敗シグナルではなく失敗ステップの Handoff に混ぜる
        signal: { status: 'needs-input', message: 'Needs input.' },
        externalTerminationConfirmed: true,
        handoff: { decisions: [`Authorization: Bearer ${SECRET_SIGNAL}`], changedFiles: [], testResults: [], unresolved: [`password='${SECRET_SIGNAL}'`] },
      };
    },
  };
  const dag = new AutonomousDagRunner({
    controller,
    storage,
    policy,
    executor,
    qualityGate: { evaluate: () => Promise.reject(new Error('quality gate must not run while steps are deferred')) },
    delegationAudit: { audit: () => Promise.resolve({ violated: false, violations: [] }) },
    now: () => new Date(NOW),
  });
  const result = await dag.run({ runId: run.runId, mode: 'C', steps });

  // 外部起動の段階マーカー（dispatch_launch_stages）も記録する
  storage.recordIntentStage(deferredIntentId, NOW);
  // 実績テーブル・未帰属ドリフトも 1 行ずつ入れる（保留で書いた attempt を参照）
  storage.analytics.insertProfile({
    attemptId: deferredAttemptId,
    runId: run.runId,
    taskId: steps[1]?.taskId ?? '',
    kind: 'feature',
    complexity: 3,
    implementationLoad: 2,
    risk: 'normal',
    mode: 'C',
    reviewRequired: 'none',
    routeId: 'rt_0123456789abcdef0123456789abcdef',
    providerInstanceId: 'prov-a',
    modelId: 'model-a',
    reasoningEffort: 'medium',
    tier: 2,
    recordedAt: NOW,
  });
  storage.analytics.insertExecutionRecord({
    attemptId: deferredAttemptId,
    runId: run.runId,
    taskId: steps[1]?.taskId ?? '',
    ordinal: 1,
    kind: 'feature',
    complexity: 3,
    implementationLoad: 2,
    risk: 'normal',
    mode: 'C',
    reviewRequired: 'none',
    routeId: 'rt_0123456789abcdef0123456789abcdef',
    providerInstanceId: 'prov-a',
    modelId: 'model-a',
    reasoningEffort: 'medium',
    tier: 2,
    predicted: [{ poolId: POOL, windowId: 'session', scopeKey: '*', planEpoch: 0, expectedPercent: 2, upperPercent: 4, baselineRemainingPercent: 80, baselineObservedAt: NOW, periodResetsAt: null }],
    outcome: 'failed',
    failureKind: 'permission_or_input_required',
    startedAt: NOW,
    endedAt: NOW,
    durationSeconds: 1,
    internalRetryCount: 0,
    qualityGate: 'failed',
    tests: { pass: 0, fail: 0, notRun: 0 },
    reviewIndependence: 'unknown',
    rework: 'unknown',
    apiListPriceUsd: null,
    recordedAt: NOW,
  });
  storage.analytics.recordPolicyIfChanged({ policyVersion: 1, policyHash: 'a'.repeat(32), tuningHash: null, sections: { quota: 'b'.repeat(16) }, recordedAt: NOW });
  // 承認要求（保留は G-RESULT を要求しないため、再開後の最終承認を見越した要求を別途 1 件記録する）
  controller.requestApproval({ runId: run.runId, gate: 'G-RESULT', note: `review after resume Authorization: Bearer ${SECRET_APPROVAL}` });
  storage.decisions.insert({
    decisionId: 'decision-deferral',
    runId: run.runId,
    taskId: steps[1]?.taskId ?? '',
    attemptId: null,
    decidedAt: NOW,
    policyVersion: 1,
    catalogVersion: 'catalog-test',
    weightPreset: 'balanced',
    snapshotIds: ['snap-deferral'],
    planEpochs: { [POOL]: 0 },
    requested: { routeId: 'rt_0123456789abcdef0123456789abcdef', source: 'user' },
    selected: { planId: 'plan-1', routeIds: ['rt_0123456789abcdef0123456789abcdef'], score: 50 },
    executed: 'unobserved',
    billingPath: { class: 'subscription-verified', verification: 'verified', evidence: ['auth-status:subscription'] },
    candidates: [],
    exclusions: [],
    outcome: 'selected',
    summary: 'deferral fixture',
  });
  storage.quota.insertDrift({
    driftId: 'drift-deferral',
    poolId: POOL,
    windowId: 'session',
    scopeKey: '*',
    kind: 'unattributed-consumption',
    periodResetsAt: null,
    observedAt: NOW,
    observedDeltaPercent: 5,
    attributedPercent: 1,
    excessPercent: 4,
    snapshotId: null,
    note: `observed outside Mochiya Authorization: Bearer ${SECRET_DRIFT}`,
    recordedAt: NOW,
  });

  it('保留つきで PAUSED になり、独立ステップは完了、保留ステップのステップ ID は識別子としてそのまま返る', () => {
    assert.equal(result.status, 'paused');
    assert.equal(result.reason, 'STEPS_DEFERRED', JSON.stringify(result));
    assert.equal(storage.runs.get(run.runId)?.status, 'PAUSED');
    assert.deepEqual([...result.completedStepIds].sort(), ['ok-1', 'ok-2']);
    assert.deepEqual(
      result.deferred?.map((d) => d.reason),
      ['INPUT_REQUIRED', 'BLOCKED_BY_DEFERRED'],
    );
    assert.equal(result.deferred?.[1]?.stepId, 'blocked-1');
    assert.equal(result.deferred?.[0]?.stepId, 'deferred-1');
    assert.ok(storage.checkpoints.listByRun(run.runId).some((c) => c.reason === 'dag-paused:STEPS_DEFERRED'));
  });

  it('保留後は予約が精算済み・スロットが解放済みで、保留ステップの attempt は終了し、タスクが RUNNING のまま残らない', () => {
    const deferredStep = steps[1];
    assert.ok(deferredStep !== undefined && deferredAttemptId !== '');
    for (const reservationId of reservations.values()) {
      assert.notEqual(quota.getReservation(reservationId)?.status, 'held', '予約が保持されたまま残らない');
      assert.equal(quota.getReservation(reservationId)?.status, 'settled');
    }
    assert.equal(quota.activeSlotCount(), 0, 'スロットが残らない');
    const attempt = storage.attempts.get(deferredAttemptId);
    assert.equal(attempt?.status, 'FAILED');
    assert.notEqual(attempt?.endedAt, null);
    for (const t of storage.tasks.listByRun(run.runId)) assert.notEqual(t.status, 'RUNNING', `task ${t.taskId} must not stay RUNNING`);
    // 保留ステップの Run を再開できる（未精算の attempt が残らないので TASK_HAS_UNRESOLVED_ATTEMPT にならない）
    assert.equal(storage.attempts.listByTask(deferredStep.taskId).every((a) => a.endedAt !== null), true);
  });

  it('返却値と全ドメインテーブルのどの行にも合成秘密値が残らない', () => {
    // ステップ ID は識別子に限る（秘密値入りは INVALID_DAG で拒否）。タスク目的・失敗ステップの Handoff は永続化境界・返却値で伏せ字化される
    const returned = JSON.stringify(result);
    for (const secret of [SECRET_SIGNAL]) assert.ok(!returned.includes(secret), `result leaks ${secret}`);

    const tables = storage.inspectPersistedTablesForTest();
    assert.deepEqual(Object.keys(tables).sort(), [...DOMAIN_TABLES].sort());
    for (const table of DOMAIN_TABLES) {
      assert.ok(tables[table].length >= 1, `${table} must have at least one row (got ${tables[table].length})`);
      for (const row of tables[table]) {
        const dumped = JSON.stringify(row);
        for (const secret of ALL_SECRETS) assert.ok(!dumped.includes(secret), `${table} leaks ${secret}: ${dumped}`);
      }
    }
    // 保留で書いた記録は存在し（過剰な削除で空になっていない）、固定ラベルと件数だけを持つ
    const deferralCheckpoint = tables.checkpoints.find((r) => r['reason'] === 'dag-paused:STEPS_DEFERRED');
    assert.match(String(deferralCheckpoint?.['summary']), /^STEPS_DEFERRED: deferred=2 \(INPUT_REQUIRED=1, BLOCKED_BY_DEFERRED=1\); completed=2; work preserved$/);
    assert.ok(tables.attempts.length >= 1);
  });

  it('close 前後の DB と WAL の生バイトにも合成秘密値が無い', () => {
    const scan = (file: string): void => {
      const raw = readFileSync(file);
      for (const bytes of [raw.toString('latin1'), raw.toString('utf8')]) {
        for (const secret of ALL_SECRETS) assert.ok(!bytes.includes(secret), `${file} leaks ${secret}`);
      }
    };
    scan(dbPath);
    if (existsSync(`${dbPath}-wal`)) scan(`${dbPath}-wal`);
    storage.close();
    scan(dbPath);
    for (const file of [`${dbPath}-wal`, `${dbPath}-shm`].filter((f) => existsSync(f))) scan(file);
  });
});
