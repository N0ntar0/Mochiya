/**
 * 6 軸 Model Router（AO-005 §2 / §5 / §6 / AO-008）。
 *
 * - ルートは `(providerInstanceId, modelId, reasoningEffort)` 単位で評価する。同じモデルが別プロバイダー経路に
 *   あっても、能力・課金・使用枠・失敗除外を経路ごとに独立に評価し、`modelId` だけで統合しない（R-1 / §2.3）。
 * - ハードフィルタ HF-1〜HF-7 を AO-005 §5.1 の順序で評価し、ソフトスコアは通過した計画にのみ適用する（R-4）。
 *   計画単位でもルート単位の結果と計画単位の検査を HF 番号順に段階評価し、最初に不合格となった段の理由を記録する（M6）。
 *   計画中の 1 ステップでも除外されれば計画全体を除外する。依存グラフが不正な計画は評価前に除外する（L1）。
 *   通過 0 件なら `paused`（R-6）。
 * - 高リスク（high / critical）は入力に関わらず独立レビュー必須（AO-004 I9 / H8）。ユーザー明示指定ルートは
 *   有効なら他ルートへ乗り換えず、無効なら代替を自動確定せず `needs-approval`（AO-005 §6 / H8）。
 * - ソフトスコアは実行計画単位（親の分析・レビュー・切替・統合・再試行を含む）で比較し、重みは設定の
 *   `routing.weightPresets` から読む。直接実行優先・切替ヒステリシス・決定的タイブレークを適用する。
 * - 契約名・モデル ID・個人優先順位はすべて入力（設定・ライブカタログ・Quota Manager）から受け取る。
 */
import { randomBytes } from 'node:crypto';
import { DecisionRecordSchema, REASONING_EFFORT_ORDER } from '../contracts/schemas.ts';
import type {
  BillingEvidence,
  DecisionRecord,
  ExecutionPlanCandidate,
  InvocationKind,
  PolicyConfig,
  ReasoningEffort,
  RiskLevel,
  RouteCandidate,
  RouteKey,
  TaskKind,
} from '../contracts/schemas.ts';
import { bandFactor, displayRouteId, pressureBand, validateConsumptionEstimate, windowCapacityReason, windowKeyString } from '../quota/cache.ts';
import type { EffectiveWindow, RouteQuotaAssessment } from '../quota/cache.ts';
import { billingRejectReason } from '../quota/reservation.ts';
import { canonicalRouteId } from '../recovery/failure-classifier.ts';

// ---------------------------------------------------------------------------
// 型
// ---------------------------------------------------------------------------

export type HardFilterId = 'HF-1' | 'HF-2' | 'HF-3' | 'HF-4' | 'HF-5' | 'HF-6' | 'HF-7';

/** 表示用ルート ID（`<providerInstanceId>::<modelId>::<reasoningEffort>`）。永続化の主キーには `canonicalRouteId` を使う。 */
export { displayRouteId };

/** ライブカタログ・認証の照合結果（HF-1）。 */
export interface RouteAvailability {
  inLiveCatalog: boolean;
  providerEnabled: boolean;
  authenticated: boolean;
  /** ルートのオプション値（推論強度の写像を含む）がライブカタログに存在するか。 */
  optionValuesSupported: boolean;
}

export interface RouterRoute extends Omit<RouteCandidate, 'billing'> {
  /** 共通契約 `BillingEvidence`。実行時に `BillingEvidenceSchema` で検証する（H2）。 */
  billing: BillingEvidence;
  availability: RouteAvailability;
  /** 起動経路で確認済みの runtimeMode。タスクが runtimeMode を要するのに未設定なら HF-4 で除外する（未知を許可しない: H8）。 */
  runtimeModes?: string[];
}

export interface RouterTask {
  kind: TaskKind;
  risk: RiskLevel;
  minTier: 0 | 1 | 2 | 3 | 4;
  /**
   * complexity 由来の最低抽象推論強度（AO-004 §3）。HF-5 で下回るルートを除外する（要求ルートも対象）。
   * 省略時は下限なし。コスト係数などのソフトスコアでは覆せない。
   */
  minEffort?: ReasoningEffort;
  requiredCapabilities: readonly string[];
  invocation: InvocationKind;
  /** タスクが要する runtimeMode（HF-4）。 */
  runtimeMode?: string;
  /** 子からの再委譲要求（常に拒否: HF-4）。 */
  nestedDelegation?: boolean;
  /**
   * 独立レビューを必須とするか。省略時は `policy.review.independentFor` にリスク区分が含まれるか。
   * high / critical は false を渡しても必須（AO-004 I9: リスク由来の下限は入力で解除できない）。
   */
  independentReviewRequired?: boolean;
}

export interface CurrentAssignment {
  planId: string;
  routeIds: readonly string[];
  /** 直前にルート／計画を切り替えた時刻（UTC ISO）。クールダウン判定に使う。 */
  lastSwitchAt: string | null;
}

export interface LimitedExecutionInput {
  /** ユーザーの明示承認があるか（手動入力値のみでは不可: AO-005 §5.3）。 */
  approved: boolean;
  approvalRef?: string;
  /** 表示用ルート ID → 手動入力窓による評価（`QuotaReservationManager.assessRouteWithManualWindows`）。 */
  assessments: ReadonlyMap<string, RouteQuotaAssessment>;
}

