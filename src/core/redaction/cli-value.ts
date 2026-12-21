/**
 * コマンドライン引数の値の文法（AO-029、Issue #64。仕様は docs/specs/AO-004-task-analysis-and-modes.md の §4.7）。
 *
 * フラグの頭（`-` / `--` + 名前）・区切り・値の語・`=` 形の終端・同じ物理行の argv の要素を、**同じ物理行の中で**読み、伏せる範囲を返す。
 * - 値は、フラグの位置から読むシェルの語。引用符は行をまたいで対にしない。バックスラッシュ・引用符・JSON エスケープ空白の深さ（JSON に包んだ回数）は決められないので、
 *   J（厳密な深さの対）と D0〜D3（深さ d で復号）の 5 通りの読みの**最長**を採る（漏れ優先）。
 * - 走査量は、1 回の収集で共有する予算（入力長の 8 倍 + 4096）に課金する。予算を使い切った後は、第 1 行の語を行末までとする（同じ行の伏せすぎ）。
 * - 範囲は、起点の行の行末を越えない。次の行への継続（バックスラッシュ + 改行）と、次の行の argv の要素は読まない（K11・K12）。
 * 適用条件（入力全体が物理改行なし・既存の完全な伏せ字なし。R9）は、呼び出し側（`redact.ts`）が判定する。
 */
