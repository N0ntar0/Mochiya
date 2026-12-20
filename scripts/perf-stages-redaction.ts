/**
 * `redactText` と返却境界（`redactReturnedText`）の段階ごとの所要時間の内訳（AO-028 の受入条件「段階ごとの所要時間の内訳を測る」）。
 *
 * 内部の関数を計測のために書き換えず、公開している関数を段階ごとに単独で実行して、差から各段階を求める（中央値。`--runs` 回）:
 * - **base の 1 回目**（範囲の収集 + 置換。base 側）: `legacyRedactTracked(入力)` の時間から、固定点の確認の時間を引いたもの
 * - **base の固定点の確認**（2 回目の走査）: `legacyRedactTracked(base の出力)`（何も変えない 1 回分の走査）
 * - **AO-027 の収集（1 回目）**: `countAoRangesOutsideOriginLine(入力)`（AO-027 側の範囲の収集 + 行末での切り詰め）
 * - **AO-027 の収集（2 回目）**: `countAoRangesOutsideOriginLine(1 回目の出力)`（固定点の確認。1 回目の出力で再び走査する）
 * - **統合・置換**（二重に作られる範囲の統合、伏せ字の吸収、置換）: `redactTextPass(入力)` の時間から、base の全体（上の 2 つ）と AO-027 の収集（1 回目）を引いたもの
 * - **固定点の確認（2 回目以降の反復）**: `redactText(入力)` の時間から `redactTextPass(入力)` を引いたもの（base の出力と同じ文字列なら base は走らない）
 * - **接尾辞の検査**（返却境界）: 入力の語（空白で区切る。重複を除く）のうち 16 文字以上または記号を含むものに `legacyHasEmbeddedSecret ∪ hasEmbeddedSecretBeyondBase`（base の判定 + AO-027 の判定）を 1 回ずつ実行した時間（接尾辞を省く判定の有無だけを切り替えた、同じ構成の 2 つを併記する）
 * 測る回数は `--runs`（既定 5。中央値）。**例外: 異なるファイル名 4.5 MB の返却境界（base の元の処理・全体・語の判定）は、1 回が約 10 秒かかるので 1 回の測定**（同じ入力の `redactText` の段階は `--runs` 回）。
 * 段階ごとの時間は互いに引き算で求めるので、小さい値は誤差を含む（合計は全体の時間とほぼ一致する）。
 *
 * 使い方: `node scripts/perf-stages-redaction.ts [--runs 5] [--only <名前に含まれる文字列>]`
 * 入力はすべて合成値で、実 LLM・認証・ネットワークは使わない。
 */
import { hasEmbeddedSecretBeyondBase, hasEmbeddedSecretBeyondBaseUnpruned, redactReturnedText } from '../src/core/orchestrator/dag-runner.ts';
import { legacyRedactTracked } from '../src/core/redaction/legacy-redact.ts';
import { hasEmbeddedSecret as legacyHasEmbeddedSecret, hasEmbeddedSecretUnpruned as legacyHasEmbeddedSecretUnpruned } from '../src/core/redaction/legacy-returned.ts';
import { countAoRangesOutsideOriginLine, redactText, redactTextPass } from '../src/core/redaction/redact.ts';
import { redactText as baseRedactText } from './perf-base/base-redact.ts';
import { redactReturnedText as baseRedactReturnedText } from './perf-base/base-returned.ts';

function argValue(name: string, fallback: string): string {
  const at = process.argv.indexOf(name);
  return at !== -1 && process.argv[at + 1] !== undefined ? (process.argv[at + 1] as string) : fallback;
}

const runs = Number(argValue('--runs', '5'));
if (!Number.isInteger(runs) || runs < 1) {
  console.error(`--runs は 1 以上の整数で指定する: ${argValue('--runs', '5')}`);
  process.exit(2);
}
const only = process.argv.includes('--only') ? argValue('--only', '') : undefined;

