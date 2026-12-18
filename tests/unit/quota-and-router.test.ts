/**
 * AO-008 単体テスト: 鮮度キャッシュ・ウィンドウ単位マージ・unknown 縮退・圧力バンド・6 軸 Router。
 *
 * - キャッシュ: TTL 300s / 最小再取得間隔 60s / single-flight / 指数バックオフ 60→120→300（上限）
 * - U-1〜U-8、RG-HIGH-3a / 3b（純粋関数レベル）、圧力バンド
 * - HF-1〜HF-7、計画単位ソフトスコア（default / economy / quality）、直接実行優先 5 点差、切替ヒステリシス・
 *   クールダウン、決定的タイブレーク、DecisionRecord、明示指定ルートの不合格
 * - AO-005 §13 受入シナリオ A / B / D / E（C は tests/integration/quota-reservation.test.ts で SQLite 込みに検証し、
 *   ここでは plan-change-pending 中の Router 判定のみ確認する）
 * - 同一アカウント別インスタンスの重複警告フック
 *
 * プール・モデル・プロバイダー ID はすべて匿名の合成値。実 LLM・認証・使用量は使わない。
 * 実行: node --test tests/unit/quota-and-router.test.ts
 */
import assert from 'node:assert/strict';
import { dirname, join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadPolicyConfig } from '../../src/core/config/loader.ts';
import type { QuotaSource } from '../../src/core/contracts/ports.ts';
import { DecisionRecordSchema } from '../../src/core/contracts/schemas.ts';
import type {
  ConsumptionEstimate,
  ExecutionPlanCandidate,
  PolicyConfig,
  PoolSnapshot,
  QuotaWindow,
  RouteKey,
  StoredQuotaWindow,
  UsagePoolBinding,
  UsagePoolState,
} from '../../src/core/contracts/schemas.ts';
import {
  QuotaRefreshCoordinator,
  assessRouteQuota,
  mergeSnapshotWindows,
  pressureBand,
  scopeKeyOf,
  quotaSourceKey,
  validateConsumptionEstimate,
  windowAppliesToModel,
  windowInvalidReason,
  windowKeyOf,
} from '../../src/core/quota/cache.ts';
import type { EffectiveWindow, RouteQuotaAssessment } from '../../src/core/quota/cache.ts';
import { QuotaReservationManager, billingRejectReason, poolRegistrationsFromConfig } from '../../src/core/quota/reservation.ts';
import { detectDuplicatePoolRisk, displayRouteId, planGraphReason, routeTask } from '../../src/core/router/router.ts';
import type { RouterInput, RouterRoute, RouterTask } from '../../src/core/router/router.ts';
import { loadModelsConfig } from '../../src/core/config/loader.ts';
import { SqliteStorage } from '../../src/storage/index.ts';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const policy: PolicyConfig = loadPolicyConfig(join(repoRoot, 'config', 'policies.yaml'));
const T0 = Date.parse('2026-12-18T00:00:00.000Z');
const iso = (offsetSeconds: number): string => new Date(T0 + offsetSeconds * 1000).toISOString();
const NOW = new Date(T0);

// ---------------------------------------------------------------------------
// 共通フィクスチャ
// ---------------------------------------------------------------------------

function stored(poolId: string, windowId: string, remaining: number | null, opts: Partial<StoredQuotaWindow> = {}): StoredQuotaWindow {
  return {
    poolId,
    windowId,
    kind: windowId.startsWith('weekly') ? 'weekly' : 'session',
    scope: opts.appliesToModels !== undefined ? 'model' : 'account',
    remainingPercent: remaining,
    resetsAt: iso(6 * 3600),
    observedAt: iso(0),
    source: 'synthetic-source',
    confidence: 'verified',
    required: false,
    planEpoch: 0,
    snapshotId: null,
    ...opts,
  };
}

function poolState(poolId: string, requiredWindowIds: string[], patch: Partial<UsagePoolState> = {}): UsagePoolState {
  return {
    poolId,
    layer: 'account',
    parentAccountPoolId: null,
    lifecycle: 'active',
    providerBlocked: false,
    blockedUntil: null,
    blockedAt: null,
    planEpoch: 0,
    observedPlanIdentity: null,
    requiredWindowIds,
    stickyScopedWindows: [],
    epochStartedAt: null,
    planChangeDetectedAt: null,
    planConfirmed: true,
    latestSnapshotId: null,
    latestSchemaStatus: 'ok',
    latestObservedAt: iso(0),
    lastFullObservedAt: iso(0),
    updatedAt: iso(0),
    ...patch,
  };
}

let seq = 0;
function snapshot(poolId: string, windows: Array<Omit<QuotaWindow, 'poolId'> & { poolId?: string }>, opts: { observedAt?: string; invalid?: boolean; completeness?: 'full' | 'partial'; identity?: string } = {}): PoolSnapshot {
  seq += 1;
  return {
    snapshotId: `snap-u-${seq}`,
    poolId,
    planEpoch: 0,
    observedPlanIdentity: opts.identity ?? null,
    observedAt: opts.observedAt ?? iso(0),
    source: 'synthetic-source',
    completeness: opts.completeness ?? 'full',
    schemaStatus: opts.invalid === true ? 'invalid' : 'ok',
    windows: opts.invalid === true ? [] : windows.map((w) => ({ ...w, poolId: w.poolId ?? poolId })),
    errors: [],
  };
}

function w(windowId: string, remaining: number | null, opts: Partial<QuotaWindow> = {}): Omit<QuotaWindow, 'poolId'> {
  const { poolId: _p, ...rest } = stored('x', windowId, remaining, opts);
  const { snapshotId: _s, ...window } = rest;
  return window;
}

/** 推定（各窓 [upper/4, upper/2, upper]）。 */
function estimate(route: RouteKey, poolId: string, entries: Array<[windowId: string, upper: number, appliesToModels?: string[]]>): ConsumptionEstimate {
  return {
    routeId: displayRouteId(route),
    basis: 'prior',
    sampleSize: 0,
    perWindow: entries.map(([windowId, upper, models]) => ({
      poolId,
      windowId,
      ...(models === undefined ? {} : { appliesToModels: models }),
      lowerPercent: upper / 4,
      expectedPercent: upper / 2,
      upperPercent: upper,
    })),
  };
}

interface RouteOpts {
  tier?: 0 | 1 | 2 | 3 | 4;
  capabilities?: string[];
  suitability?: number;
  billing?: RouterRoute['billing'];
  invocations?: RouterRoute['allowedInvocations'];
  availability?: Partial<RouterRoute['availability']>;
  profile?: null;
  runtimeModes?: string[];
}

function route(providerInstanceId: string, modelId: string, reasoningEffort: RouteKey['reasoningEffort'], accountPoolId: string | null, opts: RouteOpts = {}): RouterRoute {
  const key = { providerInstanceId, modelId, reasoningEffort };
  return {
    ...key,
    routeId: displayRouteId(key),
    providerOptions: { effort: reasoningEffort },
    usagePool: { accountPoolId, modelScopedPoolIds: [] },
    billing: opts.billing ?? { class: 'subscription-verified', evidence: ['auth-status:subscription'], verifiedAt: iso(0) },
    allowedInvocations: opts.invocations ?? ['interactive'],
    profile:
      opts.profile === null
        ? null
        : {
            tier: opts.tier ?? 3,
            capabilities: opts.capabilities ?? ['db', 'ui'],
            suitabilityPriors: { feature: opts.suitability ?? 50, bugfix: opts.suitability ?? 50 },
            providerInstanceId,
          },
    catalogVersion: 'catalog-test',
    availability: { inLiveCatalog: true, providerEnabled: true, authenticated: true, optionValuesSupported: true, ...opts.availability },
    ...(opts.runtimeModes === undefined ? {} : { runtimeModes: opts.runtimeModes }),
  };
}

function okAssessment(poolId: string, windows: Array<[windowId: string, remaining: number, extra?: Partial<EffectiveWindow>]>): RouteQuotaAssessment {
  return {
    status: 'ok',
    pools: [{ poolId, planEpoch: 0, latestSnapshotId: `snap-${poolId}` }],
    windows: windows.map(([windowId, remaining, extra]) => ({
      key: { poolId, windowId, scopeKey: '*' },
      poolId,
      windowId,
      observedRemaining: remaining,
      effectiveRemaining: remaining,
      resetsAt: iso(6 * 3600),
      confidence: 'verified',
      observedAt: iso(0),
      snapshotId: `snap-${poolId}`,
      planEpoch: 0,
      ...extra,
    })),
  };
}

function plan(planId: string, mode: ExecutionPlanCandidate['mode'], steps: Array<{ role: ExecutionPlanCandidate['steps'][number]['role']; route: RouterRoute; est: Array<[string, number]>; minutes?: number }>, extra: Partial<ExecutionPlanCandidate> = {}): ExecutionPlanCandidate {
  return {
    planId,
    mode,
    maxConcurrentChildren: mode === 'A' ? 0 : 1,
    steps: steps.map((s, i) => ({
      stepId: `${planId}-s${i}`,
      role: s.role,
      routeId: s.route.routeId,
      estimate: estimate(s.route, s.route.usagePool.accountPoolId ?? 'none', s.est),
      expectedMinutes: s.minutes ?? 10,
      dependsOn: i === 0 ? [] : [`${planId}-s${i - 1}`],
    })),
    ...extra,
  };
}

const NORMAL_TASK: RouterTask = { kind: 'feature', risk: 'normal', minTier: 2, requiredCapabilities: [], invocation: 'interactive' };

function input(partial: Partial<RouterInput> & Pick<RouterInput, 'routes' | 'plans' | 'quota'>): RouterInput {
  return {
    runId: 'run-u',
    taskId: 'task-u',
    now: NOW,
    policy,
    catalogVersion: 'catalog-test',
    task: NORMAL_TASK,
    activeSlots: 0,
    decisionId: 'decision-u',
    ...partial,
  };
}

function manager(): { storage: SqliteStorage; quota: QuotaReservationManager; clock: { t: number } } {
  const storage = new SqliteStorage({ dbPath: ':memory:' });
  const clock = { t: T0 };
  return { storage, quota: new QuotaReservationManager({ storage, policy, now: () => new Date(clock.t) }), clock };
}

function assessMap(quota: QuotaReservationManager, routes: readonly RouterRoute[]): Map<string, RouteQuotaAssessment> {
  return new Map(routes.map((r) => [r.routeId, quota.assessRoute(r, r.usagePool)]));
}

// ---------------------------------------------------------------------------
// 鮮度キャッシュ
// ---------------------------------------------------------------------------

