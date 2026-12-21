/**
 * AO-029（Issue #64）: 差分ファジングが許容する既知の取りこぼし K10 の判定（`scripts/lib/known-cli-miss.ts`）の単体検査。
 * 裁定済みの入力（JSON の文字列の中の閉じのない `\"`）と、その値の断片の組だけを許容し、それ以外（文脈の外・閉じ引用符の有無・別の語の断片）は許容しない。
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { readFileSync } from 'node:fs';
import { isKnownCliMiss, isKnownCliMissK17, isKnownCliMissK2 } from '../../scripts/lib/known-cli-miss.ts';
import { redactReturnedText } from '../../src/core/orchestrator/dag-runner.ts';
import { redactText } from '../../src/core/redaction/redact.ts';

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

/** dispatch.md の K2 の裁定済みの表（敵対的な生成の 3 万件・seed 1 の全 19 入力）。 */
function pinnedK2Rows(): Array<{ input: string; unit: string[]; boundary: string[] }> {
  const lines = readFileSync(new URL('../../docs/research/dispatch.md', import.meta.url), 'utf8').split('\n');
  const start = lines.findIndex((line) => line.startsWith('**K2（区画の判定が誤る形'));
  assert.ok(start !== -1, 'dispatch.md に K2 の表がある');
  const rows: Array<{ input: string; unit: string[]; boundary: string[] }> = [];
  let first = start;
  while (first < lines.length && !lines[first]!.startsWith('| `')) first += 1;
  for (let i = first; i < lines.length && lines[i]!.startsWith('| `'); i += 1) {
    const cells = lines[i]!.split(/(?<!\\)\|/).map((cell) => cell.trim());
    const input = JSON.parse(/^`(.*)`$/.exec(cells[1]!)![1]!) as string;
    const tokens = (cell: string): string[] => cell.match(/CAN[0-9A-Z]*Z/g) ?? [];
    rows.push({ input, unit: tokens(cells[4]!), boundary: tokens(cells[5]!) });
  }
  return rows;
}

describe('K2 の判定（isKnownCliMissK2）: 構造の定義と、dispatch.md の裁定済みの表（19 入力）', () => {
  it('裁定済みの表の全入力（単一行の 12 入力）の残留断片は、構造の定義に当たる（両経路）', () => {
    const rows = pinnedK2Rows();
    assert.equal(rows.length, 19);
    let checked = 0;
    for (const row of rows) {
      if (/[\r\n]/.test(row.input)) continue; // 物理改行を含む入力は、AO-029 なし（B）に固定される。絶対判定の対象外
      for (const fragment of new Set([...row.unit, ...row.boundary])) {
        assert.ok(isKnownCliMissK2(row.input, fragment), `${JSON.stringify(row.input)} の ${fragment}`);
        checked += 1;
      }
    }
    assert.ok(checked >= 12, `照合した組: ${checked}`);
  });

  it('裁定済みの表の残留断片は、この実装の出力に実際に残る（表が古くなったら検知する）', () => {
    for (const row of pinnedK2Rows()) {
      if (/[\r\n]/.test(row.input)) continue;
      for (const fragment of row.unit) assert.ok(redactText(row.input).includes(fragment), `redactText ${JSON.stringify(row.input)} の ${fragment}`);
      for (const fragment of row.boundary) assert.ok(redactReturnedText(row.input).includes(fragment), `返却境界 ${JSON.stringify(row.input)} の ${fragment}`);
    }
  });

  it('K2 でない漏れは許容しない（閉じより前の断片・開き引用符のない入力・閉じのない入力）', () => {
    assert.ok(!isKnownCliMissK2('"--password=CANARYaZQ x" tail', 'CANARYa'), '閉じより前の値そのもの');
    assert.ok(!isKnownCliMissK2('--password=abc" CANARYaZQ"', 'CANARYa'), '開き引用符がない');
    assert.ok(!isKnownCliMissK2('"--password=abc CANARYaZQ', 'CANARYa'), '閉じがない');
    assert.ok(!isKnownCliMissK2('run --password abc CANARYaZQ', 'CANARYa'), '引用符がない');
    assert.ok(!isKnownCliMissK2('"--password=abc" tail', 'CANARYa'), '入力にない断片');
    assert.equal(isKnownCliMissK2(`"--password 'CANARYaZQ'" CANARYbZQ ''CANARYcZQ' '`, 'CANARYa'), false);
    assert.equal(isKnownCliMissK2('"--password=abc" --token CANARYaZQ', 'CANARYa'), false);
    assert.equal(isKnownCliMissK2('"--password=abc" --token CANARYaZQ"', 'CANARYa'), false);
    assert.equal(isKnownCliMissK2('word"--password=abc" CANARYaZQ"', 'CANARYa'), false);
    assert.ok(isKnownCliMissK2('"--password=abc" CANARYaZQ"', 'CANARYa'), '閉じの後ろ');
    // 独立再レビュー R17 の M1: 値の先頭を囲む引用符を閉じと誤認しない・リテラルのバックスラッシュ + t の後ろのフラグを見落とさない
    assert.equal(isKnownCliMissK2(`cmd '--access.token='CANARYaZQ" CANARYbZQ' CANARYcZQ tail`, 'CANARYa'), false, '`=` の直後の `\'` は値を囲む引用符（閉じではない）');
    assert.equal(isKnownCliMissK2(`cmd '--access.token='CANARYaZQ" CANARYbZQ' CANARYcZQ tail`, 'CANARYc'), true, '値を囲む引用符が閉じたあとの語');
    assert.equal(isKnownCliMissK2('"--password=abc" --token\\tCANARYaZQ"', 'CANARYa'), false, 'リテラルの `\\t` の後ろの `--token` の値');
    assert.equal(isKnownCliMissK2('"--password=abc" --token\\tCANARYaZQ"', 'CANARYa'), false);
  });
});

