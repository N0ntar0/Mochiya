/**
 * Mochiya Orchestrator Service（AO-009 / REQUIREMENTS §11 の最小 10 ツール契約）。
 *
 * - 依存はコア（`ControllerCore` / `QuotaReservationManager` / `QuotaRefreshCoordinator` / `routeTask` /
 *   `planExecutionMode`）とポート（`QuotaStorage` / `AgentRunner` / `QuotaSource`）と注入カタログだけ。
 *   T3 固有の型・アダプターには依存しない（ライブカタログ・起動・使用枠取得はすべて注入）。
 * - `dispatch_task` が予約・起動クレーム・`dispatch_intents` 記録を一体で強制する唯一の起動入口:
 *   `plan_task` で `selected` になった計画（`planId`）以外は起動しない。TaskPacket 検証 → 原子予約 →
 *   起動クレーム（同一トランザクション内で attempt + `INTENT_RECORDED`）→ コミット後に外部起動、の順を崩さない。
 *   応答喪失は `UNKNOWN_OUTCOME` / `unknown_outcome` として予約・スロット・タスク排他を保持し、照合まで再起動しない。
 * - 起動後に希望ルートと実際の実行ルートを照合し、不一致なら `DecisionRecord` / チェックポイントへ記録して
 *   当該 Run を `PAUSED`（`route-mismatch-halted`）にし、以降の委譲を即時拒否する（Issue #9）。
 * - すべての返却値は `redactValue` を通す。生の冪等キー・生 stderr・自由文の失敗メッセージは永続化も返却もしない。
 * - Mochiya MCP を経由しない T3 の直接呼出しはプログラム強制の範囲外（`ENFORCEMENT_NOTICE`）。
 */
import { createHash, randomBytes } from 'node:crypto';
import { z } from 'zod';
import { RUNTIME_MODES, isPreLaunchRejection, runtimeModeViolation } from '../core/contracts/ports.ts';
import { isoDatetimeWithOffset } from '../core/contracts/iso-datetime.ts';
import type { AgentLaunchResult, AgentRunner, AnalyticsRepository, ObservedModelRef, QuotaSource, QuotaStorage, RouteCheckOutcome } from '../core/contracts/ports.ts';
import {
  DecisionRecordSchema,
  DispatchIntentStatusSchema,
  ExecutionEnvironmentSchema,
  ExecutionPlanCandidateSchema,
  InvocationKindSchema,
  ReasoningEffortSchema,
  TaskKindSchema,
  ReservationStatusSchema,
  ReviewFindingSchema,
  RouteKeySchema,
  SkillModifierSchema,
  TaskAnalysisSchema,
  TaskPacketSchema,
  WRITE_UNIT_ROLES,
  isPathWithin,
  isPathWithinInsensitive,
  normalizeRepoRelPath,
  REASONING_EFFORT_ORDER,
} from '../core/contracts/schemas.ts';
import type {
  ApprovalGateId,
  AttemptRecord,
  AttemptStatus,
  BillingEvidence,
  ConsumptionEstimate,
  DecisionRecord,
  DispatchIntentRecord,
  DispatchIntentStatus,
  ExecutionMode,
  ExecutionPlanCandidate,
  ExecutionRecord,
  FailureKind,
  Level5,
  ModelsConfig,
  PolicyConfig,
  PoolSnapshot,
  QuotaReservationRecord,
  ReasoningEffort,
  RiskLevel,
  RouteKey,
  RunRecord,
  RunStatus,
  SkillModifier,
  TaskKind,
  TaskPacket,
  TaskRecord,
  UnattributedDriftRecord,
  UsagePoolBinding,
} from '../core/contracts/schemas.ts';
import {
  allowListedId,
  buildExecutionRecord,
  changedSections,
  deriveObservation,
  fingerprintPolicy,
  isConclusiveGate,
  mergeVerificationPatch,
  observationWindowKey,
  stratifyRecords,
} from '../core/analytics/index.ts';
import type { RecordEvidence } from '../core/analytics/index.ts';
import { ControllerCore } from '../core/controller.ts';
import type { FailureNextAction, FailureRecordResult, IntentReconciliation } from '../core/controller.ts';
import { planExecutionMode } from '../core/mode-planner/planner.ts';
import type { ModePlanResult } from '../core/mode-planner/planner.ts';
import { QuotaRefreshCoordinator, displayRouteId, scopeKeyOf, pressureBand, quotaSourceKey, windowCapacityReason, windowKeyOf, windowKeyString } from '../core/quota/cache.ts';
import type { RouteQuotaAssessment } from '../core/quota/cache.ts';
import { QuotaReservationManager, poolRegistrationsFromConfig } from '../core/quota/reservation.ts';
import { canonicalRouteId, classifyFailure, evaluateRetryBudget } from '../core/recovery/failure-classifier.ts';
import { safeIssuePath } from '../core/config/issue-path.ts';
import { sanitizeObservedRoute, sanitizeObservedValue } from '../core/redaction/observed.ts';
import { hashIdempotencyKey, redactText, redactValue, summarizeError } from '../core/redaction/redact.ts';
import { costMultiplier, scaleConsumptionEstimate } from '../core/router/cost.ts';
import { routeTask } from '../core/router/router.ts';
import type { RouterRoute, RouterTask } from '../core/router/router.ts';
import { IntentNotLaunchableError, hasLaunchStageSupport } from '../storage/launch-stage.ts';
import type { LaunchStageStorage } from '../storage/launch-stage.ts';
import { WriterLeaseLostError, WriterLeaseNotHeldError } from '../storage/writer-lease.ts';
import {
  UNRESOLVED_DISPATCH_INTENT_STATUSES,
  assertDispatchIntentTransition,
  assertRunTransition,
  canTransitionRun,
  isDispatchableRunStatus,
  isDispatchableTaskStatus,
  isTerminalAttemptStatus,
  isTerminalDispatchIntentStatus,
  isTerminalRunStatus,
  isTerminalTaskStatus,
  isUnresolvedReservationStatus,
} from '../core/state-machine/state-machine.ts';
import { decideReview, maxReviewRounds } from '../core/review/convergence.ts';

// ---------------------------------------------------------------------------
// 公開定数
// ---------------------------------------------------------------------------

/** すべてのツール結果に含める強制範囲の明示（REQUIREMENTS §11）。 */
export const ENFORCEMENT_NOTICE =
  'Mochiya は Mochiya MCP の dispatch_task 経由の起動に対してのみ予約・起動クレーム・dispatch intent 記録をプログラムで強制します。' +
  'Mochiya MCP を経由せずに T3 Code 等を直接呼び出した場合はプログラム強制の範囲外（助言のみ）です。' +
  ' / Only launches made through the Mochiya MCP dispatch_task tool are enforced; direct T3 calls outside Mochiya MCP are outside programmatic enforcement.';

export const MOCHIYA_TOOL_NAMES = [
  'get_capabilities',
  'get_quota_status',
  'plan_task',
  'dispatch_task',
  'get_run_status',
  'report_result',
  'replan_task',
  'cancel_run',
  'get_model_statistics',
  'assess_review',
] as const;
export type MochiyaToolName = (typeof MOCHIYA_TOOL_NAMES)[number];

/** 実行先不一致で Run を停止したことを示すチェックポイント理由（永続化され、再起動後も追加委譲を拒否する）。 */
export const ROUTE_MISMATCH_HALT_REASON = 'route-mismatch-halted';
/** 起動時の要求ルート・権限モード・要求フィンガープリントを永続化するチェックポイント理由（再起動後の照合に使う）。 */
const DISPATCH_EXPECTATION_REASON = 'dispatch-expectation';

/** 推論強度の固定語彙（外部観測値を平文で通してよい識別子）。 */
const EFFORT_LEVELS: ReadonlySet<string> = new Set(ReasoningEffortSchema.options);
/** 権限モードの固定語彙。 */
const RUNTIME_MODE_NAMES: ReadonlySet<string> = new Set(RUNTIME_MODES);

/** モデル統計で「母数不足（低信頼）」とみなす既定のサンプル数。 */
const DEFAULT_MIN_STATISTICS_SAMPLE = 5;

/** 観測消費が未反映の記録を走査する 1 バッチの件数と、1 回の `collectObservedConsumption` で走査するバッチ数の上限（R1-6）。 */
const OBSERVATION_SCAN_BATCH = 200;
const OBSERVATION_SCAN_MAX_BATCHES = 50;

// ---------------------------------------------------------------------------
// 注入ポート
// ---------------------------------------------------------------------------

/** ライブカタログのスナップショット（T3 アダプター等が実装する。ここでは型だけを定義する）。 */
export interface RouteCatalogSnapshot {
  catalogVersion: string;
  routes: RouterRoute[];
  /** 起動経路で確認済みの runtimeMode 一覧（ルートごとの値は `RouterRoute.runtimeModes`）。 */
  runtimeModes?: string[];
}

export interface RouteCatalogProvider {
  getCatalog(): Promise<RouteCatalogSnapshot> | RouteCatalogSnapshot;
}

/** `ObservingQuotaSource.observe()` の結果。 */
export interface QuotaObservation {
  /**
   * 観測の世代。ソースが実際に新しい観測を得る（外部プロセスを実行する）たびに単調増加する。キャッシュを返すだけでは
   * 増えない。サービスは同じ世代を二重に取り込まない。
   */
  generation: number;
  snapshots: PoolSnapshot[];
}

/**
 * 観測のキャッシュ・最小再取得間隔・失敗バックオフを**自前で一元管理する** `QuotaSource`（ライブ構成）。
 * このソースについてはサービス側の `QuotaRefreshCoordinator` の時計を使わない（二つの時計が食い違い、古いキャッシュを
 * 「今取得した」と記録するのを防ぐ: AO-016 R2-1）。サービスは `observe()` の結果を世代で取り込み、
 * 起動直前の鮮度は**実際の `observedAt`** から判定する。
 */
export interface ObservingQuotaSource extends QuotaSource {
  readonly selfThrottled: true;
  /** 最新の観測を返す（最小間隔内ならキャッシュ）。取得できなければ例外。 */
  observe(): Promise<QuotaObservation>;
  /**
   * 起動（`attemptId`）の予約を評価した観測の世代を、このソースに記録する（AO-016 R3-1）。サービスが起動直前の再評価を
   * 終えた直後に同期で呼ぶ。ライブ構成は、起動の最終確認（外部プロセス起動の直前）でこの世代と現在の世代を比べ、
   * 食い違えば（別の呼び出しが新しい観測を得ていれば）事前拒否する。起動ごとの値なので、並行する別の起動の観測で隠されない。
   *
   * 第 3 引数の**起動トークン**は必須（R5-2 / R6-3）。サービスが起動（attemptId）ごとに、**構成ルート（composition root）から渡された
   * 発行元（`LaunchTokenMinter`）だけ**で発行する、偽造できない・起動（attemptId・予約・ルート）に束縛された・一度きりのトークン。
   * ソースはこの公開 API からトークンを発行できず、発行元と対の検証器（`LaunchTokenVerifier`）が認めたトークンだけを記録する
   * （呼出し元が作った関数・別の起動のトークン・消費済みのトークンは記録せず、その起動は事前拒否される）。外部プロセス起動の直前の
   * ガードで原子的に消費する（同じトークンで 2 回起動させない）。
   */
  bindLaunchObservation?(attemptId: string, generation: number, token: LaunchToken): void;
  /**
   * `bindLaunchObservation` の記録を破棄する（起動が成功・拒否・失敗のいずれで終わっても呼ぶ。記録の途中で例外が出た場合も呼ぶ）。
   * 1 つのソースの破棄が例外を投げても、サービスは残りのソースの破棄を続ける。
   */
  unbindLaunchObservation?(attemptId: string): void;
}

/**
 * 起動の「起動許可」の確認（AO-016 R4-1）。サービスが所有し、起動（attemptId）ごとに `bindLaunchObservation` の第 3 引数で
 * ソースへ渡す。**同期**で現在の状態を読み、起動してよくなければ固定の理由コードを、よければ `null` を返す。
 * 返す条件: Run の停止・取消・終端、計画の失効、プールの plan 変更（planEpoch 不一致）、意図の取消・予約の解放、
 * または取消・不一致停止による撤回。ライブ構成は外部プロセス起動の直前（await なし）にこれを呼び、非 null なら事前拒否する。
 */
export type LaunchPermission = () => string | null;

/** 起動トークンの束縛（このトークンが許可する起動）。 */
export interface LaunchTokenBinding {
  readonly attemptId: string;
  readonly reservationId: string;
  /** `canonicalRouteId(route)`。起動直前のガードが、実際に起動するルートと照合する。 */
  readonly routeId: string;
}

/**
 * 起動トークン（R6-3）。**不透明**: 中身を読む・作る手段は公開しない。発行元（`createLaunchTokenIssuer` の `minter`）が作った
 * オブジェクトだけを、対の検証器が受け付ける（モジュール内部の `WeakMap` で同一性を照合する。構造が同じ偽物は認めない）。
 */
export interface LaunchToken {
  readonly kind: 'launch-token';
}

/** トークンの発行口。**サービスのコンストラクタにだけ**渡す（`createLiveRuntime` が構成する）。観測ソースの公開 API からは届かない。 */
export interface LaunchTokenMinter {
  mint(binding: LaunchTokenBinding, permission: LaunchPermission): LaunchToken;
}

/** トークンの検証口。ライブの観測モニターだけが持つ（対の発行元で作ったトークンだけを認める）。 */
export interface LaunchTokenVerifier {
  /** 発行済み・未消費のトークンの束縛。偽造・未知・消費済みは null。 */
  binding(token: unknown): LaunchTokenBinding | null;
  /** 起動許可の確認。許可なら null、撤回・偽造・消費済み・確認の例外は理由コード（fail-closed）。同期。 */
  denial(token: unknown): string | null;
  /** 原子的に消費する（同期）。発行済み・未消費のときだけ true。 */
  consume(token: unknown): boolean;
}

/**
 * 発行元と検証器の対を作る。状態（発行済みトークンの表）は対の間だけで共有し、外へ出さない。
 * 別の対で作ったトークンは互いに検証できない（テストが独自の対を作っても、実行時構成の発行元の代わりにはならない）。
 */
export function createLaunchTokenIssuer(): { minter: LaunchTokenMinter; verifier: LaunchTokenVerifier } {
  interface State {
    readonly binding: LaunchTokenBinding;
    readonly permission: LaunchPermission;
    consumed: boolean;
  }
  const states = new WeakMap<object, State>();
  const stateOf = (token: unknown): State | undefined => (typeof token === 'object' && token !== null ? states.get(token) : undefined);
  return {
    minter: {
      mint(binding, permission) {
        const token: LaunchToken = Object.freeze({ kind: 'launch-token' as const });
        states.set(token, { binding: Object.freeze({ ...binding }), permission, consumed: false });
        return token;
      },
    },
    verifier: {
      binding(token) {
        const state = stateOf(token);
        return state === undefined || state.consumed ? null : state.binding;
      },
      denial(token) {
        const state = stateOf(token);
        if (state === undefined) return 'launch-token-invalid';
        if (state.consumed) return 'launch-token-consumed';
        try {
          return state.permission();
        } catch {
          return 'launch-permission-error';
        }
      },
      consume(token) {
        const state = stateOf(token);
        if (state === undefined || state.consumed) return false;
        state.consumed = true;
        return true;
      },
    },
  };
}

function isObservingSource(source: QuotaSource): source is ObservingQuotaSource {
  return (source as { selfThrottled?: unknown }).selfThrottled === true && typeof (source as { observe?: unknown }).observe === 'function';
}

/**
 * 起動可能ライターのリース（`src/storage/writer-lease.ts`、DB 内のフェンス付きリース）の確認口（AO-016 R6 / R7）。サービスは「いま保持しているか」を
 * 同期で確認する。`false` なら（取得できなかった・引き継がれた・行が消された）状態変更ツールと再起動照合を拒否し、外部起動もしない。
 * これは早期拒否のための確認で、書込みの安全性そのものは、リースを取得したストレージが書込みごとに行うフェンス（同じトランザクション内の
 * トークンと epoch の確認）が保証する。
 */
export interface WriterLeaseGuard {
  isHeld(): boolean;
}

/** 起動可能ライターのリースを保持していない（別のプロセスが保持している等）ときの、状態変更ツールの固定の拒否コード。 */
export const WRITER_LEASE_REFUSAL = 'writer-lease-held';

/** 処理の途中（await をまたいで）リースを失った（引き継がれた・行が消された）ときの固定のコード。何も書かれず、結果は新しいライターの照合に委ねる。 */
export const WRITER_LEASE_LOST = 'writer-lease-lost';

/** リースを保持しない状態での `recoverOnRestart()`。メッセージに入力値を含めない。 */
export class WriterLeaseHeldError extends Error {
  readonly code = WRITER_LEASE_REFUSAL;

  constructor() {
    super(WRITER_LEASE_REFUSAL);
    this.name = 'WriterLeaseHeldError';
  }
}

export interface MochiyaOrchestratorServiceOptions {
  storage: QuotaStorage;
  policy: PolicyConfig;
  catalog: RouteCatalogProvider;
  /** 任意。指定時はプール登録・消費の事前見積り・個人優先に使う（値はユーザー設定から読み、コアに埋め込まない）。 */
  models?: ModelsConfig;
  runner?: AgentRunner;
  quotaSources?: readonly QuotaSource[];
  /**
   * 起動直前（予約の前）に再取得する使用量ソースをルートから選ぶ（AO-016 / R1-1）。指定すると `dispatch_task` は
   * 予約・クレームの前に該当ソースを再取得して取り込み、取得失敗・不正な窓・再取得できない状態なら
   * 以前の良い観測へ戻らず `QUOTA_REFRESH_FAILED` で拒否する。未指定なら従来どおり取り込み済みの観測だけで判定する。
   */
  launchQuotaSources?: (route: RouteKey) => readonly QuotaSource[];
  /**
   * 起動可能ライターのリース（R6）。ライブ構成（`createLiveRuntime`）は、ファイル DB に対して取得したリース（取得できなければ
   * 常に `false` を返す確認口）を渡す。指定されていて保持していない間は、状態変更ツール（`plan_task`（dryRun 以外・使用量の再取得）/
   * `dispatch_task` / `cancel_run` / `replan_task` / `report_result` / `get_quota_status` の `refresh`）と `recoverOnRestart()` を
   * `writer-lease-held` で拒否する（読み取りツールは動く）。未指定（既定の非ライブ・`:memory:`）は従来どおり。
   */
  writerLease?: WriterLeaseGuard;
  /**
   * 起動トークンの発行元（R6-3）。ライブ構成では `createLiveRuntime` が作った対の発行元を**ここにだけ**渡す。未指定なら
   * サービス専用の発行元を作る（対の検証器を持つソースが存在しないので、トークンを求めるソースは起動を事前拒否する）。
   */
  launchTokenIssuer?: LaunchTokenMinter;
  now?: () => Date;
  idFactory?: (prefix: string) => string;
  minStatisticsSample?: number;
  /**
   * 起動時に、有効ポリシーが直近の記録と異なれば `policy_history` へ新しい版を追記するか（既定 true。AO-012）。
   * リースを保持していない・読み取り専用の用途（`mochiya stats` の既定構成など）では追記しない。
   */
  recordPolicyHistory?: boolean;
}

// ---------------------------------------------------------------------------
// 入力スキーマ（MCP / CLI 共通。すべて strict）
// ---------------------------------------------------------------------------

/** 永続化される識別子。伏せ字化で変化する値（秘密値・個人パス等）と制御文字を拒否する。 */
const IdentifierSchema = z
  .string()
  .min(1)
  .max(200)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/, 'must be a simple identifier')
  .refine((v) => redactText(v) === v, { message: 'identifier must not contain secret-like values' });

const PlanCandidateMetricsSchema = z
  .object({
    demandUpper: z.number().finite().min(0).nullable(),
    wallClockMinutes: z.number().finite().min(0).nullable(),
    score: z.number().finite().nullable().optional(),
  })
  .strict();

const FailureSignalSchema = z
  .object({
    exitCode: z.number().int().nullable().optional(),
    status: z.string().max(200).optional(),
    errorCode: z.string().max(200).optional(),
    /** 分類にのみ使う。永続化・返却しない。 */
    message: z.string().max(8192).optional(),
    rateLimitResetAt: isoDatetimeWithOffset().nullable().optional(),
  })
  .strict();

/** `get_model_statistics` のルート絞り込みに使える正規ルート ID（`canonicalRouteId` の形）。 */
const CANONICAL_ROUTE_ID_PATTERN = /^rt_[0-9a-f]{32}$/;
/** ルートの表示形 `<provider>::<model>::<effort>`（許可リスト済みの識別子の文字だけ。空白・日本語・引用符などは含められない）。 */
const ROUTE_LABEL_PATTERN = /^[A-Za-z0-9._-]{1,100}::[A-Za-z0-9._:/@+-]{1,200}::[A-Za-z0-9._-]{1,50}$/;

/**
 * ルート絞り込みの指定として受け付けられる形か（R1-5）。正規ルート ID または `<provider>::<model>::<effort>` だけで、任意の文字列
 * （人名などの自由入力）は入力検証の時点で拒否する。拒否時のエラーは `path:code` だけで、入力値を含まない。
 */
export function isValidRouteFilter(text: string): boolean {
  return CANONICAL_ROUTE_ID_PATTERN.test(text) || ROUTE_LABEL_PATTERN.test(text);
}

/** 統計の絞り込みが 1 件の記録にも一致しなかったときに、入力値のかわりに出す固定の印（R1-5）。 */
export const STATS_FILTER_UNMATCHED = 'unmatched';

