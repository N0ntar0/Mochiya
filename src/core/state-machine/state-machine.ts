/**
 * 単調な状態機械（AO-004 §7 / AO-005 §7.1 / Phase 0 RG-HIGH-4a）。
 *
 * - Run・Task・Attempt・予約（Reservation）・ディスパッチ意図（DispatchIntent）の遷移表を持ち、表にない遷移はすべて拒否する。
 * - 終端状態からはどこへも遷移しない。`not-started` 照合や再起動復旧であっても、精算済み・解放済みの予約や
 *   照合済みの意図を再オープンしない（Phase 0 で `settled` 予約が `not-started` で再開された欠陥の回帰防止）。
 * - 同一状態への遷移も「遷移」ではないため拒否する（冪等な無変化は呼び出し側で判定する）。
 */
import type { AttemptStatus, DispatchIntentStatus, ReservationStatus, RunStatus, TaskStatus } from '../contracts/schemas.ts';

// ---------------------------------------------------------------------------
// エラー
// ---------------------------------------------------------------------------

export type StateMachineName = 'run' | 'task' | 'attempt' | 'reservation' | 'dispatch_intent' | 'approval';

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

export type TaskConcurrencyConflictReason =
  | 'TASK_HAS_UNRESOLVED_ATTEMPT'
  | 'TASK_HAS_UNRESOLVED_INTENT'
  | 'TASK_HAS_UNRESOLVED_RESERVATION';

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

/** ディスパッチを受け付けてよい Run の状態。`PAUSED` と終端は拒否する。 */
const RUN_DISPATCHABLE: ReadonlySet<RunStatus> = new Set<RunStatus>(['PLANNED', 'RESERVED', 'RUNNING', 'REPLAN']);

export function isDispatchableRunStatus(status: RunStatus): boolean {
  return RUN_DISPATCHABLE.has(status);
}

// ---------------------------------------------------------------------------
// Task
// ---------------------------------------------------------------------------

const TASK_TERMINAL: ReadonlySet<TaskStatus> = new Set<TaskStatus>(['SUCCEEDED', 'CANCELLED', 'FAILED']);

/**
 * Task の遷移表。PENDING → RUNNING → SUCCEEDED が正常系。`PAUSED` からは PENDING / RUNNING へ再開できる。
 * 終端（SUCCEEDED / CANCELLED / FAILED）からはどこへも遷移しない。
 */
const TASK_TRANSITIONS: Readonly<Record<TaskStatus, readonly TaskStatus[]>> = {
  PENDING: ['RUNNING', 'PAUSED', 'CANCELLED', 'FAILED'],
  RUNNING: ['SUCCEEDED', 'PAUSED', 'CANCELLED', 'FAILED'],
  PAUSED: ['PENDING', 'RUNNING', 'CANCELLED', 'FAILED'],
  SUCCEEDED: [],
  CANCELLED: [],
  FAILED: [],
};

/** ディスパッチを受け付けてよい Task の状態。 */
const TASK_DISPATCHABLE: ReadonlySet<TaskStatus> = new Set<TaskStatus>(['PENDING', 'RUNNING']);

export function isTerminalTaskStatus(status: TaskStatus): boolean {
  return TASK_TERMINAL.has(status);
}

export function isDispatchableTaskStatus(status: TaskStatus): boolean {
  return TASK_DISPATCHABLE.has(status);
}

export function canTransitionTask(from: TaskStatus, to: TaskStatus): boolean {
  return TASK_TRANSITIONS[from].includes(to);
}

export function assertTaskTransition(from: TaskStatus, to: TaskStatus): void {
  if (!canTransitionTask(from, to)) throw new InvalidStateTransitionError('task', from, to);
}

// ---------------------------------------------------------------------------
// Attempt
// ---------------------------------------------------------------------------

const ATTEMPT_TERMINAL: ReadonlySet<AttemptStatus> = new Set<AttemptStatus>(['SUCCEEDED', 'FAILED', 'CANCELLED']);

/**
 * Attempt の遷移表。PLANNED → RUNNING → SUCCEEDED | FAILED | CANCELLED。応答喪失は UNKNOWN_OUTCOME を経由して
 * 照合で確定する。終端（SUCCEEDED / FAILED / CANCELLED）は再オープンしない。
 */
const ATTEMPT_TRANSITIONS: Readonly<Record<AttemptStatus, readonly AttemptStatus[]>> = {
  PLANNED: ['RUNNING', 'UNKNOWN_OUTCOME', 'SUCCEEDED', 'FAILED', 'CANCELLED'],
  RUNNING: ['UNKNOWN_OUTCOME', 'SUCCEEDED', 'FAILED', 'CANCELLED'],
  UNKNOWN_OUTCOME: ['RUNNING', 'SUCCEEDED', 'FAILED', 'CANCELLED'],
  SUCCEEDED: [],
  FAILED: [],
  CANCELLED: [],
};

export function isTerminalAttemptStatus(status: AttemptStatus): boolean {
  return ATTEMPT_TERMINAL.has(status);
}

export function canTransitionAttempt(from: AttemptStatus, to: AttemptStatus): boolean {
  return ATTEMPT_TRANSITIONS[from].includes(to);
}

export function assertAttemptTransition(from: AttemptStatus, to: AttemptStatus): void {
  if (!canTransitionAttempt(from, to)) throw new InvalidStateTransitionError('attempt', from, to);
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

/** 未精算・未解放の予約（`held` / `claimed` / `active` / `unknown_outcome`）であるか。AO-005 §7.1 の同一タスク 1 件制限に使う。 */
export function isUnresolvedReservationStatus(status: ReservationStatus | null): boolean {
  return status !== null && !RESERVATION_TERMINAL.has(status);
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