describe('K17 の判定（isKnownCliMissK17）: 生成した JSON エスケープ空白の 4 つの形の、値の語の断片だけ', () => {
  const B = '\\';
  it('許容する形', () => {
    assert.ok(isKnownCliMissK17(`run --api_key${B}fCANARYaZQ`, 'CANARYa'));
    assert.ok(isKnownCliMissK17(`run --api_key${B}u000bCANARYaZQ KEEP`, 'aZQ'));
    assert.ok(isKnownCliMissK17(`x${B}f--api_key CANARYaZQ KEEP`, 'CANARYa'));
    assert.ok(isKnownCliMissK17(`{"cmd":"cmd${B}t${B}"--password=abc CANARYaZQ${B}" KEEP"}`, 'CANARYa'));
    assert.ok(isKnownCliMissK17(`{"cmd":"[${B}"--password${B}",${B}t${B}"CANARYaZQ${B}"]"}`, 'aZQ'));
  });
  it('許容しない形（区切りでない文字・別の語の断片・形の外）', () => {
    assert.ok(!isKnownCliMissK17(`run --api_key${B}qCANARYaZQ`, 'CANARYa'));
    assert.ok(!isKnownCliMissK17(`run --api_key${B}u0041CANARYaZQ`, 'CANARYa'));
    assert.ok(!isKnownCliMissK17(`run --api_key${B}fCANARYaZQ other CANARYbZQ`, 'CANARYb'));
    assert.ok(!isKnownCliMissK17('run --api_key CANARYaZQ', 'CANARYa'));
    assert.ok(!isKnownCliMissK17(`run --verbose${B}fCANARYaZQ`, 'CANARYa'));
    assert.ok(!isKnownCliMissK17(`run --api_key${B}fCANARYaZQ`, ''));
    // 独立再レビュー R17 の L1: 閉じ引用符のない形は許容しない
    assert.ok(!isKnownCliMissK17('\t"--password=abc CANARYaZQ', 'CANARYa'));
    assert.ok(!isKnownCliMissK17(`{"cmd":"cmd${B}t${B}"--password=abc CANARYaZQ KEEP"}`, 'CANARYa'), '閉じ引用符（`\\"`）が値の語の直後にない');
    assert.ok(!isKnownCliMissK17(`{"cmd":"[${B}"--password${B}",${B}t${B}"CANARYaZQ]"}`, 'aZQ'), '閉じ引用符がない（argv の要素）');
  });
});
