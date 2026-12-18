/**
 * 使用枠の鮮度キャッシュ・ウィンドウ単位マージ・unknown 縮退・圧力バンド（AO-005 §4 / AO-008）。
 *
 * - すべて純粋関数またはプロバイダー非依存のクラスで、契約名・モデル ID・プール ID をハードコードしない。
 * - 残量を推測・補間しない。判定に使えない窓（U-1〜U-8）は `unknown` とし、100% とみなさない（R-2）。
 * - 窓は (poolId, windowId, scopeKey) 単位でマージする。部分スナップショットや不正スナップショットは
 *   未報告の窓を消さず、各窓は自身の `observedAt` で独立に失効する（RG-HIGH-3b）。
 */
import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { QuotaSource, QuotaWindowKey } from '../contracts/ports.ts';
import type {
  PolicyConfig,
  PoolSnapshot,
  RouteKey,
  StoredQuotaWindow,
  UsagePoolBinding,
  UsagePoolState,
} from '../contracts/schemas.ts';
import { summarizeError } from '../redaction/redact.ts';

export type QuotaPolicy = PolicyConfig['quota'];

// ---------------------------------------------------------------------------
// 窓キー
// ---------------------------------------------------------------------------

/** 全モデルへ適用される（モデル不明を含む）窓のスコープキー。 */
export const ALL_MODELS_SCOPE_KEY = '*';

/** 表示用ルート ID（`<providerInstanceId>::<modelId>::<reasoningEffort>`）。消費推定の `routeId` もこの形式。 */
export function displayRouteId(route: RouteKey): string {
  return `${route.providerInstanceId}::${route.modelId}::${route.reasoningEffort}`;
}

/** 適用先モデルが未指定または空か（どちらも同一プールの全モデルへ保守適用する: H6）。 */
export function appliesToAllModels(appliesToModels: readonly string[] | undefined): boolean {
  return appliesToModels === undefined || appliesToModels.length === 0;
}

/**
 * `appliesToModels` から決定的なスコープキーを作る。未指定・空配列は `*`（同一プールの全モデルへ保守適用）。
 * モデル ID そのものを永続化の主キーにしないため、順序非依存の不可逆キー（`sc_<24 hex>`）にする。
 */
export function scopeKeyOf(appliesToModels?: readonly string[]): string {
  if (appliesToModels === undefined || appliesToModels.length === 0) return ALL_MODELS_SCOPE_KEY;
  const sorted = [...new Set(appliesToModels)].sort();
  return `sc_${createHash('sha256').update(JSON.stringify(sorted), 'utf8').digest('hex').slice(0, 24)}`;
}

export function windowKeyOf(w: { poolId: string; windowId: string; appliesToModels?: readonly string[] }): QuotaWindowKey {
  return { poolId: w.poolId, windowId: w.windowId, scopeKey: scopeKeyOf(w.appliesToModels) };
}

/** マップのキーに使う窓キー文字列。 */
export function windowKeyString(key: QuotaWindowKey): string {
  return `${key.poolId}\u0000${key.windowId}\u0000${key.scopeKey}`;
}

function compareKeys(a: QuotaWindowKey, b: QuotaWindowKey): number {
  return a.poolId.localeCompare(b.poolId) || a.windowId.localeCompare(b.windowId) || a.scopeKey.localeCompare(b.scopeKey);
}

// ---------------------------------------------------------------------------
// ウィンドウ単位マージ（AO-005 §4.5）
// ---------------------------------------------------------------------------

/**
 * 既存窓を新しい観測で置き換えるべきか。新しい planEpoch → 新しい observedAt を優先し、
 * 同時刻なら保守側（残量不明 → 残量の小さい方）を採用する（AO-005 §4.2）。
 */
export function shouldReplaceWindow(existing: StoredQuotaWindow | null | undefined, incoming: StoredQuotaWindow): boolean {
  if (existing === null || existing === undefined) return true;
  if (incoming.planEpoch !== existing.planEpoch) return incoming.planEpoch > existing.planEpoch;
  const before = Date.parse(existing.observedAt);
  const after = Date.parse(incoming.observedAt);
  if (after !== before) return after > before;
  if (incoming.remainingPercent === null) return existing.remainingPercent !== null;
  if (existing.remainingPercent === null) return false;
  return incoming.remainingPercent < existing.remainingPercent;
}

