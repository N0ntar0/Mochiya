/**
 * AO-028（Issue #62）: 伏せ字処理の性能の回帰テスト。AO-027 のスイープ（`redaction-perf-sweep.test.ts`）が見ない 3 つの形を、`redactText` と返却境界の両方で見る。
 * - 異なるパス（`src/core/fileNNNNNN.ts`。返却境界の語ごとの接尾辞の検査。R8-2）
 * - 連番入りの JWT（異なる JWT が密に並ぶ入力）
 * - 異なる代入値（`token=NNNNNN` / `token=a` / `token: NNNNNN`。秘密キーの代入が密に並ぶ入力。R8-1）
 *
 * CI の共有ランナーは遅く、揺れる（他のテストと並列に走る）ので、判定は次の 3 つにする（`redaction-perf-sweep.test.ts` の方針を引き継ぐ）:
 * - 絶対の上限は、破局的な遅さ（接尾辞の検査を戻す・2 乗になる）だけを捕まえる値にする。
 * - base main（`scripts/perf-base/`）との比は、同じプロセスで交互に測った最小値の比で見る（ランナーの速さに依らない）。手元の比は 1.0〜1.9 倍（上限は余裕を持って 3.5 倍）。
 * - 入力を倍にしたときの伸びは 3.0 倍未満（線形なら 2 倍、2 乗なら 4 倍）。上限を超えたら、測り直して各サイズの最小値で判定する。
 * 目標の倍率（密な代入が base の 2.0 倍以内など）は、手元で逐次に走る `scripts/perf-ratio-redaction.ts` で判定し、結果を dispatch.md に記録する。
 *
 * 実行: node --test tests/unit/redaction-perf-ao028.test.ts
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { redactReturnedText } from '../../src/core/orchestrator/dag-runner.ts';
import { redactText } from '../../src/core/redaction/redact.ts';
import { redactReturnedText as baseRedactReturnedText } from '../../scripts/perf-base/base-returned.ts';
import { redactText as baseRedactText } from '../../scripts/perf-base/base-redact.ts';
import { timeOf } from './redaction-perf-sweep-units.ts';

type Route = readonly [label: string, current: (text: string) => string, base: (text: string) => string];
const ROUTES: readonly Route[] = [
  ['redactText', redactText, baseRedactText],
  ['redactReturnedText', redactReturnedText, baseRedactReturnedText],
];

/** base との比の上限（手元の比は 1.0〜1.9 倍。CI の揺れに余裕を持たせた値）。 */
const RATIO_LIMIT = 3.5;
/** 入力を倍にしたときの伸びの上限（線形なら 2 倍、2 乗なら 4 倍）。 */
const GROWTH_LIMIT = 3.0;

const minOf = (runs: number, fn: () => unknown): number => Math.min(...Array.from({ length: runs }, () => timeOf(fn)));

/** 現行と base を交互に `runs` 回測った最小値の比（現行 / base）。 */
function ratioOf(text: string, current: (text: string) => string, base: (text: string) => string, runs: number): { ratio: number; currentMs: number; baseMs: number } {
  let currentMs = Infinity;
  let baseMs = Infinity;
  for (let run = 0; run < runs; run += 1) {
    baseMs = Math.min(baseMs, timeOf(() => base(text)));
    currentMs = Math.min(currentMs, timeOf(() => current(text)));
  }
  return { ratio: currentMs / Math.max(baseMs, 1), currentMs, baseMs };
}

/** 伸びを測るときに、**各組で**確保する、半分の入力の実測の合計時間（ミリ秒）。 */
const GROWTH_MIN_TOTAL_MS = 250;
/** 1 つの入力の繰り返しの上限（1 回が極端に短い入力で、測定が終わらなくならないように）。 */
const GROWTH_MAX_REPS = 200;
/** 伸びの測定の組数（半分と全体を 1 組として、各サイズの最小値を更新しながら測る）。合格にするには、最低でもこの組数を測る（最初の数組の遅延で、誤って合格にしない）。 */
const GROWTH_MIN_ROUNDS = 4;
/** 上限を超えている間は、この組数まで測り続ける。 */
const GROWTH_MAX_ROUNDS = 12;