export interface RouterInput {
  runId: string;
  taskId: string;
  attemptId?: string | null;
  decisionId?: string;
  now: Date;
  policy: PolicyConfig;
  catalogVersion: string;
  task: RouterTask;
  routes: readonly RouterRoute[];
  plans: readonly ExecutionPlanCandidate[];
  /** 表示用ルート ID → 使用枠評価。未登録のルートは `pool-unbound`。 */
  quota: ReadonlyMap<string, RouteQuotaAssessment>;
  /** 保持中の永続同時実行スロット数。 */
  activeSlots: number;
  failureExclusions?: { routeIds?: readonly string[]; poolIds?: readonly string[] };
  retryBudget?: { attemptsExhausted?: boolean; switchesExhausted?: boolean };
  weightPreset?: string;
  requested?: { routeId: string };
  current?: CurrentAssignment;
  /** ハードフィルタ通過後の候補間でのみ使う個人優先（ルート ID・プロバイダー・プール ID）。 */
  preferences?: readonly string[];
  /** プール ID → 予定需要比（0–1）。quotaOpportunity の `futureDemandShare`。 */
  futureDemandShare?: Readonly<Record<string, number>>;
  limitedExecution?: LimitedExecutionInput;
}

export interface RouteExclusion {
  routeId: string;
  filter: HardFilterId;
  reason: string;
}

export interface ScoreComponents {
  suitability: number;
  quotaOpportunity: number;
  consumptionEfficiency: number;
  latencyScore: number;
  contextContinuity: number;
  preferenceBonus: number;
}

export interface ScoredPlan {
  plan: ExecutionPlanCandidate;
  routeIds: string[];
  score: number;
  components: ScoreComponents;
  /** 手動入力窓による限定実行を使う計画か。 */
  limited: boolean;
  /** 再試行込み期待消費（全ステップの窓別 `expected` 合計）。タイブレーク③。 */
  expectedConsumption: number;
  /** 主要ステップ（implement / design。なければ全ステップ）の最大 tier。タイブレーク④。 */
  maxTier: number;
}

export interface RouterResult {
  outcome: DecisionRecord['outcome'];
  decision: DecisionRecord;
  selected: ScoredPlan | null;
  scored: ScoredPlan[];
  exclusions: RouteExclusion[];
  /** 選定理由（直接実行優先・ヒステリシス・タイブレーク等）。 */
  notes: string[];
}

// ---------------------------------------------------------------------------
// ルート単位のハードフィルタ
// ---------------------------------------------------------------------------

interface RouteEvaluation {
  route: RouterRoute;
  exclusion: RouteExclusion | null;
  assessment: RouteQuotaAssessment;
  limited: boolean;
  needsApproval: boolean;
}

function isIndependentReviewRequired(task: RouterTask, policy: PolicyConfig): boolean {
  if (task.risk === 'high' || task.risk === 'critical') return true;
  return task.independentReviewRequired ?? policy.review.independentFor.includes(task.risk);
}

