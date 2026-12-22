/**
 * AO-029（Issue #64）の自己検査のファザー（AO-004 §4.7 の R9・§7 の (7)）。構造化した合成入力（外側の文脈・フラグの形・次の行・改行の種類・単一行化・予算を使い切る前置き）を無作為に作り、
 * `redactText` と返却境界（`redactReturnedText`）の**公開関数の最終出力**を、4 つの比較で検査する。
 * (i) 基準 `0478823`（base main。`legacy-redact.ts` は、その写し）に対する秘密値の後退: base が伏せる同じ行の秘密値（`SLQZK`）が、出力に残らない（`slReg`）。
 * (ii) 物理改行または既存の完全な伏せ字を含む入力は、出力が `B`（AO-029 なしの現行。`withoutCliValueGrammar`）と**完全に一致**する（伏せ字を除かない。入力ごと。`fails`）。
 * (iii) 冪等性 `f(f(x)) == f(x)`（`idemFails`）と、公開の 1 回分の関数の固定点 `pass(f(x)) == f(x)`（`passFixedFails`）。
 * (iv) 現行 B が伏せるカナリアが、同じ経路の出力に残らない（`baselineLeak`、許容なし）。
 * 入力はすべて合成値で、実 LLM・認証・ネットワークは使わない。
 *
 * 比較元は、経路ごとに基準 `0478823` の写し: `redactText` は `legacyRedactText`（`legacy-redact.ts`）、返却境界は `legacyRedactReturnedTracked`（`legacy-returned.ts`。base の返却境界の処理）。
 * 写しの同値性は `redaction-legacy-tracked.test.ts`・`redaction-perf-base.test.ts` が検査している。
 *
 * 使い方: `node scripts/fuzz-redaction-ao029.ts [--count 20000] [--seed 1]`（環境変数 `WRAP`: JSON 文字列化の割合。既定 0.25。`SAMPLES=1`: 失敗の入力を表示）
 * 終了コードは、失敗・冪等性の破れ・後退が 1 件でもあれば 1。
 */
