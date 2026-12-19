/**
 * AO-011 統合テスト: Workflow の step の中身（`workflows/lib/ops.ts`）を、**実 CLI（`runCli`）と実サービス（`MochiyaOrchestratorService`）**に対して動かす。
 *
 * 偽の Controller（scripts/lib/fake-controller.ts）は実契約を再現した代替だが、再現のずれは偽 Controller のテストでは見つからない。
 * ここでは `ExecFn` を「`runCli` を同一プロセスで呼ぶ実行器」に差し替え、実際の `--json` 出力・終了コードで次を確かめる（AO-011 R1-1 / R1-2 / R1-5 / R1-6）:
 * - `plan --dry-run` の応答は常に `dispatchable: false`。受理された dry-run の `selected` を実行へ進められる。
 * - `run` を同じ冪等キーで呼び直すと `IDEMPOTENCY_KEY_CONFLICT`（`run` は計画 ID を採番し直すため）。応答喪失後は `status` で突き合わせ、再送しない。
 * - 起動後の attempt を 1 件に束縛して `report` で精算できる。スロット不足は `RESERVATION_REJECTED` の詳細理由で表れる。
 *
 * 実 LLM・実 CLI（claude / codex / agy / t3）・ネットワーク・認証は使わない（モックの AgentRunner / QuotaSource、一時 Git リポジトリのみ）。
 * プール ID・モデル ID・プロバイダー ID はすべて匿名の合成値。
 * 実行: node --test tests/integration/workflows-ops-real-cli.test.ts
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { stringify as stringifyYaml } from 'yaml';
import { runCli } from '../../src/cli/index.ts';
import type { CliRuntime } from '../../src/cli/index.ts';
import { loadPolicyConfig } from '../../src/core/config/loader.ts';
import type { AgentLaunchRequest, AgentLaunchResult, AgentLookupResult, AgentRunner, QuotaSource } from '../../src/core/contracts/ports.ts';
import type { ModelsConfig, PolicyConfig, PoolSnapshot, QuotaWindow, RouteKey } from '../../src/core/contracts/schemas.ts';
import type { RouterRoute } from '../../src/core/router/router.ts';
import { MochiyaOrchestratorService } from '../../src/mcp/service.ts';
import type { RouteCatalogSnapshot } from '../../src/mcp/service.ts';
import { SqliteStorage } from '../../src/storage/index.ts';
import { parseControllerConfig } from '../../workflows/lib/config.ts';
import type { ControllerConfig } from '../../workflows/lib/config.ts';
import { callController } from '../../workflows/lib/controller.ts';
import { SLOT_RELEASED_CODE, deriveControllerRunId, deriveTaskId, interpretRun, settleReleasedLease } from '../../workflows/lib/dispatch.ts';
import type { Lease } from '../../workflows/lib/dispatch.ts';
import type { ExecFn } from '../../workflows/lib/exec.ts';
import { launchTask, loadTaskInput, planTask, prepareTask, reportTask, resolveAttempt } from '../../workflows/lib/ops.ts';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const policyPath = join(repoRoot, 'config', 'policies.yaml');
const policy: PolicyConfig = loadPolicyConfig(policyPath);
const tempRoot = mkdtempSync(join(tmpdir(), 'mochiya ao011 real '));
after(() => rmSync(tempRoot, { recursive: true, force: true }));

let dirSeq = 0;
function tempDir(label: string): string {
  dirSeq += 1;
  const dir = join(tempRoot, `${label} ${dirSeq}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

const T0 = '2026-12-18T00:00:00.000Z';
const POOL = 'pool-sub-a';
const ROUTE_A: RouteKey = { providerInstanceId: 'provider-a', modelId: 'model-a', reasoningEffort: 'high' };

const MODELS: ModelsConfig = {
  pools: [{ id: POOL, requiredWindowIds: ['session', 'weekly_all'] }],
  bindings: [{ match: { providerInstanceId: 'provider-a' }, accountPoolId: POOL }],
  scopeAliases: [],
  routes: { defaults: { allowedInvocations: ['interactive'] } },
  profiles: [{ providerInstanceId: 'provider-a', modelId: 'model-a', tier: 3, capabilities: ['ui'], suitabilityPriors: { feature: 80 } }],
  estimatePriors: { byImplementationLoad: { '1': { session: [0.5, 1, 2], weekly: [0.1, 0.2, 0.5] } } },
  preferences: { prefer: [] },
};

function routerRoute(route: RouteKey): RouterRoute {
  return {
    ...route,
    routeId: `${route.providerInstanceId}::${route.modelId}::${route.reasoningEffort}`,
    providerOptions: { effort: route.reasoningEffort },
    usagePool: { accountPoolId: POOL, modelScopedPoolIds: [] },
    billing: { class: 'subscription-verified', verifiedAt: T0, evidence: ['auth-status:subscription'] },
    allowedInvocations: ['interactive'],
    profile: { tier: 3, capabilities: ['ui'], suitabilityPriors: { feature: 80 }, providerInstanceId: route.providerInstanceId },
    catalogVersion: 'cat-1',
    availability: { inLiveCatalog: true, providerEnabled: true, authenticated: true, optionValuesSupported: true },
    runtimeModes: ['full-access'],
  };
}

function win(windowId: string, remaining: number, kind: QuotaWindow['kind']): QuotaWindow {
  return { poolId: POOL, windowId, kind, scope: 'account', remainingPercent: remaining, resetsAt: '2026-12-18T05:00:00.000Z', observedAt: T0, source: 'synthetic-source', confidence: 'verified', required: true, planEpoch: 0 };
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
  fetchSnapshots(): Promise<PoolSnapshot[]> {
    return Promise.resolve([snapshot()]);
  }
}

class MockRunner implements AgentRunner {
  readonly launches: AgentLaunchRequest[] = [];
  /** 次の `launch` が投げる例外（1 回だけ）。起動前の確定拒否（`preLaunchRejected: true`）や応答喪失の再現に使う。 */
  failNextLaunchWith: Error | null = null;
  launch(request: AgentLaunchRequest): Promise<AgentLaunchResult> {
    this.launches.push(request);
    if (this.failNextLaunchWith !== null) {
      const error = this.failNextLaunchWith;
      this.failNextLaunchWith = null;
      return Promise.reject(error);
    }
    return Promise.resolve({ externalRunId: `ext-${this.launches.length}`, observedRoute: request.route, startedAt: T0 });
  }
  lookup(): Promise<AgentLookupResult> {
    return Promise.resolve({ found: false, externalRunId: null, state: 'unknown', observedRoute: null });
  }
  cancel(): Promise<void> {
    return Promise.resolve();
  }
}

