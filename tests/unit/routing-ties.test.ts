/**
 * AO-022: 相対コスト係数・タイブレーク順（期待消費 → tier → planId）・ハードフィルタを緩めない性質の単体テスト
 *
 * 実行: node --test tests/unit/routing-ties.test.ts
 * モックと匿名フィクスチャのみ（実 LLM・プロバイダー認証・契約使用量は使わない）。
 */
import assert from 'node:assert/strict';
import { dirname, join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadPolicyConfig } from '../../src/core/config/loader.ts';
import type { ConsumptionEstimate, CostMultipliers, ExecutionPlanCandidate, PolicyConfig, ReasoningEffort, RouteKey } from '../../src/core/contracts/schemas.ts';
import type { EffectiveWindow, RouteQuotaAssessment } from '../../src/core/quota/cache.ts';
import { costMultiplier, scaleConsumptionEstimate } from '../../src/core/router/cost.ts';
import { displayRouteId, routeTask } from '../../src/core/router/router.ts';
import type { RouterInput, RouterRoute, RouterTask } from '../../src/core/router/router.ts';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const policy: PolicyConfig = loadPolicyConfig(join(repoRoot, 'config', 'policies.yaml'));
const T0 = Date.parse('2026-12-18T00:00:00.000Z');
const iso = (offsetSeconds: number): string => new Date(T0 + offsetSeconds * 1000).toISOString();
const NOW = new Date(T0);

// ---------------------------------------------------------------------------
// フィクスチャ（quota-and-router.test.ts と同じ形の匿名データ）
// ---------------------------------------------------------------------------

function route(provider: string, modelId: string, effort: ReasoningEffort, pool: string, tier: 0 | 1 | 2 | 3 | 4, suitability = 50, kind = 'feature'): RouterRoute {
  const key: RouteKey = { providerInstanceId: provider, modelId, reasoningEffort: effort };
  return {
    ...key,
    routeId: displayRouteId(key),
    providerOptions: { effort },
    usagePool: { accountPoolId: pool, modelScopedPoolIds: [] },
    billing: { class: 'subscription-verified', evidence: ['auth-status:subscription'], verifiedAt: iso(0) },
    allowedInvocations: ['interactive'],
    profile: { tier, capabilities: [], suitabilityPriors: { [kind]: suitability }, providerInstanceId: provider },
    catalogVersion: 'catalog-test',
    availability: { inLiveCatalog: true, providerEnabled: true, authenticated: true, optionValuesSupported: true },
  };
}

function okAssessment(poolId: string, remaining = 80): RouteQuotaAssessment {
  const windows: EffectiveWindow[] = ['session', 'weekly_all'].map((windowId) => ({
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
  }));
  return { status: 'ok', pools: [{ poolId, planEpoch: 0, latestSnapshotId: `snap-${poolId}` }], windows };
}

/** 各窓 `[upper/4, upper/2, upper]` の見積り（`session` と `weekly_all`）。 */
function rawEstimate(r: RouterRoute, session: number, weekly: number): ConsumptionEstimate {
  const pool = r.usagePool.accountPoolId ?? 'none';
  const entry = (windowId: string, upper: number) => ({ poolId: pool, windowId, lowerPercent: upper / 4, expectedPercent: upper / 2, upperPercent: upper });
  return { routeId: r.routeId, basis: 'prior', sampleSize: 0, perWindow: [entry('session', session), entry('weekly_all', weekly)] };
}

interface StepSpec {
  role?: ExecutionPlanCandidate['steps'][number]['role'];
  route: RouterRoute;
  session: number;
  weekly: number;
  /** 見積りへ掛ける係数（既定 1.0）。 */
  multiplier?: number;
}

function plan(planId: string, steps: StepSpec[], extra: Partial<ExecutionPlanCandidate> = {}): ExecutionPlanCandidate {
  return {
    planId,
    mode: 'A',
    maxConcurrentChildren: 0,
    steps: steps.map((s, i) => ({
      stepId: `${planId}-s${i}`,
      role: s.role ?? 'implement',
      routeId: s.route.routeId,
      estimate: scaleConsumptionEstimate(rawEstimate(s.route, s.session, s.weekly), s.multiplier ?? 1),
      expectedMinutes: 10,
      dependsOn: i === 0 ? [] : [`${planId}-s${i - 1}`],
    })),
    ...extra,
  };
}