export const ToolInputSchemas = {
  get_capabilities: z.object({}).strict(),
  get_quota_status: z.object({ refresh: z.boolean().optional() }).strict(),
  plan_task: z
    .object({
      runId: IdentifierSchema.optional(),
      modifier: SkillModifierSchema.optional(),
      analysis: TaskAnalysisSchema,
      environment: ExecutionEnvironmentSchema,
      quotaHeadroomOk: z.boolean().optional(),
      planMetrics: z
        .object({
          direct: PlanCandidateMetricsSchema,
          delegation: PlanCandidateMetricsSchema.optional(),
          parallel: PlanCandidateMetricsSchema.optional(),
        })
        .strict()
        .optional(),
      task: z
        .object({
          invocation: InvocationKindSchema.optional(),
          minTier: z.union([z.literal(0), z.literal(1), z.literal(2), z.literal(3), z.literal(4)]).optional(),
          runtimeMode: z.string().min(1).max(100).optional(),
          requiredCapabilities: z.array(z.string().min(1).max(100)).optional(),
        })
        .strict()
        .optional(),
      plans: z.array(ExecutionPlanCandidateSchema).min(1).optional(),
      requestedRouteId: z.string().min(1).max(400).optional(),
      weightPreset: z.string().min(1).max(100).optional(),
      refreshQuota: z.boolean().optional(),
      dryRun: z.boolean().optional(),
    })
    .strict(),
  dispatch_task: z
    .object({
      runId: IdentifierSchema,
      taskId: IdentifierSchema,
      planId: IdentifierSchema,
      /** 生の冪等キー。境界で 1 回だけハッシュ化し、以降は `idk_<32 hex>` だけを扱う。 */
      idempotencyKey: z.string().min(1).max(512),
      /** 実行時に `TaskPacketSchema` と秘密値検査で検証する（不正・秘密値入りは予約も書かずに拒否）。 */
      packet: z.unknown(),
      stepId: z.string().min(1).max(200).optional(),
      isolation: z.enum(['worktree', 'none']).optional(),
      workspaceRef: IdentifierSchema.nullable().optional(),
    })
    .strict(),
  get_run_status: z.object({ runId: IdentifierSchema }).strict(),
  report_result: z
    .object({
      runId: IdentifierSchema,
      taskId: IdentifierSchema,
      attemptId: IdentifierSchema,
      outcome: z.enum(['completed', 'failed', 'cancelled']),
      /** 外部実行の終了を呼び出し元が確認済みか。false なら何も終端化しない。 */
      externalTerminationConfirmed: z.boolean(),
      evidence: z
        .object({
          /** 検証の結果だけを受け取る（コマンド名・出力は保存しない）。 */
          checks: z.array(z.object({ name: z.string().max(200), result: z.enum(['pass', 'fail', 'not-run']) }).strict()).max(200).optional(),
          reviewed: z.boolean().optional(),
          /** レビューの独立性（AO-012）。申告が無ければ実績では `unknown` として記録する。 */
          reviewIndependence: z.enum(['independent', 'non-independent']).optional(),
          /** 手直し（人手の修正）の有無（AO-012）。申告が無ければ `unknown`。 */
          rework: z.boolean().optional(),
          /** API 定価換算（USD。AO-012）。サブスクの % ポイントとは別の単位で、明示された場合だけ記録する。 */
          apiListPriceUsd: z.number().finite().min(0).max(1e9).optional(),
        })
        .strict()
        .optional(),
      failure: FailureSignalSchema.optional(),
    })
    .strict(),
  replan_task: z
    .object({
      runId: IdentifierSchema,
      taskId: IdentifierSchema,
      attemptId: IdentifierSchema,
      signal: FailureSignalSchema,
      externalTerminationConfirmed: z.boolean().optional(),
      internalRetryCount: z.number().int().min(0).max(1000).optional(),
      nextRoute: RouteKeySchema.optional(),
    })
    .strict(),
  cancel_run: z.object({ runId: IdentifierSchema, reason: z.string().max(200).optional() }).strict(),
  get_model_statistics: z
    .object({
      runId: IdentifierSchema.optional(),
      groupBy: z.enum(['task-kind', 'plan']).optional(),
      minSampleSize: z.number().int().min(1).max(1000).optional(),
      /** 実績の層別統計（`strata`）の絞り込み（AO-012）。`routeId` は正規ルート ID（`rt_…`）または `<provider>::<model>::<effort>`。 */
      kind: TaskKindSchema.optional(),
      routeId: z.string().min(1).max(400).refine(isValidRouteFilter).optional(),
      /** ポリシー調整履歴（版の降順）を結果に含める。 */
      includePolicyHistory: z.boolean().optional(),
    })
    .strict(),
  assess_review: z
    .object({
      /** 変更（PR）単位の通算レビュー回数（1 始まり）。レビュアーやスレッドを替えても戻さない。 */
      round: z.number().int().min(1).max(1000),
      findings: z.array(ReviewFindingSchema).max(200),
    })
    .strict()
    .refine((v) => new Set(v.findings.map((f) => f.id)).size === v.findings.length, { path: ['findings'], message: 'finding ids must be unique' }),
} as const satisfies Record<MochiyaToolName, z.ZodTypeAny>;

export type ToolInput<T extends MochiyaToolName> = z.infer<(typeof ToolInputSchemas)[T]>;

// ---------------------------------------------------------------------------
// エラー
// ---------------------------------------------------------------------------

/** 未知のツール名。メッセージに入力値を含めない。 */
export class UnknownToolError extends Error {
  constructor() {
    super('unknown tool');
    this.name = 'UnknownToolError';
  }
}

/** ツール引数の検証失敗。`issues` は `path:code` だけ（入力値を含めない）。 */
export class ToolInputError extends Error {
  readonly issues: string[];

  constructor(issues: string[]) {
    super(`invalid tool arguments (${issues.join(', ')})`);
    this.name = 'ToolInputError';
    this.issues = issues;
  }
}

function parseInput<T extends MochiyaToolName>(tool: T, args: unknown): ToolInput<T> {
  const parsed = ToolInputSchemas[tool].safeParse(args ?? {});
  if (!parsed.success) {
    throw new ToolInputError(parsed.error.issues.map((i) => `${safeIssuePath(i.path, ToolInputSchemas[tool])}:${i.code}`).slice(0, 20));
  }
  return parsed.data as ToolInput<T>;
}

// ---------------------------------------------------------------------------
// 結果の型
// ---------------------------------------------------------------------------

/** ツール結果（伏せ字化済み・JSON 化可能）。`ok: false` は安全停止・拒否を表す。 */
export interface MochiyaToolResult {
  ok: boolean;
  tool: MochiyaToolName;
  enforcementNotice: string;
  [key: string]: unknown;
}

export type DispatchRejectCode =
  | 'NO_RUNNER'
  | 'IDEMPOTENCY_KEY_CONFLICT'
  | 'PLAN_NOT_FOUND'
  | 'PLAN_NOT_APPROVED'
  | 'PLAN_DRY_RUN'
  | 'PLAN_INVALIDATED'
  | 'PLAN_MISMATCH'
  | 'PLAN_STEP_NOT_FOUND'
  | 'RUN_NOT_FOUND'
  | 'RUN_HALTED_ROUTE_MISMATCH'
  | 'RUN_NOT_DISPATCHABLE'
  | 'TASK_NOT_FOUND'
  | 'TASK_NOT_DISPATCHABLE'
  | 'TASK_HAS_UNRESOLVED_ATTEMPT'
  | 'RETRY_LIMIT_EXCEEDED'
  | 'INVALID_TASK_PACKET'
  | 'QUOTA_REFRESH_FAILED'
  | 'RESERVATION_REJECTED'
  | 'CLAIM_REJECTED'
  | 'PRE_LAUNCH_REJECTED'
  | 'LAUNCH_OUTCOME_UNKNOWN';

// ---------------------------------------------------------------------------
// 内部の計画スナップショット
// ---------------------------------------------------------------------------

/** 起動中の dispatch が持つ起動許可の状態（R4-1）。`revoked` が非 null なら以降の外部起動は行わない。 */
interface LaunchPermit {
  readonly runId: string;
  readonly taskId: string;
  readonly attemptId: string;
  readonly intentId: string;
  readonly reservationId: string;
  readonly idempotencyKeyHash: string;
  /** 予約したルートと使用枠の束縛。外部起動の直前に永続状態の観測で予約を再評価する（R6-2）。 */
  readonly route: RouteKey;
  readonly usagePool: UsagePoolBinding;
  /** `pre-launch`: 外部起動の呼出し前（撤回すれば確実に起動しない）。`launching`: ランナーの呼出し中（撤回しても起動済みかは確定できない）。 */
  phase: 'pre-launch' | 'launching';
  revoked: string | null;
}

/** `dispatch_task` の進み具合（リース喪失の結果に、外部起動の呼出しへ達したかを載せる）。 */
interface DispatchProgress {
  /** 外部起動（`runner.launch`）の呼出しに達したか。 */
  launchAttempted: boolean;
  /** 外部起動の呼出しが成功で戻ったか。 */
  launched: boolean;
}

interface PlanStepBinding {
  stepId: string;
  role: string;
  routeId: string;
  route: RouteKey;
  usagePool: UsagePoolBinding;
  estimate: ConsumptionEstimate;
  billing: BillingEvidence;
  providerOptions: Record<string, string | boolean>;
  /** ルートのモデル階層（AO-012 の実績記録用）。 */
  tier: 0 | 1 | 2 | 3 | 4 | null;
}

interface PlanSnapshot {
  planId: string;
  runId: string;
  taskId: string;
  decisionId: string;
  outcome: DecisionRecord['outcome'];
  dryRun: boolean;
  invalidatedReason: string | null;
  kind: TaskKind;
  /** 難易度（AO-012）。実績の層別のために、起動クレームで試行のプロファイルとして永続化する。 */
  complexity: Level5;
  implementationLoad: Level5;
  review: 'none' | 'self' | 'independent' | null;
  risk: RiskLevel;
  mode: ExecutionMode | null;
  candidatePlanId: string | null;
  score: number | null;
  steps: PlanStepBinding[];
  requestedRouteId: string | null;
  requestedRuntimeMode: string | null;
  objective: string;
  baseCommit: string | null;
  scope: {
    allowedPaths: string[];
    readOnlyPaths: string[];
    excludedPaths: string[];
  };
  catalogVersion: string;
  policyVersion: number;
  weightPreset: string;
  approvalGates: ApprovalGateId[];
}

function defaultIdFactory(prefix: string): string {
  return `${prefix}_${randomBytes(12).toString('hex')}`;
}

/** 妥当な Git コミットハッシュ（伏せ字化の `LONG_HEX` 誤検知を `baseCommit` だけ除外する）。 */
const GIT_COMMIT_SHA = /^(?:[0-9a-f]{7,40}|[0-9a-f]{64})$/;

/** キー順に依存しない決定的な JSON 文字列化（要求フィンガープリント計算用・値は永続化しない）。 */
function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v)).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
}

/** プロバイダー＋モデルの不可逆指紋（`pm_<32 hex>`）。推論強度が欠落した部分観測でもモデル不一致を照合する（R2-1）。 */
function canonicalProviderModelId(providerInstanceId: string, modelId: string): string {
  const payload = JSON.stringify([providerInstanceId, modelId]);
  return `pm_${createHash('sha256').update(payload, 'utf8').digest('hex').slice(0, 32)}`;
}

/**
 * 旧形式チェックポイント（`pm=` 欠落）から信頼できるプロバイダー/モデル指紋を復元する（R3-2）。
 * `routeLabel` を `::` で分割した 3 要素から再計算した `canonicalRouteId` が永続化済み `expectedRouteId` と
 * 暗号学的に一致する場合に限り復元を許可する（改ざん・`::` 曖昧性を防ぐ）。
 */
function deriveProviderModelFromVerifiedLabel(routeLabel: string | null, expectedRouteId: string): string | null {
  const route = routeFromVerifiedLabel(routeLabel, expectedRouteId);
  return route === null ? null : canonicalProviderModelId(route.providerInstanceId, route.modelId);
}

/** `deriveProviderModelFromVerifiedLabel` と同じ検証で、ルートそのもの（期待値側の識別子。外部観測値の許可リストに使う）を復元する。 */
function routeFromVerifiedLabel(routeLabel: string | null, expectedRouteId: string): RouteKey | null {
  if (routeLabel === null) return null;
  const parts = routeLabel.split('::');
  if (parts.length !== 3) return null;
  const parsed = RouteKeySchema.safeParse({
    providerInstanceId: parts[0],
    modelId: parts[1],
    reasoningEffort: parts[2],
  });
  if (!parsed.success) return null;
  if (canonicalRouteId(parsed.data) !== expectedRouteId) return null;
  return parsed.data;
}

/** 冪等キー衝突検出用の不可逆フィンガープリント（`fp_<32 hex>`）。秘密値を含めない。 */
function computeDispatchFingerprint(input: ToolInput<'dispatch_task'>): string {
  const payload = canonicalJson({
    runId: input.runId,
    taskId: input.taskId,
    planId: input.planId,
    stepId: input.stepId ?? null,
    isolation: input.isolation ?? 'none',
    workspaceRef: input.workspaceRef ?? null,
    packet: input.packet,
  });
  return `fp_${createHash('sha256').update(payload, 'utf8').digest('hex').slice(0, 32)}`;
}

function normalizePathList(paths: readonly string[]): string[] {
  return paths.map((p) => normalizeRepoRelPath(p) ?? p);
}

type PacketValidation = { ok: true; packet: TaskPacket } | { ok: false; issues: string[] };

/**
 * 起動前の TaskPacket 実行時検証（I4 / I7 / I8 / I10 + R1-10）。秘密値を含むパケットは値を返さずに拒否する。
 * 正規化済みのリポジトリ相対 POSIX パスで返す。
 */
function validatePacket(raw: unknown, taskId: string, modifier: SkillModifier, plan: PlanSnapshot, stepRole: string): PacketValidation {
  const parsed = TaskPacketSchema.safeParse(raw);
  if (!parsed.success) {
    return { ok: false, issues: parsed.error.issues.map((i) => `${safeIssuePath(i.path, TaskPacketSchema)}:${i.code}`).slice(0, 20) };
  }
  const p = parsed.data;
  if (p.taskId !== taskId) return { ok: false, issues: ['taskId:mismatch'] };
  const forRedaction = p.baseCommit !== null && GIT_COMMIT_SHA.test(p.baseCommit) ? { ...p, baseCommit: null } : p;
  if (JSON.stringify(redactValue(forRedaction)) !== JSON.stringify(forRedaction)) return { ok: false, issues: ['(root):secret-like-value'] };

  const normalized: TaskPacket = {
    ...p,
    allowedPaths: normalizePathList(p.allowedPaths),
    readOnlyPaths: normalizePathList(p.readOnlyPaths),
    excludedPaths: normalizePathList(p.excludedPaths),
  };

  const readOnlyEnforced = modifier === 'plan' || modifier === 'review' || stepRole === 'review';
  if (readOnlyEnforced) {
    if (normalized.allowedPaths.length > 0 || normalized.meta === undefined || WRITE_UNIT_ROLES.includes(normalized.meta.role)) {
      return { ok: false, issues: [`meta.role:read-only-run-${stepRole === 'review' ? 'review' : modifier}`] };
    }
    if ((modifier === 'review' || stepRole === 'review') && normalized.meta.role !== 'review') {
      return { ok: false, issues: ['meta.role:review-run-requires-review'] };
    }
  }

  // R1-10: 計画時に評価した目的・基準コミット・作業範囲（allowed / readOnly / excluded）との整合性を検証する。
  const planIssues: string[] = [];
  if (normalized.objective !== plan.objective) planIssues.push('objective:plan-mismatch');
  if (plan.baseCommit !== null && normalized.baseCommit !== plan.baseCommit) planIssues.push('baseCommit:plan-mismatch');
  for (const allowed of normalized.allowedPaths) {
    if (plan.scope.allowedPaths.length === 0 || !plan.scope.allowedPaths.some((pa) => isPathWithin(allowed, pa))) {
      planIssues.push('allowedPaths:outside-plan-scope');
      break;
    }
    if (plan.scope.readOnlyPaths.some((pr) => isPathWithinInsensitive(allowed, pr))) {
      planIssues.push('allowedPaths:overlaps-plan-readOnly');
      break;
    }
    if (plan.scope.excludedPaths.some((pe) => isPathWithinInsensitive(allowed, pe))) {
      planIssues.push('allowedPaths:overlaps-plan-excluded');
      break;
    }
  }
  for (const ro of plan.scope.readOnlyPaths) {
    if (!normalized.readOnlyPaths.some((pr) => isPathWithinInsensitive(ro, pr))) {
      planIssues.push('readOnlyPaths:missing-plan-restriction');
      break;
    }
  }
  for (const ex of plan.scope.excludedPaths) {
    if (!normalized.excludedPaths.some((pe) => isPathWithinInsensitive(ex, pe))) {
      planIssues.push('excludedPaths:missing-plan-restriction');
      break;
    }
  }
  if (planIssues.length > 0) return { ok: false, issues: planIssues };

  return { ok: true, packet: normalized };
}

/** 意図の状態 → attempt の状態と終了要否。 */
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

/** Run の正常系の前進順序。`REPLAN` は `ANALYZED` と同じ位置から `PLANNED` へ進む。 */
const RUN_FORWARD: readonly RunStatus[] = ['RECEIVED', 'ANALYZED', 'PLANNED', 'RESERVED', 'RUNNING', 'VERIFYING', 'SUCCEEDED'];

const KIND_MARKER = /\bkind=([a-z]+)\b/;

/** 品質ゲートの判定（`report_result` の証跡から導く。照合経路は証跡を持たないので常に `incomplete`）。 */
type ReportedGate = 'passed' | 'failed' | 'incomplete';

/**
 * 報告された結果と検証証跡から品質ゲートを判定する。完了以外・失敗した検査が 1 件でもあれば `failed`、検査が無い・未実行を含むなら
 * `incomplete`、すべて通過したときだけ `passed`（Task を成功にできるのは `passed` だけ）。
 */
function evaluateReportedGate(
  outcome: 'completed' | 'failed' | 'cancelled',
  checks: ReadonlyArray<{ result: 'pass' | 'fail' | 'not-run' }>,
): { gate: ReportedGate; counts: { pass: number; fail: number; notRun: number } } {
  const counts = {
    pass: checks.filter((c) => c.result === 'pass').length,
    fail: checks.filter((c) => c.result === 'fail').length,
    notRun: checks.filter((c) => c.result === 'not-run').length,
  };
  const gate: ReportedGate = outcome !== 'completed' || counts.fail > 0 ? 'failed' : counts.notRun > 0 || checks.length === 0 ? 'incomplete' : 'passed';
  return { gate, counts };
}

/** `report_result` の結果種別 → 確定済み attempt の状態。確定済みの報告が「同じ結果の再報告」かの判定に使う。 */
const ATTEMPT_STATUS_FOR_OUTCOME = { completed: 'SUCCEEDED', failed: 'FAILED', cancelled: 'CANCELLED' } as const satisfies Record<string, AttemptRecord['status']>;

/** 計画判定の決定記録の要約に残る危険度（`high` / `critical` は G-RESULT が必須: AO-004 I9）。再起動後も承認要否を判定するための永続された根拠。 */
const PLAN_DECISION_HIGH_RISK = /^kind=\S+ mode=\S+ action=\S+ risk=(?:high|critical)\b/;

/** 完了を照合で確定した（証跡なし）Task が、検証の報告を待っていることを示すチェックポイントの理由。 */
export const RESULT_AWAITING_VERIFICATION_REASON = 'result-awaiting-verification';

/**
 * `replan_task` が確定した失敗に対する再計画の判断を適用したことを示すチェックポイントの理由（AO-020）。同じ attempt への再呼び出しで
 * Run の遷移・`replanCount` を二重に進めないための冪等性の印で、通常の失敗経路と照合で確定した失敗の経路の両方が残す。
 */
export const REPLAN_APPLIED_REASON = 'replan-applied';

// ---------------------------------------------------------------------------
// Run 単位の直列化（AO-016 R5）
// ---------------------------------------------------------------------------

/**
 * Run ごとの FIFO 排他と、再起動照合のための全体排他をまとめた、プロセス内の非同期ロック。
 *
 * 同じ Run に対する状態変更ツール（`dispatch_task` / `cancel_run` / `replan_task` / `report_result` / `plan_task`）は、
 * `await` をまたいで互いに割り込めないよう、本体の全体をその Run のロックの下で実行する（`runShared`）。
 * 異なる Run は並行に進む（全体の直列化はしない）。
 *
 * **ロックの順序: 全体の再起動照合ロック（`runExclusive`） > Run ごとのロック（`runShared`）。**
 * - `runExclusive` は、すでに入った（Run ロックの待ちを含む）全操作の完了を待ってから実行し、実行中・待機中は新しい
 *   `runShared` を入口で止める（再起動照合は書き込み側優先。飢餓しない）。照合は「このプロセスで起動の途中にある意図」を
 *   観測しない。
 * - どちらも**再入しない**（ロックを持ったまま同じ API を呼ばない）。Run ロックの保持者が全体ロックを待つことはなく
 *   （入口を通過した後は待たない）、全体ロックの保持者は Run ロックを取らないので、デッドロックしない。
 * - ロックは `finally` で必ず解放する（本体が例外を投げても、後続の操作は進む）。
 * - ロックの待機中は予約・スロットを持たない（呼び出し側は、ロックを取った後で予約・クレームを行う）。
 */
class RunOperationGate {
  /** Run ID → 末尾の（まだ解放されていない）ロックの Promise。FIFO の連鎖。 */
  readonly #tails = new Map<string, Promise<void>>();
  /** 入口を通過して実行中（Run ロックの待ちを含む）の操作の数。 */
  #active = 0;
  /** 再起動照合（全体排他）の待機中・実行中の数。非ゼロの間は新しい操作を入口で止める。 */
  #exclusive = 0;
  #exclusiveTail: Promise<void> = Promise.resolve();
  #entryWaiters: Array<() => void> = [];
  #idleWaiters: Array<() => void> = [];

