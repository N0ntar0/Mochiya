/**
 * 決定的な実行モード判定（AO-004 §4 / §6 / §7）。
 *
 * - 純関数: 同じ入力から常に同じ結果を返す（時刻・乱数・I/O を持たない）。判断（AI の分析）と強制（この判定）を分離する。
 * - 優先順位（§4.2）: 0 明確化 → 1 Mode E → 2 Mode D → 3 Mode D 抑止時の Mode C 降格 → 4 Mode C → 5 Mode B → 6 Mode A。
 * - 修飾子は Mode E の優先・Mode D の 8 つの抑止・リスク下限・品質下限・並列上限を動かせない。
 * - 利益が証明できないときは直接実行（A/B）を選ぶ。`planMetrics` がなければ C/D の純利益は未証明として扱う。
 */
import { z } from 'zod';
import {
  ExecutionEnvironmentSchema,
  ExecutionModeDecisionSchema,
  MIN_EFFORT_COMPLEXITY_KEYS,
  PolicyConfigSchema,
  REASONING_EFFORT_ORDER,
  SkillModifierSchema,
  TaskAnalysisSchema,
  isDirtyBaseRepo,
  isPathWithin,
  isPathWithinInsensitive,
  normalizeRepoRelPath,
  pathsOverlap,
} from '../contracts/schemas.ts';
import type {
  ApprovalGateId,
  ExecutionEnvironment,
  ExecutionMode,
  ExecutionModeDecision,
  ExecutionUnit,
  Level5,
  MinEffortByComplexity,
  ModeCandidate,
  PolicyConfig,
  ReasoningEffort,
  RiskLevel,
  ReviewRequirement,
  ScoredAxis,
  SkillModifier,
  SuppressionCode,
  TaskAnalysis,
} from '../contracts/schemas.ts';

// ---------------------------------------------------------------------------
// リスク下限（AO-004 §3.3）
// ---------------------------------------------------------------------------

/** 認証・権限・秘密情報・DB スキーマ/移行・本番設定・CI/CD に触れる場合の下限（少なくとも high）。 */
export const HIGH_RISK_FLOOR_REASONS: readonly string[] = [
  'auth',
  'permissions',
  'secrets',
  'db-schema',
  'migration',
  'production-config',
  'ci-cd',
];

/** 本番データ・不可逆操作・破壊的操作・デプロイ・課金/セキュリティ境界に触れる場合の下限（critical）。 */
export const CRITICAL_RISK_FLOOR_REASONS: readonly string[] = [
  'production-data',
  'irreversible',
  'destructive',
  'deploy',
  'billing',
  'security-boundary',
];

const RISK_RANK: Readonly<Record<RiskLevel, number>> = { low: 0, normal: 1, high: 2, critical: 3 };
const RISK_BY_RANK: readonly RiskLevel[] = ['low', 'normal', 'high', 'critical'];

function normalizeFloorReason(reason: string): string {
  return reason.trim().toLowerCase().replace(/[\s_]+/g, '-');
}

/** 宣言されたリスクと `floorReasons` から実効リスクを求める。下げることはできず、上げるのみ。 */
export function applyRiskFloor(risk: TaskAnalysis['risk']): { level: RiskLevel; raised: boolean } {
  let rank = RISK_RANK[risk.level];
  for (const raw of risk.floorReasons) {
    const reason = normalizeFloorReason(raw);
    if (CRITICAL_RISK_FLOOR_REASONS.includes(reason)) rank = Math.max(rank, RISK_RANK.critical);
    else if (HIGH_RISK_FLOOR_REASONS.includes(reason)) rank = Math.max(rank, RISK_RANK.high);
  }
  const level = RISK_BY_RANK[rank] ?? risk.level;
  return { level, raised: level !== risk.level };
}

// ---------------------------------------------------------------------------
// 入出力の型
// ---------------------------------------------------------------------------

/** 1 つの計画（直接・委譲・並列）の見積り。 */
export interface PlanCandidateMetrics {
  /** 拘束力のあるプール（最も枯渇に近い窓）の上側消費（親の消費を含む）。不明は null。 */
  demandUpper: number | null;
  /** 壁時計の所要分。不明は null。 */
  wallClockMinutes: number | null;
  /** AO-005 §6 の総合スコア（0–100）。指定時は直接実行との差が `directPreferenceMargin` 以上必要。 */
  score?: number | null;
}

/** 計画比較の入力。`direct` は基準（Mode A/B の直接実行）。 */
export interface PlanMetrics {
  direct: PlanCandidateMetrics;
  delegation?: PlanCandidateMetrics;
  parallel?: PlanCandidateMetrics;
}

/** 並列単位の所有範囲。未指定なら `scope.allowedPaths` の各要素を 1 単位とみなす。 */
export interface ParallelUnitSpec {
  unitId?: string;
  ownedPaths: string[];
  readOnlyPaths?: string[];
}

export interface ModePlannerInput {
  analysis: TaskAnalysis;
  environment: ExecutionEnvironment;
  policy: PolicyConfig;
  modifier: SkillModifier;
  planMetrics?: PlanMetrics;
  /** 並列計画の上側消費を全関連ウィンドウに予約できるか。不明は false にする（INSUFFICIENT_HEADROOM）。 */
  quotaHeadroomOk: boolean;
  sharedLockfileConflict?: boolean;
  sharedContractConflict?: boolean;
  overlappingOwnership?: boolean;
  integrationRiskHigh?: boolean;
  units?: ParallelUnitSpec[];
  /** 判定時刻（UTC ISO）。省略時は `environment.observedAt`（純関数性を保つため現在時刻は読まない）。 */
  decidedAt?: string;
  decisionId?: string;
  /** 強制の水準。省略時は advisory。強制できない項目は常に `unenforced` へ列挙する。 */
  enforcementLevel?: 'advisory' | 'enforced';
}

