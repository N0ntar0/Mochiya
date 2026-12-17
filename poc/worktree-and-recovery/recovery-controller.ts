import { DatabaseSync } from "node:sqlite";

export type FailureKind =
  | "quota_rate_limit"
  | "transient_infra"
  | "code_test_failure"
  | "design_quality_failure"
  | "permission_or_input_required"
  | "cancelled"
  | "unknown";

export interface FailureSignal {
  exitCode?: number | null;
  status?: string;
  errorCode?: string;
  message?: string;
  rateLimitResetAt?: string | null;
}

export interface ClassificationResult {
  kind: FailureKind;
  action: "refresh_quota_and_failover" | "backoff_retry_same_model" | "targeted_fix_or_escalate" | "escalate_model" | "pause_for_user" | "stop_cancelled" | "inspect_logs_no_quota_assumption";
  assumeQuotaExhausted: boolean;
}

/**
 * Conservative failure classifier:
 * Never treats generic/unknown errors as quota exhaustion without explicit evidence.
 */
export function classifyFailure(signal: FailureSignal): ClassificationResult {
  const status = (signal.status ?? "").toLowerCase();
  const code = (signal.errorCode ?? "").toLowerCase();
  const msg = (signal.message ?? "").toLowerCase();

  if (status === "cancelled" || status === "interrupted" || code === "cancelled") {
    return { kind: "cancelled", action: "stop_cancelled", assumeQuotaExhausted: false };
  }

  if (
    signal.exitCode === 2 ||
    status === "waiting" ||
    status === "needs_input" ||
    code === "permission_denied" ||
    code === "approval_required" ||
    /needs input|approval required|permission denied|clarification required/.test(msg)
  ) {
    return { kind: "permission_or_input_required", action: "pause_for_user", assumeQuotaExhausted: false };
  }

  if (
    Boolean(signal.rateLimitResetAt) ||
    code === "rate_limit_exceeded" ||
    code === "usage_limit_exceeded" ||
    code === "http_429" ||
    /\b(429|rate[ _-]?limit|usage[ _-]?limit|quota exceeded|5-hour limit|weekly limit)\b/.test(msg)
  ) {
    return { kind: "quota_rate_limit", action: "refresh_quota_and_failover", assumeQuotaExhausted: true };
  }

  if (
    code === "timeout" ||
    code === "etimedout" ||
    code === "econnreset" ||
    code === "econnrefused" ||
    code === "http_502" ||
    code === "http_503" ||
    /\b(timed out|timeout|econnreset|econnrefused|network error|502|503|socket hang up)\b/.test(msg)
  ) {
    return { kind: "transient_infra", action: "backoff_retry_same_model", assumeQuotaExhausted: false };
  }

  if (
    code === "test_failed" ||
    code === "typecheck_failed" ||
    code === "lint_failed" ||
    /\b(assertionerror|test failed|tsc failed|typecheck failed)\b/.test(msg)
  ) {
    return { kind: "code_test_failure", action: "targeted_fix_or_escalate", assumeQuotaExhausted: false };
  }

  if (
    code === "quality_gate_failed" ||
    code === "spec_mismatch" ||
    /\b(review rejected|architecture mismatch|spec violation)\b/.test(msg)
  ) {
    return { kind: "design_quality_failure", action: "escalate_model", assumeQuotaExhausted: false };
  }

  return {
    kind: "unknown",
    action: "inspect_logs_no_quota_assumption",
    assumeQuotaExhausted: false,
  };
}

export interface RetryPolicy {
  maxSameFailureRetries: number;
  maxModelSwitches: number;
  maxAttemptsPerTask: number;
}

export interface DispatchIntentRecord {
  idempotencyKey: string;
  taskId: string;
  attemptNumber: number;
  internalRetryCount: number;
  providerInstanceId: string;
  model: string;
  state: "INTENT_RECORDED" | "DISPATCHED" | "UNKNOWN_OUTCOME" | "RECONCILED_COMPLETED" | "RECONCILED_FAILED" | "CANCELLED";
  externalThreadId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface RemoteLauncher {
  launch(params: { idempotencyKey: string; providerInstanceId: string; model: string }): { threadId: string };
  lookupByIdempotencyKey(idempotencyKey: string): { threadId: string; status: "running" | "completed" | "failed" } | null;
}

export class RecoveryController {
  private readonly db: DatabaseSync;

  constructor(dbPath = ":memory:") {
    this.db = new DatabaseSync(dbPath);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS dispatch_intents (
        idempotency_key TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        attempt_number INTEGER NOT NULL,
        internal_retry_count INTEGER NOT NULL DEFAULT 0,
        provider_instance_id TEXT NOT NULL,
        model TEXT NOT NULL,
        state TEXT NOT NULL,
        external_thread_id TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);
  }

