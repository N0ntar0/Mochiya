/**
 * AO-027 独立レビュー R6: 次の行を base main（`0478823`）より多く伏せない。
 * 引用値の後ろの行（`name=KEEP` 等）を、継続行（折り返し）として取り込むのは、取り込む理由のある値だけ。base main が次の行の目印を残す組み合わせ
 * （頭 6 × 値 7 × 次の行 5 × 改行 2 = 420 入力。`redaction-next-line-fixtures.ts`）で、この実装も残す（`redactText` と返却境界）。
 *
 * 実行: node --test tests/unit/redaction-next-line.test.ts
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { redactReturnedText } from '../../src/core/orchestrator/dag-runner.ts';
import { redactText } from '../../src/core/redaction/redact.ts';
import { NEXT_LINE_MAIN_KEEPS_BOUNDARY, NEXT_LINE_MAIN_KEEPS_UNIT } from './redaction-next-line-fixtures.ts';

const HEADS = ['--password ', '--password=', 'password=', 'password:', 'Bearer ', 'Cookie:'];
const VALUES = ['""', "''", 'abc"z"', '"a"b', '\\"\\"', 'abc', '"abc"'];
const NEXTS = ['name=KEEP', '    name=KEEP', '\tKEEP', '"KEEP"', '- KEEP'];
const EOLS = ['\n', '\r\n'];

const INPUTS: string[] = [];
for (const h of HEADS) for (const v of VALUES) for (const n of NEXTS) for (const e of EOLS) INPUTS.push(`${h}${v}${e}${n}`);

describe('AO-027 R6: 次の行を base main より多く伏せない', () => {
  it('組み合わせの数がフィクスチャと一致する', () => {
    assert.equal(INPUTS.length, NEXT_LINE_MAIN_KEEPS_UNIT.length);
    assert.equal(INPUTS.length, NEXT_LINE_MAIN_KEEPS_BOUNDARY.length);
  });

  it('redactText: base main が次の行の目印を残す入力で、この実装も残す（base main より多く消えた件数が 0）', () => {
    const lost = INPUTS.filter((input, k) => NEXT_LINE_MAIN_KEEPS_UNIT[k] === '1' && !redactText(input).includes('KEEP'));
    assert.deepEqual(lost, []);
  });

  it('返却境界: base main が次の行の目印を残す入力で、この実装も残す', () => {
    const lost = INPUTS.filter((input, k) => NEXT_LINE_MAIN_KEEPS_BOUNDARY[k] === '1' && !redactReturnedText(input).includes('KEEP'));
    assert.deepEqual(lost, []);
  });

  for (const input of ['--password ""\n    name=KEEP', '--password=abc"z"\n    name=KEEP', '--password=abc"z"\r\n\tKEEP', "password=''\n    name=KEEP"]) {
    it(`次の行が残る: ${JSON.stringify(input)}`, () => {
      assert.ok(redactText(input).includes('KEEP'), redactText(input));
      assert.ok(redactReturnedText(input).includes('KEEP'), redactReturnedText(input));
    });
  }

  it('長い値（256 文字を超える）でも、閉じた空でない引用区画を含む値の次の行は残る', () => {
    for (const value of [`${'a'.repeat(300)}"z"`, `"a"${'b'.repeat(300)}`]) {
      for (const input of [`password=${value}\n    name=KEEP`, `--password=${value}\r\n\tKEEP`, `Bearer ${value}\n    KEEP`]) {
        assert.ok(redactText(input).includes('KEEP'), JSON.stringify(input.slice(0, 40)));
        assert.ok(redactReturnedText(input).includes('KEEP'), JSON.stringify(input.slice(0, 40)));
      }
    }
  });
});