describe('QuotaRefreshCoordinator: TTL 300s / 最小再取得間隔 60s / single-flight / 指数バックオフ', () => {
  const quota = policy.quota;

  function setup(fetch: () => Promise<PoolSnapshot[]>) {
    const clock = { t: T0 };
    const sunk: PoolSnapshot[][] = [];
    let calls = 0;
    const source: QuotaSource = {
      sourceId: 'source-a',
      fetchSnapshots: () => {
        calls += 1;
        return fetch();
      },
    };
    const coordinator = new QuotaRefreshCoordinator({ quota, sink: (s) => sunk.push(s), now: () => new Date(clock.t) });
    return { coordinator, source, clock, sunk, calls: () => calls };
  }
  const good = () => Promise.resolve([snapshot('pool-a', [w('session', 50)])]);

  it('同時要求は 1 本にまとめる（single-flight）', async () => {
    let release: (v: PoolSnapshot[]) => void = () => {};
    const s = setup(() => new Promise((r) => (release = r)));
    const a = s.coordinator.refresh(s.source);
    const b = s.coordinator.refresh(s.source);
    const c = s.coordinator.ensureFresh(s.source);
    assert.equal(a, b);
    release([snapshot('pool-a', [w('session', 50)])]);
    const results = await Promise.all([a, b, c]);
    assert.equal(s.calls(), 1);
    assert.deepEqual(results.map((r) => r.status), ['fetched', 'fetched', 'fetched']);
    assert.equal(s.sunk.length, 1);
  });

  it('TTL 内は cached、最小間隔内の強制再取得は skipped-min-interval、TTL 超過で再取得', async () => {
    const s = setup(good);
    assert.equal((await s.coordinator.ensureFresh(s.source)).status, 'fetched');
    s.clock.t = T0 + 30_000;
    assert.equal((await s.coordinator.ensureFresh(s.source)).status, 'cached');
    assert.equal((await s.coordinator.refresh(s.source)).status, 'skipped-min-interval');
    s.clock.t = T0 + 299_000;
    assert.equal((await s.coordinator.ensureFresh(s.source)).status, 'cached');
    s.clock.t = T0 + 301_000;
    assert.equal(s.coordinator.isFresh('source-a'), false);
    assert.equal((await s.coordinator.ensureFresh(s.source)).status, 'fetched');
    assert.equal(s.calls(), 2);
  });

  it('失敗は 60 → 120 → 300 → 300 秒の指数バックオフ（上限）。例外メッセージは伏せ字化される', async () => {
    const s = setup(() => Promise.reject(new Error('fetch failed Authorization: Bearer synthBackoffSecret123')));
    assert.deepEqual([1, 2, 3, 4, 5].map((n) => s.coordinator.backoffSeconds(n)), [60, 120, 300, 300, 300]);
    const first = await s.coordinator.refresh(s.source);
    assert.equal(first.status, 'failed');
    assert.ok(first.status === 'failed' && !first.error.message.includes('synthBackoffSecret123'));
    assert.equal(first.status === 'failed' ? first.retryAt : '', iso(60));
    s.clock.t = T0 + 59_000;
    assert.equal((await s.coordinator.refresh(s.source)).status, 'skipped-min-interval');
    s.clock.t = T0 + 60_000;
    const second = await s.coordinator.refresh(s.source);
    assert.equal(second.status === 'failed' ? second.retryAt : '', iso(180));
    s.clock.t = T0 + 179_000;
    assert.equal((await s.coordinator.refresh(s.source)).status, 'skipped-backoff');
    s.clock.t = T0 + 180_000;
    const third = await s.coordinator.refresh(s.source);
    assert.equal(third.status === 'failed' ? third.retryAt : '', iso(480));
    s.clock.t = T0 + 480_000;
    const fourth = await s.coordinator.refresh(s.source);
    assert.equal(fourth.status === 'failed' ? fourth.retryAt : '', iso(780));
    assert.equal(s.coordinator.state('source-a').consecutiveFailures, 4);
    assert.equal(s.calls(), 4);
  });

  it('invalid スナップショットは sink へ渡しつつ失敗として数え、成功でバックオフをリセット', async () => {
    let invalid = true;
    const s = setup(() => Promise.resolve([invalid ? snapshot('pool-a', [], { invalid: true }) : snapshot('pool-a', [w('session', 50)])]));
    assert.equal((await s.coordinator.refresh(s.source)).status, 'failed');
    assert.equal(s.sunk.length, 1);
    invalid = false;
    s.clock.t = T0 + 60_000;
    assert.equal((await s.coordinator.refresh(s.source)).status, 'fetched');
    assert.equal(s.coordinator.state('source-a').consecutiveFailures, 0);
  });
});

// ---------------------------------------------------------------------------
// ウィンドウ単位マージ・U-1〜U-8・バンド
// ---------------------------------------------------------------------------

describe('ウィンドウ単位マージ（RG-HIGH-3b）', () => {
  const existing = [stored('p', 'session', 60), stored('p', 'weekly_all', 70), stored('p', 'weekly_scoped', 30, { appliesToModels: ['model-s'] })];

  it('部分スナップショットは報告窓のみ更新し、weekly_scoped を消さない', () => {
    const { merged, updated } = mergeSnapshotWindows(existing, {
      snapshotId: 's2',
      schemaStatus: 'ok',
      windows: [stored('p', 'session', 55, { observedAt: iso(30) }), stored('p', 'weekly_all', 68, { observedAt: iso(30) })],
    });
    assert.equal(updated.length, 2);
    assert.deepEqual(merged.map((x) => [x.windowId, x.remainingPercent]), [['session', 55], ['weekly_all', 68], ['weekly_scoped', 30]]);
  });

  it('invalid スナップショットは何も上書き・削除しない', () => {
    const { merged, updated } = mergeSnapshotWindows(existing, { snapshotId: 's3', schemaStatus: 'invalid', windows: [stored('p', 'session', 1, { observedAt: iso(30) })] });
    assert.equal(updated.length, 0);
    assert.deepEqual(merged.map((x) => x.remainingPercent), [60, 70, 30]);
  });

  it('古い観測は採用せず、同時刻は保守側（不明 → 小さい残量）を採用する（observedAt で重複排除）', () => {
    const older = mergeSnapshotWindows(existing, { snapshotId: 's4', schemaStatus: 'ok', windows: [stored('p', 'session', 99, { observedAt: iso(-10) })] });
    assert.equal(older.updated.length, 0);
    const sameLower = mergeSnapshotWindows(existing, { snapshotId: 's5', schemaStatus: 'ok', windows: [stored('p', 'session', 59)] });
    assert.equal(sameLower.merged.find((x) => x.windowId === 'session')?.remainingPercent, 59);
    const sameHigher = mergeSnapshotWindows(existing, { snapshotId: 's6', schemaStatus: 'ok', windows: [stored('p', 'session', 61)] });
    assert.equal(sameHigher.updated.length, 0);
    const sameNull = mergeSnapshotWindows(existing, { snapshotId: 's7', schemaStatus: 'ok', windows: [stored('p', 'session', null)] });
    assert.equal(sameNull.merged.find((x) => x.windowId === 'session')?.remainingPercent, null);
  });

  it('scopeKey は appliesToModels の順序に依存せず、未指定は全モデル（*）', () => {
    assert.equal(scopeKeyOf(['b', 'a']), scopeKeyOf(['a', 'b']));
    assert.equal(scopeKeyOf(undefined), '*');
    assert.match(scopeKeyOf(['a']), /^sc_[0-9a-f]{24}$/);
    assert.notEqual(windowKeyOf({ poolId: 'p', windowId: 'w', appliesToModels: ['a'] }).scopeKey, windowKeyOf({ poolId: 'p', windowId: 'w' }).scopeKey);
  });
});

describe('U-1〜U-8: 判定に使えない窓は unknown（100% 仮定・補間なし: RG-HIGH-3a）', () => {
  const pool = poolState('p', ['session', 'weekly_all']);
  const cases: Array<[string, StoredQuotaWindow, string]> = [
    ['U-3 null', stored('p', 'session', null), 'null-remaining:session'],
    ['U-4 範囲外（>100）', stored('p', 'session', 150), 'out-of-range:session'],
    ['U-4 範囲外（<0）', stored('p', 'session', -1), 'out-of-range:session'],
    ['U-4 NaN', stored('p', 'session', Number.NaN), 'out-of-range:session'],
    ['U-5 鮮度切れ', stored('p', 'session', 50, { observedAt: iso(-301) }), 'stale:session'],
    ['U-6 リセット経過・未再取得', stored('p', 'session', 50, { resetsAt: iso(0) }), 'reset-passed-unobserved:session'],
    ['U-7 planEpoch 不一致', stored('p', 'session', 50, { planEpoch: 1 }), 'epoch-mismatch:session'],
    ['U-8 confidence unknown', stored('p', 'session', 50, { confidence: 'unknown' }), 'confidence-unknown:session'],
    ['手動入力は承認なしでは使わない', stored('p', 'session', 50, { source: 'manual', confidence: 'estimated' }), 'manual-requires-approval:session'],
  ];
  for (const [label, window, reason] of cases) {
    it(label, () => {
      assert.equal(windowInvalidReason(window, pool, NOW, policy.quota), reason);
      const a = assessRouteQuota({
        modelId: 'model-o',
        usagePool: { accountPoolId: 'p', modelScopedPoolIds: [] },
        pools: new Map([['p', pool]]),
        windows: [window, stored('p', 'weekly_all', 70)],
        now: NOW,
        quota: policy.quota,
      });
      assert.deepEqual([a.status, a.status === 'ok' ? '' : a.reason], ['unknown', reason]);
    });
  }
  it('境界: ちょうど maxAgeSeconds は有効、resetsAt の 1ms 前は有効', () => {
    assert.equal(windowInvalidReason(stored('p', 'session', 50, { observedAt: iso(-300) }), pool, NOW, policy.quota), null);
    assert.equal(windowInvalidReason(stored('p', 'session', 50, { resetsAt: new Date(T0 + 1).toISOString() }), pool, NOW, policy.quota), null);
  });

  const assess = (p: UsagePoolState, windows: StoredQuotaWindow[], modelId = 'model-o', usagePool: UsagePoolBinding = { accountPoolId: 'p', modelScopedPoolIds: [] }) =>
    assessRouteQuota({ modelId, usagePool, pools: new Map([[p.poolId, p]]), windows, now: NOW, quota: policy.quota });

  it('U-1: 最新が invalid で有効な既存窓がなければ schema-invalid、有効な窓が残っていれば判定継続', () => {
    const invalidPool = poolState('p', ['session'], { latestSchemaStatus: 'invalid' });
    const a = assess(invalidPool, [stored('p', 'session', 50, { observedAt: iso(-400) })]);
    assert.deepEqual([a.status, a.status === 'ok' ? '' : a.reason], ['unknown', 'schema-invalid']);
    assert.equal(assess(invalidPool, [stored('p', 'session', 50)]).status, 'ok');
  });

  it('U-2: scoped のみの報告では account 必須窓が欠落 → required-window-missing（空窓通過しない）', () => {
    const a = assess(pool, [stored('p', 'weekly_scoped', 80, { appliesToModels: ['model-s'] })]);
    assert.deepEqual([a.status, a.status === 'ok' ? '' : a.reason], ['unknown', 'required-window-missing:session']);
    const noRequired = assess(poolState('p', []), [stored('p', 'weekly_scoped', 80, { appliesToModels: ['model-s'] })]);
    // H6: 必須窓の構成が空の契約共有プールは「全必須窓完備」とみなさない
    assert.deepEqual([noRequired.status, noRequired.status === 'ok' ? '' : noRequired.reason], ['unknown', 'required-window-missing:(unconfigured)']);
  });

  it('U-2 (c): 一度観測されたモデル固有窓はそのモデルについて以後必須', () => {
    const sticky = poolState('p', ['session'], { stickyScopedWindows: [{ poolId: 'p', windowId: 'weekly_scoped', appliesToModels: ['model-s'] }] });
    const a = assess(sticky, [stored('p', 'session', 50)], 'model-s');
    assert.deepEqual([a.status, a.status === 'ok' ? '' : a.reason], ['unknown', 'required-window-missing:weekly_scoped']);
    assert.equal(assess(sticky, [stored('p', 'session', 50)], 'model-o').status, 'ok');
  });

  it('プール状態: plan-change-pending / providerBlocked / disabled / 未バインドは blocked', () => {
    const cases: Array<[UsagePoolState, string]> = [
      [poolState('p', ['session'], { lifecycle: 'plan-change-pending' }), 'pool-plan-change-pending'],
      [poolState('p', ['session'], { providerBlocked: true }), 'pool-provider-blocked'],
      [poolState('p', ['session'], { lifecycle: 'disabled' }), 'pool-disabled:p'],
    ];
    for (const [p, reason] of cases) {
      const a = assess(p, [stored('p', 'session', 50)]);
      assert.deepEqual([a.status, a.status === 'ok' ? '' : a.reason], ['blocked', reason]);
    }
    const unbound = assess(pool, [], 'model-o', { accountPoolId: null, modelScopedPoolIds: [] });
    assert.deepEqual([unbound.status, unbound.status === 'ok' ? '' : unbound.reason], ['blocked', 'pool-unbound']);
  });

  it('実効残量は未反映予約の控除後', () => {
    const a = assessRouteQuota({
      modelId: 'model-o',
      usagePool: { accountPoolId: 'p', modelScopedPoolIds: [] },
      pools: new Map([['p', pool]]),
      windows: [stored('p', 'session', 50), stored('p', 'weekly_all', 70)],
      holds: new Map([[`p\u0000session\u0000*`, 12]]),
      now: NOW,
      quota: policy.quota,
    });
    assert.deepEqual(a.status === 'ok' ? a.windows.map((x) => x.effectiveRemaining) : [], [38, 70]);
  });
});

