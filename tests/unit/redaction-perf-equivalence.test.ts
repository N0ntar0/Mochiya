/**
 * AO-028（Issue #62）: 伏せ字処理の最適化が、出力を 1 文字も変えないことの単体の確認。
 * 最適化した部品ごとに、元の定義（正規表現・省かない手順）と同じ結果になることを、無作為な入力（再現できる乱数列）で確かめる。
 * 全体の出力の一致は、`node scripts/fuzz-redaction-vs-main.ts --same-as <ref>`（最適化の前の実装との差分ファジング）で確かめ、結果を dispatch.md に記録する。
 *
 * 実行: node --test tests/unit/redaction-perf-equivalence.test.ts
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { hasEmbeddedSecret, hasEmbeddedSecretBeyondBase, hasEmbeddedSecretBeyondBaseUnpruned, hasEmbeddedSecretUnpruned } from '../../src/core/orchestrator/dag-runner.ts';
import {
  collectKeyValueRangesForCheck as legacyCollectKeyValueRangesForCheck,
  EXISTING_MARKER,
  existingMarkerSpans,
  isRegexSpaceCode,
  isUnquotedAuthSchemeAt,
  legacyRedactTracked,
  mightBeSensitiveKey,
  schemeWordLengthAt,
  unquotedAuthValueEnd,
} from '../../src/core/redaction/legacy-redact.ts';
import { hasEmbeddedSecret as legacyHasEmbeddedSecret, hasEmbeddedSecretUnpruned as legacyHasEmbeddedSecretUnpruned, lastSuffixToScan, legacyRedactReturnedTracked } from '../../src/core/redaction/legacy-returned.ts';
import type { ExtraRangeCollector } from '../../src/core/redaction/redact.ts';
import { AUTH_SCHEME_WORD, collectKeyValueRangesForCheck, firstGreaterOrEqual, isGapCode, isSensitiveTextKey, redactComposed, redactComposedPass, redactTextPass, redactTextWithPassLimit } from '../../src/core/redaction/redact.ts';

/** 再現できる乱数列（mulberry32）。 */
function makeRng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick<T>(rng: () => number, items: readonly T[]): T {
  return items[Math.floor(rng() * items.length)] as T;
}

function randomText(rng: () => number, pieces: readonly string[], maxPieces: number): string {
  const count = 1 + Math.floor(rng() * maxPieces);
  let out = '';
  for (let k = 0; k < count; k += 1) out += pick(rng, pieces);
  return out;
}

const SCHEME_PIECES = ['Bearer', 'bearer', 'BEARER', 'Basic', 'BASIC', 'basic', 'Token', 'TOKEN', 'token', 'tokeN', 'Bear', 'Bearers', 'Tok', 'x', 'a1', ' ', '\t', '\u000b', '\f', '\u0085', ' ', '᠎', '​', '⁠', '　', '﻿', '\n', '"', "'", ':', '=', 'ſ', 'K', 'İ', 'ı'];

