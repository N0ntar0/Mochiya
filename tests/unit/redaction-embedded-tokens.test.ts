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
import { describe, it } from 'node:test';
import { isSensitiveKey, redactText, redactValue } from '../../src/core/redaction/redact.ts';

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