describe('圧力バンド（設定値の境界: normal 50 / conserve 25 / preserve 10）', () => {
  const bands = policy.quota.pressureBands;
  it('境界', () => {
    assert.deepEqual([51, 50, 26, 25, 11, 10, 0].map((b) => pressureBand(b, bands)), ['normal', 'conserve', 'conserve', 'preserve', 'preserve', 'stop', 'stop']);
  });
  it('confidence estimated は 1 段階保守側', () => {
    assert.deepEqual([60, 40, 20, 5].map((b) => pressureBand(b, bands, 'estimated')), ['conserve', 'preserve', 'stop', 'stop']);
  });
});

describe('消費推定の厳格検証（RG-HIGH-2 純粋関数）', () => {
  const keys = [windowKeyOf({ poolId: 'p', windowId: 'session' }), windowKeyOf({ poolId: 'p', windowId: 'weekly_all' })];
  const meta = { routeId: 'prov-a::model-a::high', basis: 'prior', sampleSize: 0 };
  const e = (s: unknown, wk: unknown = 1) => ({ ...meta, perWindow: [{ poolId: 'p', windowId: 'session', lowerPercent: 0, expectedPercent: 0, upperPercent: s }, { poolId: 'p', windowId: 'weekly_all', lowerPercent: 0, expectedPercent: 0, upperPercent: wk }] });
  it('有効値は通り、-7 / NaN / ±Infinity / 文字列は拒否', () => {
    assert.equal(validateConsumptionEstimate(e(5), keys).ok, true);
    for (const bad of [-7, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, '5', 100.5]) {
      assert.equal(validateConsumptionEstimate(e(bad), keys).ok, false, String(bad));
    }
  });
  it('適用窓 0 件・推定 0 件は拒否（ok: true, windows: [] を通さない）', () => {
    assert.deepEqual(validateConsumptionEstimate({ ...meta, perWindow: [] }, []), { ok: false, reasons: ['estimate-window-uncovered:no-applicable-window'] });
    assert.deepEqual(validateConsumptionEstimate({ ...meta, perWindow: [] }, keys), { ok: false, reasons: ['estimate-window-uncovered:empty'] });
  });
});

// ---------------------------------------------------------------------------
// ハードフィルタ HF-1〜HF-7
// ---------------------------------------------------------------------------

describe('ハードフィルタ HF-1〜HF-7', () => {
  const good = route('prov-a', 'model-a', 'high', 'pool-a');
  const quotaFor = (...rs: RouterRoute[]) => new Map(rs.map((r) => [r.routeId, okAssessment(r.usagePool.accountPoolId ?? 'none', [['session', 80], ['weekly_all', 80]])]));
  const direct = (r: RouterRoute, id = `plan-${r.routeId}`) => plan(id, 'A', [{ role: 'implement', route: r, est: [['session', 4], ['weekly_all', 1]] }]);
  const run = (r: RouterRoute, extra: Partial<RouterInput> = {}) => routeTask(input({ routes: [r], plans: [direct(r)], quota: quotaFor(r), ...extra }));
  const reasonOf = (res: ReturnType<typeof routeTask>) => res.exclusions.map((x) => `${x.filter}:${x.reason}`);

  it('HF-1: カタログ欠落・プロバイダー無効・未認証・オプション非対応・自動選定対象外の推論強度', () => {
    const cases: Array<[RouteOpts['availability'], string]> = [
      [{ inLiveCatalog: false }, 'HF-1:catalog-missing'],
      [{ providerEnabled: false }, 'HF-1:provider-disabled'],
      [{ authenticated: false }, 'HF-1:not-authenticated'],
      [{ optionValuesSupported: false }, 'HF-1:option-unsupported'],
    ];
    for (const [availability, reason] of cases) {
      const res = run(route('prov-a', 'model-a', 'high', 'pool-a', { availability }));
      assert.equal(res.outcome, 'paused');
      assert.deepEqual(reasonOf(res), [reason]);
    }
    const narrow = { ...policy, routing: { ...policy.routing, autoEffortLevels: ['low', 'medium', 'high'] as PolicyConfig['routing']['autoEffortLevels'] } };
    const maxRoute = route('prov-a', 'model-a', 'max', 'pool-a');
    assert.deepEqual(reasonOf(run(maxRoute, { policy: narrow })), ['HF-1:effort-not-auto-selectable']);
    // ユーザー明示指定なら自動選定対象外の推論強度も評価対象（安全系フィルタは適用）
    assert.equal(run(maxRoute, { policy: narrow, requested: { routeId: maxRoute.routeId } }).outcome, 'selected');
  });

  it('HF-2: paid-api は既定で除外、unknown は allowPaidApi: true でも常に除外、古い証拠・空証拠も除外', () => {
    const paid = route('prov-a', 'model-a', 'high', 'pool-a', { billing: { class: 'paid-api', evidence: ['api-key-env:TEST'], verifiedAt: iso(0), budgetCapConfigured: true } });
    assert.deepEqual(reasonOf(run(paid)), ['HF-2:billing-paid-api-not-allowed']);
    assert.equal(run(paid, { policy: { ...policy, allowPaidApi: true } }).outcome, 'selected');
    const noCap = route('prov-a', 'model-a', 'high', 'pool-a', { billing: { class: 'paid-api', evidence: ['api-key-env:TEST'], verifiedAt: iso(0) } });
    assert.deepEqual(reasonOf(run(noCap, { policy: { ...policy, allowPaidApi: true } })), ['HF-2:billing-paid-api-not-allowed']);
    const unknown = route('prov-a', 'model-a', 'high', 'pool-a', { billing: { class: 'unknown', evidence: [], verifiedAt: iso(0) } });
    assert.deepEqual(reasonOf(run(unknown, { policy: { ...policy, allowPaidApi: true } })), ['HF-2:billing-unknown']);
    const stale = route('prov-a', 'model-a', 'high', 'pool-a', { billing: { class: 'subscription-verified', evidence: ['auth-status:subscription'], verifiedAt: iso(-301) } });
    assert.deepEqual(reasonOf(run(stale)), ['HF-2:billing-evidence-stale']);
    const emptySub = route('prov-a', 'model-a', 'high', 'pool-a', { billing: { class: 'subscription-verified', evidence: [], verifiedAt: iso(0) } });
    assert.deepEqual(reasonOf(run(emptySub)), ['HF-2:billing-invalid']);
    const emptyPaid = route('prov-a', 'model-a', 'high', 'pool-a', { billing: { class: 'paid-api', evidence: [], verifiedAt: iso(0), budgetCapConfigured: true } });
    assert.deepEqual(reasonOf(run(emptyPaid, { policy: { ...policy, allowPaidApi: true } })), ['HF-2:billing-invalid']);
  });

  it('HF-3 / HF-4: 未許可の無人実行・再委譲・runtimeMode 不適合', () => {
    assert.deepEqual(reasonOf(run(good, { task: { ...NORMAL_TASK, invocation: 'unattended' } })), ['HF-3:invocation-not-permitted:unattended']);
    assert.deepEqual(reasonOf(run(good, { task: { ...NORMAL_TASK, nestedDelegation: true } })), ['HF-4:nested-delegation-forbidden']);
    const ro = route('prov-a', 'model-a', 'high', 'pool-a', { runtimeModes: ['read-only'] });
    assert.deepEqual(reasonOf(run(ro, { task: { ...NORMAL_TASK, runtimeMode: 'workspace-write' } })), ['HF-4:runtime-mode-incompatible']);
  });

  it('HF-5: プロファイル未登録・Tier 不足・能力不足・高リスクの品質下限と独立レビュー', () => {
    assert.deepEqual(reasonOf(run(route('prov-a', 'model-a', 'high', 'pool-a', { profile: null }))), ['HF-5:profile-missing']);
    assert.deepEqual(reasonOf(run(route('prov-a', 'model-a', 'high', 'pool-a', { tier: 1 }))), ['HF-5:below-min-tier']);
    assert.deepEqual(reasonOf(run(good, { task: { ...NORMAL_TASK, requiredCapabilities: ['browser'] } })), ['HF-5:capability-missing:browser']);
    const high: RouterTask = { ...NORMAL_TASK, risk: 'high', minTier: 2 };
    // 同じ HF-5 段のルート単位（品質下限）と計画単位（独立レビュー欠落）の理由をともに記録する
    assert.deepEqual(reasonOf(run(route('prov-a', 'model-a', 'high', 'pool-a', { tier: 2 }), { task: high })), [
      'HF-5:below-quality-floor',
      'HF-5:below-quality-floor:independent-review-missing',
    ]);
    // 独立レビュー（別モデル）を含まない計画は除外、含めば通過
    assert.deepEqual(reasonOf(run(good, { task: high })), ['HF-5:below-quality-floor:independent-review-missing']);
    const reviewer = route('prov-b', 'model-r', 'high', 'pool-b');
    const sameModelReviewer = route('prov-b', 'model-a', 'high', 'pool-b');
    const mk = (rv: RouterRoute) =>
      routeTask(input({
        task: high,
        routes: [good, rv],
        quota: quotaFor(good, rv),
        plans: [plan('p', 'A', [{ role: 'implement', route: good, est: [['session', 4], ['weekly_all', 1]] }, { role: 'review', route: rv, est: [['session', 1], ['weekly_all', 1]] }])],
      }));
    assert.equal(mk(sameModelReviewer).outcome, 'paused');
    assert.equal(mk(reviewer).outcome, 'selected');
  });

  it('HF-6: 計画中の同一窓への上側推定は合算して安全バッファを検査する（1 ステップでも不足なら計画全体を除外）', () => {
    const r = route('prov-a', 'model-a', 'high', 'pool-a');
    const q = new Map([[r.routeId, okAssessment('pool-a', [['session', 30], ['weekly_all', 80]])]]);
    const one = plan('one', 'A', [{ role: 'implement', route: r, est: [['session', 15], ['weekly_all', 1]] }]);
    const two = plan('two', 'A', [
      { role: 'parent-analysis', route: r, est: [['session', 8], ['weekly_all', 1]] },
      { role: 'implement', route: r, est: [['session', 15], ['weekly_all', 1]] },
    ]);
    const res = routeTask(input({ routes: [r], plans: [one, two], quota: q }));
    assert.equal(res.selected?.plan.planId, 'one');
    assert.deepEqual(res.decision.candidates.find((c) => c.planId === 'two')?.score, null);
    assert.ok(res.exclusions.some((e) => e.filter === 'HF-6' && e.reason === 'insufficient:session'));
  });

  it('HF-7: 失敗除外ルート・プール、試行上限、並列スロット不足', () => {
    assert.deepEqual(reasonOf(run(good, { failureExclusions: { routeIds: [good.routeId] } })), ['HF-7:route-failure-excluded']);
    assert.deepEqual(reasonOf(run(good, { failureExclusions: { poolIds: ['pool-a'] } })), ['HF-7:route-failure-excluded']);
    assert.deepEqual(reasonOf(run(good, { retryBudget: { attemptsExhausted: true } })), ['HF-7:attempts-exhausted']);
    const delegated = plan('deleg', 'C', [{ role: 'implement', route: good, est: [['session', 4], ['weekly_all', 1]] }]);
    const res = routeTask(input({ routes: [good], plans: [delegated, direct(good)], quota: quotaFor(good), activeSlots: 2 }));
    assert.equal(res.selected?.plan.mode, 'A');
    assert.ok(res.exclusions.some((e) => e.filter === 'HF-7' && e.reason === 'concurrency-exhausted'));
  });
});

