/**
 * 子プロセスのヘルパー（AO-016 R8-1 回帰テスト用。テストではなく、`node tests/helpers/lease-child.ts <dbPath> <launchLog>` で起動する）。
 *
 * 別の **OS プロセス**が同じ DB 本体（実パスまたはハードリンク）を開き、起動可能ライターになれるかを確認するための最小の実行体。
 * 同一プロセス内のテストでは再現できない「別プロセス = 別の WAL」を作る。
 *
 * 手順: ストレージを開く → `{"event":"opened", ...}` を出力 → 標準入力の `go` を待つ → 同じタスク・同じ冪等キーを plan / dispatch →
 * `{"event":"done", ...}` を出力して終了。実際の起動はモックのランナーで、起動のたびに `<launchLog>` へ 1 行追記する
 * （実 LLM・実 CLI・認証は使わない）。
 */
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { MochiyaOrchestratorService } from '../../src/mcp/service.ts';
import { SqliteStorage } from '../../src/storage/index.ts';
import type { AgentLaunchRequest, AgentLaunchResult, AgentLookupResult, AgentRunner } from '../../src/core/contracts/ports.ts';
import type { ModelsConfig, PolicyConfig, PoolSnapshot, QuotaWindow, RouteKey, TaskAnalysis, TaskPacket } from '../../src/core/contracts/schemas.ts';
import { loadPolicyConfig } from '../../src/core/config/loader.ts';
import { level5 } from '../../src/core/mode-planner/planner.ts';
import type { RouterRoute } from '../../src/core/router/router.ts';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const [dbPath, launchLog] = process.argv.slice(2);
if (dbPath === undefined || launchLog === undefined) throw new Error('usage: lease-child.ts <dbPath> <launchLog>');

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const policy: PolicyConfig = loadPolicyConfig(join(repoRoot, 'config', 'policies.yaml'));

const T0 = '2026-12-18T00:00:00.000Z';
const POOL = 'pool-sub-a';
const ROUTE: RouteKey = { providerInstanceId: 'provider-a', modelId: 'model-a', reasoningEffort: 'high' };
const TASK = 'task-shared';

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
  ...ROUTE,
  routeId: `${ROUTE.providerInstanceId}::${ROUTE.modelId}::${ROUTE.reasoningEffort}`,
  providerOptions: { effort: ROUTE.reasoningEffort },
  usagePool: { accountPoolId: POOL, modelScopedPoolIds: [] },
  billing: { class: 'subscription-verified', verifiedAt: T0, evidence: ['auth-status:subscription'] },
  allowedInvocations: ['interactive'],
  profile: { tier: 3, capabilities: ['ui'], suitabilityPriors: { feature: 80 }, providerInstanceId: ROUTE.providerInstanceId },
  catalogVersion: 'cat-1',
  availability: { inLiveCatalog: true, providerEnabled: true, authenticated: true, optionValuesSupported: true },
  runtimeModes: ['full-access'],
};

function win(windowId: string, kind: QuotaWindow['kind']): QuotaWindow {
  return {
    poolId: POOL,
    windowId,
    kind,
    scope: 'account',
    remainingPercent: 90,
    resetsAt: '2026-12-18T05:00:00.000Z',
    observedAt: T0,
    source: 'synthetic-source',
    confidence: 'verified',
    required: true,
    planEpoch: 0,
  };
}

const snapshot: PoolSnapshot = {
  snapshotId: 'snap-child',
  poolId: POOL,
  planEpoch: 0,
  observedPlanIdentity: null,
  observedAt: T0,
  source: 'synthetic-source',
  completeness: 'full',
  schemaStatus: 'ok',
  windows: [win('session', 'session'), win('weekly_all', 'weekly')],
  errors: [],
};

const analysis: TaskAnalysis = {
  schemaVersion: 1,
  taskId: TASK,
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

const packet: TaskPacket = {
  schemaVersion: 1,
  taskId: TASK,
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

const runner: AgentRunner = {
  async launch(request: AgentLaunchRequest): Promise<AgentLaunchResult> {
    appendFileSync(launchLog, `${request.taskId} ${request.idempotencyKeyHash}\n`);
    return { externalRunId: `ext-${process.pid}`, observedRoute: request.route, startedAt: T0 };
  },
  async lookup(): Promise<AgentLookupResult> {
    return { found: false, externalRunId: null, state: 'unknown', observedRoute: null };
  },
  async cancel(): Promise<void> {},
};

const emit = (event: Record<string, unknown>): void => void process.stdout.write(`${JSON.stringify(event)}\n`);

const storage = new SqliteStorage({ dbPath, writerLease: {} });
emit({ event: 'opened', lease: storage.writerLease });

const lines = createInterface({ input: process.stdin });
for await (const line of lines) {
  if (line.trim() !== 'go') continue;
  const service = new MochiyaOrchestratorService({
    storage,
    policy,
    models: MODELS,
    runner,
    catalog: { getCatalog: () => ({ catalogVersion: 'cat-1', routes: [ROUTER_ROUTE], runtimeModes: ['full-access'] }) },
    writerLease: { isHeld: () => storage.holdsWriterLease() },
    now: () => new Date(Date.parse(T0) + 2000),
  });
  let outcome: Record<string, unknown>;
  try {
    if (storage.writerLease.status === 'held') service.quotaManager.ingestSnapshot(snapshot);
    const planned = await service.callTool('plan_task', {
      analysis,
      environment: {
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
      },
    });
    if (planned.outcome !== 'selected') {
      outcome = { planned: planned.reason ?? planned.outcome ?? 'rejected', launched: false };
    } else {
      const dispatched = await service.callTool('dispatch_task', {
        runId: planned.runId,
        taskId: TASK,
        planId: planned.planId,
        idempotencyKey: 'shared-idempotency-key',
        packet,
      });
      outcome = { planned: 'selected', launched: dispatched.launched === true, reason: dispatched.reason ?? null };
    }
  } catch (error) {
    outcome = { launched: false, error: (error as { code?: string }).code ?? (error as Error).name };
  }
  emit({ event: 'done', ...outcome });
  storage.close();
  break;
}
process.exit(0);