export interface WindowMergeResult {
  /** マージ後の全窓（未報告の既存窓を含む）。 */
  merged: StoredQuotaWindow[];
  /** 新しい観測で置き換わった窓。 */
  updated: StoredQuotaWindow[];
}

/**
 * スナップショットの窓を既存窓へウィンドウ単位でマージする（純粋関数）。
 * - `schemaStatus: 'invalid'` は何も上書き・削除しない。
 * - `completeness` に関わらず、応答に含まれない窓は削除しない（削除は planEpoch 更新・設定変更のみ）。
 */
export function mergeSnapshotWindows(
  existing: readonly StoredQuotaWindow[],
  snapshot: Pick<PoolSnapshot, 'schemaStatus' | 'snapshotId'> & { windows: readonly StoredQuotaWindow[] },
): WindowMergeResult {
  const byKey = new Map<string, StoredQuotaWindow>();
  for (const w of existing) byKey.set(windowKeyString(windowKeyOf(w)), w);
  const updated: StoredQuotaWindow[] = [];
  if (snapshot.schemaStatus === 'ok') {
    for (const w of snapshot.windows) {
      const k = windowKeyString(windowKeyOf(w));
      if (shouldReplaceWindow(byKey.get(k), w)) {
        byKey.set(k, w);
        updated.push(w);
      }
    }
  }
  const merged = [...byKey.values()].sort((a, b) => compareKeys(windowKeyOf(a), windowKeyOf(b)));
  return { merged, updated };
}

// ---------------------------------------------------------------------------
// unknown 縮退（AO-005 §4.3 U-1〜U-8）
// ---------------------------------------------------------------------------

export interface WindowValidityOptions {
  /** 手動入力窓（`source: 'manual'`）を判定に使うか。明示承認付き限定実行（§5.3）でのみ true。 */
  allowManual?: boolean;
}

/** 手動入力窓の取得経路名。 */
export const MANUAL_SOURCE = 'manual';

/**
 * 1 つの窓が判定に使えない理由（U-3〜U-8）。使えるなら null。
 * U-6 は `now >= resetsAt` で発火する（リセット後に自動で 100% に戻さない）。
 */
export function windowInvalidReason(
  w: StoredQuotaWindow,
  pool: UsagePoolState,
  now: Date,
  quota: Pick<QuotaPolicy, 'maxAgeSeconds'>,
  options: WindowValidityOptions = {},
): string | null {
  const id = w.windowId;
  if (w.remainingPercent === null) return `null-remaining:${id}`;
  if (!Number.isFinite(w.remainingPercent) || w.remainingPercent < 0 || w.remainingPercent > 100) return `out-of-range:${id}`;
  const observedAt = Date.parse(w.observedAt);
  if (!Number.isFinite(observedAt) || now.getTime() - observedAt > quota.maxAgeSeconds * 1000) return `stale:${id}`;
  if (observedAt > now.getTime()) return `observed-in-future:${id}`;
  if (w.resetsAt !== null) {
    const resetsAt = Date.parse(w.resetsAt);
    if (!Number.isFinite(resetsAt) || now.getTime() >= resetsAt) return `reset-passed-unobserved:${id}`;
  }
  if (w.planEpoch !== pool.planEpoch) return `epoch-mismatch:${id}`;
  if (w.confidence === 'unknown') return `confidence-unknown:${id}`;
  if (w.source === MANUAL_SOURCE && options.allowManual !== true) return `manual-requires-approval:${id}`;
  return null;
}

/** 窓がモデルに適用されるか（account 窓・モデル不明／空指定の scoped 窓は全モデルへ保守適用: AO-005 §3.3 / H6）。 */
export function windowAppliesToModel(w: { scope: 'account' | 'model'; appliesToModels?: readonly string[] }, modelId: string): boolean {
  if (w.scope === 'account') return true;
  return appliesToAllModels(w.appliesToModels) || (w.appliesToModels?.includes(modelId) ?? false);
}

