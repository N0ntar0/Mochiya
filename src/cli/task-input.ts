/**
 * タスク 1 件分の最小入力（タスクファイル）から、整合した `plan`（`plan_task` の引数）と `packet`（TaskPacket）を組み立てる（AO-019）。
 *
 * 背景: `run --input` は `plan.analysis` と `packet` に同じ値（目的・taskId・基準コミット・パス境界）を 2 か所書く形式で、
 * 手書きでは食い違いやすい（`INVALID_TASK_PACKET` / `TASK_RUN_MISMATCH`）。ここでは**共通の値を 1 か所（`SharedFields`）で作り、
 * 計画とパケットの両方へそのまま渡す**ことで、食い違いを構造的に起こせなくする。
 *
 * - `taskId` / 冪等キーは呼び出しごとに新しく採番する（同じタスクファイルを何度使っても既存の Run と衝突しない）。
 * - 安全判定は組み立てない。生成した値は、既存の `plan_task` / `dispatch_task` の検証へそのまま渡される。
 * - `refreshQuota` を省略したときは `true` にする（AO-021）。明示した `false` はそのまま渡す。`--input` 経路は変えない。
 * - 使用量の見積りを省略したときは、数値を作らず、モデル設定の各プールを「不明（unknown）」として明示する
 *   （不明を残量ありと見せかけない: AO-001 MUST-2）。
 *
 * エラー文言は固定（入力値を含めない）。値の誤りは `パス:コード` だけを返し、秘密値を表示・保存しない。
 */
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { parseDocument } from 'yaml';
import { z } from 'zod';
import {
  Level5Schema,
  RiskLevelSchema,
  TaskAnalysisSchema,
  TaskKindSchema,
  TaskPacketSchema,
  isPathWithinInsensitive,
  normalizeRepoRelPath,
} from '../core/contracts/schemas.ts';
import type { DemandEntry, ExecutionEnvironment, SkillModifier, TaskAnalysis, TaskPacket } from '../core/contracts/schemas.ts';
import { safeIssuePath } from '../core/config/issue-path.ts';
import { redactText, redactValue } from '../core/redaction/redact.ts';

/** タスクファイルまたは生成結果が不正なとき。メッセージは固定で、入力値を含まない。 */
export class TaskInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TaskInputError';
  }
}

// ---------------------------------------------------------------------------
// タスクファイルのスキーマ
// ---------------------------------------------------------------------------

const ConfidenceSchema = z.enum(['low', 'medium', 'high']);

/** 1–5 の数だけ、または `{ score, rationale?, confidence? }`。 */
const ScoreInputSchema = z.union([
  Level5Schema,
  z.object({ score: Level5Schema, rationale: z.string().optional(), confidence: ConfidenceSchema.optional() }).strict(),
]);

const RiskInputSchema = z.union([
  RiskLevelSchema,
  z.object({ level: RiskLevelSchema, floorReasons: z.array(z.string()).optional() }).strict(),
]);

/** プールごとの使用量の見積り（ウィンドウ消費率 %）。親の分析・計画段階の消費として記録する。 */
const DemandInputSchema = z
  .object({
    poolId: z.string().min(1),
    low: z.number().finite().min(0),
    high: z.number().finite().min(0).max(100),
    uncertainty: ConfidenceSchema.optional(),
  })
  .strict()
  .refine((d) => d.low <= d.high, { message: 'require low <= high' });

const RepoPathSchema = z.string().min(1).refine((p) => normalizeRepoRelPath(p) !== null, { message: 'must be a repo-relative path inside the repository' });

/** `modifier` のうち、書込みを伴うタスクで使えるもの。`plan` / `review` は読み取り専用（allowedPaths を持てない）ので対象外。 */
const WRITABLE_MODIFIERS = ['default', 'economy', 'quality'] as const;

