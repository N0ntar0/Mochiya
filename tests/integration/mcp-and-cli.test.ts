/**
 * AO-009 Wave 1B 統合テスト: ローカル stdio MCP サーバー・Orchestrator Service・`mochiya` CLI。
 *
 * - stdio MCP プロトコル（NDJSON / Content-Length の両形式）で initialize → tools/list → 全 10 ツールの実往復
 * - `dispatch_task` 単一入口の構造的強制（Issue #9 受入条件）: 未承認計画の拒否・冪等・応答喪失時の保持と再起動照合・
 *   実行先不一致での Run 停止・秘密値の非残留（DB / WAL / MCP 応答）
 * - `mochiya doctor`（Linux / Windows / macOS のモック環境 + 空白入りパス）、`mochiya plan --dry-run` / `mochiya run`
 *
 * 実 LLM・実 CLI・ネットワーク・プロバイダー認証は使わない（モックの AgentRunner / QuotaSource / BinaryResolver のみ）。
 * プール ID・モデル ID・プロバイダー ID はすべて匿名の合成値。
 * 実行: node --test tests/integration/mcp-and-cli.test.ts
 */
import assert from 'node:assert/strict';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { PlatformBinaryResolver, T3AdapterRejectedError, T3AgentRunner, T3ThreadAdapter } from '../../src/adapters/index.ts';
import type { LiveCatalog } from '../../src/adapters/index.ts';
import { createPathBinaryResolver, runDoctor } from '../../src/cli/doctor.ts';
import type { DoctorReport } from '../../src/cli/doctor.ts';
import { runCli } from '../../src/cli/index.ts';
import type { CliRuntime, CliWriter } from '../../src/cli/index.ts';
import { loadPolicyConfig } from '../../src/core/config/loader.ts';
import type {
  AgentLaunchRequest,
  AgentLaunchResult,
  AgentLookupResult,
  AgentRunner,
  BinaryResolver,
  ProcessRunResult,
  ProcessRunner,
  QuotaSource,
} from '../../src/core/contracts/ports.ts';
import type { ExecutionEnvironment, ModelsConfig, PolicyConfig, PoolSnapshot, QuotaWindow, RouteKey, TaskAnalysis, TaskPacket } from '../../src/core/contracts/schemas.ts';
import { level5 } from '../../src/core/mode-planner/planner.ts';
import type { RouterRoute } from '../../src/core/router/router.ts';
import { ENFORCEMENT_NOTICE, MOCHIYA_TOOL_NAMES, MochiyaOrchestratorService, MochiyaStdioMcpServer } from '../../src/mcp/index.ts';
import { ROUTE_MISMATCH_HALT_REASON, ToolInputError } from '../../src/mcp/service.ts';
import type { MochiyaToolResult, RouteCatalogSnapshot } from '../../src/mcp/index.ts';
import { createLaunchTokenIssuer } from '../../src/mcp/service.ts';
import type { LaunchToken, LaunchTokenVerifier, ObservingQuotaSource, QuotaObservation } from '../../src/mcp/service.ts';
import { SqliteStorage } from '../../src/storage/index.ts';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const policy: PolicyConfig = loadPolicyConfig(join(repoRoot, 'config', 'policies.yaml'));
const tempRoot = mkdtempSync(join(tmpdir(), 'mochiya ao009 mcp cli '));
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
const ROUTE_B: RouteKey = { providerInstanceId: 'provider-a', modelId: 'model-b', reasoningEffort: 'high' };
const display = (r: RouteKey): string => `${r.providerInstanceId}::${r.modelId}::${r.reasoningEffort}`;

// 秘密値マーカー（DB / WAL / 応答に 1 バイトも残ってはならない）
const PACKET_SECRET = 'PACKETSECRETMARKER0123456789abcdef';
const STDERR_SECRET = 'STDERRSECRETMARKER0123456789abcdef';
const RAW_KEY_MARKER = 'RAWIDEMPOTENCYKEYMARKER';
const SIGNAL_SECRET = 'SIGNALSECRETMARKER';

// ---------------------------------------------------------------------------
// フィクスチャ
// ---------------------------------------------------------------------------

const MODELS: ModelsConfig = {
  pools: [{ id: POOL, requiredWindowIds: ['session', 'weekly_all'] }],
  bindings: [{ match: { providerInstanceId: 'provider-a' }, accountPoolId: POOL }],
  scopeAliases: [],
  routes: { defaults: { allowedInvocations: ['interactive'] } },
  profiles: [
    { providerInstanceId: 'provider-a', modelId: 'model-a', tier: 3, capabilities: ['ui'], suitabilityPriors: { feature: 80 } },
    { providerInstanceId: 'provider-a', modelId: 'model-b', tier: 3, capabilities: ['ui'], suitabilityPriors: { feature: 40 } },
  ],
  estimatePriors: { byImplementationLoad: { '1': { session: [0.5, 1, 2], weekly: [0.1, 0.2, 0.5] } } },
  preferences: { prefer: [] },
};

function routerRoute(route: RouteKey, billingClass: 'subscription-verified' | 'unknown' = 'subscription-verified'): RouterRoute {
  return {
    ...route,
    routeId: display(route),
    providerOptions: { effort: route.reasoningEffort },
    usagePool: { accountPoolId: POOL, modelScopedPoolIds: [] },
    billing: billingClass === 'unknown' ? { class: 'unknown', verifiedAt: null, evidence: [] } : { class: 'subscription-verified', verifiedAt: T0, evidence: ['auth-status:subscription'] },
    allowedInvocations: ['interactive'],
    profile: { tier: 3, capabilities: ['ui'], suitabilityPriors: { feature: route.modelId === 'model-a' ? 80 : 40 }, providerInstanceId: route.providerInstanceId },
    catalogVersion: 'cat-1',
    availability: { inLiveCatalog: true, providerEnabled: true, authenticated: true, optionValuesSupported: true },
    runtimeModes: ['full-access'],
  };
}

function catalogOf(routes: RouterRoute[]): { getCatalog(): RouteCatalogSnapshot } {
  return { getCatalog: () => ({ catalogVersion: 'cat-1', routes, runtimeModes: ['full-access'] }) };
}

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

let snapSeq = 0;
function snapshot(): PoolSnapshot {
  snapSeq += 1;
  return {
    snapshotId: `snap-${snapSeq}`,
    poolId: POOL,
    planEpoch: 0,
    observedPlanIdentity: null,
    observedAt: T0,
    source: 'synthetic-source',
    completeness: 'full',
    schemaStatus: 'ok',
    windows: [win('session', 80, 'session'), win('weekly_all', 90, 'weekly')],
    errors: [],
  };
}

class MockQuotaSource implements QuotaSource {
  readonly sourceId = 'synthetic-source';
  readonly instanceKey = POOL;
  fetches = 0;
  fetchSnapshots(): Promise<PoolSnapshot[]> {
    this.fetches += 1;
    return Promise.resolve([snapshot()]);
  }
}

type LaunchBehavior = 'ok' | 'throw' | 'mismatch' | 'unobserved';

class MockRunner implements AgentRunner {
  readonly launches: AgentLaunchRequest[] = [];
  readonly cancels: string[] = [];
  readonly lookupResults = new Map<string, AgentLookupResult>();
  behavior: LaunchBehavior;
  constructor(behavior: LaunchBehavior = 'ok') {
    this.behavior = behavior;
  }

  launch(request: AgentLaunchRequest): Promise<AgentLaunchResult> {
    this.launches.push(request);
    if (this.behavior === 'throw') {
      return Promise.reject(new Error(`socket hang up\nstderr: Authorization: Bearer ghp_${STDERR_SECRET}`));
    }
    const observedRoute = this.behavior === 'mismatch' ? ROUTE_B : this.behavior === 'unobserved' ? null : request.route;
    return Promise.resolve({ externalRunId: `ext-${this.launches.length}`, observedRoute, startedAt: T0 });
  }

  lookup(idempotencyKeyHash: string): Promise<AgentLookupResult> {
    return Promise.resolve(this.lookupResults.get(idempotencyKeyHash) ?? { found: false, externalRunId: null, state: 'unknown', observedRoute: null });
  }

  cancel(externalRunId: string): Promise<void> {
    this.cancels.push(externalRunId);
    return Promise.resolve();
  }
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

function packet(taskId: string, constraints: string[] = []): TaskPacket {
  return {
    schemaVersion: 1,
    taskId,
    objective: 'sample objective',
    baseCommit: 'abc1234',
    allowedPaths: ['src/a'],
    readOnlyPaths: [],
    excludedPaths: [],
    constraints,
    acceptanceCriteria: ['tests pass'],
    requiredChecks: [],
    dependencies: [],
    permissions: { delegate: false, deploy: false, push: false },
    handoff: { decisions: [], changedFiles: [], testResults: [], unresolved: [] },
  };
}

function planArgs(taskId: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { analysis: analysis(taskId), environment: env(), ...extra };
}

interface Harness {
  storage: SqliteStorage;
  runner: MockRunner;
  source: MockQuotaSource;
  service: MochiyaOrchestratorService;
  dbPath: string;
}

function harness(options: { dbPath?: string; runner?: MockRunner; routes?: RouterRoute[]; ingest?: boolean; policy?: PolicyConfig } = {}): Harness {
  const dbPath = options.dbPath ?? join(tempDir('db'), 'state db.sqlite');
  const storage = new SqliteStorage({ dbPath });
  const runner = options.runner ?? new MockRunner();
  const source = new MockQuotaSource();
  const service = new MochiyaOrchestratorService({
    storage,
    policy: options.policy ?? policy,
    models: MODELS,
    runner,
    quotaSources: [source],
    catalog: catalogOf(options.routes ?? [routerRoute(ROUTE_A), routerRoute(ROUTE_B)]),
    now: () => new Date(T0),
  });
  if (options.ingest !== false) service.quotaManager.ingestSnapshot(snapshot());
  return { storage, runner, source, service, dbPath };
}

function str(v: unknown): string {
  assert.equal(typeof v, 'string', `expected string, got ${JSON.stringify(v)}`);
  return v as string;
}

function rec(v: unknown): Record<string, unknown> {
  assert.ok(typeof v === 'object' && v !== null && !Array.isArray(v), `expected object, got ${JSON.stringify(v)}`);
  return v as Record<string, unknown>;
}

async function plan(h: Harness, taskId: string, extra: Record<string, unknown> = {}): Promise<MochiyaToolResult> {
  const result = await h.service.callTool('plan_task', planArgs(taskId, extra));
  assert.equal(result.enforcementNotice, ENFORCEMENT_NOTICE);
  return result;
}

async function selectedPlan(h: Harness, taskId: string, extra: Record<string, unknown> = {}): Promise<{ runId: string; planId: string }> {
  const result = await plan(h, taskId, extra);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.outcome, 'selected', JSON.stringify(result));
  assert.equal(result.dispatchable, true);
  return { runId: str(result.runId), planId: str(result.planId) };
}

function dispatch(h: Harness, runId: string, taskId: string, planId: string, key: string, pkt: unknown = packet(taskId)): Promise<MochiyaToolResult> {
  return h.service.callTool('dispatch_task', { runId, taskId, planId, idempotencyKey: key, packet: pkt });
}

const allReservations = (h: Harness) => h.storage.quota.listReservationsByStatus(['held', 'claimed', 'active', 'unknown_outcome', 'settled', 'released']);
const heldSlots = (h: Harness) => h.storage.quota.listSlots('held');

function dbBytes(dbPath: string): string {
  return ['', '-wal', '-shm', '-journal']
    .map((suffix) => `${dbPath}${suffix}`)
    .filter((p) => existsSync(p))
    .map((p) => readFileSync(p).toString('latin1'))
    .join('\n');
}

// ---------------------------------------------------------------------------
// MCP テストクライアント（PassThrough 経由の stdio）
// ---------------------------------------------------------------------------

type Framing = 'ndjson' | 'content-length';

interface RpcMessage {
  jsonrpc: '2.0';
  id?: string | number | null;
  result?: Record<string, unknown>;
  error?: { code: number; message: string; data?: unknown };
}

class McpClient {
  readonly input = new PassThrough();
  readonly output = new PassThrough();
  readonly received: RpcMessage[] = [];
  rawOutput = '';
  readonly #waiters = new Map<string, (m: RpcMessage) => void>();
  #buf = Buffer.alloc(0);

  readonly framing: Framing;

  constructor(framing: Framing) {
    this.framing = framing;
    this.output.on('data', (chunk: Buffer) => {
      this.rawOutput += chunk.toString('utf8');
      this.#buf = Buffer.concat([this.#buf, chunk]);
      this.#parse();
    });
  }

