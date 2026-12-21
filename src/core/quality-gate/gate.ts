/**
 * 品質ゲートと子スレッドの再委譲事後監査（AO-010 Phase 3 Wave 1A / REQUIREMENTS §10・AO-004 §8.2）。
 *
 * - `evaluateQualityGate`: リスク別の必須検証を決定的に判定する。`not-run` は決して PASS にしない。
 *   基準コミットの既存失敗は新規失敗と切り分けて報告し、隠さない。`high` / `critical` は独立レビューを強制する。
 * - `auditChildDelegation`: 子スレッドの活動記録から禁止された再委譲（`delegate_task` 等）を事後検知し、
 *   違反時は伏せ字化済みのチェックポイント記録・Run の `PAUSED`・承認要求（`G-OPERATE`）へ進める。
 *   再委譲そのものをプログラムで遮断することはできない（`unsupported`）ため、検知後の停止が強制境界になる。
 */
import { randomBytes } from 'node:crypto';
import type { Storage } from '../contracts/ports.ts';
import type { ApprovalGateId, ApprovalRecord, CheckpointRecord, ReviewFinding, RiskLevel } from '../contracts/schemas.ts';
import type { ControllerCore } from '../controller.ts';
import { redactText } from '../redaction/redact.ts';
import { isBlockingFinding } from '../review/convergence.ts';
import { canTransitionRun } from '../state-machine/state-machine.ts';

// ---------------------------------------------------------------------------
// 型
// ---------------------------------------------------------------------------

export type QualityCheckCategory = 'diff' | 'lint' | 'typecheck' | 'unit' | 'integration' | 'spec' | 'self-review' | 'ui' | 'other';
export type QualityCheckOutcome = 'pass' | 'fail' | 'not-run';

export interface QualityCheckResult {
  name: string;
  category: QualityCheckCategory;
  result: QualityCheckOutcome;
  /** 既定は必須（`true`）。`false` の失敗・未実行は助言として報告するが、ゲートは落とさない。 */
  required?: boolean;
}

/** 実装・設計・レビューに関与したモデルの識別（秘密値を含めない）。 */
export interface ModelIdentity {
  modelId: string;
  /** 同系統モデルの判定キー（両側に設定されている場合だけ比較する）。 */
  modelFamilyKey?: string;
  /** 実行スレッド ID。同一スレッドは独立とみなさない。 */
  threadId?: string;
}

export interface ReviewEvidence {
  reviewer: ModelIdentity;
  /** レビューを完了したか。 */
  completed: boolean;
  /** 未解決の止める指摘の件数。1 件以上なら不合格。`findings` を渡した場合は使わない。 */
  blockingFindings?: number;
  /** 未解決の指摘の分類。渡した場合は、止める指摘だけを数える（AO-031）。 */
  findings?: readonly ReviewFinding[];
}

export type ReviewIndependence = 'independent' | 'non-independent' | 'unreviewed';

export type QualityGateFailureCode =
  | 'CHECK_FAILED'
  | 'CHECK_NOT_RUN'
  | 'MISSING_REQUIRED_CATEGORY'
  | 'UI_VERIFICATION_MISSING'
  | 'REVIEW_REQUIRED'
  | 'REVIEW_NOT_INDEPENDENT'
  | 'REVIEW_BLOCKING_FINDINGS'
  | 'APPROVAL_MISSING'
  | 'APPROVAL_REJECTED';

export interface QualityGateFailure {
  code: QualityGateFailureCode;
  detail: string;
}

export interface QualityGateInput {
  risk: RiskLevel;
  hasUiChange?: boolean;
  checks: readonly QualityCheckResult[];
  /** 基準コミットで既に失敗していたチェック名。 */
  baselineFailures?: readonly string[];
  review?: ReviewEvidence | null;
  approvals?: readonly ApprovalRecord[];
  /**
   * 追加で要求する承認ゲート。リスク別の既定必須ゲート（`high`: `G-RESULT`、`critical`: `G-PLAN` + `G-RESULT`、AO-004 I9）との
   * 和集合で評価し、空配列を渡しても既定を緩和できない。
   */
  requiredApprovalGates?: readonly ApprovalGateId[];
  implementerModels: readonly ModelIdentity[];
  designerModels?: readonly ModelIdentity[];
}

