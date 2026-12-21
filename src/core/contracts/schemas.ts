/**
 * Mochiya コア契約スキーマ（AO-004 §7 / AO-005 §2–7・§12）
 *
 * - すべて Zod の strict スキーマ + `z.infer` による型を公開する（Wave 2 以降はここから型を導出する）。
 * - バックエンド中立: T3 固有の型・契約名・モデル ID・個人の優先順位はこのファイルに含めない。
 * - 不変条件 I1–I10（AO-004 §7.2）のうち、スキーマで検証できるものは `superRefine` で強制する。
 *   I10（秘密値の非含有）は永続化境界の `redact.ts` が担う。
 */
import { posix } from 'node:path';
import { z } from 'zod';
import { isoDatetimeWithOffset } from './iso-datetime.ts';

// ---------------------------------------------------------------------------
// 共通部品
// ---------------------------------------------------------------------------

const NonEmptyString = z.string().min(1);

/** UTC ISO 8601 文字列。 */
const IsoTimestamp = isoDatetimeWithOffset();

/**
 * 自身のプロパティとして `__proto__` を持つオブジェクトを拒否するための検査（`safeRecord` が使う）。
 * Zod 4 の `z.record` は `__proto__` キーを検証せず結果から黙って落とす（Zod 3 は値を検証して失敗させた）。
 * 設定・上書き層の未知キー拒否（AO-022）が緩まないよう、キー名ごと拒否する。
 * JSON.parse / YAML 由来の入力は `__proto__` を自身のプロパティとして持てる。
 */
function rejectOwnProtoKey(value: unknown, ctx: z.RefinementCtx): void {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return;
  if (Object.prototype.hasOwnProperty.call(value, '__proto__')) {
    ctx.addIssue({ code: 'custom', path: ['__proto__'], message: 'record key "__proto__" is not allowed' });
  }
}

/** `z.record` に、自身の `__proto__` キーの拒否を加えたもの。`z.record` と同じ型（出力）を返す。 */
export function safeRecord<K extends z.core.$ZodRecordKey, V extends z.core.$ZodType>(keyType: K, valueType: V) {
  return z.unknown().superRefine(rejectOwnProtoKey).pipe(z.record(keyType, valueType));
}

/** 有限の非負数。NaN / Infinity / 負値を拒否する。 */
const FiniteNonNegative = z.number().finite().min(0);

/** 0–100 の有限数（パーセントポイント）。 */
const Percent = z.number().finite().min(0).max(100);

// ---------------------------------------------------------------------------
// AO-004 §7.1 — Task Analysis
// ---------------------------------------------------------------------------

export const TaskKindSchema = z.enum([
  'research',
  'documentation',
  'ui',
  'feature',
  'bugfix',
  'refactor',
  'migration',
  'review',
  'ops',
]);
export type TaskKind = z.infer<typeof TaskKindSchema>;

export const Level5Schema = z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4), z.literal(5)]);
export type Level5 = z.infer<typeof Level5Schema>;

export const RiskLevelSchema = z.enum(['low', 'normal', 'high', 'critical']);
export type RiskLevel = z.infer<typeof RiskLevelSchema>;

export const SeparabilitySchema = z.enum(['none', 'partial', 'independent']);
export type Separability = z.infer<typeof SeparabilitySchema>;

export const AmbiguitySchema = z.enum(['low', 'medium', 'high']);
export type Ambiguity = z.infer<typeof AmbiguitySchema>;

export const ExecutionModeSchema = z.enum(['A', 'B', 'C', 'D', 'E']);
export type ExecutionMode = z.infer<typeof ExecutionModeSchema>;

export const SkillModifierSchema = z.enum(['default', 'plan', 'review', 'economy', 'quality']);
export type SkillModifier = z.infer<typeof SkillModifierSchema>;

/** Mode D の自動抑止コード（AO-004 §4.4）。修飾子・ユーザー指示・設定で免除できない。 */
export const SuppressionCodeSchema = z.enum([
  'GIT_NOT_INITIALIZED',
  'DIRTY_BASE_REPO',
  'SHARED_LOCKFILE_EDIT',
  'SHARED_CONTRACT_EDIT',
  'OVERLAPPING_OWNERSHIP',
  'INSUFFICIENT_HEADROOM',
  'INTEGRATION_RISK_HIGH',
  'WORKTREE_UNAVAILABLE',
]);
export type SuppressionCode = z.infer<typeof SuppressionCodeSchema>;

export const ApprovalGateIdSchema = z.enum(['G-PLAN', 'G-OPERATE', 'G-RESULT']);
export type ApprovalGateId = z.infer<typeof ApprovalGateIdSchema>;

const ConfidenceSchema = z.enum(['low', 'medium', 'high']);

export const ScoredAxisSchema = z
  .object({
    score: Level5Schema,
    /** 判定根拠（1 行） */
    rationale: z.string(),
    confidence: ConfidenceSchema,
    /** 不確実な場合の区間。判定には high 側を使う */
    range: z.object({ low: Level5Schema, high: Level5Schema }).strict().optional(),
  })
  .strict()
  .superRefine((axis, ctx) => {
    if (axis.range && axis.range.low > axis.range.high) {
      ctx.addIssue({ code: 'custom', path: ['range'], message: 'range.low must be <= range.high' });
    }
  });
export type ScoredAxis = z.infer<typeof ScoredAxisSchema>;

export const TaskScopeSchema = z
  .object({
    /** 論理名または識別子。実機の絶対パスは記録しない */
    repo: NonEmptyString,
    allowedPaths: z.array(NonEmptyString),
    readOnlyPaths: z.array(NonEmptyString),
    excludedPaths: z.array(NonEmptyString),
    dependencies: z.array(z.string()),
    outOfScope: z.array(z.string()),
  })
  .strict();
export type TaskScope = z.infer<typeof TaskScopeSchema>;

export const DemandRoleSchema = z.enum([
  'parent-analysis',
  'parent-packet',
  'child-execution',
  'review',
  'integration',
  'retry-margin',
]);
export type DemandRole = z.infer<typeof DemandRoleSchema>;

/** I6: 見積りに必ず含めるべき親側の消費ロール。`child-execution` / `retry-margin` だけの見積りは無効。 */
export const PARENT_DEMAND_ROLES: readonly DemandRole[] = ['parent-analysis', 'parent-packet', 'review', 'integration'];

export const DemandEntrySchema = z
  .object({
    poolId: NonEmptyString,
    windowId: NonEmptyString.optional(),
    modelKey: NonEmptyString.optional(),
    role: DemandRoleSchema,
    unit: z.enum(['window-percent', 'unknown']),
    low: FiniteNonNegative.optional(),
    high: FiniteNonNegative.optional(),
    uncertainty: ConfidenceSchema,
    basis: z.enum(['measured', 'heuristic', 'unknown']),
  })
  .strict()
  .superRefine((entry, ctx) => {
    if (entry.unit === 'window-percent') {
      if (entry.low === undefined || entry.high === undefined) {
        ctx.addIssue({ code: 'custom', message: 'window-percent entries require low and high' });
      } else if (entry.low > entry.high || entry.high > 100) {
        ctx.addIssue({ code: 'custom', message: 'require 0 <= low <= high <= 100' });
      }
    } else if (entry.low !== undefined || entry.high !== undefined) {
      // 不明な使用量を数値で埋めて「残量あり」と見せかけることを防ぐ（AO-001 MUST-2）。
      ctx.addIssue({ code: 'custom', message: 'unknown entries must omit low/high' });
    }
  });
export type DemandEntry = z.infer<typeof DemandEntrySchema>;

export const EstimatedDemandSchema = z
  .object({
    entries: z.array(DemandEntrySchema),
    /** 親の分析・レビュー・統合を含めた合計の上側見積り（プール別、不明は null） */
    totalUpperByPool: safeRecord(z.string(), z.number().finite().min(0).nullable()),
    estimatedWallClockMinutes: z
      .object({ low: FiniteNonNegative, high: FiniteNonNegative })
      .strict()
      .refine((v) => v.low <= v.high, { message: 'low must be <= high' })
      .optional(),
  })
  .strict()
  .superRefine((demand, ctx) => {
    // I6: 親の消費を必ず含める
    if (!demand.entries.some((e) => PARENT_DEMAND_ROLES.includes(e.role))) {
      ctx.addIssue({
        code: 'custom',
        path: ['entries'],
        message: `I6: estimatedDemand must include a parent consumption entry (${PARENT_DEMAND_ROLES.join(' | ')})`,
      });
    }
  });
export type EstimatedDemand = z.infer<typeof EstimatedDemandSchema>;

export const TaskAnalysisSchema = z
  .object({
    schemaVersion: z.literal(1),
    taskId: NonEmptyString,
    objective: NonEmptyString,
    specRef: z.string().optional(),
    specRevision: z.string().optional(),
    kind: TaskKindSchema,
    complexity: ScoredAxisSchema,
    implementationLoad: ScoredAxisSchema,
    risk: z.object({ level: RiskLevelSchema, floorReasons: z.array(z.string()) }).strict(),
    scope: TaskScopeSchema,
    separability: z
      .object({
        level: SeparabilitySchema,
        units: z.array(NonEmptyString).optional(),
        sharedParts: z.array(NonEmptyString).optional(),
      })
      .strict(),
    ambiguity: z.object({ level: AmbiguitySchema, openQuestions: z.array(z.string()) }).strict(),
    requiredCapabilities: z.array(z.string()),
    acceptanceCriteria: z.array(NonEmptyString).min(1, 'I7: acceptanceCriteria must have at least one entry'),
    estimatedDemand: EstimatedDemandSchema,
    assumptions: z.array(z.string()),
    analysis: z
      .object({
        method: z.enum(['deterministic', 'parent-ai', 'analysis-subagent']),
        stage: z.enum(['S0', 'S1', 'S2', 'S2prime']),
        analyzedAt: IsoTimestamp,
      })
      .strict(),
  })
  .strict()
  .superRefine((analysis, ctx) => {
    // HIGH-6: 親スコープ内の allowedPaths / readOnlyPaths / excludedPaths もすべてリポジトリ相対パスでなければならない
    for (const [field, paths] of [
      ['allowedPaths', analysis.scope.allowedPaths],
      ['readOnlyPaths', analysis.scope.readOnlyPaths],
      ['excludedPaths', analysis.scope.excludedPaths],
    ] as const) {
      for (let i = 0; i < paths.length; i += 1) {
        const p = paths[i];
        if (p !== undefined && normalizeRepoRelPath(p) === null) {
          ctx.addIssue({
            code: 'custom',
            path: ['scope', field, i],
            message: `scope.${field} contains invalid or repo-escaping path`,
          });
        }
      }
    }
  });
export type TaskAnalysis = z.infer<typeof TaskAnalysisSchema>;

// ---------------------------------------------------------------------------
// AO-004 §7.1 — Execution Mode Decision
// ---------------------------------------------------------------------------

const ChildConcurrency = z.number().int().min(1).max(3);