/** 1 回分の処理（`half` は半分の入力、`full` は全体）の所要時間（ミリ秒）を返す計時。本番はその場で実測し、検証では決めた値を返す。 */
type CallTimer = (which: 'half' | 'full') => number;

/**
 * 半分の入力からの伸び（全体 / 半分の 1 回あたりの時間）。すべての入力で伸びを判定する（時間が短いことを理由に省かない）。
 * 半分と全体を 1 組として、各サイズの最小値で伸びを求める。**各組で**、
 * 1. 半分の入力を、その組の**実測の合計が `GROWTH_MIN_TOTAL_MS` 以上になるまで**繰り返す（上限 `GROWTH_MAX_REPS`。1 回で足りれば 1 回）。反復の回数は組ごとに決める
 *    （最初の組だけで決めると、最初の呼び出しが遅い・ほかの組が速いときに、以降の組が少ない反復で測られ、揺れを拾う）。
 * 2. 同じ回数、全体を測る。1 回あたりの時間（合計 / 回数）を、各サイズの最小値と比べて更新する。
 * 最低 `GROWTH_MIN_ROUNDS` 組は測り、伸びが上限未満になってもそこまでは終えない（最初の数組の遅延で、伸びが小さく見えて誤って合格にならない）。上限以上なら `GROWTH_MAX_ROUNDS` 組まで測り続ける。
 * 2 乗なら、最小値でも伸びは約 4 倍のまま。入力の大きさは、GC の閾値をまたいで 1 回の時間が飛ぶ大きさ（数 MB）を避け、0.2〜0.8 MB 程度にする。
 */
function measureGrowth(callOnce: CallTimer): number {
  let halfMs = Infinity;
  let fullMs = Infinity;
  for (let round = 0; round < GROWTH_MAX_ROUNDS; round += 1) {
    if (round >= GROWTH_MIN_ROUNDS && fullMs / Math.max(halfMs, 0.01) < GROWTH_LIMIT) break;
    let halfTotal = 0;
    let reps = 0;
    while (reps < GROWTH_MAX_REPS && (reps === 0 || halfTotal < GROWTH_MIN_TOTAL_MS)) {
      halfTotal += callOnce('half');
      reps += 1;
    }
    halfMs = Math.min(halfMs, halfTotal / reps);
    let fullTotal = 0;
    for (let rep = 0; rep < reps; rep += 1) fullTotal += callOnce('full');
    fullMs = Math.min(fullMs, fullTotal / reps);
  }
  return fullMs / Math.max(halfMs, 0.01);
}

function growthOf(current: (text: string) => string, half: string, full: string): number {
  return measureGrowth((which) => timeOf(() => current(which === 'half' ? half : full)));
}

const pad = (n: number): string => String(n).padStart(6, '0');
const paths = (count: number): string => Array.from({ length: count }, (_, i) => `src/core/file${pad(i)}.ts`).join('\n');
const jwtSerials = (count: number): string => Array.from({ length: count }, (_, i) => `eyJhbGciOiJIUzI1NiJ9.eyJpZCI6${i}fQ.SIG${String(i).padStart(8, '0')}`).join('\n');
const assignSerials = (count: number): string => Array.from({ length: count }, (_, i) => `token=${pad(i)}`).join('\n') + '\n';
const assignSame = (count: number): string => 'token=a\n'.repeat(count);
const assignColon = (count: number): string => Array.from({ length: count }, (_, i) => `token: ${pad(i)}`).join('\n') + '\n';

