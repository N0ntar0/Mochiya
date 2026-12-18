/**
 * Controller の JSON 出力を Workflow が使う形へ解釈する純粋関数、冪等キー、永続スロットの貸与記録（lease）。
 *
 * 永続スロットの考え方（Phase 0 MED-1 の是正）:
 * - 同時実行の上限を数えて保持するのは **Controller の永続スロット**（`dispatch_task` で確保し、`report_result` で精算するまで保持）。
 *   T3 の `within(pool)` は起動呼び出しの入口を絞るだけで、子が走っている間は保持しない。
 * - Workflow は起動後に lease（どの Controller Run / Task / attempt がスロットを持つか）を `store` に記録し、
 *   精算（`report` が `finalized`）が確認できるまで `held` のままにする。run が cancel / stop / paused で終わっても
 *   `onEnd` が lease を残す（`orphaned`）ので、運用者が `mochiya report` で精算できる（docs/manual/workflows-guide.md）。
 * - 子の終了を確認できないまま `report` を送ってもスロットは解放されない（Controller 側の設計）。ここでも解放済みとみなさない。
 */
import { isSafeArgValue } from './config.ts';
import type { ControllerOutcome } from './controller.ts';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Controller の識別子（`[A-Za-z0-9][A-Za-z0-9._:-]*`、200 文字以内）か。 */
export function isIdentifier(value: unknown): value is string {
  return typeof value === 'string' && value.length >= 1 && value.length <= 200 && /^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(value);
}

/** 理由コードとして保存・表示してよい短い文字列だけを通す。 */
function reasonCode(value: unknown): string | null {
  return typeof value === 'string' && /^[A-Za-z0-9._:-]{1,100}$/.test(value) ? value : null;
}

// ---------------------------------------------------------------------------
// 冪等キー
// ---------------------------------------------------------------------------

/**
 * Workflow の run id とタスクの添字から、再実行しても同じ値になる Controller 用の冪等キーを作る。
 * step は再実行され得る（クラッシュ・resume）ため、ランダム値ではなく `run.id` 由来にして二重起動を防ぐ。
 */
export function deriveIdempotencyKey(workflowRunId: string, index: number): string {
  const safe = workflowRunId.replace(/[^A-Za-z0-9._:-]/g, '-').slice(0, 120);
  return `mochiya-wf-${safe}-${index}`;
}

// ---------------------------------------------------------------------------
// task show の結果
// ---------------------------------------------------------------------------

export interface GeneratedInput {
  plan: Record<string, unknown>;
  packet: Record<string, unknown>;
  idempotencyKey: string;
}

/** `task show --json` の出力（`{ plan, packet, idempotencyKey }`）を検証する。 */
export function parseGeneratedInput(json: unknown): GeneratedInput | null {
  if (!isRecord(json) || !isRecord(json.plan) || !isRecord(json.packet) || typeof json.idempotencyKey !== 'string') return null;
  return { plan: json.plan, packet: json.packet, idempotencyKey: json.idempotencyKey };
}

/** Workflow 由来の決定的な Controller Run ID。 */
export function deriveControllerRunId(workflowRunId: string, index: number): string {
  const safe = workflowRunId.replace(/[^A-Za-z0-9._:-]/g, '-').slice(0, 120);
  return `mochiya-wf-run-${safe}-${index}`;
}

/**
 * 生成された冪等キーと Run ID を、Workflow の run id 由来の決定的な値へ差し替える。
 * step は再実行され得る（クラッシュ・resume・応答喪失後のやり直し）。同じ `runId` と冪等キーで `run` を呼び直せば、
 * Controller は同じ Run / Task に対して起動を重複排除し、応答が失われても lease の対象（runId / taskId）を特定できる。
 */
export function withDerivedIds(input: GeneratedInput, workflowRunId: string, index: number): GeneratedInput {
  return { plan: { ...input.plan, runId: deriveControllerRunId(workflowRunId, index) }, packet: input.packet, idempotencyKey: deriveIdempotencyKey(workflowRunId, index) };
}

/** 生成入力から Controller の Run ID・Task ID を取り出す（応答が失われたときの lease 用）。 */
export function identifiersOf(input: GeneratedInput): { runId: string | null; taskId: string | null } {
  const analysis = isRecord(input.plan.analysis) ? input.plan.analysis : {};
  return { runId: isIdentifier(input.plan.runId) ? input.plan.runId : null, taskId: isIdentifier(analysis.taskId) ? analysis.taskId : null };
}

/** `plan --dry-run --input` に渡すのは `plan_task` の引数（`plan`）だけ。`run --input` には `{ plan, packet, idempotencyKey }` 全体を渡す。 */
export function planInputFor(input: GeneratedInput): Record<string, unknown> {
  return input.plan;
}

// ---------------------------------------------------------------------------
// plan --dry-run の解釈
// ---------------------------------------------------------------------------

export interface PlanSummary {
  /** Controller が計画を受理した（`status: planned`）。 */
  accepted: boolean;
  /** `selected` / `needs-approval` / `paused` など（無ければ null）。 */
  outcome: string | null;
  /** そのまま起動できる計画か（`dispatchable: true`）。 */
  dispatchable: boolean;
  /** 人間承認が必須の計画か。 */
  needsApproval: boolean;
  planId: string | null;
  reason: string | null;
}

