/**
 * AO-010 Wave 1B 単体テスト: 使用制限フェイルオーバー・タスク DAG ランナー・親モデル切替・再起動復旧。
 *
 * - フェイルオーバー: 作業保全チェックポイント + 該当プールの一時除外 + 別サブスクプールへの安全切替、
 *   paid-api / unknown 課金しか無い場合の PAUSED、汎用クラッシュの非誤認、合算リトライ上限、終了未確認時の排他保持
 * - 親モデル切替: アイドル時の checkpoint → configure → send、非アイドル即拒否（デッドロックなし）、切替上限、実行後ルート不一致停止
 * - DAG: Mode D 自動抑止フォールバック、循環拒否、並列上限、承認ゲート、再委譲事後監査、品質ゲート、モード遷移
 * - 再起動復旧の二重起動ゼロ
 *
 * プール・モデル・プロバイダー ID はすべて匿名の合成値。実 LLM・認証・使用量は使わない（モックと :memory: / 一時 DB のみ）。
 * 実行: node --test tests/unit/failover-and-dag-runner.test.ts
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadPolicyConfig } from '../../src/core/config/loader.ts';
import type { AgentLaunchRequest, AgentLaunchResult, AgentLookupResult, AgentRunner, QuotaSource } from '../../src/core/contracts/ports.ts';
import type {
  ApprovalGateId,
  ConsumptionEstimate,
  ExecutionPlanCandidate,
  Handoff,
  PolicyConfig,
  PoolSnapshot,
  QuotaWindow,
  RouteKey,
  TaskPacket,
} from '../../src/core/contracts/schemas.ts';
import { ControllerCore } from '../../src/core/controller.ts';
import { redactReturnedText } from '../../src/core/orchestrator/dag-runner.ts';
import { handleQuotaFailover, unsafeBillingReasons } from '../../src/core/failover/index.ts';
import type { QuotaFailoverInput } from '../../src/core/failover/index.ts';
import {
  AutonomousDagRunner,
  DEFAULT_HANDOFF_PROMPT_MAX_CHARS,
  PARENT_MODEL_SWITCH_REASON,
  PARENT_SWITCH_ROUTE_MISMATCH_REASON,
  buildPortableHandoffPrompt,
  hasEmbeddedSecret,
  isValidStepId,
  switchParentModel,
  validateDag,
} from '../../src/core/orchestrator/index.ts';
import type {
  DagRunResult,
  DagStep,
  DelegationAuditCheckPort,
  ParentThreadControlPort,
  ParentThreadState,
  QualityGateCheckPort,
  QualityGateContext,
  QualityGateVerdict,
  StepExecutionContext,
  StepExecutionOutcome,
  StepExecutorPort,
  StepHandoff,
  WorktreeEligibility,
} from '../../src/core/orchestrator/index.ts';
import { LEAK_FRAGMENTS, MATRIX_VALUE_FORMS, matrixInputs } from './redaction-context-matrix-cases.ts';
import { GRAMMAR_CASES, GRAMMAR_KEEP_CASES, KEY_SCHEME_CONTINUATION_CASES } from './redaction-value-grammar-cases.ts';
import { redactText } from '../../src/core/redaction/redact.ts';
import { QuotaRefreshCoordinator } from '../../src/core/quota/cache.ts';
import { classifyFailure, isDeferrableInputWait } from '../../src/core/recovery/failure-classifier.ts';
import type { FailureSignal } from '../../src/core/recovery/failure-classifier.ts';
import { QuotaReservationManager } from '../../src/core/quota/reservation.ts';
import { displayRouteId } from '../../src/core/router/router.ts';
import type { RouterRoute, RouterTask } from '../../src/core/router/router.ts';
import { SqliteStorage } from '../../src/storage/index.ts';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const policy: PolicyConfig = loadPolicyConfig(join(repoRoot, 'config', 'policies.yaml'));
const T0 = Date.parse('2026-12-18T00:00:00.000Z');
const iso = (offsetSeconds: number): string => new Date(T0 + offsetSeconds * 1000).toISOString();
const now = (): Date => new Date(T0);
const SECRET = 'synthFailoverSecretValue1234567890';

const tempDirs: string[] = [];
after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// モック
// ---------------------------------------------------------------------------

class MockRunner implements AgentRunner {
  readonly launches: AgentLaunchRequest[] = [];
  readonly lookups: string[] = [];
  behavior: 'ok' | 'throw' = 'ok';

  launch(request: AgentLaunchRequest): Promise<AgentLaunchResult> {
    this.launches.push(request);
    if (this.behavior === 'throw') return Promise.reject(new Error(`socket hang up Authorization: Bearer ${SECRET}`));
    return Promise.resolve({ externalRunId: `ext-${this.launches.length}`, observedRoute: request.route, startedAt: iso(0) });
  }

  lookup(idempotencyKeyHash: string): Promise<AgentLookupResult> {
    this.lookups.push(idempotencyKeyHash);
    return Promise.resolve({ found: true, externalRunId: 'ext-recovered', state: 'running', observedRoute: null });
  }

  cancel(): Promise<void> {
    return Promise.resolve();
  }
}

// ---------------------------------------------------------------------------
// フィクスチャ
// ---------------------------------------------------------------------------

const WINDOWS = ['session', 'weekly'] as const;

function w(windowId: string, remaining: number): Omit<QuotaWindow, 'poolId'> {
  return {
    windowId,
    kind: windowId === 'weekly' ? 'weekly' : 'session',
    scope: 'account',
    remainingPercent: remaining,
    resetsAt: iso(6 * 3600),
    observedAt: iso(0),
    source: 'synthetic-source',
    confidence: 'verified',
    required: false,
    planEpoch: 0,
  };
}

let seq = 0;
function snapshot(poolId: string, remaining = 80): PoolSnapshot {
  seq += 1;
  return {
    snapshotId: `snap-f-${seq}`,
    poolId,
    planEpoch: 0,
    observedPlanIdentity: null,
    observedAt: iso(0),
    source: 'synthetic-source',
    completeness: 'full',
    schemaStatus: 'ok',
    windows: WINDOWS.map((id) => ({ ...w(id, remaining), poolId })),
    errors: [],
  };
}

function route(providerInstanceId: string, modelId: string, poolId: string, billing?: RouterRoute['billing']): RouterRoute {
  const key: RouteKey = { providerInstanceId, modelId, reasoningEffort: 'high' };
  return {
    ...key,
    routeId: displayRouteId(key),
    providerOptions: { effort: 'high' },
    usagePool: { accountPoolId: poolId, modelScopedPoolIds: [] },
    billing: billing ?? { class: 'subscription-verified', evidence: ['auth-status:subscription'], verifiedAt: iso(0) },
    allowedInvocations: ['interactive'],
    profile: { tier: 3, capabilities: ['db', 'ui'], suitabilityPriors: { feature: 50 }, providerInstanceId },
    catalogVersion: 'catalog-test',
    availability: { inLiveCatalog: true, providerEnabled: true, authenticated: true, optionValuesSupported: true },
  };
}

function keyOf(r: RouteKey): RouteKey {
  return { providerInstanceId: r.providerInstanceId, modelId: r.modelId, reasoningEffort: r.reasoningEffort };
}

function estimate(r: RouterRoute): ConsumptionEstimate {
  return {
    routeId: r.routeId,
    basis: 'prior',
    sampleSize: 0,
    perWindow: WINDOWS.map((windowId) => ({
      poolId: r.usagePool.accountPoolId ?? 'none',
      windowId,
      lowerPercent: 1,
      expectedPercent: 2,
      upperPercent: 4,
    })),
  };
}

function plan(r: RouterRoute): ExecutionPlanCandidate {
  return {
    planId: `plan-${r.providerInstanceId}`,
    mode: 'A',
    maxConcurrentChildren: 0,
    steps: [{ stepId: `step-${r.providerInstanceId}`, role: 'implement', routeId: r.routeId, estimate: estimate(r), expectedMinutes: 10, dependsOn: [] }],
  };
}

const ROUTER_TASK: RouterTask = { kind: 'feature', risk: 'normal', minTier: 2, requiredCapabilities: [], invocation: 'interactive' };

const R_A = route('prov-a', 'model-a', 'pool-a');
const R_B = route('prov-b', 'model-b', 'pool-b');
const R_PAID = route('prov-paid', 'model-a', 'pool-paid', { class: 'paid-api', evidence: ['init.apiKeySource=api-key'], verifiedAt: iso(0), budgetCapConfigured: true });
const R_UNKNOWN = route('prov-unk', 'model-x', 'pool-unk', { class: 'unknown', evidence: [], verifiedAt: null });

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
  quotaManager: QuotaReservationManager;
  runId: string;
  policy: PolicyConfig;
}

function harness(opts: { policy?: PolicyConfig; dbPath?: string; runStatus?: 'PLANNED' | 'RUNNING' } = {}): Harness {
  const p = opts.policy ?? policy;
  const storage = new SqliteStorage({ dbPath: opts.dbPath ?? ':memory:' });
  const runner = new MockRunner();
  const controller = new ControllerCore({ storage, policy: p, runner, now });
  const quotaManager = new QuotaReservationManager({ storage, policy: p, now });
  quotaManager.registerPools(['pool-a', 'pool-b', 'pool-paid', 'pool-unk'].map((poolId) => ({ poolId, requiredWindowIds: [...WINDOWS] })));
  for (const poolId of ['pool-a', 'pool-b', 'pool-paid', 'pool-unk']) quotaManager.ingestSnapshot(snapshot(poolId));
  const run = controller.createRun({ modifier: 'default' });
  controller.transitionRun(run.runId, 'ANALYZED');
  controller.transitionRun(run.runId, 'PLANNED');
  if (opts.runStatus === 'RUNNING') {
    controller.transitionRun(run.runId, 'RESERVED');
    controller.transitionRun(run.runId, 'RUNNING');
  }
  return { storage, runner, controller, quotaManager, runId: run.runId, policy: p };
}

let keySeq = 0;
async function dispatch(h: Harness, taskId: string, r: RouteKey, internalRetryCount = 0): Promise<string> {
  keySeq += 1;
  const res = await h.controller.dispatchTaskAttempt({
    runId: h.runId,
    taskId,
    idempotencyKey: `key-${keySeq}`,
    route: keyOf(r),
    packet: packet(taskId),
    internalRetryCount,
  });
  assert.equal(res.launched, true, JSON.stringify(res));
  if (!res.launched) throw new Error('not launched');
  return res.attempt.attemptId;
}

const QUOTA_SIGNAL = { errorCode: 'rate_limit_exceeded', rateLimitResetAt: iso(3600), message: `429 Authorization: Bearer ${SECRET}` };

function failoverInput(h: Harness, taskId: string, attemptId: string, extra: Partial<QuotaFailoverInput> = {}): QuotaFailoverInput {
  return {
    runId: h.runId,
    taskId,
    attemptId,
    signal: QUOTA_SIGNAL,
    externalTerminationConfirmed: true,
    affectedPoolId: 'pool-a',
    routes: [R_A, R_B],
    plans: [plan(R_A), plan(R_B)],
    routerTask: ROUTER_TASK,
    catalogVersion: 'catalog-test',
    storage: h.storage,
    policy: h.policy,
    quotaManager: h.quotaManager,
    controller: h.controller,
    now,
    ...extra,
  };
}

function allPersistedText(h: Harness): string {
  return JSON.stringify([h.storage.checkpoints.listByRun(h.runId), h.storage.decisions.listByRun(h.runId), h.storage.approvals.listByRun(h.runId)]);
}

// ---------------------------------------------------------------------------
// フェイルオーバー
// ---------------------------------------------------------------------------

describe('handleQuotaFailover: 使用制限時の安全フェイルオーバー', () => {
  it('quota_rate_limit で作業保全チェックポイントを残し、枯渇プールを providerBlocked にして別サブスクプールへ切替する', async () => {
    const h = harness({ runStatus: 'RUNNING' });
    const task = h.controller.createTask({ runId: h.runId, objective: 'implement' });
    const attemptId = await dispatch(h, task.taskId, R_A);
    // 実枠の再取得（1 つは取得成功、1 つは例外。例外は飲み込む）
    const refresher = new QuotaRefreshCoordinator({ quota: h.policy.quota, sink: (snaps) => snaps.forEach((s) => h.quotaManager.ingestSnapshot(s)), now });
    const okSource: QuotaSource = { sourceId: 'src-b', fetchSnapshots: () => Promise.resolve([snapshot('pool-b', 70)]) };
    const badSource: QuotaSource = { sourceId: 'src-a', fetchSnapshots: () => Promise.reject(new Error(`boom token=${SECRET}`)) };

    const res = await handleQuotaFailover(failoverInput(h, task.taskId, attemptId, { refresher, quotaSources: [okSource, badSource] }));

    assert.equal(res.action, 'reroute');
    if (res.action !== 'reroute') return;
    assert.deepEqual(res.nextRoute, keyOf(R_B));
    assert.equal(res.blockedPoolId, 'pool-a');
    assert.equal(res.preservedCheckpoint.reason, 'quota-failover-reroute');
    assert.equal(res.runStatus, 'REPLAN');
    assert.equal(res.budget.allowed, true);
    assert.deepEqual(res.refreshes.map((r) => r.status), ['fetched', 'failed']);
    const pool = h.quotaManager.getPool('pool-a');
    assert.equal(pool?.providerBlocked, true);
    assert.equal(pool?.blockedUntil, iso(3600));
    assert.equal(h.quotaManager.getPool('pool-b')?.providerBlocked, false);
    assert.equal(h.storage.attempts.get(attemptId)?.status, 'FAILED');
    assert.equal(h.storage.attempts.get(attemptId)?.failureKind, 'quota_rate_limit');
    assert.ok(h.storage.checkpoints.listByRun(h.runId).some((c) => c.reason === 'quota-failover-reroute'));
    // 代替ルートで次の attempt を起動できる（REPLAN は起動可能な状態）
    await dispatch(h, task.taskId, res.nextRoute);
    assert.ok(!allPersistedText(h).includes(SECRET), '秘密値が永続化されていない');
    assert.ok(!JSON.stringify(res).includes(SECRET), '秘密値が返却されていない');
    h.storage.close();
  });

  it('代替が paid-api（allowPaidApi: false）と unknown 課金しか無ければ自動切替せず PAUSED（NO_SAFE_SUBSCRIPTION_POOL）', async () => {
    const h = harness({ runStatus: 'RUNNING' });
    const task = h.controller.createTask({ runId: h.runId, objective: 'implement' });
    const attemptId = await dispatch(h, task.taskId, R_A);
    const routes = [R_A, R_PAID, R_UNKNOWN];
    const res = await handleQuotaFailover(failoverInput(h, task.taskId, attemptId, { routes, plans: routes.map(plan) }));

    assert.equal(res.action, 'paused');
    if (res.action !== 'paused') return;
    assert.equal(res.reason, 'NO_SAFE_SUBSCRIPTION_POOL');
    assert.equal(res.runStatus, 'PAUSED');
    assert.equal(res.preservedCheckpoint.reason, 'failover-paused-no-safe-pool');
    const reasons = res.exclusions.map((e) => `${e.routeId}=${e.filter}:${e.reason}`);
    assert.ok(reasons.includes(`${R_PAID.routeId}=HF-2:billing-paid-api-not-allowed`), reasons.join(' | '));
    assert.ok(reasons.includes(`${R_UNKNOWN.routeId}=HF-2:billing-unknown`), reasons.join(' | '));
    assert.equal(h.storage.runs.get(h.runId)?.status, 'PAUSED');
    assert.equal(h.quotaManager.getPool('pool-a')?.providerBlocked, true);
    h.storage.close();
  });

  it('allowPaidApi: true でも unknown 課金へは退避しない（二重確認でも拒否）', async () => {
    const paidPolicy: PolicyConfig = { ...policy, allowPaidApi: true };
    const h = harness({ runStatus: 'RUNNING', policy: paidPolicy });
    const task = h.controller.createTask({ runId: h.runId, objective: 'implement' });
    const attemptId = await dispatch(h, task.taskId, R_A);
    const routes = [R_A, R_UNKNOWN];
    const res = await handleQuotaFailover(failoverInput(h, task.taskId, attemptId, { routes, plans: routes.map(plan) }));
    assert.equal(res.action, 'paused');
    // 二重確認ヘルパー単体: unknown・未登録ルート・未許可 paid-api を拒否し、サブスクと許可済み paid-api を通す
    assert.deepEqual(unsafeBillingReasons(plan(R_UNKNOWN), [R_UNKNOWN], paidPolicy, now()), ['unsafe-billing:billing-unknown']);
    assert.deepEqual(unsafeBillingReasons(plan(R_B), [], paidPolicy, now()), ['unsafe-billing:route-unknown']);
    assert.deepEqual(unsafeBillingReasons(plan(R_PAID), [R_PAID], policy, now()), ['unsafe-billing:billing-paid-api-not-allowed']);
    assert.deepEqual(unsafeBillingReasons(plan(R_PAID), [R_PAID], paidPolicy, now()), []);
    assert.deepEqual(unsafeBillingReasons(plan(R_B), [R_B], policy, now()), []);
    h.storage.close();
  });

  it('汎用クラッシュ（unknown）を quota_rate_limit と誤認せず、切替もプール除外もしない', async () => {
    for (const signal of [{ exitCode: 1, message: 'Segmentation fault (core dumped)' }, { exitCode: 1, rateLimitResetAt: iso(600) }]) {
      const h = harness({ runStatus: 'RUNNING' });
      const task = h.controller.createTask({ runId: h.runId, objective: 'implement' });
      const attemptId = await dispatch(h, task.taskId, R_A);
      const res = await handleQuotaFailover(failoverInput(h, task.taskId, attemptId, { signal }));
      assert.equal(res.action, 'inspect');
      assert.equal(res.classification.kind, 'unknown');
      if (res.action !== 'inspect') return;
      assert.equal(res.runStatus, 'PAUSED');
      assert.equal(res.preservedCheckpoint.reason, 'failover-inspect-unknown');
      assert.equal(h.quotaManager.getPool('pool-a')?.providerBlocked, false);
      assert.ok(!h.storage.checkpoints.listByRun(h.runId).some((c) => c.reason === 'quota-failover-reroute'));
      h.storage.close();
    }
  });

  it('ControllerCore 試行回数 + T3 内部再試行回数 + replanCount の合算が上限を超えたら停止する', async () => {
    // 対照: 内部再試行なし・replan 1 回なら切替できる
    const control = harness({ runStatus: 'RUNNING' });
    for (const s of ['REPLAN', 'PLANNED', 'RESERVED', 'RUNNING'] as const) control.controller.transitionRun(control.runId, s);
    const ct = control.controller.createTask({ runId: control.runId, objective: 'implement' });
    const ca = await dispatch(control, ct.taskId, R_A);
    assert.equal((await handleQuotaFailover(failoverInput(control, ct.taskId, ca))).action, 'reroute');
    control.storage.close();

    // 内部再試行 2 回: (1 + 2) + replan 1 + 次の 1 = 5 > maxAttemptsPerTask 4
    const h = harness({ runStatus: 'RUNNING' });
    for (const s of ['REPLAN', 'PLANNED', 'RESERVED', 'RUNNING'] as const) h.controller.transitionRun(h.runId, s);
    const task = h.controller.createTask({ runId: h.runId, objective: 'implement' });
    const attemptId = await dispatch(h, task.taskId, R_A);
    const res = await handleQuotaFailover(failoverInput(h, task.taskId, attemptId, { internalRetryCount: 2 }));
    assert.equal(res.action, 'retry_limit_exceeded');
    if (res.action !== 'retry_limit_exceeded') return;
    assert.equal(res.budget.exceededLimit, 'maxAttemptsPerTask');
    assert.equal(res.budget.counts.effectiveAttempts, 5);
    assert.equal(res.runStatus, 'PAUSED');
    assert.equal(res.preservedCheckpoint.reason, 'failover-retry-limit-exceeded');
    // 内部再試行回数は失敗 attempt に永続化され、再起動後も合算に残る
    assert.equal(h.storage.attempts.get(attemptId)?.internalRetryCount, 2);
    h.storage.close();
  });

  it('同一失敗の累積（maxSameFailureRetries）超過でも停止する', async () => {
    const h = harness({ runStatus: 'RUNNING' });
    const task = h.controller.createTask({ runId: h.runId, objective: 'implement' });
    const first = await dispatch(h, task.taskId, R_A);
    const r1 = await handleQuotaFailover(failoverInput(h, task.taskId, first));
    assert.equal(r1.action, 'reroute');
    if (r1.action !== 'reroute') return;
    const second = await dispatch(h, task.taskId, r1.nextRoute);
    const r2 = await handleQuotaFailover(failoverInput(h, task.taskId, second, { affectedPoolId: 'pool-b' }));
    assert.equal(r2.action, 'retry_limit_exceeded');
    if (r2.action === 'retry_limit_exceeded') assert.equal(r2.budget.exceededLimit, 'maxSameFailureRetries');
    h.storage.close();
  });

  it('終了未確認（externalTerminationConfirmed: false）では予約・排他を解放せず await_termination を返す', async () => {
    const h = harness({ runStatus: 'RUNNING' });
    const task = h.controller.createTask({ runId: h.runId, objective: 'implement' });
    const reserved = h.quotaManager.reserve({
      runId: h.runId,
      taskId: task.taskId,
      route: keyOf(R_A),
      usagePool: R_A.usagePool,
      estimate: estimate(R_A),
      billing: R_A.billing,
    });
    assert.equal(reserved.ok, true, JSON.stringify(reserved));
    if (!reserved.ok) return;
    const attemptId = await dispatch(h, task.taskId, R_A);

    const res = await handleQuotaFailover(failoverInput(h, task.taskId, attemptId, { externalTerminationConfirmed: false }));
    assert.equal(res.action, 'await_termination');
    assert.equal(res.classification.kind, 'quota_rate_limit');
    const attempt = h.storage.attempts.get(attemptId);
    assert.equal(attempt?.endedAt, null);
    assert.notEqual(attempt?.status, 'FAILED');
    assert.equal(h.quotaManager.getReservation(reserved.reservation.reservationId)?.status, 'held');
    assert.equal(h.quotaManager.getPool('pool-a')?.providerBlocked, false, '終了確認前は切替判断をしない');
    assert.notEqual(h.storage.runs.get(h.runId)?.status, 'REPLAN');
    // タスク排他を保持している
    const again = await h.controller.dispatchTaskAttempt({ runId: h.runId, taskId: task.taskId, idempotencyKey: 'key-again', route: keyOf(R_B), packet: packet(task.taskId) });
    assert.equal(again.launched, false);
    if (!again.launched) assert.equal(again.reason, 'TASK_HAS_UNRESOLVED_ATTEMPT');
    h.storage.close();
  });
});

// ---------------------------------------------------------------------------
// 親モデル切替
// ---------------------------------------------------------------------------

class FakeThreadControl implements ParentThreadControlPort {
  readonly calls: string[] = [];
  readonly messages: string[] = [];
  state: ParentThreadState = { status: 'idle', activeRunId: null, pendingRequestCount: 0, runtimeMode: 'approval-required', providerInstanceId: 'prov-a', model: 'model-a' };
  configureMatched = true;
  sendMatched = true;
  observed: RouteKey | null = null;

  show(): Promise<ParentThreadState> {
    this.calls.push('show');
    return Promise.resolve({ ...this.state });
  }

  configure(): Promise<{ routeMatched: boolean }> {
    this.calls.push('configure');
    return Promise.resolve({ routeMatched: this.configureMatched });
  }

  send(_threadId: string, input: { message: string; route: RouteKey }): Promise<{ status: string; routeMatched: boolean; observedRoute: RouteKey | null }> {
    this.calls.push('send');
    this.messages.push(input.message);
    return Promise.resolve({ status: 'running', routeMatched: this.sendMatched, observedRoute: this.observed ?? input.route });
  }
}

const HANDOFF: Handoff = {
  decisions: ['Use outbox before launch', `Rotate credential Authorization: Bearer ${SECRET}`],
  changedFiles: ['src/core/orchestrator/dag-runner.ts'],
  testResults: [
    { command: 'npm run test:unit', result: 'pass' },
    { command: 'npm run test:integration', result: 'not-run' },
    { command: 'npm run typecheck', result: 'fail', evidence: 'TS2345' },
  ],
  unresolved: ['Confirm worktree cleanup policy'],
};

describe('親モデル切替（外部 Controller 主導）', () => {
  function switchInput(h: Harness, threadControl: ParentThreadControlPort) {
    return {
      runId: h.runId,
      threadId: 'thread-parent',
      targetRoute: keyOf(R_B),
      providerOptions: { effort: 'high' },
      handoff: HANDOFF,
      objective: 'finish AO-010',
      controller: h.controller,
      storage: h.storage,
      policy: h.policy,
      threadControl,
    };
  }

  it('アイドル時は checkpoint 保存 → configure → Portable Handoff 再提示 send の順で成功する', async () => {
    const h = harness({ runStatus: 'RUNNING' });
    const tc = new FakeThreadControl();
    const res = await switchParentModel(switchInput(h, tc));
    assert.equal(res.ok, true, JSON.stringify(res));
    if (!res.ok) return;
    assert.deepEqual(tc.calls, ['show', 'configure', 'send']);
    assert.equal(res.checkpoint.reason, PARENT_MODEL_SWITCH_REASON);
    assert.equal(res.switchCount, 1);
    const message = tc.messages[0] ?? '';
    assert.match(message, /重要な決定/);
    assert.match(message, /Use outbox before launch/);
    assert.match(message, /未解決事項[\s\S]*Confirm worktree cleanup policy/);
    assert.match(message, /\[NOT-RUN\] npm run test:integration/);
    assert.match(message, /\[FAIL\] npm run typecheck/);
    assert.match(message, /src\/core\/orchestrator\/dag-runner\.ts/);
    assert.ok(!message.includes(SECRET), 'ハンドオフ再提示は伏せ字化済み');
    assert.ok(!allPersistedText(h).includes(SECRET), 'チェックポイントは伏せ字化済み');
    h.storage.close();
  });

  it('非アイドルなら自己待機せず即拒否する（configure / send を呼ばず、チェックポイントも残さない）', async () => {
    for (const state of [
      { activeRunId: 'turn-1' },
      { pendingRequestCount: 1 },
      { status: 'running' },
    ] satisfies Array<Partial<ParentThreadState>>) {
      const h = harness({ runStatus: 'RUNNING' });
      const tc = new FakeThreadControl();
      tc.state = { ...tc.state, ...state };
      const res = await switchParentModel(switchInput(h, tc));
      assert.equal(res.ok, false);
      if (res.ok) return;
      assert.equal(res.reason, 'THREAD_NOT_IDLE');
      assert.deepEqual(tc.calls, ['show']);
      assert.equal(h.storage.checkpoints.listByRun(h.runId).filter((c) => c.reason === PARENT_MODEL_SWITCH_REASON).length, 0);
      assert.equal(h.storage.runs.get(h.runId)?.status, 'RUNNING');
      h.storage.close();
    }
  });

  it('累積切替が maxModelSwitches に達したら事前拒否する（show も呼ばない）', async () => {
    const h = harness({ runStatus: 'RUNNING' });
    const tc = new FakeThreadControl();
    for (let i = 0; i < h.policy.maxModelSwitches; i += 1) assert.equal((await switchParentModel(switchInput(h, tc))).ok, true);
    const callsBefore = tc.calls.length;
    const res = await switchParentModel(switchInput(h, tc));
    assert.equal(res.ok, false);
    if (!res.ok) assert.equal(res.reason, 'MODEL_SWITCH_LIMIT_EXCEEDED');
    assert.equal(tc.calls.length, callsBefore);
    h.storage.close();
  });

  it('send 後の実行先が要求と不一致なら停止チェックポイントを残して Run を PAUSED にする', async () => {
    const h = harness({ runStatus: 'RUNNING' });
    const tc = new FakeThreadControl();
    tc.sendMatched = false;
    tc.observed = keyOf(R_A);
    const res = await switchParentModel(switchInput(h, tc));
    assert.equal(res.ok, false);
    if (res.ok) return;
    assert.equal(res.reason, 'ROUTE_MISMATCH');
    assert.equal(res.stage, 'send');
    assert.equal(res.haltCheckpoint?.reason, PARENT_SWITCH_ROUTE_MISMATCH_REASON);
    assert.equal(res.runStatus, 'PAUSED');
    assert.equal(h.storage.runs.get(h.runId)?.status, 'PAUSED');
    h.storage.close();
  });

  it('configure でルート不一致なら send せずに停止する', async () => {
    const h = harness({ runStatus: 'RUNNING' });
    const tc = new FakeThreadControl();
    tc.configureMatched = false;
    const res = await switchParentModel(switchInput(h, tc));
    assert.equal(res.ok, false);
    if (!res.ok) assert.equal(res.stage, 'configure');
    assert.deepEqual(tc.calls, ['show', 'configure']);
    assert.equal(h.storage.runs.get(h.runId)?.status, 'PAUSED');
    h.storage.close();
  });

  it('Portable Handoff は上限（既定 12,000 文字）内に収め、省略件数を示す', () => {
    const big: Handoff = {
      decisions: Array.from({ length: 400 }, (_, i) => `decision ${i} ${'x'.repeat(80)}`),
      changedFiles: Array.from({ length: 400 }, (_, i) => `src/file-${i}.ts`),
      testResults: [{ command: 'npm test', result: 'not-run' }],
      unresolved: ['open question'],
    };
    const out = buildPortableHandoffPrompt(big);
    assert.ok(out.prompt.length <= DEFAULT_HANDOFF_PROMPT_MAX_CHARS, String(out.prompt.length));
    assert.equal(out.truncated, true);
    assert.ok(out.omitted.decisions > 0);
    assert.match(out.prompt, /open question/, '未解決事項は変更ファイルより優先して残す');
    assert.match(out.prompt, /NOT-RUN/);
    assert.match(out.prompt, /件は上限のため省略/);
  });
});

// ---------------------------------------------------------------------------
// DAG ランナー
// ---------------------------------------------------------------------------

class FakeExecutor implements StepExecutorPort {
  readonly calls: Array<{ stepId: string; context: StepExecutionContext }> = [];
  active = 0;
  maxActive = 0;
  handler: (step: DagStep, context: StepExecutionContext) => Promise<StepExecutionOutcome> | StepExecutionOutcome = () => ({ status: 'succeeded' });

  async execute(step: DagStep, context: StepExecutionContext): Promise<StepExecutionOutcome> {
    this.calls.push({ stepId: step.stepId, context });
    this.active += 1;
    this.maxActive = Math.max(this.maxActive, this.active);
    try {
      await new Promise((r) => setTimeout(r, 5));
      return await this.handler(step, context);
    } finally {
      this.active -= 1;
    }
  }
}

class FakeQualityGate implements QualityGateCheckPort {
  verdict: QualityGateVerdict = { passed: true, reasons: [] };
  calls = 0;
  lastContext: QualityGateContext | null = null;
  evaluate(context?: QualityGateContext): Promise<QualityGateVerdict> {
    this.calls += 1;
    this.lastContext = context ?? null;
    return Promise.resolve(this.verdict);
  }
}

class FakeAudit implements DelegationAuditCheckPort {
  readonly audited: string[] = [];
  violateOn = new Set<string>();
  audit(context: { step: DagStep }): Promise<{ violated: boolean; violations: string[] }> {
    this.audited.push(context.step.stepId);
    const violated = this.violateOn.has(context.step.stepId);
    return Promise.resolve({ violated, violations: violated ? [`delegate_task call detected token=${SECRET}`] : [] });
  }
}

interface DagHarness extends Harness {
  executor: FakeExecutor;
  gate: FakeQualityGate;
  audit: FakeAudit;
  dag: AutonomousDagRunner;
}

function dagHarness(opts: { policy?: PolicyConfig; eligibility?: WorktreeEligibility | null; failover?: boolean } = {}): DagHarness {
  const h = harness(opts.policy === undefined ? {} : { policy: opts.policy });
  const executor = new FakeExecutor();
  const gate = new FakeQualityGate();
  const audit = new FakeAudit();
  const eligibility = opts.eligibility === undefined ? { eligible: true, suppressions: [] } : opts.eligibility;
  const dag = new AutonomousDagRunner({
    controller: h.controller,
    storage: h.storage,
    policy: h.policy,
    executor,
    qualityGate: gate,
    delegationAudit: audit,
    ...(eligibility === null ? {} : { worktreePrecheck: { checkEligibility: () => Promise.resolve(eligibility) } }),
    ...(opts.failover === true ? { failover: { storage: h.storage, quotaManager: h.quotaManager } } : {}),
    now,
  });
  return { ...h, executor, gate, audit, dag };
}

function independentSteps(h: Harness, n: number): DagStep[] {
  return Array.from({ length: n }, (_, i) => ({
    stepId: `s${i + 1}`,
    taskId: h.controller.createTask({ runId: h.runId, objective: `unit ${i + 1}` }).taskId,
    dependsOn: [],
  }));
}

function chain(h: Harness, n: number): DagStep[] {
  return independentSteps(h, n).map((s, i) => ({ ...s, dependsOn: i === 0 ? [] : [`s${i}`] }));
}

describe('AutonomousDagRunner: DAG 検証・並列上限・Mode D 抑止', () => {
  it('循環依存・未知依存・重複 stepId を事前拒否する（実行も状態遷移もしない）', async () => {
    const h = dagHarness();
    const t = h.controller.createTask({ runId: h.runId, objective: 'x' }).taskId;
    const cases: DagStep[][] = [
      [{ stepId: 'a', taskId: t, dependsOn: ['b'] }, { stepId: 'b', taskId: t, dependsOn: ['a'] }],
      [{ stepId: 'a', taskId: t, dependsOn: ['missing'] }],
      [{ stepId: 'a', taskId: t, dependsOn: [] }, { stepId: 'a', taskId: t, dependsOn: [] }],
      [{ stepId: 'a', taskId: t, dependsOn: ['a'] }],
    ];
    for (const steps of cases) {
      const res = await h.dag.run({ runId: h.runId, mode: 'C', steps });
      assert.equal(res.status, 'rejected');
      assert.equal(res.reason, 'INVALID_DAG');
    }
    const cyclic = validateDag(cases[0] ?? []);
    assert.equal(cyclic.ok, false);
    if (!cyclic.ok) assert.match(cyclic.errors.join(' '), /^cycle:a,b$/);
    assert.equal(h.executor.calls.length, 0);
    assert.equal(h.storage.runs.get(h.runId)?.status, 'PLANNED');
    h.storage.close();
  });

  it('依存順を守って実行し、品質ゲート通過で SUCCEEDED', async () => {
    const h = dagHarness();
    const steps = independentSteps(h, 3).map((s) => (s.stepId === 's3' ? { ...s, dependsOn: ['s1', 's2'] } : s));
    const res = await h.dag.run({ runId: h.runId, mode: 'C', steps });
    assert.equal(res.status, 'succeeded', JSON.stringify(res));
    assert.equal(h.executor.calls.at(-1)?.stepId, 's3');
    assert.deepEqual(h.audit.audited.sort(), ['s1', 's2', 's3']);
    assert.equal(h.gate.calls, 1);
    assert.equal(h.storage.runs.get(h.runId)?.status, 'SUCCEEDED');
    h.storage.close();
  });

  it('Mode D の並列度は policy 既定 2、設定上限 3 を超えない', async () => {
    const h2 = dagHarness();
    const r2 = await h2.dag.run({ runId: h2.runId, mode: 'D', steps: independentSteps(h2, 5) });
    assert.equal(r2.status, 'succeeded');
    assert.equal(r2.concurrencyLimit, 2);
    assert.equal(h2.executor.maxActive, 2);
    h2.storage.close();

    const h3 = dagHarness({ policy: { ...policy, maxChildConcurrency: 3 } });
    const r3 = await h3.dag.run({ runId: h3.runId, mode: 'D', steps: independentSteps(h3, 6) });
    assert.equal(r3.status, 'succeeded');
    assert.equal(h3.executor.maxActive, 3);
    h3.storage.close();

    // スキーマを迂回した過大な設定値でも絶対上限 3 に丸める
    const h9 = dagHarness({ policy: { ...policy, maxChildConcurrency: 9 } });
    assert.equal(h9.dag.concurrencyFor('D'), 3);
    assert.equal(h9.dag.concurrencyFor('C'), 1);
    h9.storage.close();
  });

  it('Mode D の worktree 事前検査が不適格なら抑止チェックポイントを残して並列度 1（Mode C 相当）へ降格する', async () => {
    for (const eligibility of [{ eligible: false, suppressions: ['DIRTY_BASE_REPO' as const] }, null]) {
      const h = dagHarness({ eligibility });
      const res = await h.dag.run({ runId: h.runId, mode: 'D', steps: independentSteps(h, 4) });
      assert.equal(res.status, 'succeeded');
      assert.equal(res.effectiveMode, 'C');
      assert.equal(res.concurrencyLimit, 1);
      assert.equal(h.executor.maxActive, 1);
      assert.ok(h.executor.calls.every((c) => c.context.mode === 'C'));
      const cp = h.storage.checkpoints.listByRun(h.runId).find((c) => c.reason === 'mode-d-suppressed');
      assert.ok(cp !== undefined);
      assert.equal(cp.fromMode, 'D');
      assert.equal(cp.toMode, 'C');
      assert.match(cp.summary, eligibility === null ? /WORKTREE_UNAVAILABLE/ : /DIRTY_BASE_REPO/);
      h.storage.close();
    }
  });
});

describe('AutonomousDagRunner: 承認ゲート・品質ゲート・再委譲事後監査', () => {
  it('G-PLAN 未承認なら実行せず承認要求を発行して PAUSED。承認後に再開できる', async () => {
    const h = dagHarness();
    const steps = chain(h, 2);
    const res = await h.dag.run({ runId: h.runId, mode: 'C', steps, approvalGates: ['G-PLAN'] });
    assert.equal(res.status, 'paused');
    assert.equal(res.reason, 'APPROVAL_REQUIRED');
    assert.equal(res.runStatus, 'PAUSED');
    assert.equal(res.approval?.gate, 'G-PLAN');
    assert.equal(res.approval?.status, 'pending');
    assert.equal(h.executor.calls.length, 0);

    // PAUSED のままでは再実行できない（REPLAN を経由させる）
    assert.equal((await h.dag.run({ runId: h.runId, mode: 'C', steps, approvalGates: ['G-PLAN'] })).reason, 'RUN_NOT_RUNNABLE');
    h.controller.decideApproval(res.approval?.approvalId ?? '', 'approved');
    h.controller.transitionRun(h.runId, 'REPLAN');
    const resumed = await h.dag.run({ runId: h.runId, mode: 'C', steps, approvalGates: ['G-PLAN'] });
    assert.equal(resumed.status, 'succeeded', JSON.stringify(resumed));
    assert.equal(h.executor.calls.length, 2);
    h.storage.close();
  });

  it('G-OPERATE が却下済みなら再要求せず停止する', async () => {
    const h = dagHarness();
    const approval = h.controller.requestApproval({ runId: h.runId, gate: 'G-OPERATE' });
    h.controller.decideApproval(approval.approvalId, 'rejected');
    const res = await h.dag.run({ runId: h.runId, mode: 'C', steps: chain(h, 1), approvalGates: ['G-OPERATE'] });
    assert.equal(res.reason, 'APPROVAL_REJECTED');
    assert.equal(h.storage.approvals.listByRun(h.runId).length, 1);
    assert.equal(h.executor.calls.length, 0);
    h.storage.close();
  });

  it('G-RESULT 未承認なら SUCCEEDED へ進めず承認待ちで停止し（VERIFYING に留まる）、承認後は再実行なしで完了する', async () => {
    const h = dagHarness();
    const steps = chain(h, 2);
    const res = await h.dag.run({ runId: h.runId, mode: 'C', steps, approvalGates: ['G-RESULT'] });
    assert.equal(res.status, 'paused');
    assert.equal(res.reason, 'APPROVAL_REQUIRED');
    assert.equal(res.approval?.gate, 'G-RESULT');
    assert.equal(res.runStatus, 'VERIFYING');
    assert.notEqual(h.storage.runs.get(h.runId)?.status, 'SUCCEEDED');
    assert.equal(h.executor.calls.length, 2);

    h.controller.decideApproval(res.approval?.approvalId ?? '', 'approved');
    const done = await h.dag.run({ runId: h.runId, mode: 'C', steps, approvalGates: ['G-RESULT'], completedStepIds: res.completedStepIds });
    assert.equal(done.status, 'succeeded', JSON.stringify(done));
    assert.equal(h.executor.calls.length, 2, '完了済みステップを再実行しない');
    h.storage.close();
  });

  it('Mode E は G-PLAN / G-RESULT を常に要求する', async () => {
    const h = dagHarness();
    const res = await h.dag.run({ runId: h.runId, mode: 'E', steps: chain(h, 1) });
    assert.equal(res.reason, 'APPROVAL_REQUIRED');
    assert.equal(res.approval?.gate, 'G-PLAN');
    h.storage.close();
  });

  it('品質ゲート不合格なら SUCCEEDED へ遷移させず PAUSED', async () => {
    const h = dagHarness();
    h.gate.verdict = { passed: false, reasons: ['npm run test:integration not-run'] };
    const res = await h.dag.run({ runId: h.runId, mode: 'C', steps: chain(h, 2) });
    assert.equal(res.status, 'paused');
    assert.equal(res.reason, 'QUALITY_GATE_FAILED');
    assert.equal(h.storage.runs.get(h.runId)?.status, 'PAUSED');
    h.storage.close();
  });

  it('子ステップ終了後の再委譲事後監査で違反を検知したら後続を起動せず、承認要求付きで PAUSED', async () => {
    const h = dagHarness();
    h.audit.violateOn.add('s1');
    const res = await h.dag.run({ runId: h.runId, mode: 'C', steps: chain(h, 3) });
    assert.equal(res.status, 'paused');
    assert.equal(res.reason, 'DELEGATION_AUDIT_VIOLATION');
    assert.equal(res.stepId, 's1');
    assert.deepEqual(h.executor.calls.map((c) => c.stepId), ['s1']);
    assert.equal(res.approval?.gate, 'G-OPERATE');
    assert.equal(h.storage.runs.get(h.runId)?.status, 'PAUSED');
    assert.ok(h.storage.checkpoints.listByRun(h.runId).some((c) => c.reason === 'dag-paused:DELEGATION_AUDIT_VIOLATION'));
    assert.ok(!allPersistedText(h).includes(SECRET));
    assert.ok(!JSON.stringify(res.details).includes(SECRET));
    h.storage.close();
  });

  it('並列実行中の違反でも新規起動を止め、実行中の子の終了は待って監査する', async () => {
    const h = dagHarness();
    h.audit.violateOn.add('s1');
    const res = await h.dag.run({ runId: h.runId, mode: 'D', steps: independentSteps(h, 5) });
    assert.equal(res.reason, 'DELEGATION_AUDIT_VIOLATION');
    assert.deepEqual(h.executor.calls.map((c) => c.stepId), ['s1', 's2']);
    assert.deepEqual(h.audit.audited.sort(), ['s1', 's2']);
    h.storage.close();
  });

  it('監査ポートの例外は違反として扱う（検査不能で先へ進まない）', async () => {
    const h = dagHarness();
    h.audit.audit = () => Promise.reject(new Error('audit down'));
    const res = await h.dag.run({ runId: h.runId, mode: 'C', steps: chain(h, 2) });
    assert.equal(res.reason, 'DELEGATION_AUDIT_VIOLATION');
    assert.equal(h.executor.calls.length, 1);
    h.storage.close();
  });
});

describe('AutonomousDagRunner: ステップ失敗のフェイルオーバー・モード遷移', () => {
  /** ControllerCore で実際に attempt を起動するエグゼキューター。 */
  function dispatchingHandler(h: DagHarness, failFirst: (attempt: number) => StepExecutionOutcome | null) {
    return async (step: DagStep, context: StepExecutionContext): Promise<StepExecutionOutcome> => {
      const attemptId = await dispatch(h, step.taskId, context.route ?? keyOf(R_A));
      const failure = failFirst(context.attempt);
      if (failure !== null && failure.status === 'failed') return { ...failure, attemptId };
      const intentKey = `key-${keySeq}`;
      h.controller.reconcileIntent(intentKey, { state: 'completed' });
      return { status: 'succeeded', attemptId };
    };
  }

  it('使用制限で別サブスクプールへ切り替えて同じステップを再実行し、完了まで進む', async () => {
    const h = dagHarness({ failover: true });
    const taskId = h.controller.createTask({ runId: h.runId, objective: 'x' }).taskId;
    const steps: DagStep[] = [
      { stepId: 's1', taskId, dependsOn: [], route: keyOf(R_A), failover: { routes: [R_A, R_B], plans: [plan(R_A), plan(R_B)], routerTask: ROUTER_TASK, catalogVersion: 'catalog-test' } },
    ];
    h.executor.handler = dispatchingHandler(h, (n) =>
      n === 1 ? { status: 'failed', attemptId: '', signal: QUOTA_SIGNAL, externalTerminationConfirmed: true, affectedPoolId: 'pool-a' } : null,
    );
    const res = await h.dag.run({ runId: h.runId, mode: 'A', steps });
    assert.equal(res.status, 'succeeded', JSON.stringify(res));
    assert.deepEqual(h.executor.calls.map((c) => c.context.route), [keyOf(R_A), keyOf(R_B)]);
    assert.equal(h.quotaManager.getPool('pool-a')?.providerBlocked, true);
    assert.ok(h.storage.checkpoints.listByRun(h.runId).some((c) => c.reason === 'quota-failover-reroute'));
    h.storage.close();
  });

  it('使用制限で安全な代替が無ければ PAUSED（NO_SAFE_SUBSCRIPTION_POOL）、フェイルオーバー設定が無ければ自動退避しない', async () => {
    const h = dagHarness({ failover: true });
    const taskId = h.controller.createTask({ runId: h.runId, objective: 'x' }).taskId;
    const routes = [R_A, R_PAID, R_UNKNOWN];
    h.executor.handler = dispatchingHandler(h, () => ({ status: 'failed', attemptId: '', signal: QUOTA_SIGNAL, externalTerminationConfirmed: true, affectedPoolId: 'pool-a' }));
    const res = await h.dag.run({
      runId: h.runId,
      mode: 'A',
      steps: [{ stepId: 's1', taskId, dependsOn: [], failover: { routes, plans: routes.map(plan), routerTask: ROUTER_TASK, catalogVersion: 'catalog-test' } }],
    });
    assert.equal(res.reason, 'NO_SAFE_SUBSCRIPTION_POOL');
    assert.equal(h.executor.calls.length, 1);
    assert.equal(h.storage.runs.get(h.runId)?.status, 'PAUSED');
    h.storage.close();

    const g = dagHarness();
    const t2 = g.controller.createTask({ runId: g.runId, objective: 'x' }).taskId;
    g.executor.handler = dispatchingHandler(g, () => ({ status: 'failed', attemptId: '', signal: QUOTA_SIGNAL, externalTerminationConfirmed: true }));
    const r2 = await g.dag.run({ runId: g.runId, mode: 'A', steps: [{ stepId: 's1', taskId: t2, dependsOn: [] }] });
    assert.equal(r2.reason, 'FAILOVER_UNAVAILABLE');
    assert.equal(g.executor.calls.length, 1);
    g.storage.close();
  });

  it('設計品質の失敗は Mode C → B へ昇格（チェックポイント + replanCount 加算）して再実行する', async () => {
    const h = dagHarness();
    const taskId = h.controller.createTask({ runId: h.runId, objective: 'x' }).taskId;
    h.executor.handler = dispatchingHandler(h, (n) =>
      n === 1 ? { status: 'failed', attemptId: '', signal: { errorCode: 'quality_gate_rejected' }, externalTerminationConfirmed: true } : null,
    );
    const res = await h.dag.run({ runId: h.runId, mode: 'C', steps: [{ stepId: 's1', taskId, dependsOn: [] }] });
    assert.equal(res.status, 'succeeded', JSON.stringify(res));
    assert.equal(res.effectiveMode, 'B');
    assert.deepEqual(h.executor.calls.map((c) => c.context.mode), ['C', 'B']);
    const cp = h.storage.checkpoints.listByRun(h.runId).find((c) => c.reason === 'mode-transition');
    assert.equal(cp?.fromMode, 'C');
    assert.equal(cp?.toMode, 'B');
    assert.equal(h.storage.runs.get(h.runId)?.replanCount, 1);
    h.storage.close();
  });

  it('モード遷移は replanCount を含む累積上限を超えるなら拒否する', () => {
    const h = dagHarness();
    h.controller.transitionRun(h.runId, 'RESERVED');
    h.controller.transitionRun(h.runId, 'RUNNING');
    for (let i = 0; i < 4; i += 1) {
      for (const s of ['REPLAN', 'PLANNED', 'RESERVED', 'RUNNING'] as const) h.controller.transitionRun(h.runId, s);
    }
    const taskId = h.controller.createTask({ runId: h.runId, objective: 'x' }).taskId;
    const res = h.dag.transitionMode({ runId: h.runId, taskId, from: 'C', to: 'B', reason: 'test' });
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.equal(res.reason, 'RETRY_LIMIT_EXCEEDED');
      assert.equal(res.checkpoint?.reason, 'mode-transition-rejected');
    }
    assert.equal(h.storage.runs.get(h.runId)?.replanCount, 4);
    h.storage.close();
  });

  it('Mode E への昇格は G-PLAN 未承認なら承認要求を出して PAUSED', () => {
    const h = dagHarness();
    h.controller.transitionRun(h.runId, 'RESERVED');
    h.controller.transitionRun(h.runId, 'RUNNING');
    const res = h.dag.transitionMode({ runId: h.runId, from: 'B', to: 'E', reason: 'auth change discovered' });
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.equal(res.reason, 'APPROVAL_REQUIRED');
      assert.equal(res.approval?.gate, 'G-PLAN');
    }
    assert.equal(h.storage.runs.get(h.runId)?.status, 'PAUSED');
    h.storage.close();
  });

  it('エグゼキューターの例外は結果不明として停止し、再実行しない', async () => {
    const h = dagHarness();
    h.executor.handler = () => Promise.reject(new Error(`lost response Bearer ${SECRET}`));
    const res = await h.dag.run({ runId: h.runId, mode: 'C', steps: chain(h, 2) });
    assert.equal(res.reason, 'STEP_OUTCOME_UNKNOWN');
    assert.equal(h.executor.calls.length, 1);
    assert.ok(!JSON.stringify(res).includes(SECRET));
    assert.ok(!allPersistedText(h).includes(SECRET));
    h.storage.close();
  });
});