describe('AO-028 R8-2: 異なるパスが密に並ぶ入力（返却境界の語ごとの接尾辞の検査）', () => {
  it('入力のまま返り、返却境界は base の半分未満の時間で、3 MB が破局的に遅くない（最適化の前は、手元で 3 MB に 11 秒を超える）', () => {
    const small = paths(26_000);
    for (const [label, current, base] of ROUTES) assert.equal(current(small), small, label);
    // 返却境界: base は語ごとに接尾辞をすべて検査する（0.6 MB で約 1.4 秒）。省いた現行は、手元で base の 0.13 倍。
    // 接尾辞をすべて検査する（省く判定を外す）と、ほかの最適化を入れても約 0.7 倍なので、上限は 0.5 倍にする（ランナーの速さに依らない比で、省く判定が働いていることを確かめる）
    const { ratio, currentMs, baseMs } = ratioOf(small, redactReturnedText, baseRedactReturnedText, 3);
    assert.ok(ratio < 0.5, `返却境界の比: 現行 ${currentMs.toFixed(0)} ms / base ${baseMs.toFixed(0)} ms = ${ratio.toFixed(2)}`);
    const big = paths(130_000);
    // 3 MB。手元で約 0.9 秒。最適化の前（`3771d77`）は 11 秒を超える
    assert.ok(minOf(2, () => redactReturnedText(big)) < 6_000, '3 MB の返却境界が 6 秒以上かかる');
    assert.equal(redactReturnedText(big), big);
  });

  it('`redactText` は、base の 3.5 倍以内で、伸びが線形（0.4 → 0.8 MB）', () => {
    const half = paths(65_000);
    const { ratio } = ratioOf(half, redactText, baseRedactText, 5);
    assert.ok(ratio < RATIO_LIMIT, `redactText の比 ${ratio.toFixed(2)}`);
    // 伸びは、0.4 → 0.8 MB（16,000 → 32,000 行）で見る（2 乗なら 4 倍）
    const [small, large] = [paths(16_000), paths(32_000)];
    for (const [label, current] of ROUTES) assert.ok(growthOf(current, small, large) < GROWTH_LIMIT, `${label}: 伸び`);
  });

  it('既知のトークン・JWT・ホームパスの語を含む語は、接尾辞の検査を省かない（語の途中から始まる形を伏せる）', () => {
    // 区切りの記号・既知の形式を含むので検査が省かれない語の例（前に英数字が付いた形）。内容は合成値
    const keyLike = 'src/build-sk-' + 'a'.repeat(40) + '.ts';
    const jwtLike = 'src/build' + 'eyJhbGciOiJub25lIn0.eyJhIjoxfQ.signature' + '.ts';
    const homeLike = 'src/data/home/alice/x.ts';
    for (const word of [keyLike, jwtLike, homeLike]) {
      const out = redactReturnedText(`see ${word} end`);
      assert.notEqual(out, `see ${word} end`, word);
      assert.ok(!out.includes('a'.repeat(40)) && !out.includes('signature') && !out.includes('alice'), `${word} → ${out}`);
    }
  });
});

describe('AO-028: 連番入りの JWT が密に並ぶ入力', () => {
  it('両経路で、base の 3.5 倍以内・伸びが線形で、署名の連番が残らない', () => {
    const half = jwtSerials(14_000);
    const [small, large] = [jwtSerials(7_000), half];
    for (const [label, current, base] of ROUTES) {
      const { ratio } = ratioOf(half, current, base, 3);
      assert.ok(ratio < RATIO_LIMIT, `${label} の比 ${ratio.toFixed(2)}`);
      assert.ok(growthOf(current, small, large) < GROWTH_LIMIT, `${label}: 伸び`);
      assert.ok(!/SIG\d{8}/.test(current(half)), `${label}: 署名の連番が残る`);
    }
  });
});

describe('AO-028 R8-1: 秘密キーの代入が密に並ぶ入力（異なる代入値）', () => {
  const shapes: ReadonlyArray<[string, (count: number) => string, number]> = [
    ['token=NNNNNN', assignSerials, 120_000],
    ['token=a', assignSame, 200_000],
    ['token: NNNNNN', assignColon, 110_000],
  ];
  for (const [name, build, count] of shapes) {
    it(`${name}: 両経路で、base の 3.5 倍以内・伸びが線形で、すべての値が伏せられる`, () => {
      const half = build(count / 2);
      const [small, large] = [build(count / 4), half];
      for (const [label, current, base] of ROUTES) {
        const { ratio, currentMs, baseMs } = ratioOf(half, current, base, 3);
        assert.ok(ratio < RATIO_LIMIT, `${label} の比: 現行 ${currentMs.toFixed(0)} ms / base ${baseMs.toFixed(0)} ms = ${ratio.toFixed(2)}`);
        const growth = growthOf(current, small, large);
        assert.ok(growth < GROWTH_LIMIT, `${label}: 伸び ${growth.toFixed(2)}`);
      }
      // 出力は、すべての行の値が伏せ字（先頭・中ほど・末尾の行を確かめる）
      const lines = redactText(half).split('\n').filter((line) => line !== '');
      assert.ok(lines.length > 1_000, name);
      for (const line of [lines[0]!, lines[Math.floor(lines.length / 2)]!, lines[lines.length - 1]!]) assert.match(line, /^token[=:] ?\[REDACTED\]$/, name);
    });
  }
});

