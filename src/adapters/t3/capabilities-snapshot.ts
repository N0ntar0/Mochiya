/**
 * T3 `orchestrator_capabilities` スナップショットの取り込み（AO-016）。
 *
 * ホストの `t3` CLI にはモデル一覧コマンドがなく、ライブカタログは T3 内部ツール `orchestrator_capabilities` の出力を
 * エージェントが Mochiya へ渡す経路でしか得られない（MCP `submit_catalog_snapshot` / CLI `--catalog <file>`）。
 * このモジュールは、その生出力を次の方針で `LiveCatalog`（`catalog.ts`）へ正規化する。
 *
 * - **厳格検証**: Zod で検証し、未知のフィールド（表示名・機能フラグ・制約文言など）は取り除く。形が崩れていれば
 *   スナップショット全体を拒否する（部分採用しない）。
 * - **fail-closed**: 無効化・実行不可のプロバイダーは `enabled: false`。`authStatus` は生出力に存在しないため、
 *   プロバイダーが有効かつ注入された課金根拠が `subscription-verified`（`billingRejectReason` を通過）のときだけ
 *   `authenticated` とし、それ以外は `unknown`（`validateRouteAgainstCatalog` が拒否する）。
 *   オプション値が boolean だけなら boolean、文字列だけなら enum、混在・空は未対応としてオプションごと落とす。
 * - **鮮度**: 取得時刻から `maxAgeSeconds`（呼び出し側は `policy.quota.maxAgeSeconds` = 既定 300 秒を渡す）を超えた
 *   スナップショットは存在しないものとして扱う（catalog-missing）。未来時刻は拒否する（許容スキューなし）。
 * - **非永続**: スナップショットはメモリ上のみで保持し、生の JSON を保存・ログ出力しない。
 *   エラーは固定の理由コードだけを返し、入力値を一切含めない。
 */
import { z } from 'zod';
import { isoDatetimeWithOffset } from '../../core/contracts/iso-datetime.ts';
import type { BillingEvidence, PolicyConfig } from '../../core/contracts/schemas.ts';
import { billingRejectReason } from '../../core/quota/reservation.ts';
import { LiveCatalogSchema } from './catalog.ts';
import type { LiveCatalog, OptionDefinition } from './catalog.ts';

export const CAPABILITIES_SNAPSHOT_REASONS = [
  'arguments-invalid',
  'capabilities-invalid',
  'captured-at-invalid',
  'captured-at-in-future',
  'snapshot-stale',
  'snapshot-older-than-current',
] as const;
/** 取り込み拒否の固定理由コード（入力値を含まない）。 */
export type CapabilitiesSnapshotReason = (typeof CAPABILITIES_SNAPSHOT_REASONS)[number];

// ---------------------------------------------------------------------------
// 生出力のスキーマ（未知フィールドは取り除く）
// ---------------------------------------------------------------------------

/** 上限は暴走入力の抑止のみが目的（実運用の規模より十分大きい）。 */
const RawOptionSchema = z.object({
  id: z.string().min(1).max(128),
  /** 要素の型は後段で boolean / enum / 未対応に分類する。 */
  values: z.array(z.unknown()).max(256),
});

const RawModelSchema = z.object({
  id: z.string().min(1).max(256),
  options: z.array(RawOptionSchema).max(64).optional(),
});

const RawProviderSchema = z.object({
  providerInstanceId: z.string().min(1).max(128),
  driverKind: z.string().min(1).max(128),
  models: z.array(RawModelSchema).max(2000),
  runtimeModes: z.array(z.string().min(1).max(64)).max(32).optional(),
  canRunChildTask: z.boolean(),
  constraints: z.array(z.string().max(1000)).max(64),
});

/** `orchestrator_capabilities` の生出力（トップレベルのうち Mochiya が使う部分だけ）。 */
export const RawCapabilitiesSchema = z.object({
  providers: z.array(RawProviderSchema).max(64),
});

/** 無効化されたプロバイダーを示す制約文言（例: "Provider instance is disabled."）。 */
const DISABLED_CONSTRAINT = /\bdisabled\b/i;

// ---------------------------------------------------------------------------
// 正規化済みスナップショット
// ---------------------------------------------------------------------------