const TASK: RouterTask = { kind: 'feature', risk: 'normal', minTier: 1, requiredCapabilities: [], invocation: 'interactive' };

function input(routes: RouterRoute[], plans: ExecutionPlanCandidate[], partial: Partial<RouterInput> = {}, remaining = 80): RouterInput {
  return {
    runId: 'run-u',
    taskId: 'task-u',
    now: NOW,
    policy,
    catalogVersion: 'catalog-test',
    task: TASK,
    routes,
    plans,
    quota: new Map(routes.map((r) => [r.routeId, okAssessment(r.usagePool.accountPoolId ?? '', remaining)])),
    activeSlots: 0,
    decisionId: 'decision-u',
    ...partial,
  };
}

/** tieEpsilon を広げた方針。スコアが僅かに違っても同点扱いにして、タイブレークの各段だけを検証する。 */
const WIDE_EPS: PolicyConfig = { ...policy, routing: { ...policy.routing, tieEpsilon: 5 } };

// ---------------------------------------------------------------------------
// 相対コスト係数（cost.ts）
// ---------------------------------------------------------------------------

describe('AO-022: costMultiplier / scaleConsumptionEstimate', () => {
  const table: CostMultipliers = { tier: { 1: 0.5, 3: 1, 4: 1.5 }, effort: { low: 0.7, high: 1.3, max: 2 } };

  it('tier と推論強度の係数の積。未設定の表・キー・tier 不明は 1.0', () => {
    assert.equal(costMultiplier(table, 4, 'max'), 3);
    assert.equal(costMultiplier(table, 1, 'low'), 0.5 * 0.7);
    assert.equal(costMultiplier(table, 2, 'medium'), 1, '未設定キーは 1.0');
    assert.equal(costMultiplier(table, undefined, 'high'), 1.3, 'tier 不明は tier 係数なし');
    assert.equal(costMultiplier(undefined, 4, 'max'), 1);
    assert.equal(costMultiplier({}, 4, 'max'), 1);
    assert.equal(costMultiplier({ tier: {} }, 4, 'max'), 1);
  });

  it('係数 1.0 は見積りを完全に同一にする（後方互換）', () => {
    const r = route('pa', 'model-a', 'high', 'pool-a', 3);
    const raw = rawEstimate(r, 12, 3);
    assert.deepEqual(scaleConsumptionEstimate(raw, 1), raw);
    assert.deepEqual(scaleConsumptionEstimate(raw, costMultiplier(undefined, 3, 'high')), raw);
  });

  it('低 tier・低推論強度ほど expected が小さく、上側推定（upper）は max(1, 係数) で縮まない', () => {
    const r = route('pa', 'model-a', 'high', 'pool-a', 3);
    const raw = rawEstimate(r, 12, 3);
    const cheap = scaleConsumptionEstimate(raw, 0.5);
    assert.deepEqual(cheap.perWindow.map((w) => w.expectedPercent), [3, 0.75]);
    assert.deepEqual(cheap.perWindow.map((w) => w.lowerPercent), [1.5, 0.375]);
    assert.deepEqual(cheap.perWindow.map((w) => w.upperPercent), [12, 3], '係数 < 1 でも upper は元のまま');
    const costly = scaleConsumptionEstimate(raw, 2);
    assert.deepEqual(costly.perWindow.map((w) => w.upperPercent), [24, 6], '係数 > 1 は upper も増える（検査は厳しくなる）');
    assert.deepEqual(costly.perWindow.map((w) => w.expectedPercent), [12, 3]);
  });

  it('不変条件: 0 <= lower <= expected <= upper <= 100 を保ち、同梱の係数では upper が元より小さくならない', () => {
    const r = route('pa', 'model-a', 'high', 'pool-a', 3);
    const raw = rawEstimate(r, 60, 40);
    const tiers = [0, 1, 2, 3, 4] as const;
    const efforts: ReasoningEffort[] = ['low', 'medium', 'high', 'xhigh', 'max'];
    for (const tier of tiers) {
      for (const effort of efforts) {
        const m = costMultiplier(policy.routing.costMultipliers, tier, effort);
        const scaled = scaleConsumptionEstimate(raw, m);
        scaled.perWindow.forEach((w, i) => {
          assert.ok(0 <= w.lowerPercent && w.lowerPercent <= w.expectedPercent && w.expectedPercent <= w.upperPercent && w.upperPercent <= 100, `${tier}/${effort}`);
          assert.ok(w.upperPercent >= (raw.perWindow[i]?.upperPercent ?? Infinity) - 1e-12 || w.upperPercent === 100, `${tier}/${effort}: upper never shrinks`);
        });
      }
    }
  });

  it('同梱の既定係数: 同じ作業量でも低い tier・低い推論強度ほど期待消費が小さい（単調）', () => {
    const table = policy.routing.costMultipliers;
    const expected = (tier: 0 | 1 | 2 | 3 | 4, effort: ReasoningEffort): number =>
      scaleConsumptionEstimate(rawEstimate(route('pa', 'm', effort, 'pool-a', tier), 10, 2), costMultiplier(table, tier, effort)).perWindow.reduce((s, w) => s + w.expectedPercent, 0);
    assert.ok(expected(1, 'medium') < expected(2, 'medium'));
    assert.ok(expected(2, 'medium') < expected(3, 'medium'));
    assert.ok(expected(3, 'medium') < expected(4, 'medium'));
    assert.ok(expected(3, 'low') < expected(3, 'medium'));
    assert.ok(expected(3, 'medium') < expected(3, 'high'));
    assert.ok(expected(3, 'high') < expected(3, 'max'));
  });
});

