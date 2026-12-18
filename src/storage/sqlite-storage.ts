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
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import type { SQLInputValue, SQLOutputValue } from 'node:sqlite';
import type { z } from 'zod';
import type {
  AnalyticsRepository,
  AnalyticsStorage,
  ApprovalRepository,
  AttemptRepository,
  CheckpointRepository,
  DecisionRepository,
  DispatchIntentRepository,
  ExecutionObservationPatch,
  ExecutionVerificationPatch,
  NewExecutionRecord,
  QuotaRepository,
  QuotaStorage,
  QuotaWindowKey,
  ReservationWindowView,
  RunRepository,
  TaskRepository,
} from '../core/contracts/ports.ts';
import {
  ApprovalGateIdSchema,
  ApprovalRecordSchema,
  ApiListPriceUsdSchema,
  AttemptProfileSchema,
  AttemptRecordSchema,
  AttemptStatusSchema,
  CheckpointRecordSchema,
  DecisionRecordSchema,
  DispatchIntentRecordSchema,
  DispatchIntentStatusSchema,
  ConsumptionAttributionSchema,
  ConsumptionSourceSchema,
  ExecutionModeSchema,
  ExecutionOutcomeSchema,
  ExecutionRecordSchema,
  ExecutionSlotRecordSchema,
  ExecutionSlotStatusSchema,
  FailureKindSchema,
  PolicyHistoryEntrySchema,
  PoolLifecycleSchema,
  QuotaReservationRecordSchema,
  RecordedPredictionSchema,
  RecordedTimestampSchema,
  TestCountsSchema,
  RecordedObservationSchema,
  RecordedQualityGateSchema,
  RecordedReviewIndependenceSchema,
  RecordedReviewRequirementSchema,
  ReasoningEffortSchema,
  ReworkSchema,
  RiskLevelSchema,
  TaskKindSchema,
  QuotaSnapshotRecordSchema,
  ReflectionLedgerRecordSchema,
  ReservationStatusSchema,
  ReservationWindowSchema,
  RunRecordSchema,
  RunStatusSchema,
  SkillModifierSchema,
  StoredQuotaWindowSchema,
  TaskRecordSchema,
  TaskStatusSchema,
  UnattributedDriftRecordSchema,
  UsagePoolStateSchema,
} from '../core/contracts/schemas.ts';
import type {
  ApprovalRecord,
  AttemptProfile,
  AttemptRecord,
  CheckpointRecord,
  DecisionRecord,
  DispatchIntentRecord,
  DispatchIntentStatus,
  ExecutionRecord,
  ExecutionSlotRecord,
  ExecutionSlotStatus,
  PolicyHistoryEntry,
  QuotaReservationRecord,
  QuotaSnapshotRecord,
  RecordedPrediction,
  ReflectionLedgerRecord,
  ReservationStatus,
  ReservationWindow,
  RunRecord,
  RunStatus,
  StoredQuotaWindow,
  TaskRecord,
  UnattributedDriftRecord,
  UsagePoolState,
} from '../core/contracts/schemas.ts';
import { scopeKeyOf } from '../core/quota/cache.ts';
import { safeIssuePath } from '../core/config/issue-path.ts';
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
import {
  WriterLeaseLostError,
  WriterLeaseNotHeldError,
  dbNeedsWriterLease,
  decideLease,
  deleteLease,
  leaseMatches,
  writeLease,
} from './writer-lease.ts';
import type { WriterLeaseOptions, WriterLeaseState } from './writer-lease.ts';
import { checkDbFiles, resolveDbRealPath } from './db-file-guard.ts';
import { IntentNotLaunchableError } from './launch-stage.ts';
import type { IntentLaunchStage, LaunchStageStorage } from './launch-stage.ts';
import type { DbFileIdentity } from './db-file-guard.ts';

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

const UNRESOLVED_RESERVATIONS = sqlList(['held', 'claimed', 'active', 'unknown_outcome']);

/**
 * v6（AO-008）: 使用枠・原子予約・永続同時実行スロット・反映台帳・未帰属ドリフト。
 * - 予約は同一タスクで未解決 1 件まで（部分 UNIQUE）。終端（settled / released）の再オープンと経路変更を拒否する。
 * - 予約の未反映量は増加しない（反映判定は減算のみ）。planEpoch は単調増加。
 * - スロットは index 0..2 を `status = 'held'` の間だけ占有し、上限（slot_limit）超過・同一タスク二重取得を SQLite 側でも拒否する。
 */
const SCHEMA_V6 = `
CREATE TABLE IF NOT EXISTS quota_pools (
  pool_id                    TEXT PRIMARY KEY,
  layer                      TEXT NOT NULL CHECK (layer IN ('account', 'model-scoped')),
  parent_account_pool_id     TEXT,
  lifecycle                  TEXT NOT NULL CHECK (lifecycle IN (${sqlList(PoolLifecycleSchema.options)})),
  provider_blocked           INTEGER NOT NULL CHECK (provider_blocked IN (0, 1)),
  blocked_until              TEXT,
  plan_epoch                 INTEGER NOT NULL CHECK (plan_epoch >= 0),
  observed_plan_identity     TEXT,
  required_window_ids_json   TEXT NOT NULL,
  sticky_scoped_windows_json TEXT NOT NULL,
  epoch_started_at           TEXT,
  plan_change_detected_at    TEXT,
  plan_confirmed             INTEGER NOT NULL CHECK (plan_confirmed IN (0, 1)),
  latest_snapshot_id         TEXT,
  latest_schema_status       TEXT CHECK (latest_schema_status IS NULL OR latest_schema_status IN ('ok', 'invalid')),
  updated_at                 TEXT NOT NULL
) STRICT;

CREATE TRIGGER IF NOT EXISTS quota_pools_plan_epoch_monotonic
BEFORE UPDATE OF plan_epoch ON quota_pools
WHEN NEW.plan_epoch < OLD.plan_epoch
BEGIN SELECT RAISE(ABORT, 'plan epoch cannot decrease'); END;

CREATE TABLE IF NOT EXISTS quota_snapshots (
  snapshot_id            TEXT PRIMARY KEY,
  pool_id                TEXT NOT NULL,
  plan_epoch             INTEGER NOT NULL CHECK (plan_epoch >= 0),
  observed_plan_identity TEXT,
  observed_at            TEXT NOT NULL,
  source                 TEXT NOT NULL,
  completeness           TEXT NOT NULL CHECK (completeness IN ('full', 'partial')),
  schema_status          TEXT NOT NULL CHECK (schema_status IN ('ok', 'invalid')),
  window_count           INTEGER NOT NULL CHECK (window_count >= 0),
  errors_json            TEXT NOT NULL,
  ingested_at            TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS quota_windows (
  pool_id                TEXT NOT NULL,
  window_id              TEXT NOT NULL,
  scope_key              TEXT NOT NULL,
  kind                   TEXT NOT NULL CHECK (kind IN ('session', 'weekly', 'monthly', 'other')),
  scope                  TEXT NOT NULL CHECK (scope IN ('account', 'model')),
  remaining_percent      REAL CHECK (remaining_percent IS NULL OR (remaining_percent >= 0 AND remaining_percent <= 100)),
  resets_at              TEXT,
  duration_minutes       REAL CHECK (duration_minutes IS NULL OR duration_minutes > 0),
  observed_at            TEXT NOT NULL,
  source                 TEXT NOT NULL,
  confidence             TEXT NOT NULL CHECK (confidence IN ('verified', 'estimated', 'unknown')),
  applies_to_models_json TEXT,
  required               INTEGER NOT NULL CHECK (required IN (0, 1)),
  plan_epoch             INTEGER NOT NULL CHECK (plan_epoch >= 0),
  snapshot_id            TEXT,
  PRIMARY KEY (pool_id, window_id, scope_key)
) STRICT;

CREATE TABLE IF NOT EXISTS quota_reservations (
  reservation_id   TEXT PRIMARY KEY,
  run_id           TEXT NOT NULL,
  task_id          TEXT NOT NULL,
  attempt_id       TEXT,
  route_id         TEXT NOT NULL,
  status           TEXT NOT NULL CHECK (status IN (${sqlList(ReservationStatusSchema.options)})),
  pool_ids_json    TEXT NOT NULL,
  plan_epochs_json TEXT NOT NULL,
  snapshot_ids_json TEXT NOT NULL,
  created_at       TEXT NOT NULL,
  updated_at       TEXT NOT NULL,
  expires_at       TEXT,
  claimed_at       TEXT,
  active_at        TEXT,
  settled_at       TEXT,
  released_at      TEXT,
  release_reason   TEXT
) STRICT;

-- AO-005 §7.1: 同一タスクの未解決予約は高々 1 件
CREATE UNIQUE INDEX IF NOT EXISTS quota_reservations_one_unresolved_per_task
  ON quota_reservations(task_id) WHERE status IN (${UNRESOLVED_RESERVATIONS});

CREATE INDEX IF NOT EXISTS quota_reservations_by_status ON quota_reservations(status);

CREATE TRIGGER IF NOT EXISTS quota_reservations_no_terminal_reopen
BEFORE UPDATE OF status ON quota_reservations
WHEN OLD.status IN ('settled', 'released') AND NEW.status IS NOT OLD.status
BEGIN SELECT RAISE(ABORT, 'terminal reservation cannot be reopened'); END;

CREATE TRIGGER IF NOT EXISTS quota_reservations_route_id_immutable
BEFORE UPDATE OF route_id ON quota_reservations
WHEN NEW.route_id IS NOT OLD.route_id
BEGIN SELECT RAISE(ABORT, 'reservation route_id is immutable'); END;

CREATE TABLE IF NOT EXISTS quota_reservation_windows (
  reservation_id             TEXT NOT NULL REFERENCES quota_reservations(reservation_id),
  pool_id                    TEXT NOT NULL,
  window_id                  TEXT NOT NULL,
  scope_key                  TEXT NOT NULL,
  applies_to_models_json     TEXT,
  lower_percent              REAL NOT NULL,
  expected_percent           REAL NOT NULL,
  upper_percent              REAL NOT NULL,
  unreflected_percent        REAL NOT NULL,
  baseline_remaining_percent REAL CHECK (baseline_remaining_percent IS NULL OR (baseline_remaining_percent >= 0 AND baseline_remaining_percent <= 100)),
  period_resets_at           TEXT,
  CHECK (lower_percent >= 0 AND lower_percent <= expected_percent AND expected_percent <= upper_percent AND upper_percent <= 100),
  CHECK (unreflected_percent >= 0 AND unreflected_percent <= upper_percent),
  PRIMARY KEY (reservation_id, pool_id, window_id, scope_key)
) STRICT;

CREATE INDEX IF NOT EXISTS quota_reservation_windows_by_window
  ON quota_reservation_windows(pool_id, window_id, scope_key);

-- AO-005 §9.2: 未反映量は観測で裏付けられた分だけ減る（増やして過去の控除を復活させない）
CREATE TRIGGER IF NOT EXISTS quota_reservation_windows_unreflected_monotonic
BEFORE UPDATE OF unreflected_percent ON quota_reservation_windows
WHEN NEW.unreflected_percent > OLD.unreflected_percent
BEGIN SELECT RAISE(ABORT, 'unreflected amount cannot increase'); END;

CREATE TABLE IF NOT EXISTS execution_slots (
  slot_id        TEXT PRIMARY KEY,
  slot_index     INTEGER NOT NULL,
  slot_limit     INTEGER NOT NULL CHECK (slot_limit >= 1 AND slot_limit <= 3),
  reservation_id TEXT NOT NULL UNIQUE REFERENCES quota_reservations(reservation_id),
  task_id        TEXT NOT NULL,
  attempt_id     TEXT,
  status         TEXT NOT NULL CHECK (status IN (${sqlList(ExecutionSlotStatusSchema.options)})),
  acquired_at    TEXT NOT NULL,
  ended_at       TEXT,
  CHECK (slot_index >= 0 AND slot_index < slot_limit)
) STRICT;

-- RG-SLOT: 保持中スロットは index ごとに 1 件・タスクごとに 1 件
CREATE UNIQUE INDEX IF NOT EXISTS execution_slots_one_holder_per_index
  ON execution_slots(slot_index) WHERE status = 'held';
CREATE UNIQUE INDEX IF NOT EXISTS execution_slots_one_per_task
  ON execution_slots(task_id) WHERE status = 'held';

CREATE TRIGGER IF NOT EXISTS execution_slots_limit
BEFORE INSERT ON execution_slots
WHEN NEW.status = 'held' AND (SELECT count(*) FROM execution_slots WHERE status = 'held') >= NEW.slot_limit
BEGIN SELECT RAISE(ABORT, 'execution slot limit exceeded'); END;

CREATE TRIGGER IF NOT EXISTS execution_slots_no_reopen
BEFORE UPDATE OF status ON execution_slots
WHEN OLD.status IN ('settled', 'released') AND NEW.status IS NOT OLD.status
BEGIN SELECT RAISE(ABORT, 'ended execution slot cannot be reopened'); END;

CREATE TABLE IF NOT EXISTS quota_reflection_ledger (
  pool_id                    TEXT NOT NULL,
  window_id                  TEXT NOT NULL,
  scope_key                  TEXT NOT NULL,
  period_resets_at           TEXT,
  baseline_remaining_percent REAL NOT NULL CHECK (baseline_remaining_percent >= 0 AND baseline_remaining_percent <= 100),
  credited_percent           REAL NOT NULL CHECK (credited_percent >= 0),
  baseline_observed_at       TEXT NOT NULL,
  plan_epoch                 INTEGER NOT NULL CHECK (plan_epoch >= 0),
  PRIMARY KEY (pool_id, window_id, scope_key)
) STRICT;

CREATE TABLE IF NOT EXISTS unattributed_drift (
  drift_id               TEXT PRIMARY KEY,
  pool_id                TEXT NOT NULL,
  window_id              TEXT NOT NULL,
  scope_key              TEXT NOT NULL,
  kind                   TEXT NOT NULL CHECK (kind IN ('unattributed-consumption', 'observed-increase')),
  period_resets_at       TEXT,
  observed_at            TEXT NOT NULL,
  observed_delta_percent REAL NOT NULL,
  attributed_percent     REAL NOT NULL CHECK (attributed_percent >= 0),
  excess_percent         REAL NOT NULL,
  snapshot_id            TEXT,
  note                   TEXT,
  recorded_at            TEXT NOT NULL
) STRICT;
`;

