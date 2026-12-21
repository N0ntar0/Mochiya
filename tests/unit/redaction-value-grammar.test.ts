/**
 * AO-027（Issue #61）: 共通の伏せ字処理 `redactText` の値の文法（引用の連結・シェルのエスケープ・改行による継続・多重 JSON・CLI の語・Unicode 空白・
 * JWT ヘッダーの JSON 空白・短い Bearer 値・引用値の内側にあるヘッダー名とスキームの語・空白入りの Windows ユーザー名）の回帰テスト。
 *
 * 入力は `redaction-value-grammar-cases.ts`（dag-runner の返却境界のテストと共有）。すべて匿名の合成値。
 * 各ケースは「秘密値の断片が残らない」「冪等」「伏せ字が分断されない」を確かめる。仕様は AO-004 §4.7「値の文法（AO-027）」。
 *
 * 実行: node --test tests/unit/redaction-value-grammar.test.ts
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { redactReturnedText } from '../../src/core/orchestrator/dag-runner.ts';
import { redactText, redactTextPass } from '../../src/core/redaction/redact.ts';
import { CLI_DEFERRED_CASES, MULTILINE_DEFERRED_CASES, GRAMMAR_CASES, GRAMMAR_KEEP_CASES, KEY_SCHEME_CONTINUATION_CASES } from './redaction-value-grammar-cases.ts';

/** 完全な伏せ字。これを除いたあとに伏せ字の断片が残っていれば、後続の規則で分断されたとみなす。 */
const COMPLETE_MARKER = /\[REDACTED(?::(?:API_KEY|EMAIL|JWT|PRIVATE_KEY|UUID|HEX))?\]|<HOME>/g;
const MARKER_FRAGMENTS: readonly string[] = ['REDACTED', 'API_KEY', 'EMAIL]', 'JWT]', 'PRIVATE_KEY', 'UUID]', 'HEX]', 'HOME', '<HOME'];

function assertMarkersIntact(output: string, context: string): void {
  const rest = output.replace(COMPLETE_MARKER, '');
  for (const fragment of MARKER_FRAGMENTS) assert.ok(!rest.includes(fragment), `${context}: 伏せ字が分断されている ${JSON.stringify(output)}`);
}

describe('AO-027: 値の文法の回帰入力（#61 に記録された全入力）で、秘密値を残さず・冪等で・伏せ字を分断しない', () => {
  for (const c of GRAMMAR_CASES) {
    it(`[${c.area}] ${c.name}`, () => {
      const out = redactText(c.input);
      for (const secret of c.secrets) assert.ok(!out.includes(secret), `leaked ${JSON.stringify(secret)} in ${JSON.stringify(out)} (input ${JSON.stringify(c.input)})`);
      assert.equal(redactText(out), out, `冪等: ${JSON.stringify(c.input)} -> ${JSON.stringify(out)}`);
      assertMarkersIntact(out, JSON.stringify(c.input));
    });
  }

  it('全入力で、固定点の 1 回分（redactTextPass）を繰り返した結果が redactText と一致する', () => {
    for (const c of GRAMMAR_CASES) {
      let current = c.input;
      for (let k = 0; k < 9; k += 1) {
        const next = redactTextPass(current);
        if (next === current) break;
        current = next;
      }
      assert.equal(current, redactText(c.input), c.name);
    }
  });
});

describe('AO-027: キー + スキーム語 + 継続行の組み合わせは、継続行まで伏せる', () => {
  for (const c of KEY_SCHEME_CONTINUATION_CASES) {
    it(c.name, () => {
      // 継続行は、base main の処理（伏せ字 + 継続行を伏せる）が、固定点の反復の中で取り込む（R7 で、1 回目の出力ではなく、最終の出力で判定する形にした）
      const out = redactText(c.input);
      for (const secret of c.secrets) assert.ok(!out.includes(secret), `leaked ${JSON.stringify(secret)} in ${JSON.stringify(out)}`);
      assert.equal(redactText(out), out);
      assertMarkersIntact(out, JSON.stringify(c.input));
    });
  }
});

describe('AO-027 R3-H2: 引用区画の直後の `:` は、キー走査が回収できるキー名のときだけ値の終端（1 回目の redactTextPass で判定する）', () => {
  // 固定点まで繰り返すと 2 回目の置換が残りを伏せるため、1 回目の出力で値が残らないことを固定する
  for (const name of ['password!', 'password foo', 'p a s s w o r d', 'secret#', '[REDACTED]', 'pass.word']) {
    for (const [label, input] of [['キー', `password="${name}":"two CANARYZQ"`], ['スキーム', `Bearer "${name}":"two CANARYZQ"`]] as const) {
      it(`${label} + ${JSON.stringify(name)}: 1 回目で値が残らない`, () => {
        const first = redactTextPass(input);
        assert.ok(!first.includes('CANARYZQ') && !first.includes('two'), first);
      });
    }
  }
  it('キー名として読める秘密キーの引用の直後の `:` は区切り（キーと値）', () => {
    assert.equal(redactTextPass('Bearer "password": "x"'), 'Bearer "[REDACTED]": "[REDACTED]"');
  });
});