/** 判定に使える窓に、未反映予約の控除後の実効残量を付けたもの。 */
export interface EffectiveWindow {
  key: QuotaWindowKey;
  poolId: string;
  windowId: string;
  appliesToModels?: string[];
  observedRemaining: number;
  /** observedRemaining − Σ 未反映予約（held / claimed / active / unknown_outcome の上側推定 + settled の未反映量）。 */
  effectiveRemaining: number;
  resetsAt: string | null;
  durationMinutes?: number;
  confidence: 'verified' | 'estimated';
  observedAt: string;
  snapshotId: string | null;
  planEpoch: number;
}

export interface PoolRef {
  poolId: string;
  planEpoch: number;
  latestSnapshotId: string | null;
}

export type RouteQuotaAssessment =
  | { status: 'ok'; windows: EffectiveWindow[]; pools: PoolRef[] }
  | { status: 'blocked'; reason: string; pools: PoolRef[] }
  | { status: 'unknown'; reason: string; pools: PoolRef[] };

export interface AssessRouteQuotaInput {
  modelId: string;
  usagePool: UsagePoolBinding;
  pools: ReadonlyMap<string, UsagePoolState>;
  /** 関連プールの全窓（マージ済み）。 */
  windows: readonly StoredQuotaWindow[];
  /** 窓キー文字列 → 未反映予約の控除量。 */
  holds?: ReadonlyMap<string, number>;
  now: Date;
  quota: Pick<QuotaPolicy, 'maxAgeSeconds'>;
  options?: WindowValidityOptions;
}

function poolRef(p: UsagePoolState): PoolRef {
  return { poolId: p.poolId, planEpoch: p.planEpoch, latestSnapshotId: p.latestSnapshotId };
}

/**
 * ルートに適用される全窓を評価する。プールの状態（ライフサイクル・ブロック）→ U-1 → U-2 → 窓ごとの U-3〜U-8 の順で、
 * 最初に該当した理由を返す。適用窓が 0 件の場合も `unknown`（`ok: true, windows: []` で通さない: RG-HIGH-3a）。
 */
