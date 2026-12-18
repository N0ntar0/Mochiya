/**
 * AO-009 Wave 1B 統合テスト: ローカル stdio MCP サーバー・Orchestrator Service・`mochiya` CLI。
 *
 * - stdio MCP プロトコル（NDJSON / Content-Length の両形式）で initialize → tools/list → 全 9 ツールの実往復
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
import type { MochiyaToolResult, RouteCatalogSnapshot } from '../../src/mcp/index.ts';
import type { LaunchPermission, ObservingQuotaSource, QuotaObservation } from '../../src/mcp/service.ts';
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

function harness(options: { dbPath?: string; runner?: MockRunner; routes?: RouterRoute[]; ingest?: boolean } = {}): Harness {
  const dbPath = options.dbPath ?? join(tempDir('db'), 'state db.sqlite');
  const storage = new SqliteStorage({ dbPath });
  const runner = options.runner ?? new MockRunner();
  const source = new MockQuotaSource();
  const service = new MochiyaOrchestratorService({
    storage,
    policy,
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
    it('initialize → notifications/initialized → tools/list（9 ツール + 強制範囲外明示）→ 全 9 ツールの実往復', async () => {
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
    assert.equal((list.result?.tools as unknown[]).length, 9);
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
   * `permissions` は起動ごとにサービスが渡した起動許可（ライブ構成の同期ガードが外部起動の直前に呼ぶもの）。
   */
  class HookedSource implements ObservingQuotaSource {
    readonly selfThrottled = true as const;
    readonly instanceKey = POOL;
    observes = 0;
    readonly bound = new Map<string, number>();
    readonly permissions = new Map<string, LaunchPermission>();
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

    bindLaunchObservation(attemptId: string, generation: number, permission?: LaunchPermission): void {
      this.bound.set(attemptId, generation);
      if (permission !== undefined) this.permissions.set(attemptId, permission);
      this.events.push('bind');
      if (this.bindThrows) throw new Error('bind failed after partial record');
    }

    unbindLaunchObservation(attemptId: string): void {
      this.bound.delete(attemptId);
      this.permissions.delete(attemptId);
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
        const permission = source.permissions.get(request.attemptId);
        if (permission?.() !== null && permission !== undefined) throw new T3AdapterRejectedError('launch-revoked', true);
      }
      this.spawns += 1;
      return super.launch(request);
    }
  }

  function build(options: { sources?: HookedSource[]; behavior?: LaunchBehavior } = {}) {
    const storage = new SqliteStorage({ dbPath: join(tempDir('r41 permit'), 'state db.sqlite') });
    const sources = options.sources ?? [new HookedSource()];
    const runner = new GuardedRunner(sources, options.behavior ?? 'ok');
    const service = new MochiyaOrchestratorService({
      storage,
      policy,
      models: MODELS,
      runner,
      quotaSources: sources,
      launchQuotaSources: () => sources,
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

  it('R4-1 再現: 起動直前の再検証の await 中に同じ Run を cancel_run しても外部起動しない。拒否は事前確定で、取消の結果も整合する', async () => {
    const h = build();
    const p = await planOf(h, 'task-r41-cancel');
    let cancelResult: MochiyaToolResult | null = null;
    // plan(1) → dispatch の再取得(2) → 起動直前の再検証(3)。3 回目の観測の最中に取消が完了する
    h.source.hooks.set(3, async () => {
      cancelResult = await h.service.callTool('cancel_run', { runId: p.runId });
    });
    const r = await dispatchOf(h, 'task-r41-cancel', p);
    assert.equal(r.ok, false, JSON.stringify(r));
    assert.equal(r.reason, 'PRE_LAUNCH_REJECTED');
    assert.equal(r.launched, false);
    assert.deepEqual([rec(r.error).name, rec(r.error).message], ['LaunchPermissionRevoked', 'run-cancelled']);
    assert.equal(h.runner.launches.length, 0, 'MockRunner.launch は呼ばれない');
    assert.equal(h.runner.spawns, 0);
    assert.equal(rec(r.intent).status, 'CANCELLED');
    assert.equal(rec(r.reservation).status, 'released');
    // 取消の結果: 起動前に撤回できた意図は取消済みとして報告し、未確定（unresolved）として残さない
    assert.ok(cancelResult !== null);
    const c = cancelResult as MochiyaToolResult;
    assert.equal(c.ok, true, JSON.stringify(c));
    assert.deepEqual(c.cancelledIntents, [str(rec(r.intent).intentId)]);
    assert.deepEqual(c.unresolvedIntents, []);
    assert.deepEqual(c.heldSlots, []);
    assert.equal(h.storage.runs.get(p.runId)?.status, 'CANCELLED');
    assert.equal(h.storage.tasks.get('task-r41-cancel')?.status, 'CANCELLED');
    assertNothingLeaked(h, 'task-r41-cancel');
    assert.deepEqual(h.source.events, [], '記録（bind）の前に拒否した');
    h.storage.close();
  });

  it('R4-1: 記録（bind）の後・外部起動の直前（ランナーの内側のガード）に cancel_run しても、サービスの起動許可が撤回済みで起動しない', async () => {
    const h = build();
    const p = await planOf(h, 'task-r41-guard');
    let cancelResult: MochiyaToolResult | null = null;
    h.runner.beforeGuard = async () => {
      // 起動中（launching）。ここで取消しても起動済みかは確定できないので、取消の結果は未確定（launch-in-flight）として残す
      cancelResult = await h.service.callTool('cancel_run', { runId: p.runId });
    };
    const r = await dispatchOf(h, 'task-r41-guard', p);
    assert.equal(r.reason, 'PRE_LAUNCH_REJECTED', JSON.stringify(r));
    assert.equal(rec(r.error).name, 'T3AdapterRejectedError');
    assert.equal(h.runner.spawns, 0, '同期ガードが起動を止める');
    assert.equal(h.runner.launches.length, 0);
    const c = cancelResult as MochiyaToolResult | null;
    assert.ok(c !== null);
    assert.deepEqual((c.unresolvedIntents as Array<{ reason: string }>).map((u) => u.reason), ['launch-in-flight']);
    // 事前拒否の確定で、意図は取消・予約とスロットは解放される
    assert.equal(rec(r.intent).status, 'CANCELLED');
    assertNothingLeaked(h, 'task-r41-guard');
    assert.equal(h.source.bound.size, 0, '記録は破棄される');
    h.storage.close();
  });

  it('R4-1 対照: 取消がなければ起動許可は通り、起動の時点では許可（null）が渡されている', async () => {
    const h = build();
    const p = await planOf(h, 'task-r41-ok');
    let atLaunch: string | null | undefined;
    h.runner.beforeGuard = () => {
      const [first] = [...h.source.permissions.values()];
      atLaunch = first?.();
      return Promise.resolve();
    };
    const r = await dispatchOf(h, 'task-r41-ok', p);
    assert.equal(r.launched, true, JSON.stringify(r));
    assert.equal(atLaunch, null);
    assert.equal(h.runner.spawns, 1);
    assert.equal(h.source.permissions.size, 0, '起動が終われば許可も破棄される');
    h.storage.close();
  });

  it('R4-1 再現: 同じ Run の別の dispatch が実行先不一致で Run を停止したら、再検証中の dispatch は外部起動せず、予約・スロット・意図を残さない', async () => {
    const h = build({ behavior: 'mismatch' });
    const pa = await planOf(h, 'task-r41-halt-a');
    const pb = await planOf(h, 'task-r41-halt-b', pa.runId);
    let dispatchA: MochiyaToolResult | null = null;
    // plan A(1) / plan B(2) / B の再取得(3) / B の起動直前の再検証(4)。4 回目の観測の最中に A が完了して Run を停止する
    h.source.hooks.set(4, async () => {
      dispatchA = await dispatchOf(h, 'task-r41-halt-a', pa);
    });
    const b = await dispatchOf(h, 'task-r41-halt-b', pb);
    const a = dispatchA as MochiyaToolResult | null;
    assert.ok(a !== null);
    assert.equal(a.halted, true, JSON.stringify(a));
    assert.equal(h.runner.launches.length, 1, '起動したのは A だけ');
    assert.equal(h.runner.spawns, 1);
    assert.equal(b.reason, 'PRE_LAUNCH_REJECTED', JSON.stringify(b));
    assert.deepEqual([rec(b.error).name, rec(b.error).message], ['LaunchPermissionRevoked', 'run-halted']);
    assert.equal(rec(b.intent).status, 'CANCELLED');
    assert.equal(rec(b.reservation).status, 'released');
    // B の予約・スロット・意図は残らない（A の起動は進行中として保持される）
    const attemptsB = h.storage.attempts.listByTask('task-r41-halt-b');
    assert.ok(attemptsB.length === 1 && attemptsB[0]?.endedAt !== null && attemptsB[0]?.reservationStatus === 'released', JSON.stringify(attemptsB));
    assert.deepEqual(h.storage.quota.listSlots('held').map((s) => s.taskId), ['task-r41-halt-a']);
    assert.deepEqual(h.storage.dispatchIntents.listByStatus('INTENT_RECORDED'), []);
    assert.equal(h.storage.runs.get(pa.runId)?.status, 'PAUSED');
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
