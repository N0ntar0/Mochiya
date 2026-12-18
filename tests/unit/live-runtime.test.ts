/**
 * AO-016 単体テスト: T3 `orchestrator_capabilities` スナップショットの取り込みと `--live` 実行時構成。
 *
 * - スナップショット: 厳格検証・未知フィールドの除去・オプション分類（boolean / enum / 落とす）・authStatus の fail-closed・
 *   鮮度（stale → catalog-missing）・固定理由コード（入力値を echo しない）・古いスナップショットでの上書き拒否
 * - ライブ構成（`createLiveContext`）: ルート導出（snapshot × models.yaml × 課金根拠）、プローブの最小 60 秒間隔、
 *   失敗・binary 不在・API キー環境での `unknown` / `paid-api` 除外、診断（doctor 入力）に秘密値・個人識別子が出ないこと
 * - CLI 引数: `--live` / `--catalog`（`--catalog` 単独は使い方の誤り）
 *
 * 実 LLM・実 CLI・プロバイダー認証・契約使用量は使わない（モックの ProcessRunner / BinaryResolver と匿名 fixture のみ）。
 * プロバイダー ID・プール ID・モデル ID はすべて匿名の合成値。
 * 実行: node --test tests/unit/live-runtime.test.ts
 */
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parse as parseYaml } from 'yaml';
import {
  CatalogSnapshotStore,
  isSnapshotFresh,
  parseCapabilitiesSnapshot,
  snapshotToLiveCatalog,
  submitCatalogSnapshot,
} from '../../src/adapters/t3/capabilities-snapshot.ts';
import { validateRouteAgainstCatalog } from '../../src/adapters/t3/catalog.ts';
import { T3AdapterRejectedError } from '../../src/adapters/t3/thread-adapter.ts';
import { allowedWindowIds, createLiveContext, hashPlanIdentity, parseCodexAuthMethod, sanitizeSnapshots } from '../../src/cli/live-runtime.ts';
import type { LiveContext } from '../../src/cli/live-runtime.ts';
import { offlineCatalog, parseArgs } from '../../src/cli/index.ts';
import { loadPolicyConfig } from '../../src/core/config/loader.ts';
import { isPreLaunchRejection } from '../../src/core/contracts/ports.ts';
import type { AgentLaunchRequest, AgentRunner, BinaryResolver, ProcessRunOptions, ProcessRunResult, ProcessRunner } from '../../src/core/contracts/ports.ts';
import type { BillingEvidence, ModelsConfig, PolicyConfig, PoolSnapshot } from '../../src/core/contracts/schemas.ts';
import type { RouterRoute } from '../../src/core/router/router.ts';
import { ToolInputSchemas, createLaunchTokenIssuer } from '../../src/mcp/service.ts';
import type { LaunchPermission, LaunchToken, LaunchTokenMinter, ObservingQuotaSource } from '../../src/mcp/service.ts';
import { canonicalRouteId } from '../../src/core/recovery/failure-classifier.ts';
import { TaskPacketSchema } from '../../src/core/contracts/schemas.ts';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const policy: PolicyConfig = loadPolicyConfig(join(repoRoot, 'config', 'policies.yaml'));
const tempRoot = mkdtempSync(join(tmpdir(), 'mochiya ao016 unit '));
after(() => rmSync(tempRoot, { recursive: true, force: true }));

const T0 = new Date('2026-12-18T00:00:00.000Z');
const MAX_AGE = policy.quota.maxAgeSeconds;

// 秘密値・個人識別子マーカー（出力のどこにも出てはならない）
const EMAIL = 'synthetic.person@example.invalid';
const TOKEN = 'sk-ant-api03-SYNTHETICTOKEN0123456789abcdef';
const MARK_INPUT = 'INPUTECHOMARKER0123456789';
const MARK_DISPLAY = 'DISPLAYNAMEMARKER0123456789';

// ---------------------------------------------------------------------------
// fixture
// ---------------------------------------------------------------------------

/** 匿名の `orchestrator_capabilities` 生出力（未知フィールドを含む）。 */
function rawCapabilities(): Record<string, unknown> {
  return {
    providers: [
      {
        providerInstanceId: 'provider-a',
        driverKind: 'claudeAgent',
        displayName: MARK_DISPLAY,
        models: [
          {
            id: 'model-a',
            label: 'Model A',
            options: [
              { id: 'effort', values: ['low', 'medium', 'high'], default: 'medium' },
              { id: 'fastMode', values: [false, true] },
              { id: 'mixed', values: ['x', true] },
              { id: 'empty', values: [] },
            ],
          },
          { id: 'model-plain' },
        ],
        omittedModels: 0,
        runtimeModes: ['full-access', 'approval-required'],
        canRunChildTask: true,
        canRunCrossProviderChildTask: true,
        constraints: [],
      },
      {
        providerInstanceId: 'provider-b',
        driverKind: 'codex',
        displayName: 'B',
        models: [{ id: 'model-b', options: [{ id: 'effort', values: ['low', 'high'] }] }],
        canRunChildTask: true,
        canRunCrossProviderChildTask: false,
        constraints: [],
      },
      {
        providerInstanceId: 'provider-c',
        driverKind: 'driver-c',
        displayName: 'C',
        models: [{ id: 'model-c', options: [{ id: 'effort', values: ['low', 'high'] }] }],
        canRunChildTask: false,
        canRunCrossProviderChildTask: false,
        constraints: ['Provider instance is disabled.'],
      },
    ],
    features: { someFlag: true },
    runtimeMode: 'full-access',
  };
}

const MODELS: ModelsConfig = {
  pools: [
    { id: 'pool-a', requiredWindowIds: ['session', 'weekly_all'] },
    { id: 'pool-b', requiredWindowIds: ['primary', 'secondary'] },
  ],
  bindings: [
    { match: { providerInstanceId: 'provider-a' }, accountPoolId: 'pool-a' },
    { match: { providerInstanceId: 'provider-b' }, accountPoolId: 'pool-b' },
  ],
  scopeAliases: [],
  routes: { defaults: { allowedInvocations: ['interactive'] } },
  profiles: [
    { providerInstanceId: 'provider-a', modelId: 'model-a', tier: 3, capabilities: ['ui'], suitabilityPriors: { feature: 80 } },
    { providerInstanceId: 'provider-a', modelId: 'model-missing', tier: 3, capabilities: ['ui'], suitabilityPriors: { feature: 50 } },
    { providerInstanceId: 'provider-a', modelId: 'model-plain', tier: 2, capabilities: [], suitabilityPriors: {} },
    { providerInstanceId: 'provider-b', modelId: 'model-b', tier: 3, capabilities: ['db'], suitabilityPriors: { bugfix: 70 } },
    { providerInstanceId: 'provider-c', modelId: 'model-c', tier: 3, capabilities: [], suitabilityPriors: {} },
  ],
  estimatePriors: { byImplementationLoad: { '1': { session: [0.5, 1, 2], weekly: [0.1, 0.2, 0.5] } } },
  preferences: { prefer: [] },
};

const KINDS = { 'provider-a': 'claude', 'provider-b': 'codex' } as const;

interface Call {
  command: string;
  args: readonly string[];
  options: ProcessRunOptions | undefined;
}

type Handler = (call: Call) => Partial<ProcessRunResult> | Error;

function result(overrides: Partial<ProcessRunResult>): ProcessRunResult {
  return { exitCode: 0, signal: null, stdout: '', stderr: '', timedOut: false, truncated: false, durationMs: 1, ...overrides };
}

function mockRunner(handler: Handler): { runner: ProcessRunner; calls: Call[] } {
  const calls: Call[] = [];
  const runner: ProcessRunner = {
    async run(command, args, options) {
      const call = { command, args, options };
      calls.push(call);
      const reply = handler(call);
      if (reply instanceof Error) throw reply;
      return result(reply);
    },
  };
  return { runner, calls };
}

const resolver: BinaryResolver = { resolve: (name) => (['claude', 'codex', 'agy', 't3'].includes(name) ? `/opt/bin/${name}` : null) };
const missingResolver: BinaryResolver = { resolve: () => null };

function usageEvent(used: { session: number; weekly: number } = { session: 2, weekly: 11 }): string {
  const limits = [
    { kind: 'session', group: 'session', percent: used.session, resets_at: '2026-12-18T03:00:00+00:00', scope: null },
    { kind: 'weekly_all', group: 'weekly', percent: used.weekly, resets_at: '2026-12-19T22:00:00+00:00', scope: null },
  ];
  const events = [
    { type: 'system', subtype: 'init', apiKeySource: 'none', model: '<synthetic>' },
    {
      type: 'assistant',
      message: { model: '<synthetic>', usage: { input_tokens: 0, output_tokens: 0 } },
      usage_report: { session: { total_cost_usd: 0 }, rate_limits: { limits, extra_usage: { is_enabled: false } } },
    },
  ];
  return events.map((e) => JSON.stringify(e)).join('\n') + '\n';
}

function codexAppServer(planType = 'plus'): string {
  const limit = {
    limitId: 'main_limit',
    primary: { usedPercent: 32, windowDurationMins: 300, resetsAt: 1797551028 },
    secondary: { usedPercent: 7, windowDurationMins: 10080, resetsAt: 1798069529 },
    credits: { hasCredits: false, unlimited: false, balance: '0' },
    planType,
  };
  return [
    JSON.stringify({ id: 1, result: { userAgent: 'synthetic/0.0.0' } }),
    JSON.stringify({ id: 2, result: { ordinaryUsageAllowed: true, rateLimits: limit, rateLimitsByLimitId: { main_limit: limit } } }),
  ].join('\n') + '\n';
}

interface ProviderBehavior {
  claudeLoggedIn?: boolean;
  codexLogin?: string;
  codexLoginStderr?: string;
  /** Claude `auth status` の `subscriptionType`（既定 `max`）。 */
  claudePlan?: string;
  /** Codex の `planType`（既定 `plus`）。 */
  codexPlan?: string;
  /** Claude `/usage` の出力を窓のない形（課金の確認は成功するが使用量が解析できない）にする。 */
  claudeUsageBroken?: boolean;
  /** Claude `/usage` の使用済み割合（%）。既定は session 2 / weekly 11。 */
  claudeUsedPercent?: { session: number; weekly: number };
  failAll?: boolean;
}

/** プロバイダー CLI（0 トークンの状態確認コマンド）のモック。出力に個人識別子・秘密値を意図的に混ぜる。 */
function providerHandler(b: ProviderBehavior = {}): Handler {
  return ({ command, args }) => {
    if (b.failAll === true) return Object.assign(new Error(`boom ${EMAIL} ${TOKEN}`), { code: 'ENOENT' });
    if (command.endsWith('/claude')) {
      if (args.includes('/usage')) {
        const stdout = b.claudeUsageBroken === true ? `${JSON.stringify({ type: 'system', subtype: 'init', apiKeySource: 'none', model: '<synthetic>' })}\n` : usageEvent(b.claudeUsedPercent);
        return { stdout, stderr: `Authorization: Bearer ${TOKEN}` };
      }
      if (args[0] === 'auth') {
        return {
          stdout: JSON.stringify(
            b.claudeLoggedIn === false
              ? { loggedIn: false, email: EMAIL }
              : { loggedIn: true, authMethod: 'claude.ai', subscriptionType: b.claudePlan ?? 'max', email: EMAIL, orgName: MARK_DISPLAY },
          ),
        };
      }
    }
    if (command.endsWith('/codex')) {
      if (args[0] === 'login') return { stdout: b.codexLogin ?? 'Logged in using ChatGPT', stderr: b.codexLoginStderr ?? '' };
      if (args[0] === 'app-server') return { stdout: codexAppServer(b.codexPlan) };
    }
    return { exitCode: 1, stderr: `unsupported ${EMAIL}` };
  };
}

/** テスト用の可変時計。 */
function clock(start: Date = T0): { now: () => Date; advance(seconds: number): void } {
  let t = start.getTime();
  return { now: () => new Date(t), advance: (s) => void (t += s * 1000) };
}

function makeContext(
  h: Handler,
  opts: { c?: ReturnType<typeof clock>; env?: Record<string, string | undefined>; resolver?: BinaryResolver } = {},
): { ctx: LiveContext; calls: Call[]; c: ReturnType<typeof clock> } {
  const c = opts.c ?? clock();
  const { runner, calls } = mockRunner(h);
  const ctx = newContext({
    repoRoot,
    policy,
    models: MODELS,
    offlineCatalog,
    runner,
    resolver: opts.resolver ?? resolver,
    env: opts.env ?? {},
    now: c.now,
    providerKinds: KINDS,
  });
  return { ctx, calls, c };
}

