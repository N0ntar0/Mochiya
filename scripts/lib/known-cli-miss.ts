/**
 * **報告用の分類**（独立再レビュー R18 の裁定。Issue #64 のコメント「受入条件の変更」）。差分ファジング（`scripts/fuzz-redaction-vs-main.ts`）が、B（AO-029 なしの現行）にも残る取りこぼし
 * （`baselineMiss`）を、K2・K10・K17 のどれに当たるかで数えるためだけに使う。**合否には使わない**。
 * 合否は、「同じ経路の B の出力にも同じ断片が残る」ことだけで決める（残るなら `baselineMiss`、B が伏せた断片が残るなら `baselineLeak`、B にない残留は `absLeak`）。
 * 理由: この判定は、本体のシェル文法を書き直した二重の実装になり、毎回、広すぎるか狭すぎるかの指摘を受けた。完全に狭くするには、本体と同じ文法を二重に実装するしかない。
 * したがって、この分類の**正確さは求めない**（分類を誤っても、検査は緩まない）。単体テストの負例は、分類の意図を示すために残している。
 */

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

/** JSON エスケープ空白（バックスラッシュの連なり + `n` `r` `t` `f` または `uXXXX`）。リテラルのバックスラッシュと文字で、語の文字（`t` など）として読まれる形。 */
const ESCAPED_SPACE = String.raw`\\+(?:[nrtf]|u[0-9a-fA-F]{4})`;
/** フラグ（`-name` / `--name`）。直前が、行頭・語でない文字・JSON エスケープ空白。直後が、`=`・空白・JSON エスケープ空白。 */
const FLAG_HEAD = new RegExp(String.raw`(?<=^|[^\w-]|${ESCAPED_SPACE})--?[A-Za-z][\w.-]*(?=[=\s]|${ESCAPED_SPACE})`, 'g');
const K2_FLAG_NAME = /^--?(?:password|api[_-]?key|access[.-]token|token|secret|client-secret)$/i;

/**
 * 既知の取りこぼし K2 の判定。dispatch.md の K2 の個別裁定条件（入力の構造と、残留断片の位置）を、**狭い構造の定義**で表す。すべてを満たすときだけ:
 * (1) **フラグの持ち主**: 断片より前で最も近いフラグ（`-name`・`--name`。直前・直後の JSON エスケープ空白〔`\t` など。リテラルのバックスラッシュ + 文字〕も境界）。名前が秘密キー（password・api_key・access.token・token・secret・client-secret）。
 * (2) **隣接する開き引用符**: そのフラグの直前に、引用符（`"` または `'`。バックスラッシュの個数を問わない）が隣接する（その前は、語・バックスラッシュ・引用符でない。JSON エスケープ空白〔リテラルの `\n` など〕は可）。
 * (3) **閉じ**: フラグより後ろの同じ行で、開きと**同じ種類**の最初の引用符（バックスラッシュの個数を問わない。値の中の引用符が当たる）。ただし、**値の先頭を囲む引用符**
 *     （区切りの `=`・空白の直後にある引用符）は、閉じとしない。
 * (4) **断片の位置**: 断片が、閉じより後ろで、次のフラグより前にある。閉じより前（値そのもの・値を囲む引用符の中）と、次のフラグ以降の断片は、K2 ではない。
 * 満たさない漏れは、すべて失敗にする。
 */
export function isKnownCliMissK2(input: string, fragment: string): boolean {
  if (fragment === '' || /[\r\n]/.test(input)) return false;
  const heads = [...input.matchAll(FLAG_HEAD)];
  for (let at = input.indexOf(fragment); at !== -1; at = input.indexOf(fragment, at + 1)) {
    // (1) 持ち主: 断片より前で最も近いフラグ。次のフラグの位置も求める
    let owner = -1;
    for (let k = 0; k < heads.length; k += 1) if (heads[k]!.index! + heads[k]![0].length <= at) owner = k; else break;
    if (owner === -1 || !K2_FLAG_NAME.test(heads[owner]![0])) continue;
    const head = heads[owner]!;
    const nextHead = owner + 1 < heads.length ? heads[owner + 1]!.index! : input.length;
    // (2) 隣接する開き引用符
    const opener = new RegExp(String.raw`(?:(?<![\w\\'"])|(?<=${ESCAPED_SPACE}))(\\*)(["'])$`).exec(input.slice(0, head.index!));
    if (opener === null) continue;
    const kind = opener[2]!;
    // (3) 閉じ: 値の先頭を囲む引用符を除く、最初の同じ種類の引用符
    const flagEnd = head.index! + head[0].length;
    let closer = -1;
    for (let k = flagEnd; k < nextHead; k += 1) {
      if (input[k] !== kind) continue;
      let runStart = k;
      while (runStart > flagEnd && input[runStart - 1] === '\\') runStart -= 1;
      if (/^[=\s]?$/.test(input.slice(flagEnd, runStart))) continue; // 値の先頭を囲む引用符
      closer = k;
      break;
    }
    // (4) 断片は、閉じの後ろで、次のフラグの前
    if (closer !== -1 && at > closer && at < nextHead) return true;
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
 * (3) タブの JSON エスケープ + 引用符で囲んだ `=` 形のフラグ（`\t\"--password=abc <値>\"`。**閉じ引用符が必須**）、(4) 引数の配列の要素の間が、タブの JSON エスケープ（`\"--password\",\t\"<値>\"`）。
 */
export function isKnownCliMissK17(input: string, fragment: string): boolean {
  if (fragment === '') return false;
  const patterns = [
    new RegExp(`${K17_FLAG}${K17_ESC}([A-Za-z0-9]+)`, 'g'),
    new RegExp(`${K17_ESC}${K17_FLAG} ([A-Za-z0-9]+)`, 'g'),
    new RegExp(String.raw`\\+t\\*"${K17_FLAG}=abc ([A-Za-z0-9]+)\\*"`, 'g'),
    new RegExp(String.raw`\[\\*"${K17_FLAG}\\*",\\+t\\*"([A-Za-z0-9]+)\\*"`, 'g'),
  ];
  return patterns.some((pattern) => [...input.matchAll(pattern)].some((m) => m[1]!.includes(fragment)));
}
