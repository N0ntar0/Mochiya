/**
 * AO-027 独立レビュー R2: 性能スイープの代表（96 単位）を、`redactText` と返却境界の両方で計測する。
 * 各単位を 32 KiB と 64 KiB に繰り返し、64 KiB で 1000 ms 未満、32 → 64 KiB の伸びが 2 乗傾向（3 倍超）でないことを確かめる。
 * 全組み合わせ（2,016 単位 × 16 / 32 / 64 KiB）は `node scripts/perf-sweep-redaction.ts` で回し、結果を dispatch.md に記録する。
 *
 * 実行: node --test tests/unit/redaction-perf-sweep.test.ts
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { redactReturnedText } from '../../src/core/orchestrator/dag-runner.ts';
import { redactText } from '../../src/core/redaction/redact.ts';
import { repeatTo, SWEEP_REPRESENTATIVE, timeOf } from './redaction-perf-sweep-units.ts';

const LIMIT_MS = 1_000;
/** 32 → 64 KiB の伸びの上限（線形なら 2 倍。2 乗なら 4 倍）。小さい時間は揺れが大きいので、64 KiB が `NOISE_MS` を超えるときだけ見る。 */
const GROWTH_LIMIT = 3;
const NOISE_MS = 100;

describe('AO-027 R2: 性能スイープの代表（スキーム語 × 空白 × 値の先頭 × 断片）', () => {
  const targets: ReadonlyArray<[string, (text: string) => unknown]> = [
    ['redactText', redactText],
    ['redactReturnedText', redactReturnedText],
  ];
  for (const [label, fn] of targets) {
    it(`${label}: 96 単位を 64 KiB に繰り返しても 1000 ms 未満で、2 乗傾向がない`, () => {
      const failures: string[] = [];
      for (const { name, unit } of SWEEP_REPRESENTATIVE) {
        const t32 = timeOf(() => fn(repeatTo(unit, 32 * 1024)));
        const t64 = timeOf(() => fn(repeatTo(unit, 64 * 1024)));
        if (t64 >= LIMIT_MS) failures.push(`${name}: 64 KiB が ${t64.toFixed(0)} ms`);
        else if (t64 > NOISE_MS && t64 / Math.max(t32, 1) > GROWTH_LIMIT) failures.push(`${name}: 32 → 64 KiB が ${t32.toFixed(0)} → ${t64.toFixed(0)} ms（2 乗傾向）`);
      }
      assert.equal(failures.length, 0, failures.slice(0, 8).join('\n'));
    });
  }

  it('H3: 読みの再利用が効いている（読みの費用の上限を使い切って、後ろの行まで伏せない）', () => {
    // 上限を使い切ると、値を短く切らない安全側として入力の終わりまでを伏せる。再利用が効いていれば上限に届かず、次の行は残る
    for (const unit of ['Basic\u000b:', 'Bearer\u3000:', 'Token\u3000\\a', 'Bearer\u00a0\\\\a', 'Bearer\u3000"a"x']) {
      // 末尾が `:` のとき、キーの規則は改行をまたいで次の語を値とする（`key:` + 改行 + 値）ので、空白と語を 1 つ挟んでから次の行を置く
      const text = `${repeatTo(unit, 65_000)} x\nKEEPLINE tail`;
      for (const [label, fn] of targets) assert.ok(String(fn(text)).endsWith('\nKEEPLINE tail'), `${label} ${JSON.stringify(unit)}`);
    }
  });

  it('H3: 値が `:` や `\\` で始まるスキームの連続（64 KiB）が、両方で 1000 ms 未満', () => {
    for (const unit of ['Basic\u000b:', 'Bearer　:', 'Token　\\a', 'Bearer \\\\a']) {
      const text = repeatTo(unit, 65_534);
      for (const [label, fn] of targets) {
        const elapsed = timeOf(() => fn(text));
        assert.ok(elapsed < LIMIT_MS, `${label} ${JSON.stringify(unit)}: ${elapsed.toFixed(0)} ms`);
      }
    }
  });
});
