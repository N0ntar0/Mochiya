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
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import { AntigravityQuotaSource, ClaudeQuotaSource, CodexQuotaSource } from '../../src/adapters/index.ts';
import { loadPolicyConfig } from '../../src/core/config/loader.ts';
import type { ProcessRunner } from '../../src/core/contracts/ports.ts';
import type {
  BillingEvidence,
  ExecutionPlanCandidate,
  PolicyConfig,
  PoolSnapshot,
  QuotaWindow,
  RouteKey,
  UsagePoolBinding,
} from '../../src/core/contracts/schemas.ts';
import { QuotaRefreshCoordinator } from '../../src/core/quota/cache.ts';
import { QuotaReservationManager } from '../../src/core/quota/reservation.ts';
import { routeTask } from '../../src/core/router/router.ts';
import type { RouterRoute } from '../../src/core/router/router.ts';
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
  return { class: 'subscription-verified', verifiedAt: iso(offsetSeconds), evidence: ['auth-status:subscription'] };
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

function claim(h: Harness, reservationId: string, extra: { billing?: BillingEvidence; onClaimed?: () => unknown; route?: RouteKey; attemptId?: string | null } = {}) {
  return h.manager.claimLaunch({
    reservationId,
    route: extra.route ?? ROUTE,
    usagePool: BINDING,
    billing: extra.billing ?? billingAt((h.clock.t - T0) / 1000),
    // 既定では dispatch intent の書込みに相当する同期コールバックを渡す（H7: 省略は明示許可が必要）
    onClaimed: extra.onClaimed ?? (() => {}),
    ...(extra.attemptId === undefined ? {} : { attemptId: extra.attemptId }),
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
    const ev = ['auth-status:subscription'];
    const cases: Array<[BillingEvidence, string]> = [
      [{ class: 'unknown', verifiedAt: iso(0), evidence: ev }, 'billing-unknown'],
      [{ class: 'paid-api', verifiedAt: iso(0), evidence: ev, budgetCapConfigured: true }, 'billing-paid-api-not-allowed'],
      [{ class: 'subscription-verified', verifiedAt: null, evidence: ev }, 'billing-evidence-stale'],
      [{ class: 'subscription-verified', verifiedAt: iso(-301), evidence: ev }, 'billing-evidence-stale'],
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
      billing: { class: 'unknown', verifiedAt: iso(0), evidence: ['auth-status:unknown'] },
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
  // 見出し（routeId・basis・sampleSize）は正しく、窓の値だけが不正な推定（M3: 見出しは必須）
  const meta = { routeId: 'provider-a::model-o::high', basis: 'prior', sampleSize: 0 };
  const vectors: Array<[string, unknown, RegExp]> = [
    ['負値 -7（PoC では残量 15→22 に増加）', { ...meta, perWindow: [entry('session', -7, -7, -7), weekly] }, /^estimate-invalid/],
    ['NaN', { ...meta, perWindow: [entry('session', Number.NaN, Number.NaN, Number.NaN), weekly] }, /^estimate-invalid/],
    ['+Infinity', { ...meta, perWindow: [entry('session', 0, 1, Number.POSITIVE_INFINITY), weekly] }, /^estimate-invalid/],
    ['-Infinity', { ...meta, perWindow: [entry('session', Number.NEGATIVE_INFINITY, 0, 1), weekly] }, /^estimate-invalid/],
    ['upper < expected', { ...meta, perWindow: [entry('session', 1, 3, 2), weekly] }, /^estimate-invalid:order/],
    ['100 超', { ...meta, perWindow: [entry('session', 1, 2, 101), weekly] }, /^estimate-invalid/],
    ['文字列の単位混入 "7%"', { ...meta, perWindow: [entry('session', 1, 2, '7%'), weekly] }, /^estimate-invalid/],
    ['単位異常 tokens', { ...meta, perWindow: [entry('session', 1, 2, 3, { unit: 'tokens' }), weekly] }, /^estimate-invalid:unit/],
    ['窓の不足', { ...meta, perWindow: [entry('session', 1, 2, 3)] }, /^estimate-window-uncovered:weekly_all/],
    ['窓の余剰', { ...meta, perWindow: [entry('session', 1, 2, 3), weekly, entry('weekly_other', 0, 0, 1)] }, /^estimate-window-uncovered:extra/],
    ['空の窓集合', { ...meta, perWindow: [] }, /^estimate-window-uncovered:empty/],
    ['重複窓', { ...meta, perWindow: [entry('session', 1, 2, 3), entry('session', 1, 2, 3), weekly] }, /^estimate-invalid:duplicate/],
    ['未知フィールド', { ...meta, perWindow: [entry('session', 1, 2, 3, { costUsd: 1 }), weekly] }, /^estimate-invalid/],
    ['構造不正', { ...meta, perWindow: 'all' }, /^estimate-invalid:shape/],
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
      const result = h.manager.reserve({ runId: 'run-1', taskId: `t-${route.modelId}`, route, usagePool: BINDING, estimate: est(route, []), billing: billingAt(0) });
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

  it('窓期間をまたぐ（旧期間のリセットが到来した後の観測で resetsAt が進む）と旧期間内に精算済みの予約を解消し、偽のドリフトを出さない', () => {
    const h = harness();
    const reset1 = iso(20 * MIN);
    h.manager.ingestSnapshot(snap([win('session', 80, { resetsAt: reset1 }), win('weekly_all', 90)]));
    const id = okReservation(reserveFor(h, 't1', [['session', 20], ['weekly_all', 5]]));
    assert.equal(claim(h, id).ok, true);
    h.manager.markActive(id);
    h.setTime(10 * MIN);
    h.manager.settle(id);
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
        billing: { class: 'subscription-verified', verifiedAt: iso(0), evidence: ['auth-status:subscription'] },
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
      h.manager.reserve({ runId: 'run-c', taskId, route: ROUTE, usagePool: BINDING, estimate: est(ROUTE, [['session', session], ['weekly_all', weekly]]), billing: { class: 'subscription-verified', verifiedAt: new Date(h.clock.t).toISOString(), evidence: ['auth-status:subscription'] } });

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

// ---------------------------------------------------------------------------
// AO-008 独立レビュー Wave 2B の回帰（H2〜H7・M1・M3〜M5）
// ---------------------------------------------------------------------------

const EVIDENCE = ['auth-status:subscription'];

describe('独立レビュー回帰 H2 / M1: 予約・起動クレームは課金証拠を共通契約で実行時検証する', () => {
  it('区分不正（"api"）・区分欠落・evidence 欠落は billing-invalid、未来の確認時刻は billing-evidence-future（予約・クレームとも）', () => {
    const h = harness();
    h.manager.ingestSnapshot(snap([win('session', 60), win('weekly_all', 70)]));
    const bad: Array<[unknown, string]> = [
      [{ class: 'api', verifiedAt: iso(0), evidence: EVIDENCE }, 'billing-invalid'],
      [{ verifiedAt: iso(0), evidence: EVIDENCE }, 'billing-invalid'],
      [{ class: 'subscription-verified', verifiedAt: iso(0) }, 'billing-invalid'],
      [{ class: 'subscription-verified', verifiedAt: iso(86_400), evidence: EVIDENCE }, 'billing-evidence-future'],
      [{ class: 'subscription-verified', verifiedAt: new Date(T0 + 1).toISOString(), evidence: EVIDENCE }, 'billing-evidence-future'],
    ];
    for (const [billing, reason] of bad) {
      const r = h.manager.reserve({ runId: 'run-1', taskId: 't-bad', route: ROUTE, usagePool: BINDING, estimate: est(ROUTE, [['session', 1], ['weekly_all', 1]]), billing: billing as BillingEvidence });
      assert.deepEqual(r.ok ? [] : r.reasons, [reason], JSON.stringify(billing));
    }
    const id = okReservation(reserveFor(h, 't1', [['session', 1], ['weekly_all', 1]]));
    for (const [billing, reason] of bad) {
      const c = claim(h, id, { billing: billing as BillingEvidence });
      assert.deepEqual(c.ok ? [] : c.reasons, [reason], JSON.stringify(billing));
    }
    assert.equal(h.manager.getReservation(id)?.status, 'held');
    assert.equal(h.manager.activeSlotCount(), 0);
    h.storage.close();
  });
});

describe('独立レビュー回帰 H3: 遅延到着・未来・epoch 開始前の観測でプラン縮小・providerBlocked 解除をしない', () => {
  it('プラン識別子の変更後に旧識別子の古い観測が遅れて届いても epoch・識別子・残量を戻さない', () => {
    const h = harness();
    h.manager.ingestSnapshot(snap([win('session', 60), win('weekly_all', 70)], { identity: 'plan-large' }));
    h.setTime(20);
    const changed = h.manager.ingestSnapshot(
      snap([win('session', 30, { observedAt: iso(20) }), win('weekly_all', 35, { observedAt: iso(20) })], { observedAt: iso(20), identity: 'plan-small' }),
    );
    assert.equal(changed.planChanged, true);
    assert.equal(h.manager.getPool(POOL)?.planEpoch, 1);
    // 新プランの次の full 観測で active に戻る
    h.setTime(25);
    h.manager.ingestSnapshot(snap([win('session', 30, { observedAt: iso(25) }), win('weekly_all', 35, { observedAt: iso(25) })], { observedAt: iso(25), identity: 'plan-small' }));
    assert.equal(h.manager.getPool(POOL)?.lifecycle, 'active');
    h.setTime(30);
    const late = h.manager.ingestSnapshot(
      snap([win('session', 90, { observedAt: iso(10) }), win('weekly_all', 90, { observedAt: iso(10) })], { observedAt: iso(10), identity: 'plan-large' }),
    );
    assert.deepEqual([late.accepted, late.errors], [false, ['stale-observation']]);
    const pool = h.manager.getPool(POOL);
    assert.equal(pool?.planEpoch, 1);
    assert.equal(pool?.observedPlanIdentity, 'plan-small');
    assert.equal(pool?.lifecycle, 'active');
    assert.equal(effective(h, 'session'), 30);
    h.storage.close();
  });

  it('reportPlanChange 後に届いた epoch 開始前の観測・未来時刻の観測は拒否し、epochStartedAt は巻き戻せない（SQLite でも拒否）', () => {
    const h = harness();
    h.manager.ingestSnapshot(snap([win('session', 60), win('weekly_all', 70)], { identity: 'plan-large' }));
    h.setTime(100);
    h.manager.reportPlanChange(POOL, { newPlanIdentity: 'plan-small' });
    h.setTime(110);
    const pre = h.manager.ingestSnapshot(snap([win('session', 90, { observedAt: iso(50) }), win('weekly_all', 90, { observedAt: iso(50) })], { observedAt: iso(50) }));
    assert.deepEqual(pre.errors, ['pre-epoch-observation']);
    const future = h.manager.ingestSnapshot(snap([win('session', 90, { observedAt: iso(200) }), win('weekly_all', 90, { observedAt: iso(200) })], { observedAt: iso(200) }));
    assert.deepEqual(future.errors, ['observation-in-future']);
    assert.equal(h.manager.getPool(POOL)?.lifecycle, 'plan-change-pending');
    const pool = h.manager.getPool(POOL);
    assert.ok(pool);
    assert.throws(() => h.storage.quota.upsertPool({ ...pool, epochStartedAt: iso(1) }), /epoch_started_at cannot move backwards/);
    assert.throws(() => h.storage.quota.upsertPool({ ...pool, epochStartedAt: null }), /epoch_started_at cannot move backwards/);
    assert.equal(h.manager.getPool(POOL)?.epochStartedAt, iso(100));
    h.storage.close();
  });

  it('providerBlocked はブロック記録より後に取得された有効な観測でのみ解除される（ブロック前の遅延観測では解除しない）', () => {
    const h = harness();
    h.manager.ingestSnapshot(snap([win('session', 60), win('weekly_all', 70)]));
    h.setTime(100);
    h.manager.reportProviderBlocked(POOL, null);
    h.setTime(105);
    // ブロック前（90 秒時点）に取得され、遅れて届いた観測（取り込み済みの最新よりは新しい）
    const before = h.manager.ingestSnapshot(snap([win('session', 59, { observedAt: iso(90) }), win('weekly_all', 70, { observedAt: iso(90) })], { observedAt: iso(90) }));
    assert.equal(before.accepted, true);
    assert.equal(h.manager.getPool(POOL)?.providerBlocked, true);
    assert.equal(h.manager.assessRoute(ROUTE, BINDING).status, 'blocked');
    // 残量不明の観測でも解除しない
    h.setTime(110);
    h.manager.ingestSnapshot(snap([win('session', null, { observedAt: iso(110), confidence: 'unknown' })], { observedAt: iso(110), completeness: 'partial' }));
    assert.equal(h.manager.getPool(POOL)?.providerBlocked, true);
    // ブロック後に取得された有効な観測で解除
    h.setTime(120);
    h.manager.ingestSnapshot(snap([win('session', 58, { observedAt: iso(120) }), win('weekly_all', 70, { observedAt: iso(120) })], { observedAt: iso(120) }));
    assert.equal(h.manager.getPool(POOL)?.providerBlocked, false);
    assert.equal(h.manager.getPool(POOL)?.blockedAt, null);
    h.storage.close();
  });
});

describe('独立レビュー回帰 H4: 起動前に起きていた減少を後発予約へ流用しない', () => {
  it('A 実行中に 80→73 を観測 → B（上側 7）起動・精算 → 73 のまま再観測: B の未反映量は 7 のまま、実効残量 59', () => {
    const h = harness();
    h.manager.ingestSnapshot(snap([win('session', 80), win('weekly_all', 90)]));
    const a = okReservation(reserveFor(h, 'tA', [['session', 7], ['weekly_all', 1]]));
    assert.equal(claim(h, a).ok, true);
    h.manager.markActive(a);
    const observe = (seconds: number, session: number) => {
      h.setTime(seconds);
      h.manager.ingestSnapshot(snap([win('session', session, { observedAt: iso(seconds) }), win('weekly_all', 90, { observedAt: iso(seconds) })], { observedAt: iso(seconds) }));
    };
    observe(1 * MIN, 73);
    h.setTime(2 * MIN);
    const b = okReservation(reserveFor(h, 'tB', [['session', 7], ['weekly_all', 1]]));
    assert.equal(claim(h, b).ok, true);
    h.manager.markActive(b);
    h.setTime(3 * MIN);
    h.manager.settle(b);
    observe(14 * MIN, 73); // B の精算 + reflectionLag 経過後、無変化
    assert.equal(unreflected(h, b, 'session'), 7, 'decrease observed before B launched must not be credited to B');
    assert.equal(effective(h, 'session'), 59);
    assert.deepEqual(h.manager.listDrift(POOL), []);
    // A を精算し lag 経過後に観測 → A 実行中の減少（7）は A に帰属
    h.setTime(15 * MIN);
    h.manager.settle(a);
    observe(26 * MIN, 73);
    assert.equal(unreflected(h, a, 'session'), 0);
    assert.equal(unreflected(h, b, 'session'), 7);
    assert.equal(effective(h, 'session'), 66);
    h.storage.close();
  });
});

describe('独立レビュー回帰 H5: 不可信観測・未到来リセット・リセット跨ぎ精算による過早解消をしない', () => {
  function settled(h: Harness, resetsAt = iso(6 * 3600)): string {
    h.manager.ingestSnapshot(snap([win('session', 80, { resetsAt }), win('weekly_all', 90)]));
    const id = okReservation(reserveFor(h, 't1', [['session', 20], ['weekly_all', 5]]));
    assert.equal(claim(h, id).ok, true);
    h.manager.markActive(id);
    h.setTime(10 * MIN);
    h.manager.settle(id);
    return id;
  }

  it('confidence unknown / estimated・手動入力（manual）の観測の減少では未反映残差を 1 も減らさない', () => {
    const h = harness();
    const id = settled(h);
    const cases: Array<[number, Partial<QuotaWindow>]> = [
      [21 * MIN, { confidence: 'estimated' }],
      [22 * MIN, { source: 'manual', confidence: 'estimated' }],
      [23 * MIN, { confidence: 'unknown' }],
    ];
    for (const [t, extra] of cases) {
      h.setTime(t);
      h.manager.ingestSnapshot(snap([{ ...win('session', 60, { observedAt: iso(t) }), ...extra }, win('weekly_all', 90, { observedAt: iso(t) })], { observedAt: iso(t) }));
      assert.equal(unreflected(h, id, 'session'), 20, JSON.stringify(extra));
    }
    // 検証済みの観測でだけ反映する
    h.setTime(24 * MIN);
    h.manager.ingestSnapshot(snap([win('session', 70, { observedAt: iso(24 * MIN) }), win('weekly_all', 90, { observedAt: iso(24 * MIN) })], { observedAt: iso(24 * MIN) }));
    assert.equal(unreflected(h, id, 'session'), 10);
    h.storage.close();
  });

  it('旧期間のリセット時刻が未到来のまま resetsAt だけが変わった観測ではロールオーバー扱いにせず解消しない', () => {
    const h = harness();
    const id = settled(h);
    h.setTime(21 * MIN);
    h.manager.ingestSnapshot(
      snap([win('session', 100, { observedAt: iso(21 * MIN), resetsAt: iso(11 * 3600) }), win('weekly_all', 90, { observedAt: iso(21 * MIN) })], { observedAt: iso(21 * MIN) }),
    );
    assert.equal(unreflected(h, id, 'session'), 20);
    assert.equal(effective(h, 'session'), 80);
    h.storage.close();
  });

  it('リセットを跨いで実行し、リセット後に精算した予約は新期間の初回観測だけでは解消せず、新期間の減少でのみ反映する', () => {
    const h = harness();
    h.manager.ingestSnapshot(snap([win('session', 80, { resetsAt: iso(20 * MIN) }), win('weekly_all', 90)]));
    const id = okReservation(reserveFor(h, 't1', [['session', 20], ['weekly_all', 5]]));
    assert.equal(claim(h, id).ok, true);
    h.manager.markActive(id);
    h.setTime(25 * MIN); // リセット（20 分）後に精算
    h.manager.settle(id);
    const observe = (seconds: number, session: number) => {
      h.setTime(seconds);
      h.manager.ingestSnapshot(
        snap([win('session', session, { observedAt: iso(seconds), resetsAt: iso(5 * 3600) }), win('weekly_all', 90, { observedAt: iso(seconds) })], { observedAt: iso(seconds) }),
      );
    };
    observe(26 * MIN, 100);
    assert.equal(unreflected(h, id, 'session'), 20, 'first new-period observation must not resolve a reservation settled after the reset');
    observe(36 * MIN, 90);
    assert.equal(unreflected(h, id, 'session'), 10);
    h.storage.close();
  });
});

describe('独立レビュー回帰 H6: 空 appliesToModels・部分イベントのみ・別プール窓の上書き', () => {
  it('空配列 appliesToModels の scoped 窓は全モデル（*）へ保守適用され、推定で網羅が必要', () => {
    const h = harness();
    h.manager.ingestSnapshot(snap([win('session', 60), win('weekly_all', 70), win('weekly_scoped', 12, { scope: 'model', appliesToModels: [] })]));
    const a = h.manager.assessRoute(ROUTE, BINDING);
    assert.deepEqual(a.status === 'ok' ? a.windows.map((w) => [w.windowId, w.key.scopeKey]) : a, [['session', '*'], ['weekly_all', '*'], ['weekly_scoped', '*']]);
    const r = reserveFor(h, 't1', [['session', 1], ['weekly_all', 1]]);
    assert.deepEqual(r.ok ? [] : r.reasons, ['estimate-window-uncovered:weekly_scoped']);
    h.storage.close();
  });

  it('部分イベント（partial）だけでは判定せず（no-full-snapshot）、必須と報告された account 窓は以後必須になる', () => {
    const h = harness();
    h.manager.registerPools([{ poolId: 'pool-new', requiredWindowIds: ['session'] }]);
    const binding: UsagePoolBinding = { accountPoolId: 'pool-new', modelScopedPoolIds: [] };
    h.manager.ingestSnapshot(snap([win('session', 60, { poolId: 'pool-new' })], { poolId: 'pool-new', completeness: 'partial' }));
    const partial = h.manager.assessRoute(ROUTE, binding);
    assert.deepEqual([partial.status, partial.status === 'ok' ? '' : partial.reason], ['unknown', 'required-window-missing:(no-full-snapshot)']);
    h.manager.ingestSnapshot(snap([win('session', 60, { poolId: 'pool-new' }), { ...win('weekly_all', 70, { poolId: 'pool-new' }), required: true }], { poolId: 'pool-new' }));
    assert.equal(h.manager.assessRoute(ROUTE, binding).status, 'ok');
    assert.deepEqual(h.manager.getPool('pool-new')?.stickyScopedWindows, [{ poolId: 'pool-new', windowId: 'weekly_all' }]);
    // 設定からの再登録でも学習した必須窓は消えない
    h.manager.registerPools([{ poolId: 'pool-new', requiredWindowIds: ['session'] }]);
    assert.deepEqual(h.manager.getPool('pool-new')?.stickyScopedWindows, [{ poolId: 'pool-new', windowId: 'weekly_all' }]);
    // プラン変更後は新 epoch の full 取得まで再び判定しない
    h.setTime(10);
    h.manager.reportPlanChange('pool-new', { newPlanIdentity: 'plan-x' });
    assert.equal(h.manager.getPool('pool-new')?.lastFullObservedAt, null);
    h.storage.close();
  });

  it('スナップショットのプールとも子プールとも無関係な登録済みプールの窓を含むスナップショットは丸ごと拒否する', () => {
    const h = harness();
    h.manager.registerPools([{ poolId: 'pool-other', requiredWindowIds: ['session'] }]);
    h.manager.ingestSnapshot(snap([win('session', 50, { poolId: 'pool-other' })], { poolId: 'pool-other' }));
    h.manager.ingestSnapshot(snap([win('session', 60), win('weekly_all', 70)]));
    h.setTime(10);
    const hostile = h.manager.ingestSnapshot(
      snap([win('session', 61, { observedAt: iso(10) }), win('weekly_all', 70, { observedAt: iso(10) }), win('session', 100, { poolId: 'pool-other', observedAt: iso(10) })], { observedAt: iso(10) }),
    );
    assert.deepEqual([hostile.accepted, hostile.errors], [false, ['foreign-pool-window']]);
    assert.equal(h.storage.quota.getWindow({ poolId: 'pool-other', windowId: 'session', scopeKey: '*' })?.remainingPercent, 50);
    assert.equal(h.storage.quota.getWindow({ poolId: POOL, windowId: 'session', scopeKey: '*' })?.remainingPercent, 60);
    // 子のモデル固有プール（未登録 → 子として登録、登録済みの子）の窓は受け付ける
    const child = h.manager.ingestSnapshot(
      snap([win('session', 61, { observedAt: iso(10) }), win('weekly_all', 70, { observedAt: iso(10) }), win('weekly_child', 40, { poolId: 'pool-child', observedAt: iso(10), appliesToModels: ['model-s'] })], { observedAt: iso(10) }),
    );
    assert.equal(child.accepted, true);
    assert.equal(h.manager.getPool('pool-child')?.parentAccountPoolId, POOL);
    h.storage.close();
  });
});

describe('独立レビュー回帰 H7: 非同期 onClaimed・attemptId 差替え・起動意図なしクレーム', () => {
  it('onClaimed が Promise を返したらクレーム全体をロールバックし、await 後の継続はストレージへ到達できない', async () => {
    const h = harness();
    h.manager.ingestSnapshot(snap([win('session', 90), win('weekly_all', 90)]));
    const id = okReservation(reserveFor(h, 't1', [['session', 5], ['weekly_all', 1]]));
    let continuation: Promise<string> | null = null;
    assert.throws(
      () =>
        claim(h, id, {
          onClaimed: () => {
            continuation = (async () => {
              await Promise.resolve();
              try {
                h.manager.release(id, 'late-write');
                return 'wrote';
              } catch {
                return 'blocked';
              }
            })();
            return continuation;
          },
        }),
      /Async callbacks are not allowed/,
    );
    assert.equal(h.manager.getReservation(id)?.status, 'held');
    assert.equal(h.manager.activeSlotCount(), 0);
    assert.equal(await (continuation as unknown as Promise<string>), 'blocked');
    assert.equal(h.manager.getReservation(id)?.status, 'held');
    // thenable も同様
    assert.throws(() => claim(h, id, { onClaimed: () => ({ then: () => {} }) }), /Async callbacks are not allowed/);
    assert.equal(h.manager.activeSlotCount(), 0);
    h.storage.close();
  });

  it('予約時の attemptId と異なる attemptId のクレームは attempt-id-mismatch。確定後の attemptId 変更は SQLite が拒否', () => {
    const h = harness();
    h.manager.ingestSnapshot(snap([win('session', 90), win('weekly_all', 90)]));
    const fixed = h.manager.reserve({ runId: 'run-1', taskId: 't1', attemptId: 'att-1', route: ROUTE, usagePool: BINDING, estimate: est(ROUTE, [['session', 5], ['weekly_all', 1]]), billing: billingAt(0) });
    const id = okReservation(fixed);
    const mismatch = claim(h, id, { attemptId: 'att-2' });
    assert.deepEqual(mismatch.ok ? [] : mismatch.reasons, ['attempt-id-mismatch']);
    assert.equal(h.manager.getReservation(id)?.status, 'held');
    const ok = claim(h, id, { attemptId: 'att-1' });
    assert.equal(ok.ok, true);
    assert.equal(ok.ok ? ok.slot.attemptId : '', 'att-1');
    assert.throws(() => h.storage.quota.updateReservation(id, { attemptId: 'att-2', updatedAt: iso(1) }), /attempt_id is immutable/);
    // 予約時に未指定 → クレームで確定 → 以後変更不可
    const open = okReservation(reserveFor(h, 't2', [['session', 5], ['weekly_all', 1]]));
    assert.equal(claim(h, open, { attemptId: 'att-9' }).ok, true);
    assert.equal(h.manager.getReservation(open)?.attemptId, 'att-9');
    assert.throws(() => h.storage.quota.updateReservation(open, { attemptId: null, updatedAt: iso(1) }), /attempt_id is immutable/);
    h.storage.close();
  });

  it('onClaimed 省略は allowWithoutDispatchIntent: true の明示がない限り dispatch-intent-callback-required', () => {
    const h = harness();
    h.manager.ingestSnapshot(snap([win('session', 90), win('weekly_all', 90)]));
    const id = okReservation(reserveFor(h, 't1', [['session', 5], ['weekly_all', 1]]));
    const base = { reservationId: id, route: ROUTE, usagePool: BINDING, billing: billingAt(0) };
    const denied = h.manager.claimLaunch(base);
    assert.deepEqual(denied.ok ? [] : denied.reasons, ['dispatch-intent-callback-required']);
    assert.equal(h.manager.activeSlotCount(), 0);
    assert.equal(h.manager.claimLaunch({ ...base, allowWithoutDispatchIntent: true }).ok, true);
    h.storage.close();
  });
});

describe('独立レビュー回帰 M3: 予約時の消費推定は routeId・basis・sampleSize を実行時検証する', () => {
  it('別ルートの routeId・basis 欠落・sampleSize 不正は拒否', () => {
    const h = harness();
    h.manager.ingestSnapshot(snap([win('session', 60), win('weekly_all', 70)]));
    const good = est(ROUTE, [['session', 1], ['weekly_all', 1]]) as Record<string, unknown>;
    const cases: Array<[unknown, string]> = [
      [{ ...good, routeId: 'provider-a::model-s::high' }, 'estimate-route-mismatch'],
      [{ ...good, basis: undefined }, 'estimate-invalid:basis'],
      [{ ...good, sampleSize: -1 }, 'estimate-invalid:sampleSize'],
    ];
    for (const [estimate, reason] of cases) {
      const r = h.manager.reserve({ runId: 'run-1', taskId: 't1', route: ROUTE, usagePool: BINDING, estimate: JSON.parse(JSON.stringify(estimate)) as unknown, billing: billingAt(0) });
      assert.deepEqual(r.ok ? [] : r.reasons, [reason]);
    }
    h.storage.close();
  });
});

describe('独立レビュー回帰 M4: 予約なしの急減（管理外消費・プラン変更疑い）', () => {
  it('予約なしの減少は unattributed_drift に記録し、40%pt 超の単一観測の急減は plan-change-pending に倒す', () => {
    const h = harness();
    const observe = (seconds: number, session: number, identity: string | null = 'plan-a') => {
      h.setTime(seconds);
      return h.manager.ingestSnapshot(
        snap([win('session', session, { observedAt: iso(seconds) }), win('weekly_all', 90, { observedAt: iso(seconds) })], { observedAt: iso(seconds), identity }),
      );
    };
    observe(0, 80);
    observe(60, 70);
    const small = h.manager.listDrift(POOL);
    assert.deepEqual(small.map((d) => [d.windowId, d.kind, d.excessPercent]), [['session', 'unattributed-consumption', 10]]);
    assert.equal(h.manager.getPool(POOL)?.lifecycle, 'active');
    const sudden = observe(120, 16);
    assert.ok(sudden.errors.includes('sudden-drop-suspected:session'), sudden.errors.join());
    assert.equal(sudden.lifecycle, 'plan-change-pending');
    assert.equal(h.manager.listDrift(POOL).at(-1)?.excessPercent, 54);
    const blocked = reserveFor(h, 't1', [['session', 1], ['weekly_all', 1]]);
    assert.deepEqual(blocked.ok ? [] : blocked.reasons, ['pool-plan-change-pending']);
    // 同じプラン識別子の新しい full 観測で確認され、active に戻る（epoch は変えない）
    const resumed = observe(180, 16);
    assert.equal(resumed.lifecycle, 'active');
    assert.equal(h.manager.getPool(POOL)?.planEpoch, 0);
    h.storage.close();
  });

  it('識別子を観測できない経路ではユーザー確認まで plan-change-pending を維持する', () => {
    const h = harness();
    const observe = (seconds: number, session: number) => {
      h.setTime(seconds);
      return h.manager.ingestSnapshot(snap([win('session', session, { observedAt: iso(seconds) }), win('weekly_all', 90, { observedAt: iso(seconds) })], { observedAt: iso(seconds) }));
    };
    observe(0, 80);
    assert.equal(observe(60, 20).lifecycle, 'plan-change-pending');
    assert.equal(observe(120, 20).lifecycle, 'plan-change-pending');
    assert.equal(h.manager.confirmPlan(POOL, 'plan-confirmed'), 'active');
    h.storage.close();
  });
});

describe('独立レビュー回帰 M5: execution_slots の上限は永続ポリシー slot_policy でも強制される', () => {
  it('既定ポリシー 2: 直接 INSERT で slot_limit = 3 を渡しても 3 件目・index 2 は SQLite が拒否する', () => {
    const h = harness();
    h.manager.ingestSnapshot(snap([win('session', 90), win('weekly_all', 90)]));
    assert.equal(h.manager.getSlotPolicy(), 2);
    const ids = ['t1', 't2', 't3'].map((t) => okReservation(reserveFor(h, t, [['session', 5], ['weekly_all', 1]])));
    const [r1, r2, r3] = ids as [string, string, string];
    assert.equal(claim(h, r1).ok, true);
    const direct = (slotId: string, slotIndex: number, reservationId: string, taskId: string) =>
      h.storage.quota.insertSlot({ slotId, slotIndex, slotLimit: 3, reservationId, taskId, attemptId: null, status: 'held', acquiredAt: iso(0), endedAt: null });
    // 保持 1 件でも index 2（ポリシー上限外）は拒否
    assert.throws(() => direct('slot-x', 2, r3, 't3'), /execution slot limit exceeded/);
    assert.equal(claim(h, r2).ok, true);
    // 保持 2 件 → slot_limit = 3 を渡しても拒否
    assert.throws(() => direct('slot-y', 2, r3, 't3'), /execution slot limit exceeded/);
    h.storage.close();
  });

  it('maxChildConcurrency 3 の設定でも永続ポリシーが 2 なら 3 件目は concurrency-exhausted。ポリシーを 3 にすれば通る（4 は拒否）', () => {
    const h = harness(':memory:', { ...policy, maxChildConcurrency: 3 });
    h.manager.ingestSnapshot(snap([win('session', 90), win('weekly_all', 90)]));
    const ids = ['t1', 't2', 't3'].map((t) => okReservation(reserveFor(h, t, [['session', 5], ['weekly_all', 1]])));
    const [r1, r2, r3] = ids as [string, string, string];
    assert.equal(claim(h, r1).ok, true);
    assert.equal(claim(h, r2).ok, true);
    const third = claim(h, r3);
    assert.deepEqual(third.ok ? [] : third.reasons, ['concurrency-exhausted']);
    assert.throws(() => h.manager.setSlotPolicy(4));
    assert.throws(() => h.manager.setSlotPolicy(0));
    h.manager.setSlotPolicy(3);
    assert.equal(claim(h, r3).ok, true);
    assert.equal(h.manager.activeSlotCount(), 3);
    h.storage.close();
  });
});

// ---------------------------------------------------------------------------
// Wave 1A ↔ Wave 1B 結合 E2E（M1・H1 実ファイル WAL・M2 複数アカウント）
// ---------------------------------------------------------------------------

describe('アダプター ↔ QuotaRefreshCoordinator ↔ QuotaReservationManager ↔ routeTask 結合 E2E', () => {
  const okProc = (stdout: string) => ({
    exitCode: 0,
    signal: null,
    stdout,
    stderr: '',
    timedOut: false,
    truncated: false,
    durationMs: 1,
  });

  it('3 アダプター（Antigravity / Codex / Claude）の BillingEvidence とスナップショットを無変換でルーティング・予約・起動クレームまで接続できる（M1）', async () => {
    const dbPath = join(tempDir, 'e2e-three-adapters.sqlite');
    const storage = new SqliteStorage({ dbPath });
    const now = new Date(T0);
    const clock = () => now;
    const manager = new QuotaReservationManager({ storage, policy, now: clock });
    manager.registerPools([
      { poolId: 'pool-agy', requiredWindowIds: ['five_hour', 'weekly'] },
      { poolId: 'pool-cdx', requiredWindowIds: ['primary', 'secondary'] },
      { poolId: 'pool-cld', requiredWindowIds: ['session', 'weekly_all'] },
    ]);

    const agyRunner: ProcessRunner = {
      async run() {
        return okProc(
          JSON.stringify({
            status: 'SUCCESS',
            command: {
              data: {
                groups: [
                  {
                    name: 'group-primary',
                    buckets: [
                      { window: '5h', remaining_fraction: 0.8, reset_time: iso(5 * 3600) },
                      { window: 'weekly', remaining_fraction: 0.75, reset_time: iso(7 * 86400) },
                    ],
                  },
                ],
              },
            },
          }),
        );
      },
    };
    const cdxRunner: ProcessRunner = {
      async run() {
        return okProc(
          [
            JSON.stringify({ id: 1, result: { userAgent: 'synthetic-codex' } }),
            JSON.stringify({
              id: 2,
              result: {
                ordinaryUsageAllowed: true,
                rateLimits: {
                  limitId: 'main',
                  planType: 'plan-sub',
                  credits: { hasCredits: false, unlimited: false, balance: '0' },
                  primary: { usedPercent: 30, windowDurationMins: 300, resetsAt: Math.floor((T0 + 5 * 3600 * 1000) / 1000) },
                  secondary: { usedPercent: 20, windowDurationMins: 10080, resetsAt: Math.floor((T0 + 7 * 86400 * 1000) / 1000) },
                },
              },
            }),
          ].join('\n') + '\n',
        );
      },
    };
    const cldRunner: ProcessRunner = {
      async run(_cmd, args) {
        if (args.includes('status')) {
          return okProc(JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', subscriptionType: 'plan-tier' }));
        }
        return okProc(
          [
            JSON.stringify({ type: 'system', subtype: 'init', apiKeySource: 'none' }),
            JSON.stringify({
              type: 'result',
              usage_report: {
                rate_limits: {
                  limits: [
                    { kind: 'session', percent: 15, resets_at: iso(5 * 3600) },
                    { kind: 'weekly_all', percent: 10, resets_at: iso(7 * 86400) },
                  ],
                },
              },
            }),
          ].join('\n') + '\n',
        );
      },
    };

    const agy = new AntigravityQuotaSource({
      runner: agyRunner,
      groups: [{ groupName: 'group-primary', poolId: 'pool-agy', billingAttested: true }],
      authType: 'oauth-personal',
      env: {},
      now: clock,
    });
    const cdx = new CodexQuotaSource({
      runner: cdxRunner,
      poolId: 'pool-cdx',
      authMethod: 'chatgpt',
      env: {},
      now: clock,
    });
    const cld = new ClaudeQuotaSource({
      runner: cldRunner,
      poolId: 'pool-cld',
      checkAuthStatus: true,
      env: {},
      now: clock,
    });

    const coordinator = new QuotaRefreshCoordinator({
      quota: policy.quota,
      sink: (snapshots) => {
        for (const s of snapshots) manager.ingestSnapshot(s);
      },
      now: clock,
    });

    const outcomes = await Promise.all([coordinator.ensureFresh(agy), coordinator.ensureFresh(cdx), coordinator.ensureFresh(cld)]);
    assert.deepEqual(
      outcomes.map((o) => o.status),
      ['fetched', 'fetched', 'fetched'],
    );

    const billingAgy = agy.getBillingEvidence('pool-agy');
    const billingCdx = cdx.getBillingEvidence();
    const billingCld = cld.getBillingEvidence();
    assert.ok(billingAgy && billingCdx && billingCld);
    assert.deepEqual(
      [billingAgy.class, billingCdx.class, billingCld.class],
      ['subscription-verified', 'subscription-verified', 'subscription-verified'],
    );

    const makeRoute = (
      providerInstanceId: string,
      modelId: string,
      poolId: string,
      billing: BillingEvidence,
      suitability: number,
    ): RouterRoute => ({
      providerInstanceId,
      modelId,
      reasoningEffort: 'medium',
      routeId: `${providerInstanceId}::${modelId}::medium`,
      providerOptions: { effort: 'medium' },
      usagePool: { accountPoolId: poolId, modelScopedPoolIds: [] },
      billing,
      allowedInvocations: ['interactive'],
      profile: {
        tier: 3,
        capabilities: ['coding', 'review'],
        suitabilityPriors: { feature: suitability },
        providerInstanceId,
      },
      catalogVersion: 'cat-e2e',
      availability: { inLiveCatalog: true, providerEnabled: true, authenticated: true, optionValuesSupported: true },
    });

    const routes: RouterRoute[] = [
      makeRoute('prov-agy', 'model-a', 'pool-agy', billingAgy, 70),
      makeRoute('prov-cdx', 'model-b', 'pool-cdx', billingCdx, 75),
      makeRoute('prov-cld', 'model-c', 'pool-cld', billingCld, 92),
    ];

    const quotaMap = new Map(routes.map((r) => [r.routeId, manager.assessRoute(r, r.usagePool)]));
    for (const assessment of quotaMap.values()) assert.equal(assessment.status, 'ok');

    const planFor = (planId: string, r: RouterRoute, windows: [string, number][]): ExecutionPlanCandidate => ({
      planId,
      mode: 'A',
      maxConcurrentChildren: 0,
      steps: [
        {
          stepId: `${planId}-s1`,
          role: 'implement',
          routeId: r.routeId,
          estimate: {
            routeId: r.routeId,
            perWindow: windows.map(([windowId, upper]) => ({
              poolId: r.usagePool.accountPoolId as string,
              windowId,
              lowerPercent: upper * 0.5,
              expectedPercent: upper * 0.75,
              upperPercent: upper,
              unit: 'window-percent',
            })),
            basis: 'prior',
            sampleSize: 0,
          },
          expectedMinutes: 10,
          dependsOn: [],
        },
      ],
    });

    const plans: ExecutionPlanCandidate[] = [
      planFor('plan-agy', routes[0]!, [['five_hour', 4], ['weekly', 2]]),
      planFor('plan-cdx', routes[1]!, [['primary', 4], ['secondary', 2]]),
      planFor('plan-cld', routes[2]!, [['session', 4], ['weekly_all', 2]]),
    ];

    const routed = routeTask({
      runId: 'run-e2e',
      taskId: 'task-e2e',
      now,
      policy,
      catalogVersion: 'cat-e2e',
      task: { kind: 'feature', risk: 'low', minTier: 2, requiredCapabilities: ['coding'], invocation: 'interactive' },
      routes,
      plans,
      quota: quotaMap,
      activeSlots: manager.activeSlotCount(),
    });
    assert.equal(routed.outcome, 'selected');
    assert.equal(routed.selected?.plan.planId, 'plan-cld');

    const chosenStep = routed.selected!.plan.steps[0]!;
    const chosenRoute = routes.find((r) => r.routeId === chosenStep.routeId)!;
    const reserved = manager.reserve({
      runId: 'run-e2e',
      taskId: 'task-e2e',
      attemptId: 'att-e2e',
      route: chosenRoute,
      usagePool: chosenRoute.usagePool,
      estimate: chosenStep.estimate,
      billing: chosenRoute.billing,
    });
    assert.equal(reserved.ok, true);
    if (!reserved.ok) throw new Error('unreachable');

    const claimed = manager.claimLaunch({
      reservationId: reserved.reservation.reservationId,
      attemptId: 'att-e2e',
      route: chosenRoute,
      usagePool: chosenRoute.usagePool,
      billing: chosenRoute.billing,
      onClaimed: () => {
        // outbox 相当の同期コールバック
      },
    });
    assert.equal(claimed.ok, true);
    storage.close();
  });

  it('Claude アダプターの display_name に秘密値 Bearer が含まれても、実ファイル SQLite と live -wal に 1 バイトも残留しない（H1 E2E）', async () => {
    const secretToken = 'synthAdapterWalLeak999';
    const dbPath = join(tempDir, 'e2e-claude-wal-secret.sqlite');
    const storage = new SqliteStorage({ dbPath });
    const now = new Date(T0);
    const manager = new QuotaReservationManager({ storage, policy, now: () => now });
    manager.registerPools([{ poolId: 'pool-cld-secret', requiredWindowIds: ['session', 'weekly_all'] }]);

    const cld = new ClaudeQuotaSource({
      runner: {
        async run() {
          return okProc(
            [
              JSON.stringify({ type: 'system', subtype: 'init', apiKeySource: 'none' }),
              JSON.stringify({
                type: 'result',
                usage_report: {
                  rate_limits: {
                    limits: [
                      { kind: 'session', percent: 25, resets_at: iso(5 * 3600) },
                      { kind: 'weekly_all', percent: 15, resets_at: iso(7 * 86400) },
                      {
                        kind: 'weekly_scoped',
                        percent: 40,
                        resets_at: iso(7 * 86400),
                        scope: { model: { display_name: `Authorization: Bearer ${secretToken}` } },
                      },
                    ],
                  },
                },
              }),
            ].join('\n') + '\n',
          );
        },
      },
      poolId: 'pool-cld-secret',
      env: {},
      now: () => now,
    });

    const coordinator = new QuotaRefreshCoordinator({
      quota: policy.quota,
      sink: (snapshots) => {
        for (const s of snapshots) manager.ingestSnapshot(s);
      },
      now: () => now,
    });

    const out = await coordinator.ensureFresh(cld);
    assert.equal(out.status, 'fetched');

    const stored = storage.quota.listWindows(['pool-cld-secret']);
    const scoped = stored.find((w) => w.scope === 'model');
    assert.ok(scoped);
    assert.match(scoped.windowId, /^weekly_scoped:h[0-9a-f]{16}$/);

    // close 前の実ファイル（本体 + live -wal + -shm）に秘密値が 1 バイトも残留しないこと
    for (const filePath of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
      if (!existsSync(filePath)) continue;
      const raw = readFileSync(filePath).toString('latin1');
      assert.equal(raw.includes(secretToken), false, `secret leaked in live ${filePath}`);
      assert.equal(raw.toLowerCase().includes('bearer'), false, `bearer leaked in live ${filePath}`);
    }

    storage.close();

    // close 後の本体 DB にも残留しないこと
    const closedRaw = readFileSync(dbPath).toString('latin1');
    assert.equal(closedRaw.includes(secretToken), false, 'secret leaked in closed DB');
    assert.equal(closedRaw.toLowerCase().includes('bearer'), false, 'bearer leaked in closed DB');
  });

  it('同一プロバイダー（Codex）の 2 アカウントが別 instanceKey で並列更新でき、鮮度キャッシュ・失敗バックオフが干渉しない（M2 E2E）', async () => {
    const storage = new SqliteStorage({ dbPath: ':memory:' });
    const now = new Date(T0);
    const manager = new QuotaReservationManager({ storage, policy, now: () => now });
    manager.registerPools([
      { poolId: 'pool-cdx-acct-a', requiredWindowIds: ['primary', 'secondary'] },
      { poolId: 'pool-cdx-acct-b', requiredWindowIds: ['primary', 'secondary'] },
    ]);

    let callsA = 0;
    let callsB = 0;
    const makeCodexStdout = (primaryUsed: number) =>
      [
        JSON.stringify({ id: 1, result: { userAgent: 'synthetic-codex' } }),
        JSON.stringify({
          id: 2,
          result: {
            ordinaryUsageAllowed: true,
            rateLimits: {
              limitId: 'main',
              planType: 'plan-sub',
              credits: { hasCredits: false, unlimited: false, balance: '0' },
              primary: { usedPercent: primaryUsed, windowDurationMins: 300, resetsAt: Math.floor((T0 + 5 * 3600 * 1000) / 1000) },
              secondary: { usedPercent: 10, windowDurationMins: 10080, resetsAt: Math.floor((T0 + 7 * 86400 * 1000) / 1000) },
            },
          },
        }),
      ].join('\n') + '\n';

    const acctA = new CodexQuotaSource({
      runner: {
        async run() {
          callsA += 1;
          return okProc(makeCodexStdout(20));
        },
      },
      poolId: 'pool-cdx-acct-a',
      authMethod: 'chatgpt',
      env: {},
      now: () => now,
    });
    const acctB = new CodexQuotaSource({
      runner: {
        async run() {
          callsB += 1;
          return okProc(makeCodexStdout(55));
        },
      },
      poolId: 'pool-cdx-acct-b',
      authMethod: 'chatgpt',
      env: {},
      now: () => now,
    });

    assert.equal(acctA.sourceId, acctB.sourceId);
    assert.notEqual(acctA.instanceKey, acctB.instanceKey);

    const coordinator = new QuotaRefreshCoordinator({
      quota: policy.quota,
      sink: (snapshots) => {
        for (const s of snapshots) manager.ingestSnapshot(s);
      },
      now: () => now,
    });

    const [resA, resB] = await Promise.all([coordinator.ensureFresh(acctA), coordinator.ensureFresh(acctB)]);
    assert.equal(resA.status, 'fetched');
    assert.equal(resB.status, 'fetched');
    assert.deepEqual([callsA, callsB], [1, 1]);
    assert.equal(storage.quota.getWindow({ poolId: 'pool-cdx-acct-a', windowId: 'primary', scopeKey: '*' })?.remainingPercent, 80);
    assert.equal(storage.quota.getWindow({ poolId: 'pool-cdx-acct-b', windowId: 'primary', scopeKey: '*' })?.remainingPercent, 45);
    storage.close();
  });
});

// ---------------------------------------------------------------------------
// Round 2 独立レビュー回帰（R2-1〜R2-4。R2-5 は tests/unit/quota-and-router.test.ts）
// ---------------------------------------------------------------------------

describe('独立レビュー Round 2 回帰（R2-1〜R2-4）', () => {
  it('R2-1 (H2): evidence が空の subscription-verified / paid-api は予約・起動クレームともに billing-invalid で拒否する', () => {
    const h = harness();
    h.manager.ingestSnapshot(snap([win('session', 60), win('weekly_all', 70)]));
    const emptySub = { class: 'subscription-verified', verifiedAt: iso(0), evidence: [] } as BillingEvidence;
    const emptyPaid = { class: 'paid-api', verifiedAt: iso(0), evidence: [], budgetCapConfigured: true } as BillingEvidence;
    for (const billing of [emptySub, emptyPaid]) {
      const r = h.manager.reserve({ runId: 'run-r2', taskId: 't-empty', route: ROUTE, usagePool: BINDING, estimate: est(ROUTE, [['session', 1], ['weekly_all', 1]]), billing });
      assert.deepEqual(r.ok ? [] : r.reasons, ['billing-invalid']);
    }
    const id = okReservation(reserveFor(h, 't-ok', [['session', 1], ['weekly_all', 1]]));
    const c = claim(h, id, { billing: emptySub });
    assert.deepEqual(c.ok ? [] : c.reasons, ['billing-invalid']);
    assert.equal(h.manager.getReservation(id)?.status, 'held');
    assert.equal(h.manager.activeSlotCount(), 0);
    h.storage.close();
  });

  it('R2-2 (H3): 手動・推定・無関係なモデル固有窓の部分観測では providerBlocked を解除しない', () => {
    const h = harness();
    h.manager.ingestSnapshot(snap([win('session', 60), win('weekly_all', 70)]));
    h.setTime(100);
    h.manager.reportProviderBlocked(POOL, null);

    // 1) 別モデル向けの manual + estimated 部分観測
    h.setTime(110);
    h.manager.ingestSnapshot(
      snap(
        [
          {
            ...win('weekly_scoped', 50, { observedAt: iso(110), scope: 'model', appliesToModels: ['model-other'], confidence: 'estimated' }),
            source: 'manual',
          },
        ],
        { observedAt: iso(110), completeness: 'partial' },
      ),
    );
    assert.equal(h.manager.getPool(POOL)?.providerBlocked, true);
    assert.equal(h.manager.assessRoute(ROUTE, BINDING).status, 'blocked');

    // 2) プロバイダー由来の verified でも必須アカウント窓を含まない別モデル固有窓のみでは解除しない
    h.setTime(120);
    h.manager.ingestSnapshot(
      snap([win('weekly_scoped', 50, { observedAt: iso(120), scope: 'model', appliesToModels: ['model-other'], confidence: 'verified' })], {
        observedAt: iso(120),
        completeness: 'partial',
      }),
    );
    assert.equal(h.manager.getPool(POOL)?.providerBlocked, true);

    // 3) 必須アカウント窓がすべてブロック後の verified プロバイダー観測で揃って初めて解除
    h.setTime(130);
    h.manager.ingestSnapshot(snap([win('session', 58, { observedAt: iso(130) }), win('weekly_all', 69, { observedAt: iso(130) })], { observedAt: iso(130) }));
    assert.equal(h.manager.getPool(POOL)?.providerBlocked, false);
    assert.equal(h.manager.assessRoute(ROUTE, BINDING).status, 'ok');
    h.storage.close();
  });

  it('R2-3 (H4): 途中に estimated 減少観測を挟んでも起動前の減少を後発予約 B へ誤帰属させない', () => {
    const h = harness();
    h.manager.ingestSnapshot(snap([win('session', 80), win('weekly_all', 90)]));
    const a = okReservation(reserveFor(h, 'tA', [['session', 7], ['weekly_all', 1]]));
    assert.equal(claim(h, a).ok, true);
    h.manager.markActive(a);

    // 1 分: estimated 残 73
    h.setTime(1 * MIN);
    h.manager.ingestSnapshot(
      snap(
        [
          win('session', 73, { observedAt: iso(1 * MIN), confidence: 'estimated' }),
          win('weekly_all', 90, { observedAt: iso(1 * MIN), confidence: 'verified' }),
        ],
        { observedAt: iso(1 * MIN) },
      ),
    );

    // 2 分: B（上側 7）起動 → 3 分: B 精算
    h.setTime(2 * MIN);
    const b = okReservation(reserveFor(h, 'tB', [['session', 7], ['weekly_all', 1]]));
    assert.equal(claim(h, b).ok, true);
    h.manager.markActive(b);
    h.setTime(3 * MIN);
    h.manager.settle(b);

    // 14 分: verified 残 73（A は実行中）→ B 未反映 7・実効残量 59・不要ドリフトなし
    h.setTime(14 * MIN);
    h.manager.ingestSnapshot(snap([win('session', 73, { observedAt: iso(14 * MIN) }), win('weekly_all', 90, { observedAt: iso(14 * MIN) })], { observedAt: iso(14 * MIN) }));
    assert.equal(unreflected(h, b, 'session'), 7);
    assert.equal(effective(h, 'session'), 59);
    assert.deepEqual(h.manager.listDrift(POOL), []);

    // 15 分: A 精算 → 26 分: verified 残 73 → 減少 7 は A に帰属、B はなお 7
    h.setTime(15 * MIN);
    h.manager.settle(a);
    h.setTime(26 * MIN);
    h.manager.ingestSnapshot(snap([win('session', 73, { observedAt: iso(26 * MIN) }), win('weekly_all', 90, { observedAt: iso(26 * MIN) })], { observedAt: iso(26 * MIN) }));
    assert.equal(unreflected(h, a, 'session'), 0);
    assert.equal(unreflected(h, b, 'session'), 7);
    assert.equal(effective(h, 'session'), 66);

    // 30 分: verified 残 66（B の実消費が反映）→ B も解消
    h.setTime(30 * MIN);
    h.manager.ingestSnapshot(snap([win('session', 66, { observedAt: iso(30 * MIN) }), win('weekly_all', 90, { observedAt: iso(30 * MIN) })], { observedAt: iso(30 * MIN) }));
    assert.equal(unreflected(h, b, 'session'), 0);
    assert.equal(effective(h, 'session'), 66);
    h.storage.close();
  });

  it('R2-4 (H6): 空 windows や全窓不正の completeness: full スナップショットでは lastFullObservedAt を更新せず unknown を維持する', () => {
    const h = harness();
    h.manager.registerPools([{ poolId: 'pool-r24', requiredWindowIds: ['session', 'weekly_all'] }]);
    const binding: UsagePoolBinding = { accountPoolId: 'pool-r24', modelScopedPoolIds: [] };

    // 部分観測で必須窓を揃える
    h.manager.ingestSnapshot(
      snap([win('session', 60, { poolId: 'pool-r24' }), win('weekly_all', 70, { poolId: 'pool-r24' })], { poolId: 'pool-r24', completeness: 'partial' }),
    );
    assert.equal(h.manager.assessRoute(ROUTE, binding).status, 'unknown');

    // 1) windows: [] の full
    h.setTime(10);
    const emptyFull = h.manager.ingestSnapshot(snap([], { poolId: 'pool-r24', observedAt: iso(10), completeness: 'full' }));
    assert.equal(emptyFull.updatedWindows, 0);
    assert.equal(h.manager.getPool('pool-r24')?.lastFullObservedAt, null);
    assert.equal(h.manager.assessRoute(ROUTE, binding).status, 'unknown');

    // 2) windows: [{}] の full（window-schema-invalid）
    h.setTime(20);
    const brokenFull = h.manager.ingestSnapshot(snap([{} as unknown as QuotaWindow], { poolId: 'pool-r24', observedAt: iso(20), completeness: 'full' }));
    assert.equal(brokenFull.updatedWindows, 0);
    assert.ok(brokenFull.errors.includes('window-schema-invalid'));
    assert.equal(h.manager.getPool('pool-r24')?.lastFullObservedAt, null);
    assert.equal(h.manager.assessRoute(ROUTE, binding).status, 'unknown');

    // 3) 必須窓が欠けた full（session のみ）も不可
    h.setTime(30);
    h.manager.ingestSnapshot(snap([win('session', 59, { poolId: 'pool-r24', observedAt: iso(30) })], { poolId: 'pool-r24', observedAt: iso(30), completeness: 'full' }));
    assert.equal(h.manager.getPool('pool-r24')?.lastFullObservedAt, null);
    assert.equal(h.manager.assessRoute(ROUTE, binding).status, 'unknown');

    // 4) 全必須窓を含む実質的な full で初めて ok
    h.setTime(40);
    h.manager.ingestSnapshot(
      snap([win('session', 58, { poolId: 'pool-r24', observedAt: iso(40) }), win('weekly_all', 69, { poolId: 'pool-r24', observedAt: iso(40) })], {
        poolId: 'pool-r24',
        observedAt: iso(40),
        completeness: 'full',
      }),
    );
    assert.equal(h.manager.getPool('pool-r24')?.lastFullObservedAt, iso(40));
    assert.equal(h.manager.assessRoute(ROUTE, binding).status, 'ok');
    h.storage.close();
  });
});

// ---------------------------------------------------------------------------
// Round 3 独立レビュー回帰（R3-1〜R3-3。R3-4 は tests/unit/quota-and-router.test.ts）
// ---------------------------------------------------------------------------

describe('独立レビュー Round 3 回帰（R3-1〜R3-3）', () => {
  it('R3-1 (H3): アカウント必須窓と同じ windowId を持つ別モデル固有窓の verified 観測では providerBlocked を解除しない', () => {
    const h = harness();
    h.manager.ingestSnapshot(snap([win('session', 60), win('weekly_all', 70)]));
    h.setTime(100);
    h.manager.reportProviderBlocked(POOL, null);

    // 同一 windowId だが scope: 'model'・別モデル向けの verified 部分観測
    h.setTime(120);
    h.manager.ingestSnapshot(
      snap(
        [
          win('session', 55, { observedAt: iso(120), scope: 'model', appliesToModels: ['model-other'], confidence: 'verified' }),
          win('weekly_all', 65, { observedAt: iso(120), scope: 'model', appliesToModels: ['model-other'], confidence: 'verified' }),
        ],
        { observedAt: iso(120), completeness: 'partial' },
      ),
    );
    assert.equal(h.manager.getPool(POOL)?.providerBlocked, true);
    assert.equal(h.manager.assessRoute(ROUTE, BINDING).status, 'blocked');

    // アカウント必須窓自身の verified 観測で解除
    h.setTime(130);
    h.manager.ingestSnapshot(snap([win('session', 55, { observedAt: iso(130) }), win('weekly_all', 65, { observedAt: iso(130) })], { observedAt: iso(130) }));
    assert.equal(h.manager.getPool(POOL)?.providerBlocked, false);
    assert.equal(h.manager.assessRoute(ROUTE, BINDING).status, 'ok');
    h.storage.close();
  });

  it('R3-2 (H4): 複数の後発予約（B・C）が同じ起動後減少量（73→70 = 3pt）を重複帰属しない', () => {
    const h = harness();
    h.manager.ingestSnapshot(snap([win('session', 80), win('weekly_all', 90)]));
    const a = okReservation(reserveFor(h, 'tA', [['session', 7], ['weekly_all', 1]]));
    assert.equal(claim(h, a).ok, true);
    h.manager.markActive(a);

    // 1 分: estimated 残 73
    h.setTime(1 * MIN);
    h.manager.ingestSnapshot(
      snap(
        [
          win('session', 73, { observedAt: iso(1 * MIN), confidence: 'estimated' }),
          win('weekly_all', 90, { observedAt: iso(1 * MIN), confidence: 'verified' }),
        ],
        { observedAt: iso(1 * MIN) },
      ),
    );

    // 2〜3 分: B（上側 7）起動・精算
    h.setTime(2 * MIN);
    const b = okReservation(reserveFor(h, 'tB', [['session', 7], ['weekly_all', 1]]));
    assert.equal(claim(h, b).ok, true);
    h.manager.markActive(b);
    h.setTime(3 * MIN);
    h.manager.settle(b);

    // 3〜4 分: C（上側 7）起動・精算
    const c = okReservation(reserveFor(h, 'tC', [['session', 7], ['weekly_all', 1]]));
    assert.equal(claim(h, c).ok, true);
    h.manager.markActive(c);
    h.setTime(4 * MIN);
    h.manager.settle(c);

    // 15 分: verified 残 70（A は実行中）→ B+C 合算控除は最大 3（未反映合計 11）、実効残量は最大 52
    h.setTime(15 * MIN);
    h.manager.ingestSnapshot(snap([win('session', 70, { observedAt: iso(15 * MIN) }), win('weekly_all', 90, { observedAt: iso(15 * MIN) })], { observedAt: iso(15 * MIN) }));
    const ub = unreflected(h, b, 'session');
    const uc = unreflected(h, c, 'session');
    assert.equal(ub, 4);
    assert.equal(uc, 7);
    assert.equal(ub + uc, 11);
    assert.equal(effective(h, 'session'), 52);
    assert.deepEqual(h.manager.listDrift(POOL), []);

    // 16 分: A 精算 → 27 分: verified 残 70 → 80→73 の 7pt は A に帰属し、B+C の未反映合計はなお 11
    h.setTime(16 * MIN);
    h.manager.settle(a);
    h.setTime(27 * MIN);
    h.manager.ingestSnapshot(snap([win('session', 70, { observedAt: iso(27 * MIN) }), win('weekly_all', 90, { observedAt: iso(27 * MIN) })], { observedAt: iso(27 * MIN) }));
    assert.equal(unreflected(h, a, 'session'), 0);
    assert.equal(unreflected(h, b, 'session') + unreflected(h, c, 'session'), 11);
    assert.equal(effective(h, 'session'), 59);
    h.storage.close();
  });

  it('R3-3 (H6): アカウント必須窓と同じ windowId を持つ別モデル固有窓だけの completeness: full では lastFullObservedAt を更新しない', () => {
    const h = harness();
    h.manager.registerPools([{ poolId: 'pool-r33', requiredWindowIds: ['session', 'weekly_all'] }]);
    const binding: UsagePoolBinding = { accountPoolId: 'pool-r33', modelScopedPoolIds: [] };

    // 部分観測でアカウント必須窓を揃える
    h.manager.ingestSnapshot(
      snap([win('session', 60, { poolId: 'pool-r33' }), win('weekly_all', 70, { poolId: 'pool-r33' })], { poolId: 'pool-r33', completeness: 'partial' }),
    );
    assert.equal(h.manager.assessRoute(ROUTE, binding).status, 'unknown');

    // 同名 windowId だが scope: 'model'（別モデル）だけの full スナップショット
    h.setTime(10);
    h.manager.ingestSnapshot(
      snap(
        [
          win('session', 55, { poolId: 'pool-r33', observedAt: iso(10), scope: 'model', appliesToModels: ['model-other'] }),
          win('weekly_all', 65, { poolId: 'pool-r33', observedAt: iso(10), scope: 'model', appliesToModels: ['model-other'] }),
        ],
        { poolId: 'pool-r33', observedAt: iso(10), completeness: 'full' },
      ),
    );
    assert.equal(h.manager.getPool('pool-r33')?.lastFullObservedAt, null);
    assert.equal(h.manager.assessRoute(ROUTE, binding).status, 'unknown');

    // アカウント窓を含む full で初めて ok
    h.setTime(20);
    h.manager.ingestSnapshot(
      snap([win('session', 58, { poolId: 'pool-r33', observedAt: iso(20) }), win('weekly_all', 68, { poolId: 'pool-r33', observedAt: iso(20) })], {
        poolId: 'pool-r33',
        observedAt: iso(20),
        completeness: 'full',
      }),
    );
    assert.equal(h.manager.getPool('pool-r33')?.lastFullObservedAt, iso(20));
    assert.equal(h.manager.assessRoute(ROUTE, binding).status, 'ok');
    h.storage.close();
  });
});

// ---------------------------------------------------------------------------
// Round 4 独立レビュー回帰（R4-1・R4-2）
// ---------------------------------------------------------------------------

describe('独立レビュー Round 4 回帰（R4-1・R4-2）', () => {
  it('R4-1 (HIGH): 両端点を欠く旧形式の永続台帳から再開しても消費済み区間を復活させず重複控除しない', () => {
    const h = harness();
    h.manager.ingestSnapshot(snap([win('session', 80), win('weekly_all', 90)]));
    const a = okReservation(reserveFor(h, 'tA', [['session', 7], ['weekly_all', 1]]));
    assert.equal(claim(h, a).ok, true);
    h.manager.markActive(a);

    // 1 分: estimated 残 73 → 2〜3 分: B 起動・精算
    h.setTime(1 * MIN);
    h.manager.ingestSnapshot(
      snap([win('session', 73, { observedAt: iso(1 * MIN), confidence: 'estimated' }), win('weekly_all', 90, { observedAt: iso(1 * MIN) })], {
        observedAt: iso(1 * MIN),
      }),
    );
    h.setTime(2 * MIN);
    const b = okReservation(reserveFor(h, 'tB', [['session', 7], ['weekly_all', 1]]));
    assert.equal(claim(h, b).ok, true);
    h.manager.markActive(b);
    h.setTime(3 * MIN);
    h.manager.settle(b);

    // 14 分: verified 残 70 → B に 3 帰属（未反映 4）、保留区間 [73, 80]
    h.setTime(14 * MIN);
    h.manager.ingestSnapshot(snap([win('session', 70, { observedAt: iso(14 * MIN) }), win('weekly_all', 90, { observedAt: iso(14 * MIN) })], { observedAt: iso(14 * MIN) }));
    assert.equal(unreflected(h, b, 'session'), 4);

    // 旧形式の永続台帳を再現（pendingEvents から fromRemainingPercent / toRemainingPercent を除去）
    const key = { poolId: POOL, windowId: 'session', scopeKey: '*' };
    const ledger = h.storage.quota.getLedger(key);
    assert.ok(ledger && ledger.pendingEvents.length === 1);
    h.storage.quota.upsertLedger({
      ...ledger,
      pendingEvents: ledger.pendingEvents.map(({ amountPercent, fromObservedAt, toObservedAt }) => ({
        amountPercent,
        fromObservedAt,
        toObservedAt,
      })),
    });

    // 15 分: 同じ verified 残 70 を再観測しても旧形式保留量から重複控除しない（未反映 4 を維持）
    h.setTime(15 * MIN);
    h.manager.ingestSnapshot(snap([win('session', 70, { observedAt: iso(15 * MIN) }), win('weekly_all', 90, { observedAt: iso(15 * MIN) })], { observedAt: iso(15 * MIN) }));
    assert.equal(unreflected(h, b, 'session'), 4);
    assert.equal(effective(h, 'session'), 59);
    h.storage.close();
  });

  it('R4-2 (MEDIUM): 先発 A・後発 B の順に精算した場合、A に [73, 80]（7pt）・B に [70, 73]（3pt）を帰属し不要なドリフトを出さない', () => {
    const h = harness();
    h.manager.ingestSnapshot(snap([win('session', 80), win('weekly_all', 90)]));
    const a = okReservation(reserveFor(h, 'tA', [['session', 7], ['weekly_all', 1]]));
    assert.equal(claim(h, a).ok, true);
    h.manager.markActive(a);

    // 1 分: estimated 残 73 → 2 分: B 起動
    h.setTime(1 * MIN);
    h.manager.ingestSnapshot(
      snap([win('session', 73, { observedAt: iso(1 * MIN), confidence: 'estimated' }), win('weekly_all', 90, { observedAt: iso(1 * MIN) })], {
        observedAt: iso(1 * MIN),
      }),
    );
    h.setTime(2 * MIN);
    const b = okReservation(reserveFor(h, 'tB', [['session', 7], ['weekly_all', 1]]));
    assert.equal(claim(h, b).ok, true);
    h.manager.markActive(b);

    // 3 分: A 精算 → 4 分: B 精算（FIFO は A → B）
    h.setTime(3 * MIN);
    h.manager.settle(a);
    h.setTime(4 * MIN);
    h.manager.settle(b);

    // 15 分: 双方の reflectionLag 経過後に verified 残 70 → A 未反映 0・B 未反映 4・未帰属ドリフト 0
    h.setTime(15 * MIN);
    h.manager.ingestSnapshot(snap([win('session', 70, { observedAt: iso(15 * MIN) }), win('weekly_all', 90, { observedAt: iso(15 * MIN) })], { observedAt: iso(15 * MIN) }));
    assert.equal(unreflected(h, a, 'session'), 0);
    assert.equal(unreflected(h, b, 'session'), 4);
    assert.deepEqual(h.manager.listDrift(POOL), []);
    assert.equal(effective(h, 'session'), 66);
    h.storage.close();
  });

  it('R5-1 (MEDIUM): 同一観測時刻の複数保留断片（[70,73] と [75,80]）でも上端側から消費し不要ドリフトを出さない', () => {
    const h = harness(':memory:', { ...policy, maxChildConcurrency: 3 });
    h.manager.setSlotPolicy(3);
    h.manager.ingestSnapshot(snap([win('session', 80), win('weekly_all', 90)]));
    const a = okReservation(reserveFor(h, 'tA', [['session', 5], ['weekly_all', 1]]));
    assert.equal(claim(h, a).ok, true);
    h.manager.markActive(a);

    // estimated 75 で B（上限 2）起動
    h.setTime(1 * MIN);
    h.manager.ingestSnapshot(
      snap([win('session', 75, { observedAt: iso(1 * MIN), confidence: 'estimated' }), win('weekly_all', 90, { observedAt: iso(1 * MIN) })], {
        observedAt: iso(1 * MIN),
      }),
    );
    const b = okReservation(reserveFor(h, 'tB', [['session', 2], ['weekly_all', 1]]));
    assert.equal(claim(h, b).ok, true);
    h.manager.markActive(b);

    // estimated 73 で C（上限 3）起動
    h.setTime(2 * MIN);
    h.manager.ingestSnapshot(
      snap([win('session', 73, { observedAt: iso(2 * MIN), confidence: 'estimated' }), win('weekly_all', 90, { observedAt: iso(2 * MIN) })], {
        observedAt: iso(2 * MIN),
      }),
    );
    const c = okReservation(reserveFor(h, 'tC', [['session', 3], ['weekly_all', 1]]));
    assert.equal(claim(h, c).ok, true);
    h.manager.markActive(c);

    // 精算順: B=3分, A=6分, C=7分
    h.setTime(3 * MIN);
    h.manager.settle(b);
    h.setTime(6 * MIN);
    h.manager.settle(a);
    h.setTime(7 * MIN);
    h.manager.settle(c);

    // 14 分: verified 70 → B のみ lag 経過済み。[73,75] 消費後、[70,73] と [75,80] が保留
    h.setTime(14 * MIN);
    h.manager.ingestSnapshot(snap([win('session', 70, { observedAt: iso(14 * MIN) }), win('weekly_all', 90, { observedAt: iso(14 * MIN) })], { observedAt: iso(14 * MIN) }));
    assert.equal(unreflected(h, b, 'session'), 0);

    // 18 分: 同値再観測 → A が [75,80]、C が [70,73] を消費し全予約未反映 0・ドリフト 0
    h.setTime(18 * MIN);
    h.manager.ingestSnapshot(snap([win('session', 70, { observedAt: iso(18 * MIN) }), win('weekly_all', 90, { observedAt: iso(18 * MIN) })], { observedAt: iso(18 * MIN) }));
    assert.equal(unreflected(h, a, 'session'), 0);
    assert.equal(unreflected(h, b, 'session'), 0);
    assert.equal(unreflected(h, c, 'session'), 0);
    assert.deepEqual(h.manager.listDrift(POOL), []);
    h.storage.close();
  });

  it('R5-2 (MEDIUM): explainable 照合は古い区間から先に照合し、後発予約の起動時刻制約で古い区間を誤ドリフトにしない', () => {
    const h = harness();
    h.manager.ingestSnapshot(snap([win('session', 80), win('weekly_all', 90)]));
    const a = okReservation(reserveFor(h, 'tA', [['session', 5], ['weekly_all', 1]]));
    assert.equal(claim(h, a).ok, true);
    h.manager.markActive(a);

    // 1 分: verified 75 → 古い区間 [75, 80]（1 分）
    h.setTime(1 * MIN);
    h.manager.ingestSnapshot(snap([win('session', 75, { observedAt: iso(1 * MIN) }), win('weekly_all', 90, { observedAt: iso(1 * MIN) })], { observedAt: iso(1 * MIN) }));

    // 2 分: estimated 81 → 3 分: B（基準 81・上限 5）起動
    h.setTime(2 * MIN);
    h.manager.ingestSnapshot(
      snap([win('session', 81, { observedAt: iso(2 * MIN), confidence: 'estimated' }), win('weekly_all', 90, { observedAt: iso(2 * MIN) })], {
        observedAt: iso(2 * MIN),
      }),
    );
    h.setTime(3 * MIN);
    const b = okReservation(reserveFor(h, 'tB', [['session', 5], ['weekly_all', 1]]));
    assert.equal(claim(h, b).ok, true);
    h.manager.markActive(b);

    // 4 分: verified 70 → 新区間 [70, 75]（4 分）。古い区間を A・新区間を B が説明しドリフト 0
    h.setTime(4 * MIN);
    h.manager.ingestSnapshot(snap([win('session', 70, { observedAt: iso(4 * MIN) }), win('weekly_all', 90, { observedAt: iso(4 * MIN) })], { observedAt: iso(4 * MIN) }));
    assert.deepEqual(h.manager.listDrift(POOL), []);

    // 5 分・6 分で A・B を精算 → 17 分に 70 再観測 → 双方未反映 0・ドリフト 0
    h.setTime(5 * MIN);
    h.manager.settle(a);
    h.setTime(6 * MIN);
    h.manager.settle(b);
    h.setTime(17 * MIN);
    h.manager.ingestSnapshot(snap([win('session', 70, { observedAt: iso(17 * MIN) }), win('weekly_all', 90, { observedAt: iso(17 * MIN) })], { observedAt: iso(17 * MIN) }));
    assert.equal(unreflected(h, a, 'session'), 0);
    assert.equal(unreflected(h, b, 'session'), 0);
    assert.deepEqual(h.manager.listDrift(POOL), []);
    h.storage.close();
  });
});
