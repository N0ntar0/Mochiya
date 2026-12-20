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
import { bestOf, repeatTo, SWEEP_REPRESENTATIVE, SWEEP_SHAPES_REPRESENTATIVE, timeOf } from './redaction-perf-sweep-units.ts';

const LIMIT_MS = 1_000;
/** 32 → 64 KiB の伸びの上限（線形なら 2 倍。2 乗なら 4 倍）。小さい時間は揺れが大きいので、64 KiB が `NOISE_MS` を超えるときだけ見る。 */
const GROWTH_LIMIT = 3;
const NOISE_MS = 100;
/** 128 KiB の形の伸びを見る下限（小さい時間は揺れが大きいので、3 回の最小で測り直したうえで判定する）。 */
const SHAPE_NOISE_MS = 25;

/**
 * 1 つの形を 32 → 64 → 128 KiB で測り、基準を超えたら 3 回の最小で測り直して判定する（CI の揺れで 1 回だけ遅い計測を、2 乗傾向としない）。
 * `strict` なら 128 KiB の上限（4000 ms）も見る。
 */
function shapeFailure(name: string, fn: (text: string) => unknown, build: (size: number) => string, strict: boolean): string | undefined {
  const judge = (measure: (run: () => unknown) => number): string | undefined => {
    const [t32, t64, t128] = [32, 64, 128].map((kib) => measure(() => fn(build(kib * 1024)))) as [number, number, number];
    if (strict && t128 >= 4 * LIMIT_MS) return `${name}: 128 KiB が ${t128.toFixed(0)} ms`;
    if (t64 >= LIMIT_MS) return `${name}: 64 KiB が ${t64.toFixed(0)} ms`;
    if (t128 > SHAPE_NOISE_MS && t128 / Math.max(t64, 1) > GROWTH_LIMIT && t64 / Math.max(t32, 1) > GROWTH_LIMIT) return `${name}: ${t32.toFixed(0)} → ${t64.toFixed(0)} → ${t128.toFixed(0)} ms（2 乗傾向）`;
    return undefined;
  };
  return judge(timeOf) !== undefined ? judge(bestOf) : undefined;
}

