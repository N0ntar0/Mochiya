/**
 * AO-016 R6 回帰テスト（結合）: 同じ SQLite DB を開く複数のサービスは、起動可能なライターを 1 つに限る。
 *
 * - 起動可能ライターのリース（`src/storage/writer-lease.ts`）を取れたサービスだけが、状態変更ツール・再起動照合・外部起動を行う。
 *   取れなかったサービスは、読み取りツールだけ動き、状態変更ツールを固定コード `writer-lease-held` で拒否する（DB を一切書かない）。
 * - R6-1（取消と起動の交錯）/ R6-2（別サービスの使用量再取得が起動中の観測を書き換える）/ R6-4（別サービスの再起動照合が
 *   起動の途中の意図を UNKNOWN_OUTCOME に固定する）の再現を、2 つのサービス・別々の接続・同じ一時 SQLite ファイルで確認する。
 * - R6-2 の多層防御: 外部起動の直前の同期ガードは、キャッシュではなく**永続化された**最新の観測で予約を再評価する
 *   （リースの外・DB へ直接書かれた不正・残量不足・鮮度切れの観測でも起動しない）。
 *
 * 実 LLM・実 CLI・プロバイダー認証は使わない（モックの AgentRunner / QuotaSource と匿名 fixture のみ）。
 * 実行: node --test tests/integration/writer-lease.test.ts
 */
import assert from 'node:assert/strict';
import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { PassThrough } from 'node:stream';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { WRITER_LEASE_NOT_HELD_MESSAGE, runCli } from '../../src/cli/index.ts';
import type { CliWriter } from '../../src/cli/index.ts';
import { createLiveRuntime } from '../../src/cli/live-runtime.ts';
import { loadPolicyConfig } from '../../src/core/config/loader.ts';
import type { AgentLaunchRequest, AgentLaunchResult, AgentLookupResult, AgentRunner, ProcessRunner } from '../../src/core/contracts/ports.ts';
import type { ExecutionEnvironment, ModelsConfig, PolicyConfig, PoolSnapshot, QuotaWindow, RouteKey, TaskAnalysis, TaskPacket } from '../../src/core/contracts/schemas.ts';
import { level5 } from '../../src/core/mode-planner/planner.ts';
import type { RouterRoute } from '../../src/core/router/router.ts';
import { MochiyaOrchestratorService, WRITER_LEASE_REFUSAL, WriterLeaseHeldError } from '../../src/mcp/service.ts';
import type { MochiyaToolResult, ObservingQuotaSource, QuotaObservation, WriterLeaseGuard } from '../../src/mcp/service.ts';
import { QuotaReservationManager } from '../../src/core/quota/reservation.ts';
import { SqliteStorage, WriterLeaseLostError } from '../../src/storage/index.ts';
import type { WriterLeaseOptions } from '../../src/storage/index.ts';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const policy: PolicyConfig = loadPolicyConfig(join(repoRoot, 'config', 'policies.yaml'));
const tempRoot = mkdtempSync(join(tmpdir(), 'mochiya ao016 r6 lease '));
after(() => rmSync(tempRoot, { recursive: true, force: true }));

