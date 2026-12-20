/**
 * AO-027（Issue #61）: 値の文法の回帰入力。`redaction-value-grammar.test.ts`（`redactText` 単体）と `failover-and-dag-runner.test.ts`
 * （dag-runner の返却境界。`completedHandoffs` / `priorHandoffs`）が共有する。
 *
 * 入力はすべて匿名の合成値。`secrets` は出力に残ってはならない断片（カナリア）。実在形式の文字列・実機のパスは書かない
 * （Windows のホームパスのディレクトリ名は連結で組み立てる。配布衛生テスト）。
 */

import { CLI_DEFERRED_INPUTS, CLI_DEFERRED_MAIN_OUTPUTS } from './redaction-cli-deferred-fixtures.ts';
import { MULTILINE_DEFERRED_INPUTS, MULTILINE_DEFERRED_MAIN_OUTPUTS } from './redaction-multiline-deferred-fixtures.ts';

export type GrammarCase = {
  /** 入力が属する文法の要素（AO-004 §4.7 の表の行）。 */
  area: string;
  name: string;
  input: string;
  /** 出力に残ってはならない断片。 */
  secrets: readonly string[];
};

/** 出力そのものを固定していた入力（`redaction-value-grammar.test.ts`）のうち、#64 で扱うもの。 */
const CLI_DEFERRED_EXTRA_INPUTS: ReadonlyArray<readonly [name: string, input: string]> = [
  ['エスケープ空白は値に含める', '--password abc\\ CANARYZQ done'],
  ['行継続は値に含める', '--password one\\\ntwoCANARYZQ done'],
  ['`_` を含むオプション名', '--api_key CANARYZQ'],
  ['ハイフンで始まる値', '--password -CANARYZQ'],
  ['U+3000 の中の値', '--password abc\u3000CANARYZQ end'],
  ['H4: --key=value はコンマのあとも値', '--password=abc,"one CANARYZQ" next'],
];

const USERS_DIR = 'Us' + 'ers';
const HOME_DIR = 'ho' + 'me';
/** 文字列を 1 段 JSON 文字列化したもの（外側の引用符は付けない）。 */
const jsonEscaped = (text: string): string => JSON.stringify(text).slice(1, -1);

const NESTED = (depth: number, content: string, key = 'password'): string => {
  let text = JSON.stringify({ [key]: content });
  for (let k = 1; k < depth; k += 1) text = JSON.stringify(text);
  return text;
};

/** `{"alg":"HS256"}` のように JSON の空白を挟んだ JWT ヘッダーの base64url（先頭 3 文字は `eyA` / `ewk` / `ewo` / `ew0`）。 */
const jwtHeader = (whitespace: string): string => Buffer.from(`{${whitespace}"alg":"HS256"}`, 'utf8').toString('base64url');

