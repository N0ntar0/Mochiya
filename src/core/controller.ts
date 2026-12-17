/**
 * バックエンド中立の Controller コア（AO-007）。
 *
 * - 状態は `Storage` ポートにのみ永続化し、実行は `AgentRunner` ポートにのみ委ねる（SQLite・T3 の具体型を知らない）。
 * - ディスパッチは write-ahead outbox: attempt と意図（`INTENT_RECORDED`）を先に記録してから `launch` を呼ぶ。
 *   応答喪失・例外は `UNKNOWN_OUTCOME` として残し、意図の削除・タスク排他の解放・生エラーの保存をしない。
 * - 再起動時は未解決の意図を `lookup` で照合するだけで、盲目的な再起動（二重起動）をしない。
 * - 同一タスクの並行起動（RG-HIGH-4b）と累積リトライ上限は、記録と同じトランザクション内で検査する。
 */
import { randomBytes } from 'node:crypto';
import type { AgentLaunchResult, AgentLookupResult, AgentRunner, Storage } from './contracts/ports.ts';
import type {
  ApprovalGateId,
  ApprovalRecord,
  AttemptRecord,
  AttemptStatus,
  CheckpointRecord,
  DecisionRecord,
  DispatchIntentRecord,
  DispatchIntentStatus,
  ExecutionMode,
  FailureKind,
  PolicyConfig,
  ReservationStatus,
  RouteKey,
  RunRecord,
  RunStatus,
  SkillModifier,
  TaskPacket,
  TaskRecord,
} from './contracts/schemas.ts';
import { planExecutionMode } from './mode-planner/planner.ts';
import type { ModePlannerInput, ModePlanResult } from './mode-planner/planner.ts';
import { classifyFailure, evaluateRetryBudget } from './recovery/failure-classifier.ts';
import type { FailureClassification, FailureSignal, RetryBudgetEvaluation } from './recovery/failure-classifier.ts';
import { hashIdempotencyKey, summarizeError } from './redaction/redact.ts';
import {
  InvalidStateTransitionError,
  UNRESOLVED_DISPATCH_INTENT_STATUSES,
  assertDispatchIntentTransition,
  assertReservationTransition,
  assertRunTransition,
  isTerminalDispatchIntentStatus,
  isTerminalRunStatus,
} from './state-machine/state-machine.ts';

// ---------------------------------------------------------------------------
// 入出力の型
// ---------------------------------------------------------------------------

export interface ControllerCoreOptions {
  storage: Storage;
  policy: PolicyConfig;
  runner?: AgentRunner;
  now?: () => Date;
  /** 識別子の生成（テスト用）。既定は `<prefix>_<24 hex>`（伏せ字化の対象にならない形）。 */
  idFactory?: (prefix: string) => string;
}

export interface CreateRunInput {
  runId?: string;
  modifier: SkillModifier;
  mode?: ExecutionMode | null;
  catalogVersion?: string | null;
  summary?: string | null;
}

export interface CreateTaskInput {
  runId: string;
  taskId?: string;
  unitId?: string | null;
  objective: string;
}

export interface PlanDryRunInput {
  runId: string;
  /** `policy` は省略時に Controller のポリシーを使う。 */
  plannerInput: Omit<ModePlannerInput, 'policy'> & { policy?: PolicyConfig };
  catalogVersion?: string;
  summary?: string;
  /** 計画上チェックポイントが不要でも記録する。 */
  recordCheckpoint?: boolean;
}

export interface PlanDryRunResult {
  decision: ModePlanResult;
  decisionRecord: DecisionRecord;
  checkpoint: CheckpointRecord | null;
  dryRun: true;
}

export interface DispatchTaskAttemptInput {
  runId: string;
  taskId: string;
  /** 呼び出し元の冪等キー。生の値は永続化せず、ハッシュだけを記録・照合に使う。 */
  idempotencyKey: string;
  route: RouteKey;
  /** 省略時は `providerInstanceId/modelId/reasoningEffort`。 */
  routeId?: string;
  packet: TaskPacket;
  providerOptions?: Record<string, string | boolean>;
  isolation?: 'worktree' | 'none';
  workspaceRef?: string | null;
  /** この attempt に計上済みの実行基盤側の内部リトライ回数。 */
  internalRetryCount?: number;
}

