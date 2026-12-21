/**
 * 断片の出現ごとの比較（独立再レビュー R19 の M1・R20 の M1）。差分ファジングが、「同じ経路の B が伏せた断片を、AO-029 ありが残す」後退（`baselineLeak`）と、
 * 絶対判定の免除（B にも同じ出現が残る）を、`includes` ではなく**出現ごと**に判定するための部品。
 *
 * 出力は、入力の一部を伏せ字（`[REDACTED]`・`[REDACTED:…]`・`<HOME>`）に置き換えたもの。伏せ字で出力を区切った「残った断片の列」を、入力に、順序どおり・
 * 重ならず・間に 1 文字以上の置換を挟んで当てはめる（位置合わせ）。当てはめ方が複数あるとき（残った断片の文字列が入力に何度も出るとき）は、
 * 断片ごとに、当てはめられる位置の範囲（最も左と最も右の当てはめの間で、文字列が合う位置）を求め、入力の各文字を次の 3 つに分ける:
 * 「確実に残った」（その断片の、どの当てはめ位置でも含まれる）・「確実に伏せた」（どの断片のどの当てはめ位置にも含まれない）・「不明」（それ以外）。
 * 一部の断片が曖昧でも、確定する文字は確定する（無関係な曖昧さのせいで、ほかの位置情報が失われない）。
 *
 * 出現ごとの比較は**保守的**: A が残す（または残すかもしれない）出現が、B の確実に残した出現でなければ、後退（`leaksMoreThanBaseline`）。
 * A が確実に伏せた出現と、B が確実に残した出現だけが、後退でない。
 */

const MARKER = /\[REDACTED(?::[A-Z_]+)?\]|<HOME>/g;

/** 位置合わせの結果の、入力の各文字の状態。 */
export const MASKED = 0;
export const KEPT = 1;
export const UNKNOWN = 2;

/** 位置合わせの探索の上限（当てはめられる位置の総数）。超えたら、位置合わせを諦めて `null`（呼び出し側は出現の個数で比べる）。 */
const MAX_FEASIBLE_STARTS = 400_000;

/**
 * 入力の各文字が、出力に残ったか（`KEPT`）・置換されたか（`MASKED`）・不明か（`UNKNOWN`）。
 * 位置合わせできない（出力が入力の伏せ字化として説明できない・入力に伏せ字の文字列がある・探索の上限を超える）ときは `null`。
 */
export function alignStatus(input: string, output: string): Uint8Array | null {
  if (/\[REDACTED(?::[A-Z_]+)?\]|<HOME>/.test(input)) return null;
  const pieces: string[] = [];
  let last = 0;
  for (const m of output.matchAll(MARKER)) {
    pieces.push(output.slice(last, m.index));
    last = m.index + m[0].length;
  }
  pieces.push(output.slice(last));
  const n = pieces.length;
  const status = new Uint8Array(input.length);
  // 伏せ字がない: 出力が入力と同じなら、すべて残った
  if (n === 1) {
    if (pieces[0] !== input) return null;
    status.fill(KEPT);
    return status;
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
  // 各文字: 初めは「確実に伏せた」。当てはめられる位置のどれかに含まれる文字は「不明」、そのすべてに含まれる文字は「確実に残った」
  status.fill(MASKED);
  const mark = (from: number, to: number, value: number): void => {
    for (let k = from; k < to; k += 1) status[k] = value;
  };
  mark(0, first.length, KEPT);
  mark(lastStart, input.length, KEPT);
  let budget = MAX_FEASIBLE_STARTS;
  for (let i = 1; i < n - 1; i += 1) {
    const piece = pieces[i]!;
    if (left[i] === right[i]) {
      mark(left[i]!, left[i]! + piece.length, KEPT);
      continue;
    }
    // 当てはめられる位置: [left, right] の範囲で、文字列が合う位置
    let minStart = Number.POSITIVE_INFINITY;
    let maxStart = -1;
    const starts: number[] = [];
    for (let at = input.indexOf(piece, left[i]!); at !== -1 && at <= right[i]!; at = input.indexOf(piece, at + 1)) {
      starts.push(at);
      if (at < minStart) minStart = at;
      if (at > maxStart) maxStart = at;
      budget -= 1;
      if (budget < 0) return null;
    }
    // どれかの位置に含まれる文字は「不明」、すべての位置に含まれる文字（minStart..maxStart + 長さの共通部分）は「確実に残った」
    for (const at of starts) for (let k = at; k < at + piece.length; k += 1) if (status[k] === MASKED) status[k] = UNKNOWN;
    mark(maxStart, minStart + piece.length, KEPT);
  }
  return status;
}

/** 断片 `fragment` の、入力での出現（重なりを許す）の開始位置。 */
export function occurrencesOf(input: string, fragment: string): number[] {
  const out: number[] = [];
  if (fragment === '') return out;
  for (let at = input.indexOf(fragment); at !== -1; at = input.indexOf(fragment, at + 1)) out.push(at);
  return out;
}

/** 断片の、入力での出現ごとの状態（`KEPT`: 確実に残った・`MASKED`: 確実に伏せた・`UNKNOWN`）。位置合わせできないときは `null`。 */
export interface Remaining {
  readonly statuses: readonly number[] | null;
  /** 出力の中の、断片の個数（位置合わせできないときの比較に使う）。 */
  readonly count: number;
}

export function remainingOf(input: string, output: string, status: Uint8Array | null, fragment: string): Remaining {
  let count = 0;
  for (let at = output.indexOf(fragment); at !== -1 && fragment !== ''; at = output.indexOf(fragment, at + 1)) count += 1;
  if (status === null) return { statuses: null, count };
  const statuses = occurrencesOf(input, fragment).map((start) => {
    let anyMasked = false;
    let allKept = true;
    for (let k = start; k < start + fragment.length; k += 1) {
      if (status[k] === MASKED) anyMasked = true;
      if (status[k] !== KEPT) allKept = false;
    }
    return anyMasked ? MASKED : allKept ? KEPT : UNKNOWN;
  });
  return { statuses, count };
}

/**
 * A が残す（または残すかもしれない）出現のうち、B が確実に残した出現でないものがあるか（= B より多く、または別の位置を残す可能性がある。保守的な判定）。
 * A が確実に伏せた出現と、B が確実に残した出現だけが、後退でない。位置合わせできないときは、出現の個数で比べる（A が B より多ければ後退）。
 * 出力が A = B のときは、後退でない（呼び出し側で判定する）。
 */
export function leaksMoreThanBaseline(a: Remaining, b: Remaining): boolean {
  if (a.statuses !== null && b.statuses !== null) {
    for (let k = 0; k < a.statuses.length; k += 1) if (a.statuses[k] !== MASKED && b.statuses[k] !== KEPT) return true;
    return false;
  }
  return a.count > b.count;
}