describe('AutonomousDagRunner: 再起動復旧', () => {
  it('再起動後の recoverOnRestart は照合のみで二重起動ゼロ（relaunched === 0）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mochiya ao010 '));
    tempDirs.push(dir);
    const dbPath = join(dir, 'state db.sqlite');
    const h = harness({ dbPath, runStatus: 'RUNNING' });
    const taskId = h.controller.createTask({ runId: h.runId, objective: 'x' }).taskId;
    h.runner.behavior = 'throw';
    const lost = await h.controller.dispatchTaskAttempt({ runId: h.runId, taskId, idempotencyKey: 'key-lost', route: keyOf(R_A), packet: packet(taskId) });
    assert.equal(lost.launched, false);
    if (!lost.launched) assert.equal(lost.reason, 'LAUNCH_OUTCOME_UNKNOWN');
    h.storage.close();

    // 再起動
    const storage = new SqliteStorage({ dbPath });
    const runner = new MockRunner();
    const controller = new ControllerCore({ storage, policy, runner, now });
    const dag = new AutonomousDagRunner({
      controller,
      storage,
      policy,
      executor: new FakeExecutor(),
      qualityGate: new FakeQualityGate(),
      delegationAudit: new FakeAudit(),
      now,
    });
    const report = await dag.recoverOnRestart();
    assert.equal(report.relaunched, 0);
    assert.ok(report.inspected >= 1);
    assert.equal(runner.launches.length, 0, '二重起動しない');
    assert.equal(runner.lookups.length, report.inspected);
    const again = await dag.recoverOnRestart();
    assert.equal(again.relaunched, 0);
    assert.equal(runner.launches.length, 0);
    storage.close();
  });
});

