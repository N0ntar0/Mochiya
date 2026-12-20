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

const INPUTS: string[] = [];
for (const h of HEADS) for (const v of VALUES) for (const n of NEXTS) for (const e of EOLS) INPUTS.push(`${h}${v}${e}${n}`);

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
/**
 * 閉じない引用の継続（`unclosedQuoteContinuation`。親の裁定。R9）: R1 の設計として許容する、初回から次の行を取り込む形。閉じていない引用符を含む値は、行をまたいで続く可能性があり、
 * 漏れを防ぐ側を優先する。機械的な条件: **値の行に閉じていない引用符（エスケープされていない `"` または `\'` が奇数個）があり、かつ次の行が、インデント付きの語だけの行（代入の行を除く）、または引用符で始まる行**。
 * 黙って除外せず、許容する形として明示的に固定し、件数を経路ごとに固定する（将来この範囲が広がったら、件数が変わって気づく）。
 */
const hasUnclosedQuote = (line: string): boolean => {
  let doubles = 0;
  let singles = 0;
  for (let i = 0; i < line.length; i += 1) {
    if (line[i] === '\\') {
      i += 1;
      continue;
    }
    if (line[i] === '"') doubles += 1;
    else if (line[i] === "'") singles += 1;
  }
  return doubles % 2 === 1 || singles % 2 === 1;
};
const unclosedQuoteContinuation = (input: string): boolean => {
  const [first = '', next = ''] = input.split(/\r?\n/);
  const indentedWordLine = /^[ \t]+\S+[ \t]*$/.test(next) && !/^[ \t]*[A-Za-z_][A-Za-z0-9_.-]*=[^=\s]/.test(next);
  return hasUnclosedQuote(first) && (indentedWordLine || /^["']/.test(next));
};
/** 経路ごとの、base main より多く消える入力の数（フィクスチャの組み合わせの中）。増えたら、base main より多く消える入力が増えている。 */
const KNOWN_LOST_UNIT = 82;
const KNOWN_LOST_BOUNDARY = 42;
/** そのうち、閉じない引用の継続（`unclosedQuoteContinuation`）の件数。 */
const KNOWN_UNCLOSED_UNIT = 18;
const KNOWN_UNCLOSED_BOUNDARY = 18;
/** 残りのうち、語だけの行（`overRedactConflict`）の件数。その残りが代入の行（`overRedactAssign`）。 */
const KNOWN_BARE_UNIT = 26;
const KNOWN_BARE_BOUNDARY = 10;

describe('AO-027 R6: 次の行を base main より多く伏せない', () => {
  it('組み合わせの数がフィクスチャと一致する', () => {
    assert.equal(INPUTS.length, NEXT_LINE_MAIN_KEEPS_UNIT.length);
    assert.equal(INPUTS.length, NEXT_LINE_MAIN_KEEPS_BOUNDARY.length);
  });

  it('redactText: base main が次の行の目印を残す入力で、この実装も残す（base main より多く消えた件数が 0）', () => {
    const lost = INPUTS.filter((input, k) => NEXT_LINE_MAIN_KEEPS_UNIT[k] === '1' && !redactText(input).includes('KEEP'));
    const unclosed = lost.filter(unclosedQuoteContinuation);
    assert.equal(unclosed.length, KNOWN_UNCLOSED_UNIT, `閉じない引用の継続（unclosedQuoteContinuation）の数: ${unclosed.length}`);
    const rest = lost.filter((input) => !unclosedQuoteContinuation(input));
    assert.deepEqual(rest.filter((input) => !forcedByBase(redactTextPass, baseUnit, input)), [], '消えた次の行は、閉じない引用の継続でなければ、1 回目に残り、base main をかけると消えるものだけ');
    const bare = rest.filter((input) => isConflictUnit(input)).length;
    assert.equal(bare, KNOWN_BARE_UNIT, `語だけの行（overRedactConflict）の数: ${bare}`);
    assert.equal(rest.length - bare, KNOWN_LOST_UNIT - KNOWN_UNCLOSED_UNIT - KNOWN_BARE_UNIT, `代入の行など（overRedactAssign）の数: ${rest.length - bare}`);
    assert.equal(lost.length, KNOWN_LOST_UNIT, `base main より多く消える入力の数（redactText）: ${lost.length}`);
  });

  it('返却境界: base main が次の行の目印を残す入力で、この実装も残す', () => {
    const lost = INPUTS.filter((input, k) => NEXT_LINE_MAIN_KEEPS_BOUNDARY[k] === '1' && !redactReturnedText(input).includes('KEEP'));
    const unclosed = lost.filter(unclosedQuoteContinuation);
    assert.equal(unclosed.length, KNOWN_UNCLOSED_BOUNDARY, `閉じない引用の継続（unclosedQuoteContinuation）の数: ${unclosed.length}`);
    const rest = lost.filter((input) => !unclosedQuoteContinuation(input));
    assert.deepEqual(rest.filter((input) => !forcedByBase(redactReturnedTextPass, baseBoundary, input)), [], '消えた次の行は、閉じない引用の継続でなければ、1 回目に残り、base main をかけると消えるものだけ');
    const bare = rest.filter((input) => isConflictBoundary(input)).length;
    assert.equal(bare, KNOWN_BARE_BOUNDARY, `語だけの行（overRedactConflict）の数: ${bare}`);
    assert.equal(rest.length - bare, KNOWN_LOST_BOUNDARY - KNOWN_UNCLOSED_BOUNDARY - KNOWN_BARE_BOUNDARY, `代入の行など（overRedactAssign）の数: ${rest.length - bare}`);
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