// ---------------------------------------------------------------------------
// ソフトスコア
// ---------------------------------------------------------------------------

describe('計画単位ソフトスコア・プリセット・直接実行優先・ヒステリシス・タイブレーク', () => {
  const twin = (suitability: number, provider: string, pool: string) => route(provider, `model-${provider}`, 'high', pool, { suitability });
  const quotaOf = (...rs: RouterRoute[]) => new Map(rs.map((r) => [r.routeId, okAssessment(r.usagePool.accountPoolId ?? '', [['session', 80], ['weekly_all', 80]])]));
  const impl = (r: RouterRoute, s = 4, wk = 1) => ({ role: 'implement' as const, route: r, est: [['session', s], ['weekly_all', wk]] as Array<[string, number]> });

  it('default / economy / quality の重みは設定から読み、品質重視と消費重視で選定が分かれる', () => {
    const strong = twin(90, 'pa', 'pool-a');
    const light = twin(50, 'pb', 'pool-b');
    const plans = [plan('p-strong', 'A', [impl(strong, 30, 1)]), plan('p-light', 'A', [impl(light, 4, 1)])];
    const pick = (preset: string) => routeTask(input({ routes: [strong, light], plans, quota: quotaOf(strong, light), weightPreset: preset }));
    assert.equal(pick('default').selected?.plan.planId, 'p-light');
    assert.equal(pick('economy').selected?.plan.planId, 'p-light');
    assert.equal(pick('quality').selected?.plan.planId, 'p-strong');
    const q = pick('quality');
    assert.equal(q.decision.weightPreset, 'quality');
    const components = q.decision.candidates.find((c) => c.planId === 'p-strong')?.components;
    assert.ok(components !== undefined && components['suitability'] === 90);
    assert.throws(() => pick('no-such-preset'), /not defined/);
  });

  it('委譲計画が直接実行を 5 点以上上回らなければ直接実行（Mode A）を採用', () => {
    const base = twin(50, 'pa', 'pool-a');
    const choose = (suit: number) => {
      const other = twin(suit, 'pc', 'pool-c');
      return routeTask(input({
        routes: [base, other],
        quota: quotaOf(base, other),
        plans: [plan('direct', 'A', [impl(base)]), plan('delegate', 'C', [impl(other)], { contextContinuity: 100 })],
      }));
    };
    const close = choose(58); // +2.8 点
    assert.equal(close.selected?.plan.planId, 'direct');
    assert.ok(close.notes.some((n) => n.startsWith('direct-preferred')));
    assert.equal(choose(70).selected?.plan.planId, 'delegate'); // +7 点
  });

  it('切替ヒステリシス（+10 点未満は現行維持）・クールダウン（900 秒）・強制再計画', () => {
    const base = twin(50, 'pa', 'pool-a');
    const run = (suit: number, lastSwitchAt: string | null, baseRoute: RouterRoute = base) => {
      const other = twin(suit, 'pc', 'pool-c');
      return routeTask(input({
        routes: [baseRoute, other],
        quota: quotaOf(baseRoute, other),
        plans: [plan('current', 'A', [impl(baseRoute)]), plan('better', 'A', [impl(other)])],
        current: { planId: 'current', routeIds: [baseRoute.routeId], lastSwitchAt },
      }));
    };
    const small = run(70, iso(-3600)); // +7
    assert.equal(small.selected?.plan.planId, 'current');
    assert.ok(small.notes.some((n) => n.startsWith('switch-hysteresis')));
    assert.equal(run(90, iso(-3600)).selected?.plan.planId, 'better'); // +14
    const cooling = run(90, iso(-300));
    assert.equal(cooling.selected?.plan.planId, 'current');
    assert.ok(cooling.notes.includes('switch-cooldown: keep current plan'));
    // 現行がハードフィルタ不合格なら、ヒステリシス・クールダウンを適用せず再計画
    const broken = route('pa', 'model-pa', 'high', 'pool-a', { billing: { class: 'unknown', evidence: [], verifiedAt: iso(0) } });
    const forced = run(55, iso(-10), broken);
    assert.equal(forced.selected?.plan.planId, 'better');
    assert.ok(forced.notes.includes('forced-replan: current plan no longer passes hard filters'));
  });

  it('決定的タイブレーク: tieEpsilon 内なら contextContinuity → 現行 → planId 辞書順', () => {
    const a = twin(50, 'pa', 'pool-a');
    const b = twin(50, 'pb', 'pool-b');
    const same = [plan('plan-b', 'A', [impl(b)]), plan('plan-a', 'A', [impl(a)])];
    const q = quotaOf(a, b);
    for (let i = 0; i < 3; i += 1) assert.equal(routeTask(input({ routes: [a, b], plans: same, quota: q })).selected?.plan.planId, 'plan-a');
    assert.equal(
      routeTask(input({ routes: [a, b], plans: same, quota: q, current: { planId: 'plan-b', routeIds: [b.routeId], lastSwitchAt: null } })).selected?.plan.planId,
      'plan-b',
    );
    // +0.2 点でも tieEpsilon(0.5) 内なら contextContinuity の高い方
    const c = twin(52, 'pc', 'pool-c');
    const res = routeTask(input({
      routes: [a, c],
      quota: quotaOf(a, c),
      plans: [plan('x-cc100', 'A', [impl(a)]), plan('y-cc90', 'A', [impl(c)], { contextContinuity: 90 })],
    }));
    const scores = Object.fromEntries(res.scored.map((s) => [s.plan.planId, s.score]));
    assert.ok((scores['y-cc90'] ?? 0) > (scores['x-cc100'] ?? 0));
    assert.equal(res.selected?.plan.planId, 'x-cc100');
  });

  it('個人優先は通過候補間でのみ preferenceBonus（既定 3 点）を加える', () => {
    const a = twin(50, 'pa', 'pool-a');
    const b = twin(50, 'pb', 'pool-b');
    const res = routeTask(input({ routes: [a, b], quota: quotaOf(a, b), plans: [plan('plan-a', 'A', [impl(a)]), plan('plan-b', 'A', [impl(b)])], preferences: ['pool-b'] }));
    assert.equal(res.selected?.plan.planId, 'plan-b');
    assert.equal(res.selected?.components.preferenceBonus, 3);
    // 不合格ルートは優先しても選ばれない
    const bad = route('pb', 'model-pb', 'high', 'pool-b', { billing: { class: 'unknown', evidence: [], verifiedAt: iso(0) } });
    const res2 = routeTask(input({ routes: [a, bad], quota: quotaOf(a, bad), plans: [plan('plan-a', 'A', [impl(a)]), plan('plan-b', 'A', [impl(bad)])], preferences: ['pool-b'] }));
    assert.equal(res2.selected?.plan.planId, 'plan-a');
  });
});

// ---------------------------------------------------------------------------
// DecisionRecord・明示指定・永続化
// ---------------------------------------------------------------------------

describe('DecisionRecord・ユーザー明示指定', () => {
  const r = route('prov-a', 'model-a', 'high', 'pool-a');
  const other = route('prov-b', 'model-b', 'high', 'pool-b');
  const q = new Map([
    [r.routeId, okAssessment('pool-a', [['session', 80], ['weekly_all', 80]])],
    [other.routeId, { status: 'unknown', reason: 'stale:session', pools: [{ poolId: 'pool-b', planEpoch: 2, latestSnapshotId: 'snap-pool-b' }] } as RouteQuotaAssessment],
  ]);
  const plans = [plan('plan-a', 'A', [{ role: 'implement', route: r, est: [['session', 4], ['weekly_all', 1]] }]), plan('plan-b', 'A', [{ role: 'implement', route: other, est: [['session', 4], ['weekly_all', 1]] }])];

  it('選定結果はスキーマに適合し、希望・選定・実行（pending）・課金経路を区別して持つ。SQLite に保存できる', () => {
    const res = routeTask(input({ routes: [r, other], plans, quota: q }));
    DecisionRecordSchema.parse(res.decision);
    assert.equal(res.decision.outcome, 'selected');
    assert.deepEqual(res.decision.requested, { routeId: null, source: 'router' });
    assert.deepEqual(res.decision.selected?.routeIds, [r.routeId]);
    assert.equal(res.decision.executed, 'pending');
    assert.deepEqual(res.decision.billingPath, { class: 'subscription-verified', verification: 'verified', evidence: ['auth-status:subscription'] });
    assert.deepEqual(res.decision.planEpochs, { 'pool-a': 0 });
    assert.deepEqual(res.decision.exclusions, [{ routeId: other.routeId, filter: 'HF-6', reason: 'stale:session' }]);
    const storage = new SqliteStorage({ dbPath: ':memory:' });
    storage.runs.insert({ runId: 'run-u', status: 'RECEIVED', modifier: 'default', mode: null, policyVersion: 1, catalogVersion: null, replanCount: 0, summary: null, createdAt: iso(0), updatedAt: iso(0) });
    storage.decisions.insert(res.decision);
    DecisionRecordSchema.parse(storage.decisions.get('decision-u'));
    storage.close();
  });

  it('明示指定ルートが不合格なら黙って置換せず needs-approval（代替案は scored に残る）', () => {
    const res = routeTask(input({ routes: [r, other], plans, quota: q, requested: { routeId: other.routeId } }));
    assert.equal(res.outcome, 'needs-approval');
    assert.equal(res.decision.selected, null);
    assert.deepEqual(res.decision.requested, { routeId: other.routeId, source: 'user' });
    assert.equal(res.scored[0]?.plan.planId, 'plan-a');
    assert.ok(res.notes.some((n) => n.startsWith('requested-route-excluded: HF-6')));
  });

  it('候補 0 件は paused（課金経路・不明経路へ退避しない）', () => {
    const res = routeTask(input({ routes: [other], plans: [plans[1] as ExecutionPlanCandidate], quota: q }));
    assert.equal(res.outcome, 'paused');
    assert.equal(res.decision.selected, null);
    assert.deepEqual(res.decision.billingPath, { class: 'unknown', verification: 'unverified', evidence: [] });
    assert.match(res.decision.summary, /PAUSED/);
  });
});