export function assessRouteQuota(input: AssessRouteQuotaInput): RouteQuotaAssessment {
  const { usagePool, modelId, now } = input;
  if (usagePool.accountPoolId === null) return { status: 'blocked', reason: 'pool-unbound', pools: [] };
  const poolIds = [usagePool.accountPoolId, ...usagePool.modelScopedPoolIds.filter((id) => id !== usagePool.accountPoolId)];
  const pools: UsagePoolState[] = [];
  for (const id of poolIds) {
    const p = input.pools.get(id);
    if (p === undefined) return { status: 'blocked', reason: `pool-unbound:${id}`, pools: pools.map(poolRef) };
    pools.push(p);
  }
  const refs = pools.map(poolRef);
  for (const p of pools) {
    if (p.lifecycle === 'disabled') return { status: 'blocked', reason: `pool-disabled:${p.poolId}`, pools: refs };
    if (p.lifecycle === 'plan-change-pending') return { status: 'blocked', reason: 'pool-plan-change-pending', pools: refs };
    if (p.providerBlocked) return { status: 'blocked', reason: 'pool-provider-blocked', pools: refs };
  }

  const poolById = new Map(pools.map((p) => [p.poolId, p]));
  const relevant = input.windows
    .filter((w) => poolById.has(w.poolId) && windowAppliesToModel(w, modelId))
    .sort((a, b) => compareKeys(windowKeyOf(a), windowKeyOf(b)));
  const reasonOf = (w: StoredQuotaWindow): string | null => {
    const p = poolById.get(w.poolId);
    return p === undefined ? `pool-unbound:${w.poolId}` : windowInvalidReason(w, p, now, input.quota, input.options);
  };

  // U-1: 最新スナップショットが invalid で、かつ有効な既存窓がない
  for (const p of pools) {
    if (p.latestSchemaStatus === 'invalid' && !relevant.some((w) => w.poolId === p.poolId && reasonOf(w) === null)) {
      return { status: 'unknown', reason: 'schema-invalid', pools: refs };
    }
  }
  // U-2: 必須窓の欠落（(a)(b) プールの必須窓 + (c) 一度観測されたモデル固有窓・必須 account 窓）。
  // 具体的な必須窓の欠落を先に返し、必須窓が部分イベントで揃っていても現 epoch で実質的な full スナップショットを
  // 一度も取り込んでいない間は unknown（no-full-snapshot）とする（H6 / R2-4）。
  for (const p of pools) {
    if (p.layer === 'account' && p.requiredWindowIds.length === 0) {
      return { status: 'unknown', reason: 'required-window-missing:(unconfigured)', pools: refs };
    }
    for (const id of p.requiredWindowIds) {
      if (!relevant.some((w) => w.poolId === p.poolId && w.windowId === id && (p.layer !== 'account' || (w.scope === 'account' && appliesToAllModels(w.appliesToModels))))) {
        return { status: 'unknown', reason: `required-window-missing:${id}`, pools: refs };
      }
    }
    for (const sticky of p.stickyScopedWindows) {
      if (!windowAppliesToModel({ scope: 'model', appliesToModels: sticky.appliesToModels }, modelId)) continue;
      const k = scopeKeyOf(sticky.appliesToModels);
      if (!relevant.some((w) => w.poolId === sticky.poolId && w.windowId === sticky.windowId && scopeKeyOf(w.appliesToModels) === k)) {
        return { status: 'unknown', reason: `required-window-missing:${sticky.windowId}`, pools: refs };
      }
    }
    if (p.layer === 'account' && p.lastFullObservedAt === null && input.options?.allowManual !== true) {
      return { status: 'unknown', reason: 'required-window-missing:(no-full-snapshot)', pools: refs };
    }
  }
  if (relevant.length === 0) return { status: 'unknown', reason: 'required-window-missing:(no-applicable-window)', pools: refs };

  // U-3〜U-8
  const windows: EffectiveWindow[] = [];
  for (const w of relevant) {
    const reason = reasonOf(w);
    if (reason !== null) return { status: 'unknown', reason, pools: refs };
    const key = windowKeyOf(w);
    const observed = w.remainingPercent as number;
    windows.push({
      key,
      poolId: w.poolId,
      windowId: w.windowId,
      ...(appliesToAllModels(w.appliesToModels) ? {} : { appliesToModels: [...(w.appliesToModels as string[])] }),
      observedRemaining: observed,
      effectiveRemaining: observed - (input.holds?.get(windowKeyString(key)) ?? 0),
      resetsAt: w.resetsAt,
      ...(w.durationMinutes === undefined ? {} : { durationMinutes: w.durationMinutes }),
      confidence: w.confidence === 'verified' ? 'verified' : 'estimated',
      observedAt: w.observedAt,
      snapshotId: w.snapshotId,
      planEpoch: w.planEpoch,
    });
  }
  return { status: 'ok', windows, pools: refs };
}

// ---------------------------------------------------------------------------
// 圧力バンド（AO-005 §4.7）
// ---------------------------------------------------------------------------

export type PressureBand = 'normal' | 'conserve' | 'preserve' | 'stop';

const BAND_ORDER: readonly PressureBand[] = ['normal', 'conserve', 'preserve', 'stop'];

/**
 * 実効残量 `b` のバンド。境界は設定値（`pressureBands`）から読む。
 * `confidence: 'estimated'` は 1 段階保守側へ補正する（より緩める補正はしない）。
 */
export function pressureBand(
  effectiveRemaining: number,
  bands: QuotaPolicy['pressureBands'],
  confidence: 'verified' | 'estimated' = 'verified',
): PressureBand {
  let band: PressureBand;
  if (!Number.isFinite(effectiveRemaining) || effectiveRemaining <= bands.preserve) band = 'stop';
  else if (effectiveRemaining <= bands.conserve) band = 'preserve';
  else if (effectiveRemaining <= bands.normal) band = 'conserve';
  else band = 'normal';
  if (confidence === 'estimated') band = BAND_ORDER[Math.min(BAND_ORDER.indexOf(band) + 1, BAND_ORDER.length - 1)] ?? 'stop';
  return band;
}