  async runShared<T>(runId: string, fn: () => Promise<T> | T): Promise<T> {
    // 入口の確認と `#active` の加算の間に await はない（照合が始まる隙間を作らない）
    while (this.#exclusive > 0) await new Promise<void>((resolve) => this.#entryWaiters.push(resolve));
    this.#active += 1;
    try {
      const previous = this.#tails.get(runId) ?? Promise.resolve();
      let release!: () => void;
      const mine = new Promise<void>((resolve) => (release = resolve));
      const tail = previous.then(() => mine);
      this.#tails.set(runId, tail);
      await previous;
      try {
        return await fn();
      } finally {
        release();
        if (this.#tails.get(runId) === tail) this.#tails.delete(runId);
      }
    } finally {
      this.#active -= 1;
      if (this.#active === 0) this.#drain(this.#idleWaiters);
    }
  }

  async runExclusive<T>(fn: () => Promise<T> | T): Promise<T> {
    this.#exclusive += 1;
    const previous = this.#exclusiveTail;
    let done!: () => void;
    this.#exclusiveTail = new Promise<void>((resolve) => (done = resolve));
    try {
      await previous;
      while (this.#active > 0) await new Promise<void>((resolve) => this.#idleWaiters.push(resolve));
      return await fn();
    } finally {
      this.#exclusive -= 1;
      done();
      if (this.#exclusive === 0) this.#drain(this.#entryWaiters);
    }
  }

  #drain(waiters: Array<() => void>): void {
    for (const wake of waiters.splice(0)) wake();
  }
}

// ---------------------------------------------------------------------------
// MochiyaOrchestratorService
// ---------------------------------------------------------------------------

/** `recoverOnRestart` の結果。 */
interface RecoveryResult {
  inspected: number;
  relaunched: 0;
  reconciliations: unknown[];
  reservations: Array<{ reservationId: string; from: string; to: string }>;
  haltedRuns: string[];
  /**
   * 前のライターが起動クレームまで記録したが、外部起動の呼出しの前にリースを失ったため**起動されていないと証明できた**意図（R8-2）。
   * 意図の取消・予約とスロットの解放・attempt の終了まで済み、タスクは再ディスパッチできる。マーカーがある意図はここに入らない。
   */
  releasedUnlaunched: Array<{ intentId: string; attemptId: string; taskId: string }>;
}

/** ストレージが実績リポジトリを持つか（持たない注入実装でも従来どおり動く）。 */
function analyticsOf(storage: QuotaStorage): AnalyticsRepository | null {
  const candidate = (storage as { analytics?: AnalyticsRepository }).analytics;
  return candidate !== undefined && typeof candidate.recordPolicyIfChanged === 'function' ? candidate : null;
}

/** 記録のルートの表示形（`<provider>::<model>::<effort>`）。許可リスト済みの識別子が揃っているときだけ。`--route` の指定に使う。 */
function routeLabelOf(record: { providerInstanceId: string | null; modelId: string | null; reasoningEffort: string | null }): string | null {
  if (record.providerInstanceId === null || record.modelId === null || record.reasoningEffort === null) return null;
  return `${record.providerInstanceId}::${record.modelId}::${record.reasoningEffort}`;
}

/** `report_result` の証跡から、実績記録に必要な部分（品質ゲート・検査件数・レビュー独立性・手直し・API 定価換算）を作る。 */
function recordEvidenceOf(
  input: ToolInput<'report_result'>,
  gate: ReportedGate,
  counts: { pass: number; fail: number; notRun: number },
): RecordEvidence {
  const checks = input.evidence?.checks ?? [];
  return {
    gate,
    tests: checks.length === 0 ? null : counts,
    reviewed: input.evidence?.reviewed,
    reviewIndependence: input.evidence?.reviewIndependence,
    rework: input.evidence?.rework,
    apiListPriceUsd: input.evidence?.apiListPriceUsd,
  };
}

export class MochiyaOrchestratorService {
  readonly #storage: QuotaStorage;
  readonly #policy: PolicyConfig;
  readonly #catalog: RouteCatalogProvider;
  readonly #models: ModelsConfig | null;
  readonly #runner: AgentRunner | null;
  readonly #sources: readonly QuotaSource[];
  readonly #launchSources: ((route: RouteKey) => readonly QuotaSource[]) | null;
  readonly #writerLease: WriterLeaseGuard | null;
  /** 外部起動の段階マーカー（R8-2）を扱えるストレージ。扱えなければ null（マーカーは書かれず、再起動照合は常に保守的）。 */
  readonly #launchStages: LaunchStageStorage | null;
  /** 実績・ポリシー調整履歴（AO-012）を扱えるストレージ。扱えなければ null（実績は記録されず、統計は空）。 */
  readonly #analytics: AnalyticsRepository | null;
  /** 観測待ちの走査を、前回の続きから再開する位置（末尾まで走査したら undefined に戻して先頭から。AO-012 R2-2）。 */
  #observationCursor: { endedAt: string; attemptId: string } | undefined;
  readonly #tokenMinter: LaunchTokenMinter;
  readonly #now: () => Date;
  readonly #newId: (prefix: string) => string;
  readonly #minSample: number;
  readonly #controller: ControllerCore;
  readonly #quota: QuotaReservationManager;
  readonly #refresher: QuotaRefreshCoordinator;
  readonly #plans = new Map<string, PlanSnapshot>();
  /** `ObservingQuotaSource` ごとに、取り込み済みの最新の観測世代（ソースキー → 世代）。 */
  readonly #ingestedGeneration = new Map<string, number>();
  /** 外部起動の await 中の意図（同一プロセス内の取消・照合で起動中の意図を誤って確定させない）。 */
  readonly #inflight = new Set<string>();
  /** 起動中（await 中）の dispatch の起動許可（attemptId → 許可）。取消・不一致停止が同期で撤回する（R4-1）。 */
  readonly #launchPermits = new Map<string, LaunchPermit>();
  /** Run 単位の直列化と再起動照合の全体排他（`RunOperationGate`。ロック順序はそちらを参照）。 */
  readonly #gate = new RunOperationGate();

  constructor(options: MochiyaOrchestratorServiceOptions) {
    this.#storage = options.storage;
    this.#policy = options.policy;
    this.#catalog = options.catalog;
    this.#models = options.models ?? null;
    this.#runner = options.runner ?? null;
    this.#sources = options.quotaSources ?? [];
    this.#launchSources = options.launchQuotaSources ?? null;
    this.#writerLease = options.writerLease ?? null;
    this.#launchStages = hasLaunchStageSupport(options.storage) ? options.storage : null;
    this.#analytics = analyticsOf(options.storage);
    this.#tokenMinter = options.launchTokenIssuer ?? createLaunchTokenIssuer().minter;
    this.#now = options.now ?? (() => new Date());
    this.#newId = options.idFactory ?? defaultIdFactory;
    this.#minSample = options.minStatisticsSample ?? DEFAULT_MIN_STATISTICS_SAMPLE;
    const shared = { storage: options.storage, policy: options.policy, now: this.#now, idFactory: this.#newId };
    this.#controller = new ControllerCore({ ...shared, ...(options.runner === undefined ? {} : { runner: options.runner }) });
    this.#quota = new QuotaReservationManager(shared);
    this.#refresher = new QuotaRefreshCoordinator({
      quota: options.policy.quota,
      now: this.#now,
      sink: (snapshots) => {
        for (const snap of snapshots) this.#quota.ingestSnapshot(snap);
        this.collectObservedConsumption();
      },
    });
    // R7-1: リースを保持しないサービスは DB を一切書かない（プール定義の上書きで、保持者の必須窓を弱めない）
    if (this.#models !== null && !this.#leaseLost()) this.#quota.registerPools(poolRegistrationsFromConfig(this.#models));
    if (options.recordPolicyHistory !== false) this.#recordPolicyHistory();
  }

  /** テスト・診断用: 使用枠マネージャー（プール登録・スナップショット取り込み）。 */
  get quotaManager(): QuotaReservationManager {
    return this.#quota;
  }

  #iso(): string {
    return this.#now().toISOString();
  }

  #result(tool: MochiyaToolName, ok: boolean, payload: Record<string, unknown>): MochiyaToolResult {
    return redactValue({ ok, tool, enforcementNotice: ENFORCEMENT_NOTICE, ...payload }) as MochiyaToolResult;
  }

  /** 起動可能ライターのリースを保持していない（指定されていて、いまは保持していない）か。確認は同期（DB のリース行を読む）。 */
  #leaseLost(): boolean {
    return this.#writerLease !== null && !this.#writerLease.isHeld();
  }

  /**
   * `await` をまたいだ後（外部の待ちの間に別のライターが引き継いだ可能性がある）に、書込みへ進む前に呼ぶ。失っていれば何も書かずに
   * `WriterLeaseLostError`。書込み自体もストレージのフェンスが拒否するが、ここで止めると予約・クレーム・外部呼出しの準備に進まない（R7-3）。
   */
  #assertWriter(): void {
    if (this.#leaseLost()) throw new WriterLeaseLostError();
  }

  /** リースの喪失・非保持（ストレージのフェンス / ガード由来）を固定コードの結果にする。それ以外のエラーは null。 */
  #leaseErrorResult(tool: MochiyaToolName, error: unknown, extra: Record<string, unknown> = {}): MochiyaToolResult | null {
    if (error instanceof WriterLeaseLostError) return this.#result(tool, false, { ...extra, reason: WRITER_LEASE_LOST });
    if (error instanceof WriterLeaseNotHeldError || error instanceof WriterLeaseHeldError) return this.#result(tool, false, { ...extra, reason: WRITER_LEASE_REFUSAL });
    return null;
  }