export const TaskFileSchema = z
  .object({
    schemaVersion: z.literal(1).optional(),
    objective: z.string().min(1),
    kind: TaskKindSchema,
    /** 論理名。実機の絶対パスは書かない。省略時は固定の論理名。 */
    repo: z.string().min(1).optional(),
    specRef: z.string().optional(),
    allowedPaths: z.array(RepoPathSchema).min(1),
    readOnlyPaths: z.array(RepoPathSchema).optional(),
    excludedPaths: z.array(RepoPathSchema).optional(),
    constraints: z.array(z.string()).optional(),
    acceptanceCriteria: z.array(z.string().min(1)).min(1),
    requiredChecks: z.array(z.string()).optional(),
    risk: RiskInputSchema,
    complexity: ScoreInputSchema,
    implementationLoad: ScoreInputSchema,
    requiredCapabilities: z.array(z.string()).optional(),
    /** 省略すると、モデル設定の全プールを「不明」として明示する（数値を作らない）。 */
    estimatedDemand: z.array(DemandInputSchema).optional(),
    estimatedWallClockMinutes: z
      .object({ low: z.number().finite().min(0), high: z.number().finite().min(0) })
      .strict()
      .refine((m) => m.low <= m.high, { message: 'require low <= high' })
      .optional(),
    modifier: z.enum(WRITABLE_MODIFIERS).optional(),
    /**
     * 計画の前に使用量を取り直す（`plan_task` の `refreshQuota`）。省略時は `true`（AO-021: 古い・空の使用量で計画しない）。
     * 取り直しを避けたいときだけ `false` を明示する。
     */
    refreshQuota: z.boolean().optional(),
  })
  .strict()
  .superRefine((task, ctx) => {
    const readOnly = task.readOnlyPaths ?? [];
    const excluded = task.excludedPaths ?? [];
    task.allowedPaths.forEach((allowed, i) => {
      if (readOnly.some((p) => isPathWithinInsensitive(allowed, p))) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['allowedPaths', i], message: 'allowedPaths overlaps readOnlyPaths' });
      }
      if (excluded.some((p) => isPathWithinInsensitive(allowed, p))) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['allowedPaths', i], message: 'allowedPaths overlaps excludedPaths' });
      }
    });
    readOnly.forEach((ro, i) => {
      if (excluded.some((p) => isPathWithinInsensitive(ro, p))) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['readOnlyPaths', i], message: 'readOnlyPaths overlaps excludedPaths' });
      }
    });
  });
export type TaskFile = z.infer<typeof TaskFileSchema>;

/** zod のエラーを、入力値を含まない `パス:コード`（custom は固定メッセージ）の一覧にする。 */
function issueLabels(error: z.ZodError): string {
  return error.issues
    .slice(0, 10)
    .map((i) => `${safeIssuePath(i.path, [TaskFileSchema])}:${i.code === 'custom' ? i.message : i.code}`)
    .join(', ');
}

/** 読み込み済みの値をタスクファイルとして検証する。 */
export function parseTaskFile(raw: unknown): TaskFile {
  const parsed = TaskFileSchema.safeParse(raw);
  if (!parsed.success) throw new TaskInputError(`task file is invalid: ${issueLabels(parsed.error)}`);
  // 秘密値らしい文字列は、検証・出力・永続化のいずれにも載せない（`dispatch_task` と同じ判定）
  if (JSON.stringify(redactValue(parsed.data)) !== JSON.stringify(parsed.data)) throw new TaskInputError('task file contains a secret-like value');
  return parsed.data;
}

/** タスクファイル（YAML / JSON）を読み込んで検証する。パースエラーの詳細（入力の一部を含み得る）は返さない。 */
export function loadTaskFile(path: string): TaskFile {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    throw new TaskInputError('task file could not be read');
  }
  // `parse()` は未知のタグ等の警告を process の警告として入力行ごと stderr に出すため（伏せ字を通らない）、`parseDocument` で
  // 警告・エラーを自分で検査し、どちらかがあれば固定文言で拒否する（R1-1）
  let raw: unknown;
  try {
    const doc = parseDocument(text, { stringKeys: true });
    if (doc.errors.length > 0 || doc.warnings.length > 0) throw new Error('yaml issues');
    raw = doc.toJS();
  } catch {
    throw new TaskInputError('task file is not valid YAML');
  }
  return parseTaskFile(raw);
}

// ---------------------------------------------------------------------------
// 組み立て
// ---------------------------------------------------------------------------

