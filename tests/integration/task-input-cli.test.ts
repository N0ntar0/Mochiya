/**
 * AO-019 統合テスト: `run --task` / `plan --dry-run --task` / `task show`（タスク 1 件分の最小入力から plan と packet を組み立てる）。
 *
 * - 生成した plan / packet が、実サービス（`MochiyaOrchestratorService`）の `plan_task` / `dispatch_task` の検証を通る
 *   （目的の食い違い `INVALID_TASK_PACKET` が構造的に起きない）
 * - 同じタスクファイルを 2 回使っても `TASK_RUN_MISMATCH` にならない（taskId・冪等キーが毎回別）
 * - 実行環境（基準コミット・dirty・dirtyPaths）は一時 Git リポジトリの実状態から読む
 * - `--task` と `--input` は排他（終了コード 2）・不正なタスクファイルは固定文言で終了コード 2（値・秘密値を表示しない）
 *
 * 実 LLM・実 CLI（claude / codex / agy / t3）・ネットワーク・認証は使わない（モックの AgentRunner / QuotaSource、一時 Git リポジトリのみ）。
 * プール ID・モデル ID・プロバイダー ID はすべて匿名の合成値。
 * 実行: node --test tests/integration/task-input-cli.test.ts
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { runCli } from '../../src/cli/index.ts';
import type { CliRuntime, CliWriter } from '../../src/cli/index.ts';
import { loadPolicyConfig } from '../../src/core/config/loader.ts';
import type { AgentLaunchRequest, AgentLaunchResult, AgentLookupResult, AgentRunner, QuotaSource } from '../../src/core/contracts/ports.ts';
import type { ModelsConfig, PolicyConfig, PoolSnapshot, QuotaWindow, RouteKey, TaskPacket } from '../../src/core/contracts/schemas.ts';
import type { RouterRoute } from '../../src/core/router/router.ts';
import { MochiyaOrchestratorService } from '../../src/mcp/service.ts';
import type { MochiyaToolResult, RouteCatalogSnapshot } from '../../src/mcp/service.ts';
import { SqliteStorage } from '../../src/storage/index.ts';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const policyPath = join(repoRoot, 'config', 'policies.yaml');
const policy: PolicyConfig = loadPolicyConfig(policyPath);
const tempRoot = mkdtempSync(join(tmpdir(), 'mochiya ao019 task '));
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

// ---------------------------------------------------------------------------
// フィクスチャ（匿名・合成）
// ---------------------------------------------------------------------------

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
    routeId: display(route),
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
  fetchSnapshots(): Promise<PoolSnapshot[]> {
    return Promise.resolve([snapshot()]);
  }
}

class MockRunner implements AgentRunner {
  readonly launches: AgentLaunchRequest[] = [];
  launch(request: AgentLaunchRequest): Promise<AgentLaunchResult> {
    this.launches.push(request);
    return Promise.resolve({ externalRunId: `ext-${this.launches.length}`, observedRoute: request.route, startedAt: T0 });
  }
  lookup(): Promise<AgentLookupResult> {
    return Promise.resolve({ found: false, externalRunId: null, state: 'unknown', observedRoute: null });
  }
  cancel(): Promise<void> {
    return Promise.resolve();
  }
}

class Capture implements CliWriter {
  text = '';
  write(chunk: string): boolean {
    this.text += chunk;
    return true;
  }
}

interface Harness {
  storage: SqliteStorage;
  runner: MockRunner;
  service: MochiyaOrchestratorService;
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
  return { storage, runner, service };
}

const runtimeFor =
  (h: Harness) =>
  (): CliRuntime => ({ service: h.service, close: () => {} });

// ---------------------------------------------------------------------------
// 一時リポジトリ・設定・タスクファイル
// ---------------------------------------------------------------------------

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=Synthetic', '-c', 'user.email=synthetic@example.invalid', '-c', 'commit.gpgsign=false', ...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

/** `src/example/helper.ts` を含む初回コミット済みの一時リポジトリ（`head` は基準コミットの短縮 ID）。 */
function makeRepo(): { root: string; head: string } {
  const root = tempDir('target repo');
  git(root, 'init', '-q');
  mkdirSync(join(root, 'src', 'example'), { recursive: true });
  writeFileSync(join(root, 'src', 'example', 'helper.ts'), 'export const helper = 1;\n');
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', 'init');
  return { root, head: git(root, 'rev-parse', '--short=12', 'HEAD').trim() };
}

