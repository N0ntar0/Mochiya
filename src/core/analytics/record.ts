/**
 * 確定した試行の実績記録の組み立て（AO-012）。状態の読み取り結果（試行・計画時プロファイル・予約・報告された証跡）から、
 * 永続化する `NewExecutionRecord` を作る純関数。保存先・時刻の取得・トランザクションは呼び出し側（サービス）が持つ。
 */
import type { ExecutionVerificationPatch, NewExecutionRecord } from '../contracts/ports.ts';
import type {
  AttemptProfile,
  AttemptRecord,
  ExecutionOutcome,
  ExecutionRecord,
  QuotaReservationRecord,
  RecordedPrediction,
  RecordedQualityGate,
  RecordedReviewIndependence,
  TestCounts,
} from '../contracts/schemas.ts';
import { scopeKeyOf } from '../quota/cache.ts';
import { redactText } from '../redaction/redact.ts';

/** 報告された検証証跡（`report_result` の `evidence`）から導いた、記録に必要な部分。証跡の無い経路（照合）は `null`。 */
export interface RecordEvidence {
  gate: RecordedQualityGate;
  /** 検査の件数。検査が 1 件も報告されていなければ null。 */
  tests: TestCounts | null;
  reviewed?: boolean | undefined;
  reviewIndependence?: 'independent' | 'non-independent' | undefined;
  rework?: boolean | undefined;
  apiListPriceUsd?: number | undefined;
}

/**
 * 永続化してよい識別子（識別子形式・長さ制限・伏せ字化で変わらない）だけを返す。それ以外は null（記録の失敗にしない）。
 * 空白を含む自由文（人名など）を識別子として保存・表示しないよう、英数字で始まり英数字と `._:@/+-` だけからなる値に限る（AO-012 R2-1）。
 */
export function allowListedId(value: string | null | undefined): string | null {
  if (typeof value !== 'string' || value === '' || value.length > 200 || !/^[A-Za-z0-9][A-Za-z0-9._:@/+-]*$/.test(value)) return null;
  return redactText(value) === value ? value : null;
}

/** 予約の窓別内訳を、予測消費（期待値・上側）と観測差分の基準として記録できる形にする。 */
export function predictionsOf(reservation: QuotaReservationRecord | null): RecordedPrediction[] {
  if (reservation === null) return [];
  return reservation.windows.map((w) => ({
    poolId: w.poolId,
    windowId: w.windowId,
    scopeKey: scopeKeyOf(w.appliesToModels),
    planEpoch: reservation.planEpochs[w.poolId] ?? null,
    expectedPercent: w.expectedPercent,
    upperPercent: w.upperPercent,
    baselineRemainingPercent: w.baselineRemainingPercent,
    baselineObservedAt: w.baselineObservedAt,
    periodResetsAt: w.periodResetsAt,
  }));
}

function outcomeOf(status: AttemptRecord['status']): ExecutionOutcome | null {
  if (status === 'SUCCEEDED') return 'completed';
  if (status === 'FAILED') return 'failed';
  if (status === 'CANCELLED') return 'cancelled';
  return null;
}

function reviewIndependenceOf(evidence: RecordEvidence | null): RecordedReviewIndependence {
  if (evidence === null) return 'unknown';
  if (evidence.reviewIndependence !== undefined) return evidence.reviewIndependence;
  return evidence.reviewed === false ? 'unreviewed' : 'unknown';
}

/** 検証待ちの記録へ反映する検証結果。 */
export function verificationPatchOf(evidence: RecordEvidence): ExecutionVerificationPatch {
  return {
    qualityGate: evidence.gate,
    tests: evidence.tests,
    reviewIndependence: reviewIndependenceOf(evidence),
    rework: evidence.rework === undefined ? 'unknown' : evidence.rework ? 'yes' : 'no',
    apiListPriceUsd: evidence.apiListPriceUsd ?? null,
  };
}

