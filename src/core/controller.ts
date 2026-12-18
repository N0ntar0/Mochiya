/**
 * バックエンド中立の Controller コア（AO-007）。
 *
 * - 状態は `Storage` ポートにのみ永続化し、実行は `AgentRunner` ポートにのみ委ねる（SQLite・T3 の具体型を知らない）。
 * - ディスパッチは write-ahead outbox: attempt と意図（`INTENT_RECORDED`）を先に記録・コミットしてから `launch` を呼ぶ。
 *   外側のトランザクション内からの呼び出しは拒否する（外側のロールバックで outbox が消えたまま起動しないため）。
 *   応答喪失・例外は `UNKNOWN_OUTCOME` として残し、意図の削除・タスク排他の解放・生エラーの保存をしない。
 * - 生の冪等キーはこの境界で 1 回だけハッシュ化し、以降（ストレージ・AgentRunner）はハッシュだけを扱う。
 * - 起動前に TaskPacket を実行時検証し、秘密値を含むパケットは意図を書かずに拒否する（I4 / I10）。
 * - 再起動時は未解決の意図を `lookup` で照合するだけで、盲目的な再起動（二重起動）をしない。
 * - 同一タスクの並行起動（RG-HIGH-4b）と累積リトライ上限は、記録と同じトランザクション内で検査する。
 *   ルート切替はカノニカルなルート ID（`RouteKey` から導出）で数える。
 * - 失敗の分類と外部実行の終了確認は分ける。終了が確認されるまで attempt を終了させず、タスク排他を保つ。
 */
import { randomBytes } from 'node:crypto';
import type { AgentLaunchResult, AgentLookupResult, AgentRunner, ObservedModelRef, RouteCheckOutcome, Storage } from './contracts/ports.ts';
import {
  DispatchIntentStatusSchema,
  RouteKeySchema,
  TaskPacketSchema,
  WRITE_UNIT_ROLES,
  normalizeRepoRelPath,
} from './contracts/schemas.ts';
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
import { canonicalRouteId, classifyFailure, evaluateRetryBudget } from './recovery/failure-classifier.ts';
import type { FailureClassification, FailureSignal, RetryBudgetEvaluation } from './recovery/failure-classifier.ts';
import { safeIssuePath } from './config/issue-path.ts';
import { hashIdempotencyKey, redactValue, summarizeError } from './redaction/redact.ts';
import {
  InvalidStateTransitionError,
  UNRESOLVED_DISPATCH_INTENT_STATUSES,
  assertDispatchIntentTransition,
  assertReservationTransition,
  assertRunTransition,
  canTransitionDispatchIntent,
  isDispatchableRunStatus,
  isDispatchableTaskStatus,
  isTerminalAttemptStatus,
  isTerminalDispatchIntentStatus,
  isUnresolvedReservationStatus,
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
  /** 起動先ルート。記録・累積カウントに使うルート ID は常にここから導出する（呼び出し元の任意文字列は受け付けない）。 */
  route: RouteKey;
  /** 実行時に `TaskPacketSchema` で検証し、`taskId` の一致と秘密値の非混入を確かめてから使う。 */
  packet: TaskPacket;
  providerOptions?: Record<string, string | boolean>;
  isolation?: 'worktree' | 'none';
  workspaceRef?: string | null;
  /** この attempt に計上済みの実行基盤側の内部リトライ回数。 */
  internalRetryCount?: number;
}

export type DispatchRejectReason =
  | 'NO_RUNNER'
  | 'RUN_NOT_DISPATCHABLE'
  | 'TASK_NOT_DISPATCHABLE'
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
  /** `failed` を確定するときの失敗種別。省略時は記録済みの暫定分類、それも無ければ `unknown`。 */
  failureKind?: FailureKind;
}

export interface IntentReconciliation {
  intentId: string;
  runId: string;
  taskId: string;
  attemptId: string;
  routeId: string;
  from: DispatchIntentStatus;
  to: DispatchIntentStatus;
  observed: AgentLookupResult['state'] | 'not-found' | 'lookup-failed' | 'no-runner';
  found: boolean;
  observedRoute: RouteKey | null;
  observedModel?: ObservedModelRef | null | undefined;
  routeCheck?: RouteCheckOutcome | undefined;
  observedRuntimeMode?: string | null | undefined;
}