let dirSeq = 0;
function tempDir(label: string): string {
  dirSeq += 1;
  const dir = join(tempRoot, `${label} ${dirSeq} with space`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

const T0 = '2026-12-18T00:00:00.000Z';
const POOL = 'pool-sub-a';
const ROUTE_A: RouteKey = { providerInstanceId: 'provider-a', modelId: 'model-a', reasoningEffort: 'high' };
const display = (r: RouteKey): string => `${r.providerInstanceId}::${r.modelId}::${r.reasoningEffort}`;

const MODELS: ModelsConfig = {
  pools: [{ id: POOL, requiredWindowIds: ['session', 'weekly_all'] }],
  bindings: [{ match: { providerInstanceId: 'provider-a' }, accountPoolId: POOL }],
  scopeAliases: [],
  routes: { defaults: { allowedInvocations: ['interactive'] } },
  profiles: [{ providerInstanceId: 'provider-a', modelId: 'model-a', tier: 3, capabilities: ['ui'], suitabilityPriors: { feature: 80 } }],
  estimatePriors: { byImplementationLoad: { '1': { session: [0.5, 1, 2], weekly: [0.1, 0.2, 0.5] } } },
  preferences: { prefer: [] },
};

const ROUTER_ROUTE: RouterRoute = {
  ...ROUTE_A,
  routeId: display(ROUTE_A),
  providerOptions: { effort: ROUTE_A.reasoningEffort },
  usagePool: { accountPoolId: POOL, modelScopedPoolIds: [] },
  billing: { class: 'subscription-verified', verifiedAt: T0, evidence: ['auth-status:subscription'] },
  allowedInvocations: ['interactive'],
  profile: { tier: 3, capabilities: ['ui'], suitabilityPriors: { feature: 80 }, providerInstanceId: ROUTE_A.providerInstanceId },
  catalogVersion: 'cat-1',
  availability: { inLiveCatalog: true, providerEnabled: true, authenticated: true, optionValuesSupported: true },
  runtimeModes: ['full-access'],
};

function win(windowId: string, remaining: number, kind: QuotaWindow['kind']): QuotaWindow {
  return {
    poolId: POOL,
    windowId,
    kind,
    scope: 'account',
    remainingPercent: remaining,
    resetsAt: '2026-12-18T05:00:00.000Z',
    observedAt: T0,
    source: 'synthetic-source',
    confidence: 'verified',
    required: true,
    planEpoch: 0,
  };
}

function okSnapshot(id: string, session = 90, weekly = 90): PoolSnapshot {
  return {
    snapshotId: id,
    poolId: POOL,
    planEpoch: 0,
    observedPlanIdentity: null,
    observedAt: T0,
    source: 'synthetic-source',
    completeness: 'full',
    schemaStatus: 'ok',
    windows: [win('session', session, 'session'), win('weekly_all', weekly, 'weekly')],
    errors: [],
  };
}

function env(): ExecutionEnvironment {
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
    observedAt: T0,
  };
}

function analysis(taskId: string): TaskAnalysis {
  return {
    schemaVersion: 1,
    taskId,
    objective: 'sample objective',
    kind: 'feature',
    complexity: { score: level5(1), rationale: 'r', confidence: 'high' },
    implementationLoad: { score: level5(1), rationale: 'r', confidence: 'high' },
    risk: { level: 'normal', floorReasons: [] },
    scope: { repo: 'sample', allowedPaths: ['src/a'], readOnlyPaths: [], excludedPaths: [], dependencies: [], outOfScope: [] },
    separability: { level: 'none' },
    ambiguity: { level: 'low', openQuestions: [] },
    requiredCapabilities: [],
    acceptanceCriteria: ['tests pass'],
    estimatedDemand: {
      entries: [{ poolId: POOL, role: 'parent-analysis', unit: 'window-percent', low: 0.1, high: 0.5, uncertainty: 'low', basis: 'heuristic' }],
      totalUpperByPool: { [POOL]: 1 },
    },
    assumptions: [],
    analysis: { method: 'parent-ai', stage: 'S0', analyzedAt: T0 },
  };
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

function str(v: unknown): string {
  assert.equal(typeof v, 'string', `expected string, got ${JSON.stringify(v)}`);
  return v as string;
}

function rec(v: unknown): Record<string, unknown> {
  assert.ok(typeof v === 'object' && v !== null && !Array.isArray(v), `expected object, got ${JSON.stringify(v)}`);
  return v as Record<string, unknown>;
}

interface Deferred {
  promise: Promise<void>;
  resolve: () => void;
}
const deferred = (): Deferred => {
  let resolveFn!: () => void;
  const promise = new Promise<void>((r) => (resolveFn = r));
  return { promise, resolve: resolveFn };
};
/** 保留中の操作が進まないことを確かめるため、マクロタスクを何度か回す。 */
const settle = async (): Promise<void> => {
  for (let i = 0; i < 25; i += 1) await new Promise<void>((r) => setImmediate(r));
};
const tracked = <T>(promise: Promise<T>): { promise: Promise<T>; done: () => boolean } => {
  let finished = false;
  const wrapped = promise.finally(() => void (finished = true));
  wrapped.catch(() => undefined);
  return { promise: wrapped, done: () => finished };
};

/** 世代を進めない観測ソース。`observe()` の n 回目（通算）に台本のフックを走らせる。`snapshot` で返すスナップショットを差し替えられる。 */
class ScriptedSource implements ObservingQuotaSource {
  readonly selfThrottled = true as const;
  readonly sourceId = 'synthetic-r6';
  readonly instanceKey = POOL;
  observes = 0;
  readonly hooks = new Map<number, () => Promise<void>>();
  /** 返す残量（%）。 */
  session = 90;
  weekly = 90;
  /** true なら session の窓だけを返す（weekly_all を観測しない）。 */
  onlySession = false;
  /** 起動の記録（bind）の直後に呼ぶフック（再検証の後・外部起動の直前の同期区間で状態を変える）。 */
  onBind: (() => void) | null = null;
  async observe(): Promise<QuotaObservation> {
    this.observes += 1;
    const hook = this.hooks.get(this.observes);
    if (hook !== undefined) await hook();
    const snap = okSnapshot(`snap-r6-${this.observes}`, this.session, this.weekly);
    if (this.onlySession) snap.windows = snap.windows.filter((w) => w.windowId === 'session');
    return { generation: 1, snapshots: [snap] };
  }

  fetchSnapshots(): Promise<PoolSnapshot[]> {
    return this.observe().then((o) => o.snapshots);
  }

  bindLaunchObservation(): void {
    this.onBind?.();
  }

  unbindLaunchObservation(): void {}
}

/** 起動・照合を台本で止められるランナー。起動済みのスレッドは `lookup` で見つかる。 */
class ScriptedRunner implements AgentRunner {
  readonly launches: AgentLaunchRequest[] = [];
  readonly cancels: string[] = [];
  lookupCalls = 0;
  lookupGate: Promise<void> | null = null;
  launchGate: Promise<void> | null = null;
  readonly externalByHash = new Map<string, string>();

  async launch(request: AgentLaunchRequest): Promise<AgentLaunchResult> {
    this.launches.push(request);
    if (this.launchGate !== null) await this.launchGate;
    const externalRunId = `ext-${this.launches.length}`;
    this.externalByHash.set(request.idempotencyKeyHash, externalRunId);
    return { externalRunId, observedRoute: request.route, startedAt: T0 };
  }

  async lookup(idempotencyKeyHash: string): Promise<AgentLookupResult> {
    this.lookupCalls += 1;
    if (this.lookupGate !== null) await this.lookupGate;
    const externalRunId = this.externalByHash.get(idempotencyKeyHash);
    return externalRunId === undefined
      ? { found: false, externalRunId: null, state: 'unknown', observedRoute: null }
      : { found: true, externalRunId, state: 'running', observedRoute: ROUTE_A };
  }

  async cancel(externalRunId: string): Promise<void> {
    this.cancels.push(externalRunId);
  }
}

interface Node {
  storage: SqliteStorage;
  source: ScriptedSource;
  runner: ScriptedRunner;
  service: MochiyaOrchestratorService;
  /** サービスの時計を進める（ミリ秒）。 */
  clock: { offsetMs: number };
  /** リースを取得できたか。 */
  isWriter: boolean;
  release(): void;
}

/** 他方のライターが終了した（pid が存在しない）とみなして、DB 内リースを引き継ぐ（epoch が進む）。 */
const DEAD: WriterLeaseOptions = { isProcessAlive: () => false };

/** リースの行を直接読む・消す（テスト用の生の接続）。 */
function leaseRows(dbPath: string): Array<Record<string, unknown>> {
  const raw = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return raw.prepare('SELECT * FROM writer_lease').all().map((r) => ({ ...r }));
  } finally {
    raw.close();
  }
}

function deleteLeaseRow(dbPath: string): void {
  const raw = new DatabaseSync(dbPath);
  try {
    raw.exec('DELETE FROM writer_lease');
  } finally {
    raw.close();
  }
}

/**
 * 同じ DB ファイルを開くサービス 1 つ。起動可能ライターの DB 内リースをストレージの生成時に取りに行き（取れなければそのストレージは
 * 一切書かない）、確認口はそのストレージの保持確認を渡す。
 */
function node(dbPath: string, leaseOptions: WriterLeaseOptions = {}, models: ModelsConfig = MODELS): Node {
  const storage = new SqliteStorage({ dbPath, writerLease: leaseOptions });
  const guard: WriterLeaseGuard = { isHeld: () => storage.holdsWriterLease() };
  const source = new ScriptedSource();
  const runner = new ScriptedRunner();
  const clock = { offsetMs: 0 };
  const service = new MochiyaOrchestratorService({
    storage,
    policy,
    models,
    runner,
    quotaSources: [source],
    launchQuotaSources: () => [source],
    catalog: { getCatalog: () => ({ catalogVersion: 'cat-1', routes: [ROUTER_ROUTE], runtimeModes: ['full-access'] }) },
    writerLease: guard,
    now: () => new Date(Date.parse(T0) + 2000 + clock.offsetMs),
  });
  return {
    storage,
    source,
    runner,
    service,
    clock,
    isWriter: storage.writerLease.status === 'held',
    release: () => storage.close(),
  };
}

const planArgs = (taskId: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({ analysis: analysis(taskId), environment: env(), ...extra });

async function planOf(n: Node, taskId: string, runId?: string): Promise<{ runId: string; planId: string }> {
  const planned = await n.service.callTool('plan_task', planArgs(taskId, { refreshQuota: true, ...(runId === undefined ? {} : { runId }) }));
  assert.equal(planned.outcome, 'selected', JSON.stringify(planned));
  return { runId: str(planned.runId), planId: str(planned.planId) };
}

const dispatchOf = (n: Node, taskId: string, p: { runId: string; planId: string }, key = `${taskId}-key`): Promise<MochiyaToolResult> =>
  n.service.callTool('dispatch_task', { runId: p.runId, taskId, planId: p.planId, idempotencyKey: key, packet: packet(taskId) });

const openReservations = (n: Node) => n.storage.quota.listReservationsByStatus(['held', 'claimed', 'active', 'unknown_outcome']);

const refused = (r: MochiyaToolResult, tool: string): void => {
  assert.equal(r.ok, false, JSON.stringify(r));
  assert.equal(r.tool, tool);
  assert.equal(r.reason, WRITER_LEASE_REFUSAL);
  assert.equal(r.reason, 'writer-lease-held');
};

describe('R6-1: 同じ DB の起動可能ライターは 1 つだけ（取消と起動が別サービスで交錯しない）', () => {
  it('R6-1 再現: S2（別接続・同じ SQLite）の cancel_run は writer-lease-held で拒否され、S1 の B の起動と交錯しない。取消は唯一のライター S1 が一貫して処理する', async () => {
    const dbPath = join(tempDir('r6-1'), 'state db.sqlite');
    const s1 = node(dbPath);
    const s2 = node(dbPath);
    assert.deepEqual([s1.isWriter, s2.isWriter], [true, false]);
    s1.service.quotaManager.ingestSnapshot(okSnapshot('snap-seed'));

    const pa = await planOf(s1, 'task-a');
    const pb = await planOf(s1, 'task-b', pa.runId);
    const a = await dispatchOf(s1, 'task-a', pa);
    assert.equal(a.launched, true, JSON.stringify(a));

    // S1: B は予約の前の再取得で止まる
    const gateB = deferred();
    s1.source.hooks.set(s1.source.observes + 1, () => gateB.promise);
    const bP = tracked(dispatchOf(s1, 'task-b', pb));
    await settle();
    assert.equal(bP.done(), false, 'B は再取得の途中');

    // S2: 取消を始めても拒否される（A の照合にも入らない・DB を変更しない）
    const c2 = await s2.service.callTool('cancel_run', { runId: pa.runId });
    refused(c2, 'cancel_run');
    assert.equal(s2.runner.lookupCalls, 0, 'S2 は照合へ入らない');
    assert.equal(s1.storage.runs.get(pa.runId)?.status, 'RUNNING');

    gateB.resolve();
    const b = await bP.promise;
    assert.equal(b.launched, true, JSON.stringify(b));
    assert.equal(s1.runner.launches.length, 2);

    // 唯一のライター S1 の取消は、A・B の両方を取り消し、未解決の意図・保持中のスロットを残さない
    const c1 = await s1.service.callTool('cancel_run', { runId: pa.runId });
    assert.equal(c1.ok, true, JSON.stringify(c1));
    assert.deepEqual([...(c1.cancelledIntents as string[])].sort(), [str(rec(a.intent).intentId), str(rec(b.intent).intentId)].sort());
    assert.deepEqual(c1.unresolvedIntents, []);
    assert.deepEqual(c1.heldSlots, []);
    assert.deepEqual(openReservations(s1), []);
    assert.equal(s1.storage.runs.get(pa.runId)?.status, 'CANCELLED');
    // B の attempt も終端（endedAt あり）で、保持中のスロットがない
    assert.ok(s1.storage.attempts.listByTask('task-b').every((x) => x.endedAt !== null));
    assert.deepEqual(s1.storage.quota.listSlots('held'), []);
    s2.release();
    s1.release();
  });

  it('リースを持たないサービスは、読み取りツール（get_capabilities / get_run_status / get_quota_status / plan_task dryRun / get_model_statistics）だけ動く', async () => {
    const dbPath = join(tempDir('r6-readonly'), 'state db.sqlite');
    const s1 = node(dbPath);
    const s2 = node(dbPath);
    s1.service.quotaManager.ingestSnapshot(okSnapshot('snap-seed'));
    const pa = await planOf(s1, 'task-a');

    const caps = await s2.service.callTool('get_capabilities', {});
    assert.equal(caps.ok, true);
    assert.equal(caps.runnerAvailable, true);
    assert.equal(caps.launchCapable, false, '保持していない S2 は launch-capable ではない');
    assert.equal((await s1.service.callTool('get_capabilities', {})).launchCapable, true);

    assert.equal((await s2.service.callTool('get_run_status', { runId: pa.runId })).ok, true);
    assert.equal((await s2.service.callTool('get_quota_status', {})).ok, true);
    assert.equal((await s2.service.callTool('get_model_statistics', {})).ok, true);
    const dry = await s2.service.callTool('plan_task', planArgs('task-dry', { dryRun: true }));
    assert.equal(dry.ok, true, JSON.stringify(dry));
    assert.equal(s2.source.observes, 0, '読み取りツールは使用量を再取得しない');
    s2.release();
    s1.release();
  });

  it('リースを持たないサービスの状態変更ツール（plan_task 正式 / dryRun+refreshQuota / dispatch / cancel / replan / report / get_quota_status refresh）はすべて writer-lease-held で拒否され、DB・ソース・ランナーに触れない', async () => {
    const dbPath = join(tempDir('r6-refusals'), 'state db.sqlite');
    const s1 = node(dbPath);
    const s2 = node(dbPath);
    s1.service.quotaManager.ingestSnapshot(okSnapshot('snap-seed'));
    const pa = await planOf(s1, 'task-a');
    const before = JSON.stringify({ runs: s1.storage.runs.list(), tasks: s1.storage.tasks.listByRun(pa.runId), cps: s1.storage.checkpoints.listByRun(pa.runId) });

    refused(await s2.service.callTool('plan_task', planArgs('task-new')), 'plan_task');
    refused(await s2.service.callTool('plan_task', planArgs('task-dry', { dryRun: true, refreshQuota: true })), 'plan_task');
    const d = await s2.service.callTool('dispatch_task', { runId: pa.runId, taskId: 'task-a', planId: pa.planId, idempotencyKey: 'k', packet: packet('task-a') });
    refused(d, 'dispatch_task');
    assert.equal(d.launched, false);
    refused(await s2.service.callTool('cancel_run', { runId: pa.runId }), 'cancel_run');
    refused(await s2.service.callTool('replan_task', { runId: pa.runId, taskId: 'task-a', attemptId: 'attempt-x', signal: { status: 'failed' } }), 'replan_task');
    refused(
      await s2.service.callTool('report_result', { runId: pa.runId, taskId: 'task-a', attemptId: 'attempt-x', outcome: 'completed', externalTerminationConfirmed: true }),
      'report_result',
    );
    refused(await s2.service.callTool('get_quota_status', { refresh: true }), 'get_quota_status');
    await assert.rejects(() => s2.service.recoverOnRestart(), WriterLeaseHeldError);

    assert.equal(s2.source.observes, 0, '再取得しない');
    assert.equal(s2.runner.launches.length + s2.runner.lookupCalls + s2.runner.cancels.length, 0, 'ランナーに触れない');
    const after = JSON.stringify({ runs: s1.storage.runs.list(), tasks: s1.storage.tasks.listByRun(pa.runId), cps: s1.storage.checkpoints.listByRun(pa.runId) });
    assert.equal(after, before, 'DB は変わらない');
    s2.release();
    s1.release();
  });

  it('リースの保持者が終了（release）すれば、次のサービスが起動可能ライターになり、残っていた計画を起動できる', async () => {
    const dbPath = join(tempDir('r6-handover'), 'state db.sqlite');
    const s1 = node(dbPath);
    const s2 = node(dbPath);
    assert.deepEqual([s1.isWriter, s2.isWriter], [true, false]);
    s1.release();
    assert.deepEqual(leaseRows(dbPath), [], 'close でリースの行が消える');
    const s3 = node(dbPath);
    assert.equal(s3.isWriter, true);
    s3.service.quotaManager.ingestSnapshot(okSnapshot('snap-seed'));
    const pa = await planOf(s3, 'task-a');
    assert.equal((await dispatchOf(s3, 'task-a', pa)).launched, true);
    s3.release();
    s2.release();
  });

  it('リースの行が消された（奪われた）保持者は、以降の状態変更ツールと外部起動を拒否する（fail-closed）', async () => {
    const dbPath = join(tempDir('r6-lost'), 'state db.sqlite');
    const s1 = node(dbPath);
    s1.service.quotaManager.ingestSnapshot(okSnapshot('snap-seed'));
    const pa = await planOf(s1, 'task-a');
    deleteLeaseRow(dbPath);
    const d = await dispatchOf(s1, 'task-a', pa);
    refused(d, 'dispatch_task');
    assert.equal(s1.runner.launches.length, 0);
    s1.release();
  });

  it('起動の途中（再検証の await 中）でリースを失ったら（引き継がれた）、外部起動せず writer-lease-lost を返し、以降は何も書かない。意図・予約は新しいライターの照合で解決される', async () => {
    const dbPath = join(tempDir('r6-lost-midflight'), 'state db.sqlite');
    const s1 = node(dbPath);
    s1.service.quotaManager.ingestSnapshot(okSnapshot('snap-seed'));
    const pa = await planOf(s1, 'task-a');
    // dispatch の再取得（1 回目）が済んだ後の再検証（2 回目）で、別のライター S2 が（S1 の終了とみなして）引き継ぐ
    let s2: Node | null = null;
    s1.source.hooks.set(s1.source.observes + 2, async () => {
      s2 = node(dbPath, DEAD);
    });
    const d = await dispatchOf(s1, 'task-a', pa);
    assert.equal(d.ok, false, JSON.stringify(d));
    assert.equal(d.reason, 'writer-lease-lost', JSON.stringify(d));
    assert.equal(d.launched, false);
    assert.equal(d.launchAttempted, false);
    assert.equal(s1.runner.launches.length, 0, '外部起動しない');
    assert.ok(s2 !== null && (s2 as Node).isWriter, '前提: S2 が新しいライター');
    const w = s2 as Node;
    // S1 は解放の書込みもできない（フェンス）。クレーム済みの状態のまま、新しいライターが引き継いで解決する
    assert.equal(w.storage.dispatchIntents.listByStatus('INTENT_RECORDED').length, 1, 'S1 は意図を取消さない（書かない）');
    assert.equal(openReservations(w).length, 1);
    const recovered = await w.service.recoverOnRestart();
    assert.equal(recovered.relaunched, 0);
    assert.equal(w.runner.launches.length, 0);
    w.release();
    s1.release();
  });
});

describe('R6-2 / R6-4: 別サービスの使用量再取得・再起動照合は、起動可能ライターの起動の途中の状態を書き換えない', () => {
  it('R6-2（リース）: S1 が再検証の途中の間に S2 が get_quota_status({refresh:true}) で永続化しようとしても拒否され、S1 は有効な観測のまま起動する', async () => {
    const dbPath = join(tempDir('r6-2-lease'), 'state db.sqlite');
    const s1 = node(dbPath);
    const s2 = node(dbPath);
    s1.service.quotaManager.ingestSnapshot(okSnapshot('snap-seed'));
    const pa = await planOf(s1, 'task-a');

    const gate = deferred();
    s1.source.hooks.set(s1.source.observes + 2, () => gate.promise); // 起動前の再検証（クレーム後）で止まる
    const dP = tracked(dispatchOf(s1, 'task-a', pa));
    await settle();
    assert.equal(dP.done(), false);

    // S2 の再取得は拒否される（無効な観測を永続化させない）
    s2.source.hooks.set(1, async () => undefined);
    refused(await s2.service.callTool('get_quota_status', { refresh: true }), 'get_quota_status');
    assert.equal(s2.source.observes, 0, 'S2 はソースを観測しない');
    assert.equal(s1.storage.quota.getPool(POOL)?.latestSchemaStatus, 'ok');

    gate.resolve();
    const d = await dP.promise;
    assert.equal(d.launched, true, JSON.stringify(d));
    s2.release();
    s1.release();
  });

  it('R6-4 再現: S1 の起動クレーム後の再検証の途中に S2 が recoverOnRestart() しても拒否され（意図に触れない）、S1 の意図は UNKNOWN_OUTCOME にならず DISPATCHED で完了する', async () => {
    const dbPath = join(tempDir('r6-4'), 'state db.sqlite');
    const s1 = node(dbPath);
    const s2 = node(dbPath);
    s1.service.quotaManager.ingestSnapshot(okSnapshot('snap-seed'));
    const pa = await planOf(s1, 'task-a');

    const gate = deferred();
    s1.source.hooks.set(s1.source.observes + 2, () => gate.promise);
    const dP = tracked(dispatchOf(s1, 'task-a', pa));
    await settle();
    const intentsBefore = s1.storage.dispatchIntents.listByStatus('INTENT_RECORDED');
    assert.equal(intentsBefore.length, 1, '起動クレーム済み・外部起動前の意図がある');

    await assert.rejects(() => s2.service.recoverOnRestart(), WriterLeaseHeldError);
    assert.equal(s2.runner.lookupCalls, 0);
    assert.equal(s1.storage.dispatchIntents.listByStatus('UNKNOWN_OUTCOME').length, 0, '意図は UNKNOWN_OUTCOME に固定されない');

    gate.resolve();
    const d = await dP.promise;
    assert.equal(d.launched, true, JSON.stringify(d));
    assert.equal(rec(d.intent).status, 'DISPATCHED');
    assert.equal(s1.storage.dispatchIntents.listByStatus('UNKNOWN_OUTCOME').length, 0);
    assert.ok(s1.storage.attempts.listByTask('task-a').every((x) => x.reservationStatus === 'active'));
    s2.release();
    s1.release();
  });
});

describe('R6-2（多層防御）: 外部起動の直前の同期ガードは、永続化された最新の観測で予約を再評価する', () => {
  /** リースの外（別の接続・サービスを介さない）で、同じ DB へ観測を直接書く。 */
  function writeObservationOutside(dbPath: string, snap: PoolSnapshot): void {
    const outside = new SqliteStorage({ dbPath });
    try {
      const manager = new QuotaReservationManager({ storage: outside, policy, now: () => new Date(Date.parse(T0) + 2000) });
      manager.ingestSnapshot(snap);
    } finally {
      outside.close();
    }
  }

  const rejected = (d: MochiyaToolResult): string => {
    assert.equal(d.launched, false, JSON.stringify(d));
    assert.equal(d.reason, 'PRE_LAUNCH_REJECTED', JSON.stringify(d));
    assert.equal(rec(d.error).name, 'LaunchPermissionRevoked');
    return str(rec(d.error).message);
  };

  const nothingLeft = (n: Node): void => {
    assert.equal(n.runner.launches.length, 0, '外部起動しない');
    assert.deepEqual(openReservations(n), [], '予約を解放する');
    assert.deepEqual(n.storage.quota.listSlots('held'), [], 'スロットを解放する');
    assert.deepEqual(n.storage.dispatchIntents.listByStatus('INTENT_RECORDED'), [], '意図は取消済み');
    assert.ok(n.storage.attempts.listByTask('task-a').every((a) => a.endedAt === null || a.reservationStatus === 'released'));
  };

  it('R6-2 再現: 再検証の await 中に別の接続が「窓なし・schemaStatus invalid」の新しい観測を永続化しても（S1 のソースは同じ世代のキャッシュを返す）、起動せず PRE_LAUNCH_REJECTED で解放する', async () => {
    const dbPath = join(tempDir('r6-2-invalid'), 'state db.sqlite');
    const s1 = node(dbPath);
    s1.service.quotaManager.ingestSnapshot(okSnapshot('snap-seed'));
    const pa = await planOf(s1, 'task-a');

    const gate = deferred();
    s1.source.hooks.set(s1.source.observes + 2, () => gate.promise);
    const dP = tracked(dispatchOf(s1, 'task-a', pa));
    await settle();
    assert.equal(dP.done(), false, '再検証の途中（予約・クレーム済み）');

    writeObservationOutside(dbPath, {
      snapshotId: 'snap-invalid-outside',
      poolId: POOL,
      planEpoch: 0,
      observedPlanIdentity: null,
      observedAt: new Date(Date.parse(T0) + 1000).toISOString(),
      source: 'synthetic-source',
      completeness: 'partial',
      schemaStatus: 'invalid',
      windows: [],
      errors: ['schema'],
    });
    assert.equal(s1.storage.quota.getPool(POOL)?.latestSchemaStatus, 'invalid', '前提: 不正な観測が永続化された');

    gate.resolve();
    const message = rejected(await dP.promise);
    assert.equal(message, 'quota-schema-invalid');
    nothingLeft(s1);
    s1.release();
  });

  it('同じ状況で、再検証の後・外部起動の直前の同期区間（bind の直後）に不正な観測が書かれても、最終確認が拒否する', async () => {
    const dbPath = join(tempDir('r6-2-invalid-sync'), 'state db.sqlite');
    const s1 = node(dbPath);
    s1.service.quotaManager.ingestSnapshot(okSnapshot('snap-seed'));
    const pa = await planOf(s1, 'task-a');
    s1.source.onBind = () =>
      writeObservationOutside(dbPath, {
        snapshotId: 'snap-invalid-outside-2',
        poolId: POOL,
        planEpoch: 0,
        observedPlanIdentity: null,
        observedAt: new Date(Date.parse(T0) + 1000).toISOString(),
        source: 'synthetic-source',
        completeness: 'partial',
        schemaStatus: 'invalid',
        windows: [],
        errors: ['schema'],
      });
    assert.equal(rejected(await dispatchOf(s1, 'task-a', pa)), 'quota-schema-invalid');
    nothingLeft(s1);
    s1.release();
  });

  it('別の接続が書いた新しい観測で残量が安全バッファを割り込んだ場合（急落ではない）も、キャッシュの世代が同じでも拒否する', async () => {
    const dbPath = join(tempDir('r6-2-low'), 'state db.sqlite');
    const s1 = node(dbPath);
    s1.source.session = 50;
    s1.source.weekly = 50;
    const pa = await planOf(s1, 'task-a'); // 50% の観測を取り込んで選択される
    const gate = deferred();
    s1.source.hooks.set(s1.source.observes + 2, () => gate.promise);
    const dP = tracked(dispatchOf(s1, 'task-a', pa));
    await settle();
    writeObservationOutside(dbPath, { ...okSnapshot('snap-low-outside', 11, 50), observedAt: new Date(Date.parse(T0) + 1000).toISOString(), windows: [{ ...win('session', 11, 'session'), observedAt: new Date(Date.parse(T0) + 1000).toISOString() }, { ...win('weekly_all', 50, 'weekly'), observedAt: new Date(Date.parse(T0) + 1000).toISOString() }] });
    gate.resolve();
    const message = rejected(await dP.promise);
    assert.match(message, /^quota-reassessment-failed:(insufficient|band-stop):session/, message);
    nothingLeft(s1);
    s1.release();
  });

  it('外部起動の直前の同期区間で窓の鮮度が切れたら（永続化された窓が maxAgeSeconds より古くなった）拒否する', async () => {
    const dbPath = join(tempDir('r6-2-stale'), 'state db.sqlite');
    const s1 = node(dbPath);
    s1.service.quotaManager.ingestSnapshot(okSnapshot('snap-seed'));
    const pa = await planOf(s1, 'task-a');
    s1.source.onBind = () => {
      s1.clock.offsetMs += (policy.quota.maxAgeSeconds + 5) * 1000;
    };
    assert.match(rejected(await dispatchOf(s1, 'task-a', pa)), /^quota-reassessment-failed:.*stale:session/);
    nothingLeft(s1);
    s1.release();
  });

  it('対照: 永続化された観測が有効なままなら、再評価を通って起動する', async () => {
    const dbPath = join(tempDir('r6-2-control'), 'state db.sqlite');
    const s1 = node(dbPath);
    s1.service.quotaManager.ingestSnapshot(okSnapshot('snap-seed'));
    const pa = await planOf(s1, 'task-a');
    const d = await dispatchOf(s1, 'task-a', pa);
    assert.equal(d.launched, true, JSON.stringify(d));
    s1.release();
  });
});

describe('createLiveRuntime / CLI: 同じ DB の 2 つ目の --live プロセスは起動可能ライターにならない', () => {
  const noProcesses: ProcessRunner = {
    run: () => Promise.reject(new Error('no external process may run in this test')),
  } as unknown as ProcessRunner;

  const open = (dbPath: string) =>
    createLiveRuntime({
      dbPath,
      policyPath: join(repoRoot, 'config', 'policies.yaml'),
      modelsPath: join(repoRoot, 'config', 'models.example.yaml'),
      repoRoot,
      runner: noProcesses,
      offlineCatalog: () => ({ catalogVersion: 'offline', routes: [], runtimeModes: [] }),
    });

  it('1 つ目は held、2 つ目は not-held（capabilities の launchCapable=false・状態変更ツールと submit_catalog_snapshot を writer-lease-held で拒否）。close で解放され、次は held になる', async () => {
    const dbPath = join(tempDir('r6-runtime'), 'state db.sqlite');
    const first = open(dbPath);
    const second = open(dbPath);
    assert.deepEqual(first.writerLease, { status: 'held' });
    assert.equal(second.writerLease?.status, 'not-held');
    assert.equal((await first.service.callTool('get_capabilities', {})).launchCapable, true);
    assert.equal((await second.service.callTool('get_capabilities', {})).launchCapable, false);
    assert.equal((await second.service.callTool('cancel_run', { runId: 'run-x' })).reason, 'writer-lease-held');
    assert.deepEqual(await second.catalogSubmission.submit({ capabilities: {} }), { ok: false, reason: 'writer-lease-held' });
    second.close();
    assert.equal(leaseRows(dbPath).length, 1, 'not-held 側の close はリースを消さない');
    first.close();
    assert.deepEqual(leaseRows(dbPath), []);
    const third = open(dbPath);
    assert.deepEqual(third.writerLease, { status: 'held' });
    third.close();
  });

  it(':memory: の DB はリース不要（not-required）', () => {
    const runtime = open(':memory:');
    assert.deepEqual(runtime.writerLease, { status: 'not-required' });
    runtime.close();
  });

  it('CLI: 別プロセスがリースを保持している DB で mochiya mcp --live を起動すると、stderr に日本語の案内（別の --db か他方の停止）を出し、起動は続ける（読み取り専用）', async () => {
    const dbPath = join(tempDir('r6-cli'), 'state db.sqlite');
    const holder = open(dbPath);
    const stderr: string[] = [];
    const err: CliWriter = { write: (c) => stderr.push(c) };
    const input = new PassThrough();
    input.end(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't', version: '0' } } })}\n`);
    const out = new PassThrough();
    const code = await runCli(['mcp', '--live', '--db', dbPath, '--repo', repoRoot], {
      stderr: err,
      stdout: { write: () => true },
      cwd: repoRoot,
      createLiveRuntime: (o) => createLiveRuntime({ ...o, runner: noProcesses }),
      mcpInput: input,
      mcpOutput: out,
    });
    assert.equal(code, 0);
    const text = stderr.join('');
    assert.ok(text.includes(WRITER_LEASE_NOT_HELD_MESSAGE), text);
    assert.match(text, /別の --db を指定するか/);
    assert.equal(leaseRows(dbPath).length, 1, '保持者のリースは、後から来たプロセスの終了で消えない');
    assert.match(String(leaseRows(dbPath)[0]?.owner_token), /^[0-9a-f]{32}$/);
    holder.close();
  });
});

// ---------------------------------------------------------------------------
// R7: DB 内のフェンス付きリース
// ---------------------------------------------------------------------------

/** DB の全テーブル（`sqlite_*` を除く）の全行を文字列にする（別の生の接続で読む）。「何も書かれていない」の比較用。 */
function dumpDb(dbPath: string): string {
  const raw = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const names = raw
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
      .all()
      .map((r) => String(r.name));
    return JSON.stringify(Object.fromEntries(names.map((name) => [name, raw.prepare(`SELECT * FROM "${name}"`).all().map((r) => ({ ...r }))])));
  } finally {
    raw.close();
  }
}

function symlinkAlias(dbPath: string): string {
  const alias = `${dbPath}.alias`;
  symlinkSync(dbPath, alias);
  return alias;
}

/** 本体を始める前の状態を置く: 引き継ぎ（S2 が新しいライターになる）と、その直後の DB の内容。 */
function takeoverHook(dbPath: string): { hook: () => Promise<void>; taker: () => Node; snapshot: () => string } {
  let taker: Node | null = null;
  let snapshot = '';
  return {
    hook: async () => {
      taker = node(dbPath, DEAD);
      snapshot = dumpDb(dbPath);
    },
    taker: () => {
      assert.ok(taker !== null, '前提: 引き継ぎが起きた');
      assert.equal((taker as Node).isWriter, true, '前提: 引き継いだ側が新しいライター');
      return taker as Node;
    },
    snapshot: () => snapshot,
  };
}

const lost = (r: MochiyaToolResult, tool: string): void => {
  assert.equal(r.ok, false, JSON.stringify(r));
  assert.equal(r.tool, tool);
  assert.equal(r.reason, 'writer-lease-lost', JSON.stringify(r));
};

describe('R7-1: リースを保持しないサービスは DB を一切書かない（保持者のプール定義を弱められない）', () => {
  const WEAK: ModelsConfig = { ...MODELS, pools: [{ id: POOL, requiredWindowIds: ['session'] }] };

  it('R7-1 再現: 必須窓が緩い設定の S2（リース取得失敗）を同じ DB に作っても、DB は 1 バイトも変わらず、S1 は weekly_all を必須のまま。session だけの観測では計画も起動もできない', async () => {
    const dbPath = join(tempDir('r7-1'), 'state db.sqlite');
    const s1 = node(dbPath);
    assert.deepEqual(s1.storage.quota.getPool(POOL)?.requiredWindowIds, ['session', 'weekly_all']);
    const before = dumpDb(dbPath);
    const s2 = node(dbPath, {}, WEAK);
    assert.deepEqual([s1.isWriter, s2.isWriter], [true, false]);
    assert.equal(dumpDb(dbPath), before, 'S2 のコンストラクタは何も書かない（プール定義を上書きしない）');
    assert.deepEqual(s1.storage.quota.getPool(POOL)?.requiredWindowIds, ['session', 'weekly_all'], 'S1 のプールは weekly_all を必須のまま');

    s1.source.onlySession = true;
    const planned = await s1.service.callTool('plan_task', planArgs('task-a', { refreshQuota: true }));
    assert.notEqual(planned.outcome, 'selected', `weekly_all が無い観測では選択されない: ${JSON.stringify(planned)}`);
    const dispatched = await s1.service.callTool('dispatch_task', { runId: str(planned.runId), taskId: 'task-a', planId: str(planned.planId), idempotencyKey: 'k', packet: packet('task-a') });
    assert.equal(dispatched.launched, false, JSON.stringify(dispatched));
    assert.equal(s1.runner.launches.length, 0, '外部起動しない');
    s2.release();
    s1.release();
  });

  it('多層防御: DB のプール定義（必須窓）が直接書き換えられても、ライターは設定との不一致を検出して起動せず、予約・スロットを解放する（pool-config-mismatch）', async () => {
    const dbPath = join(tempDir('r7-1-mismatch'), 'state db.sqlite');
    const s1 = node(dbPath);
    s1.service.quotaManager.ingestSnapshot(okSnapshot('snap-seed'));
    const pa = await planOf(s1, 'task-a');
    const raw = new DatabaseSync(dbPath);
    raw.prepare('UPDATE quota_pools SET required_window_ids_json = ? WHERE pool_id = ?').run('["session"]', POOL);
    raw.close();
    assert.deepEqual(s1.storage.quota.getPool(POOL)?.requiredWindowIds, ['session'], '前提: プール定義が弱められた');

    const d = await dispatchOf(s1, 'task-a', pa);
    assert.equal(d.launched, false, JSON.stringify(d));
    assert.equal(d.reason, 'PRE_LAUNCH_REJECTED');
    assert.deepEqual([rec(d.error).name, rec(d.error).message], ['LaunchPermissionRevoked', 'pool-config-mismatch']);
    assert.equal(s1.runner.launches.length, 0);
    assert.deepEqual(openReservations(s1), []);
    assert.deepEqual(s1.storage.quota.listSlots('held'), []);
    s1.release();
  });

  it('対照: 設定と一致するプール定義なら、同じ流れで起動する（不一致ガードが通常の起動を妨げない）', async () => {
    const dbPath = join(tempDir('r7-1-control'), 'state db.sqlite');
    const s1 = node(dbPath);
    s1.service.quotaManager.ingestSnapshot(okSnapshot('snap-seed'));
    const pa = await planOf(s1, 'task-a');
    assert.equal((await dispatchOf(s1, 'task-a', pa)).launched, true);
    s1.release();
  });
});

describe('R7-2: DB パスの別名（シンボリックリンク・ハードリンク）でも、起動可能ライターは 1 つだけ', () => {
  it('シンボリックリンク経由で同じ DB を開いたサービスはライターにならない（実パスの S1 だけがライター）', () => {
    const dbPath = join(tempDir('r7-2-sym'), 'state db.sqlite');
    const s1 = node(dbPath);
    const s2 = node(symlinkAlias(dbPath));
    assert.deepEqual([s1.isWriter, s2.isWriter], [true, false]);
    s2.release();
    s1.release();
  });

  it('createLiveRuntime を実パスと別名で開いても held は 1 つだけ（2 つ目は not-held）', () => {
    const dbPath = join(tempDir('r7-2-runtime'), 'state db.sqlite');
    const open = (path: string) =>
      createLiveRuntime({
        dbPath: path,
        policyPath: join(repoRoot, 'config', 'policies.yaml'),
        modelsPath: join(repoRoot, 'config', 'models.example.yaml'),
        repoRoot,
        runner: { run: () => Promise.reject(new Error('no external process')) } as unknown as ProcessRunner,
        offlineCatalog: () => ({ catalogVersion: 'offline', routes: [], runtimeModes: [] }),
      });
    const first = open(dbPath);
    const alias = open(symlinkAlias(dbPath));
    assert.deepEqual(first.writerLease, { status: 'held' });
    assert.equal(alias.writerLease?.status, 'not-held');
    alias.close();
    first.close();
  });

  it('R6-1 を別名経由で再現: S2（別名）の cancel_run は writer-lease-held で拒否され、S1 の B の起動と交錯しない。取消は S1 が A・B の両方に対して一貫して処理する', async () => {
    const dbPath = join(tempDir('r7-2-r61'), 'state db.sqlite');
    const s1 = node(dbPath);
    const s2 = node(symlinkAlias(dbPath));
    assert.deepEqual([s1.isWriter, s2.isWriter], [true, false]);
    s1.service.quotaManager.ingestSnapshot(okSnapshot('snap-seed'));
    const pa = await planOf(s1, 'task-a');
    const pb = await planOf(s1, 'task-b', pa.runId);
    const a = await dispatchOf(s1, 'task-a', pa);
    assert.equal(a.launched, true, JSON.stringify(a));

    const gateB = deferred();
    s1.source.hooks.set(s1.source.observes + 1, () => gateB.promise);
    const bP = tracked(dispatchOf(s1, 'task-b', pb));
    await settle();
    assert.equal(bP.done(), false, 'B は再取得の途中');

    refused(await s2.service.callTool('cancel_run', { runId: pa.runId }), 'cancel_run');
    assert.equal(s2.runner.lookupCalls, 0, 'S2 は照合へ入らない');
    assert.equal(s1.storage.runs.get(pa.runId)?.status, 'RUNNING');

    gateB.resolve();
    const b = await bP.promise;
    assert.equal(b.launched, true, JSON.stringify(b));
    const c1 = await s1.service.callTool('cancel_run', { runId: pa.runId });
    assert.equal(c1.ok, true, JSON.stringify(c1));
    assert.deepEqual([...(c1.cancelledIntents as string[])].sort(), [str(rec(a.intent).intentId), str(rec(b.intent).intentId)].sort());
    assert.deepEqual(c1.unresolvedIntents, []);
    assert.deepEqual(openReservations(s1), []);
    assert.equal(s1.storage.runs.get(pa.runId)?.status, 'CANCELLED');
    assert.ok(s1.storage.attempts.listByTask('task-b').every((x) => x.endedAt !== null), 'B の attempt も終端');
    assert.deepEqual(s1.storage.quota.listSlots('held'), []);
    s2.release();
    s1.release();
  });

  it('R6-4 を別名経由で再現: S1 の起動クレーム後の再検証の途中に S2（別名）が recoverOnRestart() しても拒否され、S1 の意図は UNKNOWN_OUTCOME にならず DISPATCHED で完了する', async () => {
    const dbPath = join(tempDir('r7-2-r64'), 'state db.sqlite');
    const s1 = node(dbPath);
    const s2 = node(symlinkAlias(dbPath));
    s1.service.quotaManager.ingestSnapshot(okSnapshot('snap-seed'));
    const pa = await planOf(s1, 'task-a');

    const gate = deferred();
    s1.source.hooks.set(s1.source.observes + 2, () => gate.promise);
    const dP = tracked(dispatchOf(s1, 'task-a', pa));
    await settle();
    assert.equal(s1.storage.dispatchIntents.listByStatus('INTENT_RECORDED').length, 1, '起動クレーム済み・外部起動前の意図がある');

    await assert.rejects(() => s2.service.recoverOnRestart(), WriterLeaseHeldError);
    assert.equal(s2.runner.lookupCalls, 0);
    assert.equal(s1.storage.dispatchIntents.listByStatus('UNKNOWN_OUTCOME').length, 0);

    gate.resolve();
    const d = await dP.promise;
    assert.equal(d.launched, true, JSON.stringify(d));
    assert.equal(rec(d.intent).status, 'DISPATCHED');
    assert.equal(s1.storage.dispatchIntents.listByStatus('UNKNOWN_OUTCOME').length, 0);
    s2.release();
    s1.release();
  });

  it('ハードリンクの別名: 2 つ目はライターにならない（R8-1: SQLite は開くのを拒否せず別の WAL を使うので、ファイルシステムの nlink で拒否する）。ハードリンクを作れない環境では not-run', (t) => {
    const dbPath = join(tempDir('r7-2-hard'), 'state db.sqlite');
    const s1 = node(dbPath);
    const hard = `${dbPath}.hard`;
    try {
      linkSync(dbPath, hard);
    } catch (error) {
      s1.release();
      t.skip(`not-run: hard links cannot be created on this platform/filesystem (${(error as NodeJS.ErrnoException).code ?? 'unknown'})`);
      return;
    }
    const second = node(hard);
    assert.equal(second.isWriter, false, 'ハードリンク経由で 2 つ目のライターが生まれた');
    assert.deepEqual(second.storage.writerLease, { status: 'not-held', denial: 'db-hardlinked' });
    assert.equal(s1.storage.holdsWriterLease(), false, '別名ができた後は、先に取った S1 も（外部起動直前のガードで）保持していない扱い');
    second.release();
    s1.release();
  });
});

describe('R7-3: 途中（await をまたいで）でリースを失ったライターは、以降何も書かず writer-lease-lost を返す', () => {
  it('dispatch_task: 予約の前の使用量の再取得の await 中に引き継がれたら、予約・クレーム・意図を作らず、外部起動もしない', async () => {
    const dbPath = join(tempDir('r7-3-dispatch'), 'state db.sqlite');
    const s1 = node(dbPath);
    s1.service.quotaManager.ingestSnapshot(okSnapshot('snap-seed'));
    const pa = await planOf(s1, 'task-a');
    const t = takeoverHook(dbPath);
    s1.source.hooks.set(s1.source.observes + 1, t.hook);
    const d = await dispatchOf(s1, 'task-a', pa);
    lost(d, 'dispatch_task');
    assert.equal(d.launched, false);
    assert.equal(d.launchAttempted, false);
    assert.equal(s1.runner.launches.length, 0);
    const s2 = t.taker();
    assert.equal(dumpDb(dbPath), t.snapshot(), 'S2 から見て、引き継ぎ後の S1 の書込みは 1 件もない');
    assert.deepEqual(s2.storage.attempts.listByTask('task-a'), [], '新しい attempt がない');
    assert.deepEqual(openReservations(s2), [], '予約がない');
    assert.equal(s2.storage.dispatchIntents.listByStatus('INTENT_RECORDED').length, 0);
    assert.notEqual(s2.storage.runs.get(pa.runId)?.status, 'RESERVED', 'Run は RESERVED にならない');
    s2.release();
    s1.release();
  });

  it('dispatch_task: 外部起動（runner.launch）の await 中に引き継がれたら、起動後の記録は書かれず、launchAttempted/launched を載せて writer-lease-lost（新しいライターの照合に委ねる）', async () => {
    const dbPath = join(tempDir('r7-3-launch'), 'state db.sqlite');
    const s1 = node(dbPath);
    s1.service.quotaManager.ingestSnapshot(okSnapshot('snap-seed'));
    const pa = await planOf(s1, 'task-a');
    const gate = deferred();
    s1.runner.launchGate = gate.promise;
    const dP = tracked(dispatchOf(s1, 'task-a', pa));
    await settle();
    assert.equal(s1.runner.launches.length, 1, '前提: 外部起動の呼出し中');
    const t = takeoverHook(dbPath);
    await t.hook();
    gate.resolve();
    const d = await dP.promise;
    lost(d, 'dispatch_task');
    assert.equal(d.launchAttempted, true);
    assert.equal(d.launched, true);
    assert.equal(d.nextAction, 'reconcile-by-writer');
    assert.equal(dumpDb(dbPath), t.snapshot(), '起動後の記録（DISPATCHED・予約の active 化・決定ログ）は 1 件も書かれない');
    const s2 = t.taker();
    assert.equal(s2.storage.dispatchIntents.listByStatus('INTENT_RECORDED').length, 1, '意図は INTENT_RECORDED のまま新しいライターに引き継がれる');
    s2.release();
    s1.release();
  });

  it('plan_task（正式・使用量の再取得あり）: 再取得の await 中に引き継がれたら、Run / Task / 観測を作らない', async () => {
    const dbPath = join(tempDir('r7-3-plan'), 'state db.sqlite');
    const s1 = node(dbPath);
    const t = takeoverHook(dbPath);
    s1.source.hooks.set(1, t.hook);
    const r = await s1.service.callTool('plan_task', planArgs('task-new', { refreshQuota: true }));
    lost(r, 'plan_task');
    assert.equal(dumpDb(dbPath), t.snapshot());
    const s2 = t.taker();
    assert.deepEqual(s2.storage.runs.list(), []);
    assert.deepEqual(s2.storage.quota.listWindows([POOL]), [], '観測も取り込まれない');
    s2.release();
    s1.release();
  });

  it('get_quota_status({refresh:true}): 観測の取得の await 中に引き継がれたら、観測を取り込まず（成功を装わず）writer-lease-lost', async () => {
    const dbPath = join(tempDir('r7-3-quota'), 'state db.sqlite');
    const s1 = node(dbPath);
    const t = takeoverHook(dbPath);
    s1.source.hooks.set(1, t.hook);
    const r = await s1.service.callTool('get_quota_status', { refresh: true });
    lost(r, 'get_quota_status');
    assert.equal(dumpDb(dbPath), t.snapshot());
    const s2 = t.taker();
    assert.deepEqual(s2.storage.quota.listWindows([POOL]), []);
    s2.release();
    s1.release();
  });

  it('cancel_run: 外部の照合（lookup）の await 中に引き継がれたら、外部の取消を呼ばず、意図・予約・Run を書かない', async () => {
    const dbPath = join(tempDir('r7-3-cancel'), 'state db.sqlite');
    const s1 = node(dbPath);
    s1.service.quotaManager.ingestSnapshot(okSnapshot('snap-seed'));
    const pa = await planOf(s1, 'task-a');
    assert.equal((await dispatchOf(s1, 'task-a', pa)).launched, true);
    const gate = deferred();
    s1.runner.lookupGate = gate.promise;
    const cP = tracked(s1.service.callTool('cancel_run', { runId: pa.runId }));
    await settle();
    assert.equal(s1.runner.lookupCalls, 1, '前提: 照合の途中');
    const t = takeoverHook(dbPath);
    await t.hook();
    gate.resolve();
    lost(await cP.promise, 'cancel_run');
    assert.deepEqual(s1.runner.cancels, [], '外部の取消を呼ばない');
    assert.equal(dumpDb(dbPath), t.snapshot());
    const s2 = t.taker();
    assert.equal(s2.storage.runs.get(pa.runId)?.status, 'RUNNING', 'Run は取消されない（新しいライターが決める）');
    s2.release();
    s1.release();
  });

  it('recoverOnRestart: 照合の await 中に引き継がれたら WriterLeaseLostError で止まり、意図・予約・Run を書かない', async () => {
    const dbPath = join(tempDir('r7-3-recover'), 'state db.sqlite');
    const s1 = node(dbPath);
    s1.service.quotaManager.ingestSnapshot(okSnapshot('snap-seed'));
    const pa = await planOf(s1, 'task-a');
    assert.equal((await dispatchOf(s1, 'task-a', pa)).launched, true);
    const gate = deferred();
    s1.runner.lookupGate = gate.promise;
    const rP = s1.service.recoverOnRestart().then(
      () => null,
      (error: unknown) => error,
    );
    await settle();
    assert.equal(s1.runner.lookupCalls, 1, '前提: 照合の途中');
    const t = takeoverHook(dbPath);
    await t.hook();
    gate.resolve();
    const error = await rP;
    assert.ok(error instanceof WriterLeaseLostError, String(error));
    assert.equal(dumpDb(dbPath), t.snapshot());
    t.taker().release();
    s1.release();
  });

  it('report_result / dispatch_task が Run のロックの待ち（別の dispatch が await 中）の間に引き継がれたら、どちらも何も書かず writer-lease-lost', async () => {
    const dbPath = join(tempDir('r7-3-queued'), 'state db.sqlite');
    const s1 = node(dbPath);
    s1.service.quotaManager.ingestSnapshot(okSnapshot('snap-seed'));
    const pa = await planOf(s1, 'task-a');
    const pb = await planOf(s1, 'task-b', pa.runId);
    const a = await dispatchOf(s1, 'task-a', pa);
    assert.equal(a.launched, true, JSON.stringify(a));

    const gate = deferred();
    s1.source.hooks.set(s1.source.observes + 1, () => gate.promise);
    const bP = tracked(dispatchOf(s1, 'task-b', pb));
    await settle();
    const report = tracked(
      s1.service.callTool('report_result', {
        runId: pa.runId,
        taskId: 'task-a',
        attemptId: str(rec(a.attempt).attemptId),
        outcome: 'completed',
        externalTerminationConfirmed: true,
      }),
    );
    await settle();
    assert.equal(report.done(), false, '前提: Run のロックの待ち');
    const t = takeoverHook(dbPath);
    await t.hook();
    gate.resolve();
    lost(await bP.promise, 'dispatch_task');
    lost(await report.promise, 'report_result');
    assert.equal(dumpDb(dbPath), t.snapshot());
    t.taker().release();
    s1.release();
  });
});

// ---------------------------------------------------------------------------
// R8-2: 起動クレームの後・外部起動の前にリースが引き継がれた意図は、新しいライターが「未起動」と証明して解放できる
// ---------------------------------------------------------------------------

/** attempt に結び付いた予約の ID（状態を問わない）。 */
function openReservationIdOf(n: Node, attemptId: string): string | undefined {
  return n.storage.quota
    .listReservationsByStatus(['held', 'claimed', 'active', 'unknown_outcome', 'settled', 'released'])
    .find((r) => r.attemptId === attemptId)?.reservationId;
}

/** 別の生の接続で、意図ごとの起動段階の行を読む。 */
function stageRows(dbPath: string): Array<Record<string, unknown>> {
  const raw = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return raw.prepare('SELECT * FROM dispatch_launch_stages ORDER BY recorded_at').all().map((r) => ({ ...r }));
  } finally {
    raw.close();
  }
}

describe('R8-2: 起動クレーム後・外部起動前に引き継がれた意図の解決（起動開始マーカーと起動時の自動照合）', () => {
  /** S1 が task-a をクレームした直後（外部起動の前、ソースの bind の同期区間）に S2 が引き継ぐ。 */
  async function takenOverAfterClaim(label: string) {
    const dbPath = join(tempDir(label), 'state db.sqlite');
    const s1 = node(dbPath);
    s1.service.quotaManager.ingestSnapshot(okSnapshot('snap-seed'));
    const pa = await planOf(s1, 'task-a');
    const t = takeoverHook(dbPath);
    s1.source.onBind = () => void t.hook();
    const d = await dispatchOf(s1, 'task-a', pa);
    return { dbPath, s1, pa, t, d };
  }

  it('R8-2 再現: 引き継ぎ後の旧ライターは writer-lease-lost・launchAttempted:false・起動 0。新しいライターの recoverOnRestart() が意図を取消し、予約・スロットを解放し、attempt を終了させ、タスクは再ディスパッチできる（2 回呼んでも冪等）', async () => {
    const { dbPath, s1, pa, t, d } = await takenOverAfterClaim('r8-2-release');
    lost(d, 'dispatch_task');
    assert.equal(d.launched, false);
    assert.equal(d.launchAttempted, false);
    assert.equal(s1.runner.launches.length, 0, '旧ライターは起動しない');
    assert.equal(stageRows(dbPath).length, 1);
    assert.equal(stageRows(dbPath)[0]?.launch_started_at, null, '起動開始マーカーは書かれていない（旧ライターはフェンスで書けない）');

    const s2 = t.taker();
    assert.equal(s2.storage.dispatchIntents.listByStatus('INTENT_RECORDED').length, 1, '前提: 意図は INTENT_RECORDED のまま');
    assert.equal(openReservations(s2).length, 1, '前提: 予約は claimed のまま');

    const first = await s2.service.recoverOnRestart();
    assert.equal(first.releasedUnlaunched.length, 1, JSON.stringify(first));
    assert.equal(first.inspected, 0, '解放した意図は lookup の対象に残らない');
    assert.equal(s2.runner.lookupCalls, 0, '未起動と証明できたので、外部の照合（lookup）は不要');
    assert.equal(s2.storage.dispatchIntents.listByStatus('INTENT_RECORDED').length, 0);
    assert.equal(s2.storage.dispatchIntents.listByStatus('CANCELLED').length, 1);
    assert.deepEqual(openReservations(s2), [], '予約を解放');
    assert.deepEqual(s2.storage.quota.listSlots('held'), [], 'スロットを解放');
    const attempt = s2.storage.attempts.listByTask('task-a')[0];
    assert.notEqual(attempt?.endedAt, null, 'attempt を終了させる');
    assert.equal(attempt?.reservationStatus, 'released');
    const second = await s2.service.recoverOnRestart();
    assert.equal(second.releasedUnlaunched.length, 0, '2 回目は何もしない（冪等）');
    assert.equal(second.inspected, 0);

    // 再ディスパッチ: 新しいライターが同じタスクを計画し直して起動できる
    const p2 = await planOf(s2, 'task-a', pa.runId);
    const again = await dispatchOf(s2, 'task-a', p2, 'task-a-key-2');
    assert.equal(again.launched, true, JSON.stringify(again));
    assert.equal(s2.runner.launches.length, 1);
    assert.equal(s1.runner.launches.length, 0, '起動は新しいライターの 1 回だけ');
    s2.release();
    s1.release();
  });

  it('旧ライターは引き継ぎ後に起動開始マーカーを書けない（フェンス: WriterLeaseLostError・DB は変わらない）。同じ計画の再ディスパッチも writer-lease-held で拒否され、起動 0', async () => {
    const { dbPath, s1, pa, t } = await takenOverAfterClaim('r8-2-fence');
    const s2 = t.taker();
    const intentId = str(s2.storage.dispatchIntents.listByStatus('INTENT_RECORDED')[0]?.intentId);
    const before = dumpDb(dbPath);
    assert.throws(() => s1.storage.markLaunchStarted(intentId, T0), (e: Error) => e instanceof WriterLeaseLostError);
    assert.equal(dumpDb(dbPath), before, 'マーカーの書込みは何も残さない');
    const retry = await dispatchOf(s1, 'task-a', pa, 'task-a-key-retry');
    refused(retry, 'dispatch_task');
    assert.equal(s1.runner.launches.length, 0);
    s2.release();
    s1.release();
  });

  it('起動開始マーカーを書いた後（runner.launch の await 中）に引き継がれた意図は、保守的なまま: 自動解放されず、lookup で見つからなければ UNKNOWN_OUTCOME。予約・スロットは保持され、再ディスパッチは TASK_HAS_UNRESOLVED_ATTEMPT', async () => {
    const dbPath = join(tempDir('r8-2-marker'), 'state db.sqlite');
    const s1 = node(dbPath);
    s1.service.quotaManager.ingestSnapshot(okSnapshot('snap-seed'));
    const pa = await planOf(s1, 'task-a');
    const gate = deferred();
    s1.runner.launchGate = gate.promise;
    const dP = tracked(dispatchOf(s1, 'task-a', pa));
    await settle();
    assert.equal(s1.runner.launches.length, 1, '前提: 外部起動の呼出し中（マーカーは書かれている）');
    assert.notEqual(stageRows(dbPath)[0]?.launch_started_at, null, '起動開始マーカーが書かれている');
    const t = takeoverHook(dbPath);
    await t.hook();
    gate.resolve();
    lost(await dP.promise, 'dispatch_task');

    const s2 = t.taker();
    const recovered = await s2.service.recoverOnRestart();
    assert.equal(recovered.releasedUnlaunched.length, 0, 'マーカーがある意図は自動で解放しない');
    assert.equal(recovered.inspected, 1);
    assert.equal(s2.runner.lookupCalls, 1, '従来どおり lookup で照合する');
    assert.equal(s2.storage.dispatchIntents.listByStatus('UNKNOWN_OUTCOME').length, 1, 'not-found は UNKNOWN_OUTCOME（人の判断を待つ）');
    assert.equal(openReservations(s2).length, 1, '予約は解放されない');
    assert.equal(s2.storage.quota.listSlots('held').length, 1, 'スロットも保持される');
    const p2 = await planOf(s2, 'task-a', pa.runId);
    const again = await dispatchOf(s2, 'task-a', p2, 'task-a-key-2');
    assert.equal(again.launched, false);
    assert.equal(again.reason, 'TASK_HAS_UNRESOLVED_ATTEMPT');
    assert.equal(s2.runner.launches.length, 0);
    s2.release();
    s1.release();
  });

  it('段階の記録が無い意図（旧スキーマ・Controller 直経路と同じ）は、マーカーが無くても自動解放しない（保守的）', async () => {
    const { dbPath, s1, t } = await takenOverAfterClaim('r8-2-legacy');
    const s2 = t.taker();
    const raw = new DatabaseSync(dbPath);
    try {
      raw.exec('DELETE FROM dispatch_launch_stages');
    } finally {
      raw.close();
    }
    const recovered = await s2.service.recoverOnRestart();
    assert.equal(recovered.releasedUnlaunched.length, 0);
    assert.equal(s2.runner.lookupCalls, 1);
    assert.equal(s2.storage.dispatchIntents.listByStatus('UNKNOWN_OUTCOME').length, 1);
    s2.release();
    s1.release();
  });
});

describe('R8-2: UNKNOWN_OUTCOME の手動解決手順（ガイドの手順どおりに解決でき、再ディスパッチできる）', () => {
  it('マーカー後に引き継がれて UNKNOWN_OUTCOME になった意図は、report_result(cancelled, externalTerminationConfirmed:true) で確定し（予約は精算・スロットは返却）、plan_task をやり直して新しい冪等キーで再ディスパッチできる', async () => {
    const dbPath = join(tempDir('r8-2-manual'), 'state db.sqlite');
    const s1 = node(dbPath);
    s1.service.quotaManager.ingestSnapshot(okSnapshot('snap-seed'));
    const pa = await planOf(s1, 'task-a');
    const gate = deferred();
    s1.runner.launchGate = gate.promise;
    const dP = tracked(dispatchOf(s1, 'task-a', pa));
    await settle();
    const t = takeoverHook(dbPath);
    await t.hook();
    gate.resolve();
    lost(await dP.promise, 'dispatch_task');
    const s2 = t.taker();
    await s2.service.recoverOnRestart();
    const attemptId = str(s2.storage.attempts.listByTask('task-a')[0]?.attemptId);
    assert.equal(s2.storage.dispatchIntents.listByStatus('UNKNOWN_OUTCOME').length, 1, '前提: 自動では解決しない');

    const unconfirmed = await s2.service.callTool('report_result', { runId: pa.runId, taskId: 'task-a', attemptId, outcome: 'cancelled', externalTerminationConfirmed: false });
    assert.equal(unconfirmed.finalized, false, '確認なしでは何も確定しない');
    assert.equal(s2.storage.dispatchIntents.listByStatus('UNKNOWN_OUTCOME').length, 1);

    const reported = await s2.service.callTool('report_result', { runId: pa.runId, taskId: 'task-a', attemptId, outcome: 'cancelled', externalTerminationConfirmed: true });
    assert.equal(reported.ok, true, JSON.stringify(reported));
    assert.equal(s2.storage.dispatchIntents.listByStatus('CANCELLED').length, 1);
    assert.equal(s2.storage.dispatchIntents.listByStatus('UNKNOWN_OUTCOME').length, 0);
    assert.equal(s2.storage.quota.getReservation(str(openReservationIdOf(s2, attemptId)))?.status, 'settled', '起動された可能性が残るので、予約は解放ではなく精算');
    assert.deepEqual(s2.storage.quota.listSlots('held'), []);

    const p2 = await planOf(s2, 'task-a', pa.runId);
    const again = await dispatchOf(s2, 'task-a', p2, 'task-a-key-2');
    assert.equal(again.launched, true, JSON.stringify(again));
    s2.release();
    s1.release();
  });
});

describe('R8-2: mochiya mcp --live / run --live は、起動可能ライターになった直後に recoverOnRestart() を 1 回だけ自動実行し、結果を stderr に出す', () => {
  const noProcesses: ProcessRunner = {
    run: () => Promise.reject(new Error('no external process may run in this test')),
  } as unknown as ProcessRunner;

  const runMcp = async (dbPath: string, writerLeaseOptions: WriterLeaseOptions): Promise<{ code: number; stderr: string }> => {
    const stderr: string[] = [];
    const input = new PassThrough();
    input.end('');
    const code = await runCli(['mcp', '--live', '--db', dbPath, '--repo', repoRoot], {
      stderr: { write: (c) => stderr.push(c) },
      stdout: { write: () => true },
      cwd: repoRoot,
      createLiveRuntime: (o) => createLiveRuntime({ ...o, runner: noProcesses, writerLeaseOptions }),
      mcpInput: input,
      mcpOutput: new PassThrough(),
    });
    return { code, stderr: stderr.join('') };
  };

  it('旧ライターが起動クレーム後に落ちた DB（pid 不在）で mcp --live を起動すると、未起動と証明できた意図を解放し、startup-recovery の要約（件数のみ）を stderr に出す。外部プロセスは起動しない', async () => {
    const { dbPath, s1, t } = await (async () => {
      const dbPath = join(tempDir('r8-2-cli'), 'state db.sqlite');
      const s1 = node(dbPath);
      s1.service.quotaManager.ingestSnapshot(okSnapshot('snap-seed'));
      const pa = await planOf(s1, 'task-a');
      const t = takeoverHook(dbPath);
      s1.source.onBind = () => void t.hook();
      lost(await dispatchOf(s1, 'task-a', pa), 'dispatch_task');
      return { dbPath, s1, t };
    })();
    const s2 = t.taker();
    assert.equal(s2.storage.dispatchIntents.listByStatus('INTENT_RECORDED').length, 1, '前提: 解決されていない意図がある');

    const { code, stderr } = await runMcp(dbPath, DEAD);
    assert.equal(code, 0);
    const line = stderr.split('\n').find((l) => l.startsWith('mochiya: startup-recovery '));
    assert.ok(line !== undefined, stderr);
    const summary = JSON.parse(line.slice('mochiya: startup-recovery '.length)) as Record<string, unknown>;
    assert.deepEqual(summary, { status: 'done', inspected: 0, releasedUnlaunched: 1, outcomes: {}, unknownOutcome: 0, haltedRuns: 0 });
    assert.equal(s2.storage.dispatchIntents.listByStatus('INTENT_RECORDED').length, 0);
    assert.equal(s2.storage.dispatchIntents.listByStatus('CANCELLED').length, 1);
    assert.deepEqual(openReservations(s2), []);
    assert.doesNotMatch(stderr, /intent_|attempt_|idk_/, '識別子・冪等キーのハッシュは出さない');
    s2.release();
    s1.release();
  });

  it('マーカーがある（起動された可能性がある）意図は自動で解放されず、summary に unknownOutcome として見える（外部プロセスの照合は失敗して保守的に UNKNOWN_OUTCOME）', async () => {
    const dbPath = join(tempDir('r8-2-cli-marker'), 'state db.sqlite');
    const s1 = node(dbPath);
    s1.service.quotaManager.ingestSnapshot(okSnapshot('snap-seed'));
    const pa = await planOf(s1, 'task-a');
    const gate = deferred();
    s1.runner.launchGate = gate.promise;
    const dP = tracked(dispatchOf(s1, 'task-a', pa));
    await settle();
    const t = takeoverHook(dbPath);
    await t.hook();
    gate.resolve();
    lost(await dP.promise, 'dispatch_task');
    const s2 = t.taker();

    const { stderr } = await runMcp(dbPath, DEAD);
    const line = stderr.split('\n').find((l) => l.startsWith('mochiya: startup-recovery '));
    assert.ok(line !== undefined, stderr);
    const summary = JSON.parse(line.slice('mochiya: startup-recovery '.length)) as Record<string, unknown>;
    assert.equal(summary.status, 'done');
    assert.equal(summary.releasedUnlaunched, 0);
    assert.equal(summary.inspected, 1);
    assert.equal(summary.unknownOutcome, 1);
    assert.equal(s2.storage.dispatchIntents.listByStatus('UNKNOWN_OUTCOME').length, 1);
    assert.equal(openReservations(s2).length, 1);
    s2.release();
    s1.release();
  });

  it('リースを取れなかったプロセス（別の生きているライターがいる）と :memory: は、照合しない（startup-recovery を出さず、DB を書かない）', async () => {
    const dbPath = join(tempDir('r8-2-cli-notheld'), 'state db.sqlite');
    const holder = node(dbPath);
    const before = dumpDb(dbPath);
    const { stderr } = await runMcp(dbPath, {});
    assert.ok(stderr.includes(WRITER_LEASE_NOT_HELD_MESSAGE));
    assert.doesNotMatch(stderr, /startup-recovery/);
    assert.equal(dumpDb(dbPath), before);
    holder.release();
    const mem = createLiveRuntime({
      dbPath: ':memory:',
      policyPath: join(repoRoot, 'config', 'policies.yaml'),
      modelsPath: join(repoRoot, 'config', 'models.example.yaml'),
      repoRoot,
      runner: noProcesses,
      offlineCatalog: () => ({ catalogVersion: 'offline', routes: [], runtimeModes: [] }),
    });
    assert.deepEqual(await mem.recoverOnStartup?.(), { status: 'skipped', reason: 'no-persistent-db' });
    mem.close();
  });
});
