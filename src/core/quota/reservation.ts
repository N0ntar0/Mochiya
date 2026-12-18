/**
 * 使用枠の原子予約・起動直前再検証・永続同時実行スロット・プラン縮小再評価・保守的反映判定（AO-005 §7–9 / AO-008）。
 *
 * - 永続化は `QuotaStorage` ポート経由のみ（`node:sqlite` は `src/storage/` に隔離）。検査と書込みは
 *   すべて `storage.transaction`（最外側 `BEGIN IMMEDIATE`）の内側で行い、別接続の同時要求を直列化する（RG-CONC）。
 * - 予約は (accountPoolId + modelScopedPoolIds) に適用される全窓を同時に予約し、1 窓でも不足すれば何も書かない。
 * - 起動クレームは同一トランザクションで、プールのライフサイクル・ブロック・planEpoch・鮮度・課金・残量・
 *   永続スロットを再検証する（RG-HIGH-1 / 1b / RG-SLOT）。スロットは精算または明示解放まで保持する。
 * - 精算済み予約は観測で裏付けられた分だけ FIFO で控除対象から外す。無変化の観測を反映済みとみなさない（RG-MED-2 / M2）。
 *   観測された減少は観測区間ごとに記録し、その区間の終わりより前に起動していた予約にだけ帰属させる（H4）。
 *   検証済み（`confidence: 'verified'`・手動入力以外）の観測だけを反映根拠にする（H5）。
 * - 遅延到着・未来時刻の観測、epoch 開始前の観測はプール状態・窓・台帳を一切変えない（H3）。
 * - 取得（数秒かかる外部呼出し）はこのクラスでは行わない。取得結果を `ingestSnapshot` で取り込んでから予約・クレームする。
 */
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import type { QuotaStorage, QuotaWindowKey, ReservationWindowView } from '../contracts/ports.ts';
import { BillingEvidenceSchema, PoolSnapshotSchema, QuotaWindowSchema } from '../contracts/schemas.ts';
import type {
  BillingEvidence,
  ExecutionSlotRecord,
  ModelsConfig,
  PolicyConfig,
  PoolSnapshot,
  QuotaReservationRecord,
  QuotaWindow,
  ReflectionEvent,
  ReflectionLedgerRecord,
  ReservationWindow,
  RouteKey,
  StoredQuotaWindow,
  UnattributedDriftRecord,
  UsagePoolBinding,
  UsagePoolState,
} from '../contracts/schemas.ts';
import { canonicalRouteId } from '../recovery/failure-classifier.ts';
import { redactText } from '../redaction/redact.ts';
import {
  MANUAL_SOURCE,
  appliesToAllModels,
  assessRouteQuota,
  displayRouteId,
  scopeKeyOf,
  shouldReplaceWindow,
  validateConsumptionEstimate,
  windowCapacityReason,
  windowInvalidReason,
  windowKeyOf,
  windowKeyString,
} from './cache.ts';
import type { RouteQuotaAssessment, ValidatedWindowEstimate } from './cache.ts';

const EPSILON = 1e-9;

/** 既定の予約有効期限（未起動のまま放置された held 予約を期限切れにする）。 */
const DEFAULT_HOLD_SECONDS = 900;

/** 単一観測で説明できない減少がこの値（窓 %pt）を超えたらプラン変更を疑う既定値（M4）。 */
const DEFAULT_SUDDEN_DROP_THRESHOLD_PERCENT = 40;

/** 台帳に保持する未割当の観測区間の上限（超過分は古い順に未帰属ドリフトとして捨てる）。 */
const MAX_PENDING_EVENTS = 200;

// ---------------------------------------------------------------------------
// 入出力の型
// ---------------------------------------------------------------------------

export interface QuotaReservationManagerOptions {
  storage: QuotaStorage;
  policy: PolicyConfig;
  now?: () => Date;
  /** 識別子の生成（テスト用）。既定は `<prefix>_<24 hex>`（伏せ字化の対象にならない形）。 */
  idFactory?: (prefix: string) => string;
  /** 単一観測で説明できない減少（窓 %pt）がこれを超えたら `plan-change-pending` に倒す（既定 40）。 */
  suddenDropThresholdPercent?: number;
}

export interface PoolRegistration {
  poolId: string;
  layer?: 'account' | 'model-scoped';
  parentAccountPoolId?: string | null;
  requiredWindowIds: readonly string[];
}

export interface IngestResult {
  accepted: boolean;
  snapshotId: string | null;
  updatedWindows: number;
  planChanged: boolean;
  lifecycle: UsagePoolState['lifecycle'] | null;
  errors: string[];
}

export interface PlanChangeResult {
  poolIds: string[];
  planEpoch: number;
  /** 未起動（held）のまま残っている予約。起動クレームで epoch 不一致として解放される。 */
  heldReservationIds: string[];
  /** 照合対象として保持される進行中予約（claimed / active / unknown_outcome / 未反映の settled）。 */
  retainedReservationIds: string[];
}

export interface ReserveInput {
  reservationId?: string;
  runId: string;
  taskId: string;
  attemptId?: string | null;
  route: RouteKey;
  usagePool: UsagePoolBinding;
  /** `ConsumptionEstimate`。実行時に厳格検証する（RG-HIGH-2 / M3: `routeId` は予約ルートの表示用 ID と一致が必要）。 */
  estimate: unknown;
  /** 共通契約 `BillingEvidence`。型に関わらず実行時に `BillingEvidenceSchema` で検証する（H2）。 */
  billing: BillingEvidence;
  holdSeconds?: number;
}

export type ReserveResult = { ok: true; reservation: QuotaReservationRecord } | { ok: false; reasons: string[] };

export interface ClaimLaunchInput {
  reservationId: string;
  route: RouteKey;
  usagePool: UsagePoolBinding;
  billing: BillingEvidence;
  /** 予約時に attemptId を指定した場合は一致が必要。一度確定した attemptId は変更できない（H7）。 */
  attemptId?: string | null;
  /**
   * クレームと同じトランザクション内で実行する追加の書込み（例: write-ahead の dispatch intent）。
   * 例外ならクレーム全体がロールバックされる。同期関数に限り、Promise / thenable を返したらロールバックして拒否する。
   * `allowWithoutDispatchIntent: true` を明示しない限り必須（起動意図のないクレームを作らない: H7）。
   */
  onClaimed?: (claim: { reservation: QuotaReservationRecord; slot: ExecutionSlotRecord }) => void;
  /** 起動意図の書込みなしでクレームすることを明示的に許可する（既定 false）。 */
  allowWithoutDispatchIntent?: boolean;
}

export type ClaimLaunchResult =
  | { ok: true; reservation: QuotaReservationRecord; slot: ExecutionSlotRecord }
  | { ok: false; reasons: string[]; released: boolean };

// ---------------------------------------------------------------------------
// 補助
// ---------------------------------------------------------------------------

function defaultIdFactory(prefix: string): string {
  return `${prefix}_${randomBytes(12).toString('hex')}`;
}

/** 識別子として永続化できる値か（伏せ字化で変わる値・改行・過長を拒否）。ストレージの検査と同じ基準。 */
function isPersistableId(value: string): boolean {
  return value !== '' && value.length <= 200 && !/[\r\n\t]/.test(value) && redactText(value) === value;
}

function poolIdsOf(binding: UsagePoolBinding): string[] {
  if (binding.accountPoolId === null) return [];
  return [binding.accountPoolId, ...binding.modelScopedPoolIds.filter((id) => id !== binding.accountPoolId)];
}

function sameSet(a: readonly string[], b: readonly string[]): boolean {
  const sa = new Set(a);
  const sb = new Set(b);
  return sa.size === sb.size && [...sa].every((x) => sb.has(x));
}

/**
 * 窓期間が実際に切り替わったか（H5）。両方が既知で、新しい resetsAt が旧期間の resetsAt より後で、
 * かつ旧期間のリセット時刻が観測時点で到来している場合のみ。不明→既知・未到来のリセット変更は同一期間とみなす（保守側）。
 */
function periodRolledOver(previous: string | null, next: string | null, observedAt: string): boolean {
  if (previous === null || next === null) return false;
  const prev = Date.parse(previous);
  return Date.parse(next) > prev && Date.parse(observedAt) >= prev;
}

/** 未反映残差の減算（反映判定）の根拠にできる観測か。未検証・推定・手動入力は使わない（H5）。 */
function isReflectable(w: Pick<StoredQuotaWindow, 'confidence' | 'source' | 'remainingPercent'>): boolean {
  return w.confidence === 'verified' && w.source !== MANUAL_SOURCE && w.remainingPercent !== null;
}

function laterIso(a: string | null, b: string): string {
  return a !== null && Date.parse(a) > Date.parse(b) ? a : b;
}

