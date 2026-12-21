/**
 * AO-029（Issue #64）: 差分ファジングの断片の出現ごとの比較（`scripts/lib/occurrences.ts`。独立再レビュー R19 の M1）の単体検査。
 * 出力を入力へ位置合わせし、同じ断片が複数回出る入力でも、「B より多く残す」「残る位置が入れ替わる」後退を出現ごとに検出する。
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { alignKept, leaksMoreThanBaseline, occurrencesOf, remainingOf } from '../../scripts/lib/occurrences.ts';

const leaks = (input: string, output: string, baseline: string, fragment: string): boolean =>
  leaksMoreThanBaseline(remainingOf(input, output, alignKept(input, output), fragment), remainingOf(input, baseline, alignKept(input, baseline), fragment));

describe('alignKept: 出力を入力へ位置合わせする', () => {
  it('伏せ字で区切った断片を、順序どおり当てはめ、残った文字を返す', () => {
    const kept = alignKept('ab SECRET cd', 'ab [REDACTED] cd')!;
    assert.deepEqual([...kept], [1, 1, 1, 0, 0, 0, 0, 0, 0, 1, 1, 1]);
  });
  it('伏せ字がなく、出力が入力と同じなら、すべて残る。違うなら null', () => {
    assert.deepEqual([...alignKept('abc', 'abc')!], [1, 1, 1]);
    assert.equal(alignKept('abc', 'abd'), null);
  });
  it('位置が一意に決まらないとき（残った断片が置換した範囲の中にも出る）は null', () => {
    // `a` が置換した範囲の中にも出る: 中間の断片 `a` の当てはめが、左と右で食い違う
    assert.equal(alignKept('xx a a a a yy', 'xx [REDACTED] a [REDACTED] yy'), null);
  });
  it('入力に伏せ字の文字列がある・先頭か末尾に当たらないときは null', () => {
    assert.equal(alignKept('a [REDACTED] b', 'a [REDACTED] b'), null);
    assert.equal(alignKept('ab cd', 'zz [REDACTED]'), null);
  });
});

describe('leaksMoreThanBaseline: 断片の出現ごとの比較', () => {
  it('B より多く残す（同じ断片が 2 回出る入力で、後半を B は伏せ、AO-029 ありは残す）', () => {
    const input = 'CANARYaZQ x CANARYaZQ';
    assert.equal(leaks(input, 'CANARYaZQ x CANARYaZQ', 'CANARYaZQ x [REDACTED]', 'CANARYaZQ'), true);
  });
  it('残る個数は同じで、残る位置だけが入れ替わる', () => {
    const input = 'CANARYaZQ Bearer CANARYaZQ';
    assert.equal(leaks(input, '[REDACTED] Bearer CANARYaZQ', 'CANARYaZQ Bearer [REDACTED]', 'CANARYaZQ'), true);
  });
  it('B と同じ出現だけを残す（B にも同じ位置が残る）なら、後退ではない', () => {
    const input = 'CANARYaZQ Bearer CANARYaZQ';
    assert.equal(leaks(input, 'CANARYaZQ Bearer [REDACTED]', 'CANARYaZQ Bearer [REDACTED]', 'CANARYaZQ'), false);
    // A がより多く伏せる（B が残す出現を、A は伏せる）のは、後退ではない
    assert.equal(leaks(input, '[REDACTED] Bearer [REDACTED]', 'CANARYaZQ Bearer [REDACTED]', 'CANARYaZQ'), false);
  });
  it('seed 1 の 915 番: 断片 `Qc` が `CANARYaZQcmd` の中にも、末尾の `Token　Qc` にも出る。末尾だけを残す出力を検出する', () => {
    const B = '\\';
    const input = `"token CANARYaZQcmd -v 'password=CANARYbZQ' 'KEEPba'${B}Token　Qc`;
    const baseline = `"token CANARYaZQcmd -v 'password=[REDACTED]'${B}Token　[REDACTED]`;
    assert.equal(leaks(input, `"token CANARYaZQcmd -v 'password=[REDACTED]'${B}Token　Qc`, baseline, 'Qc'), true);
    assert.equal(leaks(input, baseline, baseline, 'Qc'), false);
    assert.equal(occurrencesOf(input, 'Qc').length, 2);
  });
  it('位置が決まらないときは、出現の個数で比べる（個数が多ければ後退）', () => {
    const input = 'xx a a a a yy';
    assert.equal(alignKept(input, 'xx [REDACTED] a [REDACTED] yy'), null);
    // A: 3 個残す、B: 1 個（中間の `a`）残す。位置が決まらないので、個数で比べる
    assert.equal(leaks(input, 'xx a a [REDACTED] a yy', 'xx [REDACTED] a [REDACTED] yy', 'a'), true);
  });
});