/** `plan_task` の引数のうち、この補助が生成する部分。 */
export interface GeneratedPlanArgs {
  modifier?: SkillModifier;
  analysis: TaskAnalysis;
  environment: ExecutionEnvironment;
  /** タスクファイルで省略したときは `true`（AO-021）。 */
  refreshQuota: boolean;
}

/** `run --input` と同じ形（`{ plan, packet, idempotencyKey }`）。 */
export interface GeneratedRunInput {
  plan: GeneratedPlanArgs;
  packet: TaskPacket;
  idempotencyKey: string;
}

export interface BuildRunInputOptions {
  /** Git から読んだ実行環境（`readGitEnvironment` + 並行数・時刻）。計画の `environment` とパケットの `baseCommit` の唯一の出所。 */
  environment: ExecutionEnvironment;
  /** モデル設定のプール ID（見積りの検証と、見積り省略時の「不明」の明示に使う）。 */
  poolIds: readonly string[];
  now: Date;
  /** `taskId` と冪等キーに付ける乱数部（テスト用に差し替え可能）。既定は 32 ビットの乱数の 16 進。 */
  random?: () => string;
}

const NO_RATIONALE = 'task file (no rationale given)';
const DEFAULT_REPO_LABEL = 'local-repo';
/** タスクファイルで `refreshQuota` を省略したときの既定値（AO-021）。 */
const DEFAULT_REFRESH_QUOTA = true;
const defaultRandom = (): string => randomBytes(4).toString('hex');

/** 計画とパケットの両方へ渡す共通値。ここだけが目的・taskId・基準コミット・パス境界の出所になる。 */
interface SharedFields {
  taskId: string;
  objective: string;
  baseCommit: string | null;
  allowedPaths: string[];
  readOnlyPaths: string[];
  excludedPaths: string[];
  acceptanceCriteria: string[];
  specRef?: string;
}

function normalizedPaths(paths: readonly string[] | undefined): string[] {
  const out: string[] = [];
  for (const p of paths ?? []) {
    const n = normalizeRepoRelPath(p);
    if (n !== null && !out.includes(n)) out.push(n);
  }
  return out;
}

/**
 * 未使用の `taskId` を作る: `<目的の英数字スラッグ>-<YYYYMMDDHHmmss>-<乱数 8 桁 16 進>`。
 * 目的が英数字を含まない（日本語など）ときは `task` を使う。永続化される識別子の許可文字・秘密値判定を満たすことを保証する。
 */
export function generateTaskId(objective: string, now: Date, random: () => string = defaultRandom): string {
  const slug = objective
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/, '');
  const stamp = now.toISOString().slice(0, 19).replace(/\D/g, '');
  const id = `${slug === '' ? 'task' : slug}-${stamp}-${random()}`;
  return redactText(id) === id ? id : `task-${stamp}-${random()}`;
}

function toAxis(input: z.infer<typeof ScoreInputSchema>): TaskAnalysis['complexity'] {
  if (typeof input === 'number') return { score: input, rationale: NO_RATIONALE, confidence: 'medium' };
  return { score: input.score, rationale: input.rationale ?? NO_RATIONALE, confidence: input.confidence ?? 'medium' };
}

function buildEstimatedDemand(task: TaskFile, poolIds: readonly string[]): TaskAnalysis['estimatedDemand'] {
  const wallClock = task.estimatedWallClockMinutes === undefined ? {} : { estimatedWallClockMinutes: task.estimatedWallClockMinutes };
  if (task.estimatedDemand === undefined) {
    if (poolIds.length === 0) throw new TaskInputError('estimatedDemand is omitted but the models config defines no usage pools');
    // 数値を作らない: 各プールを「不明」として明示する（unknown は low/high を持てない。使用量不明を残量ありとみなさない）
    const entries: DemandEntry[] = poolIds.map((poolId) => ({ poolId, role: 'parent-analysis', unit: 'unknown', uncertainty: 'high', basis: 'unknown' }));
    return { entries, totalUpperByPool: Object.fromEntries(poolIds.map((poolId) => [poolId, null])), ...wallClock };
  }
  const totalUpperByPool: Record<string, number> = {};
  const entries: DemandEntry[] = task.estimatedDemand.map((d, i) => {
    if (!poolIds.includes(d.poolId)) throw new TaskInputError(`task file is invalid: estimatedDemand.${i}.poolId:unknown-pool`);
    totalUpperByPool[d.poolId] = (totalUpperByPool[d.poolId] ?? 0) + d.high;
    return { poolId: d.poolId, role: 'parent-analysis', unit: 'window-percent', low: d.low, high: d.high, uncertainty: d.uncertainty ?? 'medium', basis: 'heuristic' };
  });
  return { entries, totalUpperByPool, ...wallClock };
}

