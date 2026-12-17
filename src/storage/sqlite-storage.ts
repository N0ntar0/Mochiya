/**
 * `Storage` ポートの SQLite 実装（`node:sqlite` の `DatabaseSync`）。
 *
 * 永続化境界の原則（Phase 0 HIGH-6 / Phase 1 H1–H3 / RG-HIGH-4）:
 * - ホワイトリスト保存: 各リポジトリは明示した列だけを書く。渡されたオブジェクトに生の stderr や
 *   任意のエラーオブジェクトが付いていても、列に対応しないプロパティは SQLite に到達しない。
 * - 伏せ字化: 自由文の列・JSON 列はすべて `redactText` / `redactValue` を通してから書く。
 *   識別子の列は伏せ字化すると一意性が壊れるため、伏せ字化で変化する値（秘密値・UUID・パス等を含む ID）を拒否する。
 * - 冪等キー: 生キーのハッシュ化は Controller 境界で 1 回だけ行う。ストレージはハッシュ済みの `idk_<32 hex>` だけを
 *   受け付け（再ハッシュしない）、生の文字列は書込み・検索とも拒否する。列にも同じ形式の CHECK を置く。
 * - 排他: 同一タスクの未解決 attempt / 未解決ディスパッチ意図は、部分 UNIQUE インデックスで SQLite 自身が拒否する。
 * - 単調性: リポジトリで遷移表を検査し、さらにトリガーで終端状態の再オープン・`ended_at` の変更・
 *   累積カウンタ（`internal_retry_count` / `replan_count`）の減少を拒否する（二重の防御）。
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { DatabaseSync } from 'node:sqlite';
import type { SQLInputValue, SQLOutputValue } from 'node:sqlite';
import type { z } from 'zod';
import type {
  ApprovalRepository,
  AttemptRepository,
  CheckpointRepository,
  DecisionRepository,
  DispatchIntentRepository,
  RunRepository,
  Storage,
  TaskRepository,
} from '../core/contracts/ports.ts';
import {
  ApprovalGateIdSchema,
  ApprovalRecordSchema,
  AttemptRecordSchema,
  AttemptStatusSchema,
  CheckpointRecordSchema,
  DecisionRecordSchema,
  DispatchIntentRecordSchema,
  DispatchIntentStatusSchema,
  ExecutionModeSchema,
  FailureKindSchema,
  ReservationStatusSchema,
  RunRecordSchema,
  RunStatusSchema,
  SkillModifierSchema,
  TaskRecordSchema,
  TaskStatusSchema,
} from '../core/contracts/schemas.ts';
import type {
  ApprovalRecord,
  AttemptRecord,
  CheckpointRecord,
  DecisionRecord,
  DispatchIntentRecord,
  DispatchIntentStatus,
  ReservationStatus,
  RunRecord,
  RunStatus,
  TaskRecord,
} from '../core/contracts/schemas.ts';
import { isIdempotencyKeyHash, isSensitiveKey, redactText, redactValue } from '../core/redaction/redact.ts';
import {
  InvalidStateTransitionError,
  TaskConcurrencyConflictError,
  assertAttemptTransition,
  assertDispatchIntentTransition,
  assertReservationTransition,
  assertRunTransition,
  assertTaskTransition,
} from '../core/state-machine/state-machine.ts';

// ---------------------------------------------------------------------------
// エラー
// ---------------------------------------------------------------------------

/** 永続化前の検証に失敗した。メッセージには入力値を含めない（秘密値を例外経由で漏らさない）。 */
export class StorageValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StorageValidationError';
  }
}

/** 同じ冪等キー（ハッシュ）の意図が既に存在する。 */
export class DuplicateIdempotencyKeyError extends Error {
  constructor() {
    super('dispatch intent with the same idempotency key already exists');
    this.name = 'DuplicateIdempotencyKeyError';
  }
}

// ---------------------------------------------------------------------------
// スキーマ
// ---------------------------------------------------------------------------


/** Zod の列挙から SQL の `IN (...)` リストを作る（列挙値は固定の識別子のみ）。 */
function sqlList(values: readonly string[]): string {
  return values.map((v) => `'${v.replace(/'/g, "''")}'`).join(', ');
}

const UNRESOLVED_INTENTS = sqlList(['INTENT_RECORDED', 'DISPATCHED', 'UNKNOWN_OUTCOME']);
const TERMINAL_INTENTS = sqlList(['RECONCILED_COMPLETED', 'RECONCILED_FAILED', 'CANCELLED']);
const TERMINAL_TASKS = sqlList(['SUCCEEDED', 'CANCELLED', 'FAILED']);
const TERMINAL_ATTEMPTS = sqlList(['SUCCEEDED', 'FAILED', 'CANCELLED']);