export const ExecutionEnvironmentSchema = z
  .object({
    isGitRepo: z.boolean(),
    hasInitialCommit: z.boolean(),
    baseCommit: z.string().min(1).nullable(),
    dirty: z.boolean(),
    dirtyPaths: z.array(z.string()),
    inProgressOperation: z.enum(['merge', 'rebase', 'cherry-pick']).nullable(),
    worktreeAvailable: z.boolean(),
    freeChildSlots: z.number().int().min(0).max(3),
    maxChildConcurrency: ChildConcurrency,
    observedAt: IsoTimestamp,
  })
  .strict();
export type ExecutionEnvironment = z.infer<typeof ExecutionEnvironmentSchema>;

/** ベース repo が「汚れている」か（未コミット変更・変更パスの検出・merge/rebase/cherry-pick 進行中）。 */
export function isDirtyBaseRepo(env: ExecutionEnvironment): boolean {
  return env.dirty || env.dirtyPaths.length > 0 || env.inProgressOperation !== null;
}

/** 抽象推論強度。昇順（`low` < … < `max`）で、強度の大小比較は `REASONING_EFFORT_ORDER` の添字で行う。 */
export const ReasoningEffortSchema = z.enum(['low', 'medium', 'high', 'xhigh', 'max']);
export type ReasoningEffort = z.infer<typeof ReasoningEffortSchema>;
export const REASONING_EFFORT_ORDER: readonly ReasoningEffort[] = ReasoningEffortSchema.options;

export const UnitRoleSchema = z.enum(['analyze', 'design', 'implement', 'review', 'integrate']);
export type UnitRole = z.infer<typeof UnitRoleSchema>;

/** 編集（書込）を伴う単位ロール。I8 の判定に使う。 */
export const WRITE_UNIT_ROLES: readonly UnitRole[] = ['implement', 'integrate'];

export const ExecutionUnitSchema = z
  .object({
    unitId: NonEmptyString,
    role: UnitRoleSchema,
    dependsOn: z.array(NonEmptyString),
    ownedPaths: z.array(NonEmptyString),
    readOnlyPaths: z.array(NonEmptyString),
    isolation: z.enum(['worktree', 'none']),
    /** モデルは AO-005 が決める。ここでは下限と能力のみ指定する */
    executor: z
      .object({
        minTier: z.union([z.literal(0), z.literal(1), z.literal(2), z.literal(3), z.literal(4)]),
        /** complexity 由来の最低推論強度（AO-004 §3 / AO-005 HF-5）。方針に `minEffortByComplexity` がなければ省略 */
        minEffort: ReasoningEffortSchema.optional(),
        capabilities: z.array(z.string()),
        modelKey: z.string().nullable(),
      })
      .strict(),
    /** 直接実行（Mode A）では null 可 */
    packetRef: z.string().nullable(),
  })
  .strict();
export type ExecutionUnit = z.infer<typeof ExecutionUnitSchema>;

export const ModeCandidateSchema = z
  .object({
    mode: ExecutionModeSchema,
    eligible: z.boolean(),
    /** 理由コード（例: RISK_GATE, NO_NET_BENEFIT, 抑止コード） */
    rejectedBy: z.array(z.string()),
    planDemandUpper: safeRecord(z.string(), z.number().finite().min(0).nullable()).optional(),
    wallClockMinutes: FiniteNonNegative.optional(),
  })
  .strict();
export type ModeCandidate = z.infer<typeof ModeCandidateSchema>;

const ReviewRequirementSchema = z.enum(['none', 'self', 'independent']);
export type ReviewRequirement = z.infer<typeof ReviewRequirementSchema>;

/** 独立レビューの指摘の対象（AO-031）。`verification` はテスト・ファザーなどの検査側。 */
export const ReviewSubjectSchema = z.enum(['product', 'verification', 'documentation']);
/** 指摘の影響（AO-031）。`safety-violation` は秘密値の漏れ、認証・課金・承認の迂回。`other` は止めない。 */
export const ReviewImpactSchema = z.enum(['regression', 'safety-violation', 'data-corruption', 'acceptance-unmet', 'ci-failure', 'other']);
/** 独立レビューの指摘 1 件の分類（AO-031）。本文は持たない。 */
export const ReviewFindingSchema = z
  .object({
    id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/),
    severity: z.enum(['HIGH', 'MEDIUM', 'LOW']),
    subject: ReviewSubjectSchema,
    impact: ReviewImpactSchema,
    /** 変更前（基準コミット）から存在する問題か。 */
    preExisting: z.boolean().optional(),
  })
  .strict();
export type ReviewFinding = z.infer<typeof ReviewFindingSchema>;

/**
 * リポジトリ相対パスを正規化する（`..` の解決・`\`→`/`）。
 * 空・NUL 文字・絶対パス・ドライブレター付き・POSIX/Windows 間で解釈が割れる `\` と `..` の混在・
 * セグメント末尾の `.`/空白や `:`（Windows ADS / 末尾文字正規化）・リポジトリ外逸脱（`..` で始まる）は `null` を返す（H8 / HIGH-5 / R4-MED-1）。
 */
export function normalizeRepoRelPath(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed === '' || trimmed.includes('\0')) return null;
  if (trimmed.includes('\\') && /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(trimmed)) return null;
  const replaced = trimmed.replace(/\\/g, '/');
  if (replaced.startsWith('/') || /^[A-Za-z]:/.test(replaced)) return null;
  const normalized = posix.normalize(replaced).replace(/\/+$/, '');
  if (normalized === '' || normalized === '.' || normalized === '..' || normalized.startsWith('../')) return null;
  for (const seg of normalized.split('/')) {
    if (seg === '' || seg.endsWith('.') || seg.endsWith(' ') || seg.includes(':')) return null;
  }
  return normalized;
}

/** `child` が `parent` と同一またはその配下に収まるか（許可方向の判定のため大文字小文字を厳密区別、不正パスは常に false: R5-MED-1）。 */
export function isPathWithin(child: string, parent: string): boolean {
  const nc = normalizeRepoRelPath(child);
  const np = normalizeRepoRelPath(parent);
  if (nc === null || np === null) return false;
  return nc === np || nc.startsWith(`${np}/`);
}

/** 禁止・矛盾判定用の大文字小文字不問・Unicode NFC 正規化済み包含判定（Windows/macOS で除外範囲のすり抜けを防ぐ: R4-MED-1 / R5-MED-1）。 */
export function isPathWithinInsensitive(child: string, parent: string): boolean {
  const nc = normalizeRepoRelPath(child)?.normalize('NFC').toLowerCase() ?? null;
  const np = normalizeRepoRelPath(parent)?.normalize('NFC').toLowerCase() ?? null;
  if (nc === null || np === null) return false;
  return nc === np || nc.startsWith(`${np}/`);
}

/** 2 つのパスが正規化後に接頭辞関係（同一または一方が他方の配下）にあるか（禁止・重複判定のため大文字小文字不問＋NFC、不正パスは安全側に倒す: R4-MED-1 / R5-MED-1）。 */
export function pathsOverlap(a: string, b: string): boolean {
  const na = normalizeRepoRelPath(a)?.normalize('NFC').toLowerCase() ?? null;
  const nb = normalizeRepoRelPath(b)?.normalize('NFC').toLowerCase() ?? null;
  if (na === null || nb === null) return true;
  return na === nb || na.startsWith(`${nb}/`) || nb.startsWith(`${na}/`);
}

/**
 * 完遂ポリシー（AO-025 / AO-004 §4.7）。
 * - `run-to-completion`（既定）: 最初の範囲承認 1 回で最後までやり切る。チェックポイントは保存のみで停止せず、
 *   保留可能な停止（INPUT_REQUIRED）はそのステップと依存先だけを保留して独立ステップを進める。
 * - `stepwise`: 従来の挙動（最初の停止で全体停止）。
 * 安全制約・承認ゲート・課金・品質下限はどちらでも緩めない。
 */
export const CompletionPolicySchema = z.enum(['run-to-completion', 'stepwise']);
export type CompletionPolicy = z.infer<typeof CompletionPolicySchema>;
/** `completionPolicy` を省略したときの既定値。 */
export const DEFAULT_COMPLETION_POLICY: CompletionPolicy = 'run-to-completion';

export const ExecutionModeDecisionSchema = z
  .object({
    schemaVersion: z.literal(1),
    decisionId: NonEmptyString,
    taskId: NonEmptyString,
    mode: ExecutionModeSchema,
    modifier: SkillModifierSchema,
    /**
     * 判定に使った実効リスク（リスク下限適用後）。AO-004 §7.1 の型に対する Mochiya の追加フィールドで、
     * I1 / I9 をスキーマ単体で検証可能にするために持つ。
     */
    riskLevel: RiskLevelSchema,
    candidates: z.array(ModeCandidateSchema),
    suppressions: z.array(z.object({ code: SuppressionCodeSchema, detail: z.string() }).strict()),
    units: z.array(ExecutionUnitSchema).min(1),
    integration: z.object({ owner: z.literal('parent'), order: z.array(NonEmptyString) }).strict().optional(),
    concurrency: z
      .object({
        maxChildren: ChildConcurrency,
        plannedPeak: z.number().int().min(0),
        reviewerCounted: z.literal(true),
      })
      .strict(),
    requiredReview: ReviewRequirementSchema,
    approvalGates: z.array(ApprovalGateIdSchema),
    /** 完遂ポリシー。承認ゲート（`approvalGates`）は変えない（Mode A は承認不要・Mode E は従来ゲートを維持）。 */
    completionPolicy: CompletionPolicySchema,
    environment: ExecutionEnvironmentSchema,
    enforcement: z
      .object({ level: z.enum(['advisory', 'enforced']), unenforced: z.array(z.string()) })
      .strict(),
    transitions: z.array(
      z
        .object({ from: ExecutionModeSchema, to: ExecutionModeSchema, reason: z.string(), at: IsoTimestamp })
        .strict(),
    ),
    reasons: z.array(z.string()),
    policyVersion: z.number().int().min(1),
    decidedAt: IsoTimestamp,
  })
  .strict()
  .superRefine((d, ctx) => {
    const issue = (message: string, path: (string | number)[] = []): void => {
      ctx.addIssue({ code: 'custom', path, message });
    };
    const highRisk = d.riskLevel === 'high' || d.riskLevel === 'critical';
    const writeUnits = d.units.filter((u) => WRITE_UNIT_ROLES.includes(u.role));
    const implementUnits = d.units.filter((u) => u.role === 'implement');
    const readOnlyModifier = d.modifier === 'plan' || d.modifier === 'review';

    // I1
    if (highRisk && d.mode !== 'E') issue(`I1: risk ${d.riskLevel} requires mode E (got ${d.mode})`, ['mode']);

    // I8
    if (readOnlyModifier && writeUnits.length > 0) {
      issue(`I8: modifier ${d.modifier} must not include units that edit files`, ['units']);
    }

    // I2（plan / review は I8 により実装単位を持たないため対象外）
    if (!readOnlyModifier) {
      if (d.mode === 'A' || d.mode === 'B' || d.mode === 'E') {
        if (implementUnits.length !== 1) {
          issue(`I2: mode ${d.mode} requires exactly 1 implementation unit (got ${implementUnits.length})`, ['units']);
        }
      }
      if (d.mode === 'D') {
        if (implementUnits.length < 2) {
          issue(`I2: mode D requires at least 2 implementation units (got ${implementUnits.length})`, ['units']);
        }
        for (let i = 0; i < implementUnits.length; i += 1) {
          for (let j = i + 1; j < implementUnits.length; j += 1) {
            const a = implementUnits[i];
            const b = implementUnits[j];
            if (a && b && a.ownedPaths.some((pa) => b.ownedPaths.some((pb) => pathsOverlap(pa, pb)))) {
              issue(`I2: units ${a.unitId} and ${b.unitId} have overlapping ownedPaths`, ['units']);
            }
          }
        }
      }
    }

    // I3
    if (d.mode === 'D') {
      if (d.suppressions.length > 0) issue('I3: mode D requires empty suppressions', ['suppressions']);
      const env = d.environment;
      if (!env.isGitRepo || !env.hasInitialCommit) issue('I3: mode D requires an initialized git repo with a commit', ['environment']);
      if (isDirtyBaseRepo(env)) issue('I3: mode D requires a clean base repo and no in-progress operation', ['environment']);
      if (!env.worktreeAvailable) issue('I3: mode D requires worktreeAvailable', ['environment']);
      if (env.baseCommit === null) issue('I3: mode D requires a common baseCommit', ['environment', 'baseCommit']);
      for (const u of implementUnits) {
        if (u.isolation !== 'worktree') issue(`I3: unit ${u.unitId} must use isolation 'worktree' in mode D`, ['units']);
      }
    }

    // I5
    if (d.concurrency.plannedPeak > d.concurrency.maxChildren) {
      issue(
        `I5: plannedPeak ${d.concurrency.plannedPeak} exceeds maxChildren ${d.concurrency.maxChildren}`,
        ['concurrency', 'plannedPeak'],
      );
    }

    // I9
    if (highRisk) {
      if (d.requiredReview !== 'independent') issue('I9: high/critical risk requires requiredReview independent', ['requiredReview']);
      if (!d.approvalGates.includes('G-RESULT')) issue('I9: high/critical risk requires gate G-RESULT', ['approvalGates']);
      if (d.riskLevel === 'critical' && !d.approvalGates.includes('G-PLAN')) {
        issue('I9: critical risk requires gate G-PLAN', ['approvalGates']);
      }
    }
  });