function submit(ctx: LiveContext, c: { now: () => Date }, raw: unknown = rawCapabilities(), capturedAt: string = c.now().toISOString()): void {
  const res = ctx.catalogSubmission.submit({ capabilities: raw, capturedAt }) as { ok: boolean };
  assert.equal(res.ok, true, JSON.stringify(res));
}

const routeIds = (routes: RouterRoute[]): string[] => routes.map((r) => r.routeId).sort();
const subscription = (verifiedAt = T0.toISOString()): BillingEvidence => ({ class: 'subscription-verified', verifiedAt, evidence: ['auth-status:subscription'] });

// ---------------------------------------------------------------------------
// スナップショットの取り込み
// ---------------------------------------------------------------------------

describe('capabilities-snapshot: 正規化と厳格検証', () => {
  it('生出力を正規化する: boolean / enum は採用し、混在・空のオプションは落とす。未知フィールドは取り除く', () => {
    const parsed = parseCapabilitiesSnapshot(rawCapabilities(), T0.toISOString(), T0);
    assert.equal(parsed.ok, true);
    if (!parsed.ok) return;
    const a = parsed.snapshot.providers.find((p) => p.providerInstanceId === 'provider-a');
    assert.ok(a);
    const modelA = a.models.find((m) => m.id === 'model-a');
    assert.deepEqual(modelA?.options, [
      { id: 'effort', type: 'enum', values: ['low', 'medium', 'high'] },
      { id: 'fastMode', type: 'boolean' },
    ]);
    assert.deepEqual(a.models.find((m) => m.id === 'model-plain')?.options, []);
    assert.deepEqual(a.runtimeModes, ['approval-required', 'full-access']);
    assert.equal(parsed.snapshot.capturedAt, T0.toISOString());
    // 表示名・機能フラグ・制約文言などの未知／不要フィールドは保持しない
    const text = JSON.stringify(parsed.snapshot);
    for (const dropped of [MARK_DISPLAY, 'Model A', 'someFlag', 'disabled', 'features', 'displayName']) assert.ok(!text.includes(dropped), `kept ${dropped}`);
  });

  it('無効化制約または canRunChildTask=false のプロバイダーは enabled=false', () => {
    const parsed = parseCapabilitiesSnapshot(rawCapabilities(), undefined, T0);
    assert.ok(parsed.ok);
    if (!parsed.ok) return;
    const enabled = Object.fromEntries(parsed.snapshot.providers.map((p) => [p.providerInstanceId, p.enabled]));
    assert.deepEqual(enabled, { 'provider-a': true, 'provider-b': true, 'provider-c': false });

    const raw = rawCapabilities();
    // 制約文言だけが無効を示し canRunChildTask は true のケースも無効扱い
    (raw.providers as Array<Record<string, unknown>>)[1] = { ...(raw.providers as Array<Record<string, unknown>>)[1], constraints: ['Provider instance is disabled.'] };
    const second = parseCapabilitiesSnapshot(raw, undefined, T0);
    assert.ok(second.ok);
    if (second.ok) assert.equal(second.snapshot.providers[1]?.enabled, false);
  });

  it('authStatus: 有効かつ課金根拠が subscription-verified のプロバイダーだけ authenticated（それ以外は unknown = fail-closed）', () => {
    const parsed = parseCapabilitiesSnapshot(rawCapabilities(), undefined, T0);
    assert.ok(parsed.ok);
    if (!parsed.ok) return;
    const live = snapshotToLiveCatalog(parsed.snapshot, (id) => id === 'provider-a' || id === 'provider-c');
    const status = Object.fromEntries(live.providers.map((p) => [p.providerInstanceId, p.authStatus]));
    // provider-c は検証済みでも無効なので unknown、provider-b は未検証なので unknown
    assert.deepEqual(status, { 'provider-a': 'authenticated', 'provider-b': 'unknown', 'provider-c': 'unknown' });
    assert.deepEqual(validateRouteAgainstCatalog(live, { providerInstanceId: 'provider-b', modelId: 'model-b' }, { effort: 'low' }), { ok: false, reason: 'provider-unauthenticated' });
    assert.deepEqual(validateRouteAgainstCatalog(live, { providerInstanceId: 'provider-c', modelId: 'model-c' }, { effort: 'low' }), { ok: false, reason: 'provider-disabled' });
    assert.deepEqual(validateRouteAgainstCatalog(live, { providerInstanceId: 'provider-a', modelId: 'model-a' }, { effort: 'xhigh' }), { ok: false, reason: 'option-value-unsupported' });
    assert.deepEqual(validateRouteAgainstCatalog(live, { providerInstanceId: 'provider-a', modelId: 'model-a' }, { effort: 'high' }), { ok: true });
  });

  it('不正な入力は固定の理由コードだけを返し、入力値（マーカー）を echo しない', () => {
    const duplicate = rawCapabilities();
    (duplicate.providers as unknown[]).push((duplicate.providers as unknown[])[0]);
    const cases: Array<[string, unknown, string | undefined, string]> = [
      ['非オブジェクト', `${MARK_INPUT}`, undefined, 'capabilities-invalid'],
      ['providers が配列でない', { providers: MARK_INPUT }, undefined, 'capabilities-invalid'],
      ['必須フィールド欠落', { providers: [{ providerInstanceId: MARK_INPUT }] }, undefined, 'capabilities-invalid'],
      ['型違い', { providers: [{ providerInstanceId: 'p', driverKind: 'd', models: [{ id: 1 }], canRunChildTask: MARK_INPUT, constraints: [] }] }, undefined, 'capabilities-invalid'],
      ['プロバイダー重複', duplicate, undefined, 'capabilities-invalid'],
      ['capturedAt が日時でない', rawCapabilities(), MARK_INPUT, 'captured-at-invalid'],
      ['capturedAt が未来', rawCapabilities(), '2026-12-18T00:00:01.000Z', 'captured-at-in-future'],
    ];
    for (const [name, raw, capturedAt, reason] of cases) {
      const parsed = parseCapabilitiesSnapshot(raw, capturedAt, T0);
      assert.deepEqual(parsed, { ok: false, reason }, name);
      assert.ok(!JSON.stringify(parsed).includes(MARK_INPUT), `${name}: echoed input`);
    }
  });

  it('鮮度: maxAge 以内は fresh、超過・未来は fresh ではない。ストアは鮮度切れを返さない（catalog-missing）', () => {
    const snapshot = { capturedAt: T0.toISOString() };
    const at = (s: number): Date => new Date(T0.getTime() + s * 1000);
    assert.equal(isSnapshotFresh(snapshot, at(0), MAX_AGE), true);
    assert.equal(isSnapshotFresh(snapshot, at(MAX_AGE), MAX_AGE), true);
    assert.equal(isSnapshotFresh(snapshot, at(MAX_AGE + 1), MAX_AGE), false);
    assert.equal(isSnapshotFresh(snapshot, at(-1), MAX_AGE), false);

    const store = new CatalogSnapshotStore();
    assert.equal(store.current(T0, MAX_AGE), null);
    assert.deepEqual(store.submit(rawCapabilities(), T0.toISOString(), { now: T0, maxAgeSeconds: MAX_AGE }), { ok: true, capturedAt: T0.toISOString(), providerCount: 3 });
    assert.ok(store.current(at(MAX_AGE), MAX_AGE));
    assert.equal(store.current(at(MAX_AGE + 1), MAX_AGE), null);
    assert.ok(store.latest(), '鮮度切れでも診断用には保持している');
  });

  it('取り込み時点で既に鮮度切れ / 保持中より古い / 不正な提出は拒否し、保持中のスナップショットを変えない', () => {
    const store = new CatalogSnapshotStore();
    const accept = { now: T0, maxAgeSeconds: MAX_AGE };
    const stale = new Date(T0.getTime() - (MAX_AGE + 1) * 1000).toISOString();
    assert.deepEqual(store.submit(rawCapabilities(), stale, accept), { ok: false, reason: 'snapshot-stale' });

    const first = new Date(T0.getTime() - 10_000).toISOString();
    assert.ok(store.submit(rawCapabilities(), first, accept).ok);
    const older = new Date(T0.getTime() - 20_000).toISOString();
    assert.deepEqual(store.submit(rawCapabilities(), older, accept), { ok: false, reason: 'snapshot-older-than-current' });
    assert.deepEqual(store.submit({ providers: 'broken' }, T0.toISOString(), accept), { ok: false, reason: 'capabilities-invalid' });
    assert.equal(store.latest()?.capturedAt, first, '失敗した提出で置き換わらない');
  });

  it('submitCatalogSnapshot: 余分なキー・欠落は arguments-invalid、成功は persisted:false と鮮度を返す（入力を echo しない）', () => {
    const store = new CatalogSnapshotStore();
    const accept = { now: T0, maxAgeSeconds: MAX_AGE };
    for (const args of [{}, { capabilities: 'x' }, { capabilities: {}, extra: MARK_INPUT }, null, [MARK_INPUT]]) {
      const res = submitCatalogSnapshot(store, args, accept);
      assert.deepEqual(res, { ok: false, reason: 'arguments-invalid' });
    }
    const bad = submitCatalogSnapshot(store, { capabilities: { providers: MARK_INPUT } }, accept);
    assert.deepEqual(bad, { ok: false, reason: 'capabilities-invalid' });
    assert.ok(!JSON.stringify(bad).includes(MARK_INPUT));
    const ok = submitCatalogSnapshot(store, { capabilities: rawCapabilities() }, accept);
    assert.deepEqual(ok, { ok: true, accepted: true, capturedAt: T0.toISOString(), providerCount: 3, maxAgeSeconds: MAX_AGE, persisted: false });
  });
});

// ---------------------------------------------------------------------------
// ライブ構成: ルート導出・課金・プローブ
// ---------------------------------------------------------------------------

describe('createLiveContext: ルート導出', () => {
  it('スナップショットなし / 鮮度切れは全ルート catalog-missing（offline）で、外部プロセスを 1 つも起動しない', async () => {
    const { ctx, calls, c } = makeContext(providerHandler());
    const none = await ctx.catalogProvider.getCatalog();
    assert.equal(none.catalogVersion, 'offline');
    assert.ok(none.routes.length > 0 && none.routes.every((r) => !r.availability.inLiveCatalog && r.billing.class === 'unknown'));

    submit(ctx, c);
    c.advance(MAX_AGE + 1);
    const stale = await ctx.catalogProvider.getCatalog();
    assert.equal(stale.catalogVersion, 'offline');
    assert.ok(stale.routes.every((r) => !r.availability.inLiveCatalog));
    assert.equal(calls.length, 0, 'スナップショットが無効なら課金・使用量プローブも起動しない');
  });

  it('モデル×推論強度のうちカタログに存在し validateRouteAgainstCatalog を通るルートだけを導出する（課金は検証済みの根拠）', async () => {
    const { ctx, calls, c } = makeContext(providerHandler());
    submit(ctx, c);
    const catalog = await ctx.catalogProvider.getCatalog();

    // model-a: effort enum [low, medium, high] ∩ autoEffortLevels。model-missing / model-plain（effort なし）/ provider-c（無効）は無し
    assert.deepEqual(routeIds(catalog.routes), [
      'provider-a::model-a::high',
      'provider-a::model-a::low',
      'provider-a::model-a::medium',
      'provider-b::model-b::high',
      'provider-b::model-b::low',
    ]);
    for (const r of catalog.routes) {
      assert.deepEqual(r.providerOptions, { effort: r.reasoningEffort });
      assert.equal(r.billing.class, 'subscription-verified');
      assert.deepEqual(r.availability, { inLiveCatalog: true, providerEnabled: true, authenticated: true, optionValuesSupported: true });
      assert.equal(r.catalogVersion, `t3-capabilities@${T0.toISOString()}`);
      assert.deepEqual(r.usagePool.modelScopedPoolIds, []);
    }
    const a = catalog.routes.find((r) => r.routeId === 'provider-a::model-a::high');
    assert.equal(a?.usagePool.accountPoolId, 'pool-a');
    assert.equal(a?.profile?.tier, 3);
    // 起動経路（CLI）で確認できない runtimeMode は公開しない
    assert.equal(a?.runtimeModes, undefined);
    assert.deepEqual(catalog.runtimeModes, []);
    assert.ok(calls.length > 0, 'ライブ構成ではプローブ（0 トークンの状態確認）を実行する');
    assert.ok(calls.every((x) => ['/opt/bin/claude', '/opt/bin/codex'].includes(x.command)));
  });

  it('カタログに無い推論強度の値・オプションが無いモデル・無効なプロバイダーのルートは作らない', async () => {
    const raw = rawCapabilities();
    const providers = raw.providers as Array<{ models: Array<{ options?: unknown }> }>;
    providers[0]!.models[0]!.options = [{ id: 'effort', values: ['low'] }];
    providers[1]!.models[0]!.options = [{ id: 'fastMode', values: [false, true] }];
    const { ctx, c } = makeContext(providerHandler());
    submit(ctx, c, raw);
    assert.deepEqual(routeIds((await ctx.catalogProvider.getCatalog()).routes), ['provider-a::model-a::low']);
  });

  it('課金が unknown（未ログイン）/ paid-api（API キー環境）のプロバイダーはルートが作られず、プローブ失敗も unknown 扱い', async () => {
    const unknown = makeContext(providerHandler({ claudeLoggedIn: false }));
    submit(unknown.ctx, unknown.c);
    assert.deepEqual(routeIds((await unknown.ctx.catalogProvider.getCatalog()).routes), ['provider-b::model-b::high', 'provider-b::model-b::low']);

    const paid = makeContext(providerHandler(), { env: { ANTHROPIC_API_KEY: 'x', OPENAI_API_KEY: 'y' } });
    submit(paid.ctx, paid.c);
    assert.deepEqual((await paid.ctx.catalogProvider.getCatalog()).routes, []);

    const failing = makeContext(providerHandler({ failAll: true }));
    submit(failing.ctx, failing.c);
    assert.deepEqual((await failing.ctx.catalogProvider.getCatalog()).routes, []);

    const noBinary = makeContext(providerHandler(), { resolver: missingResolver });
    submit(noBinary.ctx, noBinary.c);
    assert.deepEqual((await noBinary.ctx.catalogProvider.getCatalog()).routes, []);
    assert.equal(noBinary.calls.length, 0, 'binary 未解決なら起動しない');
  });

  it('codex: login status が API キー方式・未ログインなら subscription-verified にならない', async () => {
    for (const login of ['Logged in using an API key', 'Not logged in']) {
      const { ctx, c } = makeContext(providerHandler({ codexLogin: login }));
      submit(ctx, c);
      const ids = routeIds((await ctx.catalogProvider.getCatalog()).routes);
      assert.ok(ids.every((id) => id.startsWith('provider-a::')), `${login}: ${ids.join(',')}`);
    }
  });

  it('同一プロバイダーに複数のプール結び付けがある場合は使用量プールが曖昧なので pool-unbound にする', async () => {
    const ambiguous: ModelsConfig = {
      ...MODELS,
      pools: [...MODELS.pools, { id: 'pool-a2', requiredWindowIds: ['session'] }],
      bindings: [...MODELS.bindings, { match: { providerInstanceId: 'provider-a', quotaGroup: 'Group X' }, accountPoolId: 'pool-a2' }],
    };
    const c = clock();
    const { runner } = mockRunner(providerHandler());
    const ctx = createLiveContext({ repoRoot, policy, models: ambiguous, offlineCatalog, runner, resolver, env: {}, now: c.now, providerKinds: KINDS });
    submit(ctx, c);
    const routes = (await ctx.catalogProvider.getCatalog()).routes;
    assert.ok(routes.every((r) => r.providerInstanceId !== 'provider-a' || r.usagePool.accountPoolId === null));
  });
});

