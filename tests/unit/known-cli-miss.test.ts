/**
 * AO-029（Issue #64）: 差分ファジングが許容する既知の取りこぼし K10 の判定（`scripts/lib/known-cli-miss.ts`）の単体検査。
 * 裁定済みの入力（JSON の文字列の中の閉じのない `\"`）と、その値の断片の組だけを許容し、それ以外（文脈の外・閉じ引用符の有無・別の語の断片）は許容しない。
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { isKnownCliMiss } from '../../scripts/lib/known-cli-miss.ts';

const B = '\\';
const wrapJson = (s: string, depth: number): string => {
  let x = s;
  for (let i = 0; i < depth; i += 1) x = JSON.stringify(x).slice(1, -1);
  return x;
};
const K10 = `{"cmd":"--password abc${B}" CANARYaZQ"}`;

describe('K10 の許容判定（isKnownCliMiss）', () => {
  it('裁定済みの形（JSON の文字列の中の閉じのない `\\"`）と、値の語の断片は許容する（深さ 0〜3 で包んでも）', () => {
    for (let depth = 0; depth <= 3; depth += 1) {
      const input = wrapJson(K10, depth);
      for (const fragment of ['CANARYa', 'aZQ', 'CANARYaZQ']) assert.ok(isKnownCliMiss(input, fragment), `深さ ${depth} ${fragment}: ${input}`);
    }
    assert.ok(isKnownCliMiss(`cmd ${K10} tail`, 'aZQ'), '前後の文脈があっても、部品の中の値の断片');
  });

  it('JSON の文字列の外（`{"cmd":"` で囲まれない）の `\\"` + 値は許容しない', () => {
    assert.ok(!isKnownCliMiss(`run --password abc${B}" CANARYaZQ`, 'CANARYa'));
    assert.ok(!isKnownCliMiss(`run --password abc${B}" CANARYaZQ`, 'aZQ'));
  });

  it('閉じ引用符のない・別の閉じ方の形は許容しない（`… 値\\"`・`{"cmd":"…` で閉じない）', () => {
    assert.ok(!isKnownCliMiss(`run --password abc${B}" CANARYaZQ${B}"`, 'CANARYa'));
    assert.ok(!isKnownCliMiss(`{"cmd":"--password abc${B}" CANARYaZQ`, 'CANARYa'));
    assert.ok(!isKnownCliMiss(`{"cmd":"--password abc${B}" CANARYaZQ${B}"}`, 'CANARYa'));
  });

  it('値の語に含まれない断片・別の部品の断片・深さの合わないバックスラッシュの個数は許容しない', () => {
    assert.ok(!isKnownCliMiss(K10, 'CANARYb'));
    assert.ok(!isKnownCliMiss(`${K10} other CANARYbZQ`, 'CANARYb'));
    assert.ok(!isKnownCliMiss(`{"cmd":"--password abc${B}${B}${B}" CANARYaZQ"}`, 'CANARYa'), '`\\"` のバックスラッシュの個数が深さ 0 と合わない');
    assert.ok(!isKnownCliMiss(K10, ''));
    // 値の語の後ろに別の語が続く形（閉じ `"}` の前に空白）は、組にない
    assert.ok(!isKnownCliMiss(`{"cmd":"--password abc${B}" CANARYaZQ tail"}`, 'CANARYa'));
  });
});