export type ExecutionModeDecision = z.infer<typeof ExecutionModeDecisionSchema>;

// ---------------------------------------------------------------------------
// AO-004 §7.1 — Task Packet（I4 / I7）
// ---------------------------------------------------------------------------

const HandoffSchema = z
  .object({
    decisions: z.array(z.string()),
    changedFiles: z.array(z.string()),
    testResults: z.array(
      z
        .object({ command: NonEmptyString, result: z.enum(['pass', 'fail', 'not-run']), evidence: z.string().optional() })
        .strict(),
    ),
    unresolved: z.array(z.string()),
    /** 子の自己申告（事後監査と照合する） */
    report: z
      .object({
        status: z.enum(['succeeded', 'failed', 'blocked', 'needs-input']),
        scopeDeviation: z.array(z.string()),
        delegationAttempted: z.boolean(),
      })
      .strict()
      .optional(),
  })
  .strict();
export type Handoff = z.infer<typeof HandoffSchema>;

/** I4: 子の権限は常に false（再委譲・デプロイ・push 禁止）。 */
const PacketPermissionsSchema = z
  .object({ delegate: z.literal(false), deploy: z.literal(false), push: z.literal(false) })
  .strict();

const PacketMetaSchema = z
  .object({
    mode: ExecutionModeSchema,
    unitId: NonEmptyString,
    role: UnitRoleSchema,
    modifier: SkillModifierSchema,
    /** 元資料へのパス・Issue 参照（全文を貼らない） */
    references: z.array(z.string()).optional(),
    maxRunMinutes: z.number().int().min(1).optional(),
  })
  .strict();

export const TaskPacketSchema = z
  .object({
    schemaVersion: z.literal(1),
    taskId: NonEmptyString,
    objective: NonEmptyString,
    specRef: z.string().optional(),
    specRevision: z.string().optional(),
    /** Git 未初期化など取得不能なら null（Mode D では不可） */
    baseCommit: z.string().min(1).nullable(),
    allowedPaths: z.array(NonEmptyString),
    readOnlyPaths: z.array(NonEmptyString),
    excludedPaths: z.array(NonEmptyString),
    constraints: z.array(z.string()),
    assumptions: z.array(z.string()).optional(),
    acceptanceCriteria: z.array(NonEmptyString).min(1, 'I7: acceptanceCriteria must have at least one entry'),
    requiredChecks: z.array(z.string()),
    dependencies: z.array(z.string()),
    permissions: PacketPermissionsSchema,
    handoff: HandoffSchema,
    meta: PacketMetaSchema.optional(),
  })
  .strict()
  .superRefine((packet, ctx) => {
    const readOnlyModifier = packet.meta?.modifier === 'plan' || packet.meta?.modifier === 'review';
    const writes = packet.meta === undefined || WRITE_UNIT_ROLES.includes(packet.meta.role);
    // I8: plan / review 修飾子は書込ロールおよび書込許可パスを禁止する
    if (readOnlyModifier && packet.meta !== undefined && WRITE_UNIT_ROLES.includes(packet.meta.role)) {
      ctx.addIssue({
        code: 'custom',
        path: ['meta', 'role'],
        message: `I8: modifier ${packet.meta.modifier} must not use write role ${packet.meta.role}`,
      });
    }
    if ((readOnlyModifier || !writes) && packet.allowedPaths.length > 0) {
      ctx.addIssue({
        code: 'custom',
        path: ['allowedPaths'],
        message: 'I8: read-only modifier or role must have empty allowedPaths',
      });
    }
    // I7: 書込ロール（またはロール不明）のパケットは allowedPaths が空であってはならない
    if (!readOnlyModifier && writes && packet.allowedPaths.length < 1) {
      ctx.addIssue({
        code: 'custom',
        path: ['allowedPaths'],
        message: 'I7: allowedPaths must be non-empty for write roles',
      });
    }
    // すべてのスコープパスはリポジトリ内の相対パスでなければならない（../escape・絶対パス・`\`+`..` 混在を拒否）
    for (const [field, paths] of [
      ['allowedPaths', packet.allowedPaths],
      ['readOnlyPaths', packet.readOnlyPaths],
      ['excludedPaths', packet.excludedPaths],
    ] as const) {
      for (let i = 0; i < paths.length; i += 1) {
        const p = paths[i];
        if (p !== undefined && normalizeRepoRelPath(p) === null) {
          ctx.addIssue({
            code: 'custom',
            path: [field, i],
            message: `${field} contains invalid or repo-escaping path`,
          });
        }
      }
    }
    // HIGH-5 / R4-MED-1 / R5-MED-1: 矛盾・禁止判定は大文字小文字不問＋NFC でフェイルクローズ
    for (let i = 0; i < packet.allowedPaths.length; i += 1) {
      const ap = packet.allowedPaths[i];
      if (ap === undefined || normalizeRepoRelPath(ap) === null) continue;
      if (packet.excludedPaths.some((ex) => isPathWithinInsensitive(ap, ex))) {
        ctx.addIssue({
          code: 'custom',
          path: ['allowedPaths', i],
          message: 'allowedPaths contradicts excludedPaths',
        });
      }
      if (packet.readOnlyPaths.some((ro) => isPathWithinInsensitive(ap, ro))) {
        ctx.addIssue({
          code: 'custom',
          path: ['allowedPaths', i],
          message: 'allowedPaths contradicts readOnlyPaths',
        });
      }
    }
    for (let i = 0; i < packet.readOnlyPaths.length; i += 1) {
      const ro = packet.readOnlyPaths[i];
      if (ro === undefined || normalizeRepoRelPath(ro) === null) continue;
      // R4-MED-2: allowedPaths と対称に、`readOnlyPaths` 自体が `excludedPaths` の内側にある矛盾を拒否（親ディレクトリ + 配下カーブアウトは許可）
      if (packet.excludedPaths.some((ex) => isPathWithinInsensitive(ro, ex))) {
        ctx.addIssue({
          code: 'custom',
          path: ['readOnlyPaths', i],
          message: 'readOnlyPaths contradicts excludedPaths',
        });
      }
    }
    if (packet.meta?.mode === 'D' && packet.baseCommit === null) {
      ctx.addIssue({ code: 'custom', path: ['baseCommit'], message: 'mode D requires baseCommit' });
    }
  });
export type TaskPacket = z.infer<typeof TaskPacketSchema>;

/** テンプレート用のプレースホルダー（例: `<task-id>` / `<A|B|C|D|E>`）。 */
const PlaceholderSchema = z.string().regex(/^<[^<>\r\n]+>$/, 'must be a <placeholder>');
const orPlaceholder = <T extends z.ZodTypeAny>(schema: T) => z.union([schema, PlaceholderSchema]);

/**
 * `config/task-packet.template.yaml` 用スキーマ。`<...>` プレースホルダーを許可するが、
 * `permissions` の false 固定・必須構造・acceptanceCriteria 1 件以上は本番スキーマと同じく強制する。
 */
export const TaskPacketTemplateSchema = z
  .object({
    schemaVersion: z.literal(1),
    taskId: orPlaceholder(NonEmptyString),
    objective: orPlaceholder(NonEmptyString),
    specRef: z.string().optional(),
    specRevision: z.string().optional(),
    baseCommit: orPlaceholder(NonEmptyString).nullable(),
    allowedPaths: z.array(NonEmptyString).min(1, 'I7: allowedPaths must be non-empty'),
    readOnlyPaths: z.array(NonEmptyString),
    excludedPaths: z.array(NonEmptyString),
    constraints: z.array(z.string()),
    assumptions: z.array(z.string()).optional(),
    acceptanceCriteria: z.array(NonEmptyString).min(1, 'I7: acceptanceCriteria must have at least one entry'),
    requiredChecks: z.array(z.string()),
    dependencies: z.array(z.string()),
    permissions: PacketPermissionsSchema,
    handoff: HandoffSchema,
    meta: z
      .object({
        mode: orPlaceholder(ExecutionModeSchema),
        unitId: NonEmptyString,
        role: orPlaceholder(UnitRoleSchema),
        modifier: orPlaceholder(SkillModifierSchema),
        references: z.array(z.string()).optional(),
        maxRunMinutes: z.number().int().min(1).optional(),
      })
      .strict(),
  })
  .strict();
export type TaskPacketTemplate = z.infer<typeof TaskPacketTemplateSchema>;

// ---------------------------------------------------------------------------
// AO-005 §2.2 / §4.1 / §6.6 / §7.2 — ルーティング・使用枠
// ---------------------------------------------------------------------------

export const BillingClassSchema = z.enum(['subscription-verified', 'paid-api', 'unknown']);
export type BillingClass = z.infer<typeof BillingClassSchema>;

/**
 * 課金判定の共通契約（AO-005 §5.2 / M1）。アダプター・QuotaReservationManager・Router の三者が共通利用する。
 * `evidence` は固定語彙ラベル（秘密値・個人識別子・実パスを含まない）。
 */
