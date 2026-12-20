/**
 * `redactText` と返却境界（`redactReturnedText`）の、base main（`legacy-redact.ts` / `legacy-returned.ts`）に対する実行時間の比（AO-027 独立レビュー R7 の M4・R8 の M1）。
 * 同じプロセスで、base と現行を**交互に**実行し、中央値の比を求める（絶対時間の上限は置かない。実行環境の揺れで判定が変わるため）。
 * 正常な入力（ファイル名・文章・JWT・`key=value`）は 2.5 倍以内、秘密値が密な入力は 3.0 倍以内。超えたら終了コード 1。
 * **base が検出しない形式（JSON 空白入りの JWT）だけが密に並ぶ入力**（`new` の種別）は、比較の分母が「何もしない処理」になり、検出単位が短く密なほど比が際限なく悪化するため、比ではなく**絶対条件**で判定する
 * （AO-027 独立レビュー R11 の再裁定）: 2 乗の傾向がない（1.5 MB → 3 MB が 3.0 倍未満）、3 MB あたり 1000 ms 未満。base との比は参考として表示する。
 * base の返却境界は、範囲の記録つきの実行（`legacyRedactReturnedTracked`。記録のない main とほぼ同じ時間）。
 *
 * 使い方: `node scripts/perf-ratio-redaction.ts [--runs 9] [--normal 2.5] [--dense 3.0]`
 * 入力はすべて合成値で、実 LLM・認証・ネットワークは使わない。
 */
import { redactReturnedText } from '../src/core/orchestrator/dag-runner.ts';
import { legacyRedactReturnedTracked } from '../src/core/redaction/legacy-returned.ts';
import { redactText as legacyRedactText } from '../src/core/redaction/legacy-redact.ts';
import { redactText } from '../src/core/redaction/redact.ts';

function argValue(name: string, fallback: number): number {
  const at = process.argv.indexOf(name);
  return at !== -1 && process.argv[at + 1] !== undefined ? Number(process.argv[at + 1]) : fallback;
}

const runs = argValue('--runs', 9);
const normalLimit = argValue('--normal', 2.5);
const denseLimit = argValue('--dense', 3.0);
const newDetectionMsPer3MB = 1000;
const newDetectionGrowthLimit = 3.0;
const files = Array.from({ length: 20_000 }, (_, i) => `src/module${i}.ts`).join('\n') + '\n';

/** `[名前, 入力, 種別]`。種別: `normal`（正常）・`dense`（秘密値が密）・`new`（base が検出しない形式が密）。 */
type Kind = 'normal' | 'dense' | 'new';
const INPUTS: ReadonlyArray<readonly [string, string, Kind]> = [
  ['files (distinct names, 1k lines)', files.split('\n').slice(0, 1000).join('\n'), 'normal'],
  ['files (distinct names, 5k lines)', files.split('\n').slice(0, 5000).join('\n'), 'normal'],
  ['files (distinct names, 20k lines x 12)', files.repeat(12), 'normal'],
  ['jwt', 'eyJhbGciOiJub25lIn0.eyJhIjoxfQ.sig '.repeat(130_000), 'normal'],
  ['mixed', ('status ok: build passed in src/core/redaction/redact.ts, see docs/specs/AO-004.md and key=value ' + 'x'.repeat(24) + '\n').repeat(30_000), 'normal'],
  ['prose', 'The quick brown fox jumps over the lazy dog while the build token budget is checked. '.repeat(52_000), 'normal'],
  ['kv', 'level=info msg="request done" api_key=AAAABBBBCCCC user=alice\n'.repeat(70_000), 'normal'],
  // base が検出しない形式（AO-027 だけが検出する、JSON 空白入りの JWT・短い認証スキームの値）が密に並ぶ入力。比ではなく絶対条件（1.5 MB → 3 MB の伸びが 3.0 倍未満・3 MB あたり 1000 ms 未満。AO-004 §4.7。R11 の再裁定）で判定する
  ['jwt-ws (eyA/ewk/ewo/ew0, dense)', ['eyAiYWxnIjoiSFMyNTYifQ', 'ewkiYWxnIjoiSFMyNTYifQ', 'ewoiYWxnIjoiSFMyNTYifQ', 'ew0iYWxnIjoiSFMyNTYifQ'].map((h) => `${h}.eyJhIjoxfQ.SIGNATURE0123456789 `).join('').repeat(27_500), 'new'],
  // 短い JSON 空白入りの JWT（ペイロード `e30`・署名なし）が密に並ぶ入力（R10 の M3）
  ['jwt-ws short (eyA….e30. , dense)', 'eyAiYWxnIjoibm9uZSJ9.e30. '.repeat(115_000), 'new'],
  // さらに短い JSON 空白入りの JWT（ヘッダー 12 文字・ペイロード `e30`・署名なし）が密に並ぶ入力（R11 の M2）
  ['jwt-ws shorter (eyAiYSI6MX0.e30. , dense)', 'eyAiYSI6MX0.e30. '.repeat(176_000), 'new'],
  // AO-027 だけが検出する、短い認証スキームの値（1 文字から）が密に並ぶ入力（R12 の M2。base は何も検出しない）
  ['short Basic values (Basic x, dense)', 'Basic x\n'.repeat(375_000), 'new'],
  ['short Bearer values (Bearer a, dense)', 'Bearer a\n'.repeat(333_000), 'new'],
  ['short Token values (Token b, dense)', 'Token b\n'.repeat(375_000), 'new'],
  ['jwt-like file names', Array.from({ length: 60_000 }, (_, i) => `src/renewkeyring${i}.config.json`).join('\n'), 'normal'],
  ['dense', ('token=abcdefghij1234 password: "hello world" Bear' + 'er abcdefgh\n').repeat(60_000), 'dense'],
  ['dense (token= 350k lines)', Array.from({ length: 350_000 }, (_, i) => `token=abcdef${i}`).join('\n'), 'dense'],
];

