/**
 * AO-027 独立レビュー R6: 次の行を base main（`0478823`）より多く伏せない。
 * 引用値の後ろの行（`name=KEEP` 等）を、継続行（折り返し）として取り込むのは、取り込む理由のある値だけ。base main が次の行の目印を残す組み合わせ
 * （頭 6 × 値 10 × 次の行 5 × 改行 2 = 600 入力。`redaction-next-line-fixtures.ts`）で、この実装も残す（`redactText` と返却境界）。
 *
 * 実行: node --test tests/unit/redaction-next-line.test.ts
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { redactReturnedText } from '../../src/core/orchestrator/dag-runner.ts';
import { redactText, redactTextPass } from '../../src/core/redaction/redact.ts';
import { NEXT_LINE_MAIN_KEEPS_BOUNDARY, NEXT_LINE_MAIN_KEEPS_UNIT } from './redaction-next-line-fixtures.ts';

const HEADS = ['--password ', '--password=', 'password=', 'password:', 'Bearer ', 'Cookie:'];
const VALUES = ['""', "''", 'abc"z"', '"a"b', '\\"\\"', 'abc', '"abc"', 'abc\\ def', 'abc\\"xy\\"', 'aa'];
const NEXTS = ['name=KEEP', '    name=KEEP', '\tKEEP', '"KEEP"', '- KEEP'];
const EOLS = ['\n', '\r\n'];

const INPUTS: string[] = [];
for (const h of HEADS) for (const v of VALUES) for (const n of NEXTS) for (const e of EOLS) INPUTS.push(`${h}${v}${e}${n}`);

/**
 * 両立しない 1 系統（親に報告済み。dispatch.md の R6 節）: この実装が base より長く（または base が読まない値を）読んだ値のあとに、**引用符・代入ではない語だけの継続行**（`\tKEEP`）が続く入力。
 * 1 回目の出力は `K=[REDACTED]` + 改行 + `\tKEEP` になるが、これは、base main が「伏せ字 + 継続行」を 1 回目で伏せる入力（`Bearer [REDACTED]` + 改行 + `  CANARY`。R6 の H3）と同じ形で、
 * 2 回目の適用が継続行を伏せる（base の範囲を常に含める裁定に従い、H3 の漏れを優先した）。1 回目の出力がこの形になる入力だけは、次の行が base main より多く消えてよい。
 */
const isConflict = (input: string): boolean => /\[REDACTED\]\r?\n\tKEEP$/.test(redactTextPass(input));
/** 両立しない系統の入力の数（フィクスチャの組み合わせの中。増えたら、base main より多く消える入力が増えている）。 */
const KNOWN_CONFLICTS = 26;

describe('AO-027 R6: 次の行を base main より多く伏せない', () => {
  it('組み合わせの数がフィクスチャと一致する', () => {
    assert.equal(INPUTS.length, NEXT_LINE_MAIN_KEEPS_UNIT.length);
    assert.equal(INPUTS.length, NEXT_LINE_MAIN_KEEPS_BOUNDARY.length);
  });

  it('両立しない系統の入力の数が、記録した数を超えない', () => {
    const conflicts = INPUTS.filter((input, k) => NEXT_LINE_MAIN_KEEPS_UNIT[k] === '1' && isConflict(input));
    assert.ok(conflicts.length <= KNOWN_CONFLICTS, `${conflicts.length} 件（記録: ${KNOWN_CONFLICTS}）`);
  });

  it('redactText: base main が次の行の目印を残す入力で、この実装も残す（base main より多く消えた件数が 0）', () => {
    const lost = INPUTS.filter((input, k) => NEXT_LINE_MAIN_KEEPS_UNIT[k] === '1' && !isConflict(input) && !redactText(input).includes('KEEP'));
    assert.deepEqual(lost, []);
  });

  it('返却境界: base main が次の行の目印を残す入力で、この実装も残す', () => {
    const lost = INPUTS.filter((input, k) => NEXT_LINE_MAIN_KEEPS_BOUNDARY[k] === '1' && !isConflict(input) && !redactReturnedText(input).includes('KEEP'));
    assert.deepEqual(lost, []);
  });

  for (const input of ['--password ""\n    name=KEEP', '--password=abc"z"\n    name=KEEP', '--password=abc"z"\r\n    name=KEEP', "password=''\n    name=KEEP"]) {
    it(`次の行が残る: ${JSON.stringify(input)}`, () => {
      assert.ok(redactText(input).includes('KEEP'), redactText(input));
      assert.ok(redactReturnedText(input).includes('KEEP'), redactReturnedText(input));
    });
  }

  it('長い値（256 文字を超える）でも、閉じた空でない引用区画を含む値の次の行は残る', () => {
    for (const value of [`${'a'.repeat(300)}"z"`, `"a"${'b'.repeat(300)}`]) {
      for (const input of [`password=${value}\n    name=KEEP`, `--password=${value}\r\n    name=KEEP`, `Bearer ${value}\n    name=KEEP`]) {
        assert.ok(redactText(input).includes('KEEP'), JSON.stringify(input.slice(0, 40)));
        assert.ok(redactReturnedText(input).includes('KEEP'), JSON.stringify(input.slice(0, 40)));
      }
    }
  });

  it('値のある入力の後ろの代入の行は、base main と同じく継続行として取り込む（切り落とすのは、伏せ字だけの値の跡に限る）', () => {
    for (const input of ['password=abc\n    name=KEEP', 'Bearer abcdef\n    name=KEEP']) {
      const marker = 'KEEP';
      assert.ok(!redactText(input).includes(marker), redactText(input));
      assert.ok(!redactReturnedText(input).includes(marker), redactReturnedText(input));
    }
  });
});
