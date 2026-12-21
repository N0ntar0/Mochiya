/**
 * `redactText` と返却境界（`redactReturnedText`）の、base main（`0478823`。`scripts/perf-base/` の写し）に対する実行時間の比（AO-027 独立レビュー R7 の M4・R8 の M1。AO-028 で基準を締めた）。
 * 同じプロセスで、base と現行を**交互に**実行し、中央値の比を求める（比の判定に、絶対時間の上限は置かない。実行環境の揺れで判定が変わるため）。
 * 種別ごとの判定:
 * - `normal`（ファイル名・文章・JWT・`key=value`）: 2.5 倍以内。
 * - `assign`（秘密キーの代入が密に並ぶ入力。AO-028 の R8-1）: 2.5 倍以内（目標は 2.0 倍以内）。
 * - `dense`（秘密値が密に並ぶ混在の入力。AO-029 のコマンドライン引数が 1 行に密に並ぶ入力を含む）: 2.5 倍以内。
 * - `paths`（返却境界で、異なる語が大量に並ぶ入力。AO-028 の R8-2。base も遅いので、返却境界の比の上限は 1.0 倍）: 返却境界は base 以下で、4.5 MB が 5000 ms 未満。`redactText` は 2.5 倍以内。
 * - `new`（**base が検出しない形式だけが密に並ぶ入力**: JSON 空白入りの JWT・短い Basic / Bearer / Token の値）: 比較の分母が「何もしない処理」になり、検出単位が短く密なほど比が際限なく悪化するため、比ではなく**絶対条件**で判定する
 *   （AO-027 独立レビュー R11 の再裁定。AO-028 で 3 MB あたりの上限を 1000 ms から 600 ms に締めた）: 2 乗の傾向がない（1.5 MB → 3 MB が 3.0 倍未満）、3 MB あたり 600 ms 未満。base との比は参考として表示する。
 * 比較元は、**`0478823` の元の処理**（`scripts/perf-base/` に、改変せずに写したもの。範囲の記録も最適化も入っていない。独立レビュー R13 の M1）。
 * 超えたら終了コード 1。
 *
 * 測る回数は `--runs`（既定 9。中央値。正の整数）。**例外: `paths`（異なるファイル名 4.5 MB）は、base の返却境界が 1 回約 10 秒かかるので 3 回**（入力ごとの回数。`INPUTS` の 4 つ目の要素）。
 *
 * 使い方: `node scripts/perf-ratio-redaction.ts [--runs 9] [--normal 2.5] [--dense 2.5] [--assign 2.5] [--only <名前に含まれる文字列>]`
 * 入力はすべて合成値で、実 LLM・認証・ネットワークは使わない。
 */
import { redactReturnedText } from '../src/core/orchestrator/dag-runner.ts';
import { redactReturnedText as baseRedactReturnedText } from './perf-base/base-returned.ts';
import { redactText as baseRedactText } from './perf-base/base-redact.ts';
import { redactText } from '../src/core/redaction/redact.ts';
import { positiveIntArg, positiveNumberArg, rawArg } from './lib/cli-args.ts';

const only = rawArg('--only');
const runs = positiveIntArg('--runs', 9);
const normalLimit = positiveNumberArg('--normal', 2.5);
const denseLimit = positiveNumberArg('--dense', 2.5);
const assignLimit = positiveNumberArg('--assign', 2.5);
const pathsMs = 5000;
const newDetectionMsPer3MB = 600;
const newDetectionGrowthLimit = 3.0;
const files = Array.from({ length: 20_000 }, (_, i) => `src/module${i}.ts`).join('\n') + '\n';

