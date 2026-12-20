/**
 * AO-026（Issue #59）: 共通の伏せ字処理 `redactText` の、英数字が直接付いた既知トークンの検出・入れ子形式の断片残留・誤検出・
 * 空白をまたぐ形・性能の回帰テスト。
 *
 * トークンはすべて合成値で、実在形式の文字列はソース上で連結して組み立てる（secret scanner 対策）。
 * 各ケースは「秘密値が消えていること」「固有の先頭・末尾の断片が残っていないこと」「周辺の文脈が残っていること」を確かめる。
 *
 * 実行: node --test tests/unit/redaction-embedded-tokens.test.ts
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { isSensitiveKey, redactText, redactTextPass, redactTextWithPassLimit, redactValue } from '../../src/core/redaction/redact.ts';
import { LEAK_FRAGMENTS, MATRIX_EXTRA_PREFIXES, MATRIX_VALUE_FORMS, matrixInputs } from './redaction-context-matrix-cases.ts';

const API_KEY = '[REDACTED:API_KEY]';
const JWT_MARK = '[REDACTED:JWT]';

// 合成の模擬トークン（実在しない値）
const GITHUB = 'ghp' + '_' + 'Q'.repeat(10) + 'GhHead' + 'R'.repeat(20);
const GITHUB_OAUTH = 'gho' + '_' + 'abcdefghijklmnop' + '0123456789';
const GITHUB_PAT = 'github' + '_pat_' + '11ABCDEFG0' + 'HeadPart' + 'abcdefghij' + '_' + 'TailPart99';
const AWS = 'AKIA' + 'ABCDEFGHIJKLMNOP';
const SLACK = 'xoxb' + '-' + '1'.repeat(12) + '-' + 'abcdefghij';
const GOOGLE = 'AIza' + 'Sy' + 'a'.repeat(10) + '-' + 'B'.repeat(12) + '_' + 'c'.repeat(11);
const ANTHROPIC = 'sk' + '-ant-' + 'api03-' + 'AbCdEfGh' + 'IjKlMnOp';
const OPENAI_PROJECT = 'sk' + '-proj-' + 'a1B2c3D4'.repeat(6);
const OPENAI_LEGACY = 'sk' + '-' + 'T3BlbkFJ'.repeat(2) + 'aB1cD2eF3gH4iJ5kL6mN7oP8';
/** ヘッダー `{"alg":"HS256","typ":"JWT"}` + ペイロード + 署名。 */
const JWT = 'eyJ' + 'hbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9' + '.' + 'eyJ' + 'zdWIiOiJkZW1vIn0' + '.' + 'SigPart_abc-DEF123';
const JWT_TYP_FIRST = 'eyJ' + '0eXAiOiJKV1QiLCJhbGciOiJIUzI1NiJ9' + '.' + 'eyJ' + 'zdWIiOiJkZW1vIn0' + '.' + 'SigPart_abc-DEF123';
const JWT_KID_FIRST = 'eyJ' + 'raWQiOiJrMSIsImFsZyI6IlJTMjU2In0' + '.' + 'eyJ' + 'zdWIiOiJkZW1vIn0' + '.' + 'SigPart_abc-DEF123';

/** 秘密値と、その固有の先頭・末尾の断片が出力に残っていないことを検証する。 */
function assertGone(output: string, token: string): void {
  const fragments = [token, token.slice(4, 24), token.slice(-12)];
  for (const fragment of fragments) assert.ok(!output.includes(fragment), `leaked ${JSON.stringify(fragment)} in ${JSON.stringify(output)}`);
}

describe('AO-026: 英数字が直接付いた既知トークンを伏せる', () => {
  const tokens: Array<[string, string]> = [
    ['GitHub ghp_', GITHUB],
    ['GitHub gho_', GITHUB_OAUTH],
    ['github_pat_', GITHUB_PAT],
    ['AKIA', AWS],
    ['Slack xoxb-', SLACK],
    ['AIza', GOOGLE],
    ['JWT（alg 先頭）', JWT],
    ['JWT（typ 先頭）', JWT_TYP_FIRST],
    ['JWT（kid 先頭）', JWT_KID_FIRST],
    ['sk-ant-', ANTHROPIC],
    ['sk-proj-', OPENAI_PROJECT],
    ['旧形式 sk-（英数字が直接付いた形）', OPENAI_LEGACY],
  ];

  for (const [name, token] of tokens) {
    it(`${name}: 前後に英数字・区切りが直接付いても全体を伏せ、周辺の語は残す`, () => {
      for (const [before, after] of [['build', ''], ['build_', ''], ['build-', ''], ['', 'V2'], ['(x=build', ')'], ['build.', ' tail']] as const) {
        const input = `use ${before}${token}${after} here`;
        const out = redactText(input);
        assertGone(out, token);
        assert.ok(out.startsWith(`use ${before}`), out);
        assert.ok(out.endsWith(' here'), out);
        assert.equal(redactText(out), out, `冪等: ${input}`);
      }
    });
  }

  it('単独の語としての形式は従来どおり伏せる（単独の sk- は 10 文字以上）', () => {
    for (const [name, token] of tokens) {
      const out = redactText(`using ${token} for the call`);
      assertGone(out, token);
      assert.match(out, /^using \[REDACTED:(?:API_KEY|JWT)\] for the call$/, name);
    }
    assert.equal(redactText('key sk-abcdefghij1 end'), `key ${API_KEY} end`);
  });

  it('AKIA は先頭が重なる形（AKIAAKIA…）でも後ろの断片を残さない', () => {
    // 20 文字の鍵が先頭を 4 文字ずらして重なる形: 後ろの鍵の末尾（`XYZ1`）が残らない
    assert.equal(redactText('AKIA' + 'AKIA' + 'ABCDEFGHIJKL' + 'XYZ1'), API_KEY);
    assertGone(redactText(`x${'AKIA'}${AWS} y`), AWS);
  });
});

describe('AO-026: 入れ子・重なりの形式で断片を残さない', () => {
  it('github_pat_ の中に ghp_ 風の部分があっても、先頭の断片も末尾の断片も残さない', () => {
    const inner = 'ghp' + '_' + 'N'.repeat(20);
    const token = 'github' + '_pat_' + 'HeadHead11' + 'abcdefghij' + inner + 'TailTail22';
    const out = redactText(`x ${token} y`);
    assert.equal(out, `x ${API_KEY} y`);
    for (const fragment of ['github_pat_', 'HeadHead11', 'TailTail22', inner]) assert.ok(!out.includes(fragment), fragment);
  });

  it('後の形式が前の形式の途中から始まり、後ろへはみ出す形（ghp_…github_pat_…）でも末尾の断片を残さない', () => {
    // `ghp_` の本体（英数字）は `github` まで読み、`_pat_…` が残る。単純に順に置換すると `github_pat_` が一致せず末尾が漏れる
    const token = 'ghp' + '_' + 'A'.repeat(17) + 'github' + '_pat_' + 'B'.repeat(10) + 'LeakTail' + '_' + 'C'.repeat(8);
    const out = redactText(`x ${token} y`);
    assert.equal(out, `x ${API_KEY} y`);
  });

  it('sk-ant- の中に別形式（xox・ghp_）が入っていても、全体を 1 つにまとめて伏せる', () => {
    const token = 'sk' + '-ant-' + 'HeadAnt1' + SLACK + '_' + GITHUB + '-TailAnt9';
    const out = redactText(`pre ${token} post`);
    assert.equal(out, `pre ${API_KEY} post`);
  });

  it('JWT の署名に別形式が連なる形でも、断片を残さない', () => {
    const token = `${JWT}${'ghp' + '_' + 'S'.repeat(20)}`;
    const out = redactText(`a ${token} b`);
    assert.equal(out, `a ${JWT_MARK} b`);
  });

  it('隣り合う別の形式は 1 つにまとめる', () => {
    assert.equal(redactText(`${AWS}${GITHUB}`), API_KEY);
  });

  it('範囲の統合は入力の順序に依存しない（同じ内容を前後に並べても全体を伏せる）', () => {
    for (const text of [`${GITHUB_PAT} ${GITHUB}`, `${GITHUB} ${GITHUB_PAT}`]) {
      const out = redactText(text);
      assert.equal(out, `${API_KEY} ${API_KEY}`);
    }
  });
});

describe('AO-026: JWT はヘッダーを厳密に判定する（誤検出しない）', () => {
  it('eyJ を含むだけのファイル名・識別子は伏せない', () => {
    for (const name of [
      'keyJsonParser.test.ts',
      'src/keyJsonValidator.config.json',
      'tests/unit/keyJsonParser.test.ts:12',
      'monkeyJsonSchema.generated.d.ts',
      'surveyJsonResultsFile.final.md',
      'eyJsonHelper.test.ts',
    ]) {
      assert.equal(redactText(name), name, name);
      assert.equal(redactText(`see ${name} for details`), `see ${name} for details`, name);
    }
  });

  it('デコードしても `{"<キー>":` で始まらない eyJ 始まりの 3 区画は JWT とみなさない', () => {
    for (const text of ['eyJAAAA.BBBB.CCCC', 'eyJzzzzzzzz.payload1.sig']) assert.equal(redactText(text), text, text);
  });

  it('偽の eyJ 区画に続けて本物の JWT があっても、本物を伏せる', () => {
    const out = redactText(`eyJsonParser.${JWT} and keyJsonParser.test.ts`);
    assert.equal(out, `eyJsonParser.${JWT_MARK} and keyJsonParser.test.ts`);
  });

  it('JWT の直前に英数字が付いた形（buildeyJ…）も伏せる', () => {
    const out = redactText(`see:x build${JWT} end`);
    assert.equal(out, `see:x build${JWT_MARK} end`);
  });
});

describe('AO-026: 代表的なファイル名・識別子・通常の語を誤検出しない', () => {
  const unchanged = [
    'task-implementation-plan.md',
    'task-implementation-verification-harness-builder.md',
    'ai_tasks/20261219_ao-026-redaction/implementation_plan.md',
    'risk-assessment-report.md',
    'risk-admin-dashboard-configuration.tsx',
    'disk-usage-monitor-implementation.ts',
    'src/core/redaction/redact.ts',
    'tests/unit/redaction-embedded-tokens.test.ts',
    'high_availability_config_loader.py',
    'ghost_writer_implementation_notes',
    'github_patterns_manager_implementation',
    'throughput_ghz_measurement_results_2026',
    'docs/specs/AO-004-task-analysis-and-modes.md',
    'AKIA_PREFIX_CONSTANT_NAME_FOR_TESTS',
    'maxTokens: 4096 tokenCount: 12',
    'Bearer-token-parser.ts',
    'The build finished in 12s: 3 passed, 0 failed.',
  ];
  for (const text of unchanged) {
    it(`変更しない: ${text}`, () => {
      assert.equal(redactText(text), text);
    });
  }

  it('sk- の長い値でも、区切りを含む語や数字のない語は埋め込み形式として扱わない', () => {
    const lettersOnly = 'task-' + 'ImplementationValidatorFactoryBuilder';
    assert.equal(redactText(lettersOnly), lettersOnly);
    const hyphenated = 'task-' + 'a1b2c3d4-e5f6a7b8-c9d0e1f2-a3b4c5d6-e7f8a9b0';
    assert.ok(!redactText(hyphenated).includes(API_KEY));
  });
});

describe('AO-026: 空白をまたぐ形は値全体を伏せる', () => {
  it('buildBearer demo / buildtoken: demo / buildtoken="one two"', () => {
    assert.equal(redactText('buildBearer demo'), 'buildBearer [REDACTED]');
    assert.equal(redactText('buildtoken: demo'), 'buildtoken: [REDACTED]');
    assert.equal(redactText('buildtoken="one two"'), 'buildtoken="[REDACTED]"');
    assert.equal(redactText("buildtoken='one two'"), "buildtoken='[REDACTED]'");
    assert.equal(redactText('buildtoken = "one two three" ok'), 'buildtoken = "[REDACTED]" ok');
  });

  it('token / bearer / pwd で終わるキー名（区切り・大文字小文字違い・行頭ヘッダー・CLI 引数を含む）の値を伏せる', () => {
    for (const [input, secret] of [
      ['csrf-token: LeakCsrf1', 'LeakCsrf1'],
      ['GitHubToken=LeakGh2', 'LeakGh2'],
      ['build_token = LeakB3', 'LeakB3'],
      ['githubBearer: LeakB4', 'LeakB4'],
      ['dbpwd=LeakPwd5', 'LeakPwd5'],
      ['log line\nbuildtoken: LeakHdr6\nnext', 'LeakHdr6'],
      ['run --build-token LeakCli7 now', 'LeakCli7'],
      ['"buildtoken": "Leak Json8"', 'Leak Json8'],
      ['{"build_token":"LeakJson9"}', 'LeakJson9'],
    ] as const) {
      const out = redactText(input);
      assert.ok(!out.includes(secret), `leaked ${secret} in ${out}`);
      assert.equal(redactText(out), out, `冪等: ${input}`);
    }
  });

  it('Basic / Token スキームも直前に英数字が付いた形で値を伏せる', () => {
    assert.equal(redactText('buildBasic Zm9vOmJhcg=='), 'buildBasic [REDACTED]');
    assert.equal(redactText('buildToken demo123'), 'buildToken [REDACTED]');
    assert.equal(redactText('build_bearer "two words"'), 'build_bearer "[REDACTED]"');
  });

  it('英文の `the token: is` は過剰でも許容する（文脈は残り、冪等）', () => {
    const out = redactText('the token: is here');
    assert.ok(out.startsWith('the token: '), out);
    assert.equal(redactText(out), out);
  });

  it('構造化データのキー判定（isSensitiveKey / redactValue）は変えない（maxToken 等の数値項目を伏せない）', () => {
    assert.equal(isSensitiveKey('buildtoken'), false);
    assert.deepEqual(redactValue({ maxToken: 5, inputToken: 12, name: 'x' }), { maxToken: 5, inputToken: 12, name: 'x' });
  });
});