const SCHEMA_V1 = `
CREATE TABLE IF NOT EXISTS runs (
  run_id          TEXT PRIMARY KEY,
  status          TEXT NOT NULL CHECK (status IN (${sqlList(RunStatusSchema.options)})),
  modifier        TEXT NOT NULL CHECK (modifier IN (${sqlList(SkillModifierSchema.options)})),
  mode            TEXT CHECK (mode IS NULL OR mode IN (${sqlList(ExecutionModeSchema.options)})),
  policy_version  INTEGER NOT NULL,
  catalog_version TEXT,
  replan_count    INTEGER NOT NULL DEFAULT 0,
  summary         TEXT,
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS tasks (
  task_id    TEXT PRIMARY KEY,
  run_id     TEXT NOT NULL REFERENCES runs(run_id),
  unit_id    TEXT,
  objective  TEXT NOT NULL,
  status     TEXT NOT NULL CHECK (status IN (${sqlList(TaskStatusSchema.options)})),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS attempts (
  attempt_id           TEXT PRIMARY KEY,
  run_id               TEXT NOT NULL REFERENCES runs(run_id),
  task_id              TEXT NOT NULL REFERENCES tasks(task_id),
  ordinal              INTEGER NOT NULL CHECK (ordinal >= 1),
  route_id             TEXT,
  status               TEXT NOT NULL CHECK (status IN (${sqlList(AttemptStatusSchema.options)})),
  reservation_status   TEXT CHECK (reservation_status IS NULL OR reservation_status IN (${sqlList(ReservationStatusSchema.options)})),
  failure_kind         TEXT CHECK (failure_kind IS NULL OR failure_kind IN (${sqlList(FailureKindSchema.options)})),
  internal_retry_count INTEGER NOT NULL DEFAULT 0 CHECK (internal_retry_count >= 0),
  started_at           TEXT,
  ended_at             TEXT,
  UNIQUE (task_id, ordinal)
) STRICT;

-- RG-HIGH-4b: 同一タスクで終了していない attempt は高々 1 件
CREATE UNIQUE INDEX IF NOT EXISTS attempts_one_unresolved_per_task
  ON attempts(task_id) WHERE ended_at IS NULL;

CREATE TABLE IF NOT EXISTS dispatch_intents (
  intent_id            TEXT PRIMARY KEY,
  idempotency_key_hash TEXT NOT NULL UNIQUE CHECK (
    length(idempotency_key_hash) = 36
    AND substr(idempotency_key_hash, 1, 4) = 'idk_'
    AND substr(idempotency_key_hash, 5) NOT GLOB '*[^0-9a-f]*'
  ),
  run_id               TEXT NOT NULL REFERENCES runs(run_id),
  task_id              TEXT NOT NULL REFERENCES tasks(task_id),
  attempt_id           TEXT NOT NULL REFERENCES attempts(attempt_id),
  route_id             TEXT NOT NULL,
  status               TEXT NOT NULL CHECK (status IN (${sqlList(DispatchIntentStatusSchema.options)})),
  external_run_id      TEXT,
  created_at           TEXT NOT NULL,
  updated_at           TEXT NOT NULL
) STRICT;

-- RG-HIGH-4b: 冪等キーが異なっても、同一タスクの未解決意図は高々 1 件
CREATE UNIQUE INDEX IF NOT EXISTS dispatch_intents_one_unresolved_per_task
  ON dispatch_intents(task_id) WHERE status IN (${UNRESOLVED_INTENTS});

CREATE INDEX IF NOT EXISTS dispatch_intents_by_status ON dispatch_intents(status);

CREATE TABLE IF NOT EXISTS decisions (
  decision_id TEXT PRIMARY KEY,
  run_id      TEXT NOT NULL REFERENCES runs(run_id),
  task_id     TEXT NOT NULL,
  attempt_id  TEXT,
  decided_at  TEXT NOT NULL,
  outcome     TEXT NOT NULL CHECK (outcome IN ('selected', 'paused', 'needs-approval')),
  summary     TEXT NOT NULL,
  record_json TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS checkpoints (
  checkpoint_id TEXT PRIMARY KEY,
  run_id        TEXT NOT NULL REFERENCES runs(run_id),
  task_id       TEXT,
  reason        TEXT NOT NULL,
  from_mode     TEXT CHECK (from_mode IS NULL OR from_mode IN (${sqlList(ExecutionModeSchema.options)})),
  to_mode       TEXT CHECK (to_mode IS NULL OR to_mode IN (${sqlList(ExecutionModeSchema.options)})),
  summary       TEXT NOT NULL,
  created_at    TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS approvals (
  approval_id  TEXT PRIMARY KEY,
  run_id       TEXT NOT NULL REFERENCES runs(run_id),
  gate         TEXT NOT NULL CHECK (gate IN (${sqlList(ApprovalGateIdSchema.options)})),
  status       TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'rejected')),
  requested_at TEXT NOT NULL,
  decided_at   TEXT,
  note         TEXT
) STRICT;

-- RG-HIGH-4a: 終端状態の再オープンを SQLite 側でも拒否する
CREATE TRIGGER IF NOT EXISTS runs_no_terminal_reopen
BEFORE UPDATE OF status ON runs
WHEN OLD.status IN ('SUCCEEDED', 'CANCELLED', 'FAILED') AND NEW.status IS NOT OLD.status
BEGIN SELECT RAISE(ABORT, 'terminal run cannot be reopened'); END;

CREATE TRIGGER IF NOT EXISTS dispatch_intents_no_terminal_reopen
BEFORE UPDATE OF status ON dispatch_intents
WHEN OLD.status IN (${TERMINAL_INTENTS}) AND NEW.status IS NOT OLD.status
BEGIN SELECT RAISE(ABORT, 'terminal dispatch intent cannot be reopened'); END;

CREATE TRIGGER IF NOT EXISTS dispatch_intents_hash_immutable
BEFORE UPDATE OF idempotency_key_hash ON dispatch_intents
WHEN NEW.idempotency_key_hash IS NOT OLD.idempotency_key_hash
BEGIN SELECT RAISE(ABORT, 'idempotency key hash is immutable'); END;

CREATE TRIGGER IF NOT EXISTS attempts_no_terminal_reservation_reopen
BEFORE UPDATE OF reservation_status ON attempts
WHEN OLD.reservation_status IN ('settled', 'released') AND NEW.reservation_status IS NOT OLD.reservation_status
BEGIN SELECT RAISE(ABORT, 'terminal reservation cannot be reopened'); END;

CREATE TRIGGER IF NOT EXISTS attempts_no_reopen
BEFORE UPDATE OF ended_at ON attempts
WHEN OLD.ended_at IS NOT NULL AND NEW.ended_at IS NULL
BEGIN SELECT RAISE(ABORT, 'finished attempt cannot be reopened'); END;
`;

/** v2（H5 / H6）: Task・Attempt の終端と累積カウンタの単調性を SQLite 側でも強制する。 */
const SCHEMA_V2 = `
CREATE TRIGGER IF NOT EXISTS tasks_no_terminal_reopen
BEFORE UPDATE OF status ON tasks
WHEN OLD.status IN (${TERMINAL_TASKS}) AND NEW.status IS NOT OLD.status
BEGIN SELECT RAISE(ABORT, 'terminal task cannot be reopened'); END;

CREATE TRIGGER IF NOT EXISTS attempts_no_terminal_status_reopen
BEFORE UPDATE OF status ON attempts
WHEN OLD.status IN (${TERMINAL_ATTEMPTS}) AND NEW.status IS NOT OLD.status
BEGIN SELECT RAISE(ABORT, 'terminal attempt cannot be reopened'); END;

CREATE TRIGGER IF NOT EXISTS attempts_ended_at_immutable
BEFORE UPDATE OF ended_at ON attempts
WHEN OLD.ended_at IS NOT NULL AND NEW.ended_at IS NOT OLD.ended_at
BEGIN SELECT RAISE(ABORT, 'attempt ended_at is immutable once set'); END;

CREATE TRIGGER IF NOT EXISTS attempts_failure_kind_immutable_after_end
BEFORE UPDATE OF failure_kind ON attempts
WHEN OLD.ended_at IS NOT NULL AND NEW.failure_kind IS NOT OLD.failure_kind
BEGIN SELECT RAISE(ABORT, 'failure kind of a finished attempt is immutable'); END;

CREATE TRIGGER IF NOT EXISTS attempts_internal_retry_count_monotonic
BEFORE UPDATE OF internal_retry_count ON attempts
WHEN NEW.internal_retry_count < OLD.internal_retry_count
BEGIN SELECT RAISE(ABORT, 'internal retry count cannot decrease'); END;

CREATE TRIGGER IF NOT EXISTS runs_replan_count_monotonic
BEFORE UPDATE OF replan_count ON runs
WHEN NEW.replan_count < OLD.replan_count
BEGIN SELECT RAISE(ABORT, 'replan count cannot decrease'); END;
`;