/** quotaOpportunity に掛けるバンド係数（stop はハードフィルタで除外されるため 0）。 */
export function bandFactor(band: PressureBand): number {
  switch (band) {
    case 'normal':
      return 1;
    case 'conserve':
      return 0.7;
    case 'preserve':
      return 0.3;
    case 'stop':
      return 0;
  }
}

/** 全適用窓の最小実効残量（ボトルネック）。 */
export function bottleneck(windows: readonly EffectiveWindow[]): EffectiveWindow | null {
  let min: EffectiveWindow | null = null;
  for (const w of windows) if (min === null || w.effectiveRemaining < min.effectiveRemaining) min = w;
  return min;
}

/**
 * 窓の新規割当可否（AO-005 §4.6 / §4.7）。`stop` バンドは見積りと独立に適用し、
 * その後に「実効残量 − 上側見積り ≥ 安全バッファ」を検査する。可なら null、不可なら理由コード。
 */
export function windowCapacityReason(
  w: Pick<EffectiveWindow, 'windowId' | 'effectiveRemaining' | 'confidence'>,
  upperPercent: number,
  quota: Pick<QuotaPolicy, 'pressureBands' | 'safetyBufferPercent'>,
): string | null {
  if (pressureBand(w.effectiveRemaining, quota.pressureBands, w.confidence) === 'stop') return `band-stop:${w.windowId}`;
  if (w.effectiveRemaining - upperPercent < quota.safetyBufferPercent) return `insufficient:${w.windowId}`;
  return null;
}

// ---------------------------------------------------------------------------
// 消費推定の厳格検証（AO-005 §7.2 / RG-HIGH-2）
// ---------------------------------------------------------------------------

export interface ValidatedWindowEstimate {
  key: QuotaWindowKey;
  poolId: string;
  windowId: string;
  appliesToModels?: string[];
  lowerPercent: number;
  expectedPercent: number;
  upperPercent: number;
}

export type EstimateValidation = { ok: true; perWindow: ValidatedWindowEstimate[] } | { ok: false; reasons: string[] };

const ESTIMATE_ENTRY_KEYS: ReadonlySet<string> = new Set([
  'poolId',
  'windowId',
  'appliesToModels',
  'lowerPercent',
  'expectedPercent',
  'upperPercent',
  'unit',
]);

/** 消費推定の根拠の固定語彙（AO-005 §7.2）。 */
export const ESTIMATE_BASIS = ['history', 'prior', 'manual'] as const;

/**
 * 消費推定の見出し（窓以外）の実行時スキーマ（M3）。`routeId`・`basis`・`sampleSize` は必須、未知のフィールドは拒否する。
 * 窓ごとの値は理由コードを細かく返すため下で個別に検査する。
 */
const EstimateHeaderSchema = z
  .object({
    routeId: z.string().min(1),
    perWindow: z.array(z.unknown()),
    basis: z.enum(ESTIMATE_BASIS),
    sampleSize: z.number().int().min(0),
  })
  .strict();

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isPercent(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100;
}

/** 見出しの検証失敗を理由コードにする（入力値は含めない）。 */
function estimateHeaderReason(raw: unknown): string {
  if (!isRecord(raw) || !Array.isArray(raw['perWindow'])) return 'estimate-invalid:shape';
  const known = new Set(['routeId', 'perWindow', 'basis', 'sampleSize']);
  if (Object.keys(raw).some((k) => !known.has(k))) return 'estimate-invalid:unknown-field';
  if (typeof raw['routeId'] !== 'string' || raw['routeId'] === '') return 'estimate-invalid:routeId';
  if (!(ESTIMATE_BASIS as readonly unknown[]).includes(raw['basis'])) return 'estimate-invalid:basis';
  return 'estimate-invalid:sampleSize';
}

/**
 * 消費推定を検証する。型の上で `ConsumptionEstimate` でも実行時に検査する（入力は信頼しない）。
 * 0) 見出しを Zod `.strict()` で検証（`routeId`・`basis`（固定語彙）・`sampleSize`（非負整数）必須）し、
 *    `expectedRouteId` が与えられれば一致を要求する → `estimate-invalid:*` / `estimate-route-mismatch`
 * 1) 全値が有限で `0 ≤ lower ≤ expected ≤ upper ≤ 100`（負値・NaN・±Infinity・文字列の混入を拒否）、
 *    単位は `'window-percent'` のみ（省略可）、未知のフィールドを拒否 → `estimate-invalid`
 * 2) 窓集合が適用窓集合と完全一致（不足・余剰・重複・空を拒否）→ `estimate-window-uncovered`
 */