const modelsPath = join(tempDir('config'), 'models.yaml');
writeFileSync(modelsPath, stringifyYaml(MODELS));

/** タスクファイルは作業ツリーの外に置く（リポジトリを汚さない）。 */
function writeTask(over: Record<string, unknown> = {}, name = 'task.yaml'): string {
  const file = join(tempDir('task file'), name);
  writeFileSync(
    file,
    stringifyYaml({
      objective: 'Add a small helper function',
      kind: 'feature',
      allowedPaths: ['src/example'],
      acceptanceCriteria: ['tests pass'],
      risk: 'normal',
      complexity: 1,
      implementationLoad: 1,
      ...over,
    }),
  );
  return file;
}

const base = (root: string): string[] => ['--repo', root, '--policy', policyPath, '--models', modelsPath];

async function cli(argv: string[], deps: Parameters<typeof runCli>[1] = {}): Promise<{ code: number; out: string; err: string }> {
  const out = new Capture();
  const err = new Capture();
  const code = await runCli(argv, { stdout: out, stderr: err, now: () => new Date(T0), ...deps });
  return { code, out: out.text, err: err.text };
}

function rec(value: unknown): Record<string, unknown> {
  assert.ok(typeof value === 'object' && value !== null && !Array.isArray(value), `expected object, got ${JSON.stringify(value)}`);
  return value as Record<string, unknown>;
}

interface Generated {
  plan: { analysis: { taskId: string; objective: string; scope: Record<string, unknown> }; environment: Record<string, unknown> };
  packet: TaskPacket;
  idempotencyKey: string;
}

async function show(root: string, taskFile: string): Promise<Generated> {
  const r = await cli(['task', 'show', taskFile, '--json', ...base(root)]);
  assert.equal(r.code, 0, r.err);
  return JSON.parse(r.out) as Generated;
}

// ---------------------------------------------------------------------------