  #parse(): void {
    for (;;) {
      let text: string | null = null;
      if (this.framing === 'ndjson') {
        const nl = this.#buf.indexOf(0x0a);
        if (nl < 0) return;
        text = this.#buf.subarray(0, nl).toString('utf8');
        this.#buf = this.#buf.subarray(nl + 1);
      } else {
        const sep = this.#buf.indexOf('\r\n\r\n');
        if (sep < 0) return;
        const m = /Content-Length: (\d+)/.exec(this.#buf.subarray(0, sep).toString('latin1'));
        assert.ok(m?.[1], 'response must carry Content-Length');
        const len = Number(m[1]);
        if (this.#buf.length < sep + 4 + len) return;
        text = this.#buf.subarray(sep + 4, sep + 4 + len).toString('utf8');
        this.#buf = this.#buf.subarray(sep + 4 + len);
      }
      const msg = JSON.parse(text) as RpcMessage;
      this.received.push(msg);
      const waiter = this.#waiters.get(String(msg.id));
      if (waiter !== undefined) {
        this.#waiters.delete(String(msg.id));
        waiter(msg);
      }
    }
  }

  write(message: unknown): void {
    const body = JSON.stringify(message);
    if (this.framing === 'ndjson') this.input.write(`${body}\n`);
    else this.input.write(`Content-Length: ${Buffer.byteLength(body, 'utf8')}\r\n\r\n${body}`);
  }

  #seq = 0;
  request(method: string, params?: unknown): Promise<RpcMessage> {
    this.#seq += 1;
    const id = this.#seq;
    const p = new Promise<RpcMessage>((resolve) => this.#waiters.set(String(id), resolve));
    this.write({ jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) });
    return p;
  }

  async call(name: string, args: unknown): Promise<{ structured: Record<string, unknown>; isError: boolean; text: string }> {
    const res = await this.request('tools/call', { name, arguments: args });
    assert.equal(res.error, undefined, JSON.stringify(res.error));
    const result = rec(res.result);
    const content = result.content as Array<{ type: string; text: string }>;
    assert.equal(content[0]?.type, 'text');
    const structured = rec(result.structuredContent);
    assert.deepEqual(JSON.parse(content[0]?.text ?? ''), structured, 'text content and structuredContent must match');
    assert.equal(structured.enforcementNotice, ENFORCEMENT_NOTICE);
    return { structured, isError: result.isError === true, text: content[0]?.text ?? '' };
  }
}

function startServer(service: MochiyaOrchestratorService, framing: Framing, maxMessageBytes?: number): { client: McpClient; done: Promise<void>; log: string[] } {
  const client = new McpClient(framing);
  const log: string[] = [];
  const server = new MochiyaStdioMcpServer({
    service,
    input: client.input,
    output: client.output,
    log: { write: (s: string) => log.push(s) },
    ...(maxMessageBytes === undefined ? {} : { maxMessageBytes }),
  });
  return { client, done: server.start(), log };
}

// ---------------------------------------------------------------------------
// stdio MCP プロトコル統合
// ---------------------------------------------------------------------------

for (const framing of ['ndjson', 'content-length'] as const) {
  describe(`stdio MCP プロトコル統合（${framing}）`, () => {
    it('initialize → notifications/initialized → tools/list（10 ツール + 強制範囲外明示）→ 全 10 ツールの実往復', async () => {
      const h = harness({ ingest: false });
      const { client, done } = startServer(h.service, framing);

      // initialize 前の tools/list は拒否
      const early = await client.request('tools/list');
      assert.equal(early.error?.code, -32002);

      const init = await client.request('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '0' } });
      assert.equal(init.result?.protocolVersion, '2024-11-05');
      assert.deepEqual(init.result?.capabilities, { tools: {} });
      assert.deepEqual(init.result?.serverInfo, { name: 'mochiya', version: '0.1.0-alpha.0' });
      const before = client.received.length;
      client.write({ jsonrpc: '2.0', method: 'notifications/initialized' });
      const ping = await client.request('ping');
      assert.deepEqual(ping.result, {});
      assert.equal(client.received.length, before + 1, 'notifications must not be answered');

      const list = await client.request('tools/list');
      const tools = (list.result?.tools ?? []) as Array<{ name: string; description: string; inputSchema: Record<string, unknown> }>;
      assert.deepEqual(tools.map((t) => t.name).sort(), [...MOCHIYA_TOOL_NAMES].sort());
      for (const t of tools) {
        assert.match(t.description, /プログラム強制の範囲外/, `${t.name} must state that direct T3 calls are outside enforcement`);
        assert.equal(t.inputSchema.type, 'object');
      }

      // 1. get_capabilities
      const caps = await client.call('get_capabilities', {});
      assert.equal(caps.isError, false);
      assert.equal(caps.structured.catalogVersion, 'cat-1');
      assert.equal((caps.structured.routes as unknown[]).length, 2);
      assert.deepEqual(caps.structured.runtimeModes, ['full-access']);
      assert.equal(rec(caps.structured.policyLimits).maxChildConcurrency, policy.maxChildConcurrency);

      // 2. get_quota_status（鮮度キャッシュ経由の取得 → 取り込み）
      const quota = await client.call('get_quota_status', { refresh: true });
      assert.equal(quota.isError, false);
      assert.equal(h.source.fetches, 1);
      const pools = quota.structured.pools as Array<{ poolId: string; windows: Array<{ windowId: string; fresh: boolean }> }>;
      assert.equal(pools[0]?.poolId, POOL);
      assert.deepEqual(pools[0]?.windows.map((w) => w.windowId).sort(), ['session', 'weekly_all']);
      assert.ok(pools[0]?.windows.every((w) => w.fresh));
      assert.deepEqual(rec(quota.structured.slots).held, 0);

      // 3. plan_task
      const planned = await client.call('plan_task', planArgs('task-flow-1'));
      assert.equal(planned.isError, false, planned.text);
      assert.equal(planned.structured.outcome, 'selected');
      assert.equal(planned.structured.launches, 0);
      const runId = str(planned.structured.runId);
      const planId = str(planned.structured.planId);
      assert.deepEqual(rec(planned.structured.selectedPlan).steps, [{ stepId: 'implement', role: 'implement', routeId: display(ROUTE_A) }]);
      assert.equal(h.runner.launches.length, 0, 'plan_task must not launch');

      // 4. dispatch_task
      const dispatched = await client.call('dispatch_task', { runId, taskId: 'task-flow-1', planId, idempotencyKey: `flow-${framing}`, packet: packet('task-flow-1') });
      assert.equal(dispatched.isError, false, dispatched.text);
      assert.equal(dispatched.structured.launched, true);
      assert.equal(dispatched.structured.routeCheck, 'match');
      const attemptId = str(rec(dispatched.structured.attempt).attemptId);
      assert.equal(h.runner.launches.length, 1);

      // 5. get_run_status
      const status = await client.call('get_run_status', { runId });
      assert.equal(rec(status.structured.run).status, 'RUNNING');
      assert.equal((status.structured.dispatchIntents as Array<{ status: string }>)[0]?.status, 'DISPATCHED');
      assert.equal((status.structured.reservations as Array<{ status: string }>)[0]?.status, 'active');
      assert.equal((status.structured.activeSlots as unknown[]).length, 1);
      assert.ok((status.structured.decisions as unknown[]).length >= 2, 'plan + dispatch decisions');

      // 6. report_result（確認済み完了 → 精算・スロット返却・Run 完了）
      const reported = await client.call('report_result', {
        runId,
        taskId: 'task-flow-1',
        attemptId,
        outcome: 'completed',
        externalTerminationConfirmed: true,
        evidence: { checks: [{ name: 'npm test', result: 'pass' }], reviewed: true },
      });
      assert.equal(reported.isError, false, reported.text);
      assert.equal(reported.structured.qualityGate, 'passed');
      assert.equal(reported.structured.reservationStatus, 'settled');
      assert.equal(rec(reported.structured.run).status, 'SUCCEEDED');
      assert.equal(heldSlots(h).length, 0);

      // 7. replan_task（別 Run: 起動 → 確認済み失敗の分類と累積上限評価）
      const planned2 = await client.call('plan_task', planArgs('task-flow-2'));
      const runId2 = str(planned2.structured.runId);
      const d2 = await client.call('dispatch_task', { runId: runId2, taskId: 'task-flow-2', planId: str(planned2.structured.planId), idempotencyKey: `flow2-${framing}`, packet: packet('task-flow-2') });
      const attemptId2 = str(rec(d2.structured.attempt).attemptId);
      const replanned = await client.call('replan_task', {
        runId: runId2,
        taskId: 'task-flow-2',
        attemptId: attemptId2,
        signal: { exitCode: 1, status: 'failed', errorCode: 'tests_failed', message: `password=${SIGNAL_SECRET}` },
        externalTerminationConfirmed: true,
      });
      assert.equal(replanned.isError, false, replanned.text);
      assert.equal(replanned.structured.finalized, true);
      assert.equal(replanned.structured.reservationStatus, 'settled');
      assert.ok(typeof rec(replanned.structured.classification).kind === 'string');
      assert.ok(!replanned.text.includes(SIGNAL_SECRET), 'free-text failure message must not be returned');

      // 8. cancel_run
      const cancelled = await client.call('cancel_run', { runId: runId2, reason: 'test cancel' });
      assert.equal(cancelled.isError, false, cancelled.text);
      assert.equal(cancelled.structured.runStatus, 'CANCELLED');
      assert.equal(h.storage.runs.get(runId2)?.status, 'CANCELLED');

      // 9. get_model_statistics
      const stats = await client.call('get_model_statistics', {});
      const rows = stats.structured.statistics as Array<{ group: string; routeId: string; attempts: number; successes: number; failures: number; sampleSize: number; lowConfidence: boolean }>;
      const row = rows.find((r) => r.group === 'feature' && r.routeId === display(ROUTE_A));
      assert.ok(row, JSON.stringify(rows));
      assert.equal(row.attempts, 2);
      assert.equal(row.successes, 1);
      assert.equal(row.failures, 1);
      assert.equal(row.sampleSize, 2);
      assert.equal(row.lowConfidence, true, 'small samples are flagged low-confidence');

      // 10. assess_review（回数の上限はポリシーから取り、上限到達後は再レビューを返さない）
      const finding = { id: 'R1-H1', severity: 'HIGH', subject: 'product', impact: 'regression' };
      const first = await client.call('assess_review', { round: 1, findings: [finding] });
      assert.equal(first.structured.decision, 'fix-and-rereview');
      assert.equal((await client.call('assess_review', { round: 2, findings: [finding] })).structured.decision, 'escalate');
      const duplicated = await client.request('tools/call', { name: 'assess_review', arguments: { round: 1, findings: [finding, finding] } });
      assert.equal(duplicated.error?.code, -32602);

      // 安全エラー: 未知ツール・不正引数・未知メソッド
      const unknown = await client.request('tools/call', { name: 'launch_t3_directly', arguments: {} });
      assert.equal(unknown.error?.code, -32602);
      const invalid = await client.request('tools/call', { name: 'dispatch_task', arguments: { runId: 'x' } });
      assert.equal(invalid.error?.code, -32602);
      assert.ok(Array.isArray(rec(invalid.error?.data).issues));
      const missing = await client.request('resources/list');
      assert.equal(missing.error?.code, -32601);

      client.input.end();
      await done;
      assert.ok(!client.rawOutput.includes(SIGNAL_SECRET));
      h.storage.close();
      assert.ok(!dbBytes(h.dbPath).includes(SIGNAL_SECRET), 'failure signal message must not be persisted');
    });
  });
}

describe('stdio MCP フレーミングの異常入力', () => {
  it('不正 JSON・バッチ・上限超過メッセージを安全に拒否し、後続の要求は処理し続ける', async () => {
    const h = harness();
    for (const framing of ['ndjson', 'content-length'] as const) {
      const { client, done } = startServer(h.service, framing, 2048);
      if (framing === 'ndjson') client.input.write('{not json}\n');
      else client.input.write('Content-Length: 10\r\n\r\n{not json}');
      client.write([{ jsonrpc: '2.0', id: 99, method: 'ping' }]);
      client.write({ jsonrpc: '2.0', id: 'big', method: 'ping', params: { pad: 'x'.repeat(4096) } });
      const ok = await client.request('ping');
      assert.deepEqual(ok.result, {});
      const errors = client.received.filter((m) => m.error !== undefined).map((m) => m.error?.code);
      assert.deepEqual(errors, [-32700, -32600, -32600], `${framing}: ${JSON.stringify(client.received)}`);
      client.input.end();
      await done;
    }
    h.storage.close();
  });
});

// ---------------------------------------------------------------------------
// dispatch_task 単一入口の構造的強制（Issue #9 受入条件）
// ---------------------------------------------------------------------------

describe('dispatch_task: 計画なし / paused / needs-approval / dry-run の planId は予約なしで拒否', () => {
  it('未知・paused・needs-approval・dry-run の planId はいずれも予約・意図・起動ゼロで拒否する', async () => {
    const h = harness();
    // 計画なし
    const none = await dispatch(h, 'run-none', 'task-none', 'plan_unknown', 'k-none');
    assert.equal(none.ok, false);
    assert.equal(none.reason, 'PLAN_NOT_FOUND');

    // needs-approval（明示指定ルートが未登録 → 代替を自動確定しない）
    const na = await plan(h, 'task-na', { requestedRouteId: 'provider-z::model-z::high' });
    assert.equal(na.outcome, 'needs-approval');
    assert.equal(na.dispatchable, false);
    const naD = await dispatch(h, str(na.runId), 'task-na', str(na.planId), 'k-na');
    assert.equal(naD.reason, 'PLAN_NOT_APPROVED');

    // dry-run
    const dry = await plan(h, 'task-dry', { dryRun: true });
    assert.equal(dry.outcome, 'selected');
    assert.equal(dry.dryRun, true);
    const dryD = await dispatch(h, str(dry.runId), 'task-dry', str(dry.planId), 'k-dry');
    assert.equal(dryD.reason, 'PLAN_DRY_RUN');

    // paused（全ルートの課金区分が unknown → HF-2 で除外）
    const hp = harness({ routes: [routerRoute(ROUTE_A, 'unknown'), routerRoute(ROUTE_B, 'unknown')] });
    const paused = await plan(hp, 'task-paused');
    assert.equal(paused.outcome, 'paused');
    const exclusions = rec(paused.decision).exclusions as Array<{ filter: string; reason: string }>;
    assert.ok(exclusions.every((e) => e.filter === 'HF-2' && e.reason === 'billing-unknown'));
    const pausedD = await dispatch(hp, str(paused.runId), 'task-paused', str(paused.planId), 'k-paused');
    assert.equal(pausedD.reason, 'PLAN_NOT_APPROVED');

    for (const x of [h, hp]) {
      assert.equal(allReservations(x).length, 0, 'no reservation may be written');
      assert.equal(x.storage.dispatchIntents.listByStatus('INTENT_RECORDED').length, 0);
      assert.equal(x.runner.launches.length, 0, 'no launch without an approved plan');
      x.storage.close();
    }
  });

  it('計画の runId / taskId と異なる呼出し・存在しない stepId は拒否する', async () => {
    const h = harness();
    const p = await selectedPlan(h, 'task-x');
    assert.equal((await dispatch(h, p.runId, 'task-other', p.planId, 'k1')).reason, 'PLAN_MISMATCH');
    const badStep = await h.service.callTool('dispatch_task', { runId: p.runId, taskId: 'task-x', planId: p.planId, idempotencyKey: 'k2', packet: packet('task-x'), stepId: 'nope' });
    assert.equal(badStep.reason, 'PLAN_STEP_NOT_FOUND');
    assert.equal(allReservations(h).length, 0);
    assert.equal(h.runner.launches.length, 0);
    h.storage.close();
  });
});

describe('dispatch_task: 冪等キーと予約・起動クレーム・意図の一体記録', () => {
  it('同一 idempotencyKey の再呼出しは二重起動せず既存意図を返し、予約・スロットも増えない', async () => {
    const h = harness();
    const p = await selectedPlan(h, 'task-idem');
    const key = `raw-${RAW_KEY_MARKER}-0001`;
    const first = await dispatch(h, p.runId, 'task-idem', p.planId, key);
    assert.equal(first.ok, true, JSON.stringify(first));
    assert.equal(first.launched, true);
    const intent = rec(first.intent);
    assert.match(str(intent.idempotencyKeyHash), /^idk_[0-9a-f]{32}$/);
    assert.equal(rec(first.reservation).status, 'active');
    assert.equal(rec(first.attempt).reservationStatus, 'active');

    const second = await dispatch(h, p.runId, 'task-idem', p.planId, key);
    assert.equal(second.launched, false);
    assert.equal(second.duplicate, true);
    assert.equal(rec(second.intent).intentId, intent.intentId);
    assert.equal(h.runner.launches.length, 1, 'no second launch');
    assert.equal(allReservations(h).length, 1, 'no second reservation');
    assert.equal(heldSlots(h).length, 1, 'no second slot');
    // 別キーでも同一タスクの並行起動は拒否（予約前）
    const other = await dispatch(h, p.runId, 'task-idem', p.planId, 'another-key');
    assert.equal(other.reason, 'TASK_HAS_UNRESOLVED_ATTEMPT');
    assert.equal(allReservations(h).length, 1);

    assert.ok(!JSON.stringify([first, second]).includes(RAW_KEY_MARKER), 'raw idempotency key must not be returned');
    h.storage.close();
    assert.ok(!dbBytes(h.dbPath).includes(RAW_KEY_MARKER), 'raw idempotency key must not be persisted');
  });
});

describe('dispatch_task: runner.launch の応答喪失と再起動照合', () => {
  it('UNKNOWN_OUTCOME / unknown_outcome でスロットと排他を保持し、別キー再起動を拒否し、recoverOnRestart で二重起動せず復帰する', async () => {
    const dbPath = join(tempDir('restart'), 'restart state.sqlite');
    const h = harness({ dbPath, runner: new MockRunner('throw') });
    const p = await selectedPlan(h, 'task-lost');
    const lost = await dispatch(h, p.runId, 'task-lost', p.planId, 'k-lost');
    assert.equal(lost.ok, false);
    assert.equal(lost.reason, 'LAUNCH_OUTCOME_UNKNOWN');
    assert.equal(rec(lost.intent).status, 'UNKNOWN_OUTCOME');
    assert.equal(rec(lost.reservation).status, 'unknown_outcome');
    assert.equal(rec(lost.attempt).reservationStatus, 'unknown_outcome');
    assert.equal(heldSlots(h).length, 1, 'slot must be retained');
    assert.ok(!JSON.stringify(lost).includes(STDERR_SECRET), 'raw stderr must not be returned');
    assert.ok(JSON.stringify(lost).includes('socket hang up'), 'redacted error summary is returned');

    // 別キーで再起動しようとしても拒否（予約・起動なし）
    const retry = await dispatch(h, p.runId, 'task-lost', p.planId, 'k-lost-2');
    assert.equal(retry.reason, 'TASK_HAS_UNRESOLVED_ATTEMPT');
    assert.equal(h.runner.launches.length, 1);
    assert.equal(allReservations(h).length, 1);
    const hash = str(rec(lost.intent).idempotencyKeyHash);
    h.storage.close();

    // 再起動（同じ DB ファイル）: 計画スナップショットは失われ、旧 planId は拒否される（フェイルクローズ）
    const runner2 = new MockRunner('ok');
    runner2.lookupResults.set(hash, { found: true, externalRunId: 'ext-recovered', state: 'completed', observedRoute: ROUTE_A });
    const h2 = harness({ dbPath, runner: runner2, ingest: false });
    assert.equal((await dispatch(h2, p.runId, 'task-lost', p.planId, 'k-lost-3')).reason, 'PLAN_NOT_FOUND');
    const report = await h2.service.recoverOnRestart();
    assert.equal(report.relaunched, 0);
    assert.equal(report.inspected, 1);
    assert.equal(runner2.launches.length, 0, 'recovery must not relaunch');
    assert.equal(h2.storage.dispatchIntents.getByIdempotencyKeyHash(hash)?.status, 'RECONCILED_COMPLETED');
    const reservation = allReservations(h2)[0];
    assert.equal(reservation?.status, 'settled');
    assert.deepEqual(report.reservations, [{ reservationId: reservation?.reservationId, from: 'unknown_outcome', to: 'settled' }]);
    assert.equal(heldSlots(h2).length, 0, 'slot returned only after reconciliation');
    const attempt = h2.storage.attempts.get(str(rec(lost.attempt).attemptId));
    assert.equal(attempt?.status, 'SUCCEEDED');
    assert.equal(attempt?.reservationStatus, 'settled');
    h2.storage.close();
    assert.ok(!dbBytes(dbPath).includes(STDERR_SECRET), 'raw stderr must not be persisted (DB / WAL)');
  });
});

describe('dispatch_task: 希望ルートと実際の実行ルートの照合', () => {
  it('observedRoute が希望と不一致なら DecisionRecord.executed とチェックポイントに記録し、同 run の追加委譲を即時停止する', async () => {
    const h = harness({ runner: new MockRunner('mismatch') });
    const p1 = await selectedPlan(h, 'task-mm-1');
    const p2 = await selectedPlan(h, 'task-mm-2', { runId: p1.runId });
    assert.equal(p2.runId, p1.runId);

    const result = await dispatch(h, p1.runId, 'task-mm-1', p1.planId, 'k-mm-1');
    assert.equal(result.launched, true);
    assert.equal(result.ok, false);
    assert.equal(result.halted, true);
    assert.equal(result.reason, 'ROUTE_MISMATCH_HALTED');
    const decision = rec(result.decision);
    assert.deepEqual(decision.requested, { routeId: display(ROUTE_A), source: 'router' });
    assert.deepEqual(decision.executed, { routeId: display(ROUTE_B), observedVia: 'runner-launch:mismatch' });
    assert.deepEqual(decision.billingPath, { class: 'unknown', verification: 'unverified', evidence: [] });
    assert.ok(h.storage.checkpoints.listByRun(p1.runId).some((c) => c.reason === 'route-mismatch-halted'));
    assert.equal(h.storage.runs.get(p1.runId)?.status, 'PAUSED');

    // 同じ run の別タスクへの追加委譲は即時拒否（予約・起動なし）
    const before = allReservations(h).length;
    const blocked = await dispatch(h, p1.runId, 'task-mm-2', p2.planId, 'k-mm-2');
    assert.equal(blocked.reason, 'RUN_HALTED_ROUTE_MISMATCH');
    assert.equal(allReservations(h).length, before);
    assert.equal(h.runner.launches.length, 1);
    // 計画の追加もできない
    const replanned = await plan(h, 'task-mm-3', { runId: p1.runId });
    assert.equal(replanned.ok, false);
    assert.equal(replanned.reason, 'RUN_HALTED_ROUTE_MISMATCH');
    h.storage.close();
  });

  it('observedRoute を観測できなければ executed: unobserved・課金経路は unverified で記録する', async () => {
    const h = harness({ runner: new MockRunner('unobserved') });
    const p = await selectedPlan(h, 'task-unobs');
    const result = await dispatch(h, p.runId, 'task-unobs', p.planId, 'k-unobs');
    assert.equal(result.ok, true);
    assert.equal(result.routeCheck, 'unobserved');
    assert.equal(rec(result.decision).executed, 'unobserved');
    assert.equal(rec(rec(result.decision).billingPath).verification, 'unverified');
    h.storage.close();
  });
});

describe('dispatch_task: 秘密値の非残留', () => {
  it('秘密値を含む TaskPacket は予約も書かずに拒否し、DB・WAL・MCP 応答へ 1 バイトも残さない', async () => {
    const h = harness();
    const { client, done } = startServer(h.service, 'ndjson');
    await client.request('initialize', {});
    const planned = await client.call('plan_task', planArgs('task-secret'));
    const runId = str(planned.structured.runId);
    const res = await client.call('dispatch_task', {
      runId,
      taskId: 'task-secret',
      planId: str(planned.structured.planId),
      idempotencyKey: 'k-secret',
      packet: packet('task-secret', [`call the API with Authorization: Bearer sk-${PACKET_SECRET}`]),
    });
    assert.equal(res.isError, true);
    assert.equal(res.structured.reason, 'INVALID_TASK_PACKET');
    assert.equal(allReservations(h).length, 0);
    assert.equal(h.runner.launches.length, 0);
    client.input.end();
    await done;
    assert.ok(!client.rawOutput.includes(PACKET_SECRET), 'secret must not be echoed in MCP responses');
    h.storage.close();
    assert.ok(!dbBytes(h.dbPath).includes(PACKET_SECRET), 'secret must not be persisted');
  });
});

// ---------------------------------------------------------------------------
// AO-022: 計画生成での相対コスト係数（tier × 推論強度）
// ---------------------------------------------------------------------------

describe('AO-022: plan_task の事前見積りへ routing.costMultipliers を掛ける', () => {
  const tiered = (key: RouteKey, tier: 0 | 1 | 2 | 3 | 4): RouterRoute => {
    const base = routerRoute(key);
    return base.profile === null ? base : { ...base, profile: { ...base.profile, tier } };
  };
  const TOP: RouteKey = { providerInstanceId: 'provider-a', modelId: 'model-a-top', reasoningEffort: 'max' };
  const MID: RouteKey = { providerInstanceId: 'provider-a', modelId: 'model-b-mid', reasoningEffort: 'high' };
  const SMALL: RouteKey = { providerInstanceId: 'provider-a', modelId: 'model-c-small', reasoningEffort: 'low' };
  const routes = (): RouterRoute[] => [tiered(TOP, 4), tiered(MID, 3), tiered(SMALL, 1)];
  const withoutTable: PolicyConfig = { ...policy, routing: { ...policy.routing, costMultipliers: undefined } };

  const candidates = (result: MochiyaToolResult): Array<{ planId: string; components: Record<string, number> }> => {
    const decision = rec(result.decision) as { candidates?: Array<{ planId: string; components?: Record<string, number> }> };
    return (decision.candidates ?? []).map((c) => ({ planId: c.planId, components: c.components ?? {} }));
  };

  it('係数なし: 全候補の consumptionEfficiency が 100 で同点（従来どおり）。tier の低い経路がタイブレークで選ばれる', async () => {
    const h = harness({ routes: routes(), policy: withoutTable });
    const result = await plan(h, 'task-ao022-none');
    assert.equal(result.outcome, 'selected', JSON.stringify(result));
    const cands = candidates(result);
    assert.equal(cands.length, 3);
    assert.ok(cands.every((c) => c.components['consumptionEfficiency'] === 100));
    assert.deepEqual(rec(result.selectedPlan).steps, [{ stepId: 'implement', role: 'implement', routeId: display(SMALL) }]);
    h.storage.close();
  });

  it('係数あり: 同じ作業量でも低 tier・低推論強度ほど consumptionEfficiency が高く、最も安い経路が選ばれる', async () => {
    const h = harness({ routes: routes() });
    const result = await plan(h, 'task-ao022-table');
    assert.equal(result.outcome, 'selected', JSON.stringify(result));
    const eff = new Map(candidates(result).map((c) => [c.planId, c.components['consumptionEfficiency'] ?? NaN]));
    const e = (key: RouteKey): number => eff.get(`gen:${display(key)}`) ?? NaN;
    assert.equal(e(SMALL), 100);
    assert.ok(e(MID) < e(SMALL) && e(TOP) < e(MID), JSON.stringify([...eff]));
    assert.deepEqual(rec(result.selectedPlan).steps, [{ stepId: 'implement', role: 'implement', routeId: display(SMALL) }]);
    h.storage.close();
  });

  it('予約は係数適用後の見積りで行い、上側推定は係数 < 1 でも元の事前値より小さくならない', async () => {
    const h = harness({ routes: [tiered(SMALL, 1)] });
    const { runId, planId } = await selectedPlan(h, 'task-ao022-upper');
    const dispatched = await dispatch(h, runId, 'task-ao022-upper', planId, 'ao022-upper');
    assert.equal(dispatched.ok, true, JSON.stringify(dispatched));
    const held = allReservations(h);
    assert.equal(held.length, 1);
    const session = held[0]?.windows.find((w) => w.windowId === 'session');
    // 事前値 implementationLoad=1 の session [0.5, 1, 2]。係数は tier 1 の 0.5 × low の 0.7 = 0.35（expected にだけ効く）
    assert.ok(session !== undefined);
    assert.ok(Math.abs(session.expectedPercent - 0.35) < 1e-9, `expected ${session.expectedPercent}`);
    assert.equal(session.upperPercent, 2, 'upper は縮まない');
    h.storage.close();
  });
});

// ---------------------------------------------------------------------------
// AO-022 R1-1: complexity 由来の最低推論強度（HF-5 effort-below-floor）
// ---------------------------------------------------------------------------

describe('AO-022 effort floor: plan_task は complexity 別の最低推論強度を HF-5 で強制する', () => {
  const sameModel = (effort: RouteKey['reasoningEffort']): RouteKey => ({ providerInstanceId: 'provider-a', modelId: 'model-a-top', reasoningEffort: effort });
  const HIGH = sameModel('high');
  const LOW = sameModel('low');
  const tier4 = (key: RouteKey): RouterRoute => {
    const base = routerRoute(key);
    return base.profile === null ? base : { ...base, profile: { ...base.profile, tier: 4, suitabilityPriors: { feature: 80 } } };
  };
  const routes = (): RouterRoute[] => [tier4(HIGH), tier4(LOW)];
  const withoutFloor: PolicyConfig = { ...policy, modePolicy: { ...policy.modePolicy, minEffortByComplexity: undefined } };
  const withComplexity = (taskId: string, complexity: 1 | 2 | 3 | 4 | 5, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
    analysis: { ...analysis(taskId), complexity: { score: level5(complexity), rationale: 'r', confidence: 'high' } },
    ...extra,
  });
  const selectedRoute = (result: MochiyaToolResult): unknown => (rec(result.selectedPlan).steps as Array<{ routeId: string }>)[0]?.routeId;

  it('同梱の既定値は complexity 1–2: low / 3: medium / 4–5: high（単調）', () => {
    assert.deepEqual(policy.modePolicy.minEffortByComplexity, { '1': 'low', '2': 'low', '3': 'medium', '4': 'high', '5': 'high' });
  });

  it('レビュアーの再現（complexity 5・同一モデル high/low・係数あり）: low ではなく high が選ばれる', async () => {
    const h = harness({ routes: routes() });
    const result = await plan(h, 'task-r11-high', withComplexity('task-r11-high', 5));
    assert.equal(result.outcome, 'selected', JSON.stringify(result));
    assert.equal(selectedRoute(result), display(HIGH));
    h.storage.close();
  });

  it('対照: 下限の表がなければ従来どおり係数で安い low が選ばれる（後方互換。下限が選別の原因であることの確認）', async () => {
    const h = harness({ routes: routes(), policy: withoutFloor });
    const result = await plan(h, 'task-r11-nofloor', withComplexity('task-r11-nofloor', 5));
    assert.equal(result.outcome, 'selected', JSON.stringify(result));
    assert.equal(selectedRoute(result), display(LOW));
    h.storage.close();
  });

  it('complexity 1 なら low も許可され、係数で安い low が選ばれる', async () => {
    const h = harness({ routes: routes() });
    const result = await plan(h, 'task-r11-c1', withComplexity('task-r11-c1', 1));
    assert.equal(result.outcome, 'selected', JSON.stringify(result));
    assert.equal(selectedRoute(result), display(LOW));
    h.storage.close();
  });

  it('R2-1 再現: 独立レビュー必須（risk high）で多数の経路があっても、組み合わせの件数上限より前に下限未満を除くので、経路の並び順によらず選ばれる', async () => {
    const efforts: Array<RouteKey['reasoningEffort']> = ['low', 'medium', 'high', 'xhigh', 'max'];
    const many: RouterRoute[] = [];
    for (let m = 0; m < 7; m += 1) for (const effort of efforts) many.push(tier4({ providerInstanceId: 'provider-a', modelId: `model-r21-${m}`, reasoningEffort: effort }));
    for (const [label, ordered] of [['ascending', many], ['descending', [...many].reverse()]] as const) {
      const h = harness({ routes: ordered });
      const taskId = `task-r21-${label}`;
      const result = await plan(h, taskId, {
        analysis: { ...analysis(taskId), complexity: { score: level5(5), rationale: 'r', confidence: 'high' }, risk: { level: 'high', floorReasons: ['sample-floor'] } },
      });
      assert.equal(result.outcome, 'selected', `${label}: ${JSON.stringify(result.decision)}`);
      const steps = rec(result.selectedPlan).steps as Array<{ routeId: string; role: string }>;
      assert.ok(steps.some((s) => s.role === 'review'), `${label}: 独立レビューの手順がある`);
      for (const s of steps) {
        const effort = s.routeId.split('::')[2] as RouteKey['reasoningEffort'];
        assert.ok(['high', 'xhigh', 'max'].includes(effort), `${label}: ${s.role} ${s.routeId} は下限 high 以上`);
      }
      h.storage.close();
    }
  });

  it('下限を下回る要求ルート（requestedRouteId）は HF-5 effort-below-floor で拒否される', async () => {
    const h = harness({ routes: routes() });
    const result = await plan(h, 'task-r11-req', withComplexity('task-r11-req', 5, { requestedRouteId: display(LOW) }));
    assert.notEqual(result.outcome, 'selected', JSON.stringify(result));
    const decision = rec(result.decision) as { exclusions?: Array<{ routeId: string; filter: string; reason: string }> };
    assert.ok(
      (decision.exclusions ?? []).some((e) => e.routeId === display(LOW) && e.filter === 'HF-5' && e.reason === 'effort-below-floor'),
      JSON.stringify(decision.exclusions),
    );
    h.storage.close();
  });
});

// ---------------------------------------------------------------------------
// mochiya doctor（3 OS モック + 空白入りパス）
// ---------------------------------------------------------------------------

function makeRepo(label: string): string {
  const dir = tempDir(`repo ${label}`);
  cpSync(join(repoRoot, 'config'), join(dir, 'config'), { recursive: true });
  for (const rel of ['skills/mochiya', '.agents/skills/mochiya', '.claude/skills/mochiya']) {
    cpSync(join(repoRoot, 'skills', 'mochiya'), join(dir, rel), { recursive: true });
  }
  return dir;
}

const fixedResolver = (path: string | null): BinaryResolver => ({ resolve: () => path });
const DOCTOR_NOW = () => new Date(T0);

function checkOf(report: DoctorReport, id: string) {
  const c = report.checks.find((x) => x.id === id);
  assert.ok(c, `check ${id} missing`);
  return c;
}

describe('mochiya doctor: Linux / Windows / macOS モック環境 + 空白入りパス', () => {
  const cases: Array<{ platform: NodeJS.Platform; resolved: string | null; expected: 'ok' | 'warn'; base?: string; leak?: string }> = [
    { platform: 'linux', resolved: '/home/someone-private/.local/bin/t3', expected: 'ok', base: 't3', leak: 'someone-private' },
    { platform: 'win32', resolved: 'C:\\Users\\someone-private\\AppData\\Local\\Programs\\t3\\t3.cmd', expected: 'ok', base: 't3.cmd', leak: 'someone-private' },
    { platform: 'darwin', resolved: null, expected: 'warn' },
  ];
  for (const c of cases) {
    it(`${c.platform}: 全チェック項目（バイナリ・設定・Skill 同期・課金・カタログ・重複プール）`, async () => {
      const repo = makeRepo(c.platform);
      const report = runDoctor({
        repoRoot: repo,
        platform: c.platform,
        binaryResolver: fixedResolver(c.resolved),
        now: DOCTOR_NOW,
        catalog: { catalogVersion: 'cat-1', models: [{ providerInstanceId: 'codex', modelId: 'model-live' }] },
        billingEvidence: [
          { routeId: 'route-sub', billing: { class: 'subscription-verified', verifiedAt: T0, evidence: ['auth-status:subscription'] } },
          { routeId: 'route-unknown', billing: { class: 'unknown', verifiedAt: null, evidence: [] } },
          { routeId: 'route-paid', billing: { class: 'paid-api', verifiedAt: T0, evidence: ['api-key-configured'], budgetCapConfigured: true } },
        ],
        quotaSnapshots: [
          { providerInstanceId: 'inst-1', poolId: 'pool-x', windows: [{ windowId: 'session', remainingPercent: 42, resetsAt: '2026-12-18T05:00:00.000Z' }] },
          { providerInstanceId: 'inst-2', poolId: 'pool-y', windows: [{ windowId: 'session', remainingPercent: 42, resetsAt: '2026-12-18T05:00:00.000Z' }] },
        ],
      });
      assert.equal(report.platform, c.platform);
      const binary = checkOf(report, 'binary');
      assert.equal(binary.status, c.expected);
      if (c.base !== undefined) assert.match(binary.summary, new RegExp(`\\(${c.base.replace('.', '\\.')}\\)`));
      assert.equal(checkOf(report, 'config').status, 'ok');
      assert.equal(checkOf(report, 'skills').status, 'ok');
      const billing = checkOf(report, 'billing');
      assert.equal(billing.status, 'warn');
      assert.ok(billing.details.some((d) => d.includes('UNKNOWN')));
      assert.ok(billing.details.some((d) => d.includes('PAID-API')));
      const catalog = checkOf(report, 'catalog');
      assert.equal(catalog.status, 'warn');
      assert.ok(catalog.details.some((d) => d.startsWith('placeholder:')), 'template placeholders are flagged');
      const dup = checkOf(report, 'duplicatePools');
      assert.equal(dup.status, 'warn');
      assert.ok(dup.details[0]?.includes('pool-x'));
      assert.equal(report.ok, true, 'warnings alone do not fail doctor');
      const text = JSON.stringify(report);
      assert.ok(!text.includes(repo), 'absolute repo path must not be printed');
      if (c.leak !== undefined) assert.ok(!text.includes(c.leak), 'home path must not be printed');

      // CLI 経由（--json / テキスト）
      const out = new Capture();
      const code = await runCli(['doctor', '--json', '--repo', repo], { stdout: out, stderr: new Capture(), platform: c.platform, binaryResolver: fixedResolver(c.resolved), now: DOCTOR_NOW });
      assert.equal(code, 0);
      assert.equal((JSON.parse(out.text) as DoctorReport).platform, c.platform);
      const textOut = new Capture();
      assert.equal(await runCli(['doctor', '--repo', repo], { stdout: textOut, platform: c.platform, binaryResolver: fixedResolver(c.resolved), now: DOCTOR_NOW }), 0);
      assert.match(textOut.text, /\[(OK {2}|WARN)\] binary/);
      if (c.leak !== undefined) assert.ok(!textOut.text.includes(c.leak));
    });
  }

  it('Skill 同期ドリフト・シンボリックリンク・不正な設定を fail として検知し、CLI は非 0 で終了する', async () => {
    const repo = makeRepo('drift');
    writeFileSync(join(repo, '.claude', 'skills', 'mochiya', 'SKILL.md'), 'tampered\n');
    const drift = runDoctor({ repoRoot: repo, binaryResolver: fixedResolver(null), now: DOCTOR_NOW });
    const skills = checkOf(drift, 'skills');
    assert.equal(skills.status, 'fail');
    assert.ok(skills.details.some((d) => d.startsWith('.claude/skills/mochiya: drift') && d.includes('SKILL.md')));
    assert.equal(drift.ok, false);

    const linked = makeRepo('symlink');
    rmSync(join(linked, '.agents', 'skills', 'mochiya'), { recursive: true });
    symlinkSync(join(linked, 'skills', 'mochiya'), join(linked, '.agents', 'skills', 'mochiya'));
    assert.equal(checkOf(runDoctor({ repoRoot: linked, binaryResolver: fixedResolver(null) }), 'skills').status, 'fail');

    const bad = makeRepo('bad config');
    writeFileSync(join(bad, 'config', 'policies.yaml'), 'policyVersion: 1\nallowNestedDelegation: true\n');
    const badReport = runDoctor({ repoRoot: bad, binaryResolver: fixedResolver(null) });
    const config = checkOf(badReport, 'config');
    assert.equal(config.status, 'fail');
    assert.ok(config.details.some((d) => d.startsWith('policies: invalid (config/policies.yaml)')));
    const err = new Capture();
    assert.equal(await runCli(['doctor', '--repo', bad], { stdout: new Capture(), stderr: err, binaryResolver: fixedResolver(null) }), 1);
  });

  it('AO-022: models の suitabilityPriors に未知の種別キーがあると config チェックが fail し、パスだけ報告する（利用者のキー名は <key> に置き換える。AO-014 R2-3）', async () => {
    const repo = makeRepo('unknown kind');
    const modelsPath = join(repo, 'config', 'models.example.yaml');
    writeFileSync(modelsPath, readFileSync(modelsPath, 'utf8').replace('suitabilityPriors: { ui: 65 }', 'suitabilityPriors: { docs: 65 }'));
    const report = runDoctor({ repoRoot: repo, binaryResolver: fixedResolver(null), now: DOCTOR_NOW });
    const config = checkOf(report, 'config');
    assert.equal(config.status, 'fail');
    assert.ok(config.details.some((d) => d.startsWith('models: invalid (config/models.example.yaml)') && d.includes('profiles.3.suitabilityPriors.<key>:custom')), JSON.stringify(config.details));
    assert.ok(!JSON.stringify(config).includes('suitabilityPriors.docs'), 'config チェックは利用者のキー名を出さない（configVersion の既知の改名 docs→documentation は固定の規則名）');
    assert.equal(report.ok, false);
    assert.equal(await runCli(['doctor', '--repo', repo], { stdout: new Capture(), stderr: new Capture(), binaryResolver: fixedResolver(null) }), 1);
  });

  it('既定の PATH 解決器は空白入りディレクトリの実行ファイルを見つける（OS 共通）', () => {
    const bin = tempDir('bin dir');
    const isWin = process.platform === 'win32';
    const exeName = isWin ? 't3.cmd' : 't3';
    const exe = join(bin, exeName);
    writeFileSync(exe, isWin ? '@echo off\r\n' : '#!/bin/sh\n');
    if (!isWin) chmodSync(exe, 0o755);
    const missingDir = isWin ? 'C:\\__mochiya_nonexistent__' : '/nonexistent';
    const resolver = createPathBinaryResolver(process.platform);
    assert.equal(resolver.resolve('t3', { PATH: `${missingDir}${delimiter}${bin}` }), exe);
    assert.equal(resolver.resolve('t3', { PATH: missingDir }), null);
    if (!isWin) {
      writeFileSync(join(bin, 'noexec'), 'x');
      chmodSync(join(bin, 'noexec'), 0o644);
      assert.equal(resolver.resolve('noexec', { PATH: bin }), null);
    }
  });
});

// ---------------------------------------------------------------------------
// mochiya plan --dry-run / mochiya run / mochiya mcp
// ---------------------------------------------------------------------------

class Capture implements CliWriter {
  text = '';
  write(chunk: string): boolean {
    this.text += chunk;
    return true;
  }
}

function runtimeFor(h: Harness): () => CliRuntime {
  return () => ({ service: h.service, close: () => {} });
}

function writeInput(name: string, value: unknown): { dir: string; file: string } {
  const dir = tempDir('cli input');
  const file = join(dir, name);
  writeFileSync(file, JSON.stringify(value));
  return { dir, file };
}

describe('mochiya plan --dry-run / run / mcp', () => {
  it('plan --dry-run は外部起動 0 回で DecisionRecord と強制範囲外通知を出力する', async () => {
    const h = harness();
    const { file } = writeInput('plan input.json', planArgs('task-cli-dry'));
    const out = new Capture();
    const code = await runCli(['plan', '--dry-run', '--json', '--input', file], { stdout: out, stderr: new Capture(), createRuntime: runtimeFor(h) });
    assert.equal(code, 0, out.text);
    const json = JSON.parse(out.text) as { status: string; launches: number; result: MochiyaToolResult };
    assert.equal(json.status, 'planned');
    assert.equal(json.launches, 0);
    assert.equal(json.result.dryRun, true);
    assert.equal(json.result.enforcementNotice, ENFORCEMENT_NOTICE);
    assert.equal(rec(json.result.decision).decisionId !== undefined, true);
    assert.equal(h.runner.launches.length, 0);
    // R1-8: dry-run は SQLite（runs / tasks / decisions）を変更せず、後続の正式計画を妨げない
    assert.equal(h.storage.runs.get(str(json.result.runId)), null, 'dry-run does not mutate runs table');
    assert.equal(h.storage.tasks.get('task-cli-dry'), null, 'dry-run does not mutate tasks table');
    assert.equal(h.storage.decisions.listByRun(str(json.result.runId)).length, 0, 'dry-run does not mutate decisions table');
    h.storage.close();
  });

  it('既定構成（ライブカタログなし）の plan --dry-run は全ルートを catalog-missing で除外して paused（何も起動しない）', async () => {
    const { file, dir } = writeInput('plan input.json', planArgs('task-cli-offline'));
    const out = new Capture();
    const code = await runCli(['plan', '--dry-run', '--input', file, '--repo', repoRoot, '--db', join(dir, 'cli state.sqlite')], { stdout: out, stderr: new Capture() });
    assert.equal(code, 0, out.text);
    assert.match(out.text, /plan \(dry-run\): paused/);
    assert.match(out.text, /launches: 0/);
    assert.match(out.text, /HF-1:catalog-missing/);
    assert.ok(out.text.includes('プログラム強制の範囲外'));
  });

  it('run は管理経路（plan_task → dispatch_task）で起動し、承認待ち・不一致停止を構造化出力する', async () => {
    const h = harness();
    const ok = writeInput('run input.yaml', { plan: planArgs('task-cli-run'), packet: packet('task-cli-run'), idempotencyKey: 'cli-run-1' });
    const out = new Capture();
    assert.equal(await runCli(['run', '--json', '--input', ok.file], { stdout: out, createRuntime: runtimeFor(h) }), 0, out.text);
    const launched = JSON.parse(out.text) as { status: string; dispatch: MochiyaToolResult; enforcementNotice: string };
    assert.equal(launched.status, 'launched');
    assert.equal(launched.dispatch.launched, true);
    assert.equal(launched.enforcementNotice, ENFORCEMENT_NOTICE);
    assert.equal(h.runner.launches.length, 1);

    const approval = writeInput('run approval.json', { plan: planArgs('task-cli-approval', { requestedRouteId: 'provider-z::model-z::high' }), packet: packet('task-cli-approval') });
    const out2 = new Capture();
    assert.equal(await runCli(['run', '--json', '--input', approval.file], { stdout: out2, createRuntime: runtimeFor(h) }), 3);
    const pending = JSON.parse(out2.text) as { status: string; dispatch: unknown };
    assert.equal(pending.status, 'approval-required');
    assert.equal(pending.dispatch, null);
    assert.equal(h.runner.launches.length, 1, 'approval wait must not launch');
    h.storage.close();

    const hm = harness({ runner: new MockRunner('mismatch') });
    const mm = writeInput('run mismatch.json', { plan: planArgs('task-cli-mm'), packet: packet('task-cli-mm') });
    const out3 = new Capture();
    assert.equal(await runCli(['run', '--json', '--input', mm.file], { stdout: out3, createRuntime: runtimeFor(hm) }), 3);
    assert.equal((JSON.parse(out3.text) as { status: string }).status, 'halted-route-mismatch');
    hm.storage.close();
  });

  it('未知フラグ・引数不足は非 0 終了と使い方、--help は 0', async () => {
    const usage = async (argv: string[]): Promise<{ code: number; err: string }> => {
      const err = new Capture();
      const code = await runCli(argv, { stdout: new Capture(), stderr: err });
      return { code, err: err.text };
    };
    for (const argv of [[], ['frobnicate'], ['doctor', '--bogus'], ['plan', '--input', 'x.json'], ['plan', '--dry-run'], ['run', '--input'], ['mcp', 'extra']]) {
      const r = await usage(argv);
      assert.equal(r.code, 2, `argv=${argv.join(' ')}`);
      assert.match(r.err, /usage:/);
    }
    const help = new Capture();
    assert.equal(await runCli(['--help'], { stdout: help }), 0);
    assert.match(help.text, /mochiya plan --dry-run/);
  });

  it('mcp サブコマンドは注入した stdio で MCP サーバーを起動し、入力終端で 0 終了する', async () => {
    const h = harness();
    const client = new McpClient('ndjson');
    const finished = runCli(['mcp'], { stderr: new Capture(), createRuntime: runtimeFor(h), mcpInput: client.input, mcpOutput: client.output });
    const init = await client.request('initialize', {});
    assert.equal(rec(init.result?.serverInfo).name, 'mochiya');
    const list = await client.request('tools/list');
    assert.equal((list.result?.tools as unknown[]).length, 10);
    client.input.end();
    assert.equal(await finished, 0);
    h.storage.close();
  });
});

// ---------------------------------------------------------------------------
// Wave 1A ↔ Wave 1B フルスタック結合 E2E + 親精査補強テスト
// ---------------------------------------------------------------------------

describe('Wave 1A ↔ Wave 1B フルスタック結合 E2E（Stdio MCP ↔ Service ↔ T3AgentRunner/T3ThreadAdapter ↔ SQLite）', () => {
  const LIVE_CATALOG: LiveCatalog = {
    providers: [
      {
        providerInstanceId: 'provider-a',
        enabled: true,
        authStatus: 'authenticated',
        options: [{ id: 'effort', type: 'enum', values: ['low', 'medium', 'high'] }],
        models: [{ id: 'model-a' }, { id: 'model-b' }],
      },
    ],
  };

  function makeT3Stack(opts: { mismatchModel?: string; timeoutStart?: boolean; threadStateOnLookup?: string } = {}) {
    const dir = tempDir('e2e fullstack');
    const dbPath = join(dir, 'e2e stack.sqlite');
    const storage = new SqliteStorage({ dbPath });
    const now = new Date(T0);
    const clock = () => now;
    const threads = new Map<
      string,
      { threadId: string; title: string | null; status: string; providerInstanceId: string; model: string; effort: string }
    >();
    const cliCalls: string[][] = [];
    let seq = 0;

    const procRunner: ProcessRunner = {
      async run(_cmd, args): Promise<ProcessRunResult> {
        cliCalls.push([...args]);
        const sub = args[1];
        if (sub === 'start') {
          seq += 1;
          const threadId = `mcp:e2e-${seq}`;
          const titleIdx = args.indexOf('--title');
          const title = titleIdx >= 0 ? (args[titleIdx + 1] ?? null) : null;
          const modelIdx = args.indexOf('--model');
          const reqModel = modelIdx >= 0 ? (args[modelIdx + 1] ?? 'model-a') : 'model-a';
          const model = opts.mismatchModel ?? reqModel;
          threads.set(threadId, {
            threadId,
            title,
            status: opts.threadStateOnLookup ?? 'running',
            providerInstanceId: 'provider-a',
            model,
            effort: 'high',
          });
          if (opts.timeoutStart === true) {
            return { exitCode: null, signal: 'SIGKILL', stdout: '', stderr: 'timed out', timedOut: true, truncated: false, durationMs: 50 };
          }
          return {
            exitCode: 0,
            signal: null,
            stdout: JSON.stringify({ threadId, runId: `run-ext-${seq}`, status: 'started', reply: null, error: null }),
            stderr: '',
            timedOut: false,
            truncated: false,
            durationMs: 5,
          };
        }
        if (sub === 'show') {
          const id = args.at(-1) ?? '';
          const t = threads.get(id);
          return {
            exitCode: t ? 0 : 1,
            signal: null,
            stdout: t
              ? JSON.stringify({
                  thread: {
                    threadId: t.threadId,
                    title: t.title,
                    status: t.status,
                    activeRunId: t.status === 'running' ? 'run-live' : null,
                    providerInstanceId: t.providerInstanceId,
                    model: t.model,
                    runtimeMode: 'workspace-write',
                    pendingRequestCount: 0,
                  },
                })
              : '',
            stderr: t ? '' : 'not found',
            timedOut: false,
            truncated: false,
            durationMs: 2,
          };
        }
        if (sub === 'configure') {
          const id = args.at(-1) ?? '';
          const t = threads.get(id);
          return {
            exitCode: t ? 0 : 1,
            signal: null,
            stdout: t ? JSON.stringify({ instanceId: t.providerInstanceId, model: t.model, options: [{ id: 'effort', value: t.effort }] }) : '',
            stderr: '',
            timedOut: false,
            truncated: false,
            durationMs: 2,
          };
        }
        if (sub === 'list') {
          return {
            exitCode: 0,
            signal: null,
            stdout: JSON.stringify([...threads.values()].map((t) => ({ threadId: t.threadId, title: t.title }))),
            stderr: '',
            timedOut: false,
            truncated: false,
            durationMs: 2,
          };
        }
        return { exitCode: 1, signal: null, stdout: '', stderr: 'unsupported', timedOut: false, truncated: false, durationMs: 1 };
      },
    };

    const resolver = new PlatformBinaryResolver({
      deps: {
        platform: 'linux',
        env: { MOCHIYA_T3_BIN: '/opt/t3/t3' },
        home: '/home/synthetic',
        isWsl: false,
        exists: (p) => p === '/opt/t3/t3',
        isExecutable: (p) => p === '/opt/t3/t3',
        readdir: () => [],
      },
    });
    const billing = { class: 'subscription-verified' as const, verifiedAt: T0, evidence: ['auth-status:subscription'] };
    const adapter = new T3ThreadAdapter({
      runner: procRunner,
      resolver,
      catalogSource: () => LIVE_CATALOG,
      policy: { allowPaidApi: policy.allowPaidApi, quota: { maxAgeSeconds: policy.quota.maxAgeSeconds } },
      now: clock,
    });
    const t3Runner = new T3AgentRunner({
      adapter,
      project: 'proj-e2e',
      billingProvider: () => billing,
      now: clock,
    });
    const routeEntry: RouterRoute = {
      ...ROUTE_A,
      routeId: display(ROUTE_A),
      providerOptions: { effort: 'high' },
      usagePool: { accountPoolId: POOL, modelScopedPoolIds: [] },
      billing,
      allowedInvocations: ['interactive'],
      profile: { tier: 3, capabilities: ['coding'], suitabilityPriors: { feature: 85 }, providerInstanceId: 'provider-a' },
      catalogVersion: 'cat-e2e',
      availability: { inLiveCatalog: true, providerEnabled: true, authenticated: true, optionValuesSupported: true },
      runtimeModes: ['workspace-write'],
    };
    const service = new MochiyaOrchestratorService({
      storage,
      policy,
      models: MODELS,
      catalog: { getCatalog: () => ({ catalogVersion: 'cat-e2e', routes: [routeEntry], runtimeModes: ['workspace-write'] }) },
      runner: t3Runner,
      now: clock,
    });
    service.quotaManager.registerPools([{ poolId: POOL, requiredWindowIds: ['session', 'weekly_all'] }]);
    service.quotaManager.ingestSnapshot({
      snapshotId: 'snap-e2e-1',
      poolId: POOL,
      planEpoch: 0,
      observedPlanIdentity: 'plan-sub',
      observedAt: T0,
      source: 'synthetic-source',
      completeness: 'full',
      schemaStatus: 'ok',
      windows: [
        { poolId: POOL, windowId: 'session', kind: 'session', scope: 'account', remainingPercent: 80, resetsAt: '2026-12-18T05:00:00.000Z', observedAt: T0, source: 'synthetic-source', confidence: 'verified', required: true, planEpoch: 0 },
        { poolId: POOL, windowId: 'weekly_all', kind: 'weekly', scope: 'account', remainingPercent: 85, resetsAt: '2026-12-25T00:00:00.000Z', observedAt: T0, source: 'synthetic-source', confidence: 'verified', required: true, planEpoch: 0 },
      ],
      errors: [],
    });
    return { storage, service, cliCalls, threads };
  }

  it('正常系 E2E: stdio MCP 経由で plan_task → dispatch_task（T3AgentRunner ハッシュタグ起動）→ report_result（精算・スロット返却）まで貫通する', async () => {
    const { storage, service, cliCalls } = makeT3Stack();
    const client = new McpClient('content-length');
    const server = new MochiyaStdioMcpServer({ service, input: client.input, output: client.output, log: null });
    const done = server.start();

    await client.request('initialize', {});
    const callTool = async (name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> => {
      const resp = await client.request('tools/call', { name, arguments: args });
      return rec(resp.result?.structuredContent);
    };
    const planned = await callTool('plan_task', planArgs('task-e2e-ok'));
    assert.equal(planned.ok, true);
    assert.equal(planned.outcome, 'selected');

    const dispatched = await callTool('dispatch_task', {
      runId: planned.runId,
      taskId: 'task-e2e-ok',
      planId: planned.planId,
      idempotencyKey: 'e2e-raw-key-1',
      packet: packet('task-e2e-ok'),
    });
    assert.equal(dispatched.ok, true);
    assert.equal(dispatched.launched, true);
    assert.equal(dispatched.routeCheck, 'match');
    const startCall = cliCalls.find((c) => c[1] === 'start');
    assert.ok(startCall);
    const titleArg = startCall[startCall.indexOf('--title') + 1] ?? '';
    assert.match(titleArg, /^\[mochiya:idk_[0-9a-f]{32}\]$/);
    assert.equal(titleArg.includes('e2e-raw-key-1'), false);
    assert.equal(service.quotaManager.activeSlotCount(), 1);

    const attempt = rec(dispatched.attempt);
    const reported = await callTool('report_result', {
      runId: planned.runId,
      taskId: 'task-e2e-ok',
      attemptId: attempt.attemptId,
      outcome: 'completed',
      externalTerminationConfirmed: true,
      evidence: { checks: [{ name: 'unit', result: 'pass' }], reviewed: true },
    });
    assert.equal(reported.ok, true);
    assert.equal(reported.reservationStatus, 'settled');
    assert.equal(service.quotaManager.activeSlotCount(), 0);

    client.input.end();
    await done;
    storage.close();
  });

  it('不一致停止 E2E: T3 show が別モデルを返すと DecisionRecord.executed に不一致を記録し後続の追加委譲を即時拒否する', async () => {
    const { storage, service } = makeT3Stack({ mismatchModel: 'model-b' });
    const planned = await service.planTask(planArgs('task-e2e-mm'));
    assert.equal(planned.outcome, 'selected');

    const first = await service.dispatchTask({
      runId: planned.runId,
      taskId: 'task-e2e-mm',
      planId: planned.planId,
      idempotencyKey: 'e2e-mm-1',
      packet: packet('task-e2e-mm'),
    });
    assert.equal(first.ok, false);
    assert.equal(first.halted, true);
    assert.equal(first.reason, 'ROUTE_MISMATCH_HALTED');
    assert.deepEqual(rec(first.decision).executed, { routeId: 'provider-a::model-b::high', observedVia: 'runner-launch:mismatch' });

    const second = await service.dispatchTask({
      runId: planned.runId,
      taskId: 'task-e2e-mm',
      planId: planned.planId,
      idempotencyKey: 'e2e-mm-2',
      packet: packet('task-e2e-mm'),
    });
    assert.equal(second.ok, false);
    assert.equal(second.reason, 'RUN_HALTED_ROUTE_MISMATCH');
    storage.close();
  });

  it('応答喪失・再起動照合 E2E: t3 start タイムアウトで UNKNOWN_OUTCOME・スロット保持となり、recoverOnRestart が T3AgentRunner.lookup で二重起動せず照合する', async () => {
    const { storage, service, cliCalls } = makeT3Stack({ timeoutStart: true, threadStateOnLookup: 'completed' });
    const planned = await service.planTask(planArgs('task-e2e-lost'));
    const lost = await service.dispatchTask({
      runId: planned.runId,
      taskId: 'task-e2e-lost',
      planId: planned.planId,
      idempotencyKey: 'e2e-lost-1',
      packet: packet('task-e2e-lost'),
    });
    assert.equal(lost.ok, false);
    assert.equal(lost.reason, 'LAUNCH_OUTCOME_UNKNOWN');
    assert.equal(service.quotaManager.activeSlotCount(), 1);

    const startCountBefore = cliCalls.filter((c) => c[1] === 'start').length;
    const recovery = await service.recoverOnRestart();
    assert.equal(recovery.relaunched, 0);
    assert.equal(recovery.inspected, 1);
    assert.equal(cliCalls.filter((c) => c[1] === 'start').length, startCountBefore, 'recovery must never relaunch');
    assert.equal(service.quotaManager.activeSlotCount(), 0, 'reconciled completed attempt settles reservation and releases slot');
    storage.close();
  });

  it('親精査補強: 重複 Content-Length ヘッダー拒否・不正 observedRoute フェイルクローズ・doctor の MOCHIYA_T3_BIN fail-closed', async () => {
    // 1) 重複 Content-Length ヘッダーを拒否
    const h = harness();
    const input = new PassThrough();
    const output = new PassThrough();
    let rawOut = '';
    output.on('data', (c: Buffer) => (rawOut += c.toString('utf8')));
    const server = new MochiyaStdioMcpServer({ service: h.service, input, output, log: null });
    const done = server.start();
    const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' });
    input.write(`Content-Length: ${Buffer.byteLength(body)}\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
    input.end();
    await done;
    assert.match(rawOut, /duplicate content-length/);

    // 2) 非標準の observedRoute（ultrathink 等）は unobserved へ落とさず不一致停止する
    const malformedRunner: AgentRunner = {
      async launch() {
        return {
          externalRunId: 'ext-malformed',
          observedRoute: { providerInstanceId: 'provider-a', modelId: 'model-a', reasoningEffort: 'ultrathink' as unknown as RouteKey['reasoningEffort'] },
          startedAt: T0,
        };
      },
      async lookup() {
        return { found: false, externalRunId: null, state: 'unknown', observedRoute: null };
      },
      async cancel() {},
    };
    const hmStorage = new SqliteStorage({ dbPath: ':memory:' });
    const hmService = new MochiyaOrchestratorService({
      storage: hmStorage,
      policy,
      models: MODELS,
      runner: malformedRunner,
      catalog: catalogOf([routerRoute(ROUTE_A)]),
      now: () => new Date(T0),
    });
    hmService.quotaManager.ingestSnapshot(snapshot());
    const planned = await hmService.planTask(planArgs('task-malformed-obs'));
    const res = await hmService.dispatchTask({
      runId: planned.runId,
      taskId: 'task-malformed-obs',
      planId: planned.planId,
      idempotencyKey: 'malformed-obs-1',
      packet: packet('task-malformed-obs'),
    });
    assert.equal(res.ok, false);
    assert.equal(res.halted, true);
    assert.equal(res.reason, 'ROUTE_MISMATCH_HALTED');
    hmStorage.close();
    h.storage.close();

    // 3) doctor の既定バイナリ解決は MOCHIYA_T3_BIN の fail-closed に従う
    const report = runDoctor({
      repoRoot,
      platform: 'linux',
      env: { MOCHIYA_T3_BIN: '/nonexistent/mochiya/t3', PATH: '/usr/bin:/bin' },
    });
    const binCheck = report.checks.find((c) => c.id === 'binary');
    assert.equal(binCheck?.status, 'warn');
  });
});

describe('Round 1 独立レビュー回帰（R1-1〜R1-11 結合テスト）', () => {
  it('R1-1: 要求された runtimeMode が計画から起動ポートへ伝播し、CLI 不可は起動前拒否（予約解放）・起動後の権限昇格も即停止する', async () => {
    // 1) CLI 経路（T3AgentRunner）は runtimeMode 指定時に起動前確定拒否し、予約・スロットを解放する
    const dir = tempDir('r1-1-cli');
    const storage = new SqliteStorage({ dbPath: join(dir, 'r11.sqlite') });
    let spawned = 0;
    const procRunner: ProcessRunner = {
      async run() {
        spawned += 1;
        return { exitCode: 0, signal: null, stdout: '{}', stderr: '', timedOut: false, truncated: false, durationMs: 1 };
      },
    };
    const liveCatalog: LiveCatalog = {
      providers: [
        {
          providerInstanceId: 'provider-a',
          enabled: true,
          authStatus: 'authenticated',
          options: [{ id: 'effort', type: 'enum', values: ['low', 'medium', 'high'] }],
          models: [{ id: 'model-a' }],
        },
      ],
    };
    const adapter = new T3ThreadAdapter({
      runner: procRunner,
      resolver: { resolve: () => '/opt/t3' },
      catalogSource: () => liveCatalog,
      policy: { allowPaidApi: false, quota: { maxAgeSeconds: 300 } },
      now: () => new Date(T0),
    });
    const runner = new T3AgentRunner({
      adapter,
      project: 'proj',
      billingProvider: () => ({ class: 'subscription-verified', verifiedAt: T0, evidence: ['auth-status:subscription'] }),
      now: () => new Date(T0),
    });
    const routeW = { ...routerRoute(ROUTE_A), runtimeModes: ['workspace-write'] };
    const service = new MochiyaOrchestratorService({
      storage,
      policy,
      models: MODELS,
      runner,
      catalog: { getCatalog: () => ({ catalogVersion: 'cat-1', routes: [routeW], runtimeModes: ['workspace-write'] }) },
      now: () => new Date(T0),
    });
    service.quotaManager.ingestSnapshot(snapshot());
    const planned = await service.planTask(planArgs('task-r11-cli', { task: { runtimeMode: 'workspace-write' } }));
    assert.equal(planned.outcome, 'selected');
    const disp = await service.dispatchTask({
      runId: planned.runId,
      taskId: 'task-r11-cli',
      planId: planned.planId,
      idempotencyKey: 'r11-cli-1',
      packet: packet('task-r11-cli'),
    });
    assert.equal(disp.ok, false);
    assert.equal(disp.reason, 'PRE_LAUNCH_REJECTED');
    assert.equal(spawned, 0, 'CLI must not be spawned when runtimeMode is unsupported');
    assert.equal(service.quotaManager.activeSlotCount(), 0, 'pre-launch rejection releases slot');
    storage.close();

    // 2) 承認済み外部経路等で起動後の observedRuntimeMode が権限昇格（workspace-write 要求 → full-access 観測）したら Run を停止する
    const escRunner: AgentRunner = {
      async launch(req) {
        assert.equal(req.runtimeMode, 'workspace-write');
        return { externalRunId: 'ext-esc', observedRoute: req.route, routeCheck: 'matched', observedRuntimeMode: 'full-access', startedAt: T0 };
      },
      async lookup() {
        return { found: false, externalRunId: null, state: 'unknown', observedRoute: null };
      },
      async cancel() {},
    };
    const escStorage = new SqliteStorage({ dbPath: ':memory:' });
    const escService = new MochiyaOrchestratorService({
      storage: escStorage,
      policy,
      models: MODELS,
      runner: escRunner,
      catalog: { getCatalog: () => ({ catalogVersion: 'cat-1', routes: [routeW], runtimeModes: ['workspace-write'] }) },
      now: () => new Date(T0),
    });
    escService.quotaManager.ingestSnapshot(snapshot());
    const p2 = await escService.planTask(planArgs('task-r11-esc', { task: { runtimeMode: 'workspace-write' } }));
    const d2 = await escService.dispatchTask({
      runId: p2.runId,
      taskId: 'task-r11-esc',
      planId: p2.planId,
      idempotencyKey: 'r11-esc-1',
      packet: packet('task-r11-esc'),
    });
    assert.equal(d2.ok, false);
    assert.equal(d2.halted, true);
    assert.equal(d2.reason, 'ROUTE_MISMATCH_HALTED');
    escStorage.close();
  });

  it('R1-3: T3 show が別モデル + 非標準 effort（ultrathink）を返しても unobserved に落とさず Run を停止する', async () => {
    const dir = tempDir('r1-3');
    const storage = new SqliteStorage({ dbPath: join(dir, 'r13.sqlite') });
    const procRunner: ProcessRunner = {
      async run(_cmd, args) {
        if (args[1] === 'start') {
          return { exitCode: 0, signal: null, stdout: JSON.stringify({ threadId: 'mcp:r13', runId: 'r1', status: 'started' }), stderr: '', timedOut: false, truncated: false, durationMs: 1 };
        }
        if (args[1] === 'show') {
          return {
            exitCode: 0,
            signal: null,
            stdout: JSON.stringify({
              thread: { threadId: 'mcp:r13', status: 'running', activeRunId: 'r1', providerInstanceId: 'provider-a', model: 'model-b', runtimeMode: 'workspace-write', pendingRequestCount: 0 },
            }),
            stderr: '',
            timedOut: false,
            truncated: false,
            durationMs: 1,
          };
        }
        return {
          exitCode: 0,
          signal: null,
          stdout: JSON.stringify({ instanceId: 'provider-a', model: 'model-b', options: [{ id: 'effort', value: 'ultrathink' }] }),
          stderr: '',
          timedOut: false,
          truncated: false,
          durationMs: 1,
        };
      },
    };
    const liveCatalog: LiveCatalog = {
      providers: [
        {
          providerInstanceId: 'provider-a',
          enabled: true,
          authStatus: 'authenticated',
          options: [{ id: 'effort', type: 'enum', values: ['low', 'medium', 'high'] }],
          models: [{ id: 'model-a' }, { id: 'model-b' }],
        },
      ],
    };
    const adapter = new T3ThreadAdapter({
      runner: procRunner,
      resolver: { resolve: () => '/opt/t3' },
      catalogSource: () => liveCatalog,
      policy: { allowPaidApi: false, quota: { maxAgeSeconds: 300 } },
      now: () => new Date(T0),
    });
    const runner = new T3AgentRunner({
      adapter,
      project: 'proj',
      billingProvider: () => ({ class: 'subscription-verified', verifiedAt: T0, evidence: ['auth-status:subscription'] }),
      now: () => new Date(T0),
    });
    const service = new MochiyaOrchestratorService({
      storage,
      policy,
      models: MODELS,
      runner,
      catalog: catalogOf([routerRoute(ROUTE_A), routerRoute(ROUTE_B)]),
      now: () => new Date(T0),
    });
    service.quotaManager.ingestSnapshot(snapshot());
    const planned = await service.planTask(planArgs('task-r13'));
    const res = await service.dispatchTask({
      runId: planned.runId,
      taskId: 'task-r13',
      planId: planned.planId,
      idempotencyKey: 'r13-1',
      packet: packet('task-r13'),
    });
    assert.equal(res.ok, false);
    assert.equal(res.halted, true);
    assert.equal(res.routeCheck, 'mismatch');
    assert.equal(res.reason, 'ROUTE_MISMATCH_HALTED');
    storage.close();
  });

  it('R1-5: 応答喪失後の recoverOnRestart で lookup が別ルートを観測したら Run を停止し後続委譲を拒否する', async () => {
    const runner = new MockRunner('throw');
    const h = harness({ runner });
    const planned = await h.service.planTask(planArgs('task-r15'));
    const lost = await h.service.dispatchTask({
      runId: planned.runId,
      taskId: 'task-r15',
      planId: planned.planId,
      idempotencyKey: 'r15-key',
      packet: packet('task-r15'),
    });
    assert.equal(lost.reason, 'LAUNCH_OUTCOME_UNKNOWN');
    const keyHash = str(rec(lost.intent).idempotencyKeyHash);
    runner.lookupResults.set(keyHash, { found: true, externalRunId: 'ext-wrong', state: 'running', observedRoute: ROUTE_B });

    const recov = await h.service.recoverOnRestart();
    assert.deepEqual(recov.haltedRuns, [str(planned.runId)]);
    const status = h.service.getRunStatus({ runId: planned.runId });
    assert.equal(status.halted, true);
    assert.equal(rec(status.run).status, 'PAUSED');
    // 後続の plan_task / dispatch_task は即座に RUN_HALTED_ROUTE_MISMATCH で拒否
    const blocked = await h.service.planTask(planArgs('task-r15-next', { runId: planned.runId }));
    assert.equal(blocked.ok, false);
    assert.equal(blocked.reason, 'RUN_HALTED_ROUTE_MISMATCH');
    h.storage.close();
  });

  it('R1-6: 応答喪失後に lookup が起動済みを確認した cancelRun は予約を released ではなく settled にして控除を維持する', async () => {
    const runner = new MockRunner('throw');
    const h = harness({ runner });
    const planned = await h.service.planTask(planArgs('task-r16'));
    const lost = await h.service.dispatchTask({
      runId: planned.runId,
      taskId: 'task-r16',
      planId: planned.planId,
      idempotencyKey: 'r16-key',
      packet: packet('task-r16'),
    });
    assert.equal(lost.reason, 'LAUNCH_OUTCOME_UNKNOWN');
    const keyHash = str(rec(lost.intent).idempotencyKeyHash);
    runner.lookupResults.set(keyHash, { found: true, externalRunId: 'ext-live', state: 'running', observedRoute: ROUTE_A });

    const cancelled = await h.service.cancelRun({ runId: planned.runId, reason: 'user-stop' });
    assert.equal(cancelled.ok, true);
    assert.deepEqual(runner.cancels, ['ext-live']);
    const st = h.service.getRunStatus({ runId: planned.runId });
    const reservations = st.reservations as Array<{ status: string }>;
    assert.equal(reservations[0]?.status, 'settled', 'launched run must be settled (not released) on cancel');
    assert.equal(h.service.quotaManager.activeSlotCount(), 0);
    h.storage.close();
  });

  it('R1-7: 不正/重複 Content-Length フレーム（負値併記・改行付き重複）の本文は 0 回しか実行されない', async () => {
    // 再現 A: 負値 Content-Length + 正常 Content-Length
    const hA = harness();
    const inA = new PassThrough();
    const outA = new PassThrough();
    let rawA = '';
    outA.on('data', (c: Buffer) => (rawA += c.toString('utf8')));
    const srvA = new MochiyaStdioMcpServer({ service: hA.service, input: inA, output: outA, log: null });
    const doneA = srvA.start();
    const bodyA = JSON.stringify({ jsonrpc: '2.0', id: 22, method: 'ping' });
    inA.write(`Content-Length: -5\r\nContent-Length: ${Buffer.byteLength(bodyA)}\r\n\r\n${bodyA}`);
    inA.end();
    await doneA;
    assert.match(rawA, /duplicate content-length|invalid content-length/);
    assert.ok(!rawA.includes('"id":22'), 'malformed Content-Length body must NEVER execute');
    hA.storage.close();

    // 再現 B: 重複 Content-Length + 本文末尾改行（NDJSON 再解釈を許さない）
    const hB = harness();
    const inB = new PassThrough();
    const outB = new PassThrough();
    let rawB = '';
    outB.on('data', (c: Buffer) => (rawB += c.toString('utf8')));
    const srvB = new MochiyaStdioMcpServer({ service: hB.service, input: inB, output: outB, log: null });
    const doneB = srvB.start();
    const bodyB = JSON.stringify({ jsonrpc: '2.0', id: 23, method: 'ping' });
    inB.write(`Content-Length: ${Buffer.byteLength(bodyB)}\r\nContent-Length: ${Buffer.byteLength(bodyB)}\r\n\r\n${bodyB}\n`);
    inB.end();
    await doneB;
    assert.match(rawB, /duplicate content-length/);
    assert.ok(!rawB.includes('"id":23'), 'duplicate Content-Length body must NEVER be re-parsed as NDJSON');
    hB.storage.close();

    // 正常系補強: Content-Type が Content-Length より前に来ても正しく受理する
    const hC = harness();
    const inC = new PassThrough();
    const outC = new PassThrough();
    let rawC = '';
    outC.on('data', (c: Buffer) => (rawC += c.toString('utf8')));
    const srvC = new MochiyaStdioMcpServer({ service: hC.service, input: inC, output: outC, log: null });
    const doneC = srvC.start();
    const bodyC = JSON.stringify({ jsonrpc: '2.0', id: 24, method: 'ping' });
    inC.write(`Content-Type: application/vscode-jsonrpc; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(bodyC)}\r\n\r\n${bodyC}`);
    inC.end();
    await doneC;
    assert.ok(rawC.includes('"id":24'));
    hC.storage.close();
  });

  it('R1-8: dryRun: true の後で同じ taskId の正式 plan_task を実行しても TASK_RUN_MISMATCH にならない', async () => {
    const h = harness();
    const dry = await h.service.planTask(planArgs('task-r18', { dryRun: true }));
    assert.equal(dry.ok, true);
    assert.equal(dry.dryRun, true);
    const formal = await h.service.planTask(planArgs('task-r18'));
    assert.equal(formal.ok, true);
    assert.equal(formal.outcome, 'selected');
    h.storage.close();
  });

  it('R1-9: 同一冪等キーでも runId / taskId / planId / packet が異なる要求は IDEMPOTENCY_KEY_CONFLICT で拒否する', async () => {
    const h = harness();
    const p1 = await h.service.planTask(planArgs('task-r19-a'));
    const p2 = await h.service.planTask(planArgs('task-r19-b'));
    const first = await h.service.dispatchTask({
      runId: p1.runId,
      taskId: 'task-r19-a',
      planId: p1.planId,
      idempotencyKey: 'shared-idem-key',
      packet: packet('task-r19-a'),
    });
    assert.equal(first.ok, true);
    // 同一要求の再送は冪等成功
    const replay = await h.service.dispatchTask({
      runId: p1.runId,
      taskId: 'task-r19-a',
      planId: p1.planId,
      idempotencyKey: 'shared-idem-key',
      packet: packet('task-r19-a'),
    });
    assert.equal(replay.ok, true);
    assert.equal(replay.reason, 'IDEMPOTENCY_KEY_EXISTS');
    // 異なる taskId / runId / planId での再利用は衝突拒否
    const conflict = await h.service.dispatchTask({
      runId: p2.runId,
      taskId: 'task-r19-b',
      planId: p2.planId,
      idempotencyKey: 'shared-idem-key',
      packet: packet('task-r19-b'),
    });
    assert.equal(conflict.ok, false);
    assert.equal(conflict.launched, false);
    assert.equal(conflict.reason, 'IDEMPOTENCY_KEY_CONFLICT');
    assert.equal(h.runner.launches.length, 1);
    h.storage.close();
  });

  it('R1-10: 計画と異なる allowedPaths / objective / baseCommit を持つ TaskPacket を予約前に拒否する', async () => {
    const h = harness();
    const planned = await h.service.planTask(planArgs('task-r110'));
    const badPath = await h.service.dispatchTask({
      runId: planned.runId,
      taskId: 'task-r110',
      planId: planned.planId,
      idempotencyKey: 'r110-1',
      packet: { ...packet('task-r110'), allowedPaths: ['src/b'] },
    });
    assert.equal(badPath.ok, false);
    assert.equal(badPath.reason, 'INVALID_TASK_PACKET');

    const badCommit = await h.service.dispatchTask({
      runId: planned.runId,
      taskId: 'task-r110',
      planId: planned.planId,
      idempotencyKey: 'r110-2',
      packet: { ...packet('task-r110'), baseCommit: 'def5678' },
    });
    assert.equal(badCommit.ok, false);
    assert.equal(badCommit.reason, 'INVALID_TASK_PACKET');

    const badObj = await h.service.dispatchTask({
      runId: planned.runId,
      taskId: 'task-r110',
      planId: planned.planId,
      idempotencyKey: 'r110-3',
      packet: { ...packet('task-r110'), objective: 'different objective' },
    });
    assert.equal(badObj.ok, false);
    assert.equal(badObj.reason, 'INVALID_TASK_PACKET');

    assert.equal(h.runner.launches.length, 0);
    assert.equal(h.service.quotaManager.activeSlotCount(), 0);
    h.storage.close();
  });

  it('R2-1 & R2-4: 応答喪失後の復旧・取消で configure 失敗時の別モデル観測（R2-1）を停止し、正常復旧時は DecisionRecord.executed を記録する（R2-4）', async () => {
    const liveCatalog: LiveCatalog = {
      providers: [
        {
          providerInstanceId: 'provider-a',
          enabled: true,
          authStatus: 'authenticated',
          options: [{ id: 'effort', type: 'enum', values: ['low', 'medium', 'high'] }],
          models: [{ id: 'model-a' }, { id: 'model-b' }],
        },
      ],
    };

    const makePartialStack = (opts: { mismatchModel?: string; failConfigure?: boolean; threadState: string }) => {
      const dir = tempDir('r2-1-4');
      const storage = new SqliteStorage({ dbPath: join(dir, 'r214.sqlite') });
      const threads = new Map<string, { threadId: string; title: string | null; status: string; model: string }>();
      const procRunner: ProcessRunner = {
        async run(_cmd, args) {
          const sub = args[1];
          if (sub === 'start') {
            const titleIdx = args.indexOf('--title');
            const title = titleIdx >= 0 ? (args[titleIdx + 1] ?? null) : null;
            threads.set('mcp:r21', { threadId: 'mcp:r21', title, status: opts.threadState, model: opts.mismatchModel ?? 'model-a' });
            return { exitCode: null, signal: 'SIGKILL', stdout: '', stderr: 'timed out', timedOut: true, truncated: false, durationMs: 10 };
          }
          if (sub === 'list') {
            return {
              exitCode: 0,
              signal: null,
              stdout: JSON.stringify([...threads.values()].map((t) => ({ threadId: t.threadId, title: t.title }))),
              stderr: '',
              timedOut: false,
              truncated: false,
              durationMs: 1,
            };
          }
          if (sub === 'show') {
            const t = threads.get(args.at(-1) ?? '');
            return {
              exitCode: t ? 0 : 1,
              signal: null,
              stdout: t
                ? JSON.stringify({
                    thread: {
                      threadId: t.threadId,
                      title: t.title,
                      status: t.status,
                      activeRunId: t.status === 'running' ? 'run-1' : null,
                      providerInstanceId: 'provider-a',
                      model: t.model,
                      runtimeMode: 'workspace-write',
                      pendingRequestCount: 0,
                    },
                  })
                : '',
              stderr: '',
              timedOut: false,
              truncated: false,
              durationMs: 1,
            };
          }
          if (opts.failConfigure) {
            return { exitCode: 1, signal: null, stdout: '', stderr: 'configure unavailable', timedOut: false, truncated: false, durationMs: 1 };
          }
          const t = threads.get(args.at(-1) ?? '');
          return {
            exitCode: 0,
            signal: null,
            stdout: JSON.stringify({ instanceId: 'provider-a', model: t?.model ?? 'model-a', options: [{ id: 'effort', value: 'high' }] }),
            stderr: '',
            timedOut: false,
            truncated: false,
            durationMs: 1,
          };
        },
      };
      const adapter = new T3ThreadAdapter({
        runner: procRunner,
        resolver: { resolve: () => '/opt/t3' },
        catalogSource: () => liveCatalog,
        policy: { allowPaidApi: false, quota: { maxAgeSeconds: 300 } },
        now: () => new Date(T0),
      });
      const runner = new T3AgentRunner({
        adapter,
        project: 'proj',
        billingProvider: () => ({ class: 'subscription-verified', verifiedAt: T0, evidence: ['auth-status:subscription'] }),
        now: () => new Date(T0),
      });
      const service = new MochiyaOrchestratorService({
        storage,
        policy,
        models: MODELS,
        runner,
        catalog: catalogOf([routerRoute(ROUTE_A), routerRoute(ROUTE_B)]),
        now: () => new Date(T0),
      });
      service.quotaManager.ingestSnapshot(snapshot());
      return { storage, service };
    };

    // R2-1a: recoverOnRestart で show=model-b・configure 失敗でも部分観測から不一致停止する
    const s1 = makePartialStack({ mismatchModel: 'model-b', failConfigure: true, threadState: 'completed' });
    const p1 = await s1.service.planTask(planArgs('task-r21-recov'));
    const lost1 = await s1.service.dispatchTask({
      runId: p1.runId,
      taskId: 'task-r21-recov',
      planId: p1.planId,
      idempotencyKey: 'r21-recov-key',
      packet: packet('task-r21-recov'),
    });
    assert.equal(lost1.reason, 'LAUNCH_OUTCOME_UNKNOWN');
    const recov1 = await s1.service.recoverOnRestart();
    assert.deepEqual(recov1.haltedRuns, [str(p1.runId)], 'partial model mismatch on recovery must halt run');
    assert.equal(s1.service.getRunStatus({ runId: p1.runId }).halted, true);
    s1.storage.close();

    // R2-1b: cancelRun でも show=model-b・configure 失敗なら不一致停止チェックポイントを記録する
    const s2 = makePartialStack({ mismatchModel: 'model-b', failConfigure: true, threadState: 'cancelled' });
    const p2 = await s2.service.planTask(planArgs('task-r21-cancel'));
    await s2.service.dispatchTask({
      runId: p2.runId,
      taskId: 'task-r21-cancel',
      planId: p2.planId,
      idempotencyKey: 'r21-cancel-key',
      packet: packet('task-r21-cancel'),
    });
    await s2.service.cancelRun({ runId: p2.runId, reason: 'abort' });
    assert.equal(s2.service.getRunStatus({ runId: p2.runId }).halted, true, 'partial model mismatch on cancelRun must be recorded');
    s2.storage.close();

    // R2-4: 正常復旧（show + configure とも一致）時に DecisionRecord.executed が記録される
    const s3 = makePartialStack({ failConfigure: false, threadState: 'completed' });
    const p3 = await s3.service.planTask(planArgs('task-r24-ok'));
    await s3.service.dispatchTask({
      runId: p3.runId,
      taskId: 'task-r24-ok',
      planId: p3.planId,
      idempotencyKey: 'r24-ok-key',
      packet: packet('task-r24-ok'),
    });
    const recov3 = await s3.service.recoverOnRestart();
    assert.deepEqual(recov3.haltedRuns, []);
    const decisions = s3.storage.decisions.listByRun(str(p3.runId));
    assert.ok(
      decisions.some((d) => typeof d.executed === 'object' && d.executed.routeId === display(ROUTE_A) && d.executed.observedVia === 'recovery-lookup'),
      `expected recovery DecisionRecord.executed, got: ${JSON.stringify(decisions.map((d) => d.executed))}`,
    );
    s3.storage.close();
  });

  it('R2-2: 非英字・非 JSON 開始の不正ヘッダー（-Content-Length 等）は即座にフレーム遮断し後続本文を 0 回実行する', async () => {
    const h = harness();
    const input = new PassThrough();
    const output = new PassThrough();
    let rawOut = '';
    output.on('data', (c: Buffer) => (rawOut += c.toString('utf8')));
    const server = new MochiyaStdioMcpServer({ service: h.service, input, output, log: null });
    const done = server.start();
    const body = JSON.stringify({ jsonrpc: '2.0', id: 22, method: 'ping' });
    input.write(`-Content-Length: -5\r\n\r\n${body}\n`);
    input.end();
    await done;
    assert.match(rawOut, /invalid frame/);
    assert.ok(!rawOut.includes('"id":22'), 'malformed prefix header body must NEVER execute');
    h.storage.close();
  });

  it('R3-2: pm= を持たない旧形式 dispatch-expectation（およびチェックポイント欠落）からの復旧でも部分観測の別モデルを検知・停止する', async () => {
    // 1) pm= が欠落しているが routeLabel が残る旧形式チェックポイントからの復旧
    const runner = new MockRunner('throw');
    const h = harness({ runner });
    const planned = await h.service.planTask(planArgs('task-r32-legacy'));
    const lost = await h.service.dispatchTask({
      runId: planned.runId,
      taskId: 'task-r32-legacy',
      planId: planned.planId,
      idempotencyKey: 'r32-legacy-key',
      packet: packet('task-r32-legacy'),
    });
    assert.equal(lost.reason, 'LAUNCH_OUTCOME_UNKNOWN');
    const keyHash = str(rec(lost.intent).idempotencyKeyHash);
    // 旧形式を模擬: checkpoints.listByRun が pm=... を除いた summary を返す委譲ラッパーで再起動サービスを構築
    const wrapStorage = (base: SqliteStorage, transform: (rows: ReturnType<SqliteStorage['checkpoints']['listByRun']>) => ReturnType<SqliteStorage['checkpoints']['listByRun']>) => ({
      transaction: <T>(fn: () => T) => base.transaction(fn),
      isInTransaction: () => base.isInTransaction(),
      runs: base.runs,
      tasks: base.tasks,
      attempts: base.attempts,
      dispatchIntents: base.dispatchIntents,
      decisions: base.decisions,
      approvals: base.approvals,
      quota: base.quota,
      close: () => base.close(),
      checkpoints: {
        insert: base.checkpoints.insert.bind(base.checkpoints),
        listByRun: (runId: string) => transform(base.checkpoints.listByRun(runId)),
      },
    });
    const legacyStorage = wrapStorage(h.storage, (rows) =>
      rows.map((c) => (c.reason === 'dispatch-expectation' ? { ...c, summary: c.summary.replace(/\s+pm=pm_[0-9a-f]+/, '') } : c)),
    );
    runner.lookupResults.set(keyHash, {
      found: true,
      externalRunId: 'ext-r32',
      state: 'completed',
      observedRoute: null,
      observedModel: { providerInstanceId: 'provider-a', modelId: 'model-b' },
    });
    const restarted = new MochiyaOrchestratorService({
      storage: legacyStorage,
      policy,
      models: MODELS,
      runner,
      catalog: catalogOf([routerRoute(ROUTE_A), routerRoute(ROUTE_B)]),
      now: () => new Date(T0),
    });
    const recov = await restarted.recoverOnRestart();
    assert.deepEqual(recov.haltedRuns, [str(planned.runId)], 'legacy checkpoint without pm= must still halt on partial model mismatch');
    assert.equal(restarted.getRunStatus({ runId: planned.runId }).halted, true);

    // 2) dispatch-expectation チェックポイント自体が欠落したさらに古いデータでも、部分観測のみ（検証不能）ならフェイルクローズで停止する
    const runner2 = new MockRunner('throw');
    const h2 = harness({ runner: runner2 });
    const planned2 = await h2.service.planTask(planArgs('task-r32-no-cp'));
    const lost2 = await h2.service.dispatchTask({
      runId: planned2.runId,
      taskId: 'task-r32-no-cp',
      planId: planned2.planId,
      idempotencyKey: 'r32-nocp-key',
      packet: packet('task-r32-no-cp'),
    });
    const keyHash2 = str(rec(lost2.intent).idempotencyKeyHash);
    const noCpStorage = wrapStorage(h2.storage, (rows) => rows.filter((c) => c.reason !== 'dispatch-expectation'));
    runner2.lookupResults.set(keyHash2, {
      found: true,
      externalRunId: 'ext-r32-2',
      state: 'completed',
      observedRoute: null,
      observedModel: { providerInstanceId: 'provider-a', modelId: 'model-b' },
    });
    const restarted2 = new MochiyaOrchestratorService({
      storage: noCpStorage,
      policy,
      models: MODELS,
      runner: runner2,
      catalog: catalogOf([routerRoute(ROUTE_A), routerRoute(ROUTE_B)]),
      now: () => new Date(T0),
    });
    const recov2 = await restarted2.recoverOnRestart();
    assert.deepEqual(recov2.haltedRuns, [str(planned2.runId)], 'missing expectation checkpoint must fail-closed on unverifiable partial model');
    h.storage.close();
    h2.storage.close();
  });
});

// ---------------------------------------------------------------------------
// AO-016 R2-1: 起動直前の再検証（観測ソースが自前で観測・世代を管理するライブ構成）
// ---------------------------------------------------------------------------

describe('R2-1: dispatch_task は起動直前に、予約に使った観測より新しい観測を取り込み、予約を再評価する', () => {
  interface Entry {
    generation: number;
    session: number;
    weekly: number;
    observedAt?: string;
    fail?: boolean;
  }

  /** 呼び出し順に台本どおりの観測を返す `ObservingQuotaSource`（0: plan の refreshQuota / 1: dispatch の再取得 / 2: 起動直前の再検証）。 */
  class ScriptedObservingSource implements ObservingQuotaSource {
    readonly selfThrottled = true as const;
    readonly sourceId = 'synthetic-observing';
    readonly instanceKey = POOL;
    observes = 0;
    readonly #script: readonly Entry[];
    constructor(script: readonly Entry[]) {
      this.#script = script;
    }

    observe(): Promise<QuotaObservation> {
      const entry = this.#script[Math.min(this.observes, this.#script.length - 1)];
      this.observes += 1;
      if (entry === undefined || entry.fail === true) return Promise.reject(new Error('synthetic probe failure'));
      const observedAt = entry.observedAt ?? T0;
      const windowOf = (windowId: string, remaining: number, kind: QuotaWindow['kind']): QuotaWindow => ({ ...win(windowId, remaining, kind), observedAt });
      return Promise.resolve({
        generation: entry.generation,
        snapshots: [
          {
            snapshotId: `snap-obs-${this.observes}`,
            poolId: POOL,
            planEpoch: 0,
            observedPlanIdentity: null,
            observedAt,
            source: 'synthetic-source',
            completeness: 'full',
            schemaStatus: 'ok',
            windows: [windowOf('session', entry.session, 'session'), windowOf('weekly_all', entry.weekly, 'weekly')],
            errors: [],
          },
        ],
      });
    }

    fetchSnapshots(): Promise<PoolSnapshot[]> {
      return this.observe().then((o) => o.snapshots);
    }
  }

  const NOW = new Date(Date.parse(T0) + 2000);
  const G1: Entry = { generation: 1, session: 80, weekly: 90 };
  /** 残量が中程度（40%）の初回観測。次の観測で 8% まで下がる（急落閾値 40 ポイント未満）と安全バッファ不足になる。 */
  const G1_MID: Entry = { generation: 1, session: 40, weekly: 40 };
  const later = (): string => new Date(NOW.getTime() - 1000).toISOString();

  function observingHarness(script: readonly Entry[]) {
    const dbPath = join(tempDir('r21 observing'), 'state db.sqlite');
    const storage = new SqliteStorage({ dbPath });
    const runner = new MockRunner();
    const source = new ScriptedObservingSource(script);
    const service = new MochiyaOrchestratorService({
      storage,
      policy,
      models: MODELS,
      runner,
      quotaSources: [source],
      launchQuotaSources: () => [source],
      catalog: catalogOf([routerRoute(ROUTE_A)]),
      now: () => NOW,
    });
    return { storage, runner, source, service };
  }

  async function planAndDispatch(h: ReturnType<typeof observingHarness>, taskId: string): Promise<MochiyaToolResult> {
    const planned = await h.service.callTool('plan_task', planArgs(taskId, { refreshQuota: true }));
    assert.equal(planned.outcome, 'selected', JSON.stringify(planned));
    assert.equal(h.source.observes, 1, 'plan_task(refreshQuota) の観測');
    return h.service.callTool('dispatch_task', { runId: str(planned.runId), taskId, planId: str(planned.planId), idempotencyKey: `${taskId}-key`, packet: packet(taskId) });
  }

  const nothingHeld = (h: ReturnType<typeof observingHarness>): void => {
    assert.deepEqual(h.storage.quota.listReservationsByStatus(['held', 'claimed', 'active', 'unknown_outcome']), []);
    assert.deepEqual(h.storage.quota.listSlots('held'), []);
  };

  it('対照: 新しい観測が無ければ（キャッシュ再利用）そのまま起動する', async () => {
    const h = observingHarness([G1]);
    const r = await planAndDispatch(h, 'task-r21-ctl');
    assert.equal(r.launched, true, JSON.stringify(r));
    assert.equal(h.runner.launches.length, 1);
    assert.equal(h.source.observes, 3, 'plan / dispatch の再取得 / 起動直前の再検証');
    h.storage.close();
  });

  it('新しい観測があっても残量が十分なら（再評価を満たすので）起動する', async () => {
    const h = observingHarness([G1, G1, { generation: 2, session: 70, weekly: 85, observedAt: later() }]);
    const r = await planAndDispatch(h, 'task-r21-ok');
    assert.equal(r.launched, true, JSON.stringify(r));
    assert.equal(h.runner.launches.length, 1);
    h.storage.close();
  });

  it('再現: 予約後・起動前に得た新しい観測（残量 8%）は取り込み、予約を再評価して起動前に拒否し、予約・スロットを残さない', async () => {
    const h = observingHarness([G1_MID, G1_MID, { generation: 2, session: 8, weekly: 40, observedAt: later() }]);
    const r = await planAndDispatch(h, 'task-r21-low');
    assert.equal(r.ok, false, JSON.stringify(r));
    assert.equal(r.reason, 'PRE_LAUNCH_REJECTED');
    assert.equal(r.launched, false);
    assert.equal(rec(r.error).name, 'QuotaRevalidationFailed');
    assert.match(str(rec(r.error).message), /(insufficient|band-stop):session/);
    assert.equal(h.runner.launches.length, 0, '外部プロセスは起動されない');
    nothingHeld(h);
    h.storage.close();
  });

  it('全ての必須窓を再評価する: 一方の窓（weekly_all）だけが不足する新しい観測でも拒否する', async () => {
    const h = observingHarness([G1_MID, G1_MID, { generation: 2, session: 40, weekly: 8, observedAt: later() }]);
    const r = await planAndDispatch(h, 'task-r21-weekly');
    assert.equal(r.reason, 'PRE_LAUNCH_REJECTED', JSON.stringify(r));
    assert.match(str(rec(r.error).message), /(insufficient|band-stop):weekly_all/);
    assert.equal(h.runner.launches.length, 0);
    nothingHeld(h);
    h.storage.close();
  });

  it('急落（80% → 5%）はプラン変更の疑いとしてプールが保留になり、再評価できないので起動前に拒否する', async () => {
    const h = observingHarness([G1, G1, { generation: 2, session: 5, weekly: 90, observedAt: later() }]);
    const r = await planAndDispatch(h, 'task-r21-drop');
    assert.equal(r.reason, 'PRE_LAUNCH_REJECTED', JSON.stringify(r));
    assert.match(str(rec(r.error).message), /pool-plan-change-pending/);
    assert.equal(h.runner.launches.length, 0);
    nothingHeld(h);
    h.storage.close();
  });

  it('再評価できない（起動直前の再観測が失敗）なら起動前に拒否し、予約・スロットを解放する（fail-closed）', async () => {
    const h = observingHarness([G1, G1, { generation: 2, session: 80, weekly: 90, fail: true }]);
    const r = await planAndDispatch(h, 'task-r21-fail');
    assert.equal(r.reason, 'PRE_LAUNCH_REJECTED', JSON.stringify(r));
    assert.match(str(rec(r.error).message), /quota-refresh-failed/);
    assert.equal(h.runner.launches.length, 0);
    nothingHeld(h);
    h.storage.close();
  });

  it('実際の観測時刻が最小再取得間隔（60 秒）より古いキャッシュは、再取得できていても予約に使わず拒否する', async () => {
    const stale = new Date(NOW.getTime() - (policy.quota.minRefetchIntervalSeconds + 5) * 1000).toISOString();
    const h = observingHarness([{ ...G1, observedAt: stale }]);
    const planned = await h.service.callTool('plan_task', planArgs('task-r21-stale', { refreshQuota: true }));
    assert.equal(planned.outcome, 'selected', JSON.stringify(planned));
    const r = await h.service.callTool('dispatch_task', { runId: str(planned.runId), taskId: 'task-r21-stale', planId: str(planned.planId), idempotencyKey: 'stale-key', packet: packet('task-r21-stale') });
    assert.equal(r.reason, 'QUOTA_REFRESH_FAILED', JSON.stringify(r));
    assert.deepEqual(r.reasons, ['quota-observation-stale']);
    assert.equal(h.runner.launches.length, 0);
    nothingHeld(h);
    h.storage.close();
  });
});

// ---------------------------------------------------------------------------
// AO-016 R3-1: 起動（attemptId）ごとに、予約を評価した観測の世代を観測ソースへ記録する
// ---------------------------------------------------------------------------

describe('R3-1: dispatch_task は予約を評価した観測の世代を起動ごとにソースへ記録し、起動の終了で必ず破棄する', () => {
  /** 呼ぶたびに世代が 1 ずつ進む `ObservingQuotaSource`（残量は十分）。起動ごとの記録の出し入れを残す。 */
  class RecordingObservingSource implements ObservingQuotaSource {
    readonly selfThrottled = true as const;
    readonly sourceId = 'synthetic-recording';
    readonly instanceKey = POOL;
    generation = 0;
    readonly bound = new Map<string, number>();
    readonly events: string[] = [];

    observe(): Promise<QuotaObservation> {
      this.generation += 1;
      const observedAt = T0;
      const windowOf = (windowId: string, kind: QuotaWindow['kind']): QuotaWindow => ({ ...win(windowId, 90, kind), observedAt });
      return Promise.resolve({
        generation: this.generation,
        snapshots: [
          {
            snapshotId: `snap-rec-${this.generation}`,
            poolId: POOL,
            planEpoch: 0,
            observedPlanIdentity: null,
            observedAt,
            source: 'synthetic-source',
            completeness: 'full',
            schemaStatus: 'ok',
            windows: [windowOf('session', 'session'), windowOf('weekly_all', 'weekly')],
            errors: [],
          },
        ],
      });
    }

    fetchSnapshots(): Promise<PoolSnapshot[]> {
      return this.observe().then((o) => o.snapshots);
    }

    bindLaunchObservation(attemptId: string, generation: number): void {
      this.bound.set(attemptId, generation);
      this.events.push(`bind:${generation}`);
    }

    unbindLaunchObservation(attemptId: string): void {
      this.bound.delete(attemptId);
      this.events.push('unbind');
    }
  }

  /** 起動の時点（`launch` の中）で、その attemptId の記録を読み取る。 */
  class ProbingRunner extends MockRunner {
    readonly boundAtLaunch = new Map<string, number | undefined>();
    readonly #source: RecordingObservingSource;
    constructor(source: RecordingObservingSource, behavior: LaunchBehavior = 'ok') {
      super(behavior);
      this.#source = source;
    }

    override launch(request: AgentLaunchRequest): Promise<AgentLaunchResult> {
      this.boundAtLaunch.set(request.attemptId, this.#source.bound.get(request.attemptId));
      return super.launch(request);
    }
  }

  function build(behavior: LaunchBehavior = 'ok') {
    const storage = new SqliteStorage({ dbPath: join(tempDir('r31 bind'), 'state db.sqlite') });
    const source = new RecordingObservingSource();
    const runner = new ProbingRunner(source, behavior);
    const service = new MochiyaOrchestratorService({
      storage,
      policy,
      models: MODELS,
      runner,
      quotaSources: [source],
      launchQuotaSources: () => [source],
      catalog: catalogOf([routerRoute(ROUTE_A)]),
      now: () => new Date(Date.parse(T0) + 2000),
    });
    return { storage, source, runner, service };
  }

  async function dispatchOf(h: ReturnType<typeof build>, taskId: string, runId?: string): Promise<MochiyaToolResult> {
    const planned = await h.service.callTool('plan_task', planArgs(taskId, { refreshQuota: true, ...(runId === undefined ? {} : { runId }) }));
    assert.equal(planned.outcome, 'selected', JSON.stringify(planned));
    return h.service.callTool('dispatch_task', { runId: str(planned.runId), taskId, planId: str(planned.planId), idempotencyKey: `${taskId}-key`, packet: packet(taskId) });
  }

  it('起動の時点では、予約の再評価に使った最新の世代が記録されており、起動が終わったら破棄される', async () => {
    const h = build();
    const r = await dispatchOf(h, 'task-r31-bind');
    assert.equal(r.launched, true, JSON.stringify(r));
    const attemptId = str(rec(r.attempt).attemptId);
    // plan(1) → dispatch の再取得(2) → 起動直前の再検証(3)。評価した世代は 3
    assert.equal(h.runner.boundAtLaunch.get(attemptId), 3);
    assert.deepEqual(h.source.events, ['bind:3', 'unbind']);
    assert.equal(h.source.bound.size, 0);
    h.storage.close();
  });

  it('起動が例外で終わっても（応答喪失）記録は破棄される。起動前に拒否された場合は記録しない', async () => {
    const h = build('throw');
    const lost = await dispatchOf(h, 'task-r31-throw');
    assert.equal(lost.reason, 'LAUNCH_OUTCOME_UNKNOWN');
    assert.equal(h.source.bound.size, 0);
    assert.deepEqual(h.source.events, ['bind:3', 'unbind']);
    h.storage.close();

    const rejected = build();
    const planned = await rejected.service.callTool('plan_task', planArgs('task-r31-none', { refreshQuota: true }));
    // 計画を失効させ、起動前（PLAN_INVALIDATED）に拒否させる
    await rejected.service.cancelRun({ runId: str(planned.runId) });
    const r = await rejected.service.callTool('dispatch_task', { runId: str(planned.runId), taskId: 'task-r31-none', planId: str(planned.planId), idempotencyKey: 'none-key', packet: packet('task-r31-none') });
    assert.equal(r.ok, false);
    assert.deepEqual(rejected.source.events, [], '起動前に拒否された起動は記録しない');
    rejected.storage.close();
  });

  it('並行する 2 つの起動は、それぞれの attemptId で別々に記録され、互いの記録を消さない', async () => {
    const h = build();
    const p1 = await h.service.callTool('plan_task', planArgs('task-r31-a', { refreshQuota: true }));
    const p2 = await h.service.callTool('plan_task', planArgs('task-r31-b', { refreshQuota: true, runId: str(p1.runId) }));
    assert.equal(p1.outcome, 'selected');
    assert.equal(p2.outcome, 'selected', JSON.stringify(p2));
    const [ra, rb] = await Promise.all([
      h.service.callTool('dispatch_task', { runId: str(p1.runId), taskId: 'task-r31-a', planId: str(p1.planId), idempotencyKey: 'a-key', packet: packet('task-r31-a') }),
      h.service.callTool('dispatch_task', { runId: str(p2.runId), taskId: 'task-r31-b', planId: str(p2.planId), idempotencyKey: 'b-key', packet: packet('task-r31-b') }),
    ]);
    assert.equal(ra?.launched, true, JSON.stringify(ra));
    assert.equal(rb?.launched, true, JSON.stringify(rb));
    const attemptA = str(rec(ra?.attempt).attemptId);
    const attemptB = str(rec(rb?.attempt).attemptId);
    assert.notEqual(attemptA, attemptB);
    const a = h.runner.boundAtLaunch.get(attemptA);
    const b = h.runner.boundAtLaunch.get(attemptB);
    assert.ok(a !== undefined && b !== undefined, `各起動が自分の記録を持つ: ${String(a)} / ${String(b)}`);
    assert.equal(h.source.bound.size, 0);
    h.storage.close();
  });
});

// ---------------------------------------------------------------------------
// AO-016 R4-1 / R4-3: 起動許可（取消・不一致停止・プール plan 変更の撤回）と、記録（bind）の例外安全
// ---------------------------------------------------------------------------

describe('R4-1 / R4-3: 起動準備中の await をまたいで取消・停止・plan 変更が起きたら外部起動せず、予約・スロット・意図を残さない', () => {
  /**
   * 世代を進めない（キャッシュ再利用と同じ）観測ソース。`observe()` の n 回目に台本のフックを走らせる。世代が進まないので、
   * 起動直前の再評価（新しい観測があるときだけ走る）には頼らず、起動許可の確認だけが拒否できる状況を作る。
   * `tokens` は起動ごとにサービスが発行した起動トークン（ライブ構成の同期ガードが外部起動の直前に、検証器で許可を確認するもの）。
   * トークンはサービスに渡した発行元と対の検証器でだけ確認できる（`build()` が対を作る）。
   */
  class HookedSource implements ObservingQuotaSource {
    readonly selfThrottled = true as const;
    readonly instanceKey = POOL;
    observes = 0;
    readonly bound = new Map<string, number>();
    readonly tokens = new Map<string, LaunchToken>();
    verifier: LaunchTokenVerifier | null = null;
    readonly hooks = new Map<number, () => Promise<void>>();
    readonly events: string[] = [];
    bindThrows = false;
    unbindThrows = false;
    readonly sourceId: string;
    constructor(sourceId: string = 'synthetic-hooked') {
      this.sourceId = sourceId;
    }

    async observe(): Promise<QuotaObservation> {
      this.observes += 1;
      const hook = this.hooks.get(this.observes);
      if (hook !== undefined) await hook();
      const windowOf = (windowId: string, kind: QuotaWindow['kind']): QuotaWindow => ({ ...win(windowId, 90, kind), observedAt: T0 });
      return {
        generation: 1,
        snapshots: [
          {
            snapshotId: `snap-${this.sourceId}-${this.observes}`,
            poolId: POOL,
            planEpoch: 0,
            observedPlanIdentity: null,
            observedAt: T0,
            source: 'synthetic-source',
            completeness: 'full',
            schemaStatus: 'ok',
            windows: [windowOf('session', 'session'), windowOf('weekly_all', 'weekly')],
            errors: [],
          },
        ],
      };
    }

    fetchSnapshots(): Promise<PoolSnapshot[]> {
      return this.observe().then((o) => o.snapshots);
    }

    /** 起動トークンの許可の確認（ライブ構成のガードが呼ぶ検証器と同じ）。許可なら null、トークンが無ければ undefined。 */
    denial(attemptId: string): string | null | undefined {
      const token = this.tokens.get(attemptId);
      return token === undefined || this.verifier === null ? undefined : this.verifier.denial(token);
    }

    bindLaunchObservation(attemptId: string, generation: number, token?: LaunchToken): void {
      this.bound.set(attemptId, generation);
      if (token !== undefined) this.tokens.set(attemptId, token);
      this.events.push('bind');
      if (this.bindThrows) throw new Error('bind failed after partial record');
    }

    unbindLaunchObservation(attemptId: string): void {
      this.bound.delete(attemptId);
      this.tokens.delete(attemptId);
      this.events.push('unbind');
      if (this.unbindThrows) throw new Error('unbind failed');
    }
  }

  /** ライブ構成の同期ガードと同じ位置（外部起動の直前）で、サービスが渡した起動許可を確認するランナー。 */
  class GuardedRunner extends MockRunner {
    spawns = 0;
    beforeGuard: (() => Promise<void>) | null = null;
    readonly #sources: HookedSource[];
    constructor(sources: HookedSource[], behavior: LaunchBehavior = 'ok') {
      super(behavior);
      this.#sources = sources;
    }

    override async launch(request: AgentLaunchRequest): Promise<AgentLaunchResult> {
      if (this.beforeGuard !== null) await this.beforeGuard();
      for (const source of this.#sources) {
        const denial = source.denial(request.attemptId);
        if (denial !== null && denial !== undefined) throw new T3AdapterRejectedError('launch-revoked', true);
      }
      this.spawns += 1;
      return super.launch(request);
    }
  }

  function build(options: { sources?: HookedSource[]; behavior?: LaunchBehavior } = {}) {
    const storage = new SqliteStorage({ dbPath: join(tempDir('r41 permit'), 'state db.sqlite') });
    const sources = options.sources ?? [new HookedSource()];
    // R6-3: 発行元はサービスだけに渡し、対の検証器をソース（ライブ構成のガードの代わり）へ渡す
    const issuer = createLaunchTokenIssuer();
    for (const source of sources) source.verifier = issuer.verifier;
    const runner = new GuardedRunner(sources, options.behavior ?? 'ok');
    const service = new MochiyaOrchestratorService({
      storage,
      policy,
      models: MODELS,
      runner,
      quotaSources: sources,
      launchQuotaSources: () => sources,
      launchTokenIssuer: issuer.minter,
      catalog: catalogOf([routerRoute(ROUTE_A)]),
      now: () => new Date(Date.parse(T0) + 2000),
    });
    return { storage, sources, source: sources[0] as HookedSource, runner, service };
  }
  type Built = ReturnType<typeof build>;

  const planOf = async (h: Built, taskId: string, runId?: string): Promise<{ runId: string; planId: string }> => {
    const planned = await h.service.callTool('plan_task', planArgs(taskId, { refreshQuota: true, ...(runId === undefined ? {} : { runId }) }));
    assert.equal(planned.outcome, 'selected', JSON.stringify(planned));
    return { runId: str(planned.runId), planId: str(planned.planId) };
  };
  const dispatchOf = (h: Built, taskId: string, p: { runId: string; planId: string }): Promise<MochiyaToolResult> =>
    h.service.callTool('dispatch_task', { runId: p.runId, taskId, planId: p.planId, idempotencyKey: `${taskId}-key`, packet: packet(taskId) });

  /** 予約・スロット・意図が残っていない（`taskId` の起動は終端）。 */
  const assertNothingLeaked = (h: Built, ...taskIds: string[]): void => {
    for (const taskId of taskIds) {
      const attempts = h.storage.attempts.listByTask(taskId);
      assert.ok(attempts.length > 0 && attempts.every((a) => a.endedAt !== null && a.reservationStatus === 'released'), `${taskId}: ${JSON.stringify(attempts)}`);
    }
    assert.deepEqual(h.storage.quota.listReservationsByStatus(['held', 'claimed', 'active', 'unknown_outcome']), []);
    assert.deepEqual(h.storage.quota.listSlots('held'), []);
    for (const status of ['INTENT_RECORDED', 'DISPATCHED', 'UNKNOWN_OUTCOME'] as const) assert.deepEqual(h.storage.dispatchIntents.listByStatus(status), [], status);
  };

  it('R4-1 防御: 起動直前の再検証の await 中に、ロックの外（別プロセスが共有する DB）で Run が取り消されても外部起動しない。拒否は事前確定で意図・予約・スロットを残さない', async () => {
    // R5: 同じプロセスの cancel_run は dispatch の完了を待つ（Run ロック）ので、await の最中の取消は起こらない。起動許可の確認が
    // 現在の永続状態から判定することは、ロックの外の変更（別プロセスなど）に対する多重防御として残す（その状況を DB への直接書込みで作る）。
    const h = build();
    const p = await planOf(h, 'task-r41-cancel');
    // plan(1) → dispatch の再取得(2) → 起動直前の再検証(3)。3 回目の観測の最中に Run が（ロックの外で）取り消される
    h.source.hooks.set(3, () => {
      h.storage.runs.updateStatus(p.runId, 'CANCELLED', T0);
      return Promise.resolve();
    });
    const r = await dispatchOf(h, 'task-r41-cancel', p);
    assert.equal(r.ok, false, JSON.stringify(r));
    assert.equal(r.reason, 'PRE_LAUNCH_REJECTED');
    assert.equal(r.launched, false);
    assert.deepEqual([rec(r.error).name, rec(r.error).message], ['LaunchPermissionRevoked', 'run-not-dispatchable:CANCELLED']);
    assert.equal(h.runner.launches.length, 0, 'MockRunner.launch は呼ばれない');
    assert.equal(h.runner.spawns, 0);
    assert.equal(rec(r.intent).status, 'CANCELLED');
    assert.equal(rec(r.reservation).status, 'released');
    assertNothingLeaked(h, 'task-r41-cancel');
    assert.deepEqual(h.source.events, [], '記録（bind）の前に拒否した');
    h.storage.close();
  });

  it('R5（旧 R4-1 再現の同一プロセス版）: 起動直前の再検証の await 中に同じ Run の cancel_run を始めても、cancel は dispatch の完了を待つ。起動は取消の前に完了し、取消は起動済みの意図を取り消して整合する', async () => {
    const h = build();
    h.runner.lookup = (): Promise<AgentLookupResult> => Promise.resolve({ found: true, externalRunId: 'ext-1', state: 'running', observedRoute: ROUTE_A });
    const p = await planOf(h, 'task-r41-cancel-wait');
    let cancelPending: Promise<MochiyaToolResult> | null = null;
    let launchesWhenCancelStarted = -1;
    h.source.hooks.set(3, () => {
      launchesWhenCancelStarted = h.runner.launches.length;
      cancelPending = h.service.callTool('cancel_run', { runId: p.runId });
      return Promise.resolve();
    });
    const r = await dispatchOf(h, 'task-r41-cancel-wait', p);
    assert.equal(launchesWhenCancelStarted, 0);
    assert.equal(r.launched, true, JSON.stringify(r));
    assert.equal(h.runner.spawns, 1);
    assert.ok(cancelPending !== null);
    const c = await (cancelPending as Promise<MochiyaToolResult>);
    assert.equal(c.ok, true, JSON.stringify(c));
    assert.deepEqual(c.cancelledIntents, [str(rec(r.intent).intentId)]);
    assert.deepEqual(c.unresolvedIntents, []);
    assert.deepEqual(c.heldSlots, []);
    assert.deepEqual(h.runner.cancels, ['ext-1']);
    assert.equal(h.storage.runs.get(p.runId)?.status, 'CANCELLED');
    assert.deepEqual(h.storage.quota.listReservationsByStatus(['held', 'claimed', 'active', 'unknown_outcome']), []);
    assert.deepEqual(h.storage.quota.listSlots('held'), []);
    h.storage.close();
  });

  it('R4-1 防御: 記録（bind）の後・外部起動の直前（ランナーの内側のガード）に、ロックの外で Run が取り消されても、サービスの起動許可が拒否して起動しない', async () => {
    // R5: 同じプロセスの cancel_run はロックで待たされるため、ガードの時点の取消は ロックの外の変更（直接の DB 書込み）で作る。
    const h = build();
    const p = await planOf(h, 'task-r41-guard');
    h.runner.beforeGuard = () => {
      h.storage.runs.updateStatus(p.runId, 'CANCELLED', T0);
      return Promise.resolve();
    };
    const r = await dispatchOf(h, 'task-r41-guard', p);
    assert.equal(r.reason, 'PRE_LAUNCH_REJECTED', JSON.stringify(r));
    assert.equal(rec(r.error).name, 'T3AdapterRejectedError');
    assert.equal(h.runner.spawns, 0, '同期ガードが起動を止める');
    assert.equal(h.runner.launches.length, 0);
    // 事前拒否の確定で、意図は取消・予約とスロットは解放される
    assert.equal(rec(r.intent).status, 'CANCELLED');
    assertNothingLeaked(h, 'task-r41-guard');
    assert.equal(h.source.bound.size, 0, '記録は破棄される');
    h.storage.close();
  });

  it('R5（旧 R4-1 の同一プロセス版）: ランナーの呼出し中（launching）に同じ Run の cancel_run を始めても、cancel は dispatch の完了を待つ（起動は 1 回・取消の結果は起動済みの意図に対して整合する）', async () => {
    const h = build();
    h.runner.lookup = (): Promise<AgentLookupResult> => Promise.resolve({ found: true, externalRunId: 'ext-1', state: 'running', observedRoute: ROUTE_A });
    const p = await planOf(h, 'task-r41-launching');
    let cancelPending: Promise<MochiyaToolResult> | null = null;
    h.runner.beforeGuard = () => {
      cancelPending = h.service.callTool('cancel_run', { runId: p.runId });
      return Promise.resolve();
    };
    const r = await dispatchOf(h, 'task-r41-launching', p);
    assert.equal(r.launched, true, JSON.stringify(r));
    assert.equal(h.runner.spawns, 1);
    assert.ok(cancelPending !== null);
    const c = await (cancelPending as Promise<MochiyaToolResult>);
    assert.deepEqual(c.unresolvedIntents, [], '起動の完了後に取消が走るので、launch-in-flight の未確定は残らない');
    assert.deepEqual(c.cancelledIntents, [str(rec(r.intent).intentId)]);
    assert.deepEqual(h.runner.cancels, ['ext-1']);
    assert.deepEqual(h.storage.quota.listSlots('held'), []);
    assert.equal(h.source.bound.size, 0, '記録は破棄される');
    h.storage.close();
  });

  it('R4-1 対照: 取消がなければ起動許可は通り、起動の時点では許可（null）が渡されている', async () => {
    const h = build();
    const p = await planOf(h, 'task-r41-ok');
    let atLaunch: string | null | undefined;
    let binding: unknown;
    h.runner.beforeGuard = () => {
      const [attemptId] = [...h.source.tokens.keys()];
      atLaunch = attemptId === undefined ? undefined : h.source.denial(attemptId);
      const token = attemptId === undefined ? undefined : h.source.tokens.get(attemptId);
      binding = token === undefined ? undefined : h.source.verifier?.binding(token);
      return Promise.resolve();
    };
    const r = await dispatchOf(h, 'task-r41-ok', p);
    assert.equal(r.launched, true, JSON.stringify(r));
    assert.equal(atLaunch, null);
    // R6-3: トークンは、この起動の attemptId・予約・ルートに束縛されている
    assert.deepEqual(binding, { attemptId: str(rec(r.attempt).attemptId), reservationId: str(rec(r.reservation).reservationId), routeId: str(rec(r.attempt).routeId) });
    assert.equal(h.runner.spawns, 1);
    assert.equal(h.source.tokens.size, 0, '起動が終われば許可も破棄される');
    h.storage.close();
  });

  it('R5（旧 R4-1 再現）: 再検証中の dispatch B の await の間に同じ Run の別の dispatch A を始めても、A は B の完了を待つ。B が実行先不一致で Run を停止した後の A は外部起動せず、予約・スロット・意図を残さない', async () => {
    const h = build({ behavior: 'mismatch' });
    const pa = await planOf(h, 'task-r41-halt-a');
    const pb = await planOf(h, 'task-r41-halt-b', pa.runId);
    let dispatchA: Promise<MochiyaToolResult> | null = null;
    // plan A(1) / plan B(2) / B の再取得(3) / B の起動直前の再検証(4)。4 回目の観測の最中に A を始める（A は B のロック待ちになる）
    h.source.hooks.set(4, () => {
      dispatchA = dispatchOf(h, 'task-r41-halt-a', pa);
      return Promise.resolve();
    });
    const b = await dispatchOf(h, 'task-r41-halt-b', pb);
    assert.equal(b.halted, true, JSON.stringify(b));
    assert.ok(dispatchA !== null);
    const a = await (dispatchA as Promise<MochiyaToolResult>);
    assert.equal(h.runner.launches.length, 1, '起動したのは B だけ（A は停止後に外部起動しない）');
    assert.equal(h.runner.spawns, 1);
    assert.equal(a.reason, 'RUN_HALTED_ROUTE_MISMATCH', JSON.stringify(a));
    assert.equal(a.launched, false);
    // A の予約・スロット・意図は作られない（B の起動は進行中として保持される）
    assert.deepEqual(h.storage.attempts.listByTask('task-r41-halt-a'), []);
    assert.deepEqual(h.storage.quota.listSlots('held').map((s) => s.taskId), ['task-r41-halt-b']);
    assert.deepEqual(h.storage.dispatchIntents.listByStatus('INTENT_RECORDED'), []);
    assert.equal(h.storage.runs.get(pa.runId)?.status, 'PAUSED');
    h.storage.close();
  });

  it('R4-1 防御: 再検証の await 中に、ロックの外で Run の停止（実行先不一致の記録）が永続化されたら、外部起動せず、予約・スロット・意図を残さない', async () => {
    const h = build();
    const p = await planOf(h, 'task-r41-halt-ext');
    h.source.hooks.set(3, () => {
      h.storage.checkpoints.insert({
        checkpointId: 'checkpoint-external-halt',
        runId: p.runId,
        taskId: 'task-r41-halt-ext',
        reason: ROUTE_MISMATCH_HALT_REASON,
        fromMode: null,
        toMode: null,
        summary: 'requested=a executed=b attempt=external; further delegation halted',
        createdAt: T0,
      });
      return Promise.resolve();
    });
    const r = await dispatchOf(h, 'task-r41-halt-ext', p);
    assert.equal(r.reason, 'PRE_LAUNCH_REJECTED', JSON.stringify(r));
    assert.deepEqual([rec(r.error).name, rec(r.error).message], ['LaunchPermissionRevoked', 'run-halted']);
    assert.equal(h.runner.launches.length, 0);
    assertNothingLeaked(h, 'task-r41-halt-ext');
    h.storage.close();
  });

  it('R4-1 再現: 起動直前の再検証の await 中にプールの plan が変わったら（planEpoch / lifecycle が不一致）外部起動せず、予約・スロット・意図を残さない', async () => {
    const h = build();
    const p = await planOf(h, 'task-r41-epoch');
    h.source.hooks.set(3, () => {
      h.service.quotaManager.reportPlanChange(POOL, { newPlanIdentity: 'plan-small' });
      return Promise.resolve();
    });
    const r = await dispatchOf(h, 'task-r41-epoch', p);
    assert.equal(r.reason, 'PRE_LAUNCH_REJECTED', JSON.stringify(r));
    assert.deepEqual([rec(r.error).name, rec(r.error).message], ['LaunchPermissionRevoked', 'pool-plan-change-pending']);
    assert.equal(h.runner.launches.length, 0);
    assert.equal(h.runner.spawns, 0);
    assertNothingLeaked(h, 'task-r41-epoch');
    h.storage.close();
  });

  it('R4-3 再現: bind が記録の途中で例外を投げても、記録を破棄し（bound が残らない）、起動前確定拒否として予約・スロット・意図を解放する', async () => {
    const h = build();
    h.source.bindThrows = true;
    const p = await planOf(h, 'task-r43-bind');
    const r = await dispatchOf(h, 'task-r43-bind', p);
    assert.equal(r.reason, 'PRE_LAUNCH_REJECTED', JSON.stringify(r));
    assert.deepEqual([rec(r.error).name, rec(r.error).message], ['LaunchBindingFailed', 'launch-binding-failed']);
    assert.equal(h.runner.launches.length, 0);
    assert.equal(h.source.bound.size, 0, '部分的に記録された分も破棄される');
    assert.deepEqual(h.source.events, ['bind', 'unbind']);
    assertNothingLeaked(h, 'task-r43-bind');
    // 起動中の印が残っていない: 同じタスクを（記録が成功する構成で）再び dispatch できる
    h.source.bindThrows = false;
    const again = await h.service.callTool('dispatch_task', { runId: p.runId, taskId: 'task-r43-bind', planId: p.planId, idempotencyKey: 'task-r43-bind-key-2', packet: packet('task-r43-bind') });
    assert.equal(again.launched, true, JSON.stringify(again));
    h.storage.close();
  });

  it('R4-3: 1 つのソースの破棄（unbind）が例外を投げても、残りのソースの破棄を続ける', async () => {
    const first = new HookedSource('synthetic-hooked-1');
    const second = new HookedSource('synthetic-hooked-2');
    first.unbindThrows = true;
    second.bindThrows = true;
    const h = build({ sources: [first, second] });
    const p = await planOf(h, 'task-r43-unbind');
    const r = await dispatchOf(h, 'task-r43-unbind', p);
    assert.equal(r.reason, 'PRE_LAUNCH_REJECTED', JSON.stringify(r));
    assert.equal(rec(r.error).name, 'LaunchBindingFailed');
    assert.deepEqual(first.events, ['bind', 'unbind'], '先のソースの破棄が例外でも');
    assert.deepEqual(second.events, ['bind', 'unbind'], '後のソースの破棄は続く');
    assert.equal(first.bound.size + second.bound.size, 0);
    assert.equal(h.runner.launches.length, 0);
    assertNothingLeaked(h, 'task-r43-unbind');
    h.storage.close();
  });
});

// ---------------------------------------------------------------------------
// AO-016 R4-4: T3 のスレッド ID（externalRunId）は照合キーとして平文で保持する（信頼境界の例外）
// ---------------------------------------------------------------------------

describe('R4-4: externalRunId（T3 のスレッド ID）は照合キーとして生のまま保持するが、同じ流れの他の観測値は保持しない', () => {
  const THREAD_ID = 'mcp:thread-0123abcd';
  const M_PROVIDER = 'THREADOBSPROVIDERMARKER99abcdef01';
  const M_MODEL = 'THREADOBSMODELMARKER99abcdef012345';
  const M_MODE = 'THREADOBSMODEMARKER99abcdef0123456';
  const MARKERS = [M_PROVIDER, M_MODEL, M_MODE];

  class ThreadRunner extends MockRunner {
    override launch(request: AgentLaunchRequest): Promise<AgentLaunchResult> {
      return super.launch(request).then((base) => ({
        ...base,
        externalRunId: THREAD_ID,
        observedRoute: { providerInstanceId: M_PROVIDER, modelId: M_MODEL, reasoningEffort: 'high' } as RouteKey,
        observedModel: { providerInstanceId: M_PROVIDER, modelId: M_MODEL },
        routeCheck: 'mismatched',
        observedRuntimeMode: M_MODE,
      }));
    }
  }

  it('threadId は意図の外部実行 ID として DB に平文で残り応答にも返る（照合キー）。実ルート・モデル・権限モードのマーカーはどこにも残らない', async () => {
    const h = harness({ runner: new ThreadRunner(), routes: [routerRoute(ROUTE_A)] });
    const planned = await h.service.callTool('plan_task', planArgs('task-r44-thread', { task: { runtimeMode: 'full-access' } }));
    assert.equal(planned.outcome, 'selected', JSON.stringify(planned));
    const dispatched = await dispatch(h, str(planned.runId), 'task-r44-thread', str(planned.planId), 'r44-thread-key');
    assert.equal(dispatched.launched, true, JSON.stringify(dispatched));
    assert.equal(dispatched.halted, true, '不一致は検知され Run は停止する（観測値は検証にだけ使う）');
    assert.equal(dispatched.externalRunId, THREAD_ID);
    assert.equal(rec(dispatched.intent).externalRunId, THREAD_ID);
    assert.equal(h.storage.dispatchIntents.getByIdempotencyKeyHash(str(rec(dispatched.intent).idempotencyKeyHash))?.externalRunId, THREAD_ID);

    const status = h.service.getRunStatus({ runId: planned.runId });
    const openDb = dbBytes(h.dbPath);
    assert.ok(openDb.includes(THREAD_ID), 'threadId は照合キーとして平文で保持される（秘密値ではない）');
    for (const marker of MARKERS) {
      assert.ok(!openDb.includes(marker), `db leaked ${marker}`);
      assert.ok(!JSON.stringify(dispatched).includes(marker), `dispatch leaked ${marker}`);
      assert.ok(!JSON.stringify(status).includes(marker), `status leaked ${marker}`);
    }
    h.storage.close();
  });
});

// ---------------------------------------------------------------------------
// AO-016 R3-2: 外部観測値（実ルート・部分観測・権限モード）の共通サニタイズ（サービス境界）
// ---------------------------------------------------------------------------

describe('R3-2: サービスは外部観測値（実ルート・部分観測モデル・権限モード・不正な推論強度）を生のまま返さず永続化しない', () => {
  const M_PROVIDER = 'OBSERVEDPROVIDERMARKER88abcdef01';
  const M_MODEL = 'OBSERVEDMODELMARKER88abcdef012345';
  const M_EFFORT = 'OBSERVEDEFFORTMARKER88abcdef0123';
  const M_MODE = 'OBSERVEDMODEMARKER88abcdef012345';
  const MARKERS = [M_PROVIDER, M_MODEL, M_EFFORT, M_MODE];

  /** 実行ごとに台本どおりの外部観測を返すランナー。 */
  class ObservedRunner extends MockRunner {
    result: Partial<AgentLaunchResult> = {};
    override launch(request: AgentLaunchRequest): Promise<AgentLaunchResult> {
      return super.launch(request).then((base) => ({ ...base, ...this.result }));
    }
  }

  function assertClean(label: string, text: string): void {
    for (const marker of MARKERS) assert.ok(!text.includes(marker), `${label} leaked ${marker}`);
  }

  const mismatchRoute = (extra: Record<string, unknown> = {}): RouteKey => ({ providerInstanceId: M_PROVIDER, modelId: M_MODEL, reasoningEffort: 'high', ...extra }) as RouteKey;

  async function runCase(result: Partial<AgentLaunchResult>, runtimeMode?: string): Promise<{ h: Harness; dispatched: MochiyaToolResult; status: MochiyaToolResult }> {
    const runner = new ObservedRunner();
    runner.result = result;
    const h = harness({ runner, routes: [routerRoute(ROUTE_A)] });
    const planned = await h.service.callTool('plan_task', planArgs('task-r32-svc', runtimeMode === undefined ? {} : { task: { runtimeMode } }));
    assert.equal(planned.outcome, 'selected', JSON.stringify(planned));
    const dispatched = await dispatch(h, str(planned.runId), 'task-r32-svc', str(planned.planId), 'r32-svc-key');
    const status = h.service.getRunStatus({ runId: planned.runId });
    return { h, dispatched, status };
  }

  it('完全な実ルート（provider・model がマーカー）: ラベルはハッシュ、検知・停止は働き、応答・全テーブル・WAL に残らない', async () => {
    const { h, dispatched, status } = await runCase({ observedRoute: mismatchRoute() });
    assert.equal(dispatched.halted, true);
    assert.equal(dispatched.reason, 'ROUTE_MISMATCH_HALTED');
    assert.match(JSON.stringify(status.decisions), /"routeId":"obs_[0-9a-f]{32}::obs_[0-9a-f]{32}::high"/);
    assert.match(JSON.stringify(status.checkpoints), /executed=obs_[0-9a-f]{32}::obs_[0-9a-f]{32}::high/);
    assertClean('dispatch', JSON.stringify(dispatched));
    assertClean('status', JSON.stringify(status));
    assertClean('db (open, incl. WAL)', dbBytes(h.dbPath));
    h.storage.close();
    assertClean('db (closed)', dbBytes(h.dbPath));
  });

  it('推論強度がマーカー（スキーマ違反の観測ルート）: invalid-observed-route として不一致扱い。値はどこにも残らない', async () => {
    const { h, dispatched, status } = await runCase({ observedRoute: mismatchRoute({ providerInstanceId: 'provider-a', modelId: 'model-a', reasoningEffort: M_EFFORT }) });
    assert.equal(dispatched.halted, true, JSON.stringify(dispatched));
    assert.match(JSON.stringify(status.checkpoints), /executed=invalid-observed-route/);
    assertClean('dispatch', JSON.stringify(dispatched));
    assertClean('status', JSON.stringify(status));
    assertClean('db (open, incl. WAL)', dbBytes(h.dbPath));
    h.storage.close();
  });

  it('部分観測（observedModel のみ）: ラベル provider::model::unobserved も許可リスト外はハッシュ', async () => {
    const { h, dispatched, status } = await runCase({ observedRoute: null, observedModel: { providerInstanceId: M_PROVIDER, modelId: 'model-a' }, routeCheck: 'mismatched' });
    assert.equal(dispatched.halted, true);
    assert.match(JSON.stringify(status.checkpoints), /executed=obs_[0-9a-f]{32}::model-a::unobserved/);
    assertClean('status', JSON.stringify(status));
    assertClean('db (open, incl. WAL)', dbBytes(h.dbPath));
    h.storage.close();
  });

  it('権限モードがマーカー: 未知の権限モードとして停止し（runtime-mode-unknown）、値は残らない', async () => {
    const { h, dispatched, status } = await runCase({ observedRoute: ROUTE_A, observedRuntimeMode: M_MODE }, 'full-access');
    assert.equal(dispatched.halted, true, JSON.stringify(dispatched));
    assert.match(JSON.stringify(status.checkpoints), /runtimeMode=runtime-mode-unknown/);
    assertClean('dispatch', JSON.stringify(dispatched));
    assertClean('status', JSON.stringify(status));
    assertClean('db (open, incl. WAL)', dbBytes(h.dbPath));
    h.storage.close();
  });

  it('再起動後の照合の応答（reconciliations）: 観測した provider / model / 権限モードのマーカーを返さず、不一致は検知して停止する', async () => {
    const runner = new MockRunner('throw');
    const h = harness({ runner, routes: [routerRoute(ROUTE_A)] });
    const planned = await h.service.planTask(planArgs('task-r32-rec'));
    const lost = await h.service.dispatchTask({ runId: planned.runId, taskId: 'task-r32-rec', planId: planned.planId, idempotencyKey: 'r32-rec-key', packet: packet('task-r32-rec') });
    assert.equal(lost.reason, 'LAUNCH_OUTCOME_UNKNOWN');
    const keyHash = str(rec(lost.intent).idempotencyKeyHash);
    runner.lookupResults.set(keyHash, {
      found: true,
      externalRunId: 'ext-r32',
      state: 'running',
      observedRoute: mismatchRoute(),
      observedModel: { providerInstanceId: M_PROVIDER, modelId: M_MODEL },
      routeCheck: 'mismatched',
      observedRuntimeMode: M_MODE,
    });
    const recov = await h.service.recoverOnRestart();
    assert.deepEqual(recov.haltedRuns, [str(planned.runId)]);
    const text = JSON.stringify(recov);
    assertClean('recovery response', text);
    assert.match(text, /obs_[0-9a-f]{32}/);
    const status = h.service.getRunStatus({ runId: planned.runId });
    assertClean('recovery status', JSON.stringify(status));
    assertClean('recovery db (open, incl. WAL)', dbBytes(h.dbPath));
    h.storage.close();
  });
});

// ---------------------------------------------------------------------------
// AO-016 R5: Run 単位の直列化（同じ Run の状態変更ツールは互いに割り込まない）と再起動照合の全体排他
// ---------------------------------------------------------------------------

describe('R5: 同じ Run の dispatch / cancel / replan / report は直列化され、異なる Run は並行に進み、再起動照合は進行中の操作と交わらない', () => {
  interface Deferred {
    promise: Promise<void>;
    resolve: () => void;
  }
  const deferred = (): Deferred => {
    let resolve!: () => void;
    const promise = new Promise<void>((r) => (resolve = r));
    return { promise, resolve };
  };
  /** 保留中の操作が（ロック待ちのまま）進まないことを確かめるため、マクロタスクを何度か回す。 */
  const settle = async (): Promise<void> => {
    for (let i = 0; i < 25; i += 1) await new Promise<void>((r) => setImmediate(r));
  };
  /** 完了したかを後から観測できる Promise（完了までは `done === false`）。 */
  const tracked = <T>(promise: Promise<T>): { promise: Promise<T>; done: () => boolean } => {
    let finished = false;
    const wrapped = promise.finally(() => void (finished = true));
    wrapped.catch(() => undefined);
    return { promise: wrapped, done: () => finished };
  };

  /** 世代を進めない観測ソース。`observe()` の n 回目（通算）に台本のフックを走らせる（待機・失敗を作る）。 */
  class R5Source implements ObservingQuotaSource {
    readonly selfThrottled = true as const;
    readonly sourceId = 'synthetic-r5';
    readonly instanceKey = POOL;
    observes = 0;
    readonly hooks = new Map<number, () => Promise<void>>();
    async observe(): Promise<QuotaObservation> {
      this.observes += 1;
      const hook = this.hooks.get(this.observes);
      if (hook !== undefined) await hook();
      const windowOf = (windowId: string, kind: QuotaWindow['kind']): QuotaWindow => ({ ...win(windowId, 90, kind), observedAt: T0 });
      return {
        generation: 1,
        snapshots: [
          {
            snapshotId: `snap-r5-${this.observes}`,
            poolId: POOL,
            planEpoch: 0,
            observedPlanIdentity: null,
            observedAt: T0,
            source: 'synthetic-source',
            completeness: 'full',
            schemaStatus: 'ok',
            windows: [windowOf('session', 'session'), windowOf('weekly_all', 'weekly')],
            errors: [],
          },
        ],
      };
    }

    fetchSnapshots(): Promise<PoolSnapshot[]> {
      return this.observe().then((o) => o.snapshots);
    }

    bindLaunchObservation(): void {}
    unbindLaunchObservation(): void {}
  }

  /** 起動・照合を台本で止められるランナー。起動済みのスレッドは `lookup` で（実在するランナーと同様に）見つかる。 */
  class R5Runner extends MockRunner {
    spawns = 0;
    lookupCalls = 0;
    launchGates = new Map<string, Promise<void>>();
    lookupGate: Promise<void> | null = null;
    lookupThrows = false;
    readonly externalByHash = new Map<string, string>();

    override async launch(request: AgentLaunchRequest): Promise<AgentLaunchResult> {
      this.spawns += 1;
      const gate = this.launchGates.get(request.taskId);
      if (gate !== undefined) await gate;
      const result = await super.launch(request);
      this.externalByHash.set(request.idempotencyKeyHash, result.externalRunId);
      return result;
    }

    override async lookup(idempotencyKeyHash: string): Promise<AgentLookupResult> {
      this.lookupCalls += 1;
      if (this.lookupGate !== null) await this.lookupGate;
      if (this.lookupThrows) throw new Error('lookup failed');
      const externalRunId = this.externalByHash.get(idempotencyKeyHash);
      return externalRunId === undefined
        ? { found: false, externalRunId: null, state: 'unknown', observedRoute: null }
        : { found: true, externalRunId, state: 'running', observedRoute: ROUTE_A };
    }
  }

  function build(options: { behavior?: LaunchBehavior } = {}) {
    const storage = new SqliteStorage({ dbPath: join(tempDir('r5 serialize'), 'state db.sqlite') });
    const source = new R5Source();
    const runner = new R5Runner(options.behavior ?? 'ok');
    const flags = { throwSources: false };
    const service = new MochiyaOrchestratorService({
      storage,
      policy,
      models: MODELS,
      runner,
      quotaSources: [source],
      launchQuotaSources: () => {
        if (flags.throwSources) throw new Error('launch source resolution failed');
        return [source];
      },
      catalog: catalogOf([routerRoute(ROUTE_A)]),
      now: () => new Date(Date.parse(T0) + 2000),
    });
    return { storage, source, runner, flags, service };
  }
  type Built = ReturnType<typeof build>;

  const planOf = async (h: Built, taskId: string, runId?: string): Promise<{ runId: string; planId: string }> => {
    const planned = await h.service.callTool('plan_task', planArgs(taskId, { refreshQuota: true, ...(runId === undefined ? {} : { runId }) }));
    assert.equal(planned.outcome, 'selected', JSON.stringify(planned));
    return { runId: str(planned.runId), planId: str(planned.planId) };
  };
  const dispatchOf = (h: Built, taskId: string, p: { runId: string; planId: string }, key = `${taskId}-key`): Promise<MochiyaToolResult> =>
    h.service.callTool('dispatch_task', { runId: p.runId, taskId, planId: p.planId, idempotencyKey: key, packet: packet(taskId) });
  const cancelOf = (h: Built, runId: string): Promise<MochiyaToolResult> => h.service.callTool('cancel_run', { runId });
  const reportOf = (h: Built, runId: string, taskId: string, attemptId: string, outcome: 'completed' | 'failed' = 'completed'): Promise<MochiyaToolResult> =>
    h.service.callTool('report_result', {
      runId,
      taskId,
      attemptId,
      outcome,
      externalTerminationConfirmed: true,
      ...(outcome === 'completed' ? { evidence: { checks: [{ name: 'unit', result: 'pass' }] } } : { failure: { status: 'failed' } }),
    });
  const attemptIdOf = (r: MochiyaToolResult): string => str(rec(r.attempt).attemptId);
  const openReservations = (h: Built) => h.storage.quota.listReservationsByStatus(['held', 'claimed', 'active', 'unknown_outcome']);

  it('R5-1 再現（B が先）: 取消の開始前に B が再取得中なら、取消は B の完了を待ち、B は取消の前に完全に起動する。取消は A・B の両方を取り消し、スロットを残さない', async () => {
    const h = build();
    const pa = await planOf(h, 'task-a');
    const pb = await planOf(h, 'task-b', pa.runId);
    const a = await dispatchOf(h, 'task-a', pa);
    assert.equal(a.launched, true, JSON.stringify(a));

    // B は予約の前の再取得で止まる
    const gateB = deferred();
    h.source.hooks.set(h.source.observes + 1, () => gateB.promise);
    const observesBefore = h.source.observes;
    const bP = tracked(dispatchOf(h, 'task-b', pb));
    await settle();
    assert.equal(h.source.observes, observesBefore + 1, 'B は再取得の途中');

    // 取消を開始する（A の照合も止める）。取消は B のロック待ちで、A の照合にはまだ入っていない
    const lookupGate = deferred();
    h.runner.lookupGate = lookupGate.promise;
    const cancelP = tracked(cancelOf(h, pa.runId));
    await settle();
    assert.equal(h.runner.lookupCalls, 0, '取消は B の完了を待っている（A の照合へ入っていない）');
    assert.equal(cancelP.done(), false);

    gateB.resolve();
    const b = await bP.promise;
    assert.equal(b.launched, true, '取消の開始前に始まっていた B は、取消の前に完全に起動する');
    assert.equal(h.runner.spawns, 2);
    await settle();
    assert.ok(h.runner.lookupCalls >= 1, '取消は B の完了後に A の照合へ入る');
    assert.equal(cancelP.done(), false);
    lookupGate.resolve();
    const c = await cancelP.promise;

    assert.equal(c.ok, true, JSON.stringify(c));
    assert.equal(c.runStatus, 'CANCELLED');
    assert.equal(rec(c).unresolvedIntents instanceof Array && (c.unresolvedIntents as unknown[]).length, 0, JSON.stringify(c));
    assert.deepEqual([...(c.cancelledIntents as string[])].sort(), [str(rec(a.intent).intentId), str(rec(b.intent).intentId)].sort());
    assert.deepEqual(c.heldSlots, []);
    assert.deepEqual([...h.runner.cancels].sort(), ['ext-1', 'ext-2']);
    assert.deepEqual(openReservations(h), []);
    assert.deepEqual(h.storage.quota.listSlots('held'), []);
    assert.equal(h.storage.runs.get(pa.runId)?.status, 'CANCELLED');
    h.storage.close();
  });

  it('R5-1 再現（取消が先）: 取消が A の照合で止まっている間に始まった B は、再取得にも入らずに待ち、取消の後は事前に拒否される（取消の開始後に起動しない・スロットを残さない）', async () => {
    const h = build();
    const pa = await planOf(h, 'task-a');
    const pb = await planOf(h, 'task-b', pa.runId);
    const a = await dispatchOf(h, 'task-a', pa);
    assert.equal(a.launched, true, JSON.stringify(a));

    const lookupGate = deferred();
    h.runner.lookupGate = lookupGate.promise;
    const cancelP = tracked(cancelOf(h, pa.runId));
    await settle();
    assert.equal(h.runner.lookupCalls, 1, '取消は A の照合で止まっている');

    const observesBefore = h.source.observes;
    const bP = tracked(dispatchOf(h, 'task-b', pb));
    await settle();
    assert.equal(bP.done(), false, 'B は取消の完了を待つ');
    assert.equal(h.source.observes, observesBefore, 'B は再取得・予約・クレームのどれにも入っていない（ロック待ちは予約もスロットも持たない）');
    assert.deepEqual(h.storage.attempts.listByTask('task-b'), []);

    lookupGate.resolve();
    const c = await cancelP.promise;
    const b = await bP.promise;
    assert.equal(c.ok, true, JSON.stringify(c));
    assert.equal(c.runStatus, 'CANCELLED');
    assert.deepEqual(c.cancelledIntents, [str(rec(a.intent).intentId)]);
    assert.deepEqual(c.unresolvedIntents, []);
    assert.deepEqual(c.heldSlots, []);
    assert.equal(b.launched, false);
    assert.equal(b.reason, 'PLAN_INVALIDATED', JSON.stringify(b));
    assert.equal(h.runner.spawns, 1, '取消の開始後に外部起動しない');
    assert.deepEqual(h.storage.attempts.listByTask('task-b'), []);
    assert.deepEqual(openReservations(h), []);
    assert.deepEqual(h.storage.quota.listSlots('held'), []);
    h.storage.close();
  });

  it('同じ Run の report_result は、起動の途中（ランナー呼出し中）の dispatch が終わるまで待ち、その後に確定する', async () => {
    const h = build();
    const pa = await planOf(h, 'task-a');
    const pb = await planOf(h, 'task-b', pa.runId);
    const a = await dispatchOf(h, 'task-a', pa);
    assert.equal(a.launched, true, JSON.stringify(a));
    const order: string[] = [];

    const gateB = deferred();
    h.runner.launchGates.set('task-b', gateB.promise);
    const bP = tracked(dispatchOf(h, 'task-b', pb).then((r) => (order.push('dispatch-b'), r)));
    await settle();
    assert.equal(h.runner.spawns, 2, 'B はランナー呼出し中');
    const reportP = tracked(reportOf(h, pa.runId, 'task-a', attemptIdOf(a)).then((r) => (order.push('report-a'), r)));
    await settle();
    assert.equal(reportP.done(), false, 'report_result は B の起動が終わるまで待つ');

    gateB.resolve();
    const [b, report] = await Promise.all([bP.promise, reportP.promise]);
    assert.deepEqual(order, ['dispatch-b', 'report-a']);
    assert.equal(b.launched, true, JSON.stringify(b));
    assert.equal(report.ok, true, JSON.stringify(report));
    assert.equal(report.finalized, true);
    assert.equal(rec(report.intent).status, 'RECONCILED_COMPLETED');
    assert.equal(rec(b.intent).status, 'DISPATCHED');
    assert.equal(h.storage.runs.get(pa.runId)?.status, 'RUNNING', 'B が実行中なので Run はまだ完了しない');
    h.storage.close();
  });

  it('同じ Run の replan_task は、起動の途中の dispatch が終わるまで待つ。replan による計画の失効（plan-invalidated）は、その後の dispatch を PLAN_INVALIDATED で拒否する（待っていた dispatch も同様）', async () => {
    const h = build();
    // T1 は計画を 2 つ持つ（最初の計画で起動し、再計画後の再試行に 2 つ目を使う）。T2 は別のタスク
    const p1 = await planOf(h, 'task-t1');
    const p1b = await planOf(h, 'task-t1', p1.runId);
    const p2 = await planOf(h, 'task-t2', p1.runId);
    const first = await dispatchOf(h, 'task-t1', p1);
    assert.equal(first.launched, true, JSON.stringify(first));

    const gate2 = deferred();
    h.runner.launchGates.set('task-t2', gate2.promise);
    const order: string[] = [];
    const t2 = tracked(dispatchOf(h, 'task-t2', p2).then((r) => (order.push('dispatch-t2'), r)));
    await settle();
    assert.equal(h.runner.spawns, 2);
    // キュー: [T2 の起動（保持中）, T1 の replan, T1 の再試行（2 つ目の計画）]
    const replanP = tracked(
      h.service.callTool('replan_task', { runId: p1.runId, taskId: 'task-t1', attemptId: attemptIdOf(first), signal: { errorCode: 'rate_limit_exceeded' }, externalTerminationConfirmed: true }).then((r) => (order.push('replan-t1'), r)),
    );
    const retry = tracked(dispatchOf(h, 'task-t1', p1b, 'task-t1-retry-key').then((r) => (order.push('dispatch-t1-retry'), r)));
    await settle();
    assert.equal(replanP.done(), false, 'replan_task は T2 の起動が終わるまで待つ');
    assert.equal(retry.done(), false);

    gate2.resolve();
    const [t2r, replan, retried] = await Promise.all([t2.promise, replanP.promise, retry.promise]);
    assert.deepEqual(order, ['dispatch-t2', 'replan-t1', 'dispatch-t1-retry'], 'FIFO');
    assert.equal(t2r.launched, true, JSON.stringify(t2r));
    assert.equal(replan.ok, true, JSON.stringify(replan));
    assert.equal(replan.runTransition, 'REPLAN', JSON.stringify(replan));
    assert.equal(retried.launched, false);
    assert.equal(retried.reason, 'PLAN_INVALIDATED', JSON.stringify(retried));
    assert.match(str(retried.invalidatedReason), /^replan:/);
    assert.equal(h.runner.spawns, 2, '再試行は外部起動しない');
    h.storage.close();
  });

  it('plan_task（dryRun でない・既存の Run）は同じ Run のロックの下で実行され、dryRun は待たない', async () => {
    const h = build();
    const pa = await planOf(h, 'task-a');
    const gate = deferred();
    h.runner.launchGates.set('task-a', gate.promise);
    const aP = tracked(dispatchOf(h, 'task-a', pa));
    await settle();
    assert.equal(h.runner.spawns, 1);

    const dry = await h.service.callTool('plan_task', planArgs('task-dry', { runId: pa.runId, dryRun: true }));
    assert.equal(dry.ok, true, 'dryRun は DB を変更しないのでロックを待たない');
    const planP = tracked(h.service.callTool('plan_task', planArgs('task-c', { runId: pa.runId })));
    await settle();
    assert.equal(planP.done(), false, 'Run を変更する plan_task は起動の途中の dispatch が終わるまで待つ');
    assert.equal(h.storage.tasks.get('task-c'), null);

    gate.resolve();
    const [a, planned] = await Promise.all([aP.promise, planP.promise]);
    assert.equal(a.launched, true, JSON.stringify(a));
    assert.equal(planned.outcome, 'selected', JSON.stringify(planned));
    assert.notEqual(h.storage.tasks.get('task-c'), null);
    h.storage.close();
  });

  it('異なる Run の dispatch は並行に進む（全体の直列化はしない）: Run 1 がランナー呼出しで止まっていても Run 2 は起動を完了する', async () => {
    const h = build();
    const p1 = await planOf(h, 'task-run1');
    const p2 = await planOf(h, 'task-run2');
    assert.notEqual(p1.runId, p2.runId);
    const gate = deferred();
    h.runner.launchGates.set('task-run1', gate.promise);
    const d1 = tracked(dispatchOf(h, 'task-run1', p1));
    await settle();
    assert.equal(h.runner.spawns, 1);
    assert.equal(d1.done(), false);

    const r2 = await dispatchOf(h, 'task-run2', p2);
    assert.equal(r2.launched, true, JSON.stringify(r2));
    assert.equal(d1.done(), false, 'Run 1 はまだ止まっている');
    assert.equal(h.runner.spawns, 2);

    gate.resolve();
    const r1 = await d1.promise;
    assert.equal(r1.launched, true, JSON.stringify(r1));
    h.storage.close();
  });

  it('R5-3 再現（dispatch が先）: 起動前の再検証の最中に recoverOnRestart を始めても、照合は dispatch の完了を待つ。意図は照合に触られず、dispatch は起動を完了し、タスクは詰まらない', async () => {
    const h = build();
    const p = await planOf(h, 'task-r53');
    // plan(1) の後: dispatch の再取得(2) → 起動直前の再検証(3)。3 回目で止める（クレーム済みの意図 INTENT_RECORDED がある）
    const gate = deferred();
    h.source.hooks.set(h.source.observes + 2, () => gate.promise);
    const dP = tracked(dispatchOf(h, 'task-r53', p));
    await settle();
    assert.equal(h.storage.dispatchIntents.listByStatus('INTENT_RECORDED').length, 1, '前提: 起動途中の意図がある');

    const recoverP = tracked(h.service.recoverOnRestart());
    await settle();
    assert.equal(recoverP.done(), false, '照合は進行中の dispatch の完了を待つ');
    assert.equal(h.runner.lookupCalls, 0, '起動途中の意図を照合（lookup）しない');

    gate.resolve();
    const d = await dP.promise;
    const report = await recoverP.promise;
    assert.equal(d.launched, true, JSON.stringify(d));
    assert.equal(h.runner.spawns, 1);
    assert.equal(rec(d.intent).status, 'DISPATCHED');
    assert.equal(report.relaunched, 0);
    // 詰まっていない: 照合後も意図は DISPATCHED のまま、結果の報告でタスクを確定できる
    assert.equal(h.storage.dispatchIntents.listByStatus('UNKNOWN_OUTCOME').length, 0);
    const done = await reportOf(h, p.runId, 'task-r53', attemptIdOf(d));
    assert.equal(done.finalized, true, JSON.stringify(done));
    assert.equal(h.storage.runs.get(p.runId)?.status, 'SUCCEEDED');
    h.storage.close();
  });

  it('R5-3（dispatch が事前拒否で終わる場合）: 再検証が失敗して拒否された後に照合が走っても、意図は取消のまま残り、同じタスクを再び dispatch できる（詰まらない）', async () => {
    const h = build();
    const p = await planOf(h, 'task-r53-reject');
    const gate = deferred();
    h.source.hooks.set(h.source.observes + 2, async () => {
      await gate.promise;
      throw new Error('probe failed during revalidation');
    });
    const dP = tracked(dispatchOf(h, 'task-r53-reject', p));
    await settle();
    const recoverP = tracked(h.service.recoverOnRestart());
    await settle();
    assert.equal(recoverP.done(), false);
    assert.equal(h.runner.lookupCalls, 0);

    gate.resolve();
    const d = await dP.promise;
    const report = await recoverP.promise;
    assert.equal(d.reason, 'PRE_LAUNCH_REJECTED', JSON.stringify(d));
    assert.equal(rec(d.intent).status, 'CANCELLED');
    assert.equal(report.inspected, 0, '照合が見る未解決の意図はない');
    assert.equal(h.storage.dispatchIntents.listByStatus('UNKNOWN_OUTCOME').length, 0);
    const attempts = h.storage.attempts.listByTask('task-r53-reject');
    assert.ok(attempts.every((a) => a.endedAt !== null), JSON.stringify(attempts));
    assert.deepEqual(openReservations(h), []);
    // 同じタスクを（別の冪等キーで）再び起動できる
    const again = await dispatchOf(h, 'task-r53-reject', p, 'task-r53-reject-key-2');
    assert.equal(again.launched, true, JSON.stringify(again));
    h.storage.close();
  });

  it('再起動照合が先: 照合が実行中の間に始まった dispatch は、照合の完了まで再取得・予約・外部起動のどれにも入らず、完了後に通常どおり起動する', async () => {
    const h = build({ behavior: 'throw' });
    const pu = await planOf(h, 'task-unknown');
    const lost = await dispatchOf(h, 'task-unknown', pu);
    assert.equal(lost.reason, 'LAUNCH_OUTCOME_UNKNOWN', JSON.stringify(lost));
    h.runner.behavior = 'ok';
    const py = await planOf(h, 'task-y');

    const lookupGate = deferred();
    h.runner.lookupGate = lookupGate.promise;
    const recoverP = tracked(h.service.recoverOnRestart());
    await settle();
    assert.equal(h.runner.lookupCalls, 1, '照合は未解決の意図の照合で止まっている');

    const observesBefore = h.source.observes;
    const spawnsBefore = h.runner.spawns;
    const dP = tracked(dispatchOf(h, 'task-y', py));
    await settle();
    assert.equal(dP.done(), false, 'dispatch は照合の完了を待つ');
    assert.equal(h.source.observes, observesBefore);
    assert.equal(h.runner.spawns, spawnsBefore);
    assert.deepEqual(h.storage.attempts.listByTask('task-y'), []);

    lookupGate.resolve();
    const report = await recoverP.promise;
    const d = await dP.promise;
    assert.equal(report.inspected, 1);
    assert.equal(d.launched, true, JSON.stringify(d));
    assert.equal(h.runner.spawns, spawnsBefore + 1);
    h.storage.close();
  });

  it('ロックは例外でも解放される: 外へ例外が出た dispatch の後も、同じ Run の（すでに待っていた）操作・新しい操作・再起動照合が進む', async () => {
    const h = build();
    const pa = await planOf(h, 'task-ex-a');
    const pb = await planOf(h, 'task-ex-b', pa.runId);

    // 使用量ソースの解決（プローブの用意）が例外を投げる: dispatch の本体から外へ出る
    h.flags.throwSources = true;
    await assert.rejects(h.service.dispatchTask({ runId: pa.runId, taskId: 'task-ex-a', planId: pa.planId, idempotencyKey: 'task-ex-a-key', packet: packet('task-ex-a') }), /launch source resolution failed/);
    h.flags.throwSources = false;

    // 例外になる dispatch と、それを待つ別の操作を同じ tick で始める
    h.flags.throwSources = true;
    const failing = dispatchOf(h, 'task-ex-b', pb, 'task-ex-b-key');
    const waiting = cancelOf(h, 'run-does-not-exist');
    const failed = await failing;
    h.flags.throwSources = false;
    assert.equal(failed.ok, false);
    assert.equal(rec(failed.error).message, 'launch source resolution failed');
    assert.equal((await waiting).reason, 'RUN_NOT_FOUND');

    // 同じ Run は使える（ロックが残っていない）
    const ok = await dispatchOf(h, 'task-ex-a', pa, 'task-ex-a-key-2');
    assert.equal(ok.launched, true, JSON.stringify(ok));

    // 同じ Run の取消（A の起動を取り消して枠を空ける）
    const cancelled = await cancelOf(h, pa.runId);
    assert.equal(cancelled.ok, true, JSON.stringify(cancelled));

    // ランナーの応答喪失・照合の例外でも後続の操作は進む
    h.runner.behavior = 'throw';
    const pc = await planOf(h, 'task-ex-c');
    const lost = await dispatchOf(h, 'task-ex-c', pc);
    assert.equal(lost.reason, 'LAUNCH_OUTCOME_UNKNOWN', JSON.stringify(lost));
    h.runner.lookupThrows = true;
    await h.service.recoverOnRestart().catch(() => undefined);
    // 照合の後も（全体ロックが解放され）別の Run を計画・起動できる
    h.runner.behavior = 'ok';
    h.runner.lookupThrows = false;
    const pz = await planOf(h, 'task-ex-z');
    const z = await dispatchOf(h, 'task-ex-z', pz);
    assert.equal(z.launched, true, JSON.stringify(z));
    h.storage.close();
  });
});

// ---------------------------------------------------------------------------
// AO-018: 照合で確定した結果と Task / Run の状態
// ---------------------------------------------------------------------------

describe('AO-018: 照合で完了が確定しても Run / Task が RUNNING のまま取り残されない', () => {
  interface Started {
    runId: string;
    taskId: string;
    attemptId: string;
    intentId: string;
    reservationId: string;
    hash: string;
  }

  /** 計画 → 起動までを行い、後続の再起動照合・報告に使う識別子を返す。 */
  async function start(h: Harness, taskId: string, extra: Record<string, unknown> = {}): Promise<Started> {
    const p = await selectedPlan(h, taskId, extra);
    const d = await dispatch(h, p.runId, taskId, p.planId, `key-${taskId}`);
    assert.equal(d.launched, true, JSON.stringify(d));
    assert.equal(h.storage.runs.get(p.runId)?.status, 'RUNNING');
    assert.equal(h.storage.tasks.get(taskId)?.status, 'RUNNING');
    return {
      runId: p.runId,
      taskId,
      attemptId: str(rec(d.attempt).attemptId),
      intentId: str(rec(d.intent).intentId),
      reservationId: str(rec(d.reservation).reservationId),
      hash: str(rec(d.intent).idempotencyKeyHash),
    };
  }

  /** 子が外部で終了していた状況の再起動: 同じ DB を開き直し、`lookup` の結果を与えて `recoverOnRestart()` を実行する。 */
  async function restartAndRecover(h: Harness, lookups: Array<[string, Partial<AgentLookupResult>]>): Promise<{ h2: Harness; report: Awaited<ReturnType<MochiyaOrchestratorService['recoverOnRestart']>> }> {
    h.storage.close();
    const runner2 = new MockRunner('ok');
    for (const [hash, result] of lookups) runner2.lookupResults.set(hash, { found: true, externalRunId: 'ext-recovered', state: 'completed', observedRoute: ROUTE_A, ...result });
    const h2 = harness({ dbPath: h.dbPath, runner: runner2, ingest: false });
    const report = await h2.service.recoverOnRestart();
    assert.equal(runner2.launches.length, 0, 'recovery must not relaunch');
    return { h2, report };
  }

  const reasons = (h: Harness, runId: string): string[] => h.storage.checkpoints.listByRun(runId).map((c) => c.reason);
  const statusOf = (h: Harness, runId: string, taskId: string): { run: string | undefined; task: string | undefined } => ({
    run: h.storage.runs.get(runId)?.status,
    task: h.storage.tasks.get(taskId)?.status,
  });
  const PASSING = { checks: [{ name: 'unit', result: 'pass' }], reviewed: true } as const;
  const report = (h: Harness, s: Started, outcome: 'completed' | 'failed' | 'cancelled', extra: Record<string, unknown> = {}): Promise<MochiyaToolResult> =>
    h.service.callTool('report_result', { runId: s.runId, taskId: s.taskId, attemptId: s.attemptId, outcome, externalTerminationConfirmed: true, ...extra });

  it('起動時の照合で完了が確定した Task は「検証待ち」として残り（成功扱いにしない）、report_result(証跡付き) で report_result 経由と同じ終端状態になる', async () => {
    const h = harness();
    // 対照: report_result 経由（正規の経路）
    const control = await start(h, 'task-ctl');
    const controlReport = await report(h, control, 'completed', { evidence: PASSING });
    assert.equal(controlReport.ok, true, JSON.stringify(controlReport));
    const controlStatus = statusOf(h, control.runId, control.taskId);
    assert.deepEqual(controlStatus, { run: 'SUCCEEDED', task: 'SUCCEEDED' });

    const s = await start(h, 'task-rec');
    const { h2, report: recovery } = await restartAndRecover(h, [[s.hash, { state: 'completed' }]]);
    // 照合は意図・attempt・予約・スロットを精算する（従来どおり）
    assert.equal(h2.storage.dispatchIntents.getByIdempotencyKeyHash(s.hash)?.status, 'RECONCILED_COMPLETED');
    assert.equal(h2.storage.attempts.get(s.attemptId)?.status, 'SUCCEEDED');
    assert.equal(h2.storage.quota.listReservationsByStatus(['settled']).some((r) => r.reservationId === s.reservationId), true);
    assert.equal(heldSlots(h2).filter((slot) => slot.taskId === s.taskId).length, 0);
    assert.equal(recovery.reconciliations.length, 1);
    // 証跡が無いので成功扱いにしない: Task・Run は RUNNING のまま、検証待ちが永続され、get_run_status にも出る
    assert.deepEqual(statusOf(h2, s.runId, s.taskId), { run: 'RUNNING', task: 'RUNNING' });
    assert.equal(reasons(h2, s.runId).filter((r) => r === 'result-awaiting-verification').length, 1);
    const status = await h2.service.callTool('get_run_status', { runId: s.runId });
    assert.deepEqual(status.awaitingVerification, [{ taskId: s.taskId, attemptId: s.attemptId }]);
    assert.deepEqual(h2.storage.approvals.listByRun(s.runId), []);
    // 再度の照合は何もしない（検証待ちのチェックポイントを重複して作らない）
    await h2.service.recoverOnRestart();
    assert.equal(reasons(h2, s.runId).filter((r) => r === 'result-awaiting-verification').length, 1);

    // 検証待ちの完了手順: 証跡なし・不合格の報告は何も進めず、合格の証跡付き報告で report_result 経由と同じ終端状態になる
    const noEvidence = await report(h2, s, 'completed');
    assert.equal(noEvidence.ok, false);
    assert.equal(noEvidence.reason, 'ALREADY_FINALIZED');
    assert.equal(noEvidence.awaitingVerification, true);
    const failing = await report(h2, s, 'completed', { evidence: { checks: [{ name: 'unit', result: 'fail' }] } });
    assert.equal(failing.ok, false);
    assert.deepEqual(statusOf(h2, s.runId, s.taskId), { run: 'RUNNING', task: 'RUNNING' });
    const done = await report(h2, s, 'completed', { evidence: PASSING });
    assert.equal(done.ok, true, JSON.stringify(done));
    assert.equal(done.replayed, true);
    assert.equal(done.qualityGate, 'passed');
    assert.deepEqual(statusOf(h2, s.runId, s.taskId), controlStatus);
    assert.equal(rec(done.attempt).status, 'SUCCEEDED');
    assert.deepEqual((await h2.service.callTool('get_run_status', { runId: s.runId })).awaitingVerification, []);
    // 冪等: 完了後の再報告は拒否され、何も変わらない
    const again = await report(h2, s, 'completed', { evidence: PASSING });
    assert.equal(again.ok, false);
    assert.equal(again.reason, 'ALREADY_FINALIZED');
    assert.deepEqual(statusOf(h2, s.runId, s.taskId), controlStatus);
    h2.storage.close();
  });

  it('取り残された既存データ（attempt SUCCEEDED・予約 settled・Task/Run RUNNING）は、一致する結果の report_result が冪等に前進させ、食い違う結果は拒否する', async () => {
    const h = harness();
    const s = await start(h, 'task-str');
    // 修正前の起動時照合が残した状態を直接再現する（意図 RECONCILED_COMPLETED / attempt SUCCEEDED / 予約・スロット精算済み、Task・Run は RUNNING）
    h.storage.transaction(() => {
      const at = T0;
      h.storage.dispatchIntents.updateStatus(s.intentId, 'RECONCILED_COMPLETED', at);
      h.storage.attempts.update(s.attemptId, { status: 'SUCCEEDED', endedAt: at, failureKind: null });
      h.service.quotaManager.settle(s.reservationId);
      h.storage.attempts.update(s.attemptId, { reservationStatus: 'settled' });
    });
    assert.deepEqual(statusOf(h, s.runId, s.taskId), { run: 'RUNNING', task: 'RUNNING' });
    assert.deepEqual((await h.service.callTool('get_run_status', { runId: s.runId })).awaitingVerification, [{ taskId: s.taskId, attemptId: s.attemptId }], '過去データも検証待ちとして導出される');

    // 食い違う結果（確定済みは完了）: 拒否され、何も変わらない
    for (const outcome of ['failed', 'cancelled'] as const) {
      const mismatch = await report(h, s, outcome);
      assert.equal(mismatch.ok, false, outcome);
      assert.equal(mismatch.reason, 'ALREADY_FINALIZED');
      assert.equal(mismatch.finalizedOutcome, 'completed');
      assert.deepEqual(statusOf(h, s.runId, s.taskId), { run: 'RUNNING', task: 'RUNNING' });
      assert.equal(h.storage.attempts.get(s.attemptId)?.status, 'SUCCEEDED');
    }
    // 終了未確認の報告は従来どおり何も終端化しない
    const unconfirmed = await report(h, s, 'completed', { externalTerminationConfirmed: false, evidence: PASSING });
    assert.equal(unconfirmed.finalized, false);
    assert.deepEqual(statusOf(h, s.runId, s.taskId), { run: 'RUNNING', task: 'RUNNING' });
    // 一致する結果でも証跡が不合格・不足なら前進しない
    assert.equal((await report(h, s, 'completed')).ok, false);
    assert.equal((await report(h, s, 'completed', { evidence: { checks: [{ name: 'unit', result: 'not-run' }] } })).ok, false);
    assert.deepEqual(statusOf(h, s.runId, s.taskId), { run: 'RUNNING', task: 'RUNNING' });
    // 一致する結果 + 合格の証跡: Task・Run が前進する
    const advanced = await report(h, s, 'completed', { evidence: PASSING });
    assert.equal(advanced.ok, true, JSON.stringify(advanced));
    assert.equal(advanced.reservationStatus, 'settled');
    assert.deepEqual(statusOf(h, s.runId, s.taskId), { run: 'SUCCEEDED', task: 'SUCCEEDED' });
    h.storage.close();
  });

  it('照合で失敗・取消が確定した結果と UNKNOWN_OUTCOME のままの結果は、自動で成功扱いにせず、成功の報告でも前進しない', async () => {
    const h = harness();
    const failed = await start(h, 'task-f');
    const cancelled = await start(h, 'task-c');
    const { h2 } = await restartAndRecover(h, [
      [failed.hash, { state: 'failed' }],
      [cancelled.hash, { state: 'cancelled' }],
    ]);
    // 照合できない（lookup が未発見）意図は別の DB で確かめる（同時起動の上限を超えないため）
    const hu = harness();
    const unknown = await start(hu, 'task-u');
    const { h2: h2u } = await restartAndRecover(hu, [[unknown.hash, { found: false, externalRunId: null, state: 'unknown', observedRoute: null }]]);
    assert.equal(h2.storage.dispatchIntents.getByIdempotencyKeyHash(failed.hash)?.status, 'RECONCILED_FAILED');
    assert.equal(h2.storage.dispatchIntents.getByIdempotencyKeyHash(cancelled.hash)?.status, 'CANCELLED');
    assert.equal(h2u.storage.dispatchIntents.getByIdempotencyKeyHash(unknown.hash)?.status, 'UNKNOWN_OUTCOME');
    for (const [hh, s] of [[h2, failed], [h2, cancelled], [h2u, unknown]] as const) {
      assert.deepEqual(statusOf(hh, s.runId, s.taskId), { run: 'RUNNING', task: 'RUNNING' }, s.taskId);
      assert.ok(!reasons(hh, s.runId).includes('result-awaiting-verification'), s.taskId);
      assert.deepEqual((await hh.service.callTool('get_run_status', { runId: s.runId })).awaitingVerification, [], s.taskId);
    }
    assert.equal(h2u.storage.attempts.get(unknown.attemptId)?.endedAt, null, 'UNKNOWN_OUTCOME の attempt は終了させない');
    // 失敗・取消が確定した attempt へ「完了」を報告しても Task / Run は前進しない
    for (const s of [failed, cancelled]) {
      const wrong = await report(h2, s, 'completed', { evidence: PASSING });
      assert.equal(wrong.ok, false, s.taskId);
      assert.equal(wrong.reason, 'ALREADY_FINALIZED');
      assert.deepEqual(statusOf(h2, s.runId, s.taskId), { run: 'RUNNING', task: 'RUNNING' }, s.taskId);
    }
    // 照合されていない意図への完了の報告は、従来どおり照合の経路（意図・attempt の確定）に入るだけで、Task の成功は証跡次第
    const viaReport = await report(h2u, unknown, 'completed');
    assert.equal(viaReport.ok, true);
    assert.equal(viaReport.qualityGate, 'incomplete');
    assert.deepEqual(statusOf(h2u, unknown.runId, unknown.taskId), { run: 'RUNNING', task: 'RUNNING' });
    h2.storage.close();
    h2u.storage.close();
  });

  it('G-RESULT が必要な Run（高リスク）は、再起動後の証跡付き報告でも VERIFYING で承認待ちに留まる（承認要否は永続された計画判定から復元する）', async () => {
    const highTier = (route: RouteKey): RouterRoute => ({
      ...routerRoute(route),
      profile: { tier: 4, capabilities: ['ui'], suitabilityPriors: { feature: 80 }, providerInstanceId: route.providerInstanceId },
    });
    const h = harness({ routes: [highTier(ROUTE_A), highTier(ROUTE_B)] });
    const highAnalysis = { ...analysis('task-hi'), risk: { level: 'high', floorReasons: ['sample-floor'] } };
    const p = await h.service.callTool('plan_task', { analysis: highAnalysis, environment: env() });
    assert.equal(p.outcome, 'selected', JSON.stringify(p));
    assert.ok((p.approvalGates as string[]).includes('G-RESULT'));
    const d = await dispatch(h, str(p.runId), 'task-hi', str(p.planId), 'key-task-hi');
    assert.equal(d.launched, true, JSON.stringify(d));
    const s: Started = {
      runId: str(p.runId),
      taskId: 'task-hi',
      attemptId: str(rec(d.attempt).attemptId),
      intentId: str(rec(d.intent).intentId),
      reservationId: str(rec(d.reservation).reservationId),
      hash: str(rec(d.intent).idempotencyKeyHash),
    };
    const { h2 } = await restartAndRecover(h, [[s.hash, { state: 'completed' }]]);
    assert.deepEqual(statusOf(h2, s.runId, s.taskId), { run: 'RUNNING', task: 'RUNNING' });
    const done = await report(h2, s, 'completed', { evidence: PASSING });
    assert.equal(done.ok, true, JSON.stringify(done));
    assert.deepEqual(statusOf(h2, s.runId, s.taskId), { run: 'VERIFYING', task: 'SUCCEEDED' });
    assert.equal(h2.storage.approvals.listByRun(s.runId).filter((a) => a.gate === 'G-RESULT' && a.status === 'pending').length, 1);
    h2.storage.close();
  });

  /** 照合で A が完了確定した後、同じ Run・Task を再計画して後続の attempt B を起動する（R1-1 の前提）。 */
  async function startFollowUp(h2: Harness, a: Started): Promise<Started> {
    const p = await selectedPlan(h2, a.taskId, { runId: a.runId });
    assert.equal(p.runId, a.runId);
    const d = await dispatch(h2, a.runId, a.taskId, p.planId, `key-${a.taskId}-b`);
    assert.equal(d.launched, true, JSON.stringify(d));
    return {
      runId: a.runId,
      taskId: a.taskId,
      attemptId: str(rec(d.attempt).attemptId),
      intentId: str(rec(d.intent).intentId),
      reservationId: str(rec(d.reservation).reservationId),
      hash: str(rec(d.intent).idempotencyKeyHash),
    };
  }

  it('R1-1 再現: 後続の attempt B が実行中なら、古い attempt A の再報告は拒否され、Task / Run を成功にしない', async () => {
    const h = harness();
    const a = await start(h, 'task-r11-running');
    const { h2 } = await restartAndRecover(h, [[a.hash, { state: 'completed' }]]);
    const b = await startFollowUp(h2, a);
    const replay = await report(h2, a, 'completed', { evidence: PASSING });
    assert.equal(replay.ok, false, JSON.stringify(replay));
    assert.equal(replay.reason, 'ALREADY_FINALIZED');
    assert.equal(replay.notLatestAttempt, true);
    assert.deepEqual(statusOf(h2, a.runId, a.taskId), { run: 'RUNNING', task: 'RUNNING' });
    assert.equal(heldSlots(h2).filter((slot) => slot.attemptId === b.attemptId).length, 1, 'B のスロットはそのまま');
    assert.deepEqual((await h2.service.callTool('get_run_status', { runId: a.runId })).awaitingVerification, [], '未解決の B があるので検証待ちにしない');
    h2.storage.close();
  });

  it('R1-1 再現: 後続の attempt B が失敗で確定していても、古い attempt A の再報告は拒否され、Task / Run を成功にしない', async () => {
    const h = harness();
    const a = await start(h, 'task-r11-failed');
    const { h2 } = await restartAndRecover(h, [[a.hash, { state: 'completed' }]]);
    const b = await startFollowUp(h2, a);
    const failedB = await report(h2, b, 'failed', { failure: { exitCode: 1, status: 'failed' } });
    assert.equal(h2.storage.attempts.get(b.attemptId)?.status, 'FAILED', JSON.stringify(failedB));
    const replay = await report(h2, a, 'completed', { evidence: PASSING });
    assert.equal(replay.ok, false, JSON.stringify(replay));
    assert.equal(replay.notLatestAttempt, true);
    assert.notEqual(h2.storage.tasks.get(a.taskId)?.status, 'SUCCEEDED');
    assert.notEqual(h2.storage.runs.get(a.runId)?.status, 'SUCCEEDED');
    assert.deepEqual((await h2.service.callTool('get_run_status', { runId: a.runId })).awaitingVerification, [], '最新の attempt は失敗なので検証待ちにしない');
    h2.storage.close();
  });

  it('R1-2: 停止中の Run（実行先の不一致）では、実行できない検証待ちを一覧に出さない', async () => {
    const h = harness();
    const s = await start(h, 'task-r12');
    const { h2 } = await restartAndRecover(h, [[s.hash, { state: 'completed', observedRoute: ROUTE_B }]]);
    const status = await h2.service.callTool('get_run_status', { runId: s.runId });
    assert.equal(status.halted, true, JSON.stringify(status));
    assert.deepEqual(status.awaitingVerification, []);
    h2.storage.close();
  });

  it('cancel_run の照合で完了が確定しても、利用者の取消が優先され Run / Task は CANCELLED になる（検証待ちを残さない）', async () => {
    const h = harness();
    const s = await start(h, 'task-cx');
    h.runner.lookupResults.set(s.hash, { found: true, externalRunId: 'ext-1', state: 'completed', observedRoute: ROUTE_A });
    const cancelled = await h.service.callTool('cancel_run', { runId: s.runId });
    assert.equal(cancelled.ok, true, JSON.stringify(cancelled));
    assert.equal(h.storage.dispatchIntents.getByIdempotencyKeyHash(s.hash)?.status, 'RECONCILED_COMPLETED');
    assert.deepEqual(statusOf(h, s.runId, s.taskId), { run: 'CANCELLED', task: 'CANCELLED' });
    assert.ok(!reasons(h, s.runId).includes('result-awaiting-verification'));
    assert.deepEqual((await h.service.callTool('get_run_status', { runId: s.runId })).awaitingVerification, []);
    h.storage.close();
  });
});

// ---------------------------------------------------------------------------
// AO-020: 照合で失敗が確定した後の replan_task
// ---------------------------------------------------------------------------

describe('AO-020: 照合で失敗が確定した attempt への replan_task は通常の失敗経路と同じ規則で進む', () => {
  interface Started {
    runId: string;
    taskId: string;
    attemptId: string;
    hash: string;
    reservationId: string;
  }

  const DESIGN = { errorCode: 'quality_gate_rejected' } as const;
  const CODE_TEST = { errorCode: 'test_failed' } as const;

  async function start(h: Harness, taskId: string): Promise<Started> {
    const p = await selectedPlan(h, taskId);
    const d = await dispatch(h, p.runId, taskId, p.planId, `key-${taskId}`);
    assert.equal(d.launched, true, JSON.stringify(d));
    return {
      runId: p.runId,
      taskId,
      attemptId: str(rec(d.attempt).attemptId),
      hash: str(rec(d.intent).idempotencyKeyHash),
      reservationId: str(rec(d.reservation).reservationId),
    };
  }

  /** 同じ DB を開き直して `recoverOnRestart()` を実行する（起動は一切しない）。 */
  async function restartAndRecover(h: Harness, lookups: Array<[string, Partial<AgentLookupResult>]>, policyOverride?: PolicyConfig): Promise<Harness> {
    h.storage.close();
    const runner2 = new MockRunner('ok');
    for (const [hash, result] of lookups) runner2.lookupResults.set(hash, { found: true, externalRunId: 'ext-recovered', state: 'failed', observedRoute: ROUTE_A, ...result });
    const h2 = harness({ dbPath: h.dbPath, runner: runner2, ingest: false, ...(policyOverride === undefined ? {} : { policy: policyOverride }) });
    await h2.service.recoverOnRestart();
    assert.equal(runner2.launches.length, 0, 'recovery must not relaunch');
    return h2;
  }

  /** 失敗の暫定分類を先に残す（終了未確認の報告は何も終端化しない）。照合の `failed` はこの分類を引き継ぐ。 */
  async function provisional(h: Harness, s: Started, signal: Record<string, unknown>): Promise<void> {
    const r = await h.service.callTool('replan_task', { runId: s.runId, taskId: s.taskId, attemptId: s.attemptId, signal, externalTerminationConfirmed: false });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.finalized, false);
    assert.equal(h.storage.attempts.get(s.attemptId)?.endedAt, null);
  }

  const replan = (h: Harness, s: { runId: string; taskId: string; attemptId: string }, signal: Record<string, unknown> = { status: 'failed' }, extra: Record<string, unknown> = {}): Promise<MochiyaToolResult> =>
    h.service.callTool('replan_task', { runId: s.runId, taskId: s.taskId, attemptId: s.attemptId, signal, ...extra });

  /** Run / Task の状態と、失敗の確定・再計画に関するチェックポイント（暫定のものを除く）。通常経路との比較に使う。 */
  function outcomeOf(h: Harness, s: Started): { run: string | undefined; task: string | undefined; replanCount: number | undefined; checkpoints: string[] } {
    return {
      run: h.storage.runs.get(s.runId)?.status,
      task: h.storage.tasks.get(s.taskId)?.status,
      replanCount: h.storage.runs.get(s.runId)?.replanCount,
      checkpoints: h.storage.checkpoints
        .listByRun(s.runId)
        .filter((c) => c.reason === 'replan' || c.reason === 'replan-applied' || (c.reason.startsWith('failure:') && c.summary.includes('finalized=true')))
        .map((c) => `${c.reason}|${c.summary.replace(/budget=.*$/, '')}`)
        .sort(), // 時刻が固定のテストでは並びが不定なので、種類で比較する
    };
  }
  const budgetOf = (r: MochiyaToolResult): unknown => r.budget;

  it('再起動の照合で失敗が確定した attempt への replan_task は、例外にならず、通常の失敗経路（replan_task の確認済み失敗）と同じ遷移・チェックポイント・上限評価になる', async () => {
    const h = harness();
    const control = await start(h, 'task-ctl');
    const controlRes = await replan(h, control, DESIGN, { externalTerminationConfirmed: true });
    assert.equal(controlRes.ok, true, JSON.stringify(controlRes));
    assert.equal(controlRes.nextAction, 'replan');
    assert.equal(controlRes.runTransition, 'REPLAN');

    const controlOutcome = outcomeOf(h, control);
    const s = await start(h, 'task-rec');
    await provisional(h, s, DESIGN);
    const h2 = await restartAndRecover(h, [[s.hash, { state: 'failed' }]]);
    assert.equal(h2.storage.dispatchIntents.getByIdempotencyKeyHash(s.hash)?.status, 'RECONCILED_FAILED');
    assert.equal(h2.storage.attempts.get(s.attemptId)?.status, 'FAILED');
    assert.deepEqual([h2.storage.runs.get(s.runId)?.status, h2.storage.tasks.get(s.taskId)?.status], ['RUNNING', 'RUNNING'], '照合だけでは取り残される');

    const res = await replan(h2, s, { status: 'failed', message: `password=${SIGNAL_SECRET}` });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.finalized, true);
    assert.equal(res.nextAction, controlRes.nextAction);
    assert.equal(res.runTransition, controlRes.runTransition);
    assert.deepEqual(rec(res.classification).kind, rec(controlRes.classification).kind);
    assert.deepEqual(budgetOf(res), budgetOf(controlRes));
    assert.equal(res.retryAllowed, controlRes.retryAllowed);
    assert.deepEqual(outcomeOf(h2, s), controlOutcome, 'Run / Task / replanCount / チェックポイント（種類と要約）が通常経路と同じ');
    assert.equal(rec(res.run).replanCount, 1);
    // 終了済み attempt へ二度目の終端記録は書かない
    const attempt = h2.storage.attempts.get(s.attemptId);
    assert.equal(attempt?.status, 'FAILED');
    assert.equal(attempt?.failureKind, 'design_quality_failure');
    assert.equal(h2.storage.dispatchIntents.getByIdempotencyKeyHash(s.hash)?.status, 'RECONCILED_FAILED');
    assert.ok(!JSON.stringify(res).includes(SIGNAL_SECRET) && !dbBytes(h2.dbPath).includes(SIGNAL_SECRET), '自由文は返却も永続化もされない');
    h2.storage.close();
  });

  it('失敗の種別が不明（unknown）のまま確定した attempt は、通常の経路と同じく inspect → Run を PAUSED にする（分類を緩めない）。呼び出し側のシグナルで分類を上書きできない', async () => {
    const h = harness();
    const control = await start(h, 'task-ctl-u');
    const controlRes = await replan(h, control, { status: 'failed' }, { externalTerminationConfirmed: true });
    assert.equal(controlRes.runTransition, 'PAUSED');
    const controlOutcome = outcomeOf(h, control);
    const s = await start(h, 'task-rec-u');
    const h2 = await restartAndRecover(h, [[s.hash, { state: 'failed' }]]);
    assert.equal(h2.storage.attempts.get(s.attemptId)?.failureKind, 'unknown');
    // 呼び出し側が「一時的な障害」と主張しても、確定済みの分類（unknown）で評価する
    const res = await replan(h2, s, { errorCode: 'timeout' });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(rec(res.classification).kind, 'unknown');
    assert.equal(res.nextAction, 'inspect');
    assert.equal(res.runTransition, 'PAUSED');
    assert.deepEqual(outcomeOf(h2, s), controlOutcome);
    assert.equal(h2.storage.attempts.get(s.attemptId)?.failureKind, 'unknown');
    h2.storage.close();
  });

  it('report_result(failed) → replan_task（仕様どおりの通常の失敗報告）も、確定済みの失敗として例外にならず、replan_task の確認済み失敗と同じ遷移になる', async () => {
    const h = harness();
    const control = await start(h, 'task-ctl-rr');
    const controlRes = await replan(h, control, DESIGN, { externalTerminationConfirmed: true });
    const s = await start(h, 'task-rr');
    const reported = await h.service.callTool('report_result', { runId: s.runId, taskId: s.taskId, attemptId: s.attemptId, outcome: 'failed', externalTerminationConfirmed: true, failure: DESIGN });
    assert.equal(reported.ok, true, JSON.stringify(reported));
    assert.deepEqual([h.storage.runs.get(s.runId)?.status, h.storage.tasks.get(s.taskId)?.status], ['RUNNING', 'RUNNING']);
    const res = await replan(h, s, DESIGN);
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.runTransition, controlRes.runTransition);
    assert.deepEqual(budgetOf(res), budgetOf(controlRes));
    assert.deepEqual(outcomeOf(h, s).checkpoints.map((c) => c.split('|')[0]), outcomeOf(h, control).checkpoints.map((c) => c.split('|')[0]));
    assert.equal(outcomeOf(h, s).replanCount, outcomeOf(h, control).replanCount);
    assert.equal(outcomeOf(h, s).run, outcomeOf(h, control).run);
    h.storage.close();
  });

  it('取り残された既存データ（attempt FAILED・意図 RECONCILED_FAILED・予約 settled、Task/Run RUNNING）も replan_task で前進する', async () => {
    const h = harness();
    const s = await start(h, 'task-str');
    h.storage.transaction(() => {
      const intent = h.storage.dispatchIntents.getByIdempotencyKeyHash(s.hash);
      assert.ok(intent);
      h.storage.dispatchIntents.updateStatus(intent.intentId, 'RECONCILED_FAILED', T0);
      h.storage.attempts.update(s.attemptId, { status: 'FAILED', endedAt: T0, failureKind: 'design_quality_failure' });
      h.service.quotaManager.settle(s.reservationId);
      h.storage.attempts.update(s.attemptId, { reservationStatus: 'settled' });
    });
    assert.deepEqual([h.storage.runs.get(s.runId)?.status, h.storage.tasks.get(s.taskId)?.status], ['RUNNING', 'RUNNING']);
    const res = await replan(h, s);
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.runTransition, 'REPLAN');
    assert.equal(h.storage.runs.get(s.runId)?.status, 'REPLAN');
    h.storage.close();
  });

  it('累積リトライ上限に達していれば通常どおり Run / Task が FAILED になる。同じ attempt への繰り返しの replan_task は遷移も計数も二重に進めない（冪等）', async () => {
    const strict: PolicyConfig = { ...policy, maxAttemptsPerTask: 1 };
    const h = harness({ policy: strict });
    const control = await start(h, 'task-ctl-lim');
    const controlRes = await replan(h, control, CODE_TEST, { externalTerminationConfirmed: true });
    assert.equal(controlRes.runTransition, 'FAILED', JSON.stringify(controlRes));
    const controlOutcome = outcomeOf(h, control);
    const s = await start(h, 'task-lim');
    await provisional(h, s, CODE_TEST);
    const h2 = await restartAndRecover(h, [[s.hash, { state: 'failed' }]], strict);
    const first = await replan(h2, s);
    assert.equal(first.ok, true, JSON.stringify(first));
    assert.equal(rec(first.budget).allowed, false);
    assert.equal(rec(first.budget).exceededLimit, 'maxAttemptsPerTask');
    assert.equal(first.runTransition, 'FAILED');
    assert.deepEqual(outcomeOf(h2, s), controlOutcome);
    assert.equal(outcomeOf(h2, s).task, 'FAILED');
    const after = outcomeOf(h2, s);
    const checkpointCount = h2.storage.checkpoints.listByRun(s.runId).length;
    for (let i = 0; i < 3; i += 1) {
      const again = await replan(h2, s);
      assert.equal(again.ok, true, JSON.stringify(again));
      assert.equal(again.replayed, true);
      assert.equal(again.runTransition, null);
    }
    assert.deepEqual(outcomeOf(h2, s), after);
    assert.equal(h2.storage.checkpoints.listByRun(s.runId).length, checkpointCount, '繰り返しでチェックポイントも増えない');
    h2.storage.close();
  });

  it('REPLAN になった後の繰り返しの replan_task は replanCount を増やさず、上限評価の悪化で Run を FAILED にもしない（通常経路の再呼び出しも同様）', async () => {
    const strict: PolicyConfig = { ...policy, maxAttemptsPerTask: 2 };
    const h = harness({ policy: strict });
    const s = await start(h, 'task-idem');
    await provisional(h, s, DESIGN);
    const h2 = await restartAndRecover(h, [[s.hash, { state: 'failed' }]], strict);
    const first = await replan(h2, s);
    assert.equal(first.runTransition, 'REPLAN', JSON.stringify(first));
    assert.equal(h2.storage.runs.get(s.runId)?.replanCount, 1);
    for (let i = 0; i < 3; i += 1) {
      const again = await replan(h2, s);
      assert.equal(again.ok, true, JSON.stringify(again));
      assert.equal(again.replayed, true);
      assert.deepEqual([h2.storage.runs.get(s.runId)?.status, h2.storage.runs.get(s.runId)?.replanCount, h2.storage.tasks.get(s.taskId)?.status], ['REPLAN', 1, 'RUNNING']);
    }
    // 通常経路（確認済み失敗の replan_task）の再呼び出しも冪等
    const n = await start(h2, 'task-idem-normal');
    const nFirst = await replan(h2, n, DESIGN, { externalTerminationConfirmed: true });
    assert.equal(nFirst.runTransition, 'REPLAN');
    const nAgain = await replan(h2, n, DESIGN, { externalTerminationConfirmed: true });
    assert.equal(nAgain.ok, true, JSON.stringify(nAgain));
    assert.equal(nAgain.replayed, true);
    assert.deepEqual([h2.storage.runs.get(n.runId)?.status, h2.storage.runs.get(n.runId)?.replanCount], ['REPLAN', 1]);
    h2.storage.close();
  });

  /** 照合で A が失敗確定した後、同じ Run・Task へ後続の attempt B を起動する（A は replan_task 未適用のまま）。 */
  async function startFollowUp(h2: Harness, a: Started): Promise<Started> {
    const p = await selectedPlan(h2, a.taskId, { runId: a.runId });
    assert.equal(p.runId, a.runId);
    const d = await dispatch(h2, a.runId, a.taskId, p.planId, `key-${a.taskId}-b`);
    assert.equal(d.launched, true, JSON.stringify(d));
    return { runId: a.runId, taskId: a.taskId, attemptId: str(rec(d.attempt).attemptId), hash: str(rec(d.intent).idempotencyKeyHash), reservationId: str(rec(d.reservation).reservationId) };
  }

  for (const variant of ['running', 'succeeded', 'failed'] as const) {
    it(`古い失敗 attempt A は、後続の attempt B が ${variant} のとき replan_task で使えない（上限の迂回・B への影響を拒否し、何も変えない）`, async () => {
      const h = harness();
      const a = await start(h, `task-old-${variant}`);
      await provisional(h, a, DESIGN);
      const h2 = await restartAndRecover(h, [[a.hash, { state: 'failed' }]]);
      const b = await startFollowUp(h2, a);
      if (variant === 'succeeded') {
        const done = await h2.service.callTool('report_result', {
          runId: b.runId, taskId: b.taskId, attemptId: b.attemptId, outcome: 'completed', externalTerminationConfirmed: true,
          evidence: { checks: [{ name: 'unit', result: 'pass' }], reviewed: true },
        });
        assert.equal(done.ok, true, JSON.stringify(done));
      } else if (variant === 'failed') {
        const failed = await h2.service.callTool('report_result', { runId: b.runId, taskId: b.taskId, attemptId: b.attemptId, outcome: 'failed', externalTerminationConfirmed: true, failure: { status: 'failed' } });
        assert.equal(failed.ok, true, JSON.stringify(failed));
      }
      const before = {
        run: h2.storage.runs.get(a.runId),
        task: h2.storage.tasks.get(a.taskId)?.status,
        checkpoints: h2.storage.checkpoints.listByRun(a.runId).length,
        attempts: h2.storage.attempts.listByTask(a.taskId).map((x) => [x.attemptId, x.status, x.endedAt]),
        slots: heldSlots(h2).length,
      };
      const res = await replan(h2, a);
      assert.equal(res.ok, false, JSON.stringify(res));
      assert.equal(res.reason, 'ALREADY_FINALIZED');
      assert.equal(res.notLatestAttempt, true);
      assert.deepEqual(
        {
          run: h2.storage.runs.get(a.runId),
          task: h2.storage.tasks.get(a.taskId)?.status,
          checkpoints: h2.storage.checkpoints.listByRun(a.runId).length,
          attempts: h2.storage.attempts.listByTask(a.taskId).map((x) => [x.attemptId, x.status, x.endedAt]),
          slots: heldSlots(h2).length,
        },
        before,
      );
      assert.ok(!h2.storage.checkpoints.listByRun(a.runId).some((c) => c.reason === 'replan-applied' && c.summary.startsWith('attempt 1 ')));
      h2.storage.close();
    });
  }

  it('成功・取消で確定した attempt への replan_task は、例外ではなく ALREADY_FINALIZED で拒否される（何も変えない）', async () => {
    const h = harness();
    const ok = await start(h, 'task-done');
    await h.service.callTool('report_result', {
      runId: ok.runId, taskId: ok.taskId, attemptId: ok.attemptId, outcome: 'completed', externalTerminationConfirmed: true,
      evidence: { checks: [{ name: 'unit', result: 'pass' }], reviewed: true },
    });
    const res = await replan(h, ok);
    assert.equal(res.ok, false, JSON.stringify(res));
    assert.equal(res.reason, 'ALREADY_FINALIZED');
    assert.equal(h.storage.runs.get(ok.runId)?.status, 'SUCCEEDED');
    h.storage.close();
  });

  it('UNKNOWN_OUTCOME（起動の有無が不明）の attempt への replan_task は固定コードで拒否され、再計画も再起動もしない（予約・スロット・排他を保持）', async () => {
    const h = harness();
    const s = await start(h, 'task-unk');
    const h2 = await restartAndRecover(h, [[s.hash, { found: false, externalRunId: null, state: 'unknown', observedRoute: null }]]);
    assert.equal(h2.storage.dispatchIntents.getByIdempotencyKeyHash(s.hash)?.status, 'UNKNOWN_OUTCOME');
    const before = {
      checkpoints: h2.storage.checkpoints.listByRun(s.runId).length,
      run: h2.storage.runs.get(s.runId),
      task: h2.storage.tasks.get(s.taskId)?.status,
      attempt: h2.storage.attempts.get(s.attemptId),
      slots: heldSlots(h2).filter((slot) => slot.taskId === s.taskId).length,
    };
    for (const extra of [{}, { externalTerminationConfirmed: true }]) {
      const res = await replan(h2, s, { errorCode: 'quality_gate_rejected' }, extra);
      assert.equal(res.ok, false, JSON.stringify(res));
      assert.equal(res.reason, 'UNKNOWN_OUTCOME_UNRESOLVED');
    }
    assert.equal(h2.runner.launches.length, 0, '再起動しない');
    assert.deepEqual(
      {
        checkpoints: h2.storage.checkpoints.listByRun(s.runId).length,
        run: h2.storage.runs.get(s.runId),
        task: h2.storage.tasks.get(s.taskId)?.status,
        attempt: h2.storage.attempts.get(s.attemptId),
        slots: heldSlots(h2).filter((slot) => slot.taskId === s.taskId).length,
      },
      before,
    );
    assert.equal(h2.storage.attempts.get(s.attemptId)?.endedAt, null);
    assert.equal(h2.storage.dispatchIntents.getByIdempotencyKeyHash(s.hash)?.status, 'UNKNOWN_OUTCOME');
    h2.storage.close();
  });

  it('R1-1: 旧版が通常の replan_task で処理済みの attempt（印 replan-applied が無い既存データ）は、plan_task で PLANNED へ戻った後の replan_task でも、replanCount を二重に増やさず、状態も変えない', async () => {
    const strict: PolicyConfig = { ...policy, maxAttemptsPerTask: 3 };
    const h = harness({ policy: strict });
    const s = await start(h, 'task-legacy');
    const first = await replan(h, s, DESIGN, { externalTerminationConfirmed: true });
    assert.equal(first.runTransition, 'REPLAN', JSON.stringify(first));
    assert.equal(h.storage.runs.get(s.runId)?.replanCount, 1);
    // 旧版のデータを再現する: 印（replan-applied）だけを消す。旧版の replan_task が残した確定済みの失敗チェックポイントは残る
    h.storage.close();
    const raw = new DatabaseSync(h.dbPath);
    raw.prepare("DELETE FROM checkpoints WHERE reason = 'replan-applied'").run();
    raw.close();
    const h2 = harness({ dbPath: h.dbPath, policy: strict, ingest: false });
    h2.service.quotaManager.ingestSnapshot(snapshot());
    assert.ok(!h2.storage.checkpoints.listByRun(s.runId).some((c) => c.reason === 'replan-applied'));
    // 再計画を作り直して PLANNED へ戻す（同じ attempt が最新のまま）
    await selectedPlan(h2, s.taskId, { runId: s.runId });
    assert.equal(h2.storage.runs.get(s.runId)?.status, 'PLANNED');
    const before = { run: h2.storage.runs.get(s.runId), task: h2.storage.tasks.get(s.taskId)?.status, checkpoints: h2.storage.checkpoints.listByRun(s.runId).length };
    for (let i = 0; i < 2; i += 1) {
      const again = await replan(h2, s, DESIGN);
      assert.equal(again.ok, true, JSON.stringify(again));
      assert.equal(again.replayed, true);
      assert.equal(again.runTransition, null);
    }
    assert.deepEqual({ run: h2.storage.runs.get(s.runId), task: h2.storage.tasks.get(s.taskId)?.status, checkpoints: h2.storage.checkpoints.listByRun(s.runId).length }, before);
    assert.equal(h2.storage.runs.get(s.runId)?.replanCount, 1, '二重に計数しない');
    assert.equal(h2.storage.runs.get(s.runId)?.status, 'PLANNED');
    h2.storage.close();
  });

  it('R2-1: 通常の report_result(failed) / replan_task が最後の記録の書込みで失敗しても、途中の記録は残らず（旧版の適用済みと誤認されず）、障害解除後の再試行で一度だけ適用される', async () => {
    for (const path of ['report', 'replan'] as const) {
      const h = harness();
      const s = await start(h, `task-inject-${path}`);
      const runBefore = h.storage.runs.get(s.runId);
      // 最後に書く記録（report: result-reported / replan: replan-applied）の挿入だけを失敗させる
      const last = path === 'report' ? 'result-reported' : 'replan-applied';
      const raw = new DatabaseSync(h.dbPath);
      raw.exec(`CREATE TRIGGER inject_fault BEFORE INSERT ON checkpoints WHEN NEW.reason = '${last}' BEGIN SELECT RAISE(ABORT, 'injected'); END`);
      let failed = false;
      try {
        const res =
          path === 'report'
            ? await h.service.callTool('report_result', { runId: s.runId, taskId: s.taskId, attemptId: s.attemptId, outcome: 'failed', externalTerminationConfirmed: true, failure: DESIGN })
            : await replan(h, s, DESIGN, { externalTerminationConfirmed: true });
        failed = res.ok === false;
      } catch {
        failed = true;
      }
      assert.equal(failed, true, `${path}: 障害注入で失敗する`);
      // 全体が巻き戻る: 確定済みの失敗チェックポイントも、attempt の終了も、Run の遷移も残らない
      const own = h.storage.checkpoints.listByRun(s.runId).filter((c) => c.taskId === s.taskId);
      assert.ok(!own.some((c) => c.reason.startsWith('failure:')), `${path}: 失敗チェックポイントが部分的に残らない`);
      assert.equal(h.storage.attempts.get(s.attemptId)?.endedAt, null, `${path}: attempt は終了していない`);
      assert.deepEqual(h.storage.runs.get(s.runId), runBefore, `${path}: Run は変わらない`);
      raw.exec('DROP TRIGGER inject_fault');
      raw.close();
      // 障害解除後の再試行: 旧版の適用済みと誤認されず、一度だけ適用される
      if (path === 'report') {
        const reported = await h.service.callTool('report_result', { runId: s.runId, taskId: s.taskId, attemptId: s.attemptId, outcome: 'failed', externalTerminationConfirmed: true, failure: DESIGN });
        assert.equal(reported.ok, true, JSON.stringify(reported));
      }
      const res = await replan(h, s, DESIGN, { externalTerminationConfirmed: true });
      assert.equal(res.ok, true, `${path}: ${JSON.stringify(res)}`);
      assert.notEqual(res.replayed, true, `${path}: 適用済みと誤認しない`);
      assert.equal(res.runTransition, 'REPLAN', path);
      assert.equal(h.storage.runs.get(s.runId)?.replanCount, 1, path);
      h.storage.close();
    }
  });

  it('R1-1: report_result(failed) だけで処理した attempt（result-reported あり）は旧版の再計画済みとみなされず、replan_task で通常どおり一度だけ適用される', async () => {
    const h = harness();
    const s = await start(h, 'task-rr-notlegacy');
    const reported = await h.service.callTool('report_result', { runId: s.runId, taskId: s.taskId, attemptId: s.attemptId, outcome: 'failed', externalTerminationConfirmed: true, failure: DESIGN });
    assert.equal(reported.ok, true, JSON.stringify(reported));
    const own = h.storage.checkpoints.listByRun(s.runId).filter((c) => c.taskId === s.taskId);
    assert.ok(own.some((c) => c.reason.startsWith('failure:') && c.summary.includes('finalized=true')));
    assert.ok(own.some((c) => c.reason === 'result-reported'));
    const res = await replan(h, s, DESIGN);
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.notEqual(res.replayed, true);
    assert.equal(res.runTransition, 'REPLAN');
    assert.equal(h.storage.runs.get(s.runId)?.replanCount, 1);
    h.storage.close();
  });

  /** 同じ Run の Task A が先に REPLAN へ進めた後、Task B の失敗が確定する。B の古い計画は、判断の適用で無効になっていなければならない。 */
  for (const [label, signal] of [
    ['replan', DESIGN],
    ['reroute', { errorCode: 'rate_limit_exceeded' }],
  ] as const) {
    for (const path of ['finalized', 'normal'] as const) {
      it(`R1-2: Run が既に REPLAN（別 Task の再計画）でも、Task B の失敗が ${label} と判断されたら B の古い計画を無効にする（${path === 'finalized' ? '確定済みの失敗経路' : '通常の失敗経路'}）`, async () => {
        const h = harness();
        const a = await start(h, `task-a-${label}-${path}`);
        const bPlan = await selectedPlan(h, `task-b-${label}-${path}`, { runId: a.runId }); // B の古い計画（まだ使わない）
        const bTask = `task-b-${label}-${path}`;
        const bFirst = await selectedPlan(h, bTask, { runId: a.runId });
        const bd = await dispatch(h, a.runId, bTask, bFirst.planId, `key-${bTask}`);
        assert.equal(bd.launched, true, JSON.stringify(bd));
        const b: Started = { runId: a.runId, taskId: bTask, attemptId: str(rec(bd.attempt).attemptId), hash: str(rec(bd.intent).idempotencyKeyHash), reservationId: str(rec(bd.reservation).reservationId) };
        // A が先に Run を REPLAN にする
        const aRes = await replan(h, a, DESIGN, { externalTerminationConfirmed: true });
        assert.equal(aRes.runTransition, 'REPLAN', JSON.stringify(aRes));
        // B の失敗を確定させ、判断を適用する（REPLAN → REPLAN は遷移できないので runTransition は null）
        let bRes: MochiyaToolResult;
        if (path === 'finalized') {
          const reported = await h.service.callTool('report_result', { runId: b.runId, taskId: b.taskId, attemptId: b.attemptId, outcome: 'failed', externalTerminationConfirmed: true, failure: signal });
          assert.equal(reported.ok, true, JSON.stringify(reported));
          bRes = await replan(h, b, signal);
        } else {
          bRes = await replan(h, b, signal, { externalTerminationConfirmed: true });
        }
        assert.equal(bRes.ok, true, JSON.stringify(bRes));
        assert.equal(bRes.nextAction, label, JSON.stringify(bRes));
        assert.equal(bRes.runTransition, null, 'Run は既に REPLAN');
        // 別の計画で Run を PLANNED へ戻す（A の再計画）。B の古い計画は、無効のままでなければならない
        await selectedPlan(h, a.taskId, { runId: a.runId });
        assert.equal(h.storage.runs.get(a.runId)?.status, 'PLANNED');
        const launchesBefore = h.runner.launches.length;
        for (const stale of [bPlan.planId, bFirst.planId]) {
          const again = await dispatch(h, a.runId, bTask, stale, `key-${bTask}-again-${stale}`);
          assert.equal(again.launched, false, JSON.stringify(again));
          assert.equal(again.reason, 'PLAN_INVALIDATED', JSON.stringify(again));
          assert.match(str(again.invalidatedReason), /^replan:/);
        }
        assert.equal(h.runner.launches.length, launchesBefore, '外部起動しない');
        h.storage.close();
      });
    }
  }

  it('R1-3: replan-applied の印は、適用した時点の上限評価（超過した上限を含む）を固定語彙で残す。報告時点の失敗チェックポイントは書き換えない', async () => {
    const strict: PolicyConfig = { ...policy, maxAttemptsPerTask: 2 };
    const h = harness({ policy: strict });
    const s = await start(h, 'task-marker');
    const reported = await h.service.callTool('report_result', { runId: s.runId, taskId: s.taskId, attemptId: s.attemptId, outcome: 'failed', externalTerminationConfirmed: true, failure: CODE_TEST });
    assert.equal(reported.ok, true, JSON.stringify(reported));
    const failureCp = h.storage.checkpoints.listByRun(s.runId).find((c) => c.reason === 'failure:code_test_failure' && c.summary.includes('finalized=true'));
    assert.ok(failureCp);
    assert.match(failureCp.summary, /budget=within retry budget/, '報告時点では上限内');
    // 呼び出し元が内部リトライを追加申告する → 適用時の評価は上限超過
    const res = await replan(h, s, CODE_TEST, { internalRetryCount: 5 });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(rec(res.budget).allowed, false);
    assert.equal(rec(res.budget).exceededLimit, 'maxAttemptsPerTask');
    assert.equal(res.runTransition, 'FAILED');
    const marker = h.storage.checkpoints.listByRun(s.runId).find((c) => c.reason === 'replan-applied');
    assert.ok(marker);
    assert.match(marker.summary, /; budget=exceeded; exceeded=maxAttemptsPerTask$/);
    const unchanged = h.storage.checkpoints.listByRun(s.runId).find((c) => c.checkpointId === failureCp.checkpointId);
    assert.deepEqual(unchanged, failureCp, '報告時点の記録は書き換えない');
    h.storage.close();
  });

  it('R1-3: 上限内で適用した印は budget=allowed; exceeded=none になる', async () => {
    const h = harness();
    const s = await start(h, 'task-marker-ok');
    const res = await replan(h, s, DESIGN, { externalTerminationConfirmed: true });
    assert.equal(res.runTransition, 'REPLAN', JSON.stringify(res));
    const marker = h.storage.checkpoints.listByRun(s.runId).find((c) => c.reason === 'replan-applied');
    assert.ok(marker);
    assert.match(marker.summary, /; budget=allowed; exceeded=none$/);
    h.storage.close();
  });

  it('cancel_run の照合で失敗が確定した場合は従来どおり Run / Task が CANCELLED になり、その attempt への replan_task は Run を動かさず拒否される', async () => {
    const h = harness();
    const s = await start(h, 'task-cx');
    h.runner.lookupResults.set(s.hash, { found: true, externalRunId: 'ext-1', state: 'failed', observedRoute: ROUTE_A });
    const cancelled = await h.service.callTool('cancel_run', { runId: s.runId });
    assert.equal(cancelled.ok, true, JSON.stringify(cancelled));
    assert.equal(h.storage.dispatchIntents.getByIdempotencyKeyHash(s.hash)?.status, 'RECONCILED_FAILED');
    assert.deepEqual([h.storage.runs.get(s.runId)?.status, h.storage.tasks.get(s.taskId)?.status], ['CANCELLED', 'CANCELLED']);
    const res = await replan(h, s, DESIGN);
    assert.equal(res.ok, false, JSON.stringify(res));
    assert.equal(res.reason, 'ALREADY_FINALIZED');
    assert.deepEqual([h.storage.runs.get(s.runId)?.status, h.storage.runs.get(s.runId)?.replanCount, h.storage.tasks.get(s.taskId)?.status], ['CANCELLED', 0, 'CANCELLED']);
    h.storage.close();
  });
});

describe('Issue #47: ツール引数・パケット検証のエラーに利用者のキー（record のキー・未知キー）を出さない', () => {
  const SENTINEL = 'zzIssue47SentinelKey';
  /** 固定フィールド名（`entries`）と同名のキー。record の直後なので利用者キーとして伏せる。 */
  const COLLIDING = 'entries';

  it('plan_task の引数: totalUpperByPool のキー（任意名・固定フィールド名と同名）は <key>、固定フィールド名と添字は残る', async () => {
    const h = harness();
    const bad = planArgs('task-i47');
    const demand = rec(rec(bad.analysis).estimatedDemand);
    demand.totalUpperByPool = { [POOL]: 1, [SENTINEL]: -1, [COLLIDING]: -1 };
    let caught: unknown;
    try {
      await h.service.callTool('plan_task', bad);
    } catch (error) {
      caught = error;
    }
    assert.ok(caught instanceof ToolInputError, String(caught));
    assert.deepEqual(caught.issues, ['analysis.estimatedDemand.totalUpperByPool.<key>:too_small', 'analysis.estimatedDemand.totalUpperByPool.<key>:too_small']);
    assert.ok(!caught.message.includes(SENTINEL) && !caught.message.includes(`totalUpperByPool.${COLLIDING}`), caught.message);
    assert.ok(!JSON.stringify(caught.issues).includes(SENTINEL));
    h.storage.close();
  });

  it('stdio MCP の invalid params 応答（data.issues）にもキーが出ない', async () => {
    const h = harness();
    const bad = planArgs('task-i47-stdio');
    rec(rec(bad.analysis).estimatedDemand).totalUpperByPool = { [POOL]: 1, [SENTINEL]: -1 };
    const { client, done } = startServer(h.service, 'ndjson');
    await client.request('initialize', {});
    const res = await client.request('tools/call', { name: 'plan_task', arguments: bad });
    assert.equal(res.error?.code, -32602);
    assert.deepEqual(rec(res.error?.data).issues, ['analysis.estimatedDemand.totalUpperByPool.<key>:too_small']);
    client.input.end();
    await done;
    assert.ok(!client.rawOutput.includes(SENTINEL), 'raw stdio output must not include the key');
    h.storage.close();
  });

  it('dispatch_task の実行時パケット検証: 未知キー・固定フィールド名と同名のキーを含むパケットの issues にキーが出ない', async () => {
    const h = harness();
    const p = await selectedPlan(h, 'task-i47-packet');
    const bad = { ...packet('task-i47-packet'), permissions: { delegate: false, deploy: false, push: false, [SENTINEL]: true, taskId: 1 }, [SENTINEL]: 1 };
    const result = await dispatch(h, p.runId, 'task-i47-packet', p.planId, 'k-i47', bad);
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.ok(!JSON.stringify(result).includes(SENTINEL), JSON.stringify(result));
    assert.equal(h.runner.launches.length, 0);
    h.storage.close();
  });
});