/**
 * v7（AO-008 独立レビュー H3 / H4 / H7 / M5）:
 * - プールにブロック時刻・最新観測時刻・最新 full 観測時刻を持たせ、`epoch_started_at` の巻き戻しを拒否する。
 * - 予約の窓別内訳に基準観測時刻を持たせ、反映台帳は観測区間ごとの未帰属減少（JSON: 数値と時刻のみ）を保持する。
 * - 予約の attempt_id は一度確定したら変更できない。
 * - 永続スロット上限は挿入行の `slot_limit` だけでなく、永続ポリシー `slot_policy`（既定 2、1–3）でも強制する。
 */
const SCHEMA_V7 = `
ALTER TABLE quota_pools ADD COLUMN blocked_at TEXT;
ALTER TABLE quota_pools ADD COLUMN latest_observed_at TEXT;
ALTER TABLE quota_pools ADD COLUMN last_full_observed_at TEXT;

CREATE TRIGGER IF NOT EXISTS quota_pools_epoch_started_at_monotonic
BEFORE UPDATE OF epoch_started_at ON quota_pools
WHEN OLD.epoch_started_at IS NOT NULL
  AND (NEW.epoch_started_at IS NULL OR julianday(NEW.epoch_started_at) < julianday(OLD.epoch_started_at))
BEGIN SELECT RAISE(ABORT, 'epoch_started_at cannot move backwards'); END;

ALTER TABLE quota_reservation_windows ADD COLUMN baseline_observed_at TEXT;

CREATE TRIGGER IF NOT EXISTS quota_reservations_attempt_id_immutable
BEFORE UPDATE OF attempt_id ON quota_reservations
WHEN OLD.attempt_id IS NOT NULL AND NEW.attempt_id IS NOT OLD.attempt_id
BEGIN SELECT RAISE(ABORT, 'reservation attempt_id is immutable once set'); END;

ALTER TABLE quota_reflection_ledger ADD COLUMN pending_events_json TEXT NOT NULL DEFAULT '[]';

CREATE TABLE IF NOT EXISTS slot_policy (
  id         INTEGER PRIMARY KEY CHECK (id = 1),
  max_slots  INTEGER NOT NULL CHECK (max_slots BETWEEN 1 AND 3),
  updated_at TEXT NOT NULL
) STRICT;
INSERT OR IGNORE INTO slot_policy (id, max_slots, updated_at) VALUES (1, 2, '1970-01-01T00:00:00.000Z');

-- ポリシー行が欠けた場合は最も保守的な 1 とみなす
DROP TRIGGER IF EXISTS execution_slots_limit;
CREATE TRIGGER execution_slots_limit
BEFORE INSERT ON execution_slots
WHEN NEW.status = 'held' AND (
  (SELECT count(*) FROM execution_slots WHERE status = 'held')
    >= MIN(NEW.slot_limit, COALESCE((SELECT max_slots FROM slot_policy WHERE id = 1), 1))
  OR NEW.slot_index >= COALESCE((SELECT max_slots FROM slot_policy WHERE id = 1), 1)
)
BEGIN SELECT RAISE(ABORT, 'execution slot limit exceeded'); END;
`;

/**
 * v8（AO-016 R7）: 起動可能ライターの DB 内リース。1 行（`id = 1`）だけを持ち、所有者トークン・世代（epoch）・pid・ホストのハッシュを記録する。
 * 引き継ぎは epoch を進める。ライターは書込みトランザクションごとに、同じトランザクション内で自分のトークンと epoch を確認する（フェンス）。
 */
const SCHEMA_V8 = `
CREATE TABLE IF NOT EXISTS writer_lease (
  id          INTEGER PRIMARY KEY CHECK (id = 1),
  owner_token TEXT NOT NULL,
  epoch       INTEGER NOT NULL CHECK (epoch >= 1),
  pid         INTEGER NOT NULL,
  host_hash   TEXT NOT NULL,
  acquired_at TEXT NOT NULL
) STRICT;
`;

/**
 * v9（AO-016 R8-2）: 外部起動の段階マーカー。意図ごとに、記録したライター（epoch とトークンのハッシュ）と、外部起動の直前に書く
 * 起動開始マーカー（`launch_started_at`）を持つ。新しいライターは、マーカーが無く記録したライターが自分でない `INTENT_RECORDED` を
 * 「起動されていない」と証明できる（旧ライターはリースを失った後はマーカーを書けない）。段階の行が無い意図（旧スキーマ・
 * Controller 直経路）は証明できないので従来どおり保守的に照合する。保存するのは識別子・整数・時刻だけ（自由文なし）。
 */
const SCHEMA_V9 = `
CREATE TABLE IF NOT EXISTS dispatch_launch_stages (
  intent_id         TEXT PRIMARY KEY REFERENCES dispatch_intents(intent_id),
  writer_epoch      INTEGER NOT NULL CHECK (writer_epoch >= 0),
  writer_ref        TEXT NOT NULL,
  recorded_at       TEXT NOT NULL,
  launch_started_at TEXT
) STRICT;
`;

/**
 * v10（AO-012）: 実績収集・統計・ポリシー調整履歴。
 * - `attempt_profiles`: 起動クレームと同じトランザクションで固定する、試行の計画時プロファイル（種別・難易度・危険度・モード・ルート）。
 *   再起動後も確定記録に難易度を引き継ぐための事実で、挿入のみ（更新・削除は拒否）。
 * - `execution_records`: 確定した試行ごとの実績（追記のみ）。確定後に書き換えられるのは「観測消費の反映（一度だけ）」と
 *   「検証待ち（品質ゲート未確定）の検証結果（一度だけ）」に限り、トリガーが他の列の変更と二度目の更新を拒否する。
 *   サブスクの観測消費（% ポイント）と API 定価換算（USD）は別の列。保存するのは列挙・数値・許可リスト済み識別子だけ。
 * - `policy_history`: 有効ポリシーのハッシュ・セクション別ハッシュ・版（1 始まり、連番）の追記専用の履歴。値そのものは保存しない。
 */
const SCHEMA_V10 = `
CREATE TABLE IF NOT EXISTS attempt_profiles (
  attempt_id           TEXT PRIMARY KEY REFERENCES attempts(attempt_id),
  run_id               TEXT NOT NULL REFERENCES runs(run_id),
  task_id              TEXT NOT NULL REFERENCES tasks(task_id),
  kind                 TEXT NOT NULL CHECK (kind IN (${sqlList(TaskKindSchema.options)})),
  complexity           INTEGER CHECK (complexity IS NULL OR complexity BETWEEN 1 AND 5),
  implementation_load  INTEGER CHECK (implementation_load IS NULL OR implementation_load BETWEEN 1 AND 5),
  risk                 TEXT CHECK (risk IS NULL OR risk IN (${sqlList(RiskLevelSchema.options)})),
  mode                 TEXT CHECK (mode IS NULL OR mode IN (${sqlList(ExecutionModeSchema.options)})),
  review_required      TEXT CHECK (review_required IS NULL OR review_required IN (${sqlList(RecordedReviewRequirementSchema.options)})),
  route_id             TEXT NOT NULL,
  provider_instance_id TEXT,
  model_id             TEXT,
  reasoning_effort     TEXT CHECK (reasoning_effort IS NULL OR reasoning_effort IN (${sqlList(ReasoningEffortSchema.options)})),
  tier                 INTEGER CHECK (tier IS NULL OR tier BETWEEN 0 AND 4),
  recorded_at          TEXT NOT NULL
) STRICT;

CREATE TRIGGER IF NOT EXISTS attempt_profiles_no_update
BEFORE UPDATE ON attempt_profiles
BEGIN SELECT RAISE(ABORT, 'attempt_profiles are immutable'); END;
CREATE TRIGGER IF NOT EXISTS attempt_profiles_no_delete
BEFORE DELETE ON attempt_profiles
BEGIN SELECT RAISE(ABORT, 'attempt_profiles are append-only'); END;

CREATE TABLE IF NOT EXISTS execution_records (
  attempt_id           TEXT PRIMARY KEY REFERENCES attempts(attempt_id),
  run_id               TEXT NOT NULL REFERENCES runs(run_id),
  task_id              TEXT NOT NULL REFERENCES tasks(task_id),
  ordinal              INTEGER NOT NULL CHECK (ordinal >= 1),
  kind                 TEXT CHECK (kind IS NULL OR kind IN (${sqlList(TaskKindSchema.options)})),
  complexity           INTEGER CHECK (complexity IS NULL OR complexity BETWEEN 1 AND 5),
  implementation_load  INTEGER CHECK (implementation_load IS NULL OR implementation_load BETWEEN 1 AND 5),
  risk                 TEXT CHECK (risk IS NULL OR risk IN (${sqlList(RiskLevelSchema.options)})),
  mode                 TEXT CHECK (mode IS NULL OR mode IN (${sqlList(ExecutionModeSchema.options)})),
  review_required      TEXT CHECK (review_required IS NULL OR review_required IN (${sqlList(RecordedReviewRequirementSchema.options)})),
  route_id             TEXT,
  provider_instance_id TEXT,
  model_id             TEXT,
  reasoning_effort     TEXT CHECK (reasoning_effort IS NULL OR reasoning_effort IN (${sqlList(ReasoningEffortSchema.options)})),
  tier                 INTEGER CHECK (tier IS NULL OR tier BETWEEN 0 AND 4),
  predicted_json       TEXT NOT NULL,
  outcome              TEXT NOT NULL CHECK (outcome IN (${sqlList(ExecutionOutcomeSchema.options)})),
  failure_kind         TEXT CHECK (failure_kind IS NULL OR failure_kind IN (${sqlList(FailureKindSchema.options)})),
  started_at           TEXT,
  ended_at             TEXT NOT NULL,
  duration_seconds     REAL CHECK (duration_seconds IS NULL OR duration_seconds >= 0),
  internal_retry_count INTEGER NOT NULL CHECK (internal_retry_count >= 0),
  quality_gate         TEXT NOT NULL CHECK (quality_gate IN (${sqlList(RecordedQualityGateSchema.options)})),
  tests_pass           INTEGER CHECK (tests_pass IS NULL OR tests_pass >= 0),
  tests_fail           INTEGER CHECK (tests_fail IS NULL OR tests_fail >= 0),
  tests_not_run        INTEGER CHECK (tests_not_run IS NULL OR tests_not_run >= 0),
  review_independence  TEXT NOT NULL CHECK (review_independence IN (${sqlList(RecordedReviewIndependenceSchema.options)})),
  rework               TEXT NOT NULL CHECK (rework IN (${sqlList(ReworkSchema.options)})),
  observed_json        TEXT NOT NULL DEFAULT '[]',
  observed_attribution TEXT NOT NULL DEFAULT 'unknown' CHECK (observed_attribution IN (${sqlList(ConsumptionAttributionSchema.options)})),
  observed_source      TEXT NOT NULL DEFAULT 'none' CHECK (observed_source IN (${sqlList(ConsumptionSourceSchema.options)})),
  observed_at          TEXT,
  concurrent_attempts  INTEGER CHECK (concurrent_attempts IS NULL OR concurrent_attempts >= 0),
  external_drift       INTEGER CHECK (external_drift IS NULL OR external_drift IN (0, 1)),
  api_list_price_usd   REAL CHECK (api_list_price_usd IS NULL OR api_list_price_usd >= 0),
  recorded_at          TEXT NOT NULL,
  CHECK ((tests_pass IS NULL) = (tests_fail IS NULL) AND (tests_pass IS NULL) = (tests_not_run IS NULL))
) STRICT;

CREATE INDEX IF NOT EXISTS execution_records_kind_complexity ON execution_records(kind, complexity);
CREATE INDEX IF NOT EXISTS execution_records_route ON execution_records(route_id);

CREATE TRIGGER IF NOT EXISTS execution_records_no_delete
BEFORE DELETE ON execution_records
BEGIN SELECT RAISE(ABORT, 'execution_records are append-only'); END;

CREATE TRIGGER IF NOT EXISTS execution_records_core_immutable
BEFORE UPDATE OF attempt_id, run_id, task_id, ordinal, kind, complexity, implementation_load, risk, mode, review_required,
  route_id, provider_instance_id, model_id, reasoning_effort, tier, predicted_json, outcome, failure_kind, started_at,
  ended_at, duration_seconds, internal_retry_count, recorded_at ON execution_records
BEGIN SELECT RAISE(ABORT, 'execution_records core columns are immutable'); END;

CREATE TRIGGER IF NOT EXISTS execution_records_observation_once
BEFORE UPDATE OF observed_json, observed_attribution, observed_source, observed_at, concurrent_attempts, external_drift ON execution_records
WHEN OLD.observed_at IS NOT NULL
BEGIN SELECT RAISE(ABORT, 'observed consumption can be attached only once'); END;

CREATE TRIGGER IF NOT EXISTS execution_records_verification_once
BEFORE UPDATE OF quality_gate, tests_pass, tests_fail, tests_not_run, review_independence, rework, api_list_price_usd ON execution_records
WHEN OLD.quality_gate IN ('passed', 'failed')
BEGIN SELECT RAISE(ABORT, 'verified results are immutable'); END;

CREATE TABLE IF NOT EXISTS policy_history (
  version        INTEGER PRIMARY KEY CHECK (version >= 1),
  policy_version INTEGER NOT NULL CHECK (policy_version >= 1),
  policy_hash    TEXT NOT NULL CHECK (length(policy_hash) BETWEEN 16 AND 64 AND policy_hash NOT GLOB '*[^0-9a-f]*'),
  tuning_hash    TEXT CHECK (tuning_hash IS NULL OR (length(tuning_hash) BETWEEN 16 AND 64 AND tuning_hash NOT GLOB '*[^0-9a-f]*')),
  sections_json  TEXT NOT NULL,
  recorded_at    TEXT NOT NULL
) STRICT;

CREATE TRIGGER IF NOT EXISTS policy_history_sequential
BEFORE INSERT ON policy_history
WHEN NEW.version != COALESCE((SELECT MAX(version) FROM policy_history), 0) + 1
BEGIN SELECT RAISE(ABORT, 'policy_history versions must be sequential'); END;
CREATE TRIGGER IF NOT EXISTS policy_history_no_update
BEFORE UPDATE ON policy_history
BEGIN SELECT RAISE(ABORT, 'policy_history is append-only'); END;
CREATE TRIGGER IF NOT EXISTS policy_history_no_delete
BEFORE DELETE ON policy_history
BEGIN SELECT RAISE(ABORT, 'policy_history is append-only'); END;
`;

