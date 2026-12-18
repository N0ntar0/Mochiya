/**
 * AO-023 統合テスト: `mochiya report --input <file>`（`report_result`）と `mochiya status --run <runId>`（`get_run_status`）。
 *
 * - `run --task` で起動した Task を、`status` で検証待ち（`awaitingVerification`）を確認 → 証跡付きの `report` で `SUCCEEDED` にできる
 *   （証跡なしの完了報告のあと / 再起動時の照合で完了が確定したあと の両方）
 * - 不正な入力（読めない・YAML でない・オブジェクトでない・スキーマ違反・秘密値入り）は終了コード 2 の固定文言、
 *   未知の Run・未知の attempt・確定済みへの再報告は終了コード 3。どれも入力値・秘密値を出さない
 * - `--live` のファイル DB で書込みリースを別プロセスが保持していれば、`report` は固定文言（stderr）と `writer-lease-held` で拒否され
 *   DB を変えない。`status` は読み取り専用で動く
 *
 * 実 LLM・実 CLI（claude / codex / agy / t3）・ネットワーク・認証は使わない（モックの AgentRunner / QuotaSource、一時 Git リポジトリのみ）。
 * プール ID・モデル ID・プロバイダー ID はすべて匿名の合成値。
 * 実行: node --test tests/integration/cli-report-status.test.ts
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { stringify as stringifyYaml } from 'yaml';
import { WRITER_LEASE_NOT_HELD_MESSAGE, runCli } from '../../src/cli/index.ts';
import type { CliRuntime, CliWriter } from '../../src/cli/index.ts';
import { createLiveRuntime } from '../../src/cli/live-runtime.ts';
import { loadPolicyConfig } from '../../src/core/config/loader.ts';
import type { AgentLaunchRequest, AgentLaunchResult, AgentLookupResult, AgentRunner, ProcessRunner, QuotaSource } from '../../src/core/contracts/ports.ts';
import type { ModelsConfig, PolicyConfig, PoolSnapshot, QuotaWindow, RouteKey } from '../../src/core/contracts/schemas.ts';
import type { RouterRoute } from '../../src/core/router/router.ts';
import { MochiyaOrchestratorService } from '../../src/mcp/service.ts';
import type { MochiyaToolResult, RouteCatalogSnapshot } from '../../src/mcp/service.ts';
import { SqliteStorage } from '../../src/storage/index.ts';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const policyPath = join(repoRoot, 'config', 'policies.yaml');
const policy: PolicyConfig = loadPolicyConfig(policyPath);
const tempRoot = mkdtempSync(join(tmpdir(), 'mochiya ao023 report '));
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
const SECRET = 'sk-ant-api03-SYNTHETICTOKEN0123456789abcdef';
const PASSING = { checks: [{ name: 'unit', result: 'pass' }, { name: 'typecheck', result: 'pass' }], reviewed: true };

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
  readonly lookupResults = new Map<string, AgentLookupResult>();
  launch(request: AgentLaunchRequest): Promise<AgentLaunchResult> {
    this.launches.push(request);
    return Promise.resolve({ externalRunId: `ext-${this.launches.length}`, observedRoute: request.route, startedAt: T0 });
  }
  lookup(idempotencyKeyHash: string): Promise<AgentLookupResult> {
    return Promise.resolve(this.lookupResults.get(idempotencyKeyHash) ?? { found: false, externalRunId: null, state: 'unknown', observedRoute: null });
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
  dbPath: string;
  storage: SqliteStorage;
  runner: MockRunner;
  service: MochiyaOrchestratorService;
}

function harness(options: { dbPath?: string; runner?: MockRunner } = {}): Harness {
  const dbPath = options.dbPath ?? join(tempDir('db'), 'state db.sqlite');
  const storage = new SqliteStorage({ dbPath });
  const runner = options.runner ?? new MockRunner();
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
  return { dbPath, storage, runner, service };
}

const runtimeFor =
  (h: Harness) =>
  (): CliRuntime => ({ service: h.service, close: () => {} });

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=Synthetic', '-c', 'user.email=synthetic@example.invalid', '-c', 'commit.gpgsign=false', ...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

/** `src/example/helper.ts` を含む初回コミット済みの一時リポジトリ。 */
function makeRepo(): string {
  const root = tempDir('target repo');
  git(root, 'init', '-q');
  mkdirSync(join(root, 'src', 'example'), { recursive: true });
  writeFileSync(join(root, 'src', 'example', 'helper.ts'), 'export const helper = 1;\n');
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', 'init');
  return root;
}

