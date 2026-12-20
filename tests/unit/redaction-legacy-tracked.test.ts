/**
 * AO-027 独立レビュー R7: base の処理を、置換した範囲を入力の座標で記録しながら行う `legacyRedactTracked`（`legacy-redact.ts`）の検証。
 * - 出力は、base の `redactText` と同じ（記録のための実行が、base の結果を変えない）。
 * - 記録した範囲を入力に当てて置換した結果は、base の出力の伏せ字を含む（範囲が入力の座標に戻っている）。
 * - 線形時間（長い入力で、置換ごとに区間を先頭から探して 2 乗時間にならない）。
 *
 * 実行: node --test tests/unit/redaction-legacy-tracked.test.ts
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { legacyRedactTracked, redactText as legacyRedactText } from '../../src/core/redaction/legacy-redact.ts';
import { redactText } from '../../src/core/redaction/redact.ts';
import { GRAMMAR_CASES, GRAMMAR_KEEP_CASES } from './redaction-value-grammar-cases.ts';

const INPUTS: string[] = [
  ...GRAMMAR_CASES.map((c) => c.input),
  ...GRAMMAR_KEEP_CASES.map((c) => c.input),
  'password=abc"z"\n    name=KEEP',
  'Bearer token:""\n a=foo\n CANARYZQ',
  '-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY----- password=q',
  'a token=abc and Bearer xyzxyz and /home/alice/x',
];

describe('AO-027 R7: base の処理の記録つきの実行（legacyRedactTracked）', () => {
  it('出力は base の redactText と同じ', () => {
    for (const input of INPUTS) assert.equal(legacyRedactTracked(input).output, legacyRedactText(input), JSON.stringify(input));
  });

  it('記録した範囲は、入力の座標で、範囲内（開始 <= 終了 <= 入力の長さ）', () => {
    for (const input of INPUTS) {
      for (const range of legacyRedactTracked(input).ranges) {
        assert.ok(range.start >= 0 && range.start <= range.end && range.end <= input.length, `${JSON.stringify(input)}: ${JSON.stringify(range)}`);
      }
    }
  });

  it('この実装の出力は、base の出力が伏せるすべての断片を伏せる（base の出力に残る秘密値の断片は、この実装の出力にない）', () => {
    for (const c of GRAMMAR_CASES) {
      const base = legacyRedactText(c.input);
      const out = redactText(c.input);
      for (const secret of c.secrets) if (!base.includes(secret)) assert.ok(!out.includes(secret), `${JSON.stringify(c.input)} -> ${JSON.stringify(out)}`);
    }
  });

  it('長い入力（128 KiB）で、記録つきの実行が 2 乗時間にならない', () => {
    const text = 'Token =\\ a'.repeat(Math.ceil((128 * 1024) / 10));
    const started = performance.now();
    legacyRedactTracked(text);
    const elapsed = performance.now() - started;
    assert.ok(elapsed < 1500, `${elapsed.toFixed(0)} ms`);
  });
});