describe('createLiveContext: プローブの最小間隔と共有', () => {
  it('課金根拠と QuotaSource は同じ 1 回の実行を共有し、同一プローブは 60 秒未満では再実行しない', async () => {
    const { ctx, calls, c } = makeContext(providerHandler());
    submit(ctx, c);
    await ctx.catalogProvider.getCatalog();
    const usageRuns = (): number => calls.filter((x) => x.command.endsWith('/claude') && x.args.includes('/usage')).length;
    assert.equal(usageRuns(), 1);

    // QuotaSource（サービスの refreshQuota 経路）も同じ結果を使い回す
    const claudeSource = ctx.quotaSources.find((s) => s.sourceId === 'claude-usage-cmd');
    assert.ok(claudeSource);
    const snapshots = await claudeSource.fetchSnapshots();
    assert.equal(snapshots[0]?.poolId, 'pool-a');
    assert.equal(snapshots[0]?.schemaStatus, 'ok');
    c.advance(policy.quota.minRefetchIntervalSeconds - 1);
    await ctx.catalogProvider.getCatalog();
    assert.equal(usageRuns(), 1);

    c.advance(2);
    submit(ctx, c); // 鮮度内の新しいスナップショット
    await ctx.catalogProvider.getCatalog();
    assert.equal(usageRuns(), 2);
  });

  it('起動失敗は invalid スナップショット（窓なし）を返して課金は unknown、binary 未解決は取得失敗（例外）になる', async () => {
    const failing = makeContext(providerHandler({ failAll: true }));
    submit(failing.ctx, failing.c);
    await failing.ctx.catalogProvider.getCatalog();
    for (const source of failing.ctx.quotaSources) {
      const snaps = await source.fetchSnapshots();
      assert.ok(snaps.length > 0 && snaps.every((s) => s.schemaStatus === 'invalid' && s.windows.length === 0));
      assert.ok(!JSON.stringify(snaps).includes(EMAIL) && !JSON.stringify(snaps).includes(TOKEN));
    }

    const noBinary = makeContext(providerHandler(), { resolver: missingResolver });
    submit(noBinary.ctx, noBinary.c);
    await noBinary.ctx.catalogProvider.getCatalog();
    for (const source of noBinary.ctx.quotaSources) await assert.rejects(() => source.fetchSnapshots());
  });

  it('プール ID は設定の bindings からだけ作られ、QuotaSource の identity はプールごとに分かれる', () => {
    const { ctx } = makeContext(providerHandler());
    assert.deepEqual(
      ctx.quotaSources.map((s) => [s.sourceId, s.instanceKey]).sort(),
      [
        ['claude-usage-cmd', 'pool-a'],
        ['codex-app-server', 'pool-b'],
      ],
    );
  });
});

// ---------------------------------------------------------------------------
// 診断（doctor 入力）とカタログファイル
// ---------------------------------------------------------------------------

describe('createLiveContext: diagnose / loadCatalogFile', () => {
  it('diagnose: カタログ・課金区分・プール別使用量を返し、コマンド出力由来の個人識別子・秘密値を含まない', async () => {
    const { ctx, c } = makeContext(providerHandler());
    submit(ctx, c);
    const d = await ctx.diagnose();
    assert.equal(d.live.catalog.status, 'fresh');
    assert.deepEqual(d.live.quota, [
      { poolId: 'pool-a', status: 'fresh', reason: 'ok' },
      { poolId: 'pool-b', status: 'fresh', reason: 'ok' },
    ]);
    assert.deepEqual(d.billingEvidence.map((e) => [e.routeId, e.billing.class]), [
      ['provider-a', 'subscription-verified'],
      ['provider-b', 'subscription-verified'],
    ]);
    assert.ok(d.doctorCatalog?.models.some((m) => m.providerInstanceId === 'provider-a' && m.modelId === 'model-a'));
    assert.ok(!d.doctorCatalog?.models.some((m) => m.providerInstanceId === 'provider-c'), '無効なプロバイダーは含めない');
    const text = JSON.stringify(d);
    for (const secret of [EMAIL, TOKEN, MARK_DISPLAY, 'Authorization']) assert.ok(!text.includes(secret), `leaked ${secret}`);
  });

  it('diagnose: スナップショットなし → missing、鮮度切れ → stale、プローブ失敗のプールは unknown', async () => {
    const missing = makeContext(providerHandler({ failAll: true }));
    const m = await missing.ctx.diagnose();
    assert.deepEqual(m.live.catalog, { status: 'missing', reason: 'no-snapshot-submitted' });
    assert.deepEqual(m.live.quota.map((q) => [q.poolId, q.status, q.reason]), [
      ['pool-a', 'unknown', 'snapshot-invalid'],
      ['pool-b', 'unknown', 'snapshot-invalid'],
    ]);
    const noBinary = await makeContext(providerHandler(), { resolver: missingResolver }).ctx.diagnose();
    assert.deepEqual(noBinary.live.quota.map((q) => [q.poolId, q.status, q.reason]), [
      ['pool-a', 'unknown', 'probe-failed'],
      ['pool-b', 'unknown', 'probe-failed'],
    ]);
    assert.equal(m.doctorCatalog, null);
    assert.ok(m.billingEvidence.every((e) => e.billing.class === 'unknown'));

    const { ctx, c } = makeContext(providerHandler());
    submit(ctx, c);
    c.advance(MAX_AGE + 1);
    const s = await ctx.diagnose();
    assert.deepEqual(s.live.catalog, { status: 'stale', reason: 'snapshot-stale' });
    // 使用量も同じ時計で鮮度切れ（プローブは再実行されるため fresh）
    assert.ok(s.live.quota.every((q) => q.status === 'fresh'));
  });

  it('diagnose: 設定にあるがソースの無いプールは no-source の unknown', async () => {
    const c = clock();
    const { runner } = mockRunner(providerHandler());
    const ctx = createLiveContext({ repoRoot, policy, models: MODELS, offlineCatalog, runner, resolver, env: {}, now: c.now, providerKinds: { 'provider-a': 'claude' } });
    const d = await ctx.diagnose();
    assert.deepEqual(d.live.quota.map((q) => [q.poolId, q.status, q.reason]), [
      ['pool-a', 'fresh', 'ok'],
      ['pool-b', 'unknown', 'no-source'],
    ]);
  });

  it('loadCatalogFile: 生出力ファイルは更新時刻、包み形式は capturedAt を取得時刻にし、古いファイル・不正なファイルは固定理由コード', () => {
    const { ctx, c } = makeContext(providerHandler());
    const raw = join(tempRoot, 'raw caps.json');
    writeFileSync(raw, JSON.stringify(rawCapabilities()));
    utimesSync(raw, T0, T0);
    assert.deepEqual(ctx.loadCatalogFile(raw), { ok: true, capturedAt: T0.toISOString(), providerCount: 3 });
    assert.ok(ctx.store.current(c.now(), MAX_AGE));

    const old = join(tempRoot, 'old caps.json');
    writeFileSync(old, JSON.stringify(rawCapabilities()));
    const oldDate = new Date(T0.getTime() - (MAX_AGE + 5) * 1000);
    utimesSync(old, oldDate, oldDate);
    assert.deepEqual(makeContext(providerHandler()).ctx.loadCatalogFile(old), { ok: false, reason: 'snapshot-stale' });

    const enveloped = join(tempRoot, 'enveloped.json');
    writeFileSync(enveloped, JSON.stringify({ capabilities: rawCapabilities(), capturedAt: '2026-12-17T23:59:00.000Z' }));
    utimesSync(enveloped, T0, T0); // 仮想時計に合わせる（更新時刻が未来だと拒否される: R1-5）
    assert.deepEqual(makeContext(providerHandler()).ctx.loadCatalogFile(enveloped), { ok: true, capturedAt: '2026-12-17T23:59:00.000Z', providerCount: 3 });

    const broken = join(tempRoot, 'broken.json');
    writeFileSync(broken, `{ not json ${MARK_INPUT}`);
    const results = [makeContext(providerHandler()).ctx.loadCatalogFile(broken), makeContext(providerHandler()).ctx.loadCatalogFile(join(tempRoot, 'missing.json'))];
    assert.deepEqual(results, [
      { ok: false, reason: 'catalog-file-invalid' },
      { ok: false, reason: 'catalog-file-unreadable' },
    ]);
    assert.ok(!JSON.stringify(results).includes(MARK_INPUT));
  });
});

// ---------------------------------------------------------------------------
// 独立レビュー R1 の指摘修正（AO-016）
// ---------------------------------------------------------------------------

/** 子プロセスの完了を呼び出し側が制御できるランナー（プローブ中の競合を再現する）。 */
function gatedRunner(handler: Handler): { runner: ProcessRunner; calls: Call[]; hold(): void; release(): void } {
  const calls: Call[] = [];
  let gate: Promise<void> | null = null;
  let open: (() => void) | null = null;
  const runner: ProcessRunner = {
    async run(command, args, options) {
      calls.push({ command, args, options });
      if (gate !== null) await gate;
      const reply = handler({ command, args, options });
      if (reply instanceof Error) throw reply;
      return result(reply);
    },
  };
  return {
    runner,
    calls,
    hold: () => void (gate = new Promise<void>((resolveGate) => void (open = resolveGate))),
    release: () => {
      gate = null;
      open?.();
    },
  };
}

function makeGatedContext(h: Handler): { ctx: LiveContext; c: ReturnType<typeof clock>; gate: ReturnType<typeof gatedRunner> } {
  const c = clock();
  const gate = gatedRunner(h);
  const ctx = newContext({ repoRoot, policy, models: MODELS, offlineCatalog, runner: gate.runner, resolver, env: {}, now: c.now, providerKinds: KINDS });
  return { ctx, c, gate };
}

