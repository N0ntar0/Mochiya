/**
 * 使用枠の原子予約・起動直前再検証・永続同時実行スロット・プラン縮小再評価・保守的反映判定（AO-005 §7–9 / AO-008）。
 *
 * - 永続化は `QuotaStorage` ポート経由のみ（`node:sqlite` は `src/storage/` に隔離）。検査と書込みは
 *   すべて `storage.transaction`（最外側 `BEGIN IMMEDIATE`）の内側で行い、別接続の同時要求を直列化する（RG-CONC）。
 * - 予約は (accountPoolId + modelScopedPoolIds) に適用される全窓を同時に予約し、1 窓でも不足すれば何も書かない。
 * - 起動クレームは同一トランザクションで、プールのライフサイクル・ブロック・planEpoch・鮮度・課金・残量・
 *   永続スロットを再検証する（RG-HIGH-1 / 1b / RG-SLOT）。スロットは精算または明示解放まで保持する。
 * - 精算済み予約は観測で裏付けられた分だけ FIFO で控除対象から外す。無変化の観測を反映済みとみなさない（RG-MED-2 / M2）。
 * - 取得（数秒かかる外部呼出し）はこのクラスでは行わない。取得結果を `ingestSnapshot` で取り込んでから予約・クレームする。
 */
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import type { QuotaStorage, QuotaWindowKey, ReservationWindowView } from '../contracts/ports.ts';
import { PoolSnapshotSchema, QuotaWindowSchema } from '../contracts/schemas.ts';
import type {
  BillingClass,
  ExecutionSlotRecord,
  ModelsConfig,
  PolicyConfig,
  PoolSnapshot,
  QuotaReservationRecord,
  QuotaWindow,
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
  assessRouteQuota,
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

// ---------------------------------------------------------------------------
// 入出力の型
// ---------------------------------------------------------------------------

export interface QuotaReservationManagerOptions {
  storage: QuotaStorage;
  policy: PolicyConfig;
  now?: () => Date;
  /** 識別子の生成（テスト用）。既定は `<prefix>_<24 hex>`（伏せ字化の対象にならない形）。 */
  idFactory?: (prefix: string) => string;
}

export interface PoolRegistration {
  poolId: string;
  layer?: 'account' | 'model-scoped';
  parentAccountPoolId?: string | null;
  requiredWindowIds: readonly string[];
}

export interface BillingEvidence {
  class: BillingClass;
  /** 課金証拠を確認した時刻（UTC ISO）。古い証拠は `billing-evidence-stale`。 */
  verifiedAt: string | null;
  /** `paid-api` を許可する場合に予算上限が設定済みか。 */
  budgetCapConfigured?: boolean;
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
  /** `ConsumptionEstimate`。実行時に厳格検証する（RG-HIGH-2）。 */
  estimate: unknown;
  billing: BillingEvidence;
  holdSeconds?: number;
}

export type ReserveResult = { ok: true; reservation: QuotaReservationRecord } | { ok: false; reasons: string[] };

export interface ClaimLaunchInput {
  reservationId: string;
  route: RouteKey;
  usagePool: UsagePoolBinding;
  billing: BillingEvidence;
  attemptId?: string | null;
  /**
   * クレームと同じトランザクション内で実行する追加の書込み（例: write-ahead の dispatch intent）。
   * 例外ならクレーム全体がロールバックされる。同期関数に限る。
   */
  onClaimed?: (claim: { reservation: QuotaReservationRecord; slot: ExecutionSlotRecord }) => void;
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

/** 窓期間が切り替わったか。両方が既知で、新しい resetsAt が古いものより後の場合のみ（不明→既知は同一期間とみなす: 保守側）。 */
function periodAdvanced(previous: string | null, next: string | null): boolean {
  if (previous === null || next === null) return false;
  return Date.parse(next) > Date.parse(previous);
}

/**
 * 課金区分の許可（HF-2）。`unknown` は `allowPaidApi` に関わらず常に拒否、`paid-api` は
 * `allowPaidApi: true` かつ予算上限設定済みの場合のみ。証拠が `maxAgeSeconds` より古ければ拒否する。
 */
export function billingRejectReason(
  billing: BillingEvidence,
  policy: Pick<PolicyConfig, 'allowPaidApi'> & { quota: Pick<PolicyConfig['quota'], 'maxAgeSeconds'> },
  now: Date,
): string | null {
  if (billing.class === 'unknown') return 'billing-unknown';
  if (billing.class === 'paid-api' && !(policy.allowPaidApi && billing.budgetCapConfigured === true)) {
    return 'billing-paid-api-not-allowed';
  }
  const verifiedAt = billing.verifiedAt === null ? Number.NaN : Date.parse(billing.verifiedAt);
  if (!Number.isFinite(verifiedAt) || now.getTime() - verifiedAt > policy.quota.maxAgeSeconds * 1000) {
    return 'billing-evidence-stale';
  }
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

  constructor(options: QuotaReservationManagerOptions) {
    this.#storage = options.storage;
    this.#policy = options.policy;
    this.#now = options.now ?? (() => new Date());
    this.#newId = options.idFactory ?? defaultIdFactory;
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
          planEpoch: 0,
          observedPlanIdentity: null,
          requiredWindowIds: [...r.requiredWindowIds],
          stickyScopedWindows: [],
          epochStartedAt: null,
          planChangeDetectedAt: null,
          planConfirmed: true,
          latestSnapshotId: null,
          latestSchemaStatus: null,
          updatedAt: at,
        });
      }
    });
  }

  getPool(poolId: string): UsagePoolState | null {
    return this.#repo.getPool(poolId);
  }

  /** プロバイダーの rate-limit / quota 応答を受けたプールを新規割当停止にする（新しい観測で解除）。 */
  reportProviderBlocked(poolId: string, blockedUntil: string | null): void {
    this.#storage.transaction(() => {
      const pool = this.#requirePool(poolId);
      this.#repo.upsertPool({ ...pool, providerBlocked: true, blockedUntil, updatedAt: this.#iso() });
    });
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
   * 範囲外値は残量不明（null）として保存する（推測で埋めない）。planEpoch はコアが付与し、
   * 現在の epoch 開始前の観測は新 epoch の窓として採用しない。
   */
  ingestSnapshot(raw: PoolSnapshot): IngestResult {
    return this.#storage.transaction(() => this.#ingest(raw));
  }

  #ingest(raw: PoolSnapshot): IngestResult {
    const now = this.#now();
    const at = now.toISOString();
    const errors: string[] = [];
    // 見出し（窓以外）は厳格に検証し、窓は 1 件ずつ検証する
    const header = PoolSnapshotSchema.innerType().extend({ windows: z.array(z.unknown()) }).safeParse(raw);
    const rawPoolId = (raw as { poolId?: unknown }).poolId;
    const poolId = header.success ? header.data.poolId : typeof rawPoolId === 'string' ? rawPoolId : null;
    let pool = poolId === null ? null : this.#repo.getPool(poolId);
    if (pool === null || poolId === null) {
      return { accepted: false, snapshotId: null, updatedWindows: 0, planChanged: false, lifecycle: null, errors: ['pool-unregistered'] };
    }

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
    const snap = header.success ? header.data : null;
    const completeness = snap?.completeness ?? 'partial';
    const observedAt = snap?.observedAt ?? at;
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
      } else if (!pool.planConfirmed) {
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
      this.#repo.upsertPool({ ...pool, latestSnapshotId: snapshotId, latestSchemaStatus: 'invalid', updatedAt: at });
      return { accepted: true, snapshotId, updatedWindows: 0, planChanged, lifecycle: pool.lifecycle, errors };
    }

    let updated = 0;
    const touchedPools = new Map<string, UsagePoolState>([[pool.poolId, pool]]);
    for (const w of windows) {
      if (!isPersistableId(w.poolId) || !isPersistableId(w.windowId)) {
        errors.push('window-id-rejected');
        continue;
      }
      let owner = touchedPools.get(w.poolId) ?? this.#repo.getPool(w.poolId);
      if (owner === null) {
        // 未登録のモデル固有プール: スナップショットのプールの子として登録する（ID は観測から動的に得る）
        owner = { ...pool, poolId: w.poolId, layer: 'model-scoped', parentAccountPoolId: pool.poolId, requiredWindowIds: [], stickyScopedWindows: [], latestSnapshotId: null, latestSchemaStatus: null, updatedAt: at };
        this.#repo.upsertPool(owner);
      }
      if (owner.epochStartedAt !== null && Date.parse(w.observedAt) < Date.parse(owner.epochStartedAt)) {
        errors.push(`pre-epoch-observation:${w.windowId}`);
        continue;
      }
      let appliesToModels = w.appliesToModels;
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
      if (stamped.scope === 'model') owner = this.#withSticky(owner, stamped);
      touchedPools.set(owner.poolId, owner);
      if (shouldReplaceWindow(this.#repo.getWindow(windowKeyOf(stamped)), stamped)) {
        this.#repo.upsertWindow(stamped);
        updated += 1;
        this.#reflect(stamped, snapshotId, now);
      }
    }

    for (const p of touchedPools.values()) {
      const fresh = this.#repo.getPool(p.poolId) ?? p;
      const blockedCleared =
        fresh.providerBlocked && (fresh.blockedUntil === null || Date.parse(observedAt) >= Date.parse(fresh.blockedUntil)) && updated > 0;
      this.#repo.upsertPool({
        ...fresh,
        stickyScopedWindows: p.stickyScopedWindows,
        ...(p.poolId === pool.poolId ? { latestSnapshotId: snapshotId, latestSchemaStatus: 'ok' as const } : {}),
        ...(blockedCleared ? { providerBlocked: false, blockedUntil: null } : {}),
        updatedAt: at,
      });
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
        planChangeDetectedAt: detectedAt,
        epochStartedAt: detectedAt,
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

      const estimate = validateConsumptionEstimate(input.estimate, assessment.windows.map((w) => w.key));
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
      const r = this.#repo.getReservation(input.reservationId);
      if (r === null) return { ok: false, reasons: ['reservation-not-found'], released: false };
      if (r.status !== 'held') return { ok: false, reasons: [`reservation-not-held:${r.status}`], released: false };
      if (canonicalRouteId(input.route) !== r.routeId) return { ok: false, reasons: ['route-mismatch'], released: false };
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

      // ⑦ 永続同時実行スロット
      const limit = Math.min(this.#policy.maxChildConcurrency, 3);
      const held = this.#repo.listSlots('held');
      if (held.some((s) => s.taskId === r.taskId)) return { ok: false, reasons: ['slot-already-held-by-task'], released: false };
      if (held.length >= limit) return { ok: false, reasons: ['concurrency-exhausted'], released: false };
      const used = new Set(held.map((s) => s.slotIndex));
      let slotIndex = 0;
      while (used.has(slotIndex)) slotIndex += 1;
      if (slotIndex >= limit) return { ok: false, reasons: ['concurrency-exhausted'], released: false };

      const attemptId = input.attemptId ?? r.attemptId;
      this.#repo.updateReservation(r.reservationId, {
        status: 'claimed',
        claimedAt: at,
        updatedAt: at,
        ...(input.attemptId !== undefined && input.attemptId !== null ? { attemptId: input.attemptId } : {}),
      });
      // 反映判定の基準: 起動直前の観測残量と窓期間を記録し、台帳がなければ作る
      const byKey = new Map(assessment.windows.map((w) => [windowKeyString(w.key), w]));
      for (const w of r.windows) {
        const key = windowKeyOf(w);
        const observed = byKey.get(windowKeyString(key));
        if (observed === undefined) continue;
        this.#repo.updateReservationWindow(r.reservationId, key, {
          baselineRemainingPercent: observed.observedRemaining,
          periodResetsAt: observed.resetsAt,
        });
        if (this.#repo.getLedger(key) === null) {
          this.#repo.upsertLedger({
            ...key,
            periodResetsAt: observed.resetsAt,
            baselineRemainingPercent: observed.observedRemaining,
            creditedPercent: 0,
            baselineObservedAt: observed.observedAt,
            planEpoch: observed.planEpoch,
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
      input.onClaimed?.({ reservation: claimed, slot });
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
  // 保守的反映判定（AO-005 §9.2 / RG-MED-2 / M2）
  // -------------------------------------------------------------------------

  /**
   * 新しい観測 `o` で窓の反映判定を進める（取り込みトランザクション内）。
   * 台帳は「基準残量（起動直前の観測）」と「既に帰属させた累積量」を持ち、
   * 新たに観測された減少（Δ = 基準 − o − 帰属済み）だけを、reflectionLag を経過した精算済み予約へ FIFO で割り当てる。
   * - Δ ≤ 0（無変化・増加）: 何も解放しない（増加は異常として記録）。
   * - 0 < Δ < 未反映合計: Δ 分だけ減算し、残差は保守的に保持する。
   * - Δ が精算済み + 進行中の上側推定を超える: 超過分を未帰属ドリフトとして記録し、追加では控除しない。
   * - 窓期間の切替: 旧期間の精算済み予約は旧期間の消費として解消し、進行中予約は新期間に全量を適用し直す。
   * - planEpoch の切替: 基準を新 epoch 最初の観測に取り直す。
   */
  #reflect(o: StoredQuotaWindow, snapshotId: string, now: Date): void {
    if (o.remainingPercent === null || !Number.isFinite(o.remainingPercent)) return;
    const remaining = o.remainingPercent;
    const key: QuotaWindowKey = windowKeyOf(o);
    const ks = windowKeyString(key);
    const rows = this.#repo
      .listReservationWindows([o.poolId])
      .filter((r) => windowKeyString({ poolId: r.poolId, windowId: r.windowId, scopeKey: r.scopeKey }) === ks);
    const outstanding = (list: readonly ReservationWindowView[]): boolean =>
      list.some((r) => r.status !== 'held' && (r.status !== 'settled' || r.unreflectedPercent > EPSILON));
    const ledger = this.#repo.getLedger(key);
    const freshLedger = () =>
      this.#repo.upsertLedger({
        ...key,
        periodResetsAt: o.resetsAt,
        baselineRemainingPercent: remaining,
        creditedPercent: 0,
        baselineObservedAt: o.observedAt,
        planEpoch: o.planEpoch,
      });

    if (ledger === null) {
      if (outstanding(rows)) freshLedger();
      return;
    }
    if (ledger.planEpoch !== o.planEpoch) {
      // epoch 更新後最初の新鮮な観測を基準にする（旧 epoch の基準は比較に使わない）
      if (outstanding(rows)) freshLedger();
      else this.#repo.deleteLedger(key);
      return;
    }
    if (periodAdvanced(ledger.periodResetsAt, o.resetsAt)) {
      for (const r of rows) {
        const rk = { poolId: r.poolId, windowId: r.windowId, scopeKey: r.scopeKey };
        if (r.status === 'settled' && r.unreflectedPercent > 0) {
          this.#repo.updateReservationWindow(r.reservationId, rk, { unreflectedPercent: 0 });
        } else if (r.status !== 'settled') {
          this.#repo.updateReservationWindow(r.reservationId, rk, { periodResetsAt: o.resetsAt, baselineRemainingPercent: remaining });
        }
      }
      const after = rows.filter((r) => r.status !== 'settled');
      if (outstanding(after)) freshLedger();
      else this.#repo.deleteLedger(key);
      return;
    }

    const delta = ledger.baselineRemainingPercent - remaining - ledger.creditedPercent;
    const at = now.toISOString();
    if (delta < -EPSILON) {
      this.#recordDrift(key, o, snapshotId, 'observed-increase', delta, 0, delta, at, 'observed remaining increased within the same window period');
      return;
    }
    if (delta <= EPSILON) return;

    const lagMs = this.#policy.quota.reflectionLagSeconds * 1000;
    const observedAt = Date.parse(o.observedAt);
    const eligible = rows
      .filter((r) => r.status === 'settled' && r.unreflectedPercent > EPSILON && r.settledAt !== null)
      .filter((r) => Date.parse(r.settledAt as string) + lagMs <= observedAt)
      .sort((a, b) => Date.parse(a.settledAt as string) - Date.parse(b.settledAt as string) || a.reservationId.localeCompare(b.reservationId));
    let left = delta;
    let credited = 0;
    const creditedRows = new Map<string, number>();
    for (const r of eligible) {
      if (left <= EPSILON) break;
      const c = Math.min(r.unreflectedPercent, left);
      this.#repo.updateReservationWindow(r.reservationId, { poolId: r.poolId, windowId: r.windowId, scopeKey: r.scopeKey }, {
        unreflectedPercent: Math.max(0, r.unreflectedPercent - c),
      });
      creditedRows.set(r.reservationId, c);
      left -= c;
      credited += c;
    }
    // 説明可能な残り: 進行中予約の上側推定 + まだ割り当てられない精算済み予約の未反映量
    const explainable = rows.reduce((sum, r) => {
      if (r.status === 'held') return sum;
      if (r.status === 'settled') return sum + Math.max(0, r.unreflectedPercent - (creditedRows.get(r.reservationId) ?? 0));
      return sum + r.upperPercent;
    }, 0);
    if (left > explainable + EPSILON) {
      const excess = left - explainable;
      this.#recordDrift(key, o, snapshotId, 'unattributed-consumption', delta, delta - excess, excess, at, 'observed decrease exceeds reserved upper estimates');
      credited += excess;
    }
    const after = this.#repo
      .listReservationWindows([o.poolId])
      .filter((r) => windowKeyString({ poolId: r.poolId, windowId: r.windowId, scopeKey: r.scopeKey }) === ks);
    if (!outstanding(after)) {
      this.#repo.deleteLedger(key);
      return;
    }
    if (credited > 0) this.#repo.upsertLedger({ ...ledger, creditedPercent: ledger.creditedPercent + credited });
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