export function validateConsumptionEstimate(raw: unknown, applicable: readonly QuotaWindowKey[], expectedRouteId?: string): EstimateValidation {
  const header = EstimateHeaderSchema.safeParse(raw);
  if (!header.success) return { ok: false, reasons: [estimateHeaderReason(raw)] };
  if (expectedRouteId !== undefined && header.data.routeId !== expectedRouteId) return { ok: false, reasons: ['estimate-route-mismatch'] };
  const entries = header.data.perWindow;
  if (applicable.length === 0) return { ok: false, reasons: ['estimate-window-uncovered:no-applicable-window'] };
  if (entries.length === 0) return { ok: false, reasons: ['estimate-window-uncovered:empty'] };

  const out: ValidatedWindowEstimate[] = [];
  const seen = new Set<string>();
  for (const e of entries) {
    if (!isRecord(e)) return { ok: false, reasons: ['estimate-invalid:entry'] };
    for (const k of Object.keys(e)) if (!ESTIMATE_ENTRY_KEYS.has(k)) return { ok: false, reasons: ['estimate-invalid:unknown-field'] };
    if (e['unit'] !== undefined && e['unit'] !== 'window-percent') return { ok: false, reasons: ['estimate-invalid:unit'] };
    const { poolId, windowId, appliesToModels, lowerPercent, expectedPercent, upperPercent } = e;
    if (typeof poolId !== 'string' || poolId === '' || typeof windowId !== 'string' || windowId === '') {
      return { ok: false, reasons: ['estimate-invalid:window-id'] };
    }
    if (appliesToModels !== undefined && (!Array.isArray(appliesToModels) || !appliesToModels.every((m) => typeof m === 'string' && m !== ''))) {
      return { ok: false, reasons: [`estimate-invalid:appliesToModels:${windowId}`] };
    }
    if (!isPercent(lowerPercent) || !isPercent(expectedPercent) || !isPercent(upperPercent)) {
      return { ok: false, reasons: [`estimate-invalid:value:${windowId}`] };
    }
    if (!(lowerPercent <= expectedPercent && expectedPercent <= upperPercent)) {
      return { ok: false, reasons: [`estimate-invalid:order:${windowId}`] };
    }
    const models = appliesToAllModels(appliesToModels as string[] | undefined) ? undefined : (appliesToModels as string[]);
    const key = windowKeyOf({ poolId, windowId, ...(models === undefined ? {} : { appliesToModels: models }) });
    const ks = windowKeyString(key);
    if (seen.has(ks)) return { ok: false, reasons: [`estimate-invalid:duplicate:${windowId}`] };
    seen.add(ks);
    out.push({
      key,
      poolId,
      windowId,
      ...(models === undefined ? {} : { appliesToModels: [...models] }),
      lowerPercent,
      expectedPercent,
      upperPercent,
    });
  }
  const expected = new Map(applicable.map((k) => [windowKeyString(k), k]));
  const reasons: string[] = [];
  for (const [ks, k] of expected) if (!seen.has(ks)) reasons.push(`estimate-window-uncovered:${k.windowId}`);
  for (const e of out) if (!expected.has(windowKeyString(e.key))) reasons.push(`estimate-window-uncovered:extra:${e.windowId}`);
  if (reasons.length > 0) return { ok: false, reasons };
  return { ok: true, perWindow: out };
}

// ---------------------------------------------------------------------------
// 鮮度キャッシュ（TTL・最小再取得間隔・single-flight・指数バックオフ: AO-005 §4.4）
// ---------------------------------------------------------------------------