describe('AO-028 R2-M2 / R3-M1: 伸びの判定（measureGrowth）が、模擬の計時で、2 乗を落とし、線形を通す', () => {
  /** 呼び出しの順に決めた時間を返す計時。`script(which, index)` は、その種類の `index` 番目（0 から）の呼び出しの時間。呼び出しの記録（種類と時間）も返す。 */
  const scripted = (script: (which: 'half' | 'full', index: number) => number): { timer: CallTimer; log: Array<[which: 'half' | 'full', ms: number]> } => {
    const counts = { half: 0, full: 0 };
    const log: Array<['half' | 'full', number]> = [];
    return {
      timer: (which) => {
        const ms = script(which, counts[which]++);
        log.push([which, ms]);
        return ms;
      },
      log,
    };
  };
  /** 記録を組（半分の連続する呼び出し + 全体の連続する呼び出し）に分ける。 */
  const roundsOf = (log: Array<['half' | 'full', number]>): Array<{ half: number[]; full: number[] }> => {
    const rounds: Array<{ half: number[]; full: number[] }> = [];
    for (const [which, ms] of log) {
      if (which === 'half' && (rounds.length === 0 || rounds[rounds.length - 1]!.full.length > 0)) rounds.push({ half: [], full: [] });
      rounds[rounds.length - 1]![which].push(ms);
    }
    return rounds;
  };

  it('安定して 40 ms → 160 ms（4 倍。2 乗）は不合格', () => {
    const { timer } = scripted((which) => (which === 'half' ? 40 : 160));
    assert.ok(measureGrowth(timer) >= GROWTH_LIMIT);
  });

  it('R3-M1: 半分が 260, 55, 55, 55, 40, 40, … ms・全体は常に 160 ms（最初の組だけで反復回数を決めると、以降の組が 1 回で測られ、160 / 55 = 2.91 倍で誤って合格になる形）は不合格（定常は 4 倍）', () => {
    const { timer, log } = scripted((which, index) => (which === 'full' ? 160 : index === 0 ? 260 : index < 4 ? 55 : 40));
    assert.ok(measureGrowth(timer) >= GROWTH_LIMIT);
    // 各組で、半分の実測の合計が 250 ms 以上（反復の上限に達していないとき）で、全体も同じ回数
    for (const round of roundsOf(log)) {
      assert.ok(round.half.reduce((a, b) => a + b, 0) >= GROWTH_MIN_TOTAL_MS, JSON.stringify(round));
      assert.equal(round.full.length, round.half.length);
    }
  });

  it('R2-M2: 初回が 100 ms・以降は半分 40 ms・全体 160 ms で、半分の最初の 10 回（初回 100 ms + 続く 9 回 85 ms。各 45 ms の遅延。最初の 3〜4 組に当たる）だけ遅くても不合格。最初の組の較正は 3 回（100 + 85 + 85 = 270 ms）', () => {
    let halfCalls = 0;
    const log: Array<['half' | 'full', number]> = [];
    const timer: CallTimer = (which) => {
      let ms = 160;
      if (which === 'half') {
        const index = halfCalls++;
        ms = index === 0 ? 100 : index < 10 ? 85 : 40;
      }
      log.push([which, ms]);
      return ms;
    };
    assert.ok(measureGrowth(timer) >= GROWTH_LIMIT);
    const rounds = roundsOf(log);
    // 最初の組: 100 + 85 + 85 = 270 ms で 250 ms に達する（反復 3 回）
    assert.deepEqual(rounds[0]!.half, [100, 85, 85]);
    for (const round of rounds) assert.ok(round.half.reduce((a, b) => a + b, 0) >= GROWTH_MIN_TOTAL_MS);
  });

  it('R3-M1: 初回 100 ms・以降 40 ms の半分は、最初の組の反復が 5 回（100 + 40 × 4 = 260 ms）で、全体も 5 回。初回の 1 回だけから反復を決める方式（100 ms から 3 回・180 ms で終了）にはならない', () => {
    const { timer, log } = scripted((which, index) => (which === 'half' ? (index === 0 ? 100 : 40) : 80));
    measureGrowth(timer);
    const first = roundsOf(log)[0]!;
    assert.deepEqual(first.half, [100, 40, 40, 40, 40]);
    assert.equal(first.full.length, 5);
  });

  it('線形（40 ms → 80 ms）は合格。全体の最初の数回だけ遅くても（揺れ）、最小値で合格', () => {
    const stable = scripted((which) => (which === 'half' ? 40 : 80));
    assert.ok(measureGrowth(stable.timer) < GROWTH_LIMIT);
    let fullCalls = 0;
    const jitter: CallTimer = (which) => (which === 'half' ? 40 : fullCalls++ < 6 ? 400 : 80);
    assert.ok(measureGrowth(jitter) < GROWTH_LIMIT);
  });

  it('反復は、各組で半分の実測の合計が 250 ms に達するまで（呼び出しが長ければ 1 回）で、全体も同じ回数', () => {
    const slow = scripted((which) => (which === 'half' ? 300 : 600));
    measureGrowth(slow.timer);
    for (const round of roundsOf(slow.log)) assert.deepEqual([round.half.length, round.full.length], [1, 1]);
    assert.equal(roundsOf(slow.log).length, GROWTH_MIN_ROUNDS);
    const fast = scripted((which) => (which === 'half' ? 10 : 20));
    measureGrowth(fast.timer);
    for (const round of roundsOf(fast.log)) assert.deepEqual([round.half.length, round.full.length], [25, 25]);
    assert.equal(roundsOf(fast.log).length, GROWTH_MIN_ROUNDS);
  });

  // 組の数・反復の上限は、定数ではなくリテラルで確かめる（定数を変える変異で、これらのテストが落ちる）
  it('R4-L1: 最初の 4 組は伸びが上限以上で、5 組目以降に回復（全体が 160 → 100 ms）すれば、5 組目で合格（最小値で判定）', () => {
    // 半分は 40 ms（反復 7 回で 280 ms）。全体は、最初の 4 組（28 回）が 160 ms、以降は 100 ms（2.5 倍）
    const { timer, log } = scripted((which, index) => (which === 'half' ? 40 : index < 28 ? 160 : 100));
    assert.ok(measureGrowth(timer) < 3.0);
    assert.equal(roundsOf(log).length, 5);
  });

  it('R4-L1: 12 組目までに回復すれば合格、回復が 12 組より後なら不合格（組数の上限は 12）', () => {
    // 全体は、最初の `n` 組（各 7 回）が 160 ms で、以降は 100 ms
    const run = (slowRounds: number): { growth: number; rounds: number } => {
      const { timer, log } = scripted((which, index) => (which === 'half' ? 40 : index < 7 * slowRounds ? 160 : 100));
      const growth = measureGrowth(timer);
      return { growth, rounds: roundsOf(log).length };
    };
    const recovers = run(11);
    assert.ok(recovers.growth < 3.0, JSON.stringify(recovers));
    assert.equal(recovers.rounds, 12);
    const late = run(12);
    assert.ok(late.growth >= 3.0, JSON.stringify(late));
    assert.equal(late.rounds, 12);
  });

  it('R4-L1: 1 回が極端に短い入力は、反復が上限（200 回）で止まる（合計が 250 ms に達しなくても、半分・全体とも 200 回）', () => {
    const { timer, log } = scripted((which) => (which === 'half' ? 1 : 2));
    measureGrowth(timer);
    for (const round of roundsOf(log)) assert.deepEqual([round.half.length, round.full.length], [200, 200]);
  });
});