describe('AO-027: 過剰に伏せない（周辺の語・構造・ファイル名を保つ）', () => {
  for (const c of GRAMMAR_KEEP_CASES) {
    it(c.name, () => {
      const out = redactText(c.input);
      for (const keep of c.keeps) assert.ok(out.includes(keep), `${JSON.stringify(keep)} が消えた: ${JSON.stringify(out)}`);
      for (const secret of c.secrets) assert.ok(!out.includes(secret), `leaked ${JSON.stringify(secret)} in ${JSON.stringify(out)}`);
      assert.equal(redactText(out), out, `冪等: ${JSON.stringify(out)}`);
    });
  }
});

describe('AO-027: 値の範囲が文法どおりに決まる（出力そのものを固定する）', () => {
  const H = 'ho' + 'me';
  const U = 'Us' + 'ers';
  const cases: ReadonlyArray<[name: string, input: string, expected: string]> = [
    ['連結: 未引用 + 引用', 'password=abc"def"', 'password=[REDACTED]'],
    ['連結: 引用 + 未引用', 'password="one"CANARYZQ', 'password=[REDACTED]'],
    ['連結の後ろの語は残す', 'password=abc"def" next', 'password=[REDACTED] next'],
    ['空白のあとのバックスラッシュ + 改行は値に含めない', '--password abc \\\n--verbose', '--password [REDACTED] \\\n--verbose'],
    ['H2: エスケープ空白の文字（`\\t`）が秘密キーの先頭（`\\token=`）のとき、キー候補を先に判定する', 'password=\u3000\\token= CANARYZQ', 'password=[REDACTED]\\token= [REDACTED]'],
    ['多重 JSON: 内容の引用符で閉じない', JSON.stringify(JSON.stringify({ password: 'one" two CANARYZQ' })), '"{\\"password\\":[REDACTED]}"'],
    ['U+3000 のスキームの隙間', 'Bearer\u3000CANARYZQ', 'Bearer\u3000[REDACTED]'],
    ['短い Bearer 値', 'buildBearer ab', 'buildBearer [REDACTED]'],
    ['記号だけの短い値は伏せない', 'Token = 1', 'Token = [REDACTED]'],
    ['行の中の文字列を閉じる引用符で終える', '{"msg":"x password=abc","user":"alice"}', '{"msg":"x password=[REDACTED]","user":"alice"}'],
    ['キーの直後の `:` は値に含めない（固定点）', 'Bearer "password": "x"', 'Bearer [REDACTED] "[REDACTED]"'],
    ['Windows の空白入りユーザー名（名・姓）: 同じ行の続きは、base main と同じく名前として伏せる（base の範囲を常に含む。R6）', `C:\\${U}\\Jane Doe completed tests successfully`, '<HOME>'],
    ['Windows の空白入りユーザー名 + 区切り', `C:\\${U}\\Jane Mary Doe\\Documents ok`, '<HOME>\\Documents ok'],
    ['L1: 短いスキーム値の誤検出は仕様どおり（`Basic` / `Token` のあとの英単語）', 'Basic is easy to learn. Token is required.', 'Basic [REDACTED] easy to learn. Token [REDACTED] required.'],
    ['H3: 値がバックスラッシュで終わる多重 JSON', JSON.stringify(JSON.stringify({ password: 'one" two CANARYZQ\\' })), '"{\\"password\\":[REDACTED]}"'],
    ['不完全な UNC', `/${H}/\\\\wsl$\\u\\${H}\\/\\fZQ tail`, '<HOME> tail'],
  ];
  for (const [name, input, expected] of cases) {
    it(name, () => {
      assert.equal(redactText(input), expected);
    });
  }
});