/** HF-1〜HF-5 と HF-6 のプール状態・U-1〜U-8、HF-7 の失敗除外（ルート単位）。残量の充足は計画単位で検査する。 */
function evaluateRoute(route: RouterRoute, input: RouterInput, isRequested: boolean): RouteEvaluation {
  const { policy, task, now } = input;
  const id = route.routeId;
  const exclude = (filter: HardFilterId, reason: string, assessment: RouteQuotaAssessment, needsApproval = false): RouteEvaluation => ({
    route,
    exclusion: { routeId: id, filter, reason },
    assessment,
    limited: false,
    needsApproval,
  });
  const assessment: RouteQuotaAssessment = input.quota.get(id) ?? { status: 'blocked', reason: 'pool-unbound', pools: [] };

  // HF-1 ライブカタログ・認証（推論強度の写像・自動選定可能な強度を含む）
  const a = route.availability;
  if (!a.inLiveCatalog) return exclude('HF-1', 'catalog-missing', assessment);
  if (!a.providerEnabled) return exclude('HF-1', 'provider-disabled', assessment);
  if (!a.authenticated) return exclude('HF-1', 'not-authenticated', assessment);
  if (!a.optionValuesSupported) return exclude('HF-1', 'option-unsupported', assessment);
  if (!isRequested && !policy.routing.autoEffortLevels.includes(route.reasoningEffort)) {
    return exclude('HF-1', 'effort-not-auto-selectable', assessment);
  }

  // HF-2 課金（unknown は常に除外、paid-api は allowPaidApi + 予算上限のみ）
  const billing = billingRejectReason(route.billing, policy, now);
  if (billing !== null) return exclude('HF-2', billing, assessment);

  // HF-3 規約・起動形態
  if (!route.allowedInvocations.includes(task.invocation)) return exclude('HF-3', `invocation-not-permitted:${task.invocation}`, assessment);

  // HF-4 権限・runtimeMode・再委譲禁止
  if (task.nestedDelegation === true) return exclude('HF-4', 'nested-delegation-forbidden', assessment);
  if (task.runtimeMode !== undefined) {
    if (route.runtimeModes === undefined) return exclude('HF-4', 'runtime-mode-unverified', assessment);
    if (!route.runtimeModes.includes(task.runtimeMode)) return exclude('HF-4', 'runtime-mode-incompatible', assessment);
  }

  // HF-5 Tier・能力・品質下限
  const profile = route.profile;
  if (profile === null) return exclude('HF-5', 'profile-missing', assessment);
  if (profile.tier < task.minTier) return exclude('HF-5', 'below-min-tier', assessment);
  if (task.minEffort !== undefined && REASONING_EFFORT_ORDER.indexOf(route.reasoningEffort) < REASONING_EFFORT_ORDER.indexOf(task.minEffort)) {
    return exclude('HF-5', 'effort-below-floor', assessment);
  }
  for (const cap of task.requiredCapabilities) {
    if (!profile.capabilities.includes(cap)) return exclude('HF-5', `capability-missing:${cap}`, assessment);
  }
  if ((task.risk === 'high' || task.risk === 'critical') && profile.tier < 3) return exclude('HF-5', 'below-quality-floor', assessment);

  // HF-6 プール状態・U-1〜U-8（残量充足は計画単位）
  let effective = assessment;
  let limited = false;
  if (assessment.status !== 'ok') {
    const manual = input.limitedExecution?.assessments.get(id);
    const manualUsable = assessment.status === 'unknown' && manual?.status === 'ok' && route.billing.class === 'subscription-verified';
    if (!manualUsable) return exclude('HF-6', assessment.reason, assessment);
    if (input.limitedExecution?.approved !== true) return exclude('HF-6', `${assessment.reason};manual-approval-required`, assessment, true);
    effective = manual;
    limited = true;
  }

  // HF-7 失敗除外（並列スロットは計画単位）
  const failed = input.failureExclusions;
  if (failed?.routeIds?.includes(id) === true || failed?.routeIds?.includes(canonicalRouteId(route)) === true) {
    return exclude('HF-7', 'route-failure-excluded', effective);
  }
  const pools = [route.usagePool.accountPoolId, ...route.usagePool.modelScopedPoolIds].filter((p): p is string => p !== null);
  if (pools.some((p) => failed?.poolIds?.includes(p) === true)) return exclude('HF-7', 'route-failure-excluded', effective);
  if (input.retryBudget?.attemptsExhausted === true) return exclude('HF-7', 'attempts-exhausted', effective);

  return { route, exclusion: null, assessment: effective, limited, needsApproval: false };
}

// ---------------------------------------------------------------------------
// 計画単位のハードフィルタとソフトスコア
// ---------------------------------------------------------------------------

interface PlanWindowLoad {
  window: EffectiveWindow;
  upper: number;
  expected: number;
  routeIds: Set<string>;
}

interface PlanEvaluation {
  plan: ExecutionPlanCandidate;
  exclusions: RouteExclusion[];
  loads: PlanWindowLoad[];
  expectedTotal: number;
  minutes: number;
  limited: boolean;
}

const HF_ORDER: readonly HardFilterId[] = ['HF-1', 'HF-2', 'HF-3', 'HF-4', 'HF-5', 'HF-6', 'HF-7'];

/**
 * 計画の単位依存グラフの検査（L1）。重複ステップ ID・自己依存・存在しない依存先・循環のいずれかがあれば理由を返す。
 * 不正な計画は所要時間を計算せず（`Infinity` で通さず）除外する。
 */
export function planGraphReason(plan: ExecutionPlanCandidate): string | null {
  const byId = new Map<string, ExecutionPlanCandidate['steps'][number]>();
  for (const s of plan.steps) {
    if (byId.has(s.stepId)) return 'plan-invalid:duplicate-step';
    byId.set(s.stepId, s);
  }
  for (const s of plan.steps) {
    for (const dep of s.dependsOn) {
      if (dep === s.stepId) return 'plan-invalid:self-dependency';
      if (!byId.has(dep)) return 'plan-invalid:missing-dependency';
    }
  }
  // 反復 DFS（白 = 未訪問 / 灰 = 探索中 / 黒 = 完了）で循環を検出する
  const state = new Map<string, 'gray' | 'black'>();
  for (const root of plan.steps) {
    if (state.has(root.stepId)) continue;
    const stack: Array<{ id: string; next: number }> = [{ id: root.stepId, next: 0 }];
    state.set(root.stepId, 'gray');
    while (stack.length > 0) {
      const top = stack[stack.length - 1] as { id: string; next: number };
      const deps = byId.get(top.id)?.dependsOn ?? [];
      if (top.next >= deps.length) {
        state.set(top.id, 'black');
        stack.pop();
        continue;
      }
      const dep = deps[top.next] as string;
      top.next += 1;
      const seen = state.get(dep);
      if (seen === 'gray') return 'plan-invalid:cycle';
      if (seen === undefined) {
        state.set(dep, 'gray');
        stack.push({ id: dep, next: 0 });
      }
    }
  }
  return null;
}