function launchRequest(providerInstanceId: string, modelId: string, reasoningEffort: 'low' | 'medium' | 'high'): AgentLaunchRequest {
  return {
    idempotencyKeyHash: 'idk_00000000000000000000000000000001',
    runId: 'run-1',
    taskId: 'task-1',
    attemptId: 'attempt-1',
    route: { providerInstanceId, modelId, reasoningEffort },
    providerOptions: { effort: reasoningEffort },
    packet: {
      schemaVersion: 1,
      taskId: 'task-1',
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
    },
    isolation: 'none',
    workspaceRef: null,
  };
}

/**
 * テスト専用の起動トークンの発行元（R6-3）。実行時構成では発行元（minter）は `createLiveRuntime` が作り、サービスのコンストラクタにだけ渡す
 * （`LiveContext` / 観測ソースの公開 API からは取り出せない）。ここは `createLiveContext` を直接使う単体テストなので、テスト自身が
 * 対（発行元 + 検証器）を作り、検証器だけをコンテキストへ渡し、発行元はこのテストファイルの中だけに置く（サービスの代わり）。
 * 別の対で作ったトークンは実行時構成の検証器には通らないため、これがプロダクションの許可の発行口になるわけではない。
 */
const testMinters = new WeakMap<LiveContext, LaunchTokenMinter>();

function newContext(options: Parameters<typeof createLiveContext>[0]): LiveContext {
  const pair = createLaunchTokenIssuer();
  const ctx = createLiveContext({ ...options, launchTokenVerifier: pair.verifier });
  testMinters.set(ctx, pair.minter);
  return ctx;
}

/** 常に許可する起動許可（サービスの `launchDenied` が `null` を返す状態の代わり）。 */
const ALLOW: LaunchPermission = () => null;
const DEFAULT_ROUTE = { providerInstanceId: 'provider-a', modelId: 'model-a', reasoningEffort: 'low' } as const;

/** サービスの `dispatch_task` が発行する起動トークンの代わり: 起動（attemptId・予約・ルート）に束縛したトークンを、テストの発行元で作る。 */
function mintToken(ctx: LiveContext, attemptId: string, permission: LaunchPermission = ALLOW, route: AgentLaunchRequest['route'] = DEFAULT_ROUTE): LaunchToken {
  const minter = testMinters.get(ctx);
  assert.ok(minter, 'newContext() で作ったコンテキストだけがテストの発行元を持つ');
  return minter.mint({ attemptId, reservationId: 'rsv-test', routeId: canonicalRouteId(route) }, permission);
}

/**
 * サービス（`dispatch_task`）が予約を評価した状態を模す: ルートの観測ソースを観測し、その世代と**渡された起動許可**を
 * 起動（attemptId）へ記録する。**このヘルパー自身は起動を許可しない**（R5-2）: `permission` が `undefined` なら許可なしで記録し、
 * `agentRunner.launch` は `launch-not-evaluated` で事前拒否する。観測に失敗しても（プローブ失敗など）、サービスなら拒否する
 * 場面だが、ここでは起動側の検証を試すため現在の世代で記録する。
 */
async function evaluateLikeService(ctx: LiveContext, request: AgentLaunchRequest, permission: LaunchPermission | undefined): Promise<void> {
  const token = permission === undefined ? undefined : mintToken(ctx, request.attemptId, permission, request.route);
  for (const source of ctx.launchQuotaSources(request.route)) {
    const observing = source as unknown as ObservingQuotaSource;
    let generation = 1;
    try {
      generation = (await observing.observe()).generation;
    } catch {
      // 失敗した観測も 1 回の実行（世代 1）として扱う
    }
    // トークンなしの手動の記録を試す（型はトークンを必須にしているので、JS 呼び出し相当で渡さない）
    (observing.bindLaunchObservation as ((attemptId: string, generation: number, token?: LaunchToken) => void) | undefined)?.call(
      observing,
      request.attemptId,
      generation,
      token,
    );
  }
}

/**
 * 起動を試して拒否の例外を返す。既定ではサービスの評価を模して**明示の許可トークン**で記録する。`evaluate: false` は記録しない
 * （テスト側が先に記録している場合）、`permission: null` は許可なしで記録する。
 */
async function launchError(
  ctx: LiveContext,
  request: AgentLaunchRequest,
  options: { evaluate?: boolean; permission?: LaunchPermission | null } = {},
): Promise<unknown> {
  if (options.evaluate !== false) await evaluateLikeService(ctx, request, options.permission === null ? undefined : (options.permission ?? ALLOW));
  try {
    await ctx.agentRunner.launch(request);
  } catch (error) {
    return error;
  }
  assert.fail('launch should have been rejected');
}

/** サービスが評価・許可した起動（明示の許可トークン）として `launch` し、成功を期待する。 */
async function launchEvaluated(ctx: LiveContext, request: AgentLaunchRequest): Promise<Awaited<ReturnType<AgentRunner['launch']>>> {
  await evaluateLikeService(ctx, request, ALLOW);
  return ctx.agentRunner.launch(request);
}

describe('R1-3 / R2-3: codex 認証方式の判定は出力全体に対する厳格な許可リストだけを採用する（fail-closed）', () => {
  const table: Array<[string, string, string, 'chatgpt' | 'api-key' | null]> = [
    // 既知の肯定形式（実 CLI の表記は未検証。G-OPERATE で確認する）
    ['ChatGPT ログイン', 'Logged in using ChatGPT', '', 'chatgpt'],
    ['改行コード・前後空白・大文字小文字・空行', '\r\n  logged in using CHATGPT  \r\n\r\n', '', 'chatgpt'],
    ['stderr が空白・改行だけ', 'Logged in using ChatGPT\n', ' \r\n\n', 'chatgpt'],
    // API キー系（従量課金側）
    ['API key', 'Logged in using an API key', '', 'api-key'],
    ['api_key', 'auth_method=api_key', '', 'api-key'],
    ['apikey', 'apikey', '', 'api-key'],
    ['環境変数', 'Using OPENAI_API_KEY from environment', '', 'api-key'],
    ['stderr 側の API key', '', 'Logged in using an API key', 'api-key'],
    // 否定・矛盾・複数方式・未知形式は null（unknown）
    ['再現ケース: 否定 + stderr の api_key', 'Not logged in using ChatGPT', 'auth_method=api_key', null],
    ['未ログイン', 'Not logged in', '', null],
    ['ログアウト', 'Logged out', '', null],
    ['空出力', '', '', null],
    ['矛盾: ChatGPT 肯定 + API キー', 'Logged in using ChatGPT', 'auth_method=api_key', null],
    ['複数方式', 'Logged in using ChatGPT\nLogged in using an API key', '', null],
    ['肯定形式に付いた失効', 'Logged in using ChatGPT (expired)', '', null],
    ['否定を含む API キー言及', 'Not using API key', '', null],
    ['ChatGPT に言及するが肯定形式ではない', 'Welcome back to ChatGPT', '', null],
    ['ChatGPT 肯定 + 別行の ChatGPT 言及', 'Logged in using ChatGPT\nChatGPT session unknown', '', null],
    ['未知の形式', 'Authenticated via oauth', '', null],
    ['未知の方式', 'Logged in using Foo', '', null],
    ['別語に埋め込まれた chatgpt', 'Logged in using ChatGPTX', '', null],
    // R2-3 の再現ケース: 肯定行があっても、出力全体が許可リストに一致しなければ null
    ['R2-3 再現1: stderr に auth_method=unknown', 'Logged in using ChatGPT', 'auth_method=unknown', null],
    ['R2-3 再現2: 肯定行に (revoked)', 'Logged in using ChatGPT (revoked)', '', null],
    ['R2-3 再現3: stderr に別方式（SSO）', 'Logged in using ChatGPT', 'Logged in using SSO', null],
    ['後置: ピリオド', 'Logged in using ChatGPT.', '', null],
    ['後置: メール・トークン様', `Logged in using ChatGPT as ${EMAIL} (${TOKEN})`, '', null],
    ['後置: 別語', 'Logged in using ChatGPT Enterprise', '', null],
    ['前置: 未知の語', 'OK: Logged in using ChatGPT', '', null],
    ['前置: 別行の警告', 'warning: token refresh pending\nLogged in using ChatGPT', '', null],
    ['後置行: 別行の付記', 'Logged in using ChatGPT\nplan: unknown', '', null],
    // AO-017: 実機（2026-12-18 計測）は成功行を stderr へ 1 行だけ出し、stdout は空。どちらか一方だけなら受け付ける
    ['AO-017 実機形式: stdout 空 + stderr に成功行（末尾改行つき）', '', 'Logged in using ChatGPT\n', 'chatgpt'],
    ['AO-017: stderr の改行コード・空白・大文字小文字・空行', '  \n', '\r\n  LOGGED IN USING chatgpt  \r\n\r\n', 'chatgpt'],
    ['AO-017: stderr の成功行 + stdout が空白だけ', ' \r\n\n', 'Logged in using ChatGPT', 'chatgpt'],
    ['AO-017: stderr の成功行に付記（ピリオド）', '', 'Logged in using ChatGPT.', null],
    ['AO-017: stderr の成功行に付記（失効）', '', 'Logged in using ChatGPT (expired)', null],
    ['AO-017: stderr の成功行に付記（メール・トークン様）', '', `Logged in using ChatGPT as ${EMAIL} (${TOKEN})`, null],
    ['AO-017: stderr の成功行が 2 行', '', 'Logged in using ChatGPT\nLogged in using ChatGPT', null],
    ['AO-017: stderr の成功行 + 別行の警告', '', 'warning: deprecated\nLogged in using ChatGPT', null],
    ['AO-017: stderr の成功行 + stdout に別の行', 'auth_method=unknown', 'Logged in using ChatGPT', null],
    ['AO-017: stderr の成功行 + stdout に別方式（SSO）', 'Logged in using SSO', 'Logged in using ChatGPT', null],
    ['AO-017: stderr の成功行 + stdout に API キー', 'Logged in using an API key', 'Logged in using ChatGPT', null],
    ['AO-017: stderr だけの否定', '', 'Not logged in using ChatGPT', null],
    ['AO-017: stderr だけの未知の形式', '', 'Authenticated via oauth', null],
    ['AO-017: stderr だけの別語に埋め込まれた chatgpt', '', 'Logged in using ChatGPTX', null],
    ['stdout と stderr に同じ肯定行（stderr が非空）', 'Logged in using ChatGPT', 'Logged in using ChatGPT', null],
    ['肯定行の重複（出力が複数行）', 'Logged in using ChatGPT\nLogged in using ChatGPT', '', null],
    ['stderr に警告だけ', 'Logged in using ChatGPT', 'warning: deprecated', null],
  ];
  for (const [label, stdout, stderr, expected] of table) {
    it(`parseCodexAuthMethod: ${label}`, () => {
      assert.equal(parseCodexAuthMethod(stdout, stderr), expected);
    });
  }

  it('再現ケース（stdout が否定・stderr が api_key）は chatgpt と判定されず、codex のルートが作られない', async () => {
    const { ctx, c } = makeContext(providerHandler({ codexLogin: 'Not logged in using ChatGPT', codexLoginStderr: 'auth_method=api_key' }));
    submit(ctx, c);
    const ids = routeIds((await ctx.catalogProvider.getCatalog()).routes);
    assert.ok(ids.length > 0 && ids.every((id) => id.startsWith('provider-a::')), ids.join(','));
    assert.equal(ctx.quotaSources.length, 2);
    // 使用量の取得自体は成功しても、課金は subscription-verified にならない
    const diag = await ctx.diagnose();
    assert.notEqual(diag.billingEvidence.find((e) => e.routeId === 'provider-b')?.billing.class, 'subscription-verified');
  });

  it('AO-017: 実機形式（stdout 空・stderr に成功行 1 行）なら codex のルートが作られ、課金が subscription-verified になる', async () => {
    const { ctx, c } = makeContext(providerHandler({ codexLogin: '', codexLoginStderr: 'Logged in using ChatGPT\n' }));
    submit(ctx, c);
    const ids = routeIds((await ctx.catalogProvider.getCatalog()).routes);
    assert.ok(ids.some((id) => id.startsWith('provider-b::')), ids.join(','));
    const diag = await ctx.diagnose();
    assert.equal(diag.billingEvidence.find((e) => e.routeId === 'provider-b')?.billing.class, 'subscription-verified');
  });
});