export type RefreshOutcome =
  | { status: 'cached'; sourceId: string; sourceKey: string }
  | { status: 'fetched'; sourceId: string; sourceKey: string; snapshots: PoolSnapshot[] }
  | { status: 'skipped-min-interval'; sourceId: string; sourceKey: string; retryAt: string }
  | { status: 'skipped-backoff'; sourceId: string; sourceKey: string; retryAt: string }
  | { status: 'failed'; sourceId: string; sourceKey: string; error: { name: string; message: string }; retryAt: string };

export interface SourceFetchState {
  lastAttemptAt: number | null;
  lastSuccessAt: number | null;
  lastFailureAt: number | null;
  consecutiveFailures: number;
}

export interface QuotaRefreshCoordinatorOptions {
  quota: Pick<QuotaPolicy, 'maxAgeSeconds' | 'minRefetchIntervalSeconds' | 'refetchFailureBackoffSeconds'>;
  /** 取得したスナップショットの受け口（例: `QuotaReservationManager.ingestSnapshot`）。invalid も渡す。第 2 引数はソースキー。 */
  sink: (snapshots: PoolSnapshot[], sourceKey: string) => void;
  now?: () => Date;
}

/**
 * 鮮度キャッシュの分離キー（M2）。`sourceId` は同種プロバイダーで共通になり得るため、`instanceKey`（対象プール・
 * アカウントの識別子）があれば組にする。
 */
export function quotaSourceKey(source: Pick<QuotaSource, 'sourceId' | 'instanceKey'>): string {
  return source.instanceKey === undefined ? source.sourceId : `${source.sourceId}\u0000${source.instanceKey}`;
}

/**
 * Quota Source ごとの再取得を制御する。状態はすべてソースキー（`sourceId` + `instanceKey`）単位で分離する（M2）。
 * - TTL（`maxAgeSeconds`, 既定 300s）内の成功があれば再取得しない（`ensureFresh`）。
 * - 最小再取得間隔（既定 60s）は強制再取得でも短縮しない。
 * - 同一ソースキーへの同時要求は 1 本にまとめる（single-flight）。同じキーを別のソースオブジェクトが使った場合は、
 *   他方の取得結果を流用せず `failed`（`QuotaSourceKeyConflict`）にする（別アカウントの結果の混線防止）。
 * - 失敗（例外・invalid スナップショット）は 60 → 120 → 300 秒（設定値・上限は末尾値）の指数バックオフ。
 */
export class QuotaRefreshCoordinator {
  readonly #quota: QuotaRefreshCoordinatorOptions['quota'];
  readonly #sink: QuotaRefreshCoordinatorOptions['sink'];
  readonly #now: () => Date;
  readonly #state = new Map<string, SourceFetchState>();
  readonly #inflight = new Map<string, Promise<RefreshOutcome>>();
  readonly #owners = new Map<string, QuotaSource>();

  constructor(options: QuotaRefreshCoordinatorOptions) {
    this.#quota = options.quota;
    this.#sink = options.sink;
    this.#now = options.now ?? (() => new Date());
  }