/**
 * V11（AO-012 独立レビュー R1-4）: 実績の「一度だけの更新」をトリガーで強制する。
 * - 検証結果: 反映後の品質ゲート（`NEW.quality_gate`）は `passed` / `failed` だけ。`incomplete` / `unknown` への更新（検証待ちのままの再更新）は拒否する。
 * - 観測消費: 反映後に `observed_at` が NULL のままの更新（何度でも更新できる状態）を拒否する。
 */
const SCHEMA_V11 = `
DROP TRIGGER IF EXISTS execution_records_observation_once;
CREATE TRIGGER execution_records_observation_once
BEFORE UPDATE OF observed_json, observed_attribution, observed_source, observed_at, concurrent_attempts, external_drift ON execution_records
WHEN OLD.observed_at IS NOT NULL OR NEW.observed_at IS NULL
BEGIN SELECT RAISE(ABORT, 'observed consumption can be attached only once'); END;

DROP TRIGGER IF EXISTS execution_records_verification_once;
CREATE TRIGGER execution_records_verification_once
BEFORE UPDATE OF quality_gate, tests_pass, tests_fail, tests_not_run, review_independence, rework, api_list_price_usd ON execution_records
WHEN OLD.quality_gate IN ('passed', 'failed') OR NEW.quality_gate NOT IN ('passed', 'failed')
BEGIN SELECT RAISE(ABORT, 'verified results are immutable'); END;
`;