describe('AO-026: 冪等性', () => {
  it('二重に適用しても結果が変わらない', () => {
    const samples = [
      `build${GITHUB}V2`,
      `x${GITHUB_PAT}y`,
      `eyJsonParser.${JWT} ${JWT_KID_FIRST}`,
      `${AWS}${GITHUB}${SLACK}`,
      `use build${ANTHROPIC} and ${OPENAI_PROJECT}.`,
      'buildBearer demo buildtoken: demo buildtoken="one two"',
      `Authorization: Bearer ${GITHUB} and buildtoken=${AWS}`,
      `${GOOGLE}${OPENAI_LEGACY}`,
    ];
    for (const sample of samples) {
      const once = redactText(sample);
      assert.equal(redactText(once), once, sample);
    }
  });
});

describe('AO-026: 性能（ReDoS 対策。約 64 KiB の入力が実用的な時間で終わる）', () => {
  const SIZE = 64 * 1024;
  const repeat = (unit: string): string => unit.repeat(Math.ceil(SIZE / unit.length)).slice(0, SIZE);
  /** CI の低速な実行環境でも余裕を持たせた上限（実測は数十 ms 以下）。 */
  const LIMIT_MS = 1_000;

  const inputs: Record<string, string> = {
    'eyJ の連続（区切りなし）': repeat('eyJ'),
    'eyJ + 区切りの連続': repeat('eyJhbGci.'),
    'JWT 風の 3 区画の連続': repeat('eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJkZW1v.sig-_1 '),
    '偽 JWT（eyJ だらけの 1 区画 + 後続 2 区画）': `${'eyJ'.repeat(Math.floor(SIZE / 3) - 20)}.BBBBBBBB.CCCCCCCC`,
    'ghp_ + 15 文字の連続': repeat('ghp_' + 'a'.repeat(15)),
    'ghp_ の連続': repeat('ghp_'),
    'github_pat_ の連続': repeat('github_pat_'),
    'sk- の連続': repeat('sk-'),
    'sk-proj- の連続': repeat('sk-proj-'),
    'sk-proj- + 数字なしの長い本体': `sk-proj-${'a'.repeat(SIZE)}`,
    'sk- + 数字なしの長い英数字': `sk-${'a'.repeat(SIZE)}`,
    'xoxb- の連続': repeat('xoxb-'),
    'AKIA の連続': repeat('AKIA'),
    'AKIAAKIA… + 大文字の長い本体': `AKIA${'A'.repeat(SIZE)}`,
    'AIza の連続': repeat('AIza'),
    '英数字だけの長い 1 語': 'a'.repeat(SIZE),
    'ハイフンと英数字の長い 1 語': repeat('abc-'),
    '英数字とドットの連続（メール・URL の走査）': repeat('a.'),
    '@ の連続': repeat('a@'),
    'メールのローカル部が長く、ドメインが不完全': `${'a'.repeat(SIZE / 2)}@${'b.'.repeat(SIZE / 4)}`,
    '://の連続': repeat('a://'),
    '認証情報風の URL が不完全な連続': repeat('http://u:p'),
    'Bearer の連続': repeat('Bearer '),
    'token: の連続': repeat('buildtoken: '),
    'token= の連続（引用符の閉じなし）': repeat('buildtoken="'),
    '空白と token の連続': `token${' '.repeat(SIZE)}`,
    '通常の文章': repeat('The build finished in 12s: 3 passed, 0 failed. '),
  };

  for (const [name, text] of Object.entries(inputs)) {
    it(`${name}`, () => {
      const started = performance.now();
      const out = redactText(text);
      const elapsed = performance.now() - started;
      assert.equal(typeof out, 'string');
      assert.ok(elapsed < LIMIT_MS, `expected < ${LIMIT_MS}ms, got ${elapsed.toFixed(1)}ms`);
    });
  }
});

// ---------------------------------------------------------------------------
// 独立レビュー R1（PR #60）の指摘 HIGH-1〜4 / MEDIUM-1〜2 / LOW-1 の回帰テスト
// ---------------------------------------------------------------------------

/** 伏せ字の直後に英数字・`_` の断片が残っていないこと（`[REDACTED:API_KEY]_QRST…` のような取りこぼしを検出する）。 */
function assertNoFragmentAfterMark(output: string): void {
  assert.ok(!/\[REDACTED(?::[A-Z_]+)?\][A-Za-z0-9_]/.test(output), `fragment after mark: ${JSON.stringify(output)}`);
}

/** 期待どおりの出力になり、秘密値が残らず、再適用しても変わらないこと。 */
function assertRedacted(input: string, expected: string, secrets: readonly string[]): void {
  const out = redactText(input);
  assert.equal(out, expected, `input: ${JSON.stringify(input)}`);
  for (const secret of secrets) assert.ok(!out.includes(secret), `leaked ${JSON.stringify(secret)} in ${JSON.stringify(out)}`);
  assertNoFragmentAfterMark(out);
  assert.equal(redactText(out), out, `冪等: ${JSON.stringify(input)}`);
}

/** JWT ヘッダー（JSON）から `base64url(ヘッダー).eyJhIjoxfQ.TAILSIGNATURE` を組み立てる（ペイロードは `{"a":1}`）。 */
function jwtWithHeader(header: string, prefix = ''): string {
  return `${prefix}${Buffer.from(header, 'utf8').toString('base64url')}.eyJhIjoxfQ.TAILSIGNATURE`;
}

describe('AO-026 R1 HIGH-1: 同じ形式の一致が重なっても、後続のトークンを残さない', () => {
  const GH_A = 'ghp' + '_' + 'ABCDEFGHIJKLMNOP';
  const GH_B = 'ghp' + '_' + 'QRSTUVWXYZ123456';
  const GH_C = 'gho' + '_' + 'abcdefghijklmnop' + '7890';
  const LEGACY_A = 'sk' + '-' + 'aB1cD2eF3gH4iJ5kL6mN7oP8qR9sT0uV';
  const LEGACY_B = 'sk' + '-' + 'zY9xW8vU7tS6rQ5pO4nM3lK2jI1hG0fE';

  it('GitHub トークンが連なる形（先頭が前の本体の末尾と重なる）を 1 つにまとめる', () => {
    assertRedacted(`build${GH_A}${GH_B}`, `build${API_KEY}`, ['QRSTUVWXYZ123456', 'ABCDEFGHIJKLMNOP']);
    assertRedacted(`build${GH_A}${GH_B}${GH_C}`, `build${API_KEY}`, ['QRSTUVWXYZ123456', '7890']);
    assertRedacted(`x ${GH_A}${GH_B} y`, `x ${API_KEY} y`, ['QRSTUVWXYZ123456']);
  });

  it('旧形式の sk- が連なる形（`-` が前の本体を終わらせ、次の開始位置が重なる）でも後続を残さない', () => {
    assertRedacted(`build${LEGACY_A}${LEGACY_B}`, `build${API_KEY}`, ['zY9xW8vU7tS6rQ5pO4nM3lK2jI1hG0fE', 'tS6rQ5pO4nM3lK2jI1hG0fE']);
  });

  it('どの形式でも、同じ形式を 2 つ連結しても 1 つにまとまる', () => {
    for (const token of [GITHUB, GITHUB_OAUTH, GITHUB_PAT, AWS, SLACK, GOOGLE, ANTHROPIC, OPENAI_PROJECT, OPENAI_LEGACY]) {
      assertRedacted(`build${token}${token}`, `build${API_KEY}`, [token.slice(-12)]);
    }
    assertRedacted(`build${JWT}${JWT}`, `build${JWT_MARK}`, ['SigPart_abc-DEF123']);
  });
});

describe('AO-026 R1 HIGH-2: 埋め込まれたスキームが後続の認証スキーム・オプション・キーの値を消費しない', () => {
  it('buildToken の直後に別のスキーム（未引用・複数行引用・エスケープ引用符）が続いても、その値を伏せる', () => {
    assertRedacted('buildToken Bearer DEMOVALUE', 'buildToken Bearer [REDACTED]', ['DEMOVALUE']);
    assertRedacted('buildToken Bearer "oneUniqueX\ntwoUniqueY"', 'buildToken Bearer "[REDACTED]"', ['oneUniqueX', 'twoUniqueY']);
    assertRedacted('buildToken Bearer \\"oneUniqueX twoUniqueY\\"', 'buildToken Bearer [REDACTED]', ['oneUniqueX', 'twoUniqueY']);
    assertRedacted('buildToken Basic DEMOVALUE', 'buildToken Basic [REDACTED]', ['DEMOVALUE']);
    assertRedacted('Token Token Bearer DEMOVALUE', 'Token Token Bearer [REDACTED]', ['DEMOVALUE']);
    assertRedacted('buildBearer Basic Zm9vOmJhcg==', 'buildBearer Basic [REDACTED]', ['Zm9vOmJhcg==']);
  });

  it('直後が小文字のスキーム + 引用符付きの値でも、その値を伏せる', () => {
    assertRedacted('buildToken token "oneUniqueX twoUniqueY"', 'buildToken token "[REDACTED]"', ['oneUniqueX', 'twoUniqueY']);
  });

  it('直後が秘密のコマンドライン引数でも、その値を伏せる', () => {
    assertRedacted('buildToken --password DEMOVALUE', 'buildToken [REDACTED] [REDACTED]', ['DEMOVALUE']);
    assertRedacted('buildBearer --api-key DEMOVALUE next', 'buildBearer [REDACTED] [REDACTED] next', ['DEMOVALUE']);
    assertRedacted('Token -token "oneUniqueX twoUniqueY" end', 'Token [REDACTED] "[REDACTED]" end', ['oneUniqueX', 'twoUniqueY']);
  });

  it('直後が秘密キー（key: value / key=value / "key": "value"）でも、キーと値を 1 つの値として伏せる', () => {
    assertRedacted('buildToken password: DEMOVALUE', 'buildToken [REDACTED] [REDACTED]', ['DEMOVALUE']);
    assertRedacted('buildToken token=DEMOVALUE end', 'buildToken [REDACTED] end', ['DEMOVALUE']);
    // 引用区画直後の `:` で値を終えるのは、キー走査と同じ文法でキーとして読める区画だけ（AO-027 R3-H2）。1 回目は `"[REDACTED]": "[REDACTED]"` で、伏せ済みの `[REDACTED]` はキーとして読まないので、固定点は次の形
    assertRedacted('buildBearer "password": "oneUniqueX twoUniqueY"', 'buildBearer [REDACTED] "[REDACTED]"', ['oneUniqueX', 'twoUniqueY']);
    assertRedacted('Basic client_secret="oneUniqueX twoUniqueY" end', 'Basic [REDACTED] end', ['oneUniqueX', 'twoUniqueY']);
  });

  it('従来の挙動を保つ: 単独の値・折り返された継続行・非秘密のオプション', () => {
    assertRedacted('buildBearer demo', 'buildBearer [REDACTED]', ['demo']);
    assertRedacted('Bearer abcdefgh\n    ijklmnop\nnext', 'Bearer [REDACTED]\nnext', ['abcdefgh', 'ijklmnop']);
    assertRedacted('Token --verbose', 'Token [REDACTED]', ['--verbose']);
    assertRedacted('Bearer token', 'Bearer [REDACTED]', []);
  });
});

describe('AO-026 R1 HIGH-3: 署名の区画が次の JWT のヘッダーを兼ねる連なりでも、断片を残さない', () => {
  const H = 'eyJhbGciOiJIUzI1NiJ9';
  const P = 'eyJhIjoxfQ';

  it('2 つの JWT が署名の区画を共有して連なる形を 1 つにまとめる', () => {
    assertRedacted(`build${H}.${P}.${H}.${P}.TAILSIGNATURE`, `build${JWT_MARK}`, ['TAILSIGNATURE', P]);
  });

  it('3 つ以上連なる形、署名が空の形、後ろに別の語が続く形でも断片を残さない', () => {
    assertRedacted(`${H}.${P}.${H}.${P}.${H}.${P}.TAILSIGNATURE`, JWT_MARK, ['TAILSIGNATURE']);
    assertRedacted(`x ${H}.${P}.${H}.${P}.TAILSIGNATURE y`, `x ${JWT_MARK} y`, ['TAILSIGNATURE']);
    assertRedacted(`${JWT} ${JWT}`, `${JWT_MARK} ${JWT_MARK}`, ['SigPart_abc-DEF123']);
  });
});