export type DispatchRejectReason =
  | 'NO_RUNNER'
  | 'RUN_TERMINAL'
  | 'IDEMPOTENCY_KEY_EXISTS'
  | 'TASK_HAS_UNRESOLVED_ATTEMPT'
  | 'RETRY_LIMIT_EXCEEDED';

export type DispatchResult =
  | {
      launched: true;
      intent: DispatchIntentRecord;
      attempt: AttemptRecord;
      launch: AgentLaunchResult;
      budget: RetryBudgetEvaluation;
    }
  | {
      launched: false;
      reason: DispatchRejectReason;
      intent: DispatchIntentRecord | null;
      budget?: RetryBudgetEvaluation;
    }
  | {
      launched: false;
      reason: 'LAUNCH_OUTCOME_UNKNOWN';
      intent: DispatchIntentRecord;
      attempt: AttemptRecord;
      /** 呼び出し元への表示用（伏せ字化済み）。永続化はしない。 */
      error: { name: string; message: string };
    };

export interface ObservedRunState {
  state: AgentLookupResult['state'];
  found?: boolean;
  externalRunId?: string | null;
}

export interface IntentReconciliation {
  intentId: string;
  from: DispatchIntentStatus;
  to: DispatchIntentStatus;
  observed: AgentLookupResult['state'] | 'not-found' | 'lookup-failed' | 'no-runner';
}

export interface RecoveryReport {
  inspected: number;
  reconciliations: IntentReconciliation[];
  /** 復旧処理は起動を一切行わない（常に 0）。 */
  relaunched: 0;
}

export type FailureNextAction = 'retry_same_route' | 'reroute' | 'replan' | 'pause_for_user' | 'stop' | 'inspect';

export interface FailureRecordResult {
  classification: FailureClassification;
  attempt: AttemptRecord;
  intent: DispatchIntentRecord | null;
  checkpoint: CheckpointRecord;
  budget: RetryBudgetEvaluation;
  retryAllowed: boolean;
  nextAction: FailureNextAction;
}

export interface RecordCheckpointInput {
  runId: string;
  taskId?: string | null;
  reason: string;
  fromMode?: ExecutionMode | null;
  toMode?: ExecutionMode | null;
  summary: string;
}

// ---------------------------------------------------------------------------
// ControllerCore
// ---------------------------------------------------------------------------

/** 観測された外部実行状態 → 意図の遷移先。`unknown` / 未発見は `UNKNOWN_OUTCOME`。 */
function intentStatusFor(observed: ObservedRunState): DispatchIntentStatus {
  if (observed.found === false) return 'UNKNOWN_OUTCOME';
  switch (observed.state) {
    case 'completed':
      return 'RECONCILED_COMPLETED';
    case 'failed':
      return 'RECONCILED_FAILED';
    case 'cancelled':
      return 'CANCELLED';
    case 'running':
      return 'DISPATCHED';
    case 'unknown':
      return 'UNKNOWN_OUTCOME';
  }
}

/** 意図の状態に対応する attempt の状態と、attempt を終了させるか。 */
function attemptOutcomeFor(status: DispatchIntentStatus): { status: AttemptStatus; finish: boolean; failureKind?: FailureKind } {
  switch (status) {
    case 'RECONCILED_COMPLETED':
      return { status: 'SUCCEEDED', finish: true };
    case 'RECONCILED_FAILED':
      return { status: 'FAILED', finish: true };
    case 'CANCELLED':
      return { status: 'CANCELLED', finish: true, failureKind: 'cancelled' };
    case 'DISPATCHED':
      return { status: 'RUNNING', finish: false };
    case 'INTENT_RECORDED':
      return { status: 'PLANNED', finish: false };
    case 'UNKNOWN_OUTCOME':
      return { status: 'UNKNOWN_OUTCOME', finish: false };
  }
}

function defaultIdFactory(prefix: string): string {
  return `${prefix}_${randomBytes(12).toString('hex')}`;
}

export class ControllerCore {
  readonly #storage: Storage;
  readonly #policy: PolicyConfig;
  readonly #runner: AgentRunner | null;
  readonly #now: () => Date;
  readonly #newId: (prefix: string) => string;

  constructor(options: ControllerCoreOptions) {
    this.#storage = options.storage;
    this.#policy = options.policy;
    this.#runner = options.runner ?? null;
    this.#now = options.now ?? (() => new Date());
    this.#newId = options.idFactory ?? defaultIdFactory;
  }