// ---------------------------------------------------------------------------
// AO-005 §13 受入シナリオ
// ---------------------------------------------------------------------------

describe('シナリオ A: 低品質・課金・課金不明・不正スナップショット候補の拒否', () => {
  const { storage, quota } = manager();
  quota.registerPools([
    { poolId: 'pool-stale', requiredWindowIds: ['session', 'weekly_all'] },
    { poolId: 'pool-null', requiredWindowIds: ['primary', 'secondary'] },
    { poolId: 'pool-scoped', requiredWindowIds: ['session', 'weekly_all'] },
    { poolId: 'pool-fresh', requiredWindowIds: ['primary', 'secondary'] },
    { poolId: 'pool-review', requiredWindowIds: ['five_hour', 'weekly'] },
  ]);
  quota.ingestSnapshot(snapshot('pool-stale', [w('session', 70, { observedAt: iso(-900) }), w('weekly_all', 80, { observedAt: iso(-900) })], { observedAt: iso(-900) }));
  quota.ingestSnapshot(snapshot('pool-null', [w('primary', null, { observedAt: iso(-30) }), w('secondary', 75, { observedAt: iso(-30) })], { observedAt: iso(-30) }));
  quota.ingestSnapshot(snapshot('pool-scoped', [w('weekly_scoped', 80, { appliesToModels: ['model-c'], observedAt: iso(-30) })], { observedAt: iso(-30) }));
  quota.ingestSnapshot(snapshot('pool-fresh', [w('primary', 40, { observedAt: iso(-30) }), w('secondary', 75, { observedAt: iso(-30) })], { observedAt: iso(-30) }));
  quota.ingestSnapshot(snapshot('pool-review', [w('five_hour', 90), w('weekly', 90)]));

  const task: RouterTask = { kind: 'bugfix', risk: 'high', minTier: 3, requiredCapabilities: ['db'], invocation: 'interactive' };
  const R1 = route('prov-x', 'model-tier2', 'medium', 'pool-fresh', { tier: 2 });
  const R2 = route('prov-c-apikey', 'model-a', 'high', 'pool-stale', { billing: { class: 'paid-api', evidence: ['init.apiKeySource=api-key'], verifiedAt: iso(0) } });
  const R3 = route('prov-g', 'model-x', 'high', 'pool-review', { billing: { class: 'unknown', evidence: [], verifiedAt: null } });
  const R4 = route('prov-c', 'model-a', 'high', 'pool-stale');
  const R5 = route('prov-x', 'model-b', 'high', 'pool-null');
  const R6 = route('prov-c', 'model-c', 'high', 'pool-scoped');
  const R7 = route('prov-x', 'model-b', 'xhigh', 'pool-fresh');
  const REV = route('prov-r', 'model-r', 'high', 'pool-review');
  const routes = [R1, R2, R3, R4, R5, R6, R7, REV];
  const est2 = (r: RouterRoute): Array<[string, number]> =>
    r.usagePool.accountPoolId === 'pool-fresh' || r.usagePool.accountPoolId === 'pool-null' ? [['primary', 6], ['secondary', 2]] : r.usagePool.accountPoolId === 'pool-review' ? [['five_hour', 6], ['weekly', 2]] : [['session', 6], ['weekly_all', 2]];
  const plans = routes
    .filter((r) => r !== REV)
    .map((r) => plan(`plan-${r.routeId}`, 'A', [{ role: 'implement', route: r, est: est2(r) }, { role: 'review', route: REV, est: [['five_hour', 1], ['weekly', 1]] }]));

  it('R1〜R6 はそれぞれの理由で除外され、R7 のみがソフトスコアへ進み選定される', () => {
    const res = routeTask(input({ task, routes, plans, quota: assessMap(quota, routes) }));
    const byRoute = Object.fromEntries(res.exclusions.map((e) => [e.routeId, `${e.filter}:${e.reason}`]));
    assert.deepEqual(byRoute, {
      [R1.routeId]: 'HF-5:below-min-tier',
      [R2.routeId]: 'HF-2:billing-paid-api-not-allowed',
      [R3.routeId]: 'HF-2:billing-unknown',
      [R4.routeId]: 'HF-6:stale:session',
      [R5.routeId]: 'HF-6:null-remaining:primary',
      [R6.routeId]: 'HF-6:required-window-missing:session',
    });
    assert.equal(res.outcome, 'selected');
    assert.deepEqual(res.scored.map((s) => s.plan.planId), [`plan-${R7.routeId}`]);
    assert.deepEqual(res.selected?.routeIds, [R7.routeId, REV.routeId]);
    // R7: 40−6=34 ≥ 10、75−2=73 ≥ 10、バンド conserve
    assert.equal(pressureBand(40, policy.quota.pressureBands), 'conserve');
    DecisionRecordSchema.parse(res.decision);
  });

  it('allowPaidApi: true でも R3（課金不明）は除外され、R7 も無ければ PAUSED', () => {
    const permissive = { ...policy, allowPaidApi: true };
    const res = routeTask(input({ task, policy: permissive, routes, plans: plans.filter((p) => !p.planId.includes(R7.routeId)), quota: assessMap(quota, routes) }));
    assert.equal(res.outcome, 'paused');
    assert.ok(res.exclusions.some((e) => e.routeId === R3.routeId && e.reason === 'billing-unknown'));
    storage.close();
  });
});

describe('シナリオ B: リセット直前 / 直後（安全バッファは縮めず、リセット後は再取得まで unknown）', () => {
  const { storage, quota, clock } = manager();
  quota.registerPools([{ poolId: 'pool-b', requiredWindowIds: ['primary', 'secondary'] }]);
  quota.ingestSnapshot(
    snapshot('pool-b', [w('primary', 14, { observedAt: iso(-30), resetsAt: iso(600), durationMinutes: 300 }), w('secondary', 60, { observedAt: iso(-30) })], { observedAt: iso(-30) }),
  );
  // 課金証拠は判定時点で再確認したもの（古い証拠は HF-2 で別途除外される）
  const routeAt = () => route('prov-x', 'model-b', 'high', 'pool-b', { billing: { class: 'subscription-verified', evidence: ['login-status'], verifiedAt: new Date(clock.t).toISOString() } });
  const run = (upper: number) => {
    const r = routeAt();
    return routeTask(input({ now: new Date(clock.t), routes: [r], quota: assessMap(quota, [r]), plans: [plan('p', 'A', [{ role: 'implement', route: r, est: [['primary', upper], ['secondary', 1]] }])] }));
  };

  it('00:00 残 14: 予測 6 は insufficient:primary（14−6=8<10）、予測 3 は許可（11≥10）', () => {
    const six = run(6);
    assert.equal(six.outcome, 'paused');
    assert.deepEqual(six.exclusions.map((e) => e.reason), ['insufficient:primary']);
    assert.equal(pressureBand(14, policy.quota.pressureBands), 'preserve');
    const three = run(3);
    assert.equal(three.outcome, 'selected');
    // resetProximity は quotaOpportunity を上げるが、ハードフィルタのバッファは不変
    assert.ok((three.selected?.components.quotaOpportunity ?? 0) >= 0);
  });

  it('00:11（リセット 1 分後）キャッシュ上の残 14 は reset-passed-unobserved → 再取得成功で許可', () => {
    // U-5（鮮度）は U-6 より先に評価されるため、リセット直前（00:09:50）の新鮮な観測をキャッシュに持たせる
    clock.t = T0 + 590_000;
    quota.ingestSnapshot(
      snapshot('pool-b', [w('primary', 14, { observedAt: iso(590), resetsAt: iso(600), durationMinutes: 300 }), w('secondary', 60, { observedAt: iso(590) })], { observedAt: iso(590) }),
    );
    clock.t = T0 + 660_000;
    const passed = run(6);
    assert.equal(passed.outcome, 'paused');
    assert.deepEqual(passed.exclusions.map((e) => e.reason), ['reset-passed-unobserved:primary']);
    quota.ingestSnapshot(snapshot('pool-b', [w('primary', 98, { observedAt: iso(660), resetsAt: iso(660 + 5 * 3600) }), w('secondary', 60, { observedAt: iso(660) })], { observedAt: iso(660) }));
    assert.equal(run(6).outcome, 'selected');
    storage.close();
  });
});

describe('シナリオ C（Router 側）: plan-change-pending のプールは新規割当対象外', () => {
  it('プラン変更検出後は HF-6 pool-plan-change-pending で除外され、新観測で復帰する', () => {
    const { storage, quota, clock } = manager();
    quota.registerPools([{ poolId: 'pool-c', requiredWindowIds: ['session', 'weekly_all'] }]);
    quota.ingestSnapshot(snapshot('pool-c', [w('session', 60), w('weekly_all', 70)], { identity: 'plan-large' }));
    const r = route('prov-c', 'model-a', 'high', 'pool-c');
    const plans = [plan('p', 'A', [{ role: 'implement', route: r, est: [['session', 4], ['weekly_all', 2]] }])];
    clock.t = T0 + 10_000;
    quota.reportPlanChange('pool-c', { newPlanIdentity: null });
    const pending = routeTask(input({ now: new Date(clock.t), routes: [r], plans, quota: assessMap(quota, [r]) }));
    assert.deepEqual(pending.exclusions.map((e) => `${e.filter}:${e.reason}`), ['HF-6:pool-plan-change-pending']);
    assert.equal(pending.decision.planEpochs['pool-c'], 1);
    // 新プランの識別を伴う full 観測で復帰
    clock.t = T0 + 20_000;
    const resumed = quota.ingestSnapshot(snapshot('pool-c', [w('session', 30, { observedAt: iso(20) }), w('weekly_all', 35, { observedAt: iso(20) })], { observedAt: iso(20), identity: 'plan-small' }));
    assert.equal(resumed.lifecycle, 'active');
    assert.equal(routeTask(input({ now: new Date(clock.t), routes: [r], plans, quota: assessMap(quota, [r]) })).outcome, 'selected');
    storage.close();
  });
});