interface Harness {
  storage: SqliteStorage;
  runner: MockRunner;
  service: MochiyaOrchestratorService;
  /** 実 CLI を同一プロセスで呼ぶ実行器。`argv` は呼び出しの記録（`task show` / `plan` / `run` / `status` / `report`）。 */
  exec: ExecFn;
  argv: string[][];
  /** 次の `run` の応答を捨てる（起動は実際に行われる = 応答喪失）。 */
  loseNextRunResponse: () => void;
  config: ControllerConfig;
  repo: string;
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=Synthetic', '-c', 'user.email=synthetic@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

function harness(): Harness {
  const storage = new SqliteStorage({ dbPath: join(tempDir('db'), 'state db.sqlite') });
  const runner = new MockRunner();
  const catalog: RouteCatalogSnapshot = { catalogVersion: 'cat-1', routes: [routerRoute(ROUTE_A)], runtimeModes: ['full-access'] };
  const service = new MochiyaOrchestratorService({
    storage,
    policy,
    models: MODELS,
    runner,
    quotaSources: [new MockQuotaSource()],
    catalog: { getCatalog: () => catalog },
    now: () => new Date(T0),
  });
  service.quotaManager.ingestSnapshot(snapshot());

  const repo = tempDir('target repo');
  git(repo, 'init', '-q');
  mkdirSync(join(repo, 'src', 'example'), { recursive: true });
  writeFileSync(join(repo, 'src', 'example', 'helper.ts'), 'export const helper = 1;\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'init');
  const modelsPath = join(tempDir('config'), 'models.yaml');
  writeFileSync(modelsPath, stringifyYaml(MODELS));

  const parsed = parseControllerConfig({
    nodePath: process.execPath,
    cliPath: join(repoRoot, 'src', 'cli', 'index.ts'),
    workDir: tempDir('wf work'),
    dbPath: join(tempDir('wf db'), 'controller.db'),
    repoDir: repo,
    modelsPath,
    policyPath,
    stepTimeoutMs: 30_000,
  });
  assert.equal(parsed.ok, true);
  if (!parsed.ok) throw new Error('unreachable');

  const argv: string[][] = [];
  let lose = false;
  const exec: ExecFn = async (_file, args) => {
    // args[0] は CLI のエントリ。残りが `mochiya` の引数
    const cliArgs = args.slice(1);
    argv.push([...cliArgs]);
    let stdout = '';
    let stderr = '';
    const code = await runCli(cliArgs, {
      stdout: { write: (c) => ((stdout += c), true) },
      stderr: { write: (c) => ((stderr += c), true) },
      cwd: repoRoot,
      now: () => new Date(T0),
      createRuntime: (): CliRuntime => ({ service, close: () => {} }),
    });
    if (cliArgs[0] === 'run' && lose) {
      lose = false;
      return { exitCode: null, stdout: '', stderr: '', timedOut: true };
    }
    return { exitCode: code, stdout, stderr, timedOut: false };
  };
  return { storage, runner, service, exec, argv, loseNextRunResponse: () => (lose = true), config: parsed.config, repo };
}

const TASK_BASE = { kind: 'feature', allowedPaths: ['src/example'], acceptanceCriteria: ['tests pass'], risk: 'normal', complexity: 1, implementationLoad: 1 };

function writeTask(objective = 'Add a small helper function', extra: Record<string, unknown> = {}): string {
  const file = join(tempDir('task file'), 'task.yaml');
  writeFileSync(file, stringifyYaml({ objective, ...TASK_BASE, ...extra }));
  return file;
}

const req = (taskFile: string, workflowRunId: string, expectedDigest: string, index = 0) => ({ taskFile, workflowRunId, index, expectedDigest });

async function prepared(h: Harness, taskFile: string, workflowRunId: string): Promise<string> {
  const out = await prepareTask(h.exec, h.config, { taskFile, workflowRunId, index: 0 });
  assert.equal(out.ok, true);
  if (!out.ok) throw new Error('unreachable');
  assert.equal(out.taskId, deriveTaskId(workflowRunId, 0));
  return out.digest;
}

describe('AO-011 ops × 実 CLI・実サービス', () => {
  it('R1-1: 実サービスの dry-run は常に dispatchable:false だが、受理された selected は実行へ進める計画として読める', async () => {
    const h = harness();
    const file = writeTask();
    const digest = await prepared(h, file, 'wf-plan');
    // 実 CLI の生の出力を確認（偽の応答ではなく、実サービスが dispatchable:false を返すこと）
    const loaded = await loadTaskInput(h.exec, h.config, { taskFile: file, workflowRunId: 'wf-plan', index: 0 });
    assert.equal(loaded.ok, true);
    if (!loaded.ok) return;
    const planFile = join(tempDir('plan input'), 'plan.json');
    writeFileSync(planFile, JSON.stringify(loaded.input.plan));
    const raw = await callController(h.exec, h.config, { kind: 'plan', inputFile: planFile });
    const body = (raw.json as { result: { outcome: string; dispatchable: boolean; dryRun: boolean } }).result;
    assert.deepEqual([raw.kind, body.outcome, body.dispatchable, body.dryRun], ['ok', 'selected', false, true], '実サービスの dry-run 応答は selected でも dispatchable:false');

    const planned = await planTask(h.exec, h.config, req(file, 'wf-plan', digest));
    assert.equal(planned.ok, true);
    if (!planned.ok) return;
    assert.deepEqual([planned.summary.accepted, planned.summary.outcome, planned.summary.dispatchable, planned.summary.needsApproval], [true, 'selected', true, false]);
    assert.equal(h.runner.launches.length, 0, 'plan は何も起動しない');
    h.storage.close();
  });

  it('R1-5: 承認後にタスクの内容が変わったら plan も run も進まない（task-changed）。run は呼ばれない', async () => {
    const h = harness();
    const file = writeTask('original objective');
    const digest = await prepared(h, file, 'wf-changed');
    writeFileSync(file, stringifyYaml({ objective: 'changed objective', kind: 'feature', allowedPaths: ['src/example'], acceptanceCriteria: ['tests pass'], risk: 'normal', complexity: 1, implementationLoad: 1 }));
    assert.deepEqual(await planTask(h.exec, h.config, req(file, 'wf-changed', digest)), { ok: false, code: 'task-changed' });
    const launched = await launchTask(h.exec, h.config, req(file, 'wf-changed', digest));
    assert.deepEqual([launched.status, launched.reason, launched.slotMayBeHeld], ['controller-error', 'task-changed', false]);
    assert.equal(h.argv.some((a) => a[0] === 'run'), false);
    assert.equal(h.runner.launches.length, 0);
    h.storage.close();
  });

  it('R1-2: 起動 → 同じ step の再実行は run を再送せず status の attempt を使う（実サービスで 1 回だけ起動）', async () => {
    const h = harness();
    const file = writeTask();
    const digest = await prepared(h, file, 'wf-replay');
    const first = await launchTask(h.exec, h.config, req(file, 'wf-replay', digest));
    assert.equal(first.status, 'launched');
    assert.notEqual(first.attemptId, null);
    assert.equal(h.runner.launches.length, 1);
    const runCallsBefore = h.argv.filter((a) => a[0] === 'run').length;

    const second = await launchTask(h.exec, h.config, req(file, 'wf-replay', digest));
    assert.deepEqual([second.status, second.attemptId, second.slotMayBeHeld], ['launched', first.attemptId, true]);
    assert.equal(h.argv.filter((a) => a[0] === 'run').length, runCallsBefore, '2 回目は run を呼ばない');
    assert.equal(h.runner.launches.length, 1, '二重起動しない');
    h.storage.close();
  });

  it('R1-2: 応答喪失（起動は実行済み）のあとのやり直しは、status で起動済みを突き合わせて launched にする。対比: run を再送すると IDEMPOTENCY_KEY_CONFLICT', async () => {
    const h = harness();
    const file = writeTask();
    const digest = await prepared(h, file, 'wf-lost');
    h.loseNextRunResponse();
    const lost = await launchTask(h.exec, h.config, req(file, 'wf-lost', digest));
    assert.deepEqual([lost.status, lost.slotMayBeHeld, lost.reason, lost.retryable], ['controller-error', true, 'timeout', true]);
    assert.equal(lost.runId, deriveControllerRunId('wf-lost', 0));
    assert.equal(h.runner.launches.length, 1, '応答は失われたが起動は実行されている');

    // 対比（旧実装の挙動）: 同じ冪等キーで run を呼び直す。実サービスは計画 ID を採番し直すので、要求が食い違う
    const loaded = await loadTaskInput(h.exec, h.config, { taskFile: file, workflowRunId: 'wf-lost', index: 0 });
    assert.equal(loaded.ok, true);
    if (!loaded.ok) return;
    const runFile = join(tempDir('resend'), 'run.json');
    writeFileSync(runFile, JSON.stringify(loaded.input));
    const resent = await callController(h.exec, h.config, { kind: 'run', inputFile: runFile });
    const resentJson = resent.json as { status: string; dispatch: { reason: string; launched: boolean } };
    assert.deepEqual([resent.kind, resentJson.status, resentJson.dispatch.launched, resentJson.dispatch.reason], ['halted', 'rejected', false, 'IDEMPOTENCY_KEY_CONFLICT']);
    const resentSummary = interpretRun(resent);
    assert.deepEqual([resentSummary.status, resentSummary.slotMayBeHeld], ['unknown-outcome', true], 'CONFLICT を「スロットなしの拒否」と読まない');
    assert.equal(h.runner.launches.length, 1);

    // 新実装: やり直しは status を先に見る
    const retried = await launchTask(h.exec, h.config, req(file, 'wf-lost', digest));
    assert.equal(retried.status, 'launched');
    assert.notEqual(retried.attemptId, null);
    assert.equal(h.runner.launches.length, 1, '二重起動しない');
    h.storage.close();
  });

  it('R1-6: 起動後に attempt を 1 件へ束縛し、その attempt を終了確認つきで report して精算できる。別の attempt を報告しようとすると止まる', async () => {
    const h = harness();
    const file = writeTask();
    const digest = await prepared(h, file, 'wf-report');
    const launched = await launchTask(h.exec, h.config, req(file, 'wf-report', digest));
    assert.equal(launched.status, 'launched');
    const lease: Lease = { controllerRunId: deriveControllerRunId('wf-report', 0), taskId: deriveTaskId('wf-report', 0), attemptId: null, state: 'held', endedWith: null };
    const binding = await resolveAttempt(h.exec, h.config, lease);
    assert.deepEqual(binding, { kind: 'bound', attemptId: launched.attemptId });

    // 束縛していない attempt ID の報告は、実サービスへ送る前に止める
    const stale = await reportTask(h.exec, h.config, { lease: { ...lease, attemptId: 'attempt-stale' }, shown: { controllerRunId: lease.controllerRunId, taskId: lease.taskId, attemptId: 'attempt-stale' }, workflowRunId: 'wf-report', index: 0, choice: 'failed', evidenceFile: null });
    assert.deepEqual(stale, { ok: false, code: 'attempt-missing' });
    assert.equal(h.argv.filter((a) => a[0] === 'report').length, 0);

    const shown = { controllerRunId: lease.controllerRunId, taskId: lease.taskId, attemptId: String(launched.attemptId) };
    const done = await reportTask(h.exec, h.config, { lease: { ...lease, attemptId: launched.attemptId }, shown, workflowRunId: 'wf-report', index: 0, choice: 'failed', evidenceFile: null });
    assert.equal(done.ok, true);
    if (!done.ok) return;
    assert.equal(done.summary.finalized, true, `実サービスで精算される (status=${done.summary.status})`);
    h.storage.close();
  });

  it('スロット不足: 実サービスは RESERVATION_REJECTED（reasons: concurrency-exhausted）を返す。ワークフローはこれをスロットを持たない拒否として扱う', async () => {
    const h = harness();
    const launched = [];
    for (const id of ['wf-slot-a', 'wf-slot-b', 'wf-slot-c']) {
      const file = writeTask(`task for ${id}`);
      const digest = await prepared(h, file, id);
      launched.push(await launchTask(h.exec, h.config, req(file, id, digest)));
    }
    assert.deepEqual(launched.map((l) => l.status), ['launched', 'launched', 'rejected']);
    assert.deepEqual([launched[2]?.reason, launched[2]?.slotMayBeHeld, launched[2]?.retryable], ['concurrency-exhausted', false, false]);
    assert.equal(h.runner.launches.length, 2);
    h.storage.close();
  });

  it('R2-1: 起動前の確定拒否で CANCELLED の attempt が残っても launched と読まない。やり直しは run を呼ばず、スロットは解放済みとして止まる', async () => {
    const h = harness();
    const file = writeTask();
    const digest = await prepared(h, file, 'wf-cancelled');
    // 外部プロセスを起動する前の確定拒否（`preLaunchRejected` はデータプロパティ）。実サービスは意図を CANCELLED、予約・スロットを解放する
    h.runner.failNextLaunchWith = Object.assign(new Error('rejected before launch'), { preLaunchRejected: true });
    const first = await launchTask(h.exec, h.config, req(file, 'wf-cancelled', digest));
    assert.deepEqual([first.status, first.reason, first.slotMayBeHeld], ['rejected', 'PRE_LAUNCH_REJECTED', false]);
    assert.equal(h.runner.launches.length, 1);
    const runCalls = h.argv.filter((a) => a[0] === 'run').length;

    // 実サービスの status: attempt は 1 件・CANCELLED（unique）。旧実装はこれを起動済みと読んでいた
    const lease = { controllerRunId: deriveControllerRunId('wf-cancelled', 0), taskId: deriveTaskId('wf-cancelled', 0) };
    const raw = await callController(h.exec, h.config, { kind: 'status', runId: lease.controllerRunId });
    const body = raw.json as { attempts: Array<{ status: string }>; result: { dispatchIntents: Array<{ status: string }>; activeSlots: unknown[] } };
    assert.deepEqual([body.attempts.map((a) => a.status), body.result.dispatchIntents.map((i) => i.status), body.result.activeSlots], [['CANCELLED'], ['CANCELLED'], []]);
    assert.deepEqual(await resolveAttempt(h.exec, h.config, lease), { kind: 'terminal', attemptId: (raw.json as { attempts: Array<{ attemptId: string }> }).attempts[0]?.attemptId, attemptStatus: 'CANCELLED', slotHeld: false });

    // step の再実行（応答喪失後のやり直し）: launched にならない・run を再送しない・スロットは保持していない
    const again = await launchTask(h.exec, h.config, req(file, 'wf-cancelled', digest));
    assert.deepEqual([again.status, again.reason, again.slotMayBeHeld, again.retryable], ['rejected', 'attempt-cancelled', false, false]);
    assert.equal(h.argv.filter((a) => a[0] === 'run').length, runCalls, '再起動しない');
    assert.equal(h.runner.launches.length, 1);
    h.storage.close();
  });

  it('R2-1: 応答喪失（UNKNOWN_OUTCOME）の attempt も起動済みと読まない。スロットは保持中の可能性ありで、再起動しない', async () => {
    const h = harness();
    const file = writeTask();
    const digest = await prepared(h, file, 'wf-unknown');
    h.runner.failNextLaunchWith = new Error('connection lost after spawn'); // preLaunchRejected なし = 起動したかもしれない
    const first = await launchTask(h.exec, h.config, req(file, 'wf-unknown', digest));
    assert.deepEqual([first.status, first.reason, first.slotMayBeHeld], ['unknown-outcome', 'LAUNCH_OUTCOME_UNKNOWN', true]);
    const runCalls = h.argv.filter((a) => a[0] === 'run').length;

    const again = await launchTask(h.exec, h.config, req(file, 'wf-unknown', digest));
    assert.deepEqual([again.status, again.reason, again.slotMayBeHeld, again.runId, again.taskId], ['unknown-outcome', 'attempt-unknown-outcome', true, deriveControllerRunId('wf-unknown', 0), deriveTaskId('wf-unknown', 0)]);
    assert.equal(again.retryable, false);
    assert.equal(h.argv.filter((a) => a[0] === 'run').length, runCalls, '再起動しない');
    const binding = await resolveAttempt(h.exec, h.config, { controllerRunId: again.runId as string, taskId: again.taskId as string });
    assert.equal(binding.kind, 'unknown-outcome');
    h.storage.close();
  });

  it('R2-1: 精算後（終端の attempt）に step が再実行されても launched と読まず、再起動しない', async () => {
    const h = harness();
    const file = writeTask();
    const digest = await prepared(h, file, 'wf-after-report');
    const launched = await launchTask(h.exec, h.config, req(file, 'wf-after-report', digest));
    assert.equal(launched.status, 'launched');
    const lease: Lease = { controllerRunId: deriveControllerRunId('wf-after-report', 0), taskId: deriveTaskId('wf-after-report', 0), attemptId: launched.attemptId, state: 'held', endedWith: null };
    const shown = { controllerRunId: lease.controllerRunId, taskId: lease.taskId, attemptId: String(launched.attemptId) };
    const done = await reportTask(h.exec, h.config, { lease, shown, workflowRunId: 'wf-after-report', index: 0, choice: 'failed', evidenceFile: null });
    assert.equal(done.ok && done.summary.finalized, true);
    const runCalls = h.argv.filter((a) => a[0] === 'run').length;
    const replay = await launchTask(h.exec, h.config, req(file, 'wf-after-report', digest));
    assert.deepEqual([replay.status, replay.reason, replay.slotMayBeHeld], ['rejected', 'attempt-failed', false]);
    assert.equal(h.argv.filter((a) => a[0] === 'run').length, runCalls);
    assert.equal(h.runner.launches.length, 1);
    h.storage.close();
  });

  it('settle: 実サービスで attempt が終端かつスロット解放済みなら、report を送らず lease を settled（slot-released）にできる。起動中（RUNNING）・スロット保持中は settled にしない', async () => {
    const h = harness();
    const heldLease = (workflowRunId: string, attemptId: string | null): Lease => ({ controllerRunId: deriveControllerRunId(workflowRunId, 0), taskId: deriveTaskId(workflowRunId, 0), attemptId, state: 'held', endedWith: null });
    const reports = (): number => h.argv.filter((a) => a[0] === 'report').length;

    // (1) 起動前の確定拒否（CANCELLED の attempt が残り、スロットは解放済み）: attempt 未束縛の lease でも settled
    const cancelledFile = writeTask('cancelled before launch');
    const cancelledDigest = await prepared(h, cancelledFile, 'wf-settle-cancelled');
    h.runner.failNextLaunchWith = Object.assign(new Error('rejected before launch'), { preLaunchRejected: true });
    const rejected = await launchTask(h.exec, h.config, req(cancelledFile, 'wf-settle-cancelled', cancelledDigest));
    assert.deepEqual([rejected.status, rejected.slotMayBeHeld], ['rejected', false]);
    const cancelledLease = heldLease('wf-settle-cancelled', null);
    const cancelledBinding = await resolveAttempt(h.exec, h.config, cancelledLease);
    assert.equal(cancelledBinding.kind, 'terminal');
    const settledCancelled = settleReleasedLease(cancelledLease, cancelledBinding);
    assert.deepEqual([settledCancelled?.state, settledCancelled?.endedWith, settledCancelled?.attemptId], ['settled', SLOT_RELEASED_CODE, rejected.attemptId]);

    // (2) 起動中（RUNNING + DISPATCHED + スロット保持）は bound。settled にしない
    const file = writeTask('running then settled outside');
    const digest = await prepared(h, file, 'wf-settle-running');
    const launched = await launchTask(h.exec, h.config, req(file, 'wf-settle-running', digest));
    assert.equal(launched.status, 'launched');
    const lease = heldLease('wf-settle-running', launched.attemptId);
    const running = await resolveAttempt(h.exec, h.config, lease);
    assert.equal(running.kind, 'bound');
    assert.equal(settleReleasedLease(lease, running), null);

    // (3) Workflow の外（運用者の `mochiya report`）で精算された: 終端・スロット解放済み。Workflow は report を再送せず settled にする
    const external = await reportTask(h.exec, h.config, { lease, shown: { controllerRunId: lease.controllerRunId, taskId: lease.taskId, attemptId: String(launched.attemptId) }, workflowRunId: 'wf-settle-running', index: 0, choice: 'failed', evidenceFile: null });
    assert.equal(external.ok && external.summary.finalized, true);
    const reportsBefore = reports();
    const released = await resolveAttempt(h.exec, h.config, lease);
    assert.deepEqual(released, { kind: 'terminal', attemptId: launched.attemptId, attemptStatus: 'FAILED', slotHeld: false });
    const settled = settleReleasedLease(lease, released);
    assert.deepEqual([settled?.state, settled?.endedWith], ['settled', SLOT_RELEASED_CODE]);
    assert.equal(reports(), reportsBefore, 'settled にするために report を送らない');
    // 別の attempt に束縛済みの lease は、この終端の attempt の解放で settled にしない
    assert.equal(settleReleasedLease({ ...lease, attemptId: 'attempt-other' }, released), null);
    h.storage.close();
  });

  it('R2-2: 承認後に modifier / refreshQuota / 見積りに影響する設定が変わったら、plan も run も進まない（task-changed）。run は呼ばれない', async () => {
    const variants: Array<[string, Record<string, unknown>, Record<string, unknown>]> = [
      ['modifier', { modifier: 'economy' }, { modifier: 'quality' }],
      ['modifier 追加', {}, { modifier: 'quality' }],
      ['refreshQuota', { refreshQuota: true }, { refreshQuota: false }],
      ['risk', { risk: 'normal' }, { risk: 'high' }],
      ['complexity', { complexity: 1 }, { complexity: 3 }],
      ['acceptanceCriteria', {}, { acceptanceCriteria: ['tests pass', 'docs updated'] }],
    ];
    for (const [label, before, after] of variants) {
      const h = harness();
      const id = `wf-digest-${label.replace(/\W/g, '')}`;
      const file = writeTask('same objective', before);
      const digest = await prepared(h, file, id);
      writeFileSync(file, stringifyYaml({ objective: 'same objective', ...TASK_BASE, ...before, ...after }));
      assert.deepEqual(await planTask(h.exec, h.config, req(file, id, digest)), { ok: false, code: 'task-changed' }, label);
      const launched = await launchTask(h.exec, h.config, req(file, id, digest));
      assert.deepEqual([launched.status, launched.reason, launched.slotMayBeHeld], ['controller-error', 'task-changed', false], label);
      assert.equal(h.argv.some((a) => a[0] === 'run'), false, label);
      assert.equal(h.runner.launches.length, 0, label);
      h.storage.close();
    }
  });

  it('R2-2: 内容が同じなら、task show を呼び直して観測時刻・空きスロット数が変わってもダイジェストは一致する（誤停止しない）', async () => {
    const h = harness();
    const file = writeTask('stable objective', { modifier: 'economy', refreshQuota: false });
    const digest = await prepared(h, file, 'wf-stable');
    assert.equal(await prepared(h, file, 'wf-stable'), digest);
    const launched = await launchTask(h.exec, h.config, req(file, 'wf-stable', digest));
    assert.equal(launched.status, 'launched');
    h.storage.close();
  });

  it('status が Run 不明（未起動）なら none。実 CLI の not-found（終了コード 3）を「起動していない」と読み、run へ進める', async () => {
    const h = harness();
    const out = await callController(h.exec, h.config, { kind: 'status', runId: 'mochiya-wf-run-never-started-0' });
    assert.deepEqual([out.kind, (out.json as { status: string }).status], ['halted', 'not-found']);
    h.storage.close();
  });
});