  close(): void {
    this.db.close();
  }

  getIntent(idempotencyKey: string): DispatchIntentRecord | null {
    const row = this.db
      .prepare("SELECT * FROM dispatch_intents WHERE idempotency_key = ?")
      .get(idempotencyKey) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      idempotencyKey: String(row.idempotency_key),
      taskId: String(row.task_id),
      attemptNumber: Number(row.attempt_number),
      internalRetryCount: Number(row.internal_retry_count),
      providerInstanceId: String(row.provider_instance_id),
      model: String(row.model),
      state: row.state as DispatchIntentRecord["state"],
      externalThreadId: row.external_thread_id === null ? null : String(row.external_thread_id),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  /**
   * Outbox/intent pattern:
   * 1. Record INTENT_RECORDED before invoking launcher.
   * 2. If the same idempotencyKey already exists, NEVER relaunch blindly.
   * 3. If launcher throws after dispatch (lost response), mark UNKNOWN_OUTCOME and pause until reconciled.
   */
  dispatchIdempotent(
    params: {
      idempotencyKey: string;
      taskId: string;
      attemptNumber: number;
      providerInstanceId: string;
      model: string;
      internalRetryCount?: number;
      policy: RetryPolicy;
    },
    launcher: RemoteLauncher,
  ): { launched: boolean; status: string; threadId: string | null; reason?: string } {
    const existing = this.getIntent(params.idempotencyKey);
    if (existing) {
      if (existing.state === "UNKNOWN_OUTCOME") {
        const reconciled = launcher.lookupByIdempotencyKey(params.idempotencyKey);
        if (reconciled) {
          const nextState =
            reconciled.status === "completed"
              ? "RECONCILED_COMPLETED"
              : reconciled.status === "failed"
                ? "RECONCILED_FAILED"
                : "DISPATCHED";
          this.db
            .prepare("UPDATE dispatch_intents SET state = ?, external_thread_id = ?, updated_at = ? WHERE idempotency_key = ?")
            .run(nextState, reconciled.threadId, new Date().toISOString(), params.idempotencyKey);
          return {
            launched: false,
            status: nextState,
            threadId: reconciled.threadId,
            reason: "RECONCILED_EXISTING_RUN_NO_DUPLICATE_LAUNCH",
          };
        }
        return {
          launched: false,
          status: "PAUSED_UNKNOWN_OUTCOME",
          threadId: null,
          reason: "CANNOT_RECONCILE_LOST_RESPONSE_REFUSE_DUPLICATE_LAUNCH",
        };
      }
      return {
        launched: false,
        status: existing.state,
        threadId: existing.externalThreadId,
        reason: "IDEMPOTENCY_KEY_ALREADY_EXISTS",
      };
    }

    const effectiveAttempts = params.attemptNumber + (params.internalRetryCount ?? 0);
    if (effectiveAttempts > params.policy.maxAttemptsPerTask) {
      return {
        launched: false,
        status: "FAILED_ATTEMPT_BUDGET_EXHAUSTED",
        threadId: null,
        reason: `TOTAL_ATTEMPTS_EXCEEDED_INCLUDING_T3_INTERNAL_RETRIES:${effectiveAttempts}>${params.policy.maxAttemptsPerTask}`,
      };
    }

    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO dispatch_intents
         (idempotency_key, task_id, attempt_number, internal_retry_count, provider_instance_id, model, state, external_thread_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'INTENT_RECORDED', NULL, ?, ?)`,
      )
      .run(
        params.idempotencyKey,
        params.taskId,
        params.attemptNumber,
        params.internalRetryCount ?? 0,
        params.providerInstanceId,
        params.model,
        now,
        now,
      );

    try {
      const res = launcher.launch({
        idempotencyKey: params.idempotencyKey,
        providerInstanceId: params.providerInstanceId,
        model: params.model,
      });
      this.db
        .prepare("UPDATE dispatch_intents SET state = 'DISPATCHED', external_thread_id = ?, updated_at = ? WHERE idempotency_key = ?")
        .run(res.threadId, new Date().toISOString(), params.idempotencyKey);
      return { launched: true, status: "DISPATCHED", threadId: res.threadId };
    } catch {
      this.db
        .prepare("UPDATE dispatch_intents SET state = 'UNKNOWN_OUTCOME', updated_at = ? WHERE idempotency_key = ?")
        .run(new Date().toISOString(), params.idempotencyKey);
      return {
        launched: false,
        status: "PAUSED_UNKNOWN_OUTCOME",
        threadId: null,
        reason: "RESPONSE_LOST_AFTER_LAUNCH_RECORDED_FOR_RECONCILIATION",
      };
    }
  }
}