export interface RecoveryReport {
  inspected: number;
  reconciliations: IntentReconciliation[];
  /** 復旧処理は起動を一切行わない（常に 0）。 */
  relaunched: 0;
}

/** `await_termination`: 外部実行の終了が未確認のため、照合（`reconcileIntent` / `recoverOnRestart`）を待つ。 */
export type FailureNextAction =
  | 'retry_same_route'
  | 'reroute'
  | 'replan'
  | 'pause_for_user'
  | 'stop'
  | 'inspect'
  | 'await_termination';

export interface RecordFailureOptions {
  /** この attempt の実行基盤側の内部リトライ回数。記録済みの値より小さければ無視する（単調非減少）。 */
  internalRetryCount?: number;
  /** 次に使う予定のルート。省略時は直近の attempt と同じルートで続行するとみなして予算を評価する。 */
  nextRoute?: RouteKey;
  /**
   * 外部実行の終了を呼び出し元が確認済みか。true かつ意図が `DISPATCHED`（または意図なし）のときだけ attempt を終了させる。
   * それ以外は分類だけを暫定記録し、タスク排他を保持したまま照合を待つ。
   */
  externalTerminationConfirmed?: boolean;
}

export interface FailureRecordResult {
  classification: FailureClassification;
  /** attempt を終了（`endedAt` + 終端の意図）させたか。false なら排他を保持したまま照合待ち。 */
  finalized: boolean;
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

interface IntentTransitionOptions {
  externalRunId?: string | undefined;
  startedAt?: string;
  failureKind?: FailureKind | undefined;
  /** `lookup` 等で外部実行の起動が確認済みのとき true（`startedAt` を補完して未起動扱いを防ぐ）。 */
  launchedConfirmed?: boolean;
}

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
function attemptOutcomeFor(status: DispatchIntentStatus): { status: AttemptStatus; finish: boolean } {
  switch (status) {
    case 'RECONCILED_COMPLETED':
      return { status: 'SUCCEEDED', finish: true };
    case 'RECONCILED_FAILED':
      return { status: 'FAILED', finish: true };
    case 'CANCELLED':
      return { status: 'CANCELLED', finish: true };
    case 'DISPATCHED':
      return { status: 'RUNNING', finish: false };
    case 'INTENT_RECORDED':
      return { status: 'PLANNED', finish: false };
    case 'UNKNOWN_OUTCOME':
      return { status: 'UNKNOWN_OUTCOME', finish: false };
  }
}

/**
 * 確定済みの失敗種別から、`classifyFailure` で同じ種別に分類される正準シグナル（AO-020）。分類表を複製せず `classifyFailure` を
 * 唯一の正本にするための対応表で、`evaluateFinalizedFailure` が保存済みの `failureKind` から分類を復元するときだけ使う。
 */
const CANONICAL_SIGNAL_FOR_KIND: Readonly<Record<FailureKind, FailureSignal>> = {
  cancelled: { status: 'cancelled' },
  permission_or_input_required: { errorCode: 'permission_denied' },
  quota_rate_limit: { errorCode: 'rate_limit_exceeded' },
  transient_infra: { errorCode: 'timeout' },
  code_test_failure: { errorCode: 'test_failed' },
  design_quality_failure: { errorCode: 'quality_gate_rejected' },
  unknown: { status: 'failed' },
};

function defaultIdFactory(prefix: string): string {
  return `${prefix}_${randomBytes(12).toString('hex')}`;
}

/** ディスパッチ前の TaskPacket 検証に失敗した。メッセージにはパケットの値を含めない。 */
export class InvalidTaskPacketError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidTaskPacketError';
  }
}

/** 妥当な Git コミットハッシュ（SHA-1 7–40 桁または SHA-256 64 桁の小文字 16 進）。`baseCommit` の誤拒否を避ける（M-1）。 */
const GIT_COMMIT_SHA = /^(?:[0-9a-f]{7,40}|[0-9a-f]{64})$/;