export function interpretPlan(result: ControllerOutcome): PlanSummary {
  const empty: PlanSummary = { accepted: false, outcome: null, dispatchable: false, needsApproval: false, planId: null, reason: null };
  if ((result.kind !== 'ok' && result.kind !== 'halted') || !isRecord(result.json)) return { ...empty, reason: result.kind };
  const body = isRecord(result.json.result) ? result.json.result : {};
  const accepted = result.json.status === 'planned' && result.kind === 'ok';
  const outcome = reasonCode(body.outcome);
  return {
    accepted,
    outcome,
    dispatchable: accepted && body.dispatchable === true,
    needsApproval: outcome === 'needs-approval',
    planId: isIdentifier(body.planId) ? body.planId : null,
    reason: accepted ? null : (reasonCode(body.reason) ?? 'plan-not-accepted'),
  };
}

// ---------------------------------------------------------------------------
// run の解釈（起動とスロット）
// ---------------------------------------------------------------------------

export type RunStatus = 'launched' | 'approval-required' | 'paused' | 'halted-route-mismatch' | 'unknown-outcome' | 'rejected' | 'controller-error';

export interface RunSummary {
  status: RunStatus;
  /** Controller が永続スロットを保持している（または保持している可能性がある）。 */
  slotMayBeHeld: boolean;
  runId: string | null;
  taskId: string | null;
  attemptId: string | null;
  /** `concurrency-exhausted` など。スロット不足は `paused` / `rejected` で表れる。 */
  reason: string | null;
}

const RUN_STATUSES: readonly string[] = ['launched', 'approval-required', 'paused', 'halted-route-mismatch', 'unknown-outcome', 'rejected'];

/**
 * `run --json` の解釈。起動済み・実行先不一致で停止・結果不明（照合待ち）は、Controller がスロットと予約を保持するので
 * 「保持中の可能性あり」とする（安全側。解放済みとみなさない）。
 */
export function interpretRun(result: ControllerOutcome, fallback: { runId: string | null; taskId: string | null } = { runId: null, taskId: null }): RunSummary {
  const none: RunSummary = { status: 'controller-error', slotMayBeHeld: false, runId: null, taskId: null, attemptId: null, reason: result.kind };
  if (result.kind === 'timeout' || result.kind === 'bad-output') {
    // 応答が失われた: 起動したかもしれない。同じ冪等キーでの再実行（または status 確認）で確定させる。
    return { ...none, slotMayBeHeld: true, runId: fallback.runId, taskId: fallback.taskId, reason: result.kind };
  }
  if ((result.kind !== 'ok' && result.kind !== 'halted') || !isRecord(result.json)) return none;
  const status = typeof result.json.status === 'string' && RUN_STATUSES.includes(result.json.status) ? (result.json.status as RunStatus) : null;
  if (status === null) return none;
  const plan = isRecord(result.json.plan) ? result.json.plan : {};
  const dispatch = isRecord(result.json.dispatch) ? result.json.dispatch : {};
  const attempt = isRecord(dispatch.attempt) ? dispatch.attempt : {};
  const reason = status === 'launched' ? null : (reasonCode(dispatch.reason) ?? reasonCode(plan.reason) ?? reasonCode(plan.outcome));
  return {
    status,
    slotMayBeHeld: status === 'launched' || status === 'halted-route-mismatch' || status === 'unknown-outcome',
    runId: isIdentifier(plan.runId) ? plan.runId : fallback.runId,
    taskId: isIdentifier(plan.taskId) ? plan.taskId : fallback.taskId,
    attemptId: isIdentifier(attempt.attemptId) ? attempt.attemptId : null,
    reason,
  };
}

// ---------------------------------------------------------------------------
// lease（永続スロットの貸与記録）
// ---------------------------------------------------------------------------

export type LeaseState = 'held' | 'settled' | 'orphaned';

export interface Lease {
  controllerRunId: string;
  taskId: string;
  attemptId: string | null;
  state: LeaseState;
  /** `orphaned` のとき、Workflow が終わった理由（`cancelled` / `stopped` など）。 */
  endedWith: string | null;
}

export function leaseKey(workflowRunId: string, index: number): string {
  return `mochiya/leases/${workflowRunId}/${index}`;
}

export function leasePrefix(workflowRunId: string): string {
  return `mochiya/leases/${workflowRunId}/`;
}

export function newLease(run: RunSummary): Lease | null {
  if (!run.slotMayBeHeld || run.runId === null || run.taskId === null) return null;
  return { controllerRunId: run.runId, taskId: run.taskId, attemptId: run.attemptId, state: 'held', endedWith: null };
}

/** Workflow が精算前に終わったとき（cancel・stop・失敗）、`held` の lease を `orphaned` にして残す。`settled` は変えない。 */
export function markLeaseEnded(lease: Lease, outcome: string): Lease {
  if (lease.state !== 'held') return lease;
  return { ...lease, state: 'orphaned', endedWith: /^[a-z-]{1,40}$/.test(outcome) ? outcome : 'ended' };
}

