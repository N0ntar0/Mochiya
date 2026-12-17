/**
 * Mochiya P0-04 PoC: quota snapshot normalization and a shared-pool budget reservation engine.
 *
 * Runs on Node v24 with native type stripping (erasable TypeScript only: no enum, namespace or
 * parameter properties) and `node:sqlite`. No npm packages.
 *
 * Units: every amount is "percentage points of one provider window" (5h or weekly). Providers only
 * publish percentages, so an estimate is a guess of how many points a task will consume. Nothing
 * here converts tokens or API prices into contract remaining.
 */
import { DatabaseSync } from "node:sqlite";
import { createHash, randomBytes } from "node:crypto";

// ---------------------------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------------------------

export type ProviderId = "claudeAgent" | "codex" | "antigravity" | "anthropicApi" | "unknown";
export type Billing = "subscription" | "paid-api" | "unknown";
export type WindowKind = "5h" | "weekly";

export interface QuotaWindow {
  /** Stable within a pool, e.g. "5h", "weekly", "weekly:fable". */
  windowId: string;
  kind: WindowKind;
  /** 0-100. null means the provider did not report it; it is never read as "0% used". */
  usedPercent: number | null;
  /** ISO time. null only for a window the provider reports as untouched (no reset scheduled). */
  resetsAt: string | null;
  /** When set, the window constrains only these model families (Claude `weekly_scoped`). */
  appliesToModels?: string[];
}

export interface PoolSnapshot {
  poolId: string;
  provider: ProviderId;
  /** Plan as the provider reports it ("max", "plus", ...), or null when the source has none. */
  plan: string | null;
  observedAt: string;
  /** Which adapter produced it, e.g. "agy-usage-json". Never contains account data. */
  source: string;
  windows: QuotaWindow[];
  /** Set when the provider itself says new work is refused (e.g. Codex `rateLimitReachedType`). */
  providerBlocked?: string | null;
}

/** Anything that can produce normalized snapshots: a CLI adapter, a fixture, a manual entry form. */
export interface QuotaSource {
  readonly sourceId: string;
  fetchSnapshots(): Promise<PoolSnapshot[]>;
}

export interface ModelRoute {
  routeId: string;
  provider: ProviderId;
  model: string;
  /** Family used to match scoped windows: "opus", "sonnet", "fable", "gemini", ... */
  modelFamily: string;
  /** null when it is not known which contract pool pays for this route. */
  poolId: string | null;
  billing: Billing;
}

export interface PoolConfig {
  poolId: string;
  provider: ProviderId;
  /** Higher is preferred. A plan missing here leaves the pool without priority. */
  priorityByPlan: Record<string, number>;
}

export interface Policy {
  maxSnapshotAgeSeconds: number;
  allowPaidApi: boolean;
  /** A window whose effective remaining is at or below this is treated as exhausted. */
  exhaustedAtOrBelowPercent: number;
  maxClockSkewSeconds: number;
  /** Settled work is assumed visible in a snapshot only this long after it settled. */
  reportingLagSeconds: number;
  /** Unattributed movement at or below this is rounding, not external consumption. */
  driftTolerancePercent: number;
}

export const DEFAULT_POLICY: Policy = {
  maxSnapshotAgeSeconds: 300,
  allowPaidApi: false,
  exhaustedAtOrBelowPercent: 0,
  maxClockSkewSeconds: 60,
  reportingLagSeconds: 0,
  driftTolerancePercent: 1,
};

export type Estimate = Partial<Record<WindowKind, number>>;

export type PoolStatus = "active" | "plan-change-pending";

export interface PoolRow {
  poolId: string;
  provider: ProviderId;
  plan: string | null;
  /** The plan we are waiting to see confirmed by a fresh snapshot. */
  expectedPlan: string | null;
  planEpoch: number;
  priority: number | null;
  status: PoolStatus;
  snapshot: PoolSnapshot | null;
  invalidatedReason: string | null;
}

/**
 * reserved  - budget held, nothing launched yet
 * launching - launch claimed (written before the launch request is sent)
 * started   - the launch was acknowledged
 * unknown   - the launch response was lost; must be reconciled, never relaunched blindly
 * settled   - work ended and its actual consumption is recorded
 * released  - budget returned without consumption
 */
export type ReservationState = "reserved" | "launching" | "started" | "unknown" | "settled" | "released";

export interface ReservationRow {
  reservationId: string;
  idempotencyKey: string;
  poolId: string;
  routeId: string;
  taskId: string;
  estimate: Estimate;
  actual: Estimate | null;
  state: ReservationState;
  planEpoch: number;
  needsReconcile: boolean;
  /** true once a snapshot is known to include this settled reservation's consumption. */
  reflected: boolean;
  createdAt: string;
  updatedAt: string;
  settledAt: string | null;
}

export interface DecisionRecord {
  at: string;
  kind: string;
  subject: string;
  outcome: string;
  reason: string;
  detail?: unknown;
}

export interface DriftRecord {
  at: string;
  poolId: string;
  windowId: string;
  fromObservedAt: string;
  toObservedAt: string;
  observedDelta: number;
  attributed: number;
  unattributed: number;
}

/** Persistence boundary. The engine never touches SQL directly. */
export interface Storage {
  /** Runs `fn` holding the write lock. Nested calls join the outer transaction. */
  transaction<T>(fn: () => T): T;
  getPool(poolId: string): PoolRow | null;
  putPool(row: PoolRow): void;
  listReservations(poolId: string, states?: ReservationState[]): ReservationRow[];
  getReservationByKey(idempotencyKey: string): ReservationRow | null;
  insertReservation(row: ReservationRow): void;
  updateReservation(row: ReservationRow): void;
  /** Must redact before persisting. */
  appendDecision(record: DecisionRecord): void;
  listDecisions(): DecisionRecord[];
  appendDrift(record: DriftRecord): void;
  listDrift(poolId?: string): DriftRecord[];
  close(): void;
}

const IN_FLIGHT: ReservationState[] = ["reserved", "launching", "started", "unknown"];

// ---------------------------------------------------------------------------------------------
// Redaction
// ---------------------------------------------------------------------------------------------