import { redactText as legacyRedactText } from '../src/core/redaction/legacy-redact.ts';
import { legacyRedactReturnedTracked } from '../src/core/redaction/legacy-returned.ts';
import { addedRowPairs, improvementFailures, improvementPairs, revertAddedRows } from './lib/cli-improvements.ts';
import { alignStatus, leaksMoreThanBaseline, remainingOf } from './lib/occurrences.ts';
import { positiveIntArg, requireWellFormedOptions } from './lib/cli-args.ts';
import { redactText, redactTextPass, withoutCliValueGrammar } from '../src/core/redaction/redact.ts';
import { redactReturnedText, redactReturnedTextPass } from '../src/core/orchestrator/dag-runner.ts';
function rng(seed: number) { let a = seed >>> 0; return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
requireWellFormedOptions(['--seed', '--count']);
// `--self-check`（独立再レビュー R17・R18）: (1) 絶対判定（カナリア `ABSQZK` が出力に残らない）の検査が、入力をそのまま返す模擬の実装で漏れを検出し、実装そのものでは検出しない。
// (2) 改善の維持: 固定した入力の集合（`lib/cli-improvements.ts`）で、実装は改善を保ち、B を返す関数と入力をそのまま返す関数は必ず失敗する。アサーションの数は、実行した数を数える
if (process.argv.includes('--self-check')) {
  let asserted = 0;
  const check = (condition: boolean, message: string): void => {
    asserted += 1;
    if (!condition) { console.error(`自己検査の失敗: ${message}`); process.exit(1); }
  };
  const identity = (text: string): string => text;
  for (const input of ['run --password ABSQZK KEEP', '["--api_key", "ABSQZK"]', 'run --token="one ABSQZK two" KEEP', `{"cmd":"run --password one${'\\'}\\ ABSQZK"}`]) {
    check(identity(input).includes('ABSQZK'), `模擬の実装で漏れを検出できない: ${input}`);
    for (const fn of [redactText, redactReturnedText]) check(!fn(input).includes('ABSQZK'), `実装が漏らす: ${input}`);
  }
  // 断片の出現ごとの比較（R20 の M2）: 旧方式（`includes`）が見逃す例を、検出する
  const dup = '--api_key CANARY CANARY KEEPNEXT';
  const dupBaseline = '--api_key [REDACTED] CANARY KEEPNEXT';
  check(regressesVsBaseline(dup, dup, dupBaseline, 'CANARY'), '入力のまま返す出力（B が前半を伏せる）が、後退として検出されない');
  check(regressesVsBaseline(dup, '--api_key CANARY [REDACTED] KEEPNEXT', dupBaseline, 'CANARY'), '残る位置が入れ替わる出力が、後退として検出されない');
  check(!regressesVsBaseline(dup, dupBaseline, dupBaseline, 'CANARY'), 'B と同じ出力は、後退ではない');
  const pairs = improvementPairs();
  check(pairs > 0, '改善を固定した入力の集合が空');
  check(improvementFailures(redactText, redactReturnedText).length === 0, '実装が、固定した改善を保たない');
  check(improvementFailures((t) => withoutCliValueGrammar(() => redactText(t)), (t) => withoutCliValueGrammar(() => redactReturnedText(t))).length === pairs, 'B を返す関数が、固定した改善のすべてで失敗しない');
  check(improvementFailures(identity, identity).length === pairs, '入力をそのまま返す関数が、固定した改善のすべてで失敗しない');
  const reverted = revertAddedRows({ unit: redactText, boundary: redactReturnedText }, { unit: (t) => withoutCliValueGrammar(() => redactText(t)), boundary: (t) => withoutCliValueGrammar(() => redactReturnedText(t)) });
  check(improvementFailures(reverted.unit, reverted.boundary).length === addedRowPairs() && addedRowPairs() === 8, '追加した 4 行だけを B に戻した模擬関数が、その 4 行で失敗しない');
  console.log(`self-check PASS (${asserted} assertions, 改善 ${pairs} 組)`);
  process.exit(0);
}
const seed = positiveIntArg('--seed', 1), count = positiveIntArg('--count', 20000); const r = rng(seed);
const pick = <T,>(a: readonly T[]): T => a[Math.floor(r() * a.length)]!;
const B = '\\';
/**
 * 出力 `out` が、B の出力 `baseOut` より多く（または別の位置の）断片を残すか。**断片の出現ごと**に判定する（`includes` ではない。独立再レビュー R20 の M2）。保守的（位置合わせが曖昧なら、後退に倒す）。
 */
function regressesVsBaseline(input: string, out: string, baseOut: string, fragment: string): boolean {
  if (out === baseOut) return false;
  return leaksMoreThanBaseline(remainingOf(input, out, alignStatus(input, out), fragment), remainingOf(input, baseOut, alignStatus(input, baseOut), fragment));
}
const REGEX_SPACE = [' ', '\t', '\v', '\f', ' ', '　', ' ', '﻿', ' ', ' ', ' ', ' '];
const GAP_DIFF = ['\u0085', '᠎', '​', '‌', '‍', '⁠'];
const SYMS = ['-', '_', '.', ':', '/', '"', "'", B, ']', ',', ')', '=', '`'];
const JSONWS = [B + 't', B + 'n', B + 'r', B + 'u0020', B + B + 't'];
const LET = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
function token(len: number): string { let s = ''; while (s.length < len) { const q = r(); s += q < 0.72 ? LET[Math.floor(r() * LET.length)]! : q < 0.84 ? pick(SYMS) : q < 0.9 ? pick(GAP_DIFF) : q < 0.95 ? pick(JSONWS) : pick(REGEX_SPACE).trim() || 'z'; } return s; }
const FOLLOW = ['KEEP', '--verbose', '"KEEP"]', 'x"', ')', '],', '--no-color', 'a=b', 'http://h/p', 'KEEP,', '"]', '--pwdx', '{"k":"v"}', 'z)', '`q`', '[REDACTED]', '[REDACTED:API_KEY]'];
const OUTER = ['', '', 'Bearer "', 'Basic "', 'token="', '{"api_key": "', '{"k":"', "Bearer '", 'x=("'];
const CLOSERS = ['', '', '"],)', '",', '"]', ')', '],', "'", '`', '"}', ';', '"],);'];
const DASHES = '-'.repeat(5);
const PEM = `${DASHES}BEGIN PRIVATE KEY${DASHES}\n${DASHES}END PRIVATE KEY${DASHES}`; // 衛生検査（秘密鍵の形式）に当たらないよう、ハイフンを組み立てる
const FORMS: Array<(t: string) => string> = [
  (t) => `run --password one${B}\n${t}`, (t) => `run --password=one${B}\n${t}`, (t) => `run password=one${B}\n${t}`, (t) => `run --password ${B}\n${t}`, (t) => `run --password=${B}\n${t}`,
  (t) => `{"c":"run --password one${B}\n${t}`, (t) => `cmd "--password=x" "other${B}\n${t}`, (t) => `--api_key one${B}\n${t}`, (t) => `--api_key ${B}\n${t}`, (t) => `API_KEY=one${B}\n${t}`, (t) => `export API_KEY=${B}\n${t}`,
  (t) => `--api_key "Bearer 'x"\ny',${t}`, (t) => `--api_key "Basic 'x"\ny',${t}`, (t) => `--api_key "Token 'x"\ny',${t}`, (t) => `--password abc${B} def\n${t}`, (t) => `--password=abc${B} def\n${t}`, (t) => `password=abc${B} def\n${t}`, (t) => `--api_key abc${B} def\n${t}`, (t) => `--password abc${B} def\r\n${t}`,
  (t) => `it's Bearer abc'one ${t}'`, (t) => `it's password=abc'one ${t}'`, (t) => `it's --password=abc'one ${t}'`, (t) => `it's "password": abc'one ${t}'`,
  (t) => `--api_key "abc${B}\n${t}`, (t) => `--api_key "abc${B}\nBearer abc"one ${t}"`, (t) => `--api_key "Bearer 'x"\ny',${t}" SECOND`, (t) => `--api_key CANARY\n${t}`,
  (t) => `--api_key ${PEM},${t}`, (t) => `${PEM} it's Bearer abc'one ${t}'`, (t) => `${PEM}\n${t}`, (t) => `--api_key "abc${B}\nBearer abc"one KEEP" --api_key ${t}`, (t) => `foo'${B}\nBearer abc'one KEEP' --api_key ${t}`, (t) => `--password abc${B} ${t}\n    name=KEEP`,
  (t) => `--api_key one\nBearer abc'x ${t}`, (t) => `--api_key one ${B}\n${t} --token=SLWYB`,
];
/** JSON 文字列化を `depth` 回重ねる（外側の引用符は除く）。 */
const wrapJson = (s: string, depth = 1): string => { let x = s; for (let k = 0; k < depth; k += 1) x = JSON.stringify(x).slice(1, -1); return x; };
const PREFIX = '--password=""'.repeat(4000) + ' '; // 単一行の前置き（物理改行を含めない。含めると R9 で必ず無効になり、AO-029 の範囲を検査できない）
const SL = ['--api_key SLQZK', '--api_key=SLQZK', 'API_KEY=SLQZK', '--api_key "SLQZK y"', "--api_key 'SLQZK y'", '--api_key SLQZK"x y"z', 'run --password SLQZK', '--token=SLQZK,"a b"'];
const splitL = (t: string): string[] => t.split(/\r\n|\n|\r/);
const FLAG = /(?<![-\w])--[A-Za-z]|API_KEY=|password=|token=|"password"/i;
let baselineLeak = 0; let aOnly = 0; let passFixedFails = 0; let fails = 0, idemFails = 0, slReg = 0, aSame = 0, aDiff = 0; const samples: string[] = []; const cats = new Map<string, number>();
for (let i = 0; i < count; i += 1) {
  const ctx = pick(OUTER); const cl = pick(CLOSERS);
  const t0 = r() < 0.5 ? 'CANARY' + token(Math.floor(r() * 6)) : token(1 + Math.floor(r() * 200));
  const nf = Math.floor(r() * 3); const rest = Array.from({ length: nf }, () => pick(FOLLOW)).join(' ');
  const sp = pick(REGEX_SPACE.concat([' ', ' ']));
  const INDENT = ['    ', '\t', ' ', '  ', '        ', '  ']; const ind = r() < 0.5 ? pick(INDENT) + (r() < 0.4 ? 'name=' : '') : '';
  const fi = Math.floor(r() * FORMS.length);
  const probeLine = splitL(FORMS[fi]!('PROBEX')).find((l) => l.includes('PROBEX')) ?? ''; const tOnFlagLine = FLAG.test(probeLine) || /Bearer|Basic|Token/.test(probeLine.replace('PROBEX', ''));
  const line2 = ind + (rest === '' ? t0 + cl : t0 + cl + sp + rest);
  let body = ctx + FORMS[fi]!(line2) + '\nKEEPNEXT'; let wrapped = false;
  if (r() < Number(process.env.WRAP ?? 0.25)) { body = wrapJson(body, 1 + Math.floor(r() * 3)); wrapped = true; } // 包みの深さは 1〜3（フラグの形ごとに、深さ 0〜3 を生成する）
  const slForm = !wrapped && r() < 0.3; const slText = slForm ? ctx + pick(SL) + (r() < 0.5 ? ' ' + pick(FOLLOW) : '') : '';
  if (slForm) body = slText + '\n' + body;
  if (r() < 0.35) body = body.replace(/\r\n|\n|\r/g, ' ');
  let text = (r() < 0.15 ? PREFIX : '') + body;
  const eol = r() < 0.7 ? '\n' : pick(['\r\n', '\r']);
  if (eol !== '\n') text = text.replace(/\n/g, eol);
  const nl = /[\n\r]/.test(text);
  const inLines = splitL(text);
  const flagLines = new Set<number>(); inLines.forEach((l, k) => { if (FLAG.test(l) || /Bearer|Basic|Token/.test(l)) flagLines.add(k); });
  const paths = [
    ['unit', redactText, redactTextPass, (t: string) => withoutCliValueGrammar(() => redactText(t))],
    ['boundary', redactReturnedText, redactReturnedTextPass, (t: string) => withoutCliValueGrammar(() => redactReturnedText(t))],
  ] as const;
  for (const [label, fn, pass, ref] of paths) {
    const a = fn(text), h = ref(text);
    // (ii) 複数行または既存の伏せ字を含む入力は、出力が B（AO-029 なしの現行）と完全に一致する（公開関数の最終出力。伏せ字を除かない）
    const hasMarker = /\[REDACTED(?::[A-Z_]+)?\]|<HOME>/.test(text);
    const mustBeB = nl || hasMarker;
    const ok = !mustBeB || a === h;
    if (nl) { if (a === h) aSame += 1; else aDiff += 1; }
    if (!ok) { fails += 1; const key = `${label} form${fi} ctx=${JSON.stringify(ctx)} eol=${JSON.stringify(eol)}`; cats.set(key, (cats.get(key) ?? 0) + 1); if (samples.length < 10) samples.push(`${label} ${JSON.stringify(text).slice(0, 230)} => ${JSON.stringify(a).slice(0, 170)} | B ${JSON.stringify(h).slice(0, 170)}`); }
    if (!mustBeB && a !== h) aOnly += 1;
    const fragments = t0.startsWith('CANARY') ? ['CANARY', 'SLQZK'] : ['SLQZK'];
    if (fragments.some((fragment) => text.includes(fragment) && regressesVsBaseline(text, a, h, fragment))) {
      baselineLeak += 1;
      if (samples.length < 14) samples.push(`BASELINELEAK ${label} ${JSON.stringify(text).slice(0, 200)}`);
    }
    // (iii) 冪等性と、公開の 1 回分の関数の固定点
    if (fn(a) !== a) { idemFails += 1; if (samples.length < 14) samples.push(`IDEM ${label} ${JSON.stringify(text).slice(0, 200)} => ${JSON.stringify(a).slice(0, 120)}`); }
    if (pass(a) !== a) { passFixedFails += 1; if (samples.length < 14) samples.push(`PASSFIX ${label} ${JSON.stringify(text).slice(0, 200)} => ${JSON.stringify(a).slice(0, 120)}`); }
    // (i) 基準 0478823（base main）に対する秘密値の後退: 基準が伏せる `SLQZK` を、残さない
    if (slForm || text.includes('SLQZK')) { const bm = label === 'unit' ? legacyRedactText(text) : legacyRedactReturnedTracked(text).output; if (text.includes('SLQZK') && regressesVsBaseline(text, a, bm, 'SLQZK')) { slReg += 1; if (samples.length < 14) samples.push(`SLREG ${label} ${JSON.stringify(text).slice(0, 160)}`); } }
  }
}
// ---- 絶対判定（R14 の M4）: 同じ物理行のコマンドライン（空白形・`=` 形・引用・エスケープ空白・引数の配列）と、JSON の文字列に包んだ深さ 0〜3。
// 値の位置のカナリア `ABSQZK` は、適用条件（物理改行なし・既存の伏せ字なし）を満たす入力の出力に、必ず残らない（両経路）。前置き `PREFIX`（予算を使い切る単一行）の有無も生成する。
// 区切り・頭の直前・argv の `,` の前後には、AO-027 の空白も使う（包むと JSON エスケープになる。AO-030）。実際の空白とエスケープ空白が混ざる区切り（K17）は生成しない
const ABS_NAMES = ['--password', '--api_key', '--token', '-client-secret', '--secret'];
const ABS_VALUES = ['ABSQZK', 'one ABSQZK two', 'ABSQZKx', 'xABSQZK'];
const ABS_SPACES = [' ', '\t', '\v', '\f', '\u0085', '\u00a0', '\u2003', '\u3000', '\ufeff'];
/** ASCII 以外を `\uXXXX` で書く JSON 文字列化（`ensure_ascii` の出力）を `depth` 回重ねる。 */
const wrapAsciiJson = (s: string, depth: number): string => { let x = s; for (let k = 0; k < depth; k += 1) x = wrapJson(x).replace(/[^\x00-\x7f]/g, (ch) => `${B}u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`); return x; };
const ABS_FORMS: Array<(n: string, v: string, q: string) => string> = [
  (n, v) => `run ${n} ${v.replace(/ /g, B + ' ')} KEEP`, (n, v, q) => `run ${n} ${q}${v}${q} KEEP`, (n, v) => `run ${n}=${v.replace(/ /g, B + ' ')} KEEP`, (n, v, q) => `run ${n}=${q}${v}${q} KEEP`,
  (n, v, q) => `[${q}${n}${q}, ${q}${v}${q}]`, (n, v, q) => `[${q}run${q}, ${q}${n}${q}, ${q}${v}${q}, ${q}KEEPARG${q}]`, (n, v, q) => `{"args": [${q}${n}${q},${q}${v}${q}]}`,
  (n, v, q) => `cmd ${n} one${q}two ${v}${q}three KEEP`, (n, v) => `${n}${pick(['\t', ' ', '  '])}${v.replace(/ /g, B + ' ')} KEEP`,
  (n, v) => `run ${n}${pick(ABS_SPACES)}${v.replace(/ /g, B + ' ')} KEEP`, (n, v, q) => `run${pick(ABS_SPACES)}${n}${pick(ABS_SPACES)}${q}${v}${q} KEEP`,
  (n, v, q) => `cmd${pick(ABS_SPACES)}${q}${n}=abc ${v}${q} KEEP`, (n, v, q) => `[${q}${n}${q}${pick(['', ...ABS_SPACES])},${pick(ABS_SPACES)}${q}${v}${q}]`,
];
let absChecked = 0, absLeak = 0; const absSamples: string[] = [];
for (let i = 0; i < Math.floor(count / 2); i += 1) {
  const q = pick(['"', "'"]); const depth = pick([0, 0, 1, 2, 3]);
  const shell = pick(ABS_FORMS)(pick(ABS_NAMES), pick(ABS_VALUES), q);
  const core = depth === 0 ? shell : `{"cmd":"${(r() < 0.5 ? wrapJson : wrapAsciiJson)(shell, depth)}"}`;
  const text = (r() < 0.1 ? PREFIX : '') + core + pick(['', '', ' tail']);
  absChecked += 1;
  for (const [label, fn] of [['unit', redactText], ['boundary', redactReturnedText]] as const) {
    const out = fn(text);
    if (out.includes('ABSQZK')) { absLeak += 1; if (absSamples.length < 8) absSamples.push(`${label} ${JSON.stringify(text).slice(0, 200)} => ${JSON.stringify(out).slice(0, 160)}`); }
  }
}
console.log(JSON.stringify({ seed, count, fails, idemFails, passFixedFails, slReg, baselineLeak, absChecked, absLeak, aSame, aDiff, aOnly }));
const agg = new Map<string, number>(); for (const [k, v] of cats) { const kk = k.replace(/ form\d+/, ''); agg.set(kk, (agg.get(kk) ?? 0) + v); }
for (const [k, v] of [...agg].sort((x, y) => y[1] - x[1]).slice(0, 10)) console.log(v, k);
if (process.env.SAMPLES) for (const x of samples) console.log(x);
if (absSamples.length > 0) for (const x of absSamples) console.log(`ABSLEAK ${x}`);

process.exitCode = fails + idemFails + passFixedFails + slReg + baselineLeak + absLeak > 0 ? 1 : 0;