const ALL_GRAMMAR_CASES: readonly GrammarCase[] = [
  // --- 引用の連結（#61 対象 1） ---
  { area: '連結', name: '未引用 + 引用', input: 'password=abc"def"', secrets: ['abc', 'def'] },
  { area: '連結', name: '引用 + 未引用', input: 'password="one"CANARYZQ', secrets: ['CANARYZQ', 'one'] },
  { area: '連結', name: '--key=未引用 + 引用（空白を含む）', input: '--password=abc"one CANARYZQ"', secrets: ['CANARYZQ', 'one'] },
  { area: '連結', name: '単一引用と二重引用の連続', input: `password='a'"b CANARYZQ"c`, secrets: ['CANARYZQ'] },
  { area: '連結', name: 'スキームの値の連結', input: 'Bearer abc"def CANARYZQ"x', secrets: ['CANARYZQ', 'def'] },
  { area: '連結', name: 'コマンドライン引数の値の連結', input: '--token abc"def CANARYZQ"x', secrets: ['CANARYZQ', 'def'] },
  { area: '連結', name: 'エスケープ引用符の連結', input: 'password=\\"a CANARYZQ\\"b', secrets: ['CANARYZQ'] },
  { area: '連結', name: '閉じない引用符で始まる値は入力の終わりまで', input: 'password=\\"abc CANARYZQ', secrets: ['CANARYZQ', 'abc'] },
  { area: '連結', name: '閉じない引用符で始まるスキームの値（小文字の token も）', input: 'token "abc CANARYZQ', secrets: ['CANARYZQ', 'abc'] },
  { area: '連結', name: '値の途中の閉じない引用符は文字として続ける', input: 'password=abc"def CANARYZQ', secrets: ['abc', 'def'] },

  // --- シェルのエスケープ（#61 対象 2。R4・R5 の追記を含む） ---
  { area: 'シェルのエスケープ', name: '--key value のエスケープ空白', input: '--password abc\\ CANARYZQ', secrets: ['CANARYZQ', 'abc'] },
  { area: 'シェルのエスケープ', name: '--key=value のエスケープ空白（R4）', input: '--password=abc\\ CANARYZQ', secrets: ['CANARYZQ', 'abc'] },
  { area: 'シェルのエスケープ', name: 'key=value のエスケープ空白（R5）', input: 'password=abc\\ CANARYZQ', secrets: ['CANARYZQ', 'abc'] },
  { area: 'シェルのエスケープ', name: 'key: value のエスケープ空白', input: 'token: abc\\ CANARYZQ', secrets: ['CANARYZQ', 'abc'] },
  { area: 'シェルのエスケープ', name: 'バックスラッシュが偶数個（JSON に包まれた `\\ `）', input: '--password abc\\\\ CANARYZQ', secrets: ['CANARYZQ', 'abc'] },
  { area: 'シェルのエスケープ', name: 'バックスラッシュが 3 個', input: '--password abc\\\\\\ CANARYZQ', secrets: ['CANARYZQ', 'abc'] },
  { area: 'シェルのエスケープ', name: 'エスケープしたタブ', input: '--password abc\\\tCANARYZQ', secrets: ['CANARYZQ', 'abc'] },
  { area: 'シェルのエスケープ', name: 'スキームの値のエスケープ空白', input: 'Bearer abc\\ CANARYZQ', secrets: ['CANARYZQ', 'abc'] },
  { area: '改行による継続', name: '行継続（LF）', input: '--password one\\\ntwoCANARYZQ', secrets: ['CANARYZQ', 'one', 'two'] },
  { area: '改行による継続', name: '行継続（CRLF）', input: '--password one\\\r\ntwoCANARYZQ', secrets: ['CANARYZQ', 'one', 'two'] },
  { area: '改行による継続', name: '行継続 + インデント', input: '--password one\\\n  twoCANARYZQ', secrets: ['CANARYZQ', 'one', 'two'] },
  { area: '改行による継続', name: 'key=value の行継続', input: 'password=one\\\ntwoCANARYZQ', secrets: ['CANARYZQ', 'one', 'two'] },

  // --- 多重 JSON 文字列（#61 対象 3） ---
  { area: '多重 JSON', name: '1 段（開きと閉じが `\\"`、内容の引用符は `\\\\\\"`）', input: NESTED(2, 'one" two CANARYZQ'), secrets: ['CANARYZQ', 'two'] },
  { area: '多重 JSON', name: '2 段', input: NESTED(3, 'one" two CANARYZQ'), secrets: ['CANARYZQ', 'two'] },
  { area: '多重 JSON', name: '3 段', input: NESTED(4, 'one" two CANARYZQ'), secrets: ['CANARYZQ', 'two'] },
  { area: '多重 JSON', name: '内容にエスケープ空白と引用符', input: NESTED(2, 'a\\ b "c" CANARYZQ', 'token'), secrets: ['CANARYZQ', 'b'] },
  { area: '多重 JSON', name: '兄弟のキーも含む（api_key）', input: JSON.stringify(JSON.stringify({ api_key: 'x" y CANARYZQ', user: 'alice' })), secrets: ['CANARYZQ'] },
  { area: '多重 JSON', name: '値の途中に開きと同じ深さの引用符がある', input: `password=${'\\'.repeat(3)}"one ${'\\'.repeat(7)}" CANARYZQ${'\\'.repeat(3)}"`, secrets: ['CANARYZQ', 'one'] },

  // --- CLI の語（#61 対象 4。R1 の追記を含む） ---
  { area: 'CLI', name: '`_` を含むオプション名', input: '--api_key CANARYZQ', secrets: ['CANARYZQ'] },
  { area: 'CLI', name: '`.` を含むオプション名', input: '--access.token CANARYZQ', secrets: ['CANARYZQ'] },
  { area: 'CLI', name: 'ハイフンで始まる値', input: '--password -CANARYZQ', secrets: ['CANARYZQ'] },
  { area: 'CLI', name: 'ハイフン 2 個で始まる値', input: '--password --CANARYZQ', secrets: ['CANARYZQ'] },
  { area: 'CLI', name: '直前に引用符が付いたオプション', input: '"--password CANARYZQ', secrets: ['CANARYZQ'] },
  { area: 'CLI', name: '直前に単一引用符が付いたオプション', input: "'--token CANARYZQ", secrets: ['CANARYZQ'] },
  { area: 'CLI', name: '直前が JSON エスケープの改行', input: 'run\\n--password CANARYZQ', secrets: ['CANARYZQ'] },
  { area: 'CLI', name: '空白がフォームフィード（R5）', input: '--password\fCANARYZQ', secrets: ['CANARYZQ'] },
  { area: 'CLI', name: '短い形式のオプション', input: '-token CANARYZQ', secrets: ['CANARYZQ'] },

  // --- Unicode 空白・制御文字の空白（#61 対象 4。R4・R5・R7・R8 の追記を含む） ---
  { area: 'Unicode 空白', name: 'スキームと値の間が U+3000', input: 'Bearer\u3000CANARYZQ', secrets: ['CANARYZQ'] },
  { area: 'Unicode 空白', name: 'コマンドライン引数の値の中の U+3000', input: '--password abc\u3000CANARYZQ', secrets: ['CANARYZQ', 'abc'] },
  { area: 'Unicode 空白', name: 'U+00A0（R4）', input: 'Bearer\u00a0CANARYZQ', secrets: ['CANARYZQ'] },
  { area: 'Unicode 空白', name: 'U+2003（R8）', input: 'Bearer\u2003CANARYZQ', secrets: ['CANARYZQ'] },
  { area: 'Unicode 空白', name: 'U+2003 のコマンドライン引数（R8）', input: '--password\u2003CANARYZQ', secrets: ['CANARYZQ'] },
  { area: 'Unicode 空白', name: 'U+202F（R7）', input: 'Bearer\u202fCANARYZQ', secrets: ['CANARYZQ'] },
  { area: 'Unicode 空白', name: 'U+202F のコマンドライン引数（R7）', input: '--password\u202fCANARYZQ', secrets: ['CANARYZQ'] },
  { area: 'Unicode 空白', name: '垂直タブ（R5）', input: 'Bearer\u000bCANARYZQ', secrets: ['CANARYZQ'] },
  { area: 'Unicode 空白', name: '値の後ろが U+2003 で続く', input: 'password=abc\u2003CANARYZQ', secrets: ['CANARYZQ', 'abc'] },
  { area: 'Unicode 空白', name: 'キーと値の間が U+3000', input: 'password:\u3000CANARYZQ', secrets: ['CANARYZQ'] },
  { area: 'Unicode 空白', name: 'キーと区切りの間が U+3000', input: 'password\u3000=CANARYZQ', secrets: ['CANARYZQ'] },
  { area: 'Unicode 空白', name: 'ゼロ幅スペース', input: 'Bearer\u200bCANARYZQ', secrets: ['CANARYZQ'] },

  // --- JWT ヘッダーの JSON 空白（R4-5。#61 対象 5） ---
  { area: 'JWT 空白', name: '空白（eyA）', input: `${jwtHeader(' ')}.eyJzdWIiOiJ4In0.SIGNATUREZQ`, secrets: ['SIGNATUREZQ', 'eyJzdWIiOiJ4In0'] },
  { area: 'JWT 空白', name: 'タブ（ewk）', input: `${jwtHeader('\t')}.eyJzdWIiOiJ4In0.SIGNATUREZQ`, secrets: ['SIGNATUREZQ', 'eyJzdWIiOiJ4In0'] },
  { area: 'JWT 空白', name: 'LF（ewo）', input: `${jwtHeader('\n')}.eyJzdWIiOiJ4In0.SIGNATUREZQ`, secrets: ['SIGNATUREZQ', 'eyJzdWIiOiJ4In0'] },
  { area: 'JWT 空白', name: 'CRLF + 空白（ew0）', input: `${jwtHeader('\r\n  ')}.e30.SIGNATUREZQ`, secrets: ['SIGNATUREZQ'] },
  { area: 'JWT 空白', name: '接頭辞付き', input: `build${jwtHeader(' ')}.eyJzdWIiOiJ4In0.SIGNATUREZQ`, secrets: ['SIGNATUREZQ'] },

  // --- 短い未引用の Bearer 値（R4-6。#61 対象 6） ---
  { area: '短い Bearer', name: '埋め込まれたスキーム + 2 文字', input: 'buildBearer ab', secrets: ['ab'] },
  { area: '短い Bearer', name: '1 文字', input: 'Bearer x', secrets: ['x'] },
  { area: '短い Bearer', name: '大文字', input: 'BEARER Z9', secrets: ['Z9'] },
  { area: '短い Bearer', name: 'Basic と Token の短い値', input: 'Basic q9 and Token k', secrets: ['q9', ' k'] },

  // --- 引用値の内側にあるヘッダー名・スキームの語（R4 / R5 の 9 件。リテラルの文字列） ---
  { area: '引用値の内側の語', name: 'R4-1: -Password + 閉じない引用の連なり + Proxy-Authorization', input: '-Password\t"Proxy-Authorization:""" "\ndZQ"', secrets: ['dZQ'] },
  { area: '引用値の内側の語', name: 'R4-2: ApiKey + エスケープ引用 + Bearer', input: 'ApiKey:d\\"Bearer Q\\\\"\neZQ\\"', secrets: ['eZQ'] },
  { area: '引用値の内側の語', name: 'R4-3: COOKIE + Proxy-Authorization + エスケープ引用', input: 'COOKIE:"Proxy-Authorization:\\""\nfZQ"', secrets: ['fZQ'] },
  { area: '引用値の内側の語', name: 'R4-4: Cookie + BEARER + エスケープ引用', input: 'Cookie:""BEARER ZQ\\"\\"\n"eZQ', secrets: ['eZQ'] },
  { area: '引用値の内側の語', name: 'R4-5: Cookie + Bearer + タブ', input: 'Cookie:"""Bearer\tZQ\\""\ndZQ"', secrets: ['dZQ'] },
  { area: '引用値の内側の語', name: 'R4-6: 引用付きキー + Authorization', input: '\\"Authorization\\":"Authorization:\\""\ndZQ', secrets: ['dZQ'] },
  { area: '引用値の内側の語', name: 'R4-7: eAuthorization + 単一引用符', input: 'eAuthorization:"Authorization:\\"\\"\'"\neZQ\'', secrets: ['eZQ'] },
  { area: '引用値の内側の語', name: 'R4-8: password + token + エスケープ引用', input: 'password="token \\"\\\\"\\eZQ', secrets: ['eZQ'] },
  { area: '引用値の内側の語', name: 'R4-9: token + JSON エスケープの改行 + Proxy-Authorization', input: 'token\\n:\\n"Proxy-Authorization:d"\n\\"\\"dZQ', secrets: ['dZQ'] },
  { area: '引用値の内側の語', name: '同じ系統: 閉じ引用符の直前のバックスラッシュだけを覆う', input: 'Cookie:\\"Authorization:d\\"\naZQ', secrets: ['aZQ'] },
  { area: '引用値の内側の語', name: '同じ系統: 引用値の内側のスキームが次の行の引用符まで', input: 'password="Bearer x\ndeepZQ" tail\nlastZQ', secrets: ['deepZQ'] },

  // --- 独立レビュー R1（PR #63）: 予算の消費・多重 JSON の末尾のバックスラッシュ・`--key=value` のコンマ ---
  { area: '独立レビュー R1', name: 'H1: 引用区画の読みを大量に消費したあとの、コマンドライン引数の引用連結', input: 'Bearer\u3000'.repeat(14) + '"a" --password abc"one CANARYZQ"', secrets: ['CANARYZQ'] },
  { area: '独立レビュー R1', name: 'H1: 同上（エスケープ引用の連結）', input: 'Bearer\u3000'.repeat(14) + '"a" --password abc\\"one CANARYZQ\\"', secrets: ['CANARYZQ'] },
  { area: '独立レビュー R1', name: 'H1: 同上（スキームの引用連結）', input: 'Bearer\u3000'.repeat(14) + '"a" Bearer abc"one CANARYZQ"', secrets: ['CANARYZQ'] },
  { area: '独立レビュー R1', name: 'H4: --key=value のコンマのあとの引用連結', input: '--password=abc,"one CANARYZQ"', secrets: ['CANARYZQ', 'one'] },
  { area: '独立レビュー R1', name: 'H4: --key=value のコンマのあとのエスケープ空白', input: '--password=abc,one\\ CANARYZQ', secrets: ['CANARYZQ', 'one'] },
  { area: '独立レビュー R1', name: 'H4: --key=value のセミコロン・アンパサンド・閉じ括弧のあと', input: '--api_key=a;b\\ CANARYZQ', secrets: ['CANARYZQ'] },
  { area: '独立レビュー R1', name: 'H4: -key=value（短い形式）', input: '-token=a&b"c CANARYZQ"', secrets: ['CANARYZQ'] },
  { area: '独立レビュー R1', name: 'H4: --key=value の波括弧のあと', input: '--secret=a}b\\ CANARYZQ', secrets: ['CANARYZQ'] },
  { area: '独立レビュー R1', name: '引用符を消費する形のあとの折り返し継続行（返却境界で語ごと伏せたあとも残さない）', input: 'secret":"bearer "token:e""c\n DEMOVALUE\n YeZQ', secrets: ['DEMOVALUE', 'YeZQ'] },
  { area: '独立レビュー R1', name: '引用符を消費する形のあと、対のない引用符が残る', input: '-Password\t"Bearer "\n""""\ncZQ"', secrets: ['cZQ'] },
  { area: '独立レビュー R1', name: '同上（単一引用符と二重引用符が混在）', input: "-Password\t'Bearer \"'\n\"\"'\ndZQ\"", secrets: ['dZQ'] },
  // --- 独立レビュー R2（PR #63）: 深い多重 JSON・引用区画直後のコロン ---
  // 6 段以上の多重 JSON（開きのバックスラッシュが 31 本以上）× 内容の末尾のバックスラッシュ
  ...[5, 6, 7, 8, 9, 10].flatMap((depth) =>
    [0, 1, 2, 3, 4].map((trailing): GrammarCase => ({ area: '独立レビュー R2', name: `H1: 多重 JSON（${depth + 1} 段）+ 末尾のバックスラッシュ ${trailing} 個`, input: NESTED(depth + 1, `one" two CANARYZQ end${'\\'.repeat(trailing)}`), secrets: ['CANARYZQ', 'two'] })),
  ),
  { area: '独立レビュー R2', name: 'H2: key=引用の値 + `:` + 引用（連結）', input: 'password="one":"two CANARYZQ"', secrets: ['CANARYZQ', 'two'] },
  { area: '独立レビュー R2', name: 'H2: スキームの引用の値 + `:` + 引用（連結）', input: 'Bearer "a":"two CANARYZQ"', secrets: ['CANARYZQ', 'two'] },
  { area: '独立レビュー R2', name: 'H2: `--key=` の引用の値 + `:` + 引用（連結）', input: '--password="a":"two CANARYZQ"', secrets: ['CANARYZQ', 'two'] },
  { area: '独立レビュー R2', name: 'H2: `:` のあとに空白が続く連結', input: 'token: "a":"two CANARYZQ" tail', secrets: ['CANARYZQ', 'two'] },
  { area: '独立レビュー R2', name: 'M1: 引数全体を囲む外側の引用符の中の --key=value のあとに、CLI の引用連結（H4 の維持）', input: 'run "--password=abc,\\"one CANARYZQ\\""', secrets: ['CANARYZQ', 'one'] },
  // --- 独立レビュー R3（PR #63）: 引用区画の字句解析・キー走査と同じ文法のキー判定・CLI の開始位置 ---
  { area: '独立レビュー R3', name: 'H1: 別の引数の `\'"\'` が引用符の個数を狂わせても、CLI の引用連結を伏せる', input: `cmd --quote '"' --password abc", CANARYZQ" --quote '"'`, secrets: ['CANARYZQ'] },
  { area: '独立レビュー R3', name: 'H1: 同上（`";` で続く形）', input: `cmd --quote '"' --password abc"; CANARYZQ" --quote '"'`, secrets: ['CANARYZQ'] },
  { area: '独立レビュー R3', name: 'H1: 同上（キー = 値）', input: `cmd --quote '"' password=abc", CANARYZQ" --quote '"'`, secrets: ['CANARYZQ'] },
  { area: '独立レビュー R3', name: 'H1: 同上（スキームの値）', input: `cmd --quote '"' Bearer abc", CANARYZQ" --quote '"'`, secrets: ['CANARYZQ'] },
  ...['password!', 'password foo', 'p a s s w o r d', 'secret#', '[REDACTED]', 'pass.word'].flatMap((name): GrammarCase[] => [
    { area: '独立レビュー R3', name: `H2: key=${JSON.stringify(name)} の引用 + \`:\` + 引用（キーとして読めない名前は連結）`, input: `password="${name}":"two CANARYZQ"`, secrets: ['CANARYZQ', 'two'] },
    { area: '独立レビュー R3', name: `H2: Bearer + ${JSON.stringify(name)} の引用 + \`:\` + 引用`, input: `Bearer "${name}":"two CANARYZQ"`, secrets: ['CANARYZQ', 'two'] },
  ]),
  { area: '独立レビュー R3', name: 'M2: JSON エスケープ空白 `\\u0020` の直後の CLI', input: '"run\\u0020--password CANARYZQ"', secrets: ['CANARYZQ'] },
  { area: '独立レビュー R3', name: 'M2: `\\u0009` の直後の CLI', input: '"run\\u0009--password CANARYZQ"', secrets: ['CANARYZQ'] },
  { area: '独立レビュー R3', name: 'M2: `\\u000a` の直後の CLI', input: '"run\\u000a--password CANARYZQ"', secrets: ['CANARYZQ'] },
  { area: '独立レビュー R3', name: 'M2: `\\u000D`（大文字）の直後の CLI', input: '"run\\u000D--password CANARYZQ"', secrets: ['CANARYZQ'] },
  { area: '独立レビュー R3', name: 'M2: `\\u0020` の直後の `--key=value`', input: '"run\\u0020--password=abc,\\"one CANARYZQ\\""', secrets: ['CANARYZQ'] },
  { area: '独立レビュー R3', name: 'M2: `.` の直後の `--key=value`（識別子の途中の `--`）', input: 'run.--password=abc,"one CANARYZQ"', secrets: ['CANARYZQ', 'one'] },
  // --- 独立レビュー R4（PR #63）: 区画の閉じとシェルの引用の開きが曖昧なときは、両方の範囲を統合する（同じ行の行末まで） ---
  { area: '独立レビュー R4', name: 'H1: 語の直後・`:` の直前の引用符が、秘密キーでないとき区画の開きになる（`a":b"` の対）', input: 'cmd a":b" --password abc"one CANARYZQ" --foo d":d"', secrets: ['CANARYZQ', 'one'] },
  { area: '独立レビュー R4', name: 'H2: 引用内のバックスラッシュ + LF のあとの行で、区画の閉じと引用の開きが曖昧', input: 'cmd --arg "a\\\nb" --password abc"one CANARYZQ"', secrets: ['CANARYZQ', 'one'] },
  { area: '独立レビュー R4', name: 'H2: 同上（CRLF）', input: 'cmd --arg "a\\\r\nb" --password abc"one CANARYZQ"', secrets: ['CANARYZQ', 'one'] },
  { area: '独立レビュー R4', name: 'H2: 同上（バックスラッシュなしの引用内改行）', input: 'cmd --arg "a\nb" --password abc"one CANARYZQ"', secrets: ['CANARYZQ', 'one'] },
  { area: '独立レビュー R4', name: 'H2: 区画の中の行継続（バックスラッシュ + LF）は次の行へ引き継ぐ（スキームの値）', input: 'cmd --arg "a\\\nb" Bearer abc",CANARYZQ"', secrets: ['CANARYZQ'] },
  { area: '独立レビュー R4', name: 'H2: 同上（CRLF・キーの値）', input: 'cmd --arg "a\\\r\nb" password=abc", CANARYZQ"', secrets: ['CANARYZQ'] },
  { area: '独立レビュー R4', name: 'H5: 引数全体を囲む引用符のあとに、別の種類の引用符が 1 語で続く（`"--password=abc"\'one CANARY\'`）', input: `cmd "--password=abc"'one CANARYZQ'`, secrets: ['CANARYZQ', 'one'] },
  { area: '独立レビュー R4', name: 'H5: 区画の閉じのあとに続く区画（`"--password=abc""x y CANARY"`）。閉じを読み飛ばした後ろもシェルの語', input: 'cmd "--password=abc""x y CANARYZQ"', secrets: ['CANARYZQ', 'x y'] },
  { area: '独立レビュー R4', name: 'H5: 区画の中の閉じない `\\"` は区画の終わりまで値（シェルでは閉じない引用符は続く）', input: '{"cmd":"--password abc\\" CANARYZQ"}', secrets: ['CANARYZQ'] },
  { area: '独立レビュー R4', name: 'H5: `\\"` はリテラル、続く `"one CANARY"` が引用区画（シェルの語）', input: 'cmd --password abc\\"def"one CANARYZQ"', secrets: ['CANARYZQ', 'one'] },
  { area: '独立レビュー R4', name: 'H5: 同上（`--key=value`）', input: 'cmd --password=abc\\"def"one CANARYZQ"', secrets: ['CANARYZQ', 'one'] },
  { area: '独立レビュー R4', name: 'M1: 識別子の途中の `-`（単一）の直後の `--key=value`', input: 'run.-password=abc,"one CANARYZQ"', secrets: ['CANARYZQ', 'one'] },
  { area: '独立レビュー R4', name: 'M1: 大文字の `\\U0020` の直後の CLI（空白形）', input: '"run\\U0020--password CANARYZQ"', secrets: ['CANARYZQ'] },
  { area: '独立レビュー R4', name: 'M1: 大文字の `\\U0020` の直後の CLI（`=` 形）', input: '"run\\U0020--password=abc,\\"one CANARYZQ\\""', secrets: ['CANARYZQ', 'one'] },
  { area: '独立レビュー R4', name: 'M1: 識別子の途中の `-`（単一）の直後の CLI（空白形）', input: 'run.-password CANARYZQ', secrets: ['CANARYZQ'] },
  // --- 独立レビュー R5（PR #63）: コマンドライン引数の読みを base main に戻したあとも、引用値の閉じ引用符の後ろの語（`settleRanges` の延長）は、区画の中の読み（統合・行末の打ち切り・`\"` のリテラル）を使う ---
  { area: '独立レビュー R5', name: '引用値の閉じの後ろの語: ヘッダー値 + 次の行の引用符（ファジング）', input: 'ApiKey:"Bearer ""\nCookie:"Q"\ndZQ', secrets: ['dZQ'] },
  { area: '独立レビュー R5', name: '引用値の閉じの後ろの語: 単一引用符が行をまたぐ（ファジング）', input: 'ApiKey:\'Authorization:""\' COOKIE:\'\n\'"\'\ndZQ', secrets: ['dZQ'] },
  { area: '独立レビュー R5', name: '引用値の閉じの後ろの語: 秘密キーの引用値 + スキームの引用（ファジング）', input: '"Authorization":"Authorization:""""\ntoken "e"\ncZQ', secrets: ['cZQ'] },
  // --- 独立レビュー R6: 次の行を base main より多く伏せない変更（閉じた空でない引用区画を含む値は継続行を取り込まない）の副作用の確認。エスケープした引用符で始まる値は、内側の引用符の対にかかわらず継続行を取り込む（base main と同じ） ---
  { area: '独立レビュー R6', name: 'エスケープした引用符で始まる値（内側に引用符の対）の継続行', input: 'Password=\\""Q"\\"\n DEMO\n YbZQ', secrets: ['DEMO', 'YbZQ'] },
  { area: '独立レビュー R6', name: 'エスケープした引用符で始まる値（内側に単一引用符の対）の継続行', input: "token=\\\"'Q'\\\"\n DEMO\n\tYcZQ", secrets: ['DEMO', 'YcZQ'] },
  // --- 独立レビュー R6（再実施）: base main の範囲を常に含める（legacy-redact.ts）。main が 1 回目で伏せる断片を残さない ---
  { area: '独立レビュー R6', name: 'H1: 行継続の途中の行の末尾の空白（LF）', input: 'password=abc\\\n  abcd \n  CANARYZQ', secrets: ['CANARYZQ'] },
  { area: '独立レビュー R6', name: 'H1: 同上（CRLF）', input: 'password=abc\\\r\n  abcd \r\n  CANARYZQ', secrets: ['CANARYZQ'] },
  { area: '独立レビュー R6', name: 'H1: 同上（タブ）', input: 'password=abc\\\n  abcd\t\n  CANARYZQ', secrets: ['CANARYZQ'] },
  { area: '独立レビュー R6', name: 'H1: 同上（Bearer）', input: 'Bearer abc\\\n  abcd \n  CANARYZQ', secrets: ['CANARYZQ'] },
  { area: '独立レビュー R6', name: 'H1: 同上（--password=）', input: '--password=abc\\\n  abcd \n  CANARYZQ', secrets: ['CANARYZQ'] },
  ...['\u3000', '\u00a0'].flatMap((gap): GrammarCase[] =>
    ['password=', '--password=', 'secret='].map((head) => ({ area: '独立レビュー R6', name: `H2: ${head} + ${JSON.stringify(gap)} + \\token= （エスケープ空白の文字がキーの先頭）`, input: `${head}${gap}\\token= CANARYZQ`, secrets: ['CANARYZQ'] })),
  ),
  { area: '独立レビュー R6', name: 'H3: 伏せ字だけの値 + 継続行（Bearer）', input: 'Bearer [REDACTED]\n  CANARYZQ', secrets: ['CANARYZQ'] },
  { area: '独立レビュー R6', name: 'H3: 伏せ字だけの値 + 継続行（password=）', input: 'password=[REDACTED]\n  CANARYZQ', secrets: ['CANARYZQ'] },
  { area: '独立レビュー R6', name: 'H3: 伏せ字だけの値 + 継続行（--password=）', input: '--password=[REDACTED]\n  CANARYZQ', secrets: ['CANARYZQ'] },
  // --- 独立レビュー R7: base の処理が伏せる範囲（固定点の反復を含む）を、構造上すべて含める（redactComposed） ---
  { area: '独立レビュー R7', name: 'H1: 伏せ字に語が付いた値（`[REDACTED]x`）の後ろの代入の行と継続行（Bearer）', input: 'Bearer [REDACTED]x\n a=foo\n CANARYZQ', secrets: ['CANARYZQ'] },
  { area: '独立レビュー R7', name: 'H1: 同上（--password）', input: '--password [REDACTED]x\n a=CANARYZQ', secrets: ['CANARYZQ'] },
  { area: '独立レビュー R7', name: 'H2: 空の引用の値の後ろの代入の行と継続行（base は固定点の反復で伏せる）', input: 'Bearer token:""\n a=foo\n CANARYZQ', secrets: ['CANARYZQ'] },
  { area: '独立レビュー R7', name: 'L1: 伏せ字だけの値の後ろの代入の行（返却境界で legacyCovered の追加の範囲が要る形）', input: 'password=[REDACTED]\n a=CANARYZQ', secrets: ['CANARYZQ'] },
  // 内容が末尾のバックスラッシュで終わる多重 JSON 文字列（段数 × 末尾のバックスラッシュの個数）
  ...[1, 2, 3, 4].flatMap((depth) =>
    [0, 1, 2, 3, 4].map((trailing): GrammarCase => ({ area: '独立レビュー R1', name: `H3: 多重 JSON（${depth + 1} 段）+ 末尾のバックスラッシュ ${trailing} 個`, input: NESTED(depth + 1, `one" two CANARYZQ${'\\'.repeat(trailing)}`), secrets: ['CANARYZQ', 'two'] })),
  ),

  // --- 差分ファジング（比較元 0478823）で見つかった入力（最小化したもの） ---
  { area: '引用値の内側の語', name: 'ファジング: 内側の Authorization が引用符 3 個を含む', input: 'password="Authorization:"""\naZQ', secrets: ['aZQ'] },
  { area: '引用値の内側の語', name: 'ファジング: 同じ形の閉じ引用符（`\\"`）を、次の行の先まで探す', input: 'password=\\"password=d\\"\n" eZQ\\"', secrets: ['eZQ'] },
  { area: '引用値の内側の語', name: 'ファジング: エスケープの深さが混在する引用符と次の行', input: 'token:\\"\\\\"\\"\n"dZQ', secrets: ['dZQ'] },
  { area: '引用値の内側の語', name: 'ファジング: 閉じ引用符のあとの折り返し（継続行）まで読む', input: 'Cookie:"Authorization:"\n"\n eZQ', secrets: ['eZQ'] },
  { area: '引用値の内側の語', name: '同じ系統（旧 main 比）: ヘッダー値の中の Authorization が閉じ引用符を覆う', input: 'eAuthorization:"Authorization:Q"\nbZQ"', secrets: ['bZQ'] },
  { area: '引用値の内側の語', name: '同じ系統（旧 main 比）: ヘッダー値の中の Proxy-Authorization が閉じ引用符を覆う', input: 'eAuthorization:"Proxy-Authorization:Q"\ncZQ"', secrets: ['cZQ'] },
  { area: '引用値の内側の語', name: 'ファジング: 引用符で囲まれた Cookie の開き引用符が、コマンドライン引数の値に覆われる（CRLF をまたぐ）', input: 'x-token=--password abc"def CANARYbZQ"COOKIE:\\""Cookie:Q"\\"\r\nCANARYcZQ""', secrets: ['CANARYcZQ', 'CANARYbZQ'] },
  { area: '引用値の内側の語', name: 'ファジング: 同じ系統（CLI の語が覆う Cookie）', input: 'x=--password abc"d"COOKIE:\\""Cookie:Q"\\"\r\ncZQ""', secrets: ['cZQ'] },
  { area: 'キー', name: 'ファジング: 数字で始まるキー', input: '2token=CANARYZQ', secrets: ['CANARYZQ'] },
  { area: 'キー', name: 'ファジング: UUID に続くハイフン付きのキー', input: '5fed5c4b-9395-eef9-25ae-fbf5038e4ae7-password=\\" cZQ\\"', secrets: ['cZQ'] },
  { area: 'キー', name: 'ファジング: 引用符の種類が違うキー', input: `'client_secret": CANARYZQ`, secrets: ['CANARYZQ'] },
  { area: 'キー', name: 'ファジング: 開き引用符のないキー', input: 'client_secret": CANARYZQ', secrets: ['CANARYZQ'] },
  { area: 'キー', name: 'ファジング: エスケープした閉じ引用符だけのキー', input: 'client_secret\\": CANARYZQ', secrets: ['CANARYZQ'] },
  { area: 'キー', name: 'ファジング: トークンのあとのハイフン付きキー', input: `Bearer C"0${'gh' + 'p_'}RYcZQ0123456789x-token: dZQ`, secrets: ['dZQ', 'RYcZQ'] },

  // --- Windows の空白入りユーザー名・不完全な UNC（R6。#61 のコメント） ---
  { area: 'ホームパス', name: 'Windows の空白入りユーザー名（名・姓）', input: `C:\\${USERS_DIR}\\Jane CANARYZQ completed tests successfully`, secrets: ['CANARYZQ', 'Jane'] },
  { area: 'ホームパス', name: 'Windows の空白入りユーザー名 + パス区切り', input: `C:\\${USERS_DIR}\\Jane Mary CANARYZQ\\Documents ok`, secrets: ['CANARYZQ', 'Mary', 'Jane'] },
  { area: 'ホームパス', name: 'POSIX と WSL の UNC が連結した不完全なパス', input: `/${HOME_DIR}/\\\\wsl$\\u\\${HOME_DIR}\\/\\fZQ`, secrets: ['fZQ'] },
  { area: 'ホームパス', name: '不完全な UNC の後ろに空白で続く語は残す', input: `/${HOME_DIR}/\\\\wsl$\\u\\${HOME_DIR}\\/\\fZQ tail`, secrets: ['fZQ'] },
];