// ---------------------------------------------------------------------------
// 独立レビュー Round 1 回帰（R1-6 / R1-7 / R1-9 / R1-10 / R1-11 / R1-12）
// ---------------------------------------------------------------------------

describe('AO-010 独立レビュー Round 1 回帰', () => {
  function parentSwitchInput(h: Harness, threadControl: ParentThreadControlPort, extra: { runId?: string; threadId?: string; maxPromptChars?: number } = {}) {
    return {
      runId: extra.runId ?? h.runId,
      threadId: extra.threadId ?? 'thread-parent',
      targetRoute: keyOf(R_B),
      providerOptions: { effort: 'high' },
      handoff: HANDOFF,
      controller: h.controller,
      storage: h.storage,
      policy: h.policy,
      threadControl,
      ...(extra.maxPromptChars === undefined ? {} : { maxPromptChars: extra.maxPromptChars }),
    };
  }

  it('R1-6: プール除外の記録に失敗しても影響プールは再ルーティングから除外され、同一プールの別モデルへ戻らない', async () => {
    const h = harness({ runStatus: 'RUNNING' });
    const task = h.controller.createTask({ runId: h.runId, objective: 'implement' });
    const attemptId = await dispatch(h, task.taskId, R_A);
    h.quotaManager.reportProviderBlocked = () => {
      throw new Error(`pool store down token=${SECRET}`);
    };
    const R_A_OTHER = route('prov-a2', 'model-a2', 'pool-a');
    const routes = [R_A, R_A_OTHER];
    const res = await handleQuotaFailover(failoverInput(h, task.taskId, attemptId, { routes, plans: routes.map(plan) }));

    assert.equal(res.action, 'paused', JSON.stringify(res));
    if (res.action !== 'paused') return;
    assert.equal(res.reason, 'NO_SAFE_SUBSCRIPTION_POOL');
    assert.equal(res.blockedPoolId, null, '記録できていないプールを blocked と報告しない');
    assert.ok(res.details.includes('affected-pool-block-record-failed'), res.details.join(','));
    assert.ok(res.exclusions.some((e) => e.routeId === R_A_OTHER.routeId && e.filter === 'HF-7'), JSON.stringify(res.exclusions));
    assert.equal(res.runStatus, 'PAUSED');
    assert.ok(!h.storage.checkpoints.listByRun(h.runId).some((c) => c.reason === 'quota-failover-reroute'));
    assert.ok(!allPersistedText(h).includes(SECRET));
    assert.ok(!JSON.stringify(res).includes(SECRET));
    h.storage.close();
  });

  it('R1-7: 同一 runId・threadId への Promise.all 同時切替は 1 件だけ成功し、configure / send は各 1 回、以後は上限超過で拒否する', async () => {
    const h = harness({ runStatus: 'RUNNING', policy: { ...policy, maxModelSwitches: 1 } });
    const tc = new FakeThreadControl();
    const results = await Promise.all([switchParentModel(parentSwitchInput(h, tc)), switchParentModel(parentSwitchInput(h, tc))]);

    assert.equal(results.filter((r) => r.ok).length, 1, JSON.stringify(results));
    const rejected = results.find((r) => !r.ok);
    assert.ok(rejected !== undefined && !rejected.ok);
    assert.equal(rejected.reason, 'SWITCH_IN_PROGRESS');
    assert.equal(rejected.stage, 'precheck');
    assert.equal(rejected.checkpoint, null);
    assert.deepEqual(tc.calls, ['show', 'configure', 'send']);
    assert.equal(h.storage.checkpoints.listByRun(h.runId).filter((c) => c.reason === PARENT_MODEL_SWITCH_REASON).length, 1);

    // ロック解放後の呼出しは永続チェックポイント件数で上限超過を検出する（ポートを呼ばない）
    const after = await switchParentModel(parentSwitchInput(h, tc));
    assert.equal(after.ok, false);
    if (!after.ok) assert.equal(after.reason, 'MODEL_SWITCH_LIMIT_EXCEEDED');
    assert.equal(tc.calls.length, 3);
    h.storage.close();
  });

  it('R1-7: 同一 runId（別スレッド）・同一 threadId（別 Run）の並行切替も即拒否し、例外時もロックを解放する', async () => {
    const h = harness({ runStatus: 'RUNNING' });
    const other = harness({ runStatus: 'RUNNING' });
    const tc = new FakeThreadControl();
    const sameRun = await Promise.all([
      switchParentModel(parentSwitchInput(h, tc, { threadId: 'thread-x' })),
      switchParentModel(parentSwitchInput(h, tc, { threadId: 'thread-y' })),
    ]);
    assert.deepEqual(sameRun.map((r) => (r.ok ? 'ok' : r.reason)), ['ok', 'SWITCH_IN_PROGRESS']);
    const otherTc = new FakeThreadControl();
    const sameThread = await Promise.all([
      switchParentModel(parentSwitchInput(other, otherTc, { threadId: 'thread-z' })),
      switchParentModel(parentSwitchInput(h, otherTc, { threadId: 'thread-z' })),
    ]);
    assert.deepEqual(sameThread.map((r) => (r.ok ? 'ok' : r.reason)), ['ok', 'SWITCH_IN_PROGRESS']);
    assert.deepEqual(otherTc.calls, ['show', 'configure', 'send']);

    // 例外（Run 不明・不正な上限指定）でもロックはリークしない
    await assert.rejects(switchParentModel(parentSwitchInput(h, tc, { runId: 'run-missing', threadId: 'thread-leak' })), /run not found/);
    await assert.rejects(switchParentModel(parentSwitchInput(other, tc, { threadId: 'thread-leak', maxPromptChars: Number.NaN })), RangeError);
    const callsBefore = tc.calls.length;
    const retry = await switchParentModel(parentSwitchInput(other, tc, { threadId: 'thread-leak' }));
    assert.equal(retry.ok, true, JSON.stringify(retry));
    assert.deepEqual(tc.calls.slice(callsBefore), ['show', 'configure', 'send']);
    h.storage.close();
    other.storage.close();
  });

  it('R1-9: 並列停止後に終了・監査通過したステップも completedStepIds に含める', async () => {
    const h = dagHarness();
    h.audit.violateOn.add('s1');
    h.executor.handler = async (step) => {
      if (step.stepId === 's2') await new Promise((r) => setTimeout(r, 30));
      return { status: 'succeeded' };
    };
    const res = await h.dag.run({ runId: h.runId, mode: 'D', steps: independentSteps(h, 2) });
    assert.equal(res.reason, 'DELEGATION_AUDIT_VIOLATION');
    assert.equal(res.stepId, 's1');
    assert.deepEqual(h.audit.audited, ['s1', 's2']);
    assert.deepEqual([...res.completedStepIds].sort(), ['s1', 's2']);
    h.storage.close();
  });

  it('R1-10: executor.execute() の同期例外も STEP_OUTCOME_UNKNOWN で PAUSED にし、秘密値を残さない', async () => {
    const h = dagHarness();
    let invoked = 0;
    h.executor.execute = () => {
      invoked += 1;
      throw new Error(`sync boom Authorization: Bearer ${SECRET}`);
    };
    const res = await h.dag.run({ runId: h.runId, mode: 'C', steps: chain(h, 2) });
    assert.equal(res.status, 'paused');
    assert.equal(res.reason, 'STEP_OUTCOME_UNKNOWN');
    assert.equal(res.runStatus, 'PAUSED');
    assert.equal(h.storage.runs.get(h.runId)?.status, 'PAUSED');
    assert.equal(invoked, 1, '結果不明のステップを再実行しない');
    assert.ok(!JSON.stringify(res).includes(SECRET));
    assert.ok(!allPersistedText(h).includes(SECRET));
    h.storage.close();
  });

  it('R1-10: 品質ゲート・再委譲監査・worktree 事前検査の同期例外も安全側で捕捉する', async () => {
    const g = dagHarness();
    g.gate.evaluate = () => {
      throw new Error(`gate boom ${SECRET}`);
    };
    const gr = await g.dag.run({ runId: g.runId, mode: 'C', steps: chain(g, 1) });
    assert.equal(gr.reason, 'QUALITY_GATE_FAILED');
    assert.ok(!JSON.stringify(gr).includes(SECRET));
    g.storage.close();

    const a = dagHarness();
    a.audit.audit = () => {
      throw new Error(`audit boom ${SECRET}`);
    };
    const ar = await a.dag.run({ runId: a.runId, mode: 'C', steps: chain(a, 2) });
    assert.equal(ar.reason, 'DELEGATION_AUDIT_VIOLATION');
    assert.equal(a.executor.calls.length, 1);
    a.storage.close();

    const h = harness();
    const executor = new FakeExecutor();
    const dag = new AutonomousDagRunner({
      controller: h.controller,
      storage: h.storage,
      policy: h.policy,
      executor,
      qualityGate: new FakeQualityGate(),
      delegationAudit: new FakeAudit(),
      worktreePrecheck: {
        checkEligibility: () => {
          throw new Error(`worktree boom ${SECRET}`);
        },
      },
      now,
    });
    const wr = await dag.run({ runId: h.runId, mode: 'D', steps: independentSteps(h, 2) });
    assert.equal(wr.status, 'succeeded', JSON.stringify(wr));
    assert.equal(wr.effectiveMode, 'C');
    assert.equal(executor.maxActive, 1);
    assert.ok(!allPersistedText(h).includes(SECRET));
    h.storage.close();
  });

  it('R1-11: 承認は selectLatestApproval で最新要求を判定する（古い approved < 新しい pending、タイムゾーン差・入力順逆転）', async () => {
    // 新しい pending（+09:00 表記）を先に、古い approved（Z 表記）を後に挿入
    const h = dagHarness();
    h.storage.approvals.insert({ approvalId: 'appr-new-pending', runId: h.runId, gate: 'G-PLAN', status: 'pending', requestedAt: '2026-12-18T09:00:30+09:00', decidedAt: null, note: null });
    h.storage.approvals.insert({ approvalId: 'appr-old-approved', runId: h.runId, gate: 'G-PLAN', status: 'approved', requestedAt: iso(-60), decidedAt: iso(-30), note: null });
    const res = await h.dag.run({ runId: h.runId, mode: 'C', steps: chain(h, 1), approvalGates: ['G-PLAN'] });
    assert.equal(res.reason, 'APPROVAL_REQUIRED');
    assert.equal(res.approval?.approvalId, 'appr-new-pending', '既存の最新 pending を再利用する');
    assert.equal(h.storage.approvals.listByRun(h.runId).length, 2, '承認要求を重複発行しない');
    assert.equal(h.executor.calls.length, 0);
    h.storage.close();

    // 古い pending（+09:00 表記で文字列比較だと新しく見える）より新しい approved（Z 表記）が優先される
    const g = dagHarness();
    g.storage.approvals.insert({ approvalId: 'appr-new-approved', runId: g.runId, gate: 'G-PLAN', status: 'approved', requestedAt: iso(30), decidedAt: iso(40), note: null });
    g.storage.approvals.insert({ approvalId: 'appr-old-pending', runId: g.runId, gate: 'G-PLAN', status: 'pending', requestedAt: '2026-12-18T08:59:00+09:00', decidedAt: null, note: null });
    const ok = await g.dag.run({ runId: g.runId, mode: 'C', steps: chain(g, 1), approvalGates: ['G-PLAN'] });
    assert.equal(ok.status, 'succeeded', JSON.stringify(ok));
    assert.equal(g.executor.calls.length, 1);
    g.storage.close();
  });

  it('R1-12: Portable Handoff は 12,000 文字をハード上限とし、不正な上限指定を拒否する', () => {
    const big: Handoff = {
      decisions: Array.from({ length: 400 }, (_, i) => `decision ${i} ${'x'.repeat(80)}`),
      changedFiles: Array.from({ length: 400 }, (_, i) => `src/file-${i}.ts`),
      testResults: [{ command: 'npm test', result: 'not-run' }],
      unresolved: ['open question'],
    };
    const out = buildPortableHandoffPrompt(big, { maxChars: 20_000 });
    assert.ok(out.prompt.length <= DEFAULT_HANDOFF_PROMPT_MAX_CHARS, String(out.prompt.length));
    assert.equal(out.truncated, true);
    assert.ok(buildPortableHandoffPrompt(big, { maxChars: 3000 }).prompt.length <= 3000);
    for (const maxChars of [Number.NaN, Number.POSITIVE_INFINITY, 0, -1]) {
      assert.throws(() => buildPortableHandoffPrompt(big, { maxChars }), RangeError, String(maxChars));
    }
    assert.throws(() => buildPortableHandoffPrompt(big, { maxItemChars: Number.NaN }), RangeError);
  });
});

// ---------------------------------------------------------------------------
// AO-025 完遂ポリシー
// ---------------------------------------------------------------------------