/** v3（HIGH-2 / HIGH-4）: 未精算予約の同一タスク排他と経路履歴の不変性を SQLite 側でも強制する。 */
const SCHEMA_V3 = `
CREATE UNIQUE INDEX IF NOT EXISTS attempts_one_unresolved_reservation_per_task
  ON attempts(task_id)
  WHERE reservation_status IS NOT NULL AND reservation_status NOT IN ('settled', 'released');

CREATE TRIGGER IF NOT EXISTS attempts_route_id_immutable
BEFORE UPDATE OF route_id ON attempts
WHEN (OLD.route_id IS NOT NULL OR OLD.ended_at IS NOT NULL) AND NEW.route_id IS NOT OLD.route_id
BEGIN SELECT RAISE(ABORT, 'attempt route_id is immutable once set'); END;

CREATE TRIGGER IF NOT EXISTS dispatch_intents_route_id_immutable
BEFORE UPDATE OF route_id ON dispatch_intents
WHEN NEW.route_id IS NOT OLD.route_id
BEGIN SELECT RAISE(ABORT, 'dispatch intent route_id is immutable'); END;
`;

/** v4（HIGH-2）: 未終了 attempt と未精算予約の同一タスク排他を単一部分 UNIQUE へ統合し、終了済み attempt への新規予約付与を禁止する。 */
const SCHEMA_V4 = `
DROP INDEX IF EXISTS attempts_one_unresolved_per_task;
DROP INDEX IF EXISTS attempts_one_unresolved_reservation_per_task;

CREATE UNIQUE INDEX IF NOT EXISTS attempts_one_active_or_unsettled_per_task
  ON attempts(task_id)
  WHERE ended_at IS NULL
     OR (reservation_status IS NOT NULL AND reservation_status NOT IN ('settled', 'released'));

CREATE TRIGGER IF NOT EXISTS attempts_no_new_reservation_after_end
BEFORE UPDATE OF reservation_status ON attempts
WHEN (OLD.ended_at IS NOT NULL OR OLD.status IN (${TERMINAL_ATTEMPTS}))
  AND OLD.reservation_status IS NULL
  AND NEW.reservation_status IS NOT NULL
BEGIN SELECT RAISE(ABORT, 'cannot attach a new reservation to a finished attempt'); END;
`;

/** v5（R5 INFO）: 単一 UPDATE による同時終了＋新規予約付与（OLD/NEW 両方）も SQLite トリガーで拒否する。 */
const SCHEMA_V5 = `
DROP TRIGGER IF EXISTS attempts_no_new_reservation_after_end;

CREATE TRIGGER IF NOT EXISTS attempts_no_new_reservation_after_end
BEFORE UPDATE OF reservation_status ON attempts
WHEN (
    OLD.ended_at IS NOT NULL
    OR NEW.ended_at IS NOT NULL
    OR OLD.status IN (${TERMINAL_ATTEMPTS})
    OR NEW.status IN (${TERMINAL_ATTEMPTS})
  )
  AND OLD.reservation_status IS NULL
  AND NEW.reservation_status IS NOT NULL
BEGIN SELECT RAISE(ABORT, 'cannot attach a new reservation to a finished attempt'); END;
`;

const MIGRATIONS: readonly { version: number; sql: string }[] = [
  { version: 1, sql: SCHEMA_V1 },
  { version: 2, sql: SCHEMA_V2 },
  { version: 3, sql: SCHEMA_V3 },
  { version: 4, sql: SCHEMA_V4 },
  { version: 5, sql: SCHEMA_V5 },
];

interface TransactionAsyncContext {
  storage: SqliteStorage;
  parent: TransactionAsyncContext | undefined;
  abortedAsync: boolean;
}

const txAsyncContext = new AsyncLocalStorage<TransactionAsyncContext>();

/** 秘密値の非残留を検査する対象（全ドメインテーブル）。 */
export const DOMAIN_TABLES = [
  'runs',
  'tasks',
  'attempts',
  'dispatch_intents',
  'decisions',
  'checkpoints',
  'approvals',
] as const;
export type DomainTable = (typeof DOMAIN_TABLES)[number];

// ---------------------------------------------------------------------------
// 値の整形（永続化境界）
// ---------------------------------------------------------------------------

type Row = Record<string, SQLOutputValue>;

/**
 * 識別子として保存してよい値か検査する。伏せ字化で変化する値（秘密値・UUID・個人パス等を含む）は
 * 伏せ字化すると衝突・検索不能になるため、保存せずに拒否する。
 */
function safeId(value: unknown, field: string): string {
  if (typeof value !== 'string' || value === '' || value.length > 200 || /[\r\n\t]/.test(value)) {
    throw new StorageValidationError(`${field} must be a non-empty single-line identifier`);
  }
  if (redactText(value) !== value) {
    throw new StorageValidationError(`${field} contains a value that must not be persisted as an identifier`);
  }
  return value;
}

function safeIdOrNull(value: unknown, field: string): string | null {
  return value === null || value === undefined ? null : safeId(value, field);
}

function safeText(value: string): string {
  return redactText(value);
}

function safeTextOrNull(value: string | null | undefined): string | null {
  return value === null || value === undefined ? null : redactText(value);
}

/**
 * ハッシュ済みの冪等キー（`idk_<32 hex>`）だけを受け付ける。ストレージでは再ハッシュせず、生キーは拒否する（H2）。
 * 例外メッセージには入力値を含めない。
 */
function requireIdempotencyKeyHash(value: unknown): string {
  if (typeof value !== 'string' || !isIdempotencyKeyHash(value)) {
    throw new StorageValidationError('idempotencyKeyHash must be a pre-hashed idk_<32 hex> value (raw keys are rejected)');
  }
  return value;
}

/**
 * 数値マップ（`Record<string, number>`）から秘密キー名の項目を落とし、残りのキー名を伏せ字化する。
 * 数値を `"[REDACTED]"` に置き換えるとスキーマ（数値）に反するため、値ではなく項目ごと除く（M4）。
 */