export interface CheckpointPlan {
  required: boolean;
  /** 判定に使った所要見積り（分）。不明は null。 */
  estimatedMinutes: number | null;
  maxRunMinutes: number;
  segments: number;
  strategy: 'none' | 'sequential-delegation' | 'approved-phases' | 'per-unit';
}

export interface ClarifyResult {
  action: 'clarify';
  taskId: string;
  riskLevel: RiskLevel;
  /** ユーザーへ確認する質問（最大 3 問）。実行・計画の確定はしない。 */
  questions: string[];
  reasons: string[];
  dryRunOnly: true;
}

export interface ProceedResult {
  /** `plan` 修飾子は plan-only、`review` 修飾子は review-only、それ以外は execute。 */
  action: 'execute' | 'plan-only' | 'review-only';
  decision: ExecutionModeDecision;
  /** `plan` 修飾子: 分析と計画のみで一切実行しない。 */
  dryRunOnly: boolean;
  /** `plan` / `review` 修飾子: 編集を行わない。 */
  readOnly: boolean;
  /** 未コミット変更が `allowedPaths` と重なる（または特定できない）ため、編集前にユーザーのコミット/stash が必要。 */
  requiresUserGitCleanup: boolean;
  /** 差分ベースのスコープ検証ができるか。Git 未初期化では子の自己申告のみ。 */
  scopeVerification: 'diff' | 'reported-only';
  analysisSubagentAllowed: boolean;
  checkpoint: CheckpointPlan;
  /** `plan` 修飾子で実行するなら採るはずの実行単位（decision.units は I8 により編集単位を含まない）。 */
  draftUnits: ExecutionUnit[];
  riskFloorRaised: boolean;
}

export type ModePlanResult = ClarifyResult | ProceedResult;

// ---------------------------------------------------------------------------
// 内部ヘルパー
// ---------------------------------------------------------------------------

const EPSILON = 1e-9;

const PlanMetricEntrySchema = z
  .object({
    demandUpper: z.union([z.number(), z.nan(), z.null()]),
    wallClockMinutes: z.union([z.number(), z.nan(), z.null()]),
    score: z.union([z.number(), z.nan(), z.null()]).optional(),
  })
  .strict();

const PlanMetricsSchema = z
  .object({
    direct: PlanMetricEntrySchema.optional(),
    delegation: PlanMetricEntrySchema.optional(),
    parallel: PlanMetricEntrySchema.optional(),
  })
  .strict();

const ParallelUnitSpecSchema = z
  .object({
    unitId: z.string().min(1).optional(),
    ownedPaths: z.array(z.string().min(1)),
    readOnlyPaths: z.array(z.string().min(1)).optional(),
  })
  .strict();

/** MEDIUM-1: ModePlannerInput の抑止フラグ・数値・単位定義を実行時にも厳密検証する（型迂回の `"false"` / `"true"` を拒否）。 */
const ModePlannerInputRuntimeSchema = z
  .object({
    analysis: TaskAnalysisSchema,
    environment: ExecutionEnvironmentSchema,
    policy: PolicyConfigSchema,
    modifier: SkillModifierSchema,
    quotaHeadroomOk: z.boolean(),
    planMetrics: PlanMetricsSchema.optional(),
    units: z.array(ParallelUnitSpecSchema).optional(),
    sharedLockfileConflict: z.boolean().optional(),
    sharedContractConflict: z.boolean().optional(),
    overlappingOwnership: z.boolean().optional(),
    integrationRiskHigh: z.boolean().optional(),
    enforcementLevel: z.enum(['advisory', 'enforced']).optional(),
    decisionId: z.string().min(1).optional(),
    decidedAt: z.string().min(1).optional(),
  })
  .strict();

/** 不確実な場合は高い値で判定する（§3.2）。 */
function axisValue(axis: ScoredAxis): number {
  return Math.max(axis.score, axis.range?.high ?? axis.score);
}

/** `(基準 − 計画) / 基準`。いずれかが不明、または基準が 0 以下なら null（利益として数えない）。 */
function savingRatio(direct: number | null | undefined, plan: number | null | undefined): number | null {
  if (typeof direct !== 'number' || typeof plan !== 'number') return null;
  if (!Number.isFinite(direct) || !Number.isFinite(plan) || direct <= 0) return null;
  return (direct - plan) / direct;
}

interface BenefitResult {
  ok: boolean;
  codes: string[];
  /** 計画比較の入力が揃っていたか（揃っていて利益なしなら降格でも拒否する）。 */
  metricsPresent: boolean;
}