const median = (values: number[]): number => values.sort((a, b) => a - b)[Math.floor(values.length / 2)]!;
const time = (fn: () => unknown): number => {
  const started = performance.now();
  fn();
  return performance.now() - started;
};

const routes: ReadonlyArray<readonly [string, (text: string) => unknown, (text: string) => unknown]> = [
  ['redactText', legacyRedactText, redactText],
  ['redactReturnedText', (text) => legacyRedactReturnedTracked(text), redactReturnedText],
];
let failed = 0;
for (const [name, text, kind] of INPUTS) {
  for (const [label, base, current] of routes) {
    const baseTimes: number[] = [];
    const currentTimes: number[] = [];
    for (let run = 0; run < runs; run += 1) {
      baseTimes.push(time(() => base(text)));
      currentTimes.push(time(() => current(text)));
    }
    const baseMs = median(baseTimes);
    const currentMs = median(currentTimes);
    const ratio = currentMs / baseMs;
    const limit = kind === 'dense' ? denseLimit : normalLimit;
    // 絶対条件（`new`）: 3 MB あたりの時間と、半分の長さからの伸び（2 乗の傾向）
    const msPer3MB = currentMs / (text.length / 3_000_000);
    const half = kind === 'new' ? median(Array.from({ length: runs }, () => time(() => current(text.slice(0, Math.floor(text.length / 2)))))) : 0;
    const growth = kind === 'new' ? currentMs / Math.max(half, 1) : 0;
    const slow = kind === 'new' && (msPer3MB >= newDetectionMsPer3MB || growth >= newDetectionGrowthLimit);
    if ((kind !== 'new' && ratio > limit) || slow) failed += 1;
    console.log(`${name.padEnd(40)} ${label.padEnd(20)} base ${baseMs.toFixed(0).padStart(5)} ms  current ${currentMs.toFixed(0).padStart(5)} ms  x${ratio.toFixed(2)}${kind !== 'new' && ratio > limit ? `  > ${limit}` : ''}${kind === 'new' ? `  [absolute] ${msPer3MB.toFixed(0)} ms/3MB, growth x${growth.toFixed(2)}${slow ? '  FAIL' : ''}` : ''}`);
  }
}
console.log(JSON.stringify({ runs, normalLimit, denseLimit, newDetectionMsPer3MB, newDetectionGrowthLimit, failed }));
process.exitCode = failed > 0 ? 1 : 0;
