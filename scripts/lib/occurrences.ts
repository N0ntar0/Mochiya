/**
 * 断片の出現ごとの比較（独立再レビュー R19 の M1）。差分ファジングが、「同じ経路の B が伏せた断片を、AO-029 ありが残す」後退（`baselineLeak`）と、
 * 絶対判定の免除（B にも同じ出現が残る）を、`includes` ではなく**出現ごと**に判定するための部品。
 *
 * 出力は、入力の一部を伏せ字（`[REDACTED]`・`[REDACTED:…]`・`<HOME>`）に置き換えたもの。伏せ字で出力を区切った「残った断片の列」を、入力に、順序どおり・
 * 重ならず・間に 1 文字以上の置換を挟んで当てはめる（位置合わせ）。最も左へ当てはめた結果と、最も右へ当てはめた結果が一致するときだけ、位置が一意に決まる。
 * 一意でない・入力に伏せ字の文字列がある・当てはめられない場合は、位置を決めず（`null`）、出現の個数で比べる。
 */

const MARKER = /\[REDACTED(?::[A-Z_]+)?\]|<HOME>/g;

/** 入力の各文字が、出力に残ったか（1）・置換されたか（0）。位置が一意に決まらないときは `null`。 */
export function alignKept(input: string, output: string): Uint8Array | null {
  if (/\[REDACTED(?::[A-Z_]+)?\]|<HOME>/.test(input)) return null;
  const pieces: string[] = [];
  let last = 0;
  for (const m of output.matchAll(MARKER)) {
    pieces.push(output.slice(last, m.index));
    last = m.index + m[0].length;
  }
  pieces.push(output.slice(last));
  const n = pieces.length;
  const kept = new Uint8Array(input.length);
  // 伏せ字がない: 出力が入力と同じなら、すべて残った
  if (n === 1) {
    if (pieces[0] !== input) return null;
    kept.fill(1);
    return kept;
  }
  // 先頭の断片は先頭に、最後の断片は末尾に当たらなければならない。間に 1 文字以上の置換を挟む
  const first = pieces[0]!;
  const lastPiece = pieces[n - 1]!;
  if (!input.startsWith(first) || !input.endsWith(lastPiece)) return null;
  const lastStart = input.length - lastPiece.length;
  // 最も左に当てはめた位置（中間の断片）
  const left: number[] = [0];
  let pos = first.length;
  for (let i = 1; i < n - 1; i += 1) {
    const at = input.indexOf(pieces[i]!, pos + 1);
    if (at === -1) return null;
    left.push(at);
    pos = at + pieces[i]!.length;
  }
  if (lastStart < pos + 1) return null;
  // 最も右に当てはめた位置（中間の断片）
  const right: number[] = new Array<number>(n - 1);
  let end = lastStart;
  for (let i = n - 2; i >= 1; i -= 1) {
    const limit = end - 1 - pieces[i]!.length;
    if (limit < 0) return null;
    const at = input.lastIndexOf(pieces[i]!, limit);
    if (at === -1) return null;
    right[i] = at;
    end = at;
  }
  if (first.length + 1 > end) return null;
  for (let i = 1; i < n - 1; i += 1) if (left[i] !== right[i]) return null;
  kept.fill(1, 0, first.length);
  for (let i = 1; i < n - 1; i += 1) kept.fill(1, left[i]!, left[i]! + pieces[i]!.length);
  kept.fill(1, lastStart, input.length);
  return kept;
}

/** 断片 `fragment` の、入力での出現（重なりを許す）の開始位置。 */
export function occurrencesOf(input: string, fragment: string): number[] {
  const out: number[] = [];
  if (fragment === '') return out;
  for (let at = input.indexOf(fragment); at !== -1; at = input.indexOf(fragment, at + 1)) out.push(at);
  return out;
}

/** 出力に残った、断片の出現（入力の開始位置）。出現の全体が残った文字のものだけ。位置が一意に決まらないときは、出力の中の個数（`null` の位置）。 */
export interface Remaining {
  readonly at: readonly number[] | null;
  readonly count: number;
}

export function remainingOf(input: string, output: string, kept: Uint8Array | null, fragment: string): Remaining {
  let count = 0;
  for (let at = output.indexOf(fragment); at !== -1 && fragment !== ''; at = output.indexOf(fragment, at + 1)) count += 1;
  if (kept === null) return { at: null, count };
  const at = occurrencesOf(input, fragment).filter((start) => {
    for (let k = start; k < start + fragment.length; k += 1) if (kept[k] !== 1) return false;
    return true;
  });
  return { at, count };
}

/** A が残した出現の中に、B が残さなかった（伏せた）出現がある（= A が B より多く、または別の位置を残す）か。位置が決まらないときは、個数で比べる。 */
export function leaksMoreThanBaseline(a: Remaining, b: Remaining): boolean {
  if (a.at !== null && b.at !== null) {
    const bSet = new Set(b.at);
    return a.at.some((start) => !bSet.has(start));
  }
  return a.count > b.count;
}