/**
 * 呼び出し元が型を迂回して渡したパケットも実行時に検証する（I4 / I8 / I10）。
 * - `TaskPacketSchema`（`permissions` の delegate / deploy / push は false 固定、書込みロールの `allowedPaths` 非空、
 *   読取専用修飾子/ロールの書込み禁止、スコープパスのリポジトリ内相対パス制約）
 * - `packet.taskId` とディスパッチ対象タスクの一致
 * - 伏せ字化で値が変わる（= 秘密値を含む）パケットの拒否（正当な Git SHA の `baseCommit` のみ `LONG_HEX` 誤検知を除外）
 */
function validateDispatchPacket(packet: unknown, taskId: string): TaskPacket {
  const parsed = TaskPacketSchema.safeParse(packet);
  if (!parsed.success) {
    const where = parsed.error.issues.map((i) => `${safeIssuePath(i.path, TaskPacketSchema)}:${i.code}`).join(', ');
    throw new InvalidTaskPacketError(`invalid task packet (${where})`);
  }
  if (parsed.data.taskId !== taskId) throw new InvalidTaskPacketError('task packet taskId does not match the dispatched task');
  const candidateForRedaction =
    parsed.data.baseCommit !== null && GIT_COMMIT_SHA.test(parsed.data.baseCommit)
      ? { ...parsed.data, baseCommit: null }
      : parsed.data;
  if (JSON.stringify(redactValue(candidateForRedaction)) !== JSON.stringify(candidateForRedaction)) {
    throw new InvalidTaskPacketError('task packet contains secret-like values; refusing to dispatch');
  }
  // HIGH-5: 検証済みの正規化済み POSIX パスを Runner へ引き渡し、OS 間のパス解釈差を防ぐ
  return {
    ...parsed.data,
    allowedPaths: parsed.data.allowedPaths.map((p) => normalizeRepoRelPath(p) ?? p),
    readOnlyPaths: parsed.data.readOnlyPaths.map((p) => normalizeRepoRelPath(p) ?? p),
    excludedPaths: parsed.data.excludedPaths.map((p) => normalizeRepoRelPath(p) ?? p),
  };
}