/**
 * キー + スキーム語 + 値 + 折り返し継続行の組み合わせ（独立レビュー R1 の裁定）。キーは引用符あり・なし・開き引用符なし、スキームは `Bearer` / `Basic` / `Token` / `bearer`、
 * 値は未引用・引用符を含む語、継続行は LF・CRLF・空白・タブ。1 回目から継続行まで伏せる。
 */
const ALL_KEY_SCHEME_CONTINUATION_CASES: readonly GrammarCase[] = ['secret":', '"secret":', 'secret:', 'secret='].flatMap((key) =>
  ['Bearer', 'Basic', 'Token', 'bearer'].flatMap((scheme) =>
    ['abc', 'token:""', 'ab"c'].flatMap((value) =>
      ['\n', '\r\n'].flatMap((eol) =>
        ['  ', '\t'].map(
          (indent): GrammarCase => ({
            area: '独立レビュー R1',
            name: `キー ${JSON.stringify(key)} + ${scheme} + 値 ${JSON.stringify(value)} + 継続行 ${JSON.stringify(eol + indent)}`,
            input: `${key}${scheme} ${value}${eol}${indent}DEMOVALUE${eol}${indent}TAILVALUE`,
            secrets: ['DEMOVALUE', 'TAILVALUE'],
          }),
        ),
      ),
    ),
  ),
);

