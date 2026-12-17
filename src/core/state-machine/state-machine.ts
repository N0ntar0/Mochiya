/**
 * 単調な状態機械（AO-004 §7 / AO-005 §7.1 / Phase 0 RG-HIGH-4a）。
 *
 * - Run・予約（Reservation）・ディスパッチ意図（DispatchIntent）の遷移表を持ち、表にない遷移はすべて拒否する。
 * - 終端状態からはどこへも遷移しない。`not-started` 照合や再起動復旧であっても、精算済み・解放済みの予約や
 *   照合済みの意図を再オープンしない（Phase 0 で `settled` 予約が `not-started` で再開された欠陥の回帰防止）。
 * - 同一状態への遷移も「遷移」ではないため拒否する（冪等な無変化は呼び出し側で判定する）。
 */
import type { DispatchIntentStatus, ReservationStatus, RunStatus } from '../contracts/schemas.ts';

// ---------------------------------------------------------------------------
// エラー
// ---------------------------------------------------------------------------

export type StateMachineName = 'run' | 'reservation' | 'dispatch_intent' | 'approval';

/** 遷移表にない遷移（終端からの再オープンを含む）。 */
export class InvalidStateTransitionError extends Error {
  readonly machine: StateMachineName;
  readonly from: string | null;
  readonly to: string;

  constructor(machine: StateMachineName, from: string | null, to: string) {
    super(`invalid ${machine} transition: ${from ?? '(none)'} -> ${to}`);
    this.name = 'InvalidStateTransitionError';
    this.machine = machine;
    this.from = from;
    this.to = to;
  }
}

export type TaskConcurrencyConflictReason = 'TASK_HAS_UNRESOLVED_ATTEMPT' | 'TASK_HAS_UNRESOLVED_INTENT';

/** 同一タスクに未解決の attempt / 意図があるのに、別の起動を記録しようとした（RG-HIGH-4b）。 */
export class TaskConcurrencyConflictError extends Error {
  readonly taskId: string;
  readonly reason: TaskConcurrencyConflictReason;

  constructor(taskId: string, reason: TaskConcurrencyConflictReason) {
    super(`task ${taskId} already has an unresolved attempt or dispatch intent (${reason})`);
    this.name = 'TaskConcurrencyConflictError';
    this.taskId = taskId;
    this.reason = reason;
  }
}

export type RetryLimitName = 'maxAttemptsPerTask' | 'maxModelSwitches' | 'maxSameFailureRetries';

/** 永続化された累積カウンタがポリシー上限を超える。 */
export class RetryLimitExceededError extends Error {
  readonly limit: RetryLimitName;

  constructor(limit: RetryLimitName, detail: string) {
    super(`retry limit exceeded (${limit}): ${detail}`);
    this.name = 'RetryLimitExceededError';
    this.limit = limit;
  }
}

// ---------------------------------------------------------------------------
// Run
// ---------------------------------------------------------------------------

const RUN_TERMINAL: ReadonlySet<RunStatus> = new Set<RunStatus>(['SUCCEEDED', 'CANCELLED', 'FAILED']);

/**
 * Run の遷移表。正常系は RECEIVED → ANALYZED → PLANNED → RESERVED → RUNNING → VERIFYING → SUCCEEDED。
 * `PAUSED` からの再開は必ず `REPLAN` を経由する（停止前の状態を推測して飛び越えない）。
 * G-RESULT の承認待ちは `VERIFYING` に留まって行う。
 */
const RUN_TRANSITIONS: Readonly<Record<RunStatus, readonly RunStatus[]>> = {
  RECEIVED: ['ANALYZED', 'PAUSED', 'CANCELLED', 'FAILED'],
  ANALYZED: ['PLANNED', 'PAUSED', 'CANCELLED', 'FAILED'],
  PLANNED: ['RESERVED', 'REPLAN', 'PAUSED', 'CANCELLED', 'FAILED'],
  RESERVED: ['RUNNING', 'REPLAN', 'PAUSED', 'CANCELLED', 'FAILED'],
  RUNNING: ['VERIFYING', 'REPLAN', 'PAUSED', 'CANCELLED', 'FAILED'],
  VERIFYING: ['SUCCEEDED', 'REPLAN', 'PAUSED', 'CANCELLED', 'FAILED'],
  REPLAN: ['ANALYZED', 'PLANNED', 'PAUSED', 'CANCELLED', 'FAILED'],
  PAUSED: ['REPLAN', 'CANCELLED', 'FAILED'],
  SUCCEEDED: [],
  CANCELLED: [],
  FAILED: [],
};