describe('AutonomousDagRunner: 完遂ポリシー（AO-025）', () => {
  const INPUT_SIGNAL = { status: 'needs-input', message: 'Needs input.' };
  const stepwisePolicy: PolicyConfig = { ...policy, completionPolicy: 'stepwise' };

  /** 実際に attempt を起動し、`failing` に含まれるステップを（回数制限つきで）失敗させるエグゼキューター。 */
  function failingHandler(h: DagHarness, failing: (stepId: string, attempt: number) => StepExecutionOutcome | null) {
    return async (step: DagStep, context: StepExecutionContext): Promise<StepExecutionOutcome> => {
      const failure = failing(step.stepId, context.attempt);
      if (failure === null || failure.status !== 'failed') return { status: 'succeeded' };
      const attemptId = await dispatch(h, step.taskId, context.route ?? keyOf(R_A));
      return { ...failure, attemptId };
    };
  }

  const inputRequired = (): StepExecutionOutcome => ({ status: 'failed', attemptId: '', signal: INPUT_SIGNAL, externalTerminationConfirmed: true });

  /** s1 → s2(入力待ち) → s3 → s4、s1 → s5（独立）、s6（完全に独立）。 */
  function diamond(h: Harness): DagStep[] {
    const [s1, s2, s3, s4, s5, s6] = independentSteps(h, 6);
    return [
      s1,
      { ...s2, dependsOn: ['s1'] },
      { ...s3, dependsOn: ['s2'] },
      { ...s4, dependsOn: ['s3'] },
      { ...s5, dependsOn: ['s1'] },
      s6,
    ] as DagStep[];
  }

  it('既定（run-to-completion）: INPUT_REQUIRED のステップと推移的依存先だけ保留し、独立ステップは最後まで進めて PAUSED（保留一覧つき）', async () => {
    const h = dagHarness();
    assert.equal(h.policy.completionPolicy, 'run-to-completion');
    h.executor.handler = failingHandler(h, (id) => (id === 's2' ? inputRequired() : null));
    const res = await h.dag.run({ runId: h.runId, mode: 'C', steps: diamond(h) });

    assert.equal(res.status, 'paused');
    assert.equal(res.reason, 'STEPS_DEFERRED', JSON.stringify(res));
    assert.equal(res.runStatus, 'PAUSED');
    assert.equal(h.storage.runs.get(h.runId)?.status, 'PAUSED');
    assert.deepEqual(h.executor.calls.map((c) => c.stepId), ['s1', 's2', 's5', 's6'], '依存先 s3 / s4 は起動せず、独立の s5 / s6 は完了させる');
    assert.deepEqual([...res.completedStepIds].sort(), ['s1', 's5', 's6']);
    assert.deepEqual(res.deferred, [
      { stepId: 's2', reason: 'INPUT_REQUIRED' },
      { stepId: 's3', reason: 'BLOCKED_BY_DEFERRED' },
      { stepId: 's4', reason: 'BLOCKED_BY_DEFERRED' },
    ]);
    assert.equal(h.gate.calls, 0, '保留ステップがある間は品質ゲートへ進まない');
    assert.notEqual(h.storage.runs.get(h.runId)?.status, 'VERIFYING');
    assert.equal(res.checkpoint?.reason, 'dag-paused:STEPS_DEFERRED');
    assert.match(res.checkpoint?.summary ?? '', /deferred=3 \(INPUT_REQUIRED=1, BLOCKED_BY_DEFERRED=2\)/);
    h.storage.close();
  });

  it('保留中は G-RESULT 承認も要求しない（全ステップ完了時だけ従来どおり評価）', async () => {
    const h = dagHarness();
    h.executor.handler = failingHandler(h, (id) => (id === 's2' ? inputRequired() : null));
    const res = await h.dag.run({ runId: h.runId, mode: 'C', steps: diamond(h), approvalGates: ['G-RESULT'] });
    assert.equal(res.reason, 'STEPS_DEFERRED');
    assert.equal(h.storage.approvals.listByRun(h.runId).length, 0, 'G-RESULT の承認要求を出さない');
    h.storage.close();
  });

  it('Mode D の並列実行中でも、保留は該当ステップと依存先だけで、並列の独立ステップは完了する', async () => {
    const h = dagHarness();
    const [a, b, c, d] = independentSteps(h, 4);
    const steps: DagStep[] = [a, b, { ...c, dependsOn: ['s1'] }, { ...d, dependsOn: ['s2'] }] as DagStep[];
    h.executor.handler = failingHandler(h, (id) => (id === 's1' ? inputRequired() : null));
    const res = await h.dag.run({ runId: h.runId, mode: 'D', steps });
    assert.equal(res.reason, 'STEPS_DEFERRED');
    assert.equal(res.effectiveMode, 'D');
    assert.deepEqual([...res.completedStepIds].sort(), ['s2', 's4']);
    assert.deepEqual(res.deferred, [
      { stepId: 's1', reason: 'INPUT_REQUIRED' },
      { stepId: 's3', reason: 'BLOCKED_BY_DEFERRED' },
    ]);
    h.storage.close();
  });

  it('再開: REPLAN 後に completedStepIds を渡すと保留ステップだけを再実行し、全完了で品質ゲートを通って SUCCEEDED', async () => {
    const h = dagHarness();
    const steps = diamond(h);
    // `context.attempt` は run() ごとに 1 から数え直すため、再開をまたぐ呼出し回数はテスト側で数える
    let s2Calls = 0;
    h.executor.handler = failingHandler(h, (id) => (id === 's2' && (s2Calls += 1) === 1 ? inputRequired() : null));
    const first = await h.dag.run({ runId: h.runId, mode: 'C', steps });
    assert.equal(first.reason, 'STEPS_DEFERRED');
    const firstCalls = h.executor.calls.length;

    h.controller.transitionRun(h.runId, 'REPLAN');
    const resumed = await h.dag.run({ runId: h.runId, mode: 'C', steps, completedStepIds: first.completedStepIds });
    assert.equal(resumed.status, 'succeeded', JSON.stringify(resumed));
    assert.equal(resumed.deferred, undefined);
    assert.deepEqual(h.executor.calls.slice(firstCalls).map((c) => c.stepId), ['s2', 's3', 's4'], '完了済みは再実行せず、保留だった s2 と依存先だけ実行する');
    assert.equal(h.gate.calls, 1);
    assert.equal(h.storage.runs.get(h.runId)?.status, 'SUCCEEDED');
    h.storage.close();
  });

  it('再開しても同じ入力待ちが続き、次の再試行が上限を超えるなら保留せず RETRY_LIMIT_EXCEEDED で停止する（無限ループせず、attempt 上限も緩めない）', async () => {
    const h = dagHarness();
    const steps = diamond(h);
    h.executor.handler = failingHandler(h, (id) => (id === 's2' ? inputRequired() : null));
    const first = await h.dag.run({ runId: h.runId, mode: 'C', steps });
    assert.equal(first.reason, 'STEPS_DEFERRED');
    h.controller.transitionRun(h.runId, 'REPLAN');
    const second = await h.dag.run({ runId: h.runId, mode: 'C', steps, completedStepIds: first.completedStepIds });
    assert.equal(second.reason, 'RETRY_LIMIT_EXCEEDED', JSON.stringify({ ...second, checkpoint: undefined }));
    assert.equal(second.deferred, undefined, '上限超過のステップは保留一覧に載せない');
    assert.ok(!h.executor.calls.slice(first.completedStepIds.length + 1).some((c) => c.stepId === 's3' || c.stepId === 's4'), '依存先を起動しない');
    h.storage.close();
  });

  it('入力待ちの時点で累積 attempt 上限を超えていれば、保留せず RETRY_LIMIT_EXCEEDED で全体停止し、独立ステップを起動しない（R4-1）', async () => {
    const h = dagHarness();
    const steps = independentSteps(h, 3);
    h.executor.handler = failingHandler(h, (id) => (id === 's2' ? { ...inputRequired(), internalRetryCount: 10 } : null));
    const res = await h.dag.run({ runId: h.runId, mode: 'C', steps });
    assert.equal(res.reason, 'RETRY_LIMIT_EXCEEDED', JSON.stringify({ ...res, checkpoint: undefined }));
    assert.equal(res.deferred, undefined);
    assert.deepEqual(h.executor.calls.map((c) => c.stepId), ['s1', 's2'], 's3 を起動しない');
    assert.equal(h.storage.runs.get(h.runId)?.status, 'PAUSED');
    h.storage.close();
  });

  it('保留可能な停止は INPUT_REQUIRED だけ（コードで固定）', async () => {
    const { DEFERRABLE_HALT_REASONS } = await import('../../src/core/orchestrator/index.ts');
    assert.deepEqual([...DEFERRABLE_HALT_REASONS], ['INPUT_REQUIRED']);
  });

  describe('安全系の停止は run-to-completion でも即座に全体停止（独立ステップを進めない）', () => {
    const cases: { name: string; reason: string; handler: (h: DagHarness) => DagHarness['executor']['handler']; setup?: (h: DagHarness) => void; failover?: boolean }[] = [
      { name: '使用制限で再ルーティング候補なし', reason: 'FAILOVER_UNAVAILABLE', handler: (h) => failingHandler(h, (id) => (id === 's1' ? { status: 'failed', attemptId: '', signal: QUOTA_SIGNAL, externalTerminationConfirmed: true } : null)) },
      { name: '原因不明の失敗', reason: 'FAILURE_INSPECT', handler: (h) => failingHandler(h, (id) => (id === 's1' ? { status: 'failed', attemptId: '', signal: { message: 'segfault' }, externalTerminationConfirmed: true } : null)) },
      { name: 'キャンセル', reason: 'STEP_CANCELLED', handler: (h) => failingHandler(h, (id) => (id === 's1' ? { status: 'failed', attemptId: '', signal: { status: 'cancelled' }, externalTerminationConfirmed: true } : null)) },
      { name: '結果不明（例外）', reason: 'STEP_OUTCOME_UNKNOWN', handler: () => (step) => (step.stepId === 's1' ? Promise.reject(new Error('lost')) : Promise.resolve({ status: 'succeeded' })) },
      { name: '終了未確認', reason: 'AWAITING_TERMINATION', handler: (h) => failingHandler(h, (id) => (id === 's1' ? { status: 'failed', attemptId: '', signal: { errorCode: 'test_failure' }, externalTerminationConfirmed: false } : null)) },
      { name: '再委譲監査違反', reason: 'DELEGATION_AUDIT_VIOLATION', handler: () => () => ({ status: 'succeeded' }), setup: (h) => h.audit.violateOn.add('s1') },
    ];
    for (const c of cases) {
      it(`${c.name} → ${c.reason}`, async () => {
        const h = dagHarness();
        c.setup?.(h);
        h.executor.handler = c.handler(h);
        const res = await h.dag.run({ runId: h.runId, mode: 'C', steps: independentSteps(h, 3) });
        assert.equal(res.status === 'paused' || res.status === 'awaiting_termination', true, JSON.stringify(res));
        assert.equal(res.reason, c.reason);
        assert.equal(res.stepId, 's1');
        assert.equal(res.deferred, undefined);
        assert.deepEqual(h.executor.calls.map((x) => x.stepId), ['s1'], '独立ステップを起動しない');
        assert.equal(h.gate.calls, 0);
        h.storage.close();
      });
    }

    it('保留が既にあっても、後続の安全系停止が優先され（reason は安全系）、保留一覧は添えるが品質ゲートへ進まない', async () => {
      const h = dagHarness();
      const steps = independentSteps(h, 4).map((s, i) => (i === 3 ? { ...s, dependsOn: ['s1'] } : s)) as DagStep[];
      h.executor.handler = failingHandler(h, (id) =>
        id === 's1' ? inputRequired() : id === 's2' ? { status: 'failed', attemptId: '', signal: QUOTA_SIGNAL, externalTerminationConfirmed: true } : null,
      );
      const res = await h.dag.run({ runId: h.runId, mode: 'C', steps });
      assert.equal(res.reason, 'FAILOVER_UNAVAILABLE');
      assert.equal(res.stepId, 's2');
      assert.deepEqual(res.deferred, [
        { stepId: 's1', reason: 'INPUT_REQUIRED' },
        { stepId: 's4', reason: 'BLOCKED_BY_DEFERRED' },
      ]);
      assert.deepEqual(h.executor.calls.map((x) => x.stepId), ['s1', 's2'], 's3 は起動しない');
      assert.equal(h.gate.calls, 0);
      h.storage.close();
    });

    it('品質ゲート不合格・承認ゲート未承認は従来どおり（保留が無いときの評価は変わらない）', async () => {
      const h = dagHarness();
      h.gate.verdict = { passed: false, reasons: ['not-run'] };
      assert.equal((await h.dag.run({ runId: h.runId, mode: 'C', steps: chain(h, 2) })).reason, 'QUALITY_GATE_FAILED');
      h.storage.close();
      const g = dagHarness();
      const blocked = await g.dag.run({ runId: g.runId, mode: 'E', steps: chain(g, 1) });
      assert.equal(blocked.reason, 'APPROVAL_REQUIRED');
      assert.equal(g.executor.calls.length, 0);
      g.storage.close();
    });

    it('再試行予算を使い切った失敗（STEP_FAILED）も保留せず全体停止', async () => {
      const h = dagHarness({ policy: { ...policy, maxAttemptsPerTask: 1 } });
      h.executor.handler = failingHandler(h, (id) => (id === 's1' ? { status: 'failed', attemptId: '', signal: { errorCode: 'test_failure' }, externalTerminationConfirmed: true } : null));
      const res = await h.dag.run({ runId: h.runId, mode: 'C', steps: independentSteps(h, 2) });
      assert.equal(res.reason, 'STEP_FAILED', JSON.stringify(res));
      assert.equal(res.deferred, undefined);
      assert.equal(h.executor.calls.some((x) => x.stepId === 's2'), false);
      h.storage.close();
    });
  });

  describe('stepwise は従来の挙動（最初の停止で全体停止）', () => {
    it('INPUT_REQUIRED で即停止し、独立ステップも依存先も起動せず、deferred を返さない', async () => {
      const h = dagHarness({ policy: stepwisePolicy });
      assert.equal(h.policy.completionPolicy, 'stepwise');
      h.executor.handler = failingHandler(h, (id) => (id === 's2' ? inputRequired() : null));
      const res = await h.dag.run({ runId: h.runId, mode: 'C', steps: diamond(h) });
      assert.equal(res.status, 'paused');
      assert.equal(res.reason, 'INPUT_REQUIRED');
      assert.equal(res.stepId, 's2');
      assert.equal(res.runStatus, 'PAUSED');
      assert.deepEqual(res.details, ['failure=permission_or_input_required']);
      assert.equal('deferred' in res, false, '従来の返却値に deferred キーを足さない');
      assert.deepEqual(h.executor.calls.map((c) => c.stepId), ['s1', 's2']);
      assert.deepEqual(res.completedStepIds, ['s1']);
      assert.equal(res.checkpoint?.reason, 'dag-paused:INPUT_REQUIRED');
      assert.equal(h.gate.calls, 0);
      h.storage.close();
    });

    it('並列（Mode D）でも新規起動を止め、実行中の子の終了を待って従来どおり返す', async () => {
      const h = dagHarness({ policy: stepwisePolicy });
      const steps = independentSteps(h, 3);
      h.executor.handler = failingHandler(h, (id) => (id === 's1' ? inputRequired() : null));
      const res = await h.dag.run({ runId: h.runId, mode: 'D', steps });
      assert.equal(res.reason, 'INPUT_REQUIRED');
      assert.equal('deferred' in res, false);
      assert.equal(h.executor.calls.some((c) => c.stepId === 's3'), false, '停止後は新規起動しない');
      h.storage.close();
    });
  });

  it('秘密値を含むステップ ID は識別子として事前拒否され（INVALID_DAG）、起動も永続化もされず、返却値にも残らない', async () => {
    const h = dagHarness();
    const [a, b, c] = independentSteps(h, 3);
    const secretId = `s-Authorization: Bearer ${SECRET}`;
    const steps: DagStep[] = [a, { ...b, stepId: secretId }, { ...c, stepId: 's3-dep', dependsOn: [secretId] }] as DagStep[];
    h.executor.handler = failingHandler(h, (id) => (id === secretId ? inputRequired() : null));
    const res = await h.dag.run({ runId: h.runId, mode: 'C', steps });
    assert.equal(res.status, 'rejected');
    assert.equal(res.reason, 'INVALID_DAG');
    assert.equal(h.executor.calls.length, 0);
    assert.ok(!JSON.stringify(res).includes(SECRET), JSON.stringify(res));
    assert.ok(!allPersistedText(h).includes(SECRET));
    h.storage.close();
  });

  it('保留一覧・結果・永続化したチェックポイントに秘密値が残らない（秘密値はステップ ID でなくタスク目的・失敗シグナル・Handoff 側で検査）', async () => {
    const h = dagHarness();
    const [a, b, c] = independentSteps(h, 3);
    const steps: DagStep[] = [a, { ...b, stepId: 's2-input', dependsOn: ['s1'] }, { ...c, stepId: 's3-dep', dependsOn: ['s2-input'] }] as DagStep[];
    const secretHandoff: Handoff = { decisions: [`Authorization: Bearer ${SECRET}`], changedFiles: ['src/a.ts'], testResults: [], unresolved: [`password='${SECRET}'`] };
    h.executor.handler = async (step, context) => {
      if (step.stepId !== 's2-input') return { status: 'succeeded', handoff: secretHandoff };
      const attemptId = await dispatch(h, step.taskId, context.route ?? keyOf(R_A));
      return { status: 'failed', attemptId, signal: INPUT_SIGNAL, externalTerminationConfirmed: true, handoff: secretHandoff };
    };
    const res = await h.dag.run({ runId: h.runId, mode: 'C', steps });
    assert.equal(res.reason, 'STEPS_DEFERRED');
    assert.equal(res.deferred?.length, 2);
    assert.ok((res.completedHandoffs?.length ?? 0) > 0);
    assert.ok(!JSON.stringify(res).includes(SECRET), JSON.stringify(res));
    assert.ok(!allPersistedText(h).includes(SECRET));
    h.storage.close();
  });
});

// ---------------------------------------------------------------------------
// AO-025 独立レビュー Round 1 回帰
// ---------------------------------------------------------------------------

