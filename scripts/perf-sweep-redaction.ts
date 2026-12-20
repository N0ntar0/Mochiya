/**
 * `redactText` と返却境界（`redactReturnedText`）の性能スイープ（AO-027 独立レビュー R2）。
 * 文法の部品の全組み合わせ（`tests/unit/redaction-perf-sweep-units.ts` の `SWEEP_FULL`。2,016 単位）を 16 / 32 / 64 KiB に繰り返して計測し、
 * 64 KiB が 1000 ms 以上のもの、32 → 64 KiB の伸びが 3 倍を超える（2 乗傾向）ものを数える。1 件でもあれば終了コード 1。
 *
 * 使い方: `node scripts/perf-sweep-redaction.ts [--limit 1000] [--growth 3] [--only 64]`
 * 入力はすべて合成値で、実 LLM・認証・ネットワークは使わない。
 */
import { redactReturnedText } from '../src/core/orchestrator/dag-runner.ts';
import { redactText } from '../src/core/redaction/redact.ts';
import { repeatTo, SWEEP_EMPTY_SEGMENTS, SWEEP_CHAINS, SWEEP_FULL, SWEEP_HEADER_FOLDS, SWEEP_FRONT_TAIL, SWEEP_LONG_SEGMENTS, timeOf } from '../tests/unit/redaction-perf-sweep-units.ts';

function argValue(name: string, fallback: number): number {
  const at = process.argv.indexOf(name);
  return at !== -1 && process.argv[at + 1] !== undefined ? Number(process.argv[at + 1]) : fallback;
}

const limit = argValue('--limit', 1000);
const growthLimit = argValue('--growth', 3);
const noise = 100;
const targets: ReadonlyArray<[string, (text: string) => unknown]> = [
  ['redactText', redactText],
  ['redactReturnedText', redactReturnedText],
];
const sizes = [16, 32, 64];

const summary: Record<string, { units: number; max64: number; maxUnit: string; over: string[]; quadratic: string[] }> = {};
const started = Date.now();
for (const [label, fn] of targets) {
  const entry = { units: 0, max64: 0, maxUnit: '', over: [] as string[], quadratic: [] as string[] };
  for (const { name, unit } of SWEEP_FULL) {
    const times = sizes.map((kib) => timeOf(() => fn(repeatTo(unit, kib * 1024))));
    const [, t32, t64] = times as [number, number, number];
    entry.units += 1;
    if (t64 > entry.max64) {
      entry.max64 = t64;
      entry.maxUnit = name;
    }
    if (t64 >= limit) entry.over.push(`${name}: ${t64.toFixed(0)} ms`);
    else if (t64 > noise && t64 / Math.max(t32, 1) > growthLimit) entry.quadratic.push(`${name}: ${t32.toFixed(0)} -> ${t64.toFixed(0)} ms`);
  }
  summary[label] = entry;
}
// 長い単一の区画 × 前 × 終端、空の区画の反復（独立レビュー R3）。32 → 64 → 128 KiB の伸びで 2 乗傾向を見る
const shapeSizes = [32, 64, 128];
for (const [label, fn] of targets) {
  const entry = { units: 0, max64: 0, maxUnit: '', over: [] as string[], quadratic: [] as string[] };
  for (const { name, build } of [...SWEEP_LONG_SEGMENTS, ...SWEEP_EMPTY_SEGMENTS, ...SWEEP_CHAINS, ...SWEEP_HEADER_FOLDS, ...SWEEP_FRONT_TAIL]) {
    const [t32, t64, t128] = shapeSizes.map((kib) => timeOf(() => fn(build(kib * 1024)))) as [number, number, number];
    entry.units += 1;
    if (t128 > entry.max64) {
      entry.max64 = t128;
      entry.maxUnit = name;
    }
    if (t64 >= limit) entry.over.push(`${name}: ${t64.toFixed(0)} ms`);
    else if (t128 > noise && t128 / Math.max(t64, 1) > growthLimit && t64 / Math.max(t32, 1) > growthLimit) entry.quadratic.push(`${name}: ${t32.toFixed(0)} -> ${t64.toFixed(0)} -> ${t128.toFixed(0)} ms`);
  }
  summary[`${label}:shapes(128KiB)`] = entry;
}
for (const [label, e] of Object.entries(summary)) {
  console.log(JSON.stringify({ target: label, units: e.units, sizesKiB: label.includes('shapes') ? shapeSizes : sizes, maxLargestMs: Math.round(e.max64), maxUnit: e.maxUnit, over: e.over.length, quadratic: e.quadratic.length }));
  for (const line of [...e.over, ...e.quadratic].slice(0, 20)) console.log(`  ${label}\t${line}`);
}
console.log(JSON.stringify({ seconds: Math.round((Date.now() - started) / 1000) }));
process.exitCode = Object.values(summary).some((e) => e.over.length + e.quadratic.length > 0) ? 1 : 0;