export interface QualityGateResult {
  passed: boolean;
  risk: RiskLevel;
  reviewIndependence: ReviewIndependence;
  failures: QualityGateFailure[];
  /** 新規の失敗（基準コミットでは成功していた必須チェックの失敗）。 */
  newFailures: string[];
  /** 基準コミットで既に失敗していたチェック（新規失敗とは切り分ける。必須チェックのものも隠さない）。 */
  baselineFailures: string[];
  /** 基準失敗のうち、必須チェックに該当するもの（ゲートは落とさないが警告として必ず提示する）。 */
  requiredBaselineFailures: string[];
  /** 未実行の必須チェック名。PASS 扱いにしない。 */
  notRun: string[];
  /** 不足している必須カテゴリ（`a|b` は「いずれか」の意味）。 */
  missingCategories: string[];
  /** 必須でないチェックの失敗・未実行（助言）。 */
  advisory: string[];
  approvals: { required: ApprovalGateId[]; missing: ApprovalGateId[] };
}

// ---------------------------------------------------------------------------
// 独立レビュー判定
// ---------------------------------------------------------------------------

function norm(value: string | undefined): string | null {
  const trimmed = value?.trim().toLowerCase();
  return trimmed === undefined || trimmed === '' ? null : trimmed;
}

/**
 * レビュアーが実装・設計の関与者から独立しているかを判定する。
 * - レビュー未実施（`null` / 未完了）→ `unreviewed`
 * - 実装者が不明（`implementerModels` が空。設計者だけでは独立性を証明できない）、レビュアーの識別が空、`modelId` の重複、両側に設定された `modelFamilyKey` の重複、
 *   同一スレッド ID → `non-independent`（不明は独立とみなさない）
 * - それ以外 → `independent`
 */
export function assessReviewIndependence(
  implementerModels: readonly ModelIdentity[],
  designerModels: readonly ModelIdentity[],
  review: ReviewEvidence | null | undefined,
): ReviewIndependence {
  if (review === null || review === undefined || !review.completed) return 'unreviewed';
  const involved = [...implementerModels, ...designerModels];
  const reviewerModel = norm(review.reviewer.modelId);
  // 実装者が不明なら、設計者だけが判明していても独立とは認めない（不明は独立とみなさない）。
  if (implementerModels.length === 0 || reviewerModel === null) return 'non-independent';

  const reviewerFamily = norm(review.reviewer.modelFamilyKey);
  const reviewerThread = norm(review.reviewer.threadId);
  for (const model of involved) {
    if (norm(model.modelId) === reviewerModel) return 'non-independent';
    const family = norm(model.modelFamilyKey);
    if (reviewerFamily !== null && family !== null && family === reviewerFamily) return 'non-independent';
    const thread = norm(model.threadId);
    if (reviewerThread !== null && thread !== null && thread === reviewerThread) return 'non-independent';
  }
  return 'independent';
}

// ---------------------------------------------------------------------------
// 品質ゲート
// ---------------------------------------------------------------------------

const RISK_RANK: Record<RiskLevel, number> = { low: 0, normal: 1, high: 2, critical: 3 };

/** 必須カテゴリ（配列のいずれか 1 つが pass であればよい）をリスクに応じて累積する。 */
function requiredCategoryGroups(risk: RiskLevel): QualityCheckCategory[][] {
  const rank = RISK_RANK[risk];
  const groups: QualityCheckCategory[][] = [['diff'], ['typecheck', 'lint']];
  if (rank >= RISK_RANK.normal) groups.push(['unit']);
  if (rank >= RISK_RANK.high) groups.push(['integration']);
  return groups;
}

/** 2 つの ISO 時刻を時刻順に比較する（有効な epoch ms 同士なら数値比較、どちらかが不正なときだけ文字列比較）。 */
function compareTimestamps(a: string, b: string): number {
  const ma = Date.parse(a);
  const mb = Date.parse(b);
  if (Number.isFinite(ma) && Number.isFinite(mb)) return ma === mb ? 0 : ma < mb ? -1 : 1;
  return a === b ? 0 : a < b ? -1 : 1;
}