describe('AO-025 独立レビュー Round 1: 保留の前提条件（終了確認・安全証拠・停止後の保留・Handoff 引き継ぎ）', () => {
  const PURE_INPUT: FailureSignal = { status: 'needs-input', message: 'Needs user input.' };
  const failed = (signal: FailureSignal, externalTerminationConfirmed = true, extra: Partial<Extract<StepExecutionOutcome, { status: 'failed' }>> = {}): StepExecutionOutcome => ({
    status: 'failed',
    attemptId: '',
    signal,
    externalTerminationConfirmed,
    ...extra,
  });

  /** 実際に attempt を起動し、`failing` が返した失敗を（起動した attemptId つきで）返すエグゼキューター。成功は `ok` で上書きできる。 */
  function handler(
    h: DagHarness,
    failing: (stepId: string, calls: number) => StepExecutionOutcome | null,
    options: { delayMs?: (stepId: string) => number; ok?: (stepId: string) => StepExecutionOutcome } = {},
  ) {
    const counts = new Map<string, number>();
    return async (step: DagStep): Promise<StepExecutionOutcome> => {
      const n = (counts.get(step.stepId) ?? 0) + 1;
      counts.set(step.stepId, n);
      const failure = failing(step.stepId, n);
      // 失敗するステップは起動（attempt 作成）してから、終了を遅らせる（停止後に終わる並列の子を再現する）
      const attemptId = failure !== null && failure.status === 'failed' ? await dispatch(h, step.taskId, keyOf(R_A)) : '';
      const delay = options.delayMs?.(step.stepId) ?? 0;
      if (delay > 0) await new Promise((r) => setTimeout(r, delay));
      if (failure === null || failure.status !== 'failed') return options.ok?.(step.stepId) ?? { status: 'succeeded' };
      return { ...failure, attemptId };
    };
  }

  const failoverRouting = { routes: [R_A, R_B], plans: [plan(R_A), plan(R_B)], routerTask: ROUTER_TASK, catalogVersion: 'catalog-test' };

  describe('R1-1: 終了未確認の入力待ちは保留せず AWAITING_TERMINATION で全体停止する', () => {
    for (const mode of ['C', 'D'] as const) {
      for (const withFailover of [false, true]) {
        it(`Mode ${mode} / フェイルオーバー${withFailover ? 'あり' : 'なし'}`, async () => {
          const h = dagHarness({ failover: withFailover });
          const steps = independentSteps(h, 3).map((s) => (withFailover ? { ...s, failover: failoverRouting } : s)) as DagStep[];
          h.executor.handler = handler(h, (id) => (id === 's1' ? failed(PURE_INPUT, false) : null));
          const res = await h.dag.run({ runId: h.runId, mode, steps });

          assert.equal(res.status, 'awaiting_termination', JSON.stringify(res));
          assert.equal(res.reason, 'AWAITING_TERMINATION');
          assert.equal(res.stepId, 's1');
          assert.equal(res.deferred, undefined, '終了未確認のステップは保留一覧に載せない');
          assert.equal(h.gate.calls, 0);
          // 外部実行が生きている可能性があるので、s1 以外の新規起動は並列上限の内側だけ（Mode C は s1 だけ）。s3 は起動しない
          assert.equal(h.executor.calls.some((c) => c.stepId === 's3'), false, '停止後に後続を起動しない');
          if (mode === 'C') assert.deepEqual(h.executor.calls.map((c) => c.stepId), ['s1']);
          assert.ok(h.executor.maxActive <= h.dag.concurrencyFor(mode), '同時実行数が上限を超えない');
          // 予約・排他は照合まで保持（強制終端しない）
          const attempt = h.storage.attempts.listByTask(steps[0]!.taskId)[0];
          assert.equal(attempt?.endedAt, null);
          assert.equal(attempt?.status !== 'FAILED', true);
          h.storage.close();
        });
      }
    }

    it('終了確認済みの入力待ちは従来どおり保留される（回帰）', async () => {
      const h = dagHarness();
      h.executor.handler = handler(h, (id) => (id === 's1' ? failed(PURE_INPUT, true) : null));
      const res = await h.dag.run({ runId: h.runId, mode: 'C', steps: independentSteps(h, 2) });
      assert.equal(res.reason, 'STEPS_DEFERRED');
      assert.deepEqual(res.deferred, [{ stepId: 's1', reason: 'INPUT_REQUIRED' }]);
      assert.deepEqual([...res.completedStepIds], ['s2']);
      h.storage.close();
    });

    it('stepwise の終了未確認の入力待ちは従来どおり INPUT_REQUIRED（互換）', async () => {
      const h = dagHarness({ policy: { ...policy, completionPolicy: 'stepwise' } });
      h.executor.handler = handler(h, (id) => (id === 's1' ? failed(PURE_INPUT, false) : null));
      const res = await h.dag.run({ runId: h.runId, mode: 'C', steps: independentSteps(h, 2) });
      assert.equal(res.reason, 'INPUT_REQUIRED');
      assert.equal('deferred' in res, false);
      h.storage.close();
    });
  });

  describe('R1-2: 使用量・承認・権限・課金の証拠が併存する入力待ちは保留しない', () => {
    const coexist: Array<{ name: string; signal: FailureSignal }> = [
      { name: 'quota 併存（status + メッセージ）', signal: { status: 'needs-input', message: 'Quota exceeded. User input required.' } },
      { name: 'レート制限 + rateLimitResetAt', signal: { status: 'needs-input', message: 'input required', rateLimitResetAt: iso(3600) } },
      { name: '429 併存', signal: { status: 'waiting', message: 'HTTP 429 too many requests; waiting for input' } },
      { name: '課金の証拠', signal: { status: 'needs-input', message: 'billing issue: payment required, input required' } },
      { name: 'approval required（メッセージ）', signal: { status: 'needs-input', message: 'approval required before continuing' } },
      { name: 'approval required（状態）', signal: { status: 'approval-required' } },
      { name: 'permission denied（errorCode）', signal: { errorCode: 'permission_denied', message: 'denied' } },
      { name: 'permission denied（メッセージ）', signal: { status: 'needs-input', message: 'Permission denied: cannot write' } },
      { name: 'exitCode 2 だけ（入力待ちの積極的な証拠なし）', signal: { exitCode: 2 } },
      { name: '意味の確認できない errorCode', signal: { status: 'needs-input', errorCode: 'something_else' } },
      // 許可リスト方式: 状態・errorCode の証拠がなく、メッセージだけの入力待ちは保留しない
      { name: 'メッセージだけ（状態・errorCode なし）', signal: { message: 'Waiting for user input' } },
    ];
    const deferrable: Array<{ name: string; signal: FailureSignal }> = [
      { name: '純粋な needs-input', signal: PURE_INPUT },
      { name: 'waiting-for-input', signal: { status: 'waiting_for_input' } },
      { name: 'errorCode input_required', signal: { errorCode: 'input_required' } },
      { name: 'exitCode 2 + needs-input', signal: { exitCode: 2, status: 'needs-input' } },
    ];

    it('isDeferrableInputWait: 併存ケースは false、純粋な入力待ちだけ true', () => {
      for (const c of coexist) assert.equal(isDeferrableInputWait(c.signal), false, c.name);
      for (const c of deferrable) assert.equal(isDeferrableInputWait(c.signal), true, c.name);
      assert.equal(isDeferrableInputWait({ status: 'cancelled' }), false, '取消は入力待ちではない');
      assert.equal(isDeferrableInputWait({ errorCode: 'test_failure', message: 'input required' }), false, 'errorCode の分類を優先');
      assert.equal(isDeferrableInputWait({ message: 'segfault' }), false);
    });

    it('分類器の既存出力は変えない（stepwise の互換）', () => {
      for (const c of [...coexist, ...deferrable]) {
        const before = classifyFailure(c.signal);
        isDeferrableInputWait(c.signal);
        assert.deepEqual(classifyFailure(c.signal), before, c.name);
      }
      assert.equal(classifyFailure({ status: 'needs-input', message: 'Quota exceeded. User input required.' }).kind, 'permission_or_input_required');
      assert.equal(classifyFailure({ status: 'needs-input', message: 'Quota exceeded. User input required.' }).action, 'pause_for_user');
      assert.equal(classifyFailure({ status: 'approval-required' }).kind, 'permission_or_input_required');
      assert.equal(classifyFailure({ errorCode: 'permission_denied' }).kind, 'permission_or_input_required');
      assert.equal(classifyFailure({ exitCode: 2 }).kind, 'permission_or_input_required');
    });

    for (const c of coexist) {
      it(`DAG: ${c.name} → INPUT_REQUIRED で全体停止（独立ステップを進めない）`, async () => {
        const h = dagHarness();
        h.executor.handler = handler(h, (id) => (id === 's1' ? failed(c.signal, true) : null));
        const res = await h.dag.run({ runId: h.runId, mode: 'C', steps: independentSteps(h, 3) });
        assert.equal(res.reason, 'INPUT_REQUIRED', JSON.stringify(res));
        assert.equal(res.stepId, 's1');
        assert.equal(res.deferred, undefined);
        assert.deepEqual(h.executor.calls.map((x) => x.stepId), ['s1']);
        assert.equal(h.storage.runs.get(h.runId)?.status, 'PAUSED');
        h.storage.close();
      });
    }

    it('DAG: 純粋な needs-input は保留して独立ステップを進める', async () => {
      const h = dagHarness();
      h.executor.handler = handler(h, (id) => (id === 's1' ? failed({ status: 'needs-input' }, true) : null));
      const res = await h.dag.run({ runId: h.runId, mode: 'C', steps: independentSteps(h, 3) });
      assert.equal(res.reason, 'STEPS_DEFERRED');
      assert.deepEqual([...res.completedStepIds].sort(), ['s2', 's3']);
      h.storage.close();
    });

    it('stepwise は併存の有無にかかわらず従来どおり INPUT_REQUIRED（分類結果が不変）', async () => {
      for (const c of [coexist[0]!, deferrable[0]!]) {
        const h = dagHarness({ policy: { ...policy, completionPolicy: 'stepwise' } });
        h.executor.handler = handler(h, (id) => (id === 's1' ? failed(c.signal, true) : null));
        const res = await h.dag.run({ runId: h.runId, mode: 'C', steps: independentSteps(h, 2) });
        assert.equal(res.reason, 'INPUT_REQUIRED', c.name);
        assert.deepEqual(res.details, ['failure=permission_or_input_required']);
        h.storage.close();
      }
    });
  });

  describe('R1-3: 並列停止後に終わった入力待ちステップも保留一覧に載る（終了順に依存しない）', () => {
    /** s1: 安全系停止（キャンセル）、s2: 入力待ち、s3 は s2 の依存先。Mode D で s1 / s2 が並列。 */
    async function runBoth(order: 'safety-first' | 'input-first', inputSignal: FailureSignal = PURE_INPUT, inputConfirmed = true) {
      const h = dagHarness();
      const [a, b, c] = independentSteps(h, 3);
      const steps = [a, b, { ...c, dependsOn: ['s2'] }] as DagStep[];
      h.executor.handler = handler(
        h,
        (id) => (id === 's1' ? failed({ status: 'cancelled' }, true) : id === 's2' ? failed(inputSignal, inputConfirmed) : null),
        // どちらも起動（attempt 作成）が済んでから終了する。先に終わる側が 15ms、後から終わる側が 60ms
        { delayMs: (id) => ((id === 's1') === (order === 'safety-first') ? 15 : 60) },
      );
      const res = await h.dag.run({ runId: h.runId, mode: 'D', steps });
      return { h, res };
    }

    for (const order of ['safety-first', 'input-first'] as const) {
      it(`${order}: 最初の安全系停止の理由を維持し、s2 と依存先 s3 を保留一覧へ載せる（再試行・新規起動はしない）`, async () => {
        const { h, res } = await runBoth(order);
        assert.equal(res.reason, 'STEP_CANCELLED', JSON.stringify(res));
        assert.equal(res.stepId, 's1');
        assert.deepEqual(res.deferred, [
          { stepId: 's2', reason: 'INPUT_REQUIRED' },
          { stepId: 's3', reason: 'BLOCKED_BY_DEFERRED' },
        ]);
        assert.deepEqual(h.executor.calls.map((c) => c.stepId).sort(), ['s1', 's2'], 's3 は起動しない・s2 は再試行しない');
        assert.equal(h.gate.calls, 0);
        assert.equal(h.storage.runs.get(h.runId)?.status, 'PAUSED');
        h.storage.close();
      });
    }

    it('停止後に終わった入力待ちでも、終了未確認・安全証拠の併存・stepwise は保留一覧に載せない', async () => {
      const unconfirmed = await runBoth('safety-first', PURE_INPUT, false);
      assert.equal(unconfirmed.res.deferred, undefined, '終了未確認');
      unconfirmed.h.storage.close();
      const quotaCoexist = await runBoth('safety-first', { status: 'needs-input', message: 'Quota exceeded. User input required.' });
      assert.equal(quotaCoexist.res.deferred, undefined, '使用量制限の併存');
      quotaCoexist.h.storage.close();

      const h = dagHarness({ policy: { ...policy, completionPolicy: 'stepwise' } });
      h.executor.handler = handler(h, (id) => (id === 's1' ? failed({ status: 'cancelled' }, true) : id === 's2' ? failed(PURE_INPUT, true) : null), {
        delayMs: (id) => (id === 's2' ? 60 : 15),
      });
      const res = await h.dag.run({ runId: h.runId, mode: 'D', steps: independentSteps(h, 2) });
      assert.equal(res.reason, 'STEP_CANCELLED');
      assert.equal('deferred' in res, false);
      h.storage.close();
    });

    it('停止後に終わった入力待ちでも、累積 attempt 上限を超えていれば保留一覧に載せない（R4-1）', async () => {
      const h = dagHarness();
      const [a, b, c] = independentSteps(h, 3);
      const steps = [a, b, { ...c, dependsOn: ['s2'] }] as DagStep[];
      h.executor.handler = handler(
        h,
        (id) => (id === 's1' ? failed({ status: 'cancelled' }, true) : id === 's2' ? failed(PURE_INPUT, true, { internalRetryCount: 10 }) : null),
        { delayMs: (id) => (id === 's1' ? 15 : 60) },
      );
      const res = await h.dag.run({ runId: h.runId, mode: 'D', steps });
      assert.equal(res.reason, 'STEP_CANCELLED', JSON.stringify(res));
      assert.equal(res.deferred, undefined);
      h.storage.close();
    });
  });

  describe('R1-4: 保留から再開しても完了済みステップの Handoff が最終品質ゲートへ渡る', () => {
    const handoff = (tag: string): Handoff => ({
      decisions: [`decision-${tag}`],
      changedFiles: [`src/${tag}.ts`],
      testResults: [{ command: `npm test ${tag}`, result: 'pass' }],
      unresolved: [`open-${tag}`],
    });
    /** s1 → s2（初回は入力待ち）、s3 は独立。 */
    function steps(h: Harness): DagStep[] {
      const [a, b, c] = independentSteps(h, 3);
      return [a, { ...b, dependsOn: ['s1'] }, c] as DagStep[];
    }
    const decisionsSeen = (h: DagHarness): string[] => (h.gate.lastContext?.handoffs ?? []).flatMap((x) => x.decisions).sort();

    async function firstRun(h: DagHarness) {
      let s2Calls = 0;
      h.executor.handler = handler(
        h,
        (id) => (id === 's2' && (s2Calls += 1) === 1 ? failed(PURE_INPUT, true, { handoff: handoff('s2-failed') }) : null),
        { ok: (id) => ({ status: 'succeeded', handoff: handoff(id) }) },
      );
      const first = await h.dag.run({ runId: h.runId, mode: 'C', steps: steps(h) });
      assert.equal(first.reason, 'STEPS_DEFERRED', JSON.stringify(first));
      return first;
    }

    it('保留の返却値に完了済みステップの Handoff（伏せ字化済み）が付き、未完了ステップの Handoff は含まない', async () => {
      const h = dagHarness();
      const first = await firstRun(h);
      assert.deepEqual(first.completedHandoffs?.map((x) => x.stepId).sort(), ['s1', 's3']);
      assert.ok(!JSON.stringify(first).includes('s2-failed'), '保留（未完了）ステップの Handoff は含めない');
      h.storage.close();
    });

    it('priorHandoffs を渡して再開すると、品質ゲートが初回分と再開分の Handoff を受け取る', async () => {
      const h = dagHarness();
      const first = await firstRun(h);
      h.controller.transitionRun(h.runId, 'REPLAN');
      const resumed = await h.dag.run({
        runId: h.runId,
        mode: 'C',
        steps: steps(h),
        completedStepIds: first.completedStepIds,
        ...(first.completedHandoffs === undefined ? {} : { priorHandoffs: first.completedHandoffs }),
      });
      assert.equal(resumed.status, 'succeeded', JSON.stringify(resumed));
      assert.equal(h.gate.calls, 1);
      assert.deepEqual(decisionsSeen(h), ['decision-s1', 'decision-s2', 'decision-s3'], '初回完了分（s1 / s3）と再開分（s2）がそろう');
      h.storage.close();
    });

    it('completedStepIds に無いステップの priorHandoffs は無視する', async () => {
      const h = dagHarness();
      const first = await firstRun(h);
      h.controller.transitionRun(h.runId, 'REPLAN');
      await h.dag.run({
        runId: h.runId,
        mode: 'C',
        steps: steps(h),
        completedStepIds: first.completedStepIds,
        priorHandoffs: [...(first.completedHandoffs ?? []), { stepId: 's2', handoff: handoff('stale-s2') }, { stepId: 'unknown', handoff: handoff('stale-unknown') }],
      });
      assert.deepEqual(decisionsSeen(h), ['decision-s1', 'decision-s2', 'decision-s3']);
      h.storage.close();
    });

    it('priorHandoffs を省略した既存の再開は従来どおり動く（互換: 再開分だけが渡る）', async () => {
      const h = dagHarness();
      const first = await firstRun(h);
      h.controller.transitionRun(h.runId, 'REPLAN');
      const resumed = await h.dag.run({ runId: h.runId, mode: 'C', steps: steps(h), completedStepIds: first.completedStepIds });
      assert.equal(resumed.status, 'succeeded');
      assert.deepEqual(decisionsSeen(h), ['decision-s2']);
      h.storage.close();
    });

    it('返す Handoff の自由文は伏せ字化される', async () => {
      const h = dagHarness();
      h.executor.handler = handler(h, (id) => (id === 's2' ? failed(PURE_INPUT, true) : null), {
        ok: (id) => ({
          status: 'succeeded',
          handoff: { ...handoff(id), decisions: [`token Authorization: Bearer ${SECRET}`], unresolved: [`password='${SECRET}'`], testResults: [{ command: 'npm test', result: 'fail', evidence: `Authorization: Bearer ${SECRET}` }] },
        }),
      });
      const res = await h.dag.run({ runId: h.runId, mode: 'C', steps: steps(h) });
      assert.equal(res.reason, 'STEPS_DEFERRED');
      assert.ok((res.completedHandoffs?.length ?? 0) > 0);
      assert.ok(!JSON.stringify(res).includes(SECRET), JSON.stringify(res));
      h.storage.close();
    });
  });
});

// ---------------------------------------------------------------------------
// AO-025 独立レビュー Round 2 回帰
// ---------------------------------------------------------------------------

describe('AO-025 独立レビュー Round 2', () => {
  const failed = (signal: FailureSignal, extra: Partial<Extract<StepExecutionOutcome, { status: 'failed' }>> = {}): StepExecutionOutcome => ({
    status: 'failed',
    attemptId: '',
    signal,
    externalTerminationConfirmed: true,
    ...extra,
  });
  const handoff = (tag: string): Handoff => ({
    decisions: [`decision-${tag}`],
    changedFiles: [`src/${tag}.ts`],
    testResults: [{ command: `npm test ${tag}`, result: 'pass' }],
    unresolved: [`open-${tag}`],
  });

  /** `failing` が返した失敗は実際に attempt を起動してから返す。成功は Handoff つき。 */
  function handler(h: DagHarness, failing: (stepId: string, calls: number) => StepExecutionOutcome | null) {
    const counts = new Map<string, number>();
    return async (step: DagStep): Promise<StepExecutionOutcome> => {
      const n = (counts.get(step.stepId) ?? 0) + 1;
      counts.set(step.stepId, n);
      const failure = failing(step.stepId, n);
      if (failure === null || failure.status !== 'failed') return { status: 'succeeded', handoff: handoff(step.stepId) };
      return { ...failure, attemptId: await dispatch(h, step.taskId, keyOf(R_A)) };
    };
  }

  describe('R2-1: 入力待ちの保留は許可リスト方式（安全系の停止を入力待ちとして保留しない）', () => {
    const NOT_DEFERRABLE: Array<{ name: string; signal: FailureSignal }> = [
      { name: 'permission needed', signal: { status: 'needs-input', message: 'permission needed' } },
      { name: 'APPROVAL_REQUIRED', signal: { status: 'needs-input', message: 'APPROVAL_REQUIRED' } },
      { name: 'permission_denied', signal: { status: 'needs-input', message: 'permission_denied' } },
      { name: 'quality gate failed', signal: { status: 'needs-input', message: 'quality gate failed' } },
      { name: '承認が必要です', signal: { status: 'needs-input', message: '承認が必要です' } },
      { name: '表記ゆれ（Permission-Needed）', signal: { status: 'needs-input', message: 'Permission-Needed' } },
      { name: '表記ゆれ（Approval_Required）', signal: { errorCode: 'input_required', message: 'Approval_Required' } },
      { name: '文中に入力待ちの語を含む混在メッセージ', signal: { status: 'needs-input', message: 'permission needed; input required' } },
      { name: '文中に入力待ちの語を含む混在（前置き）', signal: { status: 'needs-input', message: 'Please review the diff. Needs input' } },
      { name: '安全側の誤判定を許容（no approval required）', signal: { status: 'needs-input', message: 'no approval required' } },
      { name: '単なる waiting', signal: { status: 'waiting' } },
      { name: 'waiting + 入力待ち文言', signal: { status: 'waiting', message: 'waiting for input' } },
      { name: 'quota 併存（レート制限メッセージ）', signal: { status: 'needs-input', message: 'rate limit reached' } },
      { name: 'quota 併存（rateLimitResetAt）', signal: { status: 'needs-input', rateLimitResetAt: iso(3600) } },
      { name: '日本語の自由文', signal: { status: 'needs-input', message: '入力が必要です' } },
      { name: '不明な自由文', signal: { status: 'needs-input', message: 'something happened' } },
      { name: 'メッセージだけ（状態・errorCode なし）', signal: { message: 'needs input' } },
      { name: 'exitCode 2 だけ', signal: { exitCode: 2 } },
      // R3-1: 正規化で消える日本語・全角・改行の構造化シグナルは「未指定」扱いにせず拒否する
      { name: '日本語の status（承認待ち）+ errorCode input_required', signal: { status: '承認待ち', errorCode: 'input_required' } },
      { name: '全角の errorCode（ＡＰＰＲＯＶＡＬ＿ＲＥＱＵＩＲＥＤ）', signal: { status: 'needs-input', errorCode: 'ＡＰＰＲＯＶＡＬ＿ＲＥＱＵＩＲＥＤ' } },
      { name: 'status に改行と日本語（needs-input\\n承認が必要です）', signal: { status: 'needs-input\n承認が必要です' } },
      { name: 'status に日本語接尾辞（needs-input承認）', signal: { status: 'needs-input承認', errorCode: 'needs_input' } },
      // R4-4: 正規化で空になるメッセージは「空」とみなさない
      { name: 'メッセージが記号だけ（???）', signal: { status: 'needs-input', message: '???' } },
      { name: 'メッセージが記号だけ（---）', signal: { status: 'needs-input', message: '---' } },
      // R5-3: 数値のリセット時刻（契約外）も使用量制限の証拠として扱う
      { name: '数値の rateLimitResetAt', signal: { status: 'needs-input', rateLimitResetAt: 1893456000 } as unknown as FailureSignal },
    ];
    const DEFERRABLE: Array<{ name: string; signal: FailureSignal }> = [
      { name: 'status needs-input（メッセージなし）', signal: { status: 'needs-input' } },
      { name: 'status needs-input + Needs input.', signal: { status: 'needs-input', message: 'Needs input.' } },
      { name: 'status waiting_for_input + waiting for user input', signal: { status: 'waiting_for_input', message: 'Waiting for user input' } },
      { name: 'status awaiting-input + 前後の空白・感嘆符', signal: { status: 'awaiting-input', message: '  Awaiting-User-Input!! ' } },
      { name: 'errorCode input_required + User input required', signal: { errorCode: 'input_required', message: 'User_Input_Required' } },
      { name: 'errorCode needs_input', signal: { errorCode: 'needs_input' } },
      { name: 'status needs-input + 改行・複数空白', signal: { status: 'needs-input', message: 'waiting   for\n input。' } },
    ];

    it('isDeferrableInputWait: 許可リスト外はすべて false', () => {
      for (const c of NOT_DEFERRABLE) assert.equal(isDeferrableInputWait(c.signal), false, c.name);
    });

    it('isDeferrableInputWait: 全角の status は保留しない（分類も unknown になり DAG は FAILURE_INSPECT で全体停止する）', () => {
      assert.equal(isDeferrableInputWait({ status: 'ｎｅｅｄｓ－ｉｎｐｕｔ' }), false);
      assert.equal(isDeferrableInputWait({ status: 'needs-input', errorCode: '' }), false, '空文字の errorCode も拒否');
      // R4-4: 実行時に文字列以外のメッセージが来ても空扱いしない
      assert.equal(isDeferrableInputWait({ status: 'needs-input', message: { approval: true } } as unknown as FailureSignal), false);
      assert.equal(isDeferrableInputWait({ status: 'needs-input', message: '   ' }), true, '空白だけは空と同じ');
      // R5-3: 型によらずリセット時刻があれば保留しない
      for (const resetAt of [1893456000, { at: 1 }, ['x'], 0]) {
        assert.equal(isDeferrableInputWait({ status: 'needs-input', rateLimitResetAt: resetAt } as unknown as FailureSignal), false, JSON.stringify(resetAt));
      }
    });

    it('isDeferrableInputWait: 明確な単体の入力待ちだけ true', () => {
      for (const c of DEFERRABLE) assert.equal(isDeferrableInputWait(c.signal), true, c.name);
    });

    it('分類器の出力は変えない（安全系の文言も従来どおり permission_or_input_required / pause_for_user）', () => {
      for (const c of NOT_DEFERRABLE.slice(0, 5)) {
        const before = classifyFailure(c.signal);
        isDeferrableInputWait(c.signal);
        assert.deepEqual(classifyFailure(c.signal), before, c.name);
      }
      assert.equal(classifyFailure({ status: 'needs-input', message: 'quality gate failed' }).kind, 'permission_or_input_required');
    });

    for (const c of NOT_DEFERRABLE) {
      for (const mode of ['C', 'D'] as const) {
        it(`DAG（Mode ${mode}）: ${c.name} → INPUT_REQUIRED で全体停止し、後続を起動しない`, async () => {
          const h = dagHarness();
          const [a, b, d] = independentSteps(h, 3);
          const steps = [a, { ...b, dependsOn: ['s1'] }, d] as DagStep[];
          h.executor.handler = handler(h, (id) => (id === 's1' ? failed(c.signal) : null));
          const res = await h.dag.run({ runId: h.runId, mode, steps });
          assert.equal(res.reason, 'INPUT_REQUIRED', JSON.stringify(res));
          assert.equal(res.deferred, undefined);
          // Mode C は s1 だけ。Mode D は s1 と同時に起動済みの独立ステップ s3 までで、依存先 s2 は起動しない
          const launched = h.executor.calls.map((x) => x.stepId);
          assert.deepEqual(mode === 'C' ? launched : launched.filter((id) => id === 's2'), mode === 'C' ? ['s1'] : [], `launched=${launched.join()}`);
          assert.ok(launched.length <= h.dag.concurrencyFor(mode), '停止後に新規起動しない');
          assert.equal(h.storage.runs.get(h.runId)?.status, 'PAUSED');
          h.storage.close();
        });
      }
    }

    it('DAG: 明確な入力待ちは保留して独立ステップを進める', async () => {
      for (const c of DEFERRABLE) {
        const h = dagHarness();
        h.executor.handler = handler(h, (id) => (id === 's1' ? failed(c.signal) : null));
        const res = await h.dag.run({ runId: h.runId, mode: 'C', steps: independentSteps(h, 3) });
        assert.equal(res.reason, 'STEPS_DEFERRED', `${c.name}: ${JSON.stringify(res)}`);
        assert.deepEqual([...res.completedStepIds].sort(), ['s2', 's3'], c.name);
        h.storage.close();
      }
    });
  });

  describe('R2-2: ステップ ID は識別子に限る（秘密値入りは INVALID_DAG で拒否し、返却値で伏せ字化しない）', () => {
    const secretId = `s-Authorization: Bearer ${SECRET}`;

    it('validateDag: 識別子でない・秘密値らしい ID を拒否し、エラーに値を含めない', () => {
      const t = 'task-x';
      const bad = [
        secretId,
        '',
        'has space',
        '-leading',
        'a'.repeat(201),
        'a/b',
        `token=${SECRET}`,
        `sk-${'A'.repeat(40)}`,
        // R3-2: 接頭辞付きの既知トークン（直前の文字で既存の検出から外れる形）と、長い不透明な区画
        `build_ghp_${'A'.repeat(36)}`,
        `x.github_pat_${'B'.repeat(30)}`,
        `step-${'x'.repeat(21)}`,
        // R4-2: 区切りなしで英数字が直接付いた既知トークン（合成値）
        `buildghp_${'Z'.repeat(36)}`,
        `build${'AKIA'}${'ABCDEFGHIJKLMNOP'}`,
        `build_${'AKIA'}${'ABCDEFGHIJKLMNOP'}V2`,
        `build${'xoxb'}-${'1'.repeat(10)}-${'2'.repeat(10)}-${'q'.repeat(24)}`,
        `buildeyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.${'s'.repeat(43)}`,
      ];
      for (const id of bad) {
        const v = validateDag([{ stepId: id, taskId: t, dependsOn: [] }]);
        assert.equal(v.ok, false, JSON.stringify(id));
        if (!v.ok) assert.ok(!v.errors.join('\n').includes(SECRET), v.errors.join());
      }
      const dep = validateDag([{ stepId: 'ok', taskId: t, dependsOn: [secretId] }]);
      assert.equal(dep.ok, false, 'dependsOn も同じ検証を通す');
      if (!dep.ok) assert.ok(!dep.errors.join('\n').includes(SECRET));
      assert.equal(validateDag([{ stepId: 'step-1.a:b_c', taskId: t, dependsOn: [] }]).ok, true);
      // MCP 入力の上限（200 文字）までの非機密な識別子は受け付ける（区画は 20 文字以内）
      const long200 = Array.from({ length: 10 }, () => 'x'.repeat(19)).join('-').padEnd(200, 'y').slice(0, 200);
      assert.ok(long200.split('-').every((seg) => seg.length <= 20));
      assert.equal(long200.length, 200);
      assert.equal(validateDag([{ stepId: long200, taskId: t, dependsOn: [] }]).ok, true, '200 文字の識別子は受理');
      assert.equal(validateDag([{ stepId: `step-${'x'.repeat(20)}`, taskId: t, dependsOn: [] }]).ok, true, '20 文字の区画は受理');
    });

    it('正常完了するステップの ID に秘密値があっても、実行せず INVALID_DAG で拒否する', async () => {
      const h = dagHarness();
      const [a, b] = independentSteps(h, 2);
      const before = h.storage.runs.get(h.runId)?.status;
      const res = await h.dag.run({ runId: h.runId, mode: 'C', steps: [a, { ...b, stepId: secretId }] as DagStep[] });
      assert.equal(h.storage.runs.get(h.runId)?.status, before, '状態遷移しない');
      assert.equal(res.status, 'rejected');
      assert.equal(res.reason, 'INVALID_DAG');
      assert.equal(h.executor.calls.length, 0);
      assert.ok(!JSON.stringify(res).includes(SECRET), JSON.stringify(res));
      h.storage.close();
    });

    it('接頭辞付きの合成トークンを ID に持つ正常完了ステップも INVALID_DAG で拒否し、返却値に残さない（R3-2）', async () => {
      const prefixed = `build_ghp_${'A'.repeat(36)}`;
      for (const completionPolicy of ['run-to-completion', 'stepwise'] as const) {
        const h = dagHarness({ policy: { ...policy, completionPolicy } });
        const [a, b] = independentSteps(h, 2);
        const res = await h.dag.run({ runId: h.runId, mode: 'C', steps: [a, { ...b, stepId: prefixed }] as DagStep[] });
        assert.equal(res.reason, 'INVALID_DAG', completionPolicy);
        assert.equal(h.executor.calls.length, 0, completionPolicy);
        assert.ok(!JSON.stringify(res).includes(prefixed), JSON.stringify(res));
        h.storage.close();
      }
    });

    it('再開時の completedStepIds に秘密値入りの ID があっても INVALID_DAG で拒否し、値を返さない', async () => {
      const h = dagHarness();
      const res = await h.dag.run({ runId: h.runId, mode: 'C', steps: independentSteps(h, 2), completedStepIds: [secretId] });
      assert.equal(res.reason, 'INVALID_DAG');
      assert.equal(h.executor.calls.length, 0);
      assert.ok(!JSON.stringify(res).includes(SECRET), JSON.stringify(res));
      h.storage.close();
    });

    it('正常ケースでは返却値全体（completedStepIds・completedHandoffs・deferred・checkpoint）に秘密値が含まれない', async () => {
      const h = dagHarness();
      const [a, b, c] = independentSteps(h, 3);
      h.executor.handler = async (step, context) => {
        if (step.stepId !== 's2') return { status: 'succeeded', handoff: { ...handoff(step.stepId), decisions: [`Authorization: Bearer ${SECRET}`] } };
        return { ...failed({ status: 'needs-input' }), attemptId: await dispatch(h, step.taskId, context.route ?? keyOf(R_A)) };
      };
      const res = await h.dag.run({ runId: h.runId, mode: 'C', steps: [a, b, c] as DagStep[] });
      assert.equal(res.reason, 'STEPS_DEFERRED');
      assert.deepEqual([...res.completedStepIds].sort(), ['s1', 's3']);
      assert.deepEqual(res.completedHandoffs?.map((x) => x.stepId).sort(), ['s1', 's3']);
      assert.ok(!JSON.stringify(res).includes(SECRET), JSON.stringify(res));
      assert.ok(!allPersistedText(h).includes(SECRET));
      h.storage.close();
    });

    it('Handoff の report の未知フィールド・契約外の列挙値は返却値と再開用の Handoff に複製しない（R5-2）', async () => {
      const h = dagHarness();
      h.executor.handler = async (step, context) => {
        if (step.stepId !== 's2') {
          const report = { status: 'weird', scopeDeviation: [], delegationAttempted: 'yes', extra: `Authorization: Bearer ${SECRET}` };
          const bad = { ...handoff(step.stepId), testResults: [{ command: 'npm test', result: SECRET }], report, extraTop: SECRET };
          return { status: 'succeeded', handoff: bad as unknown as Handoff };
        }
        return { ...failed({ status: 'needs-input' }), attemptId: await dispatch(h, step.taskId, context.route ?? keyOf(R_A)) };
      };
      const res = await h.dag.run({ runId: h.runId, mode: 'C', steps: independentSteps(h, 3) });
      assert.equal(res.reason, 'STEPS_DEFERRED');
      assert.ok(!JSON.stringify(res).includes(SECRET), JSON.stringify(res.completedHandoffs));
      const first = res.completedHandoffs?.[0]?.handoff;
      // R7-2: 再委譲の申告は false と明示されたときだけ false（契約外の値は申告ありとして安全側に倒す）
      assert.deepEqual(first?.report, { status: 'failed', scopeDeviation: [], delegationAttempted: true });
      assert.equal(first?.testResults[0]?.result, 'not-run');
      assert.equal('extraTop' in (first ?? {}), false);
      h.storage.close();
    });
  });

  describe('R2-3: 再開後にもう一度止まっても完了済みステップの Handoff を返す（run-to-completion のみ）', () => {
    /** s1 → s2（初回は入力待ち）、s3 は独立。 */
    function steps(h: Harness): DagStep[] {
      const [a, b, c] = independentSteps(h, 3);
      return [a, { ...b, dependsOn: ['s1'] }, c] as DagStep[];
    }
    const sortedIds = (hs: readonly { stepId: string }[] | undefined): string[] => (hs ?? []).map((x) => x.stepId).sort();

    async function firstRun(h: DagHarness) {
      let s2Calls = 0;
      h.executor.handler = handler(h, (id) => (id === 's2' && (s2Calls += 1) === 1 ? failed({ status: 'needs-input' }) : null));
      const first = await h.dag.run({ runId: h.runId, mode: 'C', steps: steps(h) });
      assert.equal(first.reason, 'STEPS_DEFERRED', JSON.stringify(first));
      h.controller.transitionRun(h.runId, 'REPLAN');
      return first;
    }
    const resume = (h: DagHarness, prev: DagRunResult, extra: { approvalGates?: ApprovalGateId[] } = {}) =>
      h.dag.run({
        runId: h.runId,
        mode: 'C',
        steps: steps(h),
        completedStepIds: prev.completedStepIds,
        ...(prev.completedHandoffs === undefined ? {} : { priorHandoffs: prev.completedHandoffs }),
        ...extra,
      });

    it('保留 → 再開 → G-RESULT 承認待ち → 承認後に再開: 各段階で Handoff が引き継がれ、最終品質ゲートに全ステップ分が届く', async () => {
      const h = dagHarness();
      const first = await firstRun(h);
      assert.deepEqual(sortedIds(first.completedHandoffs), ['s1', 's3']);

      const second = await resume(h, first, { approvalGates: ['G-RESULT'] });
      assert.equal(second.reason, 'APPROVAL_REQUIRED', JSON.stringify(second));
      assert.equal(second.approval?.gate, 'G-RESULT');
      assert.deepEqual(sortedIds(second.completedHandoffs), ['s1', 's2', 's3'], '承認待ちでも初回分 + 再開分の Handoff を返す');
      assert.equal(h.gate.calls, 1);

      h.controller.decideApproval(second.approval?.approvalId ?? '', 'approved');
      const third = await resume(h, second, { approvalGates: ['G-RESULT'] });
      assert.equal(third.status, 'succeeded', JSON.stringify(third));
      assert.equal('completedHandoffs' in third, false, '成功時は再開が不要なので付けない');
      assert.equal(h.gate.calls, 2);
      assert.deepEqual((h.gate.lastContext?.handoffs ?? []).flatMap((x) => x.decisions).sort(), ['decision-s1', 'decision-s2', 'decision-s3'], '最終の品質ゲートが全ステップの Handoff を受け取る');
      h.storage.close();
    });

    it('品質ゲート不合格をはさんでも Handoff が失われない', async () => {
      const h = dagHarness();
      const first = await firstRun(h);
      h.gate.verdict = { passed: false, reasons: ['review-needed'] };
      const second = await resume(h, first);
      assert.equal(second.reason, 'QUALITY_GATE_FAILED', JSON.stringify(second));
      assert.deepEqual(sortedIds(second.completedHandoffs), ['s1', 's2', 's3']);

      h.controller.transitionRun(h.runId, 'REPLAN');
      h.gate.verdict = { passed: true, reasons: [] };
      const third = await resume(h, second);
      assert.equal(third.status, 'succeeded', JSON.stringify(third));
      assert.deepEqual((h.gate.lastContext?.handoffs ?? []).flatMap((x) => x.decisions).sort(), ['decision-s1', 'decision-s2', 'decision-s3']);
      h.storage.close();
    });

    it('安全系停止（取消）・再開前の承認待ち（G-OPERATE）でも、完了済みステップの Handoff を返す', async () => {
      const h = dagHarness();
      h.executor.handler = handler(h, (id) => (id === 's2' ? failed({ status: 'cancelled' }) : null));
      const cancelled = await h.dag.run({ runId: h.runId, mode: 'C', steps: steps(h) });
      assert.equal(cancelled.reason, 'STEP_CANCELLED', JSON.stringify(cancelled));
      assert.deepEqual(sortedIds(cancelled.completedHandoffs), [...cancelled.completedStepIds].sort());
      assert.ok((cancelled.completedHandoffs?.length ?? 0) > 0);
      h.storage.close();

      const g = dagHarness();
      const prior = [{ stepId: 's1', handoff: handoff('s1') }];
      const blocked = await g.dag.run({ runId: g.runId, mode: 'C', steps: steps(g), completedStepIds: ['s1'], priorHandoffs: prior, approvalGates: ['G-OPERATE'] });
      assert.equal(blocked.reason, 'APPROVAL_REQUIRED', JSON.stringify(blocked));
      assert.deepEqual(sortedIds(blocked.completedHandoffs), ['s1']);
      g.storage.close();
    });

    it('stepwise では従来の返却形式を保ち、completedHandoffs のキーを付けない', async () => {
      const h = dagHarness({ policy: { ...policy, completionPolicy: 'stepwise' } });
      const [a, b] = independentSteps(h, 2);
      h.executor.handler = handler(h, (id) => (id === 's2' ? failed({ status: 'needs-input' }) : null));
      const stopped = await h.dag.run({ runId: h.runId, mode: 'C', steps: [a, b] as DagStep[] });
      assert.equal(stopped.reason, 'INPUT_REQUIRED');
      assert.equal('completedHandoffs' in stopped, false);
      assert.equal('deferred' in stopped, false);

      const g = dagHarness({ policy: { ...policy, completionPolicy: 'stepwise' } });
      g.executor.handler = handler(g, () => null);
      const gated = await g.dag.run({ runId: g.runId, mode: 'C', steps: independentSteps(g, 2), approvalGates: ['G-RESULT'] });
      assert.equal(gated.reason, 'APPROVAL_REQUIRED');
      assert.equal('completedHandoffs' in gated, false);
      h.storage.close();
      g.storage.close();
    });
  });
});