/** 依存グラフ検査済み（非循環）の計画のクリティカルパス所要時間。 */
function criticalPathMinutes(plan: ExecutionPlanCandidate): number {
  const byId = new Map(plan.steps.map((s) => [s.stepId, s]));
  const memo = new Map<string, number>();
  const visit = (stepId: string): number => {
    const cached = memo.get(stepId);
    if (cached !== undefined) return cached;
    const step = byId.get(stepId);
    if (step === undefined) return 0;
    let before = 0;
    for (const dep of step.dependsOn) before = Math.max(before, visit(dep));
    const total = before + step.expectedMinutes;
    memo.set(stepId, total);
    return total;
  };
  let max = 0;
  for (const s of plan.steps) max = Math.max(max, visit(s.stepId));
  return max;
}

/**
 * 計画単位のハードフィルタ。ルート単位の除外と計画単位の検査を HF-1 → HF-7 の順に段階評価し、
 * 最初に不合格となった段の除外理由だけを記録する（前段の不合格を後段の理由で隠さない: M6）。
 * - HF-5: ルート単位（Tier・能力・品質下限）+ 計画単位（独立レビューの有無）
 * - HF-6: ルート単位（プール状態・U-1〜U-8）+ 推定の検証（routeId 一致を含む）+ 同一窓への合算上側推定の容量検査
 * - HF-7: ルート単位（失敗除外・試行上限）+ 計画単位（並列上限・永続スロット・切替上限）
 */
function evaluatePlan(plan: ExecutionPlanCandidate, routes: ReadonlyMap<string, RouteEvaluation>, input: RouterInput): PlanEvaluation {
  const { policy, task } = input;
  const firstRoute = plan.steps[0]?.routeId ?? plan.planId;
  const excluded = (exclusions: RouteExclusion[]): PlanEvaluation => ({ plan, exclusions, loads: [], expectedTotal: 0, minutes: 0, limited: false });

  // L1: 依存グラフが不正な計画は評価しない
  const graph = planGraphReason(plan);
  if (graph !== null) return excluded([{ routeId: firstRoute, filter: 'HF-1', reason: graph }]);

  const byFilter = new Map<HardFilterId, RouteExclusion[]>();
  const add = (e: RouteExclusion): void => {
    const list = byFilter.get(e.filter) ?? [];
    list.push(e);
    byFilter.set(e.filter, list);
  };
  for (const step of plan.steps) {
    const ev = routes.get(step.routeId);
    if (ev === undefined) add({ routeId: step.routeId, filter: 'HF-1', reason: 'catalog-missing' });
    else if (ev.exclusion !== null) add(ev.exclusion);
  }
  const stage = (filter: HardFilterId): RouteExclusion[] => [...(byFilter.get(filter) ?? [])];

  for (const filter of HF_ORDER.slice(0, 4)) {
    const list = stage(filter);
    if (list.length > 0) return excluded(list);
  }

  // HF-5（計画単位）: 独立レビュー必須なら、すべての実装・設計ステップの完了後に実行される別モデルレビューを含む（H8 / R2-5）
  const hf5 = stage('HF-5');
  if (isIndependentReviewRequired(task, policy)) {
    const byId = new Map(plan.steps.map((s) => [s.stepId, s]));
    const ancestorMemo = new Map<string, Set<string>>();
    const ancestorsOf = (id: string): Set<string> => {
      const hit = ancestorMemo.get(id);
      if (hit !== undefined) return hit;
      const set = new Set<string>();
      for (const dep of byId.get(id)?.dependsOn ?? []) {
        set.add(dep);
        for (const a of ancestorsOf(dep)) set.add(a);
      }
      ancestorMemo.set(id, set);
      return set;
    };
    const workSteps = plan.steps.filter((s) => s.role === 'implement' || s.role === 'design');
    const implementers = new Set(
      workSteps
        .map((s) => routes.get(s.routeId)?.route.modelId)
        .filter((m): m is string => m !== undefined),
    );
    const independentReviews = plan.steps.filter((s) => {
      if (s.role !== 'review') return false;
      const m = routes.get(s.routeId)?.route.modelId;
      return m !== undefined && !implementers.has(m);
    });
    const covered = independentReviews.some((rev) => workSteps.every((w) => ancestorsOf(rev.stepId).has(w.stepId)));
    if (!covered) hf5.push({ routeId: firstRoute, filter: 'HF-5', reason: 'below-quality-floor:independent-review-missing' });
  }
  if (hf5.length > 0) return excluded(hf5);

  // HF-6: 推定の検証と、同じ窓に掛かる全ステップの上側推定の合算による安全バッファ・stop バンド検査
  const hf6 = stage('HF-6');
  const loads = new Map<string, PlanWindowLoad>();
  let expectedTotal = 0;
  let limited = false;
  if (hf6.length === 0) {
    for (const step of plan.steps) {
      const ev = routes.get(step.routeId);
      if (ev === undefined || ev.assessment.status !== 'ok') continue;
      limited ||= ev.limited;
      const check = validateConsumptionEstimate(step.estimate, ev.assessment.windows.map((w) => w.key), step.routeId);
      if (!check.ok) {
        for (const reason of check.reasons) hf6.push({ routeId: step.routeId, filter: 'HF-6', reason });
        continue;
      }
      const byKey = new Map(ev.assessment.windows.map((w) => [windowKeyString(w.key), w]));
      for (const e of check.perWindow) {
        const k = windowKeyString(e.key);
        const w = byKey.get(k);
        if (w === undefined) continue;
        const load = loads.get(k) ?? { window: w, upper: 0, expected: 0, routeIds: new Set<string>() };
        load.upper += e.upperPercent;
        load.expected += e.expectedPercent;
        load.routeIds.add(step.routeId);
        loads.set(k, load);
        expectedTotal += e.expectedPercent;
      }
    }
    if (hf6.length === 0) {
      for (const load of loads.values()) {
        const reason = windowCapacityReason(load.window, load.upper, policy.quota);
        if (reason !== null) for (const r of [...load.routeIds].sort()) hf6.push({ routeId: r, filter: 'HF-6', reason });
      }
    }
    if (limited && new Set(plan.steps.map((s) => s.routeId)).size > 1) {
      // 限定実行は 1 タスク・単一ルートのみ（AO-005 §5.3）
      hf6.push({ routeId: firstRoute, filter: 'HF-6', reason: 'limited-execution-single-route-only' });
    }
  }
  if (hf6.length > 0) return excluded(hf6);

  // HF-7: 失敗除外（ルート単位）→ 並列上限・永続スロットの空き・切替上限（計画単位）
  const hf7 = stage('HF-7');
  if (hf7.length === 0) {
    const limit = Math.min(policy.maxChildConcurrency, 3);
    if (plan.maxConcurrentChildren > limit || input.activeSlots + plan.maxConcurrentChildren > limit) {
      hf7.push({ routeId: firstRoute, filter: 'HF-7', reason: 'concurrency-exhausted' });
    } else if (input.retryBudget?.switchesExhausted === true && input.current !== undefined) {
      const same = plan.steps.every((s) => input.current?.routeIds.includes(s.routeId) === true);
      if (!same) hf7.push({ routeId: firstRoute, filter: 'HF-7', reason: 'switches-exhausted' });
    }
  }
  if (hf7.length > 0) return excluded(hf7);

  return { plan, exclusions: [], loads: [...loads.values()], expectedTotal, minutes: criticalPathMinutes(plan), limited };
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}

