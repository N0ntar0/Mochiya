/**
 * 実績の統計（AO-012）。確定した実績記録（`ExecutionRecord`）に対する純関数だけで、I/O・時刻・乱数を持たない。
 *
 * 方針（Issue #12 の MUST）:
 * - 難易度の異なる集団を 1 つの単純平均にしない。集計は「タスク種別 × 複雑さの帯」の層ごとに行い、さらにルート別に分ける。
 *   複雑さが不明な記録は専用の `unknown` 帯に分け、既知の帯へ混ぜない。
 * - 母数（`sampleSize`）と不確実性を必ず併記する。成功率は Wilson スコア区間、消費は平均・中央値・散らばり（標準偏差・最小・最大）。
 * - 個別の消費が分離できない集計差分（`aggregate-delta`）は、厳密な消費として扱わず `inseparable-consumption` で明示する。
 * - サブスクの観測消費（% ポイント）と API 定価換算（USD）は別々に集計し、単位を混ぜない。
 */
import type { ConsumptionAttribution, ExecutionRecord, TaskKind } from '../contracts/schemas.ts';

/** 複雑さ（1–5）の帯。層別の最小単位で、帯をまたいだ平均は作らない。 */
export type ComplexityBand = 'low' | 'medium' | 'high' | 'unknown';

/** 複雑さのスコアを帯へ写す（1–2 = low、3 = medium、4–5 = high、不明 = unknown）。 */
export function complexityBandOf(complexity: number | null): ComplexityBand {
  if (complexity === null) return 'unknown';
  if (complexity <= 2) return 'low';
  if (complexity === 3) return 'medium';
  return 'high';
}

export type StatisticsFlag = 'insufficient-sample' | 'inseparable-consumption';

/** Wilson スコア区間の信頼水準（95%）と、それに対応する正規分位点。 */
export const WILSON_LEVEL = 0.95;
const WILSON_Z_95 = 1.959963984540054;

export interface ProportionInterval {
  /** 点推定（成功 / 母数）。 */
  rate: number;
  lower: number;
  upper: number;
  /** 信頼水準（0.95）。 */
  level: number;
}

/**
 * Wilson スコア区間。母数が 0 なら null。小さい母数・0% / 100% でも区間が [0, 1] の外に出ず、Wald 区間のように 0 幅へ潰れない。
 * 信頼水準は 95% 固定。
 */
export function wilsonInterval(successes: number, total: number): ProportionInterval | null {
  const z = WILSON_Z_95;
  if (!Number.isInteger(total) || !Number.isInteger(successes) || total <= 0 || successes < 0 || successes > total) return null;
  const p = successes / total;
  const z2 = z * z;
  const denominator = 1 + z2 / total;
  const center = (p + z2 / (2 * total)) / denominator;
  const margin = (z * Math.sqrt((p * (1 - p)) / total + z2 / (4 * total * total))) / denominator;
  return { rate: p, lower: Math.max(0, center - margin), upper: Math.min(1, center + margin), level: WILSON_LEVEL };
}

export interface SpreadSummary {
  n: number;
  mean: number;
  median: number;
  /** 標本標準偏差（n = 1 なら null）。 */
  stdDev: number | null;
  min: number;
  max: number;
}

/** 数値列の要約。空なら null。 */
export function summarizeSpread(values: readonly number[]): SpreadSummary | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const n = sorted.length;
  const mean = sorted.reduce((sum, v) => sum + v, 0) / n;
  const mid = Math.floor(n / 2);
  const median = n % 2 === 1 ? (sorted[mid] as number) : ((sorted[mid - 1] as number) + (sorted[mid] as number)) / 2;
  const variance = n < 2 ? null : sorted.reduce((sum, v) => sum + (v - mean) ** 2, 0) / (n - 1);
  return { n, mean, median, stdDev: variance === null ? null : Math.sqrt(variance), min: sorted[0] as number, max: sorted[n - 1] as number };
}

/** 窓ごとの消費の要約。予測（予約）と観測は同じ窓・同じ単位（% ポイント）の記録だけで比べる。 */
export interface WindowConsumptionSummary {
  poolId: string;
  windowId: string;
  /** 予測（期待値・上側）の平均。観測の有無に関わらず、この窓を予約した記録すべての平均。 */
  predicted: { n: number; expectedMean: number; upperMean: number };
  /** 観測消費（% ポイント）。観測できた記録だけ。無ければ null。 */
  observed: SpreadSummary | null;
  /** この窓の観測の帰属別の件数。`exact` 以外は個別の消費として分離できない。 */
  attribution: Record<ConsumptionAttribution, number>;
}

