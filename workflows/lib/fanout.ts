/**
 * ファンアウト失敗の緩和（上流 pingdotgg/t3code#48702: ACP の失敗ターンがプロセスを約 30 分保持し、Workflow の並列実行で
 * メモリを食う既知不具合）。
 *
 * 方針（Workflow 本体が使う純粋な判断だけをここに置く）:
 * 1. 1 回目は上限付きで並列に走らせる（並列度は `min(件数, maxParallelDispatch)`）。各呼び出しには必ずタイムアウトを付ける
 *    （`controller.ts` の `stepTimeoutMs`、`T3.agent` なら `timeout` オプション）。
 * 2. 1 回目で「基盤側の一時的な失敗」（タイムアウト・実行時エラー）になった項目だけを、**1 件ずつ順番に** 1 回だけやり直す。
 *    使い方の誤り・安全でない引数・出力不正・不明な失敗・ポリシー／使用量の拒否はやり直さない（fail-closed）。
 *    Controller の起動は、やり直しの前に `status` で起動の有無を突き合わせるので二重起動しない（ops.ts `launchTask`）。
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

export type AgentFailureClass = 'timeout' | 'infrastructure' | 'rejected' | 'unknown';

/**
 * `T3.agent.try` の失敗（`{ outcome: 'failed', reason }`）を分類する。T3 は失敗の理由を機械可読に分類しない
 * （docs/research/workflows.md）ため、**許可リスト方式**にする。
 * - `rejected`: 使用量・レート制限・ポリシー・権限・認証・課金の拒否と読める理由。許可リストに合っても**拒否が優先**。
 * - `timeout`: 時間切れ。 `infrastructure`: 起動・通信・プロセスの失敗。
 * - `unknown`: 上のどれとも読めない・空・文字列でない。
 * 理由の本文（パス・資格情報を含み得る）は分類にだけ使い、保存しない。
 */
export function classifyAgentFailure(reason: unknown): AgentFailureClass {
  if (typeof reason !== 'string' || reason.trim() === '') return 'unknown';
  const text = reason.slice(0, 500);
  if (/quota|usage limit|rate[ -]?limit|too many requests|\b429\b|polic(?:y|ies)|denied|forbidden|unauthori[sz]ed|permission|not allowed|auth(?:entication|orization)?\b|billing|paid|credit|budget|insufficient/i.test(text)) return 'rejected';
  if (/time[ds]?[ -]?out|deadline exceeded|ETIMEDOUT/i.test(text)) return 'timeout';
  if (/ECONNRESET|EPIPE|spawn(?:ed)? (?:failed|error)|failed to spawn|process (?:exited|crashed|terminated)|runtime error|transport (?:closed|error)/i.test(text)) return 'infrastructure';
  return 'unknown';
}

/** 順次でやり直してよい失敗か。時間切れと基盤の失敗だけ。拒否・不明は契約使用量を二重に消費しないよう、やり直さない（fail-closed）。 */
export function isRetryableAgentFailure(reason: unknown): boolean {
  const kind = classifyAgentFailure(reason);
  return kind === 'timeout' || kind === 'infrastructure';
}