describe('シナリオ D: 同一モデルを 2 経路・2 プールで独立評価', () => {
  const { storage, quota } = manager();
  quota.registerPools([
    { poolId: 'pool-d1', requiredWindowIds: ['session', 'weekly_all'] },
    { poolId: 'pool-d2', requiredWindowIds: ['five_hour', 'weekly'] },
    { poolId: 'pool-d3', requiredWindowIds: ['five_hour', 'weekly'] },
  ]);
  quota.ingestSnapshot(snapshot('pool-d1', [w('session', 45), w('weekly_all', 8)]));
  quota.ingestSnapshot(snapshot('pool-d2', [w('five_hour', 70), w('weekly', 80)]));
  quota.ingestSnapshot(snapshot('pool-d3', [w('five_hour', 90), w('weekly', 95)]));
  // 同じ modelId を別プロバイダー経路で提供（modelId だけで統合しない）
  const first = route('prov-1p', 'model-shared', 'high', 'pool-d1', { invocations: ['interactive', 'unattended'] });
  const third = route('prov-3p', 'model-shared', 'high', 'pool-d2');
  const other = route('prov-3p', 'model-g', 'high', 'pool-d3');
  const routes = [first, third, other];
  const plans = [
    plan('plan-1p', 'A', [{ role: 'implement', route: first, est: [['session', 5], ['weekly_all', 2]] }]),
    plan('plan-3p', 'A', [{ role: 'implement', route: third, est: [['five_hour', 5], ['weekly', 2]] }]),
    plan('plan-g', 'A', [{ role: 'implement', route: other, est: [['five_hour', 5], ['weekly', 2]] }]),
  ];

  it('1P 経路は band-stop:weekly_all で除外、同一モデルの 3P 経路と別モデル経路は独立に通過', () => {
    const res = routeTask(input({ routes, plans, quota: assessMap(quota, routes) }));
    assert.deepEqual(res.exclusions.map((e) => [e.routeId, e.filter, e.reason]), [[first.routeId, 'HF-6', 'band-stop:weekly_all']]);
    assert.deepEqual(res.scored.map((s) => s.plan.planId).sort(), ['plan-3p', 'plan-g']);
    assert.notEqual(first.routeId, third.routeId);
    // 1P の失敗除外は 3P（同一モデル）に波及しない
    const failed = routeTask(input({ routes, plans: [plans[1] as ExecutionPlanCandidate], quota: assessMap(quota, routes), failureExclusions: { routeIds: [first.routeId], poolIds: ['pool-d1'] } }));
    assert.equal(failed.outcome, 'selected');
  });

  it('unattended 要求では interactive 限定の 3P 経路は HF-3 で除外（残量・課金が十分でも）', () => {
    const res = routeTask(input({ routes, plans, quota: assessMap(quota, routes), task: { ...NORMAL_TASK, invocation: 'unattended' } }));
    assert.equal(res.outcome, 'paused');
    const byRoute = Object.fromEntries(res.exclusions.map((e) => [e.routeId, `${e.filter}:${e.reason}`]));
    assert.equal(byRoute[third.routeId], 'HF-3:invocation-not-permitted:unattended');
    assert.equal(byRoute[other.routeId], 'HF-3:invocation-not-permitted:unattended');
    assert.equal(byRoute[first.routeId], 'HF-6:band-stop:weekly_all');
    storage.close();
  });
});

describe('シナリオ E: 使用枠不明・/usage JSON 破損（推測しない・手動入力 + 明示承認の限定実行）', () => {
  const { storage, quota } = manager();
  quota.registerPools([{ poolId: 'pool-e', requiredWindowIds: ['session', 'weekly_all'] }]);
  quota.ingestSnapshot(snapshot('pool-e', [w('session', 70, { observedAt: iso(-600) }), w('weekly_all', 80, { observedAt: iso(-600) })], { observedAt: iso(-600) }));
  const invalid = quota.ingestSnapshot(snapshot('pool-e', [], { observedAt: iso(-10), invalid: true }));
  const r = route('prov-c', 'model-a', 'high', 'pool-e');
  const plans = [plan('p', 'A', [{ role: 'implement', route: r, est: [['session', 5], ['weekly_all', 2]] }])];
  const manualWindows: QuotaWindow[] = [
    { ...w('session', 50, { source: 'manual', confidence: 'estimated' }), poolId: 'pool-e' },
    { ...w('weekly_all', 60, { source: 'manual', confidence: 'estimated' }), poolId: 'pool-e' },
  ];

  it('不正スナップショットは既存窓を消さず、有効な窓がなければ U-1 schema-invalid → PAUSED', () => {
    assert.equal(invalid.accepted, true);
    assert.equal(storage.quota.listWindows(['pool-e']).length, 2);
    const res = routeTask(input({ routes: [r], plans, quota: assessMap(quota, [r]) }));
    assert.equal(res.outcome, 'paused');
    assert.deepEqual(res.exclusions.map((e) => e.reason), ['schema-invalid']);
  });

  it('範囲外値（"11%" 相当の破損値）は残量不明として保存し、推測で埋めない', () => {
    const broken = quota.ingestSnapshot({ ...snapshot('pool-e', [w('session', 50), w('weekly_all', 60)]), windows: [{ ...w('session', 50), poolId: 'pool-e', remainingPercent: 111 }, { ...w('weekly_all', 60), poolId: 'pool-e' }] });
    assert.ok(broken.errors.includes('out-of-range:session'));
    const a = quota.assessRoute(r, r.usagePool);
    assert.deepEqual([a.status, a.status === 'ok' ? '' : a.reason], ['unknown', 'null-remaining:session']);
  });

  it('手動入力窓のみでは needs-approval、明示承認ありで限定実行（バンドは 1 段保守側）', () => {
    const manual = new Map([[r.routeId, quota.assessRouteWithManualWindows(r, r.usagePool, manualWindows)]]);
    assert.equal(manual.get(r.routeId)?.status, 'ok');
    const pending = routeTask(input({ routes: [r], plans, quota: assessMap(quota, [r]), limitedExecution: { approved: false, assessments: manual } }));
    assert.equal(pending.outcome, 'needs-approval');
    const approved = routeTask(input({ routes: [r], plans, quota: assessMap(quota, [r]), limitedExecution: { approved: true, approvalRef: 'approval-1', assessments: manual } }));
    assert.equal(approved.outcome, 'selected');
    assert.equal(approved.selected?.limited, true);
    assert.equal(pressureBand(50, policy.quota.pressureBands, 'estimated'), 'preserve');
    // 課金が subscription-verified でなければ限定実行の対象外
    const unverified = route('prov-c', 'model-a', 'high', 'pool-e', { billing: { class: 'paid-api', evidence: ['api-key-env:TEST'], verifiedAt: iso(0), budgetCapConfigured: true } });
    const denied = routeTask(input({ policy: { ...policy, allowPaidApi: true }, routes: [unverified], plans, quota: assessMap(quota, [unverified]), limitedExecution: { approved: true, assessments: manual } }));
    assert.equal(denied.outcome, 'paused');
  });

  it('手動窓の不正値（source / confidence 違反）は使わない', () => {
    const bad = quota.assessRouteWithManualWindows(r, r.usagePool, [{ ...w('session', 50), poolId: 'pool-e' }, { ...w('weekly_all', 60), poolId: 'pool-e' }]);
    assert.deepEqual([bad.status, bad.status === 'ok' ? '' : bad.reason], ['unknown', 'manual-window-invalid']);
    storage.close();
  });
});

// ---------------------------------------------------------------------------
// 設定・診断フック
// ---------------------------------------------------------------------------

describe('設定からのプール登録・重複警告フック', () => {
  it('プール ID と必須窓はユーザー設定（models.example.yaml）から読み込む', () => {
    const models = loadModelsConfig(join(repoRoot, 'config', 'models.example.yaml'));
    const regs = poolRegistrationsFromConfig(models);
    assert.equal(regs.length, models.pools.length);
    const { storage, quota } = manager();
    quota.registerPools(regs);
    for (const p of models.pools) assert.deepEqual(quota.getPool(p.id)?.requiredWindowIds, p.requiredWindowIds);
    storage.close();
  });

  it('別インスタンス・別プールで同一値・同一 resetsAt の窓は「同一アカウントの可能性」を警告（自動統合しない）', () => {
    const warnings = detectDuplicatePoolRisk([
      { providerInstanceId: 'prov-a', poolId: 'pool-1', windows: [{ windowId: 'session', remainingPercent: 42, resetsAt: iso(3600) }, { windowId: 'weekly', remainingPercent: 80, resetsAt: iso(86400) }] },
      { providerInstanceId: 'prov-a-remote', poolId: 'pool-2', windows: [{ windowId: 'five_hour', remainingPercent: 42, resetsAt: iso(3600) }] },
      { providerInstanceId: 'prov-b', poolId: 'pool-3', windows: [{ windowId: 'session', remainingPercent: 42, resetsAt: iso(7200) }] },
    ]);
    assert.equal(warnings.length, 1);
    assert.deepEqual(warnings[0]?.poolIds, ['pool-1', 'pool-2']);
    assert.deepEqual(warnings[0]?.matchingWindows, ['session']);
    assert.deepEqual(detectDuplicatePoolRisk([]), []);
  });
});

// ---------------------------------------------------------------------------
// AO-008 独立レビュー Wave 2B の回帰（H2 / H6 / H8 / M1 / M2 / M3 / M6 / L1）
// ---------------------------------------------------------------------------

describe('独立レビュー回帰: 課金証拠の共通契約（H2 / M1）', () => {
  const ev = ['auth-status:subscription'];
  it('区分の欠落・未知の区分・evidence 欠落・未知フィールドは billing-invalid、未来の確認時刻は billing-evidence-future', () => {
    const cases: Array<[unknown, string | null]> = [
      [{ class: 'subscription-verified', verifiedAt: iso(0), evidence: ev }, null],
      [{ class: 'api', verifiedAt: iso(0), evidence: ev }, 'billing-invalid'],
      [{ verifiedAt: iso(0), evidence: ev }, 'billing-invalid'],
      [{ class: 'subscription-verified', verifiedAt: iso(0) }, 'billing-invalid'],
      [{ class: 'subscription-verified', verifiedAt: iso(0), evidence: ev, extra: 'x' }, 'billing-invalid'],
      [{ class: 'subscription-verified', verifiedAt: 'yesterday', evidence: ev }, 'billing-invalid'],
      [null, 'billing-invalid'],
      [{ class: 'subscription-verified', verifiedAt: iso(86_400), evidence: ev }, 'billing-evidence-future'],
      [{ class: 'subscription-verified', verifiedAt: new Date(T0 + 1).toISOString(), evidence: ev }, 'billing-evidence-future'],
    ];
    for (const [billing, reason] of cases) assert.equal(billingRejectReason(billing, policy, NOW), reason, JSON.stringify(billing));
  });

  it('Router も同じ契約で検証する（不正区分は HF-2 billing-invalid、未来時刻は HF-2 billing-evidence-future）', () => {
    const bad = route('prov-a', 'model-a', 'high', 'pool-a', { billing: { class: 'api', evidence: ev, verifiedAt: iso(0) } as unknown as RouterRoute['billing'] });
    const future = route('prov-a', 'model-a', 'high', 'pool-a', { billing: { class: 'subscription-verified', evidence: ev, verifiedAt: iso(86_400) } });
    for (const [r, reason] of [[bad, 'billing-invalid'], [future, 'billing-evidence-future']] as const) {
      const res = routeTask(input({ routes: [r], plans: [plan('p', 'A', [{ role: 'implement', route: r, est: [['session', 4]] }])], quota: new Map([[r.routeId, okAssessment('pool-a', [['session', 80]])]]) }));
      assert.equal(res.outcome, 'paused');
      assert.deepEqual(res.exclusions.map((e) => `${e.filter}:${e.reason}`), [`HF-2:${reason}`]);
    }
  });
});

