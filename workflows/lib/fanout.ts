/**
 * ファンアウト失敗の緩和（上流 pingdotgg/t3code#48702: ACP の失敗ターンがプロセスを約 30 分保持し、Workflow の並列実行で
 * メモリを食う既知不具合）。
 *
 * 方針（Workflow 本体が使う純粋な判断だけをここに置く）:
 * 1. 1 回目は上限付きで並列に走らせる（並列度は `min(件数, maxParallelDispatch)`）。各呼び出しには必ずタイムアウトを付ける
 *    （`controller.ts` の `stepTimeoutMs`、`T3.agent` なら `timeout` オプション）。
 * 2. 1 回目で「基盤側の失敗」（タイムアウト・実行時エラー・出力不正）になった項目だけを、**1 件ずつ順番に** 1 回だけやり直す。
 *    やり直しが安全なのは、起動が同じ冪等キーで Controller に重複排除されるため。
 * 3. 承認待ち・拒否・スロット不足など Controller が「判断した」結果は、基盤の失敗ではないのでやり直さない。
 * 4. 自動の無限リトライはしない（やり直しは 1 回）。
 */

/** 並列度。件数が 1 以下なら 1（並列にしない）。 */
export function fanoutConcurrency(count: number, maxParallel: number): number {
  if (!Number.isInteger(count) || count <= 1) return 1;
  return Math.max(1, Math.min(count, maxParallel));
}

/** 1 回目の結果から、順次でやり直す項目の添字（昇順）を返す。 */
export function selectSequentialRetries<T>(results: readonly T[], isInfrastructureFailure: (result: T) => boolean): number[] {
  const out: number[] = [];
  results.forEach((result, index) => {
    if (isInfrastructureFailure(result)) out.push(index);
  });
  return out;
}

/** 順次やり直しの結果を 1 回目の結果へ戻す（添字を保つ）。 */
export function mergeRetries<T>(first: readonly T[], retryIndexes: readonly number[], retried: readonly T[]): T[] {
  const merged = [...first];
  retryIndexes.forEach((index, i) => {
    const replacement = retried[i];
    if (replacement !== undefined) merged[index] = replacement;
  });
  return merged;
}