describe('mochiya task show', () => {
  it('Git の実状態（クリーン）から環境を読み、計画とパケットの共通値が一致する', async () => {
    const { root, head } = makeRepo();
    const g = await show(root, writeTask({ allowedPaths: ['src/example'], readOnlyPaths: ['docs'], excludedPaths: ['secrets'] }));
    assert.equal(g.plan.environment.isGitRepo, true);
    assert.equal(g.plan.environment.hasInitialCommit, true);
    assert.equal(g.plan.environment.baseCommit, head);
    assert.equal(g.plan.environment.dirty, false);
    assert.deepEqual(g.plan.environment.dirtyPaths, []);
    assert.equal(g.plan.environment.inProgressOperation, null);
    assert.equal(g.plan.environment.worktreeAvailable, true);
    assert.equal(g.plan.environment.maxChildConcurrency, 2);
    assert.equal(g.plan.environment.freeChildSlots, 2);
    assert.equal(g.plan.environment.observedAt, T0);
    assert.equal(g.packet.baseCommit, head);
    assert.equal(g.packet.taskId, g.plan.analysis.taskId);
    assert.equal(g.packet.objective, g.plan.analysis.objective);
    assert.deepEqual(g.packet.allowedPaths, g.plan.analysis.scope.allowedPaths);
    assert.deepEqual(g.packet.readOnlyPaths, g.plan.analysis.scope.readOnlyPaths);
    assert.deepEqual(g.packet.excludedPaths, g.plan.analysis.scope.excludedPaths);
  });

  it('作業ツリーが dirty なら dirty と変更パスを出す', async () => {
    const { root } = makeRepo();
    writeFileSync(join(root, 'src', 'example', 'helper.ts'), 'export const helper = 2;\n');
    writeFileSync(join(root, 'scratch.txt'), 'x\n');
    const g = await show(root, writeTask());
    assert.equal(g.plan.environment.dirty, true);
    assert.deepEqual([...(g.plan.environment.dirtyPaths as string[])].sort(), ['scratch.txt', 'src/example/helper.ts']);
  });

  it('Git でないディレクトリでは基準コミットが null（計画とパケットの両方）', async () => {
    const root = tempDir('plain dir');
    const g = await show(root, writeTask());
    assert.equal(g.plan.environment.isGitRepo, false);
    assert.equal(g.plan.environment.baseCommit, null);
    assert.equal(g.packet.baseCommit, null);
  });

  it('既定の出力は run --input と同じ形の YAML（基準コミットの SHA が伏せ字にならない）で、何も起動しない', async () => {
    const { root, head } = makeRepo();
    const h = harness();
    const r = await cli(['task', 'show', writeTask(), ...base(root)], { createRuntime: runtimeFor(h) });
    assert.equal(r.code, 0, r.err);
    assert.ok(r.out.includes(head), 'baseCommit must not be redacted');
    const body = rec(parseYaml(r.out));
    assert.deepEqual(Object.keys(body).sort(), ['idempotencyKey', 'packet', 'plan']);
    assert.equal(h.runner.launches.length, 0);
    h.storage.close();
  });

  it('見積りを省略したタスクは、モデル設定のプールを「不明」として明示する（数値を作らない）', async () => {
    const { root } = makeRepo();
    const g = await show(root, writeTask());
    const demand = rec(g.plan.analysis).estimatedDemand as { entries: Array<Record<string, unknown>>; totalUpperByPool: Record<string, unknown> };
    assert.equal(demand.entries.length, 1);
    assert.equal(demand.entries[0]?.poolId, POOL);
    assert.equal(demand.entries[0]?.unit, 'unknown');
    assert.equal('low' in (demand.entries[0] ?? {}), false);
    assert.deepEqual(demand.totalUpperByPool, { [POOL]: null });
  });

  it('呼ぶたびに別の taskId / 冪等キーを出す', async () => {
    const { root } = makeRepo();
    const file = writeTask();
    const a = await show(root, file);
    const b = await show(root, file);
    assert.notEqual(a.plan.analysis.taskId, b.plan.analysis.taskId);
    assert.notEqual(a.idempotencyKey, b.idempotencyKey);
  });
});