function quotaOpportunity(ev: PlanEvaluation, input: RouterInput): number {
  const { safetyBufferPercent, pressureBands } = input.policy.quota;
  let min = Number.POSITIVE_INFINITY;
  for (const load of ev.loads) {
    const w = load.window;
    const headroom = clamp((w.effectiveRemaining - load.upper - safetyBufferPercent) / (100 - safetyBufferPercent), 0, 1);
    let proximity = 0;
    if (w.resetsAt !== null && w.durationMinutes !== undefined) {
      const left = Date.parse(w.resetsAt) - input.now.getTime();
      proximity = clamp(1 - left / (w.durationMinutes * 60_000), 0, 1);
    }
    const demand = clamp(input.futureDemandShare?.[w.poolId] ?? 0, 0, 1);
    const opp = clamp(100 * headroom * (1 + 0.5 * proximity) * (1 - 0.5 * demand), 0, 100) * bandFactor(pressureBand(w.effectiveRemaining, pressureBands, w.confidence));
    min = Math.min(min, opp);
  }
  return Number.isFinite(min) ? min : 0;
}

function suitability(ev: PlanEvaluation, routes: ReadonlyMap<string, RouteEvaluation>, kind: TaskKind): number {
  const main = ev.plan.steps.filter((s) => s.role === 'implement' || s.role === 'design');
  const steps = main.length > 0 ? main : ev.plan.steps;
  let weighted = 0;
  let total = 0;
  for (const s of steps) {
    const prior = routes.get(s.routeId)?.route.profile?.suitabilityPriors[kind] ?? 50;
    const weight = Math.max(s.estimate.perWindow.reduce((sum, w) => sum + w.expectedPercent, 0), 1e-6);
    weighted += prior * weight;
    total += weight;
  }
  return total > 0 ? weighted / total : 50;
}

function contextContinuity(plan: ExecutionPlanCandidate): number {
  return plan.contextContinuity ?? (plan.mode === 'A' ? 100 : 50);
}

function round(v: number): number {
  return Math.round(v * 1000) / 1000;
}

// ---------------------------------------------------------------------------
// 選定
// ---------------------------------------------------------------------------

function isCurrent(p: ScoredPlan, current: CurrentAssignment | undefined): boolean {
  if (current === undefined) return false;
  return p.plan.planId === current.planId;
}

/** 期待消費の比較で浮動小数の誤差を同値として扱う桁（小数 6 桁）。 */
function consumptionKey(v: number): number {
  return Math.round(v * 1e6);
}

/**
 * スコア差が tieEpsilon 以内なら ① contextContinuity が高い → ② 現行と同じ → ③ 再試行込み期待消費が少ない
 * → ④ tier が低い（主要ステップの最大 tier） → ⑤ planId 辞書順（乱数なし）。
 * ③④は同点の計画のうち、より安い・より低い tier の経路を選ぶための規則で、品質下限などのハードフィルタは
 * この前に評価済み（通過した計画だけがここに来る）。
 */