const MIGRATIONS: readonly { version: number; sql: string }[] = [
  { version: 1, sql: SCHEMA_V1 },
  { version: 2, sql: SCHEMA_V2 },
  { version: 3, sql: SCHEMA_V3 },
  { version: 4, sql: SCHEMA_V4 },
  { version: 5, sql: SCHEMA_V5 },
  { version: 6, sql: SCHEMA_V6 },
  { version: 7, sql: SCHEMA_V7 },
  { version: 8, sql: SCHEMA_V8 },
  { version: 9, sql: SCHEMA_V9 },
  { version: 10, sql: SCHEMA_V10 },
  { version: 11, sql: SCHEMA_V11 },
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
  'quota_pools',
  'quota_snapshots',
  'quota_windows',
  'quota_reservations',
  'quota_reservation_windows',
  'execution_slots',
  'quota_reflection_ledger',
  'unattributed_drift',
  'slot_policy',
  'writer_lease',
  'dispatch_launch_stages',
  'attempt_profiles',
  'execution_records',
  'policy_history',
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
    const where = parsed.error.issues.map((i) => `${safeIssuePath(i.path, schema)}:${i.code}`).join(', ');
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
// 使用枠（AO-008）: 値の整形・行 ↔ レコード
// ---------------------------------------------------------------------------

/** 識別子の配列（JSON 列）。各要素を識別子として検査し、伏せ字化で変わる値は保存しない。 */
function safeIdList(values: readonly string[], field: string): string {
  return JSON.stringify(values.map((v) => safeId(v, field)));
}

function safeIdListOrNull(values: readonly string[] | undefined, field: string): string | null {
  return values === undefined ? null : safeIdList(values, field);
}

/** `poolId → planEpoch` のマップ（キーは識別子として検査する）。 */
function safeEpochMap(map: Readonly<Record<string, number>>): string {
  const out: Record<string, number> = {};
  for (const [key, value] of Object.entries(map)) {
    Object.defineProperty(out, safeId(key, 'planEpochs key'), { value, enumerable: true, writable: true, configurable: true });
  }
  return JSON.stringify(out);
}

function parseJson(row: Row, column: string): unknown {
  return JSON.parse(str(row, column));
}

function parseJsonOrNull(row: Row, column: string): unknown {
  const value = strOrNull(row, column);
  return value === null ? null : JSON.parse(value);
}

function num(row: Row, column: string): number {
  const value = row[column];
  if (typeof value === 'number') return value;
  if (typeof value === 'bigint') return Number(value);
  throw new StorageValidationError(`unexpected value in column ${column}`);
}

function numOrNull(row: Row, column: string): number | null {
  const value = row[column];
  if (value === null || value === undefined) return null;
  return num(row, column);
}

function stringArray(value: unknown, column: string): string[] {
  if (!Array.isArray(value) || !value.every((v) => typeof v === 'string')) {
    throw new StorageValidationError(`unexpected value in column ${column}`);
  }
  return value as string[];
}

function toPool(row: Row): UsagePoolState {
  return {
    poolId: str(row, 'pool_id'),
    layer: str(row, 'layer') as UsagePoolState['layer'],
    parentAccountPoolId: strOrNull(row, 'parent_account_pool_id'),
    lifecycle: str(row, 'lifecycle') as UsagePoolState['lifecycle'],
    providerBlocked: int(row, 'provider_blocked') === 1,
    blockedUntil: strOrNull(row, 'blocked_until'),
    blockedAt: strOrNull(row, 'blocked_at'),
    planEpoch: int(row, 'plan_epoch'),
    observedPlanIdentity: strOrNull(row, 'observed_plan_identity'),
    requiredWindowIds: stringArray(parseJson(row, 'required_window_ids_json'), 'required_window_ids_json'),
    stickyScopedWindows: parseJson(row, 'sticky_scoped_windows_json') as UsagePoolState['stickyScopedWindows'],
    epochStartedAt: strOrNull(row, 'epoch_started_at'),
    planChangeDetectedAt: strOrNull(row, 'plan_change_detected_at'),
    planConfirmed: int(row, 'plan_confirmed') === 1,
    latestSnapshotId: strOrNull(row, 'latest_snapshot_id'),
    latestSchemaStatus: strOrNull(row, 'latest_schema_status') as UsagePoolState['latestSchemaStatus'],
    latestObservedAt: strOrNull(row, 'latest_observed_at'),
    lastFullObservedAt: strOrNull(row, 'last_full_observed_at'),
    updatedAt: str(row, 'updated_at'),
  };
}

function toSnapshot(row: Row): QuotaSnapshotRecord {
  return {
    snapshotId: str(row, 'snapshot_id'),
    poolId: str(row, 'pool_id'),
    planEpoch: int(row, 'plan_epoch'),
    observedPlanIdentity: strOrNull(row, 'observed_plan_identity'),
    observedAt: str(row, 'observed_at'),
    source: str(row, 'source'),
    completeness: str(row, 'completeness') as QuotaSnapshotRecord['completeness'],
    schemaStatus: str(row, 'schema_status') as QuotaSnapshotRecord['schemaStatus'],
    windowCount: int(row, 'window_count'),
    errors: stringArray(parseJson(row, 'errors_json'), 'errors_json'),
    ingestedAt: str(row, 'ingested_at'),
  };
}

function toWindow(row: Row): StoredQuotaWindow {
  const models = parseJsonOrNull(row, 'applies_to_models_json');
  const duration = numOrNull(row, 'duration_minutes');
  return {
    poolId: str(row, 'pool_id'),
    windowId: str(row, 'window_id'),
    kind: str(row, 'kind') as StoredQuotaWindow['kind'],
    scope: str(row, 'scope') as StoredQuotaWindow['scope'],
    remainingPercent: numOrNull(row, 'remaining_percent'),
    resetsAt: strOrNull(row, 'resets_at'),
    ...(duration === null ? {} : { durationMinutes: duration }),
    observedAt: str(row, 'observed_at'),
    source: str(row, 'source'),
    confidence: str(row, 'confidence') as StoredQuotaWindow['confidence'],
    ...(models === null ? {} : { appliesToModels: stringArray(models, 'applies_to_models_json') }),
    required: int(row, 'required') === 1,
    planEpoch: int(row, 'plan_epoch'),
    snapshotId: strOrNull(row, 'snapshot_id'),
  };
}

function toReservationWindow(row: Row): ReservationWindow {
  const models = parseJsonOrNull(row, 'applies_to_models_json');
  return {
    poolId: str(row, 'pool_id'),
    windowId: str(row, 'window_id'),
    ...(models === null ? {} : { appliesToModels: stringArray(models, 'applies_to_models_json') }),
    lowerPercent: num(row, 'lower_percent'),
    expectedPercent: num(row, 'expected_percent'),
    upperPercent: num(row, 'upper_percent'),
    unreflectedPercent: num(row, 'unreflected_percent'),
    baselineRemainingPercent: numOrNull(row, 'baseline_remaining_percent'),
    periodResetsAt: strOrNull(row, 'period_resets_at'),
    baselineObservedAt: strOrNull(row, 'baseline_observed_at'),
  };
}

function toReservation(row: Row, windows: ReservationWindow[]): QuotaReservationRecord {
  return {
    reservationId: str(row, 'reservation_id'),
    runId: str(row, 'run_id'),
    taskId: str(row, 'task_id'),
    attemptId: strOrNull(row, 'attempt_id'),
    routeId: str(row, 'route_id'),
    status: str(row, 'status') as ReservationStatus,
    poolIds: stringArray(parseJson(row, 'pool_ids_json'), 'pool_ids_json'),
    planEpochs: parseJson(row, 'plan_epochs_json') as Record<string, number>,
    snapshotIds: stringArray(parseJson(row, 'snapshot_ids_json'), 'snapshot_ids_json'),
    windows,
    createdAt: str(row, 'created_at'),
    updatedAt: str(row, 'updated_at'),
    expiresAt: strOrNull(row, 'expires_at'),
    claimedAt: strOrNull(row, 'claimed_at'),
    activeAt: strOrNull(row, 'active_at'),
    settledAt: strOrNull(row, 'settled_at'),
    releasedAt: strOrNull(row, 'released_at'),
    releaseReason: strOrNull(row, 'release_reason'),
  };
}

function toSlot(row: Row): ExecutionSlotRecord {
  return {
    slotId: str(row, 'slot_id'),
    slotIndex: int(row, 'slot_index'),
    slotLimit: int(row, 'slot_limit'),
    reservationId: str(row, 'reservation_id'),
    taskId: str(row, 'task_id'),
    attemptId: strOrNull(row, 'attempt_id'),
    status: str(row, 'status') as ExecutionSlotStatus,
    acquiredAt: str(row, 'acquired_at'),
    endedAt: strOrNull(row, 'ended_at'),
  };
}

function toLedger(row: Row): ReflectionLedgerRecord {
  return {
    poolId: str(row, 'pool_id'),
    windowId: str(row, 'window_id'),
    scopeKey: str(row, 'scope_key'),
    periodResetsAt: strOrNull(row, 'period_resets_at'),
    baselineRemainingPercent: num(row, 'baseline_remaining_percent'),
    creditedPercent: num(row, 'credited_percent'),
    baselineObservedAt: str(row, 'baseline_observed_at'),
    planEpoch: int(row, 'plan_epoch'),
    pendingEvents: validate(ReflectionLedgerRecordSchema.shape.pendingEvents, parseJson(row, 'pending_events_json'), 'pending_events_json'),
  };
}

function toDrift(row: Row): UnattributedDriftRecord {
  return {
    driftId: str(row, 'drift_id'),
    poolId: str(row, 'pool_id'),
    windowId: str(row, 'window_id'),
    scopeKey: str(row, 'scope_key'),
    kind: str(row, 'kind') as UnattributedDriftRecord['kind'],
    periodResetsAt: strOrNull(row, 'period_resets_at'),
    observedAt: str(row, 'observed_at'),
    observedDeltaPercent: num(row, 'observed_delta_percent'),
    attributedPercent: num(row, 'attributed_percent'),
    excessPercent: num(row, 'excess_percent'),
    snapshotId: strOrNull(row, 'snapshot_id'),
    note: strOrNull(row, 'note'),
    recordedAt: str(row, 'recorded_at'),
  };
}

function intOrNull(row: Row, column: string): number | null {
  const value = row[column];
  if (value === null || value === undefined) return null;
  return int(row, column);
}

function toProfile(row: Row): AttemptProfile {
  return validate(
    AttemptProfileSchema,
    {
      attemptId: str(row, 'attempt_id'),
      runId: str(row, 'run_id'),
      taskId: str(row, 'task_id'),
      kind: str(row, 'kind'),
      complexity: intOrNull(row, 'complexity'),
      implementationLoad: intOrNull(row, 'implementation_load'),
      risk: strOrNull(row, 'risk'),
      mode: strOrNull(row, 'mode'),
      reviewRequired: strOrNull(row, 'review_required'),
      routeId: str(row, 'route_id'),
      providerInstanceId: strOrNull(row, 'provider_instance_id'),
      modelId: strOrNull(row, 'model_id'),
      reasoningEffort: strOrNull(row, 'reasoning_effort'),
      tier: intOrNull(row, 'tier'),
      recordedAt: str(row, 'recorded_at'),
    },
    'attempt profile row',
  );
}

function toExecutionRecord(row: Row): ExecutionRecord {
  const pass = intOrNull(row, 'tests_pass');
  const fail = intOrNull(row, 'tests_fail');
  const notRun = intOrNull(row, 'tests_not_run');
  const drift = intOrNull(row, 'external_drift');
  return validate(
    ExecutionRecordSchema,
    {
      attemptId: str(row, 'attempt_id'),
      runId: str(row, 'run_id'),
      taskId: str(row, 'task_id'),
      ordinal: int(row, 'ordinal'),
      kind: strOrNull(row, 'kind'),
      complexity: intOrNull(row, 'complexity'),
      implementationLoad: intOrNull(row, 'implementation_load'),
      risk: strOrNull(row, 'risk'),
      mode: strOrNull(row, 'mode'),
      reviewRequired: strOrNull(row, 'review_required'),
      routeId: strOrNull(row, 'route_id'),
      providerInstanceId: strOrNull(row, 'provider_instance_id'),
      modelId: strOrNull(row, 'model_id'),
      reasoningEffort: strOrNull(row, 'reasoning_effort'),
      tier: intOrNull(row, 'tier'),
      predicted: parseJson(row, 'predicted_json'),
      outcome: str(row, 'outcome'),
      failureKind: strOrNull(row, 'failure_kind'),
      startedAt: strOrNull(row, 'started_at'),
      endedAt: str(row, 'ended_at'),
      durationSeconds: numOrNull(row, 'duration_seconds'),
      internalRetryCount: int(row, 'internal_retry_count'),
      qualityGate: str(row, 'quality_gate'),
      tests: pass === null || fail === null || notRun === null ? null : { pass, fail, notRun },
      reviewIndependence: str(row, 'review_independence'),
      rework: str(row, 'rework'),
      observed: parseJson(row, 'observed_json'),
      observedAttribution: str(row, 'observed_attribution'),
      observedSource: str(row, 'observed_source'),
      observedAt: strOrNull(row, 'observed_at'),
      concurrentAttempts: intOrNull(row, 'concurrent_attempts'),
      externalDrift: drift === null ? null : drift === 1,
      apiListPriceUsd: numOrNull(row, 'api_list_price_usd'),
      recordedAt: str(row, 'recorded_at'),
    },
    'execution record row',
  );
}

function toPolicyHistory(row: Row): PolicyHistoryEntry {
  return validate(
    PolicyHistoryEntrySchema,
    {
      version: int(row, 'version'),
      policyVersion: int(row, 'policy_version'),
      policyHash: str(row, 'policy_hash'),
      tuningHash: strOrNull(row, 'tuning_hash'),
      sections: parseJson(row, 'sections_json'),
      recordedAt: str(row, 'recorded_at'),
    },
    'policy history row',
  );
}

function placeholders(count: number): string {
  return Array.from({ length: count }, () => '?').join(', ');
}

// ---------------------------------------------------------------------------
// SqliteStorage
// ---------------------------------------------------------------------------

export interface SqliteStorageOptions {
  /** DB ファイルのパス、または `:memory:`。空白を含むパスもそのまま扱う。 */
  dbPath: string;
  /**
   * 指定すると（ファイル DB のみ。`:memory:` は対象外）、起動可能ライターの DB 内リースを取りに行く（R7）。
   * 取得できたストレージは、書込みトランザクションごとに同じトランザクション内でリースを確認する（フェンス）。取得できなかった
   * ストレージは**一切書かない**（スキーマ移行も行わず、書込みは `WriterLeaseNotHeldError`）。未指定は従来どおり（リースなし・フェンスなし）。
   */
  writerLease?: WriterLeaseOptions;
  /**
   * 読み取り専用で開く（R1-1。ファイル DB のみ。`:memory:` は永続状態がないので対象外）。`DatabaseSync` を `readOnly: true` で開き、
   * WAL への切替え・スキーマ移行・リース取得を一切行わない（DB ファイルのバイト列もジャーナルモードも変えない）。書込みは `StorageReadOnlyError`。
   * スキーマが未作成・古い（適用済みの移行が足りない）ときはコンストラクタで `StorageSchemaUnavailableError`（DB は変更しない）。
   * `writerLease` と同時には指定できない。
   */
  readOnly?: boolean;
}

/** 読み取り専用で開いたストレージへの書込み。メッセージに入力値を含めない。 */
export class StorageReadOnlyError extends Error {
  constructor() {
    super('storage is read-only');
    this.name = 'StorageReadOnlyError';
  }
}

/** 読み取り専用で開いた DB のスキーマが未作成・古い（移行が必要）。読み取り専用は移行しないため、DB を変更せずに拒否する。 */
export class StorageSchemaUnavailableError extends Error {
  constructor() {
    super('database schema is missing or older than this version (open it once with a writable Mochiya process to migrate)');
    this.name = 'StorageSchemaUnavailableError';
  }
}

export class SqliteStorage implements QuotaStorage, LaunchStageStorage, AnalyticsStorage {
  readonly runs: RunRepository;
  readonly tasks: TaskRepository;
  readonly attempts: AttemptRepository;
  readonly dispatchIntents: DispatchIntentRepository;
  readonly decisions: DecisionRepository;
  readonly checkpoints: CheckpointRepository;
  readonly approvals: ApprovalRepository;
  readonly quota: QuotaRepository;
  readonly analytics: AnalyticsRepository;

  readonly #db: DatabaseSync;
  #depth = 0;
  #savepointSeq = 0;
  /** リースの状態（R7）。`not-required` の間は従来どおり（フェンスなし）。 */
  #lease: WriterLeaseState = { status: 'not-required' };
  #leaseToken: string | null = null;
  /** 最外側のトランザクションで、リースの確認（フェンス）が済んだか。最外側が終わるたびに戻す。 */
  #fenceChecked = false;
  /** リース対象のファイル DB の絶対パス（`:memory:`・リース不要なら null）。ハードリンク検査（R8-1）に使う。 */
  readonly #leasedDbPath: string | null;
  /** 取得時に記録した DB 本体の同一性。以降の確認で、別のファイルへの入れ替え・`nlink > 1` を検出する。 */
  #dbIdentity: DbFileIdentity | null = null;
  /** 読み取り専用（R1-1）。書込み・移行・WAL 切替え・リース取得をしない。 */
  readonly #readOnly: boolean;

  constructor(options: SqliteStorageOptions) {
    this.#readOnly = options.readOnly === true && options.dbPath !== ':memory:';
    if (this.#readOnly && options.writerLease !== undefined) throw new TypeError('readOnly cannot be combined with writerLease');
    if (this.#readOnly) {
      // 読み取り専用: PRAGMA journal_mode / 移行 / リースのいずれも行わない（`PRAGMA busy_timeout` と `foreign_keys` は接続ローカルで DB を書かない）
      this.#leasedDbPath = null;
      this.#db = new DatabaseSync(options.dbPath, { readOnly: true, enableForeignKeyConstraints: true, timeout: 5000 });
      this.#db.exec('PRAGMA busy_timeout = 5000');
      try {
        this.#assertSchemaCurrent();
      } catch (error) {
        this.#db.close();
        throw error;
      }
      this.runs = this.#runRepository();
      this.tasks = this.#taskRepository();
      this.attempts = this.#attemptRepository();
      this.dispatchIntents = this.#dispatchIntentRepository();
      this.decisions = this.#decisionRepository();
      this.checkpoints = this.#checkpointRepository();
      this.approvals = this.#approvalRepository();
      this.quota = this.#quotaRepository();
      this.analytics = this.#analyticsRepository();
      return;
    }
    // R9-2: リース対象は、シンボリックリンクを解決した実パスで検査し、SQLite も同じ実パスで開く（実際に使われるサイドカーを検査する）
    const resolved =
      options.writerLease !== undefined && dbNeedsWriterLease(options.dbPath) ? resolveDbRealPath(options.dbPath) : null;
    this.#leasedDbPath = resolved?.path ?? null;
    // R10-1 / R11-1: 実パスに解決できなかったシンボリックリンクは、解決に失敗した時点の判定で（開く前に）リースを取らないと決める
    const danglingAlias = resolved?.unresolvedSymlink === true;
    this.#db = new DatabaseSync(this.#leasedDbPath ?? options.dbPath, { enableForeignKeyConstraints: true, timeout: 5000 });
    this.#db.exec('PRAGMA busy_timeout = 5000');
    this.#db.exec('PRAGMA foreign_keys = ON');
    if (options.writerLease !== undefined && dbNeedsWriterLease(options.dbPath)) {
      // 取得できなかったストレージは、スキーマ移行も WAL への切替えも含め、DB を一切書かない（R7-1）
      if (danglingAlias) this.#lease = { status: 'not-held', denial: 'io-error' };
      else this.#acquireWriterLease(options.writerLease);
      if (this.#lease.status === 'held') {
        this.#db.exec('PRAGMA journal_mode = WAL');
        // SQLite は `-wal` / `-shm` を最初の読取りで作るので、固定する前に 1 回読んで実体を作らせる（固定前の入れ替えの隙を作らない）
        this.#db.prepare('SELECT COUNT(*) AS n FROM writer_lease').get();
        // R9-1: WAL へ切り替えて作られた `-wal` / `-shm` の同一性をここで固定する（以降、消えた・入れ替わったら保持していない扱い）
        const check = this.#leasedDbPath === null ? null : checkDbFiles(this.#leasedDbPath, this.#dbIdentity);
        if (check !== null && check.ok && check.identity !== null) this.#dbIdentity = check.identity;
        else if (check !== null) this.#releaseAfterFileDenial(!check.ok && check.reason === 'hardlinked' ? 'db-hardlinked' : 'io-error');
      }
    } else {
      if (options.dbPath !== ':memory:') this.#db.exec('PRAGMA journal_mode = WAL');
      this.#migrate();
    }

    this.runs = this.#runRepository();
    this.tasks = this.#taskRepository();
    this.attempts = this.#attemptRepository();
    this.dispatchIntents = this.#dispatchIntentRepository();
    this.decisions = this.#decisionRepository();
    this.checkpoints = this.#checkpointRepository();
    this.approvals = this.#approvalRepository();
    this.quota = this.#quotaRepository();
    this.analytics = this.#analyticsRepository();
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

    // リースを持たない・読み取り専用のストレージは書かないので、書込みロックを取らない（読み取りだけの `transaction` がライターを待たせない）
    this.#db.exec(this.#lease.status === 'not-held' || this.#readOnly ? 'BEGIN' : 'BEGIN IMMEDIATE');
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
      this.#fenceChecked = false;
    }
  }

  /** リースの状態（取得時に決まる）。`held` でも、いまも保持しているかは `holdsWriterLease()` で確認する。 */
  get writerLease(): WriterLeaseState {
    return this.#lease;
  }

  /**
   * いまもこのストレージが DB の起動可能ライターか（DB の行が自分のトークンと epoch のまま）。同期。読めなければ false（fail-closed）。
   * リースを要求していない（`not-required`）ストレージは true。書込みの安全性はこの確認ではなく、書込みごとのフェンスが保証する。
   * ファイル DB では、本体・`-wal`・`-shm` が `nlink > 1`（ハードリンク）でなく、取得時と同じファイルであることも確認する（R8-1。同期）。
   */
  holdsWriterLease(): boolean {
    if (this.#lease.status === 'not-required') return true;
    if (this.#lease.status !== 'held' || this.#leaseToken === null || !this.#db.isOpen) return false;
    // R8-1: DB ファイルがハードリンクされた（別のパスから別の WAL で同じ DB 本体を開ける）・入れ替えられたら保持していない扱い
    if (!this.#dbFilesIntact()) return false;
    try {
      return leaseMatches(this.#db, this.#leaseToken, this.#lease.epoch);
    } catch {
      return false;
    }
  }

  /**
   * フェンス（R7）。リースを要求したストレージの書込みの直前に呼ぶ。保持しない（取得できなかった）ストレージは `WriterLeaseNotHeldError`、
   * 失った（引き継がれた・行が消えた）ストレージは `WriterLeaseLostError`。最外側のトランザクションの最初の書込みで確認する
   * （最外側は `BEGIN IMMEDIATE` で書込みロックを持つので、確認から COMMIT まで他者はリースを変えられない）。
   * 失敗はトランザクション全体を巻き戻す（部分書込みなし）。
   */
  #fence(): void {
    if (this.#lease.status === 'not-required' || this.#fenceChecked) return;
    if (this.#lease.status === 'not-held' || this.#leaseToken === null) throw new WriterLeaseNotHeldError();
    // R8-1: ハードリンクされた DB では、別のプロセスが別の WAL で書ける。以降の書込みはリースを失ったものとして拒否する
    if (!this.#dbFilesIntact()) throw new WriterLeaseLostError();
    if (!leaseMatches(this.#db, this.#leaseToken, this.#lease.epoch)) throw new WriterLeaseLostError();
    this.#fenceChecked = true;
  }

  /** リース対象のファイル DB が、取得時と同じファイルのままハードリンクされていないか（R8-1）。対象外（`:memory:` 等）は true。 */
  #dbFilesIntact(): boolean {
    if (this.#leasedDbPath === null) return true;
    const check = checkDbFiles(this.#leasedDbPath, this.#dbIdentity);
    // 初めて観測したサイドカーを固定し直す（R9-1）。失敗時は固定を変えない
    if (check.ok && check.identity !== null && this.#dbIdentity !== null) this.#dbIdentity = check.identity;
    return check.ok;
  }

  /** WAL 切替え直後の検査で失敗したとき、取ったリースを返して取得失敗にする（R9-1）。 */
  #releaseAfterFileDenial(denial: 'db-hardlinked' | 'io-error'): void {
    if (this.#leaseToken !== null) {
      try {
        deleteLease(this.#db, this.#leaseToken);
      } catch {
        // 消せなければ、古いリースとして次の起動が（pid 不在を証明して）引き継ぐ
      }
    }
    this.#leaseToken = null;
    this.#lease = { status: 'not-held', denial };
  }

  /**
   * リースの取得（コンストラクタ専用）。`BEGIN IMMEDIATE` の中で、判定 → 勝てた場合だけ未適用のスキーマ移行 → リース行の書込みを
   * 一括で行う。負けたときは何も書かない。別のライターが長く書込みロックを持っていて待ちきれない場合も取得失敗（`io-error`）。
   */
  #acquireWriterLease(options: WriterLeaseOptions): void {
    // R8-1: ハードリンクされた DB は、別のパス（別の WAL）から別のプロセスが同時にライターになれるので、何も書かずに取得を拒否する
    if (this.#leasedDbPath !== null) {
      const pre = checkDbFiles(this.#leasedDbPath, null);
      if (!pre.ok) {
        this.#lease = { status: 'not-held', denial: pre.reason === 'hardlinked' ? 'db-hardlinked' : 'io-error' };
        return;
      }
    }
    try {
      this.transaction(() => {
        const decision = decideLease(this.#db, options);
        if (!decision.ok) {
          this.#lease = { status: 'not-held', denial: decision.denial };
          return;
        }
        this.#migrate();
        this.#leaseToken = writeLease(this.#db, decision.epoch, options);
        this.#lease = { status: 'held', epoch: decision.epoch };
      });
      if (this.#lease.status === 'held' && this.#leasedDbPath !== null) {
        // 取得後に本体の同一性を記録する。この間にハードリンクされていたら（競合）、取ったリースを返して拒否する
        const post = checkDbFiles(this.#leasedDbPath, null);
        if (post.ok && post.identity !== null) {
          this.#dbIdentity = post.identity;
        } else {
          if (this.#leaseToken !== null) {
            try {
              deleteLease(this.#db, this.#leaseToken);
            } catch {
              // 消せなければ、古いリースとして次の起動が（pid 不在を証明して）引き継ぐ
            }
          }
          this.#leaseToken = null;
          this.#lease = { status: 'not-held', denial: !post.ok && post.reason === 'hardlinked' ? 'db-hardlinked' : 'io-error' };
        }
      }
    } catch (error) {
      if (/locked|busy/i.test(error instanceof Error ? error.message : '')) {
        this.#leaseToken = null;
        this.#lease = { status: 'not-held', denial: 'io-error' };
        return;
      }
      throw error;
    }
  }

  // -------------------------------------------------------------------------
  // 外部起動の段階マーカー（R8-2）
  // -------------------------------------------------------------------------

  /** 自分（このストレージの現在のライター）の識別。リースを持たない場合は epoch 0・ref `none`（記録したライターを証明できない）。 */
  #writerIdentity(): { epoch: number; ref: string } {
    if (this.#lease.status === 'held' && this.#leaseToken !== null) {
      return { epoch: this.#lease.epoch, ref: createHash('sha256').update(this.#leaseToken).digest('hex').slice(0, 16) };
    }
    return { epoch: 0, ref: 'none' };
  }

  recordIntentStage(intentId: string, at: string): void {
    const id = safeId(intentId, 'intentId');
    const recordedAt = validate(DispatchIntentRecordSchema.shape.updatedAt, at, 'recordedAt');
    const writer = this.#writerIdentity();
    this.#run(
      'INSERT INTO dispatch_launch_stages (intent_id, writer_epoch, writer_ref, recorded_at, launch_started_at) VALUES (?, ?, ?, ?, NULL)',
      id,
      writer.epoch,
      writer.ref,
      recordedAt,
    );
  }

  markLaunchStarted(intentId: string, at: string): void {
    const id = safeId(intentId, 'intentId');
    const startedAt = validate(DispatchIntentRecordSchema.shape.updatedAt, at, 'launchStartedAt');
    this.transaction(() => {
      this.#fence(); // リースを失っていれば、意図の状態より先にこれで拒否する（何も書かない）
      // 起動してよいのは、意図がまだ `INTENT_RECORDED` のときだけ（別のライターの照合が取消した意図に起動マーカーを付けない）
      const intent = this.#get('SELECT status FROM dispatch_intents WHERE intent_id = ?', id);
      if (intent === undefined || str(intent, 'status') !== 'INTENT_RECORDED') throw new IntentNotLaunchableError();
      const stage = this.#get('SELECT launch_started_at FROM dispatch_launch_stages WHERE intent_id = ?', id);
      if (stage === undefined) throw new IntentNotLaunchableError();
      if (strOrNull(stage, 'launch_started_at') !== null) return;
      this.#requireChanged(
        this.#run('UPDATE dispatch_launch_stages SET launch_started_at = ? WHERE intent_id = ? AND launch_started_at IS NULL', startedAt, id),
        'launch stage',
      );
    });
  }

  classifyIntentLaunchStage(intentId: string): IntentLaunchStage {
    const row = this.#get('SELECT writer_epoch, writer_ref, launch_started_at FROM dispatch_launch_stages WHERE intent_id = ?', intentId);
    if (row === undefined) return 'unknown';
    if (strOrNull(row, 'launch_started_at') !== null) return 'launch-started';
    // 「起動されていない」と証明できるのは、リースを保持する（フェンスで旧ライターを締め出せる）いまのライターだけ
    if (this.#lease.status !== 'held' || !this.holdsWriterLease()) return 'unknown';
    // リースなしで記録された意図（epoch 0）は、記録したライターが生きていてもフェンスされないので証明できない
    if (num(row, 'writer_epoch') < 1) return 'unknown';
    const self = this.#writerIdentity();
    return num(row, 'writer_epoch') === self.epoch && str(row, 'writer_ref') === self.ref ? 'unknown' : 'prior-writer-no-launch';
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
    if (this.#db.isOpen) {
      if (this.#lease.status === 'held' && this.#leaseToken !== null) {
        try {
          deleteLease(this.#db, this.#leaseToken);
        } catch {
          // 消せなければ、古いリースとして次の起動が（pid 不在を証明して）引き継ぐ
        }
      }
      this.#db.close();
    }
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

  /** 読み取り専用で開いた DB が、このバージョンの全移行を適用済みか（`schema_migrations` を読むだけ）。そうでなければ `StorageSchemaUnavailableError`。 */
  #assertSchemaCurrent(): void {
    try {
      const rows = this.#db.prepare('SELECT version FROM schema_migrations').all() as Array<{ version: number }>;
      const applied = new Set(rows.map((r) => Number(r.version)));
      if (MIGRATIONS.every((m) => applied.has(m.version))) return;
    } catch {
      // 表が無い・読めない（空の DB・別形式）→ 下で拒否する
    }
    throw new StorageSchemaUnavailableError();
  }

  #migrate(): void {
    this.#db.exec('CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL) STRICT');
    for (const migration of MIGRATIONS) {
      const applied = this.#db.prepare('SELECT version FROM schema_migrations WHERE version = ?').get(migration.version);
      if (applied !== undefined) continue;
      this.transaction(() => {
        // 確認から書込みロックを取るまでの間に別の接続が適用した移行を、二重に流さない
        if (this.#db.prepare('SELECT version FROM schema_migrations WHERE version = ?').get(migration.version) !== undefined) return;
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
    if (this.#readOnly) throw new StorageReadOnlyError();
    if (this.#lease.status === 'not-held') throw new WriterLeaseNotHeldError();
    if (this.#lease.status !== 'not-required' && !this.#fenceChecked) {
      // 単独の文（外側のトランザクションなし）も、フェンスの確認と同じトランザクションで実行する
      if (this.#depth === 0) return this.transaction(() => this.#run(sql, ...params));
      this.#fence();
    }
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

  // -------------------------------------------------------------------------
  // quota（AO-008）
  // -------------------------------------------------------------------------

  #quotaRepository(): QuotaRepository {
    const reservationWindows = (reservationId: string): ReservationWindow[] =>
      this.#all(
        'SELECT * FROM quota_reservation_windows WHERE reservation_id = ? ORDER BY pool_id, window_id, scope_key',
        reservationId,
      ).map(toReservationWindow);
    const reservation = (row: Row): QuotaReservationRecord => toReservation(row, reservationWindows(str(row, 'reservation_id')));
    const keyParams = (key: QuotaWindowKey): [string, string, string] => [key.poolId, key.windowId, key.scopeKey];

    return {
      upsertPool: (pool) => {
        const p = validate(UsagePoolStateSchema, {
          poolId: safeId(pool.poolId, 'poolId'),
          layer: pool.layer,
          parentAccountPoolId: safeIdOrNull(pool.parentAccountPoolId, 'parentAccountPoolId'),
          lifecycle: pool.lifecycle,
          providerBlocked: pool.providerBlocked,
          blockedUntil: pool.blockedUntil,
          blockedAt: pool.blockedAt,
          planEpoch: pool.planEpoch,
          observedPlanIdentity: pool.observedPlanIdentity,
          requiredWindowIds: pool.requiredWindowIds,
          stickyScopedWindows: pool.stickyScopedWindows.map((w) => ({
            poolId: w.poolId,
            windowId: w.windowId,
            ...(w.appliesToModels === undefined ? {} : { appliesToModels: [...w.appliesToModels] }),
          })),
          epochStartedAt: pool.epochStartedAt,
          planChangeDetectedAt: pool.planChangeDetectedAt,
          planConfirmed: pool.planConfirmed,
          latestSnapshotId: safeIdOrNull(pool.latestSnapshotId, 'latestSnapshotId'),
          latestSchemaStatus: pool.latestSchemaStatus,
          latestObservedAt: pool.latestObservedAt,
          lastFullObservedAt: pool.lastFullObservedAt,
          updatedAt: pool.updatedAt,
        }, 'usage pool');
        const sticky = JSON.stringify(
          p.stickyScopedWindows.map((w) => ({
            poolId: safeId(w.poolId, 'sticky poolId'),
            windowId: safeId(w.windowId, 'sticky windowId'),
            ...(w.appliesToModels === undefined ? {} : { appliesToModels: JSON.parse(safeIdList(w.appliesToModels, 'appliesToModels')) as string[] }),
          })),
        );
        this.#run(
          `INSERT INTO quota_pools (pool_id, layer, parent_account_pool_id, lifecycle, provider_blocked, blocked_until, blocked_at, plan_epoch,
                                    observed_plan_identity, required_window_ids_json, sticky_scoped_windows_json, epoch_started_at,
                                    plan_change_detected_at, plan_confirmed, latest_snapshot_id, latest_schema_status,
                                    latest_observed_at, last_full_observed_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(pool_id) DO UPDATE SET
             layer = excluded.layer, parent_account_pool_id = excluded.parent_account_pool_id, lifecycle = excluded.lifecycle,
             provider_blocked = excluded.provider_blocked, blocked_until = excluded.blocked_until, blocked_at = excluded.blocked_at,
             plan_epoch = excluded.plan_epoch,
             observed_plan_identity = excluded.observed_plan_identity, required_window_ids_json = excluded.required_window_ids_json,
             sticky_scoped_windows_json = excluded.sticky_scoped_windows_json, epoch_started_at = excluded.epoch_started_at,
             plan_change_detected_at = excluded.plan_change_detected_at, plan_confirmed = excluded.plan_confirmed,
             latest_snapshot_id = excluded.latest_snapshot_id, latest_schema_status = excluded.latest_schema_status,
             latest_observed_at = excluded.latest_observed_at, last_full_observed_at = excluded.last_full_observed_at,
             updated_at = excluded.updated_at`,
          p.poolId,
          p.layer,
          p.parentAccountPoolId,
          p.lifecycle,
          p.providerBlocked ? 1 : 0,
          p.blockedUntil,
          p.blockedAt,
          p.planEpoch,
          safeTextOrNull(p.observedPlanIdentity),
          safeIdList(p.requiredWindowIds, 'requiredWindowIds'),
          sticky,
          p.epochStartedAt,
          p.planChangeDetectedAt,
          p.planConfirmed ? 1 : 0,
          p.latestSnapshotId,
          p.latestSchemaStatus,
          p.latestObservedAt,
          p.lastFullObservedAt,
          p.updatedAt,
        );
      },
      getPool: (poolId) => {
        const row = this.#get('SELECT * FROM quota_pools WHERE pool_id = ?', poolId);
        return row === undefined ? null : toPool(row);
      },
      listPools: () => this.#all('SELECT * FROM quota_pools ORDER BY pool_id').map(toPool),

      insertSnapshot: (record) => {
        const r = validate(QuotaSnapshotRecordSchema, {
          snapshotId: safeId(record.snapshotId, 'snapshotId'),
          poolId: safeId(record.poolId, 'poolId'),
          planEpoch: record.planEpoch,
          observedPlanIdentity: record.observedPlanIdentity,
          observedAt: record.observedAt,
          source: record.source,
          completeness: record.completeness,
          schemaStatus: record.schemaStatus,
          windowCount: record.windowCount,
          errors: [...record.errors],
          ingestedAt: record.ingestedAt,
        }, 'quota snapshot');
        this.#run(
          `INSERT INTO quota_snapshots (snapshot_id, pool_id, plan_epoch, observed_plan_identity, observed_at, source, completeness,
                                        schema_status, window_count, errors_json, ingested_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          r.snapshotId,
          r.poolId,
          r.planEpoch,
          safeTextOrNull(r.observedPlanIdentity),
          r.observedAt,
          safeText(r.source),
          r.completeness,
          r.schemaStatus,
          r.windowCount,
          JSON.stringify(r.errors.map((e) => redactText(e))),
          r.ingestedAt,
        );
      },
      getSnapshot: (snapshotId) => {
        const row = this.#get('SELECT * FROM quota_snapshots WHERE snapshot_id = ?', snapshotId);
        return row === undefined ? null : toSnapshot(row);
      },

      getWindow: (key) => {
        const row = this.#get('SELECT * FROM quota_windows WHERE pool_id = ? AND window_id = ? AND scope_key = ?', ...keyParams(key));
        return row === undefined ? null : toWindow(row);
      },
      listWindows: (poolIds) => {
        if (poolIds.length === 0) return [];
        return this.#all(
          `SELECT * FROM quota_windows WHERE pool_id IN (${placeholders(poolIds.length)}) ORDER BY pool_id, window_id, scope_key`,
          ...poolIds,
        ).map(toWindow);
      },
      upsertWindow: (window) => {
        const w = validate(StoredQuotaWindowSchema, {
          poolId: safeId(window.poolId, 'poolId'),
          windowId: safeId(window.windowId, 'windowId'),
          kind: window.kind,
          scope: window.scope,
          remainingPercent: window.remainingPercent,
          resetsAt: window.resetsAt,
          ...(window.durationMinutes === undefined ? {} : { durationMinutes: window.durationMinutes }),
          observedAt: window.observedAt,
          source: window.source,
          confidence: window.confidence,
          ...(window.appliesToModels === undefined ? {} : { appliesToModels: [...window.appliesToModels] }),
          required: window.required,
          planEpoch: window.planEpoch,
          snapshotId: safeIdOrNull(window.snapshotId, 'snapshotId'),
        }, 'quota window');
        this.#run(
          `INSERT INTO quota_windows (pool_id, window_id, scope_key, kind, scope, remaining_percent, resets_at, duration_minutes,
                                      observed_at, source, confidence, applies_to_models_json, required, plan_epoch, snapshot_id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(pool_id, window_id, scope_key) DO UPDATE SET
             kind = excluded.kind, scope = excluded.scope, remaining_percent = excluded.remaining_percent,
             resets_at = excluded.resets_at, duration_minutes = excluded.duration_minutes, observed_at = excluded.observed_at,
             source = excluded.source, confidence = excluded.confidence, applies_to_models_json = excluded.applies_to_models_json,
             required = excluded.required, plan_epoch = excluded.plan_epoch, snapshot_id = excluded.snapshot_id`,
          w.poolId,
          w.windowId,
          scopeKeyOf(w.appliesToModels),
          w.kind,
          w.scope,
          w.remainingPercent,
          w.resetsAt,
          w.durationMinutes ?? null,
          w.observedAt,
          safeText(w.source),
          w.confidence,
          safeIdListOrNull(w.appliesToModels, 'appliesToModels'),
          w.required ? 1 : 0,
          w.planEpoch,
          w.snapshotId,
        );
      },

      insertReservation: (record) => {
        const r = validate(QuotaReservationRecordSchema, {
          reservationId: safeId(record.reservationId, 'reservationId'),
          runId: safeId(record.runId, 'runId'),
          taskId: safeId(record.taskId, 'taskId'),
          attemptId: safeIdOrNull(record.attemptId, 'attemptId'),
          routeId: safeId(record.routeId, 'routeId'),
          status: record.status,
          poolIds: [...record.poolIds],
          planEpochs: { ...record.planEpochs },
          snapshotIds: [...record.snapshotIds],
          windows: record.windows.map((w) => ({
            poolId: w.poolId,
            windowId: w.windowId,
            ...(w.appliesToModels === undefined ? {} : { appliesToModels: [...w.appliesToModels] }),
            lowerPercent: w.lowerPercent,
            expectedPercent: w.expectedPercent,
            upperPercent: w.upperPercent,
            unreflectedPercent: w.unreflectedPercent,
            baselineRemainingPercent: w.baselineRemainingPercent,
            periodResetsAt: w.periodResetsAt,
            baselineObservedAt: w.baselineObservedAt,
          })),
          createdAt: record.createdAt,
          updatedAt: record.updatedAt,
          expiresAt: record.expiresAt,
          claimedAt: record.claimedAt,
          activeAt: record.activeAt,
          settledAt: record.settledAt,
          releasedAt: record.releasedAt,
          releaseReason: record.releaseReason,
        }, 'quota reservation');
        if (r.status !== 'held') throw new InvalidStateTransitionError('reservation', null, r.status);
        this.transaction(() => {
          try {
            this.#run(
              `INSERT INTO quota_reservations (reservation_id, run_id, task_id, attempt_id, route_id, status, pool_ids_json, plan_epochs_json,
                                               snapshot_ids_json, created_at, updated_at, expires_at, claimed_at, active_at, settled_at,
                                               released_at, release_reason)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
              r.reservationId,
              r.runId,
              r.taskId,
              r.attemptId,
              r.routeId,
              r.status,
              safeIdList(r.poolIds, 'poolIds'),
              safeEpochMap(r.planEpochs),
              safeIdList(r.snapshotIds, 'snapshotIds'),
              r.createdAt,
              r.updatedAt,
              r.expiresAt,
              r.claimedAt,
              r.activeAt,
              r.settledAt,
              r.releasedAt,
              safeTextOrNull(r.releaseReason),
            );
          } catch (error) {
            if (uniqueViolationOn(error, 'quota_reservations.task_id')) {
              throw new TaskConcurrencyConflictError(r.taskId, 'TASK_HAS_UNRESOLVED_RESERVATION');
            }
            throw error;
          }
          for (const w of r.windows) {
            this.#run(
              `INSERT INTO quota_reservation_windows (reservation_id, pool_id, window_id, scope_key, applies_to_models_json, lower_percent,
                                                      expected_percent, upper_percent, unreflected_percent, baseline_remaining_percent,
                                                      period_resets_at, baseline_observed_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
              r.reservationId,
              safeId(w.poolId, 'poolId'),
              safeId(w.windowId, 'windowId'),
              scopeKeyOf(w.appliesToModels),
              safeIdListOrNull(w.appliesToModels, 'appliesToModels'),
              w.lowerPercent,
              w.expectedPercent,
              w.upperPercent,
              w.unreflectedPercent,
              w.baselineRemainingPercent,
              w.periodResetsAt,
              w.baselineObservedAt,
            );
          }
        });
      },
      getReservation: (reservationId) => {
        const row = this.#get('SELECT * FROM quota_reservations WHERE reservation_id = ?', reservationId);
        return row === undefined ? null : reservation(row);
      },
      hasUnresolvedReservation: (taskId) =>
        this.#get(`SELECT 1 AS found FROM quota_reservations WHERE task_id = ? AND status IN (${UNRESOLVED_RESERVATIONS})`, taskId) !==
        undefined,
      listReservationsByStatus: (statuses) => {
        if (statuses.length === 0) return [];
        return this.#all(
          `SELECT * FROM quota_reservations WHERE status IN (${placeholders(statuses.length)}) ORDER BY created_at, reservation_id`,
          ...statuses,
        ).map(reservation);
      },
      updateReservation: (reservationId, patch) => {
        this.transaction(() => {
          const row = this.#get('SELECT status FROM quota_reservations WHERE reservation_id = ?', reservationId);
          if (row === undefined) throw new StorageValidationError('reservation not found');
          const current = str(row, 'status') as ReservationStatus;
          const sets: string[] = ['updated_at = ?'];
          const params: SQLInputValue[] = [validate(QuotaReservationRecordSchema.shape.updatedAt, patch.updatedAt, 'updatedAt')];
          if (patch.status !== undefined && patch.status !== current) {
            const next = validate(ReservationStatusSchema, patch.status, 'reservation status');
            assertReservationTransition(current, next);
            sets.push('status = ?');
            params.push(next);
          }
          if (patch.attemptId !== undefined) {
            sets.push('attempt_id = ?');
            params.push(safeIdOrNull(patch.attemptId, 'attemptId'));
          }
          const times: [keyof typeof patch, string][] = [
            ['claimedAt', 'claimed_at'],
            ['activeAt', 'active_at'],
            ['settledAt', 'settled_at'],
            ['releasedAt', 'released_at'],
          ];
          for (const [field, column] of times) {
            const value = patch[field];
            if (value === undefined) continue;
            sets.push(`${column} = ?`);
            params.push(validate(QuotaReservationRecordSchema.shape.claimedAt, value, field));
          }
          if (patch.releaseReason !== undefined) {
            sets.push('release_reason = ?');
            params.push(safeTextOrNull(validate(QuotaReservationRecordSchema.shape.releaseReason, patch.releaseReason, 'releaseReason')));
          }
          this.#run(`UPDATE quota_reservations SET ${sets.join(', ')} WHERE reservation_id = ?`, ...params, reservationId);
        });
      },
      updateReservationWindow: (reservationId, key, patch) => {
        const sets: string[] = [];
        const params: SQLInputValue[] = [];
        if (patch.unreflectedPercent !== undefined) {
          sets.push('unreflected_percent = ?');
          params.push(validate(ReservationWindowSchema.innerType().shape.unreflectedPercent, patch.unreflectedPercent, 'unreflectedPercent'));
        }
        if (patch.baselineRemainingPercent !== undefined) {
          sets.push('baseline_remaining_percent = ?');
          params.push(
            validate(ReservationWindowSchema.innerType().shape.baselineRemainingPercent, patch.baselineRemainingPercent, 'baselineRemainingPercent'),
          );
        }
        if (patch.periodResetsAt !== undefined) {
          sets.push('period_resets_at = ?');
          params.push(validate(ReservationWindowSchema.innerType().shape.periodResetsAt, patch.periodResetsAt, 'periodResetsAt'));
        }
        if (patch.baselineObservedAt !== undefined) {
          sets.push('baseline_observed_at = ?');
          params.push(validate(ReservationWindowSchema.innerType().shape.baselineObservedAt, patch.baselineObservedAt, 'baselineObservedAt'));
        }
        if (sets.length === 0) return;
        this.#requireChanged(
          this.#run(
            `UPDATE quota_reservation_windows SET ${sets.join(', ')}
             WHERE reservation_id = ? AND pool_id = ? AND window_id = ? AND scope_key = ?`,
            ...params,
            reservationId,
            ...keyParams(key),
          ),
          'reservation window',
        );
      },
      listReservationWindows: (poolIds) => {
        if (poolIds.length === 0) return [];
        return this.#all(
          `SELECT rw.*, r.task_id AS r_task_id, r.status AS r_status, r.claimed_at AS r_claimed_at, r.settled_at AS r_settled_at
             FROM quota_reservation_windows rw JOIN quota_reservations r ON r.reservation_id = rw.reservation_id
            WHERE r.status <> 'released' AND rw.pool_id IN (${placeholders(poolIds.length)})
            ORDER BY r.settled_at, r.claimed_at, r.created_at, rw.reservation_id`,
          ...poolIds,
        ).map(
          (row): ReservationWindowView => ({
            ...toReservationWindow(row),
            reservationId: str(row, 'reservation_id'),
            taskId: str(row, 'r_task_id'),
            status: str(row, 'r_status') as ReservationStatus,
            scopeKey: str(row, 'scope_key'),
            claimedAt: strOrNull(row, 'r_claimed_at'),
            settledAt: strOrNull(row, 'r_settled_at'),
          }),
        );
      },

      insertSlot: (record) => {
        const r = validate(ExecutionSlotRecordSchema, {
          slotId: safeId(record.slotId, 'slotId'),
          slotIndex: record.slotIndex,
          slotLimit: record.slotLimit,
          reservationId: safeId(record.reservationId, 'reservationId'),
          taskId: safeId(record.taskId, 'taskId'),
          attemptId: safeIdOrNull(record.attemptId, 'attemptId'),
          status: record.status,
          acquiredAt: record.acquiredAt,
          endedAt: record.endedAt,
        }, 'execution slot');
        if (r.status !== 'held' || r.endedAt !== null) throw new StorageValidationError('new execution slots must be held');
        this.#run(
          `INSERT INTO execution_slots (slot_id, slot_index, slot_limit, reservation_id, task_id, attempt_id, status, acquired_at, ended_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          r.slotId,
          r.slotIndex,
          r.slotLimit,
          r.reservationId,
          r.taskId,
          r.attemptId,
          r.status,
          r.acquiredAt,
          r.endedAt,
        );
      },
      getSlotByReservation: (reservationId) => {
        const row = this.#get('SELECT * FROM execution_slots WHERE reservation_id = ?', reservationId);
        return row === undefined ? null : toSlot(row);
      },
      listSlots: (status) =>
        (status === undefined
          ? this.#all('SELECT * FROM execution_slots ORDER BY acquired_at, slot_id')
          : this.#all('SELECT * FROM execution_slots WHERE status = ? ORDER BY slot_index, slot_id', status)
        ).map(toSlot),
      endSlot: (slotId, status, endedAt) => {
        const s = validate(ExecutionSlotStatusSchema.exclude(['held']), status, 'slot status');
        const at = validate(ExecutionSlotRecordSchema.innerType().shape.acquiredAt, endedAt, 'endedAt');
        this.#requireChanged(
          this.#run("UPDATE execution_slots SET status = ?, ended_at = ? WHERE slot_id = ? AND status = 'held'", s, at, slotId),
          'held execution slot',
        );
      },
      getSlotPolicy: () => {
        const row = this.#get('SELECT max_slots FROM slot_policy WHERE id = 1');
        return row === undefined ? 1 : int(row, 'max_slots');
      },
      setSlotPolicy: (maxSlots, updatedAt) => {
        const n = validate(ExecutionSlotRecordSchema.innerType().shape.slotLimit, maxSlots, 'maxSlots');
        const at = validate(ExecutionSlotRecordSchema.innerType().shape.acquiredAt, updatedAt, 'updatedAt');
        this.#run(
          `INSERT INTO slot_policy (id, max_slots, updated_at) VALUES (1, ?, ?)
           ON CONFLICT(id) DO UPDATE SET max_slots = excluded.max_slots, updated_at = excluded.updated_at`,
          n,
          at,
        );
      },

      getLedger: (key) => {
        const row = this.#get(
          'SELECT * FROM quota_reflection_ledger WHERE pool_id = ? AND window_id = ? AND scope_key = ?',
          ...keyParams(key),
        );
        return row === undefined ? null : toLedger(row);
      },
      upsertLedger: (record) => {
        const r = validate(ReflectionLedgerRecordSchema, {
          poolId: safeId(record.poolId, 'poolId'),
          windowId: safeId(record.windowId, 'windowId'),
          scopeKey: safeId(record.scopeKey, 'scopeKey'),
          periodResetsAt: record.periodResetsAt,
          baselineRemainingPercent: record.baselineRemainingPercent,
          creditedPercent: record.creditedPercent,
          baselineObservedAt: record.baselineObservedAt,
          planEpoch: record.planEpoch,
          pendingEvents: record.pendingEvents.map((e) => ({
            amountPercent: e.amountPercent,
            fromObservedAt: e.fromObservedAt,
            toObservedAt: e.toObservedAt,
            ...(e.fromRemainingPercent === undefined ? {} : { fromRemainingPercent: e.fromRemainingPercent }),
            ...(e.toRemainingPercent === undefined ? {} : { toRemainingPercent: e.toRemainingPercent }),
          })),
        }, 'reflection ledger');
        this.#run(
          `INSERT INTO quota_reflection_ledger (pool_id, window_id, scope_key, period_resets_at, baseline_remaining_percent,
                                                credited_percent, baseline_observed_at, plan_epoch, pending_events_json)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(pool_id, window_id, scope_key) DO UPDATE SET
             period_resets_at = excluded.period_resets_at, baseline_remaining_percent = excluded.baseline_remaining_percent,
             credited_percent = excluded.credited_percent, baseline_observed_at = excluded.baseline_observed_at,
             plan_epoch = excluded.plan_epoch, pending_events_json = excluded.pending_events_json`,
          r.poolId,
          r.windowId,
          r.scopeKey,
          r.periodResetsAt,
          r.baselineRemainingPercent,
          r.creditedPercent,
          r.baselineObservedAt,
          r.planEpoch,
          JSON.stringify(r.pendingEvents),
        );
      },
      deleteLedger: (key) => {
        this.#run('DELETE FROM quota_reflection_ledger WHERE pool_id = ? AND window_id = ? AND scope_key = ?', ...keyParams(key));
      },

      insertDrift: (record) => {
        const r = validate(UnattributedDriftRecordSchema, {
          driftId: safeId(record.driftId, 'driftId'),
          poolId: safeId(record.poolId, 'poolId'),
          windowId: safeId(record.windowId, 'windowId'),
          scopeKey: safeId(record.scopeKey, 'scopeKey'),
          kind: record.kind,
          periodResetsAt: record.periodResetsAt,
          observedAt: record.observedAt,
          observedDeltaPercent: record.observedDeltaPercent,
          attributedPercent: record.attributedPercent,
          excessPercent: record.excessPercent,
          snapshotId: safeIdOrNull(record.snapshotId, 'snapshotId'),
          note: record.note,
          recordedAt: record.recordedAt,
        }, 'unattributed drift');
        this.#run(
          `INSERT INTO unattributed_drift (drift_id, pool_id, window_id, scope_key, kind, period_resets_at, observed_at,
                                           observed_delta_percent, attributed_percent, excess_percent, snapshot_id, note, recorded_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          r.driftId,
          r.poolId,
          r.windowId,
          r.scopeKey,
          r.kind,
          r.periodResetsAt,
          r.observedAt,
          r.observedDeltaPercent,
          r.attributedPercent,
          r.excessPercent,
          r.snapshotId,
          safeTextOrNull(r.note),
          r.recordedAt,
        );
      },
      listDrift: (poolId) =>
        (poolId === undefined
          ? this.#all('SELECT * FROM unattributed_drift ORDER BY recorded_at, drift_id')
          : this.#all('SELECT * FROM unattributed_drift WHERE pool_id = ? ORDER BY recorded_at, drift_id', poolId)
        ).map(toDrift),
    };
  }

  // -------------------------------------------------------------------------
  // analytics（AO-012）
  // -------------------------------------------------------------------------

  /** テーブルが存在するか（v10 より前の DB を読み取り専用で開いた場合は無い）。読み取りの経路だけで使う。 */
  #hasTable(name: string): boolean {
    return this.#get("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?", name) !== undefined;
  }

  /** 識別子の列を、永続化してよい値に限って検査する（伏せ字化で変わる値は拒否）。 */
  #checkedPredictions(values: unknown): RecordedPrediction[] {
    const parsed = validate(RecordedPredictionSchema.array(), values, 'predicted consumption');
    for (const p of parsed) {
      safeId(p.poolId, 'poolId');
      safeId(p.windowId, 'windowId');
      safeId(p.scopeKey, 'scopeKey');
    }
    return parsed;
  }

  #analyticsRepository(): AnalyticsRepository {
    return {
      insertProfile: (profile) => {
        // ホワイトリスト保存: 列に対応するプロパティだけを取り出す（渡されたオブジェクトの付随プロパティは到達しない）
        const p = validate(
          AttemptProfileSchema,
          {
            attemptId: profile.attemptId,
            runId: profile.runId,
            taskId: profile.taskId,
            kind: profile.kind,
            complexity: profile.complexity,
            implementationLoad: profile.implementationLoad,
            risk: profile.risk,
            mode: profile.mode,
            reviewRequired: profile.reviewRequired,
            routeId: profile.routeId,
            providerInstanceId: profile.providerInstanceId,
            modelId: profile.modelId,
            reasoningEffort: profile.reasoningEffort,
            tier: profile.tier,
            recordedAt: profile.recordedAt,
          },
          'attempt profile',
        );
        this.#run(
          `INSERT INTO attempt_profiles (attempt_id, run_id, task_id, kind, complexity, implementation_load, risk, mode, review_required,
                                         route_id, provider_instance_id, model_id, reasoning_effort, tier, recorded_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          safeId(p.attemptId, 'attemptId'),
          safeId(p.runId, 'runId'),
          safeId(p.taskId, 'taskId'),
          p.kind,
          p.complexity,
          p.implementationLoad,
          p.risk,
          p.mode,
          p.reviewRequired,
          safeId(p.routeId, 'routeId'),
          safeIdOrNull(p.providerInstanceId, 'providerInstanceId'),
          safeIdOrNull(p.modelId, 'modelId'),
          p.reasoningEffort,
          p.tier,
          p.recordedAt,
        );
      },
      getProfile: (attemptId) => {
        if (!this.#hasTable('attempt_profiles')) return null;
        const row = this.#get('SELECT * FROM attempt_profiles WHERE attempt_id = ?', attemptId);
        return row === undefined ? null : toProfile(row);
      },
      insertExecutionRecord: (record: NewExecutionRecord) => {
        const r = validate(
          ExecutionRecordSchema,
          {
            attemptId: record.attemptId,
            runId: record.runId,
            taskId: record.taskId,
            ordinal: record.ordinal,
            kind: record.kind,
            complexity: record.complexity,
            implementationLoad: record.implementationLoad,
            risk: record.risk,
            mode: record.mode,
            reviewRequired: record.reviewRequired,
            routeId: record.routeId,
            providerInstanceId: record.providerInstanceId,
            modelId: record.modelId,
            reasoningEffort: record.reasoningEffort,
            tier: record.tier,
            predicted: (record.predicted ?? []).map((p) => ({
              poolId: p.poolId,
              windowId: p.windowId,
              scopeKey: p.scopeKey,
              planEpoch: p.planEpoch,
              expectedPercent: p.expectedPercent,
              upperPercent: p.upperPercent,
              baselineRemainingPercent: p.baselineRemainingPercent,
              baselineObservedAt: p.baselineObservedAt,
              periodResetsAt: p.periodResetsAt,
            })),
            outcome: record.outcome,
            failureKind: record.failureKind,
            startedAt: record.startedAt,
            endedAt: record.endedAt,
            durationSeconds: record.durationSeconds,
            internalRetryCount: record.internalRetryCount,
            qualityGate: record.qualityGate,
            tests: record.tests === null ? null : { pass: record.tests.pass, fail: record.tests.fail, notRun: record.tests.notRun },
            reviewIndependence: record.reviewIndependence,
            rework: record.rework,
            observed: [],
            observedAttribution: 'unknown',
            observedSource: 'none',
            observedAt: null,
            concurrentAttempts: null,
            externalDrift: null,
            apiListPriceUsd: record.apiListPriceUsd,
            recordedAt: record.recordedAt,
          },
          'execution record',
        );
        const predicted = this.#checkedPredictions(r.predicted);
        const changes = this.#run(
          `INSERT OR IGNORE INTO execution_records (
             attempt_id, run_id, task_id, ordinal, kind, complexity, implementation_load, risk, mode, review_required,
             route_id, provider_instance_id, model_id, reasoning_effort, tier, predicted_json, outcome, failure_kind,
             started_at, ended_at, duration_seconds, internal_retry_count, quality_gate, tests_pass, tests_fail, tests_not_run,
             review_independence, rework, api_list_price_usd, recorded_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          safeId(r.attemptId, 'attemptId'),
          safeId(r.runId, 'runId'),
          safeId(r.taskId, 'taskId'),
          r.ordinal,
          r.kind,
          r.complexity,
          r.implementationLoad,
          r.risk,
          r.mode,
          r.reviewRequired,
          safeIdOrNull(r.routeId, 'routeId'),
          safeIdOrNull(r.providerInstanceId, 'providerInstanceId'),
          safeIdOrNull(r.modelId, 'modelId'),
          r.reasoningEffort,
          r.tier,
          JSON.stringify(predicted),
          r.outcome,
          r.failureKind,
          r.startedAt,
          r.endedAt,
          r.durationSeconds,
          r.internalRetryCount,
          r.qualityGate,
          r.tests?.pass ?? null,
          r.tests?.fail ?? null,
          r.tests?.notRun ?? null,
          r.reviewIndependence,
          r.rework,
          r.apiListPriceUsd,
          r.recordedAt,
        );
        return changes > 0;
      },
      getExecutionRecord: (attemptId) => {
        if (!this.#hasTable('execution_records')) return null;
        const row = this.#get('SELECT * FROM execution_records WHERE attempt_id = ?', attemptId);
        return row === undefined ? null : toExecutionRecord(row);
      },
      listExecutionRecords: (filter) => {
        if (!this.#hasTable('execution_records')) return [];
        const where: string[] = [];
        const params: SQLInputValue[] = [];
        if (filter?.kind !== undefined) {
          where.push('kind = ?');
          params.push(filter.kind);
        }
        if (filter?.routeId !== undefined) {
          where.push('route_id = ?');
          params.push(filter.routeId);
        }
        if (filter?.runId !== undefined) {
          where.push('run_id = ?');
          params.push(filter.runId);
        }
        const clause = where.length === 0 ? '' : ` WHERE ${where.join(' AND ')}`;
        return this.#all(`SELECT * FROM execution_records${clause} ORDER BY ended_at, attempt_id`, ...params).map(toExecutionRecord);
      },
      listRecordsAwaitingObservation: (limit = 500, after) => {
        if (!this.#hasTable('execution_records')) return [];
        const bound = Math.max(1, Math.trunc(limit));
        if (after === undefined) {
          return this.#all('SELECT * FROM execution_records WHERE observed_at IS NULL ORDER BY ended_at, attempt_id LIMIT ?', bound).map(toExecutionRecord);
        }
        return this.#all(
          `SELECT * FROM execution_records
            WHERE observed_at IS NULL AND (ended_at > ? OR (ended_at = ? AND attempt_id > ?))
            ORDER BY ended_at, attempt_id LIMIT ?`,
          after.endedAt,
          after.endedAt,
          after.attemptId,
          bound,
        ).map(toExecutionRecord);
      },
      attachObservation: (attemptId, patch: ExecutionObservationPatch) => {
        const observed = validate(
          RecordedObservationSchema.array(),
          patch.observed.map((o) => ({ poolId: o.poolId, windowId: o.windowId, scopeKey: o.scopeKey, observedPercent: o.observedPercent })),
          'observed consumption',
        );
        for (const o of observed) {
          safeId(o.poolId, 'poolId');
          safeId(o.windowId, 'windowId');
          safeId(o.scopeKey, 'scopeKey');
        }
        const attribution = validate(ConsumptionAttributionSchema, patch.attribution, 'attribution');
        const source = validate(ConsumptionSourceSchema, patch.source, 'source');
        const observedAt = validate(RecordedTimestampSchema, patch.observedAt, 'observedAt');
        // 反映後の形がスキーマに適合することを、保存前に確かめる（`unknown` は値を持たない、等）
        const existing = this.#get('SELECT * FROM execution_records WHERE attempt_id = ?', safeId(attemptId, 'attemptId'));
        if (existing === undefined) return false;
        validate(
          ExecutionRecordSchema,
          {
            ...toExecutionRecord(existing),
            observed,
            observedAttribution: attribution,
            observedSource: source,
            observedAt,
            concurrentAttempts: patch.concurrentAttempts,
            externalDrift: patch.externalDrift,
          },
          'observed execution record',
        );
        return (
          this.#run(
            `UPDATE execution_records
                SET observed_json = ?, observed_attribution = ?, observed_source = ?, observed_at = ?, concurrent_attempts = ?, external_drift = ?
              WHERE attempt_id = ? AND observed_at IS NULL`,
            JSON.stringify(observed),
            attribution,
            source,
            observedAt,
            Math.max(0, Math.trunc(patch.concurrentAttempts)),
            patch.externalDrift ? 1 : 0,
            attemptId,
          ) > 0
        );
      },
      applyVerification: (attemptId, patch: ExecutionVerificationPatch) => {
        // R1-4: 反映後の品質ゲートは確定した判定（passed / failed）だけ。検証待ちのまま（incomplete / unknown）の更新は一度だけの更新を空洞化させる
        const gate = validate(RecordedQualityGateSchema.extract(['passed', 'failed']), patch.qualityGate, 'qualityGate');
        const independence = validate(RecordedReviewIndependenceSchema, patch.reviewIndependence, 'reviewIndependence');
        const rework = validate(ReworkSchema, patch.rework, 'rework');
        const price = validate(ApiListPriceUsdSchema, patch.apiListPriceUsd, 'apiListPriceUsd');
        const tests = validate(TestCountsSchema.nullable(), patch.tests, 'tests');
        return (
          this.#run(
            `UPDATE execution_records
                SET quality_gate = ?, tests_pass = ?, tests_fail = ?, tests_not_run = ?, review_independence = ?, rework = ?, api_list_price_usd = ?
              WHERE attempt_id = ? AND quality_gate IN ('incomplete', 'unknown')`,
            gate,
            tests?.pass ?? null,
            tests?.fail ?? null,
            tests?.notRun ?? null,
            independence,
            rework,
            price,
            safeId(attemptId, 'attemptId'),
          ) > 0
        );
      },
      listPolicyHistory: (limit = 50) => {
        if (!this.#hasTable('policy_history')) return [];
        return this.#all('SELECT * FROM policy_history ORDER BY version DESC LIMIT ?', Math.max(1, Math.trunc(limit))).map(toPolicyHistory);
      },
      recordPolicyIfChanged: (entry) => {
        const e = validate(
          PolicyHistoryEntrySchema.omit({ version: true }),
          {
            policyVersion: entry.policyVersion,
            policyHash: entry.policyHash,
            tuningHash: entry.tuningHash,
            sections: { ...entry.sections },
            recordedAt: entry.recordedAt,
          },
          'policy history entry',
        );
        for (const name of Object.keys(e.sections)) safeId(name, 'policy section');
        return this.transaction(() => {
          const latest = this.#get('SELECT * FROM policy_history ORDER BY version DESC LIMIT 1');
          if (latest !== undefined && str(latest, 'policy_hash') === e.policyHash && strOrNull(latest, 'tuning_hash') === e.tuningHash) return null;
          const version = latest === undefined ? 1 : int(latest, 'version') + 1;
          this.#run(
            'INSERT INTO policy_history (version, policy_version, policy_hash, tuning_hash, sections_json, recorded_at) VALUES (?, ?, ?, ?, ?, ?)',
            version,
            e.policyVersion,
            e.policyHash,
            e.tuningHash,
            JSON.stringify(e.sections),
            e.recordedAt,
          );
          return { ...e, version };
        });
      },
    };
  }
}
