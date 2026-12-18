/**
 * AO-008 統合テスト: SQLite 原子予約・起動直前再検証・永続スロット・プラン縮小・保守的反映判定。
 *
 * Phase 2 必須回帰ゲート（poc/phase2-regression-gates/README.md・AO-005 §11）を `src/` 実装に対して検証する:
 * RG-HIGH-1 / 1b / 2 / 3a / 3b, RG-MED-2 + Phase 1 M2, RG-CONC（実ファイル SQLite・別スレッド 2 接続）, RG-SLOT,
 * AO-005 §13 シナリオ C（プラン縮小 Max→Pro 相当）。
 *
 * プール ID・モデル ID・プロバイダー ID はすべて匿名の合成値。実 LLM・プロバイダー認証・使用量は使わない。
 * 実行: node --test tests/integration/quota-reservation.test.ts
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import { loadPolicyConfig } from '../../src/core/config/loader.ts';
import type { PolicyConfig, PoolSnapshot, QuotaWindow, RouteKey, UsagePoolBinding } from '../../src/core/contracts/schemas.ts';
import { QuotaReservationManager } from '../../src/core/quota/reservation.ts';
import type { BillingEvidence } from '../../src/core/quota/reservation.ts';
import { SqliteStorage } from '../../src/storage/index.ts';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const policy: PolicyConfig = loadPolicyConfig(join(repoRoot, 'config', 'policies.yaml'));
const tempDir = mkdtempSync(join(tmpdir(), 'mochiya ao008 quota '));
after(() => rmSync(tempDir, { recursive: true, force: true }));

const T0 = Date.parse('2026-12-18T00:00:00.000Z');
const iso = (offsetSeconds: number): string => new Date(T0 + offsetSeconds * 1000).toISOString();
const MIN = 60;

const POOL = 'pool-sub-a';
const ROUTE: RouteKey = { providerInstanceId: 'provider-a', modelId: 'model-o', reasoningEffort: 'high' };
const ROUTE_S: RouteKey = { providerInstanceId: 'provider-a', modelId: 'model-s', reasoningEffort: 'high' };
const BINDING: UsagePoolBinding = { accountPoolId: POOL, modelScopedPoolIds: [] };

// ---------------------------------------------------------------------------
// フィクスチャ
// ---------------------------------------------------------------------------

interface WinOpts {
  observedAt?: string;
  resetsAt?: string | null;
  scope?: 'account' | 'model';
  appliesToModels?: string[];
  kind?: QuotaWindow['kind'];
  confidence?: QuotaWindow['confidence'];
  poolId?: string;
}

function win(windowId: string, remaining: number | null, opts: WinOpts = {}): QuotaWindow {
  return {
    poolId: opts.poolId ?? POOL,
    windowId,
    kind: opts.kind ?? (windowId.startsWith('weekly') ? 'weekly' : 'session'),
    scope: opts.scope ?? (opts.appliesToModels !== undefined ? 'model' : 'account'),
    remainingPercent: remaining,
    resetsAt: opts.resetsAt === undefined ? iso(6 * 3600) : opts.resetsAt,
    observedAt: opts.observedAt ?? iso(0),
    source: 'synthetic-source',
    confidence: opts.confidence ?? 'verified',
    ...(opts.appliesToModels === undefined ? {} : { appliesToModels: opts.appliesToModels }),
    required: false,
    planEpoch: 0,
  };
}

let snapSeq = 0;
function snap(windows: QuotaWindow[], opts: { observedAt?: string; completeness?: 'full' | 'partial'; identity?: string | null; invalid?: boolean; poolId?: string } = {}): PoolSnapshot {
  snapSeq += 1;
  return {
    snapshotId: `snap-${snapSeq}`,
    poolId: opts.poolId ?? POOL,
    planEpoch: 0,
    observedPlanIdentity: opts.identity ?? null,
    observedAt: opts.observedAt ?? iso(0),
    source: 'synthetic-source',
    completeness: opts.completeness ?? 'full',
    schemaStatus: opts.invalid === true ? 'invalid' : 'ok',
    windows: opts.invalid === true ? [] : windows,
    errors: [],
  };
}

/** 各窓の上側推定から [lower, expected, upper] = [upper/4, upper/2, upper] の推定を作る。 */
function est(route: RouteKey, entries: Array<[windowId: string, upper: number, appliesToModels?: string[]]>, poolId = POOL): unknown {
  return {
    routeId: `${route.providerInstanceId}::${route.modelId}::${route.reasoningEffort}`,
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

function billingAt(offsetSeconds: number): BillingEvidence {
  return { class: 'subscription-verified', verifiedAt: iso(offsetSeconds) };
}

interface Harness {
  storage: SqliteStorage;
  manager: QuotaReservationManager;
  clock: { t: number };
  setTime(offsetSeconds: number): void;
}

function harness(dbPath = ':memory:', p: PolicyConfig = policy): Harness {
  const storage = new SqliteStorage({ dbPath });
  const clock = { t: T0 };
  const manager = new QuotaReservationManager({ storage, policy: p, now: () => new Date(clock.t) });
  manager.registerPools([{ poolId: POOL, requiredWindowIds: ['session', 'weekly_all'] }]);
  return { storage, manager, clock, setTime: (s) => (clock.t = T0 + s * 1000) };
}

function reserveFor(h: Harness, taskId: string, entries: Array<[string, number, string[]?]>, route: RouteKey = ROUTE) {
  return h.manager.reserve({
    runId: 'run-1',
    taskId,
    route,
    usagePool: BINDING,
    estimate: est(route, entries),
    billing: billingAt((h.clock.t - T0) / 1000),
  });
}

function claim(h: Harness, reservationId: string, extra: { billing?: BillingEvidence; onClaimed?: () => void; route?: RouteKey } = {}) {
  return h.manager.claimLaunch({
    reservationId,
    route: extra.route ?? ROUTE,
    usagePool: BINDING,
    billing: extra.billing ?? billingAt((h.clock.t - T0) / 1000),
    ...(extra.onClaimed === undefined ? {} : { onClaimed: extra.onClaimed }),
  });
}

function effective(h: Harness, windowId: string, route: RouteKey = ROUTE): number {
  const a = h.manager.assessRoute(route, BINDING);
  assert.equal(a.status, 'ok', `assessment must be ok: ${JSON.stringify(a)}`);
  if (a.status !== 'ok') throw new Error('unreachable');
  const w = a.windows.find((x) => x.windowId === windowId);
  assert.ok(w, `window ${windowId} must be applicable`);
  return w.effectiveRemaining;
}

function unreflected(h: Harness, reservationId: string, windowId: string): number {
  const r = h.manager.getReservation(reservationId);
  assert.ok(r);
  const w = r.windows.find((x) => x.windowId === windowId);
  assert.ok(w);
  return w.unreflectedPercent;
}

function okReservation(result: ReturnType<QuotaReservationManager['reserve']>): string {
  assert.equal(result.ok, true, `reserve must succeed: ${JSON.stringify(result)}`);
  if (!result.ok) throw new Error('unreachable');
  return result.reservation.reservationId;
}

// ---------------------------------------------------------------------------
// RG-HIGH-1 / 1b
// ---------------------------------------------------------------------------

describe('RG-HIGH-1: plan-change-pending 中の claimLaunch は原子的に拒否され、予約は released・意図は作られない', () => {
  it('held 予約 → プラン変更 → claimLaunch は pool-plan-change-pending / epoch-mismatch で拒否・released', () => {
    const h = harness();
    h.manager.ingestSnapshot(snap([win('session', 60), win('weekly_all', 70)], { identity: 'plan-large' }));
    const id = okReservation(reserveFor(h, 't1', [['session', 8], ['weekly_all', 3]]));
    const change = h.manager.reportPlanChange(POOL, { newPlanIdentity: 'plan-small' });
    assert.deepEqual(change.heldReservationIds, [id]);
    assert.equal(h.manager.getPool(POOL)?.lifecycle, 'plan-change-pending');
    assert.equal(h.manager.getPool(POOL)?.planEpoch, 1);

    let intentWritten = false;
    const result = claim(h, id, { onClaimed: () => (intentWritten = true) });
    assert.equal(result.ok, false);
    if (result.ok) throw new Error('unreachable');
    assert.ok(result.reasons.includes('pool-plan-change-pending'), result.reasons.join());
    assert.ok(result.reasons.includes(`epoch-mismatch:${POOL}`), result.reasons.join());
    assert.equal(result.released, true);
    assert.equal(intentWritten, false, 'dispatch intent must not be created');
    assert.equal(h.manager.getReservation(id)?.status, 'released');
    assert.equal(h.manager.activeSlotCount(), 0);
    // 終端は再オープンしない
    const again = claim(h, id);
    assert.deepEqual(again.ok ? [] : again.reasons, ['reservation-not-held:released']);
    // 新規予約も停止
    const fresh = reserveFor(h, 't2', [['session', 1], ['weekly_all', 1]]);
    assert.deepEqual(fresh.ok ? [] : fresh.reasons, ['pool-plan-change-pending']);
    h.storage.close();
  });

  it('プラン変更が解除された後でも、旧 epoch の held 予約は epoch-mismatch で拒否・released', () => {
    const h = harness();
    h.manager.ingestSnapshot(snap([win('session', 60), win('weekly_all', 70)], { identity: 'plan-large' }));
    const id = okReservation(reserveFor(h, 't1', [['session', 8], ['weekly_all', 3]]));
    h.setTime(10);
    h.manager.reportPlanChange(POOL, { newPlanIdentity: 'plan-small' });
    h.setTime(20);
    const ingest = h.manager.ingestSnapshot(snap([win('session', 50, { observedAt: iso(20) }), win('weekly_all', 50, { observedAt: iso(20) })], { observedAt: iso(20), identity: 'plan-small' }));
    assert.equal(ingest.lifecycle, 'active');
    const result = claim(h, id);
    assert.equal(result.ok, false);
    if (result.ok) throw new Error('unreachable');
    assert.deepEqual(result.reasons, [`epoch-mismatch:${POOL}`]);
    assert.equal(h.manager.getReservation(id)?.status, 'released');
    h.storage.close();
  });
});

describe('RG-HIGH-1b: 予約後の鮮度切れ・課金証拠喪失・他予約による残量不足・リセット経過は起動クレームで拒否', () => {
  it('鮮度切れ（maxAgeSeconds 超過）は stale:* で拒否し、予約は held のまま（再取得後に再試行）', () => {
    const h = harness();
    h.manager.ingestSnapshot(snap([win('session', 60), win('weekly_all', 70)]));
    const id = okReservation(reserveFor(h, 't1', [['session', 8], ['weekly_all', 3]]));
    h.setTime(301);
    const result = claim(h, id);
    assert.deepEqual(result.ok ? [] : result.reasons, ['stale:session']);
    assert.equal(h.manager.getReservation(id)?.status, 'held');
    assert.equal(h.manager.activeSlotCount(), 0);
    // 再取得後は通る
    h.manager.ingestSnapshot(snap([win('session', 60, { observedAt: iso(301) }), win('weekly_all', 70, { observedAt: iso(301) })], { observedAt: iso(301) }));
    assert.equal(claim(h, id).ok, true);
    h.storage.close();
  });

  it('課金証拠の喪失・不明・paid-api 未許可・古い証拠はいずれも拒否', () => {
    const h = harness();
    h.manager.ingestSnapshot(snap([win('session', 60), win('weekly_all', 70)]));
    const id = okReservation(reserveFor(h, 't1', [['session', 8], ['weekly_all', 3]]));
    const cases: Array<[BillingEvidence, string]> = [
      [{ class: 'unknown', verifiedAt: iso(0) }, 'billing-unknown'],
      [{ class: 'paid-api', verifiedAt: iso(0), budgetCapConfigured: true }, 'billing-paid-api-not-allowed'],
      [{ class: 'subscription-verified', verifiedAt: null }, 'billing-evidence-stale'],
      [{ class: 'subscription-verified', verifiedAt: iso(-301) }, 'billing-evidence-stale'],
    ];
    for (const [billing, reason] of cases) {
      const result = claim(h, id, { billing });
      assert.deepEqual(result.ok ? [] : result.reasons, [reason]);
    }
    assert.equal(h.manager.getReservation(id)?.status, 'held');
    // unknown は allowPaidApi: true でも拒否
    const permissive = harness(':memory:', { ...policy, allowPaidApi: true });
    permissive.manager.ingestSnapshot(snap([win('session', 60), win('weekly_all', 70)]));
    const denied = permissive.manager.reserve({
      runId: 'run-1',
      taskId: 't9',
      route: ROUTE,
      usagePool: BINDING,
      estimate: est(ROUTE, [['session', 1], ['weekly_all', 1]]),
      billing: { class: 'unknown', verifiedAt: iso(0) },
    });
    assert.deepEqual(denied.ok ? [] : denied.reasons, ['billing-unknown']);
    h.storage.close();
    permissive.storage.close();
  });

  it('他予約 + 観測低下で安全バッファを割る場合は insufficient:* で拒否', () => {
    const h = harness();
    h.manager.ingestSnapshot(snap([win('session', 30), win('weekly_all', 90)]));
    const a = okReservation(reserveFor(h, 't1', [['session', 8], ['weekly_all', 1]]));
    okReservation(reserveFor(h, 't2', [['session', 8], ['weekly_all', 1]]));
    h.setTime(30);
    h.manager.ingestSnapshot(snap([win('session', 25, { observedAt: iso(30) }), win('weekly_all', 90, { observedAt: iso(30) })], { observedAt: iso(30) }));
    // 自身を除く実効残量 25 − 8 = 17、17 − 8 = 9 < 10
    const result = claim(h, a);
    assert.deepEqual(result.ok ? [] : result.reasons, ['insufficient:session']);
    assert.equal(h.manager.getReservation(a)?.status, 'held');
    h.storage.close();
  });

  it('リセット時刻を過ぎて未再取得の窓は reset-passed-unobserved で拒否（100% に戻さない）', () => {
    const h = harness();
    h.manager.ingestSnapshot(snap([win('session', 14, { resetsAt: iso(60) }), win('weekly_all', 70)]));
    const id = okReservation(reserveFor(h, 't1', [['session', 3], ['weekly_all', 1]]));
    h.setTime(61);
    const result = claim(h, id);
    assert.deepEqual(result.ok ? [] : result.reasons, ['reset-passed-unobserved:session']);
    h.storage.close();
  });
});

// ---------------------------------------------------------------------------
// RG-HIGH-2
// ---------------------------------------------------------------------------

describe('RG-HIGH-2: 負値・非有限・順序違反・単位異常・窓の不足/余剰/空/重複の推定はすべて拒否し、残量は増えない', () => {
  const h = harness();
  h.manager.ingestSnapshot(snap([win('session', 15), win('weekly_all', 70)]));
  const entry = (windowId: string, lower: unknown, expected: unknown, upper: unknown, extra: Record<string, unknown> = {}) => ({
    poolId: POOL,
    windowId,
    lowerPercent: lower,
    expectedPercent: expected,
    upperPercent: upper,
    ...extra,
  });
  const weekly = entry('weekly_all', 0, 0.5, 1);
  const vectors: Array<[string, unknown, RegExp]> = [
    ['負値 -7（PoC では残量 15→22 に増加）', { routeId: 'r', perWindow: [entry('session', -7, -7, -7), weekly] }, /^estimate-invalid/],
    ['NaN', { routeId: 'r', perWindow: [entry('session', Number.NaN, Number.NaN, Number.NaN), weekly] }, /^estimate-invalid/],
    ['+Infinity', { routeId: 'r', perWindow: [entry('session', 0, 1, Number.POSITIVE_INFINITY), weekly] }, /^estimate-invalid/],
    ['-Infinity', { routeId: 'r', perWindow: [entry('session', Number.NEGATIVE_INFINITY, 0, 1), weekly] }, /^estimate-invalid/],
    ['upper < expected', { routeId: 'r', perWindow: [entry('session', 1, 3, 2), weekly] }, /^estimate-invalid:order/],
    ['100 超', { routeId: 'r', perWindow: [entry('session', 1, 2, 101), weekly] }, /^estimate-invalid/],
    ['文字列の単位混入 "7%"', { routeId: 'r', perWindow: [entry('session', 1, 2, '7%'), weekly] }, /^estimate-invalid/],
    ['単位異常 tokens', { routeId: 'r', perWindow: [entry('session', 1, 2, 3, { unit: 'tokens' }), weekly] }, /^estimate-invalid:unit/],
    ['窓の不足', { routeId: 'r', perWindow: [entry('session', 1, 2, 3)] }, /^estimate-window-uncovered:weekly_all/],
    ['窓の余剰', { routeId: 'r', perWindow: [entry('session', 1, 2, 3), weekly, entry('weekly_other', 0, 0, 1)] }, /^estimate-window-uncovered:extra/],
    ['空の窓集合', { routeId: 'r', perWindow: [] }, /^estimate-window-uncovered:empty/],
    ['重複窓', { routeId: 'r', perWindow: [entry('session', 1, 2, 3), entry('session', 1, 2, 3), weekly] }, /^estimate-invalid:duplicate/],
    ['未知フィールド', { routeId: 'r', perWindow: [entry('session', 1, 2, 3, { costUsd: 1 }), weekly] }, /^estimate-invalid/],
    ['構造不正', { routeId: 'r', perWindow: 'all' }, /^estimate-invalid:shape/],
  ];
  for (const [label, estimate, pattern] of vectors) {
    it(label, () => {
      const result = h.manager.reserve({ runId: 'run-1', taskId: `t-${label}`, route: ROUTE, usagePool: BINDING, estimate, billing: billingAt(0) });
      assert.equal(result.ok, false);
      if (result.ok) throw new Error('unreachable');
      assert.ok(result.reasons.some((r) => pattern.test(r)), `${label}: ${result.reasons.join()}`);
      assert.equal(effective(h, 'session'), 15, 'remaining must not change');
    });
  }
  it('有効な推定 1 件は通り、その後も残量は控除される方向にしか動かない', () => {
    okReservation(h.manager.reserve({ runId: 'run-1', taskId: 't-ok', route: ROUTE, usagePool: BINDING, estimate: est(ROUTE, [['session', 5], ['weekly_all', 1]]), billing: billingAt(0) }));
    assert.equal(effective(h, 'session'), 10);
    h.storage.close();
  });
});

// ---------------------------------------------------------------------------
// RG-HIGH-3a / 3b
// ---------------------------------------------------------------------------

describe('RG-HIGH-3a: scoped のみの報告（account 窓欠落）は unknown（required-window-missing）で空窓通過しない', () => {
  it('weekly_scoped（model-s）のみ → model-o も model-s も required-window-missing:session', () => {
    const h = harness();
    h.manager.ingestSnapshot(snap([win('weekly_scoped', 80, { appliesToModels: ['model-s'] })]));
    for (const route of [ROUTE, ROUTE_S]) {
      const a = h.manager.assessRoute(route, BINDING);
      assert.deepEqual([a.status, a.status === 'ok' ? '' : a.reason], ['unknown', 'required-window-missing:session']);
      const result = h.manager.reserve({ runId: 'run-1', taskId: `t-${route.modelId}`, route, usagePool: BINDING, estimate: { routeId: 'r', perWindow: [] }, billing: billingAt(0) });
      assert.deepEqual(result.ok ? [] : result.reasons, ['required-window-missing:session']);
    }
    h.storage.close();
  });

  it('対応先不明（appliesToModels なし）の scoped 窓は同一プールの全モデルへ保守適用され、推定で網羅が必要', () => {
    const h = harness();
    h.manager.ingestSnapshot(snap([win('session', 60), win('weekly_all', 70), win('weekly_scoped', 12, { scope: 'model' })]));
    const a = h.manager.assessRoute(ROUTE, BINDING);
    assert.equal(a.status, 'ok');
    if (a.status !== 'ok') throw new Error('unreachable');
    assert.deepEqual(a.windows.map((w) => w.windowId), ['session', 'weekly_all', 'weekly_scoped']);
    const missing = reserveFor(h, 't1', [['session', 1], ['weekly_all', 1]]);
    assert.deepEqual(missing.ok ? [] : missing.reasons, ['estimate-window-uncovered:weekly_scoped']);
    const insufficient = reserveFor(h, 't1', [['session', 1], ['weekly_all', 1], ['weekly_scoped', 3]]);
    assert.deepEqual(insufficient.ok ? [] : insufficient.reasons, ['insufficient:weekly_scoped']);
    h.storage.close();
  });
});

describe('RG-HIGH-3b: weekly_scoped 観測後の部分更新（rate_limit_event）・不正スナップショットで scoped 窓を消さない', () => {
  it('部分更新は該当窓のみ更新し、weekly_scoped は引き続き model-s の判定に使われる', () => {
    const h = harness();
    h.manager.ingestSnapshot(snap([win('session', 60), win('weekly_all', 70), win('weekly_scoped', 30, { appliesToModels: ['model-s'] })]));
    h.setTime(30);
    const partial = h.manager.ingestSnapshot(
      snap([win('session', 55, { observedAt: iso(30) }), win('weekly_all', 68, { observedAt: iso(30) })], { observedAt: iso(30), completeness: 'partial' }),
    );
    assert.equal(partial.updatedWindows, 2);
    const a = h.manager.assessRoute(ROUTE_S, BINDING);
    assert.equal(a.status, 'ok');
    if (a.status !== 'ok') throw new Error('unreachable');
    assert.deepEqual(a.windows.map((w) => [w.windowId, w.observedRemaining]), [['session', 55], ['weekly_all', 68], ['weekly_scoped', 30]]);
    // model-s の予約は weekly_scoped を網羅しなければならない（窓が消えて空窓通過しない）
    const uncovered = reserveFor(h, 't1', [['session', 1], ['weekly_all', 1]], ROUTE_S);
    assert.deepEqual(uncovered.ok ? [] : uncovered.reasons, ['estimate-window-uncovered:weekly_scoped']);
    // model-o には weekly_scoped（model-s 専用）は適用されない
    const ao = h.manager.assessRoute(ROUTE, BINDING);
    assert.deepEqual(ao.status === 'ok' ? ao.windows.map((w) => w.windowId) : [], ['session', 'weekly_all']);

    // 不正スナップショットも既存窓を消さない
    h.setTime(40);
    const invalid = h.manager.ingestSnapshot(snap([], { observedAt: iso(40), invalid: true }));
    assert.equal(invalid.updatedWindows, 0);
    const after = h.manager.assessRoute(ROUTE_S, BINDING);
    assert.deepEqual(after.status === 'ok' ? after.windows.map((w) => w.windowId) : after, ['session', 'weekly_all', 'weekly_scoped']);

    // weekly_scoped だけが鮮度切れになれば model-s は unknown、model-o は通る
    h.setTime(301);
    h.manager.ingestSnapshot(snap([win('session', 55, { observedAt: iso(301) }), win('weekly_all', 68, { observedAt: iso(301) })], { observedAt: iso(301), completeness: 'partial' }));
    const stale = h.manager.assessRoute(ROUTE_S, BINDING);
    assert.deepEqual([stale.status, stale.status === 'ok' ? '' : stale.reason], ['unknown', 'stale:weekly_scoped']);
    assert.equal(h.manager.assessRoute(ROUTE, BINDING).status, 'ok');
    h.storage.close();
  });
});

// ---------------------------------------------------------------------------
// RG-MED-2 + Phase 1 M2 + ドリフト・窓期間切替
// ---------------------------------------------------------------------------

describe('RG-MED-2 / M2: 精算済み予約の保守的反映判定', () => {
  function settled(h: Harness, upper: number): string {
    h.manager.ingestSnapshot(snap([win('session', 80), win('weekly_all', 90)]));
    const id = okReservation(reserveFor(h, 't1', [['session', upper], ['weekly_all', 5]]));
    assert.equal(claim(h, id).ok, true);
    h.manager.markActive(id);
    h.setTime(10 * MIN);
    h.manager.settle(id);
    return id;
  }
  const observe = (h: Harness, seconds: number, session: number, weekly = 90, resetsAt?: string) => {
    h.setTime(seconds);
    return h.manager.ingestSnapshot(
      snap(
        [
          win('session', session, { observedAt: iso(seconds), ...(resetsAt === undefined ? {} : { resetsAt }) }),
          win('weekly_all', weekly, { observedAt: iso(seconds) }),
        ],
        { observedAt: iso(seconds) },
      ),
    );
  };

  it('無変化スナップショットは反映済みとしない（RG-MED-2）', () => {
    const h = harness();
    const id = settled(h, 20);
    observe(h, 21 * MIN, 80);
    assert.equal(unreflected(h, id, 'session'), 20);
    assert.equal(effective(h, 'session'), 60);
    h.storage.close();
  });

  it('精算 20 に対して観測差分 1 → 1 だけ減算し、残差 19 を保守的に保持（M2）。その後の累積差分で完全反映', () => {
    const h = harness();
    const id = settled(h, 20);
    observe(h, 21 * MIN, 79);
    assert.equal(unreflected(h, id, 'session'), 19);
    assert.equal(effective(h, 'session'), 60);
    observe(h, 22 * MIN, 70);
    assert.equal(unreflected(h, id, 'session'), 10);
    observe(h, 23 * MIN, 60);
    assert.equal(unreflected(h, id, 'session'), 0);
    assert.equal(effective(h, 'session'), 60);
    assert.deepEqual(h.manager.listDrift(POOL), []);
    // weekly_all は変化がないので保持されたまま
    assert.equal(unreflected(h, id, 'weekly_all'), 5);
    h.storage.close();
  });

  it('reflectionLag 経過前の減少は割り当てず、経過後の観測で累積差分として割り当てる', () => {
    const h = harness();
    const id = settled(h, 20);
    observe(h, 15 * MIN, 75); // 精算 10 分後 + 5 分（lag 600 秒未満）
    assert.equal(unreflected(h, id, 'session'), 20);
    assert.equal(effective(h, 'session'), 55);
    observe(h, 21 * MIN, 75);
    assert.equal(unreflected(h, id, 'session'), 15);
    h.storage.close();
  });

  it('予約の上側推定を超える減少は未帰属ドリフトとして記録し、二重には控除しない', () => {
    const h = harness();
    const id = settled(h, 20);
    observe(h, 21 * MIN, 79);
    observe(h, 22 * MIN, 50);
    assert.equal(unreflected(h, id, 'session'), 0);
    const drift = h.manager.listDrift(POOL).filter((d) => d.windowId === 'session');
    assert.equal(drift.length, 1);
    assert.equal(drift[0]?.kind, 'unattributed-consumption');
    assert.equal(drift[0]?.excessPercent, 10);
    assert.equal(effective(h, 'session'), 50);
    h.storage.close();
  });

  it('窓期間をまたぐ（resetsAt が進む）観測では旧期間の精算済み予約を解消し、偽のドリフトを出さない', () => {
    const h = harness();
    const id = settled(h, 20);
    observe(h, 21 * MIN, 100, 90, iso(11 * 3600));
    assert.equal(unreflected(h, id, 'session'), 0);
    assert.deepEqual(h.manager.listDrift(POOL), []);
    assert.equal(effective(h, 'session'), 100);
    h.storage.close();
  });
});

// ---------------------------------------------------------------------------
// RG-CONC: 実ファイル SQLite 上の別接続 2 ワーカー
// ---------------------------------------------------------------------------

const WORKER_SOURCE = `
const { parentPort, workerData } = require('node:worker_threads');
(async () => {
  const { SqliteStorage } = await import(workerData.storageUrl);
  const { QuotaReservationManager } = await import(workerData.reservationUrl);
  const storage = new SqliteStorage({ dbPath: workerData.dbPath });
  const manager = new QuotaReservationManager({ storage, policy: workerData.policy, now: () => new Date(workerData.now) });
  const barrier = new Int32Array(workerData.barrier);
  Atomics.add(barrier, 0, 1);
  Atomics.notify(barrier, 0);
  while (Atomics.load(barrier, 0) < 2) Atomics.wait(barrier, 0, 1, 50);
  const result = manager.reserve(workerData.input);
  storage.close();
  parentPort.postMessage(result.ok ? { ok: true, id: result.reservation.reservationId } : { ok: false, reasons: result.reasons });
})().catch((error) => parentPort.postMessage({ ok: false, reasons: ['worker-error:' + String(error && error.message)] }));
`;

function runWorker(data: Record<string, unknown>): Promise<{ ok: boolean; reasons?: string[]; id?: string }> {
  return new Promise((resolvePromise, reject) => {
    const worker = new Worker(WORKER_SOURCE, { eval: true, workerData: data });
    worker.once('message', (m: { ok: boolean; reasons?: string[]; id?: string }) => resolvePromise(m));
    worker.once('error', reject);
  });
}

describe('RG-CONC: 残 20・バッファ 10 の共有プールに別接続 2 ワーカーが各 7 を同時要求 → 必ず 1 件だけ承認', () => {
  for (let round = 1; round <= 5; round += 1) {
    it(`ラウンド ${round}`, async () => {
      const dbPath = join(tempDir, `conc round ${round}.sqlite`);
      const h = harness(dbPath);
      h.manager.ingestSnapshot(snap([win('session', 20), win('weekly_all', 90)]));
      h.storage.close();
      const barrier = new SharedArrayBuffer(4);
      const common = {
        dbPath,
        policy,
        now: T0,
        barrier,
        storageUrl: pathToFileURL(join(repoRoot, 'src', 'storage', 'index.ts')).href,
        reservationUrl: pathToFileURL(join(repoRoot, 'src', 'core', 'quota', 'reservation.ts')).href,
      };
      const input = (taskId: string) => ({
        runId: 'run-conc',
        taskId,
        route: ROUTE,
        usagePool: BINDING,
        estimate: est(ROUTE, [['session', 7], ['weekly_all', 1]]),
        billing: { class: 'subscription-verified', verifiedAt: iso(0) },
      });
      const results = await Promise.all([runWorker({ ...common, input: input('w1') }), runWorker({ ...common, input: input('w2') })]);
      const approved = results.filter((r) => r.ok);
      const rejected = results.filter((r) => !r.ok);
      assert.equal(approved.length, 1, JSON.stringify(results));
      assert.deepEqual(rejected[0]?.reasons, ['insufficient:session'], JSON.stringify(results));

      const check = new SqliteStorage({ dbPath });
      const held = check.quota.listReservationsByStatus(['held']);
      assert.equal(held.length, 1);
      check.close();
    });
  }
});

// ---------------------------------------------------------------------------
// RG-SLOT
// ---------------------------------------------------------------------------

describe('RG-SLOT: 永続同時実行スロットは精算・明示解放まで保持され、再起動後も有効', () => {
  it('子 2 実行中の 3 件目は concurrency-exhausted。active 中も保持、精算・解放で返却、再起動後も強制', () => {
    const dbPath = join(tempDir, 'slots state.sqlite');
    let h = harness(dbPath);
    h.manager.ingestSnapshot(snap([win('session', 90), win('weekly_all', 90)]));
    const ids = ['t1', 't2', 't3'].map((t) => okReservation(reserveFor(h, t, [['session', 5], ['weekly_all', 1]])));
    const [r1, r2, r3] = ids as [string, string, string];
    assert.equal(claim(h, r1).ok, true);
    assert.equal(claim(h, r2).ok, true);
    h.manager.markActive(r1);
    const third = claim(h, r3);
    assert.deepEqual(third.ok ? [] : third.reasons, ['concurrency-exhausted']);
    assert.equal(h.manager.activeSlotCount(), 2);

    // 再起動（接続を閉じて開き直す）後もスロットは保持されている
    h.storage.close();
    const storage = new SqliteStorage({ dbPath });
    const manager = new QuotaReservationManager({ storage, policy, now: () => new Date(T0) });
    h = { ...h, storage, manager };
    assert.equal(manager.activeSlotCount(), 2);
    assert.deepEqual(claim(h, r3).ok ? [] : (claim(h, r3) as { reasons: string[] }).reasons, ['concurrency-exhausted']);

    // SQLite 側でも上限超過・同一タスク二重取得を拒否する
    assert.throws(() =>
      storage.quota.insertSlot({ slotId: 'slot-direct', slotIndex: 1, slotLimit: 2, reservationId: r3, taskId: 't3', attemptId: null, status: 'held', acquiredAt: iso(0), endedAt: null }),
    );

    // 精算で返却 → 3 件目が取れる
    manager.settle(r1);
    assert.equal(manager.activeSlotCount(), 1);
    const retry = claim(h, r3);
    assert.equal(retry.ok, true);
    // 明示解放（claimed のまま起動前失敗）でも返却
    manager.release(r2, 'launch-aborted-before-external-call');
    assert.equal(manager.activeSlotCount(), 1);
    assert.equal(storage.quota.getSlotByReservation(r2)?.status, 'released');
    assert.equal(storage.quota.getSlotByReservation(r1)?.status, 'settled');
    // 終端スロット・予約は再オープンしない
    assert.throws(() => storage.quota.updateReservation(r1, { status: 'active', updatedAt: iso(1) }));
    storage.close();
  });

  it('onClaimed（dispatch intent 等）が失敗したらクレーム全体がロールバックされる', () => {
    const h = harness();
    h.manager.ingestSnapshot(snap([win('session', 90), win('weekly_all', 90)]));
    const id = okReservation(reserveFor(h, 't1', [['session', 5], ['weekly_all', 1]]));
    assert.throws(() =>
      claim(h, id, {
        onClaimed: () => {
          throw new Error('intent write failed');
        },
      }),
    );
    assert.equal(h.manager.getReservation(id)?.status, 'held');
    assert.equal(h.manager.activeSlotCount(), 0);
    h.storage.close();
  });
});

// ---------------------------------------------------------------------------
// AO-005 §13 シナリオ C: プラン縮小（Max → Pro 相当）
// ---------------------------------------------------------------------------

describe('シナリオ C: プラン縮小・古い観測の無効化・未精算予約の保持・再評価', () => {
  it('epoch 更新 → held は拒否/解放、active は保持 → 新観測で active 復帰 → 再評価 → 保守的反映', () => {
    const h = harness();
    const at = (hh: number, mm: number, ss = 0) => (hh - 0) * 3600 + mm * 60 + ss - 10 * 3600; // 10:00 を 0 秒とする相対
    const base = T0 + 10 * 3600 * 1000;
    const isoAt = (s: number) => new Date(base + s * 1000).toISOString();
    const set = (s: number) => (h.clock.t = base + s * 1000);
    const resets = { session: new Date(base + 4 * 3600 * 1000).toISOString(), weekly: new Date(base + 5 * 86400 * 1000).toISOString() };
    const observe = (s: number, session: number, weekly: number, identity: string | null) => {
      set(s);
      return h.manager.ingestSnapshot(
        snap(
          [win('session', session, { observedAt: isoAt(s), resetsAt: resets.session }), win('weekly_all', weekly, { observedAt: isoAt(s), resetsAt: resets.weekly })],
          { observedAt: isoAt(s), identity },
        ),
      );
    };
    const reserve = (taskId: string, session: number, weekly: number) =>
      h.manager.reserve({ runId: 'run-c', taskId, route: ROUTE, usagePool: BINDING, estimate: est(ROUTE, [['session', session], ['weekly_all', weekly]]), billing: { class: 'subscription-verified', verifiedAt: new Date(h.clock.t).toISOString() } });

    // 09:58 epoch 0
    observe(at(9, 58), 60, 70, 'plan-large');
    // 09:59 T1 起動（R-a）、T2 は held（R-b）
    set(at(9, 59));
    const ra = okReservation(reserve('T1', 8, 3));
    assert.equal(claim(h, ra).ok, true);
    h.manager.markActive(ra);
    const rb = okReservation(reserve('T2', 15, 5));

    // 10:00 プラン変更検出
    set(at(10, 0));
    const change = h.manager.reportPlanChange(POOL, { newPlanIdentity: 'plan-small' });
    assert.deepEqual(change.heldReservationIds, [rb]);
    assert.deepEqual(change.retainedReservationIds, [ra]);
    const pending = h.manager.assessRoute(ROUTE, BINDING);
    assert.deepEqual([pending.status, pending.status === 'ok' ? '' : pending.reason], ['blocked', 'pool-plan-change-pending']);

    // 10:00:30 T2 の起動クレーム → 拒否・released、T1 は保持
    set(at(10, 0, 30));
    const t2 = claim(h, rb);
    assert.equal(t2.ok, false);
    if (t2.ok) throw new Error('unreachable');
    assert.ok(t2.reasons.includes('pool-plan-change-pending') && t2.reasons.includes(`epoch-mismatch:${POOL}`));
    assert.equal(h.manager.getReservation(rb)?.status, 'released');
    assert.equal(h.manager.getReservation(ra)?.status, 'active');

    // 10:01 新プランの full 観測 → active 復帰。実効残量は R-a を引き続き控除
    const resumed = observe(at(10, 1), 30, 35, 'plan-small');
    assert.equal(resumed.lifecycle, 'active');
    assert.equal(effective(h, 'session'), 22);
    assert.equal(effective(h, 'weekly_all'), 32);

    // 再評価: T2（15/5）は 22−15=7 < 10 で除外、T3（4/2）は通過
    const t2again = reserve('T2', 15, 5);
    assert.deepEqual(t2again.ok ? [] : t2again.reasons, ['insufficient:session']);
    assert.equal(reserve('T3', 4, 2).ok, true);

    // 10:20 T1 精算 → 10:31 無変化 → 10:40 Δ6 → 10:50 累積 Δ8
    set(at(10, 20));
    h.manager.settle(ra);
    observe(at(10, 31), 30, 35, null);
    assert.equal(unreflected(h, ra, 'session'), 8);
    observe(at(10, 40), 24, 35, null);
    assert.equal(unreflected(h, ra, 'session'), 2);
    observe(at(10, 50), 22, 35, null);
    assert.equal(unreflected(h, ra, 'session'), 0);
    assert.equal(unreflected(h, ra, 'weekly_all'), 3, 'weekly_all は無変化なので保持');
    h.storage.close();
  });
});