function pickBest(plans: readonly ScoredPlan[], eps: number, current: CurrentAssignment | undefined): ScoredPlan | null {
  if (plans.length === 0) return null;
  const top = Math.max(...plans.map((p) => p.score));
  const tied = plans.filter((p) => p.score >= top - eps);
  tied.sort(
    (a, b) =>
      b.components.contextContinuity - a.components.contextContinuity ||
      Number(isCurrent(b, current)) - Number(isCurrent(a, current)) ||
      consumptionKey(a.expectedConsumption) - consumptionKey(b.expectedConsumption) ||
      a.maxTier - b.maxTier ||
      a.plan.planId.localeCompare(b.plan.planId),
  );
  return tied[0] ?? null;
}

/** 計画の主要ステップ（implement / design。なければ全ステップ）の最大 tier。プロファイル不明は 0 とみなす（HF-5 で通過済みのため通常は存在する）。 */
function planMaxTier(plan: ExecutionPlanCandidate, routes: ReadonlyMap<string, RouteEvaluation>): number {
  const main = plan.steps.filter((s) => s.role === 'implement' || s.role === 'design');
  const steps = main.length > 0 ? main : plan.steps;
  return Math.max(0, ...steps.map((s) => routes.get(s.routeId)?.route.profile?.tier ?? 0));
}

function defaultIdFactory(prefix: string): string {
  return `${prefix}_${randomBytes(12).toString('hex')}`;
}

/**
 * ルーティングを実行する。ハードフィルタ（ルート単位 → 計画単位）→ ソフトスコア → 直接実行優先 →
 * 切替ヒステリシス → タイブレークの順に適用し、`DecisionRecord`（スキーマ検証済み）を返す。
 */
