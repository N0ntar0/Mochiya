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

// ---------------------------------------------------------------------------
// K2（区画の判定が誤る形）: フラグの前に開き引用符があり、閉じが、値の中の引用符に当たる形。AO-004 §5 の K2
// ---------------------------------------------------------------------------

/**
 * 既知の取りこぼし K2 の判定。**構造の定義**（機械的に判定する。入力と残留断片の個別の組は、`known-cli-miss.test.ts` が dispatch.md の裁定済みの表で確かめる）:
 * 秘密キーの名前に見えるフラグ（`--name=`・`--name `）の前の同じ行に開き引用符があり（直前の隣接する引用符、または同じ行の先頭側の引用符。直前の 4 つまで）、
 * フラグより後ろの同じ行に、引用符（`"` または `'`。バックスラッシュの個数・種類を問わない）が現れ、残留断片が、**その最初の引用符より後ろ**にある。
 * 開きの閉じ引用符と、値の中の引用符・値を囲む引用符が、構文として区別できないために起こる（K2 の理由）。
 * 最初の引用符より前に残った断片（値そのもの）、開き引用符のない入力、フラグの後ろに引用符がない入力は、K2 ではない（失敗にする）。
 */
export function isKnownCliMissK2(input: string, fragment: string): boolean {
  if (fragment === '') return false;
  const fragmentAt: number[] = [];
  for (let at = input.indexOf(fragment); at !== -1; at = input.indexOf(fragment, at + 1)) fragmentAt.push(at);
  if (fragmentAt.length === 0) return false;
  for (const m of input.matchAll(/(?<![A-Za-z0-9_-])--?[A-Za-z][A-Za-z0-9_.-]*[=\s]/g)) {
    const head = m.index!;
    const lineStart = Math.max(input.lastIndexOf('\n', head), input.lastIndexOf('\r', head)) + 1;
    let hasOpener = false;
    for (let k = head - 1; k >= lineStart; k -= 1) if (input[k] === '"' || input[k] === "'") { hasOpener = true; break; }
    if (!hasOpener) continue;
    let firstQuote = -1;
    for (let k = head + m[0].length; k < input.length; k += 1) {
      if (input[k] === '\n' || input[k] === '\r') break;
      if (input[k] === '"' || input[k] === "'") { firstQuote = k; break; }
    }
    if (firstQuote !== -1 && fragmentAt.some((at) => at > firstQuote)) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// K17（JSON エスケープ空白が、区切り・頭の直前・引用符の隣にある形。#72〔AO-030〕に引き継ぐ）
// ---------------------------------------------------------------------------

/** AO-027 の空白（VT・FF・U+0085・Unicode 空白）の JSON エスケープ（バックスラッシュの連なり + `f` または `uXXXX`）。語の中の読みの終端にならない形。 */
const K17_ESC = String.raw`\\+(?:f|u(?:000[bBcC]|0085|00[aA]0|1680|180[eE]|200[0-9a-dA-D]|202[89]|202[fF]|205[fF]|2060|3000|[fF][eE][fF][fF]))`;
const K17_FLAG = String.raw`--?(?:password|api_key|token|secret|client-secret|access\.token)`;

/**
 * 既知の取りこぼし K17 の判定（独立再レビュー R15 の裁定: JSON エスケープ空白の扱いは #72 に切り出し）。許容するのは、**生成した次の 4 つの形の中の、値の語の断片**だけ。
 * (1) フラグと値の間が、AO-027 の空白の JSON エスケープ（`--api_key\f<値>`）、(2) 頭の直前が同じ JSON エスケープ（`\f--api_key <値>`）、
 * (3) タブの JSON エスケープ + 引用符で囲んだ `=` 形のフラグ（`\t\"--password=abc <値>\"`）、(4) 引数の配列の要素の間が、タブの JSON エスケープ（`\"--password\",\t\"<値>\"`）。
 */
export function isKnownCliMissK17(input: string, fragment: string): boolean {
  if (fragment === '') return false;
  const patterns = [
    new RegExp(`${K17_FLAG}${K17_ESC}([A-Za-z0-9]+)`, 'g'),
    new RegExp(`${K17_ESC}${K17_FLAG} ([A-Za-z0-9]+)`, 'g'),
    new RegExp(String.raw`\\+t\\*"${K17_FLAG}=abc ([A-Za-z0-9]+)`, 'g'),
    new RegExp(String.raw`\[\\*"${K17_FLAG}\\*",\\+t\\*"([A-Za-z0-9]+)`, 'g'),
  ];
  return patterns.some((pattern) => [...input.matchAll(pattern)].some((m) => m[1]!.includes(fragment)));
}