// ---------------------------------------------------------------------------
// consumptionEfficiency・文書タスクのタイブレーク
// ---------------------------------------------------------------------------

describe('AO-022: 係数による consumptionEfficiency の差と、辞書順に頼らない選定', () => {
  const table = policy.routing.costMultipliers;
  const mk = (id: string, tier: 0 | 1 | 2 | 3 | 4, effort: ReasoningEffort) => route(`p-${id}`, `model-${id}`, effort, `pool-${id}`, tier, 50, 'documentation');
  const docTask: RouterTask = { ...TASK, kind: 'documentation' };

  /** 同じ作業量（同一の事前見積り）を、各ルートの tier・推論強度の係数で掛けた計画を作る。 */
  const plansFor = (routes: RouterRoute[], useTable: boolean): ExecutionPlanCandidate[] =>
    routes.map((r) => plan(`plan-${r.modelId}`, [{ route: r, session: 10, weekly: 2, multiplier: useTable ? costMultiplier(table, r.profile?.tier, r.reasoningEffort) : 1 }]));

  it('係数なし: 全候補が同点（consumptionEfficiency 100）。期待消費も同じなので tier が低い計画が選ばれ、辞書順は最後', () => {
    const opus = mk('a-top', 4, 'max');
    const mid = mk('b-mid', 3, 'medium');
    const small = mk('c-small', 1, 'low');
    const noTable: PolicyConfig = { ...policy, routing: { ...policy.routing, costMultipliers: undefined } };
    const res = routeTask(input([opus, mid, small], plansFor([opus, mid, small], false), { policy: noTable, task: docTask }));
    assert.deepEqual(res.scored.map((s) => s.components.consumptionEfficiency), [100, 100, 100]);
    assert.equal(new Set(res.scored.map((s) => s.score)).size, 1);
    assert.equal(res.selected?.plan.planId, 'plan-model-c-small', 'planId 辞書順（a-top）ではなく tier が最も低い計画（④）');

    // tier も同じなら、最後に planId の辞書順
    const x = mk('x', 3, 'high');
    const y = mk('y', 3, 'high');
    assert.equal(routeTask(input([y, x], plansFor([y, x], false), { policy: noTable, task: docTask })).selected?.plan.planId, 'plan-model-x');
  });

  it('係数あり: 低 tier・低推論強度ほど期待消費が小さく consumptionEfficiency に差が出て、安い経路が選ばれる', () => {
    const opus = mk('a-top', 4, 'max');
    const mid = mk('b-mid', 3, 'medium');
    const small = mk('c-small', 1, 'low');
    const res = routeTask(input([opus, mid, small], plansFor([opus, mid, small], true), { task: docTask }));
    const by = Object.fromEntries(res.scored.map((s) => [s.plan.planId, s]));
    const eff = (id: string): number => by[`plan-model-${id}`]?.components.consumptionEfficiency ?? NaN;
    const exp = (id: string): number => by[`plan-model-${id}`]?.expectedConsumption ?? NaN;
    assert.ok(exp('c-small') < exp('b-mid') && exp('b-mid') < exp('a-top'));
    assert.equal(eff('c-small'), 100);
    assert.ok(eff('b-mid') < 100 && eff('a-top') < eff('b-mid'));
    assert.equal(res.selected?.plan.planId, 'plan-model-c-small', '辞書順の先頭（最も高コスト）ではなく最も安い経路');
  });

  it('同 tier でも推論強度が低い方が安く、選ばれる（同点時に辞書順へ落ちない）', () => {
    const high = mk('a-x', 3, 'high');
    const low = mk('b-x', 3, 'low');
    const res = routeTask(input([high, low], plansFor([high, low], true), { task: docTask }));
    assert.equal(res.selected?.plan.planId, 'plan-model-b-x');
  });
});