/**
 * タスクファイルから、整合した `plan` / `packet` / 冪等キーを組み立てる。
 *
 * 目的・taskId・基準コミット・パス境界は `SharedFields` を 1 回だけ作り、`analysis` と `packet` の両方へ渡す。
 * 組み立て後に、スキーマ（`TaskAnalysisSchema` / `TaskPacketSchema`）で自己検証する（失敗は実装の誤り）。
 */
export function buildRunInput(task: TaskFile, options: BuildRunInputOptions): GeneratedRunInput {
  const random = options.random ?? defaultRandom;
  const shared: SharedFields = {
    taskId: generateTaskId(task.objective, options.now, random),
    objective: task.objective,
    baseCommit: options.environment.baseCommit,
    allowedPaths: normalizedPaths(task.allowedPaths),
    readOnlyPaths: normalizedPaths(task.readOnlyPaths),
    excludedPaths: normalizedPaths(task.excludedPaths),
    acceptanceCriteria: [...task.acceptanceCriteria],
    ...(task.specRef === undefined ? {} : { specRef: task.specRef }),
  };
  const risk = typeof task.risk === 'string' ? { level: task.risk, floorReasons: [] } : { level: task.risk.level, floorReasons: task.risk.floorReasons ?? [] };

  const analysis: TaskAnalysis = {
    schemaVersion: 1,
    taskId: shared.taskId,
    objective: shared.objective,
    ...(shared.specRef === undefined ? {} : { specRef: shared.specRef }),
    kind: task.kind,
    complexity: toAxis(task.complexity),
    implementationLoad: toAxis(task.implementationLoad),
    risk,
    scope: {
      repo: task.repo ?? DEFAULT_REPO_LABEL,
      allowedPaths: shared.allowedPaths,
      readOnlyPaths: shared.readOnlyPaths,
      excludedPaths: shared.excludedPaths,
      dependencies: [],
      outOfScope: [],
    },
    separability: { level: 'none' },
    ambiguity: { level: 'low', openQuestions: [] },
    requiredCapabilities: [...(task.requiredCapabilities ?? [])],
    acceptanceCriteria: shared.acceptanceCriteria,
    estimatedDemand: buildEstimatedDemand(task, options.poolIds),
    assumptions: [],
    analysis: { method: 'parent-ai', stage: 'S0', analyzedAt: options.now.toISOString() },
  };

  const packet: TaskPacket = {
    schemaVersion: 1,
    taskId: shared.taskId,
    objective: shared.objective,
    ...(shared.specRef === undefined ? {} : { specRef: shared.specRef }),
    baseCommit: shared.baseCommit,
    allowedPaths: shared.allowedPaths,
    readOnlyPaths: shared.readOnlyPaths,
    excludedPaths: shared.excludedPaths,
    constraints: [...(task.constraints ?? [])],
    acceptanceCriteria: shared.acceptanceCriteria,
    requiredChecks: [...(task.requiredChecks ?? [])],
    dependencies: [],
    permissions: { delegate: false, deploy: false, push: false },
    handoff: { decisions: [], changedFiles: [], testResults: [], unresolved: [] },
  };

  const checks = [TaskAnalysisSchema.safeParse(analysis), TaskPacketSchema.safeParse(packet)];
  for (const check of checks) {
    if (!check.success) throw new TaskInputError(`generated plan/packet failed validation: ${issueLabels(check.error)}`);
  }

  const plan: GeneratedPlanArgs = {
    ...(task.modifier === undefined ? {} : { modifier: task.modifier }),
    analysis,
    environment: options.environment,
    refreshQuota: task.refreshQuota ?? DEFAULT_REFRESH_QUOTA,
  };
  return { plan, packet, idempotencyKey: `${shared.taskId}-${random()}` };
}