describe('AO-027: 性能（64 KiB の敵対的入力が 1000ms 未満で終わる）', () => {
  const SIZE = 64 * 1024;
  const repeat = (unit: string): string => unit.repeat(Math.ceil(SIZE / unit.length)).slice(0, SIZE);
  const LIMIT_MS = 1_000;
  const inputs: Record<string, string> = {
    '連結: password=a"b" の連続': repeat('password=a"b"'),
    '連結: password="a"x の連続（空白なし）': repeat('password="a"x'),
    '連結: 閉じない引用符の連続（空白なし）': repeat('password=a"'),
    'エスケープ空白: --password a\\ の連続': repeat('--password a\\ '),
    '行継続: password=a\\<LF> の連続': repeat('password=a\\\n'),
    '行継続 + インデント': repeat('--password a\\\n  '),
    'バックスラッシュと空白の交互': `--password ${repeat('\\ ')}`,
    '多重 JSON: 深さが違う引用符の連続': repeat('password=\\"\\\\\\"\\\\\\\\\\\\\\"'),
    '多重 JSON: 開きだけが続く': repeat('token=\\\\"'),
    '多重 JSON: 異なる深さの開き': Array.from({ length: 300 }, (_, k) => `token=${'\\'.repeat(k + 1)}"a `).join('').slice(0, SIZE),
    'CLI: --api_key の連続': repeat('--api_key a '),
    'CLI: -- の連続': repeat('--password --password '),
    'Unicode 空白: Bearer + U+3000 の連続': repeat('Bearer\u3000a'),
    'Unicode 空白: password:U+3000 の連続': repeat('password:\u3000a'),
    'JWT: eyA の連続': repeat('eyA.eyA.'),
    'JWT: ewk / ewo / ew0 の連続': repeat('ewk.ewo.ew0.'),
    '短い Bearer: Bearer a の連続': repeat('Bearer a '),
    'Windows ユーザー名: 空白の連続': `C:\\${'Us' + 'ers'}\\${repeat('a ')}`,
    'Windows ユーザー名: ドライブの連続': repeat(`C:\\${'Us' + 'ers'}\\a b `),
    '不完全な UNC の連続': repeat(`\\\\wsl$\\u\\${'ho' + 'me'}\\/`),
    'H2: Bearer + U+3000 の連続のあとにエスケープ引用': 'Bearer\u3000'.repeat(Math.floor(SIZE / 8)) + '\\"a\\"',
    'H2: 同上（途中にもエスケープ引用が並ぶ）': 'Bearer\u3000\\"a\\"'.repeat(Math.floor(SIZE / 14)),
    'H2: password:　+ エスケープ引用の連続（空白なし）': 'password:\u3000a\\"'.repeat(Math.floor(SIZE / 12)),
    'H1: 引用区画を消費する語の連続のあとの CLI': repeat('Bearer\u3000"a"x') + ' --password abc"one CANARYZQ"',
    'H4: --password=a,b の連続': repeat('--password=a,"b" '),
    'H3: 末尾のバックスラッシュを持つ多重 JSON の連続': repeat('{\\"password\\":\\"a\\\\\\\\\\"}'),
    '引用値の内側の語: Cookie:"Authorization:" の連続': repeat('Cookie:"Authorization:"\n"\n'),
    '引用値の内側の語: password="token \\"" の連続': repeat('password="token \\""\n'),
  };
  for (const [name, text] of Object.entries(inputs)) {
    it(name, () => {
      const started = performance.now();
      const once = redactText(text);
      const elapsed = performance.now() - started;
      assert.ok(elapsed < LIMIT_MS, `expected < ${LIMIT_MS}ms, got ${elapsed.toFixed(1)}ms`);
      const again = performance.now();
      assert.equal(redactText(once), once);
      assert.ok(performance.now() - again < LIMIT_MS);
    });
  }
});

describe('AO-029: コマンドライン引数の値の文法（単一の物理行で、既存の伏せ字を含まない入力に適用する）。出力を固定する（値の断片が残る既知の取りこぼしは、残る断片そのものを固定する。漏れを正しいとするものではない）', () => {
  for (const c of CLI_DEFERRED_CASES) {
    it(`AO-029: ${c.name}`, () => {
      assert.equal(redactText(c.input), c.unit, `redactText: ${JSON.stringify(c.input)}`);
      assert.equal(redactReturnedText(c.input), c.boundary, `返却境界: ${JSON.stringify(c.input)}`);
    });
  }
});

describe('AO-027 R10: 行をまたぐ値は、AO-029 も適用しない（物理改行を含む入力は、入力全体で AO-029 なし。K11・K13）。出力は base main と同じ（既知の取りこぼしを現状に固定する。漏れを正しいとするものではない）。同じ行は、43 件が base main と同じ出力、49 件が base main より多く伏せる（固定値はその出力）', () => {
  for (const c of MULTILINE_DEFERRED_CASES) {
    it(`AO-029: ${c.name}`, () => {
      assert.equal(redactText(c.input), c.unit, `redactText: ${JSON.stringify(c.input)}`);
      assert.equal(redactReturnedText(c.input), c.boundary, `返却境界: ${JSON.stringify(c.input)}`);
    });
  }

  it('件数: 行をまたぐ入力として移管した入力は、すべて改行を含む', () => {
    assert.ok(MULTILINE_DEFERRED_CASES.length >= 90, String(MULTILINE_DEFERRED_CASES.length));
    for (const c of MULTILINE_DEFERRED_CASES) assert.ok(/[\r\n]/.test(c.input), c.name);
  });
});