describe('R2-2: 永続化境界の手前で、外部由来になり得る窓 ID・プラン識別子を不可逆ハッシュへ写す（多層防御）', () => {
  const EXTERNAL = 'externalWindowMarker74';
  const window = (windowId: string): PoolSnapshot['windows'][number] => ({
    poolId: 'pool-a',
    windowId,
    kind: 'weekly',
    scope: 'model',
    remainingPercent: 50,
    resetsAt: '2026-12-19T00:00:00.000Z',
    observedAt: T0.toISOString(),
    source: 'synthetic',
    confidence: 'verified',
    required: false,
    planEpoch: 0,
  });
  const snapshot = (windowIds: string[], identity: string | null = null): PoolSnapshot => ({
    snapshotId: 'snap-1',
    poolId: 'pool-a',
    planEpoch: 0,
    observedPlanIdentity: identity,
    observedAt: T0.toISOString(),
    source: 'synthetic',
    completeness: 'full',
    schemaStatus: 'ok',
    windows: windowIds.map(window),
    errors: [],
  });
  const config: ModelsConfig = {
    pools: [{ id: 'pool-a', requiredWindowIds: ['session', 'custom_required'] }],
    bindings: [],
    scopeAliases: [{ providerInstanceId: 'provider-a', scopeDisplayName: ' Alias Name ', modelIds: ['model-a'] }],
    routes: { defaults: { allowedInvocations: ['interactive'] } },
    profiles: [],
    estimatePriors: { byImplementationLoad: {} },
    preferences: { prefer: [] },
  };

  it('設定（必須窓・スコープ別名）とアダプター固定の窓 ID、既に不可逆な形式の ID はそのまま通す', () => {
    const ids = ['session', 'weekly_all', 'primary', 'secondary', 'five_hour', 'weekly', 'custom_required', 'weekly_scoped:alias name', 'win_0123456789abcdef0123456789abcdef', 'weekly_scoped:h0123456789abcdef'];
    const [out] = sanitizeSnapshots([snapshot(ids)], allowedWindowIds(config));
    assert.deepEqual(out?.windows.map((w) => w.windowId), ids);
  });

  it('それ以外（外部由来の可能性がある値）は決定的な win_<32 hex> へ写し、元の値を含めない。プラン識別子もハッシュにする', () => {
    const allowed = allowedWindowIds(config);
    const [a] = sanitizeSnapshots([snapshot([EXTERNAL, `${EXTERNAL}:primary`], 'plan-x')], allowed);
    const [b] = sanitizeSnapshots([snapshot([EXTERNAL])], allowed);
    const ids = a?.windows.map((w) => w.windowId) ?? [];
    assert.ok(ids.every((id) => /^win_[0-9a-f]{32}$/.test(id)), ids.join(','));
    assert.notEqual(ids[0], ids[1]);
    assert.equal(ids[0], b?.windows[0]?.windowId, '同じ入力は同じ窓 ID（追跡は安定）');
    assert.ok(!JSON.stringify(a).includes(EXTERNAL));
    assert.equal(a?.observedPlanIdentity, hashPlanIdentity('plan-x'));
    // 入力は変更しない
    const input = snapshot([EXTERNAL]);
    sanitizeSnapshots([input], allowed);
    assert.equal(input.windows[0]?.windowId, EXTERNAL);
  });
});

describe('R1-4: スナップショットの driverKind はアダプター種別と一致しなければならない', () => {
  function withDriver(providerInstanceId: string, driverKind: string): Record<string, unknown> {
    const raw = rawCapabilities();
    for (const p of raw.providers as Array<{ providerInstanceId: string; driverKind: string }>) if (p.providerInstanceId === providerInstanceId) p.driverKind = driverKind;
    return raw;
  }

  it('計画時: 不一致（別アダプター種別）・未知の driverKind のプロバイダーはルートが作られない', async () => {
    for (const driverKind of ['claudeAgent', 'driver-unknown']) {
      const { ctx, c } = makeContext(providerHandler());
      submit(ctx, c, withDriver('provider-b', driverKind));
      const ids = routeIds((await ctx.catalogProvider.getCatalog()).routes);
      assert.ok(ids.length > 0 && ids.every((id) => id.startsWith('provider-a::')), `${driverKind}: ${ids.join(',')}`);
    }
    // 一致していれば provider-b のルートが現れる（対照）
    const ok = makeContext(providerHandler());
    submit(ok.ctx, ok.c);
    assert.ok(routeIds((await ok.ctx.catalogProvider.getCatalog()).routes).some((id) => id.startsWith('provider-b::')));
  });

  it('起動時: 計画後のスナップショットで driverKind が食い違ったら起動前確定拒否（外部プロセスを起動しない）', async () => {
    const { ctx, calls, c } = makeContext(providerHandler());
    submit(ctx, c);
    await ctx.catalogProvider.getCatalog();
    c.advance(1);
    submit(ctx, c, withDriver('provider-b', 'claudeAgent'));
    const before = calls.length;
    const error = await launchError(ctx, launchRequest('provider-b', 'model-b', 'low'));
    assert.ok(error instanceof T3AdapterRejectedError);
    assert.equal(error.reason, 'driver-kind-mismatch');
    assert.equal(isPreLaunchRejection(error), true);
    assert.equal(calls.slice(before).filter((x) => x.command.endsWith('/t3')).length, 0);
  });
});

describe('R1-2: await の後でスナップショットを読み直す（競合）', () => {
  it('プローブ待ちの間に鮮度切れになったスナップショットでルートを導出しない（299 秒 → 301 秒）', async () => {
    const { ctx, c, gate } = makeGatedContext(providerHandler());
    submit(ctx, c);
    c.advance(MAX_AGE - 1);
    gate.hold();
    const pending = ctx.catalogProvider.getCatalog();
    c.advance(2); // await 中に 301 秒目へ（鮮度切れ）
    gate.release();
    const catalog = await pending;
    assert.equal(catalog.catalogVersion, 'offline');
    assert.ok(catalog.routes.every((r) => !r.availability.inLiveCatalog));
  });

  it('プローブ待ちの間にプロバイダーを無効化する新しいスナップショットが入ったら、古い有効な定義でルートを作らない', async () => {
    const { ctx, c, gate } = makeGatedContext(providerHandler());
    submit(ctx, c);
    gate.hold();
    const pending = ctx.catalogProvider.getCatalog();
    c.advance(1);
    const disabled = rawCapabilities();
    for (const p of disabled.providers as Array<{ providerInstanceId: string; canRunChildTask: boolean; constraints: string[] }>) {
      if (p.providerInstanceId === 'provider-a') Object.assign(p, { canRunChildTask: false, constraints: ['Provider instance is disabled.'] });
    }
    submit(ctx, c, disabled);
    gate.release();
    const ids = routeIds((await pending).routes);
    assert.ok(ids.length > 0 && ids.every((id) => id.startsWith('provider-b::')), ids.join(','));
  });

  it('起動直前: プローブ待ちの間に鮮度切れ・差し替えで経路が消えたら起動前確定拒否する', async () => {
    // 鮮度切れ
    const stale = makeGatedContext(providerHandler());
    submit(stale.ctx, stale.c);
    stale.c.advance(MAX_AGE - 1);
    stale.gate.hold();
    const pendingStale = launchError(stale.ctx, launchRequest('provider-a', 'model-a', 'low'));
    stale.c.advance(2);
    stale.gate.release();
    const staleError = await pendingStale;
    assert.ok(staleError instanceof T3AdapterRejectedError);
    assert.deepEqual([staleError.reason, isPreLaunchRejection(staleError)], ['catalog-missing', true]);
    assert.equal(stale.gate.calls.filter((x) => x.command.endsWith('/t3')).length, 0);

    // 差し替え（推論強度の値が消える）
    const replaced = makeGatedContext(providerHandler());
    submit(replaced.ctx, replaced.c);
    replaced.gate.hold();
    const pendingReplaced = launchError(replaced.ctx, launchRequest('provider-a', 'model-a', 'high'));
    replaced.c.advance(1);
    const narrowed = rawCapabilities();
    (narrowed.providers as Array<{ models: Array<{ options: unknown }> }>)[0]!.models[0]!.options = [{ id: 'effort', values: ['low'] }];
    submit(replaced.ctx, replaced.c, narrowed);
    replaced.gate.release();
    const replacedError = await pendingReplaced;
    assert.ok(replacedError instanceof T3AdapterRejectedError);
    assert.deepEqual([replacedError.reason, isPreLaunchRejection(replacedError)], ['route-not-in-snapshot', true]);
    assert.equal(replaced.gate.calls.filter((x) => x.command.endsWith('/t3')).length, 0);
  });
});

describe('R1-1: 起動直前は使用量の観測を検証する（課金だけで通さない）', () => {
  it('課金は確認できるが使用量の窓が解析できない（無効）なら起動前確定拒否する', async () => {
    const { ctx, c } = makeContext(providerHandler({ claudeUsageBroken: true }));
    submit(ctx, c);
    const error = await launchError(ctx, launchRequest('provider-a', 'model-a', 'low'));
    assert.ok(error instanceof T3AdapterRejectedError);
    assert.deepEqual([error.reason, isPreLaunchRejection(error)], ['quota-unverified', true]);
  });

  it('launchQuotaSources: ルートのプールを担うソースだけを返す（プール不明は空）', () => {
    const { ctx } = makeContext(providerHandler());
    const ids = (providerInstanceId: string): Array<string | undefined> => ctx.launchQuotaSources({ providerInstanceId, modelId: 'm', reasoningEffort: 'low' }).map((s) => s.instanceKey);
    assert.deepEqual(ids('provider-a'), ['pool-a']);
    assert.deepEqual(ids('provider-b'), ['pool-b']);
    assert.deepEqual(ids('provider-unbound'), []);
  });
});

describe('R2-1: 観測の世代・最小間隔・失敗バックオフは LiveProviderMonitor が一元管理する', () => {
  const MIN = policy.quota.minRefetchIntervalSeconds;
  const claudeSource = (ctx: LiveContext): ObservingQuotaSource => {
    const found = ctx.quotaSources.find((s) => s.instanceKey === 'pool-a');
    assert.ok(found && (found as { selfThrottled?: unknown }).selfThrottled === true, 'ライブの QuotaSource は ObservingQuotaSource');
    return found as unknown as ObservingQuotaSource;
  };
  const usageRuns = (calls: Call[]): number => calls.filter((x) => x.command.endsWith('/claude') && x.args.includes('/usage')).length;

  it('キャッシュを返しても世代は増えない。最小間隔（ポリシー値）を過ぎて初めて再実行し、世代が増える', async () => {
    const { ctx, calls, c } = makeContext(providerHandler());
    const src = claudeSource(ctx);
    const first = await src.observe();
    c.advance(MIN - 1);
    const cached = await src.observe();
    assert.equal(cached.generation, first.generation, 'キャッシュ再利用では世代が進まない');
    assert.equal(cached.snapshots[0]?.observedAt, first.snapshots[0]?.observedAt, '実際の観測時刻のまま（取得時刻を更新しない）');
    assert.equal(usageRuns(calls), 1);
    c.advance(1);
    const next = await src.observe();
    assert.equal(next.generation, first.generation + 1);
    assert.equal(next.snapshots[0]?.observedAt, c.now().toISOString());
    assert.equal(usageRuns(calls), 2);
    // fetchSnapshots は observe と同じ正本を返す（別の時計を持たない）
    assert.equal((await src.fetchSnapshots())[0]?.observedAt, next.snapshots[0]?.observedAt);
    assert.equal(usageRuns(calls), 2);
  });

  it('失敗の直後はバックオフ内で再実行せず失敗を返し続ける（以前の良い観測へ戻らない）。バックオフ後に回復する', async () => {
    const b: ProviderBehavior = {};
    const { ctx, calls, c } = makeContext(providerHandler(b));
    const src = claudeSource(ctx);
    /** 取得失敗（例外・スナップショットなし・不正なスナップショット）か。 */
    const failed = async (): Promise<boolean> => {
      try {
        const o = await src.observe();
        return o.snapshots.length === 0 || o.snapshots.some((snap) => snap.schemaStatus === 'invalid');
      } catch {
        return true;
      }
    };
    assert.equal(await failed(), false);
    c.advance(MIN);
    b.claudeUsageBroken = true;
    assert.equal(await failed(), true);
    const failedRuns = usageRuns(calls);
    b.claudeUsageBroken = false;
    const backoff = policy.quota.refetchFailureBackoffSeconds[0] ?? MIN;
    assert.ok(backoff >= MIN, '前提: 1 回目のバックオフは最小間隔以上');
    c.advance(backoff - 1);
    assert.equal(await failed(), true, 'バックオフ中は失敗した観測を返し続ける（以前の良い観測へ戻らない）');
    assert.equal(usageRuns(calls), failedRuns, 'バックオフ中は再実行しない');
    c.advance(1);
    assert.equal(await failed(), false, 'バックオフ後に回復する');
    assert.equal(usageRuns(calls), failedRuns + 1);
  });

  it('起動直前: サービスが評価した世代より新しい観測があれば quota-observation-changed で起動前確定拒否する（記録した世代が基準）', async () => {
    const { ctx, calls, c } = makeContext(providerHandler());
    submit(ctx, c);
    const src = claudeSource(ctx);
    const first = await src.observe(); // 世代 1（サービスが予約を評価した観測）
    const issued = mintToken(ctx, 'attempt-1');
    src.bindLaunchObservation?.('attempt-1', first.generation, issued);
    c.advance(MIN + 1);
    submit(ctx, c);
    await ctx.catalogProvider.getCatalog(); // 世代 2（サービスの評価より新しい観測）
    const before = calls.filter((x) => x.command.endsWith('/t3')).length;
    const error = await launchError(ctx, launchRequest('provider-a', 'model-a', 'low'), { evaluate: false });
    assert.ok(error instanceof T3AdapterRejectedError);
    assert.deepEqual([error.reason, isPreLaunchRejection(error)], ['quota-observation-changed', true]);
    assert.equal(calls.filter((x) => x.command.endsWith('/t3')).length, before, '外部起動（t3）はしない');

    // サービスが世代 2 で予約を再評価して記録し直せば、同じ起動は観測ゲートを通る
    const second = await src.observe();
    src.bindLaunchObservation?.('attempt-1', second.generation, issued);
    const after = await launchError(ctx, launchRequest('provider-a', 'model-a', 'low'), { evaluate: false });
    assert.ok(!(after instanceof T3AdapterRejectedError && after.reason === 'quota-observation-changed'));
  });
});