const SENSITIVE_KEY_TOKENS = [
  "accesstoken",
  "refreshtoken",
  "idtoken",
  "apikey",
  "authorization",
  "password",
  "passwd",
  "secret",
  "cookie",
  "sessionkey",
  "sessionid",
  "privatekey",
  "credential",
  "bearertoken",
  "authtoken",
];

function isSensitiveKey(key: string): boolean {
  const normalized = key.toLowerCase().replace(/[^a-z0-9]/g, "");
  return SENSITIVE_KEY_TOKENS.some((tok) => normalized.includes(tok));
}

const REDACTIONS: Array<[RegExp, string]> = [
  [/\b(Bearer|Basic|Token)\s+(?:"[^"]*"|'[^']*'|[A-Za-z0-9._~+/=-]+(?:\r?\n[A-Za-z0-9._~+/=-]+)*)/gi, "$1 <token>"],
  [/(\b(?:set-)?cookie\s*[:=]\s*)([^\r\n]+)/gi, '$1"<redacted>"'],
  [/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, "<jwt>"],
  [/\b(?:sk-ant-[A-Za-z0-9_-]{8,}|sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|xox[abprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{20,})/g, "<token>"],
  [/("?[A-Za-z0-9_.-]*(?:access_?token|refresh_?token|id_?token|api_?key|authorization|password|passwd|secret|session_?key|session_?id|private_?key|credential)[A-Za-z0-9_.-]*"?\s*[:=]\s*)("[^"]*"|'[^']*'|(?:Bearer|Basic|Token)\s+[^\s,}"']+|[^\s,}"']+)/gi, '$1"<redacted>"'],
  [/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "<email>"],
  [/\/mnt\/[a-z]\/Users\/[^/\s"'\\]+/gi, "~"],
  [/[A-Za-z]:(?:\\\\|\\|\/)Users(?:\\\\|\\|\/)[^\\/\s"']+/gi, "~"],
  [/\/(?:home|Users)\/[^/\s"'\\]+/g, "~"],
  [/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "<uuid>"],
  [/\b[0-9a-f]{32,}\b/gi, "<hex>"],
];

/** Strips tokens, emails, home directories and account-style ids from free text. */
export function redact(text: string): string {
  let out = text;
  for (const [pattern, replacement] of REDACTIONS) out = out.replace(pattern, replacement);
  return out;
}

/** Recursively redacts structured fields before serialization so JSON stays valid and key-based secrets never leak. */
export function redactValue(value: unknown): unknown {
  if (typeof value === "string") return redact(value);
  if (Array.isArray(value)) return value.map((item) => redactValue(item));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = isSensitiveKey(k) ? "<redacted>" : redactValue(v);
    }
    return out;
  }
  return value;
}

/** Deterministic irreversible key for persistence so raw caller idempotencyKey text never lands in SQLite. */
export function hashIdempotencyKey(key: string): string {
  if (key.startsWith("idk_") && /^[a-f0-9]{32}$/.test(key.slice(4))) return key;
  return `idk_${createHash("sha256").update(key).digest("hex").slice(0, 32)}`;
}

// ---------------------------------------------------------------------------------------------
// SQLite storage
// ---------------------------------------------------------------------------------------------

const SCHEMA = `
CREATE TABLE IF NOT EXISTS pools (
  pool_id TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  plan TEXT,
  expected_plan TEXT,
  plan_epoch INTEGER NOT NULL DEFAULT 0,
  priority INTEGER,
  status TEXT NOT NULL,
  snapshot_json TEXT,
  invalidated_reason TEXT
);
CREATE TABLE IF NOT EXISTS reservations (
  reservation_id TEXT PRIMARY KEY,
  idempotency_key TEXT NOT NULL UNIQUE,
  pool_id TEXT NOT NULL,
  route_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  estimate_json TEXT NOT NULL,
  actual_json TEXT,
  state TEXT NOT NULL,
  plan_epoch INTEGER NOT NULL,
  needs_reconcile INTEGER NOT NULL DEFAULT 0,
  reflected INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  settled_at TEXT
);
CREATE INDEX IF NOT EXISTS reservations_pool ON reservations(pool_id, state);
CREATE TABLE IF NOT EXISTS decisions (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL,
  kind TEXT NOT NULL,
  subject TEXT NOT NULL,
  outcome TEXT NOT NULL,
  reason TEXT NOT NULL,
  detail_json TEXT
);
CREATE TABLE IF NOT EXISTS drift (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL,
  pool_id TEXT NOT NULL,
  window_id TEXT NOT NULL,
  from_observed_at TEXT NOT NULL,
  to_observed_at TEXT NOT NULL,
  observed_delta REAL NOT NULL,
  attributed REAL NOT NULL,
  unattributed REAL NOT NULL
);
`;

type SqlRow = Record<string, unknown>;

export class SqliteStorage implements Storage {
  readonly db: DatabaseSync;
  private depth = 0;

  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA busy_timeout = 5000");
    if (path !== ":memory:") this.db.exec("PRAGMA journal_mode = WAL");
    this.db.exec(SCHEMA);
  }

  transaction<T>(fn: () => T): T {
    if (this.depth > 0) return fn();
    // IMMEDIATE takes the write lock before the first read, so two processes cannot both read
    // "10 left" and both reserve 7.
    this.db.exec("BEGIN IMMEDIATE");
    this.depth = 1;
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    } finally {
      this.depth = 0;
    }
  }

  getPool(poolId: string): PoolRow | null {
    const row = this.db.prepare("SELECT * FROM pools WHERE pool_id = ?").get(redact(poolId)) as SqlRow | undefined;
    if (!row) return null;
    return {
      poolId: String(row.pool_id),
      provider: row.provider as ProviderId,
      plan: (row.plan as string | null) ?? null,
      expectedPlan: (row.expected_plan as string | null) ?? null,
      planEpoch: Number(row.plan_epoch),
      priority: row.priority === null ? null : Number(row.priority),
      status: row.status as PoolStatus,
      snapshot: row.snapshot_json ? (JSON.parse(String(row.snapshot_json)) as PoolSnapshot) : null,
      invalidatedReason: (row.invalidated_reason as string | null) ?? null,
    };
  }

  putPool(row: PoolRow): void {
    this.db
      .prepare(
        `INSERT INTO pools (pool_id, provider, plan, expected_plan, plan_epoch, priority, status, snapshot_json, invalidated_reason)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(pool_id) DO UPDATE SET provider = excluded.provider, plan = excluded.plan,
           expected_plan = excluded.expected_plan, plan_epoch = excluded.plan_epoch, priority = excluded.priority,
           status = excluded.status, snapshot_json = excluded.snapshot_json, invalidated_reason = excluded.invalidated_reason`,
      )
      .run(
        redact(row.poolId),
        row.provider,
        row.plan ? redact(row.plan) : null,
        row.expectedPlan ? redact(row.expectedPlan) : null,
        row.planEpoch,
        row.priority,
        row.status,
        row.snapshot ? JSON.stringify(redactValue(row.snapshot)) : null,
        row.invalidatedReason ? redact(row.invalidatedReason) : null,
      );
  }

  listReservations(poolId: string, states?: ReservationState[]): ReservationRow[] {
    const rows = this.db.prepare("SELECT * FROM reservations WHERE pool_id = ? ORDER BY created_at, reservation_id").all(redact(poolId)) as SqlRow[];
    const mapped = rows.map(toReservation);
    return states ? mapped.filter((r) => states.includes(r.state)) : mapped;
  }

  getReservationByKey(idempotencyKey: string): ReservationRow | null {
    const row = this.db.prepare("SELECT * FROM reservations WHERE idempotency_key = ?").get(hashIdempotencyKey(idempotencyKey)) as SqlRow | undefined;
    return row ? toReservation(row) : null;
  }

  insertReservation(r: ReservationRow): void {
    this.db
      .prepare(
        `INSERT INTO reservations (reservation_id, idempotency_key, pool_id, route_id, task_id, estimate_json, actual_json,
           state, plan_epoch, needs_reconcile, reflected, created_at, updated_at, settled_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        r.reservationId,
        hashIdempotencyKey(r.idempotencyKey),
        redact(r.poolId),
        redact(r.routeId),
        redact(r.taskId),
        JSON.stringify(r.estimate),
        r.actual ? JSON.stringify(r.actual) : null,
        r.state,
        r.planEpoch,
        r.needsReconcile ? 1 : 0,
        r.reflected ? 1 : 0,
        r.createdAt,
        r.updatedAt,
        r.settledAt,
      );
  }

  updateReservation(r: ReservationRow): void {
    this.db
      .prepare(
        `UPDATE reservations SET actual_json = ?, state = ?, needs_reconcile = ?, reflected = ?, updated_at = ?, settled_at = ?
         WHERE reservation_id = ?`,
      )
      .run(
        r.actual ? JSON.stringify(r.actual) : null,
        r.state,
        r.needsReconcile ? 1 : 0,
        r.reflected ? 1 : 0,
        r.updatedAt,
        r.settledAt,
        r.reservationId,
      );
  }

  appendDecision(d: DecisionRecord): void {
    this.db
      .prepare("INSERT INTO decisions (at, kind, subject, outcome, reason, detail_json) VALUES (?, ?, ?, ?, ?, ?)")
      .run(
        d.at,
        d.kind,
        redact(d.subject),
        d.outcome,
        redact(d.reason),
        d.detail === undefined ? null : JSON.stringify(redactValue(d.detail)),
      );
  }

  listDecisions(): DecisionRecord[] {
    const rows = this.db.prepare("SELECT * FROM decisions ORDER BY seq").all() as SqlRow[];
    return rows.map((row) => ({
      at: String(row.at),
      kind: String(row.kind),
      subject: String(row.subject),
      outcome: String(row.outcome),
      reason: String(row.reason),
      detail: row.detail_json ? JSON.parse(String(row.detail_json)) : undefined,
    }));
  }

  appendDrift(d: DriftRecord): void {
    this.db
      .prepare(
        `INSERT INTO drift (at, pool_id, window_id, from_observed_at, to_observed_at, observed_delta, attributed, unattributed)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(d.at, redact(d.poolId), redact(d.windowId), d.fromObservedAt, d.toObservedAt, d.observedDelta, d.attributed, d.unattributed);
  }

  listDrift(poolId?: string): DriftRecord[] {
    const rows = (poolId
      ? this.db.prepare("SELECT * FROM drift WHERE pool_id = ? ORDER BY seq").all(redact(poolId))
      : this.db.prepare("SELECT * FROM drift ORDER BY seq").all()) as SqlRow[];
    return rows.map((row) => ({
      at: String(row.at),
      poolId: String(row.pool_id),
      windowId: String(row.window_id),
      fromObservedAt: String(row.from_observed_at),
      toObservedAt: String(row.to_observed_at),
      observedDelta: Number(row.observed_delta),
      attributed: Number(row.attributed),
      unattributed: Number(row.unattributed),
    }));
  }

  close(): void {
    this.db.close();
  }
}

function toReservation(row: SqlRow): ReservationRow {
  return {
    reservationId: String(row.reservation_id),
    idempotencyKey: String(row.idempotency_key),
    poolId: String(row.pool_id),
    routeId: String(row.route_id),
    taskId: String(row.task_id),
    estimate: JSON.parse(String(row.estimate_json)) as Estimate,
    actual: row.actual_json ? (JSON.parse(String(row.actual_json)) as Estimate) : null,
    state: row.state as ReservationState,
    planEpoch: Number(row.plan_epoch),
    needsReconcile: Number(row.needs_reconcile) === 1,
    reflected: Number(row.reflected) === 1,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    settledAt: (row.settled_at as string | null) ?? null,
  };
}

// ---------------------------------------------------------------------------------------------
// Engine
// ---------------------------------------------------------------------------------------------

export interface WindowView {
  windowId: string;
  kind: WindowKind;
  reportedRemaining: number;
  inFlight: number;
  settledNotYetReflected: number;
  effectiveRemaining: number;
}

export type Assessment =
  | { ok: true; poolId: string; priority: number | null; windows: WindowView[] }
  | { ok: false; reason: string; action: "refresh" | "exclude" | "pause" | "block"; windows?: WindowView[] };

export type ReserveResult =
  | { ok: true; reservation: ReservationRow }
  | { ok: false; reason: string; existing?: ReservationRow };

export interface ReserveRequest {
  idempotencyKey: string;
  taskId: string;
  routeId: string;
  estimate: Estimate;
}

export interface FailoverRequest {
  taskId: string;
  fromRouteId: string;
  estimate: Estimate;
  candidates: string[];
}

export type FailoverDecision =
  | { action: "failover"; routeId: string; rejected: Array<{ routeId: string; reason: string }> }
  | { action: "blocked"; workStatePreserved: true; rejected: Array<{ routeId: string; reason: string }> };

export interface PendingTask {
  taskId: string;
  /** Candidates in the caller's preference order; the engine re-ranks by fresh pool priority. */
  routeIds: string[];
  estimate: Estimate;
}

export interface Reevaluation {
  taskId: string;
  chosenRouteId: string | null;
  reason: string;
}

export interface EngineOptions {
  routes: ModelRoute[];
  pools: PoolConfig[];
  policy?: Partial<Policy>;
  now?: () => Date;
}

/**
 * Decides which work may start against which contract pool.
 *
 * Invariants:
 * - An unknown, null, stale or past-reset value is never read as "100% left"; it means "refresh first".
 * - Pools are keyed by `poolId`, so models sharing a contract window share one remaining figure.
 * - Every admission happens inside one storage transaction (read remaining + insert reservation).
 * - An idempotency key launches at most once; a lost launch response requires reconciliation.
 */
export class QuotaEngine {
  readonly storage: Storage;
  readonly policy: Policy;
  private readonly routes: Map<string, ModelRoute>;
  private readonly poolConfigs: Map<string, PoolConfig>;
  private readonly now: () => Date;

  constructor(storage: Storage, options: EngineOptions) {
    this.storage = storage;
    this.policy = { ...DEFAULT_POLICY, ...options.policy };
    this.routes = new Map(options.routes.map((r) => [r.routeId, r]));
    this.poolConfigs = new Map(options.pools.map((p) => [p.poolId, p]));
    this.now = options.now ?? (() => new Date());
  }

  // ----- snapshots -------------------------------------------------------------------------

  async refresh(source: QuotaSource): Promise<string[]> {
    const snapshots = await source.fetchSnapshots();
    return snapshots.map((s) => this.ingestSnapshot(s));
  }

  /**
   * Stores a snapshot for its pool. Returns what happened: "applied", "ignored-older",
   * "unknown-pool", "plan-changed" or "plan-change-pending".
   */
  ingestSnapshot(snapshot: PoolSnapshot): string {
    return this.storage.transaction(() => {
      const config = this.poolConfigs.get(snapshot.poolId);
      if (!config) {
        this.log("ingest", snapshot.poolId, "rejected", "unknown-pool", { source: snapshot.source });
        return "unknown-pool";
      }
      const pool = this.storage.getPool(snapshot.poolId) ?? {
        poolId: snapshot.poolId,
        provider: config.provider,
        plan: snapshot.plan,
        expectedPlan: null,
        planEpoch: 0,
        priority: snapshot.plan === null ? null : (config.priorityByPlan[snapshot.plan] ?? null),
        status: "active" as PoolStatus,
        snapshot: null,
        invalidatedReason: null,
      };

      // Two sources can describe the same pool (Claude rate_limit_event and /usage). Only a newer
      // observation replaces the stored one, so the pool is never counted twice or rolled back.
      if (pool.snapshot && Date.parse(snapshot.observedAt) <= Date.parse(pool.snapshot.observedAt)) {
        this.log("ingest", snapshot.poolId, "ignored", "not-newer-than-stored", {
          source: snapshot.source,
          stored: pool.snapshot.observedAt,
          incoming: snapshot.observedAt,
        });
        return "ignored-older";
      }

      if (pool.status === "plan-change-pending") {
        const confirms = pool.expectedPlan === null ? snapshot.plan !== pool.plan : snapshot.plan === pool.expectedPlan;
        if (!confirms) {
          this.log("ingest", snapshot.poolId, "held", "plan-change-pending: snapshot does not show the expected plan", {
            expectedPlan: pool.expectedPlan,
            snapshotPlan: snapshot.plan,
          });
          return "plan-change-pending";
        }
        const confirmed: PoolRow = {
          ...pool,
          plan: snapshot.plan,
          expectedPlan: null,
          status: "active",
          priority: snapshot.plan === null ? null : (config.priorityByPlan[snapshot.plan] ?? null),
          snapshot,
          invalidatedReason: null,
        };
        this.markReflected(snapshot);
        this.storage.putPool(confirmed);
        this.log("plan-change", snapshot.poolId, "confirmed", `fresh snapshot shows plan ${snapshot.plan}`, {
          planEpoch: confirmed.planEpoch,
          priority: confirmed.priority,
        });
        return "applied";
      }

      if (pool.snapshot && pool.plan !== null && snapshot.plan !== null && snapshot.plan !== pool.plan) {
        // The provider itself reports a different plan: old figures and priority are meaningless,
        // but work already running stays recorded so it can be reconciled.
        const epoch = pool.planEpoch + 1;
        this.flagInFlightForReconcile(pool.poolId);
        this.markReflected(snapshot);
        this.storage.putPool({
          ...pool,
          plan: snapshot.plan,
          planEpoch: epoch,
          priority: config.priorityByPlan[snapshot.plan] ?? null,
          snapshot,
          invalidatedReason: null,
        });
        this.log("plan-change", snapshot.poolId, "detected", `plan ${pool.plan} -> ${snapshot.plan} reported by ${snapshot.source}`, {
          planEpoch: epoch,
        });
        return "plan-changed";
      }

      this.recordDrift(pool, snapshot);
      this.markReflected(snapshot);
      this.storage.putPool({ ...pool, plan: snapshot.plan ?? pool.plan, snapshot, invalidatedReason: null });
      this.log("ingest", snapshot.poolId, "applied", "newer snapshot", { source: snapshot.source, observedAt: snapshot.observedAt });
      return "applied";
    });
  }

  /**
   * Called when something outside the snapshot (e.g. `claude auth status` or a user setting) says the
   * plan changed. Pauses new admissions on the pool until a snapshot showing `expectedPlan` arrives.
   */
  markPlanChanged(poolId: string, expectedPlan: string | null, reason: string): void {
    this.storage.transaction(() => {
      const pool = this.storage.getPool(poolId);
      if (!pool) return;
      const flagged = this.flagInFlightForReconcile(poolId);
      this.storage.putPool({
        ...pool,
        status: "plan-change-pending",
        expectedPlan,
        planEpoch: pool.planEpoch + 1,
        priority: null,
        invalidatedReason: `plan-change: ${reason}`,
      });
      this.log("plan-change", poolId, "paused", reason, {
        fromPlan: pool.plan,
        expectedPlan,
        inFlightPreserved: flagged,
      });
    });
  }

  // ----- evaluation ------------------------------------------------------------------------

  /** Read-only admission check for one route. */
  assess(routeId: string, estimate: Estimate): Assessment {
    const route = this.routes.get(routeId);
    if (!route) return { ok: false, reason: "unknown-route", action: "block" };
    if (route.billing === "unknown") return { ok: false, reason: "billing-unknown", action: "block" };
    if (route.billing === "paid-api" && !this.policy.allowPaidApi) return { ok: false, reason: "billing-paid-api-not-allowed", action: "block" };
    if (route.poolId === null) return { ok: false, reason: "pool-unknown", action: "block" };

    const pool = this.storage.getPool(route.poolId);
    if (!pool || !pool.snapshot) return { ok: false, reason: "no-snapshot", action: "refresh" };
    if (pool.status === "plan-change-pending") return { ok: false, reason: "plan-change-pending", action: "pause" };

    const issue = snapshotIssue(pool.snapshot, this.now(), this.policy);
    if (issue) return { ok: false, reason: issue, action: "refresh" };
    if (pool.snapshot.providerBlocked) return { ok: false, reason: `provider-blocked:${pool.snapshot.providerBlocked}`, action: "exclude" };

    const windows = this.windowViews(pool, route);
    for (const w of windows) {
      if (w.effectiveRemaining <= this.policy.exhaustedAtOrBelowPercent) {
        return { ok: false, reason: `window-exhausted:${w.windowId}`, action: "exclude", windows };
      }
    }
    for (const w of windows) {
      const need = estimate[w.kind] ?? 0;
      if (w.effectiveRemaining - need < this.policy.exhaustedAtOrBelowPercent) {
        return { ok: false, reason: `insufficient:${w.windowId}`, action: "exclude", windows };
      }
    }
    return { ok: true, poolId: pool.poolId, priority: pool.priority, windows };
  }

  /** Remaining per window after in-flight and settled-but-not-yet-observed work. */
  windowViews(pool: PoolRow, route: ModelRoute): WindowView[] {
    const snapshot = pool.snapshot;
    if (!snapshot) return [];
    const reservations = this.storage.listReservations(pool.poolId);
    return snapshot.windows
      .filter((w) => !w.appliesToModels || w.appliesToModels.includes(route.modelFamily))
      .map((w) => {
        let inFlight = 0;
        let settledNotYetReflected = 0;
        for (const r of reservations) {
          if (w.appliesToModels) {
            const family = this.routes.get(r.routeId)?.modelFamily;
            if (!family || !w.appliesToModels.includes(family)) continue;
          }
          if (IN_FLIGHT.includes(r.state)) inFlight += r.estimate[w.kind] ?? 0;
          else if (r.state === "settled" && !r.reflected) settledNotYetReflected += (r.actual ?? r.estimate)[w.kind] ?? 0;
        }
        const reportedRemaining = 100 - (w.usedPercent ?? 100);
        return {
          windowId: w.windowId,
          kind: w.kind,
          reportedRemaining,
          inFlight,
          settledNotYetReflected,
          effectiveRemaining: round2(reportedRemaining - inFlight - settledNotYetReflected),
        };
      });
  }

  // ----- reservations ----------------------------------------------------------------------

  /** Atomically checks remaining and holds budget. A repeated key never creates a second hold. */
  reserve(request: ReserveRequest): ReserveResult {
    return this.storage.transaction(() => {
      const existing = this.storage.getReservationByKey(request.idempotencyKey);
      if (existing) {
        const reason = existing.state === "unknown" || existing.needsReconcile ? "reconcile-required" : "duplicate";
        this.log("reserve", request.taskId, "rejected", reason, { key: request.idempotencyKey, existingState: existing.state });
        return { ok: false, reason, existing };
      }
      const assessment = this.assess(request.routeId, request.estimate);
      if (!assessment.ok) {
        this.log("reserve", request.taskId, "rejected", assessment.reason, {
          routeId: request.routeId,
          action: assessment.action,
          windows: assessment.windows,
        });
        return { ok: false, reason: assessment.reason };
      }
      const pool = this.storage.getPool(assessment.poolId) as PoolRow;
      const at = this.now().toISOString();
      const reservation: ReservationRow = {
        reservationId: `rsv_${randomBytes(8).toString("hex")}`,
        idempotencyKey: request.idempotencyKey,
        poolId: assessment.poolId,
        routeId: request.routeId,
        taskId: request.taskId,
        estimate: request.estimate,
        actual: null,
        state: "reserved",
        planEpoch: pool.planEpoch,
        needsReconcile: false,
        reflected: false,
        createdAt: at,
        updatedAt: at,
        settledAt: null,
      };
      this.storage.insertReservation(reservation);
      this.log("reserve", request.taskId, "reserved", "within budget", {
        routeId: request.routeId,
        poolId: assessment.poolId,
        estimate: request.estimate,
        windowsBefore: assessment.windows,
      });
      return { ok: true, reservation };
    });
  }

  /**
   * Write-ahead claim made immediately before sending the launch request. Returns true for exactly
   * one caller per key; everyone else must not launch.
   */
  claimLaunch(idempotencyKey: string): boolean {
    return this.storage.transaction(() => {
      const r = this.storage.getReservationByKey(idempotencyKey);
      if (!r || r.state !== "reserved" || r.needsReconcile) {
        this.log("launch", idempotencyKey, "refused", r ? `state ${r.state}${r.needsReconcile ? " (needs reconcile)" : ""}` : "no reservation");
        return false;
      }
      this.storage.updateReservation({ ...r, state: "launching", updatedAt: this.now().toISOString() });
      this.log("launch", r.taskId, "claimed", "write-ahead launch claim", { key: idempotencyKey });
      return true;
    });
  }

  markStarted(idempotencyKey: string): void {
    this.transition(idempotencyKey, ["launching", "unknown"], (r) => ({ ...r, state: "started", needsReconcile: false }), "started");
  }

  /** The launch request was sent but its response was lost (timeout, crash, disconnect). */
  markUnknown(idempotencyKey: string): void {
    this.transition(idempotencyKey, ["launching"], (r) => ({ ...r, state: "unknown", needsReconcile: true }), "dispatch-state-unknown");
  }

  /** After a Controller restart nothing in `launching` can be trusted: turn it into `unknown`. */
  recoverAfterRestart(): number {
    return this.storage.transaction(() => {
      let count = 0;
      for (const poolId of this.poolConfigs.keys()) {
        for (const r of this.storage.listReservations(poolId, ["launching"])) {
          this.storage.updateReservation({ ...r, state: "unknown", needsReconcile: true, updatedAt: this.now().toISOString() });
          this.log("reconcile", r.taskId, "unknown", "launching at restart", { key: r.idempotencyKey });
          count++;
        }
      }
      return count;
    });
  }

  /**
   * Resolves an `unknown` reservation from what the provider/T3 actually shows. Never relaunches by
   * itself: `not-started` only makes the key launchable once more through `claimLaunch`.
   */
  reconcile(idempotencyKey: string, observed: "running" | "completed" | "not-started", actual?: Estimate): ReservationState | null {
    return this.storage.transaction(() => {
      const r = this.storage.getReservationByKey(idempotencyKey);
      if (!r) return null;
      const at = this.now().toISOString();
      let next: ReservationRow;
      if (observed === "running") next = { ...r, state: "started", needsReconcile: false, updatedAt: at };
      else if (observed === "completed") next = { ...r, state: "settled", actual: actual ?? r.estimate, needsReconcile: false, updatedAt: at, settledAt: at };
      else next = { ...r, state: "reserved", needsReconcile: false, updatedAt: at };
      this.storage.updateReservation(next);
      this.log("reconcile", r.taskId, next.state, `observed ${observed}`, { key: idempotencyKey, from: r.state });
      return next.state;
    });
  }

  settle(idempotencyKey: string, actual: Estimate): void {
    const at = this.now().toISOString();
    this.transition(
      idempotencyKey,
      ["launching", "started", "unknown"],
      (r) => ({ ...r, state: "settled", actual, needsReconcile: false, settledAt: at }),
      "settled",
    );
  }

  release(idempotencyKey: string, reason: string): void {
    this.transition(idempotencyKey, ["reserved"], (r) => ({ ...r, state: "released" }), `released: ${reason}`);
  }

  // ----- failover and re-evaluation --------------------------------------------------------

  /**
   * Picks a failover target. Paid-API and unknown-billing targets are never chosen automatically;
   * if nothing qualifies the task is left as it is (no cancel, no release) for a person to decide.
   */
  selectFailover(request: FailoverRequest): FailoverDecision {
    return this.storage.transaction(() => {
      const rejected: Array<{ routeId: string; reason: string }> = [];
      const ok: Array<{ routeId: string; priority: number }> = [];
      for (const routeId of request.candidates) {
        if (routeId === request.fromRouteId) continue;
        const a = this.assess(routeId, request.estimate);
        if (a.ok) ok.push({ routeId, priority: a.priority ?? 0 });
        else rejected.push({ routeId, reason: a.reason });
      }
      ok.sort((x, y) => y.priority - x.priority);
      const chosen = ok[0];
      if (!chosen) {
        this.log("failover", request.taskId, "blocked", "no eligible target; work state preserved", { from: request.fromRouteId, rejected });
        return { action: "blocked", workStatePreserved: true, rejected };
      }
      this.log("failover", request.taskId, "selected", `failover to ${chosen.routeId}`, { from: request.fromRouteId, rejected });
      return { action: "failover", routeId: chosen.routeId, rejected };
    });
  }

  /**
   * Re-ranks unstarted work after a plan change. Unlaunched holds from an older plan epoch are
   * released; launched work is left alone for reconciliation.
   */
  reevaluatePending(tasks: PendingTask[], because: string): Reevaluation[] {
    return this.storage.transaction(() => {
      const results: Reevaluation[] = [];
      for (const task of tasks) {
        for (const routeId of task.routeIds) {
          const poolId = this.routes.get(routeId)?.poolId;
          if (!poolId) continue;
          const pool = this.storage.getPool(poolId);
          for (const r of this.storage.listReservations(poolId, ["reserved"])) {
            if (r.taskId === task.taskId && pool && r.planEpoch < pool.planEpoch) {
              this.storage.updateReservation({ ...r, state: "released", updatedAt: this.now().toISOString() });
              this.log("reevaluate", task.taskId, "released", "unlaunched hold from an older plan epoch", { key: r.idempotencyKey });
            }
          }
        }
        const scored = task.routeIds.map((routeId) => ({ routeId, a: this.assess(routeId, task.estimate) }));
        const eligible = scored.filter((s) => s.a.ok).sort((x, y) => priorityOf(y.a) - priorityOf(x.a));
        const chosen = eligible[0]?.routeId ?? null;
        const detail = scored.map((s) => ({ routeId: s.routeId, result: s.a.ok ? `ok priority=${s.a.priority}` : s.a.reason }));
        const reason = `${because}; ${chosen ? `chose ${chosen}` : "no eligible route, task stays pending"}`;
        this.log("reevaluate", task.taskId, chosen ? "chosen" : "pending", reason, { candidates: detail });
        results.push({ taskId: task.taskId, chosenRouteId: chosen, reason });
      }
      return results;
    });
  }

  // ----- internals -------------------------------------------------------------------------

  private transition(
    key: string,
    from: ReservationState[],
    apply: (r: ReservationRow) => ReservationRow,
    reason: string,
  ): void {
    this.storage.transaction(() => {
      const r = this.storage.getReservationByKey(key);
      if (!r || !from.includes(r.state)) {
        this.log("transition", key, "refused", `${reason} not allowed from ${r?.state ?? "missing"}`);
        return;
      }
      const next = { ...apply(r), updatedAt: this.now().toISOString() };
      this.storage.updateReservation(next);
      this.log("transition", r.taskId, next.state, reason, { key });
    });
  }

  private flagInFlightForReconcile(poolId: string): number {
    const inFlight = this.storage.listReservations(poolId, ["launching", "started", "unknown"]);
    for (const r of inFlight) this.storage.updateReservation({ ...r, needsReconcile: true, updatedAt: this.now().toISOString() });
    return inFlight.length;
  }

  /**
   * Compares the new snapshot with the stored one per window. Movement explained by our own settled
   * work is "attributed"; the rest is consumption outside this Controller (other apps, T3 UI, ...).
   */
  private recordDrift(pool: PoolRow, next: PoolSnapshot): void {
    const prev = pool.snapshot;
    if (!prev) return;
    const visibleBy = Date.parse(next.observedAt) - this.policy.reportingLagSeconds * 1000;
    const settled = this.storage
      .listReservations(pool.poolId, ["settled"])
      .filter((r) => !r.reflected && r.planEpoch === pool.planEpoch && r.settledAt !== null && Date.parse(r.settledAt) <= visibleBy);
    for (const w of next.windows) {
      const before = prev.windows.find((p) => p.windowId === w.windowId);
      if (!before || before.usedPercent === null || w.usedPercent === null) continue;
      if (before.resetsAt !== w.resetsAt) continue; // window rolled over; deltas are not comparable
      const observedDelta = round2(w.usedPercent - before.usedPercent);
      let attributed = 0;
      for (const r of settled) {
        if (w.appliesToModels) {
          const family = this.routes.get(r.routeId)?.modelFamily;
          if (!family || !w.appliesToModels.includes(family)) continue;
        }
        attributed += (r.actual ?? r.estimate)[w.kind] ?? 0;
      }
      const unattributed = round2(observedDelta - attributed);
      this.storage.appendDrift({
        at: this.now().toISOString(),
        poolId: pool.poolId,
        windowId: w.windowId,
        fromObservedAt: prev.observedAt,
        toObservedAt: next.observedAt,
        observedDelta,
        attributed: round2(attributed),
        unattributed,
      });
      if (Math.abs(unattributed) > this.policy.driftTolerancePercent) {
        this.log("drift", pool.poolId, unattributed > 0 ? "external-consumption" : "over-attributed", `window ${w.windowId}`, {
          observedDelta,
          attributed: round2(attributed),
          unattributed,
        });
      }
    }
  }

  /**
   * Settled work that a snapshot already includes stops being subtracted separately. This includes
   * work settled under an older plan epoch: drift skips it (different units), but the provider's
   * figure already contains it.
   */
  private markReflected(next: PoolSnapshot): void {
    const visibleBy = Date.parse(next.observedAt) - this.policy.reportingLagSeconds * 1000;
    for (const r of this.storage.listReservations(next.poolId, ["settled"])) {
      if (r.reflected || r.settledAt === null || Date.parse(r.settledAt) > visibleBy) continue;
      this.storage.updateReservation({ ...r, reflected: true, updatedAt: this.now().toISOString() });
    }
  }

  private log(kind: string, subject: string, outcome: string, reason: string, detail?: unknown): void {
    this.storage.appendDecision({ at: this.now().toISOString(), kind, subject, outcome, reason, detail });
  }
}

/** Why a stored snapshot cannot be trusted right now, or null when it can. */
export function snapshotIssue(snapshot: PoolSnapshot, now: Date, policy: Policy): string | null {
  if (snapshot.windows.length === 0) return "no-windows";
  const observed = Date.parse(snapshot.observedAt);
  if (!Number.isFinite(observed)) return "invalid-observed-at";
  const ageSeconds = (now.getTime() - observed) / 1000;
  if (ageSeconds < -policy.maxClockSkewSeconds) return "clock-skew";
  if (ageSeconds > policy.maxSnapshotAgeSeconds) return "stale";
  for (const w of snapshot.windows) {
    if (w.usedPercent === null || !Number.isFinite(w.usedPercent)) return `null-remaining:${w.windowId}`;
    if (w.usedPercent < 0 || w.usedPercent > 100) return `anomalous-value:${w.windowId}`;
    if (w.resetsAt !== null) {
      const reset = Date.parse(w.resetsAt);
      if (!Number.isFinite(reset)) return `invalid-reset:${w.windowId}`;
      // Past the reset the stored percentage belongs to the previous window. Neither it nor
      // "probably 100% now" is safe; only a fresh read is.
      if (reset <= now.getTime()) return `past-reset:${w.windowId}`;
    } else if (w.usedPercent !== 0) {
      return `missing-reset:${w.windowId}`;
    }
  }
  return null;
}

function priorityOf(a: Assessment): number {
  return a.ok ? (a.priority ?? 0) : -Infinity;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

// ---------------------------------------------------------------------------------------------
// Normalizers for observed provider outputs (see fixtures/)
// ---------------------------------------------------------------------------------------------

interface AgyBucket {
  id?: string;
  window?: string;
  remaining_fraction?: number | null;
  reset_time?: string | null;
}
interface AgyUsage {
  command?: { data?: { groups?: Array<{ name: string; buckets?: AgyBucket[] }> } };
}

const AGY_GROUP_POOLS: Record<string, string> = {
  "Gemini Models": "antigravity:gemini",
  "Claude and GPT models": "antigravity:3p",
};

/** `agy usage --json`: one pool per group; every model listed in a group shares both windows. */
export function normalizeAgyUsage(raw: AgyUsage, observedAt: string): PoolSnapshot[] {
  const groups = raw.command?.data?.groups ?? [];
  return groups.map((g) => ({
    poolId: AGY_GROUP_POOLS[g.name] ?? `antigravity:${g.name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`,
    provider: "antigravity" as ProviderId,
    plan: null,
    observedAt,
    source: "agy-usage-json",
    windows: (g.buckets ?? []).map((b) => ({
      windowId: b.window === "5h" ? "5h" : "weekly",
      kind: (b.window === "5h" ? "5h" : "weekly") as WindowKind,
      usedPercent: typeof b.remaining_fraction === "number" ? round2((1 - b.remaining_fraction) * 100) : null,
      resetsAt: b.reset_time ?? null,
    })),
  }));
}

interface CodexWindow {
  usedPercent?: number | null;
  windowDurationMins?: number | null;
  resetsAt?: number | null;
}
interface CodexLimit {
  limitId?: string;
  primary?: CodexWindow | null;
  secondary?: CodexWindow | null;
  planType?: string | null;
  rateLimitReachedType?: string | null;
}
interface CodexRateLimitsResult {
  ordinaryUsageAllowed?: boolean;
  rateLimits?: CodexLimit;
  rateLimitsByLimitId?: Record<string, CodexLimit>;
}

/**
 * `codex app-server` → `account/rateLimits/read`. `rateLimits` repeats one entry of
 * `rateLimitsByLimitId`, so pools are de-duplicated by limitId.
 */
export function normalizeCodexRateLimits(result: CodexRateLimitsResult, observedAt: string): PoolSnapshot[] {
  const byId = new Map<string, CodexLimit>();
  for (const [id, limit] of Object.entries(result.rateLimitsByLimitId ?? {})) byId.set(limit.limitId ?? id, limit);
  if (result.rateLimits && !byId.has(result.rateLimits.limitId ?? "codex")) byId.set(result.rateLimits.limitId ?? "codex", result.rateLimits);
  return [...byId.entries()].map(([limitId, limit]) => {
    const windows: QuotaWindow[] = [];
    for (const [slot, w] of [["primary", limit.primary], ["secondary", limit.secondary]] as const) {
      if (!w) {
        windows.push({ windowId: slot, kind: slot === "primary" ? "5h" : "weekly", usedPercent: null, resetsAt: null });
        continue;
      }
      const kind: WindowKind = (w.windowDurationMins ?? 0) <= 300 ? "5h" : "weekly";
      windows.push({
        windowId: kind,
        kind,
        usedPercent: typeof w.usedPercent === "number" ? w.usedPercent : null,
        resetsAt: typeof w.resetsAt === "number" ? new Date(w.resetsAt * 1000).toISOString() : null,
      });
    }
    const blocked = limit.rateLimitReachedType ?? (result.ordinaryUsageAllowed === false ? "ordinary-usage-not-allowed" : null);
    return {
      poolId: `codex:${limitId}`,
      provider: "codex" as ProviderId,
      plan: limit.planType ?? null,
      observedAt,
      source: "codex-app-server-rateLimits",
      windows,
      providerBlocked: blocked,
    };
  });
}

interface ClaudeUnifiedWindow {
  utilization?: number | null;
  resetsAt?: number | null;
  status?: string;
}
interface ClaudeRateLimitEvent {
  type: "rate_limit_event";
  rate_limit_info?: {
    status?: string;
    unifiedWindows?: Record<string, ClaudeUnifiedWindow>;
  };
}

export const CLAUDE_SUBSCRIPTION_POOL = "claudeAgent:subscription";

/** `claude -p --output-format stream-json --verbose`: the `rate_limit_event` line. Needs a real turn. */
export function normalizeClaudeRateLimitEvent(event: ClaudeRateLimitEvent, observedAt: string, plan: string | null): PoolSnapshot {
  const unified = event.rate_limit_info?.unifiedWindows ?? {};
  const windows: QuotaWindow[] = [];
  for (const [name, kind] of [["five_hour", "5h"], ["seven_day", "weekly"]] as const) {
    const w = unified[name];
    windows.push({
      windowId: kind,
      kind,
      usedPercent: typeof w?.utilization === "number" ? round2(w.utilization * 100) : null,
      resetsAt: typeof w?.resetsAt === "number" ? new Date(w.resetsAt * 1000).toISOString() : null,
    });
  }
  const status = event.rate_limit_info?.status;
  return {
    poolId: CLAUDE_SUBSCRIPTION_POOL,
    provider: "claudeAgent",
    plan,
    observedAt,
    source: "claude-stream-rate_limit_event",
    windows,
    providerBlocked: status && status !== "allowed" && status !== "allowed_warning" ? `status:${status}` : null,
  };
}

interface ClaudeUsageLimit {
  kind: string;
  percent?: number | null;
  resets_at?: string | null;
  scope?: { model?: { display_name?: string } | null } | null;
}

/** `claude -p --output-format stream-json "/usage"`: zero-token `usage_report.rate_limits`. */
export function normalizeClaudeUsageReport(
  report: { rate_limits?: { limits?: ClaudeUsageLimit[] } },
  observedAt: string,
  plan: string | null,
): PoolSnapshot {
  const windows: QuotaWindow[] = [];
  for (const l of report.rate_limits?.limits ?? []) {
    const usedPercent = typeof l.percent === "number" ? l.percent : null;
    const resetsAt = l.resets_at ? new Date(l.resets_at).toISOString() : null;
    if (l.kind === "session") windows.push({ windowId: "5h", kind: "5h", usedPercent, resetsAt });
    else if (l.kind === "weekly_all") windows.push({ windowId: "weekly", kind: "weekly", usedPercent, resetsAt });
    else if (l.kind === "weekly_scoped" && l.scope?.model?.display_name) {
      const family = l.scope.model.display_name.toLowerCase();
      windows.push({ windowId: `weekly:${family}`, kind: "weekly", usedPercent, resetsAt, appliesToModels: [family] });
    }
  }
  return { poolId: CLAUDE_SUBSCRIPTION_POOL, provider: "claudeAgent", plan, observedAt, source: "claude-usage-command", windows };
}

/**
 * Billing route from the stream-json `system/init` line. `apiKeySource: "none"` means the CLI runs
 * on the signed-in subscription; any key source means metered API billing.
 */
export function claudeBillingFromInit(init: { apiKeySource?: string | null }): Billing {
  if (init.apiKeySource === undefined || init.apiKeySource === null) return "unknown";
  return init.apiKeySource === "none" ? "subscription" : "paid-api";
}

/** A `QuotaSource` over already-captured provider output (fixtures, manual entry, replay). */
export class StaticQuotaSource implements QuotaSource {
  readonly sourceId: string;
  private readonly snapshots: PoolSnapshot[];

  constructor(sourceId: string, snapshots: PoolSnapshot[]) {
    this.sourceId = sourceId;
    this.snapshots = snapshots;
  }

  async fetchSnapshots(): Promise<PoolSnapshot[]> {
    return this.snapshots;
  }
}