/** 出力に残ってはならないが、周辺の語が残ること（過剰に伏せない）を確かめる入力。 */
type KeepCase = { name: string; input: string; keeps: readonly string[]; secrets: readonly string[]; boundaryKeeps?: readonly string[] };

const ALL_GRAMMAR_KEEP_CASES: readonly KeepCase[] = [
  { name: 'Windows の空白入りユーザー名 + パス区切りは区切り以降を残す', input: `C:\\${USERS_DIR}\\Jane Doe\\Documents ok`, keeps: ['\\Documents ok'], secrets: ['Jane', 'Doe'] },
  { name: 'JSON の文字列の中の値のあとの兄弟のキーは残す', input: '{"msg":"x password=abc","user":"alice"}', keeps: ['"user":"alice"'], secrets: ['abc'] },
  { name: 'JSON のエスケープした文字列の中の値のあとの兄弟のキーは残す', input: '{\\"msg\\":\\"x password=abc\\",\\"user\\":\\"alice\\"}', keeps: ['user'], secrets: ['abc'] },
  { name: 'キーの引用符の直後の `:` は値に含めない（固定点は `Bearer [REDACTED] "[REDACTED]"`）', input: 'Bearer "password": "x y"', keeps: ['"[REDACTED]"'], secrets: ['x y', 'password'] },
  { name: '記号だけの短い値は伏せない（const maxToken = 123;）', input: 'const maxToken = 123;', keeps: ['maxToken = '], secrets: ['123'] },
  { name: 'ファイル名・識別子は伏せない', input: 'see keyJsonParser.test.ts and task-ant-analysis.ts and renewkeyring.config.json', keeps: ['keyJsonParser.test.ts', 'task-ant-analysis.ts', 'renewkeyring.config.json'], secrets: [] },
  { name: '短いスキーム値の誤検出（許容）: `Basic` / `Token` のあとの英単語は伏せる', input: 'Basic is easy to learn. Token is required.', keeps: ['easy to learn.', 'required.'], secrets: [] },
  { name: '引用符で閉じた値は、続く行を継続行として伏せない', input: 'password="abc"\n  NEXTLINE', keeps: ['NEXTLINE'], secrets: ['abc'], boundaryKeeps: ['NEXTLINE'] },
  // 引数全体を囲む外側の引用符（コード・JSON の文字列）を、`--key=value` の値の引用連結にしない（独立レビュー R2 の M1）
  { name: 'コードの配列の文字列: `--password=abc` のあとの次の行を伏せない（同じ行の次の引数は、曖昧なので伏せてよい。R4 の裁定）', input: 'const args = ["--password=abc", "--verbose"];\nconsole.log("done");', keeps: ['console.log("done");'], secrets: ['abc'], boundaryKeeps: ['console.log("done");'] },
  { name: 'JSON の文字列値の中の `--password=abc` のあとの次の行を伏せない', input: '{"msg":"x --password=abc","user":"alice"}\nnext=KEEP', keeps: ['\nnext=KEEP'], secrets: ['abc'] },
  { name: 'JSON の文字列値の中の `--token abc` のあとの次の行を伏せない', input: '{"cmd":"run --token abc","user":"alice"}\nnext=KEEP', keeps: ['\nnext=KEEP'], secrets: ['abc'], boundaryKeeps: ['\nnext=KEEP'] },
  { name: '関数呼び出しの引数の文字列: 次の行を伏せない', input: "foo('--secret=abc', 'x')\nnext('KEEP')", keeps: ["\nnext('KEEP')"], secrets: ['abc'], boundaryKeeps: ["\nnext('KEEP')"] },
  { name: 'ログ呼び出しの引数の文字列: 次の引数を伏せない', input: 'log("password=abc", "KEEP")', keeps: ['"KEEP")'], secrets: ['abc'], boundaryKeeps: ['"KEEP")'] },
  { name: '連結した値の `:` の後ろは伏せない（キー名でない引用区画の直後は連結）', input: 'password="one":"two" tail', keeps: [' tail'], secrets: ['one', 'two'], boundaryKeeps: [' tail'] },
  // 外側の引用符の閉じは、字句解析で決める（独立レビュー R3 の M1）。区画の閉じ引用符のあとは、値ではない
  { name: '`args="--password=abc"` の次の行を伏せない（外側の区画の閉じで値が終わる）', input: 'args="--password=abc"\nname="KEEP"', keeps: ['name="KEEP"'], secrets: ['abc'], boundaryKeeps: ['name="KEEP"'] },
  { name: '外側の引用符の閉じと兄弟のキーの間に空白があっても、次の行を伏せない', input: '{"msg":"x --password=abc" , "user":"x"}\nnext=KEEP', keeps: ['\nnext=KEEP'], secrets: ['abc'], boundaryKeeps: ['\nnext=KEEP'] },
  { name: '別の種類の引用符の中の引用符は、区画を開かない（`--quote \'"\'`）', input: `cmd --quote '"' --password abc --verbose`, keeps: ['--verbose', `--quote '"'`], secrets: ['abc'], boundaryKeeps: ['--verbose'] },
  // 内側の引用符が、確定した外側の閉じを越えて次の行の引用符と対になる形（独立レビュー R4 の M2）。行をまたいで伏せない
  { name: "`args=\"--password=don't\"` の次の行を伏せない（内側の `'` は外側の閉じを越えない）", input: 'args="--password=don\'t"\nname=\'KEEP\'', keeps: ["\nname='KEEP'"], secrets: ['don'], boundaryKeeps: ["\nname='KEEP'"] },
  { name: '同じ行で曖昧なとき、行末まで伏せても、次の行は伏せない（`--password abc"…` + 改行 + 次の行）', input: 'cmd a":b" --password abc"one x" --foo d":d"\nKEEP line', keeps: ['\nKEEP line'], secrets: ['abc', 'one'], boundaryKeeps: ['\nKEEP line'] },
  { name: '前の行は伏せない（フラグの前方）', input: 'KEEP before\ncmd "--password=abc"\'one x\'', keeps: ['KEEP before\n'], secrets: ['abc', 'one'], boundaryKeeps: ['KEEP before\n'] },
  // 次の行が base main より多く消えない（独立レビュー R6・R7 の M1・M2）。独立した `key=value` の代入の行は、base の範囲が継続行として取り込む（R7 の H1 で、base の範囲を削る処理を廃止した。次の行の網羅テストの conflict 系統）
  ...['Bearer', 'Basic', 'Token'].map((scheme) => ({ name: `M2: ${scheme} の値の中の \`'\` は、外側の閉じを越えて次の行と対にならない`, input: `args="${scheme} don't"\nname='KEEP'`, keeps: ["\nname='KEEP'"], secrets: [], boundaryKeeps: ["\nname='KEEP'"] })),
  { name: 'R7 M1: 単純な空の引用の連結（`abc""`）の後ろの語の行は取り込まない', input: 'password=abc""\n\tKEEP', keeps: ['\n\tKEEP'], secrets: ['abc'], boundaryKeeps: ['\n\tKEEP'] },
  { name: "R7 M2: 語の内部のアポストロフィ（`don't`）は、次の行の引用符と対にならない", input: "password=don't\nname='KEEP'", keeps: ["\nname='KEEP'"], secrets: [], boundaryKeeps: ["\nname='KEEP'"] },
  { name: "R7 M2: 同上（`it's`）", input: "password=it's\nname='KEEP'", keeps: ["\nname='KEEP'"], secrets: [], boundaryKeeps: ["\nname='KEEP'"] },
  { name: '通常の文章は伏せない', input: 'Basic usage: run the tests and review the results', keeps: ['run the tests'], secrets: [] },
];