/** `decidedAt`（`null` は未決定）の比較。未決定は決定済みより古い扱い。 */
function compareDecidedAt(a: string | null, b: string | null): number {
  if (a === null || b === null) return a === b ? 0 : a === null ? -1 : 1;
  return compareTimestamps(a, b);
}

/** 承認記録の新しさの全順序（正なら `a` が新しい）。 */
function compareApprovalRecency(a: ApprovalRecord, b: ApprovalRecord): number {
  const requested = compareTimestamps(a.requestedAt, b.requestedAt);
  if (requested !== 0) return requested;
  const decided = compareDecidedAt(a.decidedAt, b.decidedAt);
  if (decided !== 0) return decided;
  const byId = a.approvalId.localeCompare(b.approvalId, 'en');
  if (byId !== 0) return byId;
  return a.approvalId === b.approvalId ? 0 : a.approvalId < b.approvalId ? -1 : 1;
}

/**
 * 指定ゲートの最新の承認記録を決定的に選ぶ（入力配列順・タイムゾーン表記に依存しない）。
 *
 * 1. 第一キー `requestedAt`（時刻順）: 新しい `pending` 再要求は、古い要求への遅延 `approved` より常に優先される。
 * 2. 第二キー `decidedAt`（同時刻の `requestedAt` のタイブレーク。決定済みが未決定より新しい）。
 * 3. 第三キー `approvalId`（完全同時刻の決定的タイブレーク）。
 *
 * 対象ゲートの記録が無ければ `null`。
 */
export function selectLatestApproval(approvals: readonly ApprovalRecord[], gate: ApprovalGateId): ApprovalRecord | null {
  let latest: ApprovalRecord | null = null;
  for (const approval of approvals) {
    if (approval.gate !== gate) continue;
    if (latest === null || compareApprovalRecency(approval, latest) > 0) latest = approval;
  }
  return latest;
}

/** AO-004 I9: リスク別の既定必須承認ゲート（`requiredApprovalGates` で緩和できない）。 */
function defaultApprovalGates(risk: RiskLevel): readonly ApprovalGateId[] {
  if (risk === 'critical') return ['G-PLAN', 'G-RESULT'];
  if (risk === 'high') return ['G-RESULT'];
  return [];
}