export const BillingEvidenceSchema = z
  .object({
    class: BillingClassSchema,
    verifiedAt: IsoTimestamp.nullable(),
    evidence: z.array(NonEmptyString),
    budgetCapConfigured: z.boolean().optional(),
  })
  .strict()
  .superRefine((v, ctx) => {
    // R2-1 / AO-005 §5.2: unknown 以外（subscription-verified / paid-api）は 1 件以上の根拠ラベルを必須にする
    if (v.class !== 'unknown' && v.evidence.length === 0) {
      ctx.addIssue({ code: 'custom', path: ['evidence'], message: 'verified billing class requires non-empty evidence' });
    }
  });
export type BillingEvidence = z.infer<typeof BillingEvidenceSchema>;

export const InvocationKindSchema = z.enum(['interactive', 'unattended']);
export type InvocationKind = z.infer<typeof InvocationKindSchema>;

export const RouteKeySchema = z
  .object({
    providerInstanceId: NonEmptyString,
    modelId: NonEmptyString,
    reasoningEffort: ReasoningEffortSchema,
  })
  .strict();
export type RouteKey = z.infer<typeof RouteKeySchema>;

/** 残量 % は null（不明）または有限の 0–100。範囲外・NaN・Infinity は拒否する（U-4）。 */
export const QuotaWindowSchema = z
  .object({
    poolId: NonEmptyString,
    windowId: NonEmptyString,
    kind: z.enum(['session', 'weekly', 'monthly', 'other']),
    scope: z.enum(['account', 'model']),
    remainingPercent: z
      .number()
      .nullable()
      .refine((v) => v === null || (Number.isFinite(v) && v >= 0 && v <= 100), {
        message: 'remainingPercent must be null or a finite number within 0..100',
      }),
    resetsAt: IsoTimestamp.nullable(),
    durationMinutes: z.number().finite().positive().optional(),
    observedAt: IsoTimestamp,
    source: NonEmptyString,
    confidence: z.enum(['verified', 'estimated', 'unknown']),
    appliesToModels: z.array(NonEmptyString).optional(),
    required: z.boolean(),
    planEpoch: z.number().int().min(0),
  })
  .strict();
export type QuotaWindow = z.infer<typeof QuotaWindowSchema>;

/** `PoolSnapshotSchema` から相互制約（superRefine）を除いた形。窓だけ緩める見出し検証のために `extend` する側で使う。 */
export const PoolSnapshotBaseSchema = z
  .object({
    snapshotId: NonEmptyString,
    poolId: NonEmptyString,
    planEpoch: z.number().int().min(0),
    observedPlanIdentity: z.string().nullable(),
    observedAt: IsoTimestamp,
    source: NonEmptyString,
    completeness: z.enum(['full', 'partial']),
    schemaStatus: z.enum(['ok', 'invalid']),
    windows: z.array(QuotaWindowSchema),
    errors: z.array(z.string()),
  })
  .strict();

export const PoolSnapshotSchema = PoolSnapshotBaseSchema.superRefine((snap, ctx) => {
  if (snap.schemaStatus === 'invalid' && snap.windows.length > 0) {
    ctx.addIssue({ code: 'custom', path: ['windows'], message: 'invalid snapshots must have no windows' });
  }
});
export type PoolSnapshot = z.infer<typeof PoolSnapshotSchema>;

/** AO-005 §7.2: 全値が有限で 0 <= lower <= expected <= upper <= 100。 */
export const WindowEstimateSchema = z
  .object({
    poolId: NonEmptyString,
    windowId: NonEmptyString,
    appliesToModels: z.array(NonEmptyString).optional(),
    lowerPercent: Percent,
    expectedPercent: Percent,
    upperPercent: Percent,
  })
  .strict()
  .refine((w) => w.lowerPercent <= w.expectedPercent && w.expectedPercent <= w.upperPercent, {
    message: 'require lowerPercent <= expectedPercent <= upperPercent',
  });
export type WindowEstimate = z.infer<typeof WindowEstimateSchema>;

export const ConsumptionEstimateSchema = z
  .object({
    routeId: NonEmptyString,
    perWindow: z.array(WindowEstimateSchema),
    basis: z.enum(['history', 'prior', 'manual']),
    sampleSize: z.number().int().min(0),
  })
  .strict();
export type ConsumptionEstimate = z.infer<typeof ConsumptionEstimateSchema>;

/**
 * 決定ログ（AO-005 §6.6）。「希望（requested）」「選定（selected）」「実際の実行先（executed）」
 * 「課金経路（billingPath）」を区別して持つ。
 */
export const DecisionRecordSchema = z
  .object({
    decisionId: NonEmptyString,
    runId: NonEmptyString,
    taskId: NonEmptyString,
    attemptId: z.string().nullable(),
    decidedAt: IsoTimestamp,
    policyVersion: z.number().int().min(1),
    catalogVersion: z.string(),
    weightPreset: NonEmptyString,
    snapshotIds: z.array(z.string()),
    planEpochs: safeRecord(z.string(), z.number().int().min(0)),
    requested: z.object({ routeId: z.string().nullable(), source: z.enum(['user', 'router']) }).strict(),
    selected: z
      .object({ planId: NonEmptyString, routeIds: z.array(NonEmptyString), score: z.number().finite() })
      .strict()
      .nullable(),
    executed: z.union([
      z.object({ routeId: NonEmptyString, observedVia: NonEmptyString }).strict(),
      z.literal('unobserved'),
      z.literal('pending'),
    ]),
    billingPath: z
      .object({
        class: BillingClassSchema,
        verification: z.enum(['verified', 'unverified']),
        evidence: z.array(z.string()),
      })
      .strict(),
    candidates: z.array(
      z
        .object({
          planId: NonEmptyString,
          score: z.number().finite().nullable(),
          components: safeRecord(z.string(), z.number().finite()).optional(),
        })
        .strict(),
    ),
    exclusions: z.array(
      z
        .object({
          routeId: NonEmptyString,
          filter: z.enum(['HF-1', 'HF-2', 'HF-3', 'HF-4', 'HF-5', 'HF-6', 'HF-7']),
          reason: z.string(),
        })
        .strict(),
    ),
    outcome: z.enum(['selected', 'paused', 'needs-approval']),
    summary: z.string(),
  })
  .strict()
  .superRefine((d, ctx) => {
    // 課金区分が確認できていない経路を verified と記録しない
    if (d.billingPath.verification === 'verified' && d.billingPath.class === 'unknown') {
      ctx.addIssue({
        code: 'custom',
        path: ['billingPath'],
        message: "billingPath class 'unknown' cannot be 'verified'",
      });
    }
  });
export type DecisionRecord = z.infer<typeof DecisionRecordSchema>;

// ---------------------------------------------------------------------------
// 設定スキーマ — policies.yaml（AO-004 §7.5 / AO-005 §12）
// ---------------------------------------------------------------------------

const WeightSetSchema = z
  .object({
    suitability: FiniteNonNegative,
    quotaOpportunity: FiniteNonNegative,
    consumptionEfficiency: FiniteNonNegative,
    latencyScore: FiniteNonNegative,
    contextContinuity: FiniteNonNegative,
  })
  .strict();

/** 重みの合計が 1.0（許容 1e-6）であること。 */
export function weightsSumToOne(w: z.infer<typeof WeightSetSchema>): boolean {
  const sum = w.suitability + w.quotaOpportunity + w.consumptionEfficiency + w.latencyScore + w.contextContinuity;
  return Math.abs(sum - 1) <= 1e-6;
}

/** 相対コスト係数 1 件。正の有限値のみ（0・負値・NaN・Infinity は拒否）。 */
const CostMultiplierValue = z.number().finite().positive();

/** `routing.costMultipliers` の tier キー（0〜4）。昇順に評価するため定義順を固定する。 */
export const COST_MULTIPLIER_TIER_KEYS = ['0', '1', '2', '3', '4'] as const;
/** `routing.costMultipliers` の抽象推論強度キー。昇順に評価するため定義順を固定する。 */
export const COST_MULTIPLIER_EFFORT_KEYS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;

/**
 * 相対コスト係数（AO-005 §6.2）。tier（0〜4）と抽象推論強度ごとの係数で、モデル ID・契約名は使わない。
 * 未設定の表・キーは 1.0 として扱う（後方互換）。
 */
export const CostMultipliersSchema = z
  .object({
    tier: z
      .object({
        '0': CostMultiplierValue.optional(),
        '1': CostMultiplierValue.optional(),
        '2': CostMultiplierValue.optional(),
        '3': CostMultiplierValue.optional(),
        '4': CostMultiplierValue.optional(),
      })
      .strict()
      .optional(),
    effort: z
      .object({
        low: CostMultiplierValue.optional(),
        medium: CostMultiplierValue.optional(),
        high: CostMultiplierValue.optional(),
        xhigh: CostMultiplierValue.optional(),
        max: CostMultiplierValue.optional(),
      })
      .strict()
      .optional(),
  })
  .strict();
export type CostMultipliers = z.infer<typeof CostMultipliersSchema>;

/** `modePolicy.minEffortByComplexity` のキー（complexity 1〜5）。昇順に評価するため定義順を固定する。 */
export const MIN_EFFORT_COMPLEXITY_KEYS = ['1', '2', '3', '4', '5'] as const;

/**
 * complexity（1〜5）ごとの最低抽象推論強度（AO-004 §3 / AO-005 §5 HF-5）。モデル ID・契約名は使わない。
 * 表全体の省略は「下限なし」。キーの省略はその complexity に下限なし（最も低い扱い）で、
 * 高い complexity ほど下限が低くならない（単調非減少）ことを実効値で検証する。
 */
export const MinEffortByComplexitySchema = z
  .object({
    '1': ReasoningEffortSchema.optional(),
    '2': ReasoningEffortSchema.optional(),
    '3': ReasoningEffortSchema.optional(),
    '4': ReasoningEffortSchema.optional(),
    '5': ReasoningEffortSchema.optional(),
  })
  .strict();
export type MinEffortByComplexity = z.infer<typeof MinEffortByComplexitySchema>;

/** `policies.yaml` の現行 `policyVersion`（移行ツールの基準。AO-014）。 */
export const CURRENT_POLICY_VERSION = 1;

/**
 * 構造のみ（相互制約なし）の policies スキーマ。階層上書き用スキーマ（loader.ts の `deepPartial`）を作るために分離している。
 * 相互制約は `PolicyConfigSchema` の superRefine で検証する。
 */