describe('生成した plan / packet は既存の検証を通る（plan_task / dispatch_task）', () => {
  it('plan --dry-run --task: 外部起動 0 回・DB 無変更で計画だけを記録する', async () => {
    const { root } = makeRepo();
    const h = harness();
    const r = await cli(['plan', '--dry-run', '--json', '--task', writeTask(), ...base(root)], { createRuntime: runtimeFor(h) });
    assert.equal(r.code, 0, r.out + r.err);
    const json = JSON.parse(r.out) as { status: string; launches: number; result: MochiyaToolResult };
    assert.equal(json.status, 'planned');
    assert.equal(json.launches, 0);
    assert.equal(json.result.ok, true);
    assert.equal(h.runner.launches.length, 0);
    assert.equal(h.storage.tasks.get(String(json.result.taskId)), null, 'dry-run must not record the task');
    h.storage.close();
  });

  it('run --task: plan_task → dispatch_task を通って起動する（INVALID_TASK_PACKET にならない）', async () => {
    const { root, head } = makeRepo();
    const h = harness();
    const r = await cli(['run', '--json', '--task', writeTask({ constraints: ['no new dependencies'], requiredChecks: ['npm test'] }), ...base(root)], { createRuntime: runtimeFor(h) });
    assert.equal(r.code, 0, r.out + r.err);
    const json = JSON.parse(r.out) as { status: string; plan: MochiyaToolResult; dispatch: MochiyaToolResult };
    assert.equal(json.status, 'launched');
    assert.equal(json.dispatch.launched, true);
    assert.equal(h.runner.launches.length, 1);
    const launched = h.runner.launches[0]?.packet as TaskPacket;
    assert.equal(launched.objective, 'Add a small helper function');
    assert.equal(launched.taskId, json.plan.taskId);
    assert.equal(launched.baseCommit, head);
    assert.deepEqual(launched.allowedPaths, ['src/example']);
    assert.deepEqual(launched.constraints, ['no new dependencies']);
    assert.deepEqual(launched.permissions, { delegate: false, deploy: false, push: false });
    h.storage.close();
  });

  it('宣言した見積り（プール ID はモデル設定のもの）でも通る', async () => {
    const { root } = makeRepo();
    const h = harness();
    const file = writeTask({ estimatedDemand: [{ poolId: POOL, low: 0.1, high: 0.5 }], estimatedWallClockMinutes: { low: 5, high: 20 } });
    const r = await cli(['run', '--json', '--task', file, ...base(root)], { createRuntime: runtimeFor(h) });
    assert.equal(r.code, 0, r.out + r.err);
    assert.equal((JSON.parse(r.out) as { status: string }).status, 'launched');
    h.storage.close();
  });

  it('日本語の目的・空白入りパスでも通る', async () => {
    const { root } = makeRepo();
    mkdirSync(join(root, 'docs', 'my notes'), { recursive: true });
    writeFileSync(join(root, 'docs', 'my notes', 'a.md'), 'x\n');
    git(root, 'add', '-A');
    git(root, 'commit', '-q', '-m', 'notes');
    const h = harness();
    const r = await cli(['run', '--json', '--task', writeTask({ objective: '小さな関数を追加する', allowedPaths: ['docs/my notes'] }), ...base(root)], { createRuntime: runtimeFor(h) });
    assert.equal(r.code, 0, r.out + r.err);
    assert.equal((JSON.parse(r.out) as { status: string }).status, 'launched');
    assert.equal(h.runner.launches[0]?.packet.objective, '小さな関数を追加する');
    h.storage.close();
  });

  it('同じタスクファイルを 2 回使っても TASK_RUN_MISMATCH にならず、別の Run・taskId・冪等キーで起動する', async () => {
    const { root } = makeRepo();
    const h = harness();
    const file = writeTask();
    const results: Array<{ status: string; plan: MochiyaToolResult; dispatch: MochiyaToolResult }> = [];
    // 同時実行の上限（既定 2）に収まる 2 回。3 回目は TASK_RUN_MISMATCH ではなく concurrency-exhausted で止まる（別の安全判定）
    for (let i = 0; i < 2; i += 1) {
      const r = await cli(['run', '--json', '--task', file, ...base(root)], { createRuntime: runtimeFor(h) });
      assert.equal(r.code, 0, r.out + r.err);
      assert.ok(!r.out.includes('TASK_RUN_MISMATCH'));
      results.push(JSON.parse(r.out) as (typeof results)[number]);
    }
    assert.ok(results.every((r) => r.status === 'launched'));
    assert.equal(new Set(results.map((r) => r.plan.taskId)).size, 2);
    assert.equal(new Set(results.map((r) => r.plan.runId)).size, 2);
    assert.equal(h.runner.launches.length, 2);
    assert.equal(new Set(h.runner.launches.map((l) => l.idempotencyKeyHash)).size, 2);
    h.storage.close();
  });

  it('対比: 同じ taskId を別の Run で使い回す手書き入力は TASK_RUN_MISMATCH になる（--task はこれを避ける）', async () => {
    const { root } = makeRepo();
    const h = harness();
    const g = await show(root, writeTask());
    const input = join(tempDir('hand written'), 'run.yaml');
    writeFileSync(input, stringifyYaml({ plan: g.plan, packet: g.packet, idempotencyKey: g.idempotencyKey }));
    const first = await cli(['run', '--json', '--input', input, ...base(root)], { createRuntime: runtimeFor(h) });
    assert.equal(first.code, 0, first.out + first.err);
    const second = await cli(['run', '--json', '--input', input, ...base(root)], { createRuntime: runtimeFor(h) });
    assert.equal(second.code, 3);
    assert.match(second.out, /TASK_RUN_MISMATCH/);
    h.storage.close();
  });

  it('既存の --input 形式は変わらず動く（plan --dry-run / run）', async () => {
    const { root } = makeRepo();
    const h = harness();
    const g = await show(root, writeTask());
    const runFile = join(tempDir('existing format'), 'run.json');
    writeFileSync(runFile, JSON.stringify({ plan: g.plan, packet: g.packet, idempotencyKey: 'existing-format-1' }));
    const planFile = join(dirname(runFile), 'plan.json');
    writeFileSync(planFile, JSON.stringify(g.plan));
    const dry = await cli(['plan', '--dry-run', '--json', '--input', planFile, ...base(root)], { createRuntime: runtimeFor(h) });
    assert.equal(dry.code, 0, dry.out + dry.err);
    const run = await cli(['run', '--json', '--input', runFile, ...base(root)], { createRuntime: runtimeFor(h) });
    assert.equal(run.code, 0, run.out + run.err);
    assert.equal((JSON.parse(run.out) as { status: string }).status, 'launched');
    h.storage.close();
  });
});

