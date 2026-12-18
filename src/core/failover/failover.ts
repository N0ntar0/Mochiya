/**
 * 使用制限時の安全フェイルオーバー（AO-010 / AO-004 §5 / AO-005 §6–8 / REQUIREMENTS §8–10）。
 *
 * - 失敗は `classifyFailure` で保守的に分類する。汎用クラッシュ（`unknown`）を使用枠の枯渇と誤認せず、
 *   フェイルオーバーしない（Run を `PAUSED` にして調査を待つ）。
 * - 外部実行の終了が未確認なら attempt・予約・タスク排他を終端化せず `await_termination` を返す。
 * - `quota_rate_limit` では実枠を再取得し、該当プールを一時除外（`providerBlocked`）してから再ルーティングする。
 *   除外の記録に失敗しても該当プールはルーター除外（HF-7）に必ず含め、同一プールへ再ルーティングしない。
 *   選定された代替計画は、全ステップが `subscription-verified`（または明示許可済みの `paid-api`）かつ
 *   `billingRejectReason === null` であることを二重確認する。`paid-api`（未許可）・`unknown` 課金へは自動退避せず、
 *   作業保全チェックポイントを残して Run を `PAUSED` にする。
 * - リトライ予算は ControllerCore の試行回数・T3 内部再試行回数・`replanCount` の合算で評価する。内部再試行回数は
 *   失敗した attempt に単調非減少で永続化し（再起動後も失われない）、次の attempt 側には重ねて計上しない。
 * - チェックポイント・返却値に生のメッセージ・stderr を含めない（分類の固定ラベルと伏せ字化済みの要約のみ）。
 */
import type { QuotaSource, QuotaStorage } from '../contracts/ports.ts';
import type {
  CheckpointRecord,
  ExecutionPlanCandidate,
  PolicyConfig,
  RouteKey,
  RunStatus,
} from '../contracts/schemas.ts';
import type { ControllerCore, FailureRecordResult } from '../controller.ts';
import { displayRouteId } from '../quota/cache.ts';
import type { QuotaRefreshCoordinator, RefreshOutcome, RouteQuotaAssessment } from '../quota/cache.ts';
import { billingRejectReason } from '../quota/reservation.ts';
import type { QuotaReservationManager } from '../quota/reservation.ts';
import { canonicalRouteId, classifyFailure, evaluateRetryBudget } from '../recovery/failure-classifier.ts';
import type { FailureClassification, FailureSignal, RetryBudgetEvaluation } from '../recovery/failure-classifier.ts';
import { redactText } from '../redaction/redact.ts';
import { routeTask } from '../router/router.ts';
import type { RouteExclusion, RouterResult, RouterRoute, RouterTask, ScoredPlan } from '../router/router.ts';
import { canTransitionRun } from '../state-machine/state-machine.ts';

// ---------------------------------------------------------------------------
// 入出力の型
// ---------------------------------------------------------------------------

/** フェイルオーバーが使う依存（DAG ランナーなど、タスクをまたいで共有する部分）。 */
export interface QuotaFailoverDependencies {
  storage: QuotaStorage;
  policy: PolicyConfig;
  quotaManager: QuotaReservationManager;
  controller: ControllerCore;
  /** 実枠の強制再取得に使う。`quotaSources` と組で与えたときだけ再取得する。 */
  refresher?: QuotaRefreshCoordinator;
  quotaSources?: readonly QuotaSource[];
  now?: () => Date;
}

/** 再ルーティングの候補（ライブカタログ・計画候補・タスク特性）。 */
export interface QuotaFailoverRouting {
  routes: readonly RouterRoute[];
  plans: readonly ExecutionPlanCandidate[];
  routerTask: RouterTask;
  catalogVersion: string;
  weightPreset?: string;
  preferences?: readonly string[];
}