describe('AO-026 R1 HIGH-4: 長い・URL 形式の最初のキーを持つ正当な JWT ヘッダーも伏せる', () => {
  it('キーに `:` `/` を含む JSON ヘッダー（reviewer の例）', () => {
    const jwt = jwtWithHeader('{"https://example.org/key":1,"alg":"HS256"}');
    assert.equal(jwt, 'eyJodHRwczovL2V4YW1wbGUub3JnL2tleSI6MSwiYWxnIjoiSFMyNTYifQ.eyJhIjoxfQ.TAILSIGNATURE');
    assertRedacted(jwt, JWT_MARK, ['TAILSIGNATURE', 'eyJhIjoxfQ']);
    assertRedacted(`x ${jwt} y`, `x ${JWT_MARK} y`, ['TAILSIGNATURE']);
    assertRedacted(jwtWithHeader('{"https://example.org/key":1,"alg":"HS256"}', 'build'), `build${JWT_MARK}`, ['TAILSIGNATURE']);
  });

  it('空白・エスケープ・Unicode エスケープを含むキー、先頭のキーが検査の上限を超えて長いヘッダー', () => {
    for (const header of [
      '{"alg" : "HS256"}',
      '{ "alg":"HS256"}'.replace('{ ', '{'),
      '{"a\\"b":1}',
      '{"\\u0061lg":"HS256"}',
      '{"a/b c":1}',
      `{"${'k'.repeat(120)}":1}`,
      `{"${'k'.repeat(300)}`.concat('":1}'),
    ]) {
      assertRedacted(jwtWithHeader(header), JWT_MARK, ['TAILSIGNATURE']);
    }
  });

  it('JSON の最初のキーにならないデコード結果は JWT とみなさない（ファイル名・識別子・不完全な JSON）', () => {
    for (const header of ['{"abc"}', '{"abcdef', '{abc:1}', '["a"]', '{"a\u0001b":1}']) {
      const text = jwtWithHeader(header);
      assert.equal(redactText(text), text, header);
    }
    for (const name of ['keyJsonParser.test.ts', 'monkeyJsonSchema.generated.d.ts', 'surveyJsonResultsFile.final.md', 'eyJsonHelper.test.ts', 'eyJsonParser.fileLong.name']) {
      assert.equal(redactText(name), name, name);
    }
  });
});

describe('AO-026 R1 MEDIUM-2: sk-proj- 等と旧形式の sk- は、本体の区画全体で数字などの有無を判定する', () => {
  it('数字が先頭 60 文字より後ろにある sk-proj- / sk-svcacct- / sk-admin-', () => {
    for (const kind of ['proj', 'svcacct', 'admin']) {
      const key = `sk-${kind}-${'Z'.repeat(65)}1234567890`;
      assertRedacted(`build${key}`, `build${API_KEY}`, ['1234567890']);
      assertRedacted(`x ${key} y`, `x ${API_KEY} y`, ['1234567890']);
    }
    assertRedacted('buildsk' + '-proj-' + 'Z'.repeat(65) + '1234567890', `build${API_KEY}`, ['1234567890']);
  });

  it('数字が全くない本体や短い本体は、従来どおり伏せない', () => {
    for (const text of [`task-implementation-${'a'.repeat(5)}`, `risk-admin-${'Z'.repeat(80)}`, `buildsk-proj-${'a1'.repeat(5)}`, `buildsk-admin-${'Z'.repeat(70)}`]) {
      assert.equal(redactText(text), text, text);
    }
  });

  it('旧形式 sk- も、数字・大文字・小文字が先頭 60 文字より後ろにあって揃う形を伏せる', () => {
    const body = 'a'.repeat(70) + 'B' + '1';
    assertRedacted(`buildsk-${body}`, `build${API_KEY}`, ['B1']);
    const lettersOnly = `task-${'z'.repeat(70)}B`;
    assert.equal(redactText(lettersOnly), lettersOnly, '数字のない本体は伏せない');
  });
});

describe('AO-026 R1 LOW-1: task-ant-analysis.ts のような通常のファイル名を sk-ant- として伏せない', () => {
  it('英数字が直接付いた `sk-ant-` は、実在する形式の構造（小文字 + 数字 2 桁 + `-` + 本体）を要求する', () => {
    for (const name of ['task-ant-analysis.ts', 'task-ant-analysis-report.md', 'src/task-ant-analysis/index.ts', 'risk-ant-colony-optimization.py', 'desk-ant-AbCdEfGh1', 'disk-ant-api-notes.md']) {
      assert.equal(redactText(name), name, name);
    }
    for (const prefix of ['api03', 'admin01', 'sid01', 'oat01']) {
      const key = `sk-ant-${prefix}-AbCdEfGhIjKlMnOp_q-R`;
      for (const [before, after] of [['build', ''], ['task', ''], ['build_', ' tail'], ['(', ')']] as const) {
        assertRedacted(`use ${before}${key}${after} here`, `use ${before}${API_KEY}${after} here`, ['AbCdEfGhIjKlMnOp']);
      }
    }
  });

  it('単独の語としての `sk-ant-` は従来どおり 8 文字以上で伏せる', () => {
    assertRedacted('key sk-ant-analysis end', `key ${API_KEY} end`, []);
    assertRedacted('key sk-ant-12345678 end', `key ${API_KEY} end`, ['12345678']);
  });
});

describe('AO-026 R1 MEDIUM-1 と性能: 64 KiB の敵対的入力が 1000ms 未満で終わる', () => {
  const SIZE = 64 * 1024;
  const repeat = (unit: string): string => unit.repeat(Math.ceil(SIZE / unit.length)).slice(0, SIZE);
  const LIMIT_MS = 1_000;
  const bs = (prefix: string): string => prefix + '\\'.repeat(SIZE - prefix.length);

  const inputs: Record<string, string> = {
    'buildtoken: + バックスラッシュ列（reviewer の再現入力）': bs('buildtoken: '),
    'buildtoken: + バックスラッシュ列 + 末尾の引用符': `${bs('buildtoken: ')}"`,
    'buildtoken: + バックスラッシュ列 + 末尾のエスケープ引用符': `${bs('buildtoken: ')}'x`,
    'buildtoken: + バックスラッシュと引用符の交互': `buildtoken: ${repeat('\\"')}`,
    'Authorization: + バックスラッシュ列': bs('Authorization: '),
    'Proxy-Authorization: + バックスラッシュ列 + 引用符': `${bs('Proxy-Authorization: ')}"`,
    'log cookie: + バックスラッシュ列': bs('log cookie: '),
    'Set-Cookie: + バックスラッシュ列 + 引用符': `${bs('x Set-Cookie: ')}'`,
    'Bearer + バックスラッシュ列': bs('Bearer '),
    'Token + バックスラッシュ列 + 引用符': `${bs('buildToken ')}"`,
    'buildtoken: + 引用符のない長い値': `buildtoken: ${'a'.repeat(SIZE)}`,
    'Authorization: " の連続（閉じない引用符）': repeat('Authorization: "'),
    'Authorization: \\" の連続': repeat('Authorization: \\"x'),
    'cookie: \' の連続': repeat("x cookie: '"),
    'buildtoken: \\\\" の連続': repeat('buildtoken: \\\\x" '),
    'Bearer \\" の連続': repeat('Bearer \\"'),
    'Bearer " の連続': repeat('Bearer "'),
    'Token Bearer の連続（スキームの入れ子）': repeat('Token Bearer '),
    'Token --password の連続': repeat('Token --password '),
    'Token password: の連続': repeat('Token password: '),
    'Token "password": の連続': repeat('Token "password": '),
    'Token token=x の連続': repeat('Token token=x '),
    'ghp_ の連続（開始位置の重なり）': repeat('ghp_'),
    'ghp_ + 16 文字の連続（開始位置の重なり）': repeat('ghp_' + 'a'.repeat(16)),
    'sk- + 英数字の連続（旧形式の開始位置の重なり）': repeat('sk-' + 'aB1'.repeat(11)),
    'sk-proj- + 数字なしの長い本体の連続': repeat('sk-proj-' + 'a'.repeat(100)),
    'sk-proj- の連続': repeat('sk-proj-'),
    'sk-ant- の連続': repeat('sk-ant-'),
    'sk-ant-api03- の連続': repeat('sk-ant-api03-'),
    'eyJ. の連続': repeat('eyJ.'),
    'eyJhbGciOiJIUzI1NiJ9. の連続（署名がヘッダーを兼ねる連なり）': repeat('eyJhbGciOiJIUzI1NiJ9.eyJhIjoxfQ.'),
    '長いキーの JWT ヘッダー風の連続': repeat(`eyJ${'a'.repeat(100)}.BBBBBBBB.`),
  };

  for (const [name, text] of Object.entries(inputs)) {
    it(name, () => {
      const started = performance.now();
      const out = redactText(text);
      const elapsed = performance.now() - started;
      assert.equal(typeof out, 'string');
      assert.ok(elapsed < LIMIT_MS, `expected < ${LIMIT_MS}ms, got ${elapsed.toFixed(1)}ms`);
    });
  }

  it('伏せ字化を済ませた出力に再適用しても結果が変わらず、時間も増えない（ghp_ の連続・eyJ. の連続・バックスラッシュ列）', () => {
    for (const text of [repeat('ghp_' + 'a'.repeat(16)), repeat('eyJhbGciOiJIUzI1NiJ9.eyJhIjoxfQ.'), bs('buildtoken: ')]) {
      const once = redactText(text);
      const started = performance.now();
      assert.equal(redactText(once), once);
      assert.ok(performance.now() - started < LIMIT_MS);
    }
  });
});

describe('AO-026 R1: 冪等性と断片の非残留', () => {
  it('R1 の指摘の入力を 2 回適用しても結果が変わらず、伏せ字の直後に断片が残らない', () => {
    const jwtLong = jwtWithHeader('{"https://example.org/key":1,"alg":"HS256"}', 'build');
    for (const sample of [
      'buildghp_ABCDEFGHIJKLMNOPghp_QRSTUVWXYZ123456',
      'buildToken Bearer DEMOVALUE',
      'buildToken Bearer "one\ntwo"',
      'buildToken Bearer \\"one two\\"',
      'buildToken --password DEMOVALUE',
      'buildToken password: DEMOVALUE',
      'buildeyJhbGciOiJIUzI1NiJ9.eyJhIjoxfQ.eyJhbGciOiJIUzI1NiJ9.eyJhIjoxfQ.TAILSIGNATURE',
      jwtLong,
      `buildsk-proj-${'Z'.repeat(65)}1234567890`,
      'task-ant-analysis.ts',
    ]) {
      const once = redactText(sample);
      assertNoFragmentAfterMark(once);
      assert.equal(redactText(once), once, sample);
    }
  });
});

// ---------------------------------------------------------------------------
// 独立レビュー R2（PR #60）の指摘 R2-1〜5 の回帰テストと、組み合わせ網羅テスト
// ---------------------------------------------------------------------------

describe('AO-026 R2: 文脈依存の規則は、未置換の原文から値の範囲を集めて統合する（順に置換しない）', () => {
  it('R2-1: 埋め込まれたスキームが、後続の埋め込まれたスキームと引用符付きの値を消費しない', () => {
    assertRedacted('buildToken buildBearer DEMOVALUE', 'buildToken [REDACTED] [REDACTED]', ['DEMOVALUE']);
    assertRedacted('buildToken Bearer DEMOToken "one two"', 'buildToken Bearer [REDACTED] "[REDACTED]"', ['DEMOToken', 'one two']);
    // 本体（main）でも漏れていた形
    assertRedacted('Token buildBearer DEMOVALUE', 'Token [REDACTED] [REDACTED]', ['DEMOVALUE']);
  });

  it('R2-2: 大文字・キャメルケースのコマンドライン引数も、単独・埋め込みを問わず同じ判定で値を伏せる', () => {
    assertRedacted('buildToken --apiKey DEMOVALUE', 'buildToken [REDACTED] [REDACTED]', ['DEMOVALUE']);
    assertRedacted('buildToken --Password DEMOVALUE', 'buildToken [REDACTED] [REDACTED]', ['DEMOVALUE']);
    assertRedacted('Token --apiKey DEMOVALUE', 'Token [REDACTED] [REDACTED]', ['DEMOVALUE']);
    // 単独（スキームなし）の判定と同じ
    assertRedacted('run --apiKey DEMOVALUE', 'run --apiKey [REDACTED]', ['DEMOVALUE']);
    assertRedacted('run --Password DEMOVALUE', 'run --Password [REDACTED]', ['DEMOVALUE']);
  });

  it('R2-3: コマンドライン引数の値も、エスケープされた引用符（`\\"…\\"`）を 1 つの値として読む', () => {
    assertRedacted('buildToken Bearer --password \\"one two\\"', 'buildToken Bearer [REDACTED] [REDACTED]', ['one two', 'one', 'two']);
    assertRedacted('run --password \\"one two\\" next', 'run --password [REDACTED] next', ['one', 'two']);
    assertRedacted('run --password "one two" next', 'run --password "[REDACTED]" next', ['one', 'two']);
    assertRedacted("run --password 'one two' next", "run --password '[REDACTED]' next", ['one', 'two']);
    // 引用符の途中から始まる語、閉じない引用符もただの文字として値に含める
    assertRedacted('run --password ab"one two"cd next', 'run --password [REDACTED] next', ['one', 'two']);
    assertRedacted('run --password "unclosed next', 'run --password [REDACTED] next', ['unclosed']);
  });

  it('R2-4: 継続行を伴う値は、先頭の語がスキームの値でも秘密キーの値でも、継続行まで伏せる', () => {
    assertRedacted('buildToken token: DEMOVALUE\n  TAILVALUE', 'buildToken [REDACTED] [REDACTED]', ['DEMOVALUE', 'TAILVALUE']);
    assertRedacted('token: DEMOVALUE\n  TAILVALUE', 'token: [REDACTED]', ['TAILVALUE']);
    // 行頭以外のキーや `=` 形式でも同じ（再適用で消える非冪等な残り方をしない）
    assertRedacted('x token: DEMOVALUE\n  TAILVALUE', 'x token: [REDACTED]', ['TAILVALUE']);
    assertRedacted('password=DEMOVALUE\n  TAILVALUE', 'password=[REDACTED]', ['TAILVALUE']);
    assertRedacted('run --password DEMOVALUE\n  TAILVALUE', 'run --password [REDACTED]', ['TAILVALUE']);
    // 継続トークンでない次の行（空白で区切られた複数語・インデントのない行）は残す
    assertRedacted('password=DEMOVALUE\nnext line', 'password=[REDACTED]\nnext line', ['DEMOVALUE']);
    assertRedacted('password=DEMOVALUE\n  two words', 'password=[REDACTED]\n  two words', ['DEMOVALUE']);
  });

  it('R2-5: JWT ヘッダーの最初の JSON キーが非 ASCII 文字を含んでも、UTF-8 として読んで JWT とみなす', () => {
    const jwt = jwtWithHeader('{"a名":1,"alg":"HS256"}', 'build');
    assert.equal(jwt, 'buildeyJh5ZCNIjoxLCJhbGciOiJIUzI1NiJ9.eyJhIjoxfQ.TAILSIGNATURE');
    assertRedacted(jwt, `build${JWT_MARK}`, ['TAILSIGNATURE', 'eyJhIjoxfQ']);
    assertRedacted(jwtWithHeader('{"aé名😀":1}'), JWT_MARK, ['TAILSIGNATURE']);
    // 検査の上限（64 文字 = 48 バイト）で多バイト文字が途中で切れても、判定できないものとして伏せる
    for (const pad of [44, 45, 46, 47]) assertRedacted(jwtWithHeader(`{"${'a'.repeat(pad)}😀":1}`), JWT_MARK, ['TAILSIGNATURE']);
    // JSON の文字列でない（制御文字・不正な UTF-8・不完全な JSON）ものは JWT とみなさない
    for (const text of ['eyJsonParser.test.ts', 'keyJsonParser.test.ts', 'eyJsonParser.eyJsonParser.eyJsonParser']) assert.equal(redactText(text), text);
  });

  it('ヘッダー・Cookie の値は、引用符付きでも `[REDACTED]` 1 つにまとめる（同じ範囲の秘密キーの規則に引用符を保たれない）。直前に英数字が付いた名前も対象', () => {
    assertRedacted('Authorization: "abc def"', 'Authorization: [REDACTED]', ['abc', 'def']);
    assertRedacted('x Cookie: token="oneUniqueX twoUniqueY" tail', 'x Cookie: [REDACTED]', ['oneUniqueX', 'twoUniqueY', 'tail']);
    assertRedacted('log buildAuthorization: oneUniqueX twoUniqueY', 'log buildAuthorization: [REDACTED]', ['oneUniqueX', 'twoUniqueY']);
    assertRedacted('log x_Cookie: sid=oneUniqueX; pref=twoUniqueY', 'log x_Cookie: [REDACTED]', ['oneUniqueX', 'twoUniqueY']);
  });

  it('閉じ引用符のないエスケープ引用符の直後のキー（`\\"token=abc`）も、引用符なしのキーとして値を伏せる', () => {
    assertRedacted('x \\"token=oneUniqueX', 'x \\"token=[REDACTED]', ['oneUniqueX']);
    assertRedacted('x \\"token=oneUniqueX twoUniqueY', 'x \\"token=[REDACTED] twoUniqueY', ['oneUniqueX']);
    assertRedacted('token=\\"token=\\"token=', 'token=[REDACTED]', []);
  });

  it('伏せ字化の結果は、範囲の統合の順序（キーとスキームの前後・隣り合う値）に依存しない', () => {
    assertRedacted('password=\\"abc def\\"ghi next', 'password=[REDACTED] next', ['abc', 'def', 'ghi']);
    assertRedacted('Bearer abcdef,Token ghijkl', 'Bearer [REDACTED],Token [REDACTED]', ['abcdef', 'ghijkl']);
  });
});

