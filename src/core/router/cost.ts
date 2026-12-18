/**
 * 相対コスト係数（AO-005 §6.2 / AO-022）。
 *
 * 事前見積り（`estimatePriors`）は作業量（implementationLoad）だけで決まり、同じ作業量なら tier・推論強度に
 * よらず同一になる。そのため `consumptionEfficiency` に差が出ず、同点がタイブレークの辞書順で決まっていた。
 * ここでは tier（0〜4）と抽象推論強度ごとの係数の積を窓別の見積りへ掛け、経路間の期待消費に差を付ける。
 *
 * - 係数はモデル ID・契約名を持たない（tier と抽象推論強度のみがキー）。表・キーが未設定なら 1.0。
 * - **ハードフィルタを緩めない**: 期待値（`lower` / `expected`）には係数をそのまま掛けるが、HF-6 と予約が使う
 *   上側推定（`upper`）は `max(1, 係数)` を掛ける。係数 < 1（低 tier・低推論強度）で上側推定が縮むことはなく、
 *   係数 ≥ 1 では上側推定が増えて使用枠の検査がより厳しくなる方向にだけ働く。
 */
import type { ConsumptionEstimate, CostMultipliers, ReasoningEffort } from '../contracts/schemas.ts';

/** 1 経路（tier + 推論強度）の相対コスト係数。tier 未知（プロファイルなし）や未設定の表・キーは 1.0。 */
export function costMultiplier(table: CostMultipliers | undefined, tier: 0 | 1 | 2 | 3 | 4 | undefined, effort: ReasoningEffort): number {
  const byTier = tier === undefined ? undefined : table?.tier?.[String(tier) as '0' | '1' | '2' | '3' | '4'];
  const byEffort = table?.effort?.[effort];
  return (byTier ?? 1) * (byEffort ?? 1);
}

/**
 * 見積りへ係数を掛けた新しい見積りを返す。係数 1.0 なら値は完全に同一。
 * 各値は 0–100 に収め、`lower <= expected <= upper` の順序を保つ（係数が正のため順序は崩れない）。
 */
export function scaleConsumptionEstimate(estimate: ConsumptionEstimate, multiplier: number): ConsumptionEstimate {
  if (multiplier === 1) return estimate;
  const clampPercent = (v: number): number => Math.min(100, v);
  const upperFactor = Math.max(1, multiplier);
  return {
    ...estimate,
    perWindow: estimate.perWindow.map((w) => ({
      ...w,
      lowerPercent: clampPercent(w.lowerPercent * multiplier),
      expectedPercent: clampPercent(w.expectedPercent * multiplier),
      upperPercent: clampPercent(w.upperPercent * upperFactor),
    })),
  };
}