export function routeTask(input: RouterInput): RouterResult {
  const { policy, now } = input;
  const notes: string[] = [];
  const presetName = input.weightPreset ?? policy.routing.weightPreset;
  const weights = policy.routing.weightPresets[presetName];
  if (weights === undefined) throw new Error(`weight preset '${presetName}' is not defined in routing.weightPresets`);

  // 1) ルート単位（表示用ルート ID ごとに独立評価。modelId だけで統合しない）
  const routeEvals = new Map<string, RouteEvaluation>();
  for (const route of input.routes) {
    if (routeEvals.has(route.routeId)) throw new Error(`duplicate routeId '${route.routeId}'`);
    routeEvals.set(route.routeId, evaluateRoute(route, input, input.requested?.routeId === route.routeId));
  }

  // 2) 計画単位
  const planEvals = input.plans.map((plan) => evaluatePlan(plan, routeEvals, input));
  const passing = planEvals.filter((e) => e.exclusions.length === 0);
  const minExpected = Math.min(...passing.map((e) => e.expectedTotal));
  const minMinutes = Math.min(...passing.map((e) => e.minutes));
  const preferences = new Set(input.preferences ?? []);

  const scored: ScoredPlan[] = passing.map((ev) => {
    const components: ScoreComponents = {
      suitability: suitability(ev, routeEvals, input.task.kind),
      quotaOpportunity: quotaOpportunity(ev, input),
      consumptionEfficiency: ev.expectedTotal <= 0 ? 100 : (100 * minExpected) / ev.expectedTotal,
      latencyScore: ev.minutes <= 0 ? 100 : Number.isFinite(ev.minutes) ? (100 * minMinutes) / ev.minutes : 0,
      contextContinuity: contextContinuity(ev.plan),
      preferenceBonus: 0,
    };
    const preferred = ev.plan.steps.some((s) => {
      const r = routeEvals.get(s.routeId)?.route;
      return r !== undefined && (preferences.has(r.routeId) || preferences.has(r.providerInstanceId) || (r.usagePool.accountPoolId !== null && preferences.has(r.usagePool.accountPoolId)));
    });
    if (preferred) components.preferenceBonus = policy.routing.preferenceBonus;
    const score =
      weights.suitability * components.suitability +
      weights.quotaOpportunity * components.quotaOpportunity +
      weights.consumptionEfficiency * components.consumptionEfficiency +
      weights.latencyScore * components.latencyScore +
      weights.contextContinuity * components.contextContinuity +
      components.preferenceBonus;
    return {
      plan: ev.plan,
      routeIds: [...new Set(ev.plan.steps.map((s) => s.routeId))],
      score: round(score),
      components: {
        suitability: round(components.suitability),
        quotaOpportunity: round(components.quotaOpportunity),
        consumptionEfficiency: round(components.consumptionEfficiency),
        latencyScore: round(components.latencyScore),
        contextContinuity: round(components.contextContinuity),
        preferenceBonus: round(components.preferenceBonus),
      },
      limited: ev.limited,
      expectedConsumption: ev.expectedTotal,
      maxTier: planMaxTier(ev.plan, routeEvals),
    };
  });

  // 除外理由（ルート単位の除外は 1 回だけ記録し、計画単位の理由を加える）
  const exclusions: RouteExclusion[] = [];
  const seen = new Set<string>();
  const pushExclusion = (e: RouteExclusion): void => {
    const k = `${e.routeId}\u0000${e.filter}\u0000${e.reason}`;
    if (seen.has(k)) return;
    seen.add(k);
    exclusions.push(e);
  };
  for (const ev of routeEvals.values()) if (ev.exclusion !== null) pushExclusion(ev.exclusion);
  for (const ev of planEvals) for (const e of ev.exclusions) pushExclusion(e);
  // 記録も HF 番号順（同じ段の中は評価順）にする（M6）
  exclusions.sort((a, b) => HF_ORDER.indexOf(a.filter) - HF_ORDER.indexOf(b.filter));

  // 3) 選定。ユーザー明示指定ルートがあれば、それを含む通過計画の中からだけ選ぶ（有効なら別ルートへ乗り換えない）。
  // 未登録・ハードフィルタ不合格・通過計画なしの場合は代替を自動確定しない（AO-005 §6 / H8）
  const requestedId = input.requested?.routeId;
  const requestedEval = requestedId === undefined ? undefined : routeEvals.get(requestedId);
  let requestedProblem: string | null = null;
  let candidates = scored;
  if (requestedId !== undefined) {
    if (requestedEval === undefined) requestedProblem = 'requested-route-unregistered';
    else if (requestedEval.exclusion !== null) requestedProblem = `requested-route-excluded: ${requestedEval.exclusion.filter} ${requestedEval.exclusion.reason}`;
    else {
      candidates = scored.filter((p) => p.routeIds.includes(requestedId));
      if (candidates.length === 0) {
        const planReasons = planEvals
          .filter((ev) => ev.plan.steps.some((st) => st.routeId === requestedId) && ev.exclusions.length > 0)
          .map((ev) => `${ev.exclusions[0]?.filter ?? ''} ${ev.exclusions[0]?.reason ?? ''}`.trim());
        requestedProblem = `requested-route-no-passing-plan${planReasons.length > 0 ? `: ${planReasons[0]}` : ''}`;
      }
    }
  }
  const eps = policy.routing.tieEpsilon;
  let selected = requestedProblem === null ? pickBest(candidates, eps, input.current) : null;
  if (selected !== null && selected.plan.mode !== 'A') {
    const direct = pickBest(candidates.filter((p) => p.plan.mode === 'A'), eps, input.current);
    if (direct !== null && selected.score < direct.score + policy.routing.directPreferenceMargin) {
      notes.push(`direct-preferred: ${selected.plan.planId} +${round(selected.score - direct.score)} < margin ${policy.routing.directPreferenceMargin}`);
      selected = direct;
    }
  }
  const current = input.current === undefined ? undefined : candidates.find((p) => p.plan.planId === input.current?.planId);
  if (selected !== null && current !== undefined && selected.plan.planId !== current.plan.planId) {
    const since = input.current?.lastSwitchAt === null || input.current?.lastSwitchAt === undefined ? null : Date.parse(input.current.lastSwitchAt);
    const cooling = since !== null && now.getTime() - since < policy.routing.switching.cooldownSeconds * 1000;
    if (cooling) {
      notes.push('switch-cooldown: keep current plan');
      selected = current;
    } else if (selected.score < current.score + policy.routing.switching.minImprovementMargin) {
      notes.push(`switch-hysteresis: +${round(selected.score - current.score)} < ${policy.routing.switching.minImprovementMargin}`);
      selected = current;
    }
  } else if (input.current !== undefined && current === undefined && selected !== null) {
    notes.push('forced-replan: current plan no longer passes hard filters');
  }

  // 4) 結果
  const needsManualApproval = [...routeEvals.values()].some((e) => e.needsApproval);
  let outcome: DecisionRecord['outcome'] = selected === null ? 'paused' : 'selected';
  if (requestedProblem !== null) {
    // ユーザー明示指定が使えない: 黙って置換せず、代替案（scored）を提示して確認を求める（AO-005 §6.5）
    notes.push(requestedProblem);
    const alternative = pickBest(scored, eps, input.current);
    if (alternative !== null) notes.push(`alternative-proposed: ${alternative.plan.planId}`);
    outcome = 'needs-approval';
  } else if (selected === null && needsManualApproval) {
    outcome = 'needs-approval';
  }
  if (selected?.limited === true) notes.push(`limited-execution: manual windows approved${input.limitedExecution?.approvalRef === undefined ? '' : ` (${input.limitedExecution.approvalRef})`}`);

  const selectedRoute = selected === null ? null : routeEvals.get(selected.routeIds[0] ?? '')?.route ?? null;
  const billingPath: DecisionRecord['billingPath'] =
    outcome === 'selected' && selectedRoute !== null
      ? {
          class: selectedRoute.billing.class,
          verification: selectedRoute.billing.class === 'unknown' ? 'unverified' : 'verified',
          evidence: [...selectedRoute.billing.evidence],
        }
      : { class: 'unknown', verification: 'unverified', evidence: [] };

  const planEpochs: Record<string, number> = {};
  const snapshotIds = new Set<string>();
  const touched = outcome === 'selected' && selected !== null ? selected.routeIds : [...routeEvals.keys()];
  for (const routeId of touched) {
    const ev = routeEvals.get(routeId);
    if (ev === undefined) continue;
    for (const p of ev.assessment.pools) {
      planEpochs[p.poolId] = p.planEpoch;
      if (p.latestSnapshotId !== null) snapshotIds.add(p.latestSnapshotId);
    }
    if (ev.assessment.status === 'ok') for (const w of ev.assessment.windows) if (w.snapshotId !== null) snapshotIds.add(w.snapshotId);
  }

  const decision = DecisionRecordSchema.parse({
    decisionId: input.decisionId ?? defaultIdFactory('decision'),
    runId: input.runId,
    taskId: input.taskId,
    attemptId: input.attemptId ?? null,
    decidedAt: now.toISOString(),
    policyVersion: policy.policyVersion,
    catalogVersion: input.catalogVersion,
    weightPreset: presetName,
    snapshotIds: [...snapshotIds].sort(),
    planEpochs,
    requested: { routeId: input.requested?.routeId ?? null, source: input.requested === undefined ? 'router' : 'user' },
    selected: outcome === 'selected' && selected !== null ? { planId: selected.plan.planId, routeIds: selected.routeIds, score: selected.score } : null,
    executed: 'pending',
    billingPath,
    candidates: planEvals.map((ev) => {
      const s = scored.find((p) => p.plan.planId === ev.plan.planId);
      return s === undefined
        ? { planId: ev.plan.planId, score: null }
        : { planId: s.plan.planId, score: s.score, components: { ...s.components } };
    }),
    exclusions,
    outcome,
    summary: summarize(outcome, selected, exclusions, notes),
  });

  return { outcome, decision, selected: outcome === 'selected' ? selected : null, scored, exclusions, notes };
}