/** リスク・UI 変更・チェック結果・独立レビュー・承認から、品質ゲートの合否を決定的に判定する。 */
export function evaluateQualityGate(input: QualityGateInput): QualityGateResult {
  const failures: QualityGateFailure[] = [];
  const baselineNames = new Set(input.baselineFailures ?? []);
  const newFailures: string[] = [];
  const baselineFailures: string[] = [];
  const requiredBaselineFailures: string[] = [];
  const notRun: string[] = [];
  const advisory: string[] = [];

  for (const check of input.checks) {
    const name = redactText(check.name);
    const required = check.required !== false;
    if (check.result === 'pass') continue;
    if (!required) {
      advisory.push(`${name}:${check.result}`);
      continue;
    }
    if (check.result === 'not-run') {
      notRun.push(name);
      failures.push({ code: 'CHECK_NOT_RUN', detail: `required check "${name}" was not run` });
    } else if (baselineNames.has(check.name)) {
      baselineFailures.push(name);
      requiredBaselineFailures.push(name);
    } else {
      newFailures.push(name);
      failures.push({ code: 'CHECK_FAILED', detail: `required check "${name}" failed` });
    }
  }
  // 必須でない基準失敗も切り分けて報告する
  for (const check of input.checks) {
    if (check.result === 'fail' && check.required === false && baselineNames.has(check.name)) baselineFailures.push(redactText(check.name));
  }

  // 必須カテゴリ（pass が 1 件以上必要）
  const passed = (categories: readonly QualityCheckCategory[]): boolean =>
    input.checks.some((c) => c.result === 'pass' && categories.includes(c.category));
  const missingCategories: string[] = [];
  for (const group of requiredCategoryGroups(input.risk)) {
    if (!passed(group)) missingCategories.push(group.join('|'));
  }
  if (input.hasUiChange === true && !passed(['ui'])) {
    missingCategories.push('ui');
    failures.push({ code: 'UI_VERIFICATION_MISSING', detail: 'UI change requires a passing ui verification check' });
  }
  for (const category of missingCategories.filter((c) => c !== 'ui')) {
    failures.push({ code: 'MISSING_REQUIRED_CATEGORY', detail: `no passing check for required category ${category} at risk ${input.risk}` });
  }

  // 独立レビュー
  const reviewIndependence = assessReviewIndependence(input.implementerModels, input.designerModels ?? [], input.review);
  if (RISK_RANK[input.risk] >= RISK_RANK.high) {
    if (reviewIndependence === 'unreviewed') {
      failures.push({ code: 'REVIEW_REQUIRED', detail: `risk ${input.risk} requires an independent review` });
    } else if (reviewIndependence === 'non-independent') {
      failures.push({ code: 'REVIEW_NOT_INDEPENDENT', detail: 'reviewer is not independent from implementer/designer models' });
    }
  }
  const blockingFindings = input.review?.findings?.filter(isBlockingFinding).length ?? input.review?.blockingFindings ?? 0;
  if (input.review?.completed === true && blockingFindings > 0) {
    failures.push({ code: 'REVIEW_BLOCKING_FINDINGS', detail: `${blockingFindings} unresolved blocking review finding(s)` });
  }

  // 承認ゲート（high / critical は requiredApprovalGates が空配列で渡されても既定の必須ゲートを省略できない: AO-004 I9）
  const requiredGates: ApprovalGateId[] = [
    ...new Set<ApprovalGateId>([...defaultApprovalGates(input.risk), ...(input.requiredApprovalGates ?? [])]),
  ];
  const missingGates: ApprovalGateId[] = [];
  for (const gate of requiredGates) {
    const latest = selectLatestApproval(input.approvals ?? [], gate);
    if (latest === null || latest.status === 'pending') {
      missingGates.push(gate);
      failures.push({ code: 'APPROVAL_MISSING', detail: `approval gate ${gate} has not been approved` });
    } else if (latest.status !== 'approved') {
      missingGates.push(gate);
      failures.push({ code: 'APPROVAL_REJECTED', detail: `approval gate ${gate} was rejected` });
    }
  }

  return {
    passed: failures.length === 0,
    risk: input.risk,
    reviewIndependence,
    failures,
    newFailures,
    baselineFailures,
    requiredBaselineFailures,
    notRun,
    missingCategories,
    advisory,
    approvals: { required: requiredGates, missing: missingGates },
  };
}

// ---------------------------------------------------------------------------
// 再委譲の事後監査
// ---------------------------------------------------------------------------

export interface ChildActivityEvent {
  kind: 'tool_call' | 'subagent' | 'event';
  name: string;
  timestamp?: string;
}

export interface AuditChildDelegationInput {
  runId: string;
  taskId: string;
  attemptId: string;
  childThreadId: string;
  events: readonly ChildActivityEvent[];
  storage?: Storage;
  controller?: ControllerCore;
  now?: () => Date;
}

export interface ChildDelegationAudit {
  violated: boolean;
  /** 検知した禁止ツール・サブエージェント名（伏せ字化・重複排除済み）。 */
  violations: string[];
  action: 'none' | 'halt_and_require_approval';
  checkpointId: string | null;
  approvalId: string | null;
  /** 今回の呼出しで Run を `PAUSED` に遷移させた。 */
  runPaused: boolean;
  /** 同じ attempt の違反が既に記録済みで、重複記録を避けた。 */
  alreadyRecorded: boolean;
}

/** 子から見える再委譲手段の名前（大文字小文字不問・名前空間接頭辞付きも含む）。 */
const FORBIDDEN_DELEGATION_NAME =
  /(?:^|[:/._-]|__)(?:delegate_task|task_delegate|t3_thread_launch|create_threads|spawn_agent|invoke_subagent)$|(?:^|[:/.]|__)agent$/i;

const MAX_NAME_LENGTH = 100;
const AUDIT_CHECKPOINT_REASON = 'unauthorized-child-delegation';