  static #key(source: string | QuotaSource): string {
    return typeof source === 'string' ? source : quotaSourceKey(source);
  }

  /** 取得状態。ソース（またはソースキー）単位。 */
  state(source: string | QuotaSource): SourceFetchState {
    const s = this.#state.get(QuotaRefreshCoordinator.#key(source));
    return s === undefined
      ? { lastAttemptAt: null, lastSuccessAt: null, lastFailureAt: null, consecutiveFailures: 0 }
      : { ...s };
  }

  /** 直近の成功取得が TTL 内か。 */
  isFresh(source: string | QuotaSource): boolean {
    const s = this.#state.get(QuotaRefreshCoordinator.#key(source));
    return s?.lastSuccessAt != null && this.#now().getTime() - s.lastSuccessAt <= this.#quota.maxAgeSeconds * 1000;
  }

  /** 現在のバックオフ秒数（失敗 n 回目 → 設定列の n 番目、上限は末尾値）。 */
  backoffSeconds(consecutiveFailures: number): number {
    const list = this.#quota.refetchFailureBackoffSeconds;
    if (consecutiveFailures <= 0) return 0;
    return list[Math.min(consecutiveFailures - 1, list.length - 1)] ?? list[list.length - 1] ?? 300;
  }

  /** 同じソースキーを別オブジェクトが使っていないか（混線防止）。初回利用時に所有者として登録する。 */
  #conflict(source: QuotaSource, key: string): RefreshOutcome | null {
    const owner = this.#owners.get(key);
    if (owner === undefined) {
      this.#owners.set(key, source);
      return null;
    }
    if (owner === source) return null;
    return {
      status: 'failed',
      sourceId: source.sourceId,
      sourceKey: key,
      error: { name: 'QuotaSourceKeyConflict', message: 'another quota source uses the same sourceId and instanceKey' },
      retryAt: this.#now().toISOString(),
    };
  }

  /** TTL 内なら再取得せず `cached`。それ以外は `refresh`。 */
  ensureFresh(source: QuotaSource): Promise<RefreshOutcome> {
    const key = quotaSourceKey(source);
    const conflict = this.#conflict(source, key);
    if (conflict !== null) return Promise.resolve(conflict);
    if (this.isFresh(key) && !this.#inflight.has(key)) {
      return Promise.resolve({ status: 'cached', sourceId: source.sourceId, sourceKey: key });
    }
    return this.refresh(source);
  }

  /** 最小間隔・バックオフを守って再取得する。同じソースの実行中の取得があればそれに合流する。 */
  refresh(source: QuotaSource): Promise<RefreshOutcome> {
    const sourceId = source.sourceId;
    const key = quotaSourceKey(source);
    const conflict = this.#conflict(source, key);
    if (conflict !== null) return Promise.resolve(conflict);
    const running = this.#inflight.get(key);
    if (running !== undefined) return running;

    const now = this.#now().getTime();
    const s = this.state(key);
    if (s.lastAttemptAt !== null && now - s.lastAttemptAt < this.#quota.minRefetchIntervalSeconds * 1000) {
      return Promise.resolve({
        status: 'skipped-min-interval',
        sourceId,
        sourceKey: key,
        retryAt: new Date(s.lastAttemptAt + this.#quota.minRefetchIntervalSeconds * 1000).toISOString(),
      });
    }
    if (s.consecutiveFailures > 0 && s.lastFailureAt !== null) {
      const retryAt = s.lastFailureAt + this.backoffSeconds(s.consecutiveFailures) * 1000;
      if (now < retryAt) return Promise.resolve({ status: 'skipped-backoff', sourceId, sourceKey: key, retryAt: new Date(retryAt).toISOString() });
    }

    this.#state.set(key, { ...s, lastAttemptAt: now });
    const run = this.#fetch(source, key, now).finally(() => this.#inflight.delete(key));
    this.#inflight.set(key, run);
    return run;
  }

  async #fetch(source: QuotaSource, key: string, startedAt: number): Promise<RefreshOutcome> {
    const sourceId = source.sourceId;
    const fail = (error: { name: string; message: string }): RefreshOutcome => {
      const prev = this.state(key);
      const failures = prev.consecutiveFailures + 1;
      const failedAt = this.#now().getTime();
      this.#state.set(key, { ...prev, lastAttemptAt: startedAt, lastFailureAt: failedAt, consecutiveFailures: failures });
      return { status: 'failed', sourceId, sourceKey: key, error, retryAt: new Date(failedAt + this.backoffSeconds(failures) * 1000).toISOString() };
    };
    let snapshots: PoolSnapshot[];
    try {
      snapshots = await source.fetchSnapshots();
    } catch (error) {
      // 生のエラーオブジェクト・stderr は保持しない（伏せ字化済みの名前とメッセージのみ）
      return fail(summarizeError(error));
    }
    this.#sink(snapshots, key);
    if (snapshots.length === 0 || snapshots.some((snap) => snap.schemaStatus === 'invalid')) {
      return fail({ name: 'QuotaSnapshotInvalid', message: 'quota source returned no valid snapshot' });
    }
    const prev = this.state(key);
    this.#state.set(key, {
      ...prev,
      lastAttemptAt: startedAt,
      lastSuccessAt: this.#now().getTime(),
      consecutiveFailures: 0,
      lastFailureAt: null,
    });
    return { status: 'fetched', sourceId, sourceKey: key, snapshots };
  }
}