describe('AO-025 独立レビュー Round 6', () => {
  // 合成の模擬トークン（実在しない値。ソース上で連結して組み立てる）
  const GOOGLE_KEY = 'AIza' + 'a'.repeat(10) + '-' + 'b'.repeat(12) + '_' + 'c'.repeat(11);
  const GITHUB_TOKEN = 'ghp' + '_' + 'Q'.repeat(36);
  const OPENAI_KEY = 'sk' + '-' + 'R'.repeat(40);
  const AWS_KEY = 'AKIA' + 'ABCDEFGHIJKLMNOP';
  const BODIES = [GOOGLE_KEY, GITHUB_TOKEN, OPENAI_KEY, AWS_KEY];
  /** 既知トークンの前後に英数字・区切りを直接付けた形（既存の検出の前後条件を外れる）。 */
  const glued = BODIES.flatMap((t) => [`build${t}`, `build-${t}`, `${t}V2`, `(x=build${t}V2)`]);
  /** R8: 先行する目印と重なる既知形式・正規化で秘密キーになるキー名（合成値）。 */
  const overlapping = [
    'buildxoxo' + 'xoxb-' + '1'.repeat(12) + '-' + '2'.repeat(12) + '-' + 'ABCDEFGHIJKLMNOPQRST',
    'buildprivat' + 'eyJ' + 'AAAA.BBBB.CCCC',
    'buildT_O_K_E_N=demo',
    'buildp-w-d:demo',
    // R9: JSON エスケープ空白を挟むキー名（文字としてのバックスラッシュ）・小文字の WSL ホームパス
    'buildtoken\\t=demo',
    'buildpwd\\u0020:demo',
    'buildsecret\\n\\r=demo',
    'build/mnt/c/users/demo/file',
    'build/MNT/C/USERS/demo/file',
    // R10: 窓の長さを超えるエスケープ空白（境界の前後）・Unicode エスケープ・多重バックスラッシュ
    ...[28, 29, 30, 120].map((n) => 'buildtoken' + '\\t'.repeat(n) + '=demo'),
    'buildtoken' + '\\u0020'.repeat(10) + '=demo',
    'buildpwd' + '\\\\\\U000A'.repeat(12) + ':demo',
    // R11: 先行する引用符付きキーの閉じ引用符から始まる引用符付きキー（窓の境界の前後・エスケープ引用符）
    ...[27, 28, 29, 30].map((n) => '"build"token"' + '\\t'.repeat(n) + '=demo'),
    ...[27, 28, 29, 30].map((n) => '\\"build\\"token\\"' + '\\t'.repeat(n) + '=demo'),
  ];
  const leaked = (text: string): string[] => [...BODIES.filter((t) => text.includes(t) || text.includes(t.slice(4, 24))), ...overlapping.filter((t) => text.includes(t))];

  const handoff = (tag: string): Handoff => ({
    decisions: [`decision-${tag}`],
    changedFiles: [`src/${tag}.ts`],
    testResults: [{ command: `npm test ${tag}`, result: 'pass' }],
    unresolved: [`open-${tag}`],
  });
  const secretHandoff = (tag: string): Handoff => ({
    decisions: [`decision-${tag}`, ...glued, ...overlapping],
    changedFiles: [`src/${tag}.ts`, `build${GITHUB_TOKEN}`],
    testResults: [{ command: `npm test build${OPENAI_KEY}`, result: 'pass', evidence: `log build${GOOGLE_KEY}` }],
    unresolved: [`${AWS_KEY}V2 remains`],
    report: { status: 'succeeded', scopeDeviation: [`build${GOOGLE_KEY}`], delegationAttempted: false },
  });

  describe('R6-1: 返却する completedHandoffs に、前後に英数字が付いた既知トークンを残さない', () => {
    it('hasEmbeddedSecret: 接頭辞・接尾辞付きの既知トークンを検出し、通常の語は検出しない', () => {
      for (const word of [...glued, ...overlapping]) assert.equal(hasEmbeddedSecret(word), true, word);
      assert.equal(hasEmbeddedSecret(`build${'0123456789abcdef'.repeat(2)}x`), true, '英数字が後ろに付いた 32 桁の 16 進');
      assert.equal(hasEmbeddedSecret('x'.repeat(257)), true, '検査上限を超える語は安全側に倒す');
      assert.equal(hasEmbeddedSecret(`a-${'x'.repeat(127)}`), true, '接尾辞をすべて検査する上限（128 文字）を超える記号入りの語は安全側に倒す');
      assert.equal(hasEmbeddedSecret(`a-${'x'.repeat(126)}`), false, '128 文字までの記号入りの通常語は残す');
      assert.equal(hasEmbeddedSecret('w'.repeat(255)), false, '記号のない 256 文字までの語は残す');
      for (const word of ['decision-s1', 'src/core/orchestrator/dag-runner.ts', 'npm', 'test:unit', '[REDACTED]', 'step-1.a:b_c']) {
        assert.equal(hasEmbeddedSecret(word), false, word);
      }
    });

    it('run-to-completion の品質ゲート不合格: 返却値に模擬トークンが残らない（stepwise は従来どおり付けない）', async () => {
      for (const completionPolicy of ['run-to-completion', 'stepwise'] as const) {
        const h = dagHarness({ policy: { ...policy, completionPolicy } });
        h.executor.handler = async (step) => ({ status: 'succeeded', handoff: secretHandoff(step.stepId) });
        h.gate.verdict = { passed: false, reasons: ['review-needed'] };
        const res = await h.dag.run({ runId: h.runId, mode: 'C', steps: independentSteps(h, 2) });
        assert.equal(res.reason, 'QUALITY_GATE_FAILED', completionPolicy);
        assert.deepEqual(leaked(JSON.stringify(res)), [], completionPolicy);
        if (completionPolicy === 'run-to-completion') {
          assert.equal(res.completedHandoffs?.length, 2);
          assert.equal(res.completedHandoffs?.[0]?.handoff.decisions[0], 'decision-s1', '通常の語は残す');
        }
        h.storage.close();
      }
    });

    it('priorHandoffs 経由の再開（G-OPERATE 承認待ち）でも、返却値に模擬トークンが残らない', async () => {
      const h = dagHarness();
      const [a, b] = independentSteps(h, 2);
      const res = await h.dag.run({
        runId: h.runId,
        mode: 'C',
        steps: [a, { ...b, dependsOn: ['s1'] }] as DagStep[],
        completedStepIds: ['s1'],
        priorHandoffs: [{ stepId: 's1', handoff: secretHandoff('s1') }],
        approvalGates: ['G-OPERATE'],
      });
      assert.equal(res.reason, 'APPROVAL_REQUIRED', JSON.stringify(res));
      assert.equal(res.completedHandoffs?.length, 1);
      assert.deepEqual(leaked(JSON.stringify(res)), []);
      h.storage.close();
    });
  });

  describe('R6-2: 区画 20 文字以内でも、接頭辞・内部区切り付きの既知トークンをステップ ID として受け付けない', () => {
    it('isValidStepId: 実長相当の模擬トークンを含む ID を拒否する（区画はすべて 20 文字以内）', () => {
      assert.equal(GOOGLE_KEY.length, 39);
      const ids = [`build${GOOGLE_KEY}`, `build-${GOOGLE_KEY}`, `${GOOGLE_KEY}V2`, `s1.${GOOGLE_KEY}`, overlapping[1]!, overlapping[3]!];
      for (const id of ids) {
        assert.ok(id.split(/[._:-]/).every((seg) => seg.length <= 20), id);
        assert.equal(isValidStepId(id), false, id);
      }
      for (const id of ['s1', 'implement', 's-rev-final', 'step-1.a:b_c', 'review']) assert.equal(isValidStepId(id), true, id);
    });

    it('stepId・dependsOn・completedStepIds のいずれでも、両ポリシーで INVALID_DAG として拒否し値を返さない', async () => {
      const id = `build${GOOGLE_KEY}`;
      for (const completionPolicy of ['run-to-completion', 'stepwise'] as const) {
        const cases = (h: DagHarness): Array<Parameters<DagHarness['dag']['run']>[0]> => {
          const [a, b] = independentSteps(h, 2);
          return [
            { runId: h.runId, mode: 'C', steps: [a, { ...b, stepId: id }] as DagStep[] },
            { runId: h.runId, mode: 'C', steps: [a, { ...b, dependsOn: [id] }] as DagStep[] },
            { runId: h.runId, mode: 'C', steps: [a, b] as DagStep[], completedStepIds: [id] },
          ];
        };
        for (let i = 0; i < 3; i += 1) {
          const h = dagHarness({ policy: { ...policy, completionPolicy } });
          const res = await h.dag.run(cases(h)[i]!);
          assert.equal(res.reason, 'INVALID_DAG', `${completionPolicy} case=${i}`);
          assert.equal(h.executor.calls.length, 0);
          assert.deepEqual(leaked(JSON.stringify(res)), [], `${completionPolicy} case=${i}`);
          h.storage.close();
        }
      }
    });
  });

  describe('R6-3: 契約外の Handoff でも停止結果を返し、品質証拠は安全側に倒す', () => {
    const resumeWith = async (priorHandoffs: unknown) => {
      const h = dagHarness();
      const [a, b] = independentSteps(h, 2);
      const res = await h.dag.run({
        runId: h.runId,
        mode: 'C',
        steps: [a, { ...b, dependsOn: ['s1'] }] as DagStep[],
        completedStepIds: ['s1'],
        priorHandoffs: priorHandoffs as StepHandoff[],
        approvalGates: ['G-OPERATE'],
      });
      h.storage.close();
      return res;
    };

    it('null・null 要素・toString を持たない値・配列でない priorHandoffs でも例外にならない', async () => {
      const inputs: unknown[] = [
        [{ stepId: 's1', handoff: null }],
        [{ stepId: 's1', handoff: { ...handoff('s1'), testResults: [null] } }],
        [{ stepId: 's1', handoff: { ...handoff('s1'), decisions: [{ toString: null }] } }],
        [{ stepId: 's1', handoff: { ...handoff('s1'), report: null } }],
        [null, { stepId: 's1', handoff: handoff('s1') }],
        [{ stepId: 1, handoff: handoff('s1') }],
        { stepId: 's1', handoff: handoff('s1') },
      ];
      for (const input of inputs) {
        const res = await resumeWith(input);
        assert.equal(res.reason, 'APPROVAL_REQUIRED', JSON.stringify(input));
      }
    });

    it('契約外の値は [INVALID] / not-run / failed に置き換えて返す', async () => {
      const res = await resumeWith([
        { stepId: 's1', handoff: { decisions: [{ toString: null }, 'ok'], changedFiles: 'x', testResults: [null, { command: 1, result: 'pass' }], unresolved: [], report: 'yes' } },
      ]);
      const got = res.completedHandoffs?.[0]?.handoff;
      assert.deepEqual(got, {
        decisions: ['[INVALID]', 'ok'],
        changedFiles: ['[INVALID]'],
        testResults: [
          { command: '[INVALID]', result: 'not-run' },
          { command: '[INVALID]', result: 'not-run' },
        ],
        unresolved: [],
        report: { status: 'failed', scopeDeviation: ['[INVALID]'], delegationAttempted: true },
      });
      const empty = await resumeWith([{ stepId: 's1', handoff: null }]);
      assert.equal(empty.completedHandoffs?.[0]?.handoff.report?.status, 'failed');
    });

    it('executor が契約外の Handoff を返しても、品質ゲートには組み立て直した値が渡る', async () => {
      const h = dagHarness();
      h.executor.handler = async (step) => ({
        status: 'succeeded',
        handoff: (step.stepId === 's1' ? null : { ...handoff(step.stepId), testResults: [null] }) as unknown as Handoff,
      });
      const res = await h.dag.run({ runId: h.runId, mode: 'C', steps: independentSteps(h, 2) });
      assert.equal(res.status, 'succeeded', JSON.stringify(res));
      const handoffs = h.gate.lastContext?.handoffs ?? [];
      assert.deepEqual(handoffs.map((x) => x.report?.status ?? null), ['failed', null]);
      assert.deepEqual(handoffs[1]?.testResults, [{ command: '[INVALID]', result: 'not-run' }]);
      h.storage.close();
    });
  });

  describe('R7-1: 長い Handoff でも返却値の伏せ字化が実用的な時間で終わる', () => {
    it('約 64 KiB の通常語・ファイルパス・255 文字の語を、それぞれ短時間で伏せ字化する（停止結果の再生成でも再検査しない）', async () => {
      const inputs = {
        short: Array.from({ length: 13_000 }, () => 'word').join(' '),
        paths: Array.from({ length: 1_800 }, () => 'src/core/orchestrator/dag-runner.ts').join(' '),
        long: Array.from({ length: 250 }, () => 'w'.repeat(255)).join(' '),
      };
      for (const [name, text] of Object.entries(inputs)) {
        const h = dagHarness();
        h.executor.handler = async (step) => ({ status: 'succeeded', handoff: { ...handoff(step.stepId), decisions: [text] } });
        h.gate.verdict = { passed: false, reasons: ['review-needed'] };
        const started = performance.now();
        const res = await h.dag.run({ runId: h.runId, mode: 'C', steps: independentSteps(h, 2) });
        const elapsed = performance.now() - started;
        assert.equal(res.reason, 'QUALITY_GATE_FAILED');
        assert.equal(res.completedHandoffs?.[0]?.handoff.decisions[0], text, `${name}: 通常の語は変えない`);
        // CI の低速な実行環境でも余裕を持たせた上限（修正前は 255 文字の語で数秒かかっていた）
        assert.ok(elapsed < 1_500, `${name}: ${elapsed.toFixed(0)}ms`);
        h.storage.close();
      }
    });
  });

  describe('R11: 記号入りの語は全位置の接尾辞を検査しても実用的な時間で終わる', () => {
    it('接尾辞をすべて検査する上限ちょうど（128 文字）の記号入りの語 250 個（約 32 KiB）を短時間で判定する', () => {
      const word = 'abcd-'.repeat(26).slice(0, 128);
      const started = performance.now();
      for (let i = 0; i < 250; i += 1) assert.equal(hasEmbeddedSecret(word), false);
      const elapsed = performance.now() - started;
      assert.ok(elapsed < 2_000, `${elapsed.toFixed(0)}ms`);
    });
  });

  describe('R7-2: 契約外の品質証拠を正常な報告に変えない', () => {
    const bad = {
      decisions: [],
      changedFiles: [],
      unresolved: 'open issue',
      testResults: [{ command: null, result: 'pass' }],
      report: { status: 'succeeded', scopeDeviation: 'out of scope', delegationAttempted: 'true' },
    };
    const expected = {
      decisions: [],
      changedFiles: [],
      testResults: [{ command: '[INVALID]', result: 'not-run' }],
      unresolved: ['[INVALID]'],
      report: { status: 'failed', scopeDeviation: ['[INVALID]'], delegationAttempted: true },
    };

    it('executor 経路: 品質ゲートに failed / not-run / [INVALID] として渡る', async () => {
      const h = dagHarness();
      h.executor.handler = async (step) => ({ status: 'succeeded', handoff: (step.stepId === 's1' ? bad : handoff(step.stepId)) as unknown as Handoff });
      await h.dag.run({ runId: h.runId, mode: 'C', steps: independentSteps(h, 2) });
      assert.deepEqual(h.gate.lastContext?.handoffs[0], expected);
      h.storage.close();
    });

    it('priorHandoffs 経路: 再開時の品質ゲートと返却値に同じく安全側の値で渡る', async () => {
      const h = dagHarness();
      const [a, b] = independentSteps(h, 2);
      h.gate.verdict = { passed: false, reasons: ['review-needed'] };
      const res = await h.dag.run({
        runId: h.runId,
        mode: 'C',
        steps: [a, { ...b, dependsOn: ['s1'] }] as DagStep[],
        completedStepIds: ['s1'],
        priorHandoffs: [{ stepId: 's1', handoff: bad as unknown as Handoff }],
      });
      assert.equal(res.reason, 'QUALITY_GATE_FAILED');
      assert.deepEqual(h.gate.lastContext?.handoffs[0], expected);
      assert.deepEqual(res.completedHandoffs?.find((x) => x.stepId === 's1')?.handoff, expected);
      h.storage.close();
    });
  });
});

