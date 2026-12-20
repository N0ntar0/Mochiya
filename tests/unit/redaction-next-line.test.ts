/**
 * AO-027 独立レビュー R6: 次の行を base main（`0478823`）より多く伏せない。
 * 引用値の後ろの行（`name=KEEP` 等）を、継続行（折り返し）として取り込むのは、取り込む理由のある値だけ。base main が次の行の目印を残す組み合わせ
 * （頭 6 × 値 11 × 次の行 5 × 改行 2 = 660 入力。`redaction-next-line-fixtures.ts`）で、この実装も残す（`redactText` と返却境界）。
 *
 * 実行: node --test tests/unit/redaction-next-line.test.ts
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { redactReturnedText, redactReturnedTextPass } from '../../src/core/orchestrator/dag-runner.ts';
import { redactText as legacyRedactText } from '../../src/core/redaction/legacy-redact.ts';
import { legacyRedactReturnedTracked } from '../../src/core/redaction/legacy-returned.ts';
import { redactText, redactTextPass } from '../../src/core/redaction/redact.ts';
import { NEXT_LINE_MAIN_KEEPS_BOUNDARY, NEXT_LINE_MAIN_KEEPS_UNIT } from './redaction-next-line-fixtures.ts';

const HEADS = ['--password ', '--password=', 'password=', 'password:', 'Bearer ', 'Cookie:'];
const VALUES = ['""', "''", 'abc"z"', '"a"b', '\\"\\"', 'abc', '"abc"', 'abc\\ def', 'abc\\"xy\\"', 'aa', 'abc""', 'ab"c', "ab'c"];
const NEXTS = ['name=KEEP', '    name=KEEP', '\tKEEP', '"KEEP"', '- KEEP', 'name="KEEP"', '    name="KEEP"'];
const EOLS = ['\n', '\r\n'];

/**
 * 閉じない引用符を含む値（`ab"c`）の組み合わせから除く 2 つの次の行（R1 の裁定。取りこぼしを許容せず、長い側へ倒す）: 継続行（インデントのある語だけの行 `\tKEEP`。閉じない引用符を含む値には、この実装が自身の継続行を足す）と、
 * 行頭の引用符で始まる行（`"KEEP"`。値の中の閉じない引用符が、次の行の引用符と対になる。語の途中の引用符が、独立した代入の行の引用符と対になる形だけは読まない。R9 の M1）。
 * 代入の行（`name=KEEP`・`name="KEEP"`・インデント付き）は、この値でも残す（初回の出力から）。
 */
const skip = (value: string, next: string): boolean => (value === 'ab"c' || value === "ab'c") && (next === '\tKEEP' || next === '"KEEP"');
const INPUTS: string[] = [];
for (const h of HEADS) for (const v of VALUES) for (const n of NEXTS) for (const e of EOLS) if (!skip(v, n)) INPUTS.push(`${h}${v}${e}${n}`);

/**
 * 両立しない 1 系統（親の裁定済み。dispatch.md の R6・R7 節）: この実装が base より長く伏せた値の跡 `K=[REDACTED]` の後ろに、**継続行に見える行**（語だけの行 `\tKEEP`、独立した代入の行 `    name=KEEP`）が続く入力。
 * 1 回目の出力は `K=[REDACTED]` + 改行 + その行になるが、これは、base main が「伏せ字 + 継続行」を伏せる入力（`Bearer [REDACTED]` + 改行 + `  CANARY`。R6 の H3）と同じ形で、
 * 次の回の base の処理（固定点の反復）が継続行を伏せる（H3 の漏れを優先した。R7 の H1 で、base の範囲を削る処理を廃止したため、代入の行も含む）。1 回目の出力がこの形になる入力だけは、次の行が base main より多く消えてよい。
 */
/** 両立しない系統（語だけの継続行。行の全体がその語だけ）。行末まで一致させる（R8 の M2。`KEEPaa=more` のように語のあとに続く行は含めない）。 */
const CONFLICT_SHAPE = /\[REDACTED\]\r?\n[ \t]+KEEP(?=\r?\n|$)/;
/** 各経路は、自身の 1 回目の出力（`redactText` は `redactTextPass`、返却境界は `redactReturnedTextPass`）を基準に判定する（R7 の L2）。 */
const isConflictUnit = (input: string): boolean => CONFLICT_SHAPE.test(redactTextPass(input));
const isConflictBoundary = (input: string): boolean => CONFLICT_SHAPE.test(redactReturnedTextPass(input));
/**
 * 許容の定義（親の裁定。R8）: **形ではなく機械的な条件**。base main より多く消える入力の、消えた次の行は、この実装の **1 回目の出力に残っていて**、その 1 回目の出力に base main をかけると消える。
 * 原因: base main 自身が `K=[REDACTED]` + 改行 + 継続行（語だけの行・代入の行を問わず）を伏せるので、1 回目の出力（`K=[REDACTED]` + 改行 + 行）が固定点にならない
 * （1 回目に base より長く値を伏せることと、冪等性・base の範囲の包含を両立できる、行の形によらない唯一の形）。条件を満たさない消失は失敗。
 * 条件を満たすものは、語だけの行（`overRedactConflict`）と代入の行（`overRedactAssign`）に分けて数え続ける。
 */