export interface SnapshotProvider {
  providerInstanceId: string;
  /** プロバイダーの種別（アダプター選択・診断用）。 */
  driverKind: string;
  /** 無効化制約がなく、かつ子タスクを実行できる。 */
  enabled: boolean;
  runtimeModes: string[];
  models: Array<{ id: string; options: OptionDefinition[] }>;
}

export interface CapabilitiesSnapshot {
  /** 取得時刻（UTC ISO）。 */
  capturedAt: string;
  providers: SnapshotProvider[];
}

export type ParseSnapshotResult = { ok: true; snapshot: CapabilitiesSnapshot } | { ok: false; reason: CapabilitiesSnapshotReason };

/**
 * オプション値の配列を `OptionDefinition` へ分類する。boolean のみ → boolean、空でない文字列のみ → enum。
 * 空・混在・その他の型は null（呼び出し側がオプションごと落とす = 未対応）。
 */
function classifyOption(id: string, values: readonly unknown[]): OptionDefinition | null {
  if (values.length === 0) return null;
  if (values.every((v) => typeof v === 'boolean')) return { id, type: 'boolean' };
  if (values.every((v): v is string => typeof v === 'string' && v !== '')) return { id, type: 'enum', values: [...new Set(values)] };
  return null;
}

function parseCapturedAt(capturedAt: string | Date | undefined, now: Date): { ok: true; at: Date } | { ok: false; reason: CapabilitiesSnapshotReason } {
  if (capturedAt === undefined) return { ok: true, at: now };
  const at = capturedAt instanceof Date ? capturedAt : isoDatetimeWithOffset().safeParse(capturedAt).success ? new Date(capturedAt) : null;
  if (at === null || !Number.isFinite(at.getTime())) return { ok: false, reason: 'captured-at-invalid' };
  if (at.getTime() > now.getTime()) return { ok: false, reason: 'captured-at-in-future' };
  return { ok: true, at };
}

/**
 * `orchestrator_capabilities` の生出力を検証して正規化する。`capturedAt` 省略時は `now`。
 * 失敗時は固定の理由コードのみ（入力値・Zod の指摘パスも返さない）。
 */
export function parseCapabilitiesSnapshot(raw: unknown, capturedAt: string | Date | undefined, now: Date): ParseSnapshotResult {
  const at = parseCapturedAt(capturedAt, now);
  if (!at.ok) return at;
  const parsed = RawCapabilitiesSchema.safeParse(raw);
  if (!parsed.success) return { ok: false, reason: 'capabilities-invalid' };

  const seen = new Set<string>();
  const providers: SnapshotProvider[] = [];
  for (const p of parsed.data.providers) {
    if (seen.has(p.providerInstanceId)) return { ok: false, reason: 'capabilities-invalid' };
    seen.add(p.providerInstanceId);
    providers.push({
      providerInstanceId: p.providerInstanceId,
      driverKind: p.driverKind,
      enabled: p.canRunChildTask && !p.constraints.some((c) => DISABLED_CONSTRAINT.test(c)),
      runtimeModes: [...new Set(p.runtimeModes ?? [])].sort(),
      models: p.models.map((m) => ({
        id: m.id,
        options: (m.options ?? []).flatMap((o) => {
          const def = classifyOption(o.id, o.values);
          return def === null ? [] : [def];
        }),
      })),
    });
  }
  return { ok: true, snapshot: { capturedAt: at.at.toISOString(), providers } };
}

/** 取得時刻から `maxAgeSeconds` 以内（かつ未来でない）か。 */
export function isSnapshotFresh(snapshot: Pick<CapabilitiesSnapshot, 'capturedAt'>, now: Date, maxAgeSeconds: number): boolean {
  const age = now.getTime() - Date.parse(snapshot.capturedAt);
  return Number.isFinite(age) && age >= 0 && age <= maxAgeSeconds * 1000;
}

/** 課金根拠が現在のポリシーでサブスク確認済みとして有効か（`subscription-verified` かつ鮮度内）。 */
export function isSubscriptionVerified(
  billing: BillingEvidence | null | undefined,
  policy: Pick<PolicyConfig, 'allowPaidApi'> & { quota: Pick<PolicyConfig['quota'], 'maxAgeSeconds'> },
  now: Date,
): boolean {
  return billing != null && billing.class === 'subscription-verified' && billingRejectReason(billing, policy, now) === null;
}

