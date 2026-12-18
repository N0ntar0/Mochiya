/**
 * AO-012 単体テスト: 実績の統計（層別・Wilson 区間・フラグ）、観測消費の導出、実績記録の組み立て、ポリシー指紋。
 *
 * すべて合成の匿名データ（実 LLM・実 CLI・ネットワークは使わない）。
 * 実行: node --test tests/unit/analytics-statistics.test.ts
 */
import assert from 'node:assert/strict';
import { dirname, join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  OBSERVATION_GIVE_UP_SECONDS,
  allowListedId,
  buildExecutionRecord,
  changedSections,
  classifyOutcome,
  complexityBandOf,
  deriveObservation,
  fingerprintPolicy,
  isConclusiveGate,
  mergeVerificationPatch,
  observationWindowKey,
  stableStringify,
  stratifyRecords,
  summarizeSpread,
  verificationPatchOf,
  wilsonInterval,
} from '../../src/core/analytics/index.ts';
import { loadPolicyConfig } from '../../src/core/config/loader.ts';
import type {
  AttemptProfile,
  AttemptRecord,
  ExecutionRecord,
  QuotaReservationRecord,
  RecordedPrediction,
  StoredQuotaWindow,
  UnattributedDriftRecord,
} from '../../src/core/contracts/schemas.ts';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const T0 = '2026-12-18T00:00:00.000Z';
const at = (minutes: number): string => new Date(Date.parse(T0) + minutes * 60_000).toISOString();

let seq = 0;
function prediction(overrides: Partial<RecordedPrediction> = {}): RecordedPrediction {
  return {
    poolId: 'pool-a',
    windowId: 'session',
    scopeKey: '*',
    planEpoch: 0,
    expectedPercent: 2,
    upperPercent: 4,
    baselineRemainingPercent: 80,
    baselineObservedAt: T0,
    periodResetsAt: at(300),
    ...overrides,
  };
}

function record(overrides: Partial<ExecutionRecord> = {}): ExecutionRecord {
  seq += 1;
  return {
    attemptId: `attempt-${seq}`,
    runId: 'run-1',
    taskId: `task-${seq}`,
    ordinal: 1,
    kind: 'feature',
    complexity: 3,
    implementationLoad: 2,
    risk: 'normal',
    mode: 'A',
    reviewRequired: 'none',
    routeId: 'rt_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    providerInstanceId: 'provider-a',
    modelId: 'model-a',
    reasoningEffort: 'high',
    tier: 3,
    predicted: [prediction()],
    outcome: 'completed',
    failureKind: null,
    startedAt: T0,
    endedAt: at(10),
    durationSeconds: 600,
    internalRetryCount: 0,
    qualityGate: 'passed',
    tests: { pass: 2, fail: 0, notRun: 0 },
    reviewIndependence: 'unknown',
    rework: 'unknown',
    observed: [],
    observedAttribution: 'unknown',
    observedSource: 'none',
    observedAt: null,
    concurrentAttempts: null,
    externalDrift: null,
    apiListPriceUsd: null,
    recordedAt: at(10),
    ...overrides,
  };
}

const failed = (overrides: Partial<ExecutionRecord> = {}): ExecutionRecord => record({ outcome: 'failed', qualityGate: 'failed', failureKind: 'code_test_failure', ...overrides });
const observedDelta = (percent: number, extra: Partial<ExecutionRecord> = {}): ExecutionRecord =>
  record({
    observed: [{ poolId: 'pool-a', windowId: 'session', scopeKey: '*', observedPercent: percent }],
    observedAttribution: 'aggregate-delta',
    observedSource: 'quota-window-delta',
    observedAt: at(40),
    concurrentAttempts: 0,
    externalDrift: false,
    ...extra,
  });