/** `[名前, 入力, 種別, 測る回数（省略時は --runs）]`。種別: `normal`（正常）・`assign`（秘密キーの代入が密）・`dense`（秘密値が密な混在）・`paths`（異なる語が密）・`new`（base が検出しない形式が密）。 */
type Kind = 'normal' | 'assign' | 'dense' | 'paths' | 'new';
const INPUTS: ReadonlyArray<readonly [string, string, Kind] | readonly [string, string, Kind, number]> = [
  ['files (distinct names, 1k lines)', files.split('\n').slice(0, 1000).join('\n'), 'normal'],
  ['files (distinct names, 5k lines)', files.split('\n').slice(0, 5000).join('\n'), 'normal'],
  ['files (distinct names, 20k lines x 12)', files.repeat(12), 'normal'],
  ['jwt', 'eyJhbGciOiJub25lIn0.eyJhIjoxfQ.sig '.repeat(130_000), 'normal'],
  ['mixed', ('status ok: build passed in src/core/redaction/redact.ts, see docs/specs/AO-004.md and key=value ' + 'x'.repeat(24) + '\n').repeat(30_000), 'normal'],
  ['prose', 'The quick brown fox jumps over the lazy dog while the build token budget is checked. '.repeat(52_000), 'normal'],
  ['kv', 'level=info msg="request done" api_key=AAAABBBBCCCC user=alice\n'.repeat(70_000), 'normal'],
  // base が検出しない形式（AO-027 だけが検出する、JSON 空白入りの JWT・短い認証スキームの値）が密に並ぶ入力。比ではなく絶対条件（1.5 MB → 3 MB の伸びが 3.0 倍未満・3 MB あたり 600 ms 未満。AO-004 §4.7。R11 の再裁定。上限は AO-028 で 1000 ms から締めた）で判定する
  ['jwt-ws (eyA/ewk/ewo/ew0, dense)', ['eyAiYWxnIjoiSFMyNTYifQ', 'ewkiYWxnIjoiSFMyNTYifQ', 'ewoiYWxnIjoiSFMyNTYifQ', 'ew0iYWxnIjoiSFMyNTYifQ'].map((h) => `${h}.eyJhIjoxfQ.SIGNATURE0123456789 `).join('').repeat(13_750), 'new'],
  // 短い JSON 空白入りの JWT（ペイロード `e30`・署名なし）が密に並ぶ入力（R10 の M3）
  ['jwt-ws short (eyA….e30. , dense)', 'eyAiYWxnIjoibm9uZSJ9.e30. '.repeat(115_000), 'new'],
  // さらに短い JSON 空白入りの JWT（ヘッダー 12 文字・ペイロード `e30`・署名なし）が密に並ぶ入力（R11 の M2）
  ['jwt-ws shorter (eyAiYSI6MX0.e30. , dense)', 'eyAiYSI6MX0.e30. '.repeat(176_000), 'new'],
  // AO-027 だけが検出する、短い認証スキームの値（1 文字から）が密に並ぶ入力（R12 の M2。base は何も検出しない）
  ['short Basic values (Basic x, dense)', 'Basic x\n'.repeat(375_000), 'new'],
  ['short Bearer values (Bearer a, dense)', 'Bearer a\n'.repeat(333_000), 'new'],
  ['short Token values (Token b, dense)', 'Token b\n'.repeat(375_000), 'new'],
  ['jwt-like file names', Array.from({ length: 60_000 }, (_, i) => `src/renewkeyring${i}.config.json`).join('\n'), 'normal'],
  // 異なるファイル名が密に並ぶ入力（AO-028 の R8-2。返却境界の語ごとの接尾辞の検査が主な費用）。base は 4.5 MB で約 10 秒かかるので、測る回数を減らす
  ['distinct paths (src/core/fileNNNNNN.ts, 4.5 MB)', Array.from({ length: 195_000 }, (_, i) => `src/core/file${String(i).padStart(6, '0')}.ts`).join('\n'), 'paths', 3],
  // 連番入りの JWT（異なる JWT が密に並ぶ入力。base も検出する）
  ['jwt serial (distinct, dense)', Array.from({ length: 70_000 }, (_, i) => `eyJhbGciOiJIUzI1NiJ9.eyJpZCI6${i}fQ.SIG${String(i).padStart(8, '0')}`).join('\n'), 'dense'],
  // 秘密キーの代入が密に並ぶ入力（AO-028 の R8-1。値は連番・同じ値）
  ['assign token=NNNNNN (4.5 MB)', Array.from({ length: 345_000 }, (_, i) => `token=${String(i).padStart(6, '0')}`).join('\n') + '\n', 'assign'],
  ['assign token=a (4.5 MB)', 'token=a\n'.repeat(562_500), 'assign'],
  ['assign token: NNNNNN (4.5 MB)', Array.from({ length: 320_000 }, (_, i) => `token: ${String(i).padStart(6, '0')}`).join('\n') + '\n', 'assign'],
  ['dense', ('token=abcdefghij1234 password: "hello world" Bear' + 'er abcdefgh\n').repeat(60_000), 'dense'],
  ['dense (token= 350k lines)', Array.from({ length: 350_000 }, (_, i) => `token=abcdef${i}`).join('\n'), 'dense'],
  // AO-029（#64）: コマンドライン引数の値の文法は、物理改行を含まない入力にだけ適用する。フラグが 1 行に密に並ぶ入力（4.5 MB 前後。単一の物理行）
  ['cli flags (--password x , single line, 4.5 MB)', '--password x '.repeat(346_000), 'dense'],
  ['cli flags (--password=x , single line, 4.5 MB)', '--password=x '.repeat(346_000), 'dense'],
  ['cli flags (quoted "--password=x" , single line, 4.5 MB)', '"--password=x" '.repeat(300_000), 'dense'],
  // base は引数の配列を読まない（新しい検出。`new`: 3 MB あたりの時間と、半分の長さからの伸びで判定）
  ['cli flags (argv ["--password", "a"], single line, 4.5 MB)', '["--password", "a"],'.repeat(225_000), 'new'],
];