describe('使い方の誤り・不正なタスクファイル（終了コード 2・何も起動しない）', () => {
  it('--task と --input は同時に使えない（plan / run）', async () => {
    const { root } = makeRepo();
    const h = harness();
    const task = writeTask();
    for (const argv of [
      ['plan', '--dry-run', '--task', task, '--input', task],
      ['run', '--task', task, '--input', task],
      ['run', '--input', task, '--task', task],
    ]) {
      const r = await cli([...argv, ...base(root)], { createRuntime: runtimeFor(h) });
      assert.equal(r.code, 2, argv.join(' '));
      assert.match(r.err, /--task and --input are mutually exclusive/);
      assert.match(r.err, /usage:/);
    }
    assert.equal(h.runner.launches.length, 0);
    h.storage.close();
  });

  it('--task も --input もなければ使い方の誤り。plan は引き続き --dry-run が必須', async () => {
    const missing = await cli(['run']);
    assert.equal(missing.code, 2);
    assert.match(missing.err, /missing --input <file> or --task <file>/);
    const noDry = await cli(['plan', '--task', writeTask()]);
    assert.equal(noDry.code, 2);
    assert.match(noDry.err, /plan requires --dry-run/);
    assert.equal((await cli(['run', '--task'])).code, 2);
  });

  it('task show の使い方の誤り（サブコマンド・ファイルなし・未知フラグ）', async () => {
    for (const argv of [['task'], ['task', 'new'], ['task', 'show'], ['task', 'show', '--json'], ['task', 'show', 'a.yaml', '--bogus'], ['task', 'show', 'a.yaml', 'b.yaml'], ['task', 'show', 'a.yaml', '--live']]) {
      const r = await cli(argv);
      assert.equal(r.code, 2, argv.join(' '));
      assert.match(r.err, /usage:/);
    }
  });

  const invalid: Array<[string, Record<string, unknown>, RegExp]> = [
    ['受入条件なし', { acceptanceCriteria: [] }, /task file is invalid: acceptanceCriteria:too_small/],
    ['未知のキー', { bogus: true }, /task file is invalid: \(root\):unrecognized_keys/],
    ['リポジトリ外へ出るパス', { allowedPaths: ['../outside'] }, /allowedPaths\.0:must be a repo-relative path/],
    ['モデル設定にないプール ID の見積り', { estimatedDemand: [{ poolId: 'pool-typo', low: 1, high: 2 }] }, /estimatedDemand\.0\.poolId:unknown-pool/],
  ];
  for (const [label, over, pattern] of invalid) {
    it(`不正なタスクファイルは固定文言で拒否する: ${label}`, async () => {
      const { root } = makeRepo();
      const h = harness();
      for (const argv of [['run', '--task'], ['plan', '--dry-run', '--task'], ['task', 'show']]) {
        const r = await cli([...argv, writeTask(over), ...base(root)], { createRuntime: runtimeFor(h) });
        assert.equal(r.code, 2, `${argv.join(' ')}: ${r.out}${r.err}`);
        assert.match(r.err, pattern);
        assert.equal(r.out, '');
      }
      assert.equal(h.runner.launches.length, 0);
      h.storage.close();
    });
  }

  it('存在しないファイル・YAML でないファイルは固定文言（パス・内容を出さない）', async () => {
    const { root } = makeRepo();
    const marker = 'BROKENYAMLMARKER0123456789';
    const broken = join(tempDir('broken'), 'task.yaml');
    writeFileSync(broken, `objective: [${marker}\n  : :`);
    const notYaml = await cli(['run', '--task', broken, ...base(root)]);
    assert.equal(notYaml.code, 2);
    assert.match(notYaml.err, /task file is not valid YAML/);
    assert.ok(!notYaml.err.includes(marker));

    const missingPath = join(tempRoot, 'no-such-dir-MISSINGPATHMARKER', 'task.yaml');
    const missing = await cli(['run', '--task', missingPath, ...base(root)]);
    assert.equal(missing.code, 2);
    assert.match(missing.err, /task file could not be read/);
    assert.ok(!missing.err.includes('MISSINGPATHMARKER'));
  });

  it('秘密値らしい文字列を含むタスクは、値を出さずに拒否する（stdout / stderr / DB）', async () => {
    const { root } = makeRepo();
    const h = harness();
    const secret = 'sk-ant-api03-SYNTHETICTOKEN0123456789abcdef';
    const r = await cli(['run', '--json', '--task', writeTask({ constraints: [`call with ${secret}`] }), ...base(root)], { createRuntime: runtimeFor(h) });
    assert.equal(r.code, 2);
    assert.match(r.err, /task file contains a secret-like value/);
    assert.ok(!r.out.includes(secret) && !r.err.includes(secret));
    assert.equal(h.runner.launches.length, 0);
    h.storage.close();
  });

  it('設定（policy / models）が読めないときは固定文言で終了コード 2', async () => {
    const { root } = makeRepo();
    const r = await cli(['run', '--task', writeTask(), '--repo', root, '--policy', join(root, 'missing-policy.yaml'), '--models', modelsPath]);
    assert.equal(r.code, 2);
    assert.match(r.err, /the policy or models config could not be loaded/);
  });

  it('タスクファイルが読めない場合、DB は開かず作成もしない', async () => {
    const { root } = makeRepo();
    const dbPath = join(tempDir('untouched db'), 'never created.sqlite');
    const r = await cli(['run', '--task', join(tempRoot, 'absent.yaml'), '--db', dbPath, ...base(root)]);
    assert.equal(r.code, 2);
    assert.throws(() => readFileSync(dbPath), /ENOENT/);
  });
});

describe('AO-019 R1-1: YAML パーサーの警告から入力値を漏らさない（実 CLI を子プロセスで実行）', () => {
  it('未知のタグを含むタスクファイルは固定文言で拒否し、プロセス終了までの stderr / stdout に入力値（秘密値らしい文字列）を出さない', () => {
    const marker = 'SYNTHETIC_TEST_VALUE_R11';
    const file = join(tempDir('yaml warning'), 'task.yaml');
    writeFileSync(file, `objective: !unknown Bearer ${marker}\nkind: feature\n`);
    const cliPath = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', 'src', 'cli', 'index.ts');
    let stdout = '';
    let stderr = '';
    let status: number | null = 0;
    try {
      stdout = execFileSync(process.execPath, [cliPath, 'task', 'show', file], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      const e = error as { status: number | null; stdout?: string; stderr?: string };
      status = e.status;
      stdout = e.stdout ?? '';
      stderr = e.stderr ?? '';
    }
    assert.equal(status, 2);
    assert.match(stderr, /task file is not valid YAML/);
    assert.ok(!stderr.includes(marker) && !stdout.includes(marker), 'input value must not appear');
    assert.ok(!stderr.includes('YAMLWarning'), 'no raw parser warning on stderr');
  });
});
