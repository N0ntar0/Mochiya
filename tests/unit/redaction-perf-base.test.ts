/**
 * AO-027 独立レビュー R13 の M1: 性能の比較元（`scripts/perf-base/`。base main `0478823` の処理を改変せずに写したもの）の出力が、追跡版の base（`legacy-redact.ts` / `legacy-returned.ts`。
 * 範囲を記録する・R12 の最適化が入る）の出力と一致すること。比較元が、実際の base と同じ処理であることの確認（性能の比 `scripts/perf-ratio-redaction.ts` の信頼性）。
 *
 * 実行: node --test tests/unit/redaction-perf-base.test.ts
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { redactReturnedText as baseRedactReturnedText } from '../../scripts/perf-base/base-returned.ts';
import { redactText as baseRedactText } from '../../scripts/perf-base/base-redact.ts';
import { legacyRedactTracked, redactText as legacyRedactText } from '../../src/core/redaction/legacy-redact.ts';
import { legacyRedactReturnedTracked } from '../../src/core/redaction/legacy-returned.ts';
import { CLI_DEFERRED_CASES, GRAMMAR_CASES, GRAMMAR_KEEP_CASES, KEY_SCHEME_CONTINUATION_CASES, MULTILINE_DEFERRED_CASES } from './redaction-value-grammar-cases.ts';

const HEADS = ['--password ', '--password=', 'password=', 'password:', 'Bearer ', 'Cookie:', 'Authorization:', '"secret": ', 'Basic ', 'Token '];
const VALUES = ['""', "''", 'abc"z"', '"a"b', 'abc', '"abc"', 'abc\\ def', 'ab"c', "ab'c", 'x', '', 'a b c'];
const NEXTS = ['name=KEEP', '    KEEP', 'KEEP', '"KEEP"', '\tKEEP'];
const MATRIX: string[] = [];
for (const h of HEADS) for (const v of VALUES) for (const n of NEXTS) for (const e of ['\n', '\r\n', '\r']) MATRIX.push(`${h}${v}${e}${n}`);

const INPUTS: string[] = [
  ...GRAMMAR_CASES.map((c) => c.input),
  ...GRAMMAR_KEEP_CASES.map((c) => c.input),
  ...KEY_SCHEME_CONTINUATION_CASES.map((c) => c.input),
  ...CLI_DEFERRED_CASES.map((c) => c.input),
  ...MULTILINE_DEFERRED_CASES.map((c) => c.input),
  ...MATRIX,
  'src/module1.ts src/module2.ts renewkeyring.config.json',
  'Basic x\nBearer a\nToken b\n'.repeat(50),
  'eyAiYWxnIjoiSFMyNTYifQ.eyJhIjoxfQ.SIG123 build ghp_' + 'A1b2C3d4'.repeat(4) + ' a@b.example /home/alice/x C:\\Users\\Jane Doe\\x',
];

describe('AO-027 R13: 性能の比較元（scripts/perf-base/）は、追跡版の base と同じ出力', () => {
  it('redactText: 比較元の出力が、追跡版（legacy-redact.ts）の出力と一致する', () => {
    for (const input of INPUTS) assert.equal(baseRedactText(input), legacyRedactText(input), JSON.stringify(input));
  });

  it('redactText: 比較元の出力が、範囲を記録する追跡関数（legacyRedactTracked）の出力とも一致する', () => {
    for (const input of INPUTS) assert.equal(baseRedactText(input), legacyRedactTracked(input).output, JSON.stringify(input));
  });

  it('返却処理: 比較元の出力が、追跡版（legacyRedactReturnedTracked）の出力と一致する', () => {
    for (const input of INPUTS) assert.equal(baseRedactReturnedText(input), legacyRedactReturnedTracked(input).output, JSON.stringify(input));
  });

  it('入力の数が十分にある（回帰入力・行列・複合）', () => {
    assert.ok(INPUTS.length > 1500, String(INPUTS.length));
  });
});