// ---------------------------------------------------------------------------
// R3-1: 凍結した起動コンテキストと、外部プロセス起動直前の同期確認
// ---------------------------------------------------------------------------

/** `t3 thread start` / `show` / `configure` の最小限のモック（起動が成功する経路用）。それ以外は内側のハンドラーへ渡す。 */
function withT3(inner: Handler): Handler {
  const threads = new Map<string, { title: string | null; provider: string; model: string; effort: string }>();
  let seq = 0;
  return (call) => {
    if (!call.command.endsWith('/t3')) return inner(call);
    const a = call.args;
    const flag = (name: string): string | undefined => {
      const i = a.indexOf(name);
      return i >= 0 ? a[i + 1] : undefined;
    };
    if (a[1] === 'start') {
      seq += 1;
      const threadId = `mcp:unit-${seq}`;
      const effort = a.flatMap((x, i) => (a[i - 1] === '--option' ? [x] : [])).find((o) => o.startsWith('effort='))?.slice('effort='.length) ?? 'low';
      threads.set(threadId, { title: flag('--title') ?? null, provider: flag('--provider') ?? '', model: flag('--model') ?? '', effort });
      return { stdout: JSON.stringify({ threadId, runId: `run-${seq}`, status: 'started', reply: null, error: null }) };
    }
    const t = threads.get(a.at(-1) ?? '');
    if (t === undefined) return { exitCode: 1, stderr: 'not found' };
    if (a[1] === 'show') {
      return { stdout: JSON.stringify({ thread: { threadId: a.at(-1), title: t.title, status: 'running', activeRunId: 'run', providerInstanceId: t.provider, model: t.model, runtimeMode: 'workspace-write', pendingRequestCount: 0 } }) };
    }
    if (a[1] === 'configure') return { stdout: JSON.stringify({ instanceId: t.provider, model: t.model, options: [{ id: 'effort', value: t.effort }] }) };
    return { exitCode: 1, stderr: 'unsupported' };
  };
}

