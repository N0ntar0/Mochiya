/**
 * T3 ライブカタログの検証（AO-009 / Phase 2C Wave 1A）。
 *
 * `t3 thread configure` は存在しないモデル slug でも exit 0 を返す（P0-02 実測）ため、起動・切替・送信の前に
 * 「プロバイダーが存在し、有効で、認証済みで、モデル slug が完全一致で存在し、`providerOptions` の各オプション ID と
 * 値（enum / boolean）が許可されている」ことを Mochiya 側で厳格に確認する。
 *
 * 失敗理由は固定コードのみで、入力値（slug・オプション値）をエラーへ含めない。
 */
import { z } from 'zod';
import type { RouteKey } from '../../core/contracts/schemas.ts';

export const CATALOG_REJECT_REASONS = [
  'provider-missing',
  'provider-disabled',
  'provider-unauthenticated',
  'model-slug-not-in-catalog',
  'option-unsupported',
  'option-value-unsupported',
] as const;
export type CatalogRejectReason = (typeof CATALOG_REJECT_REASONS)[number];

const OptionDefinitionSchema = z.discriminatedUnion('type', [
  z.object({ id: z.string().min(1), type: z.literal('enum'), values: z.array(z.string().min(1)).min(1) }),
  z.object({ id: z.string().min(1), type: z.literal('boolean') }),
]);
export type OptionDefinition = z.infer<typeof OptionDefinitionSchema>;

const CatalogModelSchema = z.object({
  /** モデル slug（完全一致で照合する）。 */
  id: z.string().min(1),
  /** モデル固有のオプション（プロバイダー共通のオプションより優先）。 */
  options: z.array(OptionDefinitionSchema).optional(),
});

const CatalogProviderSchema = z.object({
  providerInstanceId: z.string().min(1),
  enabled: z.boolean(),
  /** `unknown` は認証済みとみなさない（fail-closed）。 */
  authStatus: z.enum(['authenticated', 'unauthenticated', 'unknown']),
  models: z.array(CatalogModelSchema),
  /** プロバイダー共通のオプション。 */
  options: z.array(OptionDefinitionSchema).optional(),
});

/**
 * 正規化済みのライブカタログ。T3 内部／外部 MCP の `orchestrator_capabilities` 等の生出力は、
 * 呼び出し側（`catalogSource`）がこの形へ正規化して渡す。未知のフィールドは取り除く。
 */
export const LiveCatalogSchema = z
  .object({ providers: z.array(CatalogProviderSchema) })
  .superRefine((catalog, ctx) => {
    const seen = new Set<string>();
    catalog.providers.forEach((provider, index) => {
      if (seen.has(provider.providerInstanceId)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['providers', index, 'providerInstanceId'], message: 'duplicate provider' });
      }
      seen.add(provider.providerInstanceId);
    });
  });
export type LiveCatalog = z.infer<typeof LiveCatalogSchema>;

export type CatalogValidationResult = { ok: true } | { ok: false; reason: CatalogRejectReason };

/** ルートのうちカタログ照合に使う部分（推論強度は `providerOptions` のオプションとして照合する）。 */
export type CatalogRoute = Pick<RouteKey, 'providerInstanceId' | 'modelId'>;

/**
 * ルートとオプションをライブカタログへ照合する。最初に見つかった違反の固定理由コードを返す。
 * 検査順: プロバイダー有無 → 有効状態 → 認証状態 → モデル slug → 各オプション（ID → 値）。
 */
export function validateRouteAgainstCatalog(
  catalog: LiveCatalog,
  route: CatalogRoute,
  providerOptions: Readonly<Record<string, string | boolean>>,
): CatalogValidationResult {
  const provider = catalog.providers.find((p) => p.providerInstanceId === route.providerInstanceId);
  if (provider === undefined) return { ok: false, reason: 'provider-missing' };
  if (!provider.enabled) return { ok: false, reason: 'provider-disabled' };
  if (provider.authStatus !== 'authenticated') return { ok: false, reason: 'provider-unauthenticated' };

  const model = provider.models.find((m) => m.id === route.modelId);
  if (model === undefined) return { ok: false, reason: 'model-slug-not-in-catalog' };

  const definitions = new Map<string, OptionDefinition>();
  for (const def of provider.options ?? []) definitions.set(def.id, def);
  for (const def of model.options ?? []) definitions.set(def.id, def);

  for (const [id, value] of Object.entries(providerOptions)) {
    const def = definitions.get(id);
    if (def === undefined) return { ok: false, reason: 'option-unsupported' };
    if (def.type === 'boolean') {
      if (typeof value !== 'boolean') return { ok: false, reason: 'option-value-unsupported' };
    } else if (typeof value !== 'string' || !def.values.includes(value)) {
      return { ok: false, reason: 'option-value-unsupported' };
    }
  }
  return { ok: true };
}