// ---------------------------------------------------------------------------
// タイブレーク順
// ---------------------------------------------------------------------------

describe('AO-022: タイブレーク順 ① contextContinuity → ② 現行 → ③ 期待消費 → ④ tier → ⑤ planId', () => {
  const r = (id: string, tier: 0 | 1 | 2 | 3 | 4 = 3) => route(`p-${id}`, `model-${id}`, 'high', `pool-${id}`, tier);
  const pick = (routes: RouterRoute[], plans: ExecutionPlanCandidate[], extra: Partial<RouterInput> = {}): string | undefined =>
    routeTask(input(routes, plans, { policy: WIDE_EPS, ...extra })).selected?.plan.planId;

  it('⑤ planId: 期待消費・tier・文脈・現行がすべて同じなら辞書順', () => {
    const a = r('a');
    const b = r('b');
    assert.equal(pick([a, b], [plan('plan-b', [{ route: b, session: 10, weekly: 2 }]), plan('plan-a', [{ route: a, session: 10, weekly: 2 }])]), 'plan-a');
  });

  it('④ tier: 期待消費が同じなら tier が低い計画（辞書順で後ろでも）', () => {
    const hi = r('a', 4);
    const lo = r('b', 2);
    const plans = [plan('plan-a', [{ route: hi, session: 10, weekly: 2 }]), plan('plan-b', [{ route: lo, session: 10, weekly: 2 }])];
    assert.equal(pick([hi, lo], plans), 'plan-b');
  });

  it('④ tier は主要ステップ（implement / design）の最大値で比べる（review の tier は含めない）', () => {
    const impl2 = r('a', 2);
    const rev4 = r('b', 4);
    const impl3 = r('c', 3);
    // 期待消費はどちらも合計 session 20 / weekly 4 で同じ
    const x = plan('plan-x', [{ route: impl2, session: 10, weekly: 2 }, { role: 'review', route: rev4, session: 10, weekly: 2 }]);
    const y = plan('plan-a-y', [{ route: impl3, session: 20, weekly: 4 }]);
    assert.equal(pick([impl2, rev4, impl3], [x, y]), 'plan-x', 'planId では plan-a-y が先でも、主要ステップが低 tier の plan-x');
  });

  it('③ 期待消費: tier・辞書順より優先する（安い計画は高 tier・辞書順が後でも選ばれる）', () => {
    const cheapHi = r('z', 4);
    const costlyLo = r('a', 1);
    const plans = [plan('plan-a', [{ route: costlyLo, session: 12, weekly: 2 }]), plan('plan-z', [{ route: cheapHi, session: 10, weekly: 2 }])];
    assert.equal(pick([cheapHi, costlyLo], plans), 'plan-z');
  });

  it('③ は再試行込み（retry-reserve を含む全ステップの合計）で比べる', () => {
    const a = r('a');
    const b = r('b');
    const withRetry = plan('plan-a', [{ route: a, session: 10, weekly: 2 }, { role: 'retry-reserve', route: a, session: 4, weekly: 1 }]);
    const plain = plan('plan-b', [{ route: b, session: 11, weekly: 2 }]);
    const res = routeTask(input([a, b], [withRetry, plain], { policy: WIDE_EPS }));
    const by = Object.fromEntries(res.scored.map((s) => [s.plan.planId, s.expectedConsumption]));
    assert.ok((by['plan-a'] ?? 0) > (by['plan-b'] ?? 0), '再試行込みでは plan-a の方が高い');
    assert.equal(res.selected?.plan.planId, 'plan-b');
  });

  it('② 現行ルート: 期待消費・tier が劣っても現行と同じ計画を維持する', () => {
    const cur = r('z', 4);
    const other = r('a', 1);
    const plans = [plan('plan-a', [{ route: other, session: 10, weekly: 2 }]), plan('plan-z', [{ route: cur, session: 12, weekly: 2 }])];
    assert.equal(pick([cur, other], plans, { current: { planId: 'plan-z', routeIds: [cur.routeId], lastSwitchAt: null } }), 'plan-z');
  });

  it('① contextContinuity: 現行・期待消費・tier・辞書順よりも優先する', () => {
    const cheap = r('a', 1);
    const sticky = r('z', 4);
    const plans = [
      plan('plan-a', [{ route: cheap, session: 10, weekly: 2 }], { contextContinuity: 90 }),
      plan('plan-z', [{ route: sticky, session: 12, weekly: 2 }], { contextContinuity: 100 }),
    ];
    // WIDE_EPS ではスコア差が同点内。contextContinuity 100 の plan-z が、安い・低 tier の plan-a より先に選ばれる
    assert.equal(pick([cheap, sticky], plans), 'plan-z');
  });

  it('スコア差が tieEpsilon を超える場合は、期待消費・tier にかかわらず高スコアを選ぶ（タイブレークはスコアを覆さない）', () => {
    const strong = route('p-a', 'model-a', 'high', 'pool-a', 4, 90);
    const weak = route('p-b', 'model-b', 'high', 'pool-b', 1, 50);
    const plans = [plan('plan-a', [{ route: strong, session: 12, weekly: 2 }]), plan('plan-b', [{ route: weak, session: 10, weekly: 2 }])];
    const res = routeTask(input([strong, weak], plans, { policy: { ...policy, routing: { ...policy.routing, tieEpsilon: 0.01 } }, weightPreset: 'quality' }));
    assert.equal(res.selected?.plan.planId, 'plan-a');
  });
});