function evaluateBenefit(
  kind: 'delegation' | 'parallel',
  metrics: PlanMetrics | undefined,
  thresholds: { minConsumptionSaving: number; minWallClockSaving: number; directPreferenceMargin: number },
  modifier: SkillModifier,
): BenefitResult {
  const plan = metrics?.[kind];
  const direct = metrics?.direct;
  if (!metrics || !direct || !plan) {
    return { ok: false, codes: ['PLAN_METRICS_MISSING', 'NO_NET_BENEFIT'], metricsPresent: false };
  }
  const consumption = savingRatio(direct.demandUpper, plan.demandUpper);
  const wallClock = savingRatio(direct.wallClockMinutes, plan.wallClockMinutes);
  const consumptionOk = consumption !== null && consumption + EPSILON >= thresholds.minConsumptionSaving;
  // economy は消費の最小化が目的のため、壁時計の短縮だけでは並列を採用しない
  const wallClockOk =
    kind === 'parallel' && modifier !== 'economy' && wallClock !== null && wallClock + EPSILON >= thresholds.minWallClockSaving;

  const codes: string[] = [];
  if (!consumptionOk && !wallClockOk) codes.push('NO_NET_BENEFIT');

  // AO-005 §6: directPreferenceMargin > 0 のときは双方の有限スコアが必須。
  // margin === 0 でもスコアが与えられていれば劣後（margin < 0）や非有限スコアを拒否する（M-3 / MEDIUM-2）。
  const hasAnyScore = plan.score !== undefined || direct.score !== undefined;
  if (thresholds.directPreferenceMargin > 0 || hasAnyScore) {
    const planScoreValid = typeof plan.score === 'number' && Number.isFinite(plan.score);
    const directScoreValid = typeof direct.score === 'number' && Number.isFinite(direct.score);
    const margin = planScoreValid && directScoreValid ? (plan.score as number) - (direct.score as number) : null;
    if (margin === null || margin + EPSILON < thresholds.directPreferenceMargin) {
      codes.push('BELOW_DIRECT_PREFERENCE_MARGIN');
    }
  }
  return { ok: codes.length === 0, codes, metricsPresent: true };
}

function tierFor(complexity: number, modifier: SkillModifier): 0 | 1 | 2 | 3 | 4 {
  const base = Math.min(4, Math.max(1, complexity)) + (modifier === 'quality' ? 1 : 0);
  return Math.min(4, base) as 0 | 1 | 2 | 3 | 4;
}

/**
 * complexity と修飾子から最低抽象推論強度を求める（AO-004 §3）。`modePolicy.minEffortByComplexity` が
 * 未設定、またはその complexity に値がなければ下限なし（`undefined`）。
 * `quality` は minTier と同様に 1 段階引き上げるが、表に定義された最大値は超えない
 * （表にない強度を新たに要求して候補を不必要に消さないため）。
 */
export function minEffortFor(
  table: MinEffortByComplexity | undefined,
  complexity: number,
  modifier: SkillModifier,
): ReasoningEffort | undefined {
  if (table === undefined) return undefined;
  const key = String(Math.min(5, Math.max(1, complexity))) as (typeof MIN_EFFORT_COMPLEXITY_KEYS)[number];
  const base = table[key];
  if (base === undefined) return undefined;
  if (modifier !== 'quality') return base;
  const ranks = MIN_EFFORT_COMPLEXITY_KEYS.flatMap((k) => {
    const level = table[k];
    return level === undefined ? [] : [REASONING_EFFORT_ORDER.indexOf(level)];
  });
  const raised = Math.min(Math.max(...ranks), REASONING_EFFORT_ORDER.indexOf(base) + 1);
  return REASONING_EFFORT_ORDER[raised] ?? base;
}

interface UnitContext {
  analysis: TaskAnalysis;
  modifier: SkillModifier;
  complexity: number;
  minEffort: ReasoningEffort | undefined;
  effectiveParentReadOnly: readonly string[];
}

function makeUnit(
  ctx: UnitContext,
  spec: {
    unitId: string;
    role: ExecutionUnit['role'];
    dependsOn?: string[];
    ownedPaths: string[];
    readOnlyPaths?: string[];
    isolation: ExecutionUnit['isolation'];
    minTier: 0 | 1 | 2 | 3 | 4;
    packetRef: string | null;
  },
): ExecutionUnit {
  const rawReadOnly = spec.readOnlyPaths ?? [...ctx.effectiveParentReadOnly];
  return {
    unitId: spec.unitId,
    role: spec.role,
    dependsOn: spec.dependsOn ?? [],
    ownedPaths: spec.ownedPaths.map((p) => normalizeRepoRelPath(p) ?? p),
    readOnlyPaths: rawReadOnly.map((p) => normalizeRepoRelPath(p) ?? p),
    isolation: spec.isolation,
    executor: {
      minTier: spec.minTier,
      ...(ctx.minEffort === undefined ? {} : { minEffort: ctx.minEffort }),
      capabilities: ctx.analysis.requiredCapabilities,
      modelKey: null,
    },
    packetRef: spec.packetRef,
  };
}

function deriveParallelUnits(input: ModePlannerInput): ParallelUnitSpec[] {
  if (input.units && input.units.length > 0) {
    return input.units.map((u, i) => ({ ...u, unitId: u.unitId ?? `u${i + 1}` }));
  }
  const { allowedPaths } = input.analysis.scope;
  const names = input.analysis.separability.units;
  const useNames = names !== undefined && names.length === allowedPaths.length;
  return allowedPaths.map((p, i) => ({ unitId: useNames ? (names?.[i] ?? `u${i + 1}`) : `u${i + 1}`, ownedPaths: [p] }));
}

/**
 * 並列単位の所有範囲・読取範囲が親スコープ（allowedPaths / excludedPaths / readOnlyPaths）と
 * リポジトリ内相対パス制約を満たしているか検証する（HIGH-6）。
 */
