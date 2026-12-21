/**
 * `redactText` の main との差分ファジング（AO-026 独立レビュー R4）。
 *
 * 構造化した合成入力（接頭辞・スキーム・秘密キー・コマンドライン引数・ヘッダー・Cookie・メール・URL 認証情報・既知トークン・JWT・
 * 引用符の種類・エスケープの深さ・改行と継続行）を無作為に連結し、各部品の値の位置に固有のカナリアを埋めて、次の判定を行う。
 * - baselineLeak: AO-029 なしの現行 B が伏せる断片が残る入力。各経路の現在の実装を AO-029 無効で呼ぶ。
 * - leak: 比較元（既定は `0478823`）ではカナリアが消えるのに、作業ツリーの実装では残る入力
 * - leakMainMarker: leak のうち、比較元の出力自体で伏せ字が分断されている入力（`<HOME>:EMAIL]` 等）。比較元がカナリアを消したのは、分断された伏せ字の連鎖による偶発で、
 *   意図した検出ではない（作業ツリーの実装は分断を起こさない）。個別に最小化して確認する
 * - leakMainHome: leak のうち、ホームパスの語（`Users` / `home` / `/root`）を無害な語に置き換えても比較元がカナリアを残す入力。比較元がカナリアを消したのは、
 *   Windows のユーザー名（空白を含みうる）が、先に置換された値の引用符・バックスラッシュ・コロンの消えた行の残りを飲み込んだ偶発で、意図した検出ではない
 *   （カナリアの出所の規則を比較元は検出していない）。個別に最小化して確認する
 * - idem: 比較元では冪等なのに、作業ツリーの実装では冪等でない入力
 * - marker: 作業ツリーの実装の出力で、伏せ字（`[REDACTED...]` / `<HOME>`）が後続の規則で分断されて断片が残った入力（比較元との比較ではなく絶対判定。AO-026 R5）
 * - **leak に、例外の別枠はない**（R7 の裁定。`leakMainLaterPass` は廃止。比較元の固定点の反復の偶発も、この実装は構造上〔`redactComposed`〕含めるので、0 件になる）
 * - cliDiff / cliEqDiff（件数のみ）: 部品を 1 つだけ置いた入力のうち、秘密キーの名前のコマンドライン引数（空白形 / `=` 形）を含み、この実装と比較元の出力が異なる件数。
 *   コマンドライン引数の値の文法（AO-029、#64）は、入力全体が物理改行なし・既存の伏せ字なしのときだけ適用するので、その入力で差が出る（件数のみ。後退ではない）。`=` 形は秘密キーの `=` 代入として読むため、差が出る（キーの値の文法の改良）。
 * 各判定は独立に行い（1 つの入力が複数の種別に数えられる。最初の 1 件で打ち切らない。R6-4）、断片ごとの漏れも `leakFragments` に集計する。
 * UUID・16 進値は値として生成し（固有の断片を `CanaryBank.note` で登録する）、メールのドメインと値の先頭が一致する入力、JWT と PEM の交差も生成する（R6-4）。
 * いずれも 0 件であれば、比較元と比べた後退がない。入力はすべて合成値で、実 LLM・認証・ネットワークは使わない。
 * 参考値として、固定点まで繰り返さない 1 回分（`redactTextPass`）の冪等性（`idemSinglePass`）と、固定点までに要した回数の最大値（`maxPasses`）も数える。
 *
 * `--boundary` を付けると、`redactText` ではなく返却境界（dag-runner の `redactReturnedText`。AO-026 R7）を比較する。比較元は、`<ref>` の
 * `redact.ts` と、`<ref>` の dag-runner の `UNBOUNDED_FORMS` から `redactReturnedText` までの部分を一時ディレクトリへ切り出したもの（dag-runner 全体は読み込まない）。
 * 返却境界は語単位で `[REDACTED]` にするため、`marker`（伏せ字の分断）は出力に残った断片の判定、`idemSinglePass` / `maxPasses` は対象外（0 のまま）。
 *
 * AO-027（Issue #61）: 比較元の既定を、PR #60 のマージ後の main（`0478823`）に切り替えた。生成器に、値の文法の要素（引用の連結・シェルのエスケープ・多重 JSON・CLI の語・
 * Unicode 空白・JWT ヘッダーの JSON 空白・短い Bearer 値・引用値の内側のヘッダー名とスキームの語・Windows の空白入りユーザー名）を足した。
 * 比較元が PR #60 以降になったため、PR #60 で使った例外系統（`leakMainMarker` / `leakMainHome`）は、比較元の出力が伏せ字を分断しない限り 0 件になる。
 * 0 件にならない入力は例外にせず、すべて最小化して 1 件ずつ確認する。比較元に旧 main（`0478823^1`）を指定すれば、PR #60 が「#61 で扱う」とした入力が残らないことも数えられる。
 * 改善（比較元では値が残り、作業ツリーの実装では消える入力）は `improved` に数える。
 *
 * `--same-as <ref>`（AO-028）: 最適化の前後で**出力が 1 文字も変わらない**ことを確かめる。`<ref>` の `src/` を一時ディレクトリへ展開し、`redactText` と返却境界（`redactReturnedText`）の**両経路**で、
 * 構造化した入力（上の生成器）と、記号・キー名・スキームの語・改行・引用符・バックスラッシュを無作為に並べた入力（`noiseInput`）の出力を、文字列として比較する。1 件でも違えば終了コード 1。
 *
 * 使い方: `node scripts/fuzz-redaction-vs-main.ts [--count 200000] [--seed 1] [--ref 0478823] [--boundary]`
 *        `node scripts/fuzz-redaction-vs-main.ts --self-check`
 *        `node scripts/fuzz-redaction-vs-main.ts --same-as <ref> [--count 1000000] [--seed 1]`
 * 比較元の実装は `git show <ref>:src/core/redaction/redact.ts` を一時ディレクトリへ置いて読み込む（リポジトリへは書かない）。
 * 終了コードは、後退が 1 件でもあれば 1。
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { classifyLostKeeps, followsCliFlagOnSameLine, followsSecretOnSameLine } from './fuzz-classify.ts';
import { hasFlag, nonNegativeIntArg, positiveIntArg, requireWellFormedOptions, stringArg } from './lib/cli-args.ts';
import assert from 'node:assert/strict';
import { addedRowPairs, improvementFailures, improvementPairs, revertAddedRows } from './lib/cli-improvements.ts';
import { isKnownCliMiss, isKnownCliMissK17, isKnownCliMissK2 } from './lib/known-cli-miss.ts';
import { alignStatus, leaksMoreThanBaseline, remainingOf } from './lib/occurrences.ts';

type Rng = () => number;
type RedactFn = (text: string) => string;
type FailureKind = 'baselineLeak' | 'leak' | 'leakMainMarker' | 'leakMainHome' | 'idem' | 'idemSub' | 'marker' | 'absLeak' | 'overRedact' | 'overRedactConflict' | 'overRedactAssign' | 'overRedactLineJoined' | 'aoCrossesLine';

/** mulberry32: 再現できる乱数列。 */
function makeRng(seed: number): Rng {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick<T>(rng: Rng, items: readonly T[]): T {
  return items[Math.floor(rng() * items.length)] as T;
}

/** 1 つの入力の中で部品ごとに払い出すカナリア。`tag` は 1 文字で、出力に残った断片（`CANARY<tag>` / `<tag>ZQ`）から出所を特定する。 */
class CanaryBank {
  readonly tags: string[] = [];
  /** 部品が実際に生成した文字列に対応する断片（`CANARY<タグ>` / `<タグ>ZQ` の形でないもの。AKIA は大文字だけの形式のため、タグの大文字版を登録する。R5-3）。 */
  readonly extraFragments: string[] = [];
  next(): string {
    const tag = String.fromCharCode(97 + this.tags.length);
    this.tags.push(tag);
    return tag;
  }
  /** 生成した文字列から出力に残ったら漏れとみなす断片を登録する（UUID・16 進値は、その文字種（0-9a-f）だけで作った固有の断片を登録する）。 */
  note(...fragments: string[]): void {
    for (const fragment of fragments) this.extraFragments.push(fragment);
  }
}

const canaryOf = (tag: string): string => `CANARY${tag}ZQ`;

/** 値の形（引用符の種類・エスケープの深さ・継続行）。 */
function valueForm(rng: Rng, tag: string): string {
  const v = canaryOf(tag);
  return pick(rng, [
    v,
    v,
    `"${v}"`,
    `'${v}'`,
    `"one ${v} two"`,
    `'one ${v} two'`,
    `\\"${v}\\"`,
    `\\"one ${v} two\\"`,
    `\\\\\\"${v}\\\\\\"`,
    `\\\\\\"one ${v} two\\\\\\"`,
    `"${v}`,
    `\\"${v}`,
    `DEMO\n  ${v}`,
    `DEMO\r\n\t${v}`,
    `"one\n${v}"`,
    `${v}\\"`,
    `${v}"`,
    // 値の位置に、別の引用付きキー（エスケープの深さが違う形を含む）が来る形
    `\\"password": ${v}`,
    `"password": ${v}`,
    `password="password": ${v}`,
    `\\"password\\": ${v}`,
    `'secret': ${v}`,
    `"token"=${v}`,
    `\\\\\\"api_key\\"=${v}`,
  ]);
}

const KEYS: readonly string[] = ['password', 'token', 'secret', 'api_key', 'client_secret', 'Authorization', 'buildtoken', 'x-api-key', 'refresh_token', 'Password', 'apiKey', 'csrf-token'];

/** キーの引用の形。`\"k"` のように開きと閉じでエスケープの深さが違う形を含む。 */
function quoteKey(rng: Rng, key: string): string {
  return pick(rng, [
    key,
    key,
    `"${key}"`,
    `'${key}'`,
    `\\"${key}\\"`,
    `\\\\\\"${key}\\\\\\"`,
    `\\"${key}"`,
    `"${key}\\"`,
    `\\\\"${key}\\"`,
    `"${key}`,
    `${key}"`,
    `\\"${key}`,
  ]);
}

const SEPARATORS: readonly string[] = ['=', ':', ' = ', ': ', ' :', '\n:\n', '\\n:\\n', ': \\n', '=\\"', ':\n  ', '\t:\t'];

type PartFactory = (rng: Rng, bank: CanaryBank) => string;

const PREFIXES: readonly string[] = ['', '', '', 'build', 'x_', 'x.', '(', '{', '[', ',', ';', '=', ':', '"', "'", '\\', '\\"', '\\\\\\"', '`', '<', '--', '- ', '\n', ' '];

const keyValuePart: PartFactory = (rng, bank) => `${pick(rng, PREFIXES)}${quoteKey(rng, pick(rng, KEYS))}${pick(rng, SEPARATORS)}${valueForm(rng, bank.next())}`;

const schemePart: PartFactory = (rng, bank) =>
  `${pick(rng, ['', '', 'build', 'x_', '"', '\\"'])}${pick(rng, ['Bearer', 'Basic', 'Token', 'bearer', 'basic', 'token', 'BEARER', 'TOKEN'])}${pick(rng, [' ', ' ', '\t', '  ', ' \n', '\n '])}${valueForm(rng, bank.next())}`;

const cliPart: PartFactory = (rng, bank) =>
  `${pick(rng, ['', ' ', '"', "'", '\\"', 'sudo ', 'x '])}${pick(rng, ['--', '-'])}${pick(rng, ['password', 'token', 'apiKey', 'Password', 'secret', 'client-secret', 'buildtoken'])}${pick(rng, [' ', ' ', '  ', '\t', '='])}${valueForm(rng, bank.next())}`;

const headerPart: PartFactory = (rng, bank) => {
  const name = pick(rng, ['Authorization: ', 'Proxy-Authorization: ', 'Cookie: ', 'Set-Cookie: ', 'X-Api-Key: ', 'x-token: ', '"Cookie: ', "'Set-Cookie: ", '"Authorization: ', 'buildCookie: ', 'COOKIE:']);
  const tag = bank.next();
  const second = bank.next();
  const v = canaryOf(tag);
  const w = canaryOf(second);
  const value = pick(rng, [v, `a=${v}; b=c`, `a=${v};\n pref=${w}`, `"${v} spaced"`, `a=${v}\r\n\tb=${w}`, `${v}\\"`, `\\"${v}\\"`, `"password": ${v}`, `password="password": ${v}`]);
  const closing = name.startsWith('"') ? '"' : name.startsWith("'") ? "'" : '';
  return `${name}${value}${closing}`;
};

const emailPart: PartFactory = (rng, bank) => {
  const tag = bank.next();
  const local = pick(rng, [`alice`, canaryOf(tag), `alice.${canaryOf(tag)}`, `${canaryOf(tag)}+x`]);
  const lead = pick(rng, ['', 'build', 'x ', '<', '"']);
  return `${lead}${local}@canary.example`;
};

const urlPart: PartFactory = (rng, bank) => `${pick(rng, ['https', 'ssh+git', 'http', 'x'])}://${pick(rng, ['user', 'alice', 'a.b'])}:${canaryOf(bank.next())}@host.example${pick(rng, ['', '/path', '/p?q=1'])}`;

/**
 * 既知トークンの本体。カナリアは本体に埋める（形式の最低長を満たすよう埋め草を足す）。
 * AKIA は大文字・数字だけの形式のため、生成した文字列（タグの大文字版）を `bank.note` で断片として登録する（以前は小文字のタグの断片を探していて検出できなかった。R5-3）。
 */
function tokenBody(rng: Rng, bank: CanaryBank): string {
  const tag = bank.next();
  const v = canaryOf(tag);
  const choice = Math.floor(rng() * 10);
  if (choice === 3) {
    const upper = tag.toUpperCase();
    bank.note(`CANARY${upper}`, `${upper}ZQ`);
    return `AKIA${canaryOf(upper)}0000000`.slice(0, 20);
  }
  return [
    `ghp_${v}0123456789`,
    `ghs_${v}0123456789`,
    `github_pat_${v}0123456789`,
    '',
    `xoxb-${v}-0123456789`,
    `AIza${v}0123456789abcdef`,
    `sk-ant-api03-${v}`,
    // 単独の語として 20 文字以上、英数字が付いた形（40 文字以上・数字と大文字）の両方を満たす本体
    `sk-proj-${v}A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6`,
    `sk-aB3${v}xxxxxxxxxxxxxxxxxxxx`,
    `sk-${v}0123456789`,
  ][choice] as string;
}

const tokenPart: PartFactory = (rng, bank) => `${pick(rng, ['', '', 'build', 'x_', 'x-', 'alice', '/', '='])}${tokenBody(rng, bank)}`;

/** 配布衛生テストが実機のパスとみなさないよう、ホームパスのディレクトリ名は連結で組み立てる。 */
const HOME_DIR = 'ho' + 'me';
const USERS_DIR = 'Us' + 'ers';

/** ユーザー名の末尾（や内部）にカナリアを置くホームパス（Windows・POSIX・WSL・UNC）。 */
function homePath(rng: Rng, user: string): string {
  const tail = pick(rng, ['', '', '\\file', '/x', ' tail', '"', "'", '\\file\\x']);
  const form = pick(rng, [
    `C:\\${USERS_DIR}\\${user}`,
    `c:/${USERS_DIR}/${user}`,
    `D:\\\\${USERS_DIR}\\\\${user}`,
    `/${HOME_DIR}/${user}`,
    `/${USERS_DIR}/${user}`,
    `/mn` + `t/c/${USERS_DIR}/${user}`,
    `\\\\wsl$\\Ubuntu\\${HOME_DIR}\\${user}`,
    `\\\\wsl.localhost\\Ubuntu\\${HOME_DIR}\\${user}`,
  ]);
  return form + tail;
}

const homePart: PartFactory = (rng, bank) => {
  const v = canaryOf(bank.next());
  return `${pick(rng, ['', '', 'x ', '"', '='])}${homePath(rng, pick(rng, [`alice${v}`, v, `alice.${v}`, `alice_${v}`, `${v}-x`]))}`;
};

/** ホームパスのユーザー名に既知トークンが入る・またがる形（トークンの後ろにもカナリアが続く形を含む）。 */
const homeTokenPart: PartFactory = (rng, bank) => {
  const token = tokenBody(rng, bank);
  const tailTag = canaryOf(bank.next());
  const user = pick(rng, [`alice${token}`, token, `${token}_${tailTag}`, `alice${token}.${tailTag}`, `${token}${tailTag}`]);
  return homePath(rng, user);
};

/** `@` が連続する・メールアドレスの末尾が次のメールアドレスの先頭を兼ねる形（後続のメールアドレスのドメインにカナリアを置く）。 */
const emailChainPart: PartFactory = (rng, bank) => {
  const domain = `${canaryOf(bank.next())}.org`;
  const local = pick(rng, ['alice', 'a.bb', `${canaryOf(bank.next())}`]);
  return pick(rng, [`${local}@a.bb@${domain}`, `${local}@@a.bb@@${domain}`, `@@@${local}@${domain}`, `${local}@a.bb` + `@c.dd@${domain}`, `${local}@a.bb@${domain}@e.ff`, `${local}@${domain}@a.bb`]);
};

/** メールアドレスと既知トークンが交差する形（トークンがローカル部・ドメインの前にある形と、トークンの直後に別のメールが続く形）。 */
const emailTokenPart: PartFactory = (rng, bank) => {
  const token = tokenBody(rng, bank);
  const domain = `${canaryOf(bank.next())}.org`;
  return pick(rng, [`${token}@a.bb@${domain}`, `alice${token}@${domain}`, `${token}@${domain}`, `a.bb@${token}.org@${domain}`, `${token}@@a.bb@${domain}`]);
};

const jwtPart: PartFactory = (rng, bank) => {
  const v = canaryOf(bank.next());
  const header = pick(rng, ['eyJhbGciOiJIUzI1NiJ9', 'eyJ0eXAiOiJKV1QifQ', 'eyJraWQiOiJ4In0']);
  const payload = pick(rng, ['eyJzdWIiOiJ4In0', 'e30', 'eyJhIjoiYiJ9']);
  return `${pick(rng, ['', '', 'build', 'Bearer ', 'x_'])}${header}.${payload}.${v}`;
};

/** 16 進の文字（0-9a-f）だけで作る合成値。 */
function hexOf(rng: Rng, length: number): string {
  let out = '';
  for (let k = 0; k < length; k += 1) out += '0123456789abcdef'[Math.floor(rng() * 16)];
  return out;
}

/**
 * UUID または 32 文字以上の 16 進値（大文字の形を含む）。固有の断片（先頭・末尾・内側）を `CanaryBank` に登録する。
 * `lead` は値の先頭の数文字（メールのドメインと一致させる入力に使う）。
 */
function idValue(rng: Rng, bank: CanaryBank): { value: string; lead: string } {
  const upper = rng() < 0.2;
  const form = Math.floor(rng() * 4);
  const shape = (value: string): string => (upper ? value.toUpperCase() : value);
  if (form === 0) {
    const [a, b, c, d, e] = [hexOf(rng, 8), hexOf(rng, 4), hexOf(rng, 4), hexOf(rng, 4), hexOf(rng, 12)];
    bank.note(shape(a), shape(e), shape(`${d}-${e}`), shape(`${b}-${c}`));
    return { value: shape(`${a}-${b}-${c}-${d}-${e}`), lead: shape(a.slice(0, 1 + Math.floor(rng() * 4))) };
  }
  const length = pick(rng, [32, 40, 64]);
  const hex = hexOf(rng, length);
  bank.note(shape(hex.slice(0, 10)), shape(hex.slice(-10)), shape(hex.slice(12, 22)));
  return { value: shape(hex), lead: shape(hex.slice(0, 1 + Math.floor(rng() * 6))) };
}

/** UUID・16 進値が単独で現れる形（前後の文字と値の規則・引用符との組み合わせを含む）。 */
const idPart: PartFactory = (rng, bank) => {
  const { value } = idValue(rng, bank);
  return pick(rng, [value, `id=${value}`, `"${value}"`, `'${value}'`, `(${value})`, `${value}.`, `${value}\n`, `/${value}/x`, `password=${value}`, `token: ${value}`, `Bearer ${value}`, `--password ${value}`, `Cookie: sid=${value}`]);
};

/** メールのドメインと UUID・16 進値の先頭数文字が一致する・値がメールのドメインやローカル部になる形（R6-1）。 */
const emailIdPart: PartFactory = (rng, bank) => {
  const { value, lead } = idValue(rng, bank);
  const local = pick(rng, ['a', 'alice', lead]);
  return pick(rng, [
    `${local}@b.cc@host.${value}`,
    `${local}@host.${value}`,
    `${local}@${lead}.cc@host.${value}`,
    `${local}@${lead}.${value}`,
    `${value}@host.example`,
    `${local}@${value}.example`,
    `${local}@${lead}.cc@${lead}.cc@${value}`,
    `${local}@b.cc ${value}`,
    `${value}@${lead}.cc@${value}`,
    `https://user:pw@host.${value}`,
  ]);
};

/** 既知トークン・ホームパスの直後に UUID・16 進値が続く形（範囲の置換で新しく語境界ができる形）。 */
const idTokenPart: PartFactory = (rng, bank) => {
  const { value } = idValue(rng, bank);
  const token = tokenBody(rng, bank);
  return pick(rng, [`${token}${value}`, `${token}-${value}`, `${token}.${value}`, `${token} ${value}`, `/${HOME_DIR}/${value}/x`, `C:\\${USERS_DIR}\\${value}`, `${value}${token}`]);
};

/** JWT と PEM が交差する形（PEM が署名・ヘッダー・ペイロードの位置に入る・隣り合う・本体に引用符を含む）。 */
const jwtPemPart: PartFactory = (rng, bank) => {
  const v = canaryOf(bank.next());
  const body = pick(rng, [v, `${v}\n`, `a"${v}'b`, `${v}=`, `\\"${v}`]);
  const label = pick(rng, ['', 'RSA ', 'EC ', 'OPENSSH ']);
  const pem = pick(rng, [`-----BEGIN ${label}PRIVATE KEY-----\n${body}\n-----END ${label}PRIVATE KEY-----`, `-----BEGIN ${label}PRIVATE KEY-----\n${body}`, `-----BEGIN ${label}PRIVATE KEY-----${body}-----END ${label}PRIVATE KEY-----`]);
  const header = pick(rng, ['eyJhbGciOiJIUzI1NiJ9', 'eyJ0eXAiOiJKV1QifQ']);
  const payload = pick(rng, ['eyJzdWIiOiJ4In0', 'e30']);
  const sig = canaryOf(bank.next());
  return pick(rng, [`${header}.${payload}.${pem}`, `${header}.${pem}`, `${pem}${header}.${payload}.${sig}`, `${header}.${payload}.${sig}${pem}`, `${header}.${payload}.${sig} ${pem}`, `${pem} ${header}.${payload}.${sig}`, `${header}${pem}.${payload}.${sig}`, `${header}.${payload}.${sig}.${header}.${payload}.${pem}`]);
};

// ---------------------------------------------------------------------------
// AO-027（Issue #61）: 値の文法の要素。各部品は、単独で現れたとき（`abs`）に値が必ず伏せられるべき断片も返す（絶対判定 `absLeak`）。
// 絶対判定は、構成した値の位置に埋めたカナリアが出力に残らないことだけを見る（比較元の出力に依存しない）。
// ---------------------------------------------------------------------------

/** 文法の部品。`abs` は、この部品が単独で現れたとき、出力に残ってはならない断片。`wrapSafe` は、JSON 文字列化（0〜2 段）で包んでも `abs` が成り立つか。 */
/** AO-029 の適用条件（AO-004 §4.7 の R9）: 入力全体が、物理改行（LF・CRLF・CR）を含まず、既存の完全な伏せ字（`[REDACTED]`・`[REDACTED:…]`・`<HOME>`）を含まない。 */
function cliValueGrammarApplies(input: string): boolean {
  return !/[\r\n]/.test(input) && !/\[REDACTED(?::[A-Z_]+)?\]|<HOME>/.test(input);
}

/** B（同じ経路の AO-029 なしの現行）にも同じ断片が残る入力の件数（`baselineMiss`。件数のみ。失敗ではない。独立再レビュー R18 の裁定）。 */
let baselineMisses = 0;
/** B にも残る取りこぼしの、報告用の分類（入力ごと。複数の種類に当たる入力は、先に当たる種類。合否には使わない）。 */
const baselineMissKinds = { K10: 0, K2: 0, K17: 0, other: 0 };

/** `shell` は、AO-029（#64）の対象の、コマンドライン引数のシェル文法の部品（絶対判定は、AO-029 の適用条件を満たす入力でだけ行う）。`--key=value` の `=` 代入や、`x-token=` のような名前は対象のまま）。 */
/**
 * 値の目印が、部品の先頭の行より後の行にあるか（行をまたぐ値）。AO-027 の範囲は行末を越えない（独立レビュー R10 の裁定）ので、行をまたぐ値は #64（AO-029）で扱い、
 * この実装が base main と同じ（`leak` で比べる）であればよい。絶対判定（`absLeak`）の対象から外す。
 */
function valueOnLaterLine(piece: { text: string; abs: string[] }): boolean {
  return piece.abs.some((fragment) => {
    const at = piece.text.indexOf(fragment);
    return at !== -1 && /[\r\n]/.test(piece.text.slice(0, at));
  });
}

/** `knownMiss`・`knownMissK2`・`knownMissK17`: 既知の取りこぼし（K10・K2・K17）の部品が返す、値の断片（**報告用の分類のための情報**。合否には使わない。R18 の裁定）。`ownWrap`: 部品が JSON の包みの深さを自分で決めるので、標本の包みを重ねない。 */
type GrammarPiece = { text: string; abs: string[]; wrapSafe: boolean; keeps?: string[]; shell?: boolean; knownMiss?: string[]; knownMissK2?: string[]; knownMissK17?: string[]; ownWrap?: boolean };
type GrammarFactory = (rng: Rng, bank: CanaryBank) => GrammarPiece;

const ESC_SPACES: readonly string[] = [' ', '\t', '\u00a0', '\u2003', '\u202f', '\u3000', '\u000b', '\f', '\n', '\r\n'];
const GAP_WS: readonly string[] = [' ', ' ', '\t', '\u00a0', '\u2003', '\u202f', '\u3000', '\u000b', '\f', '\u0085', '\u200b', '\u2060', '\ufeff', '\u1680', ' \u3000 ', '\u2003\u00a0'];

/** 値に含まれる文字が、JSON 文字列化で別の形に変わる（制御文字）か。 */
const needsEscapeInJson = (text: string): boolean => /[\u0000-\u001f]/.test(text);

/** 値の形（引用の連結・シェルのエスケープ・Unicode 空白・行継続）。`V` はカナリア。 */
function grammarValue(rng: Rng, v: string): string {
  const esc = pick(rng, ESC_SPACES);
  return pick(rng, [
    `abc"def ${v}"`,
    `"one"${v}`,
    `abc"one ${v}"x`,
    `'a'"b ${v}"c`,
    `"a b"${v}`,
    `one"two"${v}`,
    `\\"a ${v}\\"b`,
    `abc\\ ${v}`,
    `abc\\\\ ${v}`,
    `abc\\\\\\ ${v}`,
    `abc\\${esc}${v}`,
    `abc\\\\${esc}${v}`,
    `one\\\n${v}`,
    `one\\\r\n${v}`,
    `one\\\n  ${v}`,
    `one\\\n\t${v}`,
    `abc${pick(rng, ['\u3000', '\u00a0', '\u2003', '\u202f', '\u000b', '\f', '\u2028'])}${v}`,
    `-${v}`,
    `--${v}`,
    `a"b"\\ ${v}`,
    `"a\\" ${v}"`,
    `${'\\'.repeat(3)}"one ${'\\'.repeat(7)}" ${v}${'\\'.repeat(3)}"`,
  ]);
}

/** 秘密キー・認証スキーム・コマンドライン引数の前置き（値の直前まで）。 */
function grammarHead(rng: Rng): { head: string; flag: boolean } {
  const gap = pick(rng, GAP_WS);
  const choice = Math.floor(rng() * 12);
  const heads: Array<[string, boolean]> = [
    ['password=', false],
    ['token: ', false],
    ['"--password ', true],
    [`--password${gap}`, true],
    [`--api_key${gap}`, true],
    ['--password=', false],
    [`Bearer${gap}`, false],
    [`buildBearer${gap}`, false],
    [`Basic${gap}`, false],
    [`TOKEN${gap}`, false],
    [`--access.token${gap}`, true],
    [`password${gap}=${gap}`, false],
  ];
  const [head, flag] = heads[choice]!;
  return { head, flag };
}

const grammarValuePart: GrammarFactory = (rng, bank) => {
  const tag = bank.next();
  const v = canaryOf(tag);
  const { head, flag } = grammarHead(rng);
  // 引用符で始まる語（`"--password …`）も、値の形を制限せずに組み合わせる（区画の閉じ引用符で値が終わる形は K2。生成段階では除外しない。残った断片は、B にも残るものだけが `baselineMiss`、それ以外は失敗）
  const value = grammarValue(rng, v);
  const text = `${head}${value}`;
  const abs = [`CANARY${tag}`, `${tag}ZQ`];
  return { text, abs, wrapSafe: !needsEscapeInJson(text), shell: flag, knownMissK2: abs.filter((fragment) => isKnownCliMissK2(text, fragment)) };
};

/** `JSON.stringify(JSON.stringify({ password: 'one" two V' }))` のような、多重 JSON 文字列化（深さ 1〜3）。 */
const nestedJsonPart: GrammarFactory = (rng, bank) => {
  const tag = bank.next();
  const v = canaryOf(tag);
  const content = pick(rng, [`one" two ${v}`, `a\\ b ${v}`, `x"y"${v}`, `one\\" two ${v}`, `${v}`, `q 'r' ${v}`]);
  const key = pick(rng, ['password', 'token', 'api_key', 'client_secret', 'Authorization']);
  let text: string = JSON.stringify({ [key]: content, user: 'alice' });
  const depth = 1 + Math.floor(rng() * 3);
  for (let k = 1; k < depth; k += 1) text = JSON.stringify(text);
  return { text, abs: [`CANARY${tag}`, `${tag}ZQ`], wrapSafe: false };
};

/** JWT ヘッダーの JSON 空白（`{ "alg":"HS256"}` → `eyA…`）。署名にカナリアを置く。 */
const jwtWhitespacePart: GrammarFactory = (rng, bank) => {
  const tag = bank.next();
  const ws = pick(rng, ['', ' ', '\t', '\n', '\r\n', '  ', ' \t', '\r\n  ']);
  const key = pick(rng, ['alg', 'typ', 'kid', '\u540d']);
  const header = Buffer.from(`{${ws}"${key}"${pick(rng, ['', ' '])}:${pick(rng, ['', ' '])}"HS256"${pick(rng, ['', ' '])}}`, 'utf8').toString('base64url');
  const payload = pick(rng, ['eyJzdWIiOiJ4In0', 'e30', 'eyJhIjoiYiJ9']);
  const text = `${pick(rng, ['', 'build', 'Bearer ', 'x_', 'token='])}${header}.${payload}.${canaryOf(tag)}`;
  return { text, abs: [`CANARY${tag}`, `${tag}ZQ`], wrapSafe: true };
};

/** 短い未引用の Bearer 値（1〜2 文字の英数字）。値は `Z` / `Q` + タグ、またはタグ + `9`（`Za`・`a9`）。 */
const shortBearerPart: GrammarFactory = (rng, bank) => {
  const tag = bank.next();
  const value = pick(rng, [`Z${tag}`, `Q${tag}`, `${tag}9`]);
  bank.note(value);
  const text = `${pick(rng, ['', 'build', 'x_'])}${pick(rng, ['Bearer', 'BEARER', 'bearer', 'Basic', 'Token'])}${pick(rng, [' ', '\t', '\u3000'])}${value}`;
  // 大文字・小文字混在のスキーム（`bearer`）は未引用でも対象。`Basic` / `Token` は英文との衝突を避ける条件があるため、`Bearer` 系だけを絶対判定にする
  return { text, abs: /Bearer|BEARER|bearer/i.test(text) ? [value] : [], wrapSafe: !needsEscapeInJson(text) };
};

/** 引用値の内側にヘッダー名・スキームの語が入り、閉じ引用符が噛み合わなくなる形（PR #60 の R4 / R5 の 9 件の系統）。比較元（旧 main）との差分で数える。 */
const innerWordPart: GrammarFactory = (rng, bank) => {
  const tag = bank.next();
  const v = canaryOf(tag);
  const outer = pick(rng, ['Cookie:', 'COOKIE:', '-Password\t', 'ApiKey:', 'password=', 'token\\n:\\n', '\\"Authorization\\":', 'eAuthorization:', 'Set-Cookie: ', '--password ']);
  const quoteNoise = (): string => pick(rng, ['"', '""', '"""', '\\"', '\\"\\"', '"\\"', '\\""', '\'', '"\'', '']);
  const inner = pick(rng, ['Proxy-Authorization:', 'Authorization:', 'Bearer ', 'BEARER ', 'token ', 'Cookie:', 'Bearer\t', 'password=']);
  const text = `${outer}${quoteNoise()}${inner}${pick(rng, ['', 'd', 'Q', ' '])}${quoteNoise()}${pick(rng, ['\n', ' \n', '\r\n'])}${pick(rng, ['', '"', '\\"', "'"])}${v}${quoteNoise()}`;
  return { text, abs: [], wrapSafe: false };
};

/** Windows の空白入りユーザー名（名と姓にカナリアを置く。3 語目以降・区切りのない文章の語には置かない）。 */
const winHomeNameWordsPart: GrammarFactory = (rng, bank) => {
  const tag = bank.next();
  const v = canaryOf(tag);
  const second = canaryOf(bank.next());
  const name = pick(rng, [`Jane ${v}`, `${v} Doe`, `${v}`, `Jane ${v}\\Documents`, `A B ${v}\\x`, `${v} ${second}`]);
  const tail = pick(rng, ['', ' completed tests successfully', ' done', '\\file', ': failed', '"']);
  const drive = pick(rng, ['C:\\', 'D:/', 'c:\\\\']);
  return { text: `${drive}${USERS_DIR}\\${name}${tail}`, abs: [], wrapSafe: false };
};

/**
 * 引用区画の読みを大量に消費する前置き（`Bearer　` の連続）のあとに、引用連結のコマンドライン引数・スキームの値が続く形（独立レビュー R1 の H1・H2）。
 * 前置きが読みの費用の上限を使い切っても、後ろの値の範囲を短くしない。前置きの長さは、上限を超える長さ（数百〜数千個）も含む。
 */
const budgetPrefixPart: GrammarFactory = (rng, bank) => {
  const tag = bank.next();
  const v = canaryOf(tag);
  const unit = pick(rng, ['Bearer\u3000', 'Bearer\u3000"a"x', 'password:\u3000a"', 'Token\u3000\\"a\\"', 'Bearer\u3000a']);
  // 前置きの引用符は対になること（行をまたいで対になるため、奇数個だと、あとの値が引用の中に入って値でなくなる）
  const odd = (unit.match(/["']/g)?.length ?? 0) % 2 === 1;
  const base = pick(rng, [3, 14, 40, 200, 2000]);
  const count = odd && base % 2 === 1 ? base + 1 : base;
  const tail = pick(rng, [`--password abc"one ${v}"`, `Bearer abc"one ${v}"`, `--token=abc,one\\ ${v}`, `password="a"b" ${v}"`, `--api_key abc\\ ${v}`]);
  // 前置きと値の間には、空白か改行を置く（前置きの語と値の名前がつながると、値ではなくなる）
  const text = `${unit.repeat(count)}${pick(rng, [' ', '"a" ', '\n'])}${tail}`;
  return { text, abs: [`CANARY${tag}`, `${tag}ZQ`], wrapSafe: false, shell: tail.startsWith('--') };
};

/** 内容がバックスラッシュで終わる多重 JSON 文字列（段数 1〜9 × 末尾のバックスラッシュ 0〜5 個。独立レビュー R1 の H3・R2 の H1）。 */
const nestedTrailingPart: GrammarFactory = (rng, bank) => {
  const tag = bank.next();
  const v = canaryOf(tag);
  const content = `${pick(rng, ['one" two ', 'a\\ b ', 'x"y"', ''])}${v}${'\\'.repeat(Math.floor(rng() * 6))}`;
  let text: string = JSON.stringify({ [pick(rng, ['password', 'token', 'secret'])]: content, user: 'alice' });
  const depth = 1 + Math.floor(rng() * 9);
  for (let k = 1; k < depth; k += 1) text = JSON.stringify(text);
  return { text, abs: [`CANARY${tag}`, `${tag}ZQ`], wrapSafe: false };
};

/** `--key=value` 形式のコマンドライン引数（コンマ・セミコロン・アンパサンド・閉じ括弧のあとに、引用連結・エスケープ空白・行継続が続く形。独立レビュー R1 の H4）。 */
const cliEqualsPart: GrammarFactory = (rng, bank) => {
  const tag = bank.next();
  const v = canaryOf(tag);
  const sep = pick(rng, [',', ';', '&', '}', ',,', '&&']);
  const tail = pick(rng, [`"one ${v}"`, `one\\ ${v}`, `'a b ${v}'`, `x"y ${v}"z`, `one\\\n${v}`, `${v}`, `\\"q ${v}\\"`]);
  const text = `${pick(rng, ['', 'run ', 'sudo '])}${pick(rng, ['--', '-', '--'])}${pick(rng, ['password', 'api_key', 'token', 'client-secret', 'secret'])}=${pick(rng, ['abc', 'a', 'ab'])}${sep}${tail}`;
  return { text, abs: [`CANARY${tag}`, `${tag}ZQ`], wrapSafe: !needsEscapeInJson(text), shell: true };
};

/**
 * 引数・値を囲む外側の引用符（コード・JSON の文字列）の中に、`--key=value` / `password="..."` / `--key value` が埋め込まれた形（独立レビュー R2 の M1）。
 * 秘密値（カナリア）は伏せ、外側の引用符のあとの次の引数・兄弟のキー・次の行（`KEEP` の目印）は、比較元が残すなら残す（`overRedact`）。
 */
const embeddedPart: GrammarFactory = (rng, bank) => {
  const tag = bank.next();
  const v = canaryOf(tag);
  // 目印は位置ごとに一意にする（同じ目印が別の位置に残って、消失を見逃さないため。独立レビュー R3 の M3）
  const keeps: string[] = [];
  const mark = (): string => {
    const keep = `KEEP${tag}${String.fromCharCode(97 + keeps.length)}`;
    keeps.push(keep);
    return keep;
  };
  const cred = pick(rng, [`--password=${v}`, `--token=${v}`, `--api_key ${v}`, `--secret=${v}`, `password=${v}`, `token: ${v}`, `password="${v}"`, `Bearer ${v}`]);
  // 外側の引用符は、値の中の引用符と違う種類にする（同じ種類の引用符は、外側の区画を閉じてしまう）
  const q = cred.includes('"') ? "'" : pick(rng, ['"', "'"]);
  const gap = pick(rng, ['', ' ', ' ', '\n', ' \n']);
  const other = pick(rng, [`--quote '"'`, `--quote "'"`, '--flag', `-v`]);
  const esc = (text: string): string => text.replaceAll('"', '\\"');
  const text = pick(rng, [
    () => `const args = [${q}${cred}${q}${gap}, ${q}--${mark()}${q}];\nconsole.log(${q}${mark()}${q});`,
    () => `{"msg":"x ${esc(cred)}"${gap},"user":"${mark()}"}`,
    () => `{"cmd":"run ${esc(cred)}"${gap}, "user":"${mark()}"}`,
    () => `foo(${q}${cred}${q}${gap}, ${q}${mark()}${q})`,
    () => `log(${q}${cred}${q}, ${q}${mark()}${q});\nnext(${q}${mark()}${q})`,
    () => `[${q}${cred}${q}${gap}, ${q}${mark()}${q}, ${q}${mark()}${q}]`,
    () => `${q}${cred}${q}\n${mark()} line`,
    // 外側の引用符の閉じのあとの改行 + 引用文字列（`args="--password=abc"` の次の行）
    () => `args=${q}${cred}${q}\nname=${q}${mark()}${q}\nother=${q}${mark()}${q}`,
    // 別の引数に入った異種の引用符（`--quote '"'`）の後ろの値と、その後ろの引数
    () => `cmd ${other} ${cred} ${other} ${mark()}`,
    () => `cmd ${other} ${q}${cred}${q} ${q}${mark()}${q}`,
    () => `{"a":"${esc(other)} ${esc(cred)}","b":"${mark()}"}\n{"c":"${mark()}"}`,
    // 内側の引用符（アポストロフィ）が、外側の閉じを越えて次の行の引用符と対になる形（独立レビュー R4 の M2）
    () => `args=${q}--password=don't${q}\nname='${mark()}'`,
    () => `${mark()} before\ncmd ${q}${cred}${q}\n${mark()} after`,
    // 引用値の後ろの行（`name=KEEP`・インデント・タブ・引用符・箇条書き）を、継続行として base main より多く伏せない（独立レビュー R6）
    () => `${pick(rng, ['--password ', '--password=', 'password=', 'password:', 'Bearer ', 'Cookie:'])}${pick(rng, ['""', "''", 'abc"z"', '"a"b', '\\"\\"', 'abc', '"abc"'])}${pick(rng, ['\n', '\r\n'])}${pick(rng, ['', '    ', '\t'])}${pick(rng, ['name=', '"', '- ', ''])}${mark()}`,
    // 語の直後・`:` の直前の引用符（秘密キーでない）が区画を開く形のあとの行（R4 の H1）
    () => `cmd a":b" ${cred} --foo d":d"\n${mark()} next`,
  ])();
  // 空白形のコマンドライン引数（`--api_key V`）は、外側の引用符の中でも #64 のシェル文法（区画の閉じとシェルの引用の曖昧さ）。`--key=value` は `=` 代入として読むので、絶対判定の対象のまま
  return { text, abs: [`CANARY${tag}`, `${tag}ZQ`], wrapSafe: false, keeps, shell: cred.startsWith('--api_key') };
};

/** 別の引数の異種の引用符（`--quote '"'`）の後ろの、コマンドライン引数・キー・スキームの引用連結の値（独立レビュー R3 の H1）。値の位置のカナリアを絶対判定する。 */
const heteroQuotePart: GrammarFactory = (rng, bank) => {
  const tag = bank.next();
  const v = canaryOf(tag);
  const other = pick(rng, [`--quote '"'`, `--quote "'"`, `-q '"'`, `--q="'"`]);
  let knownMiss: string[] | undefined;
  const cliCred = pick(rng, [`--password abc"${pick(rng, [',', ';', ' ', ' x '])}${v}"`, `--token=abc,"one ${v}"`]);
  const cred = pick(rng, [cliCred, `password=abc"${pick(rng, [',', ';'])} ${v}"`, `Bearer abc"${pick(rng, [',', ' '])}${v}"`]);
  // 区画の閉じと引用の開きが曖昧な形（独立レビュー R4）: 語の直後・`:` の直前の引用符、引用内の改行・行継続、引数全体を囲む引用符 + 別の種類の引用連結、`\\"` のリテラル
  const text = pick(rng, [
    () => `cmd ${other} ${cred} ${other}`,
    () => `cmd a":b" ${cred} --foo d":d"`,
    () => `cmd --arg "a${pick(rng, ['\\\n', '\\\r\n'])}b" ${cred}`,
    // 引用内の素の改行は、シェルでは引用が続くが、JSON では区画が閉じない（曖昧）。値が引用符を含むコマンドライン引数だけが対象（親の裁定。同じ行の行末まで統合する）
    () => `cmd --arg "a\nb" ${cliCred}`,
    () => `cmd "--password=abc"'one ${v}'`,
    () => `cmd "--password=abc""x y ${v}"`,
    () => { knownMiss = [`CANARY${tag}`, `${tag}ZQ`]; return `{"cmd":"--password abc\\" ${v}"}`; },
    () => `cmd --password abc\\"def"one ${v}"`,
    () => `run${pick(rng, ['.', '.', ':'])}-password=abc,"one ${v}"`,
    () => `"run\\${pick(rng, ['u', 'U'])}${pick(rng, ['0020', '0009', '000a', '000d'])}--password ${v}"`,
  ])();
  return { text, abs: [`CANARY${tag}`, `${tag}ZQ`], wrapSafe: false, shell: /--?(?:password|token)/.test(text), knownMiss };
};

/** JSON 文字列化を `depth` 回重ねる（外側の引用符は除く）。 */
function wrapJsonDepth(text: string, depth: number): string {
  let x = text;
  for (let k = 0; k < depth; k += 1) x = JSON.stringify(x).slice(1, -1);
  return x;
}

/**
 * 同じ物理行の引数の配列（`["--password", "V"]`。AO-029 の R5）と、JSON の文字列に包んだ深さ 0〜3（深さ 1 以上は `{"cmd":"…"}` の文字列の中）。
 * 値の位置のカナリアは、AO-029 の適用条件（物理改行なし・既存の伏せ字なし）を満たす入力で、必ず伏せられる（絶対判定 `absLeak`）。
 * 引用符は、二重・単一（シェルの引数の配列の表記）。値は、そのままの語・空白を含む語・語の後ろに文字が続く語。
 */
const argvLinePart: GrammarFactory = (rng, bank) => {
  const tag = bank.next();
  const v = canaryOf(tag);
  const name = pick(rng, ['--password', '--api_key', '--token', '-client-secret', '--secret', '--access-token']);
  const q = pick(rng, ['"', '"', "'"]);
  const value = pick(rng, [v, `one ${v} two`, `${v}x`, `x${v}`]);
  const arr = pick(rng, [
    () => `[${q}${name}${q}, ${q}${value}${q}]`,
    () => `[${q}${name}${q},${q}${value}${q},${q}--verbose${q}]`,
    () => `[${q}run${q}, ${q}${name}${q}, ${q}${value}${q}, ${q}KEEPARG${q}]`,
    () => `{"args": [${q}${name}${q}, ${q}${value}${q}]}`,
    () => `cmd [${q}${name}${q}, ${q}${value}${q}] tail`,
  ])();
  const depth = pick(rng, [0, 0, 1, 2, 3]);
  const text = depth === 0 ? arr : `{"cmd":"${wrapJsonDepth(arr, depth)}"}`;
  return { text, abs: [`CANARY${tag}`, `${tag}ZQ`], wrapSafe: false, shell: true, ownWrap: true };
};

/**
 * 同じ物理行のコマンドライン（空白形・`=` 形・引用・エスケープ空白）と、JSON の文字列に包んだ深さ 0〜3。
 * 値の位置のカナリアが、適用条件を満たす入力で必ず伏せられる（絶対判定）。
 */
const shellLinePart: GrammarFactory = (rng, bank) => {
  const tag = bank.next();
  const v = canaryOf(tag);
  const name = pick(rng, ['--password', '--api_key', '--token', '-client-secret']);
  const B = '\\';
  const shell = pick(rng, [
    () => `run ${name} ${v} KEEP`,
    () => `run ${name} "one ${v} two" KEEP`,
    () => `run ${name} 'one ${v} two' KEEP`,
    () => `run ${name} one${B} ${v}${B} two KEEP`,
    () => `run ${name}="one ${v}" KEEP`,
    () => `run ${name}=${v} KEEP`,
    () => `run ${name} one"two ${v}"three KEEP`,
    () => `run ${name} ${B}"one ${v}${B}" KEEP`,
  ])();
  const depth = pick(rng, [0, 1, 2, 3]);
  const text = depth === 0 ? shell : `{"cmd":"${wrapJsonDepth(shell, depth)}"}`;
  return { text, abs: [`CANARY${tag}`, `${tag}ZQ`], wrapSafe: false, shell: true, ownWrap: true };
};

/**
 * 敵対的な前置き（独立再レビュー R15 の M1。AO-004 §5 の K2）: フラグより前に、閉じる引用符の開きがある形（前置き 15 種）× フラグ名 × 後置き 11 種（値の中に引用符・エスケープ・区切りを含む）。
 * `=` 形と空白形を生成する。値の位置と、後ろの語のカナリアは、すべて絶対判定の対象（保守的に、すべて秘密値とみなす）。閉じが値の中の引用符に当たり、その後ろに残った断片は、
 * 残った断片は、同じ経路の B にも残るものだけが `baselineMiss`（失敗ではない）で、それ以外は失敗（R18 の裁定）。K2 の構造の判定（`isKnownCliMissK2`）は、報告用の分類にだけ使う。生成段階では、この系統を除外しない。
 */
const K2_PREFIXES: readonly string[] = ['"', ' "', "'", " '", '\\"', '\\\\\\"', '["', '[ "', "['", '{"k":"', '{"args":["', '("', 'x "', '"a" "', '[\\"'];
const k2AdversarialPart: GrammarFactory = (rng, bank) => {
  const tags = [bank.next(), bank.next(), bank.next(), bank.next()];
  const v = tags.map(canaryOf);
  const B = '\\';
  const prefix = pick(rng, K2_PREFIXES);
  const flag = pick(rng, ['--password', '--api_key', '--access.token', '-token', '--Password', '--secret']);
  const sep = pick(rng, ['=', '=', '=', ' ']);
  const suffixes: Array<() => string> = [
    () => `${v[0]}" ${v[1]} ${v[2]}"`,
    () => `${v[0]}' ${v[1]}'`,
    () => `${v[0]}" , ${v[1]}" tail`,
    () => `'${v[0]}'" ${v[1]} ''${v[2]}' '`,
    () => `${v[0]}${B} ," ${v[1]}'${v[2]}"]`,
    () => `${v[0]}" ${v[1]} ${v[2]}"=${v[3]} --verbose`,
    () => `${v[0]}" ${v[1]}"]`,
    () => `''${B}"b ${v[0]}"`,
    () => `'${v[0]}" ${v[1]}' ${v[2]}`,
    () => `${v[0]},${v[1]}${B} ," ${v[2]}:${v[3]}""]`,
    () => `${v[0]}" ${v[1]}"`,
  ];
  const text = `${prefix}${flag}${sep}${pick(rng, suffixes)()}`;
  const abs = tags.flatMap((tag) => (text.includes(canaryOf(tag)) ? [`CANARY${tag}`, `${tag}ZQ`] : []));
  return { text, abs, wrapSafe: false, shell: true, knownMissK2: abs.filter((fragment) => isKnownCliMissK2(text, fragment)) };
};

/**
 * JSON エスケープ空白の扱い（独立再レビュー R15 の裁定。AO-004 §5 の K17。#72〔AO-030〕に引き継ぐ）: (1) フラグと値の間が AO-027 の空白の JSON エスケープ、(2) 頭の直前が同じ JSON エスケープ、
 * (3) タブの JSON エスケープ + 引用符で囲んだ `=` 形のフラグ（JSON の包み 1〜3）、(4) 引数の配列の要素の間がタブの JSON エスケープ（JSON の包み 1〜3）。
 * 残った断片は、同じ経路の B にも残るものだけが `baselineMiss`（失敗ではない）で、それ以外は失敗（R18 の裁定）。K17 の構造の判定（`isKnownCliMissK17`）は、報告用の分類にだけ使う。
 */
const k17EscapePart: GrammarFactory = (rng, bank) => {
  const tag = bank.next();
  const v = canaryOf(tag);
  const B = '\\';
  const esc = pick(rng, [`${B}f`, `${B}u000b`, `${B}u00a0`, `${B}u3000`, `${B}u2003`, `${B}ufeff`]);
  const flag = pick(rng, ['--password', '--api_key', '--token']);
  const form = Math.floor(rng() * 4);
  const depth = 1 + Math.floor(rng() * 3);
  let text: string;
  if (form === 0) text = `run ${flag}${esc}${v} KEEP`;
  else if (form === 1) text = `x${esc}${flag} ${v} KEEP`;
  else if (form === 2) text = `{"cmd":"${wrapJsonDepth(`cmd\t"--password=abc ${v}" KEEP`, depth)}"}`;
  else text = `{"cmd":"${wrapJsonDepth(`["--password",\t"${v}"]`, depth)}"}`;
  const abs = [`CANARY${tag}`, `${tag}ZQ`];
  return { text, abs, wrapSafe: false, shell: true, knownMissK17: abs, ownWrap: true };
};

const GRAMMAR_FACTORIES: ReadonlyArray<{ name: string; make: GrammarFactory }> = [
  { name: 'embedded', make: embeddedPart },
  { name: 'heteroQuote', make: heteroQuotePart },
  { name: 'budgetPrefix', make: budgetPrefixPart },
  { name: 'nestedTrailing', make: nestedTrailingPart },
  { name: 'cliEquals', make: cliEqualsPart },
  { name: 'grammarValue', make: grammarValuePart },
  { name: 'nestedJson', make: nestedJsonPart },
  { name: 'jwtWhitespace', make: jwtWhitespacePart },
  { name: 'shortBearer', make: shortBearerPart },
  { name: 'innerWord', make: innerWordPart },
  { name: 'winHomeName', make: winHomeNameWordsPart },
  { name: 'argvLine', make: argvLinePart },
  { name: 'shellLine', make: shellLinePart },
  { name: 'k2Adversarial', make: k2AdversarialPart },
  { name: 'k17Escape', make: k17EscapePart },
];

const fillerPart: PartFactory = (rng) =>
  pick(rng, ['alice', 'build', 'the token', 'Error:', 'see', '/ho' + 'me/alice/x', '[REDACTED]', '"', "'", '\\', ':', '=', '\\n', '\\"', 'a b', 'x-token', '--flag', 'foo=bar', '{"a":', '}', '@', 'https://example.org/', '\n', '  ', '123e4567-e89b-12d3-a456-426614174000', '0123456789abcdef0123456789abcdef', 'C:\\Us' + 'ers\\alice\\x', '/Us' + 'ers/alice/x', '-----BEGIN ' + 'PRIVATE KEY-----\nabc\n-----END ' + 'PRIVATE KEY-----']);

const PART_FACTORIES: ReadonlyArray<{ weight: number; make: PartFactory | GrammarFactory; name?: string }> = [
  { weight: 4, make: keyValuePart },
  { weight: 3, make: schemePart },
  { weight: 3, make: cliPart },
  { weight: 3, make: headerPart },
  { weight: 2, make: emailPart },
  { weight: 2, make: urlPart },
  { weight: 3, make: tokenPart },
  { weight: 2, make: jwtPart },
  { weight: 2, make: homePart },
  { weight: 2, make: homeTokenPart },
  { weight: 2, make: emailChainPart },
  { weight: 2, make: emailTokenPart },
  { weight: 3, make: idPart },
  { weight: 3, make: emailIdPart },
  { weight: 2, make: idTokenPart },
  { weight: 2, make: jwtPemPart },
  { weight: 3, make: fillerPart },
  ...GRAMMAR_FACTORIES.map((f) => ({ weight: f.name === 'grammarValue' ? 6 : 2, make: f.make, name: f.name })),
];
const TOTAL_WEIGHT = PART_FACTORIES.reduce((sum, f) => sum + f.weight, 0);

const JOINERS: readonly string[] = ['', '', '', ' ', ' ', '\n', '\r\n', '\t', ', ', '; ', ' & ', '"', "'", '\\', '\n  ', ':', '=', '@'];

type Sample = { parts: string[]; joiners: string[]; wrap: number; tags: string[]; extraFragments: string[]; names: string[]; abs: string[]; shellAbs: string[]; keeps: string[]; k10: string[]; k2: string[]; k17: string[]; comparisonAbs: string[] };

function generate(rng: Rng): Sample {
  const bank = new CanaryBank();
  // 4 件に 1 件は、文法の部品を 1 つだけ（前後に無害な文脈を付けて）置く。部品が返す断片は、出力に残ってはならない（`absLeak`。比較元に依存しない絶対判定）
  if (rng() < 0.25) {
    const factory = GRAMMAR_FACTORIES[Math.floor(rng() * GRAMMAR_FACTORIES.length)]!;
    const piece = factory.make(rng, bank);
    // コマンドライン引数のシェル文法の部品は、標本全体も JSON 文字列に包む（深さ 1〜3。包みの深さは 0〜3 まで）。部品が自分で包みの深さを決める部品（`ownWrap`）は重ねない
    const wrap = piece.wrapSafe && rng() < 0.3 ? 1 + Math.floor(rng() * 2) : piece.shell === true && piece.ownWrap !== true && !/[\t\v\f\u0085\u00a0\u1680\u180e\u2000-\u200d\u2028\u2029\u202f\u205f\u2060\u3000\ufeff]/.test(piece.text) && rng() < 0.4 ? 1 + Math.floor(rng() * 3) : 0;
    const prefix = pick(rng, ['', '', 'cmd ', '\n', '  ']);
    const suffix = pick(rng, ['', '', ' tail', '\nnext line']);
    const parts = [`${prefix}${piece.text}${suffix}`];
    return { parts, joiners: [''], wrap, tags: bank.tags, extraFragments: bank.extraFragments, names: [factory.name], abs: piece.shell === true || valueOnLaterLine(piece) ? [] : piece.abs, shellAbs: piece.shell === true && !valueOnLaterLine(piece) ? piece.abs : [], keeps: piece.keeps ?? [], k10: piece.knownMiss ?? [], k2: piece.knownMissK2 ?? [], k17: piece.knownMissK17 ?? [], comparisonAbs: piece.abs };
  }
  // 5 件に 1 件は、文法の部品を 2〜4 個、行（改行）で区切って並べる。行をまたぐ引用符の対応づけは、同じ行の引用符の偶奇には影響しないので、各部品の `abs` は並べても成り立つ
  // （複合入力でも、秘密値と確定できる断片を絶対判定する。比較元と同じ漏れを、差分判定が見逃さない。独立レビュー R1 の M1）
  if (rng() < 0.2) {
    const pieces = Array.from({ length: 2 + Math.floor(rng() * 3) }, () => GRAMMAR_FACTORIES[Math.floor(rng() * GRAMMAR_FACTORIES.length)]!);
    const made = pieces.map((f) => f.make(rng, bank));
    const joiner = pick(rng, ['\n', '\n\n', ' \n']);
    return {
      parts: made.map((m) => m.text),
      joiners: made.map(() => joiner),
      wrap: 0,
      tags: bank.tags,
      extraFragments: bank.extraFragments,
      names: pieces.map((f) => f.name),
      abs: made.flatMap((m) => (m.shell === true || valueOnLaterLine(m) ? [] : m.abs)),
      shellAbs: made.flatMap((m) => (m.shell === true && !valueOnLaterLine(m) ? m.abs : [])),
      // 複合入力にも目印（`keeps`）を渡し、目印ごとの許容の判定（R10 の L2・R11 の L2）が実際に働くようにする。ほかの部品の値が後ろの目印を伏せる形は、比較元との比較（比較元が残し、この実装が消す）で判定する
      keeps: made.flatMap((m) => m.keeps ?? []),
      k10: made.flatMap((m) => m.knownMiss ?? []),
      k2: made.flatMap((m) => m.knownMissK2 ?? []),
      k17: made.flatMap((m) => m.knownMissK17 ?? []),
      comparisonAbs: made.flatMap((m) => m.abs),
    };
  }
  const count = 1 + Math.floor(rng() * 5);
  const parts: string[] = [];
  const joiners: string[] = [];
  const names: string[] = [];
  // 任意の連結では文脈が変わるため、部品の絶対判定用の断片は B との比較に使う。
  const grammar: GrammarPiece[] = [];
  for (let k = 0; k < count; k += 1) {
    let r = rng() * TOTAL_WEIGHT;
    let factory = PART_FACTORIES[0]!;
    for (const f of PART_FACTORIES) {
      r -= f.weight;
      if (r < 0) {
        factory = f;
        break;
      }
    }
    const piece = factory.make(rng, bank);
    if (typeof piece !== 'string') grammar.push(piece);
    const made = typeof piece === 'string' ? piece : piece.text;
    parts.push(made);
    names.push(factory.name ?? 'base');
    // Windows のホームパスは、ユーザー名が空白を含みうるため、同じ行の続きを名前の候補として読む。比較元は行末まで名前とみなして、同じ行の別の部品の値を偶然に消していた。
    // 値の文法の検査が目的なので、ホームパスのあとは改行で区切り、別の部品の値と同じ行に並べない（ホームパスの扱いは単体テストで固定する）
    joiners.push(/Users[\\/]/.test(made) ? '\n' : pick(rng, JOINERS));
  }
  // JSON 文字列化の段数（0〜2）。`\n` や引用符のエスケープの深さが変わる
  const wrap = rng() < 0.8 ? 0 : 1 + Math.floor(rng() * 2);
  return { parts, joiners, wrap, tags: bank.tags, extraFragments: bank.extraFragments, names, abs: [], shellAbs: [], keeps: [], k10: [], k2: [], k17: [], comparisonAbs: grammar.flatMap((piece) => piece.abs) };
}

function render(parts: readonly string[], joiners: readonly string[], wrap: number): string {
  let text = parts.map((p, k) => (k === 0 ? p : `${joiners[k - 1] ?? ''}${p}`)).join('');
  for (let k = 0; k < wrap; k += 1) text = JSON.stringify(text).slice(1, -1);
  return text;
}

/** 出力に残っていたら漏れとみなす断片。 */
function fragmentsOf(tags: readonly string[], extra: readonly string[]): string[] {
  return [...tags.flatMap((tag) => [`CANARY${tag}`, `${tag}ZQ`]), ...extra];
}

/** 完全な伏せ字。これを除いたあとに伏せ字の断片が残っていれば、後続の規則で分断されたとみなす。 */
const COMPLETE_MARKER = /\[REDACTED(?::(?:API_KEY|EMAIL|JWT|PRIVATE_KEY|UUID|HEX))?\]|<HOME>/g;
const MARKER_FRAGMENTS: readonly string[] = ['REDACTED', 'API_KEY', 'EMAIL]', 'JWT]', 'PRIVATE_KEY', 'UUID]', 'HEX]', 'HOME', '<HOME'];

function hasBrokenMarker(output: string): boolean {
  const rest = output.replace(COMPLETE_MARKER, '');
  return MARKER_FRAGMENTS.some((fragment) => rest.includes(fragment));
}

/** ホームパスの語を無害な語へ置き換える（`leakMainHome` の対照実験）。 */
function neutralizeHomeWords(input: string): string {
  return input.replace(/Users|home|\/root/g, (word) => `${word.slice(0, -2)}x${word.slice(-1)}`);
}

/**
 * 入力 1 件について、漏れ・冪等性・マーカー分断を独立に判定する（最初の 1 件で打ち切らない）。
 * 漏れは、断片ごとに（比較元の偶発・通常の漏れ）を分類し、入力の種別は最も重いもの（`leak` > `leakMainMarker` / `leakMainHome`）。
 * 返す `leakFragments` は、比較元では消えるのに作業ツリーの実装で残った断片の数。
 */
/** 秘密キーの名前のコマンドライン引数の空白形（`--key value`。base main が読む形）を含む入力か。 */
const LEGACY_CLI_HEAD = /(?<=^|\s)(--?[A-Za-z][A-Za-z0-9-]*)([ \t]+)(?!-)/gm;
const SENSITIVE_FLAG_NAME = /password|passwd|token|secret|api[_-]?key|credential|authorization|cookie|pwd/i;
/** 本体のフラグ認識（`legacy-redact.ts` の `CLI_FLAG_HEAD`）と同じ条件で、秘密キーの名前のフラグを含むか。 */
function hasCliSpaceFlag(input: string): boolean {
  for (const m of input.matchAll(LEGACY_CLI_HEAD)) if (SENSITIVE_FLAG_NAME.test(m[1] ?? '')) return true;
  return false;
}
/** `=` 形（`--key=value`。この実装では秘密キーの `=` 代入として読む）を含む入力か。 */
const CLI_EQUALS_FLAG = /--?[A-Za-z0-9_.-]*(?:password|passwd|token|secret|api[_-]?key|credential|authorization|cookie|pwd)=/i;
/** 秘密キーの名前のコマンドライン引数（空白形・`=` 形）を含む入力か。 */
const CLI_FLAG_IN_INPUT = /(?:^|[^A-Za-z0-9_-])--?[A-Za-z0-9_.-]*(?:password|passwd|token|secret|api[_-]?key|credential|authorization|cookie|pwd)[=\s\u0085\u00a0\u1680\u2000-\u200d\u2028\u2029\u202f\u205f\u2060\u3000\ufeff]/i;

/** この実装の、経路ごとの 1 回分の適用（`overRedactConflict` の判定に使う）。 */
let subjectPass: RedactFn | undefined;
/** AO-027 の規則だけの 1 回分（不変条件 `aoCrossesLine` の判定に使う）。 */
let aoPass: RedactFn | undefined;
/** AO-027 の範囲のうち、起点の行より後ろから始まるものの数（不変条件 `aoCrossesLine` の判定に使う）。 */
let aoOutsideOrigin: ((text: string) => number) | undefined;

type Route = 'redactText' | 'redactReturnedText';

// R16: K2 の補足も redactText で B を維持する。どちらの経路にも後退の許容はない。
const baselineAllowlist: Record<Route, ReadonlyArray<{ input: string; fragment: string }>> = {
  redactText: [],
  redactReturnedText: [],
};

function classify(input: string, sample: Pick<Sample, 'tags' | 'extraFragments' | 'abs' | 'shellAbs' | 'keeps' | 'k10' | 'k2' | 'k17' | 'comparisonAbs'>, reference: RedactFn, subject: RedactFn, comparison?: { baseline: string; output: string; route: Route }): { kinds: FailureKind[]; leakFragments: number; improvedFragments: number; baselineLeaked: string[] } {
  const refOut = reference(input);
  const subOut = comparison?.output ?? subject(input);
  const kinds: FailureKind[] = [];
  let leakFragments = 0;
  let improvedFragments = 0;
  let leak = false;
  let leakMainMarker = false;
  let leakMainHome = false;
  const mainBroken = hasBrokenMarker(refOut);
  let homeNeutral: string | undefined;
  for (const fragment of fragmentsOf(sample.tags, sample.extraFragments)) {
    if (refOut.includes(fragment) && !subOut.includes(fragment)) improvedFragments += 1;
    if (refOut.includes(fragment) || !subOut.includes(fragment)) continue;
    leakFragments += 1;
    if (mainBroken) {
      leakMainMarker = true;
      continue;
    }
    homeNeutral ??= reference(neutralizeHomeWords(input));
    if (homeNeutral.includes(fragment)) leakMainHome = true;
    else leak = true;
  }
  if (leak) kinds.push('leak');
  if (leakMainMarker) kinds.push('leakMainMarker');
  if (leakMainHome) kinds.push('leakMainHome');
  // 比較元の冪等性に依存せず、この実装の出力が固定点であること（独立レビュー R1 の M1）
  if (subject(subOut) !== subOut) kinds.push(reference(refOut) === refOut ? 'idem' : 'idemSub');
  if (hasBrokenMarker(subOut)) kinds.push('marker');
  // コマンドライン引数のシェル文法の部品（`shellAbs`）は、AO-029 の適用条件（入力全体が物理改行なし・既存の完全な伏せ字なし。R9）を満たす入力でだけ、絶対判定する
  const absJudged = cliValueGrammarApplies(input) ? [...sample.abs, ...sample.shellAbs] : sample.abs;
  const absLeaked = absJudged.filter((fragment) => subOut.includes(fragment));
  // 絶対判定の免除（独立再レビュー R18 の裁定。Issue #64 のコメント「受入条件の変更」）: 断片が残っていても、**同じ経路の B（AO-029 なしの現行）の出力にも同じ断片が残る**ときだけ、
  // 失敗から外す（`baselineMiss`。後退ではない）。B が伏せた断片が残る入力は、`baselineLeak` で失敗にする。B の出力がない呼出し（自己検査の模擬関数）は、免除しない。
  // K2・K10・K17 の構造の判定（`scripts/lib/known-cli-miss.ts`）は、報告用の分類にだけ使い、合否には使わない（本体の文法の二重の実装になり、正確にできないため）
  // 免除は、断片の**出現ごと**に判定する（`includes` ではなく、出力を入力に位置合わせして、B も同じ出現を残すかを見る。位置が決まらないときは、出現の個数。独立再レビュー R19 の M1）
  const keptSubject = comparison === undefined ? null : alignStatus(input, subOut);
  const keptBaseline = comparison === undefined ? null : alignStatus(input, comparison.baseline);
  const unexcused = absLeaked.filter((fragment) => comparison === undefined || (comparison.baseline !== subOut && leaksMoreThanBaseline(remainingOf(input, subOut, keptSubject, fragment), remainingOf(input, comparison.baseline, keptBaseline, fragment))));
  if (unexcused.length > 0) kinds.push('absLeak');
  else if (absLeaked.length > 0) {
    baselineMisses += 1;
    const f = absLeaked[0]!;
    if (isKnownCliMiss(input, f)) baselineMissKinds.K10 += 1;
    else if (isKnownCliMissK2(input, f)) baselineMissKinds.K2 += 1;
    else if (isKnownCliMissK17(input, f)) baselineMissKinds.K17 += 1;
    else baselineMissKinds.other += 1;
  }
  // 伏せすぎ: 秘密値ではない目印（コード・JSON の文字列のあとの次の引数・兄弟のキー・次の行）が、比較元では残るのに、この実装で消えた入力
  const lostKeeps = sample.keeps.filter((fragment) => refOut.includes(fragment) && !subOut.includes(fragment) && !followsSecretOnSameLine(input, fragment, [...sample.abs, ...sample.shellAbs]) && !(cliValueGrammarApplies(input) && followsCliFlagOnSameLine(input, fragment)));
  if (lostKeeps.length > 0) {
    // 両立しない系統（親の裁定。dispatch.md の R6・R7・R8・R10 節）: base main 自身が `K=[REDACTED]` + 改行 + 継続行を、行の形によらず伏せる。
    // 許容の定義は、形ではなく機械的な条件を**目印ごとに**判定する（R10 の L2）: **消えた次の行は、この実装の 1 回目の出力に残っていて、その 1 回目の出力に比較元（base main。返却境界では base の返却境界の処理）をかけると消える**。
    // 条件を満たす目印は、行の形で `overRedactConflict`（語だけの行。行末まで一致）と `overRedactAssign`（それ以外。代入の行など）に分けて数える（どちらも失敗にしない）。
    // 条件を満たさない目印が 1 つでもあれば、失敗（`overRedact`）。AO-027 の範囲は行末を越えない（R10）ので、初回から次の行を取り込む消失は起きない。
    const firstPass = subjectPass?.(input) ?? '';
    const found = classifyLostKeeps(lostKeeps, firstPass, refOut, reference);
    for (const kind of found) kinds.push(kind);
  }
  // 不変条件（R10・R11）: AO-027 の範囲は、起点の行の外を覆わない。AO-027 の規則だけの 1 回分の出力で、改行の数が変わらない（PEM は先頭で別に置換するので除く）
  if (aoPass !== undefined && !input.includes('-----BEGIN')) {
    const breaks = (text: string): number => (text.match(/[\r\n]/g) ?? []).length;
    // (1) 改行の数が変わらない、(2) AO-027 の範囲が、起点（キーの区切り・スキームの語）の行の外から始まらない（R11 の M1。値の開始位置が改行を越える形）
    if (breaks(aoPass(input)) !== breaks(input) || (aoOutsideOrigin?.(input) ?? 0) > 0) kinds.push('aoCrossesLine');
  }
  const baselineLeaked = comparison === undefined || comparison.baseline === subOut ? [] : [...new Set([
    ...fragmentsOf(sample.tags, sample.extraFragments), ...sample.abs, ...sample.shellAbs, ...sample.comparisonAbs,
  ])].filter((fragment) => input.includes(fragment) && leaksMoreThanBaseline(remainingOf(input, subOut, keptSubject, fragment), remainingOf(input, comparison.baseline, keptBaseline, fragment)) &&
    !baselineAllowlist[comparison.route].some((entry) => entry.input === input && entry.fragment === fragment));
  if (baselineLeaked.length > 0) kinds.push('baselineLeak');
  return { kinds, leakFragments, improvedFragments, baselineLeaked };
}

/** 失敗を保つ範囲で入力を縮める（部品の削除 → 文字の削除）。 */
function shrink(sample: Sample, kind: FailureKind, reference: RedactFn, subject: RedactFn): string {
  // 絶対判定・伏せすぎの判定は、部品を削ると目印の断片だけが残る自明な入力へ縮むため、縮めずに元の入力を示す
  if (kind === 'baselineLeak' || kind === 'absLeak' || kind === 'overRedact') return render(sample.parts, sample.joiners, sample.wrap);
  // 長い入力は、文字ごとの縮小が 2 乗時間になるので、部品の削除だけにとどめる
  const charShrink = render(sample.parts, sample.joiners, sample.wrap).length <= 600;
  let parts = [...sample.parts];
  let joiners = [...sample.joiners];
  const fails = (text: string): boolean => classify(text, sample, reference, subject).kinds.includes(kind);
  const wrap = sample.wrap;
  for (let changed = true; changed; ) {
    changed = false;
    for (let k = 0; k < parts.length && parts.length > 1; k += 1) {
      const nextParts = parts.filter((_, idx) => idx !== k);
      const nextJoiners = joiners.filter((_, idx) => idx !== k);
      if (fails(render(nextParts, nextJoiners, wrap))) {
        parts = nextParts;
        joiners = nextJoiners;
        changed = true;
        k -= 1;
      }
    }
  }
  let text = render(parts, joiners, wrap);
  for (let changed = charShrink; changed; ) {
    changed = false;
    for (let k = 0; k < text.length; k += 1) {
      const next = text.slice(0, k) + text.slice(k + 1);
      if (fails(next)) {
        text = next;
        changed = true;
        k -= 1;
      }
    }
  }
  return text;
}

/** 絶対判定で残った断片のまわり（入力側）。長い入力で、どの値が残ったかを示す。 */
function contextOf(input: string, fragment: string | undefined): string {
  const at = fragment === undefined ? -1 : input.indexOf(fragment);
  return at === -1 ? input.slice(0, 160) : input.slice(Math.max(0, at - 90), at + 40);
}

/** 比較元の `redact.ts` を一時ディレクトリへ置き、作業ツリーの設定モジュールを絶対 URL で参照するよう書き換えて読み込む。 */
async function loadReference(ref: string, repoRoot: string): Promise<{ redactText: RedactFn; cleanup: () => void }> {
  const dir = mkdtempSync(join(tmpdir(), 'mochiya-fuzz-ref-'));
  mkdirSync(dir, { recursive: true });
  const source = execFileSync('git', ['show', `${ref}:src/core/redaction/redact.ts`], { cwd: repoRoot, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  const configDir = pathToFileURL(join(repoRoot, 'src/core/config/')).href;
  const file = join(dir, 'redact.ts');
  writeFileSync(file, source.replaceAll("'../config/", `'${configDir}`));
  const mod = (await import(pathToFileURL(file).href)) as { redactText: RedactFn };
  return { redactText: mod.redactText, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

/**
 * 比較元の返却境界（`redactReturnedText`）を読み込む。`<ref>` の `redact.ts` と、dag-runner の該当部分（`UNBOUNDED_FORMS` から `redactReturnedText` の終わりまで）を
 * 一時ディレクトリへ置く。該当部分が見つからなければ例外にする（切り出し範囲の取り違えで、比較が空振りしないように）。
 */
async function loadReferenceBoundary(ref: string, repoRoot: string): Promise<{ redactText: RedactFn; cleanup: () => void }> {
  const dir = mkdtempSync(join(tmpdir(), 'mochiya-fuzz-ref-boundary-'));
  const redactSource = execFileSync('git', ['show', `${ref}:src/core/redaction/redact.ts`], { cwd: repoRoot, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  const configDir = pathToFileURL(join(repoRoot, 'src/core/config/')).href;
  writeFileSync(join(dir, 'redact.ts'), redactSource.replaceAll("'../config/", `'${configDir}`));
  const dagSource = execFileSync('git', ['show', `${ref}:src/core/orchestrator/dag-runner.ts`], { cwd: repoRoot, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  const from = dagSource.indexOf('const UNBOUNDED_FORMS');
  const to = dagSource.indexOf('/**\n * Handoff の自由文をすべて伏せ字化した複製');
  if (from === -1 || to === -1 || to < from) throw new Error('dag-runner の返却境界の部分が見つからない');
  const slice = dagSource.slice(from, to).replace(/(?<!export )function redactReturnedText\(/, 'export function redactReturnedText(');
  if (!slice.includes('export function redactReturnedText(')) throw new Error('redactReturnedText が見つからない');
  writeFileSync(join(dir, 'returned.ts'), `import { isSensitiveKey, redactText, redactTextWithExtraRanges } from './redact.ts';\n${slice}`);
  const mod = (await import(pathToFileURL(join(dir, 'returned.ts')).href)) as { redactReturnedText: RedactFn };
  return {
    redactText: mod.redactReturnedText,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

/** `--same-as` の無作為な入力で並べる断片（記号・秘密キー名・スキームの語・改行・引用符・バックスラッシュ・値の語・既知トークンの接頭辞）。 */
const NOISE_PIECES: readonly string[] = [
  'token', 'Token', 'password', 'api_key', 'secret', 'Authorization', 'Cookie', 'Set-Cookie', 'Bearer', 'Basic', 'x-token', 'client_secret', 'pwd', 'passwd', 'id_token',
  '=', ':', ': ', '= ', ' = ', '\\', '\\n', '\\"', '"', "'", '`', '\n', '\r\n', '\r', '\n  ', ' ', '  ', '\t', ',', ';', '&', '--', '-', '_', '.', '/', '@', '://', '[', ']', '{', '}',
  'a', 'b', 'abc123', '000123', 'value', 'tail', 'x', 'null', 'true', '[REDACTED]', '[REDACTED:API_KEY]', '<HOME>', 'src/core/file000001.ts', '/hom' + 'e/alice', 'C:\\Us' + 'ers\\bob',
  'ghp_' + 'a'.repeat(36), 'sk-' + 'b'.repeat(40), 'AKIA' + 'C'.repeat(16), 'eyJhbGciOiJub25lIn0.eyJhIjoxfQ.sig', 'eyAiYWxnIjoibm9uZSJ9.e30.', 'alice' + '@' + 'example.com', 'https://u:p@host/x',
  '0123456789abcdef0123456789abcdef', '12345678-1234-1234-1234-123456789abc', '-----BEG' + 'IN PRIVATE KEY-----', '-----E' + 'ND PRIVATE KEY-----', '\\u0009', '\\u000a', '\u00a0', '\u2028',
];

/** 記号・キー名・スキームの語・改行・引用符を無作為に並べた入力（構造を持たせない。部品の境界の取りこぼしを見る）。 */
function noiseInput(rng: Rng): string {
  const length = 1 + Math.floor(rng() * 14);
  let out = '';
  for (let k = 0; k < length; k += 1) out += pick(rng, NOISE_PIECES);
  return out;
}

/**
 * `--same-as <ref>`: 作業ツリーの `redactText` / `redactReturnedText` が、`<ref>` の実装と**同じ出力**を返すことを、`count` 件の入力で確かめる（両経路）。
 * `<ref>` の `src/` は一時ディレクトリへ展開し、依存パッケージ（`node_modules`）はリポジトリのものを指す。
 */
async function runSameAs(ref: string, repoRoot: string, count: number, seed: number): Promise<void> {
  if (ref === '') {
    console.error('--same-as には比較元の ref を指定する');
    process.exit(2);
  }
  const dir = mkdtempSync(join(tmpdir(), 'mochiya-fuzz-same-'));
  try {
    const archive = execFileSync('git', ['archive', ref, 'src'], { cwd: repoRoot, maxBuffer: 64 * 1024 * 1024 });
    execFileSync('tar', ['-x', '-C', dir], { input: archive });
    symlinkSync(join(repoRoot, 'node_modules'), join(dir, 'node_modules'));
    const refRedact = (await import(pathToFileURL(join(dir, 'src/core/redaction/redact.ts')).href)) as { redactText: RedactFn };
    const refDag = (await import(pathToFileURL(join(dir, 'src/core/orchestrator/dag-runner.ts')).href)) as { redactReturnedText: RedactFn };
    const subjectRedact = (await import(pathToFileURL(join(repoRoot, 'src/core/redaction/redact.ts')).href)) as { redactText: RedactFn };
    const subjectDag = (await import(pathToFileURL(join(repoRoot, 'src/core/orchestrator/dag-runner.ts')).href)) as { redactReturnedText: RedactFn };
    const rng = makeRng(seed);
    let differ = 0;
    let checked = 0;
    const shown: string[] = [];
    const check = (input: string): void => {
      for (const [label, expected, actual] of [['redactText', refRedact.redactText, subjectRedact.redactText], ['redactReturnedText', refDag.redactReturnedText, subjectDag.redactReturnedText]] as const) {
        checked += 1;
        const want = expected(input);
        const got = actual(input);
        if (want !== got) {
          differ += 1;
          if (shown.length < 20) shown.push(`${label}\t${JSON.stringify(input)}\tref=${JSON.stringify(want)}\tnow=${JSON.stringify(got)}`);
        }
      }
    };
    const started = Date.now();
    for (let n = 0; n < count; n += 1) {
      if (n % 2 === 0) {
        const sample = generate(rng);
        check(render(sample.parts, sample.joiners, sample.wrap));
      } else {
        check(noiseInput(rng));
      }
    }
    console.log(JSON.stringify({ sameAs: ref, seed, count, routes: 2, checked, differ, ms: Date.now() - started }));
    for (const line of shown) console.log(line);
    // 比較が 0 件なら、検証したことにならない（0 件で成功にしない）
    process.exitCode = checked > 0 && differ === 0 ? 0 : 1;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function selfCheck(): Promise<void> {
  // アサーションの数は、実際に実行した数を数える（独立再レビュー R18 の L2。固定の文字列で表示しない）
  let asserted = 0;
  const check = (condition: boolean, message: string): void => {
    asserted += 1;
    assert.ok(condition, message);
  };
  const identity: RedactFn = (input) => input;
  const redacted: RedactFn = () => '[REDACTED]';
  const sample = { tags: ['a'], extraFragments: [], abs: ['CANARYa', 'aZQ'], shellAbs: [], keeps: [], k10: [], k2: ['CANARYa', 'aZQ'], k17: [], comparisonAbs: [] };
  // 入力をそのまま返す関数で、K2 の構造に当たらない入力（独立再レビュー R17: seed 16 の 388 番・リテラルの `\\t` の後ろのフラグ）を判定すると、漏れを検出する
  const B = '\\';
  for (const input of [`"--password 'CANARYaZQ'" CANARYbZQ ''CANARYcZQ' '`, '"--password=abc" --token CANARYaZQ', `cmd '--access.token='CANARYaZQ" CANARYbZQ' CANARYcZQ tail`, `"--password=abc" --token${B}tCANARYaZQ"`]) {
    check(classify(input, sample, redacted, identity).kinds.includes('leak'), `leak: ${input}`);
    check(classify(input, sample, identity, identity).kinds.includes('absLeak'), `absLeak（免除なし）: ${input}`);
    for (const route of ['redactText', 'redactReturnedText'] as const) {
      check(classify(input, sample, identity, identity, { route, output: input, baseline: redacted(input) }).kinds.includes('baselineLeak'), `baselineLeak: ${input}`);
      // B にも同じ断片が残る（B が入力をそのまま返す）なら、`absLeak` ではなく `baselineMiss`（免除）。B が伏せたなら、`absLeak` と `baselineLeak` の両方
      const exempt = classify(input, sample, identity, identity, { route, output: input, baseline: input }).kinds;
      check(!exempt.includes('absLeak') && !exempt.includes('baselineLeak'), `baselineMiss（免除）: ${input}`);
    }
  }
  // 断片の出現ごとの比較（独立再レビュー R19 の M1）: 同じ断片が入力に複数回出るとき、`includes` では見逃す後退を、出現ごとに検出する
  const occurrenceSample = { ...sample, tags: ['a'], abs: [], k2: [] };
  // (1) B より多く残す: 入力 `CANARYaZQ '--password='a" b' Bearer abc"one CANARYaZQ"`。後半の `CANARYaZQ` は B が伏せるが、15b6f81 の出力は残す
  const dup = `CANARYaZQ '--password='a" b' Bearer abc"one CANARYaZQ"`;
  const dupBaseline = `CANARYaZQ '--password='[REDACTED]' Bearer [REDACTED]`;
  const dupAt15b6f81 = `CANARYaZQ '--password=[REDACTED] CANARYaZQ"`;
  for (const route of ['redactText', 'redactReturnedText'] as const) {
    check(classify(dup, occurrenceSample, identity, identity, { route, output: dupAt15b6f81, baseline: dupBaseline }).kinds.includes('baselineLeak'), `B より多く残す（15b6f81 相当）: ${route}`);
    check(!classify(dup, occurrenceSample, identity, identity, { route, output: dupBaseline, baseline: dupBaseline }).kinds.includes('baselineLeak'), `B と同じ出力は後退ではない: ${route}`);
    // (2) 残る個数は同じで、残る位置だけが入れ替わる: B は後半を伏せ、AO-029 ありは前半を伏せて後半を残す
    const swapped = `CANARYaZQ and CANARYaZQ`;
    check(classify(swapped, occurrenceSample, identity, identity, { route, output: `[REDACTED] and CANARYaZQ`, baseline: `CANARYaZQ and [REDACTED]` }).kinds.includes('baselineLeak'), `残る位置が入れ替わる: ${route}`);
    // (3) seed 1 の 915 番: 断片 `Qc` が `CANARYaZQcmd` の中にも、末尾の `Token　Qc` にも出る。B は末尾を伏せるが、末尾だけを残す出力は、`includes` では見逃す
    const input915 = `"token CANARYaZQcmd -v 'password=CANARYbZQ' 'KEEPba'${B}Token　Qc`;
    const baseline915 = `"token CANARYaZQcmd -v 'password=[REDACTED]'${B}Token　[REDACTED]`;
    const tailKept = `"token CANARYaZQcmd -v 'password=[REDACTED]'${B}Token　Qc`;
    const sample915 = { ...sample, tags: [], abs: [], k2: [], extraFragments: ['Qc'] };
    check(classify(input915, sample915, identity, identity, { route, output: tailKept, baseline: baseline915 }).kinds.includes('baselineLeak'), `915 番の末尾だけを残す: ${route}`);
    check(!classify(input915, sample915, identity, identity, { route, output: baseline915, baseline: baseline915 }).kinds.includes('baselineLeak'), `915 番: B と同じ出力は後退ではない: ${route}`);
    // (4) R20 の例: 位置合わせが曖昧でも、保守的に失敗する（`baselineLeak` かつ `absLeak`）。無関係な曖昧さ（`x`）で、確定する位置（末尾の `Qc`）を失わない
    const qcSample = { ...sample, tags: [], abs: ['Qc'], k2: [], extraFragments: ['Qc'] };
    for (const [qcInput, qcOutput, qcBaseline] of [['Qc Qc Qc Qc', '[REDACTED] Qc [REDACTED]', 'Qc [REDACTED]'], ['Qc x x x x Qc', '[REDACTED] x [REDACTED] Qc', 'Qc [REDACTED]']] as const) {
      const kinds = classify(qcInput, qcSample, identity, identity, { route, output: qcOutput, baseline: qcBaseline }).kinds;
      check(kinds.includes('baselineLeak') && kinds.includes('absLeak'), `位置合わせが曖昧な後退（${qcInput}）: ${route}`);
      check(!classify(qcInput, qcSample, identity, identity, { route, output: qcBaseline, baseline: qcBaseline }).kinds.some((k) => k === 'baselineLeak' || k === 'absLeak'), `B と同じ出力は後退ではない（${qcInput}）: ${route}`);
    }
  }
  // B の比較は、混在入力の部品が返す個別の断片も比較する。
  const mixed = { ...sample, tags: [], abs: [], comparisonAbs: ['SYNTHETIC'] };
  assert.deepEqual(classify('prefix SYNTHETIC suffix', mixed, identity, identity, {
    route: 'redactReturnedText', output: 'prefix SYNTHETIC suffix', baseline: 'prefix [REDACTED] suffix',
  }).baselineLeaked, ['SYNTHETIC']);
  asserted += 1;
  // 改善の維持（独立再レビュー R18）: 固定した入力の集合で、AO-029 ありの実装は改善を保ち、B を返す関数と入力をそのまま返す関数は必ず失敗する
  const redactMod = (await import(pathToFileURL(join(resolve(import.meta.dirname, '..'), 'src/core/redaction/redact.ts')).href)) as { redactText: RedactFn; withoutCliValueGrammar: <T>(run: () => T) => T };
  const dagMod = (await import(pathToFileURL(join(resolve(import.meta.dirname, '..'), 'src/core/orchestrator/dag-runner.ts')).href)) as { redactReturnedText: RedactFn };
  const pairs = improvementPairs();
  check(pairs > 0, '改善を固定した入力の集合が空');
  check(improvementFailures(redactMod.redactText, dagMod.redactReturnedText).length === 0, '実装が、固定した改善を保たない');
  const baselineUnit: RedactFn = (input) => redactMod.withoutCliValueGrammar(() => redactMod.redactText(input));
  const baselineBoundary: RedactFn = (input) => redactMod.withoutCliValueGrammar(() => dagMod.redactReturnedText(input));
  check(improvementFailures(baselineUnit, baselineBoundary).length === pairs, 'B を返す関数が、固定した改善のすべてで失敗しない（改善が消えることを検出できない）');
  check(improvementFailures(identity, identity).length === pairs, '入力をそのまま返す関数が、固定した改善のすべてで失敗しない');
  // R19 の M2: R18 で抜けていた 4 行（期待表の 4・13・23・24 行）だけを B に戻した模擬関数も、検査が失敗する（改善の行の数え方を誤っても検知する）
  const reverted = revertAddedRows({ unit: redactMod.redactText, boundary: dagMod.redactReturnedText }, { unit: baselineUnit, boundary: baselineBoundary });
  check(improvementFailures(reverted.unit, reverted.boundary).length === addedRowPairs() && addedRowPairs() === 8, '追加した 4 行だけを B に戻した模擬関数が、その 4 行で失敗しない');
  console.log(`self-check PASS (${asserted} assertions, 改善 ${pairs} 組)`);
}

async function main(): Promise<void> {
  // モードの分岐の前に、全モードの値付きオプションの欠落・重複を拒否する（`--same-as` では使わない `--show` / `--ref` / `--kind` も）
  requireWellFormedOptions(['--same-as', '--count', '--seed', '--ref', '--show', '--kind', '--print-improved', '--print-sample']);
  if (process.argv.includes('--self-check')) {
    await selfCheck();
    return;
  }
  if (process.argv.includes('--same-as')) {
    await runSameAs(stringArg('--same-as', ''), resolve(import.meta.dirname, '..'), positiveIntArg('--count', 1_000_000), positiveIntArg('--seed', 1));
    return;
  }
  const boundary = process.argv.includes('--boundary');
  const count = positiveIntArg('--count', 200_000);
  const seed = positiveIntArg('--seed', 1);
  const ref = stringArg('--ref', '0478823');
  const maxShown = nonNegativeIntArg('--show', 40);
  // 指定した種類の失敗だけを最小化して示す（`--kind leak`。件数は全種類を数える）
  const printSample = hasFlag('--print-sample') ? nonNegativeIntArg('--print-sample', 0) : -1;
  const printImproved = hasFlag('--print-improved') ? positiveIntArg('--print-improved', 0) : 0;
  let printedImproved = 0;
  const onlyKind = hasFlag('--kind') ? (stringArg('--kind', '') as FailureKind) : undefined;
  const repoRoot = resolve(import.meta.dirname, '..');
  const loaded = boundary ? await loadReferenceBoundary(ref, repoRoot) : await loadReference(ref, repoRoot);
  const { redactText: reference, cleanup } = loaded;
  // `overRedactConflict` の基準は、各経路自身の 1 回目の出力（返却境界は境界の 1 回目。R7 の M3）
  subjectPass = boundary
    ? ((await import(pathToFileURL(join(repoRoot, 'src/core/orchestrator/dag-runner.ts')).href)) as { redactReturnedTextPass: RedactFn }).redactReturnedTextPass
    : ((await import(pathToFileURL(join(repoRoot, 'src/core/redaction/redact.ts')).href)) as { redactTextPass: RedactFn }).redactTextPass;
  const subject: RedactFn = boundary
    ? ((await import(pathToFileURL(join(repoRoot, 'src/core/orchestrator/dag-runner.ts')).href)) as { redactReturnedText: RedactFn }).redactReturnedText
    : ((await import(pathToFileURL(join(repoRoot, 'src/core/redaction/redact.ts')).href)) as { redactText: RedactFn }).redactText;
  aoPass = ((await import(pathToFileURL(join(repoRoot, 'src/core/redaction/redact.ts')).href)) as { redactAoPass: RedactFn }).redactAoPass;
  aoOutsideOrigin = ((await import(pathToFileURL(join(repoRoot, 'src/core/redaction/redact.ts')).href)) as { countAoRangesOutsideOriginLine: (text: string) => number }).countAoRangesOutsideOriginLine;
  const withoutCliValueGrammar = ((await import(pathToFileURL(join(repoRoot, 'src/core/redaction/redact.ts')).href)) as { withoutCliValueGrammar: <T>(run: () => T) => T }).withoutCliValueGrammar;
  const rng = makeRng(seed);
  const counts: Record<FailureKind, number> = { baselineLeak: 0, leak: 0, leakMainMarker: 0, leakMainHome: 0, idem: 0, idemSub: 0, marker: 0, absLeak: 0, overRedact: 0, overRedactConflict: 0, overRedactAssign: 0, overRedactLineJoined: 0, aoCrossesLine: 0 };
  /** 伏せすぎの分類（`overRedact`・`overRedactConflict`・`overRedactAssign`・`overRedactLineJoined`）のうち、出力が AO-029 なしの出力 `B` と一致するもの（AO-026・AO-027 由来の既知の系統。R12 で承認済みの許容する形）。AO-029 が原因ではないので、別に数える。 */
  const baselineOver = { overRedact: 0, overRedactConflict: 0, overRedactAssign: 0, overRedactLineJoined: 0 };
  let improved = 0;
  // コマンドライン引数（秘密キーの名前のフラグ）を含む入力のうち、この実装と比較元の出力が異なる件数（改善でも退行でもなく「差」。AO-029 まで、コマンドライン引数の読みは比較元と同じ）
  let cliDiff = 0;
  let cliEqDiff = 0;
  const cliDiffExamples: string[] = [];
  const cliEqExamples: string[] = [];
  const improvedByPart = new Map<string, number>();
  let absChecked = 0;
  let idemSinglePass = 0;
  let leakFragments = 0;
  let maxPasses = 0;
  const shown = new Map<string, FailureKind>();
  const leakedAbs = new Map<string, string[]>();
  const started = Date.now();
  try {
    for (let n = 0; n < count; n += 1) {
      const sample = generate(rng);
      const input = render(sample.parts, sample.joiners, sample.wrap);
      const output = subject(input);
      const baseline = withoutCliValueGrammar(() => subject(input));
      const route = boundary ? 'redactReturnedText' : 'redactText';
      const { kinds, leakFragments: leaked, improvedFragments, baselineLeaked } = classify(input, sample, reference, subject, { output, baseline, route });
      leakFragments += leaked;
      if (baselineLeaked.length > 0 && process.argv.includes('--raw')) {
        console.log(`raw\tbaselineLeak\t${n}\t${JSON.stringify(input)}\t${JSON.stringify(baselineLeaked)}`);
      }
      // 部品を 1 つだけ置いた入力（複合入力では、ほかの部品の改良で出力が変わる）のうち、コマンドライン引数を含むもの
      if (sample.names.length === 1 && sample.parts.length === 1 && reference(input) !== output) {
        if (hasCliSpaceFlag(input)) {
          cliDiff += 1;
          if (cliDiffExamples.length < 5) cliDiffExamples.push(input);
        } else if (CLI_EQUALS_FLAG.test(input)) {
          cliEqDiff += 1;
          if (cliEqExamples.length < 5) cliEqExamples.push(input);
        }
      }
      if (sample.abs.length > 0 || (sample.shellAbs.length > 0 && cliValueGrammarApplies(input))) absChecked += 1;
      // `--print-sample <n>`: n 番目（0 始まり）の入力と、同じ経路の B・AO-029 ありの出力を表示する（報告された番号の再現用）
      if (printSample >= 0 && n === printSample) console.log(`sample\t${n}\t${JSON.stringify(input)}\tB=${JSON.stringify(baseline)}\tout=${JSON.stringify(output)}\tfragments=${JSON.stringify(fragmentsOf(sample.tags, sample.extraFragments))}`);
      // `--print-improved <n>`: AO-029 が、同じ経路の B が残す断片を伏せる入力（改善例）を、部品が 1 つの入力から n 件まで表示する（改善を固定する入力の集合の候補。`scripts/lib/cli-improvements.ts`）
      if (printImproved > 0 && printedImproved < printImproved && sample.parts.length === 1) {
        const fixed = fragmentsOf(sample.tags, sample.extraFragments).filter((fragment) => input.includes(fragment) && baseline.includes(fragment) && !output.includes(fragment));
        if (fixed.length > 0) { printedImproved += 1; console.log(`improved\t${n}\t${JSON.stringify(input)}\t${JSON.stringify(fixed)}`); }
      }
      if (improvedFragments > 0) {
        improved += 1;
        for (const name of new Set(sample.names)) improvedByPart.set(name, (improvedByPart.get(name) ?? 0) + 1);
      }
      let passes = 0;
      if (!boundary && subjectPass !== undefined) {
        const redactTextPass = subjectPass;
        for (let current = input, next = redactTextPass(current); ; current = next, next = redactTextPass(current)) {
          if (next === current) break;
          passes += 1;
          if (passes === 1 && redactTextPass(next) !== next && reference(reference(input)) === reference(input)) idemSinglePass += 1;
        }
      }
      maxPasses = Math.max(maxPasses, passes);
      for (const kind of kinds) {
        if (kind === 'overRedact' || kind === 'overRedactConflict' || kind === 'overRedactAssign' || kind === 'overRedactLineJoined') {
          if (output === baseline) { baselineOver[kind] += 1; continue; }
        }
        counts[kind] += 1;
        if (kind !== 'baselineLeak' && process.argv.includes('--raw')) console.log(`raw\t${kind}\t${JSON.stringify(input)}`);
        if (shown.size < maxShown && (onlyKind === undefined || kind === onlyKind)) {
          const minimized = shrink(sample, kind, reference, subject);
          shown.set(minimized, kind);
          if (kind === 'absLeak') leakedAbs.set(minimized, [...sample.abs, ...sample.shellAbs].filter((fragment) => subject(minimized).includes(fragment)));
        }
      }
    }
  } finally {
    cleanup();
  }
  console.log(JSON.stringify({ ref, boundary, seed, count, baselineLeak: counts.baselineLeak, leak: counts.leak, cliDiff, cliEqDiff, leakMainMarker: counts.leakMainMarker, leakMainHome: counts.leakMainHome, idem: counts.idem, idemSub: counts.idemSub, marker: counts.marker, absLeak: counts.absLeak, overRedactConflict: counts.overRedactConflict, overRedactAssign: counts.overRedactAssign, overRedactLineJoined: counts.overRedactLineJoined, baselineOver, aoCrossesLine: counts.aoCrossesLine, overRedact: counts.overRedact, absChecked, improved, baselineMiss: baselineMisses, baselineMissKinds, improvedByPart: Object.fromEntries(improvedByPart), leakFragments, idemSinglePass, maxPasses, ms: Date.now() - started }));
  for (const [input, kind] of shown) console.log(`${kind}\t${JSON.stringify(input)}\tmain=${JSON.stringify(reference(input))}\tpr=${JSON.stringify(subject(input))}${kind === 'absLeak' ? `\tleaked=${JSON.stringify(leakedAbs.get(input))}\tcontext=${JSON.stringify(contextOf(input, leakedAbs.get(input)?.[0]))}` : ''}`);
  for (const input of cliEqExamples) console.log(`cliEqDiffExample\t${JSON.stringify(input)}\tmain=${JSON.stringify(reference(input))}\tpr=${JSON.stringify(subject(input))}`);
  for (const input of cliDiffExamples) console.log(`cliDiffExample\t${JSON.stringify(input)}\tmain=${JSON.stringify(reference(input))}\tpr=${JSON.stringify(subject(input))}`);
  process.exitCode = counts.baselineLeak + counts.leak + counts.leakMainMarker + counts.leakMainHome + counts.idem + counts.idemSub + counts.marker + counts.absLeak + counts.overRedact + counts.overRedactConflict + counts.overRedactAssign + counts.overRedactLineJoined + counts.aoCrossesLine === 0 ? 0 : 1;
}

await main();