export interface OutcomeCounts {
  /** 成功（完了かつ品質ゲート通過）。 */
  succeeded: number;
  /** 失敗（失敗、または完了したが品質ゲート不合格）。 */
  failed: number;
  /** 完了したが品質ゲートが未確定（検証待ち）。成功率の母数に含めない。 */
  unverified: number;
  /** 取消。成功率の母数に含めない。 */
  cancelled: number;
}

export interface ReliabilitySummary {
  /** 成功率の母数（`succeeded + failed`）。 */
  sampleSize: number;
  counts: OutcomeCounts;
  /** 母数が 0 なら null。 */
  successRate: ProportionInterval | null;
}

export interface RouteStatistics extends ReliabilitySummary {
  routeId: string;
  providerInstanceId: string | null;
  modelId: string | null;
  reasoningEffort: string | null;
  durationSeconds: SpreadSummary | null;
  /** 先行試行（再試行）の平均。`ordinal - 1` の平均。 */
  retryMean: number;
  consumption: WindowConsumptionSummary[];
  /** 観測消費の帰属別の記録数（窓ではなく記録単位）。 */
  attributionCounts: Record<ConsumptionAttribution, number>;
  /** 同一窓の他の試行と重なった、または外部消費（ドリフト）が疑われる観測の記録数。 */
  contaminatedObservations: number;
  /** 手直しの有無の内訳。 */
  rework: { yes: number; no: number; unknown: number };
  /** API 定価換算（USD）が明示された記録の要約（% ポイントとは別。無ければ null）。 */
  apiListPriceUsd: SpreadSummary | null;
  flags: StatisticsFlag[];
}

export interface StratumStatistics extends ReliabilitySummary {
  kind: TaskKind | 'unknown';
  complexityBand: ComplexityBand;
  routes: RouteStatistics[];
  flags: StatisticsFlag[];
}

export interface StatisticsOptions {
  /** この母数未満の層・ルートに `insufficient-sample` を付ける。 */
  minSampleSize: number;
}

const EMPTY_ATTRIBUTION = (): Record<ConsumptionAttribution, number> => ({ exact: 0, 'aggregate-delta': 0, unknown: 0 });

/** 記録の結果区分。成功率の母数は `succeeded` と `failed` だけ。 */
export function classifyOutcome(record: Pick<ExecutionRecord, 'outcome' | 'qualityGate'>): keyof OutcomeCounts {
  if (record.outcome === 'cancelled') return 'cancelled';
  if (record.outcome === 'failed') return 'failed';
  if (record.qualityGate === 'passed') return 'succeeded';
  if (record.qualityGate === 'failed') return 'failed';
  return 'unverified';
}

function reliabilityOf(records: readonly ExecutionRecord[]): ReliabilitySummary {
  const counts: OutcomeCounts = { succeeded: 0, failed: 0, unverified: 0, cancelled: 0 };
  for (const r of records) counts[classifyOutcome(r)] += 1;
  const sampleSize = counts.succeeded + counts.failed;
  return { sampleSize, counts, successRate: wilsonInterval(counts.succeeded, sampleSize) };
}

function windowKey(poolId: string, windowId: string): string {
  return `${poolId}\u0000${windowId}`;
}

function consumptionOf(records: readonly ExecutionRecord[]): WindowConsumptionSummary[] {
  interface Acc {
    poolId: string;
    windowId: string;
    expected: number[];
    upper: number[];
    observed: number[];
    attribution: Record<ConsumptionAttribution, number>;
  }
  const byWindow = new Map<string, Acc>();
  for (const r of records) {
    for (const p of r.predicted) {
      const key = windowKey(p.poolId, p.windowId);
      const acc = byWindow.get(key) ?? { poolId: p.poolId, windowId: p.windowId, expected: [], upper: [], observed: [], attribution: EMPTY_ATTRIBUTION() };
      acc.expected.push(p.expectedPercent);
      acc.upper.push(p.upperPercent);
      byWindow.set(key, acc);
    }
    const observedKeys = new Set(r.observed.map((o) => windowKey(o.poolId, o.windowId)));
    // 予測した窓に観測自体が無い記録も、その窓の「不明」に数える（ルート全体の集計と件数をそろえる。AO-012 R2-3）
    for (const p of r.predicted) {
      const key = windowKey(p.poolId, p.windowId);
      if (!observedKeys.has(key)) (byWindow.get(key) as Acc).attribution.unknown += 1;
    }
    for (const o of r.observed) {
      const acc = byWindow.get(windowKey(o.poolId, o.windowId));
      if (acc === undefined) continue;
      if (o.observedPercent === null) {
        acc.attribution.unknown += 1;
      } else {
        acc.observed.push(o.observedPercent);
        acc.attribution[r.observedAttribution] += 1;
      }
    }
  }
  const mean = (values: readonly number[]): number => values.reduce((s, v) => s + v, 0) / values.length;
  return [...byWindow.values()]
    .sort((a, b) => a.poolId.localeCompare(b.poolId) || a.windowId.localeCompare(b.windowId))
    .map((acc) => ({
      poolId: acc.poolId,
      windowId: acc.windowId,
      predicted: { n: acc.expected.length, expectedMean: mean(acc.expected), upperMean: mean(acc.upper) },
      observed: summarizeSpread(acc.observed),
      attribution: acc.attribution,
    }));
}

