/**
 * AO-027 独立レビュー R8（M1）: 返却境界の語の判定の共有。
 * `redactReturnedText` は、語の判定を「base の判定（`legacyHasEmbeddedSecret`）∪ AO-027 の規則だけの判定（`hasEmbeddedSecretBeyondBase`）」で求める（同じ語の接尾辞ごとの `redactText` を重ねて検査しない）。
 * この分解が、元の定義（共通の `redactText` で語と各接尾辞を検査する `hasEmbeddedSecret`）と同じ判定になることを、語の集まりで確かめる。
 *
 * 実行: node --test tests/unit/redaction-returned-verdict.test.ts
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { hasEmbeddedSecret, hasEmbeddedSecretBeyondBase, redactReturnedText } from '../../src/core/orchestrator/dag-runner.ts';
import { hasEmbeddedSecret as legacyHasEmbeddedSecret, isRegexSpaceCode, isShortAlnumWord } from '../../src/core/redaction/legacy-returned.ts';
import { GRAMMAR_CASES, GRAMMAR_KEEP_CASES } from './redaction-value-grammar-cases.ts';

const ATOMS = ['a', 'Z', '7', '_', '-', '.', '/', ':', '=', '@', '"', "'", '\\', '`', 'token', 'password', 'Bearer', 'sk-', 'ghp_', 'eyJ', '%', ',', '[REDACTED]'];

function* generatedWords(count: number): Generator<string> {
  let seed = 20260101;
  const next = (): number => (seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296;
  for (let i = 0; i < count; i += 1) {
    const length = 1 + Math.floor(next() * 7);
    let word = '';
    for (let k = 0; k < length; k += 1) word += ATOMS[Math.floor(next() * ATOMS.length)]!;
    yield word;
  }
}

describe('AO-027 R8: 返却境界の語の判定（base の判定 ∪ AO-027 だけの判定）', () => {
  it('元の定義（hasEmbeddedSecret）と同じ判定になる（文法の入力の語・ファイル名・生成した語）', () => {
    const words = new Set<string>();
    for (const c of [...GRAMMAR_CASES, ...GRAMMAR_KEEP_CASES]) for (const w of c.input.split(/\s+/)) if (w !== '') words.add(w);
    for (let i = 0; i < 300; i += 1) words.add(`src/module${i}.ts`);
    for (const w of generatedWords(20000)) words.add(w);
    let secrets = 0;
    for (const word of words) {
      const whole = hasEmbeddedSecret(word);
      const split = legacyHasEmbeddedSecret(word) || hasEmbeddedSecretBeyondBase(word);
      if (whole) secrets += 1;
      assert.equal(split, whole, JSON.stringify(word));
    }
    assert.ok(secrets > 100, `秘密値と判定される語が十分にある（${secrets}）`);
  });

  it('R9 の M3: JWT に似た普通のファイル名・単語（`ewk` / `ewo` / `ew0` / `eyA` を含む）は、返却境界で伏せない', () => {
    for (const name of ['renewkeyring.config.json', 'renewkeyring.config.ts', 'ewkeyring.config.json', 'src/renewkeyring.config.json', 'newKeyStore.eyAbcdef.ghi.json', 'crewoperator.settings.yaml', 'renew0token.config.local', 'docs/renewkeyring.config.md', '"renewkeyring.config.json"', 'renewkeyring.config.json:42', 'renewkeyring.config.json:42:7', 'renewkeyring.config.json,', '(renewkeyring.config.json).', "'renewkeyring.config.ts';"]) {
      assert.equal(redactReturnedText(name), name, name);
      assert.equal(hasEmbeddedSecret(name), false, name);
    }
  });

  it('R9 の M3: JSON の空白を挟むヘッダーの形式（eyA / ewk / ewo / ew0）の JWT は、返却境界で伏せる（検出力を落とさない）', () => {
    for (const prefix of ['eyAiYWxnIjoiSFMyNTYifQ', 'ewkiYWxnIjoiSFMyNTYifQ', 'ewoiYWxnIjoiSFMyNTYifQ', 'ew0iYWxnIjoiSFMyNTYifQ']) {
      const jwt = `${prefix}.eyJhIjoxfQ.SIGNATURE0123456789`;
      assert.ok(!redactReturnedText(`token ${jwt}`).includes('SIGNATURE'), prefix);
      assert.ok(!redactReturnedText(`build${jwt}`).includes('SIGNATURE'), `build${prefix}`);
      assert.equal(hasEmbeddedSecret(jwt), true, prefix);
    }
  });

  it('R12 の M2: 語の切り出しの補助が、元の定義と一致する（`isRegexSpaceCode` は `/\\s/` と全コード単位で一致、`isShortAlnumWord` が真の語は秘密値にならない）', () => {
    for (let code = 0; code <= 0xffff; code += 1) assert.equal(isRegexSpaceCode(code), /\s/.test(String.fromCharCode(code)), `U+${code.toString(16)}`);
    let seed = 987654;
    const next = (): number => (seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296;
    const alphabet = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
    for (let i = 0; i < 100000; i += 1) {
      const length = 1 + Math.floor(next() * 15);
      let word = '';
      for (let k = 0; k < length; k += 1) word += alphabet[Math.floor(next() * alphabet.length)];
      assert.equal(isShortAlnumWord(word, 0, word.length), true, word);
      assert.equal(hasEmbeddedSecret(word), false, word);
    }
    for (const word of ['AKIA' + '0'.repeat(12), 'Bearer', 'sk', 'password', 'token', 'Basic', 'x', 'eyJhbGciOiJIUzI1NiJ9', '0123456789abcdef']) {
      if (isShortAlnumWord(word, 0, word.length)) assert.equal(hasEmbeddedSecret(word), false, word);
    }
    assert.equal(isShortAlnumWord('a-b', 0, 3), false);
    assert.equal(isShortAlnumWord('a'.repeat(16), 0, 16), false);
  });

  it('異なるファイル名が多い入力（正常入力）の出力は、入力と同じ', () => {
    const text = Array.from({ length: 2000 }, (_, i) => `src/module${i}.ts`).join('\n');
    assert.equal(hasEmbeddedSecretBeyondBase('src/module1.ts'), false);
    assert.equal(hasEmbeddedSecret('src/module1.ts'), false);
    // 全文を返却境界に通し、出力が入力と一致すること（R11 の L3）
    assert.equal(redactReturnedText(text), text);
  });
});