function sanitizeNumericMap(map: Readonly<Record<string, number>>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [key, value] of Object.entries(map)) {
    if (isSensitiveKey(key)) continue;
    Object.defineProperty(out, redactText(key), { value, enumerable: true, writable: true, configurable: true });
  }
  return out;
}

/** Zod 検証。失敗時は入力値を含まないメッセージ（パスとコードのみ）で例外にする。 */
function validate<T>(schema: z.ZodType<T>, value: unknown, label: string): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    const where = parsed.error.issues.map((i) => `${i.path.join('.') || '(root)'}:${i.code}`).join(', ');
    throw new StorageValidationError(`invalid ${label} (${where})`);
  }
  return parsed.data;
}

function str(row: Row, column: string): string {
  const value = row[column];
  if (typeof value !== 'string') throw new StorageValidationError(`unexpected value in column ${column}`);
  return value;
}

function strOrNull(row: Row, column: string): string | null {
  const value = row[column];
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string') throw new StorageValidationError(`unexpected value in column ${column}`);
  return value;
}

function int(row: Row, column: string): number {
  const value = row[column];
  if (typeof value === 'number') return value;
  if (typeof value === 'bigint') return Number(value);
  throw new StorageValidationError(`unexpected value in column ${column}`);
}

/** SQLite の制約違反（UNIQUE）を判定する。 */
function uniqueViolationOn(error: unknown, target: string): boolean {
  return error instanceof Error && error.message.includes(`UNIQUE constraint failed: ${target}`);
}

// ---------------------------------------------------------------------------
// 行 ↔ レコード
// ---------------------------------------------------------------------------

function toRun(row: Row): RunRecord {
  return {
    runId: str(row, 'run_id'),
    status: str(row, 'status') as RunStatus,
    modifier: str(row, 'modifier') as RunRecord['modifier'],
    mode: strOrNull(row, 'mode') as RunRecord['mode'],
    policyVersion: int(row, 'policy_version'),
    catalogVersion: strOrNull(row, 'catalog_version'),
    replanCount: int(row, 'replan_count'),
    summary: strOrNull(row, 'summary'),
    createdAt: str(row, 'created_at'),
    updatedAt: str(row, 'updated_at'),
  };
}

function toTask(row: Row): TaskRecord {
  return {
    taskId: str(row, 'task_id'),
    runId: str(row, 'run_id'),
    unitId: strOrNull(row, 'unit_id'),
    objective: str(row, 'objective'),
    status: str(row, 'status') as TaskRecord['status'],
    createdAt: str(row, 'created_at'),
    updatedAt: str(row, 'updated_at'),
  };
}

function toAttempt(row: Row): AttemptRecord {
  return {
    attemptId: str(row, 'attempt_id'),
    runId: str(row, 'run_id'),
    taskId: str(row, 'task_id'),
    ordinal: int(row, 'ordinal'),
    routeId: strOrNull(row, 'route_id'),
    status: str(row, 'status') as AttemptRecord['status'],
    reservationStatus: strOrNull(row, 'reservation_status') as ReservationStatus | null,
    failureKind: strOrNull(row, 'failure_kind') as AttemptRecord['failureKind'],
    internalRetryCount: int(row, 'internal_retry_count'),
    startedAt: strOrNull(row, 'started_at'),
    endedAt: strOrNull(row, 'ended_at'),
  };
}

function toIntent(row: Row): DispatchIntentRecord {
  return {
    intentId: str(row, 'intent_id'),
    idempotencyKeyHash: str(row, 'idempotency_key_hash'),
    runId: str(row, 'run_id'),
    taskId: str(row, 'task_id'),
    attemptId: str(row, 'attempt_id'),
    routeId: str(row, 'route_id'),
    status: str(row, 'status') as DispatchIntentStatus,
    externalRunId: strOrNull(row, 'external_run_id'),
    createdAt: str(row, 'created_at'),
    updatedAt: str(row, 'updated_at'),
  };
}

function toDecision(row: Row): DecisionRecord {
  return JSON.parse(str(row, 'record_json')) as DecisionRecord;
}

function toCheckpoint(row: Row): CheckpointRecord {
  return {
    checkpointId: str(row, 'checkpoint_id'),
    runId: str(row, 'run_id'),
    taskId: strOrNull(row, 'task_id'),
    reason: str(row, 'reason'),
    fromMode: strOrNull(row, 'from_mode') as CheckpointRecord['fromMode'],
    toMode: strOrNull(row, 'to_mode') as CheckpointRecord['toMode'],
    summary: str(row, 'summary'),
    createdAt: str(row, 'created_at'),
  };
}

function toApproval(row: Row): ApprovalRecord {
  return {
    approvalId: str(row, 'approval_id'),
    runId: str(row, 'run_id'),
    gate: str(row, 'gate') as ApprovalRecord['gate'],
    status: str(row, 'status') as ApprovalRecord['status'],
    requestedAt: str(row, 'requested_at'),
    decidedAt: strOrNull(row, 'decided_at'),
    note: strOrNull(row, 'note'),
  };
}

/**
 * 決定ログをスキーマの既知フィールドだけで組み立て直す（入れ子も含めて未知のプロパティを落とす）。
 * 数値マップ（`planEpochs` / `candidates[].components`）は秘密キー名の項目を除く。
 */
function pickDecision(d: DecisionRecord): DecisionRecord {
  return {
    decisionId: d.decisionId,
    runId: d.runId,
    taskId: d.taskId,
    attemptId: d.attemptId,
    decidedAt: d.decidedAt,
    policyVersion: d.policyVersion,
    catalogVersion: d.catalogVersion,
    weightPreset: d.weightPreset,
    snapshotIds: [...d.snapshotIds],
    planEpochs: sanitizeNumericMap(d.planEpochs),
    requested: { routeId: d.requested.routeId, source: d.requested.source },
    selected:
      d.selected === null
        ? null
        : { planId: d.selected.planId, routeIds: [...d.selected.routeIds], score: d.selected.score },
    executed:
      typeof d.executed === 'string' ? d.executed : { routeId: d.executed.routeId, observedVia: d.executed.observedVia },
    billingPath: {
      class: d.billingPath.class,
      verification: d.billingPath.verification,
      evidence: [...d.billingPath.evidence],
    },
    candidates: d.candidates.map((c) => ({
      planId: c.planId,
      score: c.score,
      ...(c.components === undefined ? {} : { components: sanitizeNumericMap(c.components) }),
    })),
    exclusions: d.exclusions.map((e) => ({ routeId: e.routeId, filter: e.filter, reason: e.reason })),
    outcome: d.outcome,
    summary: d.summary,
  };
}