function validateParallelUnitsAgainstParent(
  units: readonly ParallelUnitSpec[],
  scope: TaskAnalysis['scope'],
): string | null {
  for (const unit of units) {
    if (unit.ownedPaths.length === 0) {
      return `unit ${unit.unitId ?? '?'} has empty ownedPaths`;
    }
    for (const p of unit.ownedPaths) {
      if (normalizeRepoRelPath(p) === null) {
        return `unit ${unit.unitId ?? '?'} has invalid or escaping path: ${p}`;
      }
      if (scope.allowedPaths.length === 0 || !scope.allowedPaths.some((parentPath) => isPathWithin(p, parentPath))) {
        return `unit ${unit.unitId ?? '?'} path "${p}" is outside parent allowedPaths`;
      }
      if (scope.excludedPaths.some((ex) => pathsOverlap(p, ex))) {
        return `unit ${unit.unitId ?? '?'} path "${p}" overlaps parent excludedPaths`;
      }
      if (scope.readOnlyPaths.some((ro) => pathsOverlap(p, ro))) {
        return `unit ${unit.unitId ?? '?'} path "${p}" overlaps parent readOnlyPaths`;
      }
    }
    for (const ro of unit.readOnlyPaths ?? []) {
      if (normalizeRepoRelPath(ro) === null) {
        return `unit ${unit.unitId ?? '?'} has invalid or escaping readOnlyPath: ${ro}`;
      }
      // AO-004 §3: excludedPaths は参照（readOnlyPaths）も含む禁止範囲（大文字小文字不問で禁止側フェイルクローズ: HIGH-6 / R5-MED-1）
      if (scope.excludedPaths.some((ex) => isPathWithinInsensitive(ro, ex))) {
        return `unit ${unit.unitId ?? '?'} readOnlyPath "${ro}" contradicts parent excludedPaths`;
      }
    }
  }
  return null;
}

function hasOwnershipOverlap(units: readonly ParallelUnitSpec[], scope: TaskAnalysis['scope']): string | null {
  const scopeError = validateParallelUnitsAgainstParent(units, scope);
  if (scopeError !== null) return scopeError;

  for (let i = 0; i < units.length; i += 1) {
    for (let j = i + 1; j < units.length; j += 1) {
      const a = units[i];
      const b = units[j];
      if (!a || !b) continue;
      if (a.ownedPaths.some((pa) => b.ownedPaths.some((pb) => pathsOverlap(pa, pb)))) {
        return 'unit allowedPaths overlap after path normalization';
      }
      // 親の readOnlyPaths を継承した実効 readOnlyPaths も含め、他単位の ownedPaths と重なれば並列不可（H8 / HIGH-6）
      const aReadOnly = a.readOnlyPaths ?? scope.readOnlyPaths;
      const bReadOnly = b.readOnlyPaths ?? scope.readOnlyPaths;
      const aReadsBOwned = aReadOnly.some((ro) => b.ownedPaths.some((own) => pathsOverlap(ro, own)));
      const bReadsAOwned = bReadOnly.some((ro) => a.ownedPaths.some((own) => pathsOverlap(ro, own)));
      if (aReadsBOwned || bReadsAOwned) {
        return 'a unit readOnlyPaths overlaps another unit ownedPaths (implicit ordering dependency)';
      }
    }
  }
  return null;
}

function baseReview(mode: ExecutionMode): ReviewRequirement {
  switch (mode) {
    case 'A':
      return 'none';
    case 'E':
      return 'independent';
    default:
      return 'self';
  }
}

/** 取り込んだ修飾子・リスク・マージ済み review ポリシーに応じて必要レビューを決める。リスク由来の独立レビューは下げない（M1）。 */
function requiredReviewFor(
  mode: ExecutionMode,
  modifier: SkillModifier,
  riskLevel: RiskLevel,
  independentFor: readonly RiskLevel[],
): ReviewRequirement {
  if (riskLevel === 'high' || riskLevel === 'critical' || modifier === 'review' || independentFor.includes(riskLevel)) {
    return 'independent';
  }
  const base = baseReview(mode);
  if (modifier === 'quality') return base === 'none' ? 'self' : 'independent';
  return base;
}

function approvalGatesFor(riskLevel: RiskLevel, requirePlanGate: boolean): ApprovalGateId[] {
  if (riskLevel === 'critical') return ['G-PLAN', 'G-OPERATE', 'G-RESULT'];
  if (riskLevel === 'high') return requirePlanGate ? ['G-PLAN', 'G-RESULT'] : ['G-RESULT'];
  return [];
}

// ---------------------------------------------------------------------------
// 判定本体
// ---------------------------------------------------------------------------

/**
 * AO-004 §4.2 の優先順位でモードを決め、`ExecutionModeDecision` を返す。
 * 出力は `ExecutionModeDecisionSchema` で検証済み（不整合は例外にしてフェイルクローズする）。
 */