describe('R3-1: 最終検証の後は凍結した値だけを読み、起動の直前に同期で再確認する（プローブ・再取得をしない）', () => {
  const MIN = policy.quota.minRefetchIntervalSeconds;
  const isT3Start = (x: Call): boolean => x.command.endsWith('/t3') && x.args[1] === 'start';
  const claudeSource = (ctx: LiveContext): ObservingQuotaSource => {
    const found = ctx.quotaSources.find((src) => src.instanceKey === 'pool-a');
    assert.ok(found && (found as { selfThrottled?: unknown }).selfThrottled === true);
    return found as unknown as ObservingQuotaSource;
  };

  /** 起動区間（`t3` の最初の解決 = 最終検証の後）の開始を通知する解決器と、その間に呼ばれたプロバイダー CLI の記録。 */
  function sectionHarness(onEnter: () => void = () => {}): { resolver: BinaryResolver; handler: Handler; probesInSection: Call[] } {
    let inSection = false;
    const probesInSection: Call[] = [];
    const base = withT3(providerHandler());
    return {
      probesInSection,
      resolver: {
        resolve: (name) => {
          if (name === 't3' && !inSection) {
            inSection = true;
            onEnter();
          }
          return resolver.resolve(name);
        },
      },
      handler: (call) => {
        if (inSection && !call.command.endsWith('/t3')) probesInSection.push(call);
        return base(call);
      },
    };
  }

  it('凍結後〜起動の間は ProcessRunner でプローブしない: 起動区間に使用量・課金のコマンドが 1 つも呼ばれず、起動できる（対照）', async () => {
    const h = sectionHarness();
    const { ctx, calls, c } = makeContext(h.handler, { resolver: h.resolver });
    submit(ctx, c);
    const launched = await launchEvaluated(ctx, launchRequest('provider-a', 'model-a', 'low'));
    assert.equal(launched.routeCheck, 'matched');
    assert.equal(calls.filter(isT3Start).length, 1);
    assert.deepEqual(h.probesInSection, []);
  });

  it('再現: 最終検証の後のバイナリ解決で時計が進み観測が最小間隔を超えたら、起動区間で再プローブせず t3 を起動する前に拒否する', async () => {
    const c = clock();
    const h = sectionHarness(() => c.advance(MIN + 1));
    const { ctx, calls } = makeContext(h.handler, { resolver: h.resolver, c });
    submit(ctx, c);
    const usageBefore = (): number => calls.filter((x) => x.args.includes('/usage')).length;
    const error = await launchError(ctx, launchRequest('provider-a', 'model-a', 'low'));
    assert.ok(error instanceof T3AdapterRejectedError);
    assert.deepEqual([error.reason, isPreLaunchRejection(error)], ['quota-observation-stale', true]);
    assert.equal(calls.filter(isT3Start).length, 0, 't3 は起動しない');
    assert.equal(usageBefore(), 1, '最終検証の 1 回だけ（起動区間で /usage を再実行しない）');
    assert.deepEqual(h.probesInSection, []);
  });

  it('最終検証の後にスナップショットが差し替わったら（世代が変わった）、起動の直前に事前拒否する', async () => {
    const c = clock();
    let ctxRef: LiveContext | null = null;
    const h = sectionHarness(() => {
      c.advance(1);
      submit(ctxRef as LiveContext, c); // 同期。内容が同じでも別の取得（世代）として差し替わる
    });
    const made = makeContext(h.handler, { resolver: h.resolver, c });
    ctxRef = made.ctx;
    submit(made.ctx, c);
    const error = await launchError(made.ctx, launchRequest('provider-a', 'model-a', 'low'));
    assert.ok(error instanceof T3AdapterRejectedError);
    assert.deepEqual([error.reason, isPreLaunchRejection(error)], ['catalog-changed', true]);
    assert.equal(made.calls.filter(isT3Start).length, 0);
    assert.deepEqual(h.probesInSection, []);
  });

  it('スナップショットの鮮度が起動の瞬間の now() で切れていたら事前拒否する（最終検証〜起動の間に 300 秒を超えた）', async () => {
    const c = clock();
    const h = sectionHarness(() => c.advance(MAX_AGE + 1));
    const { ctx, calls } = makeContext(h.handler, { resolver: h.resolver, c });
    submit(ctx, c);
    const error = await launchError(ctx, launchRequest('provider-a', 'model-a', 'low'));
    assert.ok(error instanceof T3AdapterRejectedError);
    assert.ok(['catalog-missing', 'quota-observation-stale', 'billing-evidence-stale'].includes(error.reason), error.reason);
    assert.equal(isPreLaunchRejection(error), true);
    assert.equal(calls.filter(isT3Start).length, 0);
  });

  it('最終検証の後・起動の直前に別の呼び出しが新しい観測を得たら（世代が変わった）、その観測で予約を評価していないので事前拒否する', async () => {
    const c = clock();
    let claudeResolvable = true;
    let src: ObservingQuotaSource | null = null;
    const base = sectionHarness(() => {
      // 並行する別の呼び出しが、最小間隔を過ぎた観測を（同期的に完結する失敗結果として）得る
      c.advance(MIN + 1);
      claudeResolvable = false;
      void (src as ObservingQuotaSource).observe().catch(() => undefined);
    });
    const racing: BinaryResolver = { resolve: (name) => (name === 'claude' && !claudeResolvable ? null : base.resolver.resolve(name)) };
    const { ctx, calls } = makeContext(base.handler, { resolver: racing, c });
    submit(ctx, c);
    src = claudeSource(ctx);
    const first = await src.observe();
    src.bindLaunchObservation?.('attempt-1', first.generation, mintToken(ctx, 'attempt-1')); // サービスが評価した世代
    const error = await launchError(ctx, launchRequest('provider-a', 'model-a', 'low'), { evaluate: false });
    assert.ok(error instanceof T3AdapterRejectedError);
    assert.deepEqual([error.reason, isPreLaunchRejection(error)], ['quota-observation-changed', true]);
    assert.equal(calls.filter(isT3Start).length, 0);
  });

  it('並行する起動: 起動 A が得た新しい観測は、その観測で予約を評価していない起動 B を隠さない（起動ごとの世代）', async () => {
    const { ctx, calls, c } = makeContext(withT3(providerHandler()));
    submit(ctx, c);
    const src = claudeSource(ctx);
    // 両方の起動（A / B）の予約が世代 1 の観測で評価された
    const first = await src.observe();
    const tokenA = mintToken(ctx, 'attempt-a');
    src.bindLaunchObservation?.('attempt-a', first.generation, tokenA);
    src.bindLaunchObservation?.('attempt-b', first.generation, mintToken(ctx, 'attempt-b'));
    // A（のサービス側の再評価）が新しい観測を得る。モニター全体の「消費側へ渡した世代」は 2 まで進む
    c.advance(MIN + 1);
    submit(ctx, c);
    const second = await src.observe();
    assert.equal(second.generation, first.generation + 1);
    src.bindLaunchObservation?.('attempt-a', second.generation, tokenA); // A は世代 2 で予約を再評価した
    const a = launchRequest('provider-a', 'model-a', 'low');
    const launchedA = await ctx.agentRunner.launch({ ...a, attemptId: 'attempt-a' });
    assert.equal(launchedA.routeCheck, 'matched', 'A は自分の評価した世代のまま起動できる');
    // B は世代 1 のまま。A の観測（世代 2）はモニター全体では配送済みだが、B の予約は評価していない
    const before = calls.filter(isT3Start).length;
    const error = await launchError(ctx, { ...a, attemptId: 'attempt-b', idempotencyKeyHash: 'idk_00000000000000000000000000000002' }, { evaluate: false });
    assert.ok(error instanceof T3AdapterRejectedError);
    assert.deepEqual([error.reason, isPreLaunchRejection(error)], ['quota-observation-changed', true]);
    assert.equal(calls.filter(isT3Start).length, before, 'B は t3 を起動しない');
  });

  it('起動ごとの記録は最終検証の基準になり（食い違えば拒否・プローブしない）、unbind で破棄される（破棄後は記録なしとして拒否）', async () => {
    const { ctx, calls, c } = makeContext(withT3(providerHandler()));
    submit(ctx, c);
    const src = claudeSource(ctx);
    const observed = await src.observe();
    const usageRuns = (): number => calls.filter((x) => x.args.includes('/usage')).length;
    assert.equal(usageRuns(), 1);
    const request = { ...launchRequest('provider-a', 'model-a', 'low'), attemptId: 'attempt-x' };
    const tokenX = mintToken(ctx, 'attempt-x');
    src.bindLaunchObservation?.('attempt-x', 99, tokenX); // 実在しない世代（サービスが評価した世代と現在の観測が食い違う状況）
    const rejected = await launchError(ctx, request, { evaluate: false });
    assert.ok(rejected instanceof T3AdapterRejectedError);
    assert.deepEqual([rejected.reason, isPreLaunchRejection(rejected)], ['quota-observation-changed', true]);
    assert.equal(calls.filter(isT3Start).length, 0);

    src.unbindLaunchObservation?.('attempt-x');
    const unbound = await launchError(ctx, request, { evaluate: false });
    assert.ok(unbound instanceof T3AdapterRejectedError);
    assert.deepEqual([unbound.reason, isPreLaunchRejection(unbound)], ['launch-not-evaluated', true], 'unbind 後は記録が残らない');

    src.bindLaunchObservation?.('attempt-x', observed.generation, tokenX); // サービスが評価した世代で記録し直せば起動できる
    const launched = await ctx.agentRunner.launch(request);
    assert.equal(launched.routeCheck, 'matched');
    assert.equal(usageRuns(), 1, '最終検証・起動区間でプローブしていない（最小間隔内のキャッシュを使う）');
  });

  it('R4-2 再現: サービスの評価（予約）を経ない直接の launch は、使用量が両窓 0% でも起動せず launch-not-evaluated で事前拒否する（プローブも t3 も 0 回）', async () => {
    const { ctx, calls, c } = makeContext(withT3(providerHandler({ claudeUsedPercent: { session: 100, weekly: 100 } })));
    submit(ctx, c);
    await ctx.catalogProvider.getCatalog(); // 計画時のカタログ取得（プローブはここで行われ得る）。以降の呼び出し数を数える
    const before = calls.length;
    const error = await launchError(ctx, launchRequest('provider-a', 'model-a', 'low'), { evaluate: false });
    assert.ok(error instanceof T3AdapterRejectedError);
    assert.deepEqual([error.reason, isPreLaunchRejection(error)], ['launch-not-evaluated', true]);
    assert.equal(calls.length, before, '起動の試行がプローブ・バイナリ起動（t3 を含む）を一切しない');
    assert.equal(calls.filter(isT3Start).length, 0);
  });

  it('R4-2: 記録が無い直接利用は、観測の新旧・プローブの状態によらず常に拒否する（初回でも・最小間隔を過ぎても）', async () => {
    const { ctx, calls, c } = makeContext(withT3(providerHandler()));
    submit(ctx, c);
    for (const advance of [0, MIN + 1]) {
      c.advance(advance);
      submit(ctx, c);
      const usageBefore = calls.filter((x) => x.args.includes('/usage')).length;
      const error = await launchError(ctx, launchRequest('provider-a', 'model-a', 'low'), { evaluate: false });
      assert.ok(error instanceof T3AdapterRejectedError);
      assert.deepEqual([error.reason, isPreLaunchRejection(error)], ['launch-not-evaluated', true]);
      assert.equal(calls.filter((x) => x.args.includes('/usage')).length, usageBefore, '/usage を実行しない');
    }
    assert.equal(calls.filter(isT3Start).length, 0);
  });

  it('R5-2 再現: 起動許可の無い手動の記録（launchQuotaSources の bind に許可を渡さない）は許可とみなさず、使用量が両窓 100% でも launch-not-evaluated で事前拒否する（プローブも t3 も 0 回）', async () => {
    const { ctx, calls, c } = makeContext(withT3(providerHandler({ claudeUsedPercent: { session: 100, weekly: 100 } })));
    submit(ctx, c);
    const request = launchRequest('provider-a', 'model-a', 'low');
    await evaluateLikeService(ctx, request, undefined); // 世代だけを記録し、サービスが発行する起動許可は渡さない
    const before = calls.length;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const error = await launchError(ctx, request, { evaluate: false });
      assert.ok(error instanceof T3AdapterRejectedError);
      assert.deepEqual([error.reason, isPreLaunchRejection(error)], ['launch-not-evaluated', true]);
    }
    assert.equal(calls.length, before, '拒否はプローブ・バイナリ起動（t3 を含む）を一切しない');
    assert.equal(calls.filter(isT3Start).length, 0);
  });

  it('R5-2 再現: 起動トークンは一度きり。同じ記録・許可で 2 回目の launch は launch-not-evaluated で事前拒否し、t3 thread start は 1 回だけ', async () => {
    const { ctx, calls, c } = makeContext(withT3(providerHandler({ claudeUsedPercent: { session: 100, weekly: 100 } })));
    submit(ctx, c);
    const request = launchRequest('provider-a', 'model-a', 'low');
    await evaluateLikeService(ctx, request, ALLOW);
    assert.equal((await ctx.agentRunner.launch(request)).routeCheck, 'matched');
    assert.equal(calls.filter(isT3Start).length, 1);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const error = await launchError(ctx, request, { evaluate: false });
      assert.ok(error instanceof T3AdapterRejectedError);
      assert.deepEqual([error.reason, isPreLaunchRejection(error)], ['launch-not-evaluated', true]);
    }
    assert.equal(calls.filter(isT3Start).length, 1, '消費済みのトークンでは起動しない');
    // サービスが評価し直して新しいトークンを発行すれば、改めて起動できる
    await evaluateLikeService(ctx, request, ALLOW);
    assert.equal((await ctx.agentRunner.launch(request)).routeCheck, 'matched');
    assert.equal(calls.filter(isT3Start).length, 2);
  });

  it('R5-2: 同じトークンでの並行する 2 回の launch は、外部プロセス起動直前の同期ガードで原子的に消費され、ちょうど 1 回だけ起動する', async () => {
    const { ctx, calls, c } = makeContext(withT3(providerHandler()));
    submit(ctx, c);
    const request = launchRequest('provider-a', 'model-a', 'low');
    await evaluateLikeService(ctx, request, ALLOW);
    const settled = await Promise.allSettled([ctx.agentRunner.launch(request), ctx.agentRunner.launch(request)]);
    const rejected = settled.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    assert.equal(settled.filter((r) => r.status === 'fulfilled').length, 1);
    assert.equal(rejected.length, 1);
    const error: unknown = rejected[0]?.reason;
    assert.ok(error instanceof T3AdapterRejectedError);
    assert.deepEqual([error.reason, isPreLaunchRejection(error)], ['launch-not-evaluated', true]);
    assert.equal(calls.filter(isT3Start).length, 1);
  });

  describe('R6-3: 起動トークンは偽造できず、起動（attemptId・ルート）に束縛され、一度きり', () => {
    const exhausted = { claudeUsedPercent: { session: 100, weekly: 100 } } as const;

    /** 指定のトークン（なんであれ）を `bindLaunchObservation` へ渡して起動を試み、`launch-not-evaluated` の事前拒否・t3 起動 0 回を確かめる。 */
    async function assertRejectedNotEvaluated(bindWith: (ctx: LiveContext, src: ObservingQuotaSource, generation: number) => void, options: { spawnsBefore?: number } = {}): Promise<void> {
      const { ctx, calls, c } = makeContext(withT3(providerHandler(exhausted)));
      submit(ctx, c);
      const src = claudeSource(ctx);
      const observed = await src.observe();
      bindWith(ctx, src, observed.generation);
      const before = calls.length;
      const error = await launchError(ctx, launchRequest('provider-a', 'model-a', 'low'), { evaluate: false });
      assert.ok(error instanceof T3AdapterRejectedError);
      assert.deepEqual([error.reason, isPreLaunchRejection(error)], ['launch-not-evaluated', true]);
      assert.equal(calls.length, before, '拒否はプローブ・バイナリ起動（t3 を含む）を一切しない');
      assert.equal(calls.filter(isT3Start).length, options.spawnsBefore ?? 0);
    }

    it('R6-3 再現: 呼出し元が作った関数 `() => null` は起動トークンではない。使用量 100% でも launch-not-evaluated で事前拒否し、t3 は 0 回', async () => {
      await assertRejectedNotEvaluated((_ctx, src, generation) => {
        const forged = (() => null) as unknown as LaunchToken;
        src.bindLaunchObservation?.('attempt-1', generation, forged);
      });
    });

    it('構造だけが同じ偽のトークンオブジェクト・null・文字列・別の発行元（別の対）のトークンも、記録されず事前拒否される', async () => {
      const foreign = createLaunchTokenIssuer();
      for (const forged of [
        { kind: 'launch-token' },
        Object.freeze({ kind: 'launch-token', binding: { attemptId: 'attempt-1', reservationId: 'r', routeId: canonicalRouteId(DEFAULT_ROUTE) }, permission: ALLOW }),
        null,
        'launch-token',
        foreign.minter.mint({ attemptId: 'attempt-1', reservationId: 'r', routeId: canonicalRouteId(DEFAULT_ROUTE) }, ALLOW),
      ]) {
        await assertRejectedNotEvaluated((_ctx, src, generation) => src.bindLaunchObservation?.('attempt-1', generation, forged as unknown as LaunchToken));
      }
    });

    it('R6-3 再現: 正規の起動のあとで、同じ attemptId に呼出し元の関数（同じ関数でも新しい関数でも）を再記録しても 2 回目は起動しない（t3 は 1 回だけ）', async () => {
      const { ctx, calls, c } = makeContext(withT3(providerHandler(exhausted)));
      submit(ctx, c);
      const src = claudeSource(ctx);
      const request = launchRequest('provider-a', 'model-a', 'low');
      const caller: LaunchPermission = () => null;
      const observed = await src.observe();
      src.bindLaunchObservation?.('attempt-1', observed.generation, mintToken(ctx, 'attempt-1'));
      assert.equal((await ctx.agentRunner.launch(request)).routeCheck, 'matched');
      assert.equal(calls.filter(isT3Start).length, 1);
      for (const forged of [caller, caller, (): null => null]) {
        src.bindLaunchObservation?.('attempt-1', observed.generation, forged as unknown as LaunchToken);
        const error = await launchError(ctx, request, { evaluate: false });
        assert.ok(error instanceof T3AdapterRejectedError);
        assert.deepEqual([error.reason, isPreLaunchRejection(error)], ['launch-not-evaluated', true]);
      }
      assert.equal(calls.filter(isT3Start).length, 1, '消費済みの起動を、呼出し元の関数で再び起動させない');
    });

    it('消費済みの（正規の）トークンを同じ attemptId へ再記録しても受け付けない（一度きり）', async () => {
      const { ctx, calls, c } = makeContext(withT3(providerHandler(exhausted)));
      submit(ctx, c);
      const src = claudeSource(ctx);
      const request = launchRequest('provider-a', 'model-a', 'low');
      const observed = await src.observe();
      const token = mintToken(ctx, 'attempt-1');
      src.bindLaunchObservation?.('attempt-1', observed.generation, token);
      assert.equal((await ctx.agentRunner.launch(request)).routeCheck, 'matched');
      src.bindLaunchObservation?.('attempt-1', observed.generation, token);
      const error = await launchError(ctx, request, { evaluate: false });
      assert.ok(error instanceof T3AdapterRejectedError);
      assert.deepEqual([error.reason, isPreLaunchRejection(error)], ['launch-not-evaluated', true]);
      assert.equal(calls.filter(isT3Start).length, 1);
    });

    it('別の起動（attemptId）に束縛されたトークンは、この attemptId へ記録できない', async () => {
      await assertRejectedNotEvaluated((ctx, src, generation) => src.bindLaunchObservation?.('attempt-1', generation, mintToken(ctx, 'attempt-other')));
    });

    it('別のルートに束縛されたトークンでは、そのルートの起動をしない（束縛のルートと実際に起動するルートが違えば launch-not-evaluated）', async () => {
      await assertRejectedNotEvaluated((ctx, src, generation) =>
        src.bindLaunchObservation?.('attempt-1', generation, mintToken(ctx, 'attempt-1', ALLOW, { providerInstanceId: 'provider-a', modelId: 'model-plain', reasoningEffort: 'low' })),
      );
    });

    it('すでに記録のある attemptId を別の（正規の）トークンで上書きしようとすると、記録ごと破棄して事前拒否する（トークンの差し替えで起動させない）', async () => {
      await assertRejectedNotEvaluated((ctx, src, generation) => {
        src.bindLaunchObservation?.('attempt-1', generation, mintToken(ctx, 'attempt-1'));
        src.bindLaunchObservation?.('attempt-1', generation, mintToken(ctx, 'attempt-1'));
      });
    });

    it('発行元（minter）を渡さない既定の構成では（検証器が何も認めない）どの起動も launch-not-evaluated で事前拒否する', async () => {
      const c = clock();
      const { runner, calls } = mockRunner(withT3(providerHandler()));
      const ctx = createLiveContext({ repoRoot, policy, models: MODELS, offlineCatalog, runner, resolver, env: {}, now: c.now, providerKinds: KINDS });
      submit(ctx, c);
      const src = claudeSource(ctx);
      const observed = await src.observe();
      const other = createLaunchTokenIssuer();
      src.bindLaunchObservation?.('attempt-1', observed.generation, other.minter.mint({ attemptId: 'attempt-1', reservationId: 'r', routeId: canonicalRouteId(DEFAULT_ROUTE) }, ALLOW));
      const error = await launchError(ctx, launchRequest('provider-a', 'model-a', 'low'), { evaluate: false });
      assert.ok(error instanceof T3AdapterRejectedError);
      assert.equal(error.reason, 'launch-not-evaluated');
      assert.equal(calls.filter(isT3Start).length, 0);
    });

    it('公開 API（LiveContext・観測ソース）から許可を発行する手段は取り出せない', () => {
      const { ctx } = makeContext(providerHandler());
      const surface = (o: object): string[] => [...Object.keys(o), ...Object.getOwnPropertyNames(Object.getPrototypeOf(o) as object)];
      for (const o of [ctx, ...ctx.quotaSources]) {
        assert.ok(!surface(o).some((k) => /mint|issue|minter|issuer/i.test(k)), `${surface(o).join(',')}`);
      }
    });
  });

  it('R4-1: サービスが渡した起動許可が撤回されていれば、最終検証・外部プロセス起動の直前の双方で事前拒否する（t3 は起動しない）', async () => {
    // 凍結時点（最終検証）で撤回済み
    const early = makeContext(withT3(providerHandler()));
    submit(early.ctx, early.c);
    const earlySrc = claudeSource(early.ctx);
    const e1 = await earlySrc.observe();
    earlySrc.bindLaunchObservation?.('attempt-1', e1.generation, mintToken(early.ctx, 'attempt-1', () => 'run-cancelled'));
    const earlyError = await launchError(early.ctx, launchRequest('provider-a', 'model-a', 'low'), { evaluate: false });
    assert.ok(earlyError instanceof T3AdapterRejectedError);
    assert.deepEqual([earlyError.reason, isPreLaunchRejection(earlyError)], ['launch-revoked', true]);
    assert.equal(early.calls.filter(isT3Start).length, 0);

    // 凍結後・外部プロセス起動の直前（バイナリ解決の中）に撤回される
    let revoke = false;
    const h = sectionHarness(() => {
      revoke = true;
    });
    const late = makeContext(h.handler, { resolver: h.resolver });
    submit(late.ctx, late.c);
    const lateSrc = claudeSource(late.ctx);
    const l1 = await lateSrc.observe();
    lateSrc.bindLaunchObservation?.('attempt-1', l1.generation, mintToken(late.ctx, 'attempt-1', () => (revoke ? 'run-cancelled' : null)));
    const lateError = await launchError(late.ctx, launchRequest('provider-a', 'model-a', 'low'), { evaluate: false });
    assert.ok(lateError instanceof T3AdapterRejectedError);
    assert.deepEqual([lateError.reason, isPreLaunchRejection(lateError)], ['launch-revoked', true]);
    assert.equal(late.calls.filter(isT3Start).length, 0, '撤回は外部プロセス起動の直前の同期ガードで効く');

    // 許可が出ている間は起動できる（対照）。許可の確認が例外を投げたら撤回扱い（fail-closed）
    const ok = makeContext(withT3(providerHandler()));
    submit(ok.ctx, ok.c);
    const okSrc = claudeSource(ok.ctx);
    const o1 = await okSrc.observe();
    okSrc.bindLaunchObservation?.('attempt-1', o1.generation, mintToken(ok.ctx, 'attempt-1'));
    assert.equal((await ok.ctx.agentRunner.launch(launchRequest('provider-a', 'model-a', 'low'))).routeCheck, 'matched');
    okSrc.bindLaunchObservation?.(
      'attempt-2',
      o1.generation,
      mintToken(ok.ctx, 'attempt-2', () => {
        throw new Error('guard failed');
      }),
    );
    const thrown = await launchError(ok.ctx, { ...launchRequest('provider-a', 'model-a', 'low'), attemptId: 'attempt-2' }, { evaluate: false });
    assert.ok(thrown instanceof T3AdapterRejectedError);
    assert.deepEqual([thrown.reason, isPreLaunchRejection(thrown)], ['launch-revoked', true]);
  });
});