/**
 * 課金区分の許可（HF-2）。入力は型に関わらず共通契約 `BillingEvidenceSchema` で実行時に検証する（H2 / M1）。
 * 不正な形（区分の欠落・未知の区分・未知のフィールド）は `billing-invalid`。`unknown` は `allowPaidApi` に関わらず
 * 常に拒否、`paid-api` は `allowPaidApi: true` かつ予算上限設定済みの場合のみ。確認時刻が現在より未来なら
 * `billing-evidence-future`（許容スキューなし）、`maxAgeSeconds` より古ければ `billing-evidence-stale`。
 */
export function billingRejectReason(
  billing: unknown,
  policy: Pick<PolicyConfig, 'allowPaidApi'> & { quota: Pick<PolicyConfig['quota'], 'maxAgeSeconds'> },
  now: Date,
): string | null {
  const parsed = BillingEvidenceSchema.safeParse(billing);
  if (!parsed.success) return 'billing-invalid';
  const b = parsed.data;
  if (b.class === 'unknown') return 'billing-unknown';
  if (b.evidence.length === 0) return 'billing-invalid';
  if (b.class === 'paid-api' && !(policy.allowPaidApi && b.budgetCapConfigured === true)) {
    return 'billing-paid-api-not-allowed';
  }
  const verifiedAt = b.verifiedAt === null ? Number.NaN : Date.parse(b.verifiedAt);
  if (!Number.isFinite(verifiedAt)) return 'billing-evidence-stale';
  if (verifiedAt > now.getTime()) return 'billing-evidence-future';
  if (now.getTime() - verifiedAt > policy.quota.maxAgeSeconds * 1000) return 'billing-evidence-stale';
  return null;
}

/** プール識別子の一覧（モデル設定の `pools`）から登録用の値を作る。ID はユーザー設定から読み、コアに埋め込まない。 */
export function poolRegistrationsFromConfig(models: Pick<ModelsConfig, 'pools'>): PoolRegistration[] {
  return models.pools.map((p) => ({ poolId: p.id, layer: 'account', parentAccountPoolId: null, requiredWindowIds: p.requiredWindowIds }));
}

// ---------------------------------------------------------------------------
// QuotaReservationManager
// ---------------------------------------------------------------------------

export class QuotaReservationManager {
  readonly #storage: QuotaStorage;
  readonly #policy: PolicyConfig;
  readonly #now: () => Date;
  readonly #newId: (prefix: string) => string;
  readonly #suddenDropThreshold: number;

  constructor(options: QuotaReservationManagerOptions) {
    this.#storage = options.storage;
    this.#policy = options.policy;
    this.#now = options.now ?? (() => new Date());
    this.#newId = options.idFactory ?? defaultIdFactory;
    const threshold = options.suddenDropThresholdPercent ?? DEFAULT_SUDDEN_DROP_THRESHOLD_PERCENT;
    if (!Number.isFinite(threshold) || threshold <= 0 || threshold > 100) throw new Error('suddenDropThresholdPercent must be within (0, 100]');
    this.#suddenDropThreshold = threshold;
  }