/** 読取専用の Run 修飾子（`plan` / `review`）に対し、書込可能な TaskPacket の起動を拒否する（AO-004 I8 / HIGH-5）。 */
function assertPacketCompatibleWithRun(run: RunRecord, packet: TaskPacket): void {
  if (run.modifier !== 'plan' && run.modifier !== 'review') return;
  if (packet.allowedPaths.length > 0) {
    throw new InvalidTaskPacketError(`I8: run modifier ${run.modifier} forbids non-empty allowedPaths`);
  }
  if (packet.meta === undefined || WRITE_UNIT_ROLES.includes(packet.meta.role)) {
    throw new InvalidTaskPacketError(`I8: run modifier ${run.modifier} requires an explicit read-only packet role`);
  }
  if (run.modifier === 'review' && packet.meta.role !== 'review') {
    throw new InvalidTaskPacketError('I8: run modifier review requires packet role review');
  }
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

  /** Run を遷移する。`REPLAN` への遷移では同じトランザクションで `replanCount` を増やし、チェックポイントを残す。 */
  transitionRun(runId: string, nextStatus: RunStatus): RunRecord {
    return this.#storage.transaction(() => {
      const current = this.#requireRun(runId);
      assertRunTransition(current.status, nextStatus);
      const at = this.#timestamp();
      this.#storage.runs.updateStatus(runId, nextStatus, at);
      if (nextStatus === 'REPLAN') {
        const replanCount = this.#storage.runs.incrementReplanCount(runId, at);
        this.#insertCheckpoint({
          runId,
          taskId: null,
          reason: 'replan',
          fromMode: current.mode,
          toMode: null,
          summary: `replan #${replanCount} from ${current.status}`,
        });
      }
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
    // outbox の意図は launch 前にコミットされていなければならない。外側のトランザクションが後で
    // ロールバックすると、意図が消えたまま外部で起動済みになるため、ここで拒否する（H3）。
    if (this.#storage.isInTransaction()) {
      throw new Error('dispatchTaskAttempt cannot run inside an outer transaction: outbox intent must commit before external launch');
    }
    const runner = this.#runner;
    const packet = validateDispatchPacket(input.packet, input.taskId);
    const route = RouteKeySchema.parse(input.route);
    // 生の冪等キーはここで 1 回だけハッシュ化する（`idk_` 形式を装った生キーもハッシュされる: H2）
    const idempotencyKeyHash = hashIdempotencyKey(input.idempotencyKey);
    const routeId = canonicalRouteId(route);
    const internalRetryCount = Math.max(0, Math.trunc(input.internalRetryCount ?? 0));

    const prepared = this.#storage.transaction(():
      | { ok: false; result: DispatchResult }
      | { ok: true; intent: DispatchIntentRecord; attempt: AttemptRecord; budget: RetryBudgetEvaluation } => {
      // 1. 冪等キー: 既存の意図があれば再起動しない
      const existing = this.#storage.dispatchIntents.getByIdempotencyKeyHash(idempotencyKeyHash);
      if (existing !== null) return { ok: false, result: { launched: false, reason: 'IDEMPOTENCY_KEY_EXISTS', intent: existing } };

      if (runner === null) return { ok: false, result: { launched: false, reason: 'NO_RUNNER', intent: null } };

      const run = this.#requireRun(input.runId);
      assertPacketCompatibleWithRun(run, packet);
      if (!isDispatchableRunStatus(run.status)) {
        return { ok: false, result: { launched: false, reason: 'RUN_NOT_DISPATCHABLE', intent: null } };
      }
      const task = this.#requireTask(input.taskId);
      if (task.runId !== input.runId) throw new Error('task does not belong to the run');
      if (!isDispatchableTaskStatus(task.status)) {
        return { ok: false, result: { launched: false, reason: 'TASK_NOT_DISPATCHABLE', intent: null } };
      }

      // 2. 同一タスクの排他（RG-HIGH-4b / AO-005 §7.1 / HIGH-2）:
      // 冪等キーが違っても、未終了の attempt・未解決の意図・未精算予約（held/claimed/active）が残っていれば拒否
      const attempts = this.#storage.attempts.listByTask(input.taskId);
      const unresolved = this.#unresolvedIntentForTask(input.taskId);
      if (
        unresolved !== null ||
        attempts.some((a) => a.endedAt === null || isUnresolvedReservationStatus(a.reservationStatus))
      ) {
        return { ok: false, result: { launched: false, reason: 'TASK_HAS_UNRESOLVED_ATTEMPT', intent: unresolved } };
      }

      // 3. 永続化された累積の上限（AO-004 §5: 再計画回数も maxAttemptsPerTask 累積へ加算: M-2）
      const budget = evaluateRetryBudget(
        attempts,
        { route, internalRetryCount, replanCount: run.replanCount },
        this.#policy,
      );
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
        internalRetryCount,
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
        route,
        providerOptions: input.providerOptions ?? {},
        packet,
        isolation: input.isolation ?? 'none',
        workspaceRef: input.workspaceRef ?? null,
      });
    } catch (error) {
      // 応答喪失: 起動されたかは不明。意図を残し、排他も解放しない。生のエラーは保存しない。
      const { intent, attempt } = this.#storage.transaction(() => {
        this.#applyIntentStatus(prepared.intent, 'UNKNOWN_OUTCOME', {});
        return { intent: this.#requireIntent(idempotencyKeyHash), attempt: this.#requireAttempt(prepared.attempt.attemptId) };
      });
      return { launched: false, reason: 'LAUNCH_OUTCOME_UNKNOWN', intent, attempt, error: summarizeError(error) };
    }

    const { intent, attempt } = this.#storage.transaction(() => {
      this.#applyIntentStatus(prepared.intent, 'DISPATCHED', { externalRunId: launch.externalRunId, startedAt: launch.startedAt });
      return { intent: this.#requireIntent(idempotencyKeyHash), attempt: this.#requireAttempt(prepared.attempt.attemptId) };
    });
    return { launched: true, intent, attempt, launch, budget: prepared.budget };
  }

  // -------------------------------------------------------------------------
  // 復旧・照合
  // -------------------------------------------------------------------------

  /**
   * 再起動時の復旧。未解決の意図（`INTENT_RECORDED`: 起動途中で停止 / `DISPATCHED`: 実行中にクラッシュ /
   * `UNKNOWN_OUTCOME`: 応答喪失）をすべて `lookup` で照合する。起動は一切行わない。
   * 外部で終了していれば終端へ遷移して attempt を終了させ（タスク排他を解放）、実行中なら `DISPATCHED` のまま、
   * 照合できなければ `UNKNOWN_OUTCOME` に留めて人の判断を待つ。
   */
  async recoverOnRestart(): Promise<RecoveryReport> {
    const pending = UNRESOLVED_DISPATCH_INTENT_STATUSES.flatMap((status) => this.#storage.dispatchIntents.listByStatus(status));
    const reconciliations: IntentReconciliation[] = [];

    for (const intent of pending) {
      let observed: ObservedRunState;
      let label: IntentReconciliation['observed'];
      let observedRoute: RouteKey | null = null;
      let observedModel: ObservedModelRef | null | undefined;
      let routeCheck: RouteCheckOutcome | undefined;
      let observedRuntimeMode: string | null | undefined;
      if (this.#runner === null) {
        observed = { state: 'unknown', found: false };
        label = 'no-runner';
      } else {
        try {
          const found = await this.#runner.lookup(intent.idempotencyKeyHash);
          observed = { state: found.state, found: found.found, externalRunId: found.externalRunId };
          label = found.found ? found.state : 'not-found';
          observedRoute = found.observedRoute;
          observedModel = found.observedModel;
          routeCheck = found.routeCheck;
          observedRuntimeMode = found.observedRuntimeMode;
        } catch {
          observed = { state: 'unknown', found: false };
          label = 'lookup-failed';
        }
      }
      const { from, to } = this.#storage.transaction(() => {
        const current = this.#requireIntent(intent.idempotencyKeyHash);
        // lookup の待機中に別経路で既に終端へ確定していれば、古い観測で上書き・中断せず次へ進む（M-4）
        if (isTerminalDispatchIntentStatus(current.status)) {
          return { from: current.status, to: current.status };
        }
        const target = intentStatusFor(observed);
        if (target === current.status) return { from: current.status, to: current.status };
        const canReconcileViaDispatched =
          current.status === 'INTENT_RECORDED' && (target === 'RECONCILED_COMPLETED' || target === 'RECONCILED_FAILED');
        if (!canTransitionDispatchIntent(current.status, target) && !canReconcileViaDispatched) {
          return { from: current.status, to: current.status };
        }
        this.#reconcileTo(current, target, {
          externalRunId: observed.externalRunId ?? undefined,
          launchedConfirmed: observed.found === true,
        });
        return { from: current.status, to: target };
      });
      reconciliations.push({
        intentId: intent.intentId,
        runId: intent.runId,
        taskId: intent.taskId,
        attemptId: intent.attemptId,
        routeId: intent.routeId,
        from,
        to,
        observed: label,
        found: observed.found === true,
        observedRoute,
        ...(observedModel === undefined ? {} : { observedModel }),
        ...(routeCheck === undefined ? {} : { routeCheck }),
        ...(observedRuntimeMode === undefined ? {} : { observedRuntimeMode }),
      });
    }

    return { inspected: pending.length, reconciliations, relaunched: 0 };
  }

  /**
   * 外部で観測した実行状態で意図を照合する。終端の意図は再オープンしない（同じ終端への再照合も拒否する）。
   * `failed` の確定時は attempt に必ず失敗種別を記録する（`maxSameFailureRetries` の累積に含めるため）。
   * `idempotencyKey` は呼び出し元の生キーで、ここで 1 回だけハッシュ化する。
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
      this.#reconcileTo(current, target, {
        externalRunId: observed.externalRunId ?? undefined,
        ...(observed.failureKind === undefined ? {} : { failureKind: observed.failureKind }),
      });
      return this.#requireIntent(hash);
    });
  }

  /** 予約状態を遷移する。終端（`settled` / `released`）からの再オープンおよび終了済み attempt への新規予約付与を拒否する。 */
  transitionReservation(attemptId: string, next: ReservationStatus): AttemptRecord {
    return this.#storage.transaction(() => {
      const attempt = this.#requireAttempt(attemptId);
      if (attempt.reservationStatus === null && (attempt.endedAt !== null || isTerminalAttemptStatus(attempt.status))) {
        throw new InvalidStateTransitionError('reservation', null, next);
      }
      assertReservationTransition(attempt.reservationStatus, next);
      this.#storage.attempts.update(attemptId, { reservationStatus: next });
      return this.#requireAttempt(attemptId);
    });
  }

  // -------------------------------------------------------------------------
  // 失敗の記録
  // -------------------------------------------------------------------------

  /**
   * 失敗を保守的に分類して記録し、チェックポイントを残す。次の attempt を起動してよいかを累積上限で評価して返す
   * （起動はしない）。入力シグナルの自由文は分類にのみ使い、永続化しない。
   *
   * 分類と外部実行の終了は分けて扱う（H4）。attempt を終了（`endedAt` + 終端の意図）させるのは、
   * 呼び出し元が `externalTerminationConfirmed: true` を渡し、かつ意図が `DISPATCHED`（または意図なし）のときだけ。
   * `INTENT_RECORDED` / `UNKNOWN_OUTCOME` の意図や、終了未確認の失敗（入力待ち・タイムアウト・不明など）は
   * 分類を暫定記録するだけで、タスク排他を保持したまま `reconcileIntent` / `recoverOnRestart` の照合を待つ。
   *
   * 終了済み・終端の attempt（成功・取消を含む）への再記録は `InvalidStateTransitionError` で拒否する。
   */
  classifyAndRecordFailure(
    taskId: string,
    attemptId: string,
    signal: FailureSignal,
    options: RecordFailureOptions = {},
  ): FailureRecordResult {
    const classification = classifyFailure(signal);
    const terminalAttemptStatus: AttemptStatus = classification.kind === 'cancelled' ? 'CANCELLED' : 'FAILED';
    return this.#storage.transaction(() => {
      const attempt = this.#requireAttempt(attemptId);
      if (attempt.taskId !== taskId) throw new Error('attempt does not belong to the task');

      const intent = this.#anyIntentForAttempt(attemptId);
      if (attempt.endedAt !== null || isTerminalAttemptStatus(attempt.status)) {
        throw new InvalidStateTransitionError('attempt', attempt.status, terminalAttemptStatus);
      }
      if (intent !== null && isTerminalDispatchIntentStatus(intent.status)) {
        throw new InvalidStateTransitionError('dispatch_intent', intent.status, terminalAttemptStatus);
      }

      // 分類（暫定）と内部リトライ回数を先に記録する。内部リトライ回数は単調非減少。
      const internalRetryCount =
        options.internalRetryCount === undefined
          ? undefined
          : Math.max(attempt.internalRetryCount ?? 0, Math.max(0, Math.trunc(options.internalRetryCount)));
      this.#storage.attempts.update(attemptId, {
        failureKind: classification.kind,
        ...(internalRetryCount === undefined ? {} : { internalRetryCount }),
      });

      const finalized =
        options.externalTerminationConfirmed === true && (intent === null || intent.status === 'DISPATCHED');
      if (finalized) {
        if (intent !== null) {
          this.#reconcileTo(intent, classification.kind === 'cancelled' ? 'CANCELLED' : 'RECONCILED_FAILED', {
            failureKind: classification.kind,
          });
        } else {
          this.#storage.attempts.update(attemptId, { status: terminalAttemptStatus, endedAt: this.#timestamp() });
        }
      }

      const updated = this.#requireAttempt(attemptId);
      const { budget, retryAllowed, nextAction } = this.#decideFailure(updated, classification, finalized, options.nextRoute);

      const checkpoint = this.#insertCheckpoint({
        runId: updated.runId,
        taskId,
        reason: `failure:${classification.kind}`,
        fromMode: null,
        toMode: null,
        summary: `attempt ${updated.ordinal} ${classification.kind}; finalized=${finalized}; action=${classification.action}; next=${nextAction}; budget=${budget.reason}`,
      });

      const finalIntent = intent === null ? null : this.#requireIntent(intent.idempotencyKeyHash);
      return { classification, finalized, attempt: updated, intent: finalIntent, checkpoint, budget, retryAllowed, nextAction };
    });
  }

  /**
   * 照合などで既に失敗が確定した attempt（`FAILED` + 意図 `RECONCILED_FAILED`）を、通常の失敗報告と同じ規則（保守的な分類・累積リトライ上限・
   * 次の行動）で評価する（AO-020）。`classifyAndRecordFailure` と違い、終了済みの attempt へ二度目の終端記録（`endedAt` / 意図 / attempt 状態）を
   * 書かない。分類は呼び出し元のシグナルではなく、確定時に記録された `failureKind`（無ければ `unknown`）を使うので、後から分類を緩めて
   * 上限を迂回することはできない。内部リトライ回数は単調非減少で記録する（冪等・上限を緩めない）。
   *
   * 冪等: 同じ attempt・同じ種別のチェックポイントが既にあれば（通常の失敗報告が残したものを含む）、新しく作らず再利用する。
   * 呼び出し元（サービス）が、最新の attempt であること・Run が未処理であることを確認したうえで Run の遷移を行う。
   *
   * 終了していない attempt・失敗以外で終了した attempt・`RECONCILED_FAILED` 以外の意図は `InvalidStateTransitionError` で拒否する。
   */
  evaluateFinalizedFailure(
    taskId: string,
    attemptId: string,
    options: Pick<RecordFailureOptions, 'internalRetryCount' | 'nextRoute'> = {},
  ): FailureRecordResult {
    return this.#storage.transaction(() => {
      const attempt = this.#requireAttempt(attemptId);
      if (attempt.taskId !== taskId) throw new Error('attempt does not belong to the task');
      const intent = this.#anyIntentForAttempt(attemptId);
      if (attempt.status !== 'FAILED' || attempt.endedAt === null) {
        throw new InvalidStateTransitionError('attempt', attempt.status, 'FAILED');
      }
      if (intent !== null && intent.status !== 'RECONCILED_FAILED') {
        throw new InvalidStateTransitionError('dispatch_intent', intent.status, 'RECONCILED_FAILED');
      }

      const kind: FailureKind = attempt.failureKind ?? 'unknown';
      const classification: FailureClassification = {
        ...classifyFailure(CANONICAL_SIGNAL_FOR_KIND[kind]),
        evidence: ['finalized-attempt:stored-kind'],
      };
      if (options.internalRetryCount !== undefined) {
        const internalRetryCount = Math.max(attempt.internalRetryCount ?? 0, Math.max(0, Math.trunc(options.internalRetryCount)));
        if (internalRetryCount !== (attempt.internalRetryCount ?? 0)) this.#storage.attempts.update(attemptId, { internalRetryCount });
      }

      const updated = this.#requireAttempt(attemptId);
      const { budget, retryAllowed, nextAction } = this.#decideFailure(updated, classification, true, options.nextRoute);
      const prefix = `attempt ${updated.ordinal} `;
      const existing = this.#storage.checkpoints
        .listByRun(updated.runId)
        .find((c) => c.taskId === taskId && c.reason === `failure:${classification.kind}` && c.summary.startsWith(prefix) && c.summary.includes('finalized=true'));
      const checkpoint =
        existing ??
        this.#insertCheckpoint({
          runId: updated.runId,
          taskId,
          reason: `failure:${classification.kind}`,
          fromMode: null,
          toMode: null,
          summary: `attempt ${updated.ordinal} ${classification.kind}; finalized=true; action=${classification.action}; next=${nextAction}; budget=${budget.reason}`,
        });
      return { classification, finalized: true, attempt: updated, intent, checkpoint, budget, retryAllowed, nextAction };
    });
  }

  /** 失敗の評価（累積リトライ予算・次の行動）。`classifyAndRecordFailure` と `evaluateFinalizedFailure` で同じ規則を使う。 */
  #decideFailure(
    attempt: AttemptRecord,
    classification: FailureClassification,
    finalized: boolean,
    nextRoute: RouteKey | undefined,
  ): { budget: RetryBudgetEvaluation; retryAllowed: boolean; nextAction: FailureNextAction } {
    const run = this.#requireRun(attempt.runId);
    const budget = evaluateRetryBudget(
      this.#storage.attempts.listByTask(attempt.taskId),
      { route: nextRoute ?? null, replanCount: run.replanCount },
      this.#policy,
    );
    const retryAllowed = finalized && classification.retryable && budget.allowed;
    const nextAction: FailureNextAction = finalized
      ? ControllerCore.#nextActionFor(classification, retryAllowed)
      : classification.kind === 'permission_or_input_required'
        ? 'pause_for_user'
        : 'await_termination';
    return { budget, retryAllowed, nextAction };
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
  #reconcileTo(intent: DispatchIntentRecord, target: DispatchIntentStatus, options: IntentTransitionOptions): void {
    if (intent.status === 'INTENT_RECORDED' && (target === 'RECONCILED_COMPLETED' || target === 'RECONCILED_FAILED')) {
      this.#applyIntentStatus(intent, 'DISPATCHED', { externalRunId: options.externalRunId });
      this.#applyIntentStatus(this.#requireIntent(intent.idempotencyKeyHash), target, { failureKind: options.failureKind });
      return;
    }
    this.#applyIntentStatus(intent, target, options);
  }

  /**
   * 意図と対応する attempt を一緒に遷移する（トランザクション内で呼ぶ）。
   * 失敗の確定（`RECONCILED_FAILED`）では attempt の `failureKind` を必ず埋める（明示 > 暫定分類 > `unknown`）。
   * 成功の確定では暫定の失敗分類を消す（成功した attempt を同種失敗の累積に数えない）。
   */
  #applyIntentStatus(intent: DispatchIntentRecord, target: DispatchIntentStatus, options: IntentTransitionOptions): void {
    assertDispatchIntentTransition(intent.status, target);
    const at = this.#timestamp();
    this.#storage.dispatchIntents.updateStatus(intent.intentId, target, at, options.externalRunId);

    const attempt = this.#storage.attempts.get(intent.attemptId);
    if (attempt === null) return;
    const outcome = attemptOutcomeFor(target);
    const patch: Partial<Omit<AttemptRecord, 'attemptId' | 'runId' | 'taskId'>> = { status: outcome.status };
    if ((target === 'DISPATCHED' || options.launchedConfirmed === true) && attempt.startedAt === null) {
      patch.startedAt = options.startedAt ?? at;
    }
    if (target === 'RECONCILED_FAILED') patch.failureKind = options.failureKind ?? attempt.failureKind ?? 'unknown';
    if (target === 'CANCELLED') patch.failureKind = 'cancelled';
    if (target === 'RECONCILED_COMPLETED') patch.failureKind = null;
    if (outcome.finish && attempt.endedAt === null) patch.endedAt = at;
    this.#storage.attempts.update(attempt.attemptId, patch);
  }

  #unresolvedIntentForTask(taskId: string): DispatchIntentRecord | null {
    for (const status of UNRESOLVED_DISPATCH_INTENT_STATUSES) {
      const found = this.#storage.dispatchIntents.listByStatus(status).find((i) => i.taskId === taskId);
      if (found !== undefined) return found;
    }
    return null;
  }

  /** attempt に対応する意図（状態を問わない）。 */
  #anyIntentForAttempt(attemptId: string): DispatchIntentRecord | null {
    for (const status of DispatchIntentStatusSchema.options) {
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