/** 検証結果として反映できる品質ゲート（検証待ちへ戻る値 `incomplete` / `unknown` は反映しない）。 */
export function isConclusiveGate(gate: RecordedQualityGate): gate is 'passed' | 'failed' {
  return gate === 'passed' || gate === 'failed';
}

/**
 * 検証待ち（`incomplete` / `unknown`）の既存記録へ反映する検証結果（R1-3）。再報告で省略された任意の証跡は既存の値を保つ。
 *
 * 併合の規則（**既知の値は上書きしない**。単調に `unknown` / `null` → 既知へだけ進む）:
 * - `reviewIndependence` / `rework`: 既存が `unknown` のときだけ、再報告の明示値で置き換える。省略・既存が既知なら既存を保つ。
 * - `apiListPriceUsd`: 既存が `null` のときだけ、再報告の明示値で置き換える。
 * - `tests`: 再報告が検査を報告していれば（`null` でなければ）それが検証証跡なので置き換える。省略（`null`）なら既存を保つ。
 * - `qualityGate`: 再報告の判定（呼び出し側が `passed` / `failed` のときだけ反映する）。
 */
export function mergeVerificationPatch(existing: ExecutionRecord, evidence: RecordEvidence): ExecutionVerificationPatch {
  const reported = verificationPatchOf(evidence);
  return {
    qualityGate: reported.qualityGate,
    tests: reported.tests ?? existing.tests,
    reviewIndependence: existing.reviewIndependence === 'unknown' ? reported.reviewIndependence : existing.reviewIndependence,
    rework: existing.rework === 'unknown' ? reported.rework : existing.rework,
    apiListPriceUsd: existing.apiListPriceUsd ?? reported.apiListPriceUsd,
  };
}

/**
 * 確定した試行の実績記録を作る。記録しない（null）のは、まだ終了していない試行と、一度も起動されなかった取消
 * （予約を解放しただけで、消費も実行もない）。
 */
export function buildExecutionRecord(input: {
  attempt: AttemptRecord;
  profile: AttemptProfile | null;
  reservation: QuotaReservationRecord | null;
  evidence: RecordEvidence | null;
  now: Date;
}): NewExecutionRecord | null {
  const { attempt, profile, reservation, evidence } = input;
  const outcome = outcomeOf(attempt.status);
  if (outcome === null || attempt.endedAt === null) return null;
  if (outcome === 'cancelled' && attempt.startedAt === null) return null;
  const verification = verificationPatchOf(evidence ?? { gate: 'unknown', tests: null });
  const durationMs = attempt.startedAt === null ? null : Date.parse(attempt.endedAt) - Date.parse(attempt.startedAt);
  return {
    attemptId: attempt.attemptId,
    runId: attempt.runId,
    taskId: attempt.taskId,
    ordinal: attempt.ordinal,
    kind: profile?.kind ?? null,
    complexity: profile?.complexity ?? null,
    implementationLoad: profile?.implementationLoad ?? null,
    risk: profile?.risk ?? null,
    mode: profile?.mode ?? null,
    reviewRequired: profile?.reviewRequired ?? null,
    routeId: profile?.routeId ?? attempt.routeId,
    providerInstanceId: profile?.providerInstanceId ?? null,
    modelId: profile?.modelId ?? null,
    reasoningEffort: profile?.reasoningEffort ?? null,
    tier: profile?.tier ?? null,
    predicted: predictionsOf(reservation),
    outcome,
    failureKind: attempt.failureKind,
    startedAt: attempt.startedAt,
    endedAt: attempt.endedAt,
    durationSeconds: durationMs === null || !Number.isFinite(durationMs) ? null : Math.max(0, durationMs / 1000),
    internalRetryCount: attempt.internalRetryCount ?? 0,
    ...verification,
    recordedAt: input.now.toISOString(),
  } satisfies Omit<ExecutionRecord, 'observed' | 'observedAttribution' | 'observedSource' | 'observedAt' | 'concurrentAttempts' | 'externalDrift'>;
}
