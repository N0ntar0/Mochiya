/**
 * 観測消費の導出（AO-012）。確定済みの実績記録に、使用枠の観測差分（起動直前の基準残量 − 確定後の最新の検証済み観測）を
 * 「集計差分（`aggregate-delta`）」として反映する純関数。I/O・時刻を持たない（現在時刻・観測・予約・ドリフトは引数で受ける）。
 *
 * 帰属の原則:
 * - 窓の差分は、その区間に起動していた他の試行・管理外の消費（ドリフト）と分離できない。だから結果は常に `aggregate-delta` であり、
 *   `exact` は作らない。区間に重なった他の試行の数（`concurrentAttempts`）と外部消費の疑い（`externalDrift`）を併記する。
 * - 基準が無い・窓期間やプランの世代が変わった・残量が増えた窓は、観測を作らない（`observedPercent: null`）。
 * - 観測が反映されるまで（確定から反映遅延が経過した検証済み観測が出るまで）は保留（null を返す）。
 */
import type {
  ExecutionRecord,
  QuotaReservationRecord,
  RecordedObservation,
  StoredQuotaWindow,
  UnattributedDriftRecord,
} from '../contracts/schemas.ts';
import type { ExecutionObservationPatch } from '../contracts/ports.ts';
import { scopeKeyOf } from '../quota/cache.ts';

/** 窓の観測が長く出ないとき、残りの窓を観測なしで確定させるまでの待ち時間（秒）。 */
export const OBSERVATION_GIVE_UP_SECONDS = 7 * 24 * 3600;

const EPSILON = 1e-9;

export interface ObservationInput {
  record: ExecutionRecord;
  /** 反映遅延（秒）。確定からこれだけ経った観測だけを根拠にする（予約の反映と同じポリシー値）。 */
  reflectionLagSeconds: number;
  now: Date;
  /** 予測の窓ごとの、最新の保存済み観測（キー: `<poolId>\u0000<windowId>\u0000<scopeKey>`）。 */
  latestWindows: ReadonlyMap<string, StoredQuotaWindow>;
  /** 同じプールの予約（自分を含んでよい。`released` と未起動の `held` は除く）。重なり判定に使う。 */
  reservations: readonly QuotaReservationRecord[];
  drift: readonly UnattributedDriftRecord[];
}

export function observationWindowKey(poolId: string, windowId: string, scopeKey: string): string {
  return `${poolId}\u0000${windowId}\u0000${scopeKey}`;
}

function periodRolledOver(previous: string | null, next: string | null, observedAt: string): boolean {
  if (previous === null || next === null) return false;
  const prev = Date.parse(previous);
  return Date.parse(next) > prev && Date.parse(observedAt) >= prev;
}

function isReflectable(w: StoredQuotaWindow): boolean {
  return w.confidence === 'verified' && w.source !== 'manual' && w.remainingPercent !== null;
}

type WindowDecision =
  | { state: 'pending' }
  | { state: 'unobservable' }
  | { state: 'observed'; observedPercent: number; concurrent: number; drift: boolean };

/**
 * 記録への観測消費の反映内容を導く。まだ決められなければ null（保留）。決められる（または観測が永続的に不可能な）ときは、
 * 一度だけ反映する内容を返す。
 */
export function deriveObservation(input: ObservationInput): ExecutionObservationPatch | null {
  const { record, now } = input;
  const nowMs = now.getTime();
  const settledAtMs = Date.parse(record.endedAt);
  const lagMs = input.reflectionLagSeconds * 1000;
  const giveUp = nowMs - settledAtMs >= OBSERVATION_GIVE_UP_SECONDS * 1000;

  const decisions = record.predicted.map((p): WindowDecision => {
    if (p.baselineRemainingPercent === null || p.baselineObservedAt === null) return { state: 'unobservable' };
    const latest = input.latestWindows.get(observationWindowKey(p.poolId, p.windowId, p.scopeKey));
    // 確定から反映遅延が経った、起動後の検証済み観測が出るまで待つ
    if (latest === undefined || !isReflectable(latest)) return { state: 'pending' };
    const observedMs = Date.parse(latest.observedAt);
    if (observedMs < settledAtMs + lagMs || observedMs <= Date.parse(p.baselineObservedAt)) return { state: 'pending' };
    // プランの世代・窓期間が基準と異なれば、差分は消費ではない
    if (p.planEpoch !== null && latest.planEpoch !== p.planEpoch) return { state: 'unobservable' };
    if (periodRolledOver(p.periodResetsAt, latest.resetsAt, latest.observedAt)) return { state: 'unobservable' };
    const delta = p.baselineRemainingPercent - (latest.remainingPercent as number);
    // 残量の増加（補充・計測の揺れ）は消費として扱えない
    if (delta < -EPSILON) return { state: 'unobservable' };
    const from = Date.parse(p.baselineObservedAt);
    const concurrent = input.reservations.filter((r) => {
      if (r.attemptId === record.attemptId || r.status === 'released' || r.status === 'held' || r.claimedAt === null) return false;
      const uses = r.windows.some((w) => w.poolId === p.poolId && w.windowId === p.windowId && scopeKeyOf(w.appliesToModels) === p.scopeKey);
      if (!uses) return false;
      // 基準観測から最新観測までの区間に、他の試行が（起動済みで）重なっているか
      return Date.parse(r.claimedAt) < observedMs && (r.settledAt === null || Date.parse(r.settledAt) > from);
    }).length;
    const drift = input.drift.some(
      (d) => d.poolId === p.poolId && d.windowId === p.windowId && d.scopeKey === p.scopeKey && Date.parse(d.observedAt) > from && Date.parse(d.observedAt) <= observedMs,
    );
    return { state: 'observed', observedPercent: Math.min(100, Math.max(0, delta)), concurrent, drift };
  });

  if (!giveUp && decisions.some((d) => d.state === 'pending')) return null;

  const observed: RecordedObservation[] = record.predicted.map((p, i) => {
    const d = decisions[i] as WindowDecision;
    return { poolId: p.poolId, windowId: p.windowId, scopeKey: p.scopeKey, observedPercent: d.state === 'observed' ? d.observedPercent : null };
  });
  const seen = decisions.filter((d): d is Extract<WindowDecision, { state: 'observed' }> => d.state === 'observed');
  const anyObserved = seen.length > 0;
  return {
    observed: anyObserved ? observed : [],
    attribution: anyObserved ? 'aggregate-delta' : 'unknown',
    source: anyObserved ? 'quota-window-delta' : 'none',
    observedAt: now.toISOString(),
    concurrentAttempts: Math.max(0, ...seen.map((d) => d.concurrent)),
    externalDrift: seen.some((d) => d.drift),
  };
}