export function planExecutionMode(input: ModePlannerInput): ModePlanResult {
  // M-5 / MEDIUM-1: 入力全体（TaskAnalysis / Environment / Policy / Modifier / 抑止フラグ）を実行時検証しフェイルクローズする
  const parsed = ModePlannerInputRuntimeSchema.parse(input);
  const { analysis, environment, policy, modifier } = parsed;
  const modePolicy = policy.modePolicy;
  const reasons: string[] = [];

  const risk = applyRiskFloor(analysis.risk);
  const highRisk = risk.level === 'high' || risk.level === 'critical';
  if (risk.raised) {
    reasons.push(`risk floor applied: ${analysis.risk.level} -> ${risk.level} (floorReasons: ${analysis.risk.floorReasons.join(', ')})`);
  }

  // 0. 曖昧さが高く計画を左右する場合は、実行せず確認する
  if (analysis.ambiguity.level === 'high' && analysis.ambiguity.openQuestions.length > 0) {
    return {
      action: 'clarify',
      taskId: analysis.taskId,
      riskLevel: risk.level,
      questions: analysis.ambiguity.openQuestions.slice(0, 3),
      reasons: [...reasons, 'ambiguity is high and open questions remain; clarify before planning (AO-004 §3.3)'],
      dryRunOnly: true,
    };
  }

  const complexity = axisValue(analysis.complexity);
  const load = axisValue(analysis.implementationLoad);
  const separability = analysis.separability.level;

  const thresholds = {
    minConsumptionSaving: modifier === 'economy' ? modePolicy.economy.minConsumptionSaving : modePolicy.minConsumptionSaving,
    minWallClockSaving: modePolicy.minWallClockSavingForParallel,
    directPreferenceMargin: policy.routing.directPreferenceMargin,
  };
  const specialistMin =
    modifier === 'quality' && separability === 'none' ? modePolicy.quality.specialistMinComplexity : modePolicy.specialistMinComplexity;
  const maxChildren = Math.min(environment.maxChildConcurrency, policy.maxChildConcurrency, modePolicy.maxChildConcurrency, 3);
  const maxRunMinutes = Math.min(policy.maxRunMinutes, modePolicy.maxRunMinutes);

  // 親スコープから実効的な書込み・読取りパスを導出する（禁止・除外判定は大文字小文字不問: HIGH-6 / R5-MED-1）
  const effectiveAllowed = analysis.scope.allowedPaths
    .map((p) => normalizeRepoRelPath(p))
    .filter(
      (p): p is string =>
        p !== null &&
        !analysis.scope.excludedPaths.some((ex) => isPathWithinInsensitive(p, ex)) &&
        !analysis.scope.readOnlyPaths.some((ro) => isPathWithinInsensitive(p, ro)),
    );
  const effectiveParentReadOnly = analysis.scope.readOnlyPaths
    .map((p) => normalizeRepoRelPath(p))
    .filter((p): p is string => p !== null && !analysis.scope.excludedPaths.some((ex) => isPathWithinInsensitive(p, ex)));

  // --- 委譲適格（構造条件。純利益は別に評価する）---
  const delegationRejects: string[] = [];
  if (load < modePolicy.delegationMinLoad) delegationRejects.push('LOAD_BELOW_MIN');
  if (Math.abs(complexity - load) < modePolicy.delegationMinGap) delegationRejects.push('GAP_BELOW_MIN');
  if (analysis.ambiguity.level === 'high') delegationRejects.push('AMBIGUITY_HIGH');
  if (effectiveAllowed.length < 1 || analysis.acceptanceCriteria.length < 1) delegationRejects.push('SCOPE_UNBOUNDED');
  if (maxChildren < 1 || modePolicy.maxDelegationDepth < 1) delegationRejects.push('DELEGATION_DISABLED');
  const delegationStructural = delegationRejects.length === 0;

  // --- 並列適格 ---
  const parallelSpecs = deriveParallelUnits(input);
  const parallelScopeError = validateParallelUnitsAgainstParent(parallelSpecs, analysis.scope);
  const parallelRejects: string[] = [];
  if (separability === 'none') parallelRejects.push('SEPARABILITY_NONE');
  if (parallelSpecs.length < 2) parallelRejects.push('UNITS_BELOW_MIN');
  const parallelEligible = parallelRejects.length === 0;

  // --- Mode D 抑止（8 コード。修飾子・ユーザー指示では免除できない）---
  const suppressions: { code: SuppressionCode; detail: string }[] = [];
  if (parallelEligible && !highRisk && modifier !== 'review') {
    if (!environment.isGitRepo || !environment.hasInitialCommit || environment.baseCommit === null) {
      suppressions.push({ code: 'GIT_NOT_INITIALIZED', detail: 'not a git repository, no initial commit, or no baseCommit' });
    }
    if (isDirtyBaseRepo(environment)) {
      suppressions.push({
        code: 'DIRTY_BASE_REPO',
        detail:
          environment.inProgressOperation !== null
            ? `${environment.inProgressOperation} in progress`
            : 'uncommitted changes in the base repository (git status --porcelain is non-empty)',
      });
    }
    if (input.sharedLockfileConflict === true) {
      suppressions.push({ code: 'SHARED_LOCKFILE_EDIT', detail: 'multiple units must edit the same lockfile/dependency definition' });
    }
    if (input.sharedContractConflict === true) {
      suppressions.push({ code: 'SHARED_CONTRACT_EDIT', detail: 'multiple units must edit the same contract/shared type' });
    }
    const overlapDetail =
      input.overlappingOwnership === true ? 'unit allowedPaths overlap' : hasOwnershipOverlap(parallelSpecs, analysis.scope);
    if (overlapDetail !== null) {
      suppressions.push({ code: 'OVERLAPPING_OWNERSHIP', detail: overlapDetail });
    }
    if (!input.quotaHeadroomOk || environment.freeChildSlots < 2 || maxChildren < 2) {
      suppressions.push({
        code: 'INSUFFICIENT_HEADROOM',
        detail: `free child slots ${environment.freeChildSlots}, max children ${maxChildren}, quota headroom ${input.quotaHeadroomOk ? 'ok' : 'insufficient or unknown'}`,
      });
    }
    if (input.integrationRiskHigh === true) {
      suppressions.push({ code: 'INTEGRATION_RISK_HIGH', detail: 'semantic dependencies remain or integration cannot be tested' });
    }
    if (!environment.worktreeAvailable) {
      suppressions.push({ code: 'WORKTREE_UNAVAILABLE', detail: 'an isolated worktree cannot be created' });
    }
  }

  const benefitD = evaluateBenefit('parallel', input.planMetrics, thresholds, modifier);
  const benefitC = evaluateBenefit('delegation', input.planMetrics, thresholds, modifier);

  // 抑止で D から降格する C でも、委譲の純利益・5 点差が証明されない場合は直接実行（A/B）へ倒す（M2）
  const downgradeToC = parallelEligible && suppressions.length > 0 && delegationStructural && benefitC.ok;
  const directToC = delegationStructural && benefitC.ok;

  // --- モード決定（§4.2 の順序で最初に成立したもの）---
  let mode: ExecutionMode;
  if (highRisk) {
    mode = 'E';
    reasons.push(`step 1: risk ${risk.level} -> Mode E (non-overridable${modifier === 'economy' ? ', even under economy' : ''})`);
  } else if (modifier === 'review') {
    mode = 'A';
    reasons.push('modifier review: single read-only reviewer (Mode A review part)');
  } else if (parallelEligible && suppressions.length === 0 && benefitD.ok) {
    mode = 'D';
    reasons.push('step 2: parallel eligible, no suppression, net benefit proven -> Mode D');
  } else if (downgradeToC) {
    mode = 'C';
    reasons.push(
      `step 3: Mode D suppressed (${suppressions.map((s) => s.code).join(', ')}); delegation eligible -> Mode C (sequential, no worktree)`,
    );
  } else if (directToC) {
    mode = 'C';
    reasons.push('step 4: delegation eligible with net benefit -> Mode C');
  } else if (complexity >= specialistMin) {
    mode = 'B';
    reasons.push(`step 5: complexity ${complexity} >= ${specialistMin} and no beneficial split -> Mode B`);
  } else {
    mode = 'A';
    reasons.push('step 6: default -> Mode A');
  }
  if (parallelEligible && suppressions.length === 0 && !benefitD.ok && !highRisk && modifier !== 'review') {
    reasons.push(`Mode D not adopted: ${benefitD.codes.join(', ')}`);
  }

  // --- チェックポイント（> maxRunMinutes）---
  const estimateHigh = analysis.estimatedDemand.estimatedWallClockMinutes?.high ?? null;
  const effectiveMinutes =
    mode === 'D' ? (input.planMetrics?.parallel?.wallClockMinutes ?? estimateHigh) : estimateHigh;
  const needsCheckpoint = effectiveMinutes !== null && effectiveMinutes > maxRunMinutes;
  let segments = needsCheckpoint && effectiveMinutes !== null ? Math.ceil(effectiveMinutes / maxRunMinutes) : 1;
  let checkpointStrategy: CheckpointPlan['strategy'] = 'none';
  let sequentialSplit = false;
  if (needsCheckpoint) {
    if (mode === 'E') {
      checkpointStrategy = 'approved-phases';
      reasons.push(`estimated ${effectiveMinutes} min > ${maxRunMinutes}: Mode E runs as ${segments} approved checkpointed phases (no parallel split)`);
    } else if (mode === 'D') {
      checkpointStrategy = 'per-unit';
      reasons.push(`estimated ${effectiveMinutes} min > ${maxRunMinutes}: checkpoint each parallel unit`);
    } else if (modifier === 'review') {
      checkpointStrategy = 'none';
    } else {
      checkpointStrategy = 'sequential-delegation';
      sequentialSplit = true;
      reasons.push(`estimated ${effectiveMinutes} min > ${maxRunMinutes}: sequential Mode C checkpoints (${segments} segments)`);
      if (mode !== 'C') mode = 'C';
    }
  }

  // --- 実行単位 ---
  const ctx: UnitContext = {
    analysis,
    modifier,
    complexity,
    minEffort: minEffortFor(modePolicy.minEffortByComplexity, complexity, modifier),
    effectiveParentReadOnly,
  };
  const allowed = effectiveAllowed;
  const implementTier = tierFor(complexity, modifier);
  const childTier = Math.min(3, implementTier) as 0 | 1 | 2 | 3 | 4;

  const sequentialChain = (count: number, specs: readonly ParallelUnitSpec[] | null, prefix: 'u' | 'c'): ExecutionUnit[] => {
    const units: ExecutionUnit[] = [];
    for (let i = 0; i < count; i += 1) {
      const spec = specs?.[i];
      const unitId = spec?.unitId ?? `${prefix}${i + 1}`;
      units.push(
        makeUnit(ctx, {
          unitId,
          role: 'implement',
          dependsOn: i === 0 ? [] : [units[i - 1]?.unitId ?? ''],
          ownedPaths: spec?.ownedPaths ?? allowed,
          readOnlyPaths: spec?.readOnlyPaths,
          isolation: 'none',
          minTier: childTier,
          packetRef: `packet:${unitId}`,
        }),
      );
    }
    return units;
  };

  let units: ExecutionUnit[];
  let integration: ExecutionModeDecision['integration'];
  switch (mode) {
    case 'D': {
      units = parallelSpecs.map((spec, i) =>
        makeUnit(ctx, {
          unitId: spec.unitId ?? `u${i + 1}`,
          role: 'implement',
          ownedPaths: spec.ownedPaths,
          readOnlyPaths: spec.readOnlyPaths,
          isolation: 'worktree',
          minTier: childTier,
          packetRef: `packet:${spec.unitId ?? `u${i + 1}`}`,
        }),
      );
      integration = { owner: 'parent', order: units.map((u) => u.unitId) };
      break;
    }
    case 'C': {
      // D から降格した C は、親スコープ制約を満たす単位に限り順次実行する。
      // 範囲外・逸脱パスを含む単位は引き継がず、実効的な親 allowedPaths へフォールバックする（HIGH-6）。
      const chainSpecs = downgradeToC && parallelScopeError === null ? parallelSpecs : null;
      const wanted = sequentialSplit ? Math.max(segments, chainSpecs?.length ?? 1) : (chainSpecs?.length ?? 1);
      units = sequentialChain(wanted, chainSpecs && chainSpecs.length === wanted ? chainSpecs : null, sequentialSplit ? 'c' : 'u');
      if (sequentialSplit) segments = units.length;
      break;
    }
    case 'E':
      units = [
        makeUnit(ctx, { unitId: 'u1', role: 'implement', ownedPaths: allowed, isolation: 'none', minTier: 4, packetRef: null }),
      ];
      break;
    case 'B':
      units = [
        makeUnit(ctx, { unitId: 'u1', role: 'implement', ownedPaths: allowed, isolation: 'none', minTier: 4, packetRef: null }),
      ];
      break;
    default:
      units = [
        makeUnit(ctx, { unitId: 'u1', role: 'implement', ownedPaths: allowed, isolation: 'none', minTier: implementTier, packetRef: null }),
      ];
      break;
  }

  const requiredReview = requiredReviewFor(mode, modifier, risk.level, policy.review.independentFor);
  const reviewerNeeded = requiredReview === 'independent';
  const reviewerUnit = (dependsOn: string[]): ExecutionUnit =>
    makeUnit(ctx, {
      unitId: 'r1',
      role: 'review',
      dependsOn,
      ownedPaths: [],
      readOnlyPaths: [...allowed, ...effectiveParentReadOnly],
      isolation: 'none',
      minTier: 3,
      packetRef: 'packet:r1',
    });

  const draftUnits: ExecutionUnit[] = [...units];
  if (mode === 'E' && modifier !== 'review') draftUnits.push(reviewerUnit(['u1']));

  let decisionUnits: ExecutionUnit[];
  let integrationOut = integration;
  if (modifier === 'plan') {
    decisionUnits = [
      makeUnit(ctx, { unitId: 'p1', role: 'design', ownedPaths: [], isolation: 'none', minTier: implementTier, packetRef: null }),
    ];
    integrationOut = undefined;
  } else if (modifier === 'review') {
    decisionUnits = [reviewerUnit([])];
    integrationOut = undefined;
  } else {
    decisionUnits = mode === 'E' ? [...units, reviewerUnit(['u1'])] : units;
  }

  // --- 同時実行数（独立レビュアーは実装後に起動するため同時には走らない。分析子もここでは起動しない）---
  let plannedPeak: number;
  if (modifier === 'plan') plannedPeak = 0;
  else if (modifier === 'review') plannedPeak = 1;
  else if (mode === 'A') plannedPeak = reviewerNeeded ? 1 : 0;
  else if (mode === 'D') plannedPeak = Math.min(units.length, maxChildren, environment.freeChildSlots);
  else plannedPeak = 1;
  plannedPeak = Math.min(plannedPeak, maxChildren);

  // --- 承認ゲート ---
  const requirePlanGate = mode === 'E' && checkpointStrategy === 'approved-phases';
  const approvalGates = mode === 'E' ? approvalGatesFor(risk.level, requirePlanGate) : [];
  if (requirePlanGate) reasons.push('checkpointed phases require G-PLAN approval before implementation');
  // 完遂ポリシーは承認ゲートを増減しない（Mode A は承認なし・Mode E は従来ゲートを維持。AO-025）
  if (policy.completionPolicy === 'run-to-completion' && mode !== 'A' && mode !== 'E' && needsCheckpoint) {
    reasons.push('completionPolicy run-to-completion: checkpoints only save state and the reason (no stop for user confirmation)');
  }

  // --- Git 状態に応じた保護 ---
  const gitMissing = !environment.isGitRepo || !environment.hasInitialCommit;
  const dirtySuppressed = suppressions.some((s) => s.code === 'DIRTY_BASE_REPO');
  let requiresUserGitCleanup = false;
  if (dirtySuppressed && mode !== 'D' && mode !== 'E') {
    const unknownPaths = environment.dirtyPaths.length === 0;
    requiresUserGitCleanup =
      unknownPaths || environment.dirtyPaths.some((dp) => allowed.some((ap) => pathsOverlap(dp, ap)));
    reasons.push(
      requiresUserGitCleanup
        ? 'uncommitted changes overlap (or cannot be excluded from) allowedPaths: ask the user to commit/stash before any edit'
        : 'uncommitted changes do not overlap allowedPaths: report them before editing',
    );
  }
  if (gitMissing) reasons.push('git not initialized: scope verification is reported-only; propose git init + initial commit for user approval');

  if (suppressions.length > 0 && mode !== 'D') {
    reasons.push(`suppressions recorded: ${suppressions.map((s) => s.code).join(', ')} (not waivable by modifier or user instruction)`);
  }
  if (modifier === 'plan') reasons.push('modifier plan: analysis and plan only, no execution');
  if (modifier === 'economy') reasons.push(`modifier economy: delegation/parallel require consumption saving >= ${thresholds.minConsumptionSaving}; no analysis subagent`);
  if (modifier === 'quality' && separability === 'none') reasons.push(`modifier quality: specialist threshold ${specialistMin} for tightly coupled work`);

  // --- 候補一覧 ---
  const modeDemand = (key: 'delegation' | 'parallel'): Pick<ModeCandidate, 'planDemandUpper' | 'wallClockMinutes'> => {
    const m = input.planMetrics?.[key];
    const out: Pick<ModeCandidate, 'planDemandUpper' | 'wallClockMinutes'> = {};
    if (m && typeof m.demandUpper === 'number' && Number.isFinite(m.demandUpper)) out.planDemandUpper = { binding: m.demandUpper };
    if (m && typeof m.wallClockMinutes === 'number' && Number.isFinite(m.wallClockMinutes)) out.wallClockMinutes = m.wallClockMinutes;
    return out;
  };
  const riskGate = highRisk ? ['RISK_GATE'] : [];
  const reviewGate = modifier === 'review' ? ['MODIFIER_REVIEW'] : [];

  const dRejected = highRisk
    ? riskGate
    : modifier === 'review'
      ? reviewGate
      : [...parallelRejects, ...suppressions.map((s) => s.code), ...(parallelEligible && suppressions.length === 0 ? benefitD.codes : [])];
  const cRejected = highRisk
    ? riskGate
    : modifier === 'review'
      ? reviewGate
      : [...delegationRejects, ...(delegationStructural && !downgradeToC && !directToC ? benefitC.codes : [])];
  const bRejected = highRisk ? riskGate : modifier === 'review' ? reviewGate : complexity >= specialistMin ? [] : ['COMPLEXITY_BELOW_MIN'];

  const candidates: ModeCandidate[] = [
    { mode: 'A', eligible: !highRisk, rejectedBy: riskGate },
    { mode: 'B', eligible: bRejected.length === 0, rejectedBy: bRejected },
    { mode: 'C', eligible: cRejected.length === 0 || mode === 'C', rejectedBy: mode === 'C' ? [] : cRejected, ...modeDemand('delegation') },
    { mode: 'D', eligible: dRejected.length === 0, rejectedBy: dRejected, ...modeDemand('parallel') },
    { mode: 'E', eligible: highRisk, rejectedBy: highRisk ? [] : ['RISK_BELOW_HIGH'] },
  ];

  const enforcementLevel = input.enforcementLevel ?? 'advisory';
  const decision: ExecutionModeDecision = {
    schemaVersion: 1,
    decisionId: input.decisionId ?? `decision-${analysis.taskId}`,
    taskId: analysis.taskId,
    mode,
    modifier,
    riskLevel: risk.level,
    candidates,
    suppressions: mode === 'D' ? [] : suppressions,
    units: decisionUnits,
    ...(integrationOut ? { integration: integrationOut } : {}),
    concurrency: { maxChildren, plannedPeak, reviewerCounted: true },
    requiredReview,
    approvalGates,
    completionPolicy: policy.completionPolicy,
    environment,
    enforcement:
      enforcementLevel === 'enforced'
        ? { level: 'enforced', unenforced: ['scope-at-write-time', 'nested-delegation-block-at-runtime'] }
        : { level: 'advisory', unenforced: ['budget', 'concurrency', 'scope', 'nested-delegation', 'approval-gates', 'reviewer-independence'] },
    transitions: [],
    reasons,
    policyVersion: policy.policyVersion,
    decidedAt: input.decidedAt ?? environment.observedAt,
  };

  const checked = ExecutionModeDecisionSchema.parse(decision);

  return {
    action: modifier === 'plan' ? 'plan-only' : modifier === 'review' ? 'review-only' : 'execute',
    decision: checked,
    dryRunOnly: modifier === 'plan',
    readOnly: modifier === 'plan' || modifier === 'review',
    requiresUserGitCleanup,
    scopeVerification: gitMissing ? 'reported-only' : 'diff',
    analysisSubagentAllowed:
      modifier !== 'economy' && analysis.analysis.stage !== 'S0' && modePolicy.maxAnalysisSubagents > 0,
    checkpoint: {
      required: needsCheckpoint && checkpointStrategy !== 'none',
      estimatedMinutes: effectiveMinutes,
      maxRunMinutes,
      segments,
      strategy: checkpointStrategy,
    },
    draftUnits,
    riskFloorRaised: risk.raised,
  };
}

/** `Level5` を数値として読む補助（テスト・呼び出し側の型変換用）。 */
export function level5(value: number): Level5 {
  if (value === 1 || value === 2 || value === 3 || value === 4 || value === 5) return value;
  throw new RangeError(`not a Level5 value: ${value}`);
}