export function isTerminalRunStatus(status: RunStatus): boolean {
  return RUN_TERMINAL.has(status);
}

export function canTransitionRun(from: RunStatus, to: RunStatus): boolean {
  return RUN_TRANSITIONS[from].includes(to);
}

export function assertRunTransition(from: RunStatus, to: RunStatus): void {
  if (!canTransitionRun(from, to)) throw new InvalidStateTransitionError('run', from, to);
}

// ---------------------------------------------------------------------------
// 予約（AO-005 §7.1）
// ---------------------------------------------------------------------------

const RESERVATION_TERMINAL: ReadonlySet<ReservationStatus> = new Set<ReservationStatus>(['settled', 'released']);

const RESERVATION_TRANSITIONS: Readonly<Record<ReservationStatus, readonly ReservationStatus[]>> = {
  held: ['claimed', 'released'],
  claimed: ['active', 'unknown_outcome', 'released'],
  unknown_outcome: ['active', 'released'],
  active: ['settled'],
  settled: [],
  released: [],
};

export function isTerminalReservationStatus(status: ReservationStatus): boolean {
  return RESERVATION_TERMINAL.has(status);
}

/** `from` が null（予約なし）の場合は `held` の新規作成のみを許す。 */
export function canTransitionReservation(from: ReservationStatus | null, to: ReservationStatus): boolean {
  if (from === null) return to === 'held';
  return RESERVATION_TRANSITIONS[from].includes(to);
}

export function assertReservationTransition(from: ReservationStatus | null, to: ReservationStatus): void {
  if (!canTransitionReservation(from, to)) throw new InvalidStateTransitionError('reservation', from, to);
}

// ---------------------------------------------------------------------------
// ディスパッチ意図（write-ahead outbox）
// ---------------------------------------------------------------------------

const INTENT_TERMINAL: ReadonlySet<DispatchIntentStatus> = new Set<DispatchIntentStatus>([
  'RECONCILED_COMPLETED',
  'RECONCILED_FAILED',
  'CANCELLED',
]);

/** 未解決（同一タスクの排他ロックを保持し続ける）状態。 */
export const UNRESOLVED_DISPATCH_INTENT_STATUSES: readonly DispatchIntentStatus[] = [
  'INTENT_RECORDED',
  'DISPATCHED',
  'UNKNOWN_OUTCOME',
];

const INTENT_TRANSITIONS: Readonly<Record<DispatchIntentStatus, readonly DispatchIntentStatus[]>> = {
  INTENT_RECORDED: ['DISPATCHED', 'UNKNOWN_OUTCOME', 'CANCELLED'],
  DISPATCHED: ['RECONCILED_COMPLETED', 'RECONCILED_FAILED', 'UNKNOWN_OUTCOME', 'CANCELLED'],
  UNKNOWN_OUTCOME: ['DISPATCHED', 'RECONCILED_COMPLETED', 'RECONCILED_FAILED', 'CANCELLED'],
  RECONCILED_COMPLETED: [],
  RECONCILED_FAILED: [],
  CANCELLED: [],
};

export function isTerminalDispatchIntentStatus(status: DispatchIntentStatus): boolean {
  return INTENT_TERMINAL.has(status);
}

export function isUnresolvedDispatchIntentStatus(status: DispatchIntentStatus): boolean {
  return UNRESOLVED_DISPATCH_INTENT_STATUSES.includes(status);
}

export function canTransitionDispatchIntent(from: DispatchIntentStatus, to: DispatchIntentStatus): boolean {
  return INTENT_TRANSITIONS[from].includes(to);
}

export function assertDispatchIntentTransition(from: DispatchIntentStatus, to: DispatchIntentStatus): void {
  if (!canTransitionDispatchIntent(from, to)) throw new InvalidStateTransitionError('dispatch_intent', from, to);
}