export const PolicyConfigBaseSchema = z
  .object({
    policyVersion: z.number().int().min(1),
    strategy: z.literal('utilization-aware'),
    allowPaidApi: z.boolean(),
    maxChildConcurrency: z.number().int().min(1).max(3),
    maxAttemptsPerTask: z.number().int().min(1),
    maxModelSwitches: z.number().int().min(0),
    maxSameFailureRetries: z.number().int().min(0),
    maxRunMinutes: z.number().int().min(1),
    /** 完遂ポリシー（AO-025）。省略時は `run-to-completion`（階層上書きでは下位層の値を保つため、ここでは任意項目）。 */
    completionPolicy: CompletionPolicySchema.optional(),
    allowNestedDelegation: z.literal(false),
    quota: z
      .object({
        maxAgeSeconds: z.number().int().min(1),
        minRefetchIntervalSeconds: z.number().int().min(0),
        refetchFailureBackoffSeconds: z.array(z.number().int().min(1)).min(1),
        reflectionLagSeconds: z.number().int().min(0),
        safetyBufferPercent: z.number().finite().min(10).max(100),
        pressureBands: z
          .object({
            normal: z.number().finite().max(100),
            conserve: z.number().finite(),
            preserve: z.number().finite().min(10),
          })
          .strict(),
        unknownAction: z.enum(['pause_or_manual', 'pause']),
      })
      .strict(),
    modePolicy: z
      .object({
        version: z.number().int().min(1),
        specialistMinComplexity: z.number().int().min(1).max(5),
        delegationMinLoad: z.number().int().min(1).max(5),
        delegationMinGap: z.number().int().min(1).max(4),
        maxChildConcurrency: z.number().int().min(1).max(3),
        maxAnalysisSubagents: z.number().int().min(0).max(1),
        maxDelegationDepth: z.literal(1),
        minConsumptionSaving: z.number().finite().min(0).max(1),
        minWallClockSavingForParallel: z.number().finite().min(0).max(1),
        modeSwitchCooldownTurns: z.number().int().min(0),
        maxRunMinutes: z.number().int().min(1),
        economy: z.object({ minConsumptionSaving: z.number().finite().min(0).max(1) }).strict(),
        quality: z.object({ specialistMinComplexity: z.number().int().min(1).max(5) }).strict(),
        minEffortByComplexity: MinEffortByComplexitySchema.optional(),
      })
      .strict(),
    routing: z
      .object({
        weightPreset: NonEmptyString,
        weightPresets: safeRecord(z.string(), WeightSetSchema),
        directPreferenceMargin: z.number().finite().min(0),
        preferenceBonus: z.number().finite().min(0),
        tieEpsilon: z.number().finite().min(0),
        switching: z
          .object({ minImprovementMargin: z.number().finite().min(0), cooldownSeconds: z.number().int().min(0) })
          .strict(),
        autoEffortLevels: z.array(ReasoningEffortSchema).min(1),
        costMultipliers: CostMultipliersSchema.optional(),
      })
      .strict(),
    review: z
      .object({
        independentFor: z.array(RiskLevelSchema),
        /** 変更単位のレビュー回数の上限（AO-031）。省略時は既定 2。 */
        maxRounds: z.number().int().min(1).max(5).optional(),
      })
      .strict(),
    permissions: z
      .object({ allowPush: z.boolean(), allowDeploy: z.boolean(), allowDestructive: z.boolean() })
      .strict(),
  })
  .strict();

export const PolicyConfigSchema = PolicyConfigBaseSchema.superRefine((p, ctx) => {
  const issue = (message: string, path: (string | number)[]): void => {
    ctx.addIssue({ code: 'custom', path, message });
  };
  const bands = p.quota.pressureBands;
  if (!(bands.normal > bands.conserve && bands.conserve > bands.preserve && bands.preserve >= 10)) {
    issue('pressureBands must satisfy normal > conserve > preserve >= 10', ['quota', 'pressureBands']);
  }
  for (const [name, weights] of Object.entries(p.routing.weightPresets)) {
    if (!weightsSumToOne(weights)) issue(`weightPresets.${name} must sum to 1.0 (±1e-6)`, ['routing', 'weightPresets', name]);
  }
  if (!(p.routing.weightPreset in p.routing.weightPresets)) {
    issue(`weightPreset '${p.routing.weightPreset}' is not defined in weightPresets`, ['routing', 'weightPreset']);
  }
  // 相対コスト係数は高い tier・高い推論強度ほど小さくならない（逆転すると高コスト経路が有利になる）
  // 検証は実効値（未設定キーは cost.ts と同じく 1.0）で行う。設定済みのキーだけを比べると `effort: { low: 2 }` が
  // 通り、実効値 [2, 1, 1, 1, 1] の逆転を許してしまう。
  const monotonic = <K extends string>(table: Partial<Record<K, number>> | undefined, keys: readonly K[], name: string): void => {
    if (table === undefined) return;
    let prev: number | undefined;
    for (const key of keys) {
      const value = table[key] ?? 1;
      if (prev !== undefined && value < prev) {
        issue(`costMultipliers.${name} must be non-decreasing in ascending order (unset keys count as 1.0)`, ['routing', 'costMultipliers', name, key]);
      }
      prev = value;
    }
  };
  monotonic(p.routing.costMultipliers?.tier, COST_MULTIPLIER_TIER_KEYS, 'tier');
  monotonic(p.routing.costMultipliers?.effort, COST_MULTIPLIER_EFFORT_KEYS, 'effort');
  // complexity が高いほど最低推論強度が下がってはならない（未設定の complexity は下限なし = 最低）
  const minEffort = p.modePolicy.minEffortByComplexity;
  if (minEffort !== undefined) {
    let prev = -1;
    for (const key of MIN_EFFORT_COMPLEXITY_KEYS) {
      const level = minEffort[key];
      const rank = level === undefined ? -1 : REASONING_EFFORT_ORDER.indexOf(level);
      if (rank < prev) {
        issue('minEffortByComplexity must be non-decreasing in complexity (unset keys mean no floor)', ['modePolicy', 'minEffortByComplexity', key]);
      }
      prev = rank;
    }
  }
  // economy は閾値を引き上げる方向のみ、quality は Mode B 下限を下げる方向のみ許す
  if (p.modePolicy.economy.minConsumptionSaving < p.modePolicy.minConsumptionSaving) {
    issue('economy.minConsumptionSaving must be >= minConsumptionSaving', ['modePolicy', 'economy', 'minConsumptionSaving']);
  }
  if (p.modePolicy.quality.specialistMinComplexity > p.modePolicy.specialistMinComplexity) {
    issue('quality.specialistMinComplexity must be <= specialistMinComplexity', ['modePolicy', 'quality', 'specialistMinComplexity']);
  }
}).transform((p) => ({ ...p, completionPolicy: p.completionPolicy ?? DEFAULT_COMPLETION_POLICY }));
export type PolicyConfig = z.infer<typeof PolicyConfigSchema>;

// ---------------------------------------------------------------------------
// 設定スキーマ — models.example.yaml（AO-005 §3 / §12）
// ---------------------------------------------------------------------------

/**
 * タスク種別ごとの適性の事前値（0–100）。キーは `TaskKind` に限定する。未知のキー（例: 存在しない種別名）は
 * 適性が全経路で既定の 50 になる設定ミスを招くため、`check:config` / `doctor` / 設定読込のすべてで拒否する。
 * エラーにはキー名のみ含め、値は含めない。
 */
export const SuitabilityPriorsSchema = safeRecord(z.string(), Percent).superRefine((priors, ctx) => {
  for (const key of Object.keys(priors)) {
    if (!TaskKindSchema.safeParse(key).success) {
      ctx.addIssue({
        code: 'custom',
        path: [key],
        message: `suitabilityPriors key must be a TaskKind (${TaskKindSchema.options.join(' | ')})`,
      });
    }
  }
});

const EstimateTriple = z
  .tuple([Percent, Percent, Percent])
  .refine(([lower, expected, upper]) => lower <= expected && expected <= upper, {
    message: 'require [lower, expected, upper] with lower <= expected <= upper',
  });

/**
 * `models.yaml` の現行スキーマ版。省略可（省略時は現行版として扱う）で、`mochiya config migrate` が明示的に書き足す。
 * 値を上げるのは互換を壊す変更のときだけで、そのときは `src/core/config/migrate.ts` に移行規則を追加する（AO-014）。
 */
export const MODELS_SCHEMA_VERSION = 1;