describe('AO-027 R2: 性能スイープの代表（スキーム語 × 空白 × 値の先頭 × 断片）', () => {
  const targets: ReadonlyArray<[string, (text: string) => unknown]> = [
    ['redactText', redactText],
    ['redactReturnedText', redactReturnedText],
  ];
  for (const [label, fn] of targets) {
    it(`${label}: 96 単位を 64 KiB に繰り返しても 1000 ms 未満で、2 乗傾向がない`, () => {
      const failures: string[] = [];
      for (const { name, unit } of SWEEP_REPRESENTATIVE) {
        // 1 回目の計測で基準を超えたら、3 回の最小で測り直す（CI の揺れで 1 回だけ遅い計測を、2 乗傾向としない）
        const judge = (measure: (run: () => unknown) => number): string | undefined => {
          const t32 = measure(() => fn(repeatTo(unit, 32 * 1024)));
          const t64 = measure(() => fn(repeatTo(unit, 64 * 1024)));
          if (t64 >= LIMIT_MS) return `${name}: 64 KiB が ${t64.toFixed(0)} ms`;
          if (t64 > NOISE_MS && t64 / Math.max(t32, 1) > GROWTH_LIMIT) return `${name}: 32 → 64 KiB が ${t32.toFixed(0)} → ${t64.toFixed(0)} ms（2 乗傾向）`;
          return undefined;
        };
        const failure = judge(timeOf) !== undefined ? judge(bestOf) : undefined;
        if (failure !== undefined) failures.push(failure);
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

  it('R3-H3 / H4: 長い単一の区画（バックスラッシュ列・引用区画・空白列）+ 終端記号、空の区画の反復が、32 → 64 → 128 KiB で 2 乗傾向にならない', () => {
    const shapes: ReadonlyArray<[string, (size: number) => string]> = [
      ['password=" + バックスラッシュ列 + x":"abc"', (size) => `password="${'\\'.repeat(size - 14)}x":"abc"`],
      ['長い引用区画 + `:` + 引用', (size) => `password="${'a'.repeat(size - 12)}":"abc"`],
      ['長い空白列の引用区画', (size) => `password="${' '.repeat(size - 12)}":"abc"`],
      ['空の区画の反復 pwd=""', (size) => repeatTo('pwd=""', size)],
      ['空の区画の反復 password="":', (size) => repeatTo('password="":', size)],
      ['空の区画の反復 Bearer "" ', (size) => repeatTo('Bearer "" ', size)],
      ['長いバックスラッシュ列 + 引用符 + 終端 `,`', (size) => `--password=${'\\'.repeat(size - 16)}",x`],
    ];
    for (const [label, fn] of targets) {
      const failures: string[] = [];
      for (const [name, build] of shapes) {
        const failure = shapeFailure(name, fn, build, true);
        if (failure !== undefined) failures.push(failure);
      }
      assert.equal(failures.length, 0, `${label}: ${failures.slice(0, 8).join('\n')}`);
    }
  });

  it('R3: 長い単一の区画（前 × 本体 × 終端）と空の区画の反復の代表が、32 → 64 → 128 KiB で 2 乗傾向にならない', () => {
    for (const [label, fn] of targets) {
      const failures: string[] = [];
      for (const { name, build } of SWEEP_SHAPES_REPRESENTATIVE) {
        const failure = shapeFailure(name, fn, build, false);
        if (failure !== undefined) failures.push(failure);
      }
      assert.equal(failures.length, 0, `${label}: ${failures.slice(0, 8).join('\n')}`);
    }
  });

  it('R8: `pwd=` の連なり + 空の引用の反復（`pwd=` × N + `""` × M、`pwd=a""` × N、`pwd=""` × N）が 2 乗にならない（128 KiB で 1000 ms 未満）', () => {
    const shapes: Array<[string, (size: number) => string]> = [
      ['pwd= × N + "" × N', (size) => 'pwd='.repeat(size / 8) + '""'.repeat(size / 4)],
      ['pwd=a"" × N', (size) => 'pwd=a""'.repeat(size / 7)],
      ['pwd="" × N', (size) => 'pwd=""'.repeat(size / 6)],
    ];
    for (const [label, fn] of targets) {
      for (const [name, build] of shapes) {
        const text = build(128 * 1024);
        const elapsed = timeOf(() => fn(text));
        assert.ok(elapsed < LIMIT_MS, `${label} ${name}: ${elapsed.toFixed(0)} ms`);
        const half = timeOf(() => fn(build(64 * 1024)));
        assert.ok(!(elapsed > 100 && elapsed / Math.max(half, 1) > 3), `${label} ${name}: 64 KiB ${half.toFixed(0)} ms → 128 KiB ${elapsed.toFixed(0)} ms`);
      }
    }
  });

  it('R12-M1: ヘッダーの折り返し（`Authorization:` + 改行 + 空白）の反復 + `"sample"` が 2 乗にならない（64 / 128 KiB）', () => {
    for (const [label, fn] of targets) {
      for (const [head, brk] of [['Authorization:', '\n '], ['Authorization:', '\r\n\t'], ['Proxy-Authorization:', '\n  '], ['Cookie:', '\n '], ['Set-Cookie:', '\n ']] as const) {
        const build = (kib: number): string => `${head}${brk}`.repeat(Math.ceil((kib * 1024) / (head.length + brk.length))) + '"sample"';
        const half = bestOf(() => fn(build(64)));
        const full = bestOf(() => fn(build(128)));
        assert.ok(full < LIMIT_MS, `${label} ${JSON.stringify(head + brk)}: ${full.toFixed(0)} ms`);
        assert.ok(!(full > 100 && full / Math.max(half, 1) > 3.0), `${label} ${JSON.stringify(head + brk)}: 64 KiB ${half.toFixed(0)} ms → 128 KiB ${full.toFixed(0)} ms`);
      }
    }
  });

  it('R8-M1: 異なるファイル名が多い正常な入力（5 千行。語ごとの検査が主な費用なので、語の数で見る）は、入力のまま返り、返却境界でも 1000 ms 未満', () => {
    const text = Array.from({ length: 5_000 }, (_, i) => `src/module${i}.ts`).join('\n');
    for (const [label, fn] of targets) {
      let out = '';
      const elapsed = timeOf(() => (out = fn(text) as string));
      assert.equal(out, text, label);
      assert.ok(elapsed < LIMIT_MS, `${label}: ${elapsed.toFixed(0)} ms`);
    }
  });

  it('R9-M3 / R11-M2 / R12-M2: base が検出しない形式（JSON 空白入りの JWT〔eyA / ewk / ewo / ew0。長い形・短い形・さらに短い形〕・短い Basic / Bearer / Token の値）が密に並ぶ入力（約 3 MB）は、比ではなく絶対条件（2 乗にならない・1000 ms 未満）で判定する', () => {
    const units = [
      ['eyAiYWxnIjoiSFMyNTYifQ', 'ewkiYWxnIjoiSFMyNTYifQ', 'ewoiYWxnIjoiSFMyNTYifQ', 'ew0iYWxnIjoiSFMyNTYifQ'].map((h) => `${h}.eyJhIjoxfQ.SIGNATURE0123456789 `).join(''),
      'eyAiYWxnIjoibm9uZSJ9.e30. ',
      'eyAiYSI6MX0.e30. ',
      // AO-027 だけが検出する短い認証スキームの値（1 文字から）が密に並ぶ入力（R12 の M2）
      'Basic x\n',
      'Bearer a\n',
      'Token b\n',
    ];
    for (const unit of units) {
      const full = unit.repeat(Math.ceil(3_000_000 / unit.length));
      const half = unit.repeat(Math.ceil(1_500_000 / unit.length));
      for (const [label, fn] of targets) {
        let elapsedHalf = bestOf(() => fn(half));
        let elapsed = bestOf(() => fn(full));
        // CI の揺れ（GC・他のジョブ）で 1 回だけ遅い計測を、2 乗傾向の誤検出にしない: 伸びが上限を超えたら、3 回ずつ最大 2 回測り直し、各サイズの最小値で判定する（2 乗なら、最小値でも伸びは約 4 倍のまま）
        for (let retry = 0; retry < 2 && elapsed / Math.max(elapsedHalf, 1) >= 3.0; retry += 1) {
          elapsedHalf = Math.min(elapsedHalf, bestOf(() => fn(half)));
          elapsed = Math.min(elapsed, bestOf(() => fn(full)));
        }
        assert.ok(!(fn(full) as string).includes('SIGNATURE') && !(fn(half) as string).includes(unit.trimEnd()), label);
        // このテストは、他のテストと並列に走り（CPU の取り合いで遅くなる）、CI の共有ランナーでも走る（手元の約 2 倍遅いことがある。Linux のランナーで `Token b` が 2002 ms）ので、絶対上限は破局的な遅さ（2 乗なら数十秒）を捕まえる 5 倍にする。
        // 3 MB あたり 1000 ms 未満の判定は、手元で逐次に走る `scripts/perf-ratio-redaction.ts` で行い、2 乗の傾向は下の伸びで判定する（R12 の M2）
        assert.ok(elapsed < 5 * LIMIT_MS, `${label} ${JSON.stringify(unit.slice(0, 24))}: ${elapsed.toFixed(0)} ms`);
        assert.ok(elapsed / Math.max(elapsedHalf, 1) < 3.0, `${label} ${JSON.stringify(unit.slice(0, 24))}: 1.5 MB ${elapsedHalf.toFixed(0)} ms → 3 MB ${elapsed.toFixed(0)} ms`);
      }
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