describe('独立レビュー回帰: 空 appliesToModels は全モデルへ保守適用（H6）', () => {
  it('scopeKeyOf([]) は全モデル（*）、空配列の scoped 窓はどのモデルにも適用される', () => {
    assert.equal(scopeKeyOf([]), '*');
    assert.equal(windowAppliesToModel({ scope: 'model', appliesToModels: [] }, 'model-o'), true);
    const a = assessRouteQuota({
      modelId: 'model-o',
      usagePool: { accountPoolId: 'p', modelScopedPoolIds: [] },
      pools: new Map([['p', poolState('p', ['session'])]]),
      windows: [stored('p', 'session', 60), stored('p', 'weekly_scoped', 5, { scope: 'model', appliesToModels: [] })],
      now: NOW,
      quota: policy.quota,
    });
    assert.equal(a.status, 'ok');
    assert.deepEqual(a.status === 'ok' ? a.windows.map((w) => [w.windowId, w.key.scopeKey]) : [], [['session', '*'], ['weekly_scoped', '*']]);
  });

  it('現在の epoch で full スナップショットを一度も取り込んでいない契約共有プールは判定しない（部分イベントのみ）', () => {
    const a = assessRouteQuota({
      modelId: 'model-o',
      usagePool: { accountPoolId: 'p', modelScopedPoolIds: [] },
      pools: new Map([['p', poolState('p', ['session'], { lastFullObservedAt: null })]]),
      windows: [stored('p', 'session', 60)],
      now: NOW,
      quota: policy.quota,
    });
    assert.deepEqual([a.status, a.status === 'ok' ? '' : a.reason], ['unknown', 'required-window-missing:(no-full-snapshot)']);
  });
});

describe('独立レビュー回帰: 消費推定の実行時スキーマと routeId 一致（M3）', () => {
  const keys = [windowKeyOf({ poolId: 'p', windowId: 'session' })];
  const entry = { poolId: 'p', windowId: 'session', lowerPercent: 1, expectedPercent: 2, upperPercent: 3 };
  const base = { routeId: 'prov-a::model-a::high', basis: 'prior', sampleSize: 0, perWindow: [entry] };
  it('basis・sampleSize・routeId の欠落や不正型・未知語彙を拒否し、予約ルートと異なる routeId を拒否する', () => {
    assert.equal(validateConsumptionEstimate(base, keys, 'prov-a::model-a::high').ok, true);
    const cases: Array<[unknown, string]> = [
      [{ ...base, basis: undefined }, 'estimate-invalid:basis'],
      [{ ...base, basis: 'guess' }, 'estimate-invalid:basis'],
      [{ ...base, basis: ['prior'] }, 'estimate-invalid:basis'],
      [{ ...base, sampleSize: -1 }, 'estimate-invalid:sampleSize'],
      [{ ...base, sampleSize: 1.5 }, 'estimate-invalid:sampleSize'],
      [{ ...base, sampleSize: '3' }, 'estimate-invalid:sampleSize'],
      [{ ...base, routeId: undefined }, 'estimate-invalid:routeId'],
      [{ ...base, routeId: 42 }, 'estimate-invalid:routeId'],
      [{ ...base, routeId: 'prov-b::model-a::high' }, 'estimate-route-mismatch'],
    ];
    for (const [raw, reason] of cases) {
      const r = validateConsumptionEstimate(JSON.parse(JSON.stringify(raw)) as unknown, keys, 'prov-a::model-a::high');
      assert.deepEqual(r, { ok: false, reasons: [reason] }, JSON.stringify(raw));
    }
  });

  it('Router: ステップの推定 routeId がステップのルートと異なれば HF-6 estimate-route-mismatch', () => {
    const r = route('prov-a', 'model-a', 'high', 'pool-a');
    const other = route('prov-b', 'model-a', 'high', 'pool-a');
    const p = plan('p', 'A', [{ role: 'implement', route: r, est: [['session', 4]] }]);
    const step = p.steps[0] as ExecutionPlanCandidate['steps'][number];
    const wrong: ExecutionPlanCandidate = { ...p, steps: [{ ...step, estimate: { ...step.estimate, routeId: other.routeId } }] };
    const res = routeTask(input({ routes: [r], plans: [wrong], quota: new Map([[r.routeId, okAssessment('pool-a', [['session', 80]])]]) }));
    assert.deepEqual(res.exclusions.map((e) => `${e.filter}:${e.reason}`), ['HF-6:estimate-route-mismatch']);
  });
});

describe('独立レビュー回帰: QuotaRefreshCoordinator のインスタンス・アカウント単位分離（M2）', () => {
  const quota = policy.quota;
  it('同じ sourceId の別アカウント 2 件は同時取得しても single-flight・TTL・バックオフが混線しない', async () => {
    const clock = { t: T0 };
    const sunk: Array<[string, string]> = [];
    const coordinator = new QuotaRefreshCoordinator({ quota, sink: (snaps, key) => sunk.push([key, snaps[0]?.poolId ?? '']), now: () => new Date(clock.t) });
    let releaseA: (v: PoolSnapshot[]) => void = () => {};
    let callsB = 0;
    const a: QuotaSource = { sourceId: 'same-provider', instanceKey: 'pool-a', fetchSnapshots: () => new Promise((r) => (releaseA = r)) };
    const b: QuotaSource = {
      sourceId: 'same-provider',
      instanceKey: 'pool-b',
      fetchSnapshots: () => {
        callsB += 1;
        return Promise.reject(new Error('account b failed'));
      },
    };
    const pa = coordinator.refresh(a);
    const pb = coordinator.refresh(b);
    assert.notEqual(pa, pb, 'different accounts must not share the in-flight fetch');
    releaseA([snapshot('pool-a', [w('session', 50)])]);
    const [ra, rb] = await Promise.all([pa, pb]);
    assert.equal(ra.status, 'fetched');
    assert.equal(ra.status === 'fetched' ? ra.snapshots[0]?.poolId : '', 'pool-a');
    assert.equal(rb.status, 'failed');
    assert.equal(callsB, 1);
    assert.equal(coordinator.isFresh(a), true);
    assert.equal(coordinator.isFresh(b), false);
    assert.equal(coordinator.state(a).consecutiveFailures, 0);
    assert.equal(coordinator.state(b).consecutiveFailures, 1);
    // sink にはインスタンス単位のソースキーが渡る（B は例外なので sink に到達しない）
    assert.notEqual(quotaSourceKey(a), quotaSourceKey(b));
    assert.deepEqual(sunk, [[quotaSourceKey(a), 'pool-a']]);
    // A は TTL 内 → cached、B はバックオフ中 → 取得しない（他方の状態に引きずられない）
    clock.t = T0 + 30_000;
    assert.equal((await coordinator.ensureFresh(a)).status, 'cached');
    assert.equal((await coordinator.refresh(b)).status, 'skipped-min-interval');
  });

  it('同じソースキーを別オブジェクトが使うと、他方の取得結果を流用せず QuotaSourceKeyConflict で失敗する', async () => {
    const coordinator = new QuotaRefreshCoordinator({ quota, sink: () => {}, now: () => NOW });
    let release: (v: PoolSnapshot[]) => void = () => {};
    const first: QuotaSource = { sourceId: 'same-provider', fetchSnapshots: () => new Promise((r) => (release = r)) };
    const impostor: QuotaSource = { sourceId: 'same-provider', fetchSnapshots: () => Promise.resolve([snapshot('pool-x', [w('session', 99)])]) };
    const pending = coordinator.refresh(first);
    const conflict = await coordinator.refresh(impostor);
    assert.equal(conflict.status, 'failed');
    assert.equal(conflict.status === 'failed' ? conflict.error.name : '', 'QuotaSourceKeyConflict');
    release([snapshot('pool-a', [w('session', 50)])]);
    assert.equal((await pending).status, 'fetched');
  });
});