describe('R1-5: --catalog ファイルの取得時刻は更新時刻で下限される', () => {
  function file(label: string, body: unknown, mtime: Date): string {
    const path = join(tempRoot, `${label}.json`);
    writeFileSync(path, JSON.stringify(body));
    utimesSync(path, mtime, mtime);
    return path;
  }
  const old = new Date(T0.getTime() - (MAX_AGE + 5) * 1000);
  const load = (path: string) => makeContext(providerHandler()).ctx.loadCatalogFile(path);

  it('capturedAt を省略した包み形式でも更新時刻を使う（古いファイルは snapshot-stale）', () => {
    assert.deepEqual(load(file('wrapped-old', { capabilities: rawCapabilities() }, old)), { ok: false, reason: 'snapshot-stale' });
    assert.deepEqual(load(file('wrapped-fresh', { capabilities: rawCapabilities() }, T0)), { ok: true, capturedAt: T0.toISOString(), providerCount: 3 });
  });

  it('capturedAt と更新時刻の両方があれば古い方を取得時刻にする', () => {
    const recentMtime = new Date(T0.getTime() - 10_000);
    const newerDeclared = file('declared-newer', { capabilities: rawCapabilities(), capturedAt: T0.toISOString() }, recentMtime);
    assert.deepEqual(load(newerDeclared), { ok: true, capturedAt: recentMtime.toISOString(), providerCount: 3 });
    const olderDeclared = file('declared-older', { capabilities: rawCapabilities(), capturedAt: new Date(T0.getTime() - 20_000).toISOString() }, T0);
    assert.deepEqual(load(olderDeclared), { ok: true, capturedAt: new Date(T0.getTime() - 20_000).toISOString(), providerCount: 3 });
    // 新しい capturedAt を宣言しても更新時刻が古ければ鮮度切れ
    assert.deepEqual(load(file('declared-fresh-mtime-old', { capabilities: rawCapabilities(), capturedAt: T0.toISOString() }, old)), { ok: false, reason: 'snapshot-stale' });
  });

  it('未来の更新時刻・未来の capturedAt は拒否する（生出力・包み形式とも）', () => {
    const future = new Date(T0.getTime() + 60_000);
    assert.deepEqual(load(file('raw-future', rawCapabilities(), future)), { ok: false, reason: 'captured-at-in-future' });
    assert.deepEqual(load(file('wrapped-future', { capabilities: rawCapabilities() }, future)), { ok: false, reason: 'captured-at-in-future' });
    assert.deepEqual(load(file('wrapped-future-with-declared', { capabilities: rawCapabilities(), capturedAt: T0.toISOString() }, future)), { ok: false, reason: 'captured-at-in-future' });
    assert.deepEqual(load(file('declared-future', { capabilities: rawCapabilities(), capturedAt: future.toISOString() }, T0)), { ok: false, reason: 'captured-at-in-future' });
    assert.deepEqual(load(file('declared-invalid', { capabilities: rawCapabilities(), capturedAt: 'not-a-date' }, T0)), { ok: false, reason: 'captured-at-invalid' });
    assert.deepEqual(load(file('declared-nonstring', { capabilities: rawCapabilities(), capturedAt: 123 }, T0)), { ok: false, reason: 'catalog-file-invalid' });
  });
});

describe('R1-6: プラン識別子（planType / subscriptionType）は不可逆ハッシュで保持する', () => {
  const PLAN_MARKER = 'fixturePrivateValue74';

  it('hashPlanIdentity: 決定的・値ごとに異なる・元の値を含まない', () => {
    assert.equal(hashPlanIdentity(PLAN_MARKER), hashPlanIdentity(PLAN_MARKER));
    assert.notEqual(hashPlanIdentity(PLAN_MARKER), hashPlanIdentity(`${PLAN_MARKER}x`));
    assert.match(hashPlanIdentity(PLAN_MARKER), /^plan_[0-9a-f]{32}$/);
    assert.ok(!hashPlanIdentity(PLAN_MARKER).includes(PLAN_MARKER));
  });

  it('QuotaSource が返すスナップショットに生のプラン識別子が残らず、同じ値は同じハッシュ・別の値は別のハッシュ（プラン変更検出）', async () => {
    const observed = async (plan: { claudePlan: string; codexPlan: string }): Promise<Array<string | null>> => {
      const { ctx } = makeContext(providerHandler(plan));
      const out: Array<string | null> = [];
      for (const source of ctx.quotaSources) for (const snap of await source.fetchSnapshots()) out.push(snap.observedPlanIdentity);
      return out;
    };
    const first = await observed({ claudePlan: PLAN_MARKER, codexPlan: PLAN_MARKER });
    const again = await observed({ claudePlan: PLAN_MARKER, codexPlan: PLAN_MARKER });
    const changed = await observed({ claudePlan: 'other-plan', codexPlan: 'other-plan' });
    assert.equal(first.length, 2);
    assert.ok(first.every((id) => id !== null && /^plan_[0-9a-f]{32}$/.test(id)), JSON.stringify(first));
    assert.ok(!JSON.stringify(first).includes(PLAN_MARKER));
    assert.deepEqual(first, again);
    assert.ok(first.every((id, i) => id !== changed[i]));
  });
});

// ---------------------------------------------------------------------------
// CLI 引数
// ---------------------------------------------------------------------------

describe('R2-4: --live ガイドの入力ファイル例（plan.yaml / run.yaml）は実際の入力スキーマを満たし、コピー可能なコマンドに山括弧を含まない', () => {
  const guide = readFileSync(join(repoRoot, 'docs', 'manual', 'live-runtime-guide.md'), 'utf8');
  const blocks = (lang: string): string[] => [...guide.matchAll(new RegExp('```' + lang + '\\n([\\s\\S]*?)```', 'g'))].map((m) => m[1] ?? '');
  const yamlBlocks = blocks('yaml').map((text) => parseYaml(text) as Record<string, unknown>);
  const planDoc = yamlBlocks.find((doc) => 'analysis' in doc);
  const runDoc = yamlBlocks.find((doc) => 'plan' in doc);

  it('plan.yaml は plan_task の引数として妥当で、refreshQuota: true がトップレベルにある', () => {
    assert.ok(planDoc, 'plan.yaml の例がある');
    const parsed = ToolInputSchemas.plan_task.safeParse(planDoc);
    assert.equal(parsed.success, true, parsed.success ? '' : JSON.stringify(parsed.error.issues));
    assert.equal(planDoc.refreshQuota, true);
  });

  it('run.yaml は { plan, packet, idempotencyKey? } で、plan は plan_task の引数・packet は TaskPacket として妥当', () => {
    assert.ok(runDoc, 'run.yaml の例がある');
    assert.deepEqual(Object.keys(runDoc).sort(), ['idempotencyKey', 'packet', 'plan']);
    assert.equal(ToolInputSchemas.plan_task.safeParse(runDoc.plan).success, true);
    const packet = TaskPacketSchema.safeParse(runDoc.packet);
    assert.equal(packet.success, true, packet.success ? '' : JSON.stringify(packet.error.issues));
    assert.equal((runDoc.plan as Record<string, unknown>).refreshQuota, true);
    assert.equal(typeof runDoc.idempotencyKey, 'string');
  });

  it('plan と run のコマンド例は別の入力ファイル（plan.yaml / run.yaml）を使い、bash の例に <...> / リダイレクト記号を含まない', () => {
    const commands = blocks('bash').join('\n');
    assert.match(commands, /plan --dry-run --live .*--input plan\.yaml/);
    assert.match(commands, /run --live .*--input run\.yaml/);
    assert.ok(!/[<>]/.test(commands), 'bash の例にシェルのリダイレクトと解釈される山括弧がある');
    // 同じ task.yaml を plan / run の両方の --input に渡す古い例を残さない（AO-019 の --task task.yaml は別の正しい使い方）
    assert.ok(!guide.includes('--input task.yaml') && !guide.includes('<task.yaml>'));
  });
});

describe('CLI 引数: --live / --catalog', () => {
  it('--live は plan / run / mcp / doctor で受け付け、既定は false', () => {
    assert.equal(parseArgs(['doctor']).live, false);
    for (const argv of [['doctor', '--live'], ['mcp', '--live'], ['run', '--live', '--input', 'x.json'], ['plan', '--dry-run', '--live', '--input', 'x.json']]) {
      const args = parseArgs(argv);
      assert.equal(args.live, true, argv.join(' '));
      assert.equal(args.catalog, null);
    }
    assert.equal(parseArgs(['doctor', '--live', '--catalog', 'caps.json']).catalog, 'caps.json');
    assert.equal(parseArgs(['mcp', '--live', '--catalog=caps.json']).catalog, 'caps.json');
  });

  it('--catalog は --live なしでは使い方の誤り（すべてのコマンド）', () => {
    for (const argv of [['doctor', '--catalog', 'c.json'], ['mcp', '--catalog', 'c.json'], ['run', '--catalog', 'c.json', '--input', 'x'], ['plan', '--dry-run', '--catalog', 'c.json', '--input', 'x']]) {
      assert.throws(() => parseArgs(argv), /--catalog requires --live/, argv.join(' '));
    }
    assert.throws(() => parseArgs(['doctor', '--live', '--catalog']), /missing value for --catalog/);
  });
});