function flagsOf(sampleSize: number, attributionCounts: Record<ConsumptionAttribution, number>, options: StatisticsOptions): StatisticsFlag[] {
  const flags: StatisticsFlag[] = [];
  if (sampleSize < options.minSampleSize) flags.push('insufficient-sample');
  // 観測が 1 件でも `exact` 以外（集計差分）なら、その消費は個別に分離できない
  if (attributionCounts['aggregate-delta'] > 0) flags.push('inseparable-consumption');
  return flags;
}

function routeStatistics(routeId: string, records: readonly ExecutionRecord[], options: StatisticsOptions): RouteStatistics {
  const first = records[0] as ExecutionRecord;
  const reliability = reliabilityOf(records);
  const attributionCounts = EMPTY_ATTRIBUTION();
  let contaminated = 0;
  const rework = { yes: 0, no: 0, unknown: 0 };
  const durations: number[] = [];
  const prices: number[] = [];
  for (const r of records) {
    attributionCounts[r.observedAttribution] += 1;
    if (r.observedAttribution === 'aggregate-delta' && ((r.concurrentAttempts ?? 0) > 0 || r.externalDrift === true)) contaminated += 1;
    rework[r.rework] += 1;
    if (r.durationSeconds !== null) durations.push(r.durationSeconds);
    if (r.apiListPriceUsd !== null) prices.push(r.apiListPriceUsd);
  }
  return {
    routeId,
    providerInstanceId: first.providerInstanceId,
    modelId: first.modelId,
    reasoningEffort: first.reasoningEffort,
    ...reliability,
    durationSeconds: summarizeSpread(durations),
    retryMean: records.reduce((s, r) => s + (r.ordinal - 1), 0) / records.length,
    consumption: consumptionOf(records),
    attributionCounts,
    contaminatedObservations: contaminated,
    rework,
    apiListPriceUsd: summarizeSpread(prices),
    flags: flagsOf(reliability.sampleSize, attributionCounts, options),
  };
}

/**
 * 実績記録を「種別 × 複雑さの帯」の層へ分け、層の中をルート別に集計する。層は種別・帯の順に整列し、再現可能な出力にする。
 * 層の成功率・母数は、その層に属するルートの記録だけを合算する（難易度の異なる層は決して合算しない）。
 */
export function stratifyRecords(records: readonly ExecutionRecord[], options: StatisticsOptions): StratumStatistics[] {
  const strata = new Map<string, { kind: TaskKind | 'unknown'; band: ComplexityBand; records: ExecutionRecord[] }>();
  for (const r of records) {
    const kind = r.kind ?? 'unknown';
    const band = complexityBandOf(r.complexity);
    const key = `${kind}\u0000${band}`;
    const stratum = strata.get(key) ?? { kind, band, records: [] };
    stratum.records.push(r);
    strata.set(key, stratum);
  }
  const bandOrder: Record<ComplexityBand, number> = { low: 0, medium: 1, high: 2, unknown: 3 };
  return [...strata.values()]
    .sort((a, b) => a.kind.localeCompare(b.kind) || bandOrder[a.band] - bandOrder[b.band])
    .map((stratum) => {
      const byRoute = new Map<string, ExecutionRecord[]>();
      for (const r of stratum.records) {
        const key = r.routeId ?? 'unknown';
        byRoute.set(key, [...(byRoute.get(key) ?? []), r]);
      }
      const routes = [...byRoute.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([routeId, rs]) => routeStatistics(routeId, rs, options));
      const reliability = reliabilityOf(stratum.records);
      const attribution = EMPTY_ATTRIBUTION();
      for (const route of routes) for (const k of ['exact', 'aggregate-delta', 'unknown'] as const) attribution[k] += route.attributionCounts[k];
      return { kind: stratum.kind, complexityBand: stratum.band, ...reliability, routes, flags: flagsOf(reliability.sampleSize, attribution, options) };
    });
}