const pad = (n: number): string => String(n).padStart(6, '0');
const INPUTS: ReadonlyArray<readonly [name: string, text: string]> = [
  ['assign token=NNNNNN (4.5 MB)', Array.from({ length: 345_000 }, (_, i) => `token=${pad(i)}`).join('\n') + '\n'],
  ['assign token=a (4.5 MB)', 'token=a\n'.repeat(562_500)],
  ['assign token: NNNNNN (4.5 MB)', Array.from({ length: 320_000 }, (_, i) => `token: ${pad(i)}`).join('\n') + '\n'],
  ['Basic x (3 MB)', 'Basic x\n'.repeat(375_000)],
  ['Token b (3 MB)', 'Token b\n'.repeat(375_000)],
  ['distinct paths (4.5 MB)', Array.from({ length: 195_000 }, (_, i) => `src/core/file${pad(i)}.ts`).join('\n')],
];

const median = (values: number[]): number => values.sort((a, b) => a - b)[Math.floor(values.length / 2)]!;
const time = (fn: () => unknown): number => {
  const started = performance.now();
  fn();
  return performance.now() - started;
};
const measure = (fn: () => unknown): number => median(Array.from({ length: runs }, () => time(fn)));
const fmt = (ms: number): string => `${Math.max(0, ms).toFixed(0)}`.padStart(6);

let measured = 0;
for (const [name, text] of INPUTS) {
  if (only !== undefined && !name.includes(only)) continue;
  measured += 1;
  const once = (fn: () => unknown, count = runs): number => median(Array.from({ length: count }, () => time(fn)));
  const slow = name.startsWith('distinct paths') ? 1 : runs;
  console.log(`\n## ${name}`);
  // redactText の段階
  const baseOutput = legacyRedactTracked(text).output;
  const firstPass = redactTextPass(text);
  const baseTotal = measure(() => legacyRedactTracked(text));
  const baseVerify = measure(() => legacyRedactTracked(baseOutput));
  const aoFirst = measure(() => countAoRangesOutsideOriginLine(text));
  const aoSecond = measure(() => countAoRangesOutsideOriginLine(firstPass));
  const pass = measure(() => redactTextPass(text));
  const full = measure(() => redactText(text));
  const mainMs = measure(() => baseRedactText(text));
  console.log('redactText (base の元の処理 / 現行の全体):', fmt(mainMs), '/', fmt(full), 'ms');
  console.log('  base の 1 回目（範囲の収集 + 置換）          ', fmt(baseTotal - baseVerify));
  console.log('  base の固定点の確認（2 回目の走査）           ', fmt(baseVerify));
  console.log('  AO-027 の収集（1 回目。行末での切り詰めを含む）', fmt(aoFirst));
  console.log('  統合・置換（二重に作られる範囲の統合ほか）     ', fmt(pass - baseTotal - aoFirst));
  console.log('  固定点の確認（2 回目以降の反復。AO-027 の走査） ', fmt(full - pass), `（AO-027 の収集 2 回目の単独: ${aoSecond.toFixed(0)} ms）`);
  // 返却境界の段階（語の判定）
  const returnedMain = once(() => baseRedactReturnedText(text), slow);
  const returned = once(() => redactReturnedText(text), slow);
  const words = [...new Set(text.split(/\s+/))].filter((word) => word.length > 15 || /[^A-Za-z0-9]/.test(word));
  // 接尾辞の検査の効果を分けて測る: 両方とも、同じ判定の構成（base の判定 ∪ AO-027 だけの判定）で、接尾辞を省く判定（`pruneInert`）の有無だけを切り替える
  const verdictMs = (pruneInert: boolean): number =>
    once(() => {
      for (const word of words) (pruneInert ? legacyHasEmbeddedSecret(word) || hasEmbeddedSecretBeyondBase(word) : legacyHasEmbeddedSecretUnpruned(word) || hasEmbeddedSecretBeyondBaseUnpruned(word));
    }, slow);
  const suffixMs = verdictMs(true);
  const suffixAllMs = verdictMs(false);
  console.log('redactReturnedText (base の元の処理 / 現行の全体):', fmt(returnedMain), '/', fmt(returned), 'ms');
  console.log(`  語の判定（接尾辞の検査を含む。${words.length} 語）  現行 ${fmt(suffixMs)} ms / 接尾辞をすべて検査する場合 ${fmt(suffixAllMs)} ms`);
}
// 測定の対象が 0 件（`--only` が、どの入力の名前にも当たらない）なら、成功にしない
if (measured === 0) {
  console.error(`--only ${JSON.stringify(only)} に当たる入力がない`);
  process.exitCode = 1;
}