export const ModelsConfigSchema = z
  .object({
    /** 設定スキーマ版（任意。AO-014）。未知の版は移行ツールが拒否する。 */
    schemaVersion: z.literal(MODELS_SCHEMA_VERSION).optional(),
    pools: z
      .array(
        z
          .object({
            id: NonEmptyString,
            example: z.boolean().optional(),
            requiredWindowIds: z.array(NonEmptyString).min(1),
          })
          .strict(),
      )
      .min(1),
    bindings: z.array(
      z
        .object({
          match: z
            .object({
              providerInstanceId: NonEmptyString,
              quotaGroup: NonEmptyString.optional(),
              /**
               * この binding のプールに結び付けるモデル ID（任意。AO-024）。同じプロバイダーに複数の `quotaGroup` があるとき、
               * ルートのモデル ID を含む binding のプールを使う。省略した設定は従来どおり（曖昧なら `pool-unbound`）。
               */
              modelIds: z.array(NonEmptyString).min(1).optional(),
            })
            .strict(),
          accountPoolId: NonEmptyString,
          /**
           * 課金区分の利用者申告（任意。AO-024）。`subscription-no-overflow` は「このアカウントは上限超過時に AI credits /
           * Pay As You Go を消費しない設定である」という、利用者本人が確認した申告。Antigravity は Google OAuth でも
           * 従量課金・AI credits の消費と両立し得るため、`subscription-verified` にはこの申告が必須。既定では何も申告しない
           * （エージェントやテンプレートが代わりに書かない）。`quotaGroup` を持つ binding（Antigravity）でだけ指定できる。
           */
          billingAttestation: z.literal('subscription-no-overflow').optional(),
        })
        .strict(),
    ),
    scopeAliases: z.array(
      z
        .object({
          providerInstanceId: NonEmptyString,
          scopeDisplayName: NonEmptyString,
          modelIds: z.array(NonEmptyString).min(1),
        })
        .strict(),
    ),
    routes: z
      .object({
        defaults: z.object({ allowedInvocations: z.array(InvocationKindSchema).min(1) }).strict(),
      })
      .strict(),
    profiles: z.array(
      z
        .object({
          providerInstanceId: NonEmptyString,
          modelId: NonEmptyString,
          modelFamilyKey: NonEmptyString.optional(),
          tier: z.union([z.literal(0), z.literal(1), z.literal(2), z.literal(3), z.literal(4)]),
          capabilities: z.array(NonEmptyString),
          suitabilityPriors: SuitabilityPriorsSchema,
        })
        .strict(),
    ),
    estimatePriors: z
      .object({
        byImplementationLoad: safeRecord(
          z.string().regex(/^[1-5]$/, 'implementationLoad key must be 1..5'),
          z.object({ session: EstimateTriple, weekly: EstimateTriple }).strict(),
        ),
      })
      .strict(),
    preferences: z.object({ prefer: z.array(NonEmptyString) }).strict(),
  })
  .strict()
  .superRefine((m, ctx) => {
    const poolIds = new Set(m.pools.map((p) => p.id));
    if (poolIds.size !== m.pools.length) {
      ctx.addIssue({ code: 'custom', path: ['pools'], message: 'pool ids must be unique' });
    }
    m.bindings.forEach((b, i) => {
      if (!poolIds.has(b.accountPoolId)) {
        ctx.addIssue({
          code: 'custom',
          path: ['bindings', i, 'accountPoolId'],
          message: `unknown accountPoolId '${b.accountPoolId}'`,
        });
      }
    });
    m.bindings.forEach((b, i) => {
      if (b.billingAttestation !== undefined && b.match.quotaGroup === undefined) {
        ctx.addIssue({
          code: 'custom',
          path: ['bindings', i, 'billingAttestation'],
          message: 'billingAttestation is only supported on bindings with match.quotaGroup (Antigravity)',
        });
      }
    });
    // 同じプロバイダーインスタンスで quotaGroup が異なる binding は、別々の accountPoolId でなければならない。
    // 同じプールを共有すると、一方のグループだけが使用量・課金根拠を報告しても、もう一方のモデルがその残量で選択できてしまう。
    // 逆方向（同じ quotaGroup が別々のプールへ）も同様に、使用量の取得対象とモデルの結び付き先がずれるため拒否する。
    const groupPools = new Map<string, { quotaGroup: string; index: number }>();
    const groupToPool = new Map<string, string>();
    m.bindings.forEach((b, i) => {
      const quotaGroup = b.match.quotaGroup;
      if (quotaGroup === undefined) return;
      const groupKey = `${b.match.providerInstanceId}\u0000${quotaGroup}`;
      const boundPool = groupToPool.get(groupKey);
      if (boundPool === undefined) {
        groupToPool.set(groupKey, b.accountPoolId);
      } else if (boundPool !== b.accountPoolId) {
        ctx.addIssue({
          code: 'custom',
          path: ['bindings', i, 'accountPoolId'],
          message: `quotaGroup '${quotaGroup}' of provider '${b.match.providerInstanceId}' is bound to more than one accountPoolId`,
        });
      }
      const key = `${b.match.providerInstanceId}\u0000${b.accountPoolId}`;
      const first = groupPools.get(key);
      if (first === undefined) {
        groupPools.set(key, { quotaGroup, index: i });
      } else if (first.quotaGroup !== quotaGroup) {
        ctx.addIssue({
          code: 'custom',
          path: ['bindings', i, 'accountPoolId'],
          message: `accountPoolId '${b.accountPoolId}' is shared by different quotaGroups of provider '${b.match.providerInstanceId}'; each quotaGroup needs its own accountPoolId`,
        });
      }
    });
    // 同じプロバイダー・同じプールで、quotaGroup を持つ binding と持たない binding を混在させない（R2-1）。
    // グループの無い binding は課金申告の集約・グループ単位の使用量取得の対象外なので、混在すると、グループ側の報告と申告だけで
    // グループの無い binding のモデルにも確認済みの課金と残量が適用されてしまう。
    const poolGrouping = new Map<string, boolean>();
    m.bindings.forEach((b, i) => {
      const key = `${b.match.providerInstanceId}\u0000${b.accountPoolId}`;
      const grouped = b.match.quotaGroup !== undefined;
      const seen = poolGrouping.get(key);
      if (seen === undefined) {
        poolGrouping.set(key, grouped);
      } else if (seen !== grouped) {
        ctx.addIssue({
          code: 'custom',
          path: ['bindings', i, 'accountPoolId'],
          message: `accountPoolId '${b.accountPoolId}' of provider '${b.match.providerInstanceId}' mixes bindings with and without match.quotaGroup`,
        });
      }
    });
    // 同じプロバイダーのモデル ID が複数の binding に載ると、ルートのプールが一意に決まらない（設定ミス）
    const boundModels = new Map<string, number>();
    m.bindings.forEach((b, i) => {
      for (const modelId of new Set(b.match.modelIds ?? [])) {
        const key = `${b.match.providerInstanceId}\u0000${modelId}`;
        if (boundModels.has(key)) {
          ctx.addIssue({
            code: 'custom',
            path: ['bindings', i, 'match', 'modelIds'],
            message: `modelId '${modelId}' is listed in more than one binding of provider '${b.match.providerInstanceId}'`,
          });
        } else {
          boundModels.set(key, i);
        }
      }
    });
    const seen = new Set<string>();
    m.profiles.forEach((p, i) => {
      const key = `${p.providerInstanceId}\u0000${p.modelId}`;
      if (seen.has(key)) {
        ctx.addIssue({
          code: 'custom',
          path: ['profiles', i],
          message: 'profiles must be unique per (providerInstanceId, modelId)',
        });
      }
      seen.add(key);
    });
  });
export type ModelsConfig = z.infer<typeof ModelsConfigSchema>;

// ---------------------------------------------------------------------------
// 状態機械・復旧の型（Wave 2 の永続化・Controller がこれに対して実装する）
// ---------------------------------------------------------------------------

export const RunStatusSchema = z.enum([
  'RECEIVED',
  'ANALYZED',
  'PLANNED',
  'RESERVED',
  'RUNNING',
  'VERIFYING',
  'SUCCEEDED',
  'REPLAN',
  'PAUSED',
  'CANCELLED',
  'FAILED',
]);
export type RunStatus = z.infer<typeof RunStatusSchema>;

/** 予約の状態（AO-005 §7.1）。`settled` と `released` は終端で、再オープンしない。 */
export const ReservationStatusSchema = z.enum(['held', 'claimed', 'active', 'unknown_outcome', 'settled', 'released']);
export type ReservationStatus = z.infer<typeof ReservationStatusSchema>;

export const DispatchIntentStatusSchema = z.enum([
  'INTENT_RECORDED',
  'DISPATCHED',
  'UNKNOWN_OUTCOME',
  'RECONCILED_COMPLETED',
  'RECONCILED_FAILED',
  'CANCELLED',
]);
export type DispatchIntentStatus = z.infer<typeof DispatchIntentStatusSchema>;

export const FailureKindSchema = z.enum([
  'quota_rate_limit',
  'transient_infra',
  'code_test_failure',
  'design_quality_failure',
  'permission_or_input_required',
  'cancelled',
  'unknown',
]);
export type FailureKind = z.infer<typeof FailureKindSchema>;

export const TaskStatusSchema = z.enum(['PENDING', 'RUNNING', 'SUCCEEDED', 'FAILED', 'CANCELLED', 'PAUSED']);
export type TaskStatus = z.infer<typeof TaskStatusSchema>;

export const AttemptStatusSchema = z.enum(['PLANNED', 'RUNNING', 'SUCCEEDED', 'FAILED', 'CANCELLED', 'UNKNOWN_OUTCOME']);
export type AttemptStatus = z.infer<typeof AttemptStatusSchema>;

/** 呼び出し元入力の識別子は不可逆ハッシュ（`idk_<32 hex>`）としてのみ永続化する。 */
export const IdempotencyKeyHashSchema = z.string().regex(/^idk_[0-9a-f]{32}$/, 'must be idk_<32 hex>');

export const RunRecordSchema = z
  .object({
    runId: NonEmptyString,
    status: RunStatusSchema,
    modifier: SkillModifierSchema,
    mode: ExecutionModeSchema.nullable(),
    policyVersion: z.number().int().min(1),
    catalogVersion: z.string().nullable(),
    replanCount: z.number().int().min(0),
    summary: z.string().nullable(),
    createdAt: IsoTimestamp,
    updatedAt: IsoTimestamp,
  })
  .strict();
export type RunRecord = z.infer<typeof RunRecordSchema>;

export const TaskRecordSchema = z
  .object({
    taskId: NonEmptyString,
    runId: NonEmptyString,
    unitId: z.string().nullable(),
    objective: z.string(),
    status: TaskStatusSchema,
    createdAt: IsoTimestamp,
    updatedAt: IsoTimestamp,
  })
  .strict();
export type TaskRecord = z.infer<typeof TaskRecordSchema>;

export const AttemptRecordSchema = z
  .object({
    attemptId: NonEmptyString,
    runId: NonEmptyString,
    taskId: NonEmptyString,
    ordinal: z.number().int().min(1),
    routeId: z.string().nullable(),
    status: AttemptStatusSchema,
    reservationStatus: ReservationStatusSchema.nullable(),
    failureKind: FailureKindSchema.nullable(),
    /** 実行基盤側の内部リトライ回数。`maxAttemptsPerTask` の累積に含める（省略時 0）。 */
    internalRetryCount: z.number().int().min(0).optional(),
    startedAt: IsoTimestamp.nullable(),
    endedAt: IsoTimestamp.nullable(),
  })
  .strict();
export type AttemptRecord = z.infer<typeof AttemptRecordSchema>;

export const DispatchIntentRecordSchema = z
  .object({
    intentId: NonEmptyString,
    /** 呼び出し元の生の冪等キーではなく、不可逆ハッシュのみを保存する。 */
    idempotencyKeyHash: IdempotencyKeyHashSchema,
    runId: NonEmptyString,
    taskId: NonEmptyString,
    attemptId: NonEmptyString,
    routeId: NonEmptyString,
    status: DispatchIntentStatusSchema,
    externalRunId: z.string().nullable(),
    createdAt: IsoTimestamp,
    updatedAt: IsoTimestamp,
  })
  .strict();
export type DispatchIntentRecord = z.infer<typeof DispatchIntentRecordSchema>;

export const CheckpointRecordSchema = z
  .object({
    checkpointId: NonEmptyString,
    runId: NonEmptyString,
    taskId: z.string().nullable(),
    reason: NonEmptyString,
    fromMode: ExecutionModeSchema.nullable(),
    toMode: ExecutionModeSchema.nullable(),
    summary: z.string(),
    createdAt: IsoTimestamp,
  })
  .strict();
export type CheckpointRecord = z.infer<typeof CheckpointRecordSchema>;

export const ApprovalRecordSchema = z
  .object({
    approvalId: NonEmptyString,
    runId: NonEmptyString,
    gate: ApprovalGateIdSchema,
    status: z.enum(['pending', 'approved', 'rejected']),
    requestedAt: IsoTimestamp,
    decidedAt: IsoTimestamp.nullable(),
    note: z.string().nullable(),
  })
  .strict();
export type ApprovalRecord = z.infer<typeof ApprovalRecordSchema>;

// ---------------------------------------------------------------------------
// AO-005 §2.2 / §3.1 / §6.1 / §7 / §9 — Quota Manager・Router の永続化・入力契約（AO-008）
// ---------------------------------------------------------------------------

/** モデルプロファイル（AO-005 §2.2）。同名モデルでも経路（providerInstanceId）ごとに別プロファイル。 */
export const ModelProfileSchema = z
  .object({
    tier: z.union([z.literal(0), z.literal(1), z.literal(2), z.literal(3), z.literal(4)]),
    capabilities: z.array(NonEmptyString),
    suitabilityPriors: SuitabilityPriorsSchema,
    providerInstanceId: NonEmptyString,
  })
  .strict();
export type ModelProfile = z.infer<typeof ModelProfileSchema>;

/** 使用量プールのバインディング（契約共有枠 + モデル固有枠）。未バインドは `accountPoolId: null`。 */
export const UsagePoolBindingSchema = z
  .object({ accountPoolId: NonEmptyString.nullable(), modelScopedPoolIds: z.array(NonEmptyString) })
  .strict();
export type UsagePoolBinding = z.infer<typeof UsagePoolBindingSchema>;