// ---------------------------------------------------------------------------
// 完了報告
// ---------------------------------------------------------------------------

/**
 * 起動の応答が失われて attempt ID を知らないとき、`status --json` の結果から対象 Task の最新の attempt を探す。
 * （`attempts` は `{ attemptId, taskId, ordinal, status }` の配列。`ordinal` が最大のものを選ぶ。）
 */
export function attemptFromStatus(result: ControllerOutcome, taskId: string): string | null {
  if (result.kind !== 'ok' || !isRecord(result.json) || !Array.isArray(result.json.attempts)) return null;
  let best: { id: string; ordinal: number } | null = null;
  for (const a of result.json.attempts) {
    if (!isRecord(a) || a.taskId !== taskId || !isIdentifier(a.attemptId)) continue;
    const ordinal = typeof a.ordinal === 'number' ? a.ordinal : 0;
    if (best === null || ordinal > best.ordinal) best = { id: a.attemptId, ordinal };
  }
  return best === null ? null : best.id;
}

export type ReportOutcome = 'completed' | 'failed' | 'cancelled';

export interface ReportEvidence {
  checks?: Array<{ name: string; result: 'pass' | 'fail' | 'not-run' }>;
  reviewed?: boolean;
  reviewIndependence?: 'independent' | 'non-independent';
  rework?: boolean;
  apiListPriceUsd?: number;
}

/**
 * 証跡ファイル（JSON）を `report_result` の `evidence` へホワイトリストで写す。未知のキー・不正な値は捨てる（Controller 側でも厳格検証される）。
 * Workflow は検証結果を自分で作らない: 証跡は子・運用者が用意したファイルからだけ受け取る。
 */
export function parseEvidence(json: unknown): ReportEvidence | null {
  if (!isRecord(json)) return null;
  const evidence: ReportEvidence = {};
  if (Array.isArray(json.checks)) {
    const checks = json.checks.flatMap((c): Array<{ name: string; result: 'pass' | 'fail' | 'not-run' }> =>
      isRecord(c) && typeof c.name === 'string' && c.name.length > 0 && c.name.length <= 200 && (c.result === 'pass' || c.result === 'fail' || c.result === 'not-run')
        ? [{ name: c.name, result: c.result }]
        : [],
    );
    if (checks.length > 0) evidence.checks = checks.slice(0, 200);
  }
  if (typeof json.reviewed === 'boolean') evidence.reviewed = json.reviewed;
  if (json.reviewIndependence === 'independent' || json.reviewIndependence === 'non-independent') evidence.reviewIndependence = json.reviewIndependence;
  if (typeof json.rework === 'boolean') evidence.rework = json.rework;
  if (typeof json.apiListPriceUsd === 'number' && Number.isFinite(json.apiListPriceUsd) && json.apiListPriceUsd >= 0 && json.apiListPriceUsd <= 1e9) evidence.apiListPriceUsd = json.apiListPriceUsd;
  return Object.keys(evidence).length === 0 ? null : evidence;
}

/**
 * `report --input` の中身。`externalTerminationConfirmed` は、運用者が `ask` で「終了を確認した」と答えた場合だけ true にする
 * （呼び出し側が `confirmed` に渡す）。false なら Controller は何も終端化せず、スロットも解放しない。
 */
export function buildReportInput(lease: Lease, outcome: ReportOutcome, confirmed: boolean, evidence: ReportEvidence | null): Record<string, unknown> | null {
  if (lease.attemptId === null) return null;
  return {
    runId: lease.controllerRunId,
    taskId: lease.taskId,
    attemptId: lease.attemptId,
    outcome,
    externalTerminationConfirmed: confirmed,
    ...(evidence === null ? {} : { evidence }),
  };
}

export interface ReportSummary {
  /** `finalized`（スロット精算済み）か。 */
  finalized: boolean;
  status: string;
  awaitingVerification: boolean;
}

export function interpretReport(result: ControllerOutcome): ReportSummary {
  if ((result.kind !== 'ok' && result.kind !== 'halted') || !isRecord(result.json)) return { finalized: false, status: result.kind, awaitingVerification: false };
  const status = reasonCode(result.json.status) ?? 'unknown';
  const inner = isRecord(result.json.result) ? result.json.result : {};
  const awaiting = Array.isArray(result.json.awaitingVerification) ? result.json.awaitingVerification.length > 0 : inner.awaitingVerification === true;
  return { finalized: status === 'finalized' && result.kind === 'ok', status, awaitingVerification: awaiting };
}

/** `ask` の選択肢。`keep-holding` は何も報告せず、スロットを保持したまま終了する。 */
export const COMPLETION_CHOICES = ['completed', 'failed', 'cancelled', 'keep-holding'] as const;
export type CompletionChoice = (typeof COMPLETION_CHOICES)[number];

/** タスクファイルの検証（引数として安全か）。 */
export function isSafeTaskFile(value: unknown): value is string {
  return isSafeArgValue(value);
}