const modelsPath = join(tempDir('config'), 'models.yaml');
writeFileSync(modelsPath, stringifyYaml(MODELS));

function writeTask(): string {
  const file = join(tempDir('task file'), 'task.yaml');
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
    }),
  );
  return file;
}

/** `report --input` のファイルを書く（YAML / JSON はどちらも読める）。 */
function writeReport(body: unknown, format: 'yaml' | 'json' = 'yaml'): string {
  const file = join(tempDir('report input'), `report.${format}`);
  writeFileSync(file, format === 'json' ? JSON.stringify(body) : stringifyYaml(body));
  return file;
}

async function cli(argv: string[], deps: Parameters<typeof runCli>[1] = {}): Promise<{ code: number; out: string; err: string }> {
  const out = new Capture();
  const err = new Capture();
  const code = await runCli(argv, { stdout: out, stderr: err, now: () => new Date(T0), ...deps });
  return { code, out: out.text, err: err.text };
}

interface Started {
  runId: string;
  taskId: string;
  attemptId: string;
}

interface StatusJson {
  status: string;
  run: { runId: string; status: string } | null;
  halted: boolean;
  tasks: Array<{ taskId: string; status: string }>;
  attempts: Array<{ attemptId: string; taskId: string; ordinal: number; status: string }>;
  unresolvedIntents: Array<{ taskId: string; attemptId: string; status: string }>;
  awaitingVerification: Array<{ taskId: string; attemptId: string }>;
}

interface ReportJson {
  status: string;
  task: { taskId: string; status: string } | null;
  awaitingVerification: Array<{ taskId: string; attemptId: string }> | null;
  result: MochiyaToolResult;
}

async function statusJson(h: Harness, runId: string): Promise<StatusJson> {
  const r = await cli(['status', '--json', '--run', runId], { createRuntime: runtimeFor(h) });
  assert.equal(r.code, 0, r.out + r.err);
  return JSON.parse(r.out) as StatusJson;
}

/** `run --task` で 1 件起動し、`status --run` で attempt を確認する（CLI だけで完了手順に必要な ID を揃える）。 */
async function startViaCli(h: Harness): Promise<Started> {
  const root = makeRepo();
  const r = await cli(['run', '--json', '--task', writeTask(), '--repo', root, '--policy', policyPath, '--models', modelsPath], { createRuntime: runtimeFor(h) });
  assert.equal(r.code, 0, r.out + r.err);
  const plan = (JSON.parse(r.out) as { plan: MochiyaToolResult }).plan;
  const runId = String(plan.runId);
  const taskId = String(plan.taskId);
  const status = await statusJson(h, runId);
  assert.equal(status.attempts.length, 1);
  const attemptId = status.attempts[0]?.attemptId as string;
  assert.deepEqual(status.awaitingVerification, []);
  assert.deepEqual(status.unresolvedIntents.map((i) => i.status), ['DISPATCHED']);
  return { runId, taskId, attemptId };
}

const reportArgs = (s: Started, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  runId: s.runId,
  taskId: s.taskId,
  attemptId: s.attemptId,
  outcome: 'completed',
  externalTerminationConfirmed: true,
  ...extra,
});

/** DB の全テーブルの全行を 1 つの文字列にする（別の読み取り専用接続で読む）。 */
function dumpDb(dbPath: string): string {
  const raw = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const names = raw
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
      .all()
      .map((row) => String(row.name));
    return JSON.stringify(Object.fromEntries(names.map((name) => [name, raw.prepare(`SELECT * FROM "${name}"`).all().map((row) => ({ ...row }))])));
  } finally {
    raw.close();
  }
}

// ---------------------------------------------------------------------------