describe('AO-028: 認証スキームの語の探索（schemeWordLengthAt）が、正規表現と同じ一致を返す', () => {
  const legacyPattern = /(bearer|basic|token)([ \t]+)/gi;
  /** 正規表現の一致を `[index, 語の長さ, 空白の終わり]` の列にしたもの。 */
  const viaRegex = (pattern: RegExp, text: string): Array<[number, number, number]> => [...text.matchAll(new RegExp(pattern.source, pattern.flags))].map((m) => [m.index, m[1]!.length, m.index + m[0].length]);
  /** `schemeWordLengthAt` と空白の判定で、重ならない一致を順に求める（`collectAuthSchemeRanges` と同じ手順）。 */
  const viaScan = (text: string, isGap: (code: number) => boolean): Array<[number, number, number]> => {
    const found: Array<[number, number, number]> = [];
    for (let at = 0; at < text.length; ) {
      const length = schemeWordLengthAt(text, at);
      if (length === 0) {
        at += 1;
        continue;
      }
      let gapEnd = at + length;
      while (gapEnd < text.length && isGap(text.charCodeAt(gapEnd))) gapEnd += 1;
      if (gapEnd === at + length) {
        at += 1;
        continue;
      }
      found.push([at, length, gapEnd]);
      at = gapEnd;
    }
    return found;
  };
  /** AO-027 の空白の期待集合。`isGapCode`（本番の実装）とも `GAP_CLASS`（正規表現）とも別に、仕様の列挙から書いたもの: 半角スペース・タブ・垂直タブ・フォームフィード・U+0085・U+00A0・U+1680・U+180E・U+2000〜U+200D・U+2028・U+2029・U+202F・U+205F・U+2060・U+3000・U+FEFF。LF・CR は含まない。 */
  const EXPECTED_GAP = new Set<number>([0x20, 0x09, 0x0b, 0x0c, 0x85, 0xa0, 0x1680, 0x180e, 0x2028, 0x2029, 0x202f, 0x205f, 0x2060, 0x3000, 0xfeff]);
  for (let code = 0x2000; code <= 0x200d; code += 1) EXPECTED_GAP.add(code);
  const isAoGap = isGapCode;

  it('空白の判定（本番の isGapCode）は、全 65,536 コード単位で、独立に書いた期待集合と一致する', () => {
    for (let code = 0; code <= 0xffff; code += 1) assert.equal(isGapCode(code), EXPECTED_GAP.has(code), `U+${code.toString(16)}`);
  });

  it('空白の判定（本番の isGapCode）は、全 65,536 コード単位で、AUTH_SCHEME_WORD の空白の部分（GAP_CLASS）と一致する', () => {
    // 正規表現の本体から、空白の文字クラス（`(bearer|basic|token)(` と `+)` の間）を取り出して、1 文字ずつ照合する
    const source = AUTH_SCHEME_WORD.source;
    const open = source.indexOf(')(') + 2;
    const gapClass = new RegExp(`^${source.slice(open, source.lastIndexOf('+)'))}$`);
    for (let code = 0; code <= 0xffff; code += 1) assert.equal(isGapCode(code), gapClass.test(String.fromCharCode(code)), `U+${code.toString(16)}`);
  });

  it('base の正規表現（空白は半角スペースとタブだけ）と、20 万件の無作為な入力で一致する', () => {
    const rng = makeRng(2801);
    for (let n = 0; n < 200_000; n += 1) {
      const text = randomText(rng, SCHEME_PIECES, 6);
      assert.deepEqual(viaScan(text, (code) => code === 32 || code === 9), viaRegex(legacyPattern, text), JSON.stringify(text));
    }
  });

  it('AO-027 の正規表現（GAP_CLASS）と、20 万件の無作為な入力で一致する', () => {
    const rng = makeRng(2802);
    const aoGaps = (code: number): boolean => isAoGap(code);
    for (let n = 0; n < 200_000; n += 1) {
      const text = randomText(rng, SCHEME_PIECES, 6);
      assert.deepEqual(viaScan(text, aoGaps), viaRegex(AUTH_SCHEME_WORD, text), JSON.stringify(text));
    }
  });

  it('未引用でも値にするスキームの判定（isUnquotedAuthSchemeAt）が、元の判定（/^bearer$/i または Basic・BASIC・Token・TOKEN）と同じ', () => {
    const reference = (word: string): boolean => /^bearer$/i.test(word) || word === 'Basic' || word === 'BASIC' || word === 'Token' || word === 'TOKEN';
    const words = ['bearer', 'Bearer', 'BEARER', 'bEaReR', 'basic', 'Basic', 'BASIC', 'bAsIc', 'token', 'Token', 'TOKEN', 'tOkEn'];
    for (const word of words) {
      assert.equal(schemeWordLengthAt(`${word} `, 0), word.length, word);
      assert.equal(isUnquotedAuthSchemeAt(`${word} `, 0, word.length), reference(word), word);
    }
  });

  it('スキームの直後の未引用の値の終端（unquotedAuthValueEnd）が、元の正規表現 /[^\\s"\'`,;()<>]{3,}/y と同じ', () => {
    const pattern = /[^\s"'`,;()<>]{3,}/y;
    const pieces = ['a', 'bc', 'x1', ' ', '\t', '\n', ' ', '​', '　', '"', "'", '`', ',', ';', '(', ')', '<', '>', '[REDACTED]', '=', ':', '\\'];
    const rng = makeRng(2803);
    for (let n = 0; n < 100_000; n += 1) {
      const text = randomText(rng, pieces, 6);
      const from = Math.floor(rng() * (text.length + 1));
      pattern.lastIndex = from;
      const matched = pattern.exec(text)?.[0];
      assert.equal(unquotedAuthValueEnd(text, from), matched === undefined ? -1 : from + matched.length, `${JSON.stringify(text)} @${from}`);
    }
  });

  it('空白の判定（isRegexSpaceCode）は、全コード単位で /\\s/ と一致する', () => {
    for (let code = 0; code <= 0xffff; code += 1) assert.equal(isRegexSpaceCode(code), /\s/.test(String.fromCharCode(code)), `U+${code.toString(16)}`);
  });
});

describe('AO-028: 原文にある伏せ字の位置（existingMarkerSpans）が、EXISTING_MARKER の一致と同じ', () => {
  const pieces = ['[REDACTED]', '[REDACTED:API_KEY]', '[REDACTED:A_B]', '[REDACTED:]', '[REDACTED:a]', '[REDACTED:AB', '[REDACTED', '[REDACTE]', '<HOME>', '<HOME', 'HOME>', '<home>', '[', ']', ':', '_', 'A', 'x', ' ', '\n', '[REDACTED[REDACTED]', '<HOME><HOME>', '<[REDACTED]>'];
  it('20 万件の無作為な入力で、開始・終了の組が一致する', () => {
    const rng = makeRng(2804);
    for (let n = 0; n < 200_000; n += 1) {
      const text = randomText(rng, pieces, 7);
      const expected: number[] = [];
      for (const match of text.matchAll(new RegExp(EXISTING_MARKER.source, EXISTING_MARKER.flags))) expected.push(match.index, match.index + match[0].length);
      assert.deepEqual(existingMarkerSpans(text), expected, JSON.stringify(text));
    }
  });
});

describe('AO-028: 秘密キーになりうる語の必要条件（mightBeSensitiveKey）', () => {
  it('偽の語は、秘密キーの判定（isSensitiveTextKey）も偽。英字が 3 文字以上なら真', () => {
    const pieces = ['a', 'B', 'z', '0', '9', '_', '.', '-', 'token', 'pwd', 'secret', 'Key', 'key', 'cookie', 'passwd', 'auth', 'api', 'x1', 'bearer', 'Id'];
    const rng = makeRng(2805);
    let sensitive = 0;
    for (let n = 0; n < 200_000; n += 1) {
      const word = randomText(rng, pieces, 5);
      if (isSensitiveTextKey(word)) sensitive += 1;
      if (!mightBeSensitiveKey(word, 0, word.length)) assert.equal(isSensitiveTextKey(word), false, JSON.stringify(word));
      // 判定は部分文字列にも使う（語の途中の範囲）
      const start = Math.floor(rng() * word.length);
      const end = start + Math.floor(rng() * (word.length - start + 1));
      if (!mightBeSensitiveKey(word, start, end)) assert.equal(isSensitiveTextKey(word.slice(start, end)), false, JSON.stringify([word, start, end]));
    }
    assert.ok(sensitive > 1_000, `秘密キーの語が十分にある（${sensitive}）`);
    assert.equal(mightBeSensitiveKey('pwd', 0, 3), true);
    assert.equal(mightBeSensitiveKey('12', 0, 2), false);
    assert.equal(mightBeSensitiveKey('1234567', 0, 7), false);
  });
});

/** 省く場合と省かない場合で一致を見る部分（範囲と読みの費用の残り。通った分岐の記録は除く）。 */
const outcomeOf = (result: ReturnType<typeof collectKeyValueRangesForCheck>): { ranges: unknown; budgetLeft: number } => ({ ranges: result.ranges, budgetLeft: result.budgetLeft });

describe('AO-028: キー・値の走査の「値の先頭から続ける走査」を省く最適化が、範囲を変えない', () => {
  const pieces = [
    'token', 'password', 'api_key', 'secret', 'Authorization', 'client_secret', 'x-token', 'pwd', 'tok', 'key', 'a', 'b', 'abc', '000123', 'value', 'null', '[REDACTED]',
    '=', ':', ': ', '= ', ' ', '  ', '\n', '\r\n', '\n  ', '\n  cont1234', '\t', ',', ';', '&', '-', '_', '.', '/', '@', '--',
    '"', "'", '`', '\\', '\\"', '\\n', '\\\\', '"hello world"', "'a b'", '"token"', '"a"', '""', '"x": ', '\\"y\\"',
    'token=', 'token: ', '"token": ', 'password=', 'secret: ', '--password ', '--api-key=',
  ];
  it('legacy: 範囲（順序・内容）が、省く場合と省かない場合で同じ（20 万件）', () => {
    const rng = makeRng(2806);
    let skippable = 0;
    for (let n = 0; n < 200_000; n += 1) {
      const text = randomText(rng, pieces, 9);
      const full = legacyCollectKeyValueRangesForCheck(text, false);
      const skipped = legacyCollectKeyValueRangesForCheck(text, true);
      if (full.length > 0) skippable += 1;
      assert.deepEqual(skipped, full, JSON.stringify(text));
    }
    assert.ok(skippable > 10_000, `範囲を持つ入力が十分にある（${skippable}）`);
  });

  it('AO-027: 範囲（順序・内容）と読みの費用の残りが、省く場合と省かない場合で同じ（20 万件）', () => {
    const rng = makeRng(2807);
    let skippable = 0;
    for (let n = 0; n < 200_000; n += 1) {
      const text = randomText(rng, pieces, 9);
      const full = collectKeyValueRangesForCheck(text, false);
      const skipped = collectKeyValueRangesForCheck(text, true);
      if (full.ranges.length > 0) skippable += 1;
      assert.deepEqual(outcomeOf(skipped), outcomeOf(full), JSON.stringify(text));
    }
    assert.ok(skippable > 10_000, `範囲を持つ入力が十分にある（${skippable}）`);
  });

  it('値の中に秘密キーがある形（token=token=…）は、省かずに値の先頭から走査し直す', () => {
    for (const text of ['token=token=abc', 'token: password: abc', 'token="x" secret=abc', 'x=token=y']) {
      const full = collectKeyValueRangesForCheck(text, false);
      assert.deepEqual(outcomeOf(collectKeyValueRangesForCheck(text, true)), outcomeOf(full), text);
    }
    // 2 つ目のキーの値が、値の先頭から続ける走査でだけ見つかる
    assert.ok(collectKeyValueRangesForCheck('token=token=abc', true).ranges.length >= 2);
  });

  it('読みの費用の上限の境界（残りが、読みの費用の合計を下回る・同じ・上回る）で、通った分岐（省く / 省かない）と出力が、省かない場合（最適化の前）と一致する', () => {
    const texts = [
      'token=abcdef\n'.repeat(50),
      'password="hello world" token=a\nsecret: xyz\n',
      'pwd=a1 pwd=b2 pwd=c3 api_key=zz9',
      'token="a b" tail\n'.repeat(20),
    ];
    let fallbackDiffers = 0;
    for (const text of texts) {
      // 既定の費用の上限での 1 回目の走査の消費と、読みの費用の合計（`charge`）を求める
      const probe = collectKeyValueRangesForCheck(text, true);
      assert.equal(probe.replayed, true, `既定の上限では省く分岐を通る: ${text.slice(0, 30)}`);
      assert.ok(probe.charge > 0);
      const defaultInitial = 8 * text.length + 4096;
      const consumed = defaultInitial - probe.leftBefore;
      // 1 回目の走査の後の残りを `left` にする初期値（1 回目の走査の消費は、上限に依らない）
      for (const left of [1, Math.floor(probe.charge / 2), probe.charge - 1, probe.charge, probe.charge + 1, probe.charge + 2, probe.charge * 10]) {
        const initial = consumed + left;
        const skipped = collectKeyValueRangesForCheck(text, true, initial);
        const full = collectKeyValueRangesForCheck(text, false, initial);
        const label = `${JSON.stringify(text.slice(0, 30))} left=${left} charge=${probe.charge}`;
        assert.equal(skipped.leftBefore, left, label);
        // 残りが読みの費用の合計を上回るときだけ省く（同じ・下回るときは、省かずに走査する）
        assert.equal(skipped.replayed, left > probe.charge, label);
        assert.equal(full.replayed, false, label);
        assert.deepEqual(skipped.ranges, full.ranges, label);
        assert.equal(skipped.budgetLeft, full.budgetLeft, label);
        // 費用の上限を使い切る側の分岐が実際に結果を変える（検査が空振りでない）
        if (left <= probe.charge && JSON.stringify(full.ranges) !== JSON.stringify(probe.ranges)) fallbackDiffers += 1;
      }
    }
    assert.ok(fallbackDiffers > 0, '費用の上限を使い切る分岐が、範囲を変える入力が少なくとも 1 つある');
  });
});

describe('AO-028: 行末の探索（firstGreaterOrEqual）が、先頭からの二分探索と同じ位置を返す', () => {
  it('昇順の配列・起点の昇順 / 非昇順の探索（from を前回の答えにする使い方）で一致する', () => {
    const rng = makeRng(2808);
    for (let n = 0; n < 50_000; n += 1) {
      const values: number[] = [];
      let value = 0;
      const size = Math.floor(rng() * 40);
      for (let k = 0; k < size; k += 1) values.push((value += 1 + Math.floor(rng() * 5)));
      const naive = (bound: number): number => {
        let at = 0;
        while (at < values.length && values[at]! < bound) at += 1;
        return at;
      };
      let at = 0;
      let previous = -1;
      for (let q = 0; q < 12; q += 1) {
        const bound = Math.floor(rng() * (value + 8));
        at = firstGreaterOrEqual(values, bound, bound >= previous ? at : 0);
        previous = bound;
        assert.equal(at, naive(bound), JSON.stringify([values, bound]));
      }
    }
  });
});

describe('AO-028: 返却境界の語の判定で、接尾辞の検査を省く最適化が、判定を変えない', () => {
  // ファイル名・パスを作る部品（検査を省く対象）と、省けない形（既知のトークンの接頭辞・JWT・ホームパス・区切りの記号・空白）
  const pieces = [
    'src', 'core', 'file000001', 'module', 'index', 'dag-runner', 'task_impl', 'a', 'b', 'x1', 'Z9', '.ts', '.json', '.config', '/', '/', '.', '-', '_', 'renewkeyring',
    'sk-', 'sk-proj-', 'task-', 'github_pat_', 'xox', 'xoxb-', 'AIza', 'AKIA', 'ghp_', 'gho_', 'ghs_', 'eyJ', 'eyA', 'ewk', 'ewo', 'ew0', 'ey', 'ew', '/home/', '/Users/', '/root', '/mnt/c/Users/', '/HOME/', '/mnt',
    ':', '=', '@', '\\', '"', "'", '`', '<', '[', ']', ' ', '​', '\u0085', 'é', 'token', 'password', 'Bearer', 'a'.repeat(20), '0123456789abcdef', '12345678-1234-1234-1234-123456789abc',
  ];
  it('hasEmbeddedSecret（返却境界・base）と hasEmbeddedSecretBeyondBase が、省かない場合と同じ判定（4 万語。30 万語の確認は dispatch.md に記録）', () => {
    const rng = makeRng(2809);
    let secrets = 0;
    let pruned = 0;
    for (let n = 0; n < 40_000; n += 1) {
      const word = randomText(rng, pieces, 8);
      const full = hasEmbeddedSecretUnpruned(word);
      assert.equal(hasEmbeddedSecret(word), full, JSON.stringify(word));
      assert.equal(legacyHasEmbeddedSecret(word), legacyHasEmbeddedSecretUnpruned(word), JSON.stringify(word));
      assert.equal(hasEmbeddedSecretBeyondBase(word), hasEmbeddedSecretBeyondBaseUnpruned(word), JSON.stringify(word));
      if (full) secrets += 1;
      if (lastSuffixToScan(word) < word.length - 1) pruned += 1;
    }
    assert.ok(secrets > 1_000, `秘密値と判定される語が十分にある（${secrets}）`);
    assert.ok(pruned > 1_000, `接尾辞の検査を省く語が十分にある（${pruned}）`);
  });

  it('異なるファイル名（src/core/fileNNNNNN.ts）は接尾辞を検査せず、既知のトークンの接頭辞・JWT・ホームパスの語を含む語は、その語を含む接尾辞まで検査する', () => {
    assert.equal(lastSuffixToScan('src/core/file000001.ts'), -1);
    const jwtLike = 'src/renewkeyring12.config.json';
    assert.equal(lastSuffixToScan(jwtLike), Math.max(jwtLike.lastIndexOf('ew'), jwtLike.lastIndexOf('ey')));
    assert.equal(lastSuffixToScan('build:src/core/a.ts'), 'build:'.length - 1);
    assert.equal(lastSuffixToScan('task-implementation'), 'task-implementation'.indexOf('sk-'));
    assert.equal(lastSuffixToScan('src/home/x'), 'src/home/x'.indexOf('/home'));
  });
});

describe('AO-028 R2-M1: 公開の BaseTracker の契約（引数は入力の文字列だけ）が、最適化の前（3771d77）と同じ出力になる', () => {
  // 期待値は、3771d77 の `redactComposed` / `redactComposedPass` に、同じ追跡関数をそのまま渡して得た出力（引用符の位置の事実の共有は内部の経路だけが使う）
  const CASES: ReadonlyArray<readonly [input: string, composedLegacy: string, composedReturned: string, passLegacy: string, passReturned: string]> = [
    ['token=abc', 'token=[REDACTED]', '[REDACTED]', 'token=[REDACTED]', '[REDACTED]'],
    [
      'see ghp_' + 'A'.repeat(20) + ' end build-sk-' + 'x'.repeat(20) + '.ts\nBasic abc\npassword: "x y"',
      'see [REDACTED:API_KEY] end build-sk-' + 'x'.repeat(20) + '.ts\nBasic [REDACTED]\npassword: [REDACTED]',
      'see [REDACTED:API_KEY] end [REDACTED]\nBasic [REDACTED]\n[REDACTED] [REDACTED]',
      'see [REDACTED:API_KEY] end build-sk-' + 'x'.repeat(20) + '.ts\nBasic [REDACTED]\npassword: [REDACTED]',
      'see [REDACTED:API_KEY] end [REDACTED]\nBasic [REDACTED]\n[REDACTED] [REDACTED]',
    ],
  ];
  it('redactComposed / redactComposedPass に、legacyRedactTracked・legacyRedactReturnedTracked をそのまま渡しても動き、3771d77 と同じ出力になる', () => {
    for (const [input, composedLegacy, composedReturned, passLegacy, passReturned] of CASES) {
      assert.equal(redactComposed(input, legacyRedactTracked), composedLegacy, input);
      assert.equal(redactComposed(input, legacyRedactReturnedTracked), composedReturned, input);
      assert.equal(redactComposedPass(input, legacyRedactTracked), passLegacy, input);
      assert.equal(redactComposedPass(input, legacyRedactReturnedTracked), passReturned, input);
    }
  });
  it('追跡関数が受け取る引数は、入力の文字列だけ（第 2 引数に何も渡さない）', () => {
    const seen: number[] = [];
    redactComposed('token=abc', (...args: [string]) => {
      seen.push(args.length);
      return legacyRedactTracked(args[0]);
    });
    assert.ok(seen.length > 0 && seen.every((count) => count === 1), JSON.stringify(seen));
  });
});

describe('AO-028 R3-L1: 公開の判定関数の型が、最適化の前（3771d77）と互換', () => {
  it('関数参照をそのままコールバックの型に代入できる（型検査が通る）。`hasEmbeddedSecretBeyondBase` は 1 引数のまま', () => {
    // 型の互換は、代入が型検査を通ることで確かめる（`hasEmbeddedSecret` の第 2 引数は上限の数なので、`some` に渡す実行は意味を持たない）
    const asCallback: Array<(word: string, index: number, all: string[]) => boolean> = [hasEmbeddedSecret, hasEmbeddedSecretBeyondBase, legacyHasEmbeddedSecret];
    assert.equal(asCallback.length, 3);
    const words = ['a.ts', 'b.ts'];
    assert.equal(words.some(hasEmbeddedSecretBeyondBase), false);
    assert.deepEqual(words.map(hasEmbeddedSecretBeyondBase), [false, false]);
    assert.equal(hasEmbeddedSecretBeyondBase.length, 1);
    assert.ok(hasEmbeddedSecret.length <= 2 && legacyHasEmbeddedSecret.length <= 2);
    // 省く判定を切り替える検査用の関数は、別の関数
    assert.equal(hasEmbeddedSecretUnpruned('build-sk-' + 'x'.repeat(20)), hasEmbeddedSecret('build-sk-' + 'x'.repeat(20)));
  });
});

describe('AO-028 R4-M1: 公開の追跡関数（legacyRedactTracked / legacyRedactReturnedTracked）の引数・arity が、最適化の前（3771d77）と同じ', () => {
  it('3771d77 で有効だった 3 引数のコールバックの型（第 2 引数は追加の範囲の収集関数 / 判定の表、第 3 引数は行番号）へ代入でき、arity も同じ', () => {
    // 型検査（tsc）が通ることが、型の互換の確認
    const tracked: (text: string, options: ExtraRangeCollector | undefined, lineNo: number) => { output: string } = legacyRedactTracked;
    const returned: (text: string, verdicts: Map<string, boolean>, lineNo: number) => { output: string } = legacyRedactReturnedTracked;
    assert.equal(legacyRedactTracked.length, 2);
    assert.equal(legacyRedactReturnedTracked.length, 1);
    // 実行結果も 3771d77 と同じ: 第 3 引数（行番号）は、引用符の位置の事実として読まれない
    const quoted = 'Basic "a b"';
    const expected = { output: 'Basic "[REDACTED]"', ranges: [{ start: 6, end: 11, kind: 'mask' }] };
    assert.deepEqual(tracked(quoted, () => [], 1), expected);
    assert.deepEqual(tracked(quoted, () => [], 1), legacyRedactTracked(quoted, () => []));
    assert.deepEqual(returned(quoted, new Map(), 1), expected);
    assert.deepEqual(returned('see build-sk-' + 'x'.repeat(20) + '.ts', new Map(), 1), { output: 'see [REDACTED]', ranges: [{ start: 4, end: 36, kind: 'word' }] });
  });
});

describe('AO-028 R5-M1: 省略可能な引数が undefined のときの公開関数の挙動が、最適化の前（3771d77）と同じ', () => {
  // 期待値は、3771d77 の同じ呼び出しの出力。`base` が未指定（`undefined`・省略）のときは、base の処理を行わず、AO-027 の規則だけで固定点まで反復する
  const INPUT = 'token=abc Basic zzz\n--password hunter2 build-sk-' + 'x'.repeat(20) + '.ts';
  const AO_ONLY = 'token=[REDACTED] Basic [REDACTED]\n--password hunter2 build-sk-' + 'x'.repeat(20) + '.ts';
  const WITH_BASE = 'token=[REDACTED] Basic [REDACTED]\n--password [REDACTED] build-sk-' + 'x'.repeat(20) + '.ts';
  const composed = redactComposed as unknown as (text: string, base?: unknown, extra?: unknown, max?: unknown) => string;
  const composedPass = redactComposedPass as unknown as (text: string, base?: unknown, extra?: unknown) => string;

  it('redactComposed / redactComposedPass は、base が undefined（明示・省略）でも、3771d77 と同じ出力（TypeError にならない）', () => {
    assert.equal(composed(INPUT, undefined), AO_ONLY);
    assert.equal(composed(INPUT), AO_ONLY);
    assert.equal(composed(INPUT, undefined, undefined, undefined), AO_ONLY);
    assert.equal(composedPass(INPUT, undefined), AO_ONLY);
    assert.equal(composedPass(INPUT), AO_ONLY);
    assert.equal(composedPass(INPUT, undefined, undefined), AO_ONLY);
  });
  it('既存の追跡関数を渡す呼び出し・ほかの省略可能な引数が undefined の呼び出しも、3771d77 と同じ出力', () => {
    assert.equal(composed(INPUT, legacyRedactTracked), WITH_BASE);
    assert.equal(composed(INPUT, legacyRedactTracked, undefined, undefined), WITH_BASE);
    assert.equal(composedPass(INPUT, legacyRedactTracked, undefined), WITH_BASE);
    assert.equal(redactTextPass(INPUT, undefined), WITH_BASE);
    assert.equal(redactTextWithPassLimit(INPUT, 8, undefined), WITH_BASE);
    assert.equal(redactTextWithPassLimit(INPUT, 0), '[REDACTED]');
    assert.deepEqual(legacyRedactTracked(INPUT, undefined).output, WITH_BASE);
    assert.equal(legacyRedactReturnedTracked(INPUT, undefined).output, '[REDACTED] Basic [REDACTED]\n--password [REDACTED] [REDACTED]');
    const word = 'build-sk-' + 'y'.repeat(20) + '.ts';
    assert.equal(hasEmbeddedSecret(word, undefined), true);
    assert.equal(legacyHasEmbeddedSecret(word, undefined), true);
    assert.equal(hasEmbeddedSecretBeyondBase(word), false);
  });
});