describe('AO-026 R2: 組み合わせ網羅（接頭辞 × スキーム・キー・オプションの連鎖 × 値の形）', () => {
  const leaked = (output: string): string[] => LEAK_FRAGMENTS.filter((fragment) => output.includes(fragment));

  for (const form of MATRIX_VALUE_FORMS) {
    it(`${form.name}: カナリアが redactText の出力に残らず、冪等である（全組み合わせ）`, () => {
      const failures: string[] = [];
      let count = 0;
      for (const { label, input } of matrixInputs()) {
        if (!label.endsWith(`/${form.name}`)) continue;
        count += 1;
        const out = redactText(input);
        const leak = leaked(out);
        if (leak.length > 0) failures.push(`leak ${leak.join(',')}: ${JSON.stringify(input)} -> ${JSON.stringify(out)}`);
        else if (redactText(out) !== out) failures.push(`not idempotent: ${JSON.stringify(input)} -> ${JSON.stringify(out)} -> ${JSON.stringify(redactText(out))}`);
      }
      assert.ok(count > 10_000, `組み合わせが少なすぎる: ${count}`);
      assert.equal(failures.length, 0, `${failures.length} / ${count} 件が失敗:\n${failures.slice(0, 8).join('\n')}`);
    });
  }
});

describe('AO-026 R2: 組み合わせ網羅（直前が区切り記号・改行の形。1 / 6 に間引く）', () => {
  it('カナリアが出力に残らず、冪等である', () => {
    const failures: string[] = [];
    let count = 0;
    for (const { input } of matrixInputs(6, 1, MATRIX_EXTRA_PREFIXES)) {
      count += 1;
      const out = redactText(input);
      if (LEAK_FRAGMENTS.some((fragment) => out.includes(fragment))) failures.push(`leak: ${JSON.stringify(input)} -> ${JSON.stringify(out)}`);
      else if (redactText(out) !== out) failures.push(`not idempotent: ${JSON.stringify(input)} -> ${JSON.stringify(out)}`);
    }
    assert.ok(count > 10_000, `組み合わせが少なすぎる: ${count}`);
    assert.equal(failures.length, 0, `${failures.length} / ${count} 件が失敗:\n${failures.slice(0, 8).join('\n')}`);
  });
});