  #timestamp(): string {
    return this.#now().toISOString();
  }

  // -------------------------------------------------------------------------
  // Run / Task
  // -------------------------------------------------------------------------

  createRun(input: CreateRunInput): RunRecord {
    const at = this.#timestamp();
    const record: RunRecord = {
      runId: input.runId ?? this.#newId('run'),
      status: 'RECEIVED',
      modifier: input.modifier,
      mode: input.mode ?? null,
      policyVersion: this.#policy.policyVersion,
      catalogVersion: input.catalogVersion ?? null,
      replanCount: 0,
      summary: input.summary ?? null,
      createdAt: at,
      updatedAt: at,
    };
    this.#storage.runs.insert(record);
    return this.#requireRun(record.runId);
  }

  transitionRun(runId: string, nextStatus: RunStatus): RunRecord {
    return this.#storage.transaction(() => {
      const current = this.#requireRun(runId);
      assertRunTransition(current.status, nextStatus);
      this.#storage.runs.updateStatus(runId, nextStatus, this.#timestamp());
      return this.#requireRun(runId);
    });
  }

  createTask(input: CreateTaskInput): TaskRecord {
    const at = this.#timestamp();
    const record: TaskRecord = {
      taskId: input.taskId ?? this.#newId('task'),
      runId: input.runId,
      unitId: input.unitId ?? null,
      objective: input.objective,
      status: 'PENDING',
      createdAt: at,
      updatedAt: at,
    };
    this.#storage.transaction(() => {
      this.#requireRun(input.runId);
      this.#storage.tasks.insert(record);
    });
    return this.#requireTask(record.taskId);
  }

  // -------------------------------------------------------------------------
  // Dry run
  // -------------------------------------------------------------------------

  /**
   * モード判定だけを行い、決定ログ（と必要ならチェックポイント）を記録する。
   * `AgentRunner` を呼ばず、ファイルも編集しない。Run の状態も変えない。
   */
  planDryRun(input: PlanDryRunInput): PlanDryRunResult {
    const decidedAt = this.#timestamp();
    const decisionId = this.#newId('decision');
    const policy = input.plannerInput.policy ?? this.#policy;
    const decision = planExecutionMode({ ...input.plannerInput, policy, decisionId, decidedAt });
    const taskId = input.plannerInput.analysis.taskId;

    let outcome: DecisionRecord['outcome'];
    let summary: string;
    let candidates: DecisionRecord['candidates'] = [];
    let toMode: ExecutionMode | null = null;
    let checkpointRequired = false;
    if (decision.action === 'clarify') {
      outcome = 'paused';
      summary = `dry-run: clarify (${decision.questions.length} question(s)), risk=${decision.riskLevel}`;
    } else {
      const d = decision.decision;
      outcome = d.approvalGates.includes('G-PLAN') ? 'needs-approval' : 'selected';
      summary = `dry-run: mode=${d.mode} action=${decision.action} risk=${d.riskLevel} review=${d.requiredReview}`;
      candidates = d.candidates.map((c) => ({ planId: `mode-${c.mode}`, score: null }));
      toMode = d.mode;
      checkpointRequired = decision.checkpoint.required;
    }
    if (input.summary !== undefined) summary = `${summary}; ${input.summary}`;

    const decisionRecord: DecisionRecord = {
      decisionId,
      runId: input.runId,
      taskId,
      attemptId: null,
      decidedAt,
      policyVersion: policy.policyVersion,
      catalogVersion: input.catalogVersion ?? '',
      weightPreset: policy.routing.weightPreset,
      snapshotIds: [],
      planEpochs: {},
      requested: { routeId: null, source: 'router' },
      selected: null,
      executed: 'pending',
      billingPath: { class: 'unknown', verification: 'unverified', evidence: [] },
      candidates,
      exclusions: [],
      outcome,
      summary,
    };

    const checkpoint = this.#storage.transaction(() => {
      this.#requireRun(input.runId);
      this.#storage.decisions.insert(decisionRecord);
      if (!checkpointRequired && input.recordCheckpoint !== true) return null;
      return this.#insertCheckpoint({
        runId: input.runId,
        taskId: null,
        reason: 'dry-run-plan',
        fromMode: null,
        toMode,
        summary,
      });
    });

    const stored = this.#storage.decisions.get(decisionId);
    if (stored === null) throw new Error('decision record was not persisted');
    return { decision, decisionRecord: stored, checkpoint, dryRun: true };
  }

  // -------------------------------------------------------------------------
  // Dispatch（write-ahead outbox）
  // -------------------------------------------------------------------------

  async dispatchTaskAttempt(input: DispatchTaskAttemptInput): Promise<DispatchResult> {
    const runner = this.#runner;
    const idempotencyKeyHash = hashIdempotencyKey(input.idempotencyKey);
    const routeId = input.routeId ?? `${input.route.providerInstanceId}/${input.route.modelId}/${input.route.reasoningEffort}`;

    const prepared = this.#storage.transaction(():
      | { ok: false; result: DispatchResult }
      | { ok: true; intent: DispatchIntentRecord; attempt: AttemptRecord; budget: RetryBudgetEvaluation } => {
      // 1. 冪等キー: 既存の意図があれば再起動しない
      const existing = this.#storage.dispatchIntents.getByIdempotencyKeyHash(idempotencyKeyHash);
      if (existing !== null) return { ok: false, result: { launched: false, reason: 'IDEMPOTENCY_KEY_EXISTS', intent: existing } };

      if (runner === null) return { ok: false, result: { launched: false, reason: 'NO_RUNNER', intent: null } };

      const run = this.#requireRun(input.runId);
      if (isTerminalRunStatus(run.status)) return { ok: false, result: { launched: false, reason: 'RUN_TERMINAL', intent: null } };
      const task = this.#requireTask(input.taskId);
      if (task.runId !== input.runId) throw new Error('task does not belong to the run');

      // 2. 同一タスクの排他（RG-HIGH-4b）: 冪等キーが違っても未解決の attempt / 意図があれば拒否
      const attempts = this.#storage.attempts.listByTask(input.taskId);
      const unresolved = this.#unresolvedIntentForTask(input.taskId);
      if (unresolved !== null || attempts.some((a) => a.endedAt === null)) {
        return { ok: false, result: { launched: false, reason: 'TASK_HAS_UNRESOLVED_ATTEMPT', intent: unresolved } };
      }

      // 3. 永続化された累積の上限
      const budget = evaluateRetryBudget(attempts, { routeId, internalRetryCount: input.internalRetryCount ?? 0 }, this.#policy);
      if (!budget.allowed) return { ok: false, result: { launched: false, reason: 'RETRY_LIMIT_EXCEEDED', intent: null, budget } };

      // 4. 起動前に attempt と意図を記録する
      const at = this.#timestamp();
      const attempt: AttemptRecord = {
        attemptId: this.#newId('attempt'),
        runId: input.runId,
        taskId: input.taskId,
        ordinal: attempts.reduce((max, a) => Math.max(max, a.ordinal), 0) + 1,
        routeId,
        status: 'PLANNED',
        reservationStatus: null,
        failureKind: null,
        internalRetryCount: Math.max(0, Math.trunc(input.internalRetryCount ?? 0)),
        startedAt: null,
        endedAt: null,
      };
      this.#storage.attempts.insert(attempt);
      const intent: DispatchIntentRecord = {
        intentId: this.#newId('intent'),
        idempotencyKeyHash,
        runId: input.runId,
        taskId: input.taskId,
        attemptId: attempt.attemptId,
        routeId,
        status: 'INTENT_RECORDED',
        externalRunId: null,
        createdAt: at,
        updatedAt: at,
      };
      this.#storage.dispatchIntents.insert(intent);
      return { ok: true, intent: this.#requireIntent(idempotencyKeyHash), attempt: this.#requireAttempt(attempt.attemptId), budget };
    });

    if (!prepared.ok) return prepared.result;
    if (runner === null) throw new Error('unreachable: runner checked inside the transaction');

    let launch: AgentLaunchResult;
    try {
      launch = await runner.launch({
        idempotencyKeyHash,
        runId: input.runId,
        taskId: input.taskId,
        attemptId: prepared.attempt.attemptId,
        route: input.route,
        providerOptions: input.providerOptions ?? {},
        packet: input.packet,
        isolation: input.isolation ?? 'none',
        workspaceRef: input.workspaceRef ?? null,
      });
    } catch (error) {
      // 応答喪失: 起動されたかは不明。意図を残し、排他も解放しない。生のエラーは保存しない。
      const { intent, attempt } = this.#storage.transaction(() => {
        this.#applyIntentStatus(prepared.intent, 'UNKNOWN_OUTCOME', undefined);
        return { intent: this.#requireIntent(idempotencyKeyHash), attempt: this.#requireAttempt(prepared.attempt.attemptId) };
      });
      return { launched: false, reason: 'LAUNCH_OUTCOME_UNKNOWN', intent, attempt, error: summarizeError(error) };
    }

    const { intent, attempt } = this.#storage.transaction(() => {
      this.#applyIntentStatus(prepared.intent, 'DISPATCHED', launch.externalRunId, launch.startedAt);
      return { intent: this.#requireIntent(idempotencyKeyHash), attempt: this.#requireAttempt(prepared.attempt.attemptId) };
    });
    return { launched: true, intent, attempt, launch, budget: prepared.budget };
  }

  // -------------------------------------------------------------------------
  // 復旧・照合
  // -------------------------------------------------------------------------

  /**
   * 再起動時の復旧。`INTENT_RECORDED`（起動途中で停止）と `UNKNOWN_OUTCOME`（応答喪失）の意図を
   * `lookup` で照合する。起動は一切行わない。照合できなければ `UNKNOWN_OUTCOME` に留めて人の判断を待つ。
   */
  async recoverOnRestart(): Promise<RecoveryReport> {
    const pending = [
      ...this.#storage.dispatchIntents.listByStatus('INTENT_RECORDED'),
      ...this.#storage.dispatchIntents.listByStatus('UNKNOWN_OUTCOME'),
    ];
    const reconciliations: IntentReconciliation[] = [];

    for (const intent of pending) {
      let observed: ObservedRunState;
      let label: IntentReconciliation['observed'];
      if (this.#runner === null) {
        observed = { state: 'unknown', found: false };
        label = 'no-runner';
      } else {
        try {
          const found = await this.#runner.lookup(intent.idempotencyKeyHash);
          observed = { state: found.state, found: found.found, externalRunId: found.externalRunId };
          label = found.found ? found.state : 'not-found';
        } catch {
          observed = { state: 'unknown', found: false };
          label = 'lookup-failed';
        }
      }
      const to = this.#storage.transaction(() => {
        const current = this.#requireIntent(intent.idempotencyKeyHash);
        const target = intentStatusFor(observed);
        if (target === current.status) return current.status;
        this.#reconcileTo(current, target, observed.externalRunId ?? undefined);
        return target;
      });
      reconciliations.push({ intentId: intent.intentId, from: intent.status, to, observed: label });
    }

    return { inspected: pending.length, reconciliations, relaunched: 0 };
  }

  /**
   * 外部で観測した実行状態で意図を照合する。終端の意図は再オープンしない（同じ終端への再照合も拒否する）。
   */
  reconcileIntent(idempotencyKey: string, observed: ObservedRunState): DispatchIntentRecord {
    const hash = hashIdempotencyKey(idempotencyKey);
    return this.#storage.transaction(() => {
      const current = this.#requireIntent(hash);
      const target = intentStatusFor(observed);
      if (isTerminalDispatchIntentStatus(current.status)) {
        throw new InvalidStateTransitionError('dispatch_intent', current.status, target);
      }
      if (target === current.status) return current;
      this.#reconcileTo(current, target, observed.externalRunId ?? undefined);
      return this.#requireIntent(hash);
    });
  }

  /** 予約状態を遷移する。終端（`settled` / `released`）からは `not-started` 照合でも再オープンしない。 */
  transitionReservation(attemptId: string, next: ReservationStatus): AttemptRecord {
    return this.#storage.transaction(() => {
      const attempt = this.#requireAttempt(attemptId);
      assertReservationTransition(attempt.reservationStatus, next);
      this.#storage.attempts.update(attemptId, { reservationStatus: next });
      return this.#requireAttempt(attemptId);
    });
  }

  // -------------------------------------------------------------------------
  // 失敗の記録
  // -------------------------------------------------------------------------

  /**
   * 失敗を保守的に分類して attempt を終了させ、未解決の意図を照合済みにし、チェックポイントを残す。
   * 次の attempt を起動してよいかを累積上限で評価して返す（起動はしない）。
   * 入力シグナルの自由文は分類にのみ使い、永続化しない。
   */
  classifyAndRecordFailure(
    taskId: string,
    attemptId: string,
    signal: FailureSignal,
    options: { internalRetryCount?: number; nextRouteId?: string } = {},
  ): FailureRecordResult {
    const classification = classifyFailure(signal);
    return this.#storage.transaction(() => {
      const attempt = this.#requireAttempt(attemptId);
      if (attempt.taskId !== taskId) throw new Error('attempt does not belong to the task');
      const at = this.#timestamp();

      const intent = this.#intentForAttempt(attemptId);
      if (intent !== null && !isTerminalDispatchIntentStatus(intent.status)) {
        this.#reconcileTo(intent, classification.kind === 'cancelled' ? 'CANCELLED' : 'RECONCILED_FAILED', undefined);
      }

      this.#storage.attempts.update(attemptId, {
        status: classification.kind === 'cancelled' ? 'CANCELLED' : 'FAILED',
        failureKind: classification.kind,
        ...(attempt.endedAt === null ? { endedAt: at } : {}),
        ...(options.internalRetryCount === undefined
          ? {}
          : { internalRetryCount: Math.max(0, Math.trunc(options.internalRetryCount)) }),
      });

      const updated = this.#requireAttempt(attemptId);
      const nextRouteId = options.nextRouteId ?? updated.routeId ?? 'unrouted';
      const budget = evaluateRetryBudget(this.#storage.attempts.listByTask(taskId), { routeId: nextRouteId }, this.#policy);
      const retryAllowed = classification.retryable && budget.allowed;
      const nextAction = ControllerCore.#nextActionFor(classification, retryAllowed);

      const checkpoint = this.#insertCheckpoint({
        runId: updated.runId,
        taskId,
        reason: `failure:${classification.kind}`,
        fromMode: null,
        toMode: null,
        summary: `attempt ${updated.ordinal} ${classification.kind}; action=${classification.action}; next=${nextAction}; budget=${budget.reason}`,
      });

      const finalIntent = intent === null ? null : this.#requireIntent(intent.idempotencyKeyHash);
      return { classification, attempt: updated, intent: finalIntent, checkpoint, budget, retryAllowed, nextAction };
    });
  }

  static #nextActionFor(classification: FailureClassification, retryAllowed: boolean): FailureNextAction {
    switch (classification.kind) {
      case 'cancelled':
        return 'stop';
      case 'permission_or_input_required':
        return 'pause_for_user';
      case 'unknown':
        return 'inspect';
      case 'quota_rate_limit':
        return retryAllowed ? 'reroute' : 'replan';
      case 'transient_infra':
      case 'code_test_failure':
        return retryAllowed ? 'retry_same_route' : 'replan';
      case 'design_quality_failure':
        return 'replan';
    }
  }

  // -------------------------------------------------------------------------
  // 承認・チェックポイント
  // -------------------------------------------------------------------------

  requestApproval(input: { runId: string; gate: ApprovalGateId; note?: string | null }): ApprovalRecord {
    const record: ApprovalRecord = {
      approvalId: this.#newId('approval'),
      runId: input.runId,
      gate: input.gate,
      status: 'pending',
      requestedAt: this.#timestamp(),
      decidedAt: null,
      note: input.note ?? null,
    };
    this.#storage.transaction(() => {
      this.#requireRun(input.runId);
      this.#storage.approvals.insert(record);
    });
    return this.#requireApproval(record.approvalId);
  }

  decideApproval(approvalId: string, decision: 'approved' | 'rejected', note: string | null = null): ApprovalRecord {
    return this.#storage.transaction(() => {
      const current = this.#requireApproval(approvalId);
      if (current.status !== 'pending') throw new InvalidStateTransitionError('approval', current.status, decision);
      this.#storage.approvals.decide(approvalId, decision, this.#timestamp(), note);
      return this.#requireApproval(approvalId);
    });
  }

  recordCheckpoint(input: RecordCheckpointInput): CheckpointRecord {
    return this.#storage.transaction(() => {
      this.#requireRun(input.runId);
      return this.#insertCheckpoint(input);
    });
  }

  // -------------------------------------------------------------------------
  // 内部ヘルパー
  // -------------------------------------------------------------------------

  #insertCheckpoint(input: RecordCheckpointInput): CheckpointRecord {
    const record: CheckpointRecord = {
      checkpointId: this.#newId('checkpoint'),
      runId: input.runId,
      taskId: input.taskId ?? null,
      reason: input.reason,
      fromMode: input.fromMode ?? null,
      toMode: input.toMode ?? null,
      summary: input.summary,
      createdAt: this.#timestamp(),
    };
    this.#storage.checkpoints.insert(record);
    const stored = this.#storage.checkpoints.listByRun(input.runId).find((c) => c.checkpointId === record.checkpointId);
    if (stored === undefined) throw new Error('checkpoint was not persisted');
    return stored;
  }

  /**
   * 照合結果へ遷移する。`INTENT_RECORDED` の意図が外部で完了・失敗していた場合は、起動されていた事実を
   * 反映して `DISPATCHED` を経由する（遷移表を飛び越えない）。
   */
  #reconcileTo(intent: DispatchIntentRecord, target: DispatchIntentStatus, externalRunId: string | undefined): void {
    if (intent.status === 'INTENT_RECORDED' && (target === 'RECONCILED_COMPLETED' || target === 'RECONCILED_FAILED')) {
      this.#applyIntentStatus(intent, 'DISPATCHED', externalRunId);
      this.#applyIntentStatus(this.#requireIntent(intent.idempotencyKeyHash), target, undefined);
      return;
    }
    this.#applyIntentStatus(intent, target, externalRunId);
  }

  /** 意図と対応する attempt を一緒に遷移する（トランザクション内で呼ぶ）。 */
  #applyIntentStatus(
    intent: DispatchIntentRecord,
    target: DispatchIntentStatus,
    externalRunId: string | undefined,
    startedAt?: string,
  ): void {
    assertDispatchIntentTransition(intent.status, target);
    const at = this.#timestamp();
    this.#storage.dispatchIntents.updateStatus(intent.intentId, target, at, externalRunId);

    const attempt = this.#storage.attempts.get(intent.attemptId);
    if (attempt === null) return;
    const outcome = attemptOutcomeFor(target);
    const patch: Partial<Omit<AttemptRecord, 'attemptId' | 'runId' | 'taskId'>> = { status: outcome.status };
    if (target === 'DISPATCHED' && attempt.startedAt === null) patch.startedAt = startedAt ?? at;
    if (outcome.finish && attempt.endedAt === null) patch.endedAt = at;
    if (outcome.failureKind !== undefined && attempt.failureKind === null) patch.failureKind = outcome.failureKind;
    this.#storage.attempts.update(attempt.attemptId, patch);
  }

  #unresolvedIntentForTask(taskId: string): DispatchIntentRecord | null {
    for (const status of UNRESOLVED_DISPATCH_INTENT_STATUSES) {
      const found = this.#storage.dispatchIntents.listByStatus(status).find((i) => i.taskId === taskId);
      if (found !== undefined) return found;
    }
    return null;
  }

  #intentForAttempt(attemptId: string): DispatchIntentRecord | null {
    for (const status of UNRESOLVED_DISPATCH_INTENT_STATUSES) {
      const found = this.#storage.dispatchIntents.listByStatus(status).find((i) => i.attemptId === attemptId);
      if (found !== undefined) return found;
    }
    return null;
  }

  #requireRun(runId: string): RunRecord {
    const run = this.#storage.runs.get(runId);
    if (run === null) throw new Error('run not found');
    return run;
  }

  #requireTask(taskId: string): TaskRecord {
    const task = this.#storage.tasks.get(taskId);
    if (task === null) throw new Error('task not found');
    return task;
  }

  #requireAttempt(attemptId: string): AttemptRecord {
    const attempt = this.#storage.attempts.get(attemptId);
    if (attempt === null) throw new Error('attempt not found');
    return attempt;
  }

  #requireIntent(idempotencyKeyHash: string): DispatchIntentRecord {
    const intent = this.#storage.dispatchIntents.getByIdempotencyKeyHash(idempotencyKeyHash);
    if (intent === null) throw new Error('dispatch intent not found');
    return intent;
  }

  #requireApproval(approvalId: string): ApprovalRecord {
    const approval = this.#storage.approvals.get(approvalId);
    if (approval === null) throw new Error('approval not found');
    return approval;
  }
}
