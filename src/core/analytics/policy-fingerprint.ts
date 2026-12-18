/**
 * 有効ポリシーの指紋（AO-012 ポリシー調整履歴）。ポリシー（`policies.yaml`）とモデル設定の調整入力（見積り事前値・適性事前値）を
 * 正規化した JSON のハッシュにする。保存するのはハッシュだけなので、値（モデル ID・個人の優先順位を含む）は履歴に残らない。
 */
import { createHash } from 'node:crypto';
import type { ModelsConfig, PolicyConfig } from '../contracts/schemas.ts';

export interface PolicyFingerprint {
  policyVersion: number;
  policyHash: string;
  tuningHash: string | null;
  /** トップレベルのセクション名 → 短いハッシュ（どのセクションが変わったかを示す）。 */
  sections: Record<string, string>;
}

/** キー順を固定した JSON（有限でない数・未定義は null / 省略）。ハッシュの入力を再現可能にする。 */
export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    if (typeof value === 'number' && !Number.isFinite(value)) return 'null';
    return JSON.stringify(value) ?? 'null';
  }
  if (Array.isArray(value)) return `[${value.map((v) => stableStringify(v)).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(',')}}`;
}

function digest(value: unknown, length: number): string {
  return createHash('sha256').update(stableStringify(value), 'utf8').digest('hex').slice(0, length);
}

/** モデル設定のうち、実績に基づく調整の対象になる入力だけを取り出す（プール・バインディング等の構成は含めない）。 */
function tuningInputs(models: Pick<ModelsConfig, 'estimatePriors' | 'profiles'>): unknown {
  return {
    estimatePriors: models.estimatePriors,
    suitability: models.profiles
      .map((p) => ({ providerInstanceId: p.providerInstanceId, modelId: p.modelId, tier: p.tier, suitabilityPriors: p.suitabilityPriors }))
      .sort((a, b) => (a.providerInstanceId + a.modelId < b.providerInstanceId + b.modelId ? -1 : 1)),
  };
}

export function fingerprintPolicy(policy: PolicyConfig, models: Pick<ModelsConfig, 'estimatePriors' | 'profiles'> | null): PolicyFingerprint {
  const sections: Record<string, string> = {};
  for (const [name, value] of Object.entries(policy)) sections[name] = digest(value, 16);
  return {
    policyVersion: policy.policyVersion,
    policyHash: digest(policy, 32),
    tuningHash: models === null ? null : digest(tuningInputs(models), 32),
    sections,
  };
}

/** 直前の版と比べて、ハッシュが変わった（追加・削除を含む）セクション名。 */
export function changedSections(previous: Readonly<Record<string, string>>, next: Readonly<Record<string, string>>): string[] {
  const names = new Set([...Object.keys(previous), ...Object.keys(next)]);
  return [...names].filter((n) => previous[n] !== next[n]).sort();
}