// ---------------------------------------------------------------------------
// ハードフィルタは係数で緩まない
// ---------------------------------------------------------------------------

describe('AO-022: 使用枠・品質下限・課金のハードフィルタは係数で緩まない', () => {
  const MULTIPLIERS = [0.1, 0.25, 0.5, 0.75, 1, 1.2, 1.5, 3];
  const a = route('p-a', 'model-a', 'high', 'pool-a', 3);

  const admitted = (session: number, multiplier: number, remaining = 80): boolean =>
    routeTask(input([a], [plan('plan-a', [{ route: a, session, weekly: 1, multiplier }])], {}, remaining)).selected !== null;

  it('HF-6: 係数なしで拒否される見積りは、どの係数でも拒否される（係数 < 1 でも通らない）', () => {
    // 残量 80・安全バッファ 10 → 上側推定が 70 を超えると拒否
    for (const m of MULTIPLIERS) assert.equal(admitted(75, m), false, `multiplier ${m}`);
    assert.equal(admitted(75, 1), false);
  });

  it('HF-6: 係数なしで通る見積りも、係数 > 1 では上側推定が増えて拒否され得る（厳しくなる方向のみ）', () => {
    assert.equal(admitted(65, 1), true);
    assert.equal(admitted(65, 0.1), true, '係数 < 1 は upper を変えず、通過のまま');
    assert.equal(admitted(65, 1.2), false, '65 × 1.2 = 78 > 70');
    for (const m of MULTIPLIERS) {
      if (!admitted(65, 1)) continue;
      // 係数ありで通る ⇒ 係数なしでも通る
      if (admitted(65, m)) assert.equal(admitted(65, 1), true);
    }
  });

  it('HF-6: 同じ窓へ載る複数ステップの合算上側推定も、係数 < 1 では縮まない', () => {
    const b = route('p-a', 'model-b', 'high', 'pool-a', 3);
    const two = (m: number) =>
      routeTask(input([a, b], [plan('plan-a', [{ route: a, session: 40, weekly: 1, multiplier: m }, { role: 'review', route: b, session: 40, weekly: 1, multiplier: m }])])).selected !== null;
    assert.equal(two(1), false, '合算 80 > 70');
    assert.equal(two(0.25), false);
    assert.equal(two(0.1), false);
  });

  it('HF-5 品質下限・HF-2 課金は、係数が小さい（安い）経路でも除外される', () => {
    const lowTier = route('p-a', 'model-low', 'low', 'pool-a', 1);
    const risky: RouterTask = { ...TASK, risk: 'high', minTier: 3 };
    const lowPlan = plan('plan-low', [{ route: lowTier, session: 1, weekly: 1, multiplier: costMultiplier(policy.routing.costMultipliers, 1, 'low') }]);
    const res = routeTask(input([lowTier], [lowPlan], { task: risky }));
    assert.equal(res.selected, null);
    assert.ok(res.exclusions.some((e) => e.filter === 'HF-5'));

    const unknownBilling: RouterRoute = { ...route('p-b', 'model-b', 'low', 'pool-b', 3), billing: { class: 'unknown', evidence: [], verifiedAt: null } };
    const billed = routeTask(input([unknownBilling], [plan('plan-b', [{ route: unknownBilling, session: 1, weekly: 1, multiplier: 0.1 }])]));
    assert.equal(billed.selected, null);
    assert.ok(billed.exclusions.some((e) => e.filter === 'HF-2'));
  });
});