describe('AO-026 独立レビュー R1: 返却境界に、重なり・入れ子・埋め込みの既知形式と値の断片を残さない', () => {
  // 合成の模擬トークン（実在しない値。ソース上で連結して組み立てる）
  const GH_A = 'ghp' + '_' + 'ABCDEFGHIJKLMNOP';
  const GH_B = 'ghp' + '_' + 'QRSTUVWXYZ123456';
  const LEGACY_A = 'sk' + '-' + 'aB1cD2eF3gH4iJ5kL6mN7oP8qR9sT0uV';
  const LEGACY_B = 'sk' + '-' + 'zY9xW8vU7tS6rQ5pO4nM3lK2jI1hG0fE';
  const JWT_HEAD = 'eyJhbGciOiJIUzI1NiJ9';
  const JWT_PAYLOAD = 'eyJhIjoxfQ';
  const LONG_KEY_JWT = `${Buffer.from('{"https://example.org/key":1,"alg":"HS256"}', 'utf8').toString('base64url')}.${JWT_PAYLOAD}.TAILSIGNATURE`;
  const SCOPED_KEY = 'sk' + '-proj-' + 'Z'.repeat(65) + '1234567890';

  /** 入力（返却境界を通す文字列）と、出力に残ってはならない値の断片。 */
  const cases: ReadonlyArray<{ name: string; input: string; secrets: readonly string[] }> = [
    { name: 'HIGH-1 同形式の重なり（GitHub）', input: `build${GH_A}${GH_B}`, secrets: ['QRSTUVWXYZ123456', 'ABCDEFGHIJKLMNOP'] },
    { name: 'HIGH-1 同形式の重なり（旧形式 sk-）', input: `build${LEGACY_A}${LEGACY_B}`, secrets: ['zY9xW8vU7tS6rQ5pO4nM3lK2jI1hG0fE', 'tS6rQ5pO4nM3lK2jI1hG0fE'] },
    { name: 'HIGH-2 埋め込まれたスキーム + 別のスキーム', input: 'buildToken Bearer DEMOVALUE', secrets: ['DEMOVALUE'] },
    { name: 'HIGH-2 複数行の引用値', input: 'buildToken Bearer "oneUniqueX\ntwoUniqueY"', secrets: ['oneUniqueX', 'twoUniqueY'] },
    { name: 'HIGH-2 エスケープ引用符', input: 'buildToken Bearer \\"oneUniqueX twoUniqueY\\"', secrets: ['oneUniqueX', 'twoUniqueY'] },
    { name: 'HIGH-2 秘密のコマンドライン引数', input: 'buildToken --password DEMOVALUE', secrets: ['DEMOVALUE'] },
    { name: 'HIGH-2 秘密キー', input: 'buildToken password: DEMOVALUE', secrets: ['DEMOVALUE'] },
    { name: 'HIGH-3 署名が次のヘッダーを兼ねる JWT の連なり', input: `build${JWT_HEAD}.${JWT_PAYLOAD}.${JWT_HEAD}.${JWT_PAYLOAD}.TAILSIGNATURE`, secrets: ['TAILSIGNATURE', JWT_PAYLOAD] },
    { name: 'HIGH-4 URL 形式の最初のキーを持つ JWT', input: LONG_KEY_JWT, secrets: ['TAILSIGNATURE', JWT_PAYLOAD] },
    { name: 'MEDIUM-2 数字が先頭 60 文字より後ろにある sk-proj-', input: `build${SCOPED_KEY}`, secrets: ['1234567890', 'ZZZZZZZZZZ'] },
  ];

  const textsOf = (handoff: Handoff): string[] => [
    ...handoff.decisions,
    ...handoff.changedFiles,
    ...handoff.testResults.flatMap((t) => [t.command, t.evidence ?? '']),
    ...handoff.unresolved,
    ...(handoff.report?.scopeDeviation ?? []),
  ];

  /** 返却する Handoff のすべての自由文欄に同じ入力を入れる（通常の語を 1 つ混ぜ、通常の語が残ることも確かめる）。 */
  const handoffWith = (tag: string, input: string): Handoff => ({
    decisions: [`decision-${tag}`, input],
    changedFiles: [`src/${tag}.ts`, input],
    testResults: [{ command: `npm test ${input}`, result: 'pass', evidence: `log ${input}` }],
    unresolved: [input],
    report: { status: 'succeeded', scopeDeviation: [input], delegationAttempted: false },
  });

  const assertClean = (handoff: Handoff | undefined, secrets: readonly string[], label: string): void => {
    assert.ok(handoff !== undefined, label);
    const texts = textsOf(handoff);
    assert.equal(handoff.decisions[0], 'decision-s1', `${label}: 通常の語は残す`);
    for (const text of texts) {
      for (const secret of secrets) assert.ok(!text.includes(secret), `${label}: leaked ${JSON.stringify(secret)} in ${JSON.stringify(text)}`);
      assert.ok(!/\[REDACTED(?::[A-Z_]+)?\][A-Za-z0-9_]/.test(text), `${label}: 伏せ字の直後に断片が残る ${JSON.stringify(text)}`);
    }
  };

  for (const { name, input, secrets } of cases) {
    it(`${name}: run-to-completion の品質ゲート不合格で返す completedHandoffs と、priorHandoffs 経由の返却値に残らない`, async () => {
      const h = dagHarness({ policy: { ...policy, completionPolicy: 'run-to-completion' } });
      h.executor.handler = async (step) => ({ status: 'succeeded', handoff: handoffWith(step.stepId, input) });
      h.gate.verdict = { passed: false, reasons: ['review-needed'] };
      const res = await h.dag.run({ runId: h.runId, mode: 'C', steps: independentSteps(h, 2) });
      assert.equal(res.reason, 'QUALITY_GATE_FAILED');
      assert.equal(res.completedHandoffs?.length, 2);
      assertClean(res.completedHandoffs?.[0]?.handoff, secrets, 'completedHandoffs');
      assert.ok(!JSON.stringify(res).includes(secrets[0] ?? '\u0000'), 'JSON 全体にも残らない');
      h.storage.close();

      const g = dagHarness();
      const [a, b] = independentSteps(g, 2);
      const resumed = await g.dag.run({
        runId: g.runId,
        mode: 'C',
        steps: [a, { ...b, dependsOn: ['s1'] }] as DagStep[],
        completedStepIds: ['s1'],
        priorHandoffs: [{ stepId: 's1', handoff: handoffWith('s1', input) }],
        approvalGates: ['G-OPERATE'],
      });
      assert.equal(resumed.reason, 'APPROVAL_REQUIRED', JSON.stringify(resumed));
      assertClean(resumed.completedHandoffs?.find((x) => x.stepId === 's1')?.handoff, secrets, 'priorHandoffs');
      g.storage.close();
    });
  }

  it('hasEmbeddedSecret: 空白を含まない R1 の入力を検出し、通常の語は検出しない', () => {
    for (const { name, input } of cases.filter((c) => !/\s/.test(c.input))) assert.equal(hasEmbeddedSecret(input), true, name);
    for (const word of ['decision-s1', 'src/core/orchestrator/dag-runner.ts', 'step-1.a:b_c', 'npm']) {
      assert.equal(hasEmbeddedSecret(word), false, word);
    }
  });
});

// AO-026 R2 / R3 の返却境界テストが共有する（`completedHandoffs` と `priorHandoffs` 経由の返却値を取り出す）
/** 返却する Handoff のすべての自由文欄から、自由文を取り出す。 */
const textsOf = (handoff: Handoff): string[] => [
  ...handoff.decisions,
  ...handoff.changedFiles,
  ...handoff.testResults.flatMap((t) => [t.command, t.evidence ?? '']),
  ...handoff.unresolved,
  ...(handoff.report?.scopeDeviation ?? []),
];

const handoffWith = (tag: string, inputs: readonly string[]): Handoff => ({
  decisions: [`decision-${tag}`, ...inputs],
  changedFiles: [`src/${tag}.ts`, ...inputs],
  testResults: inputs.map((input) => ({ command: `npm test ${input}`, result: 'pass' as const, evidence: `log ${input}` })),
  unresolved: [...inputs],
  report: { status: 'succeeded', scopeDeviation: [...inputs], delegationAttempted: false },
});

/** 品質ゲート不合格の `completedHandoffs` と、再開時の `priorHandoffs` 経由の返却値（どちらも置換後）を返す。 */
const returnedHandoffs = async (inputs: readonly string[]): Promise<{ completed: Handoff | undefined; prior: Handoff | undefined }> => {
  const h = dagHarness({ policy: { ...policy, completionPolicy: 'run-to-completion' } });
  h.executor.handler = async (step) => ({ status: 'succeeded', handoff: handoffWith(step.stepId, inputs) });
  h.gate.verdict = { passed: false, reasons: ['review-needed'] };
  const res = await h.dag.run({ runId: h.runId, mode: 'C', steps: independentSteps(h, 2) });
  assert.equal(res.reason, 'QUALITY_GATE_FAILED');
  const completed = res.completedHandoffs?.[0]?.handoff;
  h.storage.close();

  const g = dagHarness();
  const [a, b] = independentSteps(g, 2);
  const resumed = await g.dag.run({
    runId: g.runId,
    mode: 'C',
    steps: [a, { ...b, dependsOn: ['s1'] }] as DagStep[],
    completedStepIds: ['s1'],
    priorHandoffs: [{ stepId: 's1', handoff: handoffWith('s1', inputs) }],
    approvalGates: ['G-OPERATE'],
  });
  assert.equal(resumed.reason, 'APPROVAL_REQUIRED', JSON.stringify(resumed));
  const prior = resumed.completedHandoffs?.find((x) => x.stepId === 's1')?.handoff;
  g.storage.close();
  return { completed, prior };
};

describe('AO-026 独立レビュー R2: 返却境界に、文脈依存の規則（スキーム・キー・オプション・継続行・JWT）の値を残さない', () => {
  const JWT_PAYLOAD = 'eyJhIjoxfQ';
  const NON_ASCII_JWT = `build${Buffer.from('{"a名":1,"alg":"HS256"}', 'utf8').toString('base64url')}.${JWT_PAYLOAD}.TAILSIGNATURE`;

  /** 入力（返却境界を通す文字列）と、出力に残ってはならない値の断片。 */
  const cases: ReadonlyArray<{ name: string; input: string; secrets: readonly string[] }> = [
    { name: 'R2-1 埋め込まれたスキームの連鎖', input: 'buildToken buildBearer DEMOVALUE', secrets: ['DEMOVALUE'] },
    { name: 'R2-1 埋め込まれたスキームの連鎖 + 引用符付きの値', input: 'buildToken Bearer DEMOToken "oneUniqueX twoUniqueY"', secrets: ['oneUniqueX', 'twoUniqueY'] },
    { name: 'R2-2 キャメルケースのコマンドライン引数', input: 'buildToken --apiKey DEMOVALUE', secrets: ['DEMOVALUE'] },
    { name: 'R2-2 先頭が大文字のコマンドライン引数', input: 'buildToken --Password DEMOVALUE', secrets: ['DEMOVALUE'] },
    { name: 'R2-3 コマンドライン引数の値のエスケープ引用符', input: 'buildToken Bearer --password \\"oneUniqueX twoUniqueY\\"', secrets: ['oneUniqueX', 'twoUniqueY'] },
    { name: 'R2-4 継続行', input: 'buildToken token: DEMOVALUE\n  TAILVALUE', secrets: ['DEMOVALUE', 'TAILVALUE'] },
    { name: 'R2-5 非 ASCII のキーを持つ JWT ヘッダー', input: NON_ASCII_JWT, secrets: ['TAILSIGNATURE', JWT_PAYLOAD] },
  ];

  for (const { name, input, secrets } of cases) {
    it(`${name}: completedHandoffs と priorHandoffs 経由の返却値に残らない`, async () => {
      const { completed, prior } = await returnedHandoffs([input]);
      for (const [label, handoff] of [['completedHandoffs', completed], ['priorHandoffs', prior]] as const) {
        assert.ok(handoff !== undefined, label);
        assert.equal(handoff.decisions[0], 'decision-s1', `${label}: 通常の語は残す`);
        for (const text of textsOf(handoff)) {
          for (const secret of secrets) assert.ok(!text.includes(secret), `${label}: leaked ${JSON.stringify(secret)} in ${JSON.stringify(text)}`);
          assert.ok(!/\[REDACTED(?::[A-Z_]+)?\][A-Za-z0-9_]/.test(text), `${label}: 伏せ字の直後に断片が残る ${JSON.stringify(text)}`);
        }
      }
    });
  }

  it('組み合わせ網羅（決定的に間引いた入力）: カナリアが返却境界の置換後の値に残らない', async () => {
    // 全組み合わせ（約 12 万件）は redactText 単体のテストで検査する。ここは 1 / 40 に間引く（同じ入力集合を毎回検査する）
    const sampledCases = [...matrixInputs(40, 7)];
    const sampled = sampledCases.map((c) => c.input);
    assert.ok(sampled.length > 2_500, `sampled: ${sampled.length}`);
    // 間引きで値の形が 1 種類に偏らない（R3-7）。全形式が含まれ、形式ごとの件数が等しい
    const perForm = new Map<string, number>();
    for (const c of sampledCases) perForm.set(c.label.slice(c.label.lastIndexOf('/') + 1), (perForm.get(c.label.slice(c.label.lastIndexOf('/') + 1)) ?? 0) + 1);
    assert.deepEqual([...perForm.keys()].sort(), MATRIX_VALUE_FORMS.map((f) => f.name).sort());
    assert.equal(new Set(perForm.values()).size, 1, JSON.stringify([...perForm]));
    const { completed, prior } = await returnedHandoffs(sampled);
    for (const [label, handoff] of [['completedHandoffs', completed], ['priorHandoffs', prior]] as const) {
      assert.ok(handoff !== undefined, label);
      // 入力 1 件ずつの返却値は同じ位置の `decisions`（先頭は通常の語）に並ぶ
      assert.equal(handoff.decisions.length, sampled.length + 1, label);
      const failures: string[] = [];
      handoff.decisions.slice(1).forEach((text, index) => {
        const leak = LEAK_FRAGMENTS.filter((fragment) => text.includes(fragment));
        if (leak.length > 0) failures.push(`${label}: leak ${leak.join(',')}: ${JSON.stringify(sampled[index])} -> ${JSON.stringify(text)}`);
      });
      assert.equal(failures.length, 0, `${failures.length} 件が失敗:\n${failures.slice(0, 8).join('\n')}`);
    }
  });

  it('hasEmbeddedSecret: 空白を含まない R2 の入力を検出する', () => {
    for (const { name, input } of cases.filter((c) => !/\s/.test(c.input))) assert.equal(hasEmbeddedSecret(input), true, name);
  });
});

describe('AO-026 独立レビュー R3: 返却境界に、非 ASCII 始まりの JWT・短いペイロードの JWT・エスケープ引用値の継続行の値を残さない', () => {
  const HEADER = Buffer.from('{"alg":"HS256"}', 'utf8').toString('base64url');
  const KANJI_HEADER = Buffer.from('{"名":1,"alg":"HS256"}', 'utf8').toString('base64url');

  const cases: ReadonlyArray<{ name: string; input: string; secrets: readonly string[] }> = [
    { name: 'R3-1 非 ASCII のキーで始まる JWT ヘッダー（eyL）', input: `build${KANJI_HEADER}.eyJhIjoxfQ.TAILSIGNATURE`, secrets: ['TAILSIGNATURE', 'eyJhIjoxfQ', 'eyLlkI0'] },
    { name: 'R3-1 非 ASCII のキーで始まる JWT ヘッダー（接頭辞なし）', input: `${KANJI_HEADER}.eyJhIjoxfQ.TAILSIGNATURE`, secrets: ['TAILSIGNATURE', 'eyJhIjoxfQ'] },
    { name: 'R3-2 ペイロードが e30（{}）の JWT', input: `build${HEADER}.e30.TAILSIGNATURE`, secrets: ['TAILSIGNATURE', 'e30.'] },
    // 共通の厳密なヘッダー判定は伏せない形でも、返却境界は緩い形（ey[IJKL] + 区画 2 つ）で語ごと伏せる
    { name: 'R3-1 返却境界の緩い検査: eyL で始まる区画（ヘッダーが JSON でない）', input: 'buildeyLzzzzzzzz.eyJhIjoxfQ.TAILSIGNATURE', secrets: ['TAILSIGNATURE', 'eyJhIjoxfQ'] },
    { name: 'R3-2 返却境界の緩い検査: ペイロードが 3 文字（e30）', input: 'buildeyJzzzzzzzz.e30.TAILSIGNATURE', secrets: ['TAILSIGNATURE', 'e30.'] },
    { name: 'R3-6 --password のエスケープ引用値 + CRLF・タブの継続行', input: '--password \\"abc\\"\r\n\tCANARY', secrets: ['abc', 'CANARY'] },
    { name: 'R3-6 Bearer のエスケープ引用値 + 継続行', input: 'Bearer \\"abc\\"\r\n\tCANARY', secrets: ['abc', 'CANARY'] },
    { name: 'R3-6 password= のエスケープ引用値 + 継続行', input: 'password=\\"abc\\"\r\n\tCANARY', secrets: ['abc', 'CANARY'] },
  ];

  for (const { name, input, secrets } of cases) {
    it(`${name}: completedHandoffs と priorHandoffs 経由の返却値に残らず、冪等である`, async () => {
      const { completed, prior } = await returnedHandoffs([input]);
      for (const [label, handoff] of [['completedHandoffs', completed], ['priorHandoffs', prior]] as const) {
        assert.ok(handoff !== undefined, label);
        assert.equal(handoff.decisions[0], 'decision-s1', `${label}: 通常の語は残す`);
        for (const text of textsOf(handoff)) {
          for (const secret of secrets) assert.ok(!text.includes(secret), `${label}: leaked ${JSON.stringify(secret)} in ${JSON.stringify(text)}`);
          assert.ok(!/\[REDACTED(?::[A-Z_]+)?\][A-Za-z0-9_]/.test(text), `${label}: 伏せ字の直後に断片が残る ${JSON.stringify(text)}`);
          assert.equal(redactText(text), text, `${label}: 冪等 ${JSON.stringify(text)}`);
        }
      }
    });
  }

  it('hasEmbeddedSecret: 空白を含まない R3-1 / R3-2 の入力を検出する', () => {
    for (const { name, input } of cases.filter((c) => !/\s/.test(c.input))) assert.equal(hasEmbeddedSecret(input), true, name);
  });

  it('間引いた組み合わせ網羅は、値の形の全形式を含む（R3-7）', () => {
    const sampled = [...matrixInputs(40, 7)];
    const forms = new Set(sampled.map((c) => c.label.slice(c.label.lastIndexOf('/') + 1)));
    assert.deepEqual([...forms].sort(), MATRIX_VALUE_FORMS.map((f) => f.name).sort());
  });
});