describe('AO-026 R2: 性能（64 KiB の敵対的入力が 1000ms 未満で終わる）', () => {
  const SIZE = 64 * 1024;
  const repeat = (unit: string): string => unit.repeat(Math.ceil(SIZE / unit.length)).slice(0, SIZE);
  const LIMIT_MS = 1_000;

  const inputs: Record<string, string> = {
    'Token buildBearer の連続（スキームの連鎖）': repeat('Token buildBearer '),
    'Token Bearer Basic の連続': repeat('Token Bearer Basic '),
    'Cookie:\\ の連続（値がバックスラッシュで始まり、次のキーを含む）': repeat('Cookie:\\'),
    'Authorization:\\ の連続': repeat('Authorization:\\'),
    '継続行が全体に続く secret キーの連続': repeat('\n  buildtoken=token=token='),
    '継続行が全体に続く Bearer の連続': repeat('\n  Bearer token=abcd'),
    'Token --apiKey の連続': repeat('Token --apiKey '),
    '--password + 引用符のない長い値': `--password ${'a'.repeat(SIZE)}`,
    '--password "（閉じない引用符）の連続': repeat('--password "a '),
    "--password '（閉じない引用符）の連続": repeat("--password 'a "),
    '--password \\" の連続': repeat('--password \\"a '),
    '--password + バックスラッシュ列': `--password ${'\\'.repeat(SIZE)}`,
    '--password + バックスラッシュと引用符の交互': `--password ${repeat('\\"')}`,
    'token: 値 + 継続行の連続': `token: a${repeat('\n  abcd')}`,
    'Bearer 値 + 継続行の連続': `Bearer abcdef${repeat('\n  abcd')}`,
    'password= の連続（引用符の閉じなし）': repeat('password="'),
    'token= の連続（空白なし。値が次のキーを含む）': repeat('token='),
    'password: の連続（空白なし）': repeat('password:'),
    'token=\\" の連続（空白なし）': repeat('token=\\"'),
    'password=\\" の連続': repeat('password=\\"a '),
    'Token password: Token の連続': repeat('Token password: Token '),
    'Cookie: " の連続': repeat('x Cookie: "a '),
    'buildAuthorization: の連続': repeat('buildAuthorization: x '),
    '二重引用の Token の連続': repeat('Token "a" '),
    'ネストしたスキーム + 引用符': repeat('Token Bearer "a Token \'b" '),
    '多バイト JWT ヘッダー風の連続': repeat(`eyJ${'5ZCN'.repeat(30)}.BBBBBBBB.`),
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

describe('AO-026 R2: 線形時間（256 KiB の入力でも 1000ms 未満。値・継続行の読みを覚えていないと 2 乗時間になる入力）', () => {
  const SIZE = 256 * 1024;
  const repeat = (unit: string): string => unit.repeat(Math.ceil(SIZE / unit.length)).slice(0, SIZE);
  const LIMIT_MS = 1_000;

  const inputs: Record<string, string> = {
    'token= の連続（空白なし。値が次のキーを含む）': repeat('token='),
    'Cookie:\\ の連続': repeat('Cookie:\\'),
    '継続行が全体に続く secret キーの連続': repeat('\n  buildtoken=token=token='),
    '継続行が全体に続く token=abcd の連続': repeat('\n  token=abcd'),
    '継続行が全体に続く値の連続（行末が継続行）': repeat('token=abcd\n '),
    'Token password: Token の連続': repeat('Token password: Token '),
    '--password 値 の連続': repeat('--password abcd '),
  };

  for (const [name, text] of Object.entries(inputs)) {
    it(name, () => {
      const started = performance.now();
      redactText(text);
      const elapsed = performance.now() - started;
      assert.ok(elapsed < LIMIT_MS, `expected < ${LIMIT_MS}ms, got ${elapsed.toFixed(1)}ms`);
    });
  }
});

// ---------------------------------------------------------------------------
// 独立レビュー R3（PR #60）の指摘 R3-1 / R3-2 / R3-6 / R3-7 / R3-8 の回帰テスト
// （R3-3 / R3-4 / R3-5 と CLI・Unicode 空白は main にもある値の文法の問題のため #61（AO-027）で扱う）
// ---------------------------------------------------------------------------

describe('AO-026 R3-1: 最初のキーが非 ASCII 文字で始まる JWT ヘッダー（ey[IJKL]）も伏せる', () => {
  it('先頭のキーが多バイト文字（`eyL` で始まる）の JWT を、直前に英数字が付いても伏せる', () => {
    // `{"名":1,"alg":"HS256"}` は `eyLlkI0iOjEs…` で始まる（`eyJ` ではない）
    const input = jwtWithHeader('{"名":1,"alg":"HS256"}', 'build');
    assert.ok(input.startsWith('buildeyL'), input);
    assertRedacted(input, `build${JWT_MARK}`, ['TAILSIGNATURE', 'eyJhIjoxfQ', 'eyLlkI0']);
  });

  for (const [name, header] of [
    ['2 バイト文字', '{"é":1,"alg":"HS256"}'],
    ['3 バイト文字', '{"名前":1,"typ":"JWT"}'],
    ['4 バイト文字', '{"😀":1,"alg":"HS256"}'],
    ['非 ASCII 文字が続くキー', '{"キー名":"x","alg":"HS256"}'],
    ['エスケープで始まるキー', '{"\\u540d":1,"alg":"HS256"}'],
  ] as const) {
    it(`${name}: 接頭辞なしでも、接頭辞付きでも伏せる`, () => {
      assertRedacted(jwtWithHeader(header), JWT_MARK, ['TAILSIGNATURE']);
      assertRedacted(jwtWithHeader(header, 'build'), `build${JWT_MARK}`, ['TAILSIGNATURE']);
    });
  }

  it('JWT の連なり（署名が次の JWT のヘッダーを兼ねる）でも、非 ASCII 始まりのヘッダーの断片を残さない', () => {
    const first = jwtWithHeader('{"名":1,"alg":"HS256"}', 'build');
    const second = `${Buffer.from('{"名":2}', 'utf8').toString('base64url')}.eyJhIjoxfQ.SECONDTAILSIG`;
    const out = redactText(`${first.replace('TAILSIGNATURE', '')}${second}`);
    assert.ok(!out.includes('SECONDTAILSIG') && !out.includes('eyJhIjoxfQ'), out);
    assert.equal(redactText(out), out);
  });

  it('誤検出しない: `eyL` / `eyK` / `eyI` で始まるが、ヘッダーが JSON オブジェクトでない区画は伏せる対象にしない', () => {
    for (const text of [
      'buildeyLzzzzzzzz.eyJhIjoxfQ.TAILSIGNATURE', // デコードしても `{"…":` にならない
      'eyKaaaaaaaa.eyJhIjoxfQ.TAILSIGNATURE',
      'eyIaaaaaaaa.eyJhIjoxfQ.TAILSIGNATURE',
      'keyLoggerParser.eyJhIjoxfQ.helperTest', // 識別子
    ]) {
      assert.equal(redactText(text), text, text);
    }
  });
});

describe('AO-026 R3-2: ペイロードが 3 文字（`e30` = `{}`）の JWT も伏せる', () => {
  const HEADER = Buffer.from('{"alg":"HS256"}', 'utf8').toString('base64url');

  it('ヘッダーを検証できる JWT は、ペイロードが `e30` でも伏せる（接頭辞あり・なし）', () => {
    assertRedacted(`${HEADER}.e30.TAILSIGNATURE`, JWT_MARK, ['TAILSIGNATURE']);
    assertRedacted(`build${HEADER}.e30.TAILSIGNATURE`, `build${JWT_MARK}`, ['TAILSIGNATURE']);
    assertRedacted(jwtWithHeader('{"名":1}', 'build').replace('eyJhIjoxfQ', 'e30'), `build${JWT_MARK}`, ['TAILSIGNATURE']);
  });

  it('ヘッダーが JWT でない区画は、ペイロードが短くても伏せない（誤検出しない）', () => {
    for (const text of ['keyJsonParser.e30.helper', 'foo.e30.bar', 'configuration.e30.value']) assert.equal(redactText(text), text, text);
  });
});

describe('AO-026 R3-6: エスケープした引用値の後ろの継続行（CRLF・タブ）も、初回で伏せて冪等にする', () => {
  it('`--password \\"abc\\"` + CRLF + タブ + 継続行', () => {
    assertRedacted('--password \\"abc\\"\r\n\tCANARY', '--password [REDACTED]', ['abc', 'CANARY']);
  });

  it('`Bearer \\"abc\\"` と `password=\\"abc\\"` の後ろの継続行（CRLF・LF・タブ・空白）', () => {
    assertRedacted('Bearer \\"abc\\"\r\n\tCANARY', 'Bearer [REDACTED]', ['abc', 'CANARY']);
    assertRedacted('password=\\"abc\\"\r\n\tCANARY', 'password=[REDACTED]', ['abc', 'CANARY']);
    assertRedacted('password=\\"abc\\"\n  CANARY', 'password=[REDACTED]', ['abc', 'CANARY']);
    assertRedacted('Bearer \\"abc\\"\n CANARY', 'Bearer [REDACTED]', ['abc', 'CANARY']);
  });

  it('継続行が複数行続いても、後続のキーの値を含めて伏せる', () => {
    assertRedacted('token: \\"abc\\"\r\n\tONE\r\n\tTWO', 'token: [REDACTED]', ['abc', 'ONE', 'TWO']);
  });

  it('直後に文字が付いた形（`\\"a b\\"c`）の後ろの継続行も伏せる', () => {
    assertRedacted('password=\\"a b\\"c\r\n\tCANARY', 'password=[REDACTED]', ['CANARY']);
  });

  it('継続行でない次の行（インデントなし）は残す', () => {
    assertRedacted('password=\\"abc\\"\nNEXTLINE', 'password=[REDACTED]\nNEXTLINE', ['abc']);
  });

  it('既知の限界 (i) の原因は継続行ではない: 引用符が直前に付いた Cookie の中の引用符付きキー（値は残らない）', () => {
    // 引用符で始まる `"Cookie: ` の値が、次の引用符までで一度切れる別の原因。今回の PR では直さない（返却境界は値を残さない）
    const out = redactText('"Cookie: "password": CANARYZQ');
    assert.ok(!out.includes('CANARYZQ'), out);
  });
});

describe('AO-026 R3-8: 安全側に倒した過剰な伏せ字化（現状を固定する。AO-004 §4.7 に記録）', () => {
  it('`token` で終わる識別子は、自由文では秘密のキー・スキームとして扱い、後続の語を伏せる', () => {
    assert.equal(redactText('const maxToken = 123;'), 'const maxToken = [REDACTED];');
    assert.equal(redactText('Use buildToken for parsing'), 'Use buildToken [REDACTED] parsing');
  });

  it('構造化データのキー判定は変えない（数値項目を伏せない）', () => {
    assert.deepEqual(redactValue({ maxToken: 123 }), { maxToken: 123 });
  });
});

describe('AO-026 R3: 性能（64 KiB の敵対的入力が 1000ms 未満で終わる）', () => {
  const SIZE = 64 * 1024;
  const repeat = (unit: string): string => unit.repeat(Math.ceil(SIZE / unit.length)).slice(0, SIZE);
  const LIMIT_MS = 1_000;
  const KANJI_HEADER = Buffer.from('{"名":1,"alg":"HS256"}', 'utf8').toString('base64url');

  const inputs: Record<string, string> = {
    'eyL. の連続': repeat('eyL.'),
    'eyJ. の連続': repeat('eyJ.'),
    'eyK. eyI. eyL. eyJ. の連続': repeat('eyK.eyI.eyL.eyJ.'),
    'eyL の連続（区切りなし）': repeat('eyL'),
    '多バイトのヘッダー風の eyL 区画の連続': repeat(`eyL${'5ZCN'.repeat(30)}.e30.`),
    '正当な非 ASCII ヘッダーの JWT の連続': repeat(`${KANJI_HEADER}.e30.`),
    'e30 ペイロードの連続（短いペイロード）': repeat('eyJhbGciOiJIUzI1NiJ9.e30.'),
    '継続行の連鎖（エスケープ引用値 + CRLF・タブ）': repeat('--password \\"a\\"\r\n\tb\r\n\t'),
    '継続行の連鎖（Bearer のエスケープ引用値）': repeat('Bearer \\"a\\"\r\n\t'),
    '継続行の連鎖（password= のエスケープ引用値）': repeat('password=\\"a\\"\n '),
    '継続行だけが続く入力': `password=\\"a\\"${repeat('\r\n\tx')}`,
  };

  for (const [name, text] of Object.entries(inputs)) {
    it(name, () => {
      const started = performance.now();
      const once = redactText(text);
      const elapsed = performance.now() - started;
      assert.ok(elapsed < LIMIT_MS, `expected < ${LIMIT_MS}ms, got ${elapsed.toFixed(1)}ms`);
      const again = performance.now();
      assert.equal(redactText(once), once, '冪等');
      assert.ok(performance.now() - again < LIMIT_MS);
    });
  }
});

describe('AO-026 R3-7: 間引いた組み合わせ網羅にも、値の形の全形式が含まれる', () => {
  it('matrixInputs(40, 7) は値の形 5 種類をすべて含み、各形式が同数ある', () => {
    const counts = new Map<string, number>();
    for (const { label } of matrixInputs(40, 7)) {
      const form = label.slice(label.lastIndexOf('/') + 1);
      counts.set(form, (counts.get(form) ?? 0) + 1);
    }
    assert.deepEqual([...counts.keys()].sort(), MATRIX_VALUE_FORMS.map((f) => f.name).sort());
    assert.equal(new Set(counts.values()).size, 1, JSON.stringify([...counts]));
  });
});

// ---------------------------------------------------------------------------
// 独立レビュー R4（PR #60）の指摘 R4-1〜R4-4 の回帰テスト（main と比べた後退。R4-5 / R4-6 と、CLI・Unicode 空白等の main 既存の問題は #61 で扱う）
// ---------------------------------------------------------------------------

/** 出力にカナリアなどの断片が残らず、再適用しても結果が変わらないことを検証する。 */
function assertSealed(input: string, fragments: readonly string[]): string {
  const out = redactText(input);
  for (const fragment of fragments) assert.ok(!out.includes(fragment), `leaked ${JSON.stringify(fragment)}: ${JSON.stringify(input)} -> ${JSON.stringify(out)}`);
  assert.equal(redactText(out), out, `not idempotent: ${JSON.stringify(input)} -> ${JSON.stringify(out)}`);
  return out;
}

describe('AO-026 R4-1: メールアドレス・URL 認証情報も、既知トークン・文脈依存の規則と同じ原文から範囲を集めて統合する', () => {
  const LOCAL_TOKEN = 'ghp' + '_' + '0123456789012345';

  it('ローカル部の途中にトークンが含まれる（包含）: メールアドレス全体を 1 つにまとめて伏せる（main と同じ）', () => {
    assert.equal(redactText(`alice${LOCAL_TOKEN}@canary.example`), '[REDACTED:EMAIL]');
    assert.equal(redactText(`See alice${LOCAL_TOKEN}@canary.example now`), 'See [REDACTED:EMAIL] now');
  });

  it('トークンの終端がメールアドレスの外へはみ出す（交差）: 全体を 1 つにまとめ、断片を残さない', () => {
    const crossing = `bob@x.example${AWS.slice(0, 20)}`;
    const out = assertSealed(crossing, ['ABCDEFGHIJKLMNOP', 'bob', 'x.example']);
    assert.ok(!/\[REDACTED(?::[A-Z_]+)?\][A-Za-z0-9]/.test(out), out);
  });

  it('メールアドレスの手前から始まるトークンも、後ろのドメインまで含めて 1 つにまとめる', () => {
    for (const token of [GITHUB, GITHUB_PAT, SLACK, ANTHROPIC]) {
      const out = assertSealed(`x${token}@canary.example`, ['canary.example', token.slice(4, 24)]);
      assert.equal(out, '[REDACTED:EMAIL]', token);
    }
  });

  it('トークンだけがローカル部を占めるとき（`token@host`）は、トークンの種別で伏せる', () => {
    assert.equal(redactText(`${GITHUB}@canary.example`), API_KEY);
  });

  it('URL 認証情報は従来どおり `[REDACTED]@host` にし、メールアドレスとして重ねて伏せない', () => {
    assert.equal(redactText('https://user:pass@host.example/path'), 'https://[REDACTED]@host.example/path');
    assert.equal(redactText(`https://user:${GITHUB}@host.example/path`), 'https://[REDACTED]@host.example/path');
  });

  it('メールアドレスの範囲を集める処理は線形時間（`@` の連続・長い英数字の連続）', () => {
    for (const text of ['a@'.repeat(32 * 1024), `${'a'.repeat(64 * 1024)}@x.example`, `${'ghp_'.repeat(16 * 1024)}@x.example`]) {
      const started = performance.now();
      redactText(text);
      assert.ok(performance.now() - started < 1_000);
    }
  });
});

describe('AO-026 R4-2: エスケープの深さが違う引用付きキーも、安全側でキーとして扱う', () => {
  const OPENERS_CLOSERS: ReadonlyArray<[string, string]> = [
    ['\\"', '"'],
    ['"', '\\"'],
    ['\\\\\\"', '"'],
    ['\\"', '\\\\"'],
    ['\\\\"', '\\"'],
    ["\\'", "'"],
    ["'", "\\'"],
  ];

  it('reviewer の入力: `--password \\"password": CANARY`', () => {
    const out = assertSealed('--password \\"password": CANARY', ['CANARY']);
    assert.ok(out.startsWith('--password [REDACTED]'), out);
  });

  it('コマンドライン引数・開きと閉じの深さ・区切りの全組み合わせで、値を残さず冪等', () => {
    for (const flag of ['--password', '-token', '--apiKey', '--Secret']) {
      for (const key of ['password', 'token', 'client_secret']) {
        for (const [open, close] of OPENERS_CLOSERS) {
          for (const sep of [': ', ':', '=', ' = ']) assertSealed(`${flag} ${open}${key}${close}${sep}CANARYZQ`, ['CANARYZQ']);
        }
      }
    }
  });

  it('コマンドライン引数以外（行頭・スキーム・ヘッダー・Cookie の値の位置）でも同じ', () => {
    for (const [open, close] of OPENERS_CLOSERS) {
      assertSealed(`${open}password${close}: CANARYZQ`, ['CANARYZQ']);
      assertSealed(`x ${open}token${close}=CANARYZQ`, ['CANARYZQ']);
      assertSealed(`Bearer ${open}password${close}: CANARYZQ`, ['CANARYZQ']);
      assertSealed(`Cookie: ${open}password${close}: CANARYZQ`, ['CANARYZQ']);
    }
  });

  it('誤検出しない: 秘密でないキーは、深さが違っても値を伏せない', () => {
    assert.equal(redactText('x \\"name": value'), 'x \\"name": value');
    assert.equal(redactText('x "mode\\": value'), 'x "mode\\": value');
  });
});

describe('AO-026 R4-3 / R4-4: 範囲の統合で引用符が消え、コロンが新たに値の一部になる形も、1 回目から安定した結果にする', () => {
  const inputs = [
    'Bearer password="password": CANARYZQ',
    'Basic password="password": CANARYZQ',
    'Token password="password": CANARYZQ',
    'bearer password="password": CANARYZQ',
    '"Cookie: "password": CANARYZQ',
    '"Set-Cookie: "password": CANARYZQ',
    "'Cookie: 'password': CANARYZQ",
    'build"Cookie: "token": CANARYZQ',
  ];

  for (const input of inputs) {
    it(JSON.stringify(input), () => {
      assertSealed(input, ['CANARYZQ']);
    });
  }

  it('結果は 2 回目以降も同じ表現のまま（reviewer の例）', () => {
    assert.equal(redactText('Bearer password="password": CANARYZQ'), 'Bearer [REDACTED] [REDACTED]');
    assert.equal(redactText('"Cookie: "password": CANARYZQ'), '"Cookie: [REDACTED]');
  });
});

describe('AO-026 R4: 先に置換された規則が引用符を消費した結果、あとの規則の範囲が延びる形を、原文の上で再現する（main と比べて値を残さない）', () => {
  const cases: ReadonlyArray<[string, string]> = [
    ['引用符で囲まれた Cookie の開き引用符が、スキームの値（`\\"\\"`）に覆われる', 'Basic \\"\\"Cookie:\\"CANARYZQ'],
    ['同上（Set-Cookie・大文字のスキーム）', 'TOKEN \\"\\"Set-Cookie:\\"CANARYZQ'],
    ['Cookie の引用値の閉じ引用符が、内側の Authorization の引用値に消費される（改行をまたぐ）', 'Cookie:"Authorization:"\n"\n"CANARYZQ'],
    ['同上（閉じ引用符の直前にエスケープ・後ろに空白）', 'Cookie:\\"Authorization:" \n"\nCANARYZQ"'],
    ['キーの引用値の閉じ引用符が、内側のスキームの引用値に消費される', 'apikey=\\"token\t\\"\\" CANARYZQ\\"'],
    ['キーの引用値が閉じなくなる（内側の Authorization ヘッダーが行末まで読む）', 'Password="Authorization:Q"\nCANARYZQ'],
    ['ヘッダー値の途中の引用符を、内側の引用値が消費する', 'ApiKey:Q"token "e\n"\nCANARYZQ"'],
  ];

  for (const [name, input] of cases) {
    it(name, () => {
      assertSealed(input, ['CANARYZQ']);
    });
  }

  it('外側の範囲が内側を含むだけの形は延ばさない（後続の行を巻き込まない）', () => {
    const text = 'Authorization: token="abc"\nnext: line "quoted" value\nlast line';
    const out = redactText(text);
    assert.ok(out.includes('next: line "quoted" value'), out);
    assert.ok(out.endsWith('last line'), out);
  });

  it('延長の走査量には上限があり、閉じ引用符を消費する形が大量にあっても線形時間で終わる', () => {
    const unit = 'password="x \\"token\\" y"\n';
    for (const text of [unit.repeat(3000), 'Cookie:"A:"\n"\n'.repeat(4000), 'k="Authorization:Q"\n'.repeat(3000)]) {
      const started = performance.now();
      const once = redactText(text);
      assert.ok(performance.now() - started < 1_000, `${text.slice(0, 20)}`);
      assert.equal(redactText(once), once);
    }
  });
});

describe('AO-026 R4: 固定点まで繰り返す（redactText は redactTextPass を、結果が変わらなくなるまで適用する）', () => {
  it('redactText の出力は、再適用しても変わらない（構造化した入力の組み合わせ）', () => {
    const pieces = ['Bearer ', 'password=', '"', '\\"', '"password": ', 'Cookie: ', `${GITHUB}`, '@canary.example', 'CANARYZQ', '\n', ' ', '--token '];
    let seed = 12345;
    const next = (): number => {
      seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
      return seed / 4294967296;
    };
    for (let n = 0; n < 4000; n += 1) {
      let text = '';
      for (let k = 0, count = 2 + Math.floor(next() * 6); k < count; k += 1) text += pieces[Math.floor(next() * pieces.length)] as string;
      const out = redactText(text);
      assert.equal(redactText(out), out, JSON.stringify(text));
    }
  });

  it('伏せるものがない入力は 1 回の検査で返す（そのまま）', () => {
    const text = 'a plain sentence with src/core/redaction/redact.ts and keyJsonParser.test.ts';
    assert.equal(redactText(text), text);
    assert.equal(redactTextPass(text), text);
  });
});

describe('AO-026 R4: 性能（64 KiB の敵対的入力が 1000ms 未満で終わる）', () => {
  const SIZE = 64 * 1024;
  const repeat = (unit: string): string => unit.repeat(Math.ceil(SIZE / unit.length)).slice(0, SIZE);
  const LIMIT_MS = 1_000;
  const inputs: Record<string, string> = {
    'メールアドレスの連続（トークンがローカル部に含まれる）': repeat(`alice${'ghp' + '_' + '0123456789012345'}@canary.example `),
    '`@` の連続': repeat('a@'),
    'URL 認証情報の連続': repeat('https://user:pass@host.example/p '),
    '深さの違う引用付きキーの連続': repeat('--password \\"password": X '),
    '引用符の消費（閉じ引用符を内側の範囲が覆う）の連続': repeat('password="x \\"token\\" y"\n'),
    'Cookie の引用符と Authorization の連続': repeat('Cookie:"Authorization:"\n"\n'),
    'Bearer + 引用付きキーの連続': repeat('Bearer password="password": X '),
    '引用付き Cookie の連続（開き引用符がスキームに覆われる）': repeat('Basic \\"\\"Cookie:\\"X '),
    '固定点まで複数回かかる入力（Bearer + 引用付きキー、改行区切り）': repeat('"Cookie: "password": CANARYZQ\nBearer password="password": CANARYZQ\n'),
  };

  for (const [name, text] of Object.entries(inputs)) {
    it(name, () => {
      const started = performance.now();
      const once = redactText(text);
      const elapsed = performance.now() - started;
      assert.ok(elapsed < LIMIT_MS, `expected < ${LIMIT_MS}ms, got ${elapsed.toFixed(1)}ms`);
      assert.equal(redactText(once), once, '冪等');
    });
  }
});

// ---------------------------------------------------------------------------
// 独立レビュー R5（PR #60）の指摘 R5-1 / R5-2 / R5-4 / R5-5 の回帰テスト（すべて合成値）
// ---------------------------------------------------------------------------

/** 配布衛生テストが実機のパスとみなさないよう、ホームパスのディレクトリ名は連結で組み立てる。 */
const HOME_DIR = 'ho' + 'me';
const USERS_DIR = 'Us' + 'ers';
const HOME_MARK = '<HOME>';

/** ユーザー名 `user` を持つホームパス（Windows の 3 形式・POSIX 2 形式・WSL 2 形式。ユーザー名のあとは `tail` が続く）。 */
function homePathForms(user: string, tail = ''): Array<[string, string]> {
  return [
    ['Windows（バックスラッシュ）', `C:\\${USERS_DIR}\\${user}${tail}`],
    ['Windows（スラッシュ）', `c:/${USERS_DIR}/${user}${tail}`],
    ['Windows（二重バックスラッシュ）', `D:\\\\${USERS_DIR}\\\\${user}${tail}`],
    ['Linux', `/${HOME_DIR}/${user}${tail}`],
    ['macOS', `/${USERS_DIR}/${user}${tail}`],
    ['WSL（マウント）', `/mn` + `t/c/${USERS_DIR}/${user}${tail}`],
    ['WSL（UNC）', `\\\\wsl$\\Ubuntu\\${HOME_DIR}\\${user}${tail}`],
  ];
}

/** 完全な伏せ字を除いたあとに、伏せ字の断片（`:API_KEY]` 等）が残っていないこと。 */
function assertMarkersIntact(output: string, context: string): void {
  const rest = output.replace(/\[REDACTED(?::(?:API_KEY|EMAIL|JWT|PRIVATE_KEY|UUID|HEX))?\]|<HOME>/g, '');
  for (const fragment of ['REDACTED', 'API_KEY', 'EMAIL]', 'JWT]', 'PRIVATE_KEY', 'UUID]', 'HEX]', 'HOME']) {
    assert.ok(!rest.includes(fragment), `伏せ字が分断された (${fragment}): ${context} -> ${JSON.stringify(output)}`);
  }
}

describe('AO-026 R5-1: ホームパスも、トークン・メールアドレス等と同じ原文から範囲を集めて統合する（伏せ字を分断しない）', () => {
  const GH_TOKEN = 'ghp' + '_' + '0123456789abcdef';
  const JWT_IN_PATH = 'eyJ' + 'hbGciOiJIUzI1NiJ9' + '.' + 'eyJhIjoxfQ' + '.' + 'SigPartAbc';

  it('ユーザー名にトークンが入り、その後ろに文字が続く（R5-1 の入力）: 全体を `<HOME>` にし、断片を残さない', () => {
    for (const [name, home] of homePathForms(`alice${GH_TOKEN}_CANARY`, '\\file')) {
      const out = redactText(`${home}`);
      assert.ok(!out.includes('CANARY') && !out.includes('0123456789abcdef'), `${name}: ${out}`);
      assertMarkersIntact(out, name);
      assert.equal(redactText(out), out, `冪等: ${name}`);
    }
    assert.equal(redactText(`C:\\${USERS_DIR}\\alice${GH_TOKEN}_CANARY\\file`), `${HOME_MARK}\\file`);
    assert.equal(redactText(`/${HOME_DIR}/alice${GH_TOKEN}_CANARY/file`), `${HOME_MARK}/file`);
    assert.equal(redactText(`/mn` + `t/c/${USERS_DIR}/alice${GH_TOKEN}_CANARY/file`), `${HOME_MARK}/file`);
  });

  it('ユーザー名が既知トークン・JWT・メールアドレスと交差する形でも `<HOME>` に統合する', () => {
    for (const user of [`alice${AWS}CANARY`, `${GITHUB}.CANARY`, `${SLACK}-CANARY`, `${GOOGLE}CANARY`, `alice${JWT_IN_PATH}`, `bob@canary.example`, `x${GH_TOKEN}@canary.example`]) {
      for (const [name, home] of homePathForms(user, '/rest')) {
        const out = redactText(`see ${home} end`);
        assert.ok(!out.includes('CANARY') && !out.includes('canary.example') && !out.includes('SigPart'), `${name} ${user}: ${out}`);
        assertMarkersIntact(out, `${name} ${user}`);
        assert.equal(redactText(out), out, `冪等: ${name} ${user}`);
        assert.ok(out.startsWith('see ') && out.endsWith(' end'), out);
      }
    }
  });

  it('ホームパスの直後に PEM の秘密キーが続く形（マーカー内の `:` でユーザー名が止まらない）', () => {
    const pem = '-----BEGIN ' + 'PRIVATE KEY-----\nabc\n-----END ' + 'PRIVATE KEY-----';
    for (const [name, home] of homePathForms(pem)) {
      const out = redactText(home);
      assert.ok(!out.includes('abc'), name);
      assertMarkersIntact(out, name);
      assert.equal(redactText(out), out, `冪等: ${name}`);
    }
    assert.equal(redactText(`C:\\${USERS_DIR}\\${'-----BEGIN ' + 'PRIVATE KEY-----'}`), HOME_MARK);
  });

  it('すでに伏せ字になった原文（前の適用の出力）の上でも、ホームパスが伏せ字を分断しない', () => {
    assert.equal(redactText(`C:\\${USERS_DIR}\\alice${API_KEY}\\file`), `${HOME_MARK}\\file`);
    assert.equal(redactText(`/${HOME_DIR}/alice${API_KEY}_x/file`), `${HOME_MARK}/file`);
    assert.equal(redactText(`${API_KEY}/${HOME_DIR}/x`), `${API_KEY}${HOME_MARK}`);
  });

  it('ユーザー名に空白を含む Windows のパスが、次のドライブのパスの先頭を飲み込んでも、後ろのユーザー名を残さない', () => {
    const out = redactText(`C:\\${USERS_DIR}\\alice D:\\${USERS_DIR}\\CANARYZQ tail`);
    assert.ok(!out.includes('CANARYZQ'), out);
    assertMarkersIntact(out, out);
    assert.equal(redactText(out), out);
  });

  it('ホームパスは従来どおり `<HOME>` にし、周辺の文は変えない（回帰）', () => {
    assert.equal(redactText(`open C:\\${USERS_DIR}\\alice\\file.txt now`), `open ${HOME_MARK}\\file.txt now`);
    assert.equal(redactText(`open /${HOME_DIR}/alice/src/x.ts now`), `open ${HOME_MARK}/src/x.ts now`);
    assert.equal(redactText(`open /${USERS_DIR}/alice/src/x.ts now`), `open ${HOME_MARK}/src/x.ts now`);
    assert.equal(redactText('open /root/src/x.ts now'), `open ${HOME_MARK}/src/x.ts now`);
    assert.equal(redactText(`\\\\wsl$\\Ubuntu\\${HOME_DIR}\\alice\\x`), `${HOME_MARK}\\x`);
  });

  it('PEM・UUID・16 進は、トークン・メールアドレス・ホームパスと隣り合っても伏せ字を分断しない', () => {
    const pem = '-----BEGIN ' + 'PRIVATE KEY-----\nabc\n-----END ' + 'PRIVATE KEY-----';
    const uuid = '123e4567-e89b-12d3-a456-426614174000';
    const hex = '0123456789abcdef0123456789abcdef';
    const neighbors = ['', 'x', ':', '=', '@', '/', '\\', '[', ']', '-', '_', '.', ' ', '"', GH_TOKEN, 'alice@canary.example', `C:\\${USERS_DIR}\\`, `/${HOME_DIR}/`, 'Bearer ', 'password='];
    for (const piece of [pem, uuid, hex]) {
      for (const before of neighbors) {
        for (const after of neighbors) {
          const input = `${before}${piece}${after}`;
          const out = redactText(input);
          assertMarkersIntact(out, JSON.stringify(input));
          assert.equal(redactText(out), out, `冪等: ${JSON.stringify(input)}`);
        }
      }
    }
  });
});

describe('AO-026 R5-2: メールアドレスは `@` ごとに独立した候補として左右を検査する（先頭の 1 件の後ろの `@` も見る）', () => {
  const GH_TOKEN = 'ghp' + '_' + '0123456789abcdef';

  it('トークン + `@` + 短いドメイン + `@` + 別のドメイン（R5-2 の入力）: 後続のドメインを残さない', () => {
    const out = redactText(`${GH_TOKEN}@a.bb@CANARY.org`);
    assert.ok(!out.includes('CANARY') && !out.includes('a.bb'), out);
    assertMarkersIntact(out, out);
    assert.equal(redactText(out), out);
  });

  it('`@` が連続する・メールアドレスの末尾が次のメールアドレスの先頭を兼ねる形で、どの区画のカナリアも残さない', () => {
    for (const input of [
      'alice@a.bb@CANARY.org',
      '@@@alice@CANARY.org',
      'alice@a.bb@c.dd@CANARY.org',
      'CANARY@a.bb@c.dd',
      'a.bb@CANARY.org@e.ff',
      `alice${GH_TOKEN}@CANARY.org`,
      `${GH_TOKEN}@@a.bb@CANARY.org`,
      `x@${GH_TOKEN}.org@CANARY.org`,
    ]) {
      const out = redactText(input);
      assert.ok(!out.includes('CANARY'), `${input} -> ${out}`);
      assertMarkersIntact(out, input);
      assert.equal(redactText(out), out, `冪等: ${input}`);
    }
  });

  it('メールアドレス 1 件の出力は従来どおり、URL 認証情報の `@` はメールアドレスとして重ねない', () => {
    assert.equal(redactText('write to alice@canary.example today'), 'write to [REDACTED:EMAIL] today');
    assert.equal(redactText('https://user:pass@host.example/path'), 'https://[REDACTED]@host.example/path');
    assert.equal(redactText('https://user:pass@host.example/path mail alice@canary.example'), 'https://[REDACTED]@host.example/path mail [REDACTED:EMAIL]');
  });
});

describe('AO-026 R5-5: 前に英数字が付く sk-proj- 等は、実在する形式の構造（本体 40 文字以上・数字と大文字）を求める', () => {
  it('日付や名前を含む通常のファイル名・識別子を変えない（R5-5 の入力）', () => {
    for (const text of [
      'task-proj-20261219-integration-test.ts',
      'task-proj-20261219-integration-test-for-the-redaction-module-and-the-adapter-v2.ts',
      'risk-admin-20261219-dashboard-configuration-for-the-operations-console.tsx',
      'mask-svcacct-20261219-migration-plan-for-the-service-accounts-review.md',
      'src/core/task-proj-20261219-integration-test.ts',
    ]) {
      assert.equal(redactText(text), text, text);
    }
  });

  it('実在する形式（本体 40 文字以上・数字と大文字を含む）は、英数字が付いていても伏せる', () => {
    for (const kind of ['proj', 'svcacct', 'admin']) {
      const body = 'T3BlbkFJ' + 'aB1cD2eF3gH4iJ5kL6mN7oP8qR9sT0uV1wX2';
      assert.ok(body.length >= 40);
      assertRedacted(`build${'sk-' + kind + '-'}${body}`, `build${API_KEY}`, [body.slice(8, 28)]);
      assertRedacted(`x_${'sk-' + kind + '-'}${body} y`, `x_${API_KEY} y`, [body.slice(8, 28)]);
    }
  });

  it('本体が 40 文字未満・数字がない・大文字がない形は、英数字が付いていれば伏せない', () => {
    const shortBody = 'aB1cD2eF3gH4iJ5kL6mN7oP8qR9sT0uV1wX2'.slice(0, 39);
    const noUpper = 'g1h2i3j4k5'.repeat(5);
    const noDigit = 'aBcDeFgHiJ'.repeat(5);
    for (const body of [shortBody, noUpper, noDigit]) {
      const text = `build${'sk-proj-'}${body}`;
      assert.equal(redactText(text), text, body);
    }
  });

  it('単独の語として現れる形は従来どおり（20 文字以上で数字を含めば）伏せる。検出率を落とさない', () => {
    for (const kind of ['proj', 'svcacct', 'admin']) {
      const key = `sk-${kind}-` + 'abcdefghij' + '1234567890';
      assertRedacted(`key ${key} end`, `key ${API_KEY} end`, ['abcdefghij1234']);
      assertRedacted(`${key}`, API_KEY, ['abcdefghij1234']);
    }
    const lower = 'sk-proj-' + 'g1h2i3j4k5'.repeat(3);
    assertRedacted(`using ${lower}`, `using ${API_KEY}`, ['g1h2i3j4k5']);
  });
});

describe('AO-026 R5-4: 固定点の上限に達しても、未収束の結果を返さない', () => {
  /** 結果が変わる適用の回数（固定点に達するまで）。 */
  function changingPasses(text: string): number {
    let current = text;
    let count = 0;
    for (;;) {
      const next = redactTextPass(current);
      if (next === current) return count;
      current = next;
      count += 1;
    }
  }

  // 1 回目の出力 `password=[REDACTED]` + 改行 + 継続行を、2 回目（base の範囲）が伏せる、複数回の適用が必要な入力（AO-027 独立レビュー R7 で、合成の構造に合わせて差し替え）
  const MULTI_PASS = 'password=abc"z"\n\tCANARYZQ';

  it('上限以内で収束する入力は、redactText と同じ結果を返す', () => {
    const needed = changingPasses(MULTI_PASS);
    assert.ok(needed >= 2, `複数回の適用が必要な入力であること (${needed})`);
    assert.equal(redactTextWithPassLimit(MULTI_PASS, needed), redactText(MULTI_PASS));
    assert.equal(redactTextWithPassLimit(MULTI_PASS, needed + 5), redactText(MULTI_PASS));
    assert.equal(redactTextWithPassLimit('plain text only', 0), 'plain text only');
  });

  it('上限までに収束しない入力は、未収束の結果ではなく全文を固定の伏せ字にする', () => {
    const needed = changingPasses(MULTI_PASS);
    for (const limit of [0, needed - 1]) {
      const out = redactTextWithPassLimit(MULTI_PASS, limit);
      assert.equal(out, '[REDACTED]', `limit ${limit}`);
      assert.ok(!out.includes('CANARYZQ'));
      assert.equal(redactText(out), out, '固定の伏せ字自体は固定点');
      assert.equal(redactTextPass(out), out);
    }
    // 未収束の途中結果（1 回だけ適用した結果）は、まだ値を含む形のまま変わりうる。そのまま返さないことを確かめる
    assert.notEqual(redactTextWithPassLimit(MULTI_PASS, needed - 1), redactTextPass(MULTI_PASS));
  });

  it('redactText の結果は常に固定点である（上限を超える入力を作れる限り、固定の伏せ字か収束した結果）', () => {
    const pieces = ['Bearer ', 'password=', '"', '\\"', '"password": ', 'Cookie: ', 'CANARYZQ', '\n', ' ', '--token ', `C:\\${USERS_DIR}\\`, 'a@', 'b.cc'];
    let seed = 777;
    const next = (): number => {
      seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
      return seed / 4294967296;
    };
    for (let n = 0; n < 3000; n += 1) {
      let text = '';
      for (let k = 0, count = 2 + Math.floor(next() * 7); k < count; k += 1) text += pieces[Math.floor(next() * pieces.length)] as string;
      const out = redactText(text);
      assert.equal(redactTextPass(out), out, `固定点ではない: ${JSON.stringify(text)} -> ${JSON.stringify(out)}`);
    }
  });
});

describe('AO-026 R5: マーカー（`[REDACTED...]` と `<HOME>`）が後続の規則で分断されない', () => {
  const GH_TOKEN = 'ghp' + '_' + '0123456789abcdef';
  const pieces: ReadonlyArray<[string, string]> = [
    ['トークン', GH_TOKEN],
    ['AKIA', AWS],
    ['JWT', JWT],
    ['メール', 'alice@canary.example'],
    ['URL 認証情報', 'https://user:pass@host.example/p'],
    ['Windows ホーム', `C:\\${USERS_DIR}\\alice`],
    ['POSIX ホーム', `/${HOME_DIR}/alice`],
    ['PEM', '-----BEGIN ' + 'PRIVATE KEY-----\nabc\n-----END ' + 'PRIVATE KEY-----'],
    ['UUID', '123e4567-e89b-12d3-a456-426614174000'],
    ['16 進', '0123456789abcdef0123456789abcdef'],
    ['Bearer の値', 'Bearer abc123xyz'],
    ['キーの値', 'password=abc123xyz'],
  ];
  const contexts = ['', 'x', ':', '=', '@', '/', '\\', '[', ']', '-', '_', '.', ' ', '"', `C:\\${USERS_DIR}\\`, `/${HOME_DIR}/`, '@a.bb', 'password=', 'Bearer '];

  it('各伏せ字を作る入力を、前後のあらゆる文脈と組み合わせても、断片が残らず冪等である', () => {
    for (const [name, piece] of pieces) {
      for (const before of contexts) {
        for (const after of contexts) {
          const input = `${before}${piece}${after}`;
          const out = redactText(input);
          assertMarkersIntact(out, `${name}: ${JSON.stringify(input)}`);
          assert.equal(redactText(out), out, `冪等 ${name}: ${JSON.stringify(input)}`);
        }
      }
    }
  });

  it('すでにある伏せ字（前の適用の出力）の内側に範囲の境界が入る形は、伏せ字の全体を含めて伏せる', () => {
    for (const mark of ['[REDACTED]', API_KEY, JWT_MARK, '[REDACTED:EMAIL]', '[REDACTED:PRIVATE_KEY]', HOME_MARK]) {
      for (const before of [`C:\\${USERS_DIR}\\alice`, `/${HOME_DIR}/alice`, 'alice', 'password=x', 'Bearer ']) {
        for (const after of ['', '\\file', '@canary.example', '_tail', 'x']) {
          const input = `${before}${mark}${after}`;
          const out = redactText(input);
          assertMarkersIntact(out, JSON.stringify(input));
          assert.equal(redactText(out), out, `冪等: ${JSON.stringify(input)}`);
        }
      }
    }
  });
});

describe('AO-026 R5: 性能（64 KiB の敵対的入力が 1000ms 未満で終わる）', () => {
  const SIZE = 64 * 1024;
  const repeat = (unit: string): string => unit.repeat(Math.ceil(SIZE / unit.length)).slice(0, SIZE);
  const LIMIT_MS = 1_000;
  const GH_TOKEN = 'ghp' + '_' + '0123456789abcdef';
  const inputs: Record<string, string> = {
    '`@` の連続': repeat('@'),
    '`a@` の連続': repeat('a@'),
    'ドメインが連なるメールアドレスの鎖': repeat('a@b.cc'),
    '短いドメインの鎖（TLD なし）': repeat('a@b.'),
    'Windows のホームパスの連続': repeat(`C:\\${USERS_DIR}\\a `),
    'Windows のホームパスの連続（ユーザー名に空白）': repeat(`C:\\${USERS_DIR}\\a b c d `),
    '空白を含むユーザー名が次のドライブを飲み込む連続': repeat(`C:\\${USERS_DIR}\\a D:\\${USERS_DIR}\\b `),
    'POSIX のホームパスの連続': repeat(`/${HOME_DIR}/a `),
    'WSL のホームパスの連続': repeat(`/mn` + `t/c/${USERS_DIR}/a `),
    'ホームパスとトークンの交差の連続': repeat(`C:\\${USERS_DIR}\\alice${GH_TOKEN}_x\\f `),
    'ホームパスとメールアドレスの交差の連続': repeat(`/${HOME_DIR}/a@b.cc@d.ee `),
    'トークンとメールアドレスの鎖': repeat(`${GH_TOKEN}@a.bb`),
    '伏せ字とホームパスの連続': repeat(`C:\\${USERS_DIR}\\a[REDACTED:API_KEY] `),
    '伏せ字の連続': repeat('[REDACTED:API_KEY]'),
  };

  for (const [name, text] of Object.entries(inputs)) {
    it(name, () => {
      const started = performance.now();
      const once = redactText(text);
      const elapsed = performance.now() - started;
      assert.ok(elapsed < LIMIT_MS, `expected < ${LIMIT_MS}ms, got ${elapsed.toFixed(1)}ms`);
      assert.equal(redactText(once), once, '冪等');
    });
  }
});

// ---------------------------------------------------------------------------
// 独立レビュー R6（PR #60）の指摘 R6-1 / R6-2 / R6-3 の回帰テスト（すべて合成値）
// ---------------------------------------------------------------------------

describe('AO-026 R6-1: UUID・16 進値も、メール・JWT・トークンと同じ原文から範囲を集めて統合する（交差しても値を残さない）', () => {
  const UUID_VALUE = 'abcdef12-3456-7890-1234-123456789abc';
  const HEX_VALUE = 'abcdef12'.repeat(4);
  const GH_TOKEN = 'ghp' + '_' + '0123456789abcdef';
  const PEM_BLOCK = '-----BEGIN ' + 'PRIVATE KEY-----\nPEMBODYZQ\n-----END ' + 'PRIVATE KEY-----';

  /** 出力に残ってはならない値の断片（UUID の各区画・16 進値の各部分）。 */
  const UUID_FRAGMENTS = ['abcdef12', '3456', '7890', '1234', '123456789abc'];
  const cases: ReadonlyArray<{ name: string; input: string; expected?: string; secrets: readonly string[] }> = [
    { name: 'R6-1 メールのドメインと UUID の先頭が重なる（2 つ目の `@`）', input: `a@b.cc@host.${UUID_VALUE}`, expected: '[REDACTED:EMAIL]', secrets: UUID_FRAGMENTS },
    { name: 'R6-1 メールのドメインと 16 進値が重なる', input: `a@b.cc@host.${HEX_VALUE}`, expected: '[REDACTED:EMAIL]', secrets: ['abcdef12'] },
    { name: 'R6-1 単独のメールと UUID の交差（main でも UUID の末尾が残った形）', input: `a@host.${UUID_VALUE}`, expected: '[REDACTED:EMAIL]', secrets: UUID_FRAGMENTS },
    { name: 'R6-1 単独のメールと 16 進値の交差', input: `a@host.${HEX_VALUE}`, expected: '[REDACTED:EMAIL]', secrets: ['abcdef12'] },
    { name: 'R6-1 UUID がローカル部になる', input: `${UUID_VALUE}@host.example`, expected: '[REDACTED:EMAIL]', secrets: UUID_FRAGMENTS },
    { name: 'R6-1 16 進値がローカル部になる', input: `${HEX_VALUE}@host.example`, expected: '[REDACTED:EMAIL]', secrets: ['abcdef12'] },
    { name: 'R6-1 大文字の UUID', input: `a@b.cc@host.${UUID_VALUE.toUpperCase()}`, secrets: UUID_FRAGMENTS.map((f) => f.toUpperCase()) },
    { name: 'R6-1 メールの後ろに空白で区切った UUID（交差しない）', input: `a@b.cc ${UUID_VALUE}`, expected: '[REDACTED:EMAIL] [REDACTED:UUID]', secrets: UUID_FRAGMENTS },
    { name: 'R6-1 URL 認証情報のあとの 16 進値', input: `https://user:secret@host.${HEX_VALUE}`, secrets: ['abcdef12', 'secret'] },
    { name: 'R6-1 トークンの直後に UUID が続く（トークンの置換で新しく語境界ができる形）', input: `${'AKIA' + 'ABCDEFGHIJKLMNOP'}${UUID_VALUE}`, secrets: UUID_FRAGMENTS },
    { name: 'R6-1 トークンの直後に 16 進値が続く', input: `${'AKIA' + 'ABCDEFGHIJKLMNOP'}${HEX_VALUE}`, secrets: ['abcdef12'] },
    { name: 'R6-1 ホームパスのユーザー名が UUID', input: `/${'ho' + 'me'}/${UUID_VALUE}/file`, secrets: UUID_FRAGMENTS },
    { name: 'R6-1 JWT の署名の区画が 16 進値', input: `eyJhbGciOiJub25lIn0.eyJhIjoxfQ.${HEX_VALUE}`, expected: '[REDACTED:JWT]', secrets: ['abcdef12'] },
    { name: 'R6-1 JWT の直後に UUID が続く', input: `eyJhbGciOiJub25lIn0.eyJhIjoxfQ.sig ${UUID_VALUE}`, expected: '[REDACTED:JWT] [REDACTED:UUID]', secrets: UUID_FRAGMENTS },
    { name: 'R6-1 UUID の直後に、ドライブ文字（16 進の文字）で始まるホームパスが続く（置換で語境界ができる形。メールのドメインとも交差）', input: `a@b.cc@t.faeb1a5d-25a1-ccb8-274d-9733bf26e262c:/${USERS_DIR}/Q`, secrets: ['1a5d-25a1', '9733bf26e262'] },
    { name: 'R6-1 16 進値の直後に、ドライブ文字で始まるホームパスが続く', input: `${HEX_VALUE}c:/${USERS_DIR}/Q`, expected: '<HOME>', secrets: ['abcdef12'] },
    { name: 'R6-1 トークンと 16 進値とメールの 3 者が重なる', input: `${GH_TOKEN}@b.cc@host.${HEX_VALUE}`, secrets: ['abcdef12', '0123456789abcdef'] },
    { name: 'R6-1 PEM と UUID が隣り合う', input: `${PEM_BLOCK} ${UUID_VALUE}`, expected: '[REDACTED:PRIVATE_KEY] [REDACTED:UUID]', secrets: [...UUID_FRAGMENTS, 'PEMBODYZQ'] },
    { name: 'R6-1 単独の UUID・16 進値は従来どおり専用のマーカー', input: `id=${UUID_VALUE} h=${HEX_VALUE}.`, expected: 'id=[REDACTED:UUID] h=[REDACTED:HEX].', secrets: UUID_FRAGMENTS },
  ];

  for (const { name, input, expected, secrets } of cases) {
    it(`${name}: 値の断片を残さず、伏せ字を分断せず、冪等である`, () => {
      const out = redactText(input);
      if (expected !== undefined) assert.equal(out, expected);
      for (const secret of secrets) assert.ok(!out.includes(secret), `leaked ${JSON.stringify(secret)} in ${JSON.stringify(out)}`);
      assertMarkersIntact(out, name);
      assert.equal(redactText(out), out, '冪等');
      // 前後に文字が付いても、値の断片を残さない
      for (const wrapped of [`x ${input} y`, `"${input}"`, `\n${input}\n`]) {
        const w = redactText(wrapped);
        for (const secret of secrets) assert.ok(!w.includes(secret), `leaked ${JSON.stringify(secret)} in ${JSON.stringify(w)} (${JSON.stringify(wrapped)})`);
        assertMarkersIntact(w, `${name} (wrapped)`);
        assert.equal(redactText(w), w, `冪等 (${JSON.stringify(wrapped)})`);
      }
    });
  }

  it('範囲の置換で新しく語境界ができる形（トークン・ホームパスの直後に続く UUID・16 進値）は、1 回分でも 1 回で伏せる（ほかの範囲の端を語境界とみなす）', () => {
    const akia = 'AKIA' + 'ABCDEFGHIJKLMNOP';
    for (const input of [`${akia}${UUID_VALUE}`, `${akia}${HEX_VALUE}`, `${GH_TOKEN}${HEX_VALUE}`]) {
      const once = redactTextPass(input);
      assert.equal(once, redactText(input), input);
      assert.ok(!once.includes('abcdef12'), once);
    }
  });

  it('語の文字が両側に続くだけの 16 進値は、ほかの範囲に接していなければ伏せない（端のない連続）', () => {
    assert.equal(redactText(`${HEX_VALUE}g`), `${HEX_VALUE}g`);
    assert.equal(redactText(`g${HEX_VALUE}`), `g${HEX_VALUE}`);
  });

  it('UUID・16 進値は 1 回分（redactTextPass）でも、原文で交差する形を 1 回で伏せる', () => {
    assert.equal(redactTextPass(`a@b.cc@host.${UUID_VALUE}`), '[REDACTED:EMAIL]');
    assert.equal(redactTextPass(`a@b.cc@host.${HEX_VALUE}`), '[REDACTED:EMAIL]');
  });

  it('値の規則（引用符付きの値）と UUID が交差しても、値の引用符を保つ', () => {
    assert.equal(redactText(`password="${UUID_VALUE}"`), 'password="[REDACTED]"');
    assert.equal(redactText(`token: ${HEX_VALUE}`), 'token: [REDACTED]');
  });

  it('語境界のない形（前後に英数字が付く UUID・短い 16 進）は、従来どおり伏せない', () => {
    assert.equal(redactText(`x${UUID_VALUE}`), `x${UUID_VALUE}`);
    assert.equal(redactText('abcdef12abcdef12abcdef12abcdef1'), 'abcdef12abcdef12abcdef12abcdef1');
  });
});

describe('AO-026 R6-2: 大量の JWT・トークン・メール・ホームパスを含む数 MB の入力でも、例外にならず末尾まで伏せる', () => {
  const GH_TOKEN = 'ghp' + '_' + '0123456789abcdef';
  const JWT_UNIT = 'eyJhbGciOiJub25lIn0.eyJhIjoxfQ.sig ';
  const LIMIT_MS = 5_000;

  it('R6-2 JWT が 13 万個（約 4.6 MB）: RangeError にならず、すべて伏せる', () => {
    const text = JWT_UNIT.repeat(130_000);
    const started = performance.now();
    const out = redactText(text);
    const elapsed = performance.now() - started;
    assert.ok(elapsed < LIMIT_MS, `expected < ${LIMIT_MS}ms, got ${elapsed.toFixed(1)}ms`);
    assert.ok(!out.includes('eyJ'), '末尾まで伏せる');
    assert.equal(out.length, `${JWT_MARK} `.length * 130_000);
    assert.ok(out.endsWith(`${JWT_MARK} `));
  });

  it('R6-2 短い JWT・トークン・メール・ホームパス・UUID・16 進値の混在（約 3 MB）: 例外にならず、末尾の 1 件まで伏せる', () => {
    const units = [JWT_UNIT, `${GH_TOKEN} `, 'a@b.cc ', `/${HOME_DIR}/alice `, 'abcdef12-3456-7890-1234-123456789abc ', `${'abcdef12'.repeat(4)} `];
    const text = units.join('').repeat(25_000);
    const started = performance.now();
    const out = redactText(text);
    const elapsed = performance.now() - started;
    assert.ok(elapsed < LIMIT_MS, `expected < ${LIMIT_MS}ms, got ${elapsed.toFixed(1)}ms`);
    for (const fragment of ['eyJ', '0123456789abcdef', 'a@b.cc', 'alice', 'abcdef12']) assert.ok(!out.includes(fragment), `leaked ${fragment}`);
    assert.ok(out.endsWith('[REDACTED:HEX] '), out.slice(-80));
    assert.equal(redactText(out), out, '冪等');
  });

  it('R6-2 redact.ts と dag-runner.ts は、可変長引数の展開（`push(...大きな配列)`）を使わない', () => {
    for (const file of ['../../src/core/redaction/redact.ts', '../../src/core/orchestrator/dag-runner.ts']) {
      const source = readFileSync(new URL(file, import.meta.url), 'utf8');
      assert.equal(/\.(?:push|unshift)\(\s*\.\.\./.test(source), false, file);
    }
  });
});

describe('AO-026 R6-3: 長い通常のファイル名を `sk-proj-` として伏せる誤検出は、安全側として許容する（現状を固定する。AO-004 §4.7 に記録）', () => {
  it('日付・大文字を含む長い名前は `ta[REDACTED:API_KEY].ts` になる（実在形式を見逃さないため構造では区別しない）', () => {
    assert.equal(redactText('task-proj-20261219-Integration-Tests-Windows-Release.ts'), `ta${API_KEY}.ts`);
  });

  it('許容の範囲の外（本体が 40 文字未満・数字または大文字がない）は伏せない', () => {
    for (const name of ['task-proj-20261219-integration-test.ts', 'task-proj-Integration-Tests-Windows-Release.ts', 'task-proj-20261219-Tests.ts']) {
      assert.equal(redactText(name), name, name);
    }
  });

  it('実在形式（ランダムな本体）は、前に英数字が付いても伏せる', () => {
    const key = `${OPENAI_PROJECT}A1`;
    assert.ok(!redactText(`task-${key}`).includes('a1B2c3D4'));
    assert.ok(!redactText(`build${key}`).includes('a1B2c3D4'));
  });
});

describe('AO-026 R6: 性能（64 KiB の敵対的入力が 1000ms 未満で終わる）', () => {
  const SIZE = 64 * 1024;
  const repeat = (unit: string): string => unit.repeat(Math.ceil(SIZE / unit.length)).slice(0, SIZE);
  const LIMIT_MS = 1_000;
  const GH_TOKEN = 'ghp' + '_' + '0123456789abcdef';
  const UUID_VALUE = 'abcdef12-3456-7890-1234-123456789abc';
  const HEX_VALUE = 'abcdef12'.repeat(4);
  const inputs: Record<string, string> = {
    '16 進の連続': repeat('a'),
    '16 進の連続 + 語の文字': repeat('a'.repeat(40) + 'g'),
    'UUID の連続': repeat(`${UUID_VALUE} `),
    'UUID が `-` でつながる鎖': repeat(`${UUID_VALUE}-`),
    '16 進値とメールの交差': repeat(`a@b.cc@host.${HEX_VALUE} `),
    'UUID とメールの交差': repeat(`a@b.cc@host.${UUID_VALUE} `),
    'トークンと 16 進値の連続': repeat(`${GH_TOKEN}${HEX_VALUE}`),
    '16 進値とホームパスの連続': repeat(`${HEX_VALUE}c:/${USERS_DIR}/a `),
    '端が連続する短い範囲（`@` と 16 進）': repeat(`a@${'b'.repeat(40)}.cc`),
    'JWT の連続': repeat('eyJhbGciOiJub25lIn0.eyJhIjoxfQ.sig '),
  };

  for (const [name, text] of Object.entries(inputs)) {
    it(name, () => {
      const started = performance.now();
      const once = redactText(text);
      const elapsed = performance.now() - started;
      assert.ok(elapsed < LIMIT_MS, `expected < ${LIMIT_MS}ms, got ${elapsed.toFixed(1)}ms`);
      assert.equal(redactText(once), once, '冪等');
    });
  }
});

describe('AO-026 R7-2: 数 MB の正常な入力（JWT・秘密値の混在・通常の文章）が、絶対時間の緩い上限内で伏せ終わる', () => {
  // 手元（Linux）の実測: JWT 4.55MB で約 0.2 秒、混在 3.3MB で約 0.25 秒（main は約 0.13 秒）。CI の揺れを考えて上限は 10 倍以上に緩くする。
  // 性能の差は AO-004 §4.7 に記録している（構造上の上乗せ。範囲の統合と固定点の確認）。
  const LIMIT_MS = 4_000;
  const GH_TOKEN = 'ghp' + '_' + 'abcdefghijklmnop0123';
  const mixedLine = (i: number): string =>
    `step s${i}: edited src/core/redaction/redact.ts, ran npm test (pass 1726); id=${(i * 7919).toString(16).padStart(8, '0')}-1234-5678-9abc-def012345678 token=${GH_TOKEN}${i % 7} note: user@host${i % 5}.example saw Bearer abcdef${i % 13}123456 ok\n`;
  const mixed = (): string => {
    let text = '';
    for (let i = 0; text.length < 3_300_000; i += 1) text += mixedLine(i);
    return text;
  };
  const inputs: ReadonlyArray<readonly [name: string, build: () => string, secret: string | undefined]> = [
    ['JWT 13 万個（4.55MB）', () => 'eyJhbGciOiJub25lIn0.eyJhIjoxfQ.sig '.repeat(130_000), 'eyJ'],
    ['秘密値の混在（3.3MB）', mixed, 'abcdefghijklmnop0123'],
    ['通常の文章（4.2MB）', () => 'Implemented the orchestrator change; updated docs/specs/AO-004.md and ran the unit tests, all green.\n'.repeat(42_000), undefined],
  ];

  for (const [name, build, secret] of inputs) {
    it(`${name}: ${LIMIT_MS}ms 未満で伏せ終わり、冪等である`, () => {
      const text = build();
      const started = performance.now();
      const once = redactText(text);
      const elapsed = performance.now() - started;
      assert.ok(elapsed < LIMIT_MS, `expected < ${LIMIT_MS}ms, got ${elapsed.toFixed(0)}ms (${(text.length / 1e6).toFixed(1)}MB)`);
      // 秘密値のない文章は変えない
      if (secret === undefined) assert.equal(once, text, name);
      else assert.ok(!once.includes(secret), name);
      assert.equal(redactText(once), once, '冪等');
    });
  }
});