function summarize(outcome: DecisionRecord['outcome'], selected: ScoredPlan | null, exclusions: readonly RouteExclusion[], notes: readonly string[]): string {
  const lines: string[] = [];
  if (outcome === 'selected' && selected !== null) {
    lines.push(`計画: Mode ${selected.plan.mode} ${selected.plan.planId}（score ${selected.score}）`);
    lines.push(`ルート: ${selected.routeIds.join(', ')}`);
  } else if (outcome === 'paused') {
    lines.push('PAUSED: ハードフィルタを通過する候補なし（作業を保全し、課金・不明経路へ自動退避しない）');
  } else {
    lines.push('NEEDS-APPROVAL: 明示指定ルートの不合格または手動入力による限定実行の承認待ち');
  }
  if (exclusions.length > 0) {
    lines.push(`除外: ${exclusions.slice(0, 6).map((e) => `${e.routeId}=${e.filter}:${e.reason}`).join(' / ')}${exclusions.length > 6 ? ' …' : ''}`);
  }
  if (notes.length > 0) lines.push(`注記: ${notes.join(' / ')}`);
  return lines.slice(0, 5).join('\n');
}

// ---------------------------------------------------------------------------
// 診断フック（AO-005 §3.1: 同一アカウントの別インスタンス重複の可能性）
// ---------------------------------------------------------------------------

export interface PoolObservation {
  providerInstanceId: string;
  poolId: string;
  windows: ReadonlyArray<{ windowId: string; remainingPercent: number | null; resetsAt: string | null }>;
}

export interface DuplicatePoolWarning {
  poolIds: [string, string];
  providerInstanceIds: [string, string];
  matchingWindows: string[];
  message: string;
}

/**
 * 別インスタンス・別プールの観測で、同一値・同一 `resetsAt` の窓が見つかった場合に
 * 「同一アカウントを共有している可能性」を警告する。自動統合はしない（ユーザー設定で明示的にバインドする）。
 */
export function detectDuplicatePoolRisk(observations: readonly PoolObservation[]): DuplicatePoolWarning[] {
  const warnings: DuplicatePoolWarning[] = [];
  const sorted = [...observations].sort((a, b) => a.poolId.localeCompare(b.poolId) || a.providerInstanceId.localeCompare(b.providerInstanceId));
  for (let i = 0; i < sorted.length; i += 1) {
    for (let j = i + 1; j < sorted.length; j += 1) {
      const a = sorted[i];
      const b = sorted[j];
      if (a === undefined || b === undefined || a.poolId === b.poolId || a.providerInstanceId === b.providerInstanceId) continue;
      const matching: string[] = [];
      for (const wa of a.windows) {
        if (wa.resetsAt === null || wa.remainingPercent === null) continue;
        const hit = b.windows.some((wb) => wb.resetsAt === wa.resetsAt && wb.remainingPercent === wa.remainingPercent);
        if (hit) matching.push(wa.windowId);
      }
      if (matching.length > 0) {
        warnings.push({
          poolIds: [a.poolId, b.poolId],
          providerInstanceIds: [a.providerInstanceId, b.providerInstanceId],
          matchingWindows: matching.sort(),
          message: `pools '${a.poolId}' and '${b.poolId}' report identical windows (${matching.join(', ')}); they may share one account — bind them to the same accountPoolId if so`,
        });
      }
    }
  }
  return warnings;
}