// ---------------------------------------------------------------------------
// 係数なしは従来どおり（スコア・決定が同一）
// ---------------------------------------------------------------------------

describe('AO-022: 係数が未設定なら従来のスコア計算と同一', () => {
  it('既存フィクスチャ相当の決定: スコア・components が係数 1.0 と一致し、固定値のまま（後方互換スナップショット）', () => {
    const a = route('p-a', 'model-a', 'high', 'pool-a', 3, 70);
    const b = route('p-b', 'model-b', 'high', 'pool-b', 3, 50);
    const plans = [plan('plan-a', [{ route: a, session: 30, weekly: 1 }]), plan('plan-b', [{ route: b, session: 4, weekly: 1 }])];
    const noTable: PolicyConfig = { ...policy, routing: { ...policy.routing, costMultipliers: undefined } };
    const base = routeTask(input([a, b], plans, { policy: noTable }));
    // 係数テーブルがあっても、各ステップの見積りへ掛けなければ（= 1.0）スコアは同じ
    const withTable = routeTask(input([a, b], plans));
    assert.deepEqual(withTable.scored.map((s) => [s.plan.planId, s.score, s.components]), base.scored.map((s) => [s.plan.planId, s.score, s.components]));
    // 係数導入前（220d825）に同じ入力で得られていた値（router の採点式は不変）
    assert.deepEqual(
      base.scored.map((s) => [s.plan.planId, s.score]),
      [['plan-a', 56.059], ['plan-b', 74.5]],
    );
    assert.equal(base.selected?.plan.planId, 'plan-b');
  });
});