const forcedByBase = (firstPass: (input: string) => string, base: (text: string) => string, input: string): boolean => {
  const first = firstPass(input);
  // 許容は、この実装の 1 回目の出力に目印が残っているものだけ（初回で消えたものは失敗。R9 の M1）。base は、その経路の base（返却境界は base の返却境界の処理。R9 の M2）
  return first.includes('KEEP') && !base(first).includes('KEEP');
};
const baseUnit = (text: string): string => legacyRedactText(text);
const baseBoundary = (text: string): string => legacyRedactReturnedTracked(text).output;
/** 経路ごとの、base main より多く消える入力の数（フィクスチャの組み合わせの中）。増えたら、base main より多く消える入力が増えている。 */
const KNOWN_LOST_UNIT = 64;
const KNOWN_LOST_BOUNDARY = 24;
/** そのうち、語だけの行（`overRedactConflict`）の件数。残りが代入の行（`overRedactAssign`）。 */
const KNOWN_BARE_UNIT = 26;
const KNOWN_BARE_BOUNDARY = 10;

describe('AO-027 R6: 次の行を base main より多く伏せない', () => {
  it('組み合わせの数がフィクスチャと一致する', () => {
    assert.equal(INPUTS.length, NEXT_LINE_MAIN_KEEPS_UNIT.length);
    assert.equal(INPUTS.length, NEXT_LINE_MAIN_KEEPS_BOUNDARY.length);
  });

  it('redactText: base main が次の行の目印を残す入力で、この実装も残す（base main より多く消えた件数が 0）', () => {
    const lost = INPUTS.filter((input, k) => NEXT_LINE_MAIN_KEEPS_UNIT[k] === '1' && !redactText(input).includes('KEEP'));
    assert.deepEqual(lost.filter((input) => !forcedByBase(redactTextPass, baseUnit, input)), [], '消えた次の行は、1 回目の出力に base main をかけると消えるものだけ');
    const bare = lost.filter((input) => isConflictUnit(input)).length;
    assert.equal(bare, KNOWN_BARE_UNIT, `語だけの行（overRedactConflict）の数: ${bare}`);
    assert.equal(lost.length - bare, KNOWN_LOST_UNIT - KNOWN_BARE_UNIT, `代入の行など（overRedactAssign）の数: ${lost.length - bare}`);
    assert.equal(lost.length, KNOWN_LOST_UNIT, `base main より多く消える入力の数（redactText）: ${lost.length}`);
  });

  it('返却境界: base main が次の行の目印を残す入力で、この実装も残す', () => {
    const lost = INPUTS.filter((input, k) => NEXT_LINE_MAIN_KEEPS_BOUNDARY[k] === '1' && !redactReturnedText(input).includes('KEEP'));
    assert.deepEqual(lost.filter((input) => !forcedByBase(redactReturnedTextPass, baseBoundary, input)), [], '消えた次の行は、1 回目の出力に base main をかけると消えるものだけ');
    const bare = lost.filter((input) => isConflictBoundary(input)).length;
    assert.equal(bare, KNOWN_BARE_BOUNDARY, `語だけの行（overRedactConflict）の数: ${bare}`);
    assert.equal(lost.length - bare, KNOWN_LOST_BOUNDARY - KNOWN_BARE_BOUNDARY, `代入の行など（overRedactAssign）の数: ${lost.length - bare}`);
    assert.equal(lost.length, KNOWN_LOST_BOUNDARY, `base main より多く消える入力の数（返却境界）: ${lost.length}`);
  });

  for (const input of ['--password ""\n    name=KEEP', 'password=abc""\n\tKEEP', 'password=abc""\r\n    name=KEEP', "password=''\n    name=KEEP", "password=don't\nname='KEEP'", 'password=ab"c\nname="KEEPaa"', "password=ab'c\nname='KEEP'", 'Bearer ab"c\nname="KEEP"', '--password=ab"c\r\n    name="KEEP"']) {
    it(`次の行が残る: ${JSON.stringify(input)}`, () => {
      assert.ok(redactText(input).includes('KEEP'), redactText(input));
      assert.ok(redactReturnedText(input).includes('KEEP'), redactReturnedText(input));
    });
  }

  it('値のある入力の後ろの代入の行は、base main と同じく継続行として取り込む（切り落とすのは、伏せ字だけの値の跡に限る）', () => {
    for (const input of ['password=abc\n    name=KEEP', 'Bearer abcdef\n    name=KEEP']) {
      const marker = 'KEEP';
      assert.ok(!redactText(input).includes(marker), redactText(input));
      assert.ok(!redactReturnedText(input).includes(marker), redactReturnedText(input));
    }
  });
});