/**
 * コマンドライン引数の値の文法（`--key value` / `--key=value` / `-key` の値・開始位置・引用区画との関係・エスケープ空白・行継続）は、
 * 収束しないため AO-029（Issue #64）へ切り出した（独立レビュー R5 の親の裁定）。この PR は base main（\`0478823\`）と同じ読みで、
 * これらの入力は「漏れがない」ことを確かめる回帰入力ではなく、**現状（main と同じ出力）に固定する**既知の取りこぼし（`redaction-cli-deferred-fixtures.ts`）。
 */
const CLI_DEFERRED = new Set<string>(CLI_DEFERRED_INPUTS);
const DEFERRED = new Set<string>([...CLI_DEFERRED_INPUTS, ...MULTILINE_DEFERRED_INPUTS]);

/** キー + スキーム語 + 値 + 折り返し継続行（行をまたぐ値は、独立レビュー R10 の裁定で #64 へ移管したので、行をまたぐ入力は除く）。 */
export const KEY_SCHEME_CONTINUATION_CASES: readonly GrammarCase[] = ALL_KEY_SCHEME_CONTINUATION_CASES.filter((c) => !DEFERRED.has(c.input));

/** 漏れがないことを確かめる回帰入力（#64 で扱う入力を除く）。 */
export const GRAMMAR_CASES: readonly GrammarCase[] = ALL_GRAMMAR_CASES.filter((c) => !DEFERRED.has(c.input));
/** 周辺を保つことを確かめる入力（#64 で扱う入力を除く）。 */
export const GRAMMAR_KEEP_CASES: readonly KeepCase[] = ALL_GRAMMAR_KEEP_CASES.filter((c) => !DEFERRED.has(c.input));