/** 候補ルート（AO-005 §2.2）。`routeId` は `<providerInstanceId>::<modelId>::<reasoningEffort>`。 */
export const RouteCandidateSchema = RouteKeySchema.extend({
  routeId: NonEmptyString,
  providerOptions: safeRecord(z.string(), z.union([z.string(), z.boolean()])),
  usagePool: UsagePoolBindingSchema,
  billing: BillingEvidenceSchema,
  allowedInvocations: z.array(InvocationKindSchema),
  profile: ModelProfileSchema.nullable(),
  modelFamilyKey: NonEmptyString.optional(),
  catalogVersion: z.string(),
}).strict();
export type RouteCandidate = z.infer<typeof RouteCandidateSchema>;

export const StepRoleSchema = z.enum([
  'parent-analysis',
  'implement',
  'design',
  'review',
  'integrate',
  'switch-overhead',
  'retry-reserve',
]);
export type StepRole = z.infer<typeof StepRoleSchema>;

export const PlanStepSchema = z
  .object({
    stepId: NonEmptyString,
    role: StepRoleSchema,
    routeId: NonEmptyString,
    estimate: ConsumptionEstimateSchema,
    expectedMinutes: FiniteNonNegative,
    dependsOn: z.array(NonEmptyString),
  })
  .strict();
export type PlanStep = z.infer<typeof PlanStepSchema>;

/** 実行計画候補（AO-005 §6.1）。ルーターの比較単位。 */
export const ExecutionPlanCandidateSchema = z
  .object({
    planId: NonEmptyString,
    mode: ExecutionModeSchema,
    steps: z.array(PlanStepSchema).min(1),
    maxConcurrentChildren: z.number().int().min(0).max(3),
    /** 文脈継続性（既存スレッド継続 = 100 / パケット引継ぎ = 50 / 全文脈再説明 = 0）。省略時は Mode A = 100、他 = 50。 */
    contextContinuity: Percent.optional(),
  })
  .strict();
export type ExecutionPlanCandidate = z.infer<typeof ExecutionPlanCandidateSchema>;

export const PoolLifecycleSchema = z.enum(['active', 'plan-change-pending', 'disabled']);
export type PoolLifecycle = z.infer<typeof PoolLifecycleSchema>;

/** 一度でも観測されたモデル固有窓（以後そのモデルについて必須: AO-005 §4.3 (c)）。 */
export const StickyScopedWindowSchema = z
  .object({ poolId: NonEmptyString, windowId: NonEmptyString, appliesToModels: z.array(NonEmptyString).optional() })
  .strict();
export type StickyScopedWindow = z.infer<typeof StickyScopedWindowSchema>;

/** 使用量プールの永続状態（AO-005 §3.1 の UsagePool + 判定用の付帯情報）。 */
export const UsagePoolStateSchema = z
  .object({
    poolId: NonEmptyString,
    layer: z.enum(['account', 'model-scoped']),
    parentAccountPoolId: NonEmptyString.nullable(),
    lifecycle: PoolLifecycleSchema,
    providerBlocked: z.boolean(),
    blockedUntil: IsoTimestamp.nullable(),
    /** ブロックを記録した時刻。解除はこれより後に取得された有効な観測に限る（H3）。 */
    blockedAt: IsoTimestamp.nullable(),
    planEpoch: z.number().int().min(0),
    /** 観測されたプラン識別子（個人識別子は含めない）。 */
    observedPlanIdentity: z.string().nullable(),
    requiredWindowIds: z.array(NonEmptyString),
    stickyScopedWindows: z.array(StickyScopedWindowSchema),
    /** 現在の planEpoch の開始時刻。これより前の観測は新 epoch の窓として採用しない。 */
    epochStartedAt: IsoTimestamp.nullable(),
    planChangeDetectedAt: IsoTimestamp.nullable(),
    /** 新プランの識別が観測またはユーザー確認で確定したか（`plan-change-pending` 解除条件の 1 つ）。 */
    planConfirmed: z.boolean(),
    latestSnapshotId: z.string().nullable(),
    latestSchemaStatus: z.enum(['ok', 'invalid']).nullable(),
    /** 取り込んだ最新スナップショットの観測時刻。これより古い観測（遅延到着）は取り込まない（H3）。 */
    latestObservedAt: IsoTimestamp.nullable(),
    /** 現在の planEpoch で最後に取り込んだ full スナップショットの観測時刻。null の間は判定不可（H6）。 */
    lastFullObservedAt: IsoTimestamp.nullable(),
    updatedAt: IsoTimestamp,
  })
  .strict();
export type UsagePoolState = z.infer<typeof UsagePoolStateSchema>;

/** マージ済みの現在窓（どのスナップショット由来かを保持する）。 */
export const StoredQuotaWindowSchema = QuotaWindowSchema.extend({ snapshotId: z.string().nullable() }).strict();
export type StoredQuotaWindow = z.infer<typeof StoredQuotaWindowSchema>;

/** 取り込んだスナップショットの監査記録（窓の値は `quota_windows` 側に保持する）。 */
export const QuotaSnapshotRecordSchema = z
  .object({
    snapshotId: NonEmptyString,
    poolId: NonEmptyString,
    planEpoch: z.number().int().min(0),
    observedPlanIdentity: z.string().nullable(),
    observedAt: IsoTimestamp,
    source: NonEmptyString,
    completeness: z.enum(['full', 'partial']),
    schemaStatus: z.enum(['ok', 'invalid']),
    windowCount: z.number().int().min(0),
    errors: z.array(z.string()),
    ingestedAt: IsoTimestamp,
  })
  .strict();
export type QuotaSnapshotRecord = z.infer<typeof QuotaSnapshotRecordSchema>;

/** 予約の窓別内訳。`unreflectedPercent` は控除中の量（精算後は観測で裏付けられた分だけ減る）。 */
export const ReservationWindowSchema = z
  .object({
    poolId: NonEmptyString,
    windowId: NonEmptyString,
    appliesToModels: z.array(NonEmptyString).optional(),
    lowerPercent: Percent,
    expectedPercent: Percent,
    upperPercent: Percent,
    unreflectedPercent: Percent,
    /** 起動直前（予約・クレーム時）の観測残量。反映判定の基準。 */
    baselineRemainingPercent: Percent.nullable(),
    /** 予約が属する窓期間（`resetsAt`）。不明なら null。 */
    periodResetsAt: IsoTimestamp.nullable(),
    /** 基準残量の観測時刻（起動クレーム時に確定）。これ以前に発生した減少はこの予約へ帰属させない（H4）。 */
    baselineObservedAt: IsoTimestamp.nullable(),
  })
  .strict()
  .refine(
    (w) =>
      w.lowerPercent <= w.expectedPercent &&
      w.expectedPercent <= w.upperPercent &&
      w.unreflectedPercent <= w.upperPercent,
    { message: 'require lower <= expected <= upper and unreflected <= upper' },
  );
export type ReservationWindow = z.infer<typeof ReservationWindowSchema>;

export const QuotaReservationRecordSchema = z
  .object({
    reservationId: NonEmptyString,
    runId: NonEmptyString,
    taskId: NonEmptyString,
    attemptId: z.string().nullable(),
    /** `canonicalRouteId(route)`（`rt_<32 hex>`）。表示用ルート ID は永続化しない。 */
    routeId: NonEmptyString,
    status: ReservationStatusSchema,
    poolIds: z.array(NonEmptyString).min(1),
    planEpochs: safeRecord(z.string(), z.number().int().min(0)),
    snapshotIds: z.array(z.string()),
    windows: z.array(ReservationWindowSchema).min(1),
    createdAt: IsoTimestamp,
    updatedAt: IsoTimestamp,
    expiresAt: IsoTimestamp.nullable(),
    claimedAt: IsoTimestamp.nullable(),
    activeAt: IsoTimestamp.nullable(),
    settledAt: IsoTimestamp.nullable(),
    releasedAt: IsoTimestamp.nullable(),
    releaseReason: z.string().nullable(),
  })
  .strict();
export type QuotaReservationRecord = z.infer<typeof QuotaReservationRecordSchema>;

export const ExecutionSlotStatusSchema = z.enum(['held', 'settled', 'released']);
export type ExecutionSlotStatus = z.infer<typeof ExecutionSlotStatusSchema>;

/** 永続同時実行スロット（HF-7 / RG-SLOT）。起動クレームで取得し、精算または明示解放まで保持する。 */
export const ExecutionSlotRecordSchema = z
  .object({
    slotId: NonEmptyString,
    slotIndex: z.number().int().min(0).max(2),
    slotLimit: z.number().int().min(1).max(3),
    reservationId: NonEmptyString,
    taskId: NonEmptyString,
    attemptId: z.string().nullable(),
    status: ExecutionSlotStatusSchema,
    acquiredAt: IsoTimestamp,
    endedAt: IsoTimestamp.nullable(),
  })
  .strict()
  .refine((s) => s.slotIndex < s.slotLimit, { message: 'slotIndex must be < slotLimit' });
export type ExecutionSlotRecord = z.infer<typeof ExecutionSlotRecordSchema>;

/**
 * 観測区間で検出された未帰属の減少（AO-005 §9.2 / H4）。`fromObservedAt`〜`toObservedAt` の間に起きた減少で、
 * `toObservedAt` より前に起動（基準観測）していた予約にだけ帰属できる。
 */
export const ReflectionEventSchema = z
  .object({
    amountPercent: z.number().finite().positive().max(100),
    fromObservedAt: IsoTimestamp,
    toObservedAt: IsoTimestamp,
    /** この減少区間の開始・終了残量（`fromRemainingPercent - toRemainingPercent = amountPercent`）。複数予約への重複帰属を防ぐ共有上限に使う（R3-2）。 */
    fromRemainingPercent: Percent.optional(),
    toRemainingPercent: Percent.optional(),
  })
  .strict();
export type ReflectionEvent = z.infer<typeof ReflectionEventSchema>;

/**
 * 窓ごとの反映判定台帳（AO-005 §9.2）。`baselineRemainingPercent` / `baselineObservedAt` は直近の検証済み観測
 * （次の区間差分の起点）、`pendingEvents` はまだ予約へ割り当てられていない観測区間ごとの減少、
 * `creditedPercent` は割り当て済みの累積量。
 */
export const ReflectionLedgerRecordSchema = z
  .object({
    poolId: NonEmptyString,
    windowId: NonEmptyString,
    scopeKey: NonEmptyString,
    periodResetsAt: IsoTimestamp.nullable(),
    baselineRemainingPercent: Percent,
    creditedPercent: FiniteNonNegative,
    baselineObservedAt: IsoTimestamp,
    planEpoch: z.number().int().min(0),
    pendingEvents: z.array(ReflectionEventSchema),
  })
  .strict();
export type ReflectionLedgerRecord = z.infer<typeof ReflectionLedgerRecordSchema>;

/** 未帰属ドリフト（管理外消費の可能性・観測増加の異常）。観測に含まれるため二重には控除しない。 */
export const UnattributedDriftRecordSchema = z
  .object({
    driftId: NonEmptyString,
    poolId: NonEmptyString,
    windowId: NonEmptyString,
    scopeKey: NonEmptyString,
    kind: z.enum(['unattributed-consumption', 'observed-increase']),
    periodResetsAt: IsoTimestamp.nullable(),
    observedAt: IsoTimestamp,
    observedDeltaPercent: z.number().finite(),
    attributedPercent: FiniteNonNegative,
    excessPercent: z.number().finite(),
    snapshotId: z.string().nullable(),
    note: z.string().nullable(),
    recordedAt: IsoTimestamp,
  })
  .strict();
