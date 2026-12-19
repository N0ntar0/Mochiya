/**
 * Controller の JSON 出力を Workflow が使う形へ解釈する純粋関数、冪等キー、永続スロットの貸与記録（lease）。
 *
 * 永続スロットの考え方（Phase 0 MED-1 の是正）:
 * - 同時実行の上限を数えて保持するのは **Controller の永続スロット**（`dispatch_task` で確保し、`report_result` で精算するまで保持）。
 *   T3 の `within(pool)` は起動呼び出しの入口を絞るだけで、子が走っている間は保持しない。
 * - Workflow は起動後に lease（どの Controller Run / Task / attempt がスロットを持つか）を `store` に記録し、
 *   精算（`report` が `finalized`）が確認できるまで `held` のままにする。run が cancel / stop / paused で終わっても
 *   `onEnd` が lease を残す（`orphaned`）ので、運用者が `mochiya report` で精算できる（docs/manual/workflows-guide.md）。
 *   例外: `resolve` の時点で attempt が終端かつ Controller の `status` でスロットの解放済みを確認できたときは、`report` を送らず `settled` にする（`settleReleasedLease`）。
 * - 子の終了を確認できないまま `report` を送ってもスロットは解放されない（Controller 側の設計）。ここでも解放済みとみなさない。
 */
import { createHash } from 'node:crypto';
import { isSafeArgValue } from './config.ts';
import type { ControllerOutcome } from './controller.ts';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Controller の識別子（`[A-Za-z0-9][A-Za-z0-9._:-]*`、200 文字以内）か。 */
export function isIdentifier(value: unknown): value is string {
  return typeof value === 'string' && value.length >= 1 && value.length <= 200 && /^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(value);
}

/** Controller が返す小文字ハイフン区切りの固定語彙（計画の結果・報告の状態・予約／書込みリースの拒否理由）。これ以外の小文字の文字列は通さない。 */
const KNOWN_LOWER_CODES: ReadonlySet<string> = new Set([
  'selected',
  'needs-approval',
  'paused',
  'stopped',
  'planned',
  'launched',
  'rejected',
  'finalized',
  'not-finalized',
  'found',
  'not-found',
  'error',
  'concurrency-exhausted',
  'writer-lease-held',
]);

/**
 * 理由コードとして保存・表示してよい固定語彙だけを通す: `UPPER_SNAKE`（実サービスの拒否コードの形、60 文字以内）か、上の既知の小文字語彙。
 * 自由文・パス・資格情報になり得る文字列（`sk-live-…` のような小文字とハイフンと数字の組、`/` や `=` を含むもの）は、形が似ていても通さない。
 */
function reasonCode(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  return /^[A-Z][A-Z0-9_]{1,59}$/.test(value) || KNOWN_LOWER_CODES.has(value) ? value : null;
}

