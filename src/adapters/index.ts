/**
 * プロバイダー別アダプターの公開口（AO-008 Wave 1A）。
 *
 * 現時点では 0 トークンの `QuotaSource` アダプターのみ。コアはこれらの具体型に依存せず、
 * `src/core/contracts/ports.ts` の `QuotaSource` ポート経由でだけ利用する。
 * 課金根拠は `src/core/contracts/schemas.ts` の共通契約 `BillingEvidence`（AO-005 §5.2 / M1）を再公開し、
 * 3 アダプターの出力は `QuotaReservationManager` と `routeTask` へそのまま渡せる。
 */
export { BillingEvidenceSchema } from '../core/contracts/schemas.ts';
export type { BillingEvidence } from '../core/contracts/schemas.ts';

export * from './antigravity/quota-source.ts';
export * from './codex/quota-source.ts';
export * from './claude/quota-source.ts';
export * from './platform/index.ts';
export * from './t3/index.ts';