export type UnattributedDriftRecord = z.infer<typeof UnattributedDriftRecordSchema>;

// ---------------------------------------------------------------------------
// AO-012 — 実績収集・統計
// ---------------------------------------------------------------------------

/**
 * 観測消費の帰属。
 * - `exact`: 試行単位で測定された値（呼び出し元が試行ごとの測定として明示的に渡したときだけ）。組み込みの収集では作られない。
 * - `aggregate-delta`: 使用枠の観測差分（集計）を試行へ割り当てた推定。並列・外部消費と分離できないので、厳密な消費ではない。
 * - `unknown`: 観測できていない（まだ反映されていない・基準が無い・窓が切り替わった等）。
 */
export const ConsumptionAttributionSchema = z.enum(['exact', 'aggregate-delta', 'unknown']);
export type ConsumptionAttribution = z.infer<typeof ConsumptionAttributionSchema>;

/** 観測消費の出所。`quota-window-delta` は使用枠の観測差分、`reported` は呼び出し元の申告、`none` は未観測。 */
export const ConsumptionSourceSchema = z.enum(['quota-window-delta', 'reported', 'none']);
export type ConsumptionSource = z.infer<typeof ConsumptionSourceSchema>;

/** 試行の確定結果（試行の状態に対応）。 */
export const ExecutionOutcomeSchema = z.enum(['completed', 'failed', 'cancelled']);
export type ExecutionOutcome = z.infer<typeof ExecutionOutcomeSchema>;

/** 品質ゲートの判定（`unknown` = 証跡を持たない経路で確定した）。 */
export const RecordedQualityGateSchema = z.enum(['passed', 'failed', 'incomplete', 'unknown']);
export type RecordedQualityGate = z.infer<typeof RecordedQualityGateSchema>;

export const RecordedReviewIndependenceSchema = z.enum(['independent', 'non-independent', 'unreviewed', 'unknown']);
export type RecordedReviewIndependence = z.infer<typeof RecordedReviewIndependenceSchema>;

/** 手直し（人手の修正）の有無。申告が無ければ `unknown`。 */
export const ReworkSchema = z.enum(['yes', 'no', 'unknown']);
export type Rework = z.infer<typeof ReworkSchema>;

/** 計画時の必須レビュー水準（AO-004 `requiredReview`）。 */
export const RecordedReviewRequirementSchema = z.enum(['none', 'self', 'independent']);

/**
 * 起動クレーム時に固定する、試行の計画時プロファイル（難易度の層別に使う）。再起動後は計画のメモリ上の写しが無いので、
 * 確定記録に必要な事実はここへ永続化する。保存するのは列挙・整数・許可リスト済みの識別子だけ（自由文なし）。
 */
export const AttemptProfileSchema = z
  .object({
    attemptId: NonEmptyString,
    runId: NonEmptyString,
    taskId: NonEmptyString,
    kind: TaskKindSchema,
    complexity: Level5Schema.nullable(),
    implementationLoad: Level5Schema.nullable(),
    risk: RiskLevelSchema.nullable(),
    mode: ExecutionModeSchema.nullable(),
    reviewRequired: RecordedReviewRequirementSchema.nullable(),
    /** `canonicalRouteId(route)`（`rt_<32 hex>`）。 */
    routeId: NonEmptyString,
    providerInstanceId: z.string().nullable(),
    modelId: z.string().nullable(),
    reasoningEffort: ReasoningEffortSchema.nullable(),
    tier: z.union([z.literal(0), z.literal(1), z.literal(2), z.literal(3), z.literal(4)]).nullable(),
    recordedAt: IsoTimestamp,
  })
  .strict();
export type AttemptProfile = z.infer<typeof AttemptProfileSchema>;

/** 予約（予測）の窓別の値。単位はすべて使用枠の % ポイント。 */
export const RecordedPredictionSchema = z
  .object({
    poolId: NonEmptyString,
    windowId: NonEmptyString,
    scopeKey: NonEmptyString,
    /** 予約時のプランの世代。観測の差分は、同じ世代の観測にだけ使う。不明なら null。 */
    planEpoch: z.number().int().min(0).nullable(),
    expectedPercent: Percent,
    upperPercent: Percent,
    /** 起動直前の観測残量とその観測時刻・窓期間（観測消費の差分の基準）。基準が無ければ null。 */
    baselineRemainingPercent: Percent.nullable(),
    baselineObservedAt: IsoTimestamp.nullable(),
    periodResetsAt: IsoTimestamp.nullable(),
  })
  .strict();
export type RecordedPrediction = z.infer<typeof RecordedPredictionSchema>;

/** 窓別の観測消費（% ポイント）。`observedPercent` が null なら、その窓は観測できていない。 */
export const RecordedObservationSchema = z
  .object({
    poolId: NonEmptyString,
    windowId: NonEmptyString,
    scopeKey: NonEmptyString,
    observedPercent: Percent.nullable(),
  })
  .strict();
export type RecordedObservation = z.infer<typeof RecordedObservationSchema>;

export const TestCountsSchema = z
  .object({ pass: z.number().int().min(0), fail: z.number().int().min(0), notRun: z.number().int().min(0) })
  .strict();
export type TestCounts = z.infer<typeof TestCountsSchema>;

/** API 定価換算（USD）。サブスクの % ポイントとは別の単位で、明示的に渡されなければ null。 */
export const ApiListPriceUsdSchema = FiniteNonNegative.nullable();
export const RecordedTimestampSchema = IsoTimestamp;

/**
 * 確定した試行ごとの実績記録（1 試行 1 行、追記のみ）。サブスクの観測消費（`observed*`、% ポイント）と API 定価換算
 * （`apiListPriceUsd`、USD）は別のフィールドで、混ぜない。API 定価換算は明示的に渡されたときだけ値を持つ（既定は null）。
 */
export const ExecutionRecordSchema = z
  .object({
    attemptId: NonEmptyString,
    runId: NonEmptyString,
    taskId: NonEmptyString,
    /** タスク内の試行番号（1 始まり）。`ordinal - 1` が、このタスクでの先行試行（再試行）の数。 */
    ordinal: z.number().int().min(1),
    /** 計画時プロファイル。起動クレームで固定できなかった（旧データ・Controller 直経路）場合は null。 */
    kind: TaskKindSchema.nullable(),
    complexity: Level5Schema.nullable(),
    implementationLoad: Level5Schema.nullable(),
    risk: RiskLevelSchema.nullable(),
    mode: ExecutionModeSchema.nullable(),
    reviewRequired: RecordedReviewRequirementSchema.nullable(),
    routeId: z.string().nullable(),
    providerInstanceId: z.string().nullable(),
    modelId: z.string().nullable(),
    reasoningEffort: ReasoningEffortSchema.nullable(),
    tier: z.union([z.literal(0), z.literal(1), z.literal(2), z.literal(3), z.literal(4)]).nullable(),
    /** 予測消費（予約の窓別の期待値・上側）。 */
    predicted: z.array(RecordedPredictionSchema),
    outcome: ExecutionOutcomeSchema,
    failureKind: FailureKindSchema.nullable(),
    startedAt: IsoTimestamp.nullable(),
    endedAt: IsoTimestamp,
    durationSeconds: FiniteNonNegative.nullable(),
    /** 試行内部の再試行回数。 */
    internalRetryCount: z.number().int().min(0),
    qualityGate: RecordedQualityGateSchema,
    /** 検査の件数。検査の証跡が無ければ null（0 件と区別する）。 */
    tests: TestCountsSchema.nullable(),
    reviewIndependence: RecordedReviewIndependenceSchema,
    rework: ReworkSchema,
    /** 観測消費（% ポイント）の窓別の値。観測が反映されるまでは空（`observedAttribution: 'unknown'`）。 */
    observed: z.array(RecordedObservationSchema),
    observedAttribution: ConsumptionAttributionSchema,
    observedSource: ConsumptionSourceSchema,
    /** 観測を反映した時刻（未反映なら null）。 */
    observedAt: IsoTimestamp.nullable(),
    /** 観測の区間に重なった同一窓の他の試行数と、区間内の未帰属ドリフト（外部消費の可能性）の有無。観測が無ければ null。 */
    concurrentAttempts: z.number().int().min(0).nullable(),
    externalDrift: z.boolean().nullable(),
    /** API 定価換算（USD）。サブスクの % ポイントとは別。明示的に渡されなければ null。 */
    apiListPriceUsd: ApiListPriceUsdSchema,
    recordedAt: IsoTimestamp,
  })
  .strict()
  .superRefine((r, ctx) => {
    // `exact` / `aggregate-delta` は値を持つ観測を伴い、`unknown` は観測値を持たない
    const anyObserved = r.observed.some((o) => o.observedPercent !== null);
    if (r.observedAttribution === 'unknown' && (anyObserved || r.observedSource !== 'none')) {
      ctx.addIssue({ code: 'custom', path: ['observedAttribution'], message: "attribution 'unknown' must have no observed values and source 'none'" });
    }
    if (r.observedAttribution !== 'unknown' && !anyObserved) {
      ctx.addIssue({ code: 'custom', path: ['observedAttribution'], message: 'a known attribution requires an observed value' });
    }
    if (r.observedAttribution === 'aggregate-delta' && r.observedSource !== 'quota-window-delta') {
      ctx.addIssue({ code: 'custom', path: ['observedSource'], message: "'aggregate-delta' must come from quota-window-delta" });
    }
    if (r.observedAttribution === 'exact' && r.observedSource === 'quota-window-delta') {
      ctx.addIssue({ code: 'custom', path: ['observedSource'], message: "a window delta is never 'exact'" });
    }
  });
export type ExecutionRecord = z.infer<typeof ExecutionRecordSchema>;

/** ポリシー調整履歴（追記のみ）。有効ポリシーのハッシュとセクション別ハッシュだけを持ち、値そのものは持たない。 */
export const PolicyHistoryEntrySchema = z
  .object({
    /** 履歴の版（1 始まりで単調増加）。 */
    version: z.number().int().min(1),
    /** `policies.yaml` の `policyVersion`。 */
    policyVersion: z.number().int().min(1),
    policyHash: z.string().regex(/^[0-9a-f]{16,64}$/),
    /** モデル設定の調整入力（見積り事前値・適性事前値）のハッシュ。モデル設定が無ければ null。 */
    tuningHash: z
      .string()
      .regex(/^[0-9a-f]{16,64}$/)
      .nullable(),
    /** トップレベルのセクション名 → 短いハッシュ。直前の版との比較で変更セクションを示す。 */
    sections: safeRecord(z.string(), z.string().regex(/^[0-9a-f]{16}$/)),
    recordedAt: IsoTimestamp,
  })
  .strict();
export type PolicyHistoryEntry = z.infer<typeof PolicyHistoryEntrySchema>;
