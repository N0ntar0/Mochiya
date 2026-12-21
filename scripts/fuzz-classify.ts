/**
 * 差分ファジング（`fuzz-redaction-vs-main.ts`）の「伏せすぎ」の分類（独立レビュー R10・R11・R12）。比較元（base main）が残す目印（次の行など）をこの実装が消した入力を、目印ごとに分ける。
 * ファザーから切り出して、分類そのものを単体テスト（`tests/unit/redaction-fuzz-classify.test.ts`）で確かめられるようにした。実 LLM・認証・ネットワークは使わない。
 */

/** 分類の結果（ファザーの `FailureKind` の一部）。`overRedact` だけが失敗。 */
export type LostKeepKind = 'overRedact' | 'overRedactConflict' | 'overRedactAssign' | 'overRedactLineJoined';

/** 行境界（LF・CRLF・単独の CR）。 */
const LINE_BREAK = '(?:\\r\\n|\\n|\\r)';

/** 目印が、同じ行の前に、その入力の秘密値（カナリア）がある位置にあるか。直前の行境界は、LF と CR（単独の CR・CRLF）の両方から求める（R12 の M3）。 */
export function followsSecretOnSameLine(input: string, keep: string, abs: readonly string[]): boolean {
  const at = input.indexOf(keep);
  if (at === -1) return false;
  const prefix = input.slice(Math.max(input.lastIndexOf('\n', at), input.lastIndexOf('\r', at)) + 1, at);
  return abs.some((fragment) => prefix.includes(fragment));
}

/** 秘密キーの名前のコマンドライン引数（空白形・`=` 形）の頭。 */
const CLI_FLAG_HEAD = /(?:^|[^A-Za-z0-9_-])--?[A-Za-z0-9_.-]*(?:password|passwd|token|secret|api[_-]?key|credential|authorization|cookie|pwd)[=\s\u0085\u00a0\u1680\u2000-\u200d\u2028\u2029\u202f\u205f\u2060\u3000\ufeff]/i;

/**
 * 目印が、**同じ物理行**の前に、秘密キーの名前のコマンドライン引数の頭がある位置にあるか（AO-029 の許容: 起点のフラグと同じ物理行で消えた目印は、同じ行の伏せすぎ）。
 * JSON 文字列化で複数行の部品が 1 行に結合された入力（`\n` がエスケープされた形）では、元の次の行の目印も、同じ物理行にある。次の物理行以降の消失は、この判定で許容しない。
 */
export function followsCliFlagOnSameLine(input: string, keep: string): boolean {
  const at = input.indexOf(keep);
  if (at === -1) return false;
  const prefix = input.slice(Math.max(input.lastIndexOf('\n', at), input.lastIndexOf('\r', at)) + 1, at);
  return CLI_FLAG_HEAD.test(prefix);
}

/**
 * 消えた目印（`lostKeeps`）を、目印ごとに分類する。許容の定義は、形ではなく機械的な条件（親の裁定）:
 * - 許容（`overRedactConflict` / `overRedactAssign`）: この実装の 1 回目の出力（`firstPass`）に目印が残り、その出力に比較元（`reference`）をかけると消える。
 *   行の形で、語だけの行（`[REDACTED]` + 改行 + 空白 + 目印 + 行末）と、それ以外（代入の行など）に分ける。
 * - 許容（`overRedactLineJoined`）: 1 回目の出力に目印が残り、比較元の出力（`refOut`）が、目印を `[REDACTED]` と同じ行に置く（比較元自身が複数行の範囲を 1 つの伏せ字にして行を結合した）。
 * - 失敗（`overRedact`）: 上のどれでもない。
 */
export function classifyLostKeeps(lostKeeps: readonly string[], firstPass: string, refOut: string, reference: (text: string) => string): Set<LostKeepKind> {
  const found = new Set<LostKeepKind>();
  for (const fragment of lostKeeps) {
    const forced = firstPass.includes(fragment) && !reference(firstPass).includes(fragment);
    const bare = new RegExp(`\\[REDACTED\\]${LINE_BREAK}[ \\t]+${escapeRegExp(fragment)}(?=\\r\\n|\\n|\\r|$)`).test(firstPass);
    const joined = firstPass.includes(fragment) && refOut.split(/\r\n|\n|\r/).some((line) => line.includes(fragment) && line.includes('[REDACTED]'));
    found.add(forced ? (bare ? 'overRedactConflict' : 'overRedactAssign') : joined ? 'overRedactLineJoined' : 'overRedact');
  }
  return found;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
