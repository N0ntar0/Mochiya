/**
 * ルート（プロバイダー + モデル）→ 使用量プールの対応付け（`models.yaml` の `bindings`。AO-024）。
 *
 * 純粋関数のみ。契約名・モデル ID・プール ID をハードコードせず、設定だけから決める。`mochiya doctor` と
 * ライブ構成（`createLiveContext`）が同じ規則を共有する。
 */
import type { ModelsConfig } from '../contracts/schemas.ts';

/**
 * ルート（プロバイダー + モデル）の使用量プールを一意に決める。決められなければ null（pool-unbound で除外）。
 *
 * - そのプロバイダーの binding のどれにも `match.modelIds` が無い（従来の設定）: binding がちょうど 1 件のときだけ確定する。
 *   複数（例: `quotaGroup` ごとに別プール）はモデルとの対応が設定に無く曖昧なので null。
 * - `modelIds` を持つ binding がある（AO-024）: モデル ID を `modelIds` に含む binding を使う（スキーマが、同じプロバイダーで
 *   モデル ID が複数の binding に載ることを拒否するので高々 1 件）。どれにも載っていないモデルは、`quotaGroup` も `modelIds` も
 *   持たない binding（全モデル共通の既定）がちょうど 1 件あるときだけそれを使い、無ければ null。
 *   `modelIds` を持たない `quotaGroup` 付きの binding は、この場合どのモデルにも結び付けない（曖昧なまま既定にしない）。
 */
export function resolvePoolId(models: ModelsConfig, providerInstanceId: string, modelId: string): string | null {
  const bindings = models.bindings.filter((b) => b.match.providerInstanceId === providerInstanceId);
  if (!bindings.some((b) => b.match.modelIds !== undefined)) return bindings.length === 1 ? (bindings[0]?.accountPoolId ?? null) : null;
  const listed = bindings.filter((b) => b.match.modelIds?.includes(modelId) === true);
  if (listed.length > 0) return listed.length === 1 ? (listed[0]?.accountPoolId ?? null) : null;
  const shared = bindings.filter((b) => b.match.modelIds === undefined && b.match.quotaGroup === undefined);
  return shared.length === 1 ? (shared[0]?.accountPoolId ?? null) : null;
}