describe('独立レビュー回帰: Router の品質下限・明示指定・runtimeMode・HF 順序・循環計画（H8 / M6 / L1）', () => {
  const impl = route('prov-a', 'model-a', 'high', 'pool-a');
  const reviewer = route('prov-b', 'model-r', 'high', 'pool-b');
  const alt = route('prov-c', 'model-c', 'high', 'pool-c', { suitability: 95 });
  const quotaFor = (...rs: RouterRoute[]) => new Map(rs.map((r) => [r.routeId, okAssessment(r.usagePool.accountPoolId ?? 'none', [['session', 80], ['weekly_all', 80]])]));
  const direct = (r: RouterRoute, id = `plan-${r.routeId}`) => plan(id, 'A', [{ role: 'implement', route: r, est: [['session', 4], ['weekly_all', 1]] }]);
  const reasonOf = (res: ReturnType<typeof routeTask>) => res.exclusions.map((x) => `${x.filter}:${x.reason}`);

  it('H8-1: high / critical は independentReviewRequired: false でも独立レビュー必須（Mode A 単独計画は選定不可）', () => {
    for (const risk of ['high', 'critical'] as const) {
      const res = routeTask(input({ task: { ...NORMAL_TASK, risk, independentReviewRequired: false }, routes: [impl], plans: [direct(impl)], quota: quotaFor(impl) }));
      assert.equal(res.outcome, 'paused', risk);
      assert.deepEqual(reasonOf(res), ['HF-5:below-quality-floor:independent-review-missing']);
    }
    const withReview = plan('rev', 'A', [
      { role: 'implement', route: impl, est: [['session', 4], ['weekly_all', 1]] },
      { role: 'review', route: reviewer, est: [['session', 1], ['weekly_all', 1]] },
    ]);
    const ok = routeTask(input({ task: { ...NORMAL_TASK, risk: 'high', independentReviewRequired: false }, routes: [impl, reviewer], plans: [withReview], quota: quotaFor(impl, reviewer) }));
    assert.equal(ok.outcome, 'selected');
  });

  it('H8-2: 有効な明示指定ルートは、より高スコアの別ルートへ乗り換えずに採用する', () => {
    const base = routeTask(input({ routes: [impl, alt], plans: [direct(impl), direct(alt)], quota: quotaFor(impl, alt) }));
    assert.equal(base.selected?.routeIds[0], alt.routeId, 'without a request the higher-scoring route wins');
    const res = routeTask(input({ routes: [impl, alt], plans: [direct(impl), direct(alt)], quota: quotaFor(impl, alt), requested: { routeId: impl.routeId } }));
    assert.equal(res.outcome, 'selected');
    assert.deepEqual(res.selected?.routeIds, [impl.routeId]);
  });

  it('H8-2: 未登録・残量不足の明示指定は代替を自動確定せず needs-approval（代替は提案のみ）', () => {
    const unregistered = routeTask(input({ routes: [impl], plans: [direct(impl)], quota: quotaFor(impl), requested: { routeId: 'prov-z::model-z::high' } }));
    assert.equal(unregistered.outcome, 'needs-approval');
    assert.equal(unregistered.decision.selected, null);
    assert.ok(unregistered.notes.includes('requested-route-unregistered'));
    assert.ok(unregistered.notes.includes(`alternative-proposed: plan-${impl.routeId}`));

    const tight = new Map([...quotaFor(alt), [impl.routeId, okAssessment('pool-a', [['session', 12], ['weekly_all', 80]])]]);
    const insufficient = routeTask(input({ routes: [impl, alt], plans: [direct(impl), direct(alt)], quota: tight, requested: { routeId: impl.routeId } }));
    assert.equal(insufficient.outcome, 'needs-approval');
    assert.equal(insufficient.selected, null);
    assert.ok(insufficient.notes.some((n) => n.startsWith('requested-route-no-passing-plan: HF-6 insufficient:session')), insufficient.notes.join());
  });

  it('H8-3: runtimeMode を要するタスクで対応 runtimeMode が未設定（未確認）のルートは HF-4 で除外', () => {
    const res = routeTask(input({ task: { ...NORMAL_TASK, runtimeMode: 'workspace-write' }, routes: [impl], plans: [direct(impl)], quota: quotaFor(impl) }));
    assert.deepEqual(reasonOf(res), ['HF-4:runtime-mode-unverified']);
    const declared = route('prov-a', 'model-a', 'high', 'pool-a', { runtimeModes: ['workspace-write'] });
    assert.equal(routeTask(input({ task: { ...NORMAL_TASK, runtimeMode: 'workspace-write' }, routes: [declared], plans: [direct(declared)], quota: quotaFor(declared) })).outcome, 'selected');
  });

  it('M6: 前段（HF-5 独立レビュー・HF-6 残量不足）は後段（HF-7 失敗除外）より先に評価・記録される', () => {
    const high = { ...NORMAL_TASK, risk: 'high' as const };
    // ルート単位では HF-7（失敗除外）でも、計画は HF-5（独立レビュー欠落）で先に不合格として記録される
    const failed = routeTask(input({ task: high, routes: [impl], plans: [direct(impl)], quota: quotaFor(impl), failureExclusions: { routeIds: [impl.routeId] } }));
    assert.deepEqual(reasonOf(failed), ['HF-5:below-quality-floor:independent-review-missing', 'HF-7:route-failure-excluded']);

    // HF-6（同一窓への合算上側推定の不足）も HF-7（試行上限）より先
    const twoSteps = plan('two', 'A', [
      { role: 'implement', route: impl, est: [['session', 40], ['weekly_all', 1]] },
      { role: 'review', route: impl, est: [['session', 40], ['weekly_all', 1]] },
    ]);
    const res = routeTask(input({ routes: [impl], plans: [twoSteps], quota: quotaFor(impl), retryBudget: { attemptsExhausted: true } }));
    assert.deepEqual(reasonOf(res), ['HF-6:insufficient:session', 'HF-7:attempts-exhausted']);
  });

  it('L1: 自己依存・循環・存在しない依存先・重複ステップを含む計画は Infinity で通さず計画不正として除外', () => {
    const good = direct(impl, 'good');
    const s0 = good.steps[0] as ExecutionPlanCandidate['steps'][number];
    const mk = (id: string, steps: ExecutionPlanCandidate['steps']): ExecutionPlanCandidate => ({ ...good, planId: id, steps });
    const cases: Array<[ExecutionPlanCandidate, string]> = [
      [mk('self', [{ ...s0, dependsOn: [s0.stepId] }]), 'plan-invalid:self-dependency'],
      [mk('missing', [{ ...s0, dependsOn: ['nope'] }]), 'plan-invalid:missing-dependency'],
      [mk('dup', [s0, { ...s0 }]), 'plan-invalid:duplicate-step'],
      [mk('cycle', [{ ...s0, stepId: 'x', dependsOn: ['y'] }, { ...s0, stepId: 'y', dependsOn: ['z'] }, { ...s0, stepId: 'z', dependsOn: ['x'] }]), 'plan-invalid:cycle'],
    ];
    assert.equal(planGraphReason(good), null);
    for (const [p, reason] of cases) {
      assert.equal(planGraphReason(p), reason, p.planId);
      const res = routeTask(input({ routes: [impl], plans: [p], quota: quotaFor(impl) }));
      assert.equal(res.outcome, 'paused', p.planId);
      assert.deepEqual(reasonOf(res), [`HF-1:${reason}`]);
    }
    // 正常な計画と並べても不正な計画は候補に残らない
    const mixed = routeTask(input({ routes: [impl], plans: [cases[3]?.[0] as ExecutionPlanCandidate, good], quota: quotaFor(impl) }));
    assert.equal(mixed.selected?.plan.planId, 'good');
    assert.deepEqual(mixed.decision.candidates.find((c) => c.planId === 'cycle')?.score, null);
  });

  it('R2-5 (H8): 独立レビューが実装より先に実行される計画・依存関係のない計画は HF-5 で除外し、実装完了後に依存する計画のみ通す', () => {
    const revFirst: ExecutionPlanCandidate = {
      planId: 'rev-before-impl',
      mode: 'E',
      maxConcurrentChildren: 1,
      steps: [
        { stepId: 's-rev', role: 'review', routeId: reviewer.routeId, estimate: estimate(reviewer, 'pool-b', [['session', 1], ['weekly_all', 1]]), expectedMinutes: 5, dependsOn: [] },
        { stepId: 's-impl', role: 'implement', routeId: impl.routeId, estimate: estimate(impl, 'pool-a', [['session', 4], ['weekly_all', 1]]), expectedMinutes: 10, dependsOn: ['s-rev'] },
      ],
    };
    const revParallel: ExecutionPlanCandidate = {
      planId: 'rev-no-dep',
      mode: 'E',
      maxConcurrentChildren: 2,
      steps: [
        { stepId: 's-impl', role: 'implement', routeId: impl.routeId, estimate: estimate(impl, 'pool-a', [['session', 4], ['weekly_all', 1]]), expectedMinutes: 10, dependsOn: [] },
        { stepId: 's-rev', role: 'review', routeId: reviewer.routeId, estimate: estimate(reviewer, 'pool-b', [['session', 1], ['weekly_all', 1]]), expectedMinutes: 5, dependsOn: [] },
      ],
    };
    const revModeAFirst: ExecutionPlanCandidate = { ...revFirst, planId: 'mode-a-rev-first', mode: 'A', maxConcurrentChildren: 0 };
    const revTransitive: ExecutionPlanCandidate = {
      planId: 'impl-integrate-rev',
      mode: 'E',
      maxConcurrentChildren: 1,
      steps: [
        { stepId: 's-impl', role: 'implement', routeId: impl.routeId, estimate: estimate(impl, 'pool-a', [['session', 4], ['weekly_all', 1]]), expectedMinutes: 10, dependsOn: [] },
        { stepId: 's-int', role: 'integrate', routeId: impl.routeId, estimate: estimate(impl, 'pool-a', [['session', 1], ['weekly_all', 1]]), expectedMinutes: 3, dependsOn: ['s-impl'] },
        { stepId: 's-rev', role: 'review', routeId: reviewer.routeId, estimate: estimate(reviewer, 'pool-b', [['session', 1], ['weekly_all', 1]]), expectedMinutes: 5, dependsOn: ['s-int'] },
      ],
    };
    for (const bad of [revFirst, revParallel, revModeAFirst]) {
      const res = routeTask(input({ task: { ...NORMAL_TASK, risk: 'critical' }, routes: [impl, reviewer], plans: [bad], quota: quotaFor(impl, reviewer) }));
      assert.equal(res.outcome, 'paused', bad.planId);
      assert.deepEqual(reasonOf(res), ['HF-5:below-quality-floor:independent-review-missing'], bad.planId);
    }
    const ok = routeTask(input({ task: { ...NORMAL_TASK, risk: 'critical' }, routes: [impl, reviewer], plans: [revFirst, revParallel, revTransitive], quota: quotaFor(impl, reviewer) }));
    assert.equal(ok.outcome, 'selected');
    assert.equal(ok.selected?.plan.planId, 'impl-integrate-rev');
  });

  it('R3-4 (H8): 独立した二系列の分割レビュー（実装1→レビュー1・実装2→レビュー2）は全作業完了後の独立レビューを満たさず HF-5 で除外する', () => {
    const splitReviews: ExecutionPlanCandidate = {
      planId: 'split-reviews',
      mode: 'E',
      maxConcurrentChildren: 2,
      steps: [
        { stepId: 's-impl-1', role: 'implement', routeId: impl.routeId, estimate: estimate(impl, 'pool-a', [['session', 2], ['weekly_all', 1]]), expectedMinutes: 5, dependsOn: [] },
        { stepId: 's-rev-1', role: 'review', routeId: reviewer.routeId, estimate: estimate(reviewer, 'pool-b', [['session', 1], ['weekly_all', 1]]), expectedMinutes: 3, dependsOn: ['s-impl-1'] },
        { stepId: 's-impl-2', role: 'implement', routeId: impl.routeId, estimate: estimate(impl, 'pool-a', [['session', 2], ['weekly_all', 1]]), expectedMinutes: 5, dependsOn: [] },
        { stepId: 's-rev-2', role: 'review', routeId: reviewer.routeId, estimate: estimate(reviewer, 'pool-b', [['session', 1], ['weekly_all', 1]]), expectedMinutes: 3, dependsOn: ['s-impl-2'] },
      ],
    };
    const finalReview: ExecutionPlanCandidate = {
      planId: 'final-unified-review',
      mode: 'E',
      maxConcurrentChildren: 2,
      steps: [
        { stepId: 's-impl-1', role: 'implement', routeId: impl.routeId, estimate: estimate(impl, 'pool-a', [['session', 2], ['weekly_all', 1]]), expectedMinutes: 5, dependsOn: [] },
        { stepId: 's-impl-2', role: 'implement', routeId: impl.routeId, estimate: estimate(impl, 'pool-a', [['session', 2], ['weekly_all', 1]]), expectedMinutes: 5, dependsOn: [] },
        { stepId: 's-int', role: 'integrate', routeId: impl.routeId, estimate: estimate(impl, 'pool-a', [['session', 1], ['weekly_all', 1]]), expectedMinutes: 2, dependsOn: ['s-impl-1', 's-impl-2'] },
        { stepId: 's-rev-final', role: 'review', routeId: reviewer.routeId, estimate: estimate(reviewer, 'pool-b', [['session', 1], ['weekly_all', 1]]), expectedMinutes: 3, dependsOn: ['s-int'] },
      ],
    };
    const rejected = routeTask(input({ task: { ...NORMAL_TASK, risk: 'critical' }, routes: [impl, reviewer], plans: [splitReviews], quota: quotaFor(impl, reviewer) }));
    assert.equal(rejected.outcome, 'paused');
    assert.deepEqual(reasonOf(rejected), ['HF-5:below-quality-floor:independent-review-missing']);

    const accepted = routeTask(input({ task: { ...NORMAL_TASK, risk: 'critical' }, routes: [impl, reviewer], plans: [splitReviews, finalReview], quota: quotaFor(impl, reviewer) }));
    assert.equal(accepted.outcome, 'selected');
    assert.equal(accepted.selected?.plan.planId, 'final-unified-review');
  });
});