describe('wilsonInterval / summarizeSpread / complexityBandOf', () => {
  it('Wilson 区間: 既知の値（8/10, 0/5, 5/5）と境界・不正入力', () => {
    const eight = wilsonInterval(8, 10);
    assert.ok(eight !== null);
    assert.ok(Math.abs(eight.lower - 0.4902) < 1e-3, String(eight.lower));
    assert.ok(Math.abs(eight.upper - 0.9433) < 1e-3, String(eight.upper));
    assert.equal(eight.rate, 0.8);
    assert.equal(eight.level, 0.95);
    const zero = wilsonInterval(0, 5);
    assert.ok(zero !== null);
    assert.equal(zero.lower, 0);
    assert.ok(zero.upper > 0.4 && zero.upper < 0.5, 'Wald 区間のように 0 幅へ潰れない');
    const all = wilsonInterval(5, 5);
    assert.ok(all !== null);
    assert.equal(all.upper, 1);
    assert.ok(all.lower > 0.5 && all.lower < 0.6);
    assert.equal(wilsonInterval(0, 0), null);
    assert.equal(wilsonInterval(6, 5), null);
    assert.equal(wilsonInterval(-1, 5), null);
    assert.equal(wilsonInterval(1.5, 5), null);
  });

  it('母数が増えると区間が狭まる（同じ成功率でも不確実性が違う）', () => {
    const small = wilsonInterval(4, 5);
    const large = wilsonInterval(80, 100);
    assert.ok(small !== null && large !== null);
    assert.ok(small.upper - small.lower > large.upper - large.lower);
  });

  it('summarizeSpread: 平均・中央値（偶数・奇数）・標準偏差・範囲、空は null', () => {
    assert.equal(summarizeSpread([]), null);
    const one = summarizeSpread([5]);
    assert.deepEqual(one, { n: 1, mean: 5, median: 5, stdDev: null, min: 5, max: 5 });
    const four = summarizeSpread([1, 2, 3, 10]);
    assert.ok(four !== null);
    assert.equal(four.mean, 4);
    assert.equal(four.median, 2.5);
    assert.ok(Math.abs((four.stdDev as number) - Math.sqrt(50 / 3)) < 1e-9);
    assert.deepEqual([four.min, four.max], [1, 10]);
    assert.equal(summarizeSpread([3, 1, 2])?.median, 2);
  });

  it('複雑さの帯: 1–2 = low / 3 = medium / 4–5 = high / 不明 = unknown', () => {
    assert.deepEqual([1, 2, 3, 4, 5, null].map(complexityBandOf), ['low', 'low', 'medium', 'high', 'high', 'unknown']);
  });
});