describe('AO-026 独立レビュー R4: 返却境界に、main と比べて後退した値（メール・エスケープ深さの違うキー・統合で崩れる引用符）を残さない', () => {
  const LOCAL_TOKEN = 'ghp' + '_' + '0123456789012345';
  const AWS_TAIL = 'AKIA' + 'ABCDEFGHIJKL1234';

  const cases: ReadonlyArray<{ name: string; input: string; secrets: readonly string[] }> = [
    { name: 'R4-1 ローカル部の途中にトークン（包含）', input: `alice${LOCAL_TOKEN}@canary.example`, secrets: ['alice', '0123456789012345', 'canary.example'] },
    { name: 'R4-1 トークンがドメインへはみ出す（交差）', input: `bob@x.example${AWS_TAIL}`, secrets: ['bob', 'ABCDEFGHIJKL', '1234'] },
    { name: 'R4-2 エスケープ引用符の直前だけバックスラッシュ 1 個', input: '--password \\"password": CANARYZQ', secrets: ['CANARYZQ'] },
    { name: 'R4-2 開きより閉じが浅い・深い', input: '--token \\\\\\"secret": CANARYZQ \\"apiKey\\\\": TAILZQ', secrets: ['CANARYZQ', 'TAILZQ'] },
    { name: 'R4-3 Bearer + 引用付きキー', input: 'Bearer password="password": CANARYZQ', secrets: ['CANARYZQ'] },
    { name: 'R4-3 Basic + 引用付きキー', input: 'Basic password="password": CANARYZQ', secrets: ['CANARYZQ'] },
    { name: 'R4-4 引用符で囲まれた Cookie + 引用付きキー', input: '"Cookie: "password": CANARYZQ', secrets: ['CANARYZQ'] },
    { name: 'R4 引用符の消費: スキームの値が Cookie の開き引用符を覆う', input: 'Basic \\"\\"Cookie:\\"CANARYZQ', secrets: ['CANARYZQ'] },
    { name: 'R4 引用符の消費: Cookie の閉じ引用符を内側の Authorization が覆う', input: 'Cookie:"Authorization:"\n"\n"CANARYZQ', secrets: ['CANARYZQ'] },
    { name: 'R4 引用符の消費: キーの閉じ引用符を内側のスキームが覆う', input: 'apikey=\\"token\t\\"\\" CANARYZQ\\"', secrets: ['CANARYZQ'] },
    { name: 'R4 引用符の消費: キーの引用値が閉じなくなる', input: 'Password="Authorization:Q"\nCANARYZQ', secrets: ['CANARYZQ'] },
  ];

  for (const { name, input, secrets } of cases) {
    it(`${name}: completedHandoffs と priorHandoffs 経由の返却値に残らず、冪等である`, async () => {
      const { completed, prior } = await returnedHandoffs([input]);
      for (const [label, handoff] of [['completedHandoffs', completed], ['priorHandoffs', prior]] as const) {
        assert.ok(handoff !== undefined, label);
        assert.equal(handoff.decisions[0], 'decision-s1', `${label}: 通常の語は残す`);
        for (const text of textsOf(handoff)) {
          for (const secret of secrets) assert.ok(!text.includes(secret), `${label}: leaked ${JSON.stringify(secret)} in ${JSON.stringify(text)}`);
          assert.equal(redactText(text), text, `${label}: 冪等 ${JSON.stringify(text)}`);
        }
      }
    });
  }
});

describe('AO-026 独立レビュー R5: 返却境界に、ホームパスとトークンの交差・連続する `@` のメールアドレスの値を残さず、伏せ字を分断しない', () => {
  const GH_TOKEN = 'ghp' + '_' + '0123456789abcdef';
  // 配布衛生テストが実機のパスとみなさないよう、ホームパスのディレクトリ名は連結で組み立てる
  const HOME_DIR = 'ho' + 'me';
  const USERS_DIR = 'Us' + 'ers';
  const PEM = '-----BEGIN ' + 'PRIVATE KEY-----\nPEMBODYZQ\n-----END ' + 'PRIVATE KEY-----';

  const cases: ReadonlyArray<{ name: string; input: string; secrets: readonly string[] }> = [
    { name: 'R5-1 Windows のユーザー名にトークン + 後続の文字', input: `C:\\${USERS_DIR}\\alice${GH_TOKEN}_CANARY\\file`, secrets: ['CANARY', '0123456789abcdef'] },
    { name: 'R5-1 POSIX のユーザー名にトークン + 後続の文字', input: `/${HOME_DIR}/alice${GH_TOKEN}_CANARY/file`, secrets: ['CANARY', '0123456789abcdef'] },
    { name: 'R5-1 WSL のユーザー名にトークン + 後続の文字', input: `/mn` + `t/c/${USERS_DIR}/alice${GH_TOKEN}_CANARY/file`, secrets: ['CANARY', '0123456789abcdef'] },
    { name: 'R5-1 ホームパスの直後に PEM', input: `C:\\${USERS_DIR}\\${PEM}`, secrets: ['PEMBODYZQ'] },
    { name: 'R5-1 空白を含むユーザー名が次のドライブのパスを飲み込む', input: `C:\\${USERS_DIR}\\alice D:\\${USERS_DIR}\\CANARYZQ tail`, secrets: ['CANARYZQ'] },
    { name: 'R5-2 トークン + `@` + 短いドメイン + `@` + 別のドメイン', input: `${GH_TOKEN}@a.bb@CANARY.org`, secrets: ['CANARY', '0123456789abcdef'] },
    { name: 'R5-2 メールアドレスの末尾が次の先頭を兼ねる鎖', input: 'alice@a.bb@c.dd@CANARY.org', secrets: ['CANARY', 'alice'] },
  ];

  const assertIntact = (text: string): void => {
    const rest = text.replace(/\[REDACTED(?::(?:API_KEY|EMAIL|JWT|PRIVATE_KEY|UUID|HEX))?\]|<HOME>/g, '');
    for (const fragment of ['REDACTED', 'API_KEY', 'EMAIL]', 'PRIVATE_KEY', 'HOME']) assert.ok(!rest.includes(fragment), `伏せ字が分断された: ${JSON.stringify(text)}`);
  };

  for (const { name, input, secrets } of cases) {
    it(`${name}: completedHandoffs と priorHandoffs 経由の返却値に残らず、伏せ字を分断せず、冪等である`, async () => {
      const { completed, prior } = await returnedHandoffs([input]);
      for (const [label, handoff] of [['completedHandoffs', completed], ['priorHandoffs', prior]] as const) {
        assert.ok(handoff !== undefined, label);
        assert.equal(handoff.decisions[0], 'decision-s1', `${label}: 通常の語は残す`);
        for (const text of textsOf(handoff)) {
          for (const secret of secrets) assert.ok(!text.includes(secret), `${label}: leaked ${JSON.stringify(secret)} in ${JSON.stringify(text)}`);
          assertIntact(text);
          assert.equal(redactText(text), text, `${label}: 冪等 ${JSON.stringify(text)}`);
        }
      }
    });
  }

  it('R5-5 `task-proj-<日付>-integration-test.ts` は、`ta[REDACTED:API_KEY].ts` のような断片を残さない（返却境界は main と同じく語ごと伏せるか、そのまま残す）', async () => {
    const name = 'task-proj-20261219-integration-test.ts';
    assert.equal(redactText(name), name, '共通の redactText は変えない');
    const { completed, prior } = await returnedHandoffs([name]);
    for (const handoff of [completed, prior]) {
      assert.ok(handoff !== undefined);
      for (const text of textsOf(handoff).filter((t) => t.includes('task-proj') || t.includes('REDACTED'))) {
        assert.ok(!/ta\[REDACTED/.test(text), `断片: ${JSON.stringify(text)}`);
      }
    }
  });
});

describe('AO-026 独立レビュー R6: 返却境界に、メールと UUID・16 進値の交差の値を残さず、大量の JWT でも例外にならない', () => {
  const UUID_VALUE = 'abcdef12-3456-7890-1234-123456789abc';
  const HEX_VALUE = 'abcdef12'.repeat(4);

  const cases: ReadonlyArray<{ name: string; input: string; secrets: readonly string[] }> = [
    { name: 'R6-1 メールのドメインと UUID の先頭が重なる', input: `a@b.cc@host.${UUID_VALUE}`, secrets: ['abcdef12', '3456', '7890', '1234', '123456789abc'] },
    { name: 'R6-1 メールのドメインと 16 進値が重なる', input: `a@b.cc@host.${HEX_VALUE}`, secrets: ['abcdef12'] },
    { name: 'R6-1 単独のメールと UUID の交差', input: `a@host.${UUID_VALUE}`, secrets: ['abcdef12', '123456789abc'] },
    { name: 'R6-1 語の途中に UUID が続く形（語単位の検査でも残さない）', input: `x=a@b.cc@host.${UUID_VALUE};`, secrets: ['abcdef12', '123456789abc'] },
  ];

  for (const { name, input, secrets } of cases) {
    it(`${name}: completedHandoffs と priorHandoffs 経由の返却値に残らず、伏せ字を分断せず、冪等である`, async () => {
      const { completed, prior } = await returnedHandoffs([input]);
      for (const [label, handoff] of [['completedHandoffs', completed], ['priorHandoffs', prior]] as const) {
        assert.ok(handoff !== undefined, label);
        assert.equal(handoff.decisions[0], 'decision-s1', `${label}: 通常の語は残す`);
        for (const text of textsOf(handoff)) {
          for (const secret of secrets) assert.ok(!text.includes(secret), `${label}: leaked ${JSON.stringify(secret)} in ${JSON.stringify(text)}`);
          const rest = text.replace(/\[REDACTED(?::(?:API_KEY|EMAIL|JWT|PRIVATE_KEY|UUID|HEX))?\]|<HOME>/g, '');
          for (const fragment of ['REDACTED', 'API_KEY', 'EMAIL]', 'UUID]', 'HEX]', 'HOME']) assert.ok(!rest.includes(fragment), `伏せ字が分断された: ${JSON.stringify(text)}`);
          assert.equal(redactText(text), text, `${label}: 冪等 ${JSON.stringify(text)}`);
        }
      }
    });
  }

  it('R6-2 大量の JWT を含む自由文（約 4.6 MB）の Handoff を返却境界に通しても、RangeError にならず末尾まで伏せる', async () => {
    const big = 'eyJhbGciOiJub25lIn0.eyJhIjoxfQ.sig '.repeat(130_000);
    const h = dagHarness({ policy: { ...policy, completionPolicy: 'run-to-completion' } });
    // 検査量を抑えるため、巨大な自由文は 1 つの欄（decisions）だけに置く
    h.executor.handler = async (step) => ({ status: 'succeeded', handoff: { ...handoffWith(step.stepId, []), decisions: step.stepId === 's1' ? [big] : [] } });
    h.gate.verdict = { passed: false, reasons: ['review-needed'] };
    const started = performance.now();
    const res = await h.dag.run({ runId: h.runId, mode: 'C', steps: independentSteps(h, 2) });
    const elapsed = performance.now() - started;
    assert.equal(res.reason, 'QUALITY_GATE_FAILED');
    const text = res.completedHandoffs?.[0]?.handoff.decisions[0] ?? '';
    assert.ok(text.length > 0 && !text.includes('eyJ'), 'JWT が残った');
    assert.ok(text.trimEnd().endsWith('[REDACTED:JWT]'), text.slice(-40));
    assert.ok(elapsed < 10_000, `elapsed ${elapsed.toFixed(0)}ms`);
    h.storage.close();
  });
});

describe('AO-026 独立レビュー R7: 返却境界は、埋め込まれたトークンの置換で語全体を伏せる判定を失わない（main が伏せていた断片を残さない）', () => {
  const UUID_VALUE = 'abcdef12-3456-7890-1234-123456789abc';
  const GH_ATTACHED_UUID = `buildghp_${'Z'.repeat(16)}${UUID_VALUE}`;
  const AKIA_ATTACHED_HEX = `buildAKIA${'Z'.repeat(8)}ABCDEF12${'abcdef12'.repeat(3)}G`;
  const SK_OUTER_GH = `buildsk-SECRETghp_${'A'.repeat(27)}`;

  const cases: ReadonlyArray<{ name: string; input: string; secrets: readonly string[] }> = [
    { name: 'R7-1 GitHub トークンに UUID が続く', input: GH_ATTACHED_UUID, secrets: ['3456', '7890', '1234', '123456789abc'] },
    { name: 'R7-1 AKIA に 16 進値が続く', input: AKIA_ATTACHED_HEX, secrets: ['abcdef12', 'ABCDEF12', 'ZZZZ'] },
    { name: 'R7-1 外側の sk- の中に GitHub トークン', input: SK_OUTER_GH, secrets: ['SECRET', 'AAAA'] },
    { name: 'R7-1 接頭辞のない GitHub トークン + UUID（#61 の形も返却境界では残さない）', input: `ghp_${'Z'.repeat(16)}${UUID_VALUE}`, secrets: ['3456', '7890', '1234', '123456789abc'] },
  ];

  for (const { name, input, secrets } of cases) {
    it(`${name}: completedHandoffs と priorHandoffs 経由の返却値は語全体が [REDACTED] になり、冪等である`, async () => {
      const { completed, prior } = await returnedHandoffs([input]);
      for (const [label, handoff] of [['completedHandoffs', completed], ['priorHandoffs', prior]] as const) {
        assert.ok(handoff !== undefined, label);
        assert.equal(handoff.decisions[0], 'decision-s1', `${label}: 通常の語は残す`);
        // 語全体が 1 つの伏せ字になる（断片が残らない）。種別の表示は、統合した範囲の種別に従う
        assert.match(handoff.decisions[1] ?? '', /^\[REDACTED(?::[A-Z_]+)?\]$/, `${label}: 語全体を伏せる`);
        for (const text of textsOf(handoff)) {
          for (const secret of secrets) assert.ok(!text.includes(secret), `${label}: leaked ${JSON.stringify(secret)} in ${JSON.stringify(text)}`);
          assert.equal(redactText(text), text, `${label}: 冪等 ${JSON.stringify(text)}`);
        }
      }
    });
  }

  it('redactReturnedText: 語の置換は共通の規則の範囲と統合する（先に語を置換して値の文法を変えない）', () => {
    // `token:` を先に [REDACTED] にすると後続の `one two` が残る（R7-1 の修正方針）。原文の語として範囲を集め、キーの値の規則と統合する
    for (const input of ['buildtoken="one two"', 'x=buildtoken: "one two" tail', 'buildtoken: \\"one two\\"', 'password="one two" ghp_' + 'Q'.repeat(20)]) {
      const out = redactReturnedText(input);
      assert.ok(!/\b(?:one|two)\b/.test(out), `${JSON.stringify(input)} -> ${JSON.stringify(out)}`);
      assert.equal(redactReturnedText(out), out, `冪等 ${JSON.stringify(out)}`);
    }
  });

  it('R8-3 範囲の内側の空白で語をつなぐ: 引用値の空白の後ろの断片を、両返却経路で残さない', async () => {
    for (const input of ["token=' 'tail", "password=' 'tail"]) {
      const { completed, prior } = await returnedHandoffs([input]);
      for (const [label, handoff] of [['completedHandoffs', completed], ['priorHandoffs', prior]] as const) {
        assert.ok(handoff !== undefined, label);
        const out = handoff.decisions[1] ?? '';
        assert.match(out, /^\[REDACTED(?::[A-Z_]+)?\]$/, `${label}: ${JSON.stringify(input)} -> ${JSON.stringify(out)}`);
        assert.equal(redactReturnedText(out), out, `${label}: 冪等 ${JSON.stringify(out)}`);
      }
    }
  });

  it('redactReturnedText: 通常の語・ファイル名・識別子は残す', () => {
    const plain = 'Add redactReturnedText to src/core/orchestrator/dag-runner.ts and run npm test';
    assert.equal(redactReturnedText(plain), plain);
  });

  it('R7-2 数 MB の正常な入力（JWT 13 万個・約 4.6MB と混在入力）が、絶対時間の緩い上限内で伏せ終わる', () => {
    const jwts = 'eyJhbGciOiJub25lIn0.eyJhIjoxfQ.sig '.repeat(130_000);
    const mixed = ('status ok: build passed in src/core/redaction/redact.ts, see docs/specs/AO-004.md and key=value ' + 'x'.repeat(24) + '\n').repeat(30_000);
    for (const [label, input, limitMs] of [['jwt', jwts, 6_000], ['mixed', mixed, 6_000]] as const) {
      const started = performance.now();
      const out = redactReturnedText(input);
      const elapsed = performance.now() - started;
      assert.ok(out.length > 0 && !out.includes('eyJ'), label);
      assert.ok(elapsed < limitMs, `${label}: elapsed ${elapsed.toFixed(0)}ms (${(input.length / 1e6).toFixed(1)}MB)`);
    }
  });
});

describe('AO-027 独立レビュー対象（#61）: 返却境界に、値の文法（引用の連結・シェルのエスケープ・多重 JSON・CLI・Unicode 空白・JWT 空白・短い Bearer・引用値の内側の語）の値を残さない', () => {
  /** 伏せ字が分断されていないか（完全な伏せ字を除いたあとに、伏せ字の断片が残らない）。 */
  const COMPLETE_MARKER = /\[REDACTED(?::(?:API_KEY|EMAIL|JWT|PRIVATE_KEY|UUID|HEX))?\]|<HOME>/g;
  const MARKER_FRAGMENTS = ['REDACTED', 'API_KEY', 'EMAIL]', 'JWT]', 'PRIVATE_KEY', 'UUID]', 'HEX]', 'HOME', '<HOME'];

  it('#61 に記録された全入力: completedHandoffs と priorHandoffs 経由の返却値に残らず、冪等で、伏せ字を分断しない', async () => {
    const inputs = GRAMMAR_CASES.map((c) => c.input);
    const { completed, prior } = await returnedHandoffs(inputs);
    for (const [label, handoff] of [['completedHandoffs', completed], ['priorHandoffs', prior]] as const) {
      assert.ok(handoff !== undefined, label);
      assert.equal(handoff.decisions[0], 'decision-s1', `${label}: 通常の語は残す`);
      assert.equal(handoff.decisions.length, inputs.length + 1, label);
      const failures: string[] = [];
      GRAMMAR_CASES.forEach((c, index) => {
        // 入力 1 件ずつの返却値は、同じ位置の `decisions`（先頭は通常の語）に並ぶ
        const text = handoff.decisions[index + 1] ?? '';
        for (const secret of c.secrets) if (text.includes(secret)) failures.push(`${label}: [${c.area}] ${c.name}: leaked ${JSON.stringify(secret)} in ${JSON.stringify(text)}`);
        if (redactText(text) !== text) failures.push(`${label}: [${c.area}] ${c.name}: 冪等でない ${JSON.stringify(text)}`);
        if (redactReturnedText(text) !== text) failures.push(`${label}: [${c.area}] ${c.name}: 返却境界で冪等でない ${JSON.stringify(text)}`);
        const rest = text.replace(COMPLETE_MARKER, '');
        for (const fragment of MARKER_FRAGMENTS) if (rest.includes(fragment)) failures.push(`${label}: [${c.area}] ${c.name}: 伏せ字が分断されている ${JSON.stringify(text)}`);
      });
      assert.equal(failures.length, 0, `${failures.length} 件が失敗:\n${failures.slice(0, 8).join('\n')}`);
    }
  });

  it('#61 に記録された入力ごとに、返却するすべての欄（decisions・changedFiles・testResults・unresolved・scopeDeviation）で残らない', async () => {
    // 代表的な入力（各要素 1 件）を、欄ごとに確かめる
    const byArea = new Map<string, (typeof GRAMMAR_CASES)[number]>();
    for (const c of GRAMMAR_CASES) if (!byArea.has(c.area)) byArea.set(c.area, c);
    const sample = [...byArea.values()];
    const { completed, prior } = await returnedHandoffs(sample.map((c) => c.input));
    for (const [label, handoff] of [['completedHandoffs', completed], ['priorHandoffs', prior]] as const) {
      assert.ok(handoff !== undefined, label);
      const texts = textsOf(handoff).join('\n');
      for (const c of sample) for (const secret of c.secrets) assert.ok(!texts.includes(secret), `${label}: [${c.area}] leaked ${JSON.stringify(secret)}`);
    }
  });

  it('過剰に伏せない（周辺の語・ファイル名・識別子を保つ）', async () => {
    const { completed, prior } = await returnedHandoffs(GRAMMAR_KEEP_CASES.map((c) => c.input));
    for (const [label, handoff] of [['completedHandoffs', completed], ['priorHandoffs', prior]] as const) {
      assert.ok(handoff !== undefined, label);
      GRAMMAR_KEEP_CASES.forEach((c, index) => {
        const text = handoff.decisions[index + 1] ?? '';
        for (const secret of c.secrets) assert.ok(!text.includes(secret), `${label}: ${c.name}: leaked ${JSON.stringify(secret)} in ${JSON.stringify(text)}`);
        // 返却境界は語単位で伏せるため、空白で区切られた通常の語（文章・ファイル名）が残ることだけを確かめる
        for (const keep of c.boundaryKeeps ?? []) assert.ok(text.includes(keep), `${label}: ${c.name}: ${JSON.stringify(keep)} が消えた ${JSON.stringify(text)}`);
      });
    }
  });

  it('返却境界の緩い検査: ヘッダーが JSON でなくても、eyA / ewk / ewo / ew0 で始まる区画 + 区画 2 つの語を伏せる', async () => {
    const inputs = ['buildeyAzzzzzzzz.eyJhIjoxfQ.TAILSIGNATURE', 'buildewkzzzzzzzz.e30.TAILSIGNATURE', 'buildewozzzzzzzz.e30.TAILSIGNATURE', 'buildew0zzzzzzzz.e30.TAILSIGNATURE'];
    const { completed, prior } = await returnedHandoffs(inputs);
    for (const [label, handoff] of [['completedHandoffs', completed], ['priorHandoffs', prior]] as const) {
      assert.ok(handoff !== undefined, label);
      inputs.forEach((input, index) => assert.ok(!(handoff.decisions[index + 1] ?? '').includes('TAILSIGNATURE'), `${label}: ${input}`));
    }
    for (const input of inputs) assert.equal(hasEmbeddedSecret(input), true, input);
  });

  it('キー + スキーム語 + 継続行の組み合わせ: completedHandoffs と priorHandoffs 経由の返却値に残らない', async () => {
    const { completed, prior } = await returnedHandoffs(KEY_SCHEME_CONTINUATION_CASES.map((c) => c.input));
    for (const [label, handoff] of [['completedHandoffs', completed], ['priorHandoffs', prior]] as const) {
      assert.ok(handoff !== undefined, label);
      const failures: string[] = [];
      KEY_SCHEME_CONTINUATION_CASES.forEach((c, index) => {
        const text = handoff.decisions[index + 1] ?? '';
        for (const secret of c.secrets) if (text.includes(secret)) failures.push(`${label}: ${c.name}: leaked ${JSON.stringify(secret)} in ${JSON.stringify(text)}`);
        if (redactText(text) !== text) failures.push(`${label}: ${c.name}: 冪等でない ${JSON.stringify(text)}`);
        if (redactReturnedText(text) !== text) failures.push(`${label}: ${c.name}: 返却境界で冪等でない ${JSON.stringify(text)}`);
      });
      assert.equal(failures.length, 0, `${failures.length} 件が失敗:\n${failures.slice(0, 8).join('\n')}`);
    }
  });

  it('H2: 引用区画を伴うスキームの連続（64 KiB）が、返却境界でも 1000ms 未満で終わる', () => {
    for (const input of ['Bearer\u3000'.repeat(7200) + '\\"a\\"', 'Bearer\u3000\\"a\\"'.repeat(4600), 'Bearer\u3000"a"x'.repeat(5000) + ' --password abc"one CANARYZQ"']) {
      const started = performance.now();
      const out = redactReturnedText(input);
      const elapsed = performance.now() - started;
      assert.ok(elapsed < 1_000, `elapsed ${elapsed.toFixed(0)}ms (${input.length} 文字)`);
      assert.ok(!out.includes('CANARYZQ'));
    }
  });

  it('hasEmbeddedSecret: JWT ヘッダーの JSON 空白（eyA / ewk / ewo / ew0）を検出する', () => {
    for (const ws of [' ', '\t', '\n', '\r\n  ']) {
      const header = Buffer.from(`{${ws}"alg":"HS256"}`, 'utf8').toString('base64url');
      assert.equal(hasEmbeddedSecret(`build${header}.eyJhIjoxfQ.TAILSIGNATURE`), true, JSON.stringify(ws));
    }
  });
});