const BS = 92, DQ = 34, SQ = 39, LF = 10, CR = 13;
const isIfs = (c: number) => c === 32 || c === 9 || c === LF || c === CR;
const isWord = (c: number) => (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || c === 95 || (c >= 97 && c <= 122);

type Seg = [number, number];
type Mode = 'J' | 0 | 1 | 2 | 3;
const MODES: readonly Mode[] = [0, 1, 2, 3];
interface Ctx { lines: Lines; text: string; n: number; budget: number; sawAmbig: boolean; memo: Map<number, number>; isGap: (code: number) => boolean }

// ---- 行末・行頭（改行位置の配列を 1 回だけ作り、二分探索で求める） ----
class Lines {
  private readonly breaks: number[] = [];
  private readonly text: string;
  constructor(text: string) {
    this.text = text;
    for (let k = 0; k < text.length; k += 1) { const c = text.charCodeAt(k); if (c === LF || c === CR) this.breaks.push(k); }
  }
  private firstBreakAtOrAfter(i: number): number {
    let lo = 0, hi = this.breaks.length;
    while (lo < hi) { const m = (lo + hi) >> 1; if (this.breaks[m]! < i) lo = m + 1; else hi = m; }
    return lo;
  }
  endOf(i: number): number { const k = this.firstBreakAtOrAfter(i); return k < this.breaks.length ? this.breaks[k]! : this.text.length; }
  startOf(i: number): number { const k = this.firstBreakAtOrAfter(i); return k === 0 ? 0 : this.breaks[k - 1]! + 1; }
}
function runEnd(t: string, i: number): number { let j = i; while (t.charCodeAt(j) === BS) j += 1; return j; }

/** バックスラッシュの連なりの後ろ（位置 j）の JSON エスケープ空白。`{end, lf}`。なければ null。 */
function jsonWs(t: string, j: number): { end: number; lf: boolean; cr: boolean } | null {
  const ch = t[j];
  if (ch === 'n') return { end: j + 1, lf: true, cr: false };
  if (ch === 'r') return { end: j + 1, lf: false, cr: true };
  if (ch === 't') return { end: j + 1, lf: false, cr: false };
  if ((ch === 'u' || ch === 'U') && j + 5 <= t.length) {
    const hex = t.slice(j + 1, j + 5).toLowerCase();
    if (hex === '000a') return { end: j + 5, lf: true, cr: false };
    if (hex === '000d') return { end: j + 5, lf: false, cr: true };
    if (hex === '0009' || hex === '0020') return { end: j + 5, lf: false, cr: false };
  }
  return null;
}
function escSpace(t: string, pos: number): number {
  if (t.charCodeAt(pos) !== BS) return -1;
  const j = runEnd(t, pos);
  const w = jsonWs(t, j);
  return w === null ? -1 : w.end;
}

/** JSON エスケープ空白 w（バックスラッシュの連なりの後ろ）が、深さ d で 1 つの改行を表すときの終端（`\n`、または `\r` + `\n`）。表さなければ -1。 */
function jsonLfEnd(t: string, w: { end: number; lf: boolean; cr: boolean }, d: number): number {
  if (w.lf) return w.end;
  if (w.cr && d >= 1) { const r2 = runEnd(t, w.end); const w2 = r2 - w.end === 2 ** (d - 1) ? jsonWs(t, r2) : null; if (w2 !== null && w2.lf) return w2.end; }
  return -1;
}
/** 深さ d の JSON 包みで、バックスラッシュ r 個 + 引用符が表す、シェルのバックスラッシュの個数 m（なければ -1）。 */
function decodeQuoteRun(r: number, kind: number, d: number): number {
  if (d === 0) return r;
  const unit = 2 ** d; const base = kind === DQ ? unit - 1 : 0;
  if (r < base || (r - base) % unit !== 0) return -1;
  return (r - base) / unit;
}
/** 深さ d の JSON 包みで、バックスラッシュ r 個 + JSON エスケープ空白が表す、シェルのバックスラッシュの個数 m（なければ -1）。 */
function decodeWsRun(r: number, d: number): number {
  const unit = 2 ** d; const base = unit / 2;
  if (r < base || (r - base) % unit !== 0) return -1;
  return (r - base) / unit;
}

/** 位置 q の引用符（直前にバックスラッシュ r 個）の、同じ行内の閉じ。見つからなければ -1。mode 'J': r=0 は S、r≥1 は厳密な深さ。mode d: シェルの偶奇（深さ d で復号）。 */
function findCloser(c: Ctx, q: number, r: number, lineEnd: number, mode: Mode): number {
  const t = c.text; const kind = t.charCodeAt(q);
  if (mode === 'J') {
    if (r === 0) {
      for (let k = q + 1; k < lineEnd; k += 1) {
        c.budget -= 1;
        const ch = t.charCodeAt(k);
        if (ch === BS && kind === DQ) { k += 1; continue; }
        if (ch === kind) return k;
      }
      return -1;
    }
    for (let k = q + 1; k < lineEnd; k += 1) {
      c.budget -= 1;
      if (t.charCodeAt(k) !== kind) continue;
      let run = 0; while (t.charCodeAt(k - 1 - run) === BS) run += 1;
      if (run >= r && (run - r) % (2 * r + 2) === 0) return k;
    }
    return -1;
  }
  for (let k = q + 1; k < lineEnd; k += 1) {
    c.budget -= 1;
    if (t.charCodeAt(k) !== kind) continue;
    if (kind === SQ) return k;
    let run = 0; while (t.charCodeAt(k - 1 - run) === BS) run += 1;
    const m = run === 0 ? (mode !== 0 ? -1 : 0) : decodeQuoteRun(run, kind, mode);
    if (m !== -1 && m % 2 === 0) return k;
  }
  return -1;
}

/**
 * シェルの語の終端（排他的）。mode ごとに、バックスラッシュの個数の解釈が違う（J: 厳密な深さの対 / d: 深さ d の JSON 包みを復号したシェルの偶奇）。
 * 引用符は行をまたいで対にしない。行継続（バックスラッシュ + 実際の改行、または JSON に包まれた `\n`）は、次の行の 1 語へ続ける。
 */
function readWordMode(c: Ctx, from: number, segs: Seg[], mode: Mode): number {
  const t = c.text; const n = c.n;
  let i = from; const segStart = from;
  const lineEnd = c.lines.endOf(i);
  for (;;) {
    if (i >= lineEnd) break;
    // 予算を使い切った後: 第 1 行の語は行末まで（同じ行の伏せすぎ。AO-004 §4.7 の R3 の費用）
    if (c.budget <= 0) { segs.push([segStart, lineEnd]); return lineEnd; }
    c.budget -= 1;
    const ch = t.charCodeAt(i);
    if (isIfs(ch)) break;
    if (ch === BS) {
      const j = runEnd(t, i); const r = j - i;
      const nx = j < n ? t.charCodeAt(j) : -1;
      if (nx === LF || nx === CR) { i = j; break; } // 行継続（バックスラッシュ + 実際の改行）の次の行へは続けない（K11）
      if (nx !== -1 && (nx === 32 || nx === 9 || c.isGap(nx))) { i = j + 1; continue; }
      const w = jsonWs(t, j);
      if (w !== null) {
        c.sawAmbig = true;
        if (mode === 'J' || mode === 0) break;
        const m = decodeWsRun(r, mode);
        if (m === -1 || m === 0) break; // この深さでは復号できない・JSON の空白そのもの: 終端
        // シェルのバックスラッシュ + JSON の `\n`（行継続）は、語の終端（`\n` までを値に含め、次の行へは続けない）。そのほかの JSON 空白は、エスケープされた空白として値に含める
        const lfEnd = jsonLfEnd(t, w, mode); // JSON に包まれた CRLF（`\\r` + `\\n`）は 1 つの改行として扱う
        if (lfEnd !== -1) { segs.push([segStart, lfEnd]); return lfEnd; }
        i = w.end; continue;
      }
      if (nx === DQ || nx === SQ) {
        c.sawAmbig = true;
        if (mode === 'J') {
          const cl = findCloser(c, j, r, lineEnd, 'J');
          i = cl !== -1 ? cl + 1 : j + 1; continue;
        }
        const m = decodeQuoteRun(r, nx, mode);
        if (m === -1 || m % 2 === 1) { i = j + 1; continue; } // 復号できない・シェルでエスケープされた引用符: ただの文字
        const cl = findCloser(c, j, 0, lineEnd, mode);
        i = cl !== -1 ? cl + 1 : j + 1; continue;
      }
      i = j + (nx === -1 ? 0 : 1); continue;
    }
    if (ch === DQ || ch === SQ) {
      const cl = findCloser(c, i, 0, lineEnd, mode);
      i = cl !== -1 ? cl + 1 : i + 1; continue; // 閉じない引用符はただの文字
    }
    i += 1;
  }
  segs.push([segStart, i]);
  return i;
}

/** 値の語。バックスラッシュ + 引用符・JSON エスケープ空白を読んだときは、5 通りの読み（J・深さ 0〜3）の最長を採る。 */
function readWord(c: Ctx, from: number, segs: Seg[]): number {
  c.sawAmbig = false;
  const first: Seg[] = [];
  let best = readWordMode(c, from, first, 'J'); let bestSegs = first;
  if (c.sawAmbig) {
    for (const mode of MODES) {
      const s: Seg[] = [];
      const e = readWordMode(c, from, s, mode);
      if (e > best) { best = e; bestSegs = s; }
    }
  }
  for (const sg of bestSegs) segs.push(sg);
  return best;
}

// ---- 行内だけで閉じる区画（`=` 形の終端 R4 (ii)）。前の行から引き継がない。開きの直前が語の文字の区画は、囲む区画としない（R8） ----
function localEnclosureCloser(text: string, lines: Lines, pos: number, cache: { start: number; closers: Int32Array | null }): number {
  const ls = lines.startOf(pos); const le = lines.endOf(pos);
  if (cache.start !== ls || cache.closers === null) {
    cache.start = ls;
    const closers = new Int32Array(le - ls).fill(-1);
    let openKind = 0, openRun = 0, openAt = -1, internal = false;
    let i = ls;
    while (i < le) {
      const code = text.charCodeAt(i);
      let quoteAt = -1, run = 0;
      if (code === BS) { const bs = runEnd(text, i); const nx = text.charCodeAt(bs); if ((nx === DQ || nx === SQ) && bs < le) { quoteAt = bs; run = bs - i; } else { i = bs; continue; } }
      else if (code === DQ || code === SQ) quoteAt = i; else { i += 1; continue; }
      const q = text.charCodeAt(quoteAt);
      if (openAt === -1) { openKind = q; openRun = run; openAt = quoteAt; internal = run === 0 && i > ls && isWord(text.charCodeAt(i - 1)); }
      else if (q === openKind && run >= openRun && (run - openRun) % (2 * openRun + 2) === 0) {
        if (!internal) for (let k = openAt + 1; k < quoteAt - run; k += 1) closers[k - ls] = quoteAt;
        openAt = -1;
      }
      i = quoteAt + 1;
    }
    cache.closers = closers;
  }
  return cache.closers[pos - ls]!;
}

const HEAD = /(?<=^|[^A-Za-z0-9_-]|\\+(?:[nrt]|[uU]00(?:20|09|0[aAdD])))(--?)([A-Za-z][A-Za-z0-9_.-]*)/g;

function isRedactedOnly(t: string, a: number, b: number): boolean {
  let i = a;
  if (t.charCodeAt(i) !== 91) return false;
  while (i < b) {
    if (!t.startsWith('[REDACTED', i)) return false;
    let k = i + 9;
    if (t.charCodeAt(k) === 58) { while (k < b && t.charCodeAt(k) !== 93) k += 1; }
    if (t.charCodeAt(k) !== 93) return false;
    i = k + 1;
  }
  return i === b;
}

/** 呼び出し元（`redact.ts`）が渡す依存。循環した import を避けるため、引数で受け取る。 */
export interface CliValueDeps {
  /** キー名（`--api_key` など。`-` を含む）が秘密キーか。 */
  isSensitiveKey: (key: string) => boolean;
  /** AO-027 の追加空白（U+0085・U+180E・U+200B〜U+200D・U+2060 など）か。区切りの空白として読み飛ばす文字。 */
  isGapCode: (code: number) => boolean;
}

/**
 * コマンドライン引数の値（`--key value`・`--key=value`・引数の配列 `["--key", "value"]`）の範囲を、同じ物理行の中で集める（AO-004 §4.7 の AO-029）。
 * 返す範囲は `[開始, 終了)`。起点（フラグの頭）の行の行末を越えない。次の行への継続（バックスラッシュ + 改行）と、次の行の argv の要素は読まない（K11・K12）。
 * 呼び出し側が、適用条件（物理改行なし・既存の伏せ字なし。R9）を判定する。
 */
export function collectCliValueRanges(text: string, deps: CliValueDeps): Array<[number, number]> {
  return collect(text, deps, undefined);
}

/** `collectCliValueRanges` と同じ範囲に加えて、**頭ごとに、その頭に到達した時点の残りの予算**を返す（予算を使い切った後の入力を、テストで観測するためのテスト口）。 */
export function collectCliValueRangesObserved(text: string, deps: CliValueDeps): { ranges: Array<[number, number]>; headBudgets: number[] } {
  const headBudgets: number[] = [];
  return { ranges: collect(text, deps, headBudgets), headBudgets };
}

function collect(text: string, deps: CliValueDeps, headBudgets: number[] | undefined): Array<[number, number]> {
  const out: Seg[] = [];
  if (!text.includes('-')) return out;
  const isGap = deps.isGapCode;
  const lines = new Lines(text);
  const c: Ctx = { lines, text, n: text.length, budget: 8 * text.length + 4096, sawAmbig: false, memo: new Map(), isGap };
  const cache = { start: -1, closers: null as Int32Array | null };
  const sensitiveCache = new Map<string, boolean>();
  const sensitive = (name: string): boolean => { let v = sensitiveCache.get(name); if (v === undefined) { v = deps.isSensitiveKey(name); sensitiveCache.set(name, v); } return v; };
  for (const m of text.matchAll(HEAD)) {
    const head = m.index!; const name = m[0];
    if (!sensitive(name)) continue;
    if (headBudgets !== undefined) headBudgets.push(c.budget);
    let p = head + name.length;
    let opener = -1, openerRun = 0;
    {
      const q = head - 1;
      if (q >= 0 && (text.charCodeAt(q) === DQ || text.charCodeAt(q) === SQ)) {
        let b = q - 1; let r = 0; while (b >= 0 && text.charCodeAt(b) === BS) { r += 1; b -= 1; }
        const before = b >= 0 ? text.charCodeAt(b) : -1;
        if (before === -1 || (!isWord(before) && before !== DQ && before !== SQ)) { opener = q; openerRun = r; }
      }
    }
    const lineEnd = lines.endOf(head);
    // argv の要素対（R5）。フラグと要素が同じ物理行なら、後ろの有無を問わず適用。要素が次の行なら、閉じ引用符の後ろの同じ行に閉じ記号（`,` `;` `]` `}` `)` と空白）しかない場合だけ。要素は、閉じ引用符まで
    if (opener !== -1 && p < text.length && text.charCodeAt(runEnd(text, p)) === text.charCodeAt(opener) && runEnd(text, p) - p === openerRun) {
      let k = runEnd(text, p) + 1;
      while (k < text.length && isGap(text.charCodeAt(k))) k += 1;
      if (text.charCodeAt(k) === 44) {
        k += 1;
        while (k < text.length && isGap(text.charCodeAt(k))) k += 1;
        const ch = text.charCodeAt(k); let nextLine = false;
        if ((ch === LF || ch === CR) && k < lineEnd + 3) { nextLine = true; while (k < text.length && isIfs(text.charCodeAt(k))) k += 1; }
        let q = k; let r = 0; if (text.charCodeAt(q) === BS) { const j = runEnd(text, q); r = j - q; q = j; }
        const qc = text.charCodeAt(q);
        if (qc === DQ || qc === SQ) {
          const le = lines.endOf(q);
          // 要素は、閉じ引用符まで（通常時・予算を使い切った後とも同じ）。開始位置ごとに 1 回だけ探して覚える
          const mk = -(q + 1); let cl = c.memo.get(mk);
          if (cl === undefined) { cl = findCloser(c, q, r, le, 'J'); c.memo.set(mk, cl); }
          if (cl !== -1) {
            // 適用は、閉じ引用符の後ろの同じ行に、閉じ記号（`,` `;` `]` `}` `)` と空白）しかない場合だけ
            let e = cl + 1; while (e < le) { const cc = text.charCodeAt(e); if (cc === 44 || cc === 59 || cc === 93 || cc === 125 || cc === 41 || cc === 32 || cc === 9 || isGap(cc) || (cc === DQ && r >= 1 && text.charCodeAt(e - 1) !== BS)) e += 1; else break; }
            if (!nextLine) { const inner1 = cl - r; const inner0 = q + 1; if (inner1 > inner0 && !isRedactedOnly(text, inner0, inner1)) out.push([inner0, inner1]); }
          }
        }
      }
      continue;
    }
    // 区切り
    let vs = -1;
    if (text.charCodeAt(p) === 61) {
      p += 1;
      while (p < lineEnd && isGap(text.charCodeAt(p))) p += 1;
      vs = p;
    } else {
      const g0 = p;
      for (;;) {
        if (p < lineEnd && isGap(text.charCodeAt(p))) { p += 1; continue; }
        const e = p < lineEnd ? escSpace(text, p) : -1;
        if (e !== -1) { p = e; continue; }
        break;
      }
      if (p === g0) continue;
      vs = p;
    }
    if (vs >= text.length || isIfs(text.charCodeAt(vs))) continue;
    const segs: Seg[] = [];
    let end: number;
    end = readWord(c, vs, segs);
    const isEq = text.charCodeAt(head + name.length) === 61 || (text.slice(head + name.length, vs).includes('='));
    let enclosedCloser = -1;
    if (isEq && opener === -1) { const e = localEnclosureCloser(text, lines, vs, cache); if (e !== -1) enclosedCloser = e; }
    if (enclosedCloser !== -1) { end = Math.min(end, enclosedCloser); segs.length = 0; segs.push([vs, end]); }
    let segsFinal = segs;
    if (opener !== -1 && isEq) {
      const le = lines.endOf(opener);
      const cl = c.budget <= 0 ? -1 : findCloser(c, opener, openerRun, le, 'J');
      if (cl !== -1 && cl >= vs) {
        const segs2: Seg[] = [];
        const e2 = readWord(c, cl + 1, segs2);
        let punct = true; for (let k = cl + 1; k < e2; k += 1) { const ch = text.charCodeAt(k); if (!(ch === 44 || ch === 59 || ch === 41 || ch === 93 || ch === 125)) { punct = false; break; } }
        const valueEndE1 = punct ? cl - openerRun : e2;
        end = valueEndE1;
        segsFinal = [];
        if (valueEndE1 === e2) { segsFinal.push([vs, segs2[0]![1]], ...segs2.slice(1)); } else segsFinal.push([vs, valueEndE1]);
      }
    }
    for (const [a, b] of segsFinal) if (b > a && !isRedactedOnly(text, a, b)) out.push([a, b]);
  }
  return out;
}