// ---------------------------------------------------------------------------
// AO-022 R1-1: complexity 由来の最低推論強度（HF-5 effort-below-floor）
// ---------------------------------------------------------------------------

describe('AO-022: HF-5 最低推論強度（effort-below-floor）', () => {
  // レビュアーの再現: 同一モデル・同一プール・tier 4・適性 80 の high / low。係数だけなら安い low が勝つ。
  const hi = route('p-a', 'model-a', 'high', 'pool-a', 4, 80);
  const lo = route('p-a', 'model-a', 'low', 'pool-a', 4, 80);
  const plans = (): ExecutionPlanCandidate[] =>
    [hi, lo].map((r) => plan(`plan-${r.reasoningEffort}`, [{ route: r, session: 10, weekly: 1, multiplier: costMultiplier(policy.routing.costMultipliers, 4, r.reasoningEffort) }]));
  const task = (minEffort?: ReasoningEffort): RouterTask => ({ ...TASK, minTier: 4, ...(minEffort === undefined ? {} : { minEffort }) });

  it('下限なしなら係数で low が選ばれる（再現）。下限 high なら high が選ばれ、low は HF-5 で除外される', () => {
    const before = routeTask(input([hi, lo], plans(), { task: task() }));
    assert.equal(before.selected?.plan.planId, 'plan-low');
    const after = routeTask(input([hi, lo], plans(), { task: task('high') }));
    assert.equal(after.selected?.plan.planId, 'plan-high');
    assert.deepEqual(
      after.exclusions.filter((e) => e.routeId === lo.routeId).map((e) => [e.filter, e.reason]),
      [['HF-5', 'effort-below-floor']],
    );
  });

  it('下限以上の強度（medium 下限に対する high / xhigh / max）は通り、下限ちょうども通る', () => {
    const routes = (['low', 'medium', 'high', 'xhigh', 'max'] as const).map((e) => route('p-a', 'model-a', e, 'pool-a', 3));
    const res = routeTask(input(routes, routes.map((r) => plan(`plan-${r.reasoningEffort}`, [{ route: r, session: 5, weekly: 1 }])), { task: { ...TASK, minEffort: 'medium' } }));
    assert.deepEqual(
      res.exclusions.filter((e) => e.reason === 'effort-below-floor').map((e) => e.routeId),
      [routes[0]?.routeId],
    );
    assert.equal(res.scored.length, 4);
  });

  it('係数がどれだけ小さくても（ソフトスコア）下限は覆らない', () => {
    const cheapLow = plan('plan-low', [{ route: lo, session: 0.1, weekly: 0.1, multiplier: 0.01 }]);
    const res = routeTask(input([lo], [cheapLow], { task: task('high') }));
    assert.equal(res.selected, null);
    assert.ok(res.exclusions.some((e) => e.filter === 'HF-5' && e.reason === 'effort-below-floor'));
  });

  it('要求ルート（requested）が下限未満なら選定せず、理由に requested-route-excluded: HF-5 effort-below-floor を残す', () => {
    const res = routeTask(input([hi, lo], plans(), { task: task('high'), requested: { routeId: lo.routeId } }));
    assert.equal(res.selected, null);
    assert.ok(res.decision.summary.includes('requested-route-excluded: HF-5 effort-below-floor'), res.decision.summary);
    const ok = routeTask(input([hi, lo], plans(), { task: task('high'), requested: { routeId: hi.routeId } }));
    assert.equal(ok.selected?.plan.planId, 'plan-high');
  });

  it('自動選定対象外の強度（HF-1）を要求ルートで許す場合でも、下限（HF-5）は適用される', () => {
    const narrow: PolicyConfig = { ...policy, routing: { ...policy.routing, autoEffortLevels: ['high'] } };
    const res = routeTask(input([hi, lo], plans(), { policy: narrow, task: task('high'), requested: { routeId: lo.routeId } }));
    assert.equal(res.selected, null);
    assert.ok(res.exclusions.some((e) => e.routeId === lo.routeId && e.filter === 'HF-5' && e.reason === 'effort-below-floor'));
  });
});
