/**
 * AO-029（Issue #64）: 差分ファジングの断片の出現ごとの比較（`scripts/lib/occurrences.ts`。独立再レビュー R19・R20 の M1）の単体検査。
 * 出力を入力へ位置合わせし、同じ断片が複数回出る入力でも、「B より多く残す」「残る位置が入れ替わる」後退を出現ごとに検出する。曖昧な位置合わせは、保守的に扱う。
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { alignStatus, KEPT, leaksMoreThanBaseline, MASKED, occurrencesOf, remainingOf, UNKNOWN } from '../../scripts/lib/occurrences.ts';

const leaks = (input: string, output: string, baseline: string, fragment: string): boolean =>
  output !== baseline && leaksMoreThanBaseline(remainingOf(input, output, alignStatus(input, output), fragment), remainingOf(input, baseline, alignStatus(input, baseline), fragment));

describe('alignStatus: 出力を入力へ位置合わせする', () => {
  it('位置が一意なら、残った文字（1）と置換された文字（0）に分かれる', () => {
    assert.deepEqual([...alignStatus('ab SECRET cd', 'ab [REDACTED] cd')!], [1, 1, 1, 0, 0, 0, 0, 0, 0, 1, 1, 1]);
  });
  it('伏せ字がなく、出力が入力と同じなら、すべて残る。違うなら null', () => {
    assert.deepEqual([...alignStatus('abc', 'abc')!], [1, 1, 1]);
    assert.equal(alignStatus('abc', 'abd'), null);
  });
  it('曖昧な断片があっても、確定する文字は確定する（無関係な曖昧さで、位置情報全体を失わない。R20 の例 2）', () => {
    const status = alignStatus('Qc x x x x Qc', '[REDACTED] x [REDACTED] Qc')!;
    // 末尾の ` Qc` は確実に残った。先頭の `Qc` は確実に伏せた。中間の ` x ` の位置は不明
    assert.equal(status[11], KEPT);
    assert.equal(status[12], KEPT);
    assert.equal(status[0], MASKED);
    assert.equal(status[1], MASKED);
    assert.ok([...status].some((v) => v === UNKNOWN));
  });
  it('入力に伏せ字の文字列がある・先頭か末尾に当たらないときは null', () => {
    assert.equal(alignStatus('a [REDACTED] b', 'a [REDACTED] b'), null);
    assert.equal(alignStatus('ab cd', 'zz [REDACTED]'), null);
  });
});

describe('leaksMoreThanBaseline: 断片の出現ごとの比較（保守的）', () => {
  it('B より多く残す（同じ断片が 2 回出る入力で、後半を B は伏せ、AO-029 ありは残す）', () => {
    assert.equal(leaks('CANARYaZQ x CANARYaZQ', 'CANARYaZQ x CANARYaZQ', 'CANARYaZQ x [REDACTED]', 'CANARYaZQ'), true);
  });
  it('残る個数は同じで、残る位置だけが入れ替わる', () => {
    assert.equal(leaks('CANARYaZQ and CANARYaZQ', '[REDACTED] and CANARYaZQ', 'CANARYaZQ and [REDACTED]', 'CANARYaZQ'), true);
  });
  it('B と同じ出現だけを残す・A がより多く伏せるのは、後退ではない', () => {
    const input = 'CANARYaZQ and CANARYaZQ';
    assert.equal(leaks(input, 'CANARYaZQ and [REDACTED]', 'CANARYaZQ and [REDACTED]', 'CANARYaZQ'), false);
    assert.equal(leaks(input, '[REDACTED] and [REDACTED]', 'CANARYaZQ and [REDACTED]', 'CANARYaZQ'), false);
  });
  it('R20 の例 1: 入力 `Qc Qc Qc Qc`、B `Qc [REDACTED]`、A `[REDACTED] Qc [REDACTED]`（位置合わせが曖昧）は、後退（保守的に失敗）', () => {
    assert.equal(leaks('Qc Qc Qc Qc', '[REDACTED] Qc [REDACTED]', 'Qc [REDACTED]', 'Qc'), true);
  });
  it('R20 の例 2: 入力 `Qc x x x x Qc`、B `Qc [REDACTED]`、A `[REDACTED] x [REDACTED] Qc`。`Qc` の位置は確定し、A が B の伏せた末尾の `Qc` を残すので後退', () => {
    assert.equal(leaks('Qc x x x x Qc', '[REDACTED] x [REDACTED] Qc', 'Qc [REDACTED]', 'Qc'), true);
  });
  it('seed 1 の 915 番: 断片 `Qc` が `CANARYaZQcmd` の中にも、末尾の `Token　Qc` にも出る。末尾だけを残す出力を検出する', () => {
    const B = '\\';
    const input = `"token CANARYaZQcmd -v 'password=CANARYbZQ' 'KEEPba'${B}Token　Qc`;
    const baseline = `"token CANARYaZQcmd -v 'password=[REDACTED]'${B}Token　[REDACTED]`;
    assert.equal(leaks(input, `"token CANARYaZQcmd -v 'password=[REDACTED]'${B}Token　Qc`, baseline, 'Qc'), true);
    assert.equal(leaks(input, baseline, baseline, 'Qc'), false);
    assert.equal(occurrencesOf(input, 'Qc').length, 2);
  });
  it('位置合わせできない（null）ときは、出現の個数で比べる（A が B より多ければ後退）', () => {
    assert.equal(leaksMoreThanBaseline({ statuses: null, count: 3 }, { statuses: null, count: 1 }), true);
    assert.equal(leaksMoreThanBaseline({ statuses: null, count: 1 }, { statuses: null, count: 1 }), false);
  });
});