// ---------------------------------------------------------------------------
// SqliteStorage
// ---------------------------------------------------------------------------

export interface SqliteStorageOptions {
  /** DB ファイルのパス、または `:memory:`。空白を含むパスもそのまま扱う。 */
  dbPath: string;
}

export class SqliteStorage implements Storage {
  readonly runs: RunRepository;
  readonly tasks: TaskRepository;
  readonly attempts: AttemptRepository;
  readonly dispatchIntents: DispatchIntentRepository;
  readonly decisions: DecisionRepository;
  readonly checkpoints: CheckpointRepository;
  readonly approvals: ApprovalRepository;

  readonly #db: DatabaseSync;
  #depth = 0;
  #savepointSeq = 0;

  constructor(options: SqliteStorageOptions) {
    this.#db = new DatabaseSync(options.dbPath, { enableForeignKeyConstraints: true, timeout: 5000 });
    this.#db.exec('PRAGMA busy_timeout = 5000');
    this.#db.exec('PRAGMA foreign_keys = ON');
    if (options.dbPath !== ':memory:') this.#db.exec('PRAGMA journal_mode = WAL');
    this.#migrate();

    this.runs = this.#runRepository();
    this.tasks = this.#taskRepository();
    this.attempts = this.#attemptRepository();
    this.dispatchIntents = this.#dispatchIntentRepository();
    this.decisions = this.#decisionRepository();
    this.checkpoints = this.#checkpointRepository();
    this.approvals = this.#approvalRepository();
  }

  /**
   * `fn` を単一トランザクションで実行する。最外側は `BEGIN IMMEDIATE`（書込みロックを先に取り、
   * 検査と書込みの間に他プロセスが割り込まない）。入れ子はセーブポイントで外側に合流し、
   * 内側の例外は内側の変更だけを巻き戻して再送出する。
   *
   * 非同期関数は受け付けない: `fn` が Promise / thenable を返したら、その場で（セーブポイントまたは
   * トランザクション全体を）ロールバックして例外にする。await 後の書込みがコミット済み・ロールバック済みの
   * トランザクションの外で走る経路を作らないため（H3）。
   */
  transaction<T>(fn: () => T): T {
    this.#assertNotAbortedAsync();
    const ctx: TransactionAsyncContext = { storage: this, parent: txAsyncContext.getStore(), abortedAsync: false };

    if (this.#depth > 0) {
      const name = `mochiya_sp_${(this.#savepointSeq += 1)}`;
      this.#db.exec(`SAVEPOINT ${name}`);
      this.#depth += 1;
      try {
        const result = SqliteStorage.#ensureSync(txAsyncContext.run(ctx, fn), ctx);
        this.#db.exec(`RELEASE SAVEPOINT ${name}`);
        return result;
      } catch (error) {
        this.#db.exec(`ROLLBACK TO SAVEPOINT ${name}`);
        this.#db.exec(`RELEASE SAVEPOINT ${name}`);
        throw error;
      } finally {
        this.#depth -= 1;
      }
    }

    this.#db.exec('BEGIN IMMEDIATE');
    this.#depth = 1;
    try {
      const result = SqliteStorage.#ensureSync(txAsyncContext.run(ctx, fn), ctx);
      this.#db.exec('COMMIT');
      return result;
    } catch (error) {
      if (this.#db.isTransaction) this.#db.exec('ROLLBACK');
      throw error;
    } finally {
      this.#depth = 0;
    }
  }

  isInTransaction(): boolean {
    return this.#depth > 0 || this.#isInAbortedAsyncContext();
  }

  #isInAbortedAsyncContext(): boolean {
    // HIGH-3: 拒否された非同期 transaction の継続は、同一 DB の別 SqliteStorage 接続を含め一切の書込み・起動を遮断する
    for (let ctx = txAsyncContext.getStore(); ctx !== undefined; ctx = ctx.parent) {
      if (ctx.abortedAsync) return true;
    }
    return false;
  }