describe('mochiya status / report: 検証待ちの Task を証跡付きで SUCCEEDED にする', () => {
  it('証跡なしの完了報告で検証待ちになり、status で確認 → 証跡付きの report で Task・Run が SUCCEEDED になる', async () => {
    const h = harness();
    const s = await startViaCli(h);

    // 証跡なしの完了報告: attempt は確定するが品質ゲートは incomplete。Task は RUNNING のまま検証待ちに残る（終了コード 0: 確定はした）
    const first = await cli(['report', '--json', '--input', writeReport(reportArgs(s))], { createRuntime: runtimeFor(h) });
    assert.equal(first.code, 0, first.out + first.err);
    const firstJson = JSON.parse(first.out) as ReportJson;
    assert.equal(firstJson.status, 'finalized');
    assert.equal(firstJson.result.qualityGate, 'incomplete');
    assert.deepEqual(firstJson.task, { taskId: s.taskId, status: 'RUNNING' });
    assert.deepEqual(firstJson.awaitingVerification, [{ taskId: s.taskId, attemptId: s.attemptId }]);

    // status（テキスト）: 検証待ちの件数・対象・次の手順が出る
    const text = await cli(['status', '--run', s.runId], { createRuntime: runtimeFor(h) });
    assert.equal(text.code, 0, text.err);
    assert.match(text.out, new RegExp(`run: ${s.runId} RUNNING`));
    assert.match(text.out, /awaitingVerification: 1/);
    assert.ok(text.out.includes(`task ${s.taskId} attempt ${s.attemptId}`), text.out);
    assert.match(text.out, /next: mochiya report --input <file>/);
    const before = await statusJson(h, s.runId);
    assert.equal(before.status, 'found');
    assert.deepEqual(before.awaitingVerification, [{ taskId: s.taskId, attemptId: s.attemptId }]);
    assert.deepEqual(before.attempts.map((a) => a.status), ['SUCCEEDED']);
    assert.deepEqual(before.unresolvedIntents, []);

    // 合格の証跡付き報告（JSON 入力）: Task は SUCCEEDED、Run も SUCCEEDED（G-RESULT 不要の normal リスク）
    const done = await cli(['report', '--input', writeReport(reportArgs(s, { evidence: PASSING }), 'json')], { createRuntime: runtimeFor(h) });
    assert.equal(done.code, 0, done.out + done.err);
    assert.match(done.out, /report: finalized/);
    assert.match(done.out, /qualityGate: passed \(checks pass=2 fail=0 notRun=0\)/);
    assert.ok(done.out.includes(`task: ${s.taskId} SUCCEEDED`), done.out);
    assert.ok(done.out.includes(`run: ${s.runId} SUCCEEDED`), done.out);
    assert.match(done.out, /nextAction: none/);
    assert.equal(h.storage.tasks.get(s.taskId)?.status, 'SUCCEEDED');
    assert.equal(h.storage.runs.get(s.runId)?.status, 'SUCCEEDED');

    const afterStatus = await statusJson(h, s.runId);
    assert.deepEqual(afterStatus.awaitingVerification, []);
    assert.deepEqual(afterStatus.tasks, [{ taskId: s.taskId, status: 'SUCCEEDED' }]);
    assert.equal(afterStatus.run?.status, 'SUCCEEDED');

    // 完了後の再報告は拒否（終了コード 3）・何も変わらない
    const again = await cli(['report', '--json', '--input', writeReport(reportArgs(s, { evidence: PASSING }))], { createRuntime: runtimeFor(h) });
    assert.equal(again.code, 3);
    assert.equal((JSON.parse(again.out) as ReportJson).result.reason, 'ALREADY_FINALIZED');
    assert.equal(h.storage.tasks.get(s.taskId)?.status, 'SUCCEEDED');
    assert.equal(h.runner.launches.length, 1, 'report / status never launch');
    h.storage.close();
  });

  it('再起動時の照合で完了が確定した Task: status で検証待ちを確認し、不合格の証跡は拒否、合格の証跡で SUCCEEDED（--db のファイル DB）', async () => {
    const h = harness();
    const s = await startViaCli(h);
    const hash = h.runner.launches[0]?.idempotencyKeyHash as string;
    h.storage.close();

    // 子が外部で完了していた状況の再起動: 同じ DB を開き直して照合する（起動はしない）
    const runner2 = new MockRunner();
    runner2.lookupResults.set(hash, { found: true, externalRunId: 'ext-recovered', state: 'completed', observedRoute: ROUTE_A });
    const h2 = harness({ dbPath: h.dbPath, runner: runner2 });
    await h2.service.recoverOnRestart();
    assert.equal(runner2.launches.length, 0);

    const status = await statusJson(h2, s.runId);
    assert.deepEqual(status.awaitingVerification, [{ taskId: s.taskId, attemptId: s.attemptId }]);
    assert.equal(status.run?.status, 'RUNNING');

    // 不合格の証跡: 拒否（終了コード 3）・検証待ちのまま
    const failing = await cli(['report', '--input', writeReport(reportArgs(s, { evidence: { checks: [{ name: 'unit', result: 'fail' }] } }))], { createRuntime: runtimeFor(h2) });
    assert.equal(failing.code, 3, failing.out + failing.err);
    assert.match(failing.out, /report: rejected \(ALREADY_FINALIZED\)/);
    assert.match(failing.out, /awaitingVerification: yes/);
    assert.equal(h2.storage.tasks.get(s.taskId)?.status, 'RUNNING');

    const done = await cli(['report', '--json', '--input', writeReport(reportArgs(s, { evidence: PASSING }))], { createRuntime: runtimeFor(h2) });
    assert.equal(done.code, 0, done.out + done.err);
    const json = JSON.parse(done.out) as ReportJson;
    assert.equal(json.status, 'finalized');
    assert.equal(json.result.replayed, true);
    assert.equal(json.result.qualityGate, 'passed');
    assert.deepEqual(json.task, { taskId: s.taskId, status: 'SUCCEEDED' });
    assert.deepEqual(json.awaitingVerification, []);
    assert.equal(h2.storage.runs.get(s.runId)?.status, 'SUCCEEDED');
    h2.storage.close();
  });

  it('終了を確認していない報告は何も確定しない（終了コード 3・not-finalized）', async () => {
    const h = harness();
    const s = await startViaCli(h);
    const r = await cli(['report', '--input', writeReport(reportArgs(s, { externalTerminationConfirmed: false }))], { createRuntime: runtimeFor(h) });
    assert.equal(r.code, 3, r.out + r.err);
    assert.match(r.out, /report: not-finalized/);
    assert.match(r.out, /nextAction: await_termination/);
    assert.equal(h.storage.tasks.get(s.taskId)?.status, 'RUNNING');
    assert.deepEqual((await statusJson(h, s.runId)).unresolvedIntents.map((i) => i.status), ['DISPATCHED']);
    h.storage.close();
  });
});

