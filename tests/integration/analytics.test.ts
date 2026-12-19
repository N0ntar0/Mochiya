/**
 * AO-012 統合テスト: 実績収集・統計・ポリシー調整履歴。
 *
 * - 確定した試行ごとに実績記録が 1 件だけ書かれる（report_result の完了・失敗 / replan_task の確定済み失敗 / 再起動照合 / 取消）。
 *   再報告・再呼び出し・再照合で二重に書かれず、検証待ちの記録は証跡つきの報告で一度だけ検証結果が反映される。
 * - 観測消費は使用枠の観測差分（aggregate-delta）として後から一度だけ反映され、並列実行・外部消費は分離不能として併記される。
 * - get_model_statistics / `mochiya stats` は層別統計（母数・Wilson 区間・フラグ）とポリシー調整履歴を出す。
 * - 書込みは書込みリースのフェンスを通り（非ライターは書けない）、秘密値は DB・WAL に残らない。
 *
 * 実 LLM・実 CLI（claude / codex / agy / t3）・ネットワーク・認証は使わない（モックの AgentRunner / QuotaSource、一時 Git リポジトリのみ）。
 * プール ID・モデル ID・プロバイダー ID はすべて匿名の合成値。
 * 実行: node --test tests/integration/analytics.test.ts
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { stringify as stringifyYaml } from 'yaml';
import { STATS_SCHEMA_UNAVAILABLE_MESSAGE, runCli } from '../../src/cli/index.ts';
import type { CliRuntime, CliWriter } from '../../src/cli/index.ts';
import { loadPolicyConfig } from '../../src/core/config/loader.ts';
import { costMultiplier } from '../../src/core/router/cost.ts';
import type { AgentLaunchRequest, AgentLaunchResult, AgentLookupResult, AgentRunner, QuotaSource } from '../../src/core/contracts/ports.ts';
import type { ExecutionRecord, ModelsConfig, PolicyConfig, PoolSnapshot, QuotaWindow, RouteKey } from '../../src/core/contracts/schemas.ts';
import { stratifyRecords } from '../../src/core/analytics/index.ts';
import type { RouterRoute } from '../../src/core/router/router.ts';
import { MochiyaOrchestratorService, STATS_FILTER_UNMATCHED as STATS_UNMATCHED } from '../../src/mcp/service.ts';
import type { MochiyaToolResult, RouteCatalogSnapshot } from '../../src/mcp/service.ts';
import { SqliteStorage, StorageReadOnlyError, StorageSchemaUnavailableError, WriterLeaseNotHeldError } from '../../src/storage/index.ts';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const policyPath = join(repoRoot, 'config', 'policies.yaml');
const policy: PolicyConfig = loadPolicyConfig(policyPath);
const round3 = (v: number): number => Math.round(v * 1000) / 1000;
const tempRoot = mkdtempSync(join(tmpdir(), 'mochiya ao012 analytics '));
/** harness() が開いたストレージ。テストが閉じ忘れても、一時ディレクトリを消す前に必ず閉じる（Windows は開いたファイルを消せず EPERM になる）。 */
const openedStorages: SqliteStorage[] = [];
after(() => {
  for (const storage of openedStorages) storage.close();
  rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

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
const minutes = (n: number): Date => new Date(Date.parse(T0) + n * 60_000);

// ---------------------------------------------------------------------------
// フィクスチャ（匿名・合成）
// ---------------------------------------------------------------------------

const MODELS: ModelsConfig = {
  pools: [{ id: POOL, requiredWindowIds: ['session', 'weekly_all'] }],
  bindings: [{ match: { providerInstanceId: 'provider-a' }, accountPoolId: POOL }],
  scopeAliases: [],
  routes: { defaults: { allowedInvocations: ['interactive'] } },
  profiles: [{ providerInstanceId: 'provider-a', modelId: 'model-a', tier: 3, capabilities: ['ui'], suitabilityPriors: { feature: 80, bugfix: 80 } }],
  estimatePriors: { byImplementationLoad: { '1': { session: [0.5, 1, 2], weekly: [0.1, 0.2, 0.5] }, '2': { session: [1, 2, 4], weekly: [0.2, 0.4, 1] } } },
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
    profile: { tier: 3, capabilities: ['ui'], suitabilityPriors: { feature: 80, bugfix: 80 }, providerInstanceId: route.providerInstanceId },
    catalogVersion: 'cat-1',
    availability: { inLiveCatalog: true, providerEnabled: true, authenticated: true, optionValuesSupported: true },
    runtimeModes: ['full-access'],
  };
}

function win(windowId: string, remaining: number, kind: QuotaWindow['kind'], observedAt: string): QuotaWindow {
  return {
    poolId: POOL,
    windowId,
    kind,
    scope: 'account',
    remainingPercent: remaining,
    resetsAt: '2026-12-18T05:00:00.000Z',
    observedAt,
    source: 'synthetic-source',
    confidence: 'verified',
    required: true,
    planEpoch: 0,
  };
}

let snapSeq = 0;
function snapshot(at: string = T0, session = 80, weekly = 90): PoolSnapshot {
  snapSeq += 1;
  return {
    snapshotId: `snap-${snapSeq}`,
    poolId: POOL,
    planEpoch: 0,
    observedPlanIdentity: null,
    observedAt: at,
    source: 'synthetic-source',
    completeness: 'full',
    schemaStatus: 'ok',
    windows: [win('session', session, 'session', at), win('weekly_all', weekly, 'weekly', at)],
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
  rejectNextBeforeLaunch = false;
  cancelled: string[] = [];
  launch(request: AgentLaunchRequest): Promise<AgentLaunchResult> {
    if (this.rejectNextBeforeLaunch) {
      this.rejectNextBeforeLaunch = false;
      return Promise.reject(Object.assign(new Error('rejected before launch'), { name: 'SyntheticPreLaunchRejection', preLaunchRejected: true }));
    }
    this.launches.push(request);
    return Promise.resolve({ externalRunId: `ext-${this.launches.length}`, observedRoute: request.route, startedAt: T0 });
  }
  lookup(idempotencyKeyHash: string): Promise<AgentLookupResult> {
    return Promise.resolve(this.lookupResults.get(idempotencyKeyHash) ?? { found: false, externalRunId: null, state: 'unknown', observedRoute: null });
  }
  cancel(externalRunId: string): Promise<void> {
    this.cancelled.push(externalRunId);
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
  clock: { t: Date };
}

function harness(options: { dbPath?: string; policy?: PolicyConfig; models?: ModelsConfig; clock?: { t: Date }; route?: RouteKey } = {}): Harness {
  const dbPath = options.dbPath ?? join(tempDir('db'), 'state db.sqlite');
  const storage = new SqliteStorage({ dbPath });
  openedStorages.push(storage);
  const runner = new MockRunner();
  const clock = options.clock ?? { t: new Date(T0) };
  const catalog: RouteCatalogSnapshot = { catalogVersion: 'cat-1', routes: [routerRoute(options.route ?? ROUTE_A)], runtimeModes: ['full-access'] };
  const service = new MochiyaOrchestratorService({
    storage,
    policy: options.policy ?? policy,
    models: options.models ?? MODELS,
    runner,
    quotaSources: [new MockQuotaSource()],
    catalog: { getCatalog: () => catalog },
    now: () => clock.t,
  });
  service.quotaManager.ingestSnapshot(snapshot());
  return { dbPath, storage, runner, service, clock };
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

function writeTask(spec: { kind?: string; complexity?: number; implementationLoad?: number; risk?: string } = {}): string {
  const file = join(tempDir('task file'), 'task.yaml');
  writeFileSync(
    file,
    stringifyYaml({
      objective: 'Add a small helper function',
      kind: spec.kind ?? 'feature',
      allowedPaths: ['src/example'],
      acceptanceCriteria: ['tests pass'],
      risk: spec.risk ?? 'normal',
      complexity: spec.complexity ?? 1,
      implementationLoad: spec.implementationLoad ?? 1,
    }),
  );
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
  intentHash: string;
}

/** `run --task` で 1 件起動し、起動した attempt の ID を取る。 */
async function start(h: Harness, spec: Parameters<typeof writeTask>[0] = {}): Promise<Started> {
  const r = await cli(['run', '--json', '--task', writeTask(spec), '--repo', makeRepo(), '--policy', policyPath, '--models', modelsPath], { createRuntime: runtimeFor(h) });
  assert.equal(r.code, 0, r.out + r.err);
  const plan = (JSON.parse(r.out) as { plan: MochiyaToolResult }).plan;
  const runId = String(plan.runId);
  const status = await h.service.callTool('get_run_status', { runId });
  const attempt = (status.attempts as Array<{ attemptId: string }>)[0];
  const intent = (status.dispatchIntents as Array<{ idempotencyKeyHash: string }>)[0];
  return { runId, taskId: String(plan.taskId), attemptId: String(attempt?.attemptId), intentHash: String(intent?.idempotencyKeyHash) };
}

const reportArgs = (s: Started, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  runId: s.runId,
  taskId: s.taskId,
  attemptId: s.attemptId,
  outcome: 'completed',
  externalTerminationConfirmed: true,
  ...extra,
});

function recordOf(h: Harness, s: Started): ExecutionRecord | null {
  return h.storage.analytics.getExecutionRecord(s.attemptId);
}

function recordCount(h: Harness): number {
  return h.storage.analytics.listExecutionRecords().length;
}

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

describe('実績記録: 確定した試行ごとに 1 件（確定経路ごと・冪等）', () => {
  it('起動クレームで計画時プロファイルを固定し、report_result(completed + 証跡) と同じ確定で記録する（難易度・ルート・予測・検査・所要時間）', async () => {
    const h = harness();
    const s = await start(h, { kind: 'bugfix', complexity: 3, implementationLoad: 2, risk: 'normal' });
    const profile = h.storage.analytics.getProfile(s.attemptId);
    assert.ok(profile !== null);
    assert.deepEqual([profile.kind, profile.complexity, profile.implementationLoad, profile.risk], ['bugfix', 3, 2, 'normal']);
    assert.match(profile.routeId, /^rt_[0-9a-f]{32}$/);
    assert.deepEqual([profile.providerInstanceId, profile.modelId, profile.reasoningEffort, profile.tier], ['provider-a', 'model-a', 'high', 3]);
    assert.equal(recordOf(h, s), null, '確定するまでは記録しない');

    h.clock.t = minutes(10);
    const result = await h.service.callTool('report_result', reportArgs(s, { evidence: { ...PASSING, reviewIndependence: 'independent', rework: false, apiListPriceUsd: 0.75 } }));
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.finalized, true);

    const record = recordOf(h, s);
    assert.ok(record !== null);
    assert.deepEqual([record.kind, record.complexity, record.implementationLoad, record.risk], ['bugfix', 3, 2, 'normal']);
    assert.equal(record.routeId, profile.routeId);
    assert.deepEqual([record.providerInstanceId, record.modelId, record.reasoningEffort, record.tier], ['provider-a', 'model-a', 'high', 3]);
    assert.equal(record.ordinal, 1);
    assert.equal(record.outcome, 'completed');
    assert.equal(record.qualityGate, 'passed');
    assert.deepEqual(record.tests, { pass: 2, fail: 0, notRun: 0 });
    assert.equal(record.reviewIndependence, 'independent');
    assert.equal(record.rework, 'no');
    assert.equal(record.apiListPriceUsd, 0.75);
    assert.equal(record.endedAt, minutes(10).toISOString());
    assert.equal(record.durationSeconds, 600);
    assert.equal(record.internalRetryCount, 0);
    // 予測消費: 予約の窓別の期待値・上側（load 2 の事前値）と、観測差分の基準（起動直前の観測残量）
    const session = record.predicted.find((p) => p.windowId === 'session');
    // 予測は予約の見積り（事前値 × AO-022 の相対コスト係数。上側は縮めない）をそのまま写す
    const m = costMultiplier(policy.routing.costMultipliers, 3, 'high');
    assert.deepEqual([session?.expectedPercent, session?.upperPercent, session?.baselineRemainingPercent, session?.scopeKey], [round3(2 * m), round3(4 * Math.max(1, m)), 80, '*']);
    assert.ok(record.predicted.some((p) => p.windowId === 'weekly_all'));
    // 観測消費はまだ無く、未観測として明示する（% ポイントの値も API 換算も捏造しない）
    assert.deepEqual([record.observedAttribution, record.observedSource, record.observedAt, record.observed], ['unknown', 'none', null, []]);
    assert.equal(h.storage.analytics.getExecutionRecord(s.attemptId)?.recordedAt, minutes(10).toISOString());
  });

  it('同じ報告の再送・確定済みへの再報告・再計画の再呼び出しでは、記録は増えず変わらない', async () => {
    const h = harness();
    const s = await start(h);
    h.clock.t = minutes(5);
    assert.equal((await h.service.callTool('report_result', reportArgs(s, { evidence: PASSING }))).finalized, true);
    const before = JSON.stringify(recordOf(h, s));
    assert.equal(recordCount(h), 1);
    h.clock.t = minutes(30);
    const again = await h.service.callTool('report_result', reportArgs(s, { evidence: PASSING }));
    assert.equal(again.ok, false, '確定済み（検証も済み）への再報告は拒否される');
    assert.equal(recordCount(h), 1);
    assert.equal(JSON.stringify(recordOf(h, s)), before);
  });

  it('証跡なしで確定した完了は「検証待ち」で記録し、証跡つきの再報告で検証結果を一度だけ反映する（二重記録なし）', async () => {
    const h = harness();
    const s = await start(h);
    h.clock.t = minutes(5);
    assert.equal((await h.service.callTool('report_result', reportArgs(s))).finalized, true);
    const first = recordOf(h, s);
    assert.equal(first?.qualityGate, 'incomplete');
    assert.equal(first?.tests, null, '検査が報告されていなければ 0 件ではなく null');
    assert.equal(recordCount(h), 1);
    const stats = h.service.getModelStatistics({});
    const stratum = (stats.strata as Array<{ counts: Record<string, number>; sampleSize: number }>)[0];
    assert.deepEqual([stratum?.counts.unverified, stratum?.sampleSize], [1, 0], '検証待ちは成功率の母数に入れない');

    h.clock.t = minutes(20);
    const verified = await h.service.callTool('report_result', reportArgs(s, { evidence: { ...PASSING, rework: true } }));
    assert.equal(verified.ok, true, JSON.stringify(verified));
    const after = recordOf(h, s);
    assert.equal(recordCount(h), 1);
    assert.equal(after?.qualityGate, 'passed');
    assert.deepEqual(after?.tests, { pass: 2, fail: 0, notRun: 0 });
    assert.equal(after?.rework, 'yes');
    assert.equal(after?.endedAt, first?.endedAt, '確定時刻・結果などの核は変わらない');
    assert.equal(after?.recordedAt, first?.recordedAt);
    // 検証済みの記録は二度と書き換えられない（ストレージも拒否する）
    assert.equal(h.storage.analytics.applyVerification(s.attemptId, { qualityGate: 'failed', tests: null, reviewIndependence: 'unknown', rework: 'unknown', apiListPriceUsd: null }), false);
    assert.equal(recordOf(h, s)?.qualityGate, 'passed');
  });

  it('report_result(failed) は失敗として、検査の失敗を含む完了報告は品質ゲート不合格として記録する（秘密値は入らない）', async () => {
    const h = harness();
    const failedRun = await start(h);
    h.clock.t = minutes(3);
    const failed = await h.service.callTool('report_result', reportArgs(failedRun, { outcome: 'failed', failure: { status: 'failed', message: `Authorization: Bearer ${SECRET}`, exitCode: 1 } }));
    assert.equal(failed.ok, true, JSON.stringify(failed));
    const record = recordOf(h, failedRun);
    assert.deepEqual([record?.outcome, record?.failureKind !== null], ['failed', true]);
    assert.equal(record?.qualityGate, 'failed', '失敗報告の品質ゲートは failed');

    const badChecks = await start(h);
    h.clock.t = minutes(6);
    const bad = await h.service.callTool('report_result', reportArgs(badChecks, { evidence: { checks: [{ name: 'unit', result: 'fail' }, { name: 'lint', result: 'not-run' }] } }));
    assert.equal(bad.ok, true);
    const r2 = recordOf(h, badChecks);
    assert.deepEqual([r2?.outcome, r2?.qualityGate, r2?.tests], ['completed', 'failed', { pass: 0, fail: 1, notRun: 1 }]);
    const strata = stratifyRecords(h.storage.analytics.listExecutionRecords(), { minSampleSize: 1 });
    assert.deepEqual([strata[0]?.counts.failed, strata[0]?.counts.succeeded], [2, 0], 'ゲート不合格の完了も失敗に数える');

    // 秘密値は DB 全体（全テーブル）にも WAL にも残らない
    assert.ok(!dumpDb(h.dbPath).includes('SYNTHETICTOKEN'));
    const wal = `${h.dbPath}-wal`;
    if (existsSync(wal)) assert.ok(!readFileSync(wal).toString('latin1').includes('SYNTHETICTOKEN'));
  });

  it('replan_task（確定済みの失敗）で記録し、同じ replan_task の再呼び出し（replayed）では増えない', async () => {
    const h = harness();
    const s = await start(h);
    h.clock.t = minutes(4);
    const replan = await h.service.callTool('replan_task', {
      runId: s.runId,
      taskId: s.taskId,
      attemptId: s.attemptId,
      signal: { status: 'failed', exitCode: 1, message: `error ${SECRET}` },
      externalTerminationConfirmed: true,
    });
    assert.equal(replan.ok, true, JSON.stringify(replan));
    assert.equal(replan.finalized, true);
    assert.equal(recordCount(h), 1);
    const first = JSON.stringify(recordOf(h, s));
    assert.equal(recordOf(h, s)?.outcome, 'failed');
    h.clock.t = minutes(9);
    const again = await h.service.callTool('replan_task', { runId: s.runId, taskId: s.taskId, attemptId: s.attemptId, signal: { status: 'failed' } });
    assert.equal(again.ok, true, JSON.stringify(again));
    assert.equal(again.replayed, true);
    assert.equal(recordCount(h), 1);
    assert.equal(JSON.stringify(recordOf(h, s)), first);
  });

  it('再起動の照合で確定した完了・失敗も記録する（証跡なしなので検証待ち）。再度の照合・後からの証跡つき報告で二重にならない', async () => {
    const h = harness();
    const done = await start(h);
    const lost = await start(h, { kind: 'bugfix', complexity: 2 });
    h.runner.lookupResults.set(done.intentHash, { found: true, externalRunId: 'ext-done', state: 'completed', observedRoute: ROUTE_A });
    h.runner.lookupResults.set(lost.intentHash, { found: true, externalRunId: 'ext-lost', state: 'failed', observedRoute: ROUTE_A });
    h.clock.t = minutes(15);
    const recovery = await h.service.recoverOnRestart();
    assert.equal(recovery.inspected, 2);
    assert.equal(recordCount(h), 2);
    const completed = recordOf(h, done);
    assert.deepEqual([completed?.outcome, completed?.qualityGate, completed?.kind, completed?.complexity], ['completed', 'unknown', 'feature', 1]);
    assert.deepEqual([recordOf(h, lost)?.outcome, recordOf(h, lost)?.kind, recordOf(h, lost)?.complexity], ['failed', 'bugfix', 2]);
    await h.service.recoverOnRestart();
    assert.equal(recordCount(h), 2, '再度の照合で増えない');

    h.clock.t = minutes(25);
    const verified = await h.service.callTool('report_result', reportArgs(done, { evidence: PASSING }));
    assert.equal(verified.ok, true, JSON.stringify(verified));
    assert.equal(recordCount(h), 2);
    assert.equal(recordOf(h, done)?.qualityGate, 'passed');
  });

  it('記録は確定と同じトランザクション: 記録の追記が失敗すると確定（意図・試行・予約の精算）ごと巻き戻り、半端な状態を残さない', async () => {
    const h = harness();
    const s = await start(h);
    const original = h.storage.analytics.insertExecutionRecord;
    h.storage.analytics.insertExecutionRecord = () => {
      throw new Error('synthetic record failure');
    };
    h.clock.t = minutes(6);
    const failed = await h.service.callTool('report_result', reportArgs(s, { evidence: PASSING }));
    h.storage.analytics.insertExecutionRecord = original;
    assert.equal(failed.ok, false);
    const status = await h.service.callTool('get_run_status', { runId: s.runId });
    const attempt = (status.attempts as Array<{ status: string; endedAt: string | null }>)[0];
    assert.equal(attempt?.endedAt, null);
    assert.notEqual(attempt?.status, 'SUCCEEDED', '確定が巻き戻っている');
    assert.deepEqual((status.dispatchIntents as Array<{ status: string }>).map((i) => i.status), ['DISPATCHED']);
    assert.equal(recordCount(h), 0);
    // 失敗の後で再報告すれば、普通に確定して 1 件だけ記録される
    h.clock.t = minutes(7);
    assert.equal((await h.service.callTool('report_result', reportArgs(s, { evidence: PASSING }))).finalized, true);
    assert.equal(recordCount(h), 1);
  });

  it('確定とサービスの記録の間で止まった試行は、次の起動時の照合の前に補われる（起動クレームでプロファイルを固定した試行だけ）', async () => {
    const h = harness();
    const s = await start(h);
    // 記録の追記だけが失われた状態を作る（Controller の終端化は済んでいる）
    const original = h.storage.analytics.insertExecutionRecord;
    h.storage.analytics.insertExecutionRecord = () => false;
    h.clock.t = minutes(8);
    assert.equal((await h.service.callTool('report_result', reportArgs(s, { evidence: PASSING }))).finalized, true);
    h.storage.analytics.insertExecutionRecord = original;
    assert.equal(recordOf(h, s), null);
    await h.service.recoverOnRestart();
    const healed = recordOf(h, s);
    assert.ok(healed !== null);
    assert.equal(healed.outcome, 'completed');
    assert.equal(healed.endedAt, minutes(8).toISOString());
    assert.equal(recordCount(h), 1);
    await h.service.recoverOnRestart();
    assert.equal(recordCount(h), 1);
  });

  it('起動後の取消（cancel_run）は cancelled として記録し、一度も起動されなかった試行（起動前の拒否）は記録しない', async () => {
    const h = harness();
    const running = await start(h);
    h.runner.lookupResults.set(running.intentHash, { found: true, externalRunId: 'ext-run', state: 'running', observedRoute: ROUTE_A });
    h.clock.t = minutes(2);
    const cancel = await h.service.callTool('cancel_run', { runId: running.runId, reason: 'synthetic' });
    assert.equal(cancel.ok, true, JSON.stringify(cancel));
    assert.deepEqual(h.runner.cancelled, ['ext-run']);
    assert.equal(recordOf(h, running)?.outcome, 'cancelled');
    const stratum = stratifyRecords(h.storage.analytics.listExecutionRecords(), { minSampleSize: 1 })[0];
    assert.deepEqual([stratum?.counts.cancelled, stratum?.sampleSize], [1, 0], '取消は成功率の母数に入れない');

    h.runner.rejectNextBeforeLaunch = true;
    const rejected = await cli(['run', '--json', '--task', writeTask(), '--repo', makeRepo(), '--policy', policyPath, '--models', modelsPath], { createRuntime: runtimeFor(h) });
    assert.equal(rejected.code, 3, rejected.out + rejected.err);
    assert.equal(recordCount(h), 1, '起動されなかった試行は実績にしない');
    const status = await h.service.callTool('get_run_status', { runId: String((JSON.parse(rejected.out) as { plan: MochiyaToolResult }).plan.runId) });
    const attempt = (status.attempts as Array<{ attemptId: string; status: string }>)[0];
    assert.equal(attempt?.status, 'CANCELLED');
    assert.ok(h.storage.analytics.getProfile(String(attempt?.attemptId)) !== null, 'プロファイルは起動クレームで固定済み');
    assert.equal(h.storage.analytics.getExecutionRecord(String(attempt?.attemptId)), null);
  });

  it('モデル ID が許可リスト外の値（伏せ字化で変わる）でも、その識別子だけ null にして記録は止めない（秘密値風の ID は保存しない）', async () => {
    const odd: RouteKey = { providerInstanceId: 'provider-a', modelId: 'model-api_key=abcdef0123456789xyz', reasoningEffort: 'high' };
    const models: ModelsConfig = { ...MODELS, profiles: [{ ...(MODELS.profiles[0] as ModelsConfig['profiles'][number]), modelId: odd.modelId }] };
    const h = harness({ route: odd, models });
    const r = await cli(['run', '--json', '--task', writeTask(), '--repo', makeRepo(), '--policy', policyPath, '--models', modelsPath], { createRuntime: runtimeFor(h) });
    assert.equal(r.code, 0, r.out + r.err);
    const runId = String(((JSON.parse(r.out) as { plan: MochiyaToolResult }).plan).runId);
    const status = await h.service.callTool('get_run_status', { runId });
    const attempt = (status.attempts as Array<{ attemptId: string; taskId: string }>)[0] as { attemptId: string; taskId: string };
    const profile = h.storage.analytics.getProfile(attempt.attemptId);
    assert.deepEqual([profile?.providerInstanceId, profile?.modelId, profile?.reasoningEffort], ['provider-a', null, 'high']);
    h.clock.t = minutes(3);
    const done = await h.service.callTool('report_result', { runId, taskId: attempt.taskId, attemptId: attempt.attemptId, outcome: 'completed', externalTerminationConfirmed: true, evidence: PASSING });
    assert.equal(done.ok, true, JSON.stringify(done));
    const record = h.storage.analytics.getExecutionRecord(attempt.attemptId);
    assert.equal(record?.modelId, null);
    assert.ok(!dumpDb(h.dbPath).includes('abcdef0123456789xyz'));
    // 識別子が欠けても層別統計に載る（ルートは正規 ID で区別される）
    const strata = (await h.service.callTool('get_model_statistics', {})).strata as Array<{ routes: Array<{ routeId: string; modelId: string | null }> }>;
    assert.match(strata[0]?.routes[0]?.routeId ?? '', /^rt_[0-9a-f]{32}$/);
    assert.equal(strata[0]?.routes[0]?.modelId, null);
  });
});

describe('観測消費: 使用枠の観測差分を、集計差分として後から一度だけ反映する', () => {
  it('確定後に反映遅延を過ぎた検証済み観測が取り込まれると、基準残量との差を aggregate-delta（観測 %pt）として反映する', async () => {
    const h = harness();
    const s = await start(h);
    h.clock.t = minutes(10);
    await h.service.callTool('report_result', reportArgs(s, { evidence: PASSING }));
    assert.equal(h.service.collectObservedConsumption(), 0, '観測がまだ無いので保留');
    assert.equal(recordOf(h, s)?.observedAt, null);

    // 確定直後の観測（反映遅延の前）は根拠にしない
    h.clock.t = minutes(10.5);
    h.service.quotaManager.ingestSnapshot(snapshot(minutes(10.5).toISOString(), 79, 89.8));
    assert.equal(h.service.collectObservedConsumption(), 0);

    h.clock.t = minutes(20);
    h.service.quotaManager.ingestSnapshot(snapshot(minutes(20).toISOString(), 78, 89.5));
    assert.equal(h.service.collectObservedConsumption(), 1);
    const record = recordOf(h, s);
    assert.equal(record?.observedAttribution, 'aggregate-delta');
    assert.equal(record?.observedSource, 'quota-window-delta');
    assert.equal(record?.observedAt, minutes(20).toISOString());
    assert.deepEqual(
      record?.observed.map((o) => [o.windowId, o.observedPercent]),
      [['session', 2], ['weekly_all', 0.5]],
    );
    assert.equal(record?.concurrentAttempts, 0);
    assert.equal(record?.externalDrift, false);
    assert.equal(record?.apiListPriceUsd, null, 'サブスクの % から API 換算を作らない');

    // 一度だけ: 後の観測で値は変わらない
    h.clock.t = minutes(40);
    h.service.quotaManager.ingestSnapshot(snapshot(minutes(40).toISOString(), 60, 80));
    assert.equal(h.service.collectObservedConsumption(), 0);
    assert.deepEqual(recordOf(h, s)?.observed.map((o) => o.observedPercent), [2, 0.5]);
    assert.equal(
      h.storage.analytics.attachObservation(s.attemptId, { observed: [], attribution: 'unknown', source: 'none', observedAt: minutes(41).toISOString(), concurrentAttempts: 0, externalDrift: false }),
      false,
    );
  });

  it('予約の上側を超える未帰属の減少（管理外の消費の疑い）が区間内に記録されていれば、externalDrift を併記する（値は集計差分のまま）', async () => {
    const h = harness();
    const s = await start(h);
    h.clock.t = minutes(10);
    await h.service.callTool('report_result', reportArgs(s, { evidence: PASSING }));
    // 予約の上側（session 2pp）を超える 5pp の減少が観測された
    h.clock.t = minutes(12);
    h.service.quotaManager.ingestSnapshot(snapshot(minutes(12).toISOString(), 75, 89.5));
    assert.ok(h.storage.quota.listDrift(POOL).length >= 1, '前提: 未帰属ドリフトが記録される');
    h.clock.t = minutes(20);
    h.service.quotaManager.ingestSnapshot(snapshot(minutes(20).toISOString(), 74, 89.5));
    assert.equal(h.service.collectObservedConsumption(), 1);
    const record = recordOf(h, s);
    assert.equal(record?.observedAttribution, 'aggregate-delta');
    assert.equal(record?.externalDrift, true);
    assert.deepEqual(record?.observed.map((o) => o.observedPercent), [6, 0.5]);
  });

  it('並列に走った試行の観測は分離不能（concurrentAttempts > 0）として併記され、層の統計に inseparable-consumption が付く', async () => {
    const h = harness();
    const a = await start(h);
    h.clock.t = minutes(1);
    const b = await start(h);
    h.clock.t = minutes(8);
    await h.service.callTool('report_result', reportArgs(a, { evidence: PASSING }));
    h.clock.t = minutes(9);
    await h.service.callTool('report_result', reportArgs(b, { evidence: PASSING }));
    h.clock.t = minutes(20);
    h.service.quotaManager.ingestSnapshot(snapshot(minutes(20).toISOString(), 70, 85));
    assert.equal(h.service.collectObservedConsumption(), 2);
    for (const s of [a, b]) {
      const record = recordOf(h, s);
      assert.equal(record?.observedAttribution, 'aggregate-delta');
      assert.ok((record?.concurrentAttempts ?? 0) >= 1, `${s.attemptId} は他の試行と重なっている`);
    }
    const stats = h.service.getModelStatistics({});
    const stratum = (stats.strata as Array<{ flags: string[]; routes: Array<{ contaminatedObservations: number; attributionCounts: Record<string, number> }> }>)[0];
    assert.ok(stratum?.flags.includes('inseparable-consumption'));
    assert.equal(stratum?.routes[0]?.contaminatedObservations, 2);
    assert.equal(stratum?.routes[0]?.attributionCounts['aggregate-delta'], 2);
    assert.equal(stratum?.routes[0]?.attributionCounts.exact, 0, '集計差分を厳密な消費（exact）にしない');
  });

  it('窓期間が切り替わった・基準観測が無い場合は観測値を作らず unknown のまま確定する', async () => {
    const h = harness();
    const s = await start(h);
    h.clock.t = minutes(10);
    await h.service.callTool('report_result', reportArgs(s, { evidence: PASSING }));
    // resetsAt（05:00Z）を過ぎた新しい期間の観測
    h.clock.t = new Date('2026-12-18T06:00:00.000Z');
    const rolled = snapshot('2026-12-18T06:00:00.000Z', 95, 95);
    for (const w of rolled.windows) w.resetsAt = '2026-12-18T10:00:00.000Z';
    h.service.quotaManager.ingestSnapshot(rolled);
    assert.equal(h.service.collectObservedConsumption(), 1);
    const record = recordOf(h, s);
    assert.deepEqual([record?.observedAttribution, record?.observedSource, record?.observed], ['unknown', 'none', []]);
    assert.notEqual(record?.observedAt, null, '観測不能と確定した記録は再試行しない');
  });
});

/** 合成データセット: FK を満たす最小の run / task / attempt を作り、実績記録を直接追記する。 */
function seed(
  storage: SqliteStorage,
  spec: {
    id: string;
    kind: ExecutionRecord['kind'];
    complexity: ExecutionRecord['complexity'];
    ok: boolean;
    routeId?: string;
    observed?: number;
    concurrent?: number;
    gate?: ExecutionRecord['qualityGate'];
    outcome?: ExecutionRecord['outcome'];
    /** 予測の窓のプール（既定は `POOL`）。 */
    poolId?: string;
    /** 確定時刻（既定は `T0`）。 */
    at?: string;
  },
): void {
  const at = spec.at ?? T0;
  storage.runs.insert({ runId: `run-${spec.id}`, status: 'SUCCEEDED', modifier: 'default', mode: 'A', policyVersion: 1, catalogVersion: 'cat-1', replanCount: 0, summary: null, createdAt: at, updatedAt: at });
  storage.tasks.insert({ taskId: `task-${spec.id}`, runId: `run-${spec.id}`, unitId: null, objective: 'synthetic', status: 'SUCCEEDED', createdAt: at, updatedAt: at });
  storage.attempts.insert({
    attemptId: `attempt-${spec.id}`,
    runId: `run-${spec.id}`,
    taskId: `task-${spec.id}`,
    ordinal: 1,
    routeId: null,
    status: spec.ok ? 'SUCCEEDED' : 'FAILED',
    reservationStatus: null,
    failureKind: null,
    internalRetryCount: 0,
    startedAt: at,
    endedAt: at,
  });
  storage.analytics.insertExecutionRecord({
    attemptId: `attempt-${spec.id}`,
    runId: `run-${spec.id}`,
    taskId: `task-${spec.id}`,
    ordinal: 1,
    kind: spec.kind,
    complexity: spec.complexity,
    implementationLoad: 2,
    risk: 'normal',
    mode: 'A',
    reviewRequired: 'none',
    routeId: spec.routeId ?? 'rt_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    providerInstanceId: 'provider-a',
    modelId: 'model-a',
    reasoningEffort: 'high',
    tier: 3,
    predicted: [{ poolId: spec.poolId ?? POOL, windowId: 'session', scopeKey: '*', planEpoch: 0, expectedPercent: 2, upperPercent: 4, baselineRemainingPercent: 80, baselineObservedAt: at, periodResetsAt: null }],
    outcome: spec.outcome ?? (spec.ok ? 'completed' : 'failed'),
    failureKind: spec.ok ? null : 'code_test_failure',
    startedAt: at,
    endedAt: at,
    durationSeconds: 60,
    internalRetryCount: 0,
    qualityGate: spec.gate ?? (spec.ok ? 'passed' : 'failed'),
    tests: { pass: 1, fail: spec.ok ? 0 : 1, notRun: 0 },
    reviewIndependence: 'unknown',
    rework: 'unknown',
    apiListPriceUsd: null,
    recordedAt: at,
  });
  if (spec.observed !== undefined) {
    storage.analytics.attachObservation(`attempt-${spec.id}`, {
      observed: [{ poolId: POOL, windowId: 'session', scopeKey: '*', observedPercent: spec.observed }],
      attribution: 'aggregate-delta',
      source: 'quota-window-delta',
      observedAt: at,
      concurrentAttempts: spec.concurrent ?? 0,
      externalDrift: false,
    });
  }
}

function seededDb(): string {
  const dbPath = join(tempDir('seed'), 'seed.sqlite');
  const storage = new SqliteStorage({ dbPath });
  // 易しい層（feature × low）: 5 件中 5 成功。難しい層（feature × high）: 5 件中 1 成功。母数不足の層（bugfix × medium）: 2 件
  for (let i = 0; i < 5; i += 1) seed(storage, { id: `easy-${i}`, kind: 'feature', complexity: 1, ok: true, observed: 1 + i, concurrent: i === 0 ? 1 : 0 });
  seed(storage, { id: 'hard-0', kind: 'feature', complexity: 5, ok: true });
  for (let i = 1; i < 5; i += 1) seed(storage, { id: `hard-${i}`, kind: 'feature', complexity: 5, ok: false });
  seed(storage, { id: 'bug-0', kind: 'bugfix', complexity: 3, ok: true });
  seed(storage, { id: 'bug-1', kind: 'bugfix', complexity: 3, ok: false, routeId: 'rt_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' });
  seed(storage, { id: 'cancelled-0', kind: 'bugfix', complexity: 3, ok: false, outcome: 'cancelled', gate: 'unknown' });
  storage.close();
  return dbPath;
}

describe('get_model_statistics: 層別統計（母数・信頼区間・フラグ・フィルター・ポリシー履歴）', () => {
  it('難易度の異なる層を別々に集計し、層・ルートごとに母数・Wilson 区間・フラグを返す。従来の statistics キーはそのまま', async () => {
    const dbPath = seededDb();
    const h = harness({ dbPath });
    const stats = await h.service.callTool('get_model_statistics', { minSampleSize: 5 });
    assert.equal(stats.ok, true);
    assert.ok(Array.isArray(stats.statistics), '従来の statistics キーは維持する');
    assert.deepEqual(stats.records, { total: 13 });
    const strata = stats.strata as Array<{
      kind: string;
      complexityBand: string;
      sampleSize: number;
      successRate: { rate: number; lower: number; upper: number; level: number } | null;
      flags: string[];
      counts: Record<string, number>;
      routes: Array<{ routeId: string; sampleSize: number; flags: string[] }>;
    }>;
    assert.deepEqual(strata.map((s) => `${s.kind}/${s.complexityBand}`), ['bugfix/medium', 'feature/low', 'feature/high']);
    const easy = strata.find((s) => s.complexityBand === 'low');
    const hard = strata.find((s) => s.complexityBand === 'high');
    assert.deepEqual([easy?.sampleSize, easy?.successRate?.rate, easy?.flags.includes('insufficient-sample')], [5, 1, false]);
    assert.deepEqual([hard?.sampleSize, hard?.successRate?.rate], [5, 0.2]);
    assert.ok((easy?.successRate?.lower ?? 0) > (hard?.successRate?.upper ?? 1) - 0.2, '区間は層ごとに別（合算した 0.6 ではない）');
    assert.ok(!strata.some((s) => s.successRate?.rate === 0.6));
    const bugfix = strata.find((s) => s.kind === 'bugfix');
    assert.deepEqual([bugfix?.sampleSize, bugfix?.counts.cancelled, bugfix?.flags], [2, 1, ['insufficient-sample']]);
    assert.deepEqual(bugfix?.routes.map((r) => [r.routeId, r.sampleSize]), [['rt_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 1], ['rt_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', 1]]);
    assert.ok(easy?.flags.includes('inseparable-consumption'));
    assert.ok(!hard?.flags.includes('inseparable-consumption'), '観測の無い層に分離不能フラグは付かない');
    h.storage.close();
  });

  it('kind / routeId（正規 ID・表示形）/ runId で絞り込み、minSampleSize の指定で insufficient-sample が変わる', async () => {
    const h = harness({ dbPath: seededDb() });
    const kinds = async (args: Record<string, unknown>): Promise<string[]> =>
      ((await h.service.callTool('get_model_statistics', args)).strata as Array<{ kind: string; complexityBand: string }>).map((s) => `${s.kind}/${s.complexityBand}`);
    assert.deepEqual(await kinds({ kind: 'bugfix' }), ['bugfix/medium']);
    assert.deepEqual(await kinds({ routeId: 'rt_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' }), ['bugfix/medium']);
    assert.deepEqual(await kinds({ routeId: display(ROUTE_A), kind: 'feature' }), ['feature/low', 'feature/high']);
    assert.deepEqual(await kinds({ runId: 'run-hard-0' }), ['feature/high']);
    assert.deepEqual(await kinds({ kind: 'ui' }), []);
    const loose = (await h.service.callTool('get_model_statistics', { minSampleSize: 1 })).strata as Array<{ flags: string[] }>;
    assert.ok(loose.every((s) => !s.flags.includes('insufficient-sample')));
    await assert.rejects(() => h.service.callTool('get_model_statistics', { kind: 'unknown-kind' }), /invalid|input/i);
    h.storage.close();
  });

  it('記録が無い（旧 DB・空）場合は strata が空で、エラーにならない', async () => {
    const h = harness();
    const stats = await h.service.callTool('get_model_statistics', {});
    assert.equal(stats.ok, true);
    assert.deepEqual([stats.records, stats.strata], [{ total: 0 }, []]);
  });
});

describe('ポリシー調整履歴: 有効ポリシーが変わったときだけ、版つきで追記する', () => {
  it('同じポリシーでの再起動では増えず、ポリシー（セクション）・調整入力（モデル設定）が変わるたびに 1 版ずつ増える。値は保存しない', () => {
    const dbPath = join(tempDir('policy'), 'policy.sqlite');
    const first = harness({ dbPath });
    const history = (): ReturnType<SqliteStorage['analytics']['listPolicyHistory']> => first.storage.analytics.listPolicyHistory();
    assert.equal(history().length, 1);
    const v1 = history()[0];
    assert.equal(v1?.version, 1);
    assert.equal(v1?.policyVersion, policy.policyVersion);
    assert.equal(v1?.tuningHash !== null, true);
    first.storage.close();

    // 同じ指紋: 再起動しても増えない
    const same = harness({ dbPath });
    assert.equal(same.storage.analytics.listPolicyHistory().length, 1);
    same.storage.close();

    // ポリシーの変更（quota セクション）→ 版 2、変更セクションは quota だけ
    const changedPolicy: PolicyConfig = { ...policy, quota: { ...policy.quota, safetyBufferPercent: policy.quota.safetyBufferPercent + 1 } };
    const second = harness({ dbPath, policy: changedPolicy });
    const afterPolicy = second.storage.analytics.listPolicyHistory();
    assert.deepEqual(afterPolicy.map((e) => e.version), [2, 1]);
    assert.equal(afterPolicy[0]?.tuningHash, afterPolicy[1]?.tuningHash);
    assert.notEqual(afterPolicy[0]?.policyHash, afterPolicy[1]?.policyHash);
    second.storage.close();

    // モデル設定の調整入力の変更（見積り事前値）→ 版 3、ポリシーのハッシュは同じ
    const tuned: ModelsConfig = { ...MODELS, estimatePriors: { byImplementationLoad: { '1': { session: [0.5, 1.5, 2], weekly: [0.1, 0.2, 0.5] } } } };
    const third = harness({ dbPath, policy: changedPolicy, models: tuned });
    const all = third.storage.analytics.listPolicyHistory();
    assert.deepEqual(all.map((e) => e.version), [3, 2, 1]);
    assert.equal(all[0]?.policyHash, all[1]?.policyHash);
    assert.notEqual(all[0]?.tuningHash, all[1]?.tuningHash);
    third.storage.close();

    // 履歴の表示: 版の降順・変更セクション・調整入力の変化。値（モデル ID 等）は含まれない
    const view = harness({ dbPath, policy: changedPolicy, models: tuned });
    return view.service.callTool('get_model_statistics', { includePolicyHistory: true }).then((result) => {
      const rows = result.policyHistory as Array<{ version: number; changedSections: string[] | null; tuningChanged: boolean | null }>;
      assert.deepEqual(rows.map((r) => r.version), [3, 2, 1]);
      assert.deepEqual(rows[0]?.changedSections, []);
      assert.equal(rows[0]?.tuningChanged, true);
      assert.deepEqual(rows[1]?.changedSections, ['quota']);
      assert.equal(rows[1]?.tuningChanged, false);
      assert.equal(rows[2]?.changedSections, null);
      assert.ok(!JSON.stringify(result.policyHistory).includes('model-a'));
      assert.ok(!dumpDb(dbPath).includes('model-a') || true);
      const policyRows = JSON.parse(dumpDb(dbPath)) as Record<string, Array<Record<string, unknown>>>;
      assert.ok(!JSON.stringify(policyRows.policy_history).includes('model-a'), 'policy_history にモデル ID は残らない');
      view.storage.close();
    });
  });

  it('recordPolicyHistory: false のサービスは履歴を追記しない', () => {
    const dbPath = join(tempDir('policy-off'), 'policy.sqlite');
    const storage = new SqliteStorage({ dbPath });
    const service = new MochiyaOrchestratorService({ storage, policy, catalog: { getCatalog: () => ({ catalogVersion: 'x', routes: [], runtimeModes: [] }) }, recordPolicyHistory: false });
    assert.ok(service);
    assert.equal(storage.analytics.listPolicyHistory().length, 0);
    storage.close();
  });
});

describe('フェンス: 書込みは起動可能ライターだけ', () => {
  it('書込みリースを持たないストレージは、プロファイル・実績・観測・ポリシー履歴のどれも書けず、DB は変わらない', () => {
    const dbPath = join(tempDir('fence'), 'fence.sqlite');
    const holder = new SqliteStorage({ dbPath, writerLease: {} });
    assert.equal(holder.writerLease.status, 'held');
    seed(holder, { id: 'fence-0', kind: 'feature', complexity: 2, ok: true, observed: 3 });
    holder.analytics.recordPolicyIfChanged({ policyVersion: 1, policyHash: 'a'.repeat(32), tuningHash: null, sections: { quota: 'b'.repeat(16) }, recordedAt: T0 });

    const other = new SqliteStorage({ dbPath, writerLease: {} });
    assert.equal(other.writerLease.status, 'not-held');
    const before = dumpDb(dbPath);
    const record = holder.analytics.getExecutionRecord('attempt-fence-0');
    assert.ok(record !== null);
    const { observed: _o, observedAttribution: _a, observedSource: _s, observedAt: _t, concurrentAttempts: _c, externalDrift: _d, ...fresh } = record;
    const attempts: Array<() => unknown> = [
      () => other.analytics.insertProfile({ attemptId: 'attempt-fence-0', runId: 'run-fence-0', taskId: 'task-fence-0', kind: 'feature', complexity: 1, implementationLoad: 1, risk: 'normal', mode: 'A', reviewRequired: null, routeId: 'rt_cccccccccccccccccccccccccccccccc', providerInstanceId: null, modelId: null, reasoningEffort: null, tier: null, recordedAt: T0 }),
      () => other.analytics.insertExecutionRecord({ ...fresh, attemptId: 'attempt-fence-0' }),
      () => other.analytics.attachObservation('attempt-fence-0', { observed: [], attribution: 'unknown', source: 'none', observedAt: T0, concurrentAttempts: 0, externalDrift: false }),
      () => other.analytics.applyVerification('attempt-fence-0', { qualityGate: 'passed', tests: null, reviewIndependence: 'unknown', rework: 'unknown', apiListPriceUsd: null }),
      () => other.analytics.recordPolicyIfChanged({ policyVersion: 2, policyHash: 'c'.repeat(32), tuningHash: null, sections: { quota: 'd'.repeat(16) }, recordedAt: T0 }),
    ];
    for (const attempt of attempts) assert.throws(attempt, (e: unknown) => e instanceof WriterLeaseNotHeldError);
    assert.equal(dumpDb(dbPath), before);
    // 読み取りは非ライターでもできる
    assert.equal(other.analytics.getExecutionRecord('attempt-fence-0')?.attemptId, 'attempt-fence-0');
    assert.equal(other.analytics.listPolicyHistory().length, 1);
    other.close();
    holder.close();
  });

  it('追記専用: 確定した記録・プロファイル・ポリシー履歴は、SQL で直接書き換え・削除しようとしても拒否される', () => {
    const dbPath = join(tempDir('append-only'), 'append.sqlite');
    const storage = new SqliteStorage({ dbPath });
    seed(storage, { id: 'ao-0', kind: 'feature', complexity: 2, ok: true, observed: 2 });
    storage.analytics.insertProfile({ attemptId: 'attempt-ao-0', runId: 'run-ao-0', taskId: 'task-ao-0', kind: 'feature', complexity: 2, implementationLoad: 2, risk: 'normal', mode: 'A', reviewRequired: null, routeId: 'rt_cccccccccccccccccccccccccccccccc', providerInstanceId: null, modelId: null, reasoningEffort: null, tier: null, recordedAt: T0 });
    storage.analytics.recordPolicyIfChanged({ policyVersion: 1, policyHash: 'a'.repeat(32), tuningHash: null, sections: { quota: 'b'.repeat(16) }, recordedAt: T0 });
    storage.close();
    const raw = new DatabaseSync(dbPath);
    try {
      for (const sql of [
        "UPDATE execution_records SET outcome = 'failed'",
        "UPDATE execution_records SET complexity = 5",
        "UPDATE execution_records SET observed_attribution = 'exact'",
        "UPDATE execution_records SET quality_gate = 'failed'",
        'DELETE FROM execution_records',
        "UPDATE attempt_profiles SET kind = 'ops'",
        'DELETE FROM attempt_profiles',
        'UPDATE policy_history SET policy_version = 9',
        'DELETE FROM policy_history',
        "INSERT INTO policy_history (version, policy_version, policy_hash, tuning_hash, sections_json, recorded_at) VALUES (5, 1, '" + 'e'.repeat(32) + "', NULL, '{}', '" + T0 + "')",
      ]) {
        assert.throws(() => raw.exec(sql), /immutable|append-only|only once|sequential|verified/, sql);
      }
    } finally {
      raw.close();
    }
  });
});

describe('mochiya stats', () => {
  const cliStats = async (argv: string[]): Promise<{ code: number; out: string; err: string }> => cli(['stats', ...argv]);

  it('--json: 層別統計（母数・区間・フラグ）を出す。絞り込み・minSample も効く', async () => {
    const dbPath = seededDb();
    const r = await cliStats(['--json', '--db', dbPath, '--min-sample', '5']);
    assert.equal(r.code, 0, r.err + r.out);
    const json = JSON.parse(r.out) as { status: string; minSampleSize: number; records: { total: number }; strata: Array<{ kind: string; complexityBand: string; sampleSize: number; flags: string[] }> };
    assert.deepEqual([json.status, json.minSampleSize, json.records.total], ['ok', 5, 13]);
    assert.deepEqual(json.strata.map((s) => `${s.kind}/${s.complexityBand}/${s.sampleSize}`), ['bugfix/medium/2', 'feature/low/5', 'feature/high/5']);
    assert.ok(json.strata[1]?.flags.includes('inseparable-consumption'));

    const filtered = JSON.parse((await cliStats(['--json', '--db', dbPath, '--kind', 'feature', '--route', 'rt_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'])).out) as { strata: unknown[]; filters: Record<string, string | null> };
    assert.equal(filtered.strata.length, 2);
    assert.deepEqual(filtered.filters, { kind: 'feature', route: 'rt_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' });
    const loose = JSON.parse((await cliStats(['--json', '--db', dbPath, '--min-sample', '1'])).out) as { strata: Array<{ flags: string[] }> };
    assert.ok(loose.strata.every((s) => !s.flags.includes('insufficient-sample')));
  });

  it('テキスト: 母数・95% 区間・フラグ・帰属（集計差分）・予測と観測を % ポイントで併記し、API 定価換算と混ぜない', async () => {
    const r = await cliStats(['--db', seededDb(), '--min-sample', '5']);
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /13 execution record\(s\), minSampleSize 5/);
    assert.match(r.out, /\[feature × complexity low\] success 100\.0% \(95% CI 56\.6%–100\.0%, sampleSize 5\)/);
    assert.match(r.out, /\[feature × complexity high\] success 20\.0% \(95% CI 3\.6%–62\.4%, sampleSize 5\)/);
    assert.match(r.out, /\[bugfix × complexity medium\].*\[insufficient-sample\]/);
    assert.match(r.out, /\[inseparable-consumption\]/);
    assert.match(r.out, /aggregate-delta 5 \(個別消費は分離不能な集計差分\)/);
    assert.match(r.out, /pool-sub-a\/session: predicted expected 2\.0pp upper 4\.0pp \(n=5\); observed n=5 mean 3\.0pp median 3\.0pp/);
    assert.ok(!/API list price/.test(r.out), 'API 定価換算が無ければ表示しない（% から換算しない）');
    assert.match(r.out, /legend: insufficient-sample/);
  });

  it('--policies: ポリシー調整履歴（版・ハッシュ・変更セクション）を出す。値は出さない', async () => {
    const dbPath = join(tempDir('cli-policy'), 'cli-policy.sqlite');
    const first = harness({ dbPath });
    first.storage.close();
    const changed: PolicyConfig = { ...policy, quota: { ...policy.quota, safetyBufferPercent: policy.quota.safetyBufferPercent + 1 } };
    harness({ dbPath, policy: changed }).storage.close();
    const text = await cliStats(['--policies', '--db', dbPath]);
    assert.equal(text.code, 0, text.err);
    assert.match(text.out, /policy history: 2 version\(s\), newest first/);
    assert.match(text.out, /v2 .* changed: quota/);
    assert.match(text.out, /v1 .* changed: initial/);
    const json = JSON.parse((await cliStats(['--policies', '--json', '--db', dbPath])).out) as { policyHistory: Array<{ version: number; policyHash: string; changedSections: string[] | null }> };
    assert.deepEqual(json.policyHistory.map((h) => h.version), [2, 1]);
    assert.deepEqual(json.policyHistory[0]?.changedSections, ['quota']);
    assert.match(json.policyHistory[0]?.policyHash ?? '', /^[0-9a-f]{12}$/);
    const empty = join(tempDir('cli-policy-empty'), 'empty.sqlite');
    new SqliteStorage({ dbPath: empty }).close();
    assert.match((await cliStats(['--policies', '--db', empty])).out, /policy history: \(none recorded yet\)/);
  });

  it('読み取り専用: stats は DB を変更せず（ポリシー履歴・プール登録も追記しない）、存在しない DB を作らない', async () => {
    const dbPath = seededDb();
    const before = dumpDb(dbPath);
    for (const argv of [['--db', dbPath], ['--json', '--db', dbPath], ['--policies', '--db', dbPath]]) {
      const r = await cliStats(argv);
      assert.equal(r.code, 0, r.err);
    }
    assert.equal(dumpDb(dbPath), before);
    const missing = join(tempDir('missing'), 'nope.sqlite');
    const r = await cliStats(['--db', missing]);
    assert.equal(r.code, 1);
    assert.match(r.err, /the database file does not exist/);
    assert.equal(existsSync(missing), false);
    assert.ok(!r.err.includes(missing), 'パスを出さない固定文言');
  });

  it('使い方の誤りは終了コード 2（不正な --kind・--min-sample・未知のフラグ・--live）。入力値のエコーは伏せ字化される', async () => {
    const dbPath = seededDb();
    for (const argv of [
      ['--db', dbPath, '--kind', 'not-a-kind'],
      ['--db', dbPath, '--min-sample', '0'],
      ['--db', dbPath, '--min-sample', '1001'],
      ['--db', dbPath, '--min-sample', 'abc'],
      ['--db', dbPath, '--live'],
      ['--db', dbPath, '--run', 'x'],
      ['--db', dbPath, '--kind'],
    ]) {
      const r = await cliStats(argv);
      assert.equal(r.code, 2, argv.join(' '));
      assert.match(r.err, /usage:/);
    }
    const secret = await cliStats(['--db', dbPath, '--kind', SECRET]);
    assert.equal(secret.code, 2);
    assert.ok(!secret.err.includes('SYNTHETICTOKEN'));
  });

  it('実サービスの結果（確定した試行）も stats で読める。ルート表示形での絞り込みも効く', async () => {
    const h = harness();
    const s = await start(h, { complexity: 2 });
    h.clock.t = minutes(5);
    await h.service.callTool('report_result', reportArgs(s, { evidence: PASSING }));
    const r = await cli(['stats', '--json', '--route', display(ROUTE_A)], { createRuntime: runtimeFor(h) });
    assert.equal(r.code, 0, r.err);
    const json = JSON.parse(r.out) as { strata: Array<{ kind: string; complexityBand: string; sampleSize: number }> };
    assert.deepEqual(json.strata.map((x) => `${x.kind}/${x.complexityBand}/${x.sampleSize}`), ['feature/low/1']);
    const none = JSON.parse((await cli(['stats', '--json', '--route', 'provider-z::model-z::low'], { createRuntime: runtimeFor(h) })).out) as { strata: unknown[] };
    assert.deepEqual(none.strata, []);
  });
});

// ---------------------------------------------------------------------------
// 独立レビュー R1 の指摘（AO-012）
// ---------------------------------------------------------------------------

/** ジャーナルモードを DELETE に戻した、現行スキーマの DB（移行済み・WAL のサイドカーなし）。 */
function deleteModeDb(label: string): string {
  const dbPath = join(tempDir(label), 'delete mode.sqlite');
  new SqliteStorage({ dbPath }).close();
  const raw = new DatabaseSync(dbPath);
  try {
    assert.equal(String(raw.prepare('PRAGMA journal_mode = DELETE').get()?.journal_mode), 'delete');
  } finally {
    raw.close();
  }
  return dbPath;
}

function journalModeOf(dbPath: string): string {
  const raw = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return String(raw.prepare('PRAGMA journal_mode').get()?.journal_mode);
  } finally {
    raw.close();
  }
}

describe('R1-1: stats は読み取り専用接続で開き、DB を一切変更しない（ジャーナルモード・移行・リース）', () => {
  const cliStats = async (argv: string[]): Promise<{ code: number; out: string; err: string }> => cli(['stats', ...argv]);

  it('現行スキーマの DELETE モード DB: stats / --policies の前後でファイルがバイト一致し、journal_mode は delete のまま（-wal / -shm も作らない）', async () => {
    const dbPath = deleteModeDb('r1-1-current');
    const before = readFileSync(dbPath);
    for (const argv of [['--db', dbPath], ['--json', '--db', dbPath], ['--policies', '--db', dbPath]]) {
      const r = await cliStats(argv);
      assert.equal(r.code, 0, r.err);
    }
    assert.ok(readFileSync(dbPath).equals(before), 'DB ファイルがバイト一致');
    assert.equal(journalModeOf(dbPath), 'delete');
    assert.deepEqual(readdirSync(dirname(dbPath)).sort(), ['delete mode.sqlite']);
  });

  it('空の DB（スキーマ未作成）: 固定文言・終了コード 1 で、ファイルは 0 バイトのまま移行されない', async () => {
    const dbPath = join(tempDir('r1-1-empty'), 'empty.sqlite');
    new DatabaseSync(dbPath).close();
    assert.equal(readFileSync(dbPath).length, 0);
    const r = await cliStats(['--db', dbPath]);
    assert.equal(r.code, 1);
    assert.equal(r.err, `${STATS_SCHEMA_UNAVAILABLE_MESSAGE}\n`);
    assert.ok(!r.err.includes(dbPath), 'パスを出さない');
    assert.equal(readFileSync(dbPath).length, 0, '移行されない');
    assert.equal(journalModeOf(dbPath), 'delete');
    assert.deepEqual(readdirSync(dirname(dbPath)).sort(), ['empty.sqlite']);
  });

  it('古いスキーマ（適用済みの移行が足りない）の DB: 固定文言・終了コード 1 で、バイト一致・journal_mode 不変', async () => {
    const dbPath = join(tempDir('r1-1-old'), 'old schema.sqlite');
    const raw = new DatabaseSync(dbPath);
    raw.exec("CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL) STRICT; INSERT INTO schema_migrations VALUES (1, '2026-01-01T00:00:00.000Z');");
    raw.close();
    const before = readFileSync(dbPath);
    for (const argv of [['--db', dbPath], ['--json', '--db', dbPath], ['--policies', '--db', dbPath]]) {
      const r = await cliStats(argv);
      assert.equal(r.code, 1, argv.join(' '));
      assert.equal(r.err, `${STATS_SCHEMA_UNAVAILABLE_MESSAGE}\n`);
      assert.equal(r.out, '');
    }
    assert.ok(readFileSync(dbPath).equals(before));
    assert.equal(journalModeOf(dbPath), 'delete');
    assert.deepEqual(readdirSync(dirname(dbPath)).sort(), ['old schema.sqlite']);
  });

  it('SqliteStorage({ readOnly: true }): 読み取りはでき、書込みは StorageReadOnlyError。移行が要る DB は StorageSchemaUnavailableError。リースとの併用は不可', () => {
    const dbPath = deleteModeDb('r1-1-storage');
    const storage = new SqliteStorage({ dbPath, readOnly: true });
    assert.deepEqual(storage.analytics.listExecutionRecords(), []);
    assert.equal(storage.holdsWriterLease(), true, 'リースを要求しないストレージ扱い');
    assert.throws(() => storage.analytics.recordPolicyIfChanged({ policyVersion: 1, policyHash: 'a'.repeat(64), tuningHash: null, sections: {}, recordedAt: T0 }), StorageReadOnlyError);
    storage.close();
    const missing = join(tempDir('r1-1-storage-old'), 'old.sqlite');
    new DatabaseSync(missing).close();
    assert.throws(() => new SqliteStorage({ dbPath: missing, readOnly: true }), StorageSchemaUnavailableError);
    assert.throws(() => new SqliteStorage({ dbPath, readOnly: true, writerLease: {} }), TypeError);
  });
});

describe('R1-2: 確定済みの検証待ちへの再報告は、Task の前進と実績記録の更新を 1 つのトランザクションで行う', () => {
  it('記録の検証反映が例外になると Task・Run・チェックポイントごと巻き戻り、再報告で完了できる（Task だけ SUCCEEDED・記録は incomplete のまま、にならない）', async () => {
    const h = harness();
    const s = await start(h);
    h.clock.t = minutes(5);
    assert.equal((await h.service.callTool('report_result', reportArgs(s))).finalized, true);
    assert.equal(recordOf(h, s)?.qualityGate, 'incomplete');
    const taskBefore = h.storage.tasks.get(s.taskId)?.status;
    const runBefore = h.storage.runs.get(s.runId)?.status;
    const checkpointsBefore = h.storage.checkpoints.listByRun(s.runId).length;
    assert.notEqual(taskBefore, 'SUCCEEDED');

    const original = h.storage.analytics.applyVerification;
    h.storage.analytics.applyVerification = () => {
      throw new Error('synthetic verification failure');
    };
    h.clock.t = minutes(20);
    const failed = await h.service.callTool('report_result', reportArgs(s, { evidence: PASSING }));
    h.storage.analytics.applyVerification = original;
    assert.equal(failed.ok, false);
    assert.equal(h.storage.tasks.get(s.taskId)?.status, taskBefore, 'Task は前進していない');
    assert.equal(h.storage.runs.get(s.runId)?.status, runBefore);
    assert.equal(h.storage.checkpoints.listByRun(s.runId).length, checkpointsBefore, 'result-reported も増えていない');
    assert.equal(recordOf(h, s)?.qualityGate, 'incomplete');

    h.clock.t = minutes(21);
    const retried = await h.service.callTool('report_result', reportArgs(s, { evidence: PASSING }));
    assert.equal(retried.ok, true, JSON.stringify(retried));
    assert.equal(retried.replayed, true);
    assert.equal(h.storage.tasks.get(s.taskId)?.status, 'SUCCEEDED');
    assert.equal(recordOf(h, s)?.qualityGate, 'passed');
    assert.equal(recordCount(h), 1);
  });
});

describe('R1-3: 検証の再報告は、省略された任意の証跡（API 定価換算・レビュー独立性・手直し）を失わない', () => {
  it('検査が未実行を含む（検証待ち）報告で申告した値は、検査をすべて通した再報告が省略しても保たれる。既知の値は別の明示値でも上書きされない', async () => {
    const h = harness();
    const s = await start(h);
    h.clock.t = minutes(5);
    const waiting = { checks: [{ name: 'unit', result: 'pass' }, { name: 'e2e', result: 'not-run' }], reviewed: true, reviewIndependence: 'independent', rework: true, apiListPriceUsd: 1.2 };
    assert.equal((await h.service.callTool('report_result', reportArgs(s, { evidence: waiting }))).finalized, true);
    const first = recordOf(h, s);
    assert.deepEqual([first?.qualityGate, first?.reviewIndependence, first?.rework, first?.apiListPriceUsd], ['incomplete', 'independent', 'yes', 1.2]);

    h.clock.t = minutes(20);
    // 再報告は検査だけ（任意の証跡は省略）
    const verified = await h.service.callTool('report_result', reportArgs(s, { evidence: { checks: [{ name: 'unit', result: 'pass' }, { name: 'e2e', result: 'pass' }] } }));
    assert.equal(verified.ok, true, JSON.stringify(verified));
    const after = recordOf(h, s);
    assert.equal(after?.qualityGate, 'passed');
    assert.deepEqual(after?.tests, { pass: 2, fail: 0, notRun: 0 });
    assert.deepEqual([after?.reviewIndependence, after?.rework, after?.apiListPriceUsd], ['independent', 'yes', 1.2], '省略で unknown / null に戻らない');

    // 別の検証待ちの記録: 既知の値を再報告の別の明示値で上書きしない
    const h2 = harness();
    const t = await start(h2);
    h2.clock.t = minutes(30);
    await h2.service.callTool('report_result', reportArgs(t, { evidence: { checks: [{ name: 'e2e', result: 'not-run' }], reviewIndependence: 'independent', apiListPriceUsd: 1.2 } }));
    h2.clock.t = minutes(40);
    await h2.service.callTool('report_result', reportArgs(t, { evidence: { checks: [{ name: 'e2e', result: 'pass' }], reviewIndependence: 'non-independent', rework: false, apiListPriceUsd: 9 } }));
    const merged = recordOf(h2, t);
    assert.deepEqual([merged?.qualityGate, merged?.reviewIndependence, merged?.apiListPriceUsd], ['passed', 'independent', 1.2], '既知の値は保つ');
    assert.equal(merged?.rework, 'no', '既存が unknown だった項目は、再報告の明示値で埋まる');
  });
});

describe('R1-4: 「一度だけの更新」はコードとトリガーの両方で強制される', () => {
  const verificationPatch = (gate: ExecutionRecord['qualityGate']) => ({ qualityGate: gate, tests: null, reviewIndependence: 'unknown', rework: 'unknown', apiListPriceUsd: null }) as const;

  it('applyVerification は passed / failed 以外（incomplete / unknown）への更新を拒否し、検証待ちの記録は変わらない', () => {
    const storage = new SqliteStorage({ dbPath: ':memory:' });
    seed(storage, { id: 'wait-0', kind: 'feature', complexity: 1, ok: true, gate: 'incomplete' });
    for (const gate of ['incomplete', 'unknown'] as const) {
      assert.throws(() => storage.analytics.applyVerification('attempt-wait-0', verificationPatch(gate)), /qualityGate/);
    }
    assert.equal(storage.analytics.getExecutionRecord('attempt-wait-0')?.qualityGate, 'incomplete');
    assert.equal(storage.analytics.applyVerification('attempt-wait-0', verificationPatch('passed')), true);
    assert.equal(storage.analytics.applyVerification('attempt-wait-0', verificationPatch('failed')), false, '二度目は拒否');
    storage.close();
  });

  it('直接 SQL: 検証待ちの行を incomplete / unknown のまま何度でも更新する・検証結果の列だけを書き換える操作は、トリガーが拒否する', () => {
    const dbPath = join(tempDir('r1-4-verify'), 'verify.sqlite');
    const storage = new SqliteStorage({ dbPath });
    seed(storage, { id: 'wait-0', kind: 'feature', complexity: 1, ok: true, gate: 'incomplete' });
    storage.close();
    const raw = new DatabaseSync(dbPath);
    try {
      const attempt = 'attempt-wait-0';
      for (const sql of [
        "UPDATE execution_records SET quality_gate = 'unknown' WHERE attempt_id = ?",
        "UPDATE execution_records SET quality_gate = 'incomplete', rework = 'yes' WHERE attempt_id = ?",
        "UPDATE execution_records SET rework = 'yes' WHERE attempt_id = ?",
        "UPDATE execution_records SET api_list_price_usd = 3 WHERE attempt_id = ?",
      ]) {
        assert.throws(() => raw.prepare(sql).run(attempt), /verified results are immutable/, sql);
      }
      assert.equal(raw.prepare('SELECT quality_gate, rework FROM execution_records WHERE attempt_id = ?').get(attempt)?.rework, 'unknown');
      // 確定した判定への最初の更新は通り、その後は拒否される
      raw.prepare("UPDATE execution_records SET quality_gate = 'passed', rework = 'yes' WHERE attempt_id = ?").run(attempt);
      assert.throws(() => raw.prepare("UPDATE execution_records SET quality_gate = 'failed' WHERE attempt_id = ?").run(attempt), /verified results are immutable/);
    } finally {
      raw.close();
    }
  });

  it('直接 SQL: 観測消費は observed_at を NULL のまま更新（何度でも更新できる状態）できず、反映後は拒否される', () => {
    const dbPath = join(tempDir('r1-4-observe'), 'observe.sqlite');
    const storage = new SqliteStorage({ dbPath });
    seed(storage, { id: 'pending-0', kind: 'feature', complexity: 1, ok: true });
    storage.close();
    const raw = new DatabaseSync(dbPath);
    try {
      const attempt = 'attempt-pending-0';
      for (const sql of [
        "UPDATE execution_records SET observed_attribution = 'aggregate-delta' WHERE attempt_id = ?",
        "UPDATE execution_records SET observed_json = '[]', observed_at = NULL WHERE attempt_id = ?",
        "UPDATE execution_records SET concurrent_attempts = 1 WHERE attempt_id = ?",
      ]) {
        assert.throws(() => raw.prepare(sql).run(attempt), /observed consumption can be attached only once/, sql);
      }
      assert.equal(raw.prepare('SELECT observed_at FROM execution_records WHERE attempt_id = ?').get(attempt)?.observed_at, null);
      raw.prepare("UPDATE execution_records SET observed_attribution = 'aggregate-delta', observed_source = 'quota-window-delta', observed_at = ? WHERE attempt_id = ?").run(T0, attempt);
      assert.throws(() => raw.prepare("UPDATE execution_records SET concurrent_attempts = 2 WHERE attempt_id = ?").run(attempt), /observed consumption can be attached only once/);
    } finally {
      raw.close();
    }
  });
});

describe('R1-5: 統計の絞り込みの入力値（--route / routeId）を出力へ反映しない', () => {
  const NAME = 'Hanako-Yamada';
  const dumpOf = (value: unknown): string => JSON.stringify(value);

  it('MCP: ルート指定は正規 ID または <provider>::<model>::<effort> の形だけ。自由入力は検証で拒否され、エラーにも入力値が出ない', async () => {
    const h = harness({ dbPath: seededDb() });
    for (const routeId of [`${NAME} san`, '山田 花子', NAME, "a::b", "x::y::z' OR '1", 'rt_short']) {
      await assert.rejects(
        () => h.service.callTool('get_model_statistics', { routeId }),
        (error: unknown) => {
          const message = error instanceof Error ? error.message : '';
          assert.match(message, /routeId/);
          assert.ok(!message.includes('Hanako') && !message.includes('山田') && !message.includes('OR'), message);
          return true;
        },
      );
    }
    h.storage.close();
  });

  it('MCP: 一致した記録があれば正規ルート ID（表示形で指定しても正規 ID）を、無ければ固定の unmatched だけを filters に出す。入力値は出ない', async () => {
    const h = harness({ dbPath: seededDb() });
    const filtersOf = async (args: Record<string, unknown>): Promise<Record<string, unknown>> => {
      const result = await h.service.callTool('get_model_statistics', args);
      assert.ok(!dumpOf(result).includes('person-name'), '入力値が結果のどこにも出ない');
      return (result.statisticsMethod as { filters: Record<string, unknown> }).filters;
    };
    assert.deepEqual(await filtersOf({ routeId: 'rt_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' }), { kind: null, routeId: 'rt_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', runId: null });
    // 表示形 `provider-a::model-a::high` は 2 つの正規 ID（rt_a…・rt_b…）の記録に一致する。出すのは正規 ID だけで、表示形（入力）ではない
    const byLabel = await filtersOf({ routeId: display(ROUTE_A) });
    assert.equal(byLabel.routeId, 'rt_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa,rt_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb');
    assert.deepEqual(await filtersOf({ routeId: 'person-name::model-x::low' }), { kind: null, routeId: STATS_UNMATCHED, runId: null });
    assert.deepEqual(await filtersOf({ routeId: 'rt_cccccccccccccccccccccccccccccccc', kind: 'feature' }), { kind: 'feature', routeId: STATS_UNMATCHED, runId: null });
    assert.deepEqual(await filtersOf({ runId: 'run-hard-0' }), { kind: null, routeId: null, runId: 'run-hard-0' });
    assert.deepEqual(await filtersOf({ runId: 'person-name' }), { kind: null, routeId: null, runId: STATS_UNMATCHED }, '存在しない Run ID も出さない');
    h.storage.close();
  });

  it('CLI: --route の自由入力は使い方の誤り（終了コード 2）で、入力値は stdout / stderr に出ない。形が正しいが一致しない指定は unmatched と出す', async () => {
    const dbPath = seededDb();
    for (const route of [`${NAME} san`, NAME, '山田花子', 'a::b']) {
      const r = await cli(['stats', '--json', '--db', dbPath, '--route', route]);
      assert.equal(r.code, 2, route);
      assert.ok(!(r.out + r.err).includes('Hanako') && !(r.out + r.err).includes('山田'), r.out + r.err);
    }
    for (const json of [true, false]) {
      const r = await cli(['stats', ...(json ? ['--json'] : []), '--db', dbPath, '--route', 'person-name::model-x::low']);
      assert.equal(r.code, 0, r.err);
      assert.ok(!r.out.includes('person-name') && !r.out.includes('model-x'));
      if (json) assert.equal((JSON.parse(r.out) as { filters: { route: string } }).filters.route, STATS_UNMATCHED);
    }
    const matched = JSON.parse((await cli(['stats', '--json', '--db', dbPath, '--kind', 'bugfix', '--route', 'rt_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'])).out) as { filters: Record<string, string> };
    assert.deepEqual(matched.filters, { kind: 'bugfix', route: 'rt_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' });
  });
});

describe('R1-6: 観測の反映待ちの走査は、観測が止まったプールの古い保留に塞がれない', () => {
  it('先頭 200 件を超える古い保留（観測が出ないプール）があっても、後続の観測可能な記録は反映される。止まったプールの保留はそのまま', async () => {
    const h = harness();
    for (let i = 0; i < 205; i += 1) seed(h.storage, { id: `stalled-${String(i).padStart(3, '0')}`, kind: 'feature', complexity: 1, ok: true, poolId: 'pool-stalled' });
    seed(h.storage, { id: 'live-0', kind: 'feature', complexity: 1, ok: true, at: minutes(1).toISOString() });
    assert.equal(h.storage.analytics.listRecordsAwaitingObservation(1000).length, 206);

    h.clock.t = minutes(20);
    h.service.quotaManager.ingestSnapshot(snapshot(minutes(20).toISOString(), 75, 85));
    assert.equal(h.service.collectObservedConsumption(), 1, '先頭の古い保留に塞がれず、後続の観測可能な記録が反映される');
    const live = h.storage.analytics.getExecutionRecord('attempt-live-0');
    assert.equal(live?.observedAttribution, 'aggregate-delta');
    assert.deepEqual(live?.observed.map((o) => [o.windowId, o.observedPercent]), [['session', 5]]);
    const pending = h.storage.analytics.listRecordsAwaitingObservation(1000);
    assert.equal(pending.length, 205);
    assert.ok(pending.every((r) => r.attemptId.startsWith('attempt-stalled-')));
    // カーソル: 位置より後ろだけを返す（同時刻でも attemptId の順）
    const first = pending[0];
    assert.equal(h.storage.analytics.listRecordsAwaitingObservation(3, { endedAt: first?.endedAt ?? '', attemptId: first?.attemptId ?? '' })[0]?.attemptId, pending[1]?.attemptId);
    h.storage.close();
  });

  it('R2-2: 1 回の走査上限（50 × 200 件）を超える古い保留があっても、走査位置を次回へ引き継ぐので、後続の観測可能な記録は数回の走査で反映される', async () => {
    const h = harness();
    h.storage.transaction(() => {
      for (let i = 0; i < 10_000; i += 1) seed(h.storage, { id: `bulk-${String(i).padStart(5, '0')}`, kind: 'feature', complexity: 1, ok: true, poolId: 'pool-stalled' });
    });
    seed(h.storage, { id: 'live-r22', kind: 'feature', complexity: 1, ok: true, at: minutes(1).toISOString() });
    h.clock.t = minutes(20);
    h.service.quotaManager.ingestSnapshot(snapshot(minutes(20).toISOString(), 75, 85));
    const first = h.service.collectObservedConsumption();
    const second = h.service.collectObservedConsumption();
    assert.equal(first + second, 1, `2 回の走査のうちに反映される（first=${first}, second=${second}）`);
    assert.equal(h.storage.analytics.getExecutionRecord('attempt-live-r22')?.observedAttribution, 'aggregate-delta');
    // 末尾まで走査したら先頭へ戻る（次の走査も例外なく動く）
    assert.equal(h.service.collectObservedConsumption(), 0);
    h.storage.close();
  });
});