  get #repo() {
    return this.#storage.quota;
  }

  #iso(): string {
    return this.#now().toISOString();
  }

  // -------------------------------------------------------------------------
  // プール登録・状態
  // -------------------------------------------------------------------------

  /** プールを登録する（既存プールは必須窓の構成だけを更新し、epoch・ライフサイクルは保持する）。 */
  registerPools(registrations: readonly PoolRegistration[]): void {
    const at = this.#iso();
    this.#storage.transaction(() => {
      for (const r of registrations) {
        const current = this.#repo.getPool(r.poolId);
        if (current !== null) {
          this.#repo.upsertPool({ ...current, requiredWindowIds: [...r.requiredWindowIds], updatedAt: at });
          continue;
        }
        this.#repo.upsertPool({
          poolId: r.poolId,
          layer: r.layer ?? 'account',
          parentAccountPoolId: r.parentAccountPoolId ?? null,
          lifecycle: 'active',
          providerBlocked: false,
          blockedUntil: null,
          blockedAt: null,
          planEpoch: 0,
          observedPlanIdentity: null,
          requiredWindowIds: [...r.requiredWindowIds],
          stickyScopedWindows: [],
          epochStartedAt: null,
          planChangeDetectedAt: null,
          planConfirmed: true,
          latestSnapshotId: null,
          latestSchemaStatus: null,
          latestObservedAt: null,
          lastFullObservedAt: null,
          updatedAt: at,
        });
      }
    });
  }

  getPool(poolId: string): UsagePoolState | null {
    return this.#repo.getPool(poolId);
  }

  /**
   * プロバイダーの rate-limit / quota 応答を受けたプールを新規割当停止にする。解除は、ブロック記録時刻より後に
   * 取得された有効な観測（`blockedUntil` があればそれ以降）でのみ行う（H3: ブロック前の遅延観測では解除しない）。
   */
  reportProviderBlocked(poolId: string, blockedUntil: string | null): void {
    this.#storage.transaction(() => {
      const pool = this.#requirePool(poolId);
      const at = this.#iso();
      this.#repo.upsertPool({ ...pool, providerBlocked: true, blockedUntil, blockedAt: laterIso(pool.blockedAt, at), updatedAt: at });
    });
  }

  /** 永続同時実行スロットの上限ポリシー（1–3）。SQLite が挿入時にも強制する（M5）。 */
  setSlotPolicy(maxSlots: number): void {
    this.#storage.transaction(() => this.#repo.setSlotPolicy(maxSlots, this.#iso()));
  }

  getSlotPolicy(): number {
    return this.#repo.getSlotPolicy();
  }

  #requirePool(poolId: string): UsagePoolState {
    const pool = this.#repo.getPool(poolId);
    if (pool === null) throw new Error('usage pool is not registered');
    return pool;
  }

  // -------------------------------------------------------------------------
  // スナップショット取り込み（ウィンドウ単位マージ・プラン変更検出・反映判定）
  // -------------------------------------------------------------------------

  /**
   * スナップショットを取り込む。窓はウィンドウ単位でマージし（未報告窓を消さない）、
   * 範囲外値は残量不明（null）として保存する（推測で埋めない）。planEpoch はコアが付与する。
   * 次の観測は何も変えずに拒否する（H3 / H6）: 未来時刻・取り込み済みの最新観測より古い（遅延到着）・
   * 現在の epoch 開始前・スナップショットのプールとも、その子のモデル固有プールとも無関係な別プールの窓を含む。
   */
  ingestSnapshot(raw: PoolSnapshot): IngestResult {
    return this.#storage.transaction(() => this.#ingest(raw));
  }

  #ingest(raw: PoolSnapshot): IngestResult {
    const now = this.#now();
    const at = now.toISOString();
    const errors: string[] = [];
    const reject = (reason: string, lifecycle: UsagePoolState['lifecycle'] | null = null): IngestResult => ({
      accepted: false,
      snapshotId: null,
      updatedWindows: 0,
      planChanged: false,
      lifecycle,
      errors: [reason],
    });
    // 見出し（窓以外）は厳格に検証し、窓は 1 件ずつ検証する
    const header = PoolSnapshotSchema.innerType().extend({ windows: z.array(z.unknown()) }).safeParse(raw);
    const rawPoolId = (raw as { poolId?: unknown }).poolId;
    const poolId = header.success ? header.data.poolId : typeof rawPoolId === 'string' ? rawPoolId : null;
    let pool = poolId === null ? null : this.#repo.getPool(poolId);
    if (pool === null || poolId === null) return reject('pool-unregistered');

    const snap = header.success ? header.data : null;
    const observedAt = snap?.observedAt ?? at;
    const observedMs = Date.parse(observedAt);
    // H3: 観測時刻の単調性（未来・遅延到着・epoch 開始前の観測でプラン識別子・残量・ブロックを動かさない）
    if (observedMs > now.getTime()) return reject('observation-in-future', pool.lifecycle);
    if (pool.latestObservedAt !== null && observedMs < Date.parse(pool.latestObservedAt)) return reject('stale-observation', pool.lifecycle);
    if (pool.epochStartedAt !== null && observedMs < Date.parse(pool.epochStartedAt)) return reject('pre-epoch-observation', pool.lifecycle);

    const snapshotId = header.success && isPersistableId(header.data.snapshotId) && this.#repo.getSnapshot(header.data.snapshotId) === null
      ? header.data.snapshotId
      : this.#newId('snap');

    // 窓は 1 件ずつ検証する。範囲外・非有限の残量は破棄し、残量不明として扱う（U-4 → 推測しない）
    const windows: QuotaWindow[] = [];
    const schemaStatus: 'ok' | 'invalid' = header.success ? header.data.schemaStatus : 'invalid';
    if (!header.success) errors.push('snapshot-schema-invalid');
    if (header.success && schemaStatus === 'ok') {
      for (const w of header.data.windows) {
        const parsed = QuotaWindowSchema.safeParse(w);
        if (parsed.success) {
          windows.push(parsed.data);
          continue;
        }
        const salvaged = QuotaWindowSchema.safeParse({ ...(w as object), remainingPercent: null, confidence: 'unknown' });
        if (salvaged.success) {
          errors.push(`out-of-range:${isPersistableId(salvaged.data.windowId) ? salvaged.data.windowId : 'window'}`);
          windows.push(salvaged.data);
        } else {
          errors.push('window-schema-invalid');
        }
      }
    }
    // H6: 別プール窓の上書き防止。スナップショットのプールか、その子として登録済み（または未登録 = 子として登録する）
    // モデル固有プールの窓だけを受け付け、無関係な登録済みプールの窓を 1 つでも含むスナップショットは丸ごと拒否する
    for (const w of windows) {
      if (w.poolId === pool.poolId) continue;
      const other = this.#repo.getPool(w.poolId);
      if (other !== null && other.parentAccountPoolId !== pool.poolId) return reject('foreign-pool-window', pool.lifecycle);
    }

    const completeness = snap?.completeness ?? 'partial';
    const identity = snap?.observedPlanIdentity ?? null;

    // プラン識別子の変化検出（AO-005 §8.1）
    let planChanged = false;
    if (schemaStatus === 'ok' && identity !== null) {
      const id = redactText(identity);
      if (pool.observedPlanIdentity === null) {
        pool = { ...pool, observedPlanIdentity: id, planConfirmed: true, updatedAt: at };
        this.#repo.upsertPool(pool);
      } else if (pool.observedPlanIdentity !== id) {
        this.#bumpEpoch(pool.poolId, id, observedAt);
        pool = this.#requirePool(pool.poolId);
        planChanged = true;
      } else if (!pool.planConfirmed && pool.lifecycle !== 'plan-change-pending') {
        pool = { ...pool, planConfirmed: true, updatedAt: at };
        this.#repo.upsertPool(pool);
      } else if (!pool.planConfirmed && pool.planChangeDetectedAt !== null && observedMs > Date.parse(pool.planChangeDetectedAt)) {
        // 検出後に観測された同一識別子は、新プラン（= 変更なし）の確認として扱う
        pool = { ...pool, planConfirmed: true, updatedAt: at };
        this.#repo.upsertPool(pool);
      }
    }

    this.#repo.insertSnapshot({
      snapshotId,
      poolId: pool.poolId,
      planEpoch: pool.planEpoch,
      observedPlanIdentity: identity,
      observedAt,
      source: snap?.source ?? 'unknown-source',
      completeness,
      schemaStatus,
      windowCount: windows.length,
      errors: [...(snap?.errors ?? []), ...errors],
      ingestedAt: at,
    });

    if (schemaStatus === 'invalid') {
      // 既存窓は上書き・削除しない。各窓は自身の observedAt で失効する（U-1 / U-5）
      this.#repo.upsertPool({
        ...pool,
        latestSnapshotId: snapshotId,
        latestSchemaStatus: 'invalid',
        latestObservedAt: laterIso(pool.latestObservedAt, observedAt),
        updatedAt: at,
      });
      return { accepted: true, snapshotId, updatedWindows: 0, planChanged, lifecycle: pool.lifecycle, errors };
    }

    let updated = 0;
    let hasWindowError = errors.length > 0;
    const suddenDrops: string[] = [];
    const touchedPools = new Map<string, UsagePoolState>([[pool.poolId, pool]]);
    /** このスナップショットが対象プール自身について報告した有効・非手動の窓 ID（full 実質検証: R2-4）。 */
    const reportedPoolWindows = new Set<string>();
    /** このスナップショットで更新されたプロバイダー由来・検証済み窓があるプール（ブロック解除検証: R2-2）。 */
    const verifiedUpdatedPools = new Set<string>();
    for (const w of windows) {
      if (!isPersistableId(w.poolId) || !isPersistableId(w.windowId)) {
        errors.push('window-id-rejected');
        hasWindowError = true;
        continue;
      }
      if (Date.parse(w.observedAt) > now.getTime()) {
        errors.push(`window-observed-in-future:${w.windowId}`);
        hasWindowError = true;
        continue;
      }
      let owner = touchedPools.get(w.poolId) ?? this.#repo.getPool(w.poolId);
      if (owner === null) {
        // 未登録のモデル固有プール: スナップショットのプールの子として登録する（ID は観測から動的に得る）
        owner = {
          ...pool,
          poolId: w.poolId,
          layer: 'model-scoped',
          parentAccountPoolId: pool.poolId,
          requiredWindowIds: [],
          stickyScopedWindows: [],
          latestSnapshotId: null,
          latestSchemaStatus: null,
          latestObservedAt: null,
          lastFullObservedAt: null,
          updatedAt: at,
        };
        this.#repo.upsertPool(owner);
      }
      if (owner.epochStartedAt !== null && Date.parse(w.observedAt) < Date.parse(owner.epochStartedAt)) {
        errors.push(`pre-epoch-observation:${w.windowId}`);
        hasWindowError = true;
        continue;
      }
      let appliesToModels = appliesToAllModels(w.appliesToModels) ? undefined : w.appliesToModels;
      if (appliesToModels !== undefined && !appliesToModels.every(isPersistableId)) {
        // 永続化できないモデル ID は全モデルへ保守適用する（取りこぼしによる過剰割当を防ぐ）
        errors.push(`scope-models-unpersistable:${w.windowId}`);
        appliesToModels = undefined;
      }
      const stamped: StoredQuotaWindow = {
        poolId: w.poolId,
        windowId: w.windowId,
        kind: w.kind,
        scope: w.scope,
        remainingPercent: w.remainingPercent,
        resetsAt: w.resetsAt,
        ...(w.durationMinutes === undefined ? {} : { durationMinutes: w.durationMinutes }),
        observedAt: w.observedAt,
        source: w.source,
        confidence: w.confidence,
        ...(appliesToModels === undefined ? {} : { appliesToModels: [...appliesToModels] }),
        required: w.required,
        planEpoch: owner.planEpoch,
        snapshotId,
      };
      // 一度観測されたモデル固有窓と、必須と報告された account 窓は、以後その対象について必須（AO-005 §4.3 (c) / H6）
      if (stamped.scope === 'model' || stamped.required) owner = this.#withSticky(owner, stamped);
      touchedPools.set(owner.poolId, owner);
      const previous = this.#repo.getWindow(windowKeyOf(stamped));
      // R3-3: アカウントプールの必須窓照合は scope: 'account' かつ全モデル適用の窓だけを対象とする（同名 model 窓の迂回を防ぐ）
      if (
        stamped.poolId === pool.poolId &&
        stamped.source !== MANUAL_SOURCE &&
        (pool.layer !== 'account' || (stamped.scope === 'account' && appliesToAllModels(stamped.appliesToModels))) &&
        (previous === null || Date.parse(stamped.observedAt) >= Date.parse(previous.observedAt))
      ) {
        reportedPoolWindows.add(stamped.windowId);
      }
      if (shouldReplaceWindow(previous, stamped)) {
        this.#repo.upsertWindow(stamped);
        updated += 1;
        if (this.#reflect(previous, stamped, snapshotId, now)) suddenDrops.push(stamped.windowId);
        if (stamped.remainingPercent !== null && isReflectable(stamped)) {
          verifiedUpdatedPools.add(owner.poolId);
        }
      }
    }

    for (const p of touchedPools.values()) {
      const fresh = this.#repo.getPool(p.poolId) ?? p;
      // H3 / R2-2 / R3-1: ブロック記録より後に取得されたプロバイダー由来・検証済み観測（アカウントプールは
      // scope: 'account' の全必須窓）でのみ解除する。手動・推定・別モデル窓（同一 windowId を含む）では解除しない。
      let blockedCleared = false;
      if (fresh.providerBlocked && fresh.blockedAt !== null && verifiedUpdatedPools.has(p.poolId)) {
        const blockedAtMs = Date.parse(fresh.blockedAt);
        const blockedUntilMs = fresh.blockedUntil === null ? null : Date.parse(fresh.blockedUntil);
        const postBlockProof = this.#repo
          .listWindows([p.poolId])
          .filter(
            (w) =>
              w.poolId === p.poolId &&
              w.planEpoch === fresh.planEpoch &&
              w.remainingPercent !== null &&
              isReflectable(w) &&
              Date.parse(w.observedAt) > blockedAtMs &&
              (blockedUntilMs === null || Date.parse(w.observedAt) >= blockedUntilMs),
          );
        if (fresh.layer === 'account') {
          const provedIds = new Set(
            postBlockProof
              .filter((w) => w.scope === 'account' && appliesToAllModels(w.appliesToModels))
              .map((w) => w.windowId),
          );
          blockedCleared = fresh.requiredWindowIds.length > 0 && fresh.requiredWindowIds.every((id) => provedIds.has(id));
        } else {
          blockedCleared = postBlockProof.length > 0;
        }
      }
      const isSnapshotPool = p.poolId === pool.poolId;
      // H6 / R2-4: 実質的な full 取得（窓検証エラーなし・非手動の有効窓あり・全必須窓を報告）のときだけ lastFullObservedAt を更新する
      const validFullSnapshot =
        completeness === 'full' &&
        !hasWindowError &&
        reportedPoolWindows.size > 0 &&
        (fresh.requiredWindowIds.length === 0 || fresh.requiredWindowIds.every((id) => reportedPoolWindows.has(id)));
      this.#repo.upsertPool({
        ...fresh,
        stickyScopedWindows: p.stickyScopedWindows,
        ...(isSnapshotPool
          ? {
              latestSnapshotId: snapshotId,
              latestSchemaStatus: 'ok' as const,
              latestObservedAt: laterIso(fresh.latestObservedAt, observedAt),
              ...(validFullSnapshot ? { lastFullObservedAt: laterIso(fresh.lastFullObservedAt, observedAt) } : {}),
            }
          : {}),
        ...(blockedCleared ? { providerBlocked: false, blockedUntil: null, blockedAt: null } : {}),
        updatedAt: at,
      });
    }

    if (suddenDrops.length > 0) {
      // M4: 予約で説明できない急減は管理外消費またはプラン縮小の疑い。確認まで新規割当を止める（epoch は変えない）
      for (const id of suddenDrops) errors.push(`sudden-drop-suspected:${id}`);
      const current = this.#requirePool(pool.poolId);
      if (current.lifecycle !== 'disabled') {
        this.#repo.upsertPool({
          ...current,
          lifecycle: 'plan-change-pending',
          planConfirmed: false,
          planChangeDetectedAt: laterIso(current.planChangeDetectedAt, observedAt),
          updatedAt: at,
        });
      }
    }

    const lifecycle = this.#tryResolvePlanChange(pool.poolId, now);
    return { accepted: true, snapshotId, updatedWindows: updated, planChanged, lifecycle, errors };
  }

  #withSticky(pool: UsagePoolState, w: StoredQuotaWindow): UsagePoolState {
    const k = scopeKeyOf(w.appliesToModels);
    if (pool.stickyScopedWindows.some((s) => s.poolId === w.poolId && s.windowId === w.windowId && scopeKeyOf(s.appliesToModels) === k)) {
      return pool;
    }
    return {
      ...pool,
      stickyScopedWindows: [
        ...pool.stickyScopedWindows,
        { poolId: w.poolId, windowId: w.windowId, ...(w.appliesToModels === undefined ? {} : { appliesToModels: [...w.appliesToModels] }) },
      ],
    };
  }

  // -------------------------------------------------------------------------
  // プラン縮小（AO-005 §8）
  // -------------------------------------------------------------------------

  /**
   * プラン変更（縮小）を原子的に反映する。プール（と子のモデル固有プール）を `plan-change-pending` にして
   * planEpoch を +1 し、旧 epoch の観測を判定不可にする。進行中予約は照合対象として保持し、新規予約・
   * 未起動予約の起動クレームを停止する。`newPlanIdentity` が分かっていれば新プランの識別済みとして扱う。
   */
  reportPlanChange(poolId: string, change: { newPlanIdentity: string | null }): PlanChangeResult {
    return this.#storage.transaction(() => {
      const identity = change.newPlanIdentity === null ? null : redactText(change.newPlanIdentity);
      const poolIds = this.#bumpEpoch(poolId, identity, this.#iso());
      const pool = this.#requirePool(poolId);
      const rows = this.#repo.listReservationWindows(poolIds);
      const held = new Set<string>();
      const retained = new Set<string>();
      for (const r of rows) {
        if (r.status === 'held') held.add(r.reservationId);
        else if (r.status !== 'settled' || r.unreflectedPercent > EPSILON) retained.add(r.reservationId);
      }
      return { poolIds, planEpoch: pool.planEpoch, heldReservationIds: [...held].sort(), retainedReservationIds: [...retained].sort() };
    });
  }

  /** ユーザーによる新プランの明示確認（識別子が観測できない経路向け）。条件が揃えば `active` に戻す。 */
  confirmPlan(poolId: string, planIdentity: string): UsagePoolState['lifecycle'] {
    return this.#storage.transaction(() => {
      const pool = this.#requirePool(poolId);
      this.#repo.upsertPool({ ...pool, observedPlanIdentity: redactText(planIdentity), planConfirmed: true, updatedAt: this.#iso() });
      return this.#tryResolvePlanChange(poolId, this.#now());
    });
  }

  #bumpEpoch(poolId: string, identity: string | null, detectedAt: string): string[] {
    const at = this.#iso();
    const targets = [this.#requirePool(poolId), ...this.#repo.listPools().filter((p) => p.parentAccountPoolId === poolId)];
    for (const p of targets) {
      this.#repo.upsertPool({
        ...p,
        lifecycle: p.lifecycle === 'disabled' ? 'disabled' : 'plan-change-pending',
        planEpoch: p.planEpoch + 1,
        ...(p.poolId === poolId ? { observedPlanIdentity: identity } : {}),
        planConfirmed: identity !== null,
        planChangeDetectedAt: laterIso(p.planChangeDetectedAt, detectedAt),
        // H3: epoch 開始時刻は巻き戻さない（SQLite トリガーでも拒否する）
        epochStartedAt: laterIso(p.epochStartedAt, detectedAt),
        // 新 epoch で full スナップショットを取り込むまで判定不可（H6）
        lastFullObservedAt: null,
        updatedAt: at,
      });
    }
    return targets.map((p) => p.poolId);
  }

  /**
   * `plan-change-pending` の解除（AO-005 §8.3）: 検出時刻より後の新鮮な full スナップショット、
   * 新プランの識別（観測またはユーザー確認）、必須窓がすべて存在し U-1〜U-8 を通過、のすべてを満たす場合のみ。
   */
  #tryResolvePlanChange(poolId: string, now: Date): UsagePoolState['lifecycle'] {
    const pool = this.#requirePool(poolId);
    if (pool.lifecycle !== 'plan-change-pending') return pool.lifecycle;
    if (!pool.planConfirmed || pool.latestSnapshotId === null || pool.planChangeDetectedAt === null) return pool.lifecycle;
    const snap = this.#repo.getSnapshot(pool.latestSnapshotId);
    if (snap === null || snap.completeness !== 'full' || snap.schemaStatus !== 'ok') return pool.lifecycle;
    if (!(Date.parse(snap.observedAt) > Date.parse(pool.planChangeDetectedAt))) return pool.lifecycle;
    if (snap.observedPlanIdentity !== null && redactText(snap.observedPlanIdentity) !== pool.observedPlanIdentity) return pool.lifecycle;
    const windows = this.#repo.listWindows([poolId]);
    for (const id of pool.requiredWindowIds) {
      const w = windows.find((x) => x.windowId === id && x.planEpoch === pool.planEpoch);
      if (w === undefined || windowInvalidReason(w, pool, now, this.#policy.quota) !== null) return pool.lifecycle;
    }
    const at = now.toISOString();
    const targets = [pool, ...this.#repo.listPools().filter((p) => p.parentAccountPoolId === poolId && p.lifecycle === 'plan-change-pending')];
    for (const p of targets) this.#repo.upsertPool({ ...p, lifecycle: 'active', updatedAt: at });
    return 'active';
  }

  // -------------------------------------------------------------------------
  // 評価（Router への入力）
  // -------------------------------------------------------------------------

  /** 窓キー → 控除量（解放以外の予約の未反映量。held / claimed / active / unknown_outcome は上側推定の全量）。 */
  #holds(poolIds: readonly string[], excludeReservationId?: string): Map<string, number> {
    const holds = new Map<string, number>();
    for (const r of this.#repo.listReservationWindows(poolIds)) {
      if (r.reservationId === excludeReservationId) continue;
      const amount = r.status === 'settled' ? r.unreflectedPercent : r.upperPercent;
      if (amount <= 0) continue;
      const k = windowKeyString({ poolId: r.poolId, windowId: r.windowId, scopeKey: r.scopeKey });
      holds.set(k, (holds.get(k) ?? 0) + amount);
    }
    return holds;
  }

  #assess(
    route: RouteKey,
    usagePool: UsagePoolBinding,
    now: Date,
    options: { excludeReservationId?: string; manualWindows?: readonly StoredQuotaWindow[] } = {},
  ): RouteQuotaAssessment {
    const poolIds = poolIdsOf(usagePool);
    const pools = new Map<string, UsagePoolState>();
    for (const id of poolIds) {
      const p = this.#repo.getPool(id);
      if (p !== null) pools.set(id, p);
    }
    for (const p of this.#repo.listPools()) {
      if (p.parentAccountPoolId !== null && pools.has(p.parentAccountPoolId) && !pools.has(p.poolId)) pools.set(p.poolId, p);
    }
    const binding: UsagePoolBinding = {
      accountPoolId: usagePool.accountPoolId,
      modelScopedPoolIds: [...new Set([...usagePool.modelScopedPoolIds, ...[...pools.values()].filter((p) => p.layer === 'model-scoped').map((p) => p.poolId)])],
    };
    const allIds = poolIdsOf(binding);
    return assessRouteQuota({
      modelId: route.modelId,
      usagePool: binding,
      pools,
      windows: options.manualWindows ?? this.#repo.listWindows(allIds),
      holds: this.#holds(allIds, options.excludeReservationId),
      now,
      quota: this.#policy.quota,
      options: { allowManual: options.manualWindows !== undefined },
    });
  }

  /** ルートの使用枠評価（U-1〜U-8・プール状態・実効残量）。 */
  assessRoute(route: RouteKey, usagePool: UsagePoolBinding): RouteQuotaAssessment {
    return this.#assess(route, usagePool, this.#now());
  }

  /**
   * 手動入力窓による評価（AO-005 §5.3 の明示承認付き限定実行用）。手動窓は `source: 'manual'`・
   * `confidence: 'estimated'`・0–100 の範囲内であることを要し、プールの状態（plan-change-pending 等）は緩和しない。
   */
  assessRouteWithManualWindows(route: RouteKey, usagePool: UsagePoolBinding, manualWindows: readonly QuotaWindow[]): RouteQuotaAssessment {
    const now = this.#now();
    const stamped: StoredQuotaWindow[] = [];
    for (const w of manualWindows) {
      const parsed = QuotaWindowSchema.safeParse(w);
      if (!parsed.success || parsed.data.source !== MANUAL_SOURCE || parsed.data.confidence !== 'estimated') {
        return { status: 'unknown', reason: 'manual-window-invalid', pools: [] };
      }
      const pool = this.#repo.getPool(parsed.data.poolId);
      stamped.push({ ...parsed.data, planEpoch: pool?.planEpoch ?? -1, snapshotId: null });
    }
    return this.#assess(route, usagePool, now, { manualWindows: stamped });
  }

  /** 保持中の永続同時実行スロット数（HF-7 の入力）。 */
  activeSlotCount(): number {
    return this.#repo.listSlots('held').length;
  }

  listDrift(poolId?: string): UnattributedDriftRecord[] {
    return this.#repo.listDrift(poolId);
  }

  getReservation(reservationId: string): QuotaReservationRecord | null {
    return this.#repo.getReservation(reservationId);
  }

  // -------------------------------------------------------------------------
  // 原子予約（AO-005 §7.3）
  // -------------------------------------------------------------------------

  /**
   * 共有プールとモデル固有枠の全適用窓を同時に予約する。`BEGIN IMMEDIATE` の中で、課金・プール状態・
   * U-1〜U-8・推定値・全窓の実効残量（安全バッファ・stop バンド）・タスク排他を検査し、すべて満たす場合のみ
   * `held` 予約を書く。1 つでも違反すれば何も書かない。
   */
  reserve(input: ReserveInput): ReserveResult {
    return this.#storage.transaction((): ReserveResult => {
      const now = this.#now();
      const at = now.toISOString();
      const billing = billingRejectReason(input.billing, this.#policy, now);
      if (billing !== null) return { ok: false, reasons: [billing] };

      const assessment = this.#assess(input.route, input.usagePool, now);
      if (assessment.status !== 'ok') return { ok: false, reasons: [assessment.reason] };

      const estimate = validateConsumptionEstimate(input.estimate, assessment.windows.map((w) => w.key), displayRouteId(input.route));
      if (!estimate.ok) return { ok: false, reasons: estimate.reasons };

      const reasons = this.#capacityReasons(assessment, estimate.perWindow);
      if (reasons.length > 0) return { ok: false, reasons };

      if (this.#repo.hasUnresolvedReservation(input.taskId)) return { ok: false, reasons: ['task-has-unresolved-reservation'] };

      const byKey = new Map(assessment.windows.map((w) => [windowKeyString(w.key), w]));
      const windows: ReservationWindow[] = estimate.perWindow.map((e) => {
        const observed = byKey.get(windowKeyString(e.key));
        return {
          poolId: e.poolId,
          windowId: e.windowId,
          ...(e.appliesToModels === undefined ? {} : { appliesToModels: [...e.appliesToModels] }),
          lowerPercent: e.lowerPercent,
          expectedPercent: e.expectedPercent,
          upperPercent: e.upperPercent,
          unreflectedPercent: e.upperPercent,
          baselineRemainingPercent: observed?.observedRemaining ?? null,
          periodResetsAt: observed?.resetsAt ?? null,
          // 基準観測時刻は起動クレームで確定する（予約から起動までの減少をこの予約へ帰属させない: H4）
          baselineObservedAt: null,
        };
      });
      const record: QuotaReservationRecord = {
        reservationId: input.reservationId ?? this.#newId('rsv'),
        runId: input.runId,
        taskId: input.taskId,
        attemptId: input.attemptId ?? null,
        routeId: canonicalRouteId(input.route),
        status: 'held',
        poolIds: [...new Set(assessment.windows.map((w) => w.poolId))].sort(),
        planEpochs: Object.fromEntries(assessment.pools.map((p) => [p.poolId, p.planEpoch])),
        snapshotIds: [...new Set(assessment.windows.map((w) => w.snapshotId).filter((id): id is string => id !== null))].sort(),
        windows,
        createdAt: at,
        updatedAt: at,
        expiresAt: new Date(now.getTime() + (input.holdSeconds ?? DEFAULT_HOLD_SECONDS) * 1000).toISOString(),
        claimedAt: null,
        activeAt: null,
        settledAt: null,
        releasedAt: null,
        releaseReason: null,
      };
      this.#repo.insertReservation(record);
      return { ok: true, reservation: this.#repo.getReservation(record.reservationId) ?? record };
    });
  }

  #capacityReasons(assessment: Extract<RouteQuotaAssessment, { status: 'ok' }>, perWindow: readonly ValidatedWindowEstimate[]): string[] {
    const reasons: string[] = [];
    const upper = new Map(perWindow.map((e) => [windowKeyString(e.key), e.upperPercent]));
    for (const w of assessment.windows) {
      const reason = windowCapacityReason(w, upper.get(windowKeyString(w.key)) ?? 0, this.#policy.quota);
      if (reason !== null) reasons.push(reason);
    }
    return reasons;
  }

  // -------------------------------------------------------------------------
  // 起動直前クレーム（AO-005 §7.4）
  // -------------------------------------------------------------------------

  /**
   * 起動直前の原子再検証。`held` 予約について、同一トランザクションで
   * ① プールの lifecycle（plan-change-pending / disabled は拒否）② providerBlocked ③ planEpoch 一致
   * ④ 鮮度・リセット経過（U-1〜U-8）⑤ 課金 ⑥ 自身を除く全窓の残量・安全バッファ・stop バンド
   * ⑦ 永続同時実行スロットの空き、を検査し、すべて満たす場合だけ `claimed` にしてスロットを取得する。
   * lifecycle / epoch の不一致は予約を `released`（終端）にする。鮮度切れ等は `held` のまま拒否する
   * （ロック外で再取得してから再試行する）。
   */
  claimLaunch(input: ClaimLaunchInput): ClaimLaunchResult {
    return this.#storage.transaction((): ClaimLaunchResult => {
      const now = this.#now();
      const at = now.toISOString();
      // H7: 起動意図（dispatch intent）を同一トランザクションで書かないクレームは明示許可がない限り作らない
      if (input.onClaimed === undefined && input.allowWithoutDispatchIntent !== true) {
        return { ok: false, reasons: ['dispatch-intent-callback-required'], released: false };
      }
      const r = this.#repo.getReservation(input.reservationId);
      if (r === null) return { ok: false, reasons: ['reservation-not-found'], released: false };
      if (r.status !== 'held') return { ok: false, reasons: [`reservation-not-held:${r.status}`], released: false };
      if (canonicalRouteId(input.route) !== r.routeId) return { ok: false, reasons: ['route-mismatch'], released: false };
      // H7: 予約に固定された attemptId と異なる試行ではクレームしない
      if (input.attemptId !== undefined && input.attemptId !== null && r.attemptId !== null && input.attemptId !== r.attemptId) {
        return { ok: false, reasons: ['attempt-id-mismatch'], released: false };
      }
      if (r.expiresAt !== null && now.getTime() > Date.parse(r.expiresAt)) {
        this.#releaseInTx(r.reservationId, 'reservation-expired', at);
        return { ok: false, reasons: ['reservation-expired'], released: true };
      }

      // ①〜③ プール状態と planEpoch
      const terminal: string[] = [];
      const blocking: string[] = [];
      for (const poolId of r.poolIds) {
        const pool = this.#repo.getPool(poolId);
        if (pool === null) {
          terminal.push(`pool-unbound:${poolId}`);
          continue;
        }
        if (pool.lifecycle === 'plan-change-pending') terminal.push('pool-plan-change-pending');
        if (pool.lifecycle === 'disabled') terminal.push(`pool-disabled:${poolId}`);
        if (pool.providerBlocked) blocking.push('pool-provider-blocked');
        if (pool.planEpoch !== r.planEpochs[poolId]) terminal.push(`epoch-mismatch:${poolId}`);
      }
      if (terminal.length > 0) {
        const reasons = [...new Set([...terminal, ...blocking])];
        this.#releaseInTx(r.reservationId, reasons.join(','), at);
        return { ok: false, reasons, released: true };
      }
      if (blocking.length > 0) return { ok: false, reasons: [...new Set(blocking)], released: false };

      // ④ 鮮度・必須窓（自身を除く控除で実効残量を再計算）
      const assessment = this.#assess(input.route, input.usagePool, now, { excludeReservationId: r.reservationId });
      if (assessment.status !== 'ok') return { ok: false, reasons: [assessment.reason], released: false };
      if (!sameSet([...new Set(assessment.windows.map((w) => w.poolId))], r.poolIds)) {
        return { ok: false, reasons: ['pool-binding-mismatch'], released: false };
      }
      const reserved = new Set(r.windows.map((w) => windowKeyString(windowKeyOf(w))));
      const uncovered = assessment.windows.filter((w) => !reserved.has(windowKeyString(w.key))).map((w) => `estimate-window-uncovered:${w.windowId}`);
      if (uncovered.length > 0) return { ok: false, reasons: uncovered, released: false };

      // ⑤ 課金
      const billing = billingRejectReason(input.billing, this.#policy, now);
      if (billing !== null) return { ok: false, reasons: [billing], released: false };

      // ⑥ 残量（他予約で不足していないか）
      const perWindow: ValidatedWindowEstimate[] = r.windows.map((w) => ({
        key: windowKeyOf(w),
        poolId: w.poolId,
        windowId: w.windowId,
        lowerPercent: w.lowerPercent,
        expectedPercent: w.expectedPercent,
        upperPercent: w.upperPercent,
      }));
      const capacity = this.#capacityReasons(assessment, perWindow);
      if (capacity.length > 0) return { ok: false, reasons: capacity, released: false };

      // ⑦ 永続同時実行スロット（設定値・絶対上限 3・永続ポリシーの最小値。SQLite トリガーも同じ上限を強制する: M5）
      const limit = Math.min(this.#policy.maxChildConcurrency, 3, this.#repo.getSlotPolicy());
      if (limit < 1) return { ok: false, reasons: ['concurrency-exhausted'], released: false };
      const held = this.#repo.listSlots('held');
      if (held.some((s) => s.taskId === r.taskId)) return { ok: false, reasons: ['slot-already-held-by-task'], released: false };
      if (held.length >= limit) return { ok: false, reasons: ['concurrency-exhausted'], released: false };
      const used = new Set(held.map((s) => s.slotIndex));
      let slotIndex = 0;
      while (used.has(slotIndex)) slotIndex += 1;
      if (slotIndex >= limit) return { ok: false, reasons: ['concurrency-exhausted'], released: false };

      const attemptId = r.attemptId ?? input.attemptId ?? null;
      this.#repo.updateReservation(r.reservationId, {
        status: 'claimed',
        claimedAt: at,
        updatedAt: at,
        ...(r.attemptId === null && attemptId !== null ? { attemptId } : {}),
      });
      // 反映判定の基準: 起動直前の観測残量・観測時刻・窓期間を記録し、台帳がなければ検証済み観測から作る
      const byKey = new Map(assessment.windows.map((w) => [windowKeyString(w.key), w]));
      const stored = new Map(this.#repo.listWindows(r.poolIds).map((w) => [windowKeyString(windowKeyOf(w)), w]));
      for (const w of r.windows) {
        const key = windowKeyOf(w);
        const observed = byKey.get(windowKeyString(key));
        if (observed === undefined) continue;
        this.#repo.updateReservationWindow(r.reservationId, key, {
          baselineRemainingPercent: observed.observedRemaining,
          baselineObservedAt: observed.observedAt,
          periodResetsAt: observed.resetsAt,
        });
        const source = stored.get(windowKeyString(key));
        if (this.#repo.getLedger(key) === null && source !== undefined && isReflectable(source)) {
          this.#repo.upsertLedger({
            ...key,
            periodResetsAt: observed.resetsAt,
            baselineRemainingPercent: observed.observedRemaining,
            creditedPercent: 0,
            baselineObservedAt: observed.observedAt,
            planEpoch: observed.planEpoch,
            pendingEvents: [],
          });
        }
      }
      const slot: ExecutionSlotRecord = {
        slotId: this.#newId('slot'),
        slotIndex,
        slotLimit: limit,
        reservationId: r.reservationId,
        taskId: r.taskId,
        attemptId,
        status: 'held',
        acquiredAt: at,
        endedAt: null,
      };
      this.#repo.insertSlot(slot);
      const claimed = this.#repo.getReservation(r.reservationId) ?? r;
      const onClaimed = input.onClaimed;
      if (onClaimed !== undefined) {
        // H7: 入れ子トランザクションで実行し、戻り値が Promise / thenable ならストレージが即座にロールバックして拒否する
        // （await 後の継続はストレージ・外部起動へ到達できない）。例外はクレーム全体をロールバックする
        this.#storage.transaction((): unknown => onClaimed({ reservation: claimed, slot }));
      }
      return { ok: true, reservation: claimed, slot };
    });
  }

  // -------------------------------------------------------------------------
  // 起動後の遷移・精算・解放（AO-005 §7.1 / §7.5）
  // -------------------------------------------------------------------------

  /** 起動確認（実行先照合 OK）。スロットは保持したまま。 */
  markActive(reservationId: string): void {
    const at = this.#iso();
    this.#storage.transaction(() => this.#repo.updateReservation(reservationId, { status: 'active', activeAt: at, updatedAt: at }));
  }

  /** 応答喪失。照合で確定するまで予約・スロットを保持する。 */
  markUnknownOutcome(reservationId: string): void {
    const at = this.#iso();
    this.#storage.transaction(() => this.#repo.updateReservation(reservationId, { status: 'unknown_outcome', updatedAt: at }));
  }

  /**
   * 完了・失敗・キャンセルの精算。予約は `settled`（終端）になり、上側推定を「未反映の精算済み量」として
   * 反映判定まで控除し続ける。スロットはここで初めて返却される。
   */
  settle(reservationId: string): void {
    const at = this.#iso();
    this.#storage.transaction(() => {
      this.#repo.updateReservation(reservationId, { status: 'settled', settledAt: at, updatedAt: at });
      const slot = this.#repo.getSlotByReservation(reservationId);
      if (slot !== null && slot.status === 'held') this.#repo.endSlot(slot.slotId, 'settled', at);
    });
  }

  /** 未起動確定・計画破棄による明示解放。控除をやめ、スロットを返却する。 */
  release(reservationId: string, reason: string): void {
    const at = this.#iso();
    this.#storage.transaction(() => this.#releaseInTx(reservationId, reason, at));
  }

  /** 期限切れの held 予約を解放する（起動済みの予約は期限切れだけでは解放しない）。 */
  releaseExpiredHolds(): string[] {
    const now = this.#now();
    const at = now.toISOString();
    return this.#storage.transaction(() => {
      const expired = this.#repo
        .listReservationsByStatus(['held'])
        .filter((r) => r.expiresAt !== null && now.getTime() > Date.parse(r.expiresAt));
      for (const r of expired) this.#releaseInTx(r.reservationId, 'reservation-expired', at);
      return expired.map((r) => r.reservationId);
    });
  }

  #releaseInTx(reservationId: string, reason: string, at: string): void {
    const r = this.#repo.getReservation(reservationId);
    if (r === null) throw new Error('reservation not found');
    this.#repo.updateReservation(reservationId, { status: 'released', releasedAt: at, releaseReason: reason, updatedAt: at });
    for (const w of r.windows) this.#repo.updateReservationWindow(reservationId, windowKeyOf(w), { unreflectedPercent: 0 });
    const slot = this.#repo.getSlotByReservation(reservationId);
    if (slot !== null && slot.status === 'held') this.#repo.endSlot(slot.slotId, 'released', at);
  }

  // -------------------------------------------------------------------------
  // 保守的反映判定（AO-005 §9.2 / RG-MED-2 / M2 / H4 / H5 / M4）
  // -------------------------------------------------------------------------

  /**
   * 新しい観測 `o` で窓の反映判定を進める（取り込みトランザクション内）。`previous` は置き換え前の窓。
   * 急減（予約で説明できない減少が閾値超過）を検知したら true を返す（M4）。
   *
   * 台帳は直近の検証済み観測（区間の起点）と、まだ予約へ割り当てていない「観測区間ごとの減少」を持つ。
   * - 反映根拠は検証済み観測のみ（`confidence: 'verified'` かつ手動入力以外）。それ以外は台帳・予約を一切変えない（H5）。
   * - 区間 (from, to] の減少は、`to` より前に起動クレームし、かつ基準観測が `to` より前の予約にだけ帰属できる（H4）。
   *   起動前から既に起きていた減少を後発の予約へ流用しない。割当先は reflectionLag を経過した精算済み予約（FIFO）。
   * - 無変化の観測は何も解放しない。増加は異常として記録し、起点を動かさない（後の減少を二重に数えない）。
   * - 割り当てられず、進行中・未反映の予約でも説明できない減少は未帰属ドリフトとして記録し、追加では控除しない。
   * - 窓期間の切替は、旧期間のリセット時刻が観測時点で到来している場合のみ（H5）。旧期間内に精算済みの予約は
   *   旧期間の消費として解消し、リセットを跨いで実行・精算された予約は保守的に保持する（新期間の観測でのみ反映）。
   * - planEpoch の切替: 起点を新 epoch 最初の検証済み観測に取り直す。
   * - 未解決の予約がないのに前回の検証済み観測から減少した場合は未帰属ドリフトとして記録する（M4）。
   */
  #reflect(previous: StoredQuotaWindow | null, o: StoredQuotaWindow, snapshotId: string, now: Date): boolean {
    if (o.remainingPercent === null || !Number.isFinite(o.remainingPercent)) return false;
    if (!isReflectable(o)) return false;
    const remaining = o.remainingPercent;
    const key: QuotaWindowKey = windowKeyOf(o);
    const ks = windowKeyString(key);
    const at = now.toISOString();
    const rowsOf = (): ReservationWindowView[] =>
      this.#repo
        .listReservationWindows([o.poolId])
        .filter((r) => windowKeyString({ poolId: r.poolId, windowId: r.windowId, scopeKey: r.scopeKey }) === ks);
    const outstanding = (list: readonly ReservationWindowView[]): boolean =>
      list.some((r) => r.status !== 'held' && (r.status !== 'settled' || r.unreflectedPercent > EPSILON));
    const rows = rowsOf();
    const ledger = this.#repo.getLedger(key);
    const freshLedger = (): void =>
      this.#repo.upsertLedger({
        ...key,
        periodResetsAt: o.resetsAt,
        baselineRemainingPercent: remaining,
        creditedPercent: 0,
        baselineObservedAt: o.observedAt,
        planEpoch: o.planEpoch,
        pendingEvents: [],
      });

    if (!outstanding(rows)) {
      if (ledger !== null) this.#repo.deleteLedger(key);
      return this.#unreservedDrop(previous, o, key, snapshotId, at);
    }
    if (ledger === null || ledger.planEpoch !== o.planEpoch) {
      // 新 epoch（または台帳なし）では最初の検証済み観測を起点にする（旧 epoch の起点・区間は比較に使わない）。
      // 保持中の予約も新 epoch の初回観測残量へ基準を合わせ直す。
      for (const r of rows) {
        if (r.status === 'held') continue;
        const rk = { poolId: r.poolId, windowId: r.windowId, scopeKey: r.scopeKey };
        this.#repo.updateReservationWindow(r.reservationId, rk, {
          periodResetsAt: o.resetsAt,
          baselineRemainingPercent: remaining,
          baselineObservedAt: o.observedAt,
        });
      }
      freshLedger();
      return false;
    }

    if (periodRolledOver(ledger.periodResetsAt, o.resetsAt, o.observedAt)) {
      const resetAt = Date.parse(ledger.periodResetsAt as string);
      for (const r of rows) {
        const rk = { poolId: r.poolId, windowId: r.windowId, scopeKey: r.scopeKey };
        if (r.status === 'settled') {
          // 旧期間内に精算済み → 旧期間の消費として解消。リセット後の精算（跨ぎ）は保守的に保持し新期間の起点へ合わせ直す
          if (r.unreflectedPercent > 0 && r.settledAt !== null && Date.parse(r.settledAt) < resetAt) {
            this.#repo.updateReservationWindow(r.reservationId, rk, { unreflectedPercent: 0 });
          } else if (r.unreflectedPercent > 0) {
            this.#repo.updateReservationWindow(r.reservationId, rk, {
              periodResetsAt: o.resetsAt,
              baselineRemainingPercent: remaining,
              baselineObservedAt: o.observedAt,
            });
          }
        } else if (r.status !== 'held') {
          this.#repo.updateReservationWindow(r.reservationId, rk, {
            periodResetsAt: o.resetsAt,
            baselineRemainingPercent: remaining,
            baselineObservedAt: o.observedAt,
          });
        }
      }
      if (outstanding(rowsOf())) freshLedger();
      else this.#repo.deleteLedger(key);
      return false;
    }
    // 未到来のリセット時刻変更は同一期間として扱う（期間は後ろへだけ動かす: 早める報告で切替を誘発させない）
    const periodResetsAt =
      o.resetsAt !== null && (ledger.periodResetsAt === null || Date.parse(o.resetsAt) > Date.parse(ledger.periodResetsAt))
        ? o.resetsAt
        : ledger.periodResetsAt;

    // 区間差分（垂直残量区間 [toRemainingPercent, fromRemainingPercent] として保持する: R3-2）
    let baseline = ledger.baselineRemainingPercent;
    let baselineObservedAt = ledger.baselineObservedAt;
    const events: ReflectionEvent[] = ledger.pendingEvents.map((e) => ({ ...e }));
    const step = ledger.baselineRemainingPercent - remaining;
    if (step < -EPSILON) {
      this.#recordDrift(key, o, snapshotId, 'observed-increase', step, 0, step, at, 'observed remaining increased within the same window period');
    } else {
      if (step > EPSILON) {
        events.push({
          amountPercent: Math.min(step, 100),
          fromObservedAt: ledger.baselineObservedAt,
          toObservedAt: o.observedAt,
          fromRemainingPercent: ledger.baselineRemainingPercent,
          toRemainingPercent: remaining,
        });
      }
      baseline = remaining;
      baselineObservedAt = laterIso(ledger.baselineObservedAt, o.observedAt);
    }

    // 割当: 減少区間 [segLow, segHigh] ごとに、その終わりより前に起動していた reflectionLag 経過済みの精算済み予約へ FIFO。
    // H4 / R2-3 / R3-2 / R4-1 / R4-2:
    // - 端点（fromRemainingPercent / toRemainingPercent）を欠く旧形式イベントは帰属範囲を証明できないため控除に使わない（R4-1）。
    // - 予約 r（起動基準残量 b_r）は [segLow, min(segHigh, b_r)] のうち上端側 [highAllowed - c, highAllowed] から消費する（R4-2）。
    //   これにより FIFO 順と共有帰属上限（任意集合 S の合算控除 ≤ max(b_r) - baseline）を保ちつつ、
    //   先発予約（高い b_r）が後発予約（低い b_r）の帰属可能領域を先に潰さない。
    const lagMs = this.#policy.quota.reflectionLagSeconds * 1000;
    const observedMs = Date.parse(o.observedAt);
    const unreflected = new Map(rows.map((r) => [r.reservationId, r.unreflectedPercent]));
    const startedBefore = (r: ReservationWindowView, toMs: number): boolean =>
      r.claimedAt !== null &&
      r.baselineObservedAt !== null &&
      Date.parse(r.claimedAt) < toMs &&
      Date.parse(r.baselineObservedAt) < toMs;
    const eligible = rows
      .filter((r) => r.status === 'settled' && r.settledAt !== null && Date.parse(r.settledAt) + lagMs <= observedMs)
      .sort((a, b) => Date.parse(a.settledAt as string) - Date.parse(b.settledAt as string) || a.reservationId.localeCompare(b.reservationId));
    const credits = new Map<string, number>();
    let credited = 0;
    let pending: ReflectionEvent[] = [];
    // R5-1: 観測時刻の昇順で処理し、同一観測時刻の保留断片間は上端（fromRemainingPercent 降順）から消費して下端を後発予約へ残す
    for (const e of [...events].sort(
      (a, b) => Date.parse(a.toObservedAt) - Date.parse(b.toObservedAt) || (b.fromRemainingPercent ?? 0) - (a.fromRemainingPercent ?? 0),
    )) {
      // R4-1: 端点欠落の旧形式イベントは現在の残量から再構成しない（消費済み区間の復活を防ぐ）
      if (e.fromRemainingPercent === undefined || e.toRemainingPercent === undefined || e.fromRemainingPercent <= e.toRemainingPercent + EPSILON) {
        continue;
      }
      const toMs = Date.parse(e.toObservedAt);
      let pieces: Array<{ low: number; high: number }> = [{ low: e.toRemainingPercent, high: e.fromRemainingPercent }];
      for (const r of eligible) {
        if (pieces.length === 0) break;
        let u = unreflected.get(r.reservationId) ?? 0;
        if (u <= EPSILON || !startedBefore(r, toMs) || r.baselineRemainingPercent === null) continue;
        const cap = r.baselineRemainingPercent;
        // 高い残量側（b_r に近い側）の断片から消費し、低い残量側を後発予約へ残す
        const nextPieces: Array<{ low: number; high: number }> = [];
        for (let i = pieces.length - 1; i >= 0; i -= 1) {
          const piece = pieces[i] as { low: number; high: number };
          if (u <= EPSILON || piece.low >= cap - EPSILON) {
            nextPieces.push(piece);
            continue;
          }
          const highAllowed = Math.min(piece.high, cap);
          const usable = highAllowed - piece.low;
          if (usable <= EPSILON) {
            nextPieces.push(piece);
            continue;
          }
          const c = Math.min(u, usable);
          const takeStart = highAllowed - c;
          const takeEnd = highAllowed;
          u -= c;
          unreflected.set(r.reservationId, u);
          credits.set(r.reservationId, (credits.get(r.reservationId) ?? 0) + c);
          credited += c;
          if (piece.high - takeEnd > EPSILON) nextPieces.push({ low: takeEnd, high: piece.high });
          if (takeStart - piece.low > EPSILON) nextPieces.push({ low: piece.low, high: takeStart });
        }
        pieces = nextPieces.sort((a, b) => a.low - b.low);
      }
      for (const piece of pieces) {
        if (piece.high - piece.low > EPSILON) {
          pending.push({
            ...e,
            amountPercent: piece.high - piece.low,
            toRemainingPercent: piece.low,
            fromRemainingPercent: piece.high,
          });
        }
      }
    }
    for (const [reservationId, c] of credits) {
      const before = rows.find((r) => r.reservationId === reservationId)?.unreflectedPercent ?? 0;
      this.#repo.updateReservationWindow(reservationId, key, { unreflectedPercent: Math.max(0, before - c) });
    }

    // 説明可能な残り: 各未割当区間 [segLow, segHigh] を低い残量側から、起動基準残量 b_r の昇順に進行中・未反映予約へ照合し、
    // どの予約でも説明できない上位部分（[cursor, segHigh]）だけを未帰属ドリフトとして切り落とす（R3-2 / R4-2）。
    let suddenDrop = false;
    const pendingTotal = pending.reduce((sum, e) => sum + e.amountPercent, 0);
    if (pendingTotal > EPSILON) {
      const remainingCap = new Map<string, number>();
      for (const r of rows) {
        if (r.status === 'held' || r.baselineRemainingPercent === null) continue;
        const cap = r.status === 'settled' ? Math.max(0, unreflected.get(r.reservationId) ?? 0) : r.upperPercent;
        if (cap > EPSILON) remainingCap.set(r.reservationId, cap);
      }
      const orderedRows = rows
        .filter((r) => remainingCap.has(r.reservationId))
        .sort((a, b) => (a.baselineRemainingPercent as number) - (b.baselineRemainingPercent as number) || a.reservationId.localeCompare(b.reservationId));
      // R5-2: 起動時刻制約を満たすため観測時刻の昇順（古い区間優先）で照合し、同一時刻内は低い残量側から基準残量昇順の予約へ照合する
      const orderedPending = [...pending].sort(
        (a, b) => Date.parse(a.toObservedAt) - Date.parse(b.toObservedAt) || (a.toRemainingPercent as number) - (b.toRemainingPercent as number),
      );
      const kept: ReflectionEvent[] = [];
      let explainedTotal = 0;
      let excessTotal = 0;
      for (const e of orderedPending) {
        if (e.fromRemainingPercent === undefined || e.toRemainingPercent === undefined || e.fromRemainingPercent <= e.toRemainingPercent + EPSILON) {
          continue;
        }
        const toMs = Date.parse(e.toObservedAt);
        const segLow = e.toRemainingPercent;
        const segHigh = e.fromRemainingPercent;
        let cursor = segLow;
        for (const r of orderedRows) {
          if (segHigh - cursor <= EPSILON) break;
          if (!startedBefore(r, toMs)) continue;
          const cap = remainingCap.get(r.reservationId) ?? 0;
          if (cap <= EPSILON) continue;
          const avail = Math.min(segHigh, r.baselineRemainingPercent as number) - cursor;
          if (avail <= EPSILON) continue;
          const use = Math.min(cap, avail);
          remainingCap.set(r.reservationId, cap - use);
          cursor += use;
        }
        const segExplained = cursor - segLow;
        const segExcess = segHigh - cursor;
        explainedTotal += segExplained;
        if (segExplained > EPSILON) {
          kept.push({ ...e, amountPercent: segExplained, toRemainingPercent: segLow, fromRemainingPercent: cursor });
        }
        if (segExcess > EPSILON) excessTotal += segExcess;
      }
      if (excessTotal > EPSILON) {
        this.#recordDrift(
          key,
          o,
          snapshotId,
          'unattributed-consumption',
          pendingTotal + credited,
          credited + explainedTotal,
          excessTotal,
          at,
          'observed decrease exceeds reserved upper estimates',
        );
        suddenDrop = excessTotal > this.#suddenDropThreshold;
        pending = kept;
      }
    }
    if (pending.length > MAX_PENDING_EVENTS) {
      const dropped = pending.slice(0, pending.length - MAX_PENDING_EVENTS);
      const amount = dropped.reduce((sum, e) => sum + e.amountPercent, 0);
      this.#recordDrift(key, o, snapshotId, 'unattributed-consumption', amount, 0, amount, at, 'too many unassigned observation intervals; oldest dropped');
      pending = pending.slice(pending.length - MAX_PENDING_EVENTS);
    }

    if (!outstanding(rowsOf())) {
      this.#repo.deleteLedger(key);
      return suddenDrop;
    }
    const next: ReflectionLedgerRecord = {
      ...key,
      periodResetsAt,
      baselineRemainingPercent: baseline,
      creditedPercent: ledger.creditedPercent + credited,
      baselineObservedAt,
      planEpoch: o.planEpoch,
      pendingEvents: pending,
    };
    this.#repo.upsertLedger(next);
    return suddenDrop;
  }

  /**
   * M4: 未解決の予約がない窓で、前回の検証済み観測（同一 epoch・同一期間）から減少した場合は未帰属ドリフトとして記録する。
   * 減少が閾値を超えれば true（プラン変更疑い）。
   */
  #unreservedDrop(previous: StoredQuotaWindow | null, o: StoredQuotaWindow, key: QuotaWindowKey, snapshotId: string, at: string): boolean {
    if (previous === null || previous.remainingPercent === null || o.remainingPercent === null || !isReflectable(previous)) return false;
    if (previous.planEpoch !== o.planEpoch) return false;
    if (!(Date.parse(previous.observedAt) < Date.parse(o.observedAt))) return false;
    if (periodRolledOver(previous.resetsAt, o.resetsAt, o.observedAt)) return false;
    const drop = previous.remainingPercent - o.remainingPercent;
    if (drop <= EPSILON) return false;
    this.#recordDrift(key, o, snapshotId, 'unattributed-consumption', drop, 0, drop, at, 'observed decrease without any outstanding reservation');
    return drop > this.#suddenDropThreshold;
  }

  #recordDrift(
    key: QuotaWindowKey,
    o: StoredQuotaWindow,
    snapshotId: string,
    kind: UnattributedDriftRecord['kind'],
    observedDelta: number,
    attributed: number,
    excess: number,
    at: string,
    note: string,
  ): void {
    this.#repo.insertDrift({
      driftId: this.#newId('drift'),
      ...key,
      kind,
      periodResetsAt: o.resetsAt,
      observedAt: o.observedAt,
      observedDeltaPercent: observedDelta,
      attributedPercent: Math.max(0, attributed),
      excessPercent: excess,
      snapshotId,
      note,
      recordedAt: at,
    });
  }
}
