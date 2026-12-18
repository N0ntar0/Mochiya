/**
 * プロバイダー別アダプターの公開口（AO-008 Wave 1A）。
 *
 * 現時点では 0 トークンの `QuotaSource` アダプターのみ。コアはこれらの具体型に依存せず、
 * `src/core/contracts/ports.ts` の `QuotaSource` ポート経由でだけ利用する。
 */
import type { BillingClass } from '../core/contracts/schemas.ts';

/**
 * 課金判定の結果と根拠（AO-005 §5.2）。
 *
 * `class` が `subscription-verified` になるのは、根拠ラベルがすべて新鮮な観測で揃った場合だけ。
 * `labels` は固定語彙（秘密値・個人識別子・実パスを含まない）で、決定ログにそのまま記録できる。
 */
export interface BillingEvidence {
  class: BillingClass;
  labels: readonly string[];
  /** 根拠を観測した時刻（UTC ISO）。`billing-evidence-stale` の判定に使う。 */
  observedAt: string;
}

export * from './antigravity/quota-source.ts';
export * from './codex/quota-source.ts';
export * from './claude/quota-source.ts';
