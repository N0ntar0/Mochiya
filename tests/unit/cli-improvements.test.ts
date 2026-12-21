/**
 * AO-029（Issue #64）: 「改善」を固定した入力の集合（`scripts/lib/cli-improvements.ts`。独立再レビュー R18 の裁定）の検査。
 * 各入力で、B（AO-029 なし）が秘密値の断片を残し、AO-029 ありは残さない。B を返す関数と入力をそのまま返す関数は、すべての組で失敗する。
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { redactReturnedText } from '../../src/core/orchestrator/dag-runner.ts';
import { redactText, withoutCliValueGrammar } from '../../src/core/redaction/redact.ts';
import { addedRowPairs, CLI_IMPROVEMENTS, improvementFailures, improvementPairs, revertAddedRows } from '../../scripts/lib/cli-improvements.ts';

const baselineText = (input: string): string => withoutCliValueGrammar(() => redactText(input));
const baselineReturned = (input: string): string => withoutCliValueGrammar(() => redactReturnedText(input));

describe('AO-029 の改善を固定した入力の集合', () => {
  it('集合の大きさ: 期待表の 19 行（CANARY 以外の断片も数える）と、ファジングで見つかった 40 件（seed 16 の 14790 番を含む）', () => {
    assert.equal(CLI_IMPROVEMENTS.length, 59);
    assert.equal(CLI_IMPROVEMENTS.filter((c) => c.source.startsWith('期待表')).length, 19);
    assert.ok(CLI_IMPROVEMENTS.some((c) => c.source.includes('14790') && c.input === '"--password "a\\" CANARYaZQ"'));
  });

  it('各入力で、B は固定した断片を残し、AO-029 ありは残さない（両経路。集合が古くなったら検知する）', () => {
    for (const c of CLI_IMPROVEMENTS) {
      for (const fragment of c.unit) {
        assert.ok(baselineText(c.input).includes(fragment), `B の redactText に残る: ${c.source} ${fragment}`);
        assert.ok(!redactText(c.input).includes(fragment), `redactText が伏せる: ${c.source} ${fragment}`);
      }
      for (const fragment of c.boundary) {
        assert.ok(baselineReturned(c.input).includes(fragment), `B の返却境界に残る: ${c.source} ${fragment}`);
        assert.ok(!redactReturnedText(c.input).includes(fragment), `返却境界が伏せる: ${c.source} ${fragment}`);
      }
    }
  });

  it('改善の維持の検査: 実装は 0 件、B を返す関数と入力をそのまま返す関数は、すべての組で失敗する', () => {
    const pairs = improvementPairs();
    assert.equal(pairs, 126);
    assert.deepEqual(improvementFailures(redactText, redactReturnedText), []);
    assert.equal(improvementFailures(baselineText, baselineReturned).length, pairs);
    assert.equal(improvementFailures((input) => input, (input) => input).length, pairs);
  });

  it('R19 の M2: 抜けていた 4 行（期待表の 4・13・23・24 行）だけを B に戻した模擬関数は、その 4 行（8 組）で失敗する', () => {
    const reverted = revertAddedRows({ unit: redactText, boundary: redactReturnedText }, { unit: baselineText, boundary: baselineReturned });
    assert.equal(addedRowPairs(), 8);
    assert.equal(improvementFailures(reverted.unit, reverted.boundary).length, 8);
  });
});