export interface QuotaFailoverInput extends QuotaFailoverDependencies, QuotaFailoverRouting {
  runId: string;
  taskId: string;
  attemptId: string;
  /** 失敗シグナル。自由文は分類にのみ使い、永続化・返却しない。 */
  signal: FailureSignal;
  /** 外部実行の終了を呼び出し元が確認済みか。false なら attempt・予約・排他を保持したまま照合を待つ。 */
  externalTerminationConfirmed: boolean;
  /** 失敗した attempt で実行基盤（T3）側が行った内部再試行回数。attempt に単調非減少で記録して合算する。 */
  internalRetryCount?: number;
  /** レート制限を受けたプール。指定時は一時除外（`providerBlocked`）する。 */
  affectedPoolId: string | null;
}

export type QuotaFailoverPauseReason = 'NO_SAFE_SUBSCRIPTION_POOL';

/** 実枠の再取得結果（状態ラベルのみ。エラー本文は持たない）。 */
export interface QuotaRefreshSummary {
  sourceId: string;
  status: RefreshOutcome['status'] | 'threw';
}

interface FailoverBase {
  classification: FailureClassification;
}

export type QuotaFailoverResult =
  | (FailoverBase & {
      action: 'await_termination';
      /** 暫定記録した失敗（記録できなかった場合は null）。attempt は終了させていない。 */
      failure: FailureRecordResult | null;
    })
  | (FailoverBase & {
      action: 'inspect';
      runStatus: RunStatus;
      failure: FailureRecordResult;
      preservedCheckpoint: CheckpointRecord;
    })
  | (FailoverBase & {
      /** 使用枠以外の失敗（取消・入力待ち・一時障害・テスト失敗・設計失敗）。フェイルオーバーはしない。 */
      action: 'not_quota_failure';
      failure: FailureRecordResult;
    })
  | (FailoverBase & {
      action: 'retry_limit_exceeded';
      runStatus: RunStatus;
      failure: FailureRecordResult;
      budget: RetryBudgetEvaluation;
      preservedCheckpoint: CheckpointRecord;
      blockedPoolId: string | null;
    })
  | (FailoverBase & {
      action: 'reroute';
      failure: FailureRecordResult;
      selectedPlan: ScoredPlan;
      nextRoute: RouteKey;
      preservedCheckpoint: CheckpointRecord;
      budget: RetryBudgetEvaluation;
      blockedPoolId: string | null;
      refreshes: QuotaRefreshSummary[];
      runStatus: RunStatus;
    })
  | (FailoverBase & {
      action: 'paused';
      reason: QuotaFailoverPauseReason;
      failure: FailureRecordResult;
      preservedCheckpoint: CheckpointRecord;
      exclusions: RouteExclusion[];
      /** 代替ルートの予算評価（代替候補が無ければ現行ルート続行での評価）。 */
      budget: RetryBudgetEvaluation;
      blockedPoolId: string | null;
      refreshes: QuotaRefreshSummary[];
      runStatus: RunStatus;
      /** 停止理由の固定ラベル（例: `router-paused`, `unsafe-billing:billing-unknown`）。 */
      details: string[];
    });

// ---------------------------------------------------------------------------
// 補助
// ---------------------------------------------------------------------------

/**
 * 代替計画の課金安全性を二重確認する（Router の HF-2 に加えて独立に検査する）。
 * 全ステップのルートが既知で、`billingRejectReason === null`、かつ `subscription-verified`
 * または `allowPaidApi: true` 下で明示許可された `paid-api` であること。違反は固定ラベルで返す。
 */
export function unsafeBillingReasons(plan: ExecutionPlanCandidate, routes: readonly RouterRoute[], policy: PolicyConfig, now: Date): string[] {
  const byId = new Map(routes.map((r) => [r.routeId, r]));
  const reasons: string[] = [];
  for (const step of plan.steps) {
    const route = byId.get(step.routeId);
    if (route === undefined) {
      reasons.push('unsafe-billing:route-unknown');
      continue;
    }
    const rejected = billingRejectReason(route.billing, policy, now);
    if (rejected !== null) {
      reasons.push(`unsafe-billing:${rejected}`);
      continue;
    }
    const cls = route.billing.class;
    if (!(cls === 'subscription-verified' || (cls === 'paid-api' && policy.allowPaidApi))) {
      reasons.push(`unsafe-billing:class-${cls}`);
    }
  }
  return [...new Set(reasons)];
}

