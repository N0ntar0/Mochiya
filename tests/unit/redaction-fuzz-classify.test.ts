/**
 * AO-027 独立レビュー R12 の M3: ファザーの「伏せすぎ」の分類（`scripts/fuzz-classify.ts`）の行境界の判定。単独の CR（`\r`）・CRLF・LF を同じ行境界として扱う。
 * 実行: node --test tests/unit/redaction-fuzz-classify.test.ts
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { classifyLostKeeps, followsCliFlagOnSameLine, followsSecretOnSameLine } from '../../scripts/fuzz-classify.ts';
import { redactText as legacyRedactText } from '../../src/core/redaction/legacy-redact.ts';
import { redactTextPass } from '../../src/core/redaction/redact.ts';

const EOLS = ['\n', '\r\n', '\r'] as const;

describe('AO-027 R12 M3: ファザーの分類の行境界（LF・CRLF・単独の CR）', () => {
  it('followsCliFlagOnSameLine: 目印が、同じ物理行の秘密キーのフラグの後ろにあるときだけ真。次の物理行（LF・CRLF・CR）の目印は偽', () => {
    assert.equal(followsCliFlagOnSameLine("args='--password=don't'\\nname='KEEPaa'", 'KEEPaa'), true, 'JSON でエスケープされた改行は、同じ物理行');
    assert.equal(followsCliFlagOnSameLine('run --api_key x KEEPaa', 'KEEPaa'), true);
    for (const eol of ['\n', '\r\n', '\r']) assert.equal(followsCliFlagOnSameLine(`run --api_key x${eol}KEEPaa`, 'KEEPaa'), false, JSON.stringify(eol));
    assert.equal(followsCliFlagOnSameLine('run --verbose x KEEPaa', 'KEEPaa'), false, '秘密キーでないフラグ');
    assert.equal(followsCliFlagOnSameLine('KEEPaa --api_key x', 'KEEPaa'), false, 'フラグの前の目印');
    assert.equal(followsCliFlagOnSameLine('no flag here', 'KEEPaa'), false);
  });

  it('followsSecretOnSameLine: 目印が秘密値と同じ行にあるときだけ真。単独の CR の後ろの目印は、別の行', () => {
    for (const eol of EOLS) {
      const next = `password="CANARYaZQ Bearer ""${eol}"KEEPda`;
      assert.equal(followsSecretOnSameLine(next, 'KEEPda', ['CANARYaZQ']), false, JSON.stringify(next));
    }
    assert.equal(followsSecretOnSameLine('password="CANARYaZQ" "KEEPda', 'KEEPda', ['CANARYaZQ']), true);
    assert.equal(followsSecretOnSameLine('CANARYaZQ\r\n  KEEPda', 'KEEPda', ['CANARYaZQ']), false);
    assert.equal(followsSecretOnSameLine('x\rCANARYaZQ KEEPda', 'KEEPda', ['CANARYaZQ']), true);
  });

  // 条件 (a): base main は単独の CR を継続行の改行として扱わないので、(a) の消失は LF・CRLF のみ（条件 (c) の行の結合は単独の CR の後ろでも起きる）
  for (const eol of ['\n', '\r\n'] as const) {
    it(`許容する消失（1 回目に残り、base をかけると消える）は、語だけの行として分類する（改行 ${JSON.stringify(eol)}）`, () => {
      const input = `Bearer abc"z"${eol}    KEEPaa`;
      const refOut = legacyRedactText(input);
      assert.ok(refOut.includes('KEEPaa'));
      const kinds = classifyLostKeeps(['KEEPaa'], redactTextPass(input), refOut, legacyRedactText);
      assert.deepEqual([...kinds], ['overRedactConflict']);
    });

    it(`代入の行は、語だけの行と別に分類する（改行 ${JSON.stringify(eol)}）`, () => {
      const input = `Bearer abc"z"${eol}    name=KEEPaa`;
      const refOut = legacyRedactText(input);
      const kinds = classifyLostKeeps(['KEEPaa'], redactTextPass(input), refOut, legacyRedactText);
      assert.deepEqual([...kinds], ['overRedactAssign']);
    });
  }

  for (const eol of EOLS) {
    it(`初回から消す形は、失敗（overRedact）として分類する（改行 ${JSON.stringify(eol)}。変異: 1 回目の出力に目印がない）`, () => {
      const input = `Bearer abc"z"${eol}    KEEPaa`;
      const refOut = legacyRedactText(input);
      const mutatedFirstPass = redactTextPass(input).replace('KEEPaa', '');
      assert.deepEqual([...classifyLostKeeps(['KEEPaa'], mutatedFirstPass, refOut, legacyRedactText)], ['overRedact']);
    });
  }

  it('目印ごとの分類: 許容する目印と失敗の目印が混在するとき、失敗が 1 つでもあれば overRedact を含む', () => {
    const input = ['Bearer abc"z"', '    KEEPaa', 'password=\u3000', 'name=KEEPbb'].join('\n');
    const refOut = legacyRedactText(input);
    const first = redactTextPass(input);
    const kinds = classifyLostKeeps(['KEEPaa', 'KEEPbb'], first.replace('KEEPbb', ''), refOut, legacyRedactText);
    assert.ok(kinds.has('overRedact'), [...kinds].join());
    assert.ok(kinds.has('overRedactConflict'), [...kinds].join());
  });
});