/**
 * スナップショットを `LiveCatalog` へ変換する。`authStatus` は、プロバイダーが有効かつ `isVerified` が真のときだけ
 * `authenticated`、それ以外は `unknown`（fail-closed）。
 */
export function snapshotToLiveCatalog(snapshot: CapabilitiesSnapshot, isVerified: (providerInstanceId: string) => boolean): LiveCatalog {
  return LiveCatalogSchema.parse({
    providers: snapshot.providers.map((p) => ({
      providerInstanceId: p.providerInstanceId,
      enabled: p.enabled,
      authStatus: p.enabled && isVerified(p.providerInstanceId) ? 'authenticated' : 'unknown',
      models: p.models.map((m) => ({ id: m.id, ...(m.options.length > 0 ? { options: m.options } : {}) })),
    })),
  });
}

// ---------------------------------------------------------------------------
// メモリ上のストア（永続化しない）
// ---------------------------------------------------------------------------

export interface SnapshotAcceptance {
  maxAgeSeconds: number;
  now: Date;
}

export type SubmitSnapshotResult =
  | { ok: true; capturedAt: string; providerCount: number }
  | { ok: false; reason: CapabilitiesSnapshotReason };

/** 最新の有効なスナップショットだけをメモリ上に保持する。拒否された提出は既存のスナップショットを変えない。 */
export class CatalogSnapshotStore {
  #latest: CapabilitiesSnapshot | null = null;

  /** 検証して保存する。取り込み時点で既に鮮度切れ、または保持中より古いスナップショットは拒否する。 */
  submit(raw: unknown, capturedAt: string | Date | undefined, accept: SnapshotAcceptance): SubmitSnapshotResult {
    const parsed = parseCapabilitiesSnapshot(raw, capturedAt, accept.now);
    if (!parsed.ok) return parsed;
    if (!isSnapshotFresh(parsed.snapshot, accept.now, accept.maxAgeSeconds)) return { ok: false, reason: 'snapshot-stale' };
    if (this.#latest !== null && Date.parse(parsed.snapshot.capturedAt) < Date.parse(this.#latest.capturedAt)) {
      return { ok: false, reason: 'snapshot-older-than-current' };
    }
    this.#latest = parsed.snapshot;
    return { ok: true, capturedAt: parsed.snapshot.capturedAt, providerCount: parsed.snapshot.providers.length };
  }

  /** 鮮度内のスナップショット。なければ（未提出・鮮度切れ）null = catalog-missing。 */
  current(now: Date, maxAgeSeconds: number): CapabilitiesSnapshot | null {
    return this.#latest !== null && isSnapshotFresh(this.#latest, now, maxAgeSeconds) ? this.#latest : null;
  }

  /** 保持中のスナップショット（鮮度を問わない。診断用）。 */
  latest(): CapabilitiesSnapshot | null {
    return this.#latest;
  }
}

// ---------------------------------------------------------------------------
// MCP `submit_catalog_snapshot` の引数
// ---------------------------------------------------------------------------

export const SubmitCatalogSnapshotArgsSchema = z
  .object({
    capabilities: z.record(z.string(), z.unknown()),
    capturedAt: z.string().optional(),
  })
  .strict();

/**
 * `submit_catalog_snapshot` の本体。引数不正・検証失敗はいずれも固定の理由コードを返し、入力値を含めない。
 * 戻り値は伏せ字化前の構造化結果（呼び出し側が `ok` / `tool` 等を付けて返す）。
 */
export function submitCatalogSnapshot(store: CatalogSnapshotStore, args: unknown, accept: SnapshotAcceptance): Record<string, unknown> {
  const parsed = SubmitCatalogSnapshotArgsSchema.safeParse(args);
  if (!parsed.success) return { ok: false, reason: 'arguments-invalid' satisfies CapabilitiesSnapshotReason };
  const result = store.submit(parsed.data.capabilities, parsed.data.capturedAt, accept);
  if (!result.ok) return { ok: false, reason: result.reason };
  return {
    ok: true,
    accepted: true,
    capturedAt: result.capturedAt,
    providerCount: result.providerCount,
    maxAgeSeconds: accept.maxAgeSeconds,
    persisted: false,
  };
}