  /** リースを保持していなければ、状態変更ツールの固定の拒否結果（何も書かない）。保持していれば null。 */
  #writerRefusal(tool: MochiyaToolName, extra: Record<string, unknown> = {}): MochiyaToolResult | null {
    return this.#leaseLost() ? this.#result(tool, false, { ...extra, reason: WRITER_LEASE_REFUSAL }) : null;
  }

  /**
   * ツールを名前で呼ぶ（MCP / CLI 共通の入口）。未知ツールは `UnknownToolError`、不正引数は `ToolInputError`。
   * それ以外の例外は伏せ字化済みの `{ ok: false, error }` に変換する（生のエラーオブジェクトを返さない）。
   */
  async callTool(name: string, args: unknown): Promise<MochiyaToolResult> {
    if (!(MOCHIYA_TOOL_NAMES as readonly string[]).includes(name)) throw new UnknownToolError();
    const tool = name as MochiyaToolName;
    try {
      switch (tool) {
        case 'get_capabilities':
          return await this.getCapabilities(args);
        case 'get_quota_status':
          return await this.getQuotaStatus(args);
        case 'plan_task':
          return await this.planTask(args);
        case 'dispatch_task':
          return await this.dispatchTask(args);
        case 'get_run_status':
          return this.getRunStatus(args);
        case 'report_result':
          return await this.reportResult(args);
        case 'replan_task':
          return await this.replanTask(args);
        case 'cancel_run':
          return await this.cancelRun(args);
        case 'get_model_statistics':
          return this.getModelStatistics(args);
        case 'assess_review':
          return this.assessReview(args);
      }
    } catch (error) {
      if (error instanceof ToolInputError) throw error;
      const leaseResult = this.#leaseErrorResult(tool, error);
      if (leaseResult !== null) return leaseResult;
      return this.#result(tool, false, { error: summarizeError(error) });
    }
  }

  // -------------------------------------------------------------------------
  // 1. get_capabilities
  // -------------------------------------------------------------------------

  async getCapabilities(args: unknown = {}): Promise<MochiyaToolResult> {
    parseInput('get_capabilities', args);
    const catalog = await this.#catalog.getCatalog();
    const runtimeModes = [...new Set([...(catalog.runtimeModes ?? []), ...catalog.routes.flatMap((r) => r.runtimeModes ?? [])])].sort();
    return this.#result('get_capabilities', true, {
      catalogVersion: catalog.catalogVersion,
      routes: catalog.routes.map((r) => ({
        routeId: r.routeId,
        providerInstanceId: r.providerInstanceId,
        modelId: r.modelId,
        reasoningEffort: r.reasoningEffort,
        /** 推論強度などのルート別オプション写像（暗黙継承に依存しない）。 */
        providerOptions: r.providerOptions,
        available: r.availability.inLiveCatalog && r.availability.providerEnabled && r.availability.authenticated && r.availability.optionValuesSupported,
        availability: r.availability,
        billingClass: r.billing.class,
        allowedInvocations: r.allowedInvocations,
        runtimeModes: r.runtimeModes ?? [],
        tier: r.profile?.tier ?? null,
        capabilities: r.profile?.capabilities ?? [],
        usagePool: r.usagePool,
      })),
      runtimeModes,
      runnerAvailable: this.#runner !== null,
      /** 外部起動できるか（ランナーがあり、起動可能ライターのリースを保持している: R6）。 */
      launchCapable: this.#runner !== null && !this.#leaseLost(),
      constraints: {
        dispatchEntryPoint: 'dispatch_task',
        nestedDelegation: false,
        childPermissions: { delegate: false, deploy: false, push: false },
        unknownBillingExcluded: true,
        allowPaidApi: this.#policy.allowPaidApi,
        unknownQuotaTreatedAsFull: false,
      },
      policyLimits: {
        policyVersion: this.#policy.policyVersion,
        maxChildConcurrency: this.#policy.maxChildConcurrency,
        slotLimit: Math.min(this.#policy.maxChildConcurrency, 3, this.#quota.getSlotPolicy()),
        maxAttemptsPerTask: this.#policy.maxAttemptsPerTask,
        maxModelSwitches: this.#policy.maxModelSwitches,
        maxSameFailureRetries: this.#policy.maxSameFailureRetries,
        maxRunMinutes: this.#policy.maxRunMinutes,
        autoEffortLevels: this.#policy.routing.autoEffortLevels,
        safetyBufferPercent: this.#policy.quota.safetyBufferPercent,
        maxQuotaAgeSeconds: this.#policy.quota.maxAgeSeconds,
      },
    });
  }

  // -------------------------------------------------------------------------
  // 2. get_quota_status
  // -------------------------------------------------------------------------

  async #refreshQuota(): Promise<Array<{ sourceId: string; status: string; retryAt?: string; error?: { name: string; message: string } }>> {
    const outcomes = await Promise.all(
      this.#sources.map((s) =>
        (isObservingSource(s)
          ? this.#observeAndIngest(s).then((o) => ({ status: o.fresh ? ('fetched' as const) : ('cached' as const), sourceId: s.sourceId }))
          : this.#refresher.ensureFresh(s)
        ).catch((error: unknown) => ({ status: 'failed' as const, sourceId: s.sourceId, error: summarizeError(error) })),
      ),
    );
    return outcomes.map((o) => ({
      sourceId: o.sourceId,
      status: o.status,
      ...('retryAt' in o ? { retryAt: o.retryAt } : {}),
      ...('error' in o ? { error: o.error } : {}),
    }));
  }

  /**
   * `ObservingQuotaSource` の最新の観測を取り込む。新しい世代だけを取り込み（同じ観測を二重に取り込まない）、
   * キャッシュを返しただけの観測は取得成功として扱わない（`fresh: false`）。窓が無い・不正なスナップショットは失敗。
   * 取り込み後の `snapshots` は呼び出し側が実際の `observedAt` で鮮度を判定するために返す。
   */
  async #observeAndIngest(source: ObservingQuotaSource): Promise<{ fresh: boolean; snapshots: PoolSnapshot[] }> {
    const observation = await source.observe();
    const key = quotaSourceKey(source);
    let fresh = false;
    // 世代の確認と取り込みの間に await を挟まない（同じ世代を並行する呼び出しが二重に取り込まない）
    if (observation.generation > (this.#ingestedGeneration.get(key) ?? 0)) {
      for (const snap of observation.snapshots) this.#quota.ingestSnapshot(snap);
      this.collectObservedConsumption(); // AO-012: 新しい観測で、未反映の実績記録の観測消費を反映する（同期。await を挟まない）
      this.#ingestedGeneration.set(key, observation.generation);
      fresh = true;
    }
    if (observation.snapshots.length === 0 || observation.snapshots.some((snap) => snap.schemaStatus === 'invalid')) {
      throw Object.assign(new Error('quota source returned no valid snapshot'), { name: 'QuotaSnapshotInvalid' });
    }
    return { fresh, snapshots: observation.snapshots };
  }

  async getQuotaStatus(args: unknown = {}): Promise<MochiyaToolResult> {
    const input = parseInput('get_quota_status', args);
    // 使用量の再取得は DB へ書く（観測の取り込み）ので、リースを保持しないサービスは拒否する（読むだけなら動く）
    if (input.refresh === true) {
      const refused = this.#writerRefusal('get_quota_status');
      if (refused !== null) return refused;
    }
    const refresh = input.refresh === true ? await this.#refreshQuota() : [];
    // R7-3: 再取得の await の間にリースを失っていたら、取り込みはフェンスが拒否済み。成功したかのような結果を返さない
    if (input.refresh === true) this.#assertWriter();
    const now = this.#now();
    const repo = this.#storage.quota;
    const pools = repo.listPools().map((p) => ({
      poolId: p.poolId,
      layer: p.layer,
      parentAccountPoolId: p.parentAccountPoolId,
      lifecycle: p.lifecycle,
      providerBlocked: p.providerBlocked,
      blockedUntil: p.blockedUntil,
      planEpoch: p.planEpoch,
      latestSchemaStatus: p.latestSchemaStatus,
      lastFullObservedAt: p.lastFullObservedAt,
      windows: repo
        .listWindows([p.poolId])
        .filter((w) => w.poolId === p.poolId)
        .map((w) => {
          const ageSeconds = Math.max(0, Math.round((now.getTime() - Date.parse(w.observedAt)) / 1000));
          return {
            windowId: w.windowId,
            kind: w.kind,
            scope: w.scope,
            appliesToModels: w.appliesToModels ?? [],
            remainingPercent: w.remainingPercent,
            resetsAt: w.resetsAt,
            observedAt: w.observedAt,
            ageSeconds,
            fresh: ageSeconds <= this.#policy.quota.maxAgeSeconds,
            confidence: w.confidence,
            source: w.source,
          };
        }),
    }));
    let routes: unknown[] = [];
    let catalogError: { name: string; message: string } | null = null;
    try {
      const catalog = await this.#catalog.getCatalog();
      routes = catalog.routes.map((r) => {
        const a = this.#quota.assessRoute(r, r.usagePool);
        return a.status === 'ok'
          ? {
              routeId: r.routeId,
              status: 'ok',
              windows: a.windows.map((w) => ({
                poolId: w.poolId,
                windowId: w.windowId,
                observedRemaining: w.observedRemaining,
                effectiveRemaining: w.effectiveRemaining,
                confidence: w.confidence,
                band: pressureBand(w.effectiveRemaining, this.#policy.quota.pressureBands, w.confidence),
              })),
            }
          : { routeId: r.routeId, status: a.status, reason: a.reason };
      });
    } catch (error) {
      catalogError = summarizeError(error);
    }
    return this.#result('get_quota_status', true, {
      refresh,
      pools,
      routes,
      catalogError,
      slots: { held: this.#quota.activeSlotCount(), limit: Math.min(this.#policy.maxChildConcurrency, 3, this.#quota.getSlotPolicy()) },
      unknownQuotaTreatedAsFull: false,
    });
  }

  // -------------------------------------------------------------------------
  // 3. plan_task
  // -------------------------------------------------------------------------

  /**
   * 計画を作る。Run / Task を作成・前進させる（dryRun を除く）ので、その Run のロックの下で実行する（R5）。外部の待ち
   * （カタログ取得・使用量の再取得）はロックの前に済ませ、ロックの下の本体（`#planTaskLocked`）は await を含まない。
   * dryRun は DB を一切変更しないのでロックしない。`runId` 省略時は新しい Run なので他の操作と競合しない。
   */
  async planTask(args: unknown): Promise<MochiyaToolResult> {
    const input = parseInput('plan_task', args);
    // dryRun は DB を変更しないが、使用量の再取得（refreshQuota）は観測を書くので、どちらもリースが要る（R6）
    if (input.dryRun !== true || input.refreshQuota === true) {
      const refused = this.#writerRefusal('plan_task');
      if (refused !== null) return refused;
    }
    const writes = input.dryRun !== true || input.refreshQuota === true;
    const catalog = await this.#catalog.getCatalog();
    const refresh = input.refreshQuota === true ? await this.#refreshQuota() : [];
    // R7-3: 外部の待ち（カタログ取得・使用量の再取得）の間にリースを失っていたら、Run / Task を作る前に止める
    if (writes) this.#assertWriter();
    const runId = input.runId ?? this.#newId('run');
    const body = (): MochiyaToolResult => {
      // Run のロックの待ちの間にも失い得る
      if (writes) this.#assertWriter();
      return this.#planTaskLocked(input, catalog, refresh, runId);
    };
    return input.dryRun === true ? body() : this.#gate.runShared(runId, body);
  }

  #planTaskLocked(input: ToolInput<'plan_task'>, catalog: RouteCatalogSnapshot, refresh: unknown[], runId: string): MochiyaToolResult {
    const analysis = input.analysis;
    const dryRunRequested = input.dryRun === true;

    // Run / Task の用意（停止済み・終端の Run には計画を積まない。dryRun は DB へ一切書き込まない: R1-8）
    const existingRun = this.#storage.runs.get(runId);
    let modifier: SkillModifier = input.modifier ?? 'default';
    if (existingRun !== null) {
      if (this.#isHalted(runId)) return this.#result('plan_task', false, { reason: 'RUN_HALTED_ROUTE_MISMATCH', runId });
      if (isTerminalRunStatus(existingRun.status)) return this.#result('plan_task', false, { reason: 'RUN_TERMINAL', runId, runStatus: existingRun.status });
      modifier = existingRun.modifier;
    }
    const existingTask = this.#storage.tasks.get(analysis.taskId);
    if (!dryRunRequested && existingTask !== null && existingTask.runId !== runId) {
      return this.#result('plan_task', false, { reason: 'TASK_RUN_MISMATCH', runId, taskId: analysis.taskId });
    }
    if (!dryRunRequested) {
      if (existingRun === null) {
        this.#controller.createRun({ runId, modifier, catalogVersion: catalog.catalogVersion });
      }
      if (existingTask === null) this.#controller.createTask({ runId, taskId: analysis.taskId, objective: analysis.objective });
    }

    // モード判定
    const at = this.#iso();
    const decisionId = this.#newId('decision');
    const mode: ModePlanResult = planExecutionMode({
      analysis,
      environment: input.environment,
      policy: this.#policy,
      modifier,
      quotaHeadroomOk: input.quotaHeadroomOk ?? false,
      ...(input.planMetrics === undefined ? {} : { planMetrics: input.planMetrics }),
      decidedAt: at,
      decisionId,
      enforcementLevel: 'enforced',
    });

    const planId = this.#newId('plan');
    const notes: string[] = [];
    let record: DecisionRecord;
    let snapshot: PlanSnapshot;
    const base = {
      planId,
      runId,
      taskId: analysis.taskId,
      decisionId,
      kind: analysis.kind,
      complexity: analysis.complexity.score,
      implementationLoad: analysis.implementationLoad.score,
      catalogVersion: catalog.catalogVersion,
      policyVersion: this.#policy.policyVersion,
      weightPreset: input.weightPreset ?? this.#policy.routing.weightPreset,
      requestedRouteId: input.requestedRouteId ?? null,
      requestedRuntimeMode: input.task?.runtimeMode ?? null,
      objective: analysis.objective,
      baseCommit: input.environment.baseCommit,
      scope: {
        allowedPaths: normalizePathList(analysis.scope.allowedPaths),
        readOnlyPaths: normalizePathList(analysis.scope.readOnlyPaths),
        excludedPaths: normalizePathList(analysis.scope.excludedPaths),
      },
      invalidatedReason: null,
    };

    if (mode.action === 'clarify') {
      const summary = `kind=${analysis.kind} mode=clarify risk=${mode.riskLevel} questions=${mode.questions.length}`;
      record = DecisionRecordSchema.parse({
        decisionId,
        runId,
        taskId: analysis.taskId,
        attemptId: null,
        decidedAt: at,
        policyVersion: this.#policy.policyVersion,
        catalogVersion: catalog.catalogVersion,
        weightPreset: base.weightPreset,
        snapshotIds: [],
        planEpochs: {},
        requested: { routeId: input.requestedRouteId ?? null, source: input.requestedRouteId === undefined ? 'router' : 'user' },
        selected: null,
        executed: 'pending',
        billingPath: { class: 'unknown', verification: 'unverified', evidence: [] },
        candidates: [],
        exclusions: [],
        outcome: 'paused',
        summary,
      });
      snapshot = { ...base, outcome: 'paused', dryRun: dryRunRequested, review: null, risk: mode.riskLevel, mode: null, candidatePlanId: null, score: null, steps: [], approvalGates: [] };
      notes.push('clarify-required');
    } else {
      const d = mode.decision;
      const implementUnit = d.units.find((u) => u.role === 'implement') ?? d.units[0];
      const routerTask: RouterTask = {
        kind: analysis.kind,
        risk: d.riskLevel,
        minTier: input.task?.minTier ?? implementUnit?.executor.minTier ?? 0,
        ...(implementUnit?.executor.minEffort === undefined ? {} : { minEffort: implementUnit.executor.minEffort }),
        requiredCapabilities: input.task?.requiredCapabilities ?? analysis.requiredCapabilities,
        invocation: input.task?.invocation ?? 'interactive',
        ...(input.task?.runtimeMode === undefined ? {} : { runtimeMode: input.task.runtimeMode }),
        independentReviewRequired: d.requiredReview === 'independent',
      };
      const quota = new Map<string, RouteQuotaAssessment>();
      for (const r of catalog.routes) quota.set(r.routeId, this.#quota.assessRoute(r, r.usagePool));
      const plans =
        input.plans ??
        this.#generatePlans(catalog.routes, quota, analysis.implementationLoad.score, d.mode, routerTask.independentReviewRequired === true, analysis.estimatedDemand.estimatedWallClockMinutes?.high ?? null, notes, {
          minTier: routerTask.minTier,
          ...(routerTask.minEffort === undefined ? {} : { minEffort: routerTask.minEffort }),
        });
      const routed = routeTask({
        runId,
        taskId: analysis.taskId,
        decisionId,
        now: this.#now(),
        policy: this.#policy,
        catalogVersion: catalog.catalogVersion,
        task: routerTask,
        routes: catalog.routes,
        plans,
        quota,
        activeSlots: this.#quota.activeSlotCount(),
        weightPreset: base.weightPreset,
        ...(input.requestedRouteId === undefined ? {} : { requested: { routeId: input.requestedRouteId } }),
        ...(this.#models === null ? {} : { preferences: this.#models.preferences.prefer }),
      });
      let outcome = routed.outcome;
      const gPlan = d.approvalGates.includes('G-PLAN');
      if (outcome === 'selected' && gPlan) {
        outcome = 'needs-approval';
        notes.push('approval-gate:G-PLAN');
      }
      const modeSummary = `kind=${analysis.kind} mode=${d.mode} action=${mode.action} risk=${d.riskLevel} review=${d.requiredReview}`;
      record = DecisionRecordSchema.parse({
        ...routed.decision,
        outcome,
        ...(outcome === routed.outcome ? {} : { selected: null, billingPath: { class: 'unknown', verification: 'unverified', evidence: [] } }),
        summary: `${modeSummary}\n${routed.decision.summary}`,
      });
      const selected = outcome === 'selected' ? routed.selected : null;
      const routesById = new Map(catalog.routes.map((r) => [r.routeId, r]));
      const steps: PlanStepBinding[] = [];
      for (const step of selected?.plan.steps ?? []) {
        const r = routesById.get(step.routeId);
        if (r === undefined) continue;
        steps.push({
          stepId: step.stepId,
          role: step.role,
          routeId: step.routeId,
          route: { providerInstanceId: r.providerInstanceId, modelId: r.modelId, reasoningEffort: r.reasoningEffort },
          usagePool: r.usagePool,
          estimate: step.estimate,
          billing: r.billing,
          providerOptions: r.providerOptions,
          tier: r.profile?.tier ?? null,
        });
      }
      snapshot = {
        ...base,
        outcome,
        dryRun: dryRunRequested || mode.dryRunOnly,
        review: d.requiredReview,
        risk: d.riskLevel,
        mode: d.mode,
        candidatePlanId: routed.selected?.plan.planId ?? null,
        score: routed.selected?.score ?? null,
        steps,
        approvalGates: d.approvalGates,
      };
      notes.push(...routed.notes);
      if (mode.dryRunOnly) notes.push('plan-modifier:dry-run-only');
    }

    // 永続化（dryRunRequested は DB を一切変更せず、後続の正式計画を妨げない: R1-8）
    if (!dryRunRequested) {
      this.#storage.transaction(() => {
        this.#storage.decisions.insert(record);
        if (snapshot.dryRun) return;
        if (snapshot.outcome === 'needs-approval') {
          this.#controller.requestApproval({ runId, gate: 'G-PLAN', note: `plan ${planId}` });
        }
        this.#advanceRun(runId, snapshot.outcome === 'selected' ? 'PLANNED' : 'ANALYZED');
      });
    }
    this.#plans.set(planId, snapshot);
    const stored = dryRunRequested ? record : (this.#storage.decisions.get(decisionId) ?? record);
    const dispatchable = snapshot.outcome === 'selected' && !snapshot.dryRun;
    return this.#result('plan_task', true, {
      dryRun: snapshot.dryRun,
      planId,
      runId,
      taskId: analysis.taskId,
      outcome: snapshot.outcome,
      dispatchable,
      launches: 0,
      mode: snapshot.mode,
      risk: snapshot.risk,
      approvalGates: snapshot.approvalGates,
      review: { requirement: snapshot.review, maxRounds: maxReviewRounds(this.#policy) },
      selectedPlan:
        snapshot.candidatePlanId === null || snapshot.outcome !== 'selected'
          ? null
          : { candidatePlanId: snapshot.candidatePlanId, score: snapshot.score, steps: snapshot.steps.map((s) => ({ stepId: s.stepId, role: s.role, routeId: s.routeId })) },
      decision: stored,
      billingPath: stored.billingPath,
      notes,
      refresh,
      ...(mode.action === 'clarify' ? { questions: mode.questions } : {}),
    });
  }

  /**
   * 事前見積り（`models.estimatePriors`）から単一ルート計画（＋独立レビュー必須なら別モデルのレビュー付き計画）を生成する。
   * 見積りは各ルートの適用窓ごとに作る（窓の種別 `session` は短期、それ以外は長期の事前値）。不明なら生成しない。
   * 事前値には `routing.costMultipliers`（tier × 推論強度の相対コスト係数）を掛ける。
   */
  #generatePlans(
    routes: readonly RouterRoute[],
    quota: ReadonlyMap<string, RouteQuotaAssessment>,
    load: number,
    mode: ExecutionMode,
    reviewRequired: boolean,
    wallClockHigh: number | null,
    notes: string[],
    floor: { minTier: number; minEffort?: ReasoningEffort } = { minTier: 0 },
  ): ExecutionPlanCandidate[] {
    const priors = this.#models?.estimatePriors.byImplementationLoad;
    if (priors === undefined) {
      notes.push('estimate-priors-unavailable');
      return [];
    }
    const keys = Object.keys(priors).map(Number).filter(Number.isFinite).sort((a, b) => a - b);
    const pick = (l: number): { session: readonly number[]; weekly: readonly number[] } | null => {
      const key = keys.find((k) => k >= l) ?? keys.at(-1);
      return key === undefined ? null : (priors[String(key)] ?? null);
    };
    const implementPrior = pick(load);
    const reviewPrior = pick(1);
    if (implementPrior === null || reviewPrior === null) {
      notes.push('estimate-priors-unavailable');
      return [];
    }
    const kinds = new Map<string, string>();
    for (const w of this.#storage.quota.listWindows(this.#storage.quota.listPools().map((p) => p.poolId))) {
      kinds.set(windowKeyString(windowKeyOf(w)), w.kind);
    }
    const estimateFor = (route: RouterRoute, prior: { session: readonly number[]; weekly: readonly number[] }): ConsumptionEstimate => {
      const a = quota.get(route.routeId);
      const perWindow =
        a?.status === 'ok'
          ? a.windows.map((w) => {
              const triple = kinds.get(windowKeyString(w.key)) === 'session' ? prior.session : prior.weekly;
              return {
                poolId: w.poolId,
                windowId: w.windowId,
                ...(w.appliesToModels === undefined ? {} : { appliesToModels: w.appliesToModels }),
                lowerPercent: triple[0] ?? 0,
                expectedPercent: triple[1] ?? 0,
                upperPercent: triple[2] ?? 0,
              };
            })
          : [];
      // tier・推論強度の相対コスト係数を掛ける（未設定は 1.0 で同一値。上側推定は縮めない: AO-005 §6.2）
      const multiplier = costMultiplier(this.#policy.routing.costMultipliers, route.profile?.tier, route.reasoningEffort);
      return scaleConsumptionEstimate({ routeId: route.routeId, perWindow, basis: 'prior', sampleSize: 0 }, multiplier);
    };
    const minutes = wallClockHigh ?? 30;
    const meetsFloor = (route: RouterRoute): boolean =>
      (route.profile?.tier ?? 0) >= floor.minTier &&
      (floor.minEffort === undefined || REASONING_EFFORT_ORDER.indexOf(route.reasoningEffort) >= REASONING_EFFORT_ORDER.indexOf(floor.minEffort));
    const plans: ExecutionPlanCandidate[] = [];
    for (const r of routes) {
      const implement = { stepId: 'implement', role: 'implement' as const, routeId: r.routeId, estimate: estimateFor(r, implementPrior), expectedMinutes: minutes, dependsOn: [] };
      if (!reviewRequired) {
        plans.push({ planId: `gen:${r.routeId}`, mode, steps: [implement], maxConcurrentChildren: mode === 'A' ? 0 : 1 });
        continue;
      }
      // 組み合わせは件数上限（50）で打ち切るので、品質下限（HF-5 の tier・推論強度）を満たさない経路は先に除いてから組み合わせる。
      // 除かないと、下限未満の組み合わせだけで上限に達し、下限を満たす組み合わせがあっても候補なし（paused）になる（AO-022 R2-1）。
      // 下限未満の経路は、ルーターの HF-5 が除外理由を記録する（単独の計画は上限が無いので、ここでは組み合わせだけを絞る）。
      if (!meetsFloor(r)) continue;
      for (const reviewer of routes) {
        if (reviewer.modelId === r.modelId || !meetsFloor(reviewer) || plans.length >= 50) continue;
        plans.push({
          planId: `gen:${r.routeId}+review:${reviewer.routeId}`,
          mode,
          steps: [
            implement,
            { stepId: 'review', role: 'review', routeId: reviewer.routeId, estimate: estimateFor(reviewer, reviewPrior), expectedMinutes: Math.max(1, Math.round(minutes / 3)), dependsOn: ['implement'] },
          ],
          maxConcurrentChildren: 1,
        });
      }
    }
    if (plans.length === 0) notes.push('no-plan-candidates');
    return plans;
  }

  // -------------------------------------------------------------------------
  // 4. dispatch_task（単一の起動入口）
  // -------------------------------------------------------------------------

  #reject(reason: DispatchRejectCode, extra: Record<string, unknown> = {}): MochiyaToolResult {
    return this.#result('dispatch_task', false, { launched: false, reason, ...extra });
  }

  /**
   * 起動の単一入口。**その Run のロックの下で本体の全体（外部起動の呼出しを含む）を実行する**（R5）。ロックは予約・クレームより
   * 前に取る（待機中は予約もスロットも持たない）。同じ Run の `cancel_run` / `replan_task` / `report_result` / 別の
   * `dispatch_task` は、この呼出しが終わるまで待つ。
   */
  async dispatchTask(args: unknown): Promise<MochiyaToolResult> {
    const input = parseInput('dispatch_task', args);
    const refused = this.#writerRefusal('dispatch_task', { launched: false });
    if (refused !== null) return refused;
    // outbox の意図は外部起動の前にコミットされていなければならない（外側のロールバックで意図が消えない: H3）
    if (this.#storage.isInTransaction()) throw new Error('dispatch_task cannot run inside an outer transaction');
    const progress: DispatchProgress = { launchAttempted: false, launched: false };
    try {
      return await this.#gate.runShared(input.runId, () => this.#dispatchTaskLocked(input, progress));
    } catch (error) {
      // R7-3: 途中でリースを失った（別のライターが引き継いだ）。以降の書込みはストレージのフェンスが拒否済みで、何も書かれていない。
      // 外部起動の呼出しに達していた場合は、起動の有無・状態の確定を新しいライターの照合（recoverOnRestart）に委ねる。
      const leaseResult = this.#leaseErrorResult('dispatch_task', error, {
        launched: progress.launched,
        launchAttempted: progress.launchAttempted,
        ...(progress.launchAttempted ? { nextAction: 'reconcile-by-writer' } : {}),
      });
      if (leaseResult !== null) return leaseResult;
      throw error;
    }
  }

  async #dispatchTaskLocked(input: ToolInput<'dispatch_task'>, progress: DispatchProgress): Promise<MochiyaToolResult> {
    this.#assertWriter(); // Run のロックの待ちの間にリースを失い得る（R7-3）
    // 生の冪等キーはここで 1 回だけハッシュ化する
    const idempotencyKeyHash = hashIdempotencyKey(input.idempotencyKey);
    const requestFp = computeDispatchFingerprint(input);

    // 1. 冪等: 既存の意図があれば要求一致を確認し、同一要求のみ成功扱い・異なる要求は衝突拒否する（R1-9）
    const existing = this.#storage.dispatchIntents.getByIdempotencyKeyHash(idempotencyKeyHash);
    if (existing !== null) {
      return this.#idempotentReplayOrConflict(existing, input, requestFp);
    }

    // 2. 実行先不一致で停止した Run への追加委譲は即時拒否
    if (this.#isHalted(input.runId)) return this.#reject('RUN_HALTED_ROUTE_MISMATCH', { runId: input.runId });

    // 3. 計画の照合（未知・未承認・paused・dry-run・失効は予約なしで拒否）
    const plan = this.#plans.get(input.planId);
    if (plan === undefined) return this.#reject('PLAN_NOT_FOUND');
    if (plan.runId !== input.runId || plan.taskId !== input.taskId) return this.#reject('PLAN_MISMATCH');
    if (plan.outcome !== 'selected') return this.#reject('PLAN_NOT_APPROVED', { outcome: plan.outcome });
    if (plan.dryRun) return this.#reject('PLAN_DRY_RUN');
    if (plan.invalidatedReason !== null) return this.#reject('PLAN_INVALIDATED', { invalidatedReason: plan.invalidatedReason });
    const step =
      input.stepId === undefined
        ? (plan.steps.find((s) => s.role === 'implement' || s.role === 'design') ?? plan.steps[0])
        : plan.steps.find((s) => s.stepId === input.stepId);
    if (step === undefined) return this.#reject('PLAN_STEP_NOT_FOUND');
    if (this.#runner === null) return this.#reject('NO_RUNNER');
    const runner = this.#runner;

    // 4. Run / Task / パケット / 排他 / 累積上限（予約の前に検査する）
    const run = this.#storage.runs.get(input.runId);
    if (run === null) return this.#reject('RUN_NOT_FOUND');
    const packetCheck = validatePacket(input.packet, input.taskId, run.modifier, plan, step.role);
    if (!packetCheck.ok) return this.#reject('INVALID_TASK_PACKET', { issues: packetCheck.issues });
    const packet = packetCheck.packet;
    const pre = this.#dispatchPrecheck(input.runId, input.taskId, step.route);
    if (pre !== null) return this.#reject(pre.reason, pre.extra);

    // 4b. 起動直前の使用量再取得（R1-1）。予約・クレームは必ずこの結果を取り込んだ後の観測で検証する。
    // 再取得できなければ以前の良い観測へ戻らず拒否する（予約・スロットはまだ取っていない）。
    if (this.#launchSources !== null) {
      const failed = await this.#refreshForLaunch(step.route);
      // R7-3: 再取得の await の間にリースを失っていたら、予約・クレームへ進まない（取り込みもフェンスが拒否済み）
      this.#assertWriter();
      if (failed !== null) return this.#reject('QUOTA_REFRESH_FAILED', { reasons: failed });
      // await の間に状態が変わり得るため、冪等・停止・計画失効・排他を再確認する
      const raced = this.#storage.dispatchIntents.getByIdempotencyKeyHash(idempotencyKeyHash);
      if (raced !== null) return this.#idempotentReplayOrConflict(raced, input, requestFp);
      if (this.#isHalted(input.runId)) return this.#reject('RUN_HALTED_ROUTE_MISMATCH', { runId: input.runId });
      if (plan.invalidatedReason !== null) return this.#reject('PLAN_INVALIDATED', { invalidatedReason: plan.invalidatedReason });
      const again = this.#dispatchPrecheck(input.runId, input.taskId, step.route);
      if (again !== null) return this.#reject(again.reason, again.extra);
    }

    // 5. 原子予約（共有プール + モデル固有枠の全窓。1 窓でも不足なら何も書かない）
    // 予約が使う観測の世代を記録する（4b の再確認から予約までに await はない）。起動直前にこれより新しい観測があれば再評価する（R2-1）
    const reservedWith = this.#generationsFor(step.route);
    const attemptId = this.#newId('attempt');
    const reserved = this.#quota.reserve({
      runId: input.runId,
      taskId: input.taskId,
      attemptId,
      route: step.route,
      usagePool: step.usagePool,
      estimate: step.estimate,
      billing: step.billing,
    });
    if (!reserved.ok) return this.#reject('RESERVATION_REJECTED', { reasons: reserved.reasons });
    const reservationId = reserved.reservation.reservationId;

    // 6. 起動クレーム: 再検証 + スロット取得 + attempt / INTENT_RECORDED を同一トランザクションで記録する
    const intentId = this.#newId('intent');
    const routeId = canonicalRouteId(step.route);
    let claim: ReturnType<QuotaReservationManager['claimLaunch']>;
    try {
      claim = this.#quota.claimLaunch({
        reservationId,
        route: step.route,
        usagePool: step.usagePool,
        billing: step.billing,
        attemptId,
        onClaimed: () => {
          // 自身の予約（このクレームで claimed になる）は除いて再検査する
          const again = this.#dispatchPrecheck(input.runId, input.taskId, step.route, reservationId);
          if (again !== null) throw new DispatchAbort(again.reason);
          const at = this.#iso();
          const ordinal = this.#storage.attempts.listByTask(input.taskId).reduce((m, a) => Math.max(m, a.ordinal), 0) + 1;
          this.#storage.attempts.insert({
            attemptId,
            runId: input.runId,
            taskId: input.taskId,
            ordinal,
            routeId,
            status: 'PLANNED',
            reservationStatus: 'held',
            failureKind: null,
            internalRetryCount: 0,
            startedAt: null,
            endedAt: null,
          });
          this.#storage.attempts.update(attemptId, { reservationStatus: 'claimed' });
          this.#storage.dispatchIntents.insert({
            intentId,
            idempotencyKeyHash,
            runId: input.runId,
            taskId: input.taskId,
            attemptId,
            routeId,
            status: 'INTENT_RECORDED',
            externalRunId: null,
            createdAt: at,
            updatedAt: at,
          });
          // R8-2: この意図を記録したライター（フェンス付き・同じトランザクション）。外部起動の前にリースを失った場合に、
          // 新しいライターが「起動されていない」ことを証明するための記録
          this.#launchStages?.recordIntentStage(intentId, at);
          // AO-012: 計画時プロファイル（種別・難易度・危険度・モード・ルート）を同じトランザクションで固定する。確定記録が再起動後も難易度を引き継ぐため。
          this.#analytics?.insertProfile({
            attemptId,
            runId: input.runId,
            taskId: input.taskId,
            kind: plan.kind,
            complexity: plan.complexity,
            implementationLoad: plan.implementationLoad,
            risk: plan.risk,
            mode: plan.mode,
            reviewRequired: plan.review,
            routeId,
            providerInstanceId: allowListedId(step.route.providerInstanceId),
            modelId: allowListedId(step.route.modelId),
            reasoningEffort: ReasoningEffortSchema.safeParse(step.route.reasoningEffort).success ? (step.route.reasoningEffort as ReasoningEffort) : null,
            tier: step.tier,
            recordedAt: at,
          });
          // R1-5 / R1-9 / R2-1: 要求ルート・プロバイダー/モデル指紋・権限モード・要求フィンガープリントを同一トランザクションで永続化する。
          const pmId = canonicalProviderModelId(step.route.providerInstanceId, step.route.modelId);
          this.#storage.checkpoints.insert({
            checkpointId: this.#newId('checkpoint'),
            runId: input.runId,
            taskId: input.taskId,
            reason: DISPATCH_EXPECTATION_REASON,
            fromMode: null,
            toMode: null,
            summary: `intent=${intentId} attempt=${attemptId} route=${routeId} pm=${pmId} routeLabel=${step.routeId} runtimeMode=${plan.requestedRuntimeMode ?? 'none'} fp=${requestFp}`,
            createdAt: at,
          });
          this.#advanceRun(input.runId, 'RESERVED');
        },
      });
    } catch (error) {
      // クレーム全体はロールバック済み（予約は held のまま）。未起動確定として明示解放する
      this.#releaseIfHeld(reservationId, 'dispatch-aborted');
      if (error instanceof DispatchAbort) return this.#reject(error.reason);
      // 競合で同一冪等キーが先に確定していた場合も要求一致を検証し、異なれば衝突拒否する（R1-9）
      const raced = this.#storage.dispatchIntents.getByIdempotencyKeyHash(idempotencyKeyHash);
      if (raced !== null) {
        return this.#idempotentReplayOrConflict(raced, input, requestFp);
      }
      throw error;
    }
    if (!claim.ok) {
      this.#releaseIfHeld(reservationId, 'claim-rejected');
      return this.#reject('CLAIM_REJECTED', { reasons: claim.reasons });
    }

    // 7. コミット済みの outbox の後で外部起動する
    const intent = this.#requireIntent(idempotencyKeyHash);
    let launch: AgentLaunchResult;
    // R4-1: この起動の「起動許可」。await をまたいで Run の停止・取消・計画の失効・プールの plan 変更・意図の取消が起きたら、
    // 取消・停止の側が同期で撤回する（または検査が現在の状態から拒否する）。外部起動の直前の同期検査と、ライブ構成では
    // 外部プロセス起動直前の同期ガード（ソースへ渡す `permission`）が、この許可だけを見て起動の可否を決める。
    const permit: LaunchPermit = {
      runId: input.runId,
      taskId: input.taskId,
      attemptId,
      intentId,
      reservationId,
      idempotencyKeyHash,
      route: step.route,
      usagePool: step.usagePool,
      phase: 'pre-launch',
      revoked: null,
    };
    const permission: LaunchPermission = () => this.#launchDenied(permit, plan);
    // R6-3: この起動（attemptId・予約・ルート）に束縛した、一度きりの起動トークン。発行元はサービスだけが持つ。
    const token = this.#tokenMinter.mint({ attemptId, reservationId, routeId }, permission);
    this.#launchPermits.set(attemptId, permit);
    this.#inflight.add(intentId);
    // R4-3: 記録（bind）の途中で例外が出ても、記録済みの分を必ず破棄できるよう、bind を試みる前に一覧へ入れる。
    const boundSources: ObservingQuotaSource[] = [];
    try {
      // 7a. 起動直前の再検証（R2-1）。予約に使った観測より新しい観測があれば取り込み、予約を再評価する。
      // 再評価できない・満たさない場合は外部起動の前に確定拒否し、予約・スロットを解放する（fail-closed）。
      // 再評価に使った観測の世代は起動（attemptId）ごとにソースへ記録し、起動の最終確認（外部プロセス起動の直前）が
      // 並行する別の呼び出しの観測に隠されず「この予約を評価した観測」と比べられるようにする（R3-1）。
      if (this.#launchSources !== null) {
        let failure: string[] | null;
        let evaluated = new Map<string, number>();
        try {
          ({ failure, evaluated } = await this.#revalidateBeforeLaunch(step.route, step.usagePool, reservationId, reservedWith));
        } catch {
          failure = ['quota-revalidation-error'];
        }
        if (failure !== null) {
          return this.#preLaunchRejected(intent, reservationId, { name: 'QuotaRevalidationFailed', message: failure.join(',') });
        }
        // R4-1: 再検証の await の間に、取消・停止・計画の失効などで許可が撤回されていないか（ここから起動まで await なし）
        const denied = this.#launchDenied(permit, plan);
        if (denied !== null) return this.#preLaunchRejected(intent, reservationId, { name: 'LaunchPermissionRevoked', message: denied });
        try {
          for (const source of (this.#launchSources(step.route) ?? []).filter(isObservingSource)) {
            boundSources.push(source);
            source.bindLaunchObservation?.(attemptId, evaluated.get(quotaSourceKey(source)) ?? 0, token);
          }
        } catch {
          // 外部起動の前に確定した失敗（未起動と証明できる）。記録は finally で破棄する
          return this.#preLaunchRejected(intent, reservationId, { name: 'LaunchBindingFailed', message: 'launch-binding-failed' });
        }
      }
      // R4-1: 外部起動の呼出しの直前の最終確認（await なし）。観測ソースを持たない構成でもここで必ず確認する
      const finalDenied = this.#launchDenied(permit, plan);
      if (finalDenied !== null) return this.#preLaunchRejected(intent, reservationId, { name: 'LaunchPermissionRevoked', message: finalDenied });
      // R8-2: 起動開始マーカーを**フェンス付き**で書く（最終確認から外部起動の呼出しまで await なし）。リースを失った旧ライターはここで
      // `WriterLeaseLostError` になり、起動しない（`launchAttempted: false`）。マーカーが無いまま引き継がれた意図は、新しいライターが
      // 「起動されていない」と証明して解放できる。マーカーを書いた後に引き継がれた意図は、保守的な照合（lookup）に委ねる。
      const markerDenied = this.#markLaunchStarted(intentId);
      if (markerDenied !== null) return this.#preLaunchRejected(intent, reservationId, { name: 'LaunchPermissionRevoked', message: markerDenied });
      permit.phase = 'launching';
      progress.launchAttempted = true;
      try {
        launch = await runner.launch({
          idempotencyKeyHash,
          runId: input.runId,
          taskId: input.taskId,
          attemptId,
          route: step.route,
          providerOptions: step.providerOptions,
          ...(plan.requestedRuntimeMode === null ? {} : { runtimeMode: plan.requestedRuntimeMode }),
          packet,
          isolation: input.isolation ?? 'none',
          workspaceRef: input.workspaceRef ?? null,
        });
      } catch (error) {
        // R1-11: 外部プロセス起動前に確定した拒否は未起動と証明できるため、意図を取消し予約・スロットを解放する。
        if (isPreLaunchRejection(error)) {
          return this.#preLaunchRejected(intent, reservationId, summarizeError(error));
        }
        return this.#launchOutcomeUnknown(intent, reservationId, summarizeError(error));
      }
      progress.launched = true;
    } finally {
      // どの経路で終わっても、記録の破棄・起動中の印・起動許可を片づける（以降の記録処理は await を挟まない）
      for (const source of boundSources) {
        try {
          source.unbindLaunchObservation?.(attemptId);
        } catch {
          // 1 つの破棄の失敗で残りの破棄を止めない
        }
      }
      this.#inflight.delete(intentId);
      this.#launchPermits.delete(attemptId);
    }

    // 8. 起動確認・実行先照合・権限モード照合・決定ログ（不一致なら Run を停止: R1-1 / R1-3）
    try {
      const check = this.#evaluateObservedExecution({
        expectedRouteId: routeId,
        expectedRoute: step.route,
        expectedProviderModelId: canonicalProviderModelId(step.route.providerInstanceId, step.route.modelId),
        expectedRuntimeMode: plan.requestedRuntimeMode,
        observedRoute: launch.observedRoute,
        observedModel: launch.observedModel,
        routeCheck: launch.routeCheck,
        observedRuntimeMode: launch.observedRuntimeMode,
      });
      const reservation = this.#quota.getReservation(reservationId);
      const decision: DecisionRecord = DecisionRecordSchema.parse({
        decisionId: this.#newId('decision'),
        runId: input.runId,
        taskId: input.taskId,
        attemptId,
        decidedAt: this.#iso(),
        policyVersion: plan.policyVersion,
        catalogVersion: plan.catalogVersion,
        weightPreset: plan.weightPreset,
        snapshotIds: reservation?.snapshotIds ?? [],
        planEpochs: reservation?.planEpochs ?? {},
        requested: { routeId: step.routeId, source: plan.requestedRouteId === null ? 'router' : 'user' },
        selected: { planId: plan.candidatePlanId ?? plan.planId, routeIds: [step.routeId], score: plan.score ?? 0 },
        executed: check.unobserved
          ? 'unobserved'
          : {
              routeId: check.executedRouteLabel,
              observedVia: check.mismatch
                ? check.runtimeViolation !== null
                  ? `runner-launch:${check.runtimeViolation}`
                  : 'runner-launch:mismatch'
                : 'runner-launch',
            },
        billingPath: check.mismatch
          ? { class: 'unknown', verification: 'unverified', evidence: [] }
          : {
              class: step.billing.class,
              verification: check.unobserved || step.billing.class === 'unknown' ? 'unverified' : 'verified',
              evidence: [...step.billing.evidence],
            },
        candidates: [],
        exclusions: [],
        outcome: 'selected',
        summary: `kind=${plan.kind} dispatch plan=${plan.planId} step=${step.stepId} executed=${check.unobserved ? 'unobserved' : check.mismatch ? 'mismatch' : 'match'}${check.runtimeViolation === null ? '' : ` runtimeMode=${check.runtimeViolation}`}`,
      });
      const halted = this.#storage.transaction(() => {
        // `externalRunId`（T3 のスレッド ID）は照合・取消のキーなので、信頼境界の例外として生のまま保持する。秘密値ではなく、
        // T3 が発行した識別子だけを前提とする（文字種・長さの検査は `SAFE_THREAD_ID`）。他の観測値は下の照合でラベル化・ハッシュ化される。
        this.#applyIntent(intent, 'DISPATCHED', { externalRunId: launch.externalRunId, startedAt: launch.startedAt });
        this.#quota.markActive(reservationId);
        this.#storage.attempts.update(attemptId, { reservationStatus: 'active' });
        this.#advanceRun(input.runId, 'RUNNING');
        const task = this.#storage.tasks.get(input.taskId);
        if (task !== null && task.status === 'PENDING') this.#storage.tasks.update(input.taskId, { status: 'RUNNING', updatedAt: this.#iso() });
        this.#storage.decisions.insert(decision);
        if (!check.mismatch) return false;
        this.#haltRunForMismatch({
          runId: input.runId,
          taskId: input.taskId,
          attemptId,
          requestedLabel: step.routeId,
          executedLabel: check.executedRouteLabel,
          runtimeViolation: check.runtimeViolation,
        });
        return true;
      });
      return this.#result('dispatch_task', !halted, {
        launched: true,
        reason: halted ? 'ROUTE_MISMATCH_HALTED' : null,
        halted,
        intent: this.#requireIntent(idempotencyKeyHash),
        attempt: this.#storage.attempts.get(attemptId),
        reservation: this.#quota.getReservation(reservationId),
        decision: this.#storage.decisions.get(decision.decisionId),
        externalRunId: launch.externalRunId,
        routeCheck: check.unobserved ? 'unobserved' : check.mismatch ? 'mismatch' : 'match',
      });
    } catch (error) {
      // 起動後の記録に失敗: 起動済みか確定できないものとして扱い、照合まで排他を保持する
      return this.#launchOutcomeUnknown(intent, reservationId, summarizeError(error));
    }
  }

  /**
   * 起動直前の再取得（R1-1 / R2-1）。ルートの使用量ソースを再取得して取り込む（`sink`）。
   * - `ObservingQuotaSource`（ライブ構成）: ソース自身の最小間隔・バックオフで観測を得て、新しい世代を取り込む。
   *   通すのは、観測の**実際の `observedAt`** が最小再取得間隔以内のときだけ（キャッシュ再利用でも実観測時刻から計る）。
   * - それ以外: コーディネーターの最小間隔・バックオフを守って再取得する。取得成功、または最小間隔内で直近の取得が
   *   成功済み（最大でも最小間隔ぶんの古さ）のときだけ通す。
   * 失敗・不正な窓・古い観測・バックオフ中・ソースなしは理由コード（固定文字列）を返す。
   */
  async #refreshForLaunch(route: RouteKey): Promise<string[] | null> {
    const sources = this.#launchSources?.(route) ?? [];
    if (sources.length === 0) return ['quota-source-missing'];
    const reasons: string[] = [];
    const outcomes = await Promise.all(
      sources.map((source) => {
        if (isObservingSource(source)) {
          return this.#observeAndIngest(source).then(
            ({ snapshots }) => ({ source, status: this.#observationTooOld(snapshots) ? ('stale' as const) : ('fetched' as const) }),
            () => ({ source, status: 'failed' as const }),
          );
        }
        return this.#refresher.refresh(source).then(
          (outcome) => ({ source, status: outcome.status }),
          () => ({ source, status: 'failed' as const }),
        );
      }),
    );
    for (const { source, status } of outcomes) {
      if (status === 'fetched') continue;
      if (status === 'skipped-min-interval') {
        const state = this.#refresher.state(source);
        if (state.consecutiveFailures === 0 && state.lastSuccessAt !== null) continue;
      }
      reasons.push(status === 'stale' ? 'quota-observation-stale' : `quota-refresh-${status}`);
    }
    return reasons.length === 0 ? null : [...new Set(reasons)];
  }

  /** ルートの観測ソースについて、いま取り込み済みの世代（予約が使った観測の世代の記録用）。 */
  #generationsFor(route: RouteKey): Map<string, number> {
    const generations = new Map<string, number>();
    for (const source of this.#launchSources?.(route) ?? []) {
      if (isObservingSource(source)) generations.set(quotaSourceKey(source), this.#ingestedGeneration.get(quotaSourceKey(source)) ?? 0);
    }
    return generations;
  }

  /** 観測の実際の観測時刻（最新の窓）が最小再取得間隔より古い・未来のものなら true（キャッシュの再利用を実観測時刻で制限する）。 */
  #observationTooOld(snapshots: readonly PoolSnapshot[]): boolean {
    const nowMs = this.#now().getTime();
    const limitMs = this.#policy.quota.minRefetchIntervalSeconds * 1000;
    const newest = snapshots.reduce((max, snap) => Math.max(max, Date.parse(snap.observedAt)), Number.NEGATIVE_INFINITY);
    const age = nowMs - newest;
    return !(age >= 0 && age <= limitMs);
  }

  /**
   * 起動直前（クレーム後・外部起動の前）の再検証（R2-1）。観測ソースを再度確認し、予約に使った観測より新しい世代
   * （他の呼び出しや課金確認の再観測で得たもの）があれば取り込み、その観測に対して予約を再評価する
   * （全必須窓・安全バッファ・他の予約の控除・プール状態・planEpoch。自身の予約の控除は除く）。
   * 再評価できない・満たさない場合は理由コードを返す（呼び出し側が起動前確定拒否として予約・スロットを解放する）。
   */
  async #revalidateBeforeLaunch(
    route: RouteKey,
    usagePool: UsagePoolBinding,
    reservationId: string,
    reservedWith: ReadonlyMap<string, number>,
  ): Promise<{ failure: string[] | null; evaluated: Map<string, number> }> {
    const sources = (this.#launchSources?.(route) ?? []).filter(isObservingSource);
    for (const source of sources) {
      let observed: { fresh: boolean; snapshots: PoolSnapshot[] };
      try {
        observed = await this.#observeAndIngest(source);
      } catch {
        return { failure: ['quota-refresh-failed'], evaluated: this.#generationsFor(route) };
      }
      if (this.#observationTooOld(observed.snapshots)) return { failure: ['quota-observation-stale'], evaluated: this.#generationsFor(route) };
    }
    // ここから await なし。予約を評価する観測の世代を確定する（起動の最終確認が比べる基準: R3-1）
    const evaluated = this.#generationsFor(route);
    // 予約に使った世代より新しい観測が（この呼び出しでも、並行する他の呼び出しでも）取り込まれていれば再評価する
    const newer = sources.some((source) => {
      const key = quotaSourceKey(source);
      return (evaluated.get(key) ?? 0) > (reservedWith.get(key) ?? 0);
    });
    if (!newer) return { failure: null, evaluated };
    return { failure: this.#reassessReservation(route, usagePool, reservationId), evaluated };
  }

  /** 新しい観測に対して予約を再評価する（同期）。満たさない理由コード、満たせば null。 */
  #reassessReservation(route: RouteKey, usagePool: UsagePoolBinding, reservationId: string): string[] | null {
    const reservation = this.#quota.getReservation(reservationId);
    if (reservation === null || reservation.status !== 'claimed') return ['reservation-not-claimed'];
    const assessment = this.#quota.assessRoute(route, usagePool);
    if (assessment.status !== 'ok') return [assessment.reason];
    const reasons: string[] = [];
    for (const pool of assessment.pools) {
      if (reservation.planEpochs[pool.poolId] !== pool.planEpoch) reasons.push(`epoch-mismatch:${pool.poolId}`);
    }
    const own = new Map(reservation.windows.map((w) => [windowKeyString(windowKeyOf(w)), w.upperPercent]));
    for (const w of assessment.windows) {
      const upper = own.get(windowKeyString(w.key));
      if (upper === undefined) {
        reasons.push(`estimate-window-uncovered:${w.windowId}`);
        continue;
      }
      // `assessRoute` は自身の（claimed）予約の上側推定を控除済みなので、自身の分を戻してから他の予約だけを控除した残量で判定する
      const reason = windowCapacityReason({ windowId: w.windowId, confidence: w.confidence, effectiveRemaining: w.effectiveRemaining + upper }, upper, this.#policy.quota);
      if (reason !== null) reasons.push(reason);
    }
    return reasons.length === 0 ? null : [...new Set(reasons)];
  }

  /** 予約前・クレーム内で共通の起動可否検査。null なら起動してよい。 */
  #dispatchPrecheck(
    runId: string,
    taskId: string,
    route: RouteKey,
    ownReservationId: string | null = null,
  ): { reason: DispatchRejectCode; extra?: Record<string, unknown> } | null {
    const run = this.#storage.runs.get(runId);
    if (run === null) return { reason: 'RUN_NOT_FOUND' };
    if (this.#isHalted(runId)) return { reason: 'RUN_HALTED_ROUTE_MISMATCH' };
    if (!isDispatchableRunStatus(run.status)) return { reason: 'RUN_NOT_DISPATCHABLE', extra: { runStatus: run.status } };
    const task = this.#storage.tasks.get(taskId);
    if (task === null || task.runId !== runId) return { reason: 'TASK_NOT_FOUND' };
    if (!isDispatchableTaskStatus(task.status)) return { reason: 'TASK_NOT_DISPATCHABLE', extra: { taskStatus: task.status } };
    const attempts = this.#storage.attempts.listByTask(taskId);
    if (
      attempts.some((a) => a.endedAt === null || isUnresolvedReservationStatus(a.reservationStatus)) ||
      this.#unresolvedIntentsFor((i) => i.taskId === taskId).length > 0 ||
      this.#storage.quota
        .listReservationsByStatus(['held', 'claimed', 'active', 'unknown_outcome'])
        .some((r) => r.taskId === taskId && r.reservationId !== ownReservationId)
    ) {
      return { reason: 'TASK_HAS_UNRESOLVED_ATTEMPT' };
    }
    const budget = evaluateRetryBudget(attempts, { route, internalRetryCount: 0, replanCount: run.replanCount }, this.#policy);
    if (!budget.allowed) return { reason: 'RETRY_LIMIT_EXCEEDED', extra: { budget } };
    return null;
  }

  /**
   * 起動開始マーカーを書く（フェンス付き・同期）。書けたら null。意図がもう `INTENT_RECORDED` でない（別の照合が取消した）なら固定コード
   * `intent-not-owned`（起動しない）。リースの喪失・非保持は例外（`WriterLeaseLostError` 等）のまま呼出し元へ伝える（何も書かれない）。
   * 段階マーカーを扱えないストレージでは何もしない（再起動照合は常に保守的になる）。
   */
  #markLaunchStarted(intentId: string): string | null {
    if (this.#launchStages === null) return null;
    try {
      this.#launchStages.markLaunchStarted(intentId, this.#iso());
      return null;
    } catch (error) {
      if (error instanceof IntentNotLaunchableError) return 'intent-not-owned';
      throw error;
    }
  }

  /** 応答喪失: 意図を `UNKNOWN_OUTCOME`、予約を `unknown_outcome` にする。予約・スロット・タスク排他は解放しない。 */
  #launchOutcomeUnknown(intent: DispatchIntentRecord, reservationId: string, error: { name: string; message: string }): MochiyaToolResult {
    this.#storage.transaction(() => {
      const current = this.#requireIntent(intent.idempotencyKeyHash);
      if (current.status === 'INTENT_RECORDED' || current.status === 'DISPATCHED') this.#applyIntent(current, 'UNKNOWN_OUTCOME', {});
      const r = this.#quota.getReservation(reservationId);
      if (r !== null && r.status === 'claimed') {
        this.#quota.markUnknownOutcome(reservationId);
        this.#storage.attempts.update(intent.attemptId, { reservationStatus: 'unknown_outcome' });
      }
      this.#controller.recordCheckpoint({
        runId: intent.runId,
        taskId: intent.taskId,
        reason: 'launch-outcome-unknown',
        summary: `attempt ${intent.attemptId}: launch outcome unknown; reservation and slot retained until reconciliation`,
      });
    });
    return this.#reject('LAUNCH_OUTCOME_UNKNOWN', {
      launched: false,
      intent: this.#requireIntent(intent.idempotencyKeyHash),
      attempt: this.#storage.attempts.get(intent.attemptId),
      reservation: this.#quota.getReservation(reservationId),
      error,
      nextAction: 'reconcile',
    });
  }

  /** 起動前確定拒否（外部プロセス未起動）: 意図を CANCELLED にし、予約とスロットを解放する（R1-11）。 */
  #preLaunchRejected(intent: DispatchIntentRecord, reservationId: string, error: { name: string; message: string }): MochiyaToolResult {
    this.#finalizePreLaunch(intent, reservationId, error.name);
    return this.#reject('PRE_LAUNCH_REJECTED', {
      launched: false,
      intent: this.#requireIntent(intent.idempotencyKeyHash),
      attempt: this.#storage.attempts.get(intent.attemptId),
      reservation: this.#quota.getReservation(reservationId),
      error,
    });
  }

  /**
   * 未起動と確定した意図の後始末（冪等）。意図が `INTENT_RECORDED` なら CANCELLED、予約が held / claimed なら解放し
   * （スロットも解放される）、チェックポイントを残す。`cancelRun` が撤回済みの起動中の意図を確定させるときにも使う（R4-1）。
   */
  #finalizePreLaunch(intent: DispatchIntentRecord, reservationId: string | null, errorName: string, checkpointReason = 'pre-launch-rejected'): void {
    this.#storage.transaction(() => {
      const current = this.#requireIntent(intent.idempotencyKeyHash);
      if (current.status === 'INTENT_RECORDED') {
        this.#applyIntent(current, 'CANCELLED', {});
      }
      const r = reservationId === null ? null : this.#quota.getReservation(reservationId);
      if (reservationId !== null && r !== null && (r.status === 'held' || r.status === 'claimed')) {
        this.#quota.release(reservationId, 'pre-launch-rejected');
        this.#storage.attempts.update(intent.attemptId, { reservationStatus: 'released' });
      }
      this.#controller.recordCheckpoint({
        runId: intent.runId,
        taskId: intent.taskId,
        reason: checkpointReason,
        summary: `attempt ${intent.attemptId}: pre-launch rejection confirmed (${errorName}); reservation and slot released`,
      });
    });
  }

  /**
   * 前のライターが起動クレームまで記録して外部起動の前にリースを失った意図を、「起動されていない」と証明して解放する（R8-2）。
   * 証明の条件は `LaunchStageStorage.classifyIntentLaunchStage` が `prior-writer-no-launch` を返すこと（起動開始マーカーが無く、
   * 記録したライターが自分でなく、自分がリースを保持している）。旧ライターはリースを失った後はマーカーを書けない（フェンス）ので、
   * 起動されることもない。解放するのは意図の取消・予約とスロットの解放・attempt の終了で、タスクは再ディスパッチできる。
   * マーカーがある意図・段階の記録が無い意図は触らない（従来どおり `lookup` による保守的な照合へ）。再起動照合の全体排他の下で呼ぶ。
   */
  #releaseUnlaunchedIntents(): Array<{ intentId: string; attemptId: string; taskId: string }> {
    const stages = this.#launchStages;
    if (stages === null) return [];
    const released: Array<{ intentId: string; attemptId: string; taskId: string }> = [];
    for (const intent of this.#storage.dispatchIntents.listByStatus('INTENT_RECORDED')) {
      if (this.#inflight.has(intent.intentId)) continue;
      this.#storage.transaction(() => {
        // 判定と解放を同じトランザクションで行う（判定の後に状態が変わらない）
        const current = this.#storage.dispatchIntents.getByIdempotencyKeyHash(intent.idempotencyKeyHash);
        if (current === null || current.status !== 'INTENT_RECORDED') return;
        if (stages.classifyIntentLaunchStage(current.intentId) !== 'prior-writer-no-launch') return;
        const reservation = this.#storage.quota
          .listReservationsByStatus(['held', 'claimed'])
          .find((r) => r.attemptId === current.attemptId);
        this.#finalizePreLaunch(current, reservation?.reservationId ?? null, 'prior-writer-no-launch', 'prior-writer-unlaunched-released');
        released.push({ intentId: current.intentId, attemptId: current.attemptId, taskId: current.taskId });
      });
    }
    return released;
  }

  /**
   * 起動許可の確認（R4-1・同期）。起動してよくなければ固定の理由コード、よければ null。
   * 撤回（取消・不一致停止）に加え、現在の永続状態からも判定する（撤回の取りこぼしがあっても fail-closed）:
   * Run の停止・取消・終端 / 計画の失効 / 意図が `INTENT_RECORDED` でない / 予約が `claimed` でない /
   * プールの plan 変更（lifecycle・planEpoch の不一致）/ 最新の永続観測が不正 / 永続化された最新の観測で予約を再評価して
   * 満たさない（必須窓の欠落・鮮度切れ・プールの停止・安全バッファ。R6-2）/ 起動可能ライターのリースの喪失（R6）。
   */
  #launchDenied(permit: LaunchPermit, plan: PlanSnapshot): string | null {
    if (permit.revoked !== null) return permit.revoked;
    // R6: 起動可能ライターのリースを失っていれば（別のプロセスが保持している・ファイルが消された）外部起動しない
    if (this.#leaseLost()) return 'writer-lease-lost';
    // R7-1（多層防御）: DB に保存されたプール定義（必須窓）が、このサービスの設定と違えば起動しない（別の設定のサービスや直接の書換えで
    // 必須窓が弱められた状態で、不足した観測のまま起動しない）。
    if (this.#poolConfigMismatch([permit.usagePool.accountPoolId, ...permit.usagePool.modelScopedPoolIds])) return 'pool-config-mismatch';
    const run = this.#storage.runs.get(permit.runId);
    if (run === null) return 'run-not-found';
    if (this.#isHalted(permit.runId)) return 'run-halted';
    if (!isDispatchableRunStatus(run.status)) return `run-not-dispatchable:${run.status}`;
    if (plan.invalidatedReason !== null) return 'plan-invalidated';
    const intent = this.#storage.dispatchIntents.getByIdempotencyKeyHash(permit.idempotencyKeyHash);
    if (intent === null || intent.status !== 'INTENT_RECORDED') return 'intent-not-owned';
    const reservation = this.#quota.getReservation(permit.reservationId);
    if (reservation === null || reservation.status !== 'claimed') return 'reservation-not-claimed';
    for (const [poolId, epoch] of Object.entries(reservation.planEpochs)) {
      const pool = this.#quota.getPool(poolId);
      if (pool === null) return 'pool-unbound';
      if (pool.lifecycle === 'plan-change-pending' || pool.lifecycle === 'disabled') return 'pool-plan-change-pending';
      if (pool.planEpoch !== epoch) return 'epoch-mismatch';
      // R6-2: 最新の永続観測が不正（schemaStatus invalid）なら、残っている古い窓があっても起動しない
      if (pool.latestSchemaStatus === 'invalid') return 'quota-schema-invalid';
    }
    // R6-2: 予約を、いまの**永続化された**観測（このプロセスのキャッシュではなく DB の最新の窓・プール状態）で再評価する。
    // 同じ DB を開く別の接続が、予約後・起動前に新しい（残量不足・窓なし・不正な）観測を書いていても、その世代を自分は取り込んで
    // いない（ソースのキャッシュが同じ世代を返す）場合の最後の防御。必須窓の欠落・鮮度切れ・プールの停止・安全バッファ
    // （他の予約の控除後）を満たさない、または再評価できなければ起動しない。
    let unmet: string[] | null;
    try {
      unmet = this.#reassessReservation(permit.route, permit.usagePool, permit.reservationId);
    } catch {
      return 'quota-reassessment-error'; // 評価できなければ起動しない（fail-closed）
    }
    if (unmet !== null) return `quota-reassessment-failed:${unmet.join(',')}`;
    return null;
  }

  /**
   * 設定（`models.pools`）にあるプールのうち、永続化された必須窓の構成が設定と一致しないものがあるか。永続化されていない（未登録）場合も
   * 不一致。設定にないプール（モデル固有プールなど）は比較しない。同期。
   */
  #poolConfigMismatch(poolIds: ReadonlyArray<string | null>): boolean {
    if (this.#models === null) return false;
    for (const poolId of poolIds) {
      if (poolId === null) continue;
      const configured = this.#models.pools.find((p) => p.id === poolId);
      if (configured === undefined) continue;
      const persisted = this.#quota.getPool(poolId);
      if (persisted === null) return true;
      const want = [...configured.requiredWindowIds].sort();
      const have = [...persisted.requiredWindowIds].sort();
      if (want.length !== have.length || want.some((id, i) => id !== have[i])) return true;
    }
    return false;
  }

  /** Run の起動中の dispatch の起動許可を同期で撤回する（取消・不一致停止から呼ぶ）。`exceptAttemptId` は撤回しない。 */
  #revokeLaunchPermits(runId: string, reason: string, exceptAttemptId: string | null = null): void {
    for (const permit of this.#launchPermits.values()) {
      if (permit.runId === runId && permit.attemptId !== exceptAttemptId && permit.revoked === null) permit.revoked = reason;
    }
  }

  #releaseIfHeld(reservationId: string, reason: string): void {
    const r = this.#quota.getReservation(reservationId);
    if (r !== null && r.status === 'held') this.#quota.release(reservationId, reason);
  }

  // -------------------------------------------------------------------------
  // 復旧（再起動時の照合）
  // -------------------------------------------------------------------------

  /**
   * 再起動時の照合。未解決の意図を `AgentRunner.lookup` で照合し（起動は一切しない）、確定した意図に合わせて
   * 予約・スロット・attempt の予約状態を進める（完了・失敗は精算、起動済みの取消も精算、照合不能は保持）。
   * また、照合で観測した実ルート・権限モードを希望値と照合し、不一致なら Run を停止する（R1-5）。
   */
  async recoverOnRestart(): Promise<RecoveryResult> {
    // R6: 照合は意図・予約・Run を書き換えるので、起動可能ライターのリースを保持していなければ実行しない（別のライターの起動の途中の
    // 意図を UNKNOWN_OUTCOME に固定してしまう: R6-4）。
    if (this.#leaseLost()) throw new WriterLeaseHeldError();
    // R5: 全体排他。実行中の Run 操作（起動の途中の意図を含む）がすべて終わるまで待ち、照合の間は新しい操作を入口で止める。
    return this.#gate.runExclusive(() => {
      if (this.#leaseLost()) throw new WriterLeaseHeldError();
      return this.#recoverLocked();
    });
  }

  async #recoverLocked(): Promise<RecoveryResult> {
    // R8-2: 外部起動の前に旧ライターがリースを失った（起動マーカーが無い）意図は、照合の前に「未起動」として解放する
    const releasedUnlaunched = this.#releaseUnlaunchedIntents();
    // AO-012: 前回の照合の途中で止まって実績記録が欠けた確定済みの試行を補う
    this.#healExecutionRecords();
    const report = await this.#controller.recoverOnRestart();
    const reservations: Array<{ reservationId: string; from: string; to: string }> = [];
    for (const r of this.#storage.quota.listReservationsByStatus(['claimed', 'active', 'unknown_outcome'])) {
      if (r.attemptId === null) continue;
      const to = this.#syncReservation(r.attemptId);
      if (to !== null && to !== r.status) reservations.push({ reservationId: r.reservationId, from: r.status, to });
    }
    // 照合で完了が確定した attempt は、`report_result` と同じ規則で Task・Run を扱う（証跡が無いので検証待ちとして残す）
    for (const rec of report.reconciliations) {
      if (rec.to === 'RECONCILED_COMPLETED' && rec.from !== 'RECONCILED_COMPLETED') this.#recordReconciledCompletion(rec);
    }
    const haltedRuns = new Set<string>();
    for (const rec of report.reconciliations) {
      if (!rec.found) continue;
      const halted = this.#verifyReconciledExecution({
        runId: rec.runId,
        taskId: rec.taskId,
        attemptId: rec.attemptId,
        expectedRouteId: rec.routeId,
        observedRoute: rec.observedRoute,
        observedModel: rec.observedModel,
        routeCheck: rec.routeCheck,
        observedRuntimeMode: rec.observedRuntimeMode,
        observedVia: 'recovery-lookup',
      });
      if (halted) haltedRuns.add(rec.runId);
    }
    return {
      inspected: report.inspected,
      relaunched: 0,
      reconciliations: redactValue(report.reconciliations.map((rec) => this.#sanitizeReconciliation(rec))) as unknown[],
      reservations,
      haltedRuns: [...haltedRuns],
      releasedUnlaunched,
    };
  }

  /** 復旧の照合結果に含まれる外部観測値（実ルート・部分観測モデル・権限モード）を、返却前に無害化する（R3-2）。 */
  #sanitizeReconciliation(rec: IntentReconciliation): Record<string, unknown> {
    const expectation = this.#readDispatchExpectation(rec.runId, rec.attemptId);
    const allowed = this.#observedIdentifierAllowList(routeFromVerifiedLabel(expectation.routeLabel, rec.routeId));
    const { observedRoute, observedModel, observedRuntimeMode, ...rest } = rec;
    return {
      ...rest,
      observedRoute: observedRoute === null ? null : sanitizeObservedRoute(observedRoute, allowed),
      ...(observedModel === undefined ? {} : { observedModel: observedModel === null ? null : sanitizeObservedRoute(observedModel, allowed) }),
      ...(observedRuntimeMode === undefined
        ? {}
        : { observedRuntimeMode: observedRuntimeMode === null ? null : sanitizeObservedValue(observedRuntimeMode, RUNTIME_MODE_NAMES) }),
    };
  }

  /** 意図の確定状態に予約を合わせる（同一トランザクション）。変更後の予約状態を返す。 */
  #syncReservation(attemptId: string, evidence: RecordEvidence | null = null): QuotaReservationRecord['status'] | null {
    return this.#storage.transaction(() => {
      const reservation = this.#storage.quota.listReservationsByStatus(ReservationStatusSchema.options).find((r) => r.attemptId === attemptId);
      if (reservation === undefined) return null;
      const intent = this.#intentForAttempt(attemptId);
      const attempt = this.#storage.attempts.get(attemptId);
      if (intent === null || attempt === null) return reservation.status;
      const setAttempt = (status: QuotaReservationRecord['status']): void => {
        if (attempt.reservationStatus !== null && this.#storage.attempts.get(attemptId)?.reservationStatus !== status) {
          this.#storage.attempts.update(attemptId, { reservationStatus: status });
        }
      };
      const toActive = (): void => {
        const cur = this.#quota.getReservation(reservation.reservationId);
        if (cur !== null && (cur.status === 'claimed' || cur.status === 'unknown_outcome')) {
          this.#quota.markActive(reservation.reservationId);
          setAttempt('active');
        }
      };
      switch (intent.status) {
        case 'DISPATCHED':
          toActive();
          break;
        case 'RECONCILED_COMPLETED':
        case 'RECONCILED_FAILED':
          toActive();
          if (this.#quota.getReservation(reservation.reservationId)?.status === 'active') {
            this.#quota.settle(reservation.reservationId);
            setAttempt('settled');
          }
          this.#recordExecution(attemptId, evidence);
          break;
        case 'CANCELLED': {
          const status = this.#quota.getReservation(reservation.reservationId)?.status;
          // R1-6: 未起動が積極的に証明された `held` のみを解放する。起動済み・応答喪失経由の取消は消費の可能性があるため精算で控除を保つ。
          if (status === 'held') {
            this.#quota.release(reservation.reservationId, 'cancelled-before-launch');
            setAttempt('released');
          } else {
            toActive();
            if (this.#quota.getReservation(reservation.reservationId)?.status === 'active') {
              this.#quota.settle(reservation.reservationId);
              setAttempt('settled');
            }
          }
          this.#recordExecution(attemptId, evidence);
          break;
        }
        case 'INTENT_RECORDED':
        case 'UNKNOWN_OUTCOME':
          break;
      }
      return this.#quota.getReservation(reservation.reservationId)?.status ?? null;
    });
  }

  // -------------------------------------------------------------------------
  // 5. get_run_status
  // -------------------------------------------------------------------------

  getRunStatus(args: unknown): MochiyaToolResult {
    const input = parseInput('get_run_status', args);
    const run = this.#storage.runs.get(input.runId);
    if (run === null) return this.#result('get_run_status', false, { reason: 'RUN_NOT_FOUND' });
    const tasks = this.#storage.tasks.listByRun(run.runId);
    const taskIds = new Set(tasks.map((t) => t.taskId));
    const attempts = tasks.flatMap((t) => this.#storage.attempts.listByTask(t.taskId));
    const intents = DispatchIntentStatusSchema.options.flatMap((s) => this.#storage.dispatchIntents.listByStatus(s)).filter((i) => i.runId === run.runId);
    const reservations = this.#storage.quota.listReservationsByStatus(ReservationStatusSchema.options).filter((r) => r.runId === run.runId);
    const activeSlots = this.#storage.quota.listSlots('held').filter((s) => taskIds.has(s.taskId));
    return this.#result('get_run_status', true, {
      run,
      halted: this.#isHalted(run.runId),
      tasks,
      attempts,
      dispatchIntents: intents,
      reservations,
      approvals: this.#storage.approvals.listByRun(run.runId),
      decisions: this.#storage.decisions.listByRun(run.runId),
      checkpoints: this.#storage.checkpoints.listByRun(run.runId),
      activeSlots,
      awaitingVerification: this.#awaitingVerification(run.runId, tasks),
      plans: [...this.#plans.values()]
        .filter((p) => p.runId === run.runId)
        .map((p) => ({ planId: p.planId, taskId: p.taskId, outcome: p.outcome, dryRun: p.dryRun, invalidatedReason: p.invalidatedReason })),
    });
  }

  // -------------------------------------------------------------------------
  // 6. report_result
  // -------------------------------------------------------------------------

  /** 結果の報告。意図・予約・Run を進めるので、その Run のロックの下で実行する（R5）。 */
  async reportResult(args: unknown): Promise<MochiyaToolResult> {
    const input = parseInput('report_result', args);
    const refused = this.#writerRefusal('report_result');
    if (refused !== null) return refused;
    return this.#gate.runShared(input.runId, () => this.#reportResultLocked(input));
  }

  #reportResultLocked(input: ToolInput<'report_result'>): MochiyaToolResult {
    this.#assertWriter(); // Run のロックの待ちの間にリースを失い得る（R7-3）
    const attempt = this.#storage.attempts.get(input.attemptId);
    if (attempt === null || attempt.runId !== input.runId || attempt.taskId !== input.taskId) {
      return this.#result('report_result', false, { reason: 'ATTEMPT_NOT_FOUND' });
    }
    const intent = this.#intentForAttempt(input.attemptId);
    const { gate, counts } = evaluateReportedGate(input.outcome, input.evidence?.checks ?? []);

    if (!input.externalTerminationConfirmed) {
      // 未確認の終了は何も終端化しない（予約・スロット・排他を保持して照合を待つ）
      const checkpoint = this.#controller.recordCheckpoint({
        runId: input.runId,
        taskId: input.taskId,
        reason: 'result-unconfirmed',
        summary: `attempt ${attempt.ordinal} reported ${input.outcome} without confirmed termination; awaiting reconciliation`,
      });
      return this.#result('report_result', true, { finalized: false, nextAction: 'await_termination', checkpoint, attempt, intent });
    }
    if (intent === null) return this.#result('report_result', false, { reason: 'INTENT_NOT_FOUND' });
    if (isTerminalDispatchIntentStatus(intent.status) || attempt.endedAt !== null) {
      return this.#reportOnFinalizedAttempt(input, attempt, intent, gate, counts);
    }

    // 分類・終端化から `result-reported` までを 1 つのトランザクションにする。途中で止まると、確定済みの失敗チェックポイントだけが
    // 残り、`replan_task` が旧版の適用済みデータと誤認して再計画できなくなるため（AO-020 R2-1）。
    const finalized = this.#storage.transaction(() => {
      let failure: { kind: FailureKind; nextAction: FailureNextAction | null } | null = null;
      if (input.outcome === 'failed' && intent.status === 'DISPATCHED') {
        const res = this.#controller.classifyAndRecordFailure(input.taskId, input.attemptId, input.failure ?? { status: 'failed' }, { externalTerminationConfirmed: true });
        failure = { kind: res.classification.kind, nextAction: res.nextAction };
      } else {
        this.#storage.transaction(() => {
          const current = this.#requireIntent(intent.idempotencyKeyHash);
          if (input.outcome === 'completed') this.#applyIntent(current, 'RECONCILED_COMPLETED', {});
          else if (input.outcome === 'cancelled') this.#applyIntent(current, 'CANCELLED', {});
          else {
            const kind = classifyFailure(input.failure ?? { status: 'failed' }).kind;
            this.#applyIntent(current, 'RECONCILED_FAILED', { failureKind: kind });
            failure = { kind, nextAction: null };
          }
        });
      }
      const reservationStatus = this.#syncReservation(input.attemptId, recordEvidenceOf(input, gate, counts));

      let approval: unknown = null;
      const checkpoint = this.#storage.transaction(() => {
        if (input.outcome === 'completed') {
          approval = this.#advanceAfterCompletion({ runId: input.runId, taskId: input.taskId, gate }).approval;
        }
        return this.#controller.recordCheckpoint({
          runId: input.runId,
          taskId: input.taskId,
          reason: 'result-reported',
          summary: `attempt ${attempt.ordinal} outcome=${input.outcome} gate=${gate} checks pass=${counts.pass} fail=${counts.fail} notRun=${counts.notRun} reviewed=${input.evidence?.reviewed === true}`,
        });
      });
      return { failure, reservationStatus, approval, checkpoint };
    });
    const { failure, reservationStatus, approval, checkpoint } = finalized;
    return this.#result('report_result', true, {
      finalized: true,
      qualityGate: gate,
      checks: counts,
      failure,
      reservationStatus,
      approval,
      checkpoint,
      attempt: this.#storage.attempts.get(input.attemptId),
      intent: this.#intentForAttempt(input.attemptId),
      run: this.#storage.runs.get(input.runId),
      nextAction: input.outcome === 'completed' ? (gate === 'passed' ? 'none' : 'replan_task') : 'replan_task',
    });
  }

  // -------------------------------------------------------------------------
  // 7. replan_task
  // -------------------------------------------------------------------------

  /** 失敗の分類と再計画。意図・予約・Run・計画を進めるので、その Run のロックの下で実行する（R5）。 */
  async replanTask(args: unknown): Promise<MochiyaToolResult> {
    const input = parseInput('replan_task', args);
    const refused = this.#writerRefusal('replan_task');
    if (refused !== null) return refused;
    return this.#gate.runShared(input.runId, () => this.#replanTaskLocked(input));
  }

  #replanTaskLocked(input: ToolInput<'replan_task'>): MochiyaToolResult {
    this.#assertWriter(); // Run のロックの待ちの間にリースを失い得る（R7-3）
    const attempt = this.#storage.attempts.get(input.attemptId);
    if (attempt === null || attempt.runId !== input.runId || attempt.taskId !== input.taskId) {
      return this.#result('replan_task', false, { reason: 'ATTEMPT_NOT_FOUND' });
    }
    const intent = this.#intentForAttempt(input.attemptId);
    // AO-020: 起動の有無が分からない（応答喪失）attempt は、起動済みの可能性があるので再計画・再起動の根拠にしない。何も書かずに拒否する。
    if (attempt.status === 'UNKNOWN_OUTCOME' || intent?.status === 'UNKNOWN_OUTCOME') {
      return this.#result('replan_task', false, { reason: 'UNKNOWN_OUTCOME_UNRESOLVED', attempt, intent });
    }
    const task = this.#storage.tasks.get(input.taskId);
    if (attempt.endedAt !== null || isTerminalAttemptStatus(attempt.status) || (intent !== null && isTerminalDispatchIntentStatus(intent.status))) {
      return this.#replanFinalizedFailure(input, attempt, intent, task);
    }
    // 自由文 `message` は分類にのみ使われ、永続化・返却されない。
    // 分類・終端化から遷移・適用の印までを 1 つのトランザクションにする（途中で止まると旧版の適用済みデータと誤認されるため。AO-020 R2-1）
    return this.#storage.transaction(() => {
      const res = this.#controller.classifyAndRecordFailure(input.taskId, input.attemptId, input.signal, {
        ...(input.externalTerminationConfirmed === undefined ? {} : { externalTerminationConfirmed: input.externalTerminationConfirmed }),
        ...(input.internalRetryCount === undefined ? {} : { internalRetryCount: input.internalRetryCount }),
        ...(input.nextRoute === undefined ? {} : { nextRoute: input.nextRoute }),
      });
      return this.#applyReplanDecision(input, res, false);
    });
  }

  /**
   * 既に失敗が確定した attempt（照合・`report_result(failed)` で `FAILED` / `RECONCILED_FAILED`）への `replan_task`（AO-020）。
   * 通常の失敗経路と同じ規則（`#applyReplanDecision`）で評価するが、終了済み attempt へ二度目の終端記録はしない。
   *
   * - 対象にできるのは、Task が終端でなく、未解決の attempt が無く、**最新の** attempt が失敗で確定したものだけ
   *   （古い失敗で上限を迂回したり、後続の attempt に影響したりしないため）。それ以外は何も変えずに `ALREADY_FINALIZED` で拒否する。
   * - 同じ attempt への再呼び出しは冪等（`#replanApplied`）: 遷移も計数も二重に行わない。
   */
  #replanFinalizedFailure(
    input: ToolInput<'replan_task'>,
    attempt: AttemptRecord,
    intent: DispatchIntentRecord | null,
    task: TaskRecord | null,
  ): MochiyaToolResult {
    const finalizedOutcome = intent?.status === 'RECONCILED_COMPLETED' ? 'completed' : intent?.status === 'CANCELLED' ? 'cancelled' : attempt.status;
    const reject = (extra: Record<string, unknown> = {}): MochiyaToolResult =>
      this.#result('replan_task', false, { reason: 'ALREADY_FINALIZED', attempt, intent, finalizedOutcome, ...extra });
    if (task === null) return reject();
    const failed = attempt.status === 'FAILED' && intent?.status === 'RECONCILED_FAILED';
    if (!failed) return reject();
    if (this.#latestSettledAttempt(input.runId, task.taskId)?.attemptId !== attempt.attemptId) return reject({ notLatestAttempt: true });
    const applied = this.#replanApplied(attempt);
    if (!applied && isTerminalTaskStatus(task.status)) return reject();
    // 評価（失敗チェックポイントの新規作成を含む）と適用（遷移・印）は 1 つのトランザクションにする。途中で止まると、印が無いのに
    // 失敗チェックポイントだけが残り、旧版の適用済みデータと見分けが付かなくなる（R1-1）。
    return this.#storage.transaction(() => {
      const res = this.#controller.evaluateFinalizedFailure(input.taskId, input.attemptId, {
        ...(input.internalRetryCount === undefined ? {} : { internalRetryCount: input.internalRetryCount }),
        ...(input.nextRoute === undefined ? {} : { nextRoute: input.nextRoute }),
      });
      return this.#applyReplanDecision(input, res, applied);
    });
  }

  /**
   * この attempt の失敗に対する再計画の判断を、既に適用済みか（冪等性の根拠）。次のどちらかなら適用済みとみなす。
   * - 適用時に残す印（`replan-applied`）がある。
   * - 印の無い旧版のデータ（R1-1）: 旧版の `replan_task` は、確認済みの失敗で attempt を終了させ、`finalized=true` の失敗チェックポイントだけを残して
   *   Run を遷移させていた（印は無い）。一方 `report_result(failed)` は同じ失敗チェックポイントに加えて `result-reported` を残すが、遷移はしない。
   *   よって「確定済みの失敗チェックポイントがあり、`result-reported` が無い」attempt は旧版の再計画で処理済みとみなす。
   *   迷う場合は、二重計数より再適用の拒否（印の無い冪等応答）を選ぶ。
   */
  #replanApplied(attempt: AttemptRecord): boolean {
    const prefix = `attempt ${attempt.ordinal} `;
    const own = this.#storage.checkpoints.listByRun(attempt.runId).filter((c) => c.taskId === attempt.taskId && c.summary.startsWith(prefix));
    if (own.some((c) => c.reason === REPLAN_APPLIED_REASON)) return true;
    const legacyReplan = own.some((c) => c.reason.startsWith('failure:') && c.summary.includes('finalized=true'));
    return legacyReplan && !own.some((c) => c.reason === 'result-reported');
  }

  /**
   * 失敗の評価結果（`classifyAndRecordFailure` / `evaluateFinalizedFailure`）を Run・Task へ反映する。通常の失敗経路と、照合で確定した
   * 失敗の経路の共通規則: 入力待ち・要確認は `PAUSED`、確定かつ上限超過は `FAILED`（Task も `FAILED`）、確定した再計画・別ルートは `REPLAN`。
   * `replayed`（適用済み）のときは遷移も印も残さず、評価結果だけを返す（同じ attempt の再呼び出しで計数・遷移を二重に進めない）。
   */
  #applyReplanDecision(input: ToolInput<'replan_task'>, res: FailureRecordResult, replayed: boolean): MochiyaToolResult {
    const reservationStatus = res.finalized ? this.#syncReservation(input.attemptId) : null;

    let runTransition: RunStatus | null = null;
    const halted = this.#isHalted(input.runId);
    const run = this.#requireRun(input.runId);
    const go = (to: RunStatus): void => {
      const current = this.#requireRun(input.runId);
      if (!canTransitionRun(current.status, to)) return;
      this.#controller.transitionRun(input.runId, to);
      runTransition = to;
    };
    if (!replayed) {
      this.#storage.transaction(() => {
        if (!halted && !isTerminalRunStatus(run.status)) {
          if (res.nextAction === 'pause_for_user' || res.nextAction === 'inspect') go('PAUSED');
          else if (res.finalized && !res.budget.allowed) {
            go('FAILED');
            const task = this.#storage.tasks.get(input.taskId);
            if (task !== null && !isTerminalTaskStatus(task.status)) this.#storage.tasks.update(input.taskId, { status: 'FAILED', updatedAt: this.#iso() });
          } else if (res.finalized && (res.nextAction === 'replan' || res.nextAction === 'reroute')) {
            go('REPLAN');
          }
        }
        if (res.finalized) {
          this.#controller.recordCheckpoint({
            runId: input.runId,
            taskId: input.taskId,
            reason: REPLAN_APPLIED_REASON,
            // 適用した時点の上限評価（再利用する失敗チェックポイントは報告時点の評価のまま残るので、ここで実際の判定を残す）。固定語彙のみ。
            summary: `attempt ${res.attempt.ordinal} ${res.classification.kind}; next=${res.nextAction}; runTransition=${runTransition ?? 'none'}; budget=${res.budget.allowed ? 'allowed' : 'exceeded'}; exceeded=${res.budget.exceededLimit ?? 'none'}`,
          });
        }
      });
      // 再計画・別ルート・上限超過の判断は、Run の遷移が起きたか（既に REPLAN 等で遷移できない場合を含む）に関わらず、この Task の古い計画を無効にする（R1-2）
      const pausing = res.nextAction === 'pause_for_user' || res.nextAction === 'inspect';
      if (!pausing && res.finalized && (!res.budget.allowed || res.nextAction === 'replan' || res.nextAction === 'reroute')) {
        this.#invalidatePlans((p) => p.taskId === input.taskId, `replan:${res.classification.kind}`);
      }
    }
    return this.#result('replan_task', true, {
      classification: res.classification,
      finalized: res.finalized,
      retryAllowed: res.retryAllowed,
      nextAction: res.nextAction,
      budget: res.budget,
      reservationStatus,
      runTransition,
      halted,
      checkpoint: res.checkpoint,
      run: this.#storage.runs.get(input.runId),
      ...(replayed ? { replayed: true } : {}),
    });
  }

  // -------------------------------------------------------------------------
  // 8. cancel_run
  // -------------------------------------------------------------------------

  /**
   * Run の取消。その Run のロックの下で実行する（R5）ので、同じ Run の起動の途中の `dispatch_task` は取消の前に完了するか、
   * 取消の後に `RUN_NOT_DISPATCHABLE` で拒否される（取消の途中で新しい起動は始まらない）。
   */
  async cancelRun(args: unknown): Promise<MochiyaToolResult> {
    const input = parseInput('cancel_run', args);
    const refused = this.#writerRefusal('cancel_run');
    if (refused !== null) return refused;
    return this.#gate.runShared(input.runId, () => this.#cancelRunLocked(input));
  }

  async #cancelRunLocked(input: ToolInput<'cancel_run'>): Promise<MochiyaToolResult> {
    this.#assertWriter(); // Run のロックの待ちの間にリースを失い得る（R7-3）
    const run = this.#storage.runs.get(input.runId);
    if (run === null) return this.#result('cancel_run', false, { reason: 'RUN_NOT_FOUND' });
    if (isTerminalRunStatus(run.status)) return this.#result('cancel_run', false, { reason: 'RUN_TERMINAL', runStatus: run.status });

    const cancelled: string[] = [];
    const unresolved: Array<{ intentId: string; status: DispatchIntentStatus; reason: string }> = [];
    // R4-1: 最初の await より前に、この Run で起動準備中の dispatch の起動許可を同期で撤回する。以降に起動の最終確認へ
    // 到達した dispatch は（Run の状態が更新される前でも）外部起動しない。
    this.#revokeLaunchPermits(input.runId, 'run-cancelled');
    for (const intent of this.#unresolvedIntentsFor((i) => i.runId === input.runId)) {
      if (this.#inflight.has(intent.intentId)) {
        // 外部起動の呼出し前（pre-launch）で撤回済みなら未起動と確定しているので、ここで意図・予約・スロットを確定させる。
        // ランナー呼出し中（launching）のものは起動済みか確定できないので、従来どおり未確定として残す。
        const permit = this.#permitForIntent(intent.intentId);
        if (permit !== undefined && permit.phase === 'pre-launch' && permit.revoked !== null) {
          this.#finalizePreLaunch(intent, permit.reservationId, 'LaunchPermissionRevoked');
          cancelled.push(intent.intentId);
        } else {
          unresolved.push({ intentId: intent.intentId, status: intent.status, reason: 'launch-in-flight' });
        }
        continue;
      }
      let externalRunId = intent.externalRunId;
      let observed: 'running' | 'completed' | 'failed' | 'cancelled' | 'unknown' | 'not-found' = intent.status === 'DISPATCHED' ? 'running' : 'unknown';
      let foundExternal = intent.status === 'DISPATCHED' || intent.externalRunId !== null;
      let observedRoute: RouteKey | null = null;
      let observedModel: ObservedModelRef | null | undefined;
      let routeCheck: RouteCheckOutcome | undefined;
      let observedRuntimeMode: string | null | undefined;
      if (this.#runner !== null) {
        try {
          const found = await this.#runner.lookup(intent.idempotencyKeyHash);
          observed = found.found ? found.state : 'not-found';
          if (found.found) foundExternal = true;
          if (found.externalRunId !== null) externalRunId = found.externalRunId;
          observedRoute = found.observedRoute;
          observedModel = found.observedModel;
          routeCheck = found.routeCheck;
          observedRuntimeMode = found.observedRuntimeMode;
        } catch {
          observed = intent.status === 'DISPATCHED' ? 'running' : 'unknown';
        }
        // R7-3: 照合の await の間にリースを失っていたら、以降（照合結果の検証・外部の取消・意図の確定）へ進まない
        this.#assertWriter();
      }
      // R1-5 / R2-1: 取消時の照合でも実ルート・部分観測モデル・権限モード不一致を検知・記録する
      if (foundExternal) {
        this.#verifyReconciledExecution({
          runId: intent.runId,
          taskId: intent.taskId,
          attemptId: intent.attemptId,
          expectedRouteId: intent.routeId,
          observedRoute,
          observedModel,
          routeCheck,
          observedRuntimeMode,
          observedVia: 'cancel-lookup',
        });
      }
      let target: DispatchIntentStatus | null = null;
      if (observed === 'completed') target = 'RECONCILED_COMPLETED';
      else if (observed === 'failed') target = 'RECONCILED_FAILED';
      else if (observed === 'cancelled') target = 'CANCELLED';
      else if (observed === 'running' && externalRunId !== null && this.#runner !== null) {
        // 外部の取消は副作用なので、リースを失っていれば呼ばない（新しいライターが照合する）
        this.#assertWriter();
        try {
          await this.#runner.cancel(externalRunId);
          target = 'CANCELLED';
        } catch {
          unresolved.push({ intentId: intent.intentId, status: intent.status, reason: 'cancel-failed' });
        }
      } else {
        // 照合できない（未発見・不明）: 起動されていない証拠がないため確定させず、排他と予約を保持する
        unresolved.push({ intentId: intent.intentId, status: intent.status, reason: `unreconciled:${observed}` });
      }
      this.#assertWriter();
      if (target !== null) {
        const t = target;
        this.#storage.transaction(() => {
          const current = this.#requireIntent(intent.idempotencyKeyHash);
          if (!isTerminalDispatchIntentStatus(current.status)) {
            this.#applyIntent(current, t, {
              externalRunId: externalRunId ?? undefined,
              launchedConfirmed: foundExternal,
              ...(t === 'RECONCILED_FAILED' ? { failureKind: 'unknown' as const } : {}),
            });
          }
        });
        this.#syncReservation(intent.attemptId);
        cancelled.push(intent.intentId);
      }
    }

    const released: string[] = [];
    for (const r of this.#storage.quota.listReservationsByStatus(['held'])) {
      if (r.runId !== input.runId) continue;
      this.#quota.release(r.reservationId, 'run-cancelled');
      released.push(r.reservationId);
    }
    this.#invalidatePlans((p) => p.runId === input.runId, 'run-cancelled');

    const at = this.#iso();
    const checkpoint = this.#storage.transaction(() => {
      for (const task of this.#storage.tasks.listByRun(input.runId)) {
        if (isTerminalTaskStatus(task.status)) continue;
        const busy = this.#storage.attempts.listByTask(task.taskId).some((a) => a.endedAt === null);
        if (!busy) this.#storage.tasks.update(task.taskId, { status: 'CANCELLED', updatedAt: at });
      }
      this.#storage.runs.updateStatus(input.runId, 'CANCELLED', at);
      return this.#controller.recordCheckpoint({
        runId: input.runId,
        reason: 'run-cancelled',
        summary: `cancelled intents=${cancelled.length} unresolved=${unresolved.length} released reservations=${released.length}${input.reason === undefined ? '' : `; reason=${redactText(input.reason)}`}`,
      });
    });
    const taskIds = new Set(this.#storage.tasks.listByRun(input.runId).map((t) => t.taskId));
    return this.#result('cancel_run', true, {
      runStatus: 'CANCELLED',
      cancelledIntents: cancelled,
      unresolvedIntents: unresolved,
      releasedReservations: released,
      heldSlots: this.#storage.quota.listSlots('held').filter((s) => taskIds.has(s.taskId)).map((s) => s.slotId),
      checkpoint,
    });
  }

  // -------------------------------------------------------------------------
  // 9. get_model_statistics
  // -------------------------------------------------------------------------

  getModelStatistics(args: unknown = {}): MochiyaToolResult {
    const input = parseInput('get_model_statistics', args);
    const minSample = input.minSampleSize ?? this.#minSample;
    const groupBy = input.groupBy ?? 'task-kind';
    const runs: RunRecord[] = input.runId === undefined ? this.#storage.runs.list() : [this.#storage.runs.get(input.runId)].filter((r): r is RunRecord => r !== null);
    interface Row {
      group: string;
      routeId: string;
      attempts: number;
      successes: number;
      failures: number;
      cancelled: number;
      inFlight: number;
      routeMismatches: number;
    }
    const rows = new Map<string, Row>();
    for (const run of runs) {
      const decisions = this.#storage.decisions.listByRun(run.runId);
      const kindByTask = new Map<string, string>();
      for (const d of decisions) {
        const m = KIND_MARKER.exec(d.summary);
        if (m?.[1] !== undefined && !kindByTask.has(d.taskId)) kindByTask.set(d.taskId, m[1]);
      }
      const dispatchByAttempt = new Map(decisions.filter((d) => d.attemptId !== null).map((d) => [d.attemptId as string, d]));
      for (const task of this.#storage.tasks.listByRun(run.runId)) {
        for (const a of this.#storage.attempts.listByTask(task.taskId)) {
          const d = dispatchByAttempt.get(a.attemptId);
          const group = groupBy === 'plan' ? `plan:${d?.selected?.planId ?? 'unknown'}` : (kindByTask.get(task.taskId) ?? 'unknown');
          const routeId = d?.requested.routeId ?? a.routeId ?? 'unknown';
          const key = `${group}\u0000${routeId}`;
          const row = rows.get(key) ?? { group, routeId, attempts: 0, successes: 0, failures: 0, cancelled: 0, inFlight: 0, routeMismatches: 0 };
          row.attempts += 1;
          if (a.status === 'SUCCEEDED') row.successes += 1;
          else if (a.status === 'FAILED') row.failures += 1;
          else if (a.status === 'CANCELLED') row.cancelled += 1;
          else row.inFlight += 1;
          if (d !== undefined && typeof d.executed === 'object' && d.executed.routeId !== d.requested.routeId) row.routeMismatches += 1;
          rows.set(key, row);
        }
      }
    }
    const statistics = [...rows.values()]
      .sort((a, b) => a.group.localeCompare(b.group) || a.routeId.localeCompare(b.routeId))
      .map((r) => {
        const sampleSize = r.successes + r.failures;
        return { ...r, sampleSize, successRate: sampleSize === 0 ? null : Math.round((r.successes / sampleSize) * 1000) / 1000, lowConfidence: sampleSize < minSample };
      });
    const analytics = this.#analytics;
    const records = (analytics?.listExecutionRecords({ ...(input.kind === undefined ? {} : { kind: input.kind }), ...(input.runId === undefined ? {} : { runId: input.runId }) }) ?? []).filter(
      (r) => input.routeId === undefined || r.routeId === input.routeId || routeLabelOf(r) === input.routeId,
    );
    // R1-5: 絞り込みの入力値はそのまま返さない。一致した記録の正規ルート ID（DB に保存された許可リスト済みの値）か、固定の `unmatched` だけを出す
    const matchedRouteIds = [...new Set(records.map((r) => r.routeId ?? routeLabelOf(r)).filter((id): id is string => id !== null))].sort();
    const routeFilter = input.routeId === undefined ? null : matchedRouteIds.length === 0 ? STATS_FILTER_UNMATCHED : matchedRouteIds.join(',');
    const runFilter = input.runId === undefined ? null : runs.length === 0 ? STATS_FILTER_UNMATCHED : input.runId;
    const history = input.includePolicyHistory === true ? this.#policyHistoryView() : null;
    return this.#result('get_model_statistics', true, {
      groupBy,
      minSampleSize: minSample,
      runsConsidered: runs.length,
      statistics,
      note: '成功率は同一グループ（タスク種別または計画）× ルート内の確定試行（成功 + 失敗）を母数とする。母数が minSampleSize 未満は低信頼。難易度の異なる集団を単純比較しない。',
      // AO-012: 実績記録（確定した試行ごと）に基づく層別統計。`statistics`（上記）は従来どおり。
      records: { total: records.length },
      strata: stratifyRecords(records, { minSampleSize: minSample }),
      statisticsMethod: {
        stratification: 'taskKind × complexityBand(low=1-2, medium=3, high=4-5, unknown) × route。難易度の異なる層は合算しない。',
        successRate: 'Wilson スコア区間（95%）。母数 = 成功 + 失敗（取消・検証待ちは除く）。',
        consumption: '窓（pool/window）ごとに、予測（期待値・上側の平均）と観測（平均・中央値・標準偏差・最小・最大）を % ポイントで併記。API 定価換算（USD）は別の項目。',
        attribution: "観測は使用枠の観測差分（aggregate-delta）で、並列・管理外の消費と分離できない。'inseparable-consumption' は集計差分を含むことを示す。",
        flags: ['insufficient-sample', 'inseparable-consumption'],
        filters: { kind: input.kind ?? null, routeId: routeFilter, runId: runFilter },
      },
      ...(history === null ? {} : { policyHistory: history }),
    });
  }

  // -------------------------------------------------------------------------
  // 10. assess_review
  // -------------------------------------------------------------------------

  /** 独立レビューの指摘を仕分け、次の行動を返す（AO-031）。何も保存しない。回数は呼出し側の申告に従う。 */
  assessReview(args: unknown): MochiyaToolResult {
    const input = parseInput('assess_review', args);
    return this.#result('assess_review', true, {
      ...decideReview({ round: input.round, maxRounds: maxReviewRounds(this.#policy), findings: input.findings }),
      note: '止めるのは製品コードの後退・安全性の違反・データ破損・受入条件の未達と、CI 失敗だけ。独立レビューの要否と承認ゲートは変えない。回数は呼出し側の申告で、記録・強制はしない。',
    });
  }

  /** ポリシー調整履歴（版の降順）。各版に、直前の版から変わったセクション名を付ける。値そのものは持たない。 */
  #policyHistoryView(): Array<Record<string, unknown>> {
    const entries = this.#analytics?.listPolicyHistory(50) ?? [];
    return entries.map((entry, i) => {
      const previous = entries[i + 1];
      return {
        version: entry.version,
        policyVersion: entry.policyVersion,
        // 表示は先頭 12 桁。長い 16 進列は返却時の伏せ字化（`LONG_HEX`）の対象になるため、完全なハッシュは DB にだけ残す
        policyHash: entry.policyHash.slice(0, 12),
        tuningHash: entry.tuningHash === null ? null : entry.tuningHash.slice(0, 12),
        recordedAt: entry.recordedAt,
        changedSections: previous === undefined ? null : changedSections(previous.sections, entry.sections),
        tuningChanged: previous === undefined ? null : previous.tuningHash !== entry.tuningHash,
      };
    });
  }

  // -------------------------------------------------------------------------
  // 内部ヘルパー
  // -------------------------------------------------------------------------

  // -------------------------------------------------------------------------
  // 実績・ポリシー調整履歴（AO-012）
  // -------------------------------------------------------------------------

  /**
   * 有効ポリシー（とモデル設定の調整入力）の指紋が直近の記録と異なるときだけ、`policy_history` に新しい版を追記する。
   * リースを保持していない間は書かない。履歴は補助的な証跡なので、追記の失敗（リース競合を含む）でサービスの起動を止めない。
   */
  #recordPolicyHistory(): void {
    if (this.#analytics === null || this.#leaseLost()) return;
    try {
      this.#analytics.recordPolicyIfChanged({ ...fingerprintPolicy(this.#policy, this.#models), recordedAt: this.#iso() });
    } catch {
      // 追記は次回の起動で再試行される（同じ指紋なら重複しない）
    }
  }

  /**
   * 確定した試行の実績記録を追記する（呼び出し側のトランザクションの内側で呼ぶ。冪等）。
   * - 記録が無ければ、試行・計画時プロファイル・予約・証跡から作って追記する（一度も起動されていない取消は記録しない）。
   * - 記録が既にあれば何も追記しない。ただし検証待ち（品質ゲート未確定）の記録に、証跡つきの報告が来たときは検証結果を一度だけ反映する。
   */
  #recordExecution(attemptId: string, evidence: RecordEvidence | null): void {
    const analytics = this.#analytics;
    if (analytics === null) return;
    const existing = analytics.getExecutionRecord(attemptId);
    if (existing !== null) {
      // R1-4: 反映できるのは確定した判定（passed / failed）だけ。検証待ち（incomplete / unknown）のままの報告は記録に触れない（一度だけの更新）
      if (evidence !== null && (existing.qualityGate === 'incomplete' || existing.qualityGate === 'unknown') && isConclusiveGate(evidence.gate)) {
        analytics.applyVerification(attemptId, mergeVerificationPatch(existing, evidence));
      }
      return;
    }
    const attempt = this.#storage.attempts.get(attemptId);
    if (attempt === null) return;
    const reservation = this.#storage.quota.listReservationsByStatus(ReservationStatusSchema.options).find((r) => r.attemptId === attemptId) ?? null;
    const record = buildExecutionRecord({ attempt, profile: analytics.getProfile(attemptId), reservation, evidence, now: this.#now() });
    if (record !== null) analytics.insertExecutionRecord(record);
  }

  /**
   * 記録が欠けている確定済みの試行を補う（起動時の照合の前に 1 回）。Controller の照合は意図・試行を自分のトランザクションで終端化するため、
   * その直後に止まった場合にサービス側の記録が残らない。起動クレームでプロファイルを固定した試行だけが対象（旧データは補わない）。
   */
  #healExecutionRecords(): void {
    const analytics = this.#analytics;
    if (analytics === null) return;
    for (const run of this.#storage.runs.list()) {
      for (const task of this.#storage.tasks.listByRun(run.runId)) {
        for (const attempt of this.#storage.attempts.listByTask(task.taskId)) {
          if (attempt.endedAt === null || analytics.getExecutionRecord(attempt.attemptId) !== null || analytics.getProfile(attempt.attemptId) === null) continue;
          this.#storage.transaction(() => this.#recordExecution(attempt.attemptId, null));
        }
      }
    }
  }

  /**
   * 観測消費が未反映の実績記録に、使用枠の観測差分を一度だけ反映する（`aggregate-delta`）。使用量の取り込み（`get_quota_status` の
   * 再取得・起動直前の再取得）の後に自動で呼ぶ。保留（反映遅延が経過した検証済み観測がまだ無い）の記録はそのまま。反映した件数を返す。
   * リースを保持していなければ何もしない。実績は補助的な証跡なので、ここでの失敗が使用量の取り込みや起動を止めない。
   */
  collectObservedConsumption(): number {
    const analytics = this.#analytics;
    if (analytics === null || this.#leaseLost()) return 0;
    try {
      let reservations: QuotaReservationRecord[] | null = null;
      let drift: UnattributedDriftRecord[] | null = null;
      let attached = 0;
      // R1-6: 保留の記録は確定の古い順にカーソルで最後まで走査する。先頭の固定件数だけを見ると、観測が止まったプールの古い保留が
      // 他のプールの観測可能な記録を（7 日の観測断念まで）塞ぐ。1 回の呼び出しの走査量は OBSERVATION_SCAN_MAX_BATCHES 回分に抑える。
      // R2-2: 上限まで走査して終わったときは続きの位置を次回へ引き継ぎ、末尾まで走査したら先頭へ戻る（大量の保留でも後続が必ず巡ってくる）
      let cursor = this.#observationCursor;
      let reachedEnd = false;
      for (let batchNo = 0; batchNo < OBSERVATION_SCAN_MAX_BATCHES; batchNo += 1) {
        const pending = analytics.listRecordsAwaitingObservation(OBSERVATION_SCAN_BATCH, cursor);
        if (pending.length < OBSERVATION_SCAN_BATCH) reachedEnd = true;
        if (pending.length === 0) break;
        const last = pending[pending.length - 1] as ExecutionRecord;
        cursor = { endedAt: last.endedAt, attemptId: last.attemptId };
        const poolIds = [...new Set(pending.flatMap((r) => r.predicted.map((p) => p.poolId)))];
        const latestWindows = new Map(
          this.#storage.quota.listWindows(poolIds).map((w) => [observationWindowKey(w.poolId, w.windowId, scopeKeyOf(w.appliesToModels)), w] as const),
        );
        reservations ??= this.#storage.quota.listReservationsByStatus(['claimed', 'active', 'settled', 'unknown_outcome']);
        drift ??= this.#storage.quota.listDrift();
        for (const record of pending) {
          const patch = deriveObservation({
            record,
            reflectionLagSeconds: this.#policy.quota.reflectionLagSeconds,
            now: this.#now(),
            latestWindows,
            reservations,
            drift,
          });
          if (patch === null) continue;
          if (this.#storage.transaction(() => analytics.attachObservation(record.attemptId, patch))) attached += 1;
        }
        if (pending.length < OBSERVATION_SCAN_BATCH) break;
      }
      this.#observationCursor = reachedEnd ? undefined : cursor;
      return attached;
    } catch {
      return 0;
    }
  }

  /** 実行先不一致の停止記録があるか（永続化済みのチェックポイントで判定するため再起動後も有効）。 */
  #isHalted(runId: string): boolean {
    return this.#storage.checkpoints.listByRun(runId).some((c) => c.reason === ROUTE_MISMATCH_HALT_REASON);
  }

  /** 永続化された起動時期待値（ルート表示名・プロバイダー/モデル指紋・要求 runtimeMode・要求フィンガープリント）を読み出す。 */
  #readDispatchExpectation(
    runId: string,
    attemptId: string,
  ): { routeLabel: string | null; providerModelId: string | null; runtimeMode: string | null; fp: string | null } {
    const marker = `attempt=${attemptId} `;
    const found = this.#storage.checkpoints.listByRun(runId).find((c) => c.reason === DISPATCH_EXPECTATION_REASON && c.summary.includes(marker));
    if (found === undefined) return { routeLabel: null, providerModelId: null, runtimeMode: null, fp: null };
    const grab = (key: string): string | null => {
      const m = new RegExp(`\\b${key}=([^\\s]+)`).exec(found.summary);
      return m?.[1] ?? null;
    };
    const rm = grab('runtimeMode');
    return {
      routeLabel: grab('routeLabel'),
      providerModelId: grab('pm'),
      runtimeMode: rm === null || rm === 'none' ? null : rm,
      fp: grab('fp'),
    };
  }

  /** 既存冪等キーの再送か衝突かを検証する（R1-9）。同一要求のみ成功、異なる要求は衝突拒否。 */
  #idempotentReplayOrConflict(existing: DispatchIntentRecord, input: ToolInput<'dispatch_task'>, requestFp: string): MochiyaToolResult {
    const expectation = this.#readDispatchExpectation(existing.runId, existing.attemptId);
    const sameTarget = existing.runId === input.runId && existing.taskId === input.taskId;
    const sameFingerprint = expectation.fp === null || expectation.fp === requestFp;
    if (!sameTarget || !sameFingerprint) {
      return this.#reject('IDEMPOTENCY_KEY_CONFLICT', {
        existingIntentId: existing.intentId,
        existingRunId: existing.runId,
        existingTaskId: existing.taskId,
      });
    }
    return this.#result('dispatch_task', true, {
      launched: false,
      duplicate: true,
      reason: 'IDEMPOTENCY_KEY_EXISTS',
      intent: existing,
      attempt: this.#storage.attempts.get(existing.attemptId),
    });
  }

  /**
   * 外部（T3）が観測した識別子のうち平文で永続化・返却してよいものの許可リスト（R3-2）。設定（プロファイル・バインディング・
   * スコープ別名）、保持中の計画のルート（カタログ由来）、期待ルートの識別子、固定語彙（推論強度）だけ。
   */
  #observedIdentifierAllowList(expectedRoute: RouteKey | null): Set<string> {
    const allowed = new Set<string>(EFFORT_LEVELS);
    const add = (...ids: Array<string | undefined>): void => {
      for (const id of ids) if (id !== undefined) allowed.add(id);
    };
    const addRoute = (route: RouteKey | null): void => {
      if (route !== null) add(route.providerInstanceId, route.modelId, route.reasoningEffort);
    };
    if (this.#models !== null) {
      for (const p of this.#models.profiles) add(p.providerInstanceId, p.modelId);
      for (const b of this.#models.bindings) add(b.match.providerInstanceId);
      for (const a of this.#models.scopeAliases) add(a.providerInstanceId, ...a.modelIds);
    }
    for (const plan of this.#plans.values()) for (const step of plan.steps) addRoute(step.route);
    addRoute(expectedRoute);
    return allowed;
  }

  /** 通常起動・再起動照合・取消時照合で共通の実行先／権限モード検証（R1-1 / R1-3 / R1-5 / R2-1 / R2-4）。 */
  #evaluateObservedExecution(params: {
    expectedRouteId: string;
    /** 期待ルート（外部観測値を平文で通してよい識別子の許可リストに加える。復元できなければ null）。 */
    expectedRoute: RouteKey | null;
    expectedProviderModelId: string | null;
    expectedRuntimeMode: string | null;
    observedRoute: RouteKey | null;
    observedModel?: ObservedModelRef | null | undefined;
    routeCheck?: RouteCheckOutcome | undefined;
    observedRuntimeMode?: string | null | undefined;
  }): {
    mismatch: boolean;
    unobserved: boolean;
    routeMismatch: boolean;
    runtimeViolation: string | null;
    parsedObserved: RouteKey | null;
    executedRouteLabel: string;
  } {
    const parsed = params.observedRoute === null ? null : RouteKeySchema.safeParse(params.observedRoute);
    const parsedObserved = parsed !== null && parsed.success ? parsed.data : null;
    const malformedObserved = params.observedRoute !== null && parsedObserved === null;
    const partialModel =
      params.observedModel !== null &&
      params.observedModel !== undefined &&
      typeof params.observedModel.providerInstanceId === 'string' &&
      params.observedModel.providerInstanceId.length > 0 &&
      typeof params.observedModel.modelId === 'string' &&
      params.observedModel.modelId.length > 0
        ? params.observedModel
        : null;
    const partialModelMismatch =
      partialModel !== null &&
      (params.expectedProviderModelId === null
        ? parsedObserved === null
        : canonicalProviderModelId(partialModel.providerInstanceId, partialModel.modelId) !== params.expectedProviderModelId);
    const routeMismatch =
      params.routeCheck === 'mismatched' ||
      malformedObserved ||
      partialModelMismatch ||
      (parsedObserved !== null && canonicalRouteId(parsedObserved) !== params.expectedRouteId);
    const runtimeViolation =
      params.expectedRuntimeMode === null
        ? null
        : runtimeModeViolation({ actual: params.observedRuntimeMode ?? null, requested: params.expectedRuntimeMode });
    const mismatch = routeMismatch || runtimeViolation !== null;
    // R2-4: 完全な observedRoute が存在する場合は、期待値との比較結果が確定するため unobserved にしない。
    const unobserved = !mismatch && parsedObserved === null;
    // R3-2: 決定ログ・チェックポイント・応答へ出るラベルは、外部（T3）が観測した値を生のまま含めない。
    // 許可リストに完全一致する識別子だけ平文、それ以外は不可逆ハッシュ（`obs_<32 hex>`）にする。比較（上の判定）は生の値のまま。
    const allowed = this.#observedIdentifierAllowList(params.expectedRoute);
    const label = (route: { providerInstanceId: string; modelId: string }, suffix: string): string => {
      const safe = sanitizeObservedRoute(route, allowed);
      return `${safe.providerInstanceId}::${safe.modelId}::${suffix}`;
    };
    const executedRouteLabel =
      parsedObserved !== null
        ? label(parsedObserved, sanitizeObservedValue(parsedObserved.reasoningEffort, EFFORT_LEVELS))
        : partialModel !== null
          ? label(partialModel, 'unobserved')
          : params.routeCheck === 'mismatched'
            ? 'mismatched-route'
            : 'invalid-observed-route';
    return { mismatch, unobserved, routeMismatch, runtimeViolation, parsedObserved, executedRouteLabel };
  }

  /** 実行先または権限モード不一致時に Run 停止チェックポイントを永続化し Run を PAUSED にする（トランザクション内で呼ぶ）。 */
  #haltRunForMismatch(params: {
    runId: string;
    taskId: string;
    attemptId: string;
    requestedLabel: string;
    executedLabel: string;
    runtimeViolation: string | null;
  }): void {
    // R4-1: 同じ Run で起動準備中（await 中）の別の dispatch が、停止後に外部起動しないよう、起動許可を同期で撤回する
    this.#revokeLaunchPermits(params.runId, 'run-halted', params.attemptId);
    this.#controller.recordCheckpoint({
      runId: params.runId,
      taskId: params.taskId,
      reason: ROUTE_MISMATCH_HALT_REASON,
      summary: `requested=${params.requestedLabel} executed=${params.executedLabel}${params.runtimeViolation === null ? '' : ` runtimeMode=${params.runtimeViolation}`} attempt=${params.attemptId}; further delegation halted`,
    });
    const current = this.#storage.runs.get(params.runId);
    if (current !== null && canTransitionRun(current.status, 'PAUSED')) {
      this.#storage.runs.updateStatus(params.runId, 'PAUSED', this.#iso());
    }
  }

  /** 再起動照合・取消時照合で観測した実ルート／権限モードを検証し、決定ログ更新と不一致停止を行う（R1-5 / R2-1 / R2-4）。 */
  #verifyReconciledExecution(params: {
    runId: string;
    taskId: string;
    attemptId: string;
    expectedRouteId: string;
    observedRoute: RouteKey | null;
    observedModel?: ObservedModelRef | null | undefined;
    routeCheck?: RouteCheckOutcome | undefined;
    observedRuntimeMode?: string | null | undefined;
    observedVia: 'recovery-lookup' | 'cancel-lookup';
  }): boolean {
    const expectation = this.#readDispatchExpectation(params.runId, params.attemptId);
    const expectedProviderModelId =
      expectation.providerModelId ?? deriveProviderModelFromVerifiedLabel(expectation.routeLabel, params.expectedRouteId);
    const check = this.#evaluateObservedExecution({
      expectedRouteId: params.expectedRouteId,
      expectedRoute: routeFromVerifiedLabel(expectation.routeLabel, params.expectedRouteId),
      expectedProviderModelId,
      expectedRuntimeMode: expectation.runtimeMode,
      observedRoute: params.observedRoute,
      observedModel: params.observedModel,
      routeCheck: params.routeCheck,
      observedRuntimeMode: params.observedRuntimeMode,
    });
    if (check.unobserved && !check.mismatch) return false;
    const requestedLabel = expectation.routeLabel ?? params.expectedRouteId;
    const run = this.#storage.runs.get(params.runId);
    const reservation = this.#storage.quota
      .listReservationsByStatus(ReservationStatusSchema.options)
      .find((r) => r.attemptId === params.attemptId);
    const decision = DecisionRecordSchema.parse({
      decisionId: this.#newId('decision'),
      runId: params.runId,
      taskId: params.taskId,
      attemptId: params.attemptId,
      decidedAt: this.#iso(),
      policyVersion: this.#policy.policyVersion,
      catalogVersion: run?.catalogVersion ?? 'unknown',
      weightPreset: this.#policy.routing.weightPreset,
      snapshotIds: reservation?.snapshotIds ?? [],
      planEpochs: reservation?.planEpochs ?? {},
      requested: { routeId: requestedLabel, source: 'router' },
      selected: null,
      executed: {
        routeId: check.executedRouteLabel,
        observedVia: check.mismatch
          ? check.runtimeViolation !== null
            ? `${params.observedVia}:${check.runtimeViolation}`
            : `${params.observedVia}:mismatch`
          : params.observedVia,
      },
      billingPath: { class: 'unknown', verification: 'unverified', evidence: [] },
      candidates: [],
      exclusions: [],
      outcome: 'selected',
      summary: `reconcile via=${params.observedVia} attempt=${params.attemptId} executed=${check.mismatch ? 'mismatch' : 'match'}${check.runtimeViolation === null ? '' : ` runtimeMode=${check.runtimeViolation}`}`,
    });
    return this.#storage.transaction(() => {
      this.#storage.decisions.insert(decision);
      if (!check.mismatch) return false;
      this.#haltRunForMismatch({
        runId: params.runId,
        taskId: params.taskId,
        attemptId: params.attemptId,
        requestedLabel,
        executedLabel: check.executedRouteLabel,
        runtimeViolation: check.runtimeViolation,
      });
      return true;
    });
  }

  /** Run を正常系の順序で `target` まで前進させる（`PAUSED`・終端・既に先にいる場合は何もしない）。 */
  #advanceRun(runId: string, target: RunStatus): void {
    const goal = RUN_FORWARD.indexOf(target);
    for (let guard = 0; guard < RUN_FORWARD.length; guard += 1) {
      const run = this.#requireRun(runId);
      const position = run.status === 'REPLAN' ? RUN_FORWARD.indexOf('ANALYZED') : RUN_FORWARD.indexOf(run.status);
      if (position < 0 || position >= goal) return;
      const next = RUN_FORWARD[position + 1];
      if (next === undefined) return;
      assertRunTransition(run.status, next);
      this.#storage.runs.updateStatus(runId, next, this.#iso());
    }
  }

  /** この Run が結果の検証承認（G-RESULT）を要するか。メモリ上の計画に加え、永続化された計画判定の危険度でも判定する（再起動後も有効）。 */
  #resultGateRequired(runId: string): boolean {
    if ([...this.#plans.values()].some((p) => p.runId === runId && p.approvalGates.includes('G-RESULT'))) return true;
    return this.#storage.decisions.listByRun(runId).some((d) => PLAN_DECISION_HIGH_RISK.test(d.summary));
  }

  /**
   * 完了が確定した attempt に対する Task / Run の前進。`report_result` と照合経路（起動時の復旧）の共通規則（トランザクション内で呼ぶ）。
   *
   * - 品質ゲートが `passed`（全検査が通過）のときだけ Task を `SUCCEEDED` にし、全 Task が成功なら Run を `VERIFYING` へ進める
   *   （G-RESULT が必要なら承認を要求して `VERIFYING` に留め、不要なら `SUCCEEDED`）。
   * - それ以外（証跡なし・未実行を含む・失敗）は何も進めない。Task は `RUNNING` のまま「検証待ち」として残り、
   *   `report_result(completed, externalTerminationConfirmed: true, evidence)` で後から完了できる。
   */
  #advanceAfterCompletion(params: { runId: string; taskId: string; gate: ReportedGate }): { advanced: boolean; approval: unknown } {
    if (params.gate !== 'passed') return { advanced: false, approval: null };
    const at = this.#iso();
    let approval: unknown = null;
    const task = this.#storage.tasks.get(params.taskId);
    if (task !== null && !isTerminalTaskStatus(task.status)) {
      if (task.status === 'PENDING' || task.status === 'PAUSED') this.#storage.tasks.update(params.taskId, { status: 'RUNNING', updatedAt: at });
      this.#storage.tasks.update(params.taskId, { status: 'SUCCEEDED', updatedAt: at });
    }
    const allDone = this.#storage.tasks.listByRun(params.runId).every((t) => t.status === 'SUCCEEDED');
    const run = this.#storage.runs.get(params.runId);
    if (allDone && run !== null && !this.#isHalted(params.runId)) {
      this.#advanceRun(params.runId, 'VERIFYING');
      if (this.#resultGateRequired(params.runId)) approval = this.#controller.requestApproval({ runId: params.runId, gate: 'G-RESULT', note: 'result verification' });
      else this.#advanceRun(params.runId, 'SUCCEEDED');
    }
    return { advanced: true, approval };
  }

  /**
   * 照合（起動時の復旧）で完了が確定した attempt を、`report_result` と同じ規則で扱う。証跡が無いので品質ゲートは `incomplete`
   * となり、Task・Run は成功にしない（照合だけで成功扱いにしない）。代わりに検証待ちをチェックポイントとして残し、
   * `report_result` で証跡を渡して完了できることを明示する。
   */
  #recordReconciledCompletion(rec: { runId: string; taskId: string; attemptId: string }): void {
    this.#storage.transaction(() => {
      const attempt = this.#storage.attempts.get(rec.attemptId);
      if (attempt === null) return;
      this.#advanceAfterCompletion({ runId: rec.runId, taskId: rec.taskId, gate: 'incomplete' });
      this.#controller.recordCheckpoint({
        runId: rec.runId,
        taskId: rec.taskId,
        reason: RESULT_AWAITING_VERIFICATION_REASON,
        summary: `attempt ${attempt.ordinal} reconciled completed without evidence; task stays RUNNING until report_result(completed, externalTerminationConfirmed:true, evidence) verifies it`,
      });
    });
  }

  /**
   * Task の検証待ちの対象になる attempt（AO-018）。Task が終端でなく、未解決の attempt が無く、**最新の** attempt がこの Run の
   * `SUCCEEDED` のときだけ、その attempt を返す。検証待ちの一覧と、確定済み attempt への再報告の適格性判定で共有する
   * （古い attempt の再報告で、後続の attempt を無視して Task・Run を成功にしないため。R1-1）。
   */
  #verificationCandidate(runId: string, task: TaskRecord): AttemptRecord | null {
    if (isTerminalTaskStatus(task.status)) return null;
    const last = this.#latestSettledAttempt(runId, task.taskId);
    return last !== null && last.status === 'SUCCEEDED' ? last : null;
  }

  /**
   * Task の**最新の** attempt。未解決（未終了）の attempt が無く、最新の attempt がこの Run のものであるときだけ返す。
   * 検証待ち（`#verificationCandidate`）と、確定済みの失敗への `replan_task`（`#replanFinalizedFailure`）で共有する（AO-018 / AO-020）。
   */
  #latestSettledAttempt(runId: string, taskId: string): AttemptRecord | null {
    const attempts = this.#storage.attempts.listByTask(taskId);
    if (attempts.some((a) => a.endedAt === null)) return null;
    const last = attempts.reduce<AttemptRecord | null>((latest, a) => (latest === null || a.ordinal > latest.ordinal ? a : latest), null);
    return last !== null && last.runId === runId ? last : null;
  }

  /**
   * 検証待ちの Task（`#verificationCandidate` を満たすもの）。照合・過去データを問わず導出する。停止中の Run では再報告が
   * 拒否されて実行できないので一覧に出さない（停止の解除が先。R1-2）。
   */
  #awaitingVerification(runId: string, tasks: readonly TaskRecord[]): Array<{ taskId: string; attemptId: string }> {
    if (this.#isHalted(runId)) return [];
    const awaiting: Array<{ taskId: string; attemptId: string }> = [];
    for (const task of tasks) {
      const candidate = this.#verificationCandidate(runId, task);
      if (candidate !== null) awaiting.push({ taskId: task.taskId, attemptId: candidate.attemptId });
    }
    return awaiting;
  }

  /**
   * 既に確定済みの attempt への `report_result`。通常は `ALREADY_FINALIZED` で拒否するが、確定済みの結果が報告と一致する完了
   * （attempt `SUCCEEDED` / 意図 `RECONCILED_COMPLETED`）に限り、取り残された Task・Run を冪等に前進させる（照合で完了が確定したが
   * 検証が済んでいない場合の、明示的な完了手順）。報告が確定済みの結果と食い違う場合は、何も変えずに拒否する。
   */
  #reportOnFinalizedAttempt(
    input: ToolInput<'report_result'>,
    attempt: AttemptRecord,
    intent: DispatchIntentRecord,
    gate: ReportedGate,
    counts: { pass: number; fail: number; notRun: number },
  ): MochiyaToolResult {
    const finalizedOutcome = intent.status === 'RECONCILED_COMPLETED' ? 'completed' : intent.status === 'RECONCILED_FAILED' ? 'failed' : 'cancelled';
    const matches = attempt.status === ATTEMPT_STATUS_FOR_OUTCOME[input.outcome] && finalizedOutcome === input.outcome;
    const reject = (extra: Record<string, unknown> = {}): MochiyaToolResult =>
      this.#result('report_result', false, { reason: 'ALREADY_FINALIZED', intent, attempt, finalizedOutcome, ...extra });
    if (!matches || input.outcome !== 'completed') return reject();
    const run = this.#storage.runs.get(input.runId);
    const task = this.#storage.tasks.get(input.taskId);
    if (run === null || task === null || isTerminalRunStatus(run.status) || isTerminalTaskStatus(task.status)) return reject();
    if (this.#isHalted(input.runId)) return reject({ halted: true });
    // R1-1: 再報告できるのは、検証待ちの対象（最新で、未解決の後続 attempt が無い attempt）だけ
    if (this.#verificationCandidate(input.runId, task)?.attemptId !== attempt.attemptId) return reject({ notLatestAttempt: true });
    if (gate !== 'passed') return reject({ qualityGate: gate, checks: counts, awaitingVerification: true, nextAction: 'report_result_with_passing_evidence' });

    // R1-2: Task・Run の前進・チェックポイント・実績記録の検証結果の反映は 1 つの最外側トランザクションにする。記録の更新が例外になると、
    // Task だけが SUCCEEDED になり記録が検証待ちのまま残る（再報告は ALREADY_FINALIZED）状態を作らず、全体を巻き戻して再報告で完了できる。
    const replay = this.#storage.transaction(() => {
      const approval = this.#advanceAfterCompletion({ runId: input.runId, taskId: input.taskId, gate }).approval;
      const checkpoint = this.#controller.recordCheckpoint({
        runId: input.runId,
        taskId: input.taskId,
        reason: 'result-reported',
        summary: `attempt ${attempt.ordinal} outcome=${input.outcome} gate=${gate} checks pass=${counts.pass} fail=${counts.fail} notRun=${counts.notRun} reviewed=${input.evidence?.reviewed === true} finalized-replay`,
      });
      return { approval, checkpoint, reservationStatus: this.#syncReservation(input.attemptId, recordEvidenceOf(input, gate, counts)) };
    });
    const { approval, checkpoint, reservationStatus } = replay;
    return this.#result('report_result', true, {
      finalized: true,
      replayed: true,
      qualityGate: gate,
      checks: counts,
      failure: null,
      reservationStatus,
      approval,
      checkpoint,
      attempt: this.#storage.attempts.get(input.attemptId),
      intent: this.#intentForAttempt(input.attemptId),
      run: this.#storage.runs.get(input.runId),
      nextAction: 'none',
    });
  }

  #invalidatePlans(match: (p: PlanSnapshot) => boolean, reason: string): void {
    for (const p of this.#plans.values()) if (match(p) && p.invalidatedReason === null) p.invalidatedReason = reason;
  }

  /**
   * 意図と attempt を一緒に遷移する（トランザクション内で呼ぶ）。`INTENT_RECORDED` から完了・失敗へは
   * 起動されていた事実を反映して `DISPATCHED` を経由する（遷移表を飛び越えない）。
   */
  #applyIntent(
    intent: DispatchIntentRecord,
    target: DispatchIntentStatus,
    options: { externalRunId?: string | undefined; startedAt?: string; failureKind?: FailureKind; launchedConfirmed?: boolean },
  ): void {
    if (intent.status === 'INTENT_RECORDED' && (target === 'RECONCILED_COMPLETED' || target === 'RECONCILED_FAILED')) {
      this.#applyIntentStep(intent, 'DISPATCHED', { externalRunId: options.externalRunId });
      this.#applyIntentStep(this.#requireIntent(intent.idempotencyKeyHash), target, options);
      return;
    }
    this.#applyIntentStep(intent, target, options);
  }

  #applyIntentStep(
    intent: DispatchIntentRecord,
    target: DispatchIntentStatus,
    options: { externalRunId?: string | undefined; startedAt?: string; failureKind?: FailureKind; launchedConfirmed?: boolean },
  ): void {
    assertDispatchIntentTransition(intent.status, target);
    const at = this.#iso();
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

  #permitForIntent(intentId: string): LaunchPermit | undefined {
    for (const permit of this.#launchPermits.values()) if (permit.intentId === intentId) return permit;
    return undefined;
  }

  #unresolvedIntentsFor(match: (i: DispatchIntentRecord) => boolean): DispatchIntentRecord[] {
    return UNRESOLVED_DISPATCH_INTENT_STATUSES.flatMap((s) => this.#storage.dispatchIntents.listByStatus(s)).filter(match);
  }

  #intentForAttempt(attemptId: string): DispatchIntentRecord | null {
    for (const status of DispatchIntentStatusSchema.options) {
      const found = this.#storage.dispatchIntents.listByStatus(status).find((i) => i.attemptId === attemptId);
      if (found !== undefined) return found;
    }
    return null;
  }

  #requireIntent(hash: string): DispatchIntentRecord {
    const intent = this.#storage.dispatchIntents.getByIdempotencyKeyHash(hash);
    if (intent === null) throw new Error('dispatch intent not found');
    return intent;
  }

  #requireRun(runId: string): RunRecord {
    const run = this.#storage.runs.get(runId);
    if (run === null) throw new Error('run not found');
    return run;
  }
}

/** 起動クレーム内の再検査で起動を中止する（クレーム全体をロールバックさせる）。 */
class DispatchAbort extends Error {
  readonly reason: DispatchRejectCode;

  constructor(reason: DispatchRejectCode) {
    super(`dispatch aborted: ${reason}`);
    this.name = 'DispatchAbort';
    this.reason = reason;
  }
}