describe('stratifyRecords: 難易度の異なる集団を混ぜない', () => {
  it('同じ種別でも複雑さの帯が違えば別の層（単純平均にしない）で、層ごとの成功率と母数を持つ', () => {
    const records = [
      // 易しい層: 5 件中 5 成功
      ...Array.from({ length: 5 }, () => record({ complexity: 1 })),
      // 難しい層: 5 件中 1 成功
      record({ complexity: 5 }),
      ...Array.from({ length: 4 }, () => failed({ complexity: 5 })),
    ];
    const strata = stratifyRecords(records, { minSampleSize: 5 });
    assert.deepEqual(strata.map((s) => `${s.kind}/${s.complexityBand}`), ['feature/low', 'feature/high']);
    const [low, high] = strata;
    assert.equal(low?.sampleSize, 5);
    assert.equal(low?.counts.succeeded, 5);
    assert.equal(high?.sampleSize, 5);
    assert.equal(high?.counts.succeeded, 1);
    assert.equal(low?.successRate?.rate, 1);
    assert.equal(high?.successRate?.rate, 0.2);
    // 全体の単純平均（0.6）はどの層にも現れない
    assert.ok(!strata.some((s) => s.successRate?.rate === 0.6));
    assert.ok((low?.successRate?.lower ?? 0) > 0.5 && (high?.successRate?.upper ?? 1) < 0.7);
  });

  it('種別・ルートでも層を分け、層の中のルート別の母数を持つ。複雑さ不明は専用の層で、既知の帯へ混ぜない', () => {
    const routeB = 'rt_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
    const strata = stratifyRecords(
      [
        record({ kind: 'bugfix', complexity: 3 }),
        record({ kind: 'feature', complexity: 3 }),
        record({ kind: 'feature', complexity: 3, routeId: routeB, modelId: 'model-b' }),
        failed({ kind: 'feature', complexity: 3, routeId: routeB, modelId: 'model-b' }),
        record({ kind: 'feature', complexity: null }),
        record({ kind: null, complexity: null, routeId: null, providerInstanceId: null, modelId: null, reasoningEffort: null }),
      ],
      { minSampleSize: 1 },
    );
    assert.deepEqual(
      strata.map((s) => `${s.kind}/${s.complexityBand}`),
      ['bugfix/medium', 'feature/medium', 'feature/unknown', 'unknown/unknown'],
    );
    const featureMedium = strata.find((s) => s.kind === 'feature' && s.complexityBand === 'medium');
    assert.equal(featureMedium?.sampleSize, 3);
    assert.deepEqual(featureMedium?.routes.map((r) => [r.routeId, r.sampleSize]), [['rt_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 1], [routeB, 2]]);
    assert.equal(featureMedium?.routes[1]?.successRate?.rate, 0.5);
    assert.equal(strata.find((s) => s.kind === 'unknown')?.routes[0]?.routeId, 'unknown');
  });

  it('insufficient-sample: 母数が minSampleSize 未満の層・ルートにだけ付く（取消・検証待ちは母数に入れない）', () => {
    const records = [
      ...Array.from({ length: 5 }, () => record({ kind: 'bugfix' })),
      ...Array.from({ length: 2 }, () => record({ kind: 'ui' })),
      record({ kind: 'ui', outcome: 'cancelled', qualityGate: 'unknown' }),
      record({ kind: 'ui', qualityGate: 'incomplete' }),
    ];
    const strata = stratifyRecords(records, { minSampleSize: 5 });
    const bugfix = strata.find((s) => s.kind === 'bugfix');
    const ui = strata.find((s) => s.kind === 'ui');
    assert.deepEqual(bugfix?.flags, []);
    assert.deepEqual(bugfix?.routes[0]?.flags, []);
    assert.deepEqual(ui?.flags, ['insufficient-sample']);
    assert.equal(ui?.sampleSize, 2);
    assert.deepEqual(ui?.counts, { succeeded: 2, failed: 0, unverified: 1, cancelled: 1 });
    assert.deepEqual(stratifyRecords(records, { minSampleSize: 6 }).find((s) => s.kind === 'bugfix')?.flags, ['insufficient-sample']);
  });

  it('結果区分: 失敗・品質ゲート不合格の完了は失敗、ゲート未確定の完了は検証待ち、取消は母数外', () => {
    assert.equal(classifyOutcome({ outcome: 'completed', qualityGate: 'passed' }), 'succeeded');
    assert.equal(classifyOutcome({ outcome: 'completed', qualityGate: 'failed' }), 'failed');
    assert.equal(classifyOutcome({ outcome: 'completed', qualityGate: 'incomplete' }), 'unverified');
    assert.equal(classifyOutcome({ outcome: 'completed', qualityGate: 'unknown' }), 'unverified');
    assert.equal(classifyOutcome({ outcome: 'failed', qualityGate: 'unknown' }), 'failed');
    assert.equal(classifyOutcome({ outcome: 'cancelled', qualityGate: 'passed' }), 'cancelled');
  });

  it('inseparable-consumption: 集計差分（aggregate-delta）を含むルート・層にだけ付き、並列・外部消費の疑いは別に数える', () => {
    const strata = stratifyRecords(
      [
        observedDelta(2, { kind: 'bugfix' }),
        observedDelta(4, { kind: 'bugfix', concurrentAttempts: 2 }),
        observedDelta(6, { kind: 'bugfix', externalDrift: true }),
        record({ kind: 'ui' }),
      ],
      { minSampleSize: 1 },
    );
    const bugfix = strata.find((s) => s.kind === 'bugfix');
    assert.ok(bugfix?.flags.includes('inseparable-consumption'));
    assert.ok(bugfix?.routes[0]?.flags.includes('inseparable-consumption'));
    assert.equal(bugfix?.routes[0]?.attributionCounts['aggregate-delta'], 3);
    assert.equal(bugfix?.routes[0]?.contaminatedObservations, 2);
    // 観測の無い層には付かない（観測が無いことは分離不能ではなく、未観測）
    const ui = strata.find((s) => s.kind === 'ui');
    assert.ok(!ui?.flags.includes('inseparable-consumption'));
    assert.equal(ui?.routes[0]?.attributionCounts.unknown, 1);
    assert.equal(ui?.routes[0]?.consumption[0]?.observed, null);
  });

  it('消費: 窓ごとに予測（期待値・上側の平均）と観測（平均・中央値・散らばり）を % ポイントで併記する', () => {
    const [stratum] = stratifyRecords(
      [observedDelta(2), observedDelta(4), observedDelta(9), record({ predicted: [prediction({ expectedPercent: 5, upperPercent: 8 })] })],
      { minSampleSize: 1 },
    );
    const window = stratum?.routes[0]?.consumption[0];
    assert.equal(window?.poolId, 'pool-a');
    assert.equal(window?.windowId, 'session');
    assert.deepEqual(window?.predicted, { n: 4, expectedMean: 2.75, upperMean: 5 });
    assert.equal(window?.observed?.n, 3);
    assert.equal(window?.observed?.mean, 5);
    assert.equal(window?.observed?.median, 4);
    assert.ok(Math.abs((window?.observed?.stdDev as number) - Math.sqrt(13)) < 1e-9);
    // 観測自体が無い 4 件目は、窓別でも unknown に数える（R2-3。ルート全体の不明件数とそろえる）
    assert.deepEqual(window?.attribution, { exact: 0, 'aggregate-delta': 3, unknown: 1 });
  });

  it('サブスクの % ポイントと API 定価換算（USD）は別の項目で、混ざらない', () => {
    const [stratum] = stratifyRecords(
      [observedDelta(3, { apiListPriceUsd: 0.5 }), observedDelta(5, { apiListPriceUsd: 1.5 }), observedDelta(7)],
      { minSampleSize: 1 },
    );
    const route = stratum?.routes[0];
    // % ポイントの観測は 3, 5, 7 だけ（USD の値は入らない）
    assert.equal(route?.consumption[0]?.observed?.mean, 5);
    assert.equal(route?.consumption[0]?.observed?.max, 7);
    // USD は明示された 2 件だけで別に要約される
    assert.equal(route?.apiListPriceUsd?.n, 2);
    assert.equal(route?.apiListPriceUsd?.mean, 1);
    // 明示されない記録の API 換算は null のまま（% から換算しない）
    const [noPrice] = stratifyRecords([observedDelta(3)], { minSampleSize: 1 });
    assert.equal(noPrice?.routes[0]?.apiListPriceUsd, null);
  });

  it('手直し・先行試行・所要時間の要約', () => {
    const [stratum] = stratifyRecords(
      [record({ rework: 'yes', ordinal: 2, durationSeconds: 100 }), record({ rework: 'no', durationSeconds: 300 }), record({ durationSeconds: null })],
      { minSampleSize: 1 },
    );
    const route = stratum?.routes[0];
    assert.deepEqual(route?.rework, { yes: 1, no: 1, unknown: 1 });
    assert.equal(route?.retryMean, 1 / 3);
    assert.equal(route?.durationSeconds?.n, 2);
    assert.equal(route?.durationSeconds?.median, 200);
  });
});

describe('deriveObservation: 使用枠の観測差分を集計差分として導く', () => {
  const baseWindow: StoredQuotaWindow = {
    poolId: 'pool-a',
    windowId: 'session',
    kind: 'session',
    scope: 'account',
    remainingPercent: 74,
    resetsAt: at(300),
    observedAt: at(20),
    source: 'synthetic-source',
    confidence: 'verified',
    required: true,
    planEpoch: 0,
    snapshotId: 'snap-1',
  };
  const key = observationWindowKey('pool-a', 'session', '*');
  const input = (overrides: Partial<Parameters<typeof deriveObservation>[0]> = {}): Parameters<typeof deriveObservation>[0] => ({
    record: record({ predicted: [prediction()] }),
    reflectionLagSeconds: 60,
    now: new Date(at(30)),
    latestWindows: new Map([[key, baseWindow]]),
    reservations: [],
    drift: [],
    ...overrides,
  });
  const reservation = (overrides: Partial<QuotaReservationRecord> = {}): QuotaReservationRecord => ({
    reservationId: 'resv-other',
    runId: 'run-2',
    taskId: 'task-other',
    attemptId: 'attempt-other',
    routeId: 'rt_cccccccccccccccccccccccccccccccc',
    status: 'settled',
    poolIds: ['pool-a'],
    planEpochs: { 'pool-a': 0 },
    snapshotIds: [],
    windows: [{ poolId: 'pool-a', windowId: 'session', lowerPercent: 1, expectedPercent: 2, upperPercent: 4, unreflectedPercent: 4, baselineRemainingPercent: 80, periodResetsAt: null, baselineObservedAt: T0 }],
    createdAt: T0,
    updatedAt: T0,
    expiresAt: null,
    claimedAt: at(2),
    activeAt: at(2),
    settledAt: at(8),
    releasedAt: null,
    releaseReason: null,
    ...overrides,
  });

  it('確定から反映遅延が経った検証済み観測が出るまでは保留（null）。出れば 基準残量 − 最新残量 を aggregate-delta として返す', () => {
    // 観測が確定（10 分）+ 遅延 60 秒より前
    assert.equal(deriveObservation(input({ latestWindows: new Map([[key, { ...baseWindow, observedAt: at(10) }]]) })), null);
    assert.equal(deriveObservation(input({ latestWindows: new Map() })), null);
    const patch = deriveObservation(input());
    assert.ok(patch !== null);
    assert.equal(patch.attribution, 'aggregate-delta');
    assert.equal(patch.source, 'quota-window-delta');
    assert.deepEqual(patch.observed, [{ poolId: 'pool-a', windowId: 'session', scopeKey: '*', observedPercent: 6 }]);
    assert.equal(patch.concurrentAttempts, 0);
    assert.equal(patch.externalDrift, false);
    assert.equal(patch.observedAt, at(30));
  });

  it('未検証・推定・手動入力の観測は根拠にしない（保留のまま）', () => {
    for (const w of [{ confidence: 'estimated' as const }, { confidence: 'unknown' as const }, { source: 'manual' }, { remainingPercent: null }]) {
      assert.equal(deriveObservation(input({ latestWindows: new Map([[key, { ...baseWindow, ...w }]]) })), null);
    }
  });

  it('基準が無い・プランの世代が変わった・窓期間が切り替わった・残量が増えた窓は観測しない（unknown。個別の値を捏造しない）', () => {
    const noBaseline = record({ predicted: [prediction({ baselineRemainingPercent: null, baselineObservedAt: null })] });
    const a = deriveObservation(input({ record: noBaseline }));
    assert.deepEqual([a?.attribution, a?.source, a?.observed], ['unknown', 'none', []]);
    const epoch = deriveObservation(input({ latestWindows: new Map([[key, { ...baseWindow, planEpoch: 1 }]]) }));
    assert.equal(epoch?.attribution, 'unknown');
    const rolled = deriveObservation(input({ latestWindows: new Map([[key, { ...baseWindow, observedAt: at(310), resetsAt: at(600) }]]), now: new Date(at(320)) }));
    assert.equal(rolled?.attribution, 'unknown');
    const increased = deriveObservation(input({ latestWindows: new Map([[key, { ...baseWindow, remainingPercent: 85 }]]) }));
    assert.equal(increased?.attribution, 'unknown');
  });

  it('区間に重なった他の試行（並列・直後の試行）と、区間内の未帰属ドリフトを併記する（released・held・自分自身は数えない）', () => {
    const drift: UnattributedDriftRecord = {
      driftId: 'drift-1',
      poolId: 'pool-a',
      windowId: 'session',
      scopeKey: '*',
      kind: 'unattributed-consumption',
      periodResetsAt: null,
      observedAt: at(15),
      observedDeltaPercent: 3,
      attributedPercent: 0,
      excessPercent: 3,
      snapshotId: null,
      note: null,
      recordedAt: at(15),
    };
    const base = input();
    const self = reservation({ reservationId: 'resv-self', attemptId: base.record.attemptId });
    const patch = deriveObservation(
      input({
        record: base.record,
        reservations: [
          reservation(),
          reservation({ reservationId: 'resv-parallel', attemptId: 'attempt-p', settledAt: null, status: 'active' }),
          reservation({ reservationId: 'resv-released', status: 'released' }),
          reservation({ reservationId: 'resv-held', status: 'held', claimedAt: null }),
          reservation({ reservationId: 'resv-before', settledAt: at(-5), claimedAt: at(-9) }),
          reservation({ reservationId: 'resv-other-window', windows: [{ ...(reservation().windows[0] as QuotaReservationRecord['windows'][number]), windowId: 'weekly_all' }] }),
          self,
        ],
        drift: [drift, { ...drift, driftId: 'drift-old', observedAt: at(-3) }],
      }),
    );
    assert.equal(patch?.concurrentAttempts, 2);
    assert.equal(patch?.externalDrift, true);
    assert.equal(patch?.attribution, 'aggregate-delta', '重なりがあっても厳密な消費（exact）にはしない');
  });

  it('観測が長く出なければ、残りの窓を観測なしで確定させる（無限に保留しない）', () => {
    const waiting = input({ latestWindows: new Map(), now: new Date(Date.parse(at(10)) + (OBSERVATION_GIVE_UP_SECONDS - 1) * 1000) });
    assert.equal(deriveObservation(waiting), null);
    const gaveUp = deriveObservation(input({ latestWindows: new Map(), now: new Date(Date.parse(at(10)) + OBSERVATION_GIVE_UP_SECONDS * 1000) }));
    assert.equal(gaveUp?.attribution, 'unknown');
    assert.deepEqual(gaveUp?.observed, []);
  });

  it('複数の窓: 1 つでも保留なら待つ。観測できた窓だけ値を持つ', () => {
    const two = record({ predicted: [prediction(), prediction({ windowId: 'weekly_all', baselineRemainingPercent: 90 })] });
    assert.equal(deriveObservation(input({ record: two })), null);
    const weekly: StoredQuotaWindow = { ...baseWindow, windowId: 'weekly_all', kind: 'weekly', remainingPercent: 89 };
    const patch = deriveObservation(input({ record: two, latestWindows: new Map([[key, baseWindow], [observationWindowKey('pool-a', 'weekly_all', '*'), weekly]]) }));
    assert.deepEqual(patch?.observed.map((o) => [o.windowId, o.observedPercent]), [['session', 6], ['weekly_all', 1]]);
  });
});

describe('buildExecutionRecord / allowListedId / verificationPatchOf', () => {
  const attempt: AttemptRecord = {
    attemptId: 'attempt-x',
    runId: 'run-x',
    taskId: 'task-x',
    ordinal: 2,
    routeId: 'rt_dddddddddddddddddddddddddddddddd',
    status: 'SUCCEEDED',
    reservationStatus: 'settled',
    failureKind: null,
    internalRetryCount: 1,
    startedAt: T0,
    endedAt: at(2),
  };
  const profile: AttemptProfile = {
    attemptId: 'attempt-x',
    runId: 'run-x',
    taskId: 'task-x',
    kind: 'bugfix',
    complexity: 4,
    implementationLoad: 3,
    risk: 'high',
    mode: 'B',
    reviewRequired: 'independent',
    routeId: 'rt_dddddddddddddddddddddddddddddddd',
    providerInstanceId: 'provider-x',
    modelId: 'model-x',
    reasoningEffort: 'xhigh',
    tier: 4,
    recordedAt: T0,
  };
  const now = new Date(at(3));

  it('試行・プロファイル・証跡から記録を作る（所要時間・先行試行・検査件数・品質ゲート・予測）', () => {
    const built = buildExecutionRecord({
      attempt,
      profile,
      reservation: reservation(),
      evidence: { gate: 'passed', tests: { pass: 3, fail: 0, notRun: 0 }, reviewed: true, reviewIndependence: 'independent', rework: false, apiListPriceUsd: 0.25 },
      now,
    });
    assert.ok(built !== null);
    assert.equal(built.kind, 'bugfix');
    assert.equal(built.complexity, 4);
    assert.equal(built.ordinal, 2);
    assert.equal(built.outcome, 'completed');
    assert.equal(built.durationSeconds, 120);
    assert.equal(built.internalRetryCount, 1);
    assert.equal(built.qualityGate, 'passed');
    assert.deepEqual(built.tests, { pass: 3, fail: 0, notRun: 0 });
    assert.equal(built.reviewIndependence, 'independent');
    assert.equal(built.rework, 'no');
    assert.equal(built.apiListPriceUsd, 0.25);
    assert.equal(built.predicted[0]?.expectedPercent, 2);
    assert.equal(built.predicted[0]?.scopeKey, '*');
    assert.equal(built.predicted[0]?.planEpoch, 0);
    assert.equal(built.recordedAt, now.toISOString());
  });

  function reservation(): QuotaReservationRecord {
    return {
      reservationId: 'resv-x',
      runId: 'run-x',
      taskId: 'task-x',
      attemptId: 'attempt-x',
      routeId: 'rt_dddddddddddddddddddddddddddddddd',
      status: 'settled',
      poolIds: ['pool-a'],
      planEpochs: { 'pool-a': 0 },
      snapshotIds: [],
      windows: [{ poolId: 'pool-a', windowId: 'session', lowerPercent: 1, expectedPercent: 2, upperPercent: 4, unreflectedPercent: 4, baselineRemainingPercent: 80, periodResetsAt: null, baselineObservedAt: T0 }],
      createdAt: T0,
      updatedAt: T0,
      expiresAt: null,
      claimedAt: T0,
      activeAt: T0,
      settledAt: at(2),
      releasedAt: null,
      releaseReason: null,
    };
  }

  it('証跡が無ければ品質ゲート・レビュー独立性・手直し・API 定価換算は不明のまま（捏造しない）。プロファイルが無ければ難易度も null', () => {
    const built = buildExecutionRecord({ attempt, profile: null, reservation: null, evidence: null, now });
    assert.ok(built !== null);
    assert.equal(built.qualityGate, 'unknown');
    assert.equal(built.tests, null);
    assert.equal(built.reviewIndependence, 'unknown');
    assert.equal(built.rework, 'unknown');
    assert.equal(built.apiListPriceUsd, null);
    assert.deepEqual([built.kind, built.complexity, built.implementationLoad, built.risk, built.mode], [null, null, null, null, null]);
    assert.deepEqual(built.predicted, []);
    assert.equal(built.routeId, attempt.routeId);
  });

  it('終了していない試行と、一度も起動されなかった取消は記録しない。起動後の取消・失敗は記録する', () => {
    assert.equal(buildExecutionRecord({ attempt: { ...attempt, status: 'RUNNING', endedAt: null }, profile, reservation: null, evidence: null, now }), null);
    assert.equal(buildExecutionRecord({ attempt: { ...attempt, status: 'CANCELLED', startedAt: null }, profile, reservation: null, evidence: null, now }), null);
    assert.equal(buildExecutionRecord({ attempt: { ...attempt, status: 'CANCELLED' }, profile, reservation: null, evidence: null, now })?.outcome, 'cancelled');
    const f = buildExecutionRecord({ attempt: { ...attempt, status: 'FAILED', failureKind: 'code_test_failure' }, profile, reservation: null, evidence: null, now });
    assert.deepEqual([f?.outcome, f?.failureKind], ['failed', 'code_test_failure']);
  });

  it('レビュー独立性: 申告 > 未レビュー > 不明。手直し・API 定価換算は申告があるときだけ', () => {
    assert.equal(verificationPatchOf({ gate: 'passed', tests: null, reviewed: true }).reviewIndependence, 'unknown');
    assert.equal(verificationPatchOf({ gate: 'passed', tests: null, reviewed: false }).reviewIndependence, 'unreviewed');
    assert.equal(verificationPatchOf({ gate: 'passed', tests: null, reviewIndependence: 'non-independent' }).reviewIndependence, 'non-independent');
    assert.equal(verificationPatchOf({ gate: 'passed', tests: null, rework: true }).rework, 'yes');
    assert.equal(verificationPatchOf({ gate: 'passed', tests: null }).apiListPriceUsd, null);
  });

  it('R1-3 mergeVerificationPatch: 省略された任意の証跡は既存の値を保ち、既存が unknown / null のときだけ明示値で埋める（既知の値は上書きしない）', () => {
    const waiting = record({ qualityGate: 'incomplete', tests: { pass: 1, fail: 0, notRun: 1 }, reviewIndependence: 'independent', rework: 'yes', apiListPriceUsd: 1.2 });
    // 省略 → 既存を保つ（検査は再報告のものに置き換わる）
    assert.deepEqual(mergeVerificationPatch(waiting, { gate: 'passed', tests: { pass: 2, fail: 0, notRun: 0 } }), {
      qualityGate: 'passed',
      tests: { pass: 2, fail: 0, notRun: 0 },
      reviewIndependence: 'independent',
      rework: 'yes',
      apiListPriceUsd: 1.2,
    });
    // 既知の値は、再報告の別の明示値でも上書きしない
    const conflicting = mergeVerificationPatch(waiting, { gate: 'passed', tests: null, reviewIndependence: 'non-independent', rework: false, apiListPriceUsd: 9 });
    assert.deepEqual([conflicting.reviewIndependence, conflicting.rework, conflicting.apiListPriceUsd], ['independent', 'yes', 1.2]);
    assert.deepEqual(conflicting.tests, { pass: 1, fail: 0, notRun: 1 }, '再報告が検査を持たなければ既存の検査を保つ');
    // 既存が unknown / null なら、明示値で埋める
    const blank = record({ qualityGate: 'unknown', tests: null });
    const filled = mergeVerificationPatch(blank, { gate: 'failed', tests: { pass: 0, fail: 1, notRun: 0 }, reviewIndependence: 'independent', rework: false, apiListPriceUsd: 0.5 });
    assert.deepEqual([filled.reviewIndependence, filled.rework, filled.apiListPriceUsd], ['independent', 'no', 0.5]);
    // どちらも省略なら unknown / null のまま
    const none = mergeVerificationPatch(blank, { gate: 'passed', tests: null });
    assert.deepEqual([none.reviewIndependence, none.rework, none.apiListPriceUsd, none.tests], ['unknown', 'unknown', null, null]);
  });

  it('R1-4 isConclusiveGate: 反映できる判定は passed / failed だけ', () => {
    assert.deepEqual((['passed', 'failed', 'incomplete', 'unknown'] as const).map(isConclusiveGate), [true, true, false, false]);
  });

  it('allowListedId: 伏せ字化で変わる値・複数行・長すぎる値は null（記録そのものは失敗させない）', () => {
    assert.equal(allowListedId('provider-a'), 'provider-a');
    assert.equal(allowListedId('sk-ant-api03-SYNTHETICTOKEN0123456789abcdef'), null);
    assert.equal(allowListedId('a\nb'), null);
    assert.equal(allowListedId('x'.repeat(201)), null);
    assert.equal(allowListedId(''), null);
    assert.equal(allowListedId(null), null);
  });
});

describe('fingerprintPolicy / stableStringify / changedSections', () => {
  const policy = loadPolicyConfig(join(repoRoot, 'config', 'policies.yaml'));

  it('同じポリシーは同じ指紋（キー順に依存しない）。値を変えるとポリシーのハッシュと該当セクションだけが変わる', () => {
    const a = fingerprintPolicy(policy, null);
    const reordered = fingerprintPolicy(Object.fromEntries(Object.entries(policy).reverse()) as typeof policy, null);
    assert.deepEqual(a, reordered);
    assert.match(a.policyHash, /^[0-9a-f]{32}$/);
    assert.equal(a.tuningHash, null);
    const changed = fingerprintPolicy({ ...policy, quota: { ...policy.quota, safetyBufferPercent: policy.quota.safetyBufferPercent + 1 } }, null);
    assert.notEqual(changed.policyHash, a.policyHash);
    assert.deepEqual(changedSections(a.sections, changed.sections), ['quota']);
    assert.equal(a.policyVersion, policy.policyVersion);
  });

  it('モデル設定の調整入力（見積り事前値・適性事前値）が変わると tuningHash だけが変わる。プール構成の変更では変わらない', () => {
    const models = {
      estimatePriors: { byImplementationLoad: { '1': { session: [0.5, 1, 2] as [number, number, number], weekly: [0.1, 0.2, 0.5] as [number, number, number] } } },
      profiles: [{ providerInstanceId: 'provider-a', modelId: 'model-a', tier: 3 as const, capabilities: [], suitabilityPriors: { feature: 80 } }],
    };
    const base = fingerprintPolicy(policy, models);
    assert.match(base.tuningHash ?? '', /^[0-9a-f]{32}$/);
    const priors = fingerprintPolicy(policy, { ...models, estimatePriors: { byImplementationLoad: { '1': { session: [0.5, 1.5, 2], weekly: [0.1, 0.2, 0.5] } } } });
    assert.equal(priors.policyHash, base.policyHash);
    assert.notEqual(priors.tuningHash, base.tuningHash);
    const suit = fingerprintPolicy(policy, { ...models, profiles: [{ ...(models.profiles[0] as (typeof models.profiles)[number]), suitabilityPriors: { feature: 70 } }] });
    assert.notEqual(suit.tuningHash, base.tuningHash);
    const capabilities = fingerprintPolicy(policy, { ...models, profiles: [{ ...(models.profiles[0] as (typeof models.profiles)[number]), capabilities: ['x'] }] });
    assert.equal(capabilities.tuningHash, base.tuningHash, '能力の一覧は調整入力ではない');
  });

  it('指紋にはモデル ID などの値そのものが含まれない（ハッシュだけ）', () => {
    const fp = fingerprintPolicy(policy, {
      estimatePriors: { byImplementationLoad: {} },
      profiles: [{ providerInstanceId: 'provider-secretname', modelId: 'model-secretname', tier: 1, capabilities: [], suitabilityPriors: {} }],
    });
    assert.ok(!JSON.stringify(fp).includes('secretname'));
    assert.equal(stableStringify({ b: 1, a: [2, undefined, Number.NaN], c: undefined }), '{"a":[2,null,null],"b":1}');
  });
});

describe('AO-012 R2-1 / R2-3', () => {
  it('R2-1: allowListedId は空白を含む自由文（人名など）を識別子として通さない', () => {
    for (const bad of ['Jane Doe', ' model-a', 'model a', 'model\ta', 'モデル', '-leading-dash', 'a,b']) assert.equal(allowListedId(bad), null, bad);
    for (const ok of ['claude-opus-5-5', 'gpt-6.3-astra', 'claudeAgent', 'provider-a', 'high', 'rt_0123456789abcdef0123456789abcdef', 'org/model:tag+1@v2']) assert.equal(allowListedId(ok), ok, ok);
  });

  it('R2-3: 予測した窓に観測自体が無い記録（observed: []）は、窓別の集計でも unknown に数え、ルート全体の不明件数とそろう', () => {
    const [stratum] = stratifyRecords([record({ observed: [], observedAttribution: 'unknown' })], { minSampleSize: 1 });
    const route = stratum?.routes[0];
    const window = route?.consumption[0];
    assert.equal(window?.predicted.n, 1);
    assert.equal(window?.attribution.unknown, 1);
  });
});