describe('使い方の誤り・不正な入力・未知の Run（終了コード 2 / 3・固定文言・秘密値を出さない）', () => {
  it('report は --input、status は --run が必須。未知のフラグ・余分な引数も使い方の誤り', async () => {
    for (const [argv, pattern] of [
      [['report'], /missing --input <file> \(report_result arguments\)/],
      [['report', '--json'], /missing --input/],
      [['status'], /missing --run <runId>/],
      [['status', '--run'], /missing value for --run/],
      [['status', '--run', 'run-x', '--input', 'a.yaml'], /unknown flag --input/],
      [['report', '--input', 'a.yaml', '--run', 'run-x'], /unknown flag --run/],
      [['report', '--input', 'a.yaml', '--task', 'a.yaml'], /unknown flag --task/],
      [['status', '--run', 'run-x', 'extra'], /unexpected argument/],
      [['status', '--run', 'run-x', '--catalog', 'caps.json'], /--catalog requires --live/],
    ] as Array<[string[], RegExp]>) {
      const r = await cli(argv);
      assert.equal(r.code, 2, argv.join(' '));
      assert.match(r.err, pattern, argv.join(' '));
      assert.match(r.err, /usage:/);
      assert.equal(r.out, '');
    }
  });

  it('--help に report / status の使い方が出る', async () => {
    const r = await cli(['--help']);
    assert.equal(r.code, 0);
    assert.match(r.out, /mochiya report --input <file>/);
    assert.match(r.out, /mochiya status --run <runId>/);
  });

  it('未知の Run は固定文言で終了コード 3（runId を出さない）', async () => {
    const h = harness();
    const marker = 'run-UNKNOWNRUNMARKER';
    const text = await cli(['status', '--run', marker], { createRuntime: runtimeFor(h) });
    assert.equal(text.code, 3);
    assert.equal(text.out, 'status: run not found (RUN_NOT_FOUND)\n');
    assert.ok(!text.err.includes(marker));
    const json = await cli(['status', '--json', '--run', marker], { createRuntime: runtimeFor(h) });
    assert.equal(json.code, 3);
    const body = JSON.parse(json.out) as { status: string; reason: string };
    assert.equal(body.status, 'not-found');
    assert.equal(body.reason, 'RUN_NOT_FOUND');
    assert.ok(!json.out.includes(marker));
    h.storage.close();
  });

  it('未知の Run / attempt への report は ATTEMPT_NOT_FOUND で終了コード 3（何も変えない）', async () => {
    const h = harness();
    const s = await startViaCli(h);
    const before = dumpDb(h.dbPath);
    for (const over of [{ runId: 'run-unknown' }, { attemptId: 'attempt-unknown' }]) {
      const r = await cli(['report', '--input', writeReport(reportArgs(s, { evidence: PASSING, ...over }))], { createRuntime: runtimeFor(h) });
      assert.equal(r.code, 3, JSON.stringify(over));
      assert.match(r.out, /report: rejected \(ATTEMPT_NOT_FOUND\)/);
    }
    assert.equal(dumpDb(h.dbPath), before);
    h.storage.close();
  });

  it('秘密値らしい runId は status が終了コード 2 の固定文言で拒否する（値を出さない）', async () => {
    const h = harness();
    const r = await cli(['status', '--run', SECRET], { createRuntime: runtimeFor(h) });
    assert.equal(r.code, 2);
    assert.match(r.err, /invalid get_run_status arguments \(runId:custom\)/);
    assert.ok(!r.out.includes(SECRET) && !r.err.includes(SECRET));
    h.storage.close();
  });

  it('読めない・YAML でない・オブジェクトでない入力は、DB を開く前に固定文言で終了コード 2（パス・内容を出さない）', async () => {
    let opened = 0;
    const deps = {
      createRuntime: (): CliRuntime => {
        opened += 1;
        throw new Error('runtime must not be opened');
      },
    };
    const missing = await cli(['report', '--input', join(tempRoot, 'no-such-dir-MISSINGPATHMARKER', 'report.yaml')], deps);
    assert.equal(missing.code, 2);
    assert.match(missing.err, /report input could not be read/);
    assert.ok(!missing.err.includes('MISSINGPATHMARKER'));

    const brokenMarker = 'BROKENYAMLMARKER0123456789';
    const broken = join(tempDir('broken'), 'report.yaml');
    writeFileSync(broken, `runId: [${brokenMarker}\n  : :`);
    const notYaml = await cli(['report', '--input', broken], deps);
    assert.equal(notYaml.code, 2);
    assert.match(notYaml.err, /report input is not valid YAML \/ JSON/);
    assert.ok(!notYaml.err.includes(brokenMarker));

    // 未知のタグ（YAML パーサーの警告）: 警告に入力行を含めて出さない
    const tagged = join(tempDir('tagged'), 'report.yaml');
    writeFileSync(tagged, `runId: !unknown Bearer ${SECRET}\noutcome: completed\n`);
    const warned = await cli(['report', '--input', tagged], deps);
    assert.equal(warned.code, 2);
    assert.match(warned.err, /report input is not valid YAML \/ JSON/);
    assert.ok(!warned.err.includes(SECRET) && !warned.out.includes(SECRET));

    for (const body of ['- a\n- b\n', '42\n', '']) {
      const file = join(tempDir('not object'), 'report.yaml');
      writeFileSync(file, body);
      const r = await cli(['report', '--input', file], deps);
      assert.equal(r.code, 2, JSON.stringify(body));
      assert.match(r.err, /--input must contain a report_result object/);
    }
    assert.equal(opened, 0);
  });

  it('スキーマ違反の入力は終了コード 2（問題箇所のパスと種別だけ。値・秘密値を出さず、DB も変えない）', async () => {
    const h = harness();
    const s = await startViaCli(h);
    const before = dumpDb(h.dbPath);
    const cases: Array<[Record<string, unknown>, RegExp]> = [
      [{ outcome: 'done' }, /invalid report_result arguments \(outcome:invalid_(enum_)?value\)/],
      [{ externalTerminationConfirmed: undefined }, /externalTerminationConfirmed:invalid_type/],
      [{ token: `Bearer ${SECRET}` }, /\(root\):unrecognized_keys/],
      [{ attemptId: SECRET }, /attemptId:custom/],
      [{ evidence: { checks: [{ name: 'unit', result: 'passed' }] } }, /evidence\.checks\.0\.result:invalid_(enum_)?value/],
    ];
    for (const [over, pattern] of cases) {
      const r = await cli(['report', '--input', writeReport(reportArgs(s, over), 'json')], { createRuntime: runtimeFor(h) });
      assert.equal(r.code, 2, `${JSON.stringify(over)}: ${r.out}${r.err}`);
      assert.match(r.err, pattern);
      assert.equal(r.out, '');
      assert.ok(!r.err.includes(SECRET));
    }
    assert.equal(dumpDb(h.dbPath), before);
    h.storage.close();
  });

  it('検査名に秘密値らしい文字列があっても、報告は件数だけを残し stdout / stderr / DB に値を出さない', async () => {
    const h = harness();
    const s = await startViaCli(h);
    const r = await cli(['report', '--json', '--input', writeReport(reportArgs(s, { evidence: { checks: [{ name: `token ${SECRET}`, result: 'pass' }] } }))], {
      createRuntime: runtimeFor(h),
    });
    assert.equal(r.code, 0, r.out + r.err);
    assert.equal((JSON.parse(r.out) as ReportJson).task?.status, 'SUCCEEDED');
    assert.ok(!r.out.includes(SECRET) && !r.err.includes(SECRET));
    assert.ok(!dumpDb(h.dbPath).includes(SECRET));
    h.storage.close();
  });
});