  #assertNotAbortedAsync(): void {
    if (this.#isInAbortedAsyncContext()) {
      throw new TypeError('Cannot use storage from a rejected async transaction continuation');
    }
  }

  close(): void {
    if (this.#db.isOpen) this.#db.close();
  }

  /**
   * テスト専用の読み取り検査。全ドメインテーブルの全行を返す（`Storage` ポートには含めない）。
   */
  inspectPersistedTablesForTest(): Record<DomainTable, Record<string, unknown>[]> {
    const out = {} as Record<DomainTable, Record<string, unknown>[]>;
    for (const table of DOMAIN_TABLES) {
      out[table] = this.#db.prepare(`SELECT * FROM ${table}`).all().map((row) => ({ ...row }));
    }
    return out;
  }

  static #ensureSync<T>(value: T, ctx: TransactionAsyncContext): T {
    if (value !== null && (typeof value === 'object' || typeof value === 'function')) {
      // R4-LOW-1: then getter が副作用を起こす場合でも中断済みコンテキスト扱いにできるよう、判定前に非同期候補を安全に扱う
      const isPlainNativePromise =
        value instanceof Promise &&
        Object.getPrototypeOf(value) === Promise.prototype &&
        !Object.prototype.hasOwnProperty.call(value, 'then') &&
        !Object.prototype.hasOwnProperty.call(value, 'constructor');
      let hasThen = isPlainNativePromise;
      if (!hasThen) {
        // getter が呼ばれてもストレージへ到達できないよう、先にコンテキストを汚染して安全に判定し、非 thenable なら戻す
        ctx.abortedAsync = true;
        try {
          hasThen = typeof (value as { then?: unknown }).then === 'function';
        } finally {
          if (!hasThen) ctx.abortedAsync = false;
        }
      }
      if (hasThen) {
        // await 後の継続が別接続を含めてストレージや外部起動へ到達するのを防ぐため、非同期コンテキストを汚染済みとしてマークする（HIGH-3）
        ctx.abortedAsync = true;
        // 未改変のネイティブ Promise のみ Promise.prototype.then で未処理拒否を抑制する（カスタム then / サブクラス / constructor getter は呼ばない: R4-LOW-1）
        if (isPlainNativePromise) {
          txAsyncContext.run(ctx, () => {
            Promise.prototype.then.call(
              value,
              () => {},
              () => {},
            );
          });
        }
        throw new TypeError('Async callbacks are not allowed inside synchronous SQLite transaction');
      }
    }
    return value;
  }

  #migrate(): void {
    this.#db.exec('CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL) STRICT');
    for (const migration of MIGRATIONS) {
      const applied = this.#db.prepare('SELECT version FROM schema_migrations WHERE version = ?').get(migration.version);
      if (applied !== undefined) continue;
      this.transaction(() => {
        this.#db.exec(migration.sql);
        this.#db
          .prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)')
          .run(migration.version, new Date().toISOString());
      });
    }
  }

  #get(sql: string, ...params: SQLInputValue[]): Row | undefined {
    return this.#db.prepare(sql).get(...params) as Row | undefined;
  }

  #all(sql: string, ...params: SQLInputValue[]): Row[] {
    return this.#db.prepare(sql).all(...params) as Row[];
  }

  #run(sql: string, ...params: SQLInputValue[]): number {
    this.#assertNotAbortedAsync();
    return Number(this.#db.prepare(sql).run(...params).changes);
  }

  #requireChanged(changes: number, what: string): void {
    if (changes === 0) throw new StorageValidationError(`${what} not found`);
  }

  // -------------------------------------------------------------------------
  // runs
  // -------------------------------------------------------------------------

  #runRepository(): RunRepository {
    return {
      insert: (record) => {
        const r = validate(
          RunRecordSchema,
          {
            runId: safeId(record.runId, 'runId'),
            status: record.status,
            modifier: record.modifier,
            mode: record.mode,
            policyVersion: record.policyVersion,
            catalogVersion: record.catalogVersion,
            replanCount: record.replanCount,
            summary: record.summary,
            createdAt: record.createdAt,
            updatedAt: record.updatedAt,
          },
          'run',
        );
        this.#run(
          `INSERT INTO runs (run_id, status, modifier, mode, policy_version, catalog_version, replan_count, summary, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          r.runId,
          r.status,
          r.modifier,
          r.mode,
          r.policyVersion,
          safeTextOrNull(r.catalogVersion),
          r.replanCount,
          safeTextOrNull(r.summary),
          r.createdAt,
          r.updatedAt,
        );
      },
      get: (runId) => {
        const row = this.#get('SELECT * FROM runs WHERE run_id = ?', runId);
        return row === undefined ? null : toRun(row);
      },
      updateStatus: (runId, status, updatedAt) => {
        const s = validate(RunStatusSchema, status, 'run status');
        const at = validate(RunRecordSchema.shape.updatedAt, updatedAt, 'updatedAt');
        this.transaction(() => {
          const current = this.runs.get(runId);
          if (current === null) throw new StorageValidationError('run not found');
          assertRunTransition(current.status, s);
          this.#run('UPDATE runs SET status = ?, updated_at = ? WHERE run_id = ?', s, at, runId);
        });
      },
      incrementReplanCount: (runId, updatedAt) => {
        const at = validate(RunRecordSchema.shape.updatedAt, updatedAt, 'updatedAt');
        return this.transaction(() => {
          this.#requireChanged(
            this.#run('UPDATE runs SET replan_count = replan_count + 1, updated_at = ? WHERE run_id = ?', at, runId),
            'run',
          );
          const current = this.runs.get(runId);
          if (current === null) throw new StorageValidationError('run not found');
          return current.replanCount;
        });
      },
      list: (filter) => {
        const rows =
          filter?.status === undefined
            ? this.#all('SELECT * FROM runs ORDER BY created_at, run_id')
            : this.#all('SELECT * FROM runs WHERE status = ? ORDER BY created_at, run_id', filter.status);
        return rows.map(toRun);
      },
    };
  }

  // -------------------------------------------------------------------------
  // tasks
  // -------------------------------------------------------------------------

  #taskRepository(): TaskRepository {
    return {
      insert: (record) => {
        const t = validate(
          TaskRecordSchema,
          {
            taskId: safeId(record.taskId, 'taskId'),
            runId: safeId(record.runId, 'runId'),
            unitId: safeIdOrNull(record.unitId, 'unitId'),
            objective: record.objective,
            status: record.status,
            createdAt: record.createdAt,
            updatedAt: record.updatedAt,
          },
          'task',
        );
        this.#run(
          `INSERT INTO tasks (task_id, run_id, unit_id, objective, status, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          t.taskId,
          t.runId,
          t.unitId,
          safeText(t.objective),
          t.status,
          t.createdAt,
          t.updatedAt,
        );
      },
      get: (taskId) => {
        const row = this.#get('SELECT * FROM tasks WHERE task_id = ?', taskId);
        return row === undefined ? null : toTask(row);
      },
      listByRun: (runId) => this.#all('SELECT * FROM tasks WHERE run_id = ? ORDER BY created_at, task_id', runId).map(toTask),
      update: (taskId, patch) => {
        this.transaction(() => {
          const current = this.tasks.get(taskId);
          if (current === null) throw new StorageValidationError('task not found');
          const sets: string[] = [];
          const params: SQLInputValue[] = [];
          if (patch.unitId !== undefined) {
            sets.push('unit_id = ?');
            params.push(safeIdOrNull(patch.unitId, 'unitId'));
          }
          if (patch.objective !== undefined) {
            sets.push('objective = ?');
            params.push(safeText(validate(TaskRecordSchema.shape.objective, patch.objective, 'objective')));
          }
          if (patch.status !== undefined && patch.status !== current.status) {
            const next = validate(TaskStatusSchema, patch.status, 'task status');
            assertTaskTransition(current.status, next);
            sets.push('status = ?');
            params.push(next);
          }
          if (patch.updatedAt !== undefined) {
            sets.push('updated_at = ?');
            params.push(validate(TaskRecordSchema.shape.updatedAt, patch.updatedAt, 'updatedAt'));
          }
          if (sets.length === 0) return;
          this.#run(`UPDATE tasks SET ${sets.join(', ')} WHERE task_id = ?`, ...params, taskId);
        });
      },
    };
  }

  // -------------------------------------------------------------------------
  // attempts
  // -------------------------------------------------------------------------

  #attemptRepository(): AttemptRepository {
    return {
      insert: (record) => {
        const a = validate(
          AttemptRecordSchema,
          {
            attemptId: safeId(record.attemptId, 'attemptId'),
            runId: safeId(record.runId, 'runId'),
            taskId: safeId(record.taskId, 'taskId'),
            ordinal: record.ordinal,
            routeId: record.routeId,
            status: record.status,
            reservationStatus: record.reservationStatus,
            failureKind: record.failureKind,
            internalRetryCount: record.internalRetryCount ?? 0,
            startedAt: record.startedAt,
            endedAt: record.endedAt,
          },
          'attempt',
        );
        try {
          this.#run(
            `INSERT INTO attempts (attempt_id, run_id, task_id, ordinal, route_id, status, reservation_status, failure_kind,
                                   internal_retry_count, started_at, ended_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            a.attemptId,
            a.runId,
            a.taskId,
            a.ordinal,
            safeTextOrNull(a.routeId),
            a.status,
            a.reservationStatus,
            a.failureKind,
            a.internalRetryCount ?? 0,
            a.startedAt,
            a.endedAt,
          );
        } catch (error) {
          if (uniqueViolationOn(error, 'attempts.task_id')) {
            throw new TaskConcurrencyConflictError(a.taskId, 'TASK_HAS_UNRESOLVED_ATTEMPT');
          }
          throw error;
        }
      },
      get: (attemptId) => {
        const row = this.#get('SELECT * FROM attempts WHERE attempt_id = ?', attemptId);
        return row === undefined ? null : toAttempt(row);
      },
      listByTask: (taskId) => this.#all('SELECT * FROM attempts WHERE task_id = ? ORDER BY ordinal', taskId).map(toAttempt),
      update: (attemptId, patch) => {
        this.transaction(() => {
          const current = this.attempts.get(attemptId);
          if (current === null) throw new StorageValidationError('attempt not found');
          const sets: string[] = [];
          const params: SQLInputValue[] = [];
          if (patch.ordinal !== undefined && patch.ordinal !== current.ordinal) {
            throw new StorageValidationError('attempt ordinal is immutable');
          }
          if (patch.routeId !== undefined && patch.routeId !== current.routeId) {
            // 起動時に確定した経路履歴および終了済み attempt の経路は変更不可（HIGH-4）
            if (current.routeId !== null || current.endedAt !== null) {
              throw new StorageValidationError('attempt routeId is immutable once set');
            }
            sets.push('route_id = ?');
            params.push(safeTextOrNull(validate(AttemptRecordSchema.shape.routeId, patch.routeId, 'routeId')));
          }
          if (patch.status !== undefined && patch.status !== current.status) {
            const next = validate(AttemptStatusSchema, patch.status, 'attempt status');
            assertAttemptTransition(current.status, next);
            sets.push('status = ?');
            params.push(next);
          }
          if (patch.reservationStatus !== undefined && patch.reservationStatus !== current.reservationStatus) {
            const next = validate(ReservationStatusSchema.nullable(), patch.reservationStatus, 'reservation status');
            if (next === null) throw new InvalidStateTransitionError('reservation', current.reservationStatus, '(none)');
            // HIGH-2 / R4-LOW-2: 終了済み・終端の attempt（同一パッチでの同時終了を含む）へ新規予約（null -> held）を付与できない
            const effectiveStatus = patch.status ?? current.status;
            const effectiveEndedAt = patch.endedAt !== undefined ? patch.endedAt : current.endedAt;
            if (
              current.reservationStatus === null &&
              (effectiveEndedAt !== null ||
                effectiveStatus === 'SUCCEEDED' ||
                effectiveStatus === 'FAILED' ||
                effectiveStatus === 'CANCELLED')
            ) {
              throw new InvalidStateTransitionError('reservation', null, next);
            }
            assertReservationTransition(current.reservationStatus, next);
            sets.push('reservation_status = ?');
            params.push(next);
          }
          if (patch.failureKind !== undefined && patch.failureKind !== current.failureKind) {
            if (current.endedAt !== null) throw new StorageValidationError('failure kind of a finished attempt is immutable');
            sets.push('failure_kind = ?');
            params.push(validate(FailureKindSchema.nullable(), patch.failureKind, 'failure kind'));
          }
          if (patch.internalRetryCount !== undefined) {
            const next = validate(AttemptRecordSchema.shape.internalRetryCount.unwrap(), patch.internalRetryCount, 'internalRetryCount');
            // 累積の内部リトライ回数は減らせない（H6: 0 の再記録で過去の 3 を消させない）
            if (next < (current.internalRetryCount ?? 0)) throw new StorageValidationError('internalRetryCount cannot decrease');
            sets.push('internal_retry_count = ?');
            params.push(next);
          }
          if (patch.startedAt !== undefined) {
            sets.push('started_at = ?');
            params.push(validate(AttemptRecordSchema.shape.startedAt, patch.startedAt, 'startedAt'));
          }
          if (patch.endedAt !== undefined && patch.endedAt !== current.endedAt) {
            if (current.endedAt !== null) {
              throw new StorageValidationError(
                patch.endedAt === null ? 'finished attempt cannot be reopened' : 'attempt endedAt is immutable once set',
              );
            }
            sets.push('ended_at = ?');
            params.push(validate(AttemptRecordSchema.shape.endedAt, patch.endedAt, 'endedAt'));
          }
          if (sets.length === 0) return;
          try {
            this.#run(`UPDATE attempts SET ${sets.join(', ')} WHERE attempt_id = ?`, ...params, attemptId);
          } catch (error) {
            if (uniqueViolationOn(error, 'attempts.task_id')) {
              throw new TaskConcurrencyConflictError(current.taskId, 'TASK_HAS_UNRESOLVED_RESERVATION');
            }
            throw error;
          }
        });
      },
    };
  }

  // -------------------------------------------------------------------------
  // dispatch_intents
  // -------------------------------------------------------------------------

  #dispatchIntentRepository(): DispatchIntentRepository {
    return {
      insert: (record) => {
        const i = validate(
          DispatchIntentRecordSchema,
          {
            intentId: safeId(record.intentId, 'intentId'),
            // ハッシュ化は Controller 境界で済んでいる。生キーはここで拒否し、再ハッシュしない（H2）
            idempotencyKeyHash: requireIdempotencyKeyHash(record.idempotencyKeyHash),
            runId: safeId(record.runId, 'runId'),
            taskId: safeId(record.taskId, 'taskId'),
            attemptId: safeId(record.attemptId, 'attemptId'),
            routeId: record.routeId,
            status: record.status,
            externalRunId: record.externalRunId,
            createdAt: record.createdAt,
            updatedAt: record.updatedAt,
          },
          'dispatch intent',
        );
        try {
          this.#run(
            `INSERT INTO dispatch_intents (intent_id, idempotency_key_hash, run_id, task_id, attempt_id, route_id, status,
                                           external_run_id, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            i.intentId,
            i.idempotencyKeyHash,
            i.runId,
            i.taskId,
            i.attemptId,
            safeText(i.routeId),
            i.status,
            safeTextOrNull(i.externalRunId),
            i.createdAt,
            i.updatedAt,
          );
        } catch (error) {
          if (uniqueViolationOn(error, 'dispatch_intents.idempotency_key_hash')) throw new DuplicateIdempotencyKeyError();
          if (uniqueViolationOn(error, 'dispatch_intents.task_id')) {
            throw new TaskConcurrencyConflictError(i.taskId, 'TASK_HAS_UNRESOLVED_INTENT');
          }
          throw error;
        }
      },
      getByIdempotencyKeyHash: (idempotencyKeyHash) => {
        const row = this.#get(
          'SELECT * FROM dispatch_intents WHERE idempotency_key_hash = ?',
          requireIdempotencyKeyHash(idempotencyKeyHash),
        );
        return row === undefined ? null : toIntent(row);
      },
      listByStatus: (status) =>
        this.#all('SELECT * FROM dispatch_intents WHERE status = ? ORDER BY created_at, intent_id', status).map(toIntent),
      updateStatus: (intentId, status, updatedAt, externalRunId) => {
        const s = validate(DispatchIntentStatusSchema, status, 'dispatch intent status');
        const at = validate(DispatchIntentRecordSchema.shape.updatedAt, updatedAt, 'updatedAt');
        this.transaction(() => {
          const row = this.#get('SELECT status FROM dispatch_intents WHERE intent_id = ?', intentId);
          if (row === undefined) throw new StorageValidationError('dispatch intent not found');
          assertDispatchIntentTransition(str(row, 'status') as DispatchIntentStatus, s);
          if (externalRunId === undefined) {
            this.#run('UPDATE dispatch_intents SET status = ?, updated_at = ? WHERE intent_id = ?', s, at, intentId);
          } else {
            this.#run(
              'UPDATE dispatch_intents SET status = ?, updated_at = ?, external_run_id = ? WHERE intent_id = ?',
              s,
              at,
              safeTextOrNull(externalRunId),
              intentId,
            );
          }
        });
      },
    };
  }

  // -------------------------------------------------------------------------
  // decisions
  // -------------------------------------------------------------------------

  #decisionRepository(): DecisionRepository {
    return {
      insert: (record) => {
        const picked = pickDecision(record);
        safeId(picked.decisionId, 'decisionId');
        safeId(picked.runId, 'runId');
        safeId(picked.taskId, 'taskId');
        safeIdOrNull(picked.attemptId, 'attemptId');
        const d = validate(DecisionRecordSchema, picked, 'decision');
        // 伏せ字化した後もスキーマに適合することを確かめてから書く（読み戻しで検証に失敗させない: M4）
        const redacted = validate(DecisionRecordSchema, redactValue(d), 'redacted decision');
        this.#run(
          `INSERT INTO decisions (decision_id, run_id, task_id, attempt_id, decided_at, outcome, summary, record_json)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          d.decisionId,
          d.runId,
          d.taskId,
          d.attemptId,
          d.decidedAt,
          d.outcome,
          redacted.summary,
          JSON.stringify(redacted),
        );
      },
      get: (decisionId) => {
        const row = this.#get('SELECT * FROM decisions WHERE decision_id = ?', decisionId);
        return row === undefined ? null : toDecision(row);
      },
      listByRun: (runId) =>
        this.#all('SELECT * FROM decisions WHERE run_id = ? ORDER BY decided_at, decision_id', runId).map(toDecision),
    };
  }

  // -------------------------------------------------------------------------
  // checkpoints
  // -------------------------------------------------------------------------

  #checkpointRepository(): CheckpointRepository {
    return {
      insert: (record) => {
        const c = validate(
          CheckpointRecordSchema,
          {
            checkpointId: safeId(record.checkpointId, 'checkpointId'),
            runId: safeId(record.runId, 'runId'),
            taskId: safeIdOrNull(record.taskId, 'taskId'),
            reason: record.reason,
            fromMode: record.fromMode,
            toMode: record.toMode,
            summary: record.summary,
            createdAt: record.createdAt,
          },
          'checkpoint',
        );
        this.#run(
          `INSERT INTO checkpoints (checkpoint_id, run_id, task_id, reason, from_mode, to_mode, summary, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          c.checkpointId,
          c.runId,
          c.taskId,
          safeText(c.reason),
          c.fromMode,
          c.toMode,
          safeText(c.summary),
          c.createdAt,
        );
      },
      listByRun: (runId) =>
        this.#all('SELECT * FROM checkpoints WHERE run_id = ? ORDER BY created_at, checkpoint_id', runId).map(toCheckpoint),
    };
  }

  // -------------------------------------------------------------------------
  // approvals
  // -------------------------------------------------------------------------

  #approvalRepository(): ApprovalRepository {
    return {
      insert: (record) => {
        const a = validate(
          ApprovalRecordSchema,
          {
            approvalId: safeId(record.approvalId, 'approvalId'),
            runId: safeId(record.runId, 'runId'),
            gate: record.gate,
            status: record.status,
            requestedAt: record.requestedAt,
            decidedAt: record.decidedAt,
            note: record.note,
          },
          'approval',
        );
        this.#run(
          `INSERT INTO approvals (approval_id, run_id, gate, status, requested_at, decided_at, note)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          a.approvalId,
          a.runId,
          a.gate,
          a.status,
          a.requestedAt,
          a.decidedAt,
          safeTextOrNull(a.note),
        );
      },
      get: (approvalId) => {
        const row = this.#get('SELECT * FROM approvals WHERE approval_id = ?', approvalId);
        return row === undefined ? null : toApproval(row);
      },
      listByRun: (runId) =>
        this.#all('SELECT * FROM approvals WHERE run_id = ? ORDER BY requested_at, approval_id', runId).map(toApproval),
      decide: (approvalId, status, decidedAt, note) => {
        const s = validate(ApprovalRecordSchema.shape.status, status, 'approval status');
        const at = validate(ApprovalRecordSchema.shape.requestedAt, decidedAt, 'decidedAt');
        const n = note === null ? null : safeText(validate(ApprovalRecordSchema.shape.note.unwrap(), note, 'note'));
        this.transaction(() => {
          const current = this.approvals.get(approvalId);
          if (current === null) throw new StorageValidationError('approval not found');
          if (current.status !== 'pending' || s === 'pending') {
            throw new InvalidStateTransitionError('approval', current.status, s);
          }
          this.#run('UPDATE approvals SET status = ?, decided_at = ?, note = ? WHERE approval_id = ?', s, at, n, approvalId);
        });
      },
    };
  }
}
