/**
 * 差分ファジング（`scripts/fuzz-redaction-vs-main.ts`）が許容する、AO-029 の既知の取りこぼし K10 の判定（AO-004 §5 の K10。独立レビュー R14 の M2）。
 *
 * K10 は、JSON の文字列の中の、閉じのない `\"`: `{"cmd":"--password abc\" CANARY"}`（残る: ` CANARY`）。JSON の文字列の閉じ（バックスラッシュのない `"`）を、シェルの引用の閉じに読まない。
 * 許容するのは、**この形の部品の中の、`\"` + 空白の直後の値の語（英数字）と、その語の断片**だけ。次を満たさない漏れは、すべて失敗にする。
 * - 部品全体が `{"cmd":"--password abc\" <値>"}`（JSON の文字列の中）である。`{"cmd":"` の外・閉じ `"}` のないもの（`run --password abc\" <値>`・`… <値>\"`）は対象外
 * - JSON 文字列化で包まれた深さ d（0〜3）に合わせて、引用符の直前のバックスラッシュの個数が一致する（構造の引用符は 2^d − 1 個、`\"` は 2^(d+1) − 1 個）
 * - 断片は、その値の語に含まれる
 */

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** JSON 文字列化の深さ d で、引用符 1 つを表す文字列（バックスラッシュ 2^d − 1 個 + `"`）。 */
const quoteAt = (depth: number): string => `${'\\'.repeat(2 ** depth - 1)}"`;

/** 既知の取りこぼし K10 の、裁定済みの入力と断片の組か。 */
export function isKnownCliMiss(input: string, fragment: string): boolean {
  if (fragment === '') return false;
  for (let depth = 0; depth <= 3; depth += 1) {
    const q = quoteAt(depth);
    const unclosed = `${'\\'.repeat(2 ** (depth + 1) - 1)}"`;
    const pattern = new RegExp(`\\{${escapeRegExp(q)}cmd${escapeRegExp(q)}:${escapeRegExp(q)}--password abc${escapeRegExp(unclosed)} ([A-Za-z0-9]+)${escapeRegExp(q)}\\}`, 'g');
    for (const m of input.matchAll(pattern)) if (m[1]!.includes(fragment)) return true;
  }
  return false;
}