describe('--live: 書込みリースを別プロセスが保持している DB', () => {
  const noProcesses: ProcessRunner = {
    run: () => Promise.reject(new Error('no external process may run in this test')),
  } as unknown as ProcessRunner;
  const liveDeps = { cwd: repoRoot, createLiveRuntime: (o: Parameters<typeof createLiveRuntime>[0]) => createLiveRuntime({ ...o, runner: noProcesses }) };

  it('report は固定文言（stderr）と writer-lease-held で拒否し DB を変えない。status は読み取り専用で検証待ちを出す', async () => {
    // 検証待ちの Task を持つファイル DB を用意する（リースを使わない別の接続で作り、閉じる）
    const h = harness();
    const s = await startViaCli(h);
    assert.equal((await cli(['report', '--input', writeReport(reportArgs(s))], { createRuntime: runtimeFor(h) })).code, 0);
    h.storage.close();

    const holder = createLiveRuntime({
      dbPath: h.dbPath,
      policyPath,
      modelsPath: join(repoRoot, 'config', 'models.example.yaml'),
      repoRoot,
      runner: noProcesses,
      offlineCatalog: () => ({ catalogVersion: 'offline', routes: [], runtimeModes: [] }),
    });
    assert.deepEqual(holder.writerLease, { status: 'held' });
    try {
      const before = dumpDb(h.dbPath);
      const refused = await cli(['report', '--live', '--db', h.dbPath, '--input', writeReport(reportArgs(s, { evidence: PASSING }))], liveDeps);
      assert.equal(refused.code, 3, refused.out + refused.err);
      assert.ok(refused.err.includes(WRITER_LEASE_NOT_HELD_MESSAGE), refused.err);
      assert.match(refused.out, /report: rejected \(writer-lease-held\)/);
      assert.equal(dumpDb(h.dbPath), before);

      const status = await cli(['status', '--live', '--json', '--db', h.dbPath, '--run', s.runId], liveDeps);
      assert.equal(status.code, 0, status.out + status.err);
      const json = JSON.parse(status.out) as StatusJson;
      assert.deepEqual(json.awaitingVerification, [{ taskId: s.taskId, attemptId: s.attemptId }]);
      assert.equal(json.run?.status, 'RUNNING');
    } finally {
      holder.close();
    }

    // リースが空けば、同じ --live の report で完了できる
    const done = await cli(['report', '--live', '--db', h.dbPath, '--input', writeReport(reportArgs(s, { evidence: PASSING }))], liveDeps);
    assert.equal(done.code, 0, done.out + done.err);
    assert.ok(done.out.includes(`task: ${s.taskId} SUCCEEDED`), done.out);
  });
});