const median = (values: number[]): number => values.sort((a, b) => a - b)[Math.floor(values.length / 2)]!;
const time = (fn: () => unknown): number => {
  const started = performance.now();
  fn();
  return performance.now() - started;
};

const routes: ReadonlyArray<readonly [string, (text: string) => unknown, (text: string) => unknown]> = [
  ['redactText', baseRedactText, redactText],
  ['redactReturnedText', baseRedactReturnedText, redactReturnedText],
];
let failed = 0;
let measured = 0;
for (const [name, text, kind, runsOverride] of INPUTS) {
  if (only !== undefined && !name.includes(only)) continue;
  measured += 1;
  const inputRuns = runsOverride ?? runs;
  for (const [label, base, current] of routes) {
    const baseTimes: number[] = [];
    const currentTimes: number[] = [];
    for (let run = 0; run < inputRuns; run += 1) {
      baseTimes.push(time(() => base(text)));
      currentTimes.push(time(() => current(text)));
    }
    const baseMs = median(baseTimes);
    const currentMs = median(currentTimes);
    const ratio = currentMs / baseMs;
    const limit = kind === 'dense' ? denseLimit : kind === 'assign' ? assignLimit : kind === 'paths' && label === 'redactReturnedText' ? 1.0 : normalLimit;
    // 絶対条件（`new`）: 3 MB あたりの時間と、半分の長さからの伸び（2 乗の傾向）
    const msPer3MB = currentMs / (text.length / 3_000_000);
    const half = kind === 'new' ? median(Array.from({ length: inputRuns }, () => time(() => current(text.slice(0, Math.floor(text.length / 2)))))) : 0;
    const growth = kind === 'new' ? currentMs / Math.max(half, 1) : 0;
    const slow = kind === 'new' && (msPer3MB >= newDetectionMsPer3MB || growth >= newDetectionGrowthLimit);
    // 返却境界の `paths` は、4.5 MB が 5000 ms 未満であることも見る（`redactText` は語ごとの検査がないので、比だけ）
    const pathsSlow = kind === 'paths' && label === 'redactReturnedText' && currentMs >= pathsMs;
    if ((kind !== 'new' && ratio > limit) || slow || pathsSlow) failed += 1;
    console.log(`${name.padEnd(40)} ${label.padEnd(20)} base ${baseMs.toFixed(0).padStart(5)} ms  current ${currentMs.toFixed(0).padStart(5)} ms  x${ratio.toFixed(2)}${kind !== 'new' && ratio > limit ? `  > ${limit}` : ''}${pathsSlow ? `  >= ${pathsMs} ms` : ''}${kind === 'new' ? `  [absolute] ${msPer3MB.toFixed(0)} ms/3MB, growth x${growth.toFixed(2)}${slow ? '  FAIL' : ''}` : ''}`);
  }
}
// 測定の対象が 0 件（`--only` が、どの入力の名前にも当たらない）なら、測定したことにならない（成功にしない）
if (measured === 0) {
  console.error(`--only ${JSON.stringify(only)} に当たる入力がない`);
  failed += 1;
}
console.log(JSON.stringify({ runs, normalLimit, denseLimit, assignLimit, pathsMs, newDetectionMsPer3MB, newDetectionGrowthLimit, failed }));
process.exitCode = failed > 0 ? 1 : 0;