/** 計画の主ステップ（最初の `implement`、無ければ先頭）のルート。 */
function primaryRoute(plan: ExecutionPlanCandidate, routes: readonly RouterRoute[]): RouterRoute | null {
  const step = plan.steps.find((s) => s.role === 'implement') ?? plan.steps[0];
  if (step === undefined) return null;
  return routes.find((r) => r.routeId === step.routeId) ?? null;
}

function toRouteKey(route: RouteKey): RouteKey {
  return { providerInstanceId: route.providerInstanceId, modelId: route.modelId, reasoningEffort: route.reasoningEffort };
}

function currentRunStatus(storage: QuotaStorage, runId: string): RunStatus {
  const run = storage.runs.get(runId);
  if (run === null) throw new Error('run not found');
  return run.status;
}

/** 遷移可能なときだけ Run を `PAUSED` にする（既に PAUSED・終端なら何もしない）。 */
function pauseRun(controller: ControllerCore, storage: QuotaStorage, runId: string): RunStatus {
  const status = currentRunStatus(storage, runId);
  if (status !== 'PAUSED' && canTransitionRun(status, 'PAUSED')) return controller.transitionRun(runId, 'PAUSED').status;
  return status;
}

/** 実枠を強制再取得する。失敗は飲み込み、状態ラベルだけを残す（既存・不明の枠として保守的に評価を続ける）。 */
async function refreshQuota(input: QuotaFailoverDependencies): Promise<QuotaRefreshSummary[]> {
  const refresher = input.refresher;
  if (refresher === undefined || input.quotaSources === undefined) return [];
  const out: QuotaRefreshSummary[] = [];
  for (const source of input.quotaSources) {
    try {
      const outcome = await refresher.refresh(source);
      out.push({ sourceId: redactText(source.sourceId), status: outcome.status });
    } catch {
      out.push({ sourceId: redactText(source.sourceId), status: 'threw' });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// フェイルオーバー本体
// ---------------------------------------------------------------------------

/**
 * 失敗した attempt を記録し、使用制限なら安全な別サブスクプールへの切替を判定する（起動はしない）。
 *
 * 手順:
 * 1. 終了未確認なら失敗を暫定記録するだけで `await_termination`（attempt・予約・排他を保持）。
 * 2. 終了確認済みなら ControllerCore で失敗を確定記録する（内部再試行回数も attempt に永続化）。
 * 3. `unknown` は `inspect`（Run `PAUSED`）、使用枠以外の失敗は `not_quota_failure` を返す。
 * 4. `quota_rate_limit`: 実枠再取得 → 該当プールの一時除外 → 合算リトライ予算の事前評価 → 使用枠の再評価と
 *    再ルーティング → 課金安全性の二重確認 → 代替ルートでの予算評価。通過すれば作業保全チェックポイントを残して
 *    Run を `REPLAN` へ進め `reroute`、どれかが不成立なら `PAUSED`（`NO_SAFE_SUBSCRIPTION_POOL`）。
 */
export async function handleQuotaFailover(input: QuotaFailoverInput): Promise<QuotaFailoverResult> {
  const { controller, storage, policy, runId, taskId, attemptId } = input;
  const now = input.now ?? (() => new Date());
  const classification = classifyFailure(input.signal);
  const internalRetryCount = input.internalRetryCount === undefined ? undefined : Math.max(0, Math.trunc(input.internalRetryCount));
  const recordOptions = internalRetryCount === undefined ? {} : { internalRetryCount };

  // 1. 終了未確認: 分類だけ暫定記録し、終端化しない
  if (!input.externalTerminationConfirmed) {
    let failure: FailureRecordResult | null = null;
    try {
      failure = controller.classifyAndRecordFailure(taskId, attemptId, input.signal, { ...recordOptions, externalTerminationConfirmed: false });
    } catch {
      failure = null;
    }
    return { action: 'await_termination', classification, failure };
  }

  // 2. 終了確認済み: 確定記録（意図が DISPATCHED / 意図なしのときだけ attempt を終了させる）
  const failure = controller.classifyAndRecordFailure(taskId, attemptId, input.signal, { ...recordOptions, externalTerminationConfirmed: true });
  if (!failure.finalized) return { action: 'await_termination', classification, failure };

  // 3. 汎用クラッシュは枯渇とみなさず停止して調査を待つ
  if (classification.kind === 'unknown') {
    const preservedCheckpoint = controller.recordCheckpoint({
      runId,
      taskId,
      reason: 'failover-inspect-unknown',
      summary: `attempt ${failure.attempt.ordinal} failed with unknown cause; no quota exhaustion assumed; work preserved; evidence=${classification.evidence.join(',') || 'none'}`,
    });
    const runStatus = pauseRun(controller, storage, runId);
    return { action: 'inspect', classification, runStatus, failure, preservedCheckpoint };
  }
  if (classification.kind !== 'quota_rate_limit') return { action: 'not_quota_failure', classification, failure };

  // 4a. 実枠の強制再取得（ブロック記録より前に行い、遅延観測でブロックが解除されないようにする）
  const refreshes = await refreshQuota(input);

  // 4b. 該当プールの一時除外。記録（providerBlocked）に失敗しても再ルーティングからは必ず除外し、
  //     同一プールへ戻る経路を残さない（`blockedPoolId` は記録できたときだけ設定する）
  let blockedPoolId: string | null = null;
  const details: string[] = [];
  const excludedPoolIds = input.affectedPoolId === null ? [] : [input.affectedPoolId];
  if (input.affectedPoolId !== null) {
    try {
      input.quotaManager.reportProviderBlocked(input.affectedPoolId, classification.retryAfter);
      blockedPoolId = input.affectedPoolId;
    } catch {
      details.push('affected-pool-block-record-failed');
    }
  }

  // 4c. 合算リトライ予算の事前評価（内部再試行は失敗 attempt に記録済みなので次の attempt には重ねない）
  const run = storage.runs.get(runId);
  if (run === null) throw new Error('run not found');
  const attempts = storage.attempts.listByTask(taskId);
  const precheck = evaluateRetryBudget(attempts, { route: null, replanCount: run.replanCount }, policy);
  if (!precheck.allowed) {
    const preservedCheckpoint = controller.recordCheckpoint({
      runId,
      taskId,
      reason: 'failover-retry-limit-exceeded',
      summary: redactText(`quota failover stopped: ${precheck.reason}; blockedPool=${blockedPoolId ?? 'none'}; work preserved`),
    });
    const runStatus = pauseRun(controller, storage, runId);
    return { action: 'retry_limit_exceeded', classification, runStatus, failure, budget: precheck, preservedCheckpoint, blockedPoolId };
  }

  // 4d. 使用枠の再評価と再ルーティング（失敗ルート・該当プールは HF-7 で除外）
  const at = now();
  const quota = new Map<string, RouteQuotaAssessment>(input.routes.map((r) => [r.routeId, input.quotaManager.assessRoute(r, r.usagePool)]));
  const failedRouteId = failure.attempt.routeId;
  const excludedRouteIds =
    failedRouteId === null
      ? []
      : [...new Set([failedRouteId, ...input.routes.filter((r) => canonicalRouteId(r) === failedRouteId).map((r) => r.routeId)])];
  const routed: RouterResult = routeTask({
    runId,
    taskId,
    attemptId,
    now: at,
    policy,
    catalogVersion: input.catalogVersion,
    task: input.routerTask,
    routes: input.routes,
    plans: input.plans,
    quota,
    activeSlots: input.quotaManager.activeSlotCount(),
    failureExclusions: {
      routeIds: excludedRouteIds,
      poolIds: excludedPoolIds,
    },
    retryBudget: { switchesExhausted: precheck.counts.modelSwitches >= policy.maxModelSwitches },
    ...(input.weightPreset === undefined ? {} : { weightPreset: input.weightPreset }),
    ...(input.preferences === undefined ? {} : { preferences: input.preferences }),
  });
  storage.decisions.insert(routed.decision);

  // 4e. 代替計画の安全確認（課金の二重確認 → 予算）
  const willReplan = canTransitionRun(run.status, 'REPLAN');
  const replanCountAfter = run.replanCount + (willReplan ? 1 : 0);
  let budget: RetryBudgetEvaluation = precheck;
  let budgetExceededAfterRoute = false;
  let nextRoute: RouteKey | null = null;
  const selected = routed.outcome === 'selected' ? routed.selected : null;
  if (selected === null) {
    details.push(`router-${routed.outcome}`);
  } else {
    const unsafe = unsafeBillingReasons(selected.plan, input.routes, policy, at);
    const primary = primaryRoute(selected.plan, input.routes);
    if (unsafe.length > 0) details.push(...unsafe);
    else if (primary === null) details.push('primary-route-unknown');
    else if (failedRouteId !== null && canonicalRouteId(primary) === failedRouteId) details.push('same-route-selected');
    else {
      budget = evaluateRetryBudget(attempts, { route: toRouteKey(primary), replanCount: replanCountAfter }, policy);
      if (budget.allowed) nextRoute = toRouteKey(primary);
      else {
        budgetExceededAfterRoute = true;
        details.push(`budget:${budget.exceededLimit ?? 'exceeded'}`);
      }
    }
  }

  // 4e'. 代替ルート選定後の再試行・切替・REPLAN 上限超過は retry_limit_exceeded で停止
  if (budgetExceededAfterRoute) {
    const preservedCheckpoint = controller.recordCheckpoint({
      runId,
      taskId,
      reason: 'failover-retry-limit-exceeded',
      summary: redactText(`quota failover stopped: ${budget.reason}; blockedPool=${blockedPoolId ?? 'none'}; work preserved`),
    });
    const runStatus = pauseRun(controller, storage, runId);
    return { action: 'retry_limit_exceeded', classification, runStatus, failure, budget, preservedCheckpoint, blockedPoolId };
  }

  // 4f. 安全な代替あり: 作業保全チェックポイント → REPLAN
  if (selected !== null && nextRoute !== null) {
    const preservedCheckpoint = controller.recordCheckpoint({
      runId,
      taskId,
      reason: 'quota-failover-reroute',
      summary: redactText(
        `quota_rate_limit on attempt ${failure.attempt.ordinal}; blockedPool=${blockedPoolId ?? 'none'}; next=${displayRouteId(nextRoute)} plan=${selected.plan.planId}; budget=${budget.reason}; work preserved`,
      ),
    });
    const runStatus = willReplan ? controller.transitionRun(runId, 'REPLAN').status : currentRunStatus(storage, runId);
    return {
      action: 'reroute',
      classification,
      failure,
      selectedPlan: selected,
      nextRoute,
      preservedCheckpoint,
      budget,
      blockedPoolId,
      refreshes,
      runStatus,
    };
  }

  // 4g. 安全な代替なし: 作業を保全して PAUSED（課金・不明経路へ自動退避しない）
  const preservedCheckpoint = controller.recordCheckpoint({
    runId,
    taskId,
    reason: 'failover-paused-no-safe-pool',
    summary: redactText(
      `quota_rate_limit on attempt ${failure.attempt.ordinal}; blockedPool=${blockedPoolId ?? 'none'}; no safe subscription pool (${details.join(', ') || 'none'}); exclusions=${routed.exclusions.length}; work preserved`,
    ),
  });
  const runStatus = pauseRun(controller, storage, runId);
  return {
    action: 'paused',
    reason: 'NO_SAFE_SUBSCRIPTION_POOL',
    classification,
    failure,
    preservedCheckpoint,
    exclusions: routed.exclusions,
    budget,
    blockedPoolId,
    refreshes,
    runStatus,
    details,
  };
}