describe('AO-023 R1-1: YAML の複合キー（コレクションのキー）の内容を stderr に漏らさない（実 CLI を子プロセスで実行）', () => {
  it('report と task show は、コレクションのキーを含む入力を固定文言で拒否し、プロセス終了までの stdout / stderr にキーの内容を出さない', () => {
    const marker = 'LEAKMARKER_R11_COLLECTION_KEY';
    const dir = mkdtempSync(join(tmpdir(), 'mochiya ao023 yaml key '));
    try {
      const file = join(dir, 'input.yaml');
      writeFileSync(file, `? [${marker}]\n: value\n`);
      const cliPath = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', 'src', 'cli', 'index.ts');
      for (const argv of [['report', '--input', file], ['task', 'show', file]]) {
        let stdout = '';
        let stderr = '';
        let status: number | null = 0;
        try {
          stdout = execFileSync(process.execPath, [cliPath, ...argv], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
        } catch (error) {
          const e = error as { status: number | null; stdout?: string; stderr?: string };
          status = e.status;
          stdout = e.stdout ?? '';
          stderr = e.stderr ?? '';
        }
        assert.equal(status, 2, argv[0]);
        assert.ok(!stdout.includes(marker) && !stderr.includes(marker), `${argv[0]}: key content must not appear`);
        assert.ok(!/Warning: Keys with collection values/.test(stderr), `${argv[0]}: no raw yaml warning`);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