/** 予約・スロット確保の拒否の詳細理由（`reasons`）から、既知の小文字語彙の最初の 1 件。 */
function firstKnownReason(value: unknown): string | null {
  if (!Array.isArray(value)) return null;
  for (const item of value) if (typeof item === 'string' && KNOWN_LOWER_CODES.has(item)) return item;
  return null;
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

/** Workflow 由来の決定的な Task ID（`task show` は呼ぶたびに別の taskId を採番するため、差し替えて step をまたいで一定にする）。 */
export function deriveTaskId(workflowRunId: string, index: number): string {
  const safe = workflowRunId.replace(/[^A-Za-z0-9._:-]/g, '-').slice(0, 120);
  return `mochiya-wf-task-${safe}-${index}`;
}

/**
 * 生成された taskId・冪等キー・Run ID を、Workflow の run id 由来の決定的な値へ差し替える。
 * step は再実行され得る（クラッシュ・resume・応答喪失後のやり直し）。Run / Task / 冪等キーが一定なら、応答が失われても
 * Controller の `status` で起動の有無を突き合わせられ、lease の対象（runId / taskId）を特定できる。
 */
export function withDerivedIds(input: GeneratedInput, workflowRunId: string, index: number): GeneratedInput {
  const taskId = deriveTaskId(workflowRunId, index);
  const analysis = isRecord(input.plan.analysis) ? input.plan.analysis : {};
  return {
    plan: { ...input.plan, runId: deriveControllerRunId(workflowRunId, index), analysis: { ...analysis, taskId } },
    packet: { ...input.packet, taskId },
    idempotencyKey: deriveIdempotencyKey(workflowRunId, index),
  };
}

/** キー順を固定した JSON（ダイジェスト用）。 */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (isRecord(value)) {
    return `{${Object.keys(value)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

/**
 * ダイジェストから外す、呼ぶたびに変わる値の**許可リスト**（`plan` 内のパス）。これ以外は、実行に影響し得る入力として全部ハッシュに含める
 * （`modifier` / `refreshQuota` / 見積り / 実行環境の Git 状態 / パケット全体。AO-011 R2-2）。
 * - `analysis.analysis.analyzedAt` と `environment.observedAt`: `task show` を呼んだ時刻。
 * - `environment.freeChildSlots`: ほかの子の起動で変わる空き数。起動可否は `run` 時に Controller が永続スロットで再検査する。
 * `taskId` / `runId` は Workflow の run id 由来の決定値へ差し替え済み（`withDerivedIds`）なので、そのまま含めてよい。
 */
const VOLATILE_PLAN_PATHS: ReadonlyArray<readonly string[]> = [
  ['analysis', 'analysis', 'analyzedAt'],
  ['environment', 'observedAt'],
  ['environment', 'freeChildSlots'],
];

/** `value` から `path` の値を除いた写しを返す（元は変えない。途中がレコードでなければそのまま）。 */
function withoutPath(value: unknown, path: readonly string[]): unknown {
  const [head, ...rest] = path;
  if (head === undefined || !isRecord(value) || !(head in value)) return value;
  if (rest.length === 0) return Object.fromEntries(Object.entries(value).filter(([k]) => k !== head));
  return { ...value, [head]: withoutPath(value[head], rest) };
}

/**
 * 承認した内容を特定するダイジェスト（正規化した `plan` 全体と `packet` 全体の SHA-256 先頭 32 桁）。
 * step の結果（耐久ジャーナル）へは目的文・パケット本体を保存せず、このダイジェストだけを残す。後続の step は `task show` を
 * 呼び直して同じダイジェストになることを確かめ、承認後にタスクファイル・Git 状態・実行に影響する設定が変わっていたら起動しない
 * （AO-011 R1-5 / R2-2）。除外するのは `VOLATILE_PLAN_PATHS` の許可リストだけで、新しい入力項目は既定でダイジェストに入る（fail-closed）。
 */
export function digestOf(input: GeneratedInput): string {
  const plan = VOLATILE_PLAN_PATHS.reduce<unknown>((acc, path) => withoutPath(acc, path), input.plan);
  return createHash('sha256').update(canonicalJson({ plan, packet: input.packet }), 'utf8').digest('hex').slice(0, 32);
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
  /**
   * 実行（`run`）へ進める計画か。**dry-run の応答は常に `dispatchable: false`**（実サービスは `selected && !dryRun` を起動可とする）なので、
   * 受理された dry-run の `selected` を「起動へ進める」と読む。実際の起動可否（スロット・使用量・実行先）は `run` 時に Controller が再検査する。
   */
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
  const notes = Array.isArray(body.notes) ? body.notes : [];
  // 計画モディファイア dry-run-only の計画は、実行しても起動されない（dry-run の応答とは別。notes で見分ける）
  const dryRunOnly = notes.includes('plan-modifier:dry-run-only');
  const wouldDispatch = body.dispatchable === true || (body.dryRun === true && !dryRunOnly);
  return {
    accepted,
    outcome,
    dispatchable: accepted && outcome === 'selected' && wouldDispatch,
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
  /**
   * 基盤側の一時的な失敗として、1 回だけ順次でやり直してよいか。タイムアウトと実行時エラー（終了コード 1・起動失敗）だけ。
   * 使い方の誤り・安全でない引数・出力不正・不明な失敗は、やり直しても同じ結果か、状態が分からないのでやり直さない（fail-closed）。
   */
  retryable: boolean;
}

const RUN_STATUSES: readonly string[] = ['launched', 'approval-required', 'paused', 'halted-route-mismatch', 'unknown-outcome', 'rejected'];

/** 基盤側の一時的な失敗か（タイムアウト、終了コード 1 の実行時エラー、起動失敗）。 */
function isRetryableInfrastructure(result: ControllerOutcome): boolean {
  if (result.kind === 'timeout') return true;
  return result.kind === 'error' && (result.exitCode === null || result.exitCode === 1);
}

/**
 * `run --json` の解釈。起動済み・実行先不一致で停止・結果不明（照合待ち）は、Controller がスロットと予約を保持するので
 * 「保持中の可能性あり」とする（安全側。解放済みとみなさない）。
 *
 * 同じ冪等キーでの再送: 実サービスは、同一要求なら `dispatch: { launched: false, duplicate: true, reason: IDEMPOTENCY_KEY_EXISTS, attempt }`、
 * 異なる要求（`run` は呼ぶたびに計画 ID を採番し直すので、通常はこちら）なら `IDEMPOTENCY_KEY_CONFLICT` を返す。どちらも「すでに起動している」
 * 意味なので、起動済み（attempt があれば `launched`、無ければ結果不明）として扱い、新規起動とも「スロットなし」とも読まない。
 */
export function interpretRun(result: ControllerOutcome, fallback: { runId: string | null; taskId: string | null } = { runId: null, taskId: null }): RunSummary {
  const none: RunSummary = { status: 'controller-error', slotMayBeHeld: false, runId: null, taskId: null, attemptId: null, reason: result.kind, retryable: isRetryableInfrastructure(result) };
  if (result.kind === 'timeout' || result.kind === 'bad-output') {
    // 応答が失われた: 起動したかもしれない。再実行の前に `status` で突き合わせる（呼び出し側）。
    return { ...none, slotMayBeHeld: true, runId: fallback.runId, taskId: fallback.taskId, reason: result.kind };
  }
  if ((result.kind !== 'ok' && result.kind !== 'halted') || !isRecord(result.json)) return none;
  const status = typeof result.json.status === 'string' && RUN_STATUSES.includes(result.json.status) ? (result.json.status as RunStatus) : null;
  if (status === null) return { ...none, retryable: false };
  const plan = isRecord(result.json.plan) ? result.json.plan : {};
  const dispatch = isRecord(result.json.dispatch) ? result.json.dispatch : {};
  const attempt = isRecord(dispatch.attempt) ? dispatch.attempt : {};
  const runId = isIdentifier(plan.runId) ? plan.runId : fallback.runId;
  const taskId = isIdentifier(plan.taskId) ? plan.taskId : fallback.taskId;
  const attemptId = isIdentifier(attempt.attemptId) ? attempt.attemptId : null;
  const dispatchReason = reasonCode(dispatch.reason);
  if (status === 'rejected' && dispatch.duplicate === true && dispatchReason === 'IDEMPOTENCY_KEY_EXISTS') {
    // 起動済みと読むのは、再送で返った attempt が `RUNNING` のときだけ（取消済み・計画段階・不明な attempt を起動済みにしない。R2-1）
    const running = attemptId !== null && attempt.status === 'RUNNING';
    return { status: running ? 'launched' : 'unknown-outcome', slotMayBeHeld: true, runId, taskId, attemptId: running ? attemptId : null, reason: running ? null : dispatchReason, retryable: false };
  }
  if (status === 'rejected' && dispatchReason === 'IDEMPOTENCY_KEY_CONFLICT') {
    return { status: 'unknown-outcome', slotMayBeHeld: true, runId, taskId, attemptId: null, reason: dispatchReason, retryable: false };
  }
  // 予約・スロット確保の拒否（`RESERVATION_REJECTED` / `CLAIM_REJECTED`）は、詳細理由（スロット不足 `concurrency-exhausted` など）があればそれを返す
  const detail = dispatchReason === 'RESERVATION_REJECTED' || dispatchReason === 'CLAIM_REJECTED' ? firstKnownReason(dispatch.reasons) : null;
  const reason = status === 'launched' ? null : (detail ?? dispatchReason ?? reasonCode(plan.reason) ?? reasonCode(plan.outcome));
  return {
    status,
    slotMayBeHeld: status === 'launched' || status === 'halted-route-mismatch' || status === 'unknown-outcome',
    runId,
    taskId,
    attemptId,
    reason,
    retryable: false,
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
  /** `orphaned` のとき、Workflow が終わった理由（`cancelled` / `stopped` など）。`settled` のときは、`report` を経ずに解放済みと確認した場合だけ `SLOT_RELEASED_CODE`、それ以外は null。 */
  endedWith: string | null;
}

/** `report` を送らずに、Controller の `status` でスロットの解放済みを確認して `settled` にした lease の `endedWith`（固定コード）。 */
export const SLOT_RELEASED_CODE = 'slot-released';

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

/**
 * `held` の lease が指す attempt がすでに終端で、Controller の永続スロットも解放済みなら、`settled`（`endedWith: SLOT_RELEASED_CODE`）にした lease を返す。
 * 子が終わり、運用者が Workflow の外で精算したなど、Workflow が `report` を送る前にスロットが無くなっていた場合に、lease が `held` → `orphaned` のまま残るのを防ぐ。
 * `report` は呼ばず、終了確認（`externalTerminationConfirmed`）も送らない: 確認するのは Controller の `status` だけ。
 *
 * fail-closed: 次のどれかなら null（lease は変えない）。
 * - lease が `held` でない（`settled` / `orphaned` は変えない）。
 * - attempt が終端でない（`bound` / `planned` / `unknown-outcome` / `ambiguous` / `none` / `unreadable`）。
 * - スロットが残っている、または `activeSlots` を読めない（`slotHeld`。不明は保持とみなす）。
 * - lease に束縛済みの attempt と、終端の attempt が別（別の attempt の解放を、この lease の解放と読まない）。
 */
export function settleReleasedLease(lease: Lease, binding: AttemptBinding): Lease | null {
  if (lease.state !== 'held' || binding.kind !== 'terminal' || binding.slotHeld) return null;
  if (lease.attemptId !== null && lease.attemptId !== binding.attemptId) return null;
  return { ...lease, attemptId: binding.attemptId, state: 'settled', endedWith: SLOT_RELEASED_CODE };
}

// ---------------------------------------------------------------------------
// 完了報告
// ---------------------------------------------------------------------------

/**
 * `status --json` の結果から、Task に属する attempt を特定した結果。
 * 「attempt がある」ことは「起動した」ことではない（起動前の確定拒否は `CANCELLED` の attempt を残し、スロットを解放する。AO-011 R2-1）。
 * 起動済みと読むのは、attempt が `RUNNING` で、対応する意図が `DISPATCHED` のときだけ。
 */
export type AttemptBinding =
  /** attempt が `RUNNING` で、対応する意図が `DISPATCHED`: 起動が確認できている。 */
  | { kind: 'bound'; attemptId: string }
  /** この Task の attempt も意図も無い（Run が無い場合を含む）。起動されていない。 */
  | { kind: 'none' }
  /** 複数の attempt がある、意図と attempt が食い違う、未知の状態。どれが対象か・起動したかを決められない。 */
  | { kind: 'ambiguous' }
  /** attempt が終端（`SUCCEEDED` / `FAILED` / `CANCELLED`）。起動前の拒否で取り消された場合を含む。`slotHeld` は Controller の永続スロットが残っているか（不明なら true）。 */
  | { kind: 'terminal'; attemptId: string; attemptStatus: string; slotHeld: boolean }
  /** attempt が `PLANNED`（意図は記録されたが、起動はまだ確認できていない）。 */
  | { kind: 'planned'; attemptId: string }
  /** attempt または意図が `UNKNOWN_OUTCOME`（応答喪失。照合を待つ）。 */
  | { kind: 'unknown-outcome'; attemptId: string }
  /** `status` を読めなかった。起動の有無を決められない（`retryable` はタイムアウト・実行時エラー）。 */
  | { kind: 'unreadable'; retryable: boolean };

const TERMINAL_ATTEMPT_STATUSES: ReadonlySet<string> = new Set(['SUCCEEDED', 'FAILED', 'CANCELLED']);
const UNRESOLVED_INTENT_STATUSES: ReadonlySet<string> = new Set(['INTENT_RECORDED', 'DISPATCHED', 'UNKNOWN_OUTCOME']);

/**
 * `status --json`（`{ status: 'found', attempts, unresolvedIntents, result: { dispatchIntents, activeSlots }, ... }` / Run 不明は
 * `{ status: 'not-found' }` で終了コード 3）から、対象 Task の attempt を**ちょうど 1 件に特定できたときだけ**状態を読む。
 * 最新の ordinal を推測で選ばない（別の attempt を終了済みとして精算してしまう: AO-011 R1-6）。
 *
 * 状態（実サービスの語彙: attempt `PLANNED | RUNNING | SUCCEEDED | FAILED | CANCELLED | UNKNOWN_OUTCOME`、
 * 意図 `INTENT_RECORDED | DISPATCHED | UNKNOWN_OUTCOME | RECONCILED_* | CANCELLED`）ごとに分け、どれも**再起動の根拠にしない**:
 * - `RUNNING` + 意図 `DISPATCHED` だけが `bound`（起動済み）。意図が無い・別の状態なら `ambiguous`（fail-closed）。
 * - 終端は `terminal`（未起動・取消・完了のどれでも、同じ Task を黙って再起動しない）。未解決の意図が残るなら `ambiguous`。
 * - `PLANNED` は `planned`、`UNKNOWN_OUTCOME` は `unknown-outcome`。
 */
export function bindAttemptFromStatus(result: ControllerOutcome, taskId: string): AttemptBinding {
  if (result.kind === 'halted' && isRecord(result.json) && result.json.status === 'not-found') return { kind: 'none' };
  if (result.kind !== 'ok' || !isRecord(result.json) || result.json.status !== 'found' || !Array.isArray(result.json.attempts)) {
    return { kind: 'unreadable', retryable: isRetryableInfrastructure(result) };
  }
  const attempts = result.json.attempts.filter((a): a is Record<string, unknown> => isRecord(a) && a.taskId === taskId);
  const detail = isRecord(result.json.result) ? result.json.result : {};
  // 全状態の意図（`result.dispatchIntents`）を優先し、無ければ未解決の意図の要約（`unresolvedIntents`）だけを使う
  const intentSource = Array.isArray(detail.dispatchIntents) ? detail.dispatchIntents : Array.isArray(result.json.unresolvedIntents) ? result.json.unresolvedIntents : [];
  const intents = intentSource.filter((i): i is Record<string, unknown> => isRecord(i) && i.taskId === taskId);
  if (attempts.length === 0 && intents.length === 0) return { kind: 'none' };
  const only = attempts[0];
  if (attempts.length !== 1 || only === undefined || !isIdentifier(only.attemptId)) return { kind: 'ambiguous' };
  const attemptId = only.attemptId;
  if (intents.some((i) => i.attemptId !== attemptId)) return { kind: 'ambiguous' };
  const intentStatuses = intents.map((i) => (typeof i.status === 'string' ? i.status : ''));
  const attemptStatus = typeof only.status === 'string' ? only.status : '';

  if (attemptStatus === 'RUNNING') {
    return intentStatuses.length === 1 && intentStatuses[0] === 'DISPATCHED' ? { kind: 'bound', attemptId } : { kind: 'ambiguous' };
  }
  if (attemptStatus === 'PLANNED') return { kind: 'planned', attemptId };
  if (attemptStatus === 'UNKNOWN_OUTCOME') return { kind: 'unknown-outcome', attemptId };
  if (TERMINAL_ATTEMPT_STATUSES.has(attemptStatus)) {
    if (intentStatuses.some((s) => UNRESOLVED_INTENT_STATUSES.has(s))) return { kind: 'ambiguous' };
    const slots = Array.isArray(detail.activeSlots) ? detail.activeSlots : null;
    // 形の読めない要素（taskId が識別子でない）が 1 つでもあれば、対象のスロットが無いとは言えないので保持とみなす（fail-closed）
    const slotHeld = slots === null ? true : slots.some((slot) => !isRecord(slot) || !isIdentifier(slot.taskId) || slot.taskId === taskId);
    return { kind: 'terminal', attemptId, attemptStatus, slotHeld };
  }
  return { kind: 'ambiguous' };
}

export type AttemptCheck = 'ok' | 'attempt-missing' | 'attempt-changed' | 'status-unavailable';

/**
 * 運用者が終了を確認した attempt（`ask` の前に束縛した ID）が、報告の直前にも同じ Task の**最新の** attempt であることを確かめる。
 * 確認後に新しい attempt（再起動・フェイルオーバー）が現れていたら、確認の対象と別のものを精算しないよう `attempt-changed` で止める。
 */
export function checkBoundAttempt(result: ControllerOutcome, taskId: string, attemptId: string): AttemptCheck {
  if (result.kind !== 'ok' || !isRecord(result.json) || result.json.status !== 'found' || !Array.isArray(result.json.attempts)) return 'status-unavailable';
  const mine = result.json.attempts.filter((a): a is Record<string, unknown> => isRecord(a) && a.taskId === taskId);
  const bound = mine.find((a) => a.attemptId === attemptId);
  if (bound === undefined) return 'attempt-missing';
  const ordinal = typeof bound.ordinal === 'number' ? bound.ordinal : 0;
  return mine.some((a) => a !== bound && (typeof a.ordinal === 'number' ? a.ordinal : 0) >= ordinal) ? 'attempt-changed' : 'ok';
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