/** #64（AO-029）で扱う入力。名前・入力・base main の出力（単体・返却境界）。 */
export const CLI_DEFERRED_CASES: ReadonlyArray<{ name: string; input: string; unit: string; boundary: string }> = [
  ...ALL_GRAMMAR_CASES.filter((c) => CLI_DEFERRED.has(c.input)).map((c) => ({ name: `[${c.area}] ${c.name}`, input: c.input })),
  ...ALL_GRAMMAR_KEEP_CASES.filter((c) => CLI_DEFERRED.has(c.input)).map((c) => ({ name: `[keep] ${c.name}`, input: c.input })),
  ...CLI_DEFERRED_EXTRA_INPUTS.map(([name, input]) => ({ name: `[出力の固定] ${name}`, input })),
].map((c) => ({ ...c, unit: CLI_DEFERRED_MAIN_OUTPUTS[c.input]?.unit ?? '', boundary: CLI_DEFERRED_MAIN_OUTPUTS[c.input]?.boundary ?? '' }));

/**
 * 行をまたぐ値（独立レビュー R10 の親の裁定。AO-027 の範囲は行末を越えない）の入力。名前・入力・base main の出力（単体・返却境界。main と異なる入力は、この PR の出力）。
 * #64（AO-029）で行をまたぐ値の文法を扱うときに、正しい期待値へ置き換える。
 */
export const MULTILINE_DEFERRED_CASES: ReadonlyArray<{ name: string; input: string; unit: string; boundary: string }> = [
  ...ALL_GRAMMAR_CASES.filter((c) => MULTILINE_DEFERRED_MAIN_OUTPUTS[c.input] !== undefined).map((c) => ({ name: `[${c.area}] ${c.name}`, input: c.input })),
  ...ALL_KEY_SCHEME_CONTINUATION_CASES.filter((c) => MULTILINE_DEFERRED_MAIN_OUTPUTS[c.input] !== undefined).map((c) => ({ name: `[${c.area}] ${c.name}`, input: c.input })),
  ...ALL_GRAMMAR_KEEP_CASES.filter((c) => MULTILINE_DEFERRED_MAIN_OUTPUTS[c.input] !== undefined).map((c) => ({ name: `[keep] ${c.name}`, input: c.input })),
].map((c) => ({ ...c, unit: MULTILINE_DEFERRED_MAIN_OUTPUTS[c.input]?.unit ?? '', boundary: MULTILINE_DEFERRED_MAIN_OUTPUTS[c.input]?.boundary ?? '' }));

export { jsonEscaped };