/** 子スレッドの活動が禁止された再委譲に当たるか（`subagent` 種別は名前に関係なく違反）。 */
export function isForbiddenDelegation(event: ChildActivityEvent): boolean {
  if (event.kind === 'subagent') return true;
  return FORBIDDEN_DELEGATION_NAME.test(event.name.trim());
}

function newId(prefix: string): string {
  return `${prefix}_${randomBytes(12).toString('hex')}`;
}

/**
 * 子スレッドの活動記録を監査し、禁止された再委譲があれば停止と承認要求へ進める。
 * `controller`（または `storage`）が渡されていれば、伏せ字化済みチェックポイントを記録し、Run を `PAUSED`（遷移可能なら）にして
 * `G-OPERATE` の承認を要求する。同じ attempt の違反は二重に記録しない。
 */
export function auditChildDelegation(input: AuditChildDelegationInput): ChildDelegationAudit {
  const names = new Set<string>();
  for (const event of input.events) {
    if (isForbiddenDelegation(event)) {
      const shown = redactText(event.name.trim() === '' ? `(${event.kind})` : event.name.trim()).slice(0, MAX_NAME_LENGTH);
      names.add(shown);
    }
  }
  const violations = [...names];
  const clean: ChildDelegationAudit = {
    violated: false,
    violations: [],
    action: 'none',
    checkpointId: null,
    approvalId: null,
    runPaused: false,
    alreadyRecorded: false,
  };
  if (violations.length === 0) return clean;

  const result: ChildDelegationAudit = { ...clean, violated: true, violations, action: 'halt_and_require_approval' };
  const { controller, storage } = input;
  if (controller === undefined && storage === undefined) return result;

  const marker = `attempt=${redactText(input.attemptId)}`;
  const summary = redactText(
    `child thread ${input.childThreadId} attempted re-delegation (${violations.join(', ')}); ${marker}; halted pending G-OPERATE approval`,
  );

  if (storage !== undefined) {
    const prior = storage.checkpoints
      .listByRun(input.runId)
      .find((c) => c.reason === AUDIT_CHECKPOINT_REASON && c.taskId === input.taskId && c.summary.includes(marker));
    if (prior !== undefined) return { ...result, checkpointId: prior.checkpointId, alreadyRecorded: true };
  }

  const at = (input.now ?? (() => new Date()))().toISOString();

  // 1. チェックポイント
  let checkpoint: CheckpointRecord | null = null;
  if (controller !== undefined) {
    checkpoint = controller.recordCheckpoint({ runId: input.runId, taskId: input.taskId, reason: AUDIT_CHECKPOINT_REASON, summary });
  } else if (storage !== undefined) {
    checkpoint = {
      checkpointId: newId('checkpoint'),
      runId: input.runId,
      taskId: input.taskId,
      reason: AUDIT_CHECKPOINT_REASON,
      fromMode: null,
      toMode: null,
      summary,
      createdAt: at,
    };
    storage.checkpoints.insert(checkpoint);
  }
  result.checkpointId = checkpoint?.checkpointId ?? null;

  // 2. Run の PAUSED（遷移不可・終端なら何もしない）
  const run = storage?.runs.get(input.runId) ?? null;
  const pausable = run === null ? controller !== undefined : canTransitionRun(run.status, 'PAUSED');
  if (pausable) {
    try {
      if (controller !== undefined) controller.transitionRun(input.runId, 'PAUSED');
      else storage?.runs.updateStatus(input.runId, 'PAUSED', at);
      result.runPaused = true;
    } catch {
      // 既に終端・PAUSED などで遷移できない。停止済みとして扱い、承認要求は続行する。
    }
  }

  // 3. 承認要求（G-OPERATE）
  const note = redactText(`unauthorized child re-delegation detected (${marker}); approval required to resume`);
  if (controller !== undefined) {
    result.approvalId = controller.requestApproval({ runId: input.runId, gate: 'G-OPERATE', note }).approvalId;
  } else if (storage !== undefined) {
    const approval: ApprovalRecord = {
      approvalId: newId('approval'),
      runId: input.runId,
      gate: 'G-OPERATE',
      status: 'pending',
      requestedAt: at,
      decidedAt: null,
      note,
    };
    storage.approvals.insert(approval);
    result.approvalId = approval.approvalId;
  }
  return result;
}
