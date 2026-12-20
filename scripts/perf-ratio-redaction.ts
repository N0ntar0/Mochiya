/**
 * `redactText` と返却境界（`redactReturnedText`）の、base main（`legacy-redact.ts` / `legacy-returned.ts`）に対する実行時間の比（AO-027 独立レビュー R7 の M4・R8 の M1）。
 * 同じプロセスで、base と現行を**交互に**実行し、中央値の比を求める（絶対時間の上限は置かない。実行環境の揺れで判定が変わるため）。
 * 正常な入力（ファイル名・文章・JWT・`key=value`）は 2.5 倍以内、秘密値が密な入力は 3.0 倍以内。超えたら終了コード 1。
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
const files = Array.from({ length: 20_000 }, (_, i) => `src/module${i}.ts`).join('\n') + '\n';

/** `[名前, 入力, 密か]`。 */
const INPUTS: ReadonlyArray<readonly [string, string, boolean]> = [
  ['files (distinct names, 1k lines)', files.split('\n').slice(0, 1000).join('\n'), false],
  ['files (distinct names, 5k lines)', files.split('\n').slice(0, 5000).join('\n'), false],
  ['files (distinct names, 20k lines x 12)', files.repeat(12), false],
  ['jwt', 'eyJhbGciOiJub25lIn0.eyJhIjoxfQ.sig '.repeat(130_000), false],
  ['mixed', ('status ok: build passed in src/core/redaction/redact.ts, see docs/specs/AO-004.md and key=value ' + 'x'.repeat(24) + '\n').repeat(30_000), false],
  ['prose', 'The quick brown fox jumps over the lazy dog while the build token budget is checked. '.repeat(52_000), false],
  ['kv', 'level=info msg="request done" api_key=AAAABBBBCCCC user=alice\n'.repeat(70_000), false],
  ['dense', ('token=abcdefghij1234 password: "hello world" Bear' + 'er abcdefgh\n').repeat(60_000), true],
  ['dense (token= 350k lines)', Array.from({ length: 350_000 }, (_, i) => `token=abcdef${i}`).join('\n'), true],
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
for (const [name, text, dense] of INPUTS) {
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
    const limit = dense ? denseLimit : normalLimit;
    if (ratio > limit) failed += 1;
    console.log(`${name.padEnd(40)} ${label.padEnd(20)} base ${baseMs.toFixed(0).padStart(5)} ms  current ${currentMs.toFixed(0).padStart(5)} ms  x${ratio.toFixed(2)}${ratio > limit ? `  > ${limit}` : ''}`);
  }
}
console.log(JSON.stringify({ runs, normalLimit, denseLimit, failed }));
process.exitCode = failed > 0 ? 1 : 0;
