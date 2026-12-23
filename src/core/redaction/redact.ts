/**
 * 永続化境界・ログ出力境界で使う伏せ字化とホワイトリスト整形。
 *
 * 設計原則（Phase 0 HIGH-6 / Phase 1 H1–H3 の教訓）:
 * - キー名は「完全一致」ではなく、正規化（小文字化 + 英数字以外の除去）した上で部分一致で判定する。
 *   `client_secret` / `Proxy-Authorization` / `X-ApiKey` のような複合キーを取りこぼさない。
 * - 自由文は、引用符付き・複数行・複数 Cookie・複合キーの値まで含めて伏せる。
 * - 呼び出し元の識別子（冪等キー等）は不可逆ハッシュにして一意性だけを残す。
 * - 永続化するレコードはホワイトリスト方式で整形し、生 stderr や未許可のエラーオブジェクトを通さない。
 * - 伏せ字化は冪等（二重に適用しても結果が変わらない）。過剰な伏せ字化は許容し、取りこぼしを許容しない。
 * - 既知のトークン形式は直前・直後の文字を条件にせず（`build_ghp_…` も伏せる）、全形式の一致範囲を集めて統合してから一括で置換する
 *   （順に置換すると入れ子の形式で断片が残る）。誤検出は、形式ごとの接頭辞・長さ・JWT ヘッダーのデコードで抑える（AO-026）。
 * - 認証スキーム・秘密キー・コマンドライン引数・ヘッダー・Cookie の値も同じ方式（AO-026 R2）: それぞれ未置換の原文から値の範囲だけを集め、
 *   統合してから一括で置換する。順に置換すると、前の規則が値を消費した結果、後続の規則の文脈が消える（`buildToken Bearer <値>` の `Bearer` 等）。
 * - URL 認証情報・メールアドレスも同じ方式（AO-026 R4）: すべての範囲を同じ原文から集めて統合する（順に置換すると、トークンの置換後にメールアドレスが分断される）。
 *   範囲の統合で値の一部が残る形は、`settleRanges`（先に置換される規則が引用符を消費した結果の延長を原文の上で再現する）と、固定点までの繰り返し（`redactText`）で閉じる。
 * - ホームパスも同じ方式（AO-026 R5）: 未置換の原文から範囲として集めて統合する（順に置換すると、トークンの置換後に `<HOME>` がマーカー内の `:` で止まり、マーカーが分断される）。
 * - UUID・16 進値も同じ方式（AO-026 R6）: 原文から範囲として集めて統合する（以前は範囲の置換のあとに別に置換しており、メールアドレスのドメイン・JWT・トークンの末尾と交差すると、
 *   先に置換された範囲が値の途中で止まって断片が残った）。例外は PEM だけで、先頭で 1 度だけ原文から置換し、本体を消してから範囲を集める。PEM の本体は任意の文字（引用符・区切り）を含みうるため、
 *   範囲として集めると、本体の引用符が値の文法を狂わせて範囲が本体の外へ伸びる。置換後のマーカーは原文の伏せ字として扱い、範囲の境界がマーカーの途中に入るときはマーカー全体を飲み込む（`absorbExistingMarkers`）ので分断されない。
 * - 固定点までの繰り返しが上限に達しても収束しないときは、未収束の結果を返さず全文を `[REDACTED]` にする（`redactTextWithPassLimit`）。
 * - 自由文の走査は入力長に対して線形時間で終わらせる（64 KiB 程度の入力で 2 乗時間になる正規表現を使わない）。
 */
import { createHash } from 'node:crypto';
import { formatSafeConfigIssues, safeConfigIssuesOf } from '../config/config-error.ts';
import { isKnownZodIssueCode, safeIssuePath } from '../config/issue-path.ts';
import { existingMarkerSpans, isInertValueRegion, isUnquotedAuthSchemeAt, legacyRedactTrackedWithFacts, mightBeSensitiveKey, quoteFactsOf, schemeWordLengthAt } from './legacy-redact.ts';
import type { LegacyTrackedRange, QuoteFacts } from './legacy-redact.ts';
import { collectCliValueRanges, type CliValueDeps } from './cli-value.ts';

const REDACTED = '[REDACTED]';

/** 正規化したキー名に含まれていたら秘密値とみなすトークン。 */
const SENSITIVE_KEY_TOKENS: readonly string[] = [
  'accesstoken',
  'refreshtoken',
  'idtoken',
  'apikey',
  'authorization',
  'password',
  'passwd',
  'secret',
  'cookie',
  'sessionkey',
  'sessionid',
  'privatekey',
  'credential',
  'bearertoken',
  'authtoken',
];

/** 正規化後に完全一致したときだけ秘密値とみなすキー（`maxTokens` 等の誤検出を避けるため部分一致にしない）。 */
const SENSITIVE_EXACT_KEYS: ReadonlySet<string> = new Set(['token', 'bearer', 'pwd']);

/**
 * キー名が秘密値を指すか判定する。`key.toLowerCase().replace(/[^a-z0-9]/g, '')` で正規化し、
 * 既知トークンの部分一致で検査する（`client_secret` → `clientsecret` → `secret` を含む）。
 */
export function isSensitiveKey(key: string): boolean {
  const normalized = key.toLowerCase().replace(/[^a-z0-9]/g, '');
  if (normalized === '') return false;
  if (SENSITIVE_EXACT_KEYS.has(normalized)) return true;
  return SENSITIVE_KEY_TOKENS.some((token) => normalized.includes(token));
}

/**
 * 自由文中の `key=value` / `key: value` 用のキー判定。`isSensitiveKey` に加えて、`token` / `bearer` / `pwd` で終わるキー
 * （`buildtoken` / `csrf-token` / `githubBearer`）も秘密キーとみなす。構造化データのキー（`maxToken` 等の数値項目を含む）には使わない。
 * 過剰な伏せ字化（`max_token: 10` 等）は許容し、取りこぼしを許容しない。
 */
export function isSensitiveTextKey(key: string): boolean {
  if (isSensitiveKey(key)) return true;
  const normalized = key.toLowerCase().replace(/[^a-z0-9]/g, '');
  for (const exact of SENSITIVE_EXACT_KEYS) if (normalized.endsWith(exact)) return true;
  return false;
}

// ---------------------------------------------------------------------------
// 自由文の伏せ字化
// ---------------------------------------------------------------------------

const PEM_BLOCK =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|$)/g;

/** `://` の直後に続く `user:pass@`（`scheme://user:pass@host` の認証情報部分）。スキームの側は `collectUrlUserinfoRanges` が線形時間で探す。 */
const URL_USERINFO_AT = /[^\s/:@]+:[^\s/@]+@/y;

/** 行頭のヘッダー風 `Name:` 接頭辞。名前が秘密キーのときだけ値を読む（非秘密行の未閉引用符で後続行を飛ばさない）。 */
const HEADER_PREFIX = /^([ \t]*)([A-Za-z][A-Za-z0-9_-]*)([ \t]*:[ \t]*)/gm;

/**
 * `Authorization:` / `Proxy-Authorization:` ヘッダーの接頭辞（大文字小文字不問）。直前の文字は条件にしない（`buildAuthorization:` も対象）。
 * 値（複数行引用値・折り返し継続行を含む）は `readHeaderValueEnd` が線形時間で読む。グループは、名前・コロンと直後の空白・折り返しの先頭。
 */
const AUTH_HEADER_PREFIX = /((?:proxy-)?authorization)([ \t]*:[ \t]*)((?:\r?\n[ \t]+)?)/gi;

/** 引用符で囲まれた Cookie / Set-Cookie ヘッダー（大文字小文字不問）。閉じ引用符までを伏せて後続の URL 等を保つ。 */
const QUOTED_INLINE_COOKIE = /(["'`])((?:set-)?cookie)([ \t]*:[ \t]*)([^\r\n]*?)\1/gi;

/** 行頭以外（`log COOKIE: sid=first;\n pref=FoldedProbe` 等）の未引用 Cookie ヘッダーの接頭辞。値は `readHeaderValueEnd` が読む（引用内改行および折り返し継続行を含む）。直前の文字は条件にしない。 */
const INLINE_COOKIE_PREFIX = /((?:set-)?cookie)([ \t]*:[ \t]*)()/gi;

/**
 * 値の前の空白（キー・スキーム・コマンドライン引数と値の間）。空白・タブに加えて、垂直タブ・フォームフィード・U+0085・Unicode の空白・ゼロ幅の文字も、
 * 値を探すときは区切りとして読み飛ばす（AO-027。区切りの種類で値の検出を外さない）。値の終端には使わない（`isIfsCode`）。
 */
const GAP_CLASS = '[ \\t\\v\\f\\u0085\\u00a0\\u1680\\u180e\\u2000-\\u200d\\u2028\\u2029\\u202f\\u205f\\u2060\\u3000\\ufeff]';

/**
 * `Bearer` / `Basic` / `Token` スキームの語（大文字小文字不問）と直後の空白。値は `collectAuthSchemeRanges` が読む。
 * 直前に英数字が付いた形（`buildBearer demo`）も対象にするため語境界は要求しない（過剰な伏せ字化は許容する）。
 * `collectAuthSchemeRanges` は、この正規表現と同じ一致を、一致オブジェクトを作らずに探す（`schemeWordLengthAt` + `isGapCode`）。正規表現は、同じ一致であることを確かめるテストの基準として公開している。
 */
export const AUTH_SCHEME_WORD = new RegExp(`(bearer|basic|token)(${GAP_CLASS}+)`, 'gi');

/**
 * 既知のトークン形式。接頭辞が固有のものは直前の文字を条件にしない（`build_ghp_…` のように英数字が直接付いた形も伏せる）。
 * 一致範囲は未置換の原文に対してすべて集め、重なる範囲を統合してから一括で置換する（`applySecretRanges`）。
 * 形式を足すときは、実在する形式の接頭辞と長さに基づき、通常の識別子・ファイル名と衝突しない範囲に絞る。
 * 各形式の `literal` は、一致に必ず含まれる文字列。入力にそれが無ければ正規表現を走らせない（先頭が先読み・後読みの正規表現は、入力の全位置で試されて遅い。数 MB の入力の費用を抑える）。
 *
 * ここに並べるのは、接頭辞の文字がすべて本体の文字種に含まれる形式だけである。そうでない形式は、前の一致の本体の途中から
 * 次の開始位置が現れる（`ghp_AAAA…ghp_BBBB…`）ため、一致が重なる範囲を飛ばさないよう下の専用の列挙で扱う。
 * 接頭辞が本体の文字種に含まれる形式では、本体の途中から始まる一致の終端は先頭の一致と同じになるので、順に探すだけで漏れない。
 */
const TOKEN_PATTERNS: ReadonlyArray<readonly [literal: string, pattern: RegExp]> = [
  // Anthropic: 単独の語として現れるときは `sk-ant-` + 8 文字以上（従来どおり）
  ['sk-ant-', /(?<![A-Za-z0-9_-])sk-ant-[A-Za-z0-9_-]{8,}/g],
  // Anthropic: 英数字・`_`・`-` が直接付いた形は、実在する構造（`sk-ant-api03-` / `sk-ant-admin01-` / `sk-ant-sid01-` 等、小文字 2〜10 字 + 数字 2 桁 + `-`）
  // を要求する。`task-ant-analysis.ts` のような通常のファイル名を壊さず、`build` + 実在形式は伏せる
  ['sk-ant-', /sk-ant-[a-z]{2,10}[0-9]{2}-[A-Za-z0-9_-]{8,}/g],
  // 汎用 `sk-`: 単独の語として現れるときは 10 文字以上（従来どおり）。
  ['sk-', /(?<![A-Za-z0-9_-])sk-[A-Za-z0-9_-]{10,}/g],
  ['github_pat_', /github_pat_[A-Za-z0-9_]{16,}/g],
  ['xox', /xox[abprsoe]?-[A-Za-z0-9-]{8,}/g],
  ['AIza', /AIza[0-9A-Za-z_-]{20,}/g],
];

/**
 * 先頭が重なる形（`ghp_AAAA…ghp_BBBB…`）の取りこぼしを避けるよう、先読みで全開始位置を列挙する形式。
 * 本体は `_` で終わるため、開始位置ごとの本体は重ならず、全体の走査量は入力長に比例する。
 * AKIA は固定長で、本体が接頭辞の文字種に含まれるため、`AKIAAKIA…` の途中から始まる形も別の開始位置として拾う。
 */
const ENUMERATED_TOKEN_PATTERNS: ReadonlyArray<readonly [quick: RegExp, pattern: RegExp]> = [
  [/gh[pousr]_/, /(?=(gh[pousr]_[A-Za-z0-9]{16,}))/g],
  [/AKIA/, /(?=(AKIA[0-9A-Z]{16}))/g],
];

/** OpenAI のプロジェクト・サービスアカウント・管理キーの接頭辞。本体は `scanKeyBodies` が区画全体を線形に走査して判定する。 */
const OPENAI_SCOPED_PREFIX = /sk-(?:proj|svcacct|admin)-/g;
/**
 * 英数字が直接付いた旧形式（`sk-` + 48 文字程度のランダムな英数字）の開始位置。`task-implementation-plan` や `task-<16 進の ID>` 等を壊さないよう、
 * 区切りを含まず、数字・大文字・小文字をすべて含む 32 文字以上に限る。先読みで全開始位置を列挙する（本体は `-` で終わるため区画は重ならない）。
 */
const OPENAI_LEGACY_AT = /(?=(sk-[A-Za-z0-9]{32,}))/g;

/** デコードした先頭の JSON キーを判定するために読む base64url の文字数（これを超える長さのキーは、判定できないものとして保守的に JWT とみなす）。 */
const JWT_HEADER_PROBE = 64;

/**
 * 伏せる範囲の種別。`plain` は `[REDACTED]`（ヘッダー・Cookie・URL 認証情報）、`mask` は引用符を保つ値（`maskValue`）、
 * `home` は `<HOME>`（ユーザーホームのパス）、`jwt` / `api-key` / `email` / `uuid` / `hex` はそれぞれ `[REDACTED:JWT]` / `[REDACTED:API_KEY]` / `[REDACTED:EMAIL]` / `[REDACTED:UUID]` / `[REDACTED:HEX]`。
 * `word` は呼び出し元が追加した範囲（`redactComposed` の `collectExtra`）。ほかの種別と統合するとその種別が優先され（種別の表示を保つ）、単独なら `[REDACTED]`。
 */
type RangeKind = 'plain' | 'mask' | 'home' | 'jwt' | 'api-key' | 'email' | 'uuid' | 'hex' | 'word';

/**
 * 伏せる範囲（未置換の原文上の位置）。URL 認証情報・文脈依存の規則（認証スキーム・秘密キー・コマンドライン引数・ヘッダー・Cookie）・既知のトークン・
 * メールアドレス・ホームパスは、すべて同じ原文から範囲だけを集め、`applySecretRanges` が重なる・隣り合う範囲を統合してから一括で置換する。
 * 順に置換すると、前の規則の置換結果が後続の規則の文脈を壊す（`alice` + `ghp_…` + `@host` で、トークンの置換後にメールが分断される等）。
 */
type SecretRange = {
  start: number;
  end: number;
  kind: RangeKind;
  /** 引用符で閉じた値・ヘッダー値の閉じ引用符（`settleRanges` が、内側の範囲に閉じ引用符が消費された形を扱う）。 */
  closer?: QuoteCloser;
  /** 引用区画を連結する前の値の終端（先頭の引用区画の終端、または最初の引用符の手前）。ほかの範囲の閉じ引用符を覆うかどうかは、連結した語の終端ではなくこの位置で決める（旧実装と同じ。`settleRanges`）。 */
  core?: number;
  /** 検出の起点（キーの区切り・スキームの語の位置。未指定なら範囲の開始）。AO-027 の範囲は、起点の行の外を覆わない（`clipRangesToLineEnd`。独立レビュー R11 の M1）。 */
  origin?: number;
};

/**
 * 呼び出し元が決める追加の範囲の収集関数。各回の入力文字列と、共通の規則が伏せる範囲（統合済み・開始位置の昇順・重ならない）を受け取り、
 * 追加で伏せる範囲を返す。範囲は `[開始, 終了)` の組を平らに並べた配列（`[s0, e0, s1, e1, …]`）。
 * 範囲オブジェクトを作らず平らな配列で受け渡すのは、数 MB の入力での割り当てを減らすため。
 * 共通の規則の範囲を渡すのは、範囲の内側の空白が置換で消えると、前後の文字が 1 つの語につながるため（`key=' 'tail` → `key='[REDACTED]'tail`）。
 * 呼び出し元は、範囲の内側の空白を語の区切りとみなさずに語を決められる。
 */
export type ExtraRangeCollector = (text: string, covered: readonly number[]) => readonly number[];

/** 条件付きの範囲。`coverPos` の位置がほかの範囲に覆われるときだけ、`make` で範囲を作って加える（`settleRanges`。読み直しの費用を、必要なときだけ払う）。 */
type ConditionalRange = { coverPos: number; make: () => SecretRange | null };

/** 範囲の末尾の閉じ引用符。`delim` は開きと同じ形の引用符（`"` / `'` / `\"`）。`header` は、閉じたあとも行末まで続くヘッダー値。 */
type QuoteCloser = {
  start: number;
  delim: string;
  header: boolean;
  /** 開きと同じ形（種類・バックスラッシュの個数）の引用符で閉じる、対になった引用か（`\"…"` のように開きと閉じの形が違う範囲は、閉じ引用符を覆うとき、閉じを消費したとみなす）。 */
  paired: boolean;
};
type TokenRange = SecretRange;

function isBase64UrlCode(code: number): boolean {
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95 || code === 45;
}

function isDigitCode(code: number): boolean {
  return code >= 48 && code <= 57;
}

/** UTF-8 の先頭バイトから、文字全体のバイト数を返す（不正な先頭バイトは 0）。 */
function utf8SequenceLength(lead: number): number {
  if (lead >= 0xc2 && lead <= 0xdf) return 2;
  if (lead >= 0xe0 && lead <= 0xef) return 3;
  if (lead >= 0xf0 && lead <= 0xf4) return 4;
  return 0;
}

/**
 * デコードした JWT ヘッダー（UTF-8 のバイト列）の先頭が、JSON オブジェクトの最初の文字列キー（`{"<キー>"` + 空白 + `:`）か。
 * キーは JSON の文字列として読む: `"` と `\` 以外の制御文字でない文字（ASCII・UTF-8 の多バイト文字）とエスケープ列で、長さは問わない
 * （`{"https://example.org/key":1,…}` も `{"a名":1,…}` も JWT）。
 * 読んだ範囲でキーも `:` も確定しないとき、または多バイト文字が検査の上限で途中で切れたとき、`truncated`（検査の上限で打ち切った）なら
 * 判定できないものとして JWT とみなし、ヘッダー全体を読み切っていたなら不完全な JSON として JWT とみなさない。
 */
function isJwtHeaderPrefix(bytes: Uint8Array, truncated: boolean): boolean {
  const n = bytes.length;
  if (n < 2 || bytes[0] !== 123 /* { */) return false;
  // `{` のあと、JSON の空白（空白・タブ・LF・CR）を挟んで `"`（`{ "alg":"HS256"}` の base64url は `eyA…`。AO-027）
  let i = 1;
  while (i < n && (bytes[i] === 32 || bytes[i] === 9 || bytes[i] === 10 || bytes[i] === 13)) i += 1;
  if (i >= n) return truncated;
  if (bytes[i] !== 34 /* " */) return false;
  i += 1;
  for (;;) {
    if (i >= n) return truncated;
    const byte = bytes[i] ?? 0;
    if (byte === 34) break;
    if (byte === 92 /* \ */) {
      if (i + 1 >= n) return truncated;
      if (!'"\\/bfnrtu'.includes(String.fromCharCode(bytes[i + 1] ?? 0))) return false;
      i += 2;
      continue;
    }
    if (byte < 0x20) return false;
    if (byte < 0x80) {
      i += 1;
      continue;
    }
    const length = utf8SequenceLength(byte);
    if (length === 0) return false;
    for (let k = 1; k < length; k += 1) {
      if (i + k >= n) return truncated;
      if (((bytes[i + k] ?? 0) & 0xc0) !== 0x80) return false;
    }
    i += length;
  }
  i += 1;
  while (i < n && (bytes[i] === 32 || bytes[i] === 9 || bytes[i] === 13 || bytes[i] === 10)) i += 1;
  if (i >= n) return truncated;
  return bytes[i] === 58 /* : */;
}

/**
 * `{"` の base64url は `ey` + 3 文字目で、3 文字目は次の 1 バイトの上位 2 ビットで決まる
 * （`I`: 制御文字 / `J`: ASCII / `K`・`L`: UTF-8 の多バイト文字の先頭。キーが非 ASCII 文字で始まるヘッダーは `eyL` / `eyK`）。
 * `{` と `"` の間に JSON の空白が入るヘッダー（`{ "alg":…`）は、`{` の後ろの 6 ビットが空白の上位 4 ビットで決まるため、先頭の 3 文字が空白は `eyA`、
 * タブは `ewk`、LF は `ewo`、CR は `ew0` になる（空白が続いても、次の空白・`"` は上位 2 ビットが 0 なので同じ。AO-027）。
 */
function isJwtHeaderStart(first: number, second: number, third: number): boolean {
  if (first !== 101 /* e */) return false;
  if (second === 121 /* y */) return third === 73 /* I */ || third === 74 /* J */ || third === 75 /* K */ || third === 76 /* L */ || third === 65 /* A */;
  return second === 119 /* w */ && (third === 107 /* k */ || third === 111 /* o */ || third === 48 /* 0 */);
}

/** 先頭の 3 文字（`isJwtHeaderStart` を満たす）が、JSON の空白を挟む形（`eyA` / `ewk` / `ewo` / `ew0`）か。`ey[IJKL]` は、base main の範囲が同じ判定で集める。 */
function isJwtWhitespaceHeaderStart(second: number, third: number): boolean {
  return second === 119 /* w */ || third === 65 /* A */;
}

/** base64url の文字 → 6 ビットの値（それ以外は -1）。 */
const BASE64URL_VALUE = (() => {
  const table = new Int8Array(128).fill(-1);
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  for (let i = 0; i < alphabet.length; i += 1) table[alphabet.charCodeAt(i)] = i;
  return table;
})();
/** `decodeBase64UrlRun` が使い回す出力の領域（呼出しごとに領域を作らない。判定のあいだだけ使う）。 */
const BASE64URL_SCRATCH = new Uint8Array(JWT_HEADER_PROBE);

/**
 * base64url の文字だけの文字列 `probe`（長さ ≤ `JWT_HEADER_PROBE`）を、バイト列へデコードする（`Buffer.from(probe, 'base64url')` と同じ結果。末尾の端数のビットは捨てる）。
 * 密に並ぶ JWT で、判定のたびに `Buffer` を作る費用を避けるため、使い回す領域へ書く（返す値は次の呼出しまで有効）。
 */
function decodeBase64UrlRun(probe: string): Uint8Array {
  let bits = 0;
  let acc = 0;
  let length = 0;
  for (let i = 0; i < probe.length; i += 1) {
    const value = BASE64URL_VALUE[probe.charCodeAt(i)] ?? -1;
    if (value === -1) break;
    acc = (acc << 6) | value;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      BASE64URL_SCRATCH[length] = (acc >> bits) & 0xff;
      length += 1;
      acc &= (1 << bits) - 1;
    }
  }
  return BASE64URL_SCRATCH.subarray(0, length);
}

/** `text[start..end)` が JWT ヘッダー（`ey[IJKLA]` / `ew[ko0]` + base64url で、デコードすると JSON オブジェクトの最初の文字列キーで始まる）か。 */
function isJwtHeader(text: string, start: number, end: number): boolean {
  if (end - start < 3 + 4) return false;
  const truncated = end - start > JWT_HEADER_PROBE;
  const probe = text.slice(start, truncated ? start + JWT_HEADER_PROBE : end);
  return isJwtHeaderPrefix(decodeBase64UrlRun(probe), truncated);
}

/**
 * JWT（`ヘッダー.ペイロード.署名`）の範囲を線形時間で `ranges` へ集める（可変長引数の展開は、大量の JWT でスタックを使い切るため使わない。AO-026 R6-2）。ヘッダーは base64url の区画（直前に英数字が付いていてもよい）の
 * 末尾側にある `{"` または `{` + JSON の空白 + `"` の base64url（`ey[IJKLA]` / `ew[ko0]`）から始まる部分で、`isJwtHeader` を満たすものに限る（`keyJsonParser.test.ts` のような名前を JWT とみなさない）。
 * 区画は、先頭として・ペイロードとして・署名として高々 3 回しか読まず、1 区画内の `ey[IJKL]` ごとの判定は先頭の一定長だけを見る。
 * 一致したあとも次の区画から検査を続ける（署名の区画が次の JWT のヘッダーを兼ねる `JWT1.JWT2…` の連なりの断片を残さない）。
 * 重なる候補は、呼び出し側が範囲統合で 1 つにまとめる。
 */
function collectJwtRanges(text: string, ranges: TokenRange[], whitespaceOnly = false): void {
  const n = text.length;
  const segmentEnd = (from: number): number => {
    let i = from;
    while (i < n && isBase64UrlCode(text.charCodeAt(i))) i += 1;
    return i;
  };
  let i = 0;
  while (i < n) {
    if (!isBase64UrlCode(text.charCodeAt(i))) {
      i += 1;
      continue;
    }
    const headEnd = segmentEnd(i);
    if (text.charCodeAt(headEnd) === 46) {
      const payloadStart = headEnd + 1;
      const payloadEnd = segmentEnd(payloadStart);
      // ペイロードは 3 文字（`e30` = `{}`）から。ヘッダーを検証できたものだけを範囲にするので、短さで誤検出は増えない
      if (payloadEnd - payloadStart >= 3 && text.charCodeAt(payloadEnd) === 46) {
        let found = -1;
        for (let p = i; p + 2 < headEnd && found === -1; p += 1) {
          if (isJwtHeaderStart(text.charCodeAt(p), text.charCodeAt(p + 1), text.charCodeAt(p + 2)) && (!whitespaceOnly || isJwtWhitespaceHeaderStart(text.charCodeAt(p + 1), text.charCodeAt(p + 2))) && isJwtHeader(text, p, headEnd)) found = p;
        }
        if (found !== -1) ranges.push({ start: found, end: segmentEnd(payloadEnd + 1), kind: 'jwt' });
      }
    }
    i = headEnd;
  }
}

/**
 * `collectJwtRanges(text, ranges, true)` と同じ範囲を、先頭の 3 文字（`eyA` / `ewk` / `ewo` / `ew0`）が現れる位置へ正規表現で飛んで集める（AO-027 独立レビュー R10 の M3。
 * JSON 空白入りの JWT が密に並ぶ入力で、全文字を 1 つずつ走査する費用を、候補の位置の周りだけにする）。区画の端は、候補の位置から前後に読む。
 */
function collectWhitespaceJwtRanges(text: string, ranges: TokenRange[]): void {
  const n = text.length;
  const segmentEnd = (from: number): number => {
    let i = from;
    while (i < n && isBase64UrlCode(text.charCodeAt(i))) i += 1;
    return i;
  };
  const candidate = /eyA|ew[ko0]/g;
  let from = 0;
  while (from < n) {
    candidate.lastIndex = from;
    const match = candidate.exec(text);
    if (match === null) return;
    const headEnd = segmentEnd(match.index);
    if (text.charCodeAt(headEnd) === 46) {
      const payloadStart = headEnd + 1;
      const payloadEnd = segmentEnd(payloadStart);
      if (payloadEnd - payloadStart >= 3 && text.charCodeAt(payloadEnd) === 46) {
        let found = -1;
        for (let p = match.index; p + 2 < headEnd && found === -1; p += 1) {
          if (isJwtHeaderStart(text.charCodeAt(p), text.charCodeAt(p + 1), text.charCodeAt(p + 2)) && isJwtWhitespaceHeaderStart(text.charCodeAt(p + 1), text.charCodeAt(p + 2)) && isJwtHeader(text, p, headEnd)) found = p;
        }
        if (found !== -1) ranges.push({ start: found, end: segmentEnd(payloadEnd + 1), kind: 'jwt' });
      }
    }
    from = headEnd;
  }
}

/** 英数字・`_`・`-` が直接付いた `sk-proj-` 等に求める、本体の最小の長さ（実在する形式はランダムな 40 文字以上。`task-proj-<日付>-integration-test.ts` を壊さない）。 */
const ATTACHED_SCOPED_KEY_MIN_BODY = 40;

/**
 * OpenAI の `sk-proj-` / `sk-svcacct-` / `sk-admin-` の範囲を列挙する。本体（英数字・`_`・`-` の区画）の全体を線形に走査する。
 * 単独の語として現れるときは、20 文字以上で数字を 1 文字以上含むものに限る（`risk-admin-panel` 等との衝突を避ける。数字の位置は問わない）。
 * 英数字・`_`・`-` が直接付いた形（`task-proj-20261219-integration-test.ts`・`buildsk-proj-…`）は、実在する形式の構造
 * （ランダムな base64url の 40 文字以上で、数字と大文字を含む）を要求する（`sk-ant-` と同じ考え方。AO-026 R5-5）。
 * 本体の途中から始まる一致は本体が部分列になり終端も同じなので、区画の終端まで飛ばして 2 乗時間を避ける。
 */
function findOpenAiScopedKeyRanges(text: string, ranges: TokenRange[]): void {
  const n = text.length;
  OPENAI_SCOPED_PREFIX.lastIndex = 0;
  for (let m = OPENAI_SCOPED_PREFIX.exec(text); m !== null; m = OPENAI_SCOPED_PREFIX.exec(text)) {
    const bodyStart = m.index + m[0].length;
    let end = bodyStart;
    let hasDigit = false;
    let hasUpper = false;
    while (end < n) {
      const code = text.charCodeAt(end);
      if (!isBase64UrlCode(code)) break;
      if (isDigitCode(code)) hasDigit = true;
      else if (code >= 65 && code <= 90) hasUpper = true;
      end += 1;
    }
    const attached = m.index > 0 && isBase64UrlCode(text.charCodeAt(m.index - 1));
    const bodyLength = end - bodyStart;
    const looksLikeKey = attached ? hasDigit && hasUpper && bodyLength >= ATTACHED_SCOPED_KEY_MIN_BODY : hasDigit && bodyLength >= 20;
    if (looksLikeKey) ranges.push({ start: m.index, end, kind: 'api-key' });
    OPENAI_SCOPED_PREFIX.lastIndex = Math.max(end, m.index + 1);
  }
}

/** 旧形式 `sk-` + 英数字の本体（32 文字以上）のうち、数字・大文字・小文字をすべて含むものの範囲を列挙する。本体の全体を線形に走査する。 */
function findOpenAiLegacyKeyRanges(text: string, ranges: TokenRange[]): void {
  if (!text.includes('sk-')) return;
  for (const match of text.matchAll(OPENAI_LEGACY_AT)) {
    const token = match[1] ?? '';
    let digit = false;
    let upper = false;
    let lower = false;
    for (let i = 3; i < token.length && !(digit && upper && lower); i += 1) {
      const code = token.charCodeAt(i);
      if (isDigitCode(code)) digit = true;
      else if (code >= 65 && code <= 90) upper = true;
      else lower = true;
    }
    if (digit && upper && lower) ranges.push({ start: match.index, end: match.index + token.length, kind: 'api-key' });
  }
}

/** メールアドレスの `@` の直後（ドメイン部分）。ローカル部は `collectEmailRanges` が線形時間で探す。 */
const EMAIL_DOMAIN_AT = /[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/y;

/** ユーザーホーム配下のパス（ユーザー名を含む接頭辞を `<HOME>` に置換する）。 */
const WSL_WINDOWS_HOME = /(?<![A-Za-z0-9_.-])\/mnt\/[A-Za-z]\/Users\/[^/\s"'`]+/gi;
const WSL_UNC_HOME = /(?<!\\)\\\\+wsl(?:\$|\.localhost)\\+[^\\\s"']+\\+home\\+[^\\\s"']+/gi;
/**
 * ユーザー名は空白を含みうるため、次のドライブのパスの先頭文字（ユーザー名のあとに空白で別のドライブのパスが続く形の、2 つ目のドライブ文字）を前の一致が飲み込む。先読みで全開始位置を列挙し、
 * 重なる一致は範囲統合でまとめる（ユーザー名は `:` で終わるため、開始位置ごとの本体は重ならず、走査量は入力長に比例する）。
 */
const WINDOWS_HOME = /(?=([A-Za-z]:[\\/]{1,2}Users[\\/]{1,2}[^\\/\r\n"'<>|?*:]+))/gi;
const MACOS_HOME = /(?<![A-Za-z0-9_.-])\/Users\/[^/\s"'`]+/g;
const LINUX_HOME = /(?<![A-Za-z0-9_.-])\/home\/[^/\s"'`]+/g;
const ROOT_HOME = /(?<![A-Za-z0-9_.-])\/root(?=\/|\s|$|["'`])/g;
/** 各形式と、一致に必ず含まれる語の検査（入力に無ければ正規表現を走らせない。`TOKEN_PATTERNS` と同じ理由）。 */
const HOME_PATTERNS: ReadonlyArray<readonly [quick: RegExp, pattern: RegExp]> = [
  [/wsl/i, WSL_UNC_HOME],
  [/\/mnt\//i, WSL_WINDOWS_HOME],
  [/users/i, WINDOWS_HOME],
  [/\/Users\//, MACOS_HOME],
  [/\/home\//, LINUX_HOME],
  [/\/root/, ROOT_HOME],
];

/** UUID の形（8-4-4-4-12 の 16 進）。先読みで全開始位置を列挙する（固定長なので走査量は入力長に比例する）。語境界は `collectIdentifierRanges` が判定する。 */
const UUID_AT = /-(?=[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})/g;
/** `UUID_AT` が見つける最初の `-` は、UUID の先頭から数えて 8 文字目（先頭の 8 桁の 16 進の直後）。 */
const UUID_FIRST_DASH = 8;
/** UUID の長さ（8-4-4-4-12 の 16 進と `-` 4 個）。 */
const UUID_LENGTH = 36;
/** 長い 16 進値として伏せる、16 進の連続の最小の長さ。 */
const LONG_HEX_MIN = 32;
/**
 * `LONG_HEX_MIN` 文字以上の 16 進の連続の `[開始, 終了)`（連続の全体。部分は含まない）。1 回の走査で集める
 * （正規表現では、先頭の後読みが全位置で試され、数 MB の入力で遅い）。
 */
function longHexRuns(text: string): Array<[number, number]> {
  const runs: Array<[number, number]> = [];
  const n = text.length;
  let runStart = -1;
  for (let i = 0; i <= n; i += 1) {
    const code = i < n ? text.charCodeAt(i) : -1;
    if ((code >= 48 && code <= 57) || (code >= 65 && code <= 70) || (code >= 97 && code <= 102)) {
      if (runStart === -1) runStart = i;
    } else if (runStart !== -1) {
      if (i - runStart >= LONG_HEX_MIN) runs.push([runStart, i]);
      runStart = -1;
    }
  }
  return runs;
}

/** 昇順の `values` のうち、`bound` より大きい最初の要素の位置（二分探索）。 */
function firstAbove(values: readonly number[], bound: number): number {
  let lo = 0;
  let hi = values.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (values[mid]! > bound) hi = mid;
    else lo = mid + 1;
  }
  return lo;
}

/** 引用符付きの値は引用符を保ったまま `[REDACTED]` に置換する（JSON 風の構造を壊さず、再適用しても不変にする）。 */
function maskValue(value: string): string {
  const first = value[0];
  if (value.length >= 2 && (first === '"' || first === "'") && value.endsWith(first)) return `${first}${REDACTED}${first}`;
  return REDACTED;
}

/** `String.prototype.trim` が取り除く空白（ECMAScript の WhiteSpace と LineTerminator）。 */
function isTrimSpaceCode(code: number): boolean {
  return (
    (code >= 9 && code <= 13) || code === 32 || code === 0xa0 || code === 0x1680 || (code >= 0x2000 && code <= 0x200a) || code === 0x2028 || code === 0x2029 || code === 0x202f || code === 0x205f || code === 0x3000 || code === 0xfeff
  );
}

/** 値の先頭の空白を数える上限。これを超える空白で始まる値は、完全な伏せ字とはみなさない（再び伏せても出力は同じ固定点になる）。 */
const LEADING_BLANK_LIMIT = 64;

/**
 * 値 `text[start, end)` の全体がすでに `[REDACTED]`（または引用符付き `"[REDACTED]"`）だけであるか判定する。部分的な `[REDACTED]; pref=...` はスキップしない（HIGH-1）。
 * 値の前後の空白は無視する（`trim` と同じ）。値の長さに比例する切り出し・走査をしない: 先頭から伏せ字の語を確かめ、一致したときだけ、残りが空白だけかを確かめる
 * （一致するのは、伏せ字の直後から値の終端まで空白だけのときに限られ、同じ終端を持つ多数の範囲が、長い空白の列を繰り返し数えることはない。AO-027 独立レビュー R4-H4）。
 */
function isFullyRedactedRange(text: string, start: number, end: number): boolean {
  let a = start;
  while (a < end && a - start < LEADING_BLANK_LIMIT && isTrimSpaceCode(text.charCodeAt(a))) a += 1;
  let marker = a;
  const quote = text.charCodeAt(a);
  const quoted = quote === 34 || quote === 39;
  if (quoted) marker += 1;
  if (!text.startsWith(REDACTED, marker) || marker + REDACTED.length > end) return false;
  let e = marker + REDACTED.length;
  if (quoted) {
    if (e >= end || text.charCodeAt(e) !== quote) return false;
    e += 1;
  }
  for (; e < end; e += 1) if (!isTrimSpaceCode(text.charCodeAt(e))) return false;
  return true;
}

function isIdentStart(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95;
}

function isIdentChar(code: number): boolean {
  return isIdentStart(code) || (code >= 48 && code <= 57) || code === 46 || code === 45;
}

function isWordChar(code: number): boolean {
  return isIdentStart(code) || (code >= 48 && code <= 57);
}

function isLetterCode(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isSchemeChar(code: number): boolean {
  return isLetterCode(code) || (code >= 48 && code <= 57) || code === 43 || code === 45 || code === 46;
}

function isEmailLocalChar(code: number): boolean {
  return isWordChar(code) || code === 46 || code === 37 || code === 43 || code === 45;
}

/** Windows のホームパスの接頭辞（ドライブ・`Users`・区切り）。ユーザー名はこの後ろ。 */
const WINDOWS_HOME_PREFIX = /^[A-Za-z]:[\\/]{1,2}Users[\\/]{1,2}/i;

/**
 * Windows のホームパスの一致 `[start, end)`（ユーザー名は空白を含みうる）の終端を、名前の範囲に絞る（AO-027）。名前に空白がなければそのまま。
 * 空白があるとき、直後がパス区切り（`\` / `/`）なら、その並びの全体を名前とする（`<名> <姓>` + `\Documents`）。そうでなければ
 * （名前のあとに普通の文章が続く形）、最初の 2 語（名・姓）までを名前とする。語は空白・タブで区切り、名前の末尾の空白は含めない。
 */
function windowsHomeEnd(text: string, start: number, end: number): number {
  const prefix = WINDOWS_HOME_PREFIX.exec(text.slice(start, Math.min(end, start + 16)))?.[0].length ?? 0;
  let nameStart = start + prefix;
  while (nameStart < end && (text.charCodeAt(nameStart) === 32 || text.charCodeAt(nameStart) === 9)) nameStart += 1;
  let trimmed = end;
  while (trimmed > nameStart && (text.charCodeAt(trimmed - 1) === 32 || text.charCodeAt(trimmed - 1) === 9)) trimmed -= 1;
  let hasBlank = false;
  for (let i = nameStart; i < trimmed && !hasBlank; i += 1) hasBlank = text.charCodeAt(i) === 32 || text.charCodeAt(i) === 9;
  if (!hasBlank) return end;
  const after = text.charCodeAt(end);
  if (after === 92 || after === 47) return trimmed;
  // 最初の 2 語の終端
  let words = 0;
  let i = nameStart;
  while (i < trimmed) {
    while (i < trimmed && text.charCodeAt(i) !== 32 && text.charCodeAt(i) !== 9) i += 1;
    words += 1;
    if (words === 2 || i >= trimmed) return i;
    while (i < trimmed && (text.charCodeAt(i) === 32 || text.charCodeAt(i) === 9)) i += 1;
  }
  return trimmed;
}

/**
 * ホームパスの範囲を集める。未置換の原文からすべて集め、トークン・メールアドレス等の範囲と統合する（AO-026 R5-1）。
 * Windows のユーザー名は `windowsHomeEnd` で絞る。WSL の UNC のユーザー名が空・区切りだけ（`\\wsl$\<ディストリ>\home\/\語`）のときは、
 * 名前を欠いた不完全なパスとして、続く空白・引用符までの語を伏せる（AO-027）。
 */
function collectHomeRanges(text: string, ranges: SecretRange[]): void {
  for (const [quick, pattern] of HOME_PATTERNS) {
    if (!quick.test(text)) continue;
    // 名前を欠いた UNC の続きを読んだ終端。この中から始まる一致は、同じ範囲に含まれるので読み直さない（2 乗時間を避ける）
    let extendedTo = -1;
    for (const match of text.matchAll(pattern)) {
      const start = match.index;
      let end = start + (match[1] ?? match[0]).length;
      if (pattern === WINDOWS_HOME) end = windowsHomeEnd(text, start, end);
      else if (pattern === WSL_UNC_HOME && /^\/+$/.test(text.slice(text.lastIndexOf('\\', end - 1) + 1, end))) {
        if (start < extendedTo) continue;
        while (end < text.length && !/[\s"']/.test(text[end]!)) end += 1;
        extendedTo = end;
      }
      ranges.push({ start, end, kind: 'home' });
    }
  }
}

/** 位置 `pos` が JSON エスケープ空白（`\n`, `\r`, `\t`, `\u0009`/`000a`/`000d`/`0020`、多重 `\` 含む）なら終端位置を、違えば -1 を返す。 */
function matchEscapedSpace(text: string, pos: number): number {
  const n = text.length;
  if (pos >= n || text.charCodeAt(pos) !== 92 /* \ */) return -1;
  let bs = pos;
  while (bs < n && text.charCodeAt(bs) === 92) bs += 1;
  if (bs >= n) return -1;
  const ch = text[bs];
  if (ch === 'n' || ch === 'r' || ch === 't') return bs + 1;
  if ((ch === 'u' || ch === 'U') && bs + 5 <= n) {
    const hex = text.slice(bs + 1, bs + 5).toLowerCase();
    if (hex === '0009' || hex === '000a' || hex === '000d' || hex === '0020') return bs + 5;
  }
  return -1;
}

/** 値の開始位置 `valueStart` の直前の、空白・改行を除いた最初の文字の位置（キーと値の区切り。検出の起点）。なければ 0。 */
function originBefore(text: string, valueStart: number): number {
  let j = valueStart - 1;
  while (j > 0) {
    const code = text.charCodeAt(j);
    if (code === 10 || code === 13 || isGapCode(code)) j -= 1;
    else break;
  }
  return Math.max(j, 0);
}

/** 空白および JSON エスケープ空白を線形時間 O(k) で読み飛ばす（R4-HIGH-1 / R5-LOW-1 / R5-LOW-2）。実際の改行（LF・CR）では止まる（R11 の M1）。 */
function skipSpaceOrEscapedSpace(text: string, pos: number): number {
  let i = pos;
  const n = text.length;
  while (i < n) {
    const code = text.charCodeAt(i);
    // 実際の改行（LF・CR）は読み飛ばさない（AO-027 の値の開始位置は、キーと同じ行に限る。独立レビュー R11 の M1。キーの後ろで値が空のまま行が終わるときは、範囲を作らず base に任せる）
    if (code === 10 || code === 13) break;
    if (isGapCode(code)) {
      i += 1;
      continue;
    }
    const escEnd = matchEscapedSpace(text, i);
    if (escEnd !== -1) {
      // `\token=` のように、エスケープ空白（`\t`）の文字が、秘密キー（`token`）の先頭でもあり、直後が区切り（`=` `:`）のときは、キー候補を先に判定する（空白として読み飛ばさない。AO-027 独立レビュー R6 の H2）
      if (startsEscapeLetterKey(text, i, escEnd)) break;
      i = escEnd;
      continue;
    }
    break;
  }
  return i;
}

/** 位置 `i` の `\n` `\r` `\t`（`escEnd` で終わる）の英字が、秘密キーの先頭（`\token=`）で、キーの直後が区切りか。 */
function startsEscapeLetterKey(text: string, i: number, escEnd: number): boolean {
  const bs = backslashRunEnd(text, i);
  const letter = text.charCodeAt(bs);
  if (escEnd !== bs + 1 || (letter !== 110 && letter !== 114 && letter !== 116)) return false;
  let end = bs + 1;
  while (end < text.length && end - bs <= 64 && isIdentChar(text.charCodeAt(end))) end += 1;
  if (end - bs > 64 || !isSensitiveTextKey(text.slice(bs, end))) return false;
  const sep = end < text.length && (text.charCodeAt(end) === 34 || text.charCodeAt(end) === 39) ? end + 1 : end;
  return sep < text.length && isKeySeparator(text.charCodeAt(sep));
}

/**
 * 文脈依存の規則（認証スキーム・秘密キー・コマンドライン引数・ヘッダー・Cookie）の値の範囲は、`SecretRange` として集める。
 * 順に置換すると、前の規則が値を消費した結果、後続の規則の文脈（`buildToken` の直後の `Bearer` が後ろの値のスキームであること等）が消える。
 * `plain` は、引用符を残さず `[REDACTED]` にする範囲（ヘッダー・Cookie）。そうでなければ、引用符付きの値は引用符を保つ（`mask` = `maskValue`）。
 */

/** 範囲の配列ごとの、終端 → 末尾に連なる空の引用の組（`""` / `''`）の数（`pushRange`）。 */
const emptyQuotePairs = new WeakMap<SecretRange[], Map<number, number>>();

/** 範囲を追加する。値全体がすでに `[REDACTED]` なら（置換しても変わらないため）追加しない。 */
function pushRange(ranges: SecretRange[], text: string, start: number, end: number, plain: boolean, extra?: Pick<SecretRange, 'closer' | 'core' | 'origin'>): void {
  // 引用符で始まらない値の末尾の空の引用（`abc""` の `""`）は、秘密を含まないので伏せない（伏せ字の直後に空の引用が残る。`[REDACTED]` + 改行 + 語の行を、2 回目の適用が継続行として伏せない。R7 の M1）
  const first = text.charCodeAt(start);
  if (!plain && first !== 34 && first !== 39 && first !== 92 && (text.charCodeAt(end - 1) === 34 || text.charCodeAt(end - 1) === 39)) {
    // 同じ終端を持つ範囲（`pwd=` を連ねた入力の各キー）が、同じ末尾の走査を繰り返さないよう、終端ごとの空の引用の組の数を覚える（範囲の配列ごと。AO-027 R8）
    let pairs = emptyQuotePairs.get(ranges);
    if (pairs === undefined) emptyQuotePairs.set(ranges, (pairs = new Map()));
    let run = pairs.get(end);
    if (run === undefined) {
      run = 0;
      for (let at = end; at - 2 > 0 && (text.charCodeAt(at - 1) === 34 || text.charCodeAt(at - 1) === 39) && text.charCodeAt(at - 2) === text.charCodeAt(at - 1) && text.charCodeAt(at - 3) !== 92; at -= 2) run += 1;
      pairs.set(end, run);
    }
    end -= 2 * Math.min(run, Math.max(0, Math.ceil((end - start) / 2) - 1));
  }
  if (end < start || isFullyRedactedRange(text, start, end)) return;
  // 形の同じオブジェクトを作る（スプレッドで形が分かれると、数百万の範囲で遅い）
  ranges.push({ start, end, kind: plain ? 'plain' : 'mask', closer: extra?.closer, core: extra?.core, origin: extra?.origin });
}

/** 引用符（`"` / `'` / `\"`）で始まり、同じ引用符で閉じた値 `[start, end)` の閉じ引用符。そうでなければ undefined。 */
function quotedCloser(text: string, start: number, end: number): QuoteCloser | undefined {
  let bs = start;
  while (bs < end && text.charCodeAt(bs) === 92) bs += 1;
  const quote = text.charCodeAt(bs);
  if (bs >= end || (quote !== 34 && quote !== 39)) return undefined;
  const delim = text.slice(start, bs + 1);
  const closeStart = end - delim.length;
  return closeStart > bs && text.startsWith(delim, closeStart) ? { start: closeStart, delim, header: false, paired: true } : undefined;
}

/**
 * 値 `[start, …)` の先頭の引用区画（`[start, leadingEnd)`）の閉じ引用符。値の先頭が引用符でなければ、または区画が閉じていなければ undefined。
 * 連結した値（`"abc"def`）の閉じ引用符は、先頭の区画の閉じ引用符とする（内側の範囲がこれを覆うと、引用が閉じなくなる。`settleRanges`）。
 */
function leadingCloser(text: string, start: number, leadingEnd: number, paired = true): QuoteCloser | undefined {
  if (leadingEnd === -1) return undefined;
  let bs = start;
  while (bs < leadingEnd && text.charCodeAt(bs) === 92) bs += 1;
  const delim = text.slice(start, bs + 1);
  const closeStart = leadingEnd - delim.length;
  return closeStart > bs && text.startsWith(delim, closeStart) ? { start: closeStart, delim, header: false, paired } : undefined;
}

/** ヘッダー値 `[start, end)` の最後の引用符（直前のバックスラッシュを含む）。引用符が 2 個以上あるときだけ（1 個だけなら、開き引用符のみで閉じていない）。 */
function trailingQuoteCloser(text: string, start: number, end: number): QuoteCloser | undefined {
  let last = end - 1;
  while (last > start && text.charCodeAt(last) !== 34 && text.charCodeAt(last) !== 39) last -= 1;
  if (last <= start) return undefined;
  let first = start;
  while (first < last && text.charCodeAt(first) !== 34 && text.charCodeAt(first) !== 39) first += 1;
  if (first >= last) return undefined;
  let from = last;
  while (from > start && text.charCodeAt(from - 1) === 92) from -= 1;
  let openFrom = first;
  while (openFrom > start && text.charCodeAt(openFrom - 1) === 92) openFrom -= 1;
  const delim = text.slice(from, last + 1);
  return { start: from, delim, header: true, paired: text.slice(openFrom, first + 1) === delim };
}

/** 同じ範囲の種別が並ぶときに先に読む順（`jwt` を `api-key` より先に）。 */
const KIND_ORDER: readonly RangeKind[] = ['plain', 'mask', 'home', 'jwt', 'api-key', 'email', 'uuid', 'hex', 'word'];
/** 種別 → `KIND_ORDER` の位置（整列の比較で `indexOf` を繰り返さない。同じ開始・終端の範囲が多数ある入力で遅くなる）。 */
const KIND_POSITION = Object.fromEntries(KIND_ORDER.map((kind, index) => [kind, index])) as Record<RangeKind, number>;

/** 範囲を統合するときの優先順位。値の規則（`plain` > `mask`）、ホームパスの順で、トークン・メールアドレスの種別に勝つ（ユーザー名にトークン・メールが入る形は `<HOME>`）。 */
function kindRank(kind: RangeKind): number {
  return kind === 'plain' ? 4 : kind === 'mask' ? 3 : kind === 'home' ? 2 : kind === 'word' ? -1 : kind === 'uuid' || kind === 'hex' ? 0 : 1;
}

/**
 * 範囲を統合した区間（開始位置の昇順。重なる・隣り合う範囲を 1 つにまとめる）。種別は、値の規則の範囲を含めばその種別
 * （`plain` を含めば `plain`）、UUID・16 進値は最も弱い種別（ほかの種別と交差すればそちらの種別。単独の値だけなら `uuid` / `hex`）、トークン・メールアドレスだけなら、最も手前から始まる範囲の種別（同じ位置から始まるなら、メールアドレスよりトークン。
 * それも同じなら、より広い範囲）。`aliceghp_…@host` は手前から始まるメールアドレス、`ghp_…@host` はトークンとして伏せる。
 * 統合の結果は範囲の順序・集め方に依存しない。
 */
function mergeSecretRanges(ranges: SecretRange[]): SecretRange[] {
  if (ranges.length === 0) return [];
  // すでに整列している（同じ順序を決める比較で、隣り合う範囲が昇順）なら、整列し直さない（比較ごとに関数を呼ぶ整列より、手元の走査のほうが速い。結果は同じ）
  let sorted = true;
  for (let k = 1; k < ranges.length; k += 1) {
    if (compareRanges(ranges[k - 1]!, ranges[k]!) > 0) {
      sorted = false;
      break;
    }
  }
  if (!sorted) ranges.sort(compareRanges);
  const merged: SecretRange[] = [];
  let current = { ...ranges[0]! };
  let leadKind = current.kind;
  for (let k = 1; k < ranges.length; k += 1) {
    const range = ranges[k]!;
    if (range.start <= current.end) {
      const rank = kindRank(range.kind);
      if (rank > kindRank(leadKind)) leadKind = range.kind;
      // `current` は `ranges` の範囲の複製（入力の範囲とは別のオブジェクト）なので、そのまま更新する（開始位置と、最も手前から始まる範囲の種別は変わらない）
      if (range.end > current.end) current.end = range.end;
      current.kind = leadKind;
      continue;
    }
    merged.push(current);
    current = { ...range };
    leadKind = current.kind;
  }
  merged.push(current);
  return merged;
}

/** 範囲の整列の順序（開始位置、先頭の種別の優先、広い範囲、種別の順）。 */
function compareRanges(a: SecretRange, b: SecretRange): number {
  return a.start - b.start || leadOrderOf(a) - leadOrderOf(b) || b.end - a.end || KIND_POSITION[a.kind] - KIND_POSITION[b.kind];
}

/** 同じ位置から始まる範囲を統合するときに、種別を先頭にする優先（小さいほど先）。 */
function leadOrderOf(r: SecretRange): number {
  return r.kind === 'word' ? 3 : r.kind === 'uuid' || r.kind === 'hex' ? 2 : r.kind === 'email' ? 1 : 0;
}

/** `mask` 以外の種別の置換後の文字列（`mask` は引用符を保つため `maskValue` が決める）。 */
const RANGE_LABELS: Record<Exclude<RangeKind, 'mask'>, string> = {
  plain: REDACTED,
  home: '<HOME>',
  jwt: '[REDACTED:JWT]',
  'api-key': '[REDACTED:API_KEY]',
  email: '[REDACTED:EMAIL]',
  uuid: '[REDACTED:UUID]',
  hex: '[REDACTED:HEX]',
  word: REDACTED,
};

/**
 * 範囲の境界が原文の伏せ字の途中に入るとき、その範囲を伏せ字の全体へ広げる（統合した範囲を返す）。
 * 伏せ字の途中で範囲が終わる・始まると、置換後に伏せ字が分断される（`C:\\<ユーザー名>` のユーザー名が PEM のマーカー内の `:` で止まる等。AO-026 R5-1）。
 * 範囲は増える方向にしか変わらない。伏せ字の位置と範囲を線形の 2 ポインタで突き合わせる。
 */
function absorbExistingMarkers(text: string, merged: SecretRange[]): SecretRange[] {
  // 範囲がなければ、伏せ字の位置を調べる必要がない
  if (merged.length === 0) return merged;
  const markers = existingMarkerSpans(text);
  if (markers.length === 0) return merged;
  let changed = false;
  let first = 0;
  for (const range of merged) {
    while (first < markers.length && markers[first + 1]! <= range.start) first += 2;
    if (first < markers.length && markers[first]! < range.start) {
      range.start = markers[first]!;
      changed = true;
    }
    for (let k = first; k < markers.length && markers[k]! < range.end; k += 2) {
      if (markers[k + 1]! > range.end) {
        range.end = markers[k + 1]!;
        changed = true;
      }
    }
  }
  return changed ? mergeSecretRanges(merged) : merged;
}

/**
 * 各置換の前後で、入力の文字が残る位置を追う。範囲は UTF-16 の座標で、置換の回ごとに
 * [開始, 終了, 置換後の長さ] を昇順で記録する。引用符付きのマーカーも置換後のラベルとして扱う。
 */
class RedactionTrace {
  usedCli = false;
  /** AO-030 の読み（JSON エスケープ空白を区切りとする読み）を使ったか。 */
  usedEscapedGaps = false;
  private readonly edits: number[][] = [];
  private current: number[] | undefined;

  startBatch(): void {
    this.current = undefined;
  }

  replace(start: number, end: number, length: number): void {
    if (this.current === undefined) {
      this.current = [];
      this.edits.push(this.current);
    }
    this.current.push(start, end, length);
  }

  /** [現在の開始, 原文の開始, 長さ] の列を、置換の各回と順に突き合わせる。 */
  survivors(length: number): number[] {
    let spans = [0, 0, length];
    for (const edits of this.edits) {
      const next: number[] = [];
      let edit = 0;
      let shift = 0;
      for (let i = 0; i < spans.length; i += 3) {
        const start = spans[i]!;
        const end = start + spans[i + 2]!;
        let pos = start;
        while (edit < edits.length && edits[edit]! < end) {
          const from = edits[edit]!;
          const to = edits[edit + 1]!;
          if (from > pos) next.push(pos + shift, spans[i + 1]! + pos - start, from - pos);
          pos = Math.max(pos, to);
          if (to > end) break;
          shift += edits[edit + 2]! - (to - from);
          edit += 3;
        }
        if (pos < end) next.push(pos + shift, spans[i + 1]! + pos - start, end - pos);
      }
      spans = next;
    }
    return spans;
  }
}

/** 候補に残る原文の文字が、すべて B にも残っているか。 */
function preservesBaseline(candidate: readonly number[], baseline: readonly number[]): boolean {
  let b = 0;
  for (let c = 0; c < candidate.length; c += 3) {
    let pos = candidate[c + 1]!;
    const end = pos + candidate[c + 2]!;
    while (pos < end) {
      while (b < baseline.length && baseline[b + 1]! + baseline[b + 2]! <= pos) b += 3;
      if (b === baseline.length || baseline[b + 1]! > pos) return false;
      pos = baseline[b + 1]! + baseline[b + 2]!;
    }
  }
  return true;
}

/** 残った位置（`RedactionTrace.survivors`）に含まれない、原文の区間を、[開始, 終了] の列で `into` に足す。 */
function maskedSpans(survivors: readonly number[], length: number, into: number[]): void {
  let cursor = 0;
  for (let k = 0; k < survivors.length; k += 3) {
    const start = survivors[k + 1]!;
    if (start > cursor) into.push(cursor, start);
    cursor = start + survivors[k + 2]!;
  }
  if (cursor < length) into.push(cursor, length);
}

/** 統合した範囲を一括で置換する。 */
function applySecretRanges(text: string, ranges: SecretRange[], trace?: RedactionTrace): string {
  return applyMergedRanges(text, mergeSecretRanges(ranges), trace);
}

/** `mergeSecretRanges` が統合した範囲（開始位置の昇順・重ならない）を一括で置換する。 */
function applyMergedRanges(text: string, mergedRanges: SecretRange[], trace?: RedactionTrace): string {
  const merged = absorbExistingMarkers(text, mergedRanges);
  if (merged.length === 0) return text;
  let out = '';
  let cursor = 0;
  trace?.startBatch();
  for (const range of merged) {
    const label = range.kind === 'mask' ? maskValue(text.slice(range.start, range.end)) : RANGE_LABELS[range.kind];
    trace?.replace(range.start, range.end, label.length);
    out += text.slice(cursor, range.start) + label;
    cursor = range.end;
  }
  return out + text.slice(cursor);
}

/** 値が引用符（`"` / `'`）、またはバックスラッシュの列に続く引用符（`\\"`）で始まるか。 */
function startsQuotedValue(text: string, start: number): boolean {
  const first = text.charCodeAt(start);
  if (first === 34 || first === 39) return true;
  if (first !== 92) return false;
  const quote = text.charCodeAt(backslashRunEnd(text, start));
  return quote === 34 || quote === 39;
}

/**
 * `nested` でない走査が、`nested` の走査を省けるかの判定のために記録する事実。`inert`: 読んだ値のどれにも、`nested` の走査でだけ見つかる範囲がない（`isInertValueRegion`）。
 * `reads` / `charge`: 走査が `reader.read` を呼んだ位置と、その読みが費用の上限（`WordReader.budgetLeft`）から引く量の上限（`end - from + 1` の合計）。
 */
type KeyValueTrace = { inert: boolean; reads: number[]; charge: number };

/**
 * 線形時間 O(N) のキー・値スキャナ（R5-HIGH-1 / R5-LOW-1 / R5-LOW-2）。伏せる値の範囲を原文から集める。
 * - `key=value` / `key: value` / `"key"\n:\n"value"` / 多重 JSON 文字列化（`\"` / `\\\"` / `\n` / `\t` / `\u000a`）をすべて検出し、
 *   秘密キーのときだけ値の範囲を返す。未引用の値は、折り返された継続行まで含める。
 * - `\n`・`\t`・`\` の大量連続入力でもバックトラックせず線形時間で完了する。
 * - 値を 1 つでも読んだかを返す（`nested` の違いは値を読んだあとの再開位置だけなので、値を読まなかった走査は、`nested` の走査と同じ結果になる）。
 * - `nested` が偽なら、値を読んだあとは値の終端から走査を続ける。真なら値の先頭から続け、値の位置にある語が別の秘密キー
 *   （`token: token: abc` の 2 つ目）なら、その値も範囲にする（値が次のキーを消費しない）。引用符の対応づけは開始位置で変わるため、
 *   `collectKeyValueRanges` は両方の走査の範囲を集める（どちらかが見つければ伏せる）。
 */
function scanKeyValueRanges(text: string, ranges: SecretRange[], reader: WordReader, isSensitive: (start: number, end: number) => boolean, nested: boolean, trace?: KeyValueTrace): boolean {
  const n = text.length;
  let i = 0;
  let escapedBoundary = -1;
  let tookAny = false;

  /** 値 `[valueStart, valueEnd)` を範囲に追加し、走査を再開する位置を返す。 */
  const take = (valueStart: number, valueEnd: number): number => {
    tookAny = true;
    const end = valueEnd;
    pushRange(ranges, text, valueStart, end, false, { closer: leadingCloser(text, valueStart, startsQuotedValue(text, valueStart) ? leadingEndOfRead : -1), core: coreEndOfRead === -1 ? undefined : coreEndOfRead, origin: originBefore(text, valueStart) });
    if (!nested) {
      if (trace !== undefined && trace.inert && !isInertValueRegion(text, valueStart, end, isSensitive, true)) trace.inert = false;
      return end;
    }
    // 値の直前は区切り（`:` `=` 空白・エスケープ空白）なので、値の位置のキーは語の境界にある（`\\n` の直後の `Set-Cookie:` 等）
    escapedBoundary = valueStart;
    return valueStart;
  };

  // 引用区画を含まない未引用の値は、同じ語の途中から読んでも終端が同じ（`token=token=token=…` や `Cookie:\\Cookie:\\…` で 2 乗時間にならない）ため、直前の読みを使い回す
  let runStart = -1;
  let runEnd = -1;
  /** 直前の `readValue` で読んだ値の、先頭の引用区画の終端（`take` が閉じ引用符を決める）。 */
  let leadingEndOfRead = -1;
  let coreEndOfRead = -1;
  const readValue = (valueStart: number): number => {
    const quoted = startsQuotedValue(text, valueStart);
    leadingEndOfRead = -1;
    coreEndOfRead = -1;
    if (!quoted && valueStart >= runStart && valueStart < runEnd) return runEnd;
    const end = reader.read(valueStart, 'key', 'end');
    if (trace !== undefined) {
      trace.reads.push(valueStart);
      trace.charge += end - valueStart + 1;
    }
    leadingEndOfRead = reader.leadingEnd;
    coreEndOfRead = reader.coreEnd;
    if (!quoted && !reader.segments && end > valueStart) {
      runStart = valueStart;
      runEnd = end;
    }
    return end;
  };

  while (i < n) {
    const code = text.charCodeAt(i);

    // 1. バックスラッシュ始まり: `\token=X` / `\refresh_token=X` のように `\` 直後の `t`/`r`/`n` が秘密キー先頭である場合を先に検査し、
    //    該当しなければエスケープ空白として読み飛ばす（R6-HIGH-1）。エスケープ引用符はキー候補として検査する。
    if (code === 92) {
      let bs = i;
      while (bs < n && text.charCodeAt(bs) === 92) bs += 1;
      const escSpaceEnd = matchEscapedSpace(text, i);
      if (escSpaceEnd !== -1) {
        // `\n--api_key=x` の `n` は、キーの先頭ではなくエスケープ空白の一部（直後が `-` で、`n` `r` `t` のとき）。`\u0020` の形（`u` + 16 進 4 桁）は、常にエスケープ空白だけ
        const escapeLetter = text.charCodeAt(bs);
        const isEscapeOnly = escSpaceEnd > bs + 1 || ((escapeLetter === 110 || escapeLetter === 114 || escapeLetter === 116) && text.charCodeAt(bs + 1) === 45 && escSpaceEnd === bs + 1);
        if (bs < n && isIdentStart(escapeLetter) && !isEscapeOnly) {
          let keyEnd = bs + 1;
          while (keyEnd < n && isIdentChar(text.charCodeAt(keyEnd))) keyEnd += 1;
          if (isSensitive(bs, keyEnd)) {
            const sepPos = skipSpaceOrEscapedSpace(text, keyEnd);
            if (sepPos < n && isKeySeparator(text.charCodeAt(sepPos))) {
              const valueStart = skipSpaceOrEscapedSpace(text, sepPos + 1);
              const valueEnd = readValue(valueStart);
              if (valueEnd > valueStart) {
                i = take(valueStart, valueEnd);
                continue;
              }
            }
          }
        }
        escapedBoundary = escSpaceEnd;
        i = escSpaceEnd;
        continue;
      }
      if (bs >= n || (text[bs] !== '"' && text[bs] !== "'")) {
        // 引用符もエスケープ空白も続かない連続 `\` は一括スキップ（O(N) 保証）
        i = bs;
        continue;
      }
      const quoteChar = text[bs]!;
      const openQuote = text.slice(i, bs + 1);
      // 引用符の直後のバックスラッシュ（`\"\token": ...`）は読み飛ばす（通常引用符のキーの検査と同じ）
      const keyStart = text.charCodeAt(bs + 1) === 92 ? bs + 2 : bs + 1;
      if (keyStart >= n || !isIdentStart(text.charCodeAt(keyStart))) {
        i = bs + 1;
        continue;
      }
      let keyEnd = keyStart + 1;
      while (keyEnd < n && isIdentChar(text.charCodeAt(keyEnd))) keyEnd += 1;
      let afterClose = -1;
      if (text.startsWith(openQuote, keyEnd)) {
        afterClose = keyEnd + openQuote.length;
      } else {
        // 閉じ引用符のエスケープの深さが開きと違う形（`\"key"` / `\"key\\"`）も、安全側でキーの閉じ引用符とみなす
        // （ほかの規則が先頭のバックスラッシュを値として読んだ結果、残りが `"key":` と読める形を、キーとして見逃さない）
        let cbs = keyEnd;
        while (cbs < n && text.charCodeAt(cbs) === 92) cbs += 1;
        if (cbs < n && text[cbs] === quoteChar) afterClose = cbs + 1;
      }
      if (afterClose === -1) {
        // 閉じ引用符のない `\"token=…` は引用符付きのキーではない。引用符の次から、引用符なしのキーとして検査し直す
        i = keyStart;
        continue;
      }
      if (!isSensitive(keyStart, keyEnd)) {
        // 閉じ引用符は、次の引用符付きのキーの開き引用符かもしれない（`"a"password":` の `"`）ため、そこから続ける
        i = keyEnd;
        continue;
      }
      const sepPos = skipSpaceOrEscapedSpace(text, afterClose);
      if (sepPos >= n || !isKeySeparator(text.charCodeAt(sepPos))) {
        i = keyEnd;
        continue;
      }
      const valueStart = skipSpaceOrEscapedSpace(text, sepPos + 1);
      const valueEnd = readValue(valueStart);
      i = valueEnd <= valueStart ? valueStart : take(valueStart, valueEnd);
      continue;
    }

    // 2. 通常引用符で囲まれたキー（`"client_secret": ...` / `"\token": ...` / `'password': ...`）
    if (code === 34 || code === 39) {
      const ch = text[i]!;
      let keyStart = i + 1;
      if (keyStart < n && text[keyStart] === '\\') keyStart += 1;
      if (keyStart >= n || !isIdentStart(text.charCodeAt(keyStart))) {
        i += 1;
        continue;
      }
      let keyEnd = keyStart + 1;
      while (keyEnd < n && isIdentChar(text.charCodeAt(keyEnd))) keyEnd += 1;
      // 閉じ引用符の直前のバックスラッシュ（`"key\"`）は読み飛ばす。エスケープの深さが違う形も、安全側でキーの閉じ引用符とみなす
      let closeAt = keyEnd;
      while (closeAt < n && text.charCodeAt(closeAt) === 92) closeAt += 1;
      if (closeAt >= n || text[closeAt] !== ch) {
        i += 1;
        continue;
      }
      const afterClose = closeAt + 1;
      if (!isSensitive(keyStart, keyEnd)) {
        // 閉じ引用符は、次の引用符付きのキーの開き引用符かもしれない（`"a"password":` の `"`）ため、そこから続ける
        i = keyEnd;
        continue;
      }
      const sepPos = skipSpaceOrEscapedSpace(text, afterClose);
      if (sepPos >= n || !isKeySeparator(text.charCodeAt(sepPos))) {
        i = keyEnd;
        continue;
      }
      const valueStart = skipSpaceOrEscapedSpace(text, sepPos + 1);
      const valueEnd = readValue(valueStart);
      i = valueEnd <= valueStart ? valueStart : take(valueStart, valueEnd);
      continue;
    }

    // 3. 未引用キー（`token=X` / `\ttoken=X` / `client_secret: X`）。数字で始まるキー（`2token=X`・UUID に続く `…-password=X`）も候補にする（AO-027）
    if (isIdentStart(text.charCodeAt(i)) || isDigitCode(text.charCodeAt(i))) {
      const atBoundary = i === 0 || i === escapedBoundary || !isWordChar(text.charCodeAt(i - 1));
      let keyEnd = i + 1;
      while (keyEnd < n && isIdentChar(text.charCodeAt(keyEnd))) keyEnd += 1;
      if (!atBoundary) {
        i = keyEnd;
        continue;
      }
      if (!mightBeSensitiveKey(text, i, keyEnd) || !isSensitive(i, keyEnd)) {
        i = keyEnd;
        continue;
      }
      // 閉じ引用符だけが付いたキー（`'client_secret": x` のように開きと閉じの引用符の種類が違う形、行の途中で切れて開き引用符がない `client_secret": x`）も、引用符を飛ばして区切りを探す
      let afterKey = keyEnd;
      while (afterKey < n && text.charCodeAt(afterKey) === 92) afterKey += 1;
      afterKey = afterKey < n && (text.charCodeAt(afterKey) === 34 || text.charCodeAt(afterKey) === 39) ? afterKey + 1 : keyEnd;
      let sepPos = skipSpaceOrEscapedSpace(text, afterKey);
      if (afterKey !== keyEnd && (sepPos >= n || !isKeySeparator(text.charCodeAt(sepPos)))) sepPos = skipSpaceOrEscapedSpace(text, keyEnd);
      if (sepPos >= n || !isKeySeparator(text.charCodeAt(sepPos))) {
        i = keyEnd;
        continue;
      }
      const valueStart = skipSpaceOrEscapedSpace(text, sepPos + 1);
      const valueEnd = readValue(valueStart);
      i = valueEnd <= valueStart ? valueStart : take(valueStart, valueEnd);
      continue;
    }

    i += 1;
  }
  return tookAny;
}


function backslashRunEnd(text: string, from: number): number {
  let i = from;
  while (i < text.length && text.charCodeAt(i) === 92) i += 1;
  return i;
}

/**
 * 開きのバックスラッシュが `open` 個のエスケープ引用の閉じ引用符の直前に付くバックスラッシュの個数 `run` か。
 * 開きが 1 段（`\"`）のとき、内容の引用符は 3 個（`\\\"`）、内容のバックスラッシュは 4 個で、閉じ引用符は 1 個。内容のバックスラッシュ k 個の直後の閉じ引用符は `1 + 4k` 個。
 * 一般に、内容のバックスラッシュは `2 * (open + 1)` 個で書かれるので、閉じは `open + k * (2 * open + 2)` 個、内容の引用符は `2 * open + 1 + k * (2 * open + 2)` 個で、両者は重ならない
 * （値がバックスラッシュで終わる多重 JSON 文字列の閉じ引用符を、内容の引用符と区別する）。
 */
function isMatchingCloserRun(run: number, open: number): boolean {
  return run >= open && (run - open) % (2 * open + 2) === 0;
}

/**
 * 閉じ引用符の探し方（エスケープ引用符 `\+["']` の開きに対して）。
 * - `exact`: 直前のバックスラッシュが `isMatchingCloserRun` の個数の同じ引用符 → なければ `suffix` → なければ `first`
 * - `suffix`: 直前のバックスラッシュが r 個以上の同じ引用符（旧実装の秘密キーの値の探し方。`\\\"` の末尾の `\"` も閉じとする）
 * - `first`: 直前がバックスラッシュである最初の引用符（種類を問わない。旧実装のスキーム・コマンドライン引数・ヘッダーの探し方）
 */
type QuoteTier = 'exact' | 'suffix' | 'first';

/**
 * `i` から始まる引用符付きの値の終端（排他的）を返す。引用符付きでなければ -1。次の形式を線形時間で読む。
 * - エスケープ引用符 `\+["']`（バックスラッシュ r 個 + 引用符）から、**同じ引用符で直前のバックスラッシュが `isMatchingCloserRun` の個数**の最初の引用符まで（改行を含む。AO-027。
 *   多重 JSON 文字列化では内容の引用符のエスケープが段ごとに倍になる（`\"` の中の `"` は `\\\"`）ため、開きの深さと対応させる）。
 *   ちょうど r 個の閉じが見つからないときだけ、`QuoteTier` の順に探す
 * - `"…"` / `'…'`（`\` は次の 1 文字を飲み込む。改行を含む）
 * 閉じる引用符がないときは、位置ごとの走査を繰り返さず `QuoteFacts` で即座に -1 にする。
 */
function matchQuotedAt(text: string, i: number, facts: QuoteFacts, tier: QuoteTier = 'exact'): number {
  const n = text.length;
  const code = text.charCodeAt(i);
  if (code === 92) {
    const bs = backslashRunEnd(text, i);
    const quote = bs < n ? text.charCodeAt(bs) : -1;
    if ((quote !== 34 && quote !== 39) || facts.lastBackslashedQuote < bs + 2) return -1;
    const run = bs - i;
    if (tier === 'exact' && (facts.lastQuoteByRun.get(run * 2 + (quote === 39 ? 1 : 0)) ?? -1) > bs) {
      let current = 0;
      for (let k = bs + 1; k < n; k += 1) {
        const c = text.charCodeAt(k);
        if (c === 92) current += 1;
        else {
          if (c === quote && isMatchingCloserRun(current, run)) return k + 1;
          current = 0;
        }
      }
    }
    if (tier !== 'first') {
      let current = 0;
      for (let k = bs + 1; k < n; k += 1) {
        const c = text.charCodeAt(k);
        if (c === 92) current += 1;
        else {
          if (c === quote && current >= run) return k + 1;
          current = 0;
        }
      }
      if (tier === 'suffix') return -1;
    }
    for (let k = bs + 2; k < n; k += 1) {
      const c = text.charCodeAt(k);
      if ((c === 34 || c === 39) && text.charCodeAt(k - 1) === 92) return k + 1;
    }
    return -1;
  }
  if ((code === 34 && facts.lastUnescapedDouble > i) || (code === 39 && facts.lastUnescapedSingle > i)) {
    for (let k = i + 1; k < n; k += 1) {
      const c = text.charCodeAt(k);
      if (c === 92) k += 1;
      else if (c === code) return k + 1;
    }
  }
  return -1;
}

/** 値の終端にする ASCII の空白（シェルの語の区切り＝IFS: 空白・タブ・LF・CR）。Unicode の空白・垂直タブ・フォームフィードは値の中の文字として読む（AO-027）。 */
function isIfsCode(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13;
}

/** 値を探すときに読み飛ばす空白（`GAP_CLASS` と同じ集合。LF・CR を含まない）。 */
export function isGapCode(code: number): boolean {
  if (code < 0x80) return code === 32 || code === 9 || code === 11 || code === 12;
  return (
    code === 0x85 ||
    code === 0xa0 ||
    code === 0x1680 ||
    code === 0x180e ||
    (code >= 0x2000 && code <= 0x200d) ||
    code === 0x2028 ||
    code === 0x2029 ||
    code === 0x202f ||
    code === 0x205f ||
    code === 0x2060 ||
    code === 0x3000 ||
    code === 0xfeff
  );
}

/** 値を読む文脈。`key` は秘密キーの値、`scheme` は認証スキームの値、`word` は引用値の閉じ引用符の後ろに空白なしで続く語（シェルの語。`settleRanges` の延長だけが使う。コマンドライン引数の値の読みは、AO-029（#64）まで main と同じ `readShellWordEnd`）。 */
type WordMode = 'key' | 'scheme' | 'word';

/** 秘密キーの未引用の値を終える構造の記号（`,` `;` `&` `}` とバッククォート）。 */
function isKeyStopCode(code: number): boolean {
  return code === 44 || code === 59 || code === 38 || code === 125 || code === 96;
}

/** 認証スキームの未引用の値を終える構造の記号（`,` `;` `(` `)` `<` `>` とバッククォート）。 */
function isSchemeStopCode(code: number): boolean {
  return code === 44 || code === 59 || code === 40 || code === 41 || code === 60 || code === 62 || code === 96;
}

/**
 * 引用符の直後の文字が、行の中の文字列の閉じ引用符の直後に来る文字（行末・ASCII の英数字と `_` 以外。区切り・空白・記号・全角の句読点・日本語）か。
 * 英数字が続く形（`abc"def"`）は、引用符を値の途中として連結する（シェルの語）。
 */
function isAfterClosingQuoteCode(code: number): boolean {
  return Number.isNaN(code) || !isWordChar(code);
}

/** 位置 `lf` の改行（LF）が、奇数個のバックスラッシュ + `\r?\n` の行継続か。 */
function endsWithLineContinuation(text: string, lf: number): boolean {
  let j = lf - 1;
  if (text.charCodeAt(j) === 13) j -= 1;
  let count = 0;
  while (j >= 0 && text.charCodeAt(j) === 92) {
    count += 1;
    j -= 1;
  }
  return count % 2 === 1;
}

/** 位置 `quoteAt` の引用符の直前の識別子（キー走査が読む名前）が、秘密キーの名前か。 */
function closesSensitiveKey(text: string, quoteAt: number): boolean {
  let k = quoteAt;
  while (k > 0 && isIdentChar(text.charCodeAt(k - 1))) k -= 1;
  return k < quoteAt && isSensitiveTextKey(text.slice(k, quoteAt));
}

/**
 * 各位置を**囲む**引用区画（開きの引用符がその位置より前にあり、同じ行の中で閉じるもの）の、閉じ引用符の位置（なければ -1）。行の先頭から 1 回だけ左から右へ読み、
 * 開いている区画の種類（`"` / `'`）と開きのバックスラッシュの個数（深さ）を追う。開いている区画の中の別の種類の引用符・深さの違う引用符は、内容として読む
 * （`cmd --quote '"' --password abc` の `'"'` の `"` は区画を開かない）。閉じは、同じ種類で、直前のバックスラッシュの個数が `isMatchingCloserRun` を満たす引用符。
 * 改行で区画を捨てる（行をまたいで閉じる区画は、囲むものとして扱わない）。区画ごとに中の位置を 1 回だけ埋めるので、線形時間（AO-027 独立レビュー R3）。
 * 値の読み（`createWordReader`）は、囲まれた位置から始まるとき、その閉じ引用符で終える（直後が何であっても。`["--password=abc", "--verbose"]` の `abc` の直後）。
 */
function quoteEnclosures(text: string): Int32Array {
  const n = text.length;
  const closers = new Int32Array(n).fill(-1);
  let openKind = 0;
  let openRun = 0;
  let openAt = -1;
  let i = 0;
  while (i < n) {
    const code = text.charCodeAt(i);
    if (code === 10) {
      // 区画の中の行継続（行末のバックスラッシュ + 改行。CRLF も）は、区画が次の行へ続く。そのほかの改行は、区画を捨てる（対のない引用符が、あとの行すべてに影響しない）
      if (openAt === -1 || !endsWithLineContinuation(text, i)) openAt = -1;
      i += 1;
      continue;
    }
    let quoteAt = -1;
    let run = 0;
    if (code === 92) {
      const bs = backslashRunEnd(text, i);
      const next = text.charCodeAt(bs);
      if (next === 34 || next === 39) {
        quoteAt = bs;
        run = bs - i;
      } else {
        i = bs;
        continue;
      }
    } else if (code === 34 || code === 39) {
      quoteAt = i;
    } else {
      i += 1;
      continue;
    }
    const quote = text.charCodeAt(quoteAt);
    if (openAt === -1) {
      // 秘密キーの名前の直後で、`:` の直前の引用符（`secret": x` のキーの閉じ引用符。開きが行の途中で切れている）は、区画を開かない（実際のキー候補と照合する。`a":b"` の `a"` は開き）
      if (run === 0 && i > 0 && isWordChar(text.charCodeAt(i - 1)) && text.charCodeAt(quoteAt + 1) === 58 && closesSensitiveKey(text, i)) {
        i = quoteAt + 1;
        continue;
      }
      openKind = quote;
      openRun = run;
      openAt = quoteAt;
    } else if (quote === openKind && isMatchingCloserRun(run, openRun)) {
      // 閉じ引用符の直前のバックスラッシュの列は、区画の外（その位置から始まる値は、区画の閉じから始まる値）
      for (let k = openAt + 1; k < quoteAt - run; k += 1) closers[k] = quoteAt;
      openAt = -1;
    }
    i = quoteAt + 1;
  }
  return closers;
}

/**
 * 引用区画の中身（引用符を除く）が、キー走査（`scanKeyValueRanges`）が引用付きのキーとして読める名前（先頭が英字・`_`、続きが英数字・`_`・`.`・`-`。バックスラッシュ 1 個を先頭に許す）で、
 * かつ秘密キーか。値の読みが、引用区画の直後の `:` をキーと値の区切りとして値を終えてよいかの判定で、キー走査と同じ文法・同じ関数を使う
 * （記号・空白を含む名前や、伏せ済みの `[REDACTED]` は、キー走査が回収しないので、区切りとしない。AO-027 独立レビュー R3-H2）。
 */
function isScannerKeyContent(content: string): boolean {
  let k = content.charCodeAt(0) === 92 ? 1 : 0;
  if (k >= content.length || !isIdentStart(content.charCodeAt(k))) return false;
  for (k += 1; k < content.length; k += 1) if (!isIdentChar(content.charCodeAt(k))) return false;
  return isSensitiveTextKey(content);
}

/** 値の読み方。`read` が値の終端（排他的）を返し、`segments` は引用符の区画を 1 つ以上読んだか。 */
type WordReader = {
  segments: boolean;
  /** 直前の `read` で、値の先頭の引用区画が閉じていたときの、その区画の終端（なければ -1）。値の閉じ引用符（`closer`）は、この区画の閉じ引用符。 */
  leadingEnd: number;
  /** 直前の `read` で、引用区画を連結する前の値の終端（先頭の引用区画の終端、または最初の引用符の手前。連結がなければ値の終端）。 */
  coreEnd: number;
  read: (from: number, mode: WordMode, unclosedLeading: 'end' | 'none') => number;
  /** 読みの費用の上限の残り（`read` の呼び出しごとに、読んだ量だけ減る。0 以下なら、値を短く切らず、入力の終わりまでを値とする）。 */
  budgetLeft: () => number;
};

/**
 * 値（区画の連続）の読み方（AO-027 の値の文法）。秘密キー・認証スキーム・コマンドライン引数の値は、すべてここで終端を決める。
 * - 未引用の区画は ASCII の空白（`isIfsCode`）で終わる。キー・スキームの値は、さらに構造の記号で終わる。
 * - 引用符（`"` / `'` / エスケープした `\"`）が開いて閉じるなら、1 つの引用区画として読み、その前後に空白なしで続く文字・区画も同じ値とする（連結）。
 *   キー・スキームの値で、引用符の直前に未引用の文字があり、同じ行の同じ引用符の開きが奇数個あって、直後が区切り・空白・行末のとき
 *   （行の中の文字列を閉じる引用符）は、連結せずにそこで終える。
 * - キー・スキームの値の先頭の引用符が閉じないときは、`unclosedLeading` が `end` なら入力の終わりまで、`none` なら値なし（`from`）。値の途中で閉じない引用符は、
 *   キー・スキームの値ではそこ（直前のバックスラッシュは含める）で終える。コマンドライン引数の閉じない引用符は、位置を問わずただの文字（空白で終わる語）。
 * - バックスラッシュの連なりに続く空白（空白・タブ・LF・CR・Unicode 空白等）は、個数にかかわらずエスケープされた空白として値に含める。LF・CR は行継続で、続く空白・タブも読み飛ばす。
 *   `\n` `\t` ` ` 等の JSON エスケープ空白は終端。
 * 引用区画を読む費用は入力長の定数倍までに抑える（超えたら、値の途中の引用符から入力の終わりまでを値とする。2 乗時間を避ける）。同じ語の中の読みは、引用区画の外から始まるものに限り使い回す。
 */
/** 値の読み（引用区画を含む語）に許す走査量の、入力長に対する倍率と下限。使い切ったら、値の途中の引用符から入力の終わりまでを値とする（短く切って秘密値を残さない）。 */
const WORD_SCAN_BUDGET_FACTOR = 8;
const WORD_SCAN_BUDGET_FLOOR = 4096;

function createWordReader(text: string, facts: QuoteFacts, initialBudget: number = WORD_SCAN_BUDGET_FACTOR * text.length + WORD_SCAN_BUDGET_FLOOR): WordReader {
  const n = text.length;
  // `initialBudget` は、費用の上限の境界の分岐を検査するための引数（既定は入力長の 8 倍 + 4096。公開の処理は既定のまま使う）
  let budget = initialBudget;
  let enclosures: Int32Array | undefined;
  /** 位置 `pos` を囲む引用区画の閉じ引用符の位置（なければ -1）。 */
  const enclosureOf = (pos: number): number => (enclosures ??= quoteEnclosures(text))[pos] ?? -1;

  type Scan = { end: number; segments: boolean; leadingEnd: number; coreEnd: number; sawEscaped: boolean; special: boolean; spans: number[]; moreSpans: number[][] };

  /** 引用区画 `[start, end)` の中身（開きと閉じの引用符を除く）。バックスラッシュの列は、先頭から 1 回・閉じ引用符から逆向きに 1 回だけ数える（正規表現の後戻りで 2 乗時間にならない）。 */
  const segmentContent = (start: number, end: number): string => {
    let a = start;
    while (a < end && text.charCodeAt(a) === 92) a += 1;
    a += 1;
    let b = end - 1;
    if (b <= a) return '';
    while (b > a && text.charCodeAt(b - 1) === 92) b -= 1;
    return text.slice(a, b);
  };

  /** 閉じ引用符の探し方 `tier` で 1 回読む。`bound` は、値を囲む引用区画の閉じ引用符の扱い（`word` の統合読みだけが使う）: `bounded` はそこで打ち切る、`free` は区画がないものとして読む、`through` は閉じを区画の閉じとして読み飛ばし、その後ろをシェルの語として読み続ける。 */
  const scan = (from: number, mode: WordMode, unclosedLeading: 'end' | 'none', tier: QuoteTier, bound: 'bounded' | 'free' | 'through' = 'bounded'): Scan => {
    // `word`（閉じ引用符の後ろの語。空白だけで終わるシェルの語）は、閉じない先頭の引用符をただの文字として読む
    const cliLike = mode === 'word';
    const result: Scan = { end: from, segments: false, leadingEnd: -1, coreEnd: -1, sawEscaped: false, special: false, spans: [], moreSpans: [] };
    let i = from;
    let segmentEnd = -1;
    let segmentStart = -1;
    // 値の先頭が、同じ行で閉じる引用区画の中にあるとき（`["--password=abc", "--verbose"]` の `abc`）、値はその区画の閉じ引用符で終わる（直後が何であっても）
    let limit = bound === 'free' ? -1 : enclosureOf(from);
    while (i < n) {
      const code = text.charCodeAt(i);
      if (isIfsCode(code) || (mode === 'key' && isKeyStopCode(code)) || (mode === 'scheme' && isSchemeStopCode(code))) break;
      // 引用区画の直後の `:` が空白・引用符・行末の前にあるときは、JSON のキーと値の区切り（`"password": "x"` のキーの引用符の直後）として終える。
      // 引用区画の中身が秘密キーの名前のときに限る（そのキーの値は、キーの規則が別に集める）。そうでなければ、`password="one":"two"` のように連結した値の続き
      if (code === 58 && i === segmentEnd && !cliLike) {
        const after = text.charCodeAt(i + 1);
        if ((Number.isNaN(after) || isIfsCode(after) || after === 34 || after === 39 || after === 92) && isScannerKeyContent(segmentContent(segmentStart, segmentEnd))) break;
      }
      let quoteAt = -1;
      if (code === 92) {
        const bs = backslashRunEnd(text, i);
        if (bs >= n) {
          i = bs;
          break;
        }
        const next = text.charCodeAt(bs);
        if (next === 34 || next === 39) {
          quoteAt = bs;
          result.sawEscaped = true;
        } else if (mode === 'key' && matchEscapedSpace(text, i) !== -1) break;
        else if (next === 10 || next === 13) {
          // 行継続（バックスラッシュ + 改行）: 値は行末で終える（AO-027 の範囲は行末を越えない。行をまたぐ値は #64。R10 の裁定）
          i = bs;
          break;
        } else if (isGapCode(next)) {
          i = bs + 1;
          continue;
        } else {
          i = bs + 1;
          continue;
        }
      } else if (code === 34 || code === 39) {
        quoteAt = i;
      } else {
        i += 1;
        continue;
      }
      // 引用符（`i` から `quoteAt` までがバックスラッシュ）
      if (quoteAt === limit) {
        if (bound === 'through') {
          // 区画の閉じ引用符を読み飛ばし、その後ろは区画の外のシェルの語
          i = quoteAt + 1;
          limit = -1;
          continue;
        }
        // 値を囲む引用区画の閉じ引用符（直前のバックスラッシュは値に含める。旧実装と同じで、閉じ引用符を消費したことを `settleRanges` が判定する）
        i = quoteAt;
        break;
      }
      const leading = i === from;
      if (!leading && budget <= 0) {
        // 引用区画を読む費用の上限を超えた: 値を短く切らず、安全側で入力の終わりまでを値とする（秘密値の範囲を短縮しない。引用符は行をまたいで対になるため、行末では切らない）
        i = n;
        result.special = true;
        break;
      }
      let quotedEnd = matchQuotedAt(text, i, facts, tier);
      // エスケープした引用符として閉じないときは、バックスラッシュをただの文字として、引用符を通常の引用符として読む（どちらの読み方でも値に含める）。
      // コマンドライン引数（シェルの語）では、奇数個のバックスラッシュのあとの引用符は、リテラルの引用符（開きにしない。`abc\"def"one CANARY"` の `"one CANARY"` が引用区画）
      let spanStart = i;
      if (quotedEnd === -1 && quoteAt !== i) {
        quotedEnd = matchQuotedAt(text, quoteAt, facts);
        spanStart = quoteAt;
      }
      // 値が引用区画の中から始まるとき（キー・スキーム・閉じ引用符の後ろの語）、確定した区画の閉じ引用符を越えて、次の行の引用符と対になる区画は読まない（`args="--password=don't"` + 改行 + `name='KEEP'`。先頭の区画を除く）
      // スキームの値は、区画と別の種類の引用符（`"` の中の `'`）だけを対象にする（同じ種類の引用符は、区画の閉じにも開きにも読める。`Cookie:"""Bearer\tZQ\""` + 改行 + `dZQ"` の PR #60 の持ち越しの入力を、従来どおり読む）
      if (quotedEnd > limit && limit !== -1 && !leading && (mode !== 'scheme' || text.charCodeAt(quoteAt) !== text.charCodeAt(limit))) quotedEnd = -1;
      if (quotedEnd !== -1) {
        result.segments = true;
        result.spans.push(spanStart, quotedEnd);
        if (leading) result.leadingEnd = quotedEnd;
        if (result.coreEnd === -1) result.coreEnd = leading ? quotedEnd : i;
        i = quotedEnd;
        segmentEnd = quotedEnd;
        segmentStart = spanStart;
        continue;
      }
      if (leading && mode !== 'word') {
        result.end = unclosedLeading === 'end' ? n : from;
        result.coreEnd = result.end;
        result.special = true;
        return result;
      }
      // 値の途中で閉じない引用符。直後が英数字・`_` 以外なら、キー・スキームの値は引用符の手前（直前のバックスラッシュは値に含める。旧実装と同じで、閉じ引用符を消費したことを `settleRanges` が判定する）で終える。
      // そうでなければ（`abc"def` / `abc\"def`）ただの文字として続ける（コマンドライン引数は、位置を問わずただの文字）
      if (!cliLike && isAfterClosingQuoteCode(text.charCodeAt(quoteAt + 1))) {
        i = quoteAt;
        break;
      }
      // 引用区画の中にある語（`word`）の閉じない引用符（`{"cmd":"x abc\" CANARY"}` の `\"`）は、区画の終わりまでを値とする（閉じ引用符の後ろを、閉じない引用符のあとの語として残さない）
      if (cliLike && limit > quoteAt && bound === 'bounded') {
        i = limit;
        break;
      }
      i = quoteAt + 1;
      continue;
    }
    result.end = i;
    if (result.coreEnd === -1) result.coreEnd = i;
    return result;
  };

  /**
   * 1 回の読み。引用値の閉じ引用符の後ろの語（`word`。`settleRanges` の延長だけが使う）が、同じ行で閉じる引用区画の中から始まるときは、
   * 同じ引用符が「外側の区画の閉じ」とも「シェルの引用の開き」とも読める。この曖昧さは、**両方の読みの範囲を統合する**（漏れより伏せすぎを選ぶ。AO-027 独立レビュー R4 の裁定）:
   * 区画の閉じで打ち切る読みと、区画がないものとして読む読み（`free`）・閉じを区画の閉じとして読み飛ばして続ける読み（`through`）のうち、最も長いものを採る。
   * 区画の外から始まるとき（曖昧でないとき）は、シェルの語としての読みだけ。**コマンドライン引数の値の読みには使わない**（AO-029 / #64 まで、base main と同じ）。
   */
  const scanWord = (from: number, mode: WordMode, unclosedLeading: 'end' | 'none', tier: QuoteTier): Scan => {
    const bounded = scan(from, mode, unclosedLeading, tier);
    if (mode !== 'word' || enclosureOf(from) === -1) return bounded;
    const merged: Scan = { ...bounded, moreSpans: [] };
    for (const bound of ['free', 'through'] as const) {
      const shell = scan(from, mode, unclosedLeading, tier, bound);
      merged.moreSpans.push(shell.spans);
      if (shell.end <= merged.end) continue;
      merged.end = shell.end;
      merged.segments ||= shell.segments;
      if (merged.leadingEnd === -1) merged.leadingEnd = shell.leadingEnd;
      merged.sawEscaped ||= shell.sawEscaped;
      merged.special ||= shell.special;
    }
    return merged;
  };

  /** 引用符（`"` `'`）・バックスラッシュを含まない語の終端（`from` から、ASCII の空白・構造の記号まで）。途中に引用符・バックスラッシュがあれば -1（通常の読みへ）。 */
  const quoteFreeWordEnd = (from: number, mode: 'key' | 'scheme'): number => {
    let i = from;
    while (i < n) {
      const code = text.charCodeAt(i);
      if (isIfsCode(code) || (mode === 'key' ? isKeyStopCode(code) : isSchemeStopCode(code))) return i;
      if (code === 34 || code === 39 || code === 92) return -1;
      i += 1;
    }
    return i;
  };

  /** 昇順の区画 `[開始, 終了, …]`（平らな配列）のどれかに、位置 `pos` が含まれるか。 */
  const insideSpans = (spans: readonly number[], pos: number): boolean => {
    let lo = 0;
    let hi = spans.length / 2 - 1;
    let found = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (spans[mid * 2]! <= pos) {
        found = mid;
        lo = mid + 1;
      } else hi = mid - 1;
    }
    return found !== -1 && pos < spans[found * 2 + 1]!;
  };

  /** 昇順の区画のうち、開始が `pos` 以上の最初のものの添字（なければ区画の数）。 */
  const spanLowerBound = (spans: readonly number[], pos: number): number => {
    let lo = 0;
    let hi = spans.length / 2;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (spans[mid * 2]! >= pos) hi = mid;
      else lo = mid + 1;
    }
    return lo;
  };

  /** 昇順の区画のうち、位置 `pos` で始まるものの添字（なければ -1）。 */
  const spanIndexAt = (spans: readonly number[], pos: number): number => {
    let lo = 0;
    let hi = spans.length / 2 - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const start = spans[mid * 2]!;
      if (start === pos) return mid;
      if (start < pos) lo = mid + 1;
      else hi = mid - 1;
    }
    return -1;
  };

  /** 昇順の区画のどれかが、位置 `pos` で終わるか。 */
  const spanEndsAt = (spans: readonly number[], pos: number): boolean => {
    let lo = 0;
    let hi = spans.length / 2 - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const end = spans[mid * 2 + 1]!;
      if (end === pos) return true;
      if (end < pos) lo = mid + 1;
      else hi = mid - 1;
    }
    return false;
  };

  // 語の途中から読んでも、引用区画の外から始めれば終端が同じ（`Bearer　a` + `Bearer　a` + … の空白なしの連続で、スキームごとに末尾まで読んで 2 乗時間になるのを避ける）。
  // 直前の読みの語（終端と、読み方ごとの引用区画の一覧）を覚えて、その語の引用区画の外から始まる読みに使う。語の先頭が引用符・バックスラッシュ・`:` のときは使わない
  /** 引用符を含まない語の読み（`Run.limit`）。値を囲む区画に依存しないので、どの区画の中の読みにも使い回せる。 */
const QUOTE_FREE_RUN = -2;

type Run = { from: number; to: number; firstSegment: number; limit: number; spanLists: number[][] };
  const runs: Record<WordMode, Run | undefined> = { key: undefined, scheme: undefined, word: undefined };
  const reader: WordReader = {
    segments: false,
    leadingEnd: -1,
    coreEnd: -1,
    budgetLeft: () => budget,
    read(from, mode, unclosedLeading) {
      const first = text.charCodeAt(from);
      // 使い回せる読み: 引用区画の外から始まる読み、または直前の読みの引用区画の先頭から始まる読み（先頭の引用区画の読みは、途中の区画と同じ）。
      // 引用符・バックスラッシュの連なり + 引用符から始まるのに、直前の読みの区画の先頭でない読みは、その引用符が開きになるので使い回さない
      let quoteStart = first === 34 || first === 39;
      if (!quoteStart && first === 92) {
        const quote = text.charCodeAt(backslashRunEnd(text, from));
        quoteStart = quote === 34 || quote === 39;
      }
      const run = runs[mode];
      let leadingSpanEnd = -1;
      if (run !== undefined && from >= run.from && from < run.to) {
        for (const spans of run.spanLists) {
          const at = spanIndexAt(spans, from);
          if (at !== -1) {
            leadingSpanEnd = spans[at * 2 + 1]!;
            break;
          }
        }
      }
      if (
        run !== undefined &&
        from >= run.from &&
        from < run.to &&
        // 値を囲む引用区画が同じ（閉じ引用符で終わる読みを、別の区画の中の読みに使い回さない）
        (run.limit === QUOTE_FREE_RUN || run.limit === enclosureOf(from)) &&
        (quoteStart ? leadingSpanEnd !== -1 : !run.spanLists.some((spans) => insideSpans(spans, from))) &&
        // 引用区画の直後の `:` から始まる読みは、元の読みの `:` の規則（引用区画の直後）と違う
        !(first === 58 && run.spanLists.some((spans) => spanEndsAt(spans, from)))
      ) {
        // 位置 `from` 以降で最初に始まる引用区画（昇順の区画の下限を二分探索で求める。区画が多い語で、読みごとに先頭から探して 2 乗時間にならない）
        let firstAfter = -1;
        for (const spans of run.spanLists) {
          const at = spanLowerBound(spans, from);
          if (at * 2 < spans.length) firstAfter = firstAfter === -1 ? spans[at * 2]! : Math.min(firstAfter, spans[at * 2]!);
        }
        reader.segments = firstAfter !== -1;
        reader.leadingEnd = leadingSpanEnd;
        reader.coreEnd = leadingSpanEnd !== -1 ? leadingSpanEnd : firstAfter === -1 ? run.to : firstAfter;
        return run.to;
      }
      // 読みの費用の上限を使い切ったら、値を短く切らず、入力の終わりまでを値とする（引用区画の有無を問わない。2 乗時間を避ける）
      if (budget <= 0) {
        reader.segments = false;
        reader.leadingEnd = -1;
        reader.coreEnd = n;
        return n;
      }
      // 引用符・バックスラッシュを含まない語（`token=abcdefghij1234` の値）は、区画の字句解析・引用区画の探索なしに、終端を決める（読みの定数倍の費用を、base の範囲と二重に払わない）
      if (mode !== 'word') {
        const end = quoteFreeWordEnd(from, mode);
        if (end !== -1) {
          reader.segments = false;
          reader.leadingEnd = -1;
          reader.coreEnd = end;
          budget -= end - from + 1;
          if (end > from) runs[mode] = { from, to: end, firstSegment: -1, limit: QUOTE_FREE_RUN, spanLists: [] };
          return end;
        }
      }
      let best = scanWord(from, mode, unclosedLeading, 'exact');
      const spanLists = [best.spans, ...best.moreSpans];
      let special = best.special;
      // エスケープ引用符があるときは、旧実装の閉じ引用符の探し方（秘密キーの値は `suffix`、そのほかは `first`）でも読み、長いほうを値とする
      // （引用符のエスケープの深さが混在する入力で、どちらの区画の切り方でも値を残さない。AO-027）
      if (best.sawEscaped) {
        const legacy = scanWord(from, mode, unclosedLeading, mode === 'key' ? 'suffix' : 'first');
        spanLists.push(legacy.spans, ...legacy.moreSpans);
        special ||= legacy.special;
        if (legacy.end > best.end) best = legacy;
      }
      reader.segments = best.segments;
      reader.leadingEnd = best.leadingEnd;
      reader.coreEnd = best.coreEnd;
      budget -= best.end - from + 1;
      if (!special && best.end > from) runs[mode] = { from, to: best.end, firstSegment: -1, limit: enclosureOf(from), spanLists };
      return best.end;
    },
  };
  return reader;
}

/** `\r?\n[ \t]+`（折り返し継続行の先頭）が `i` から始まるなら、その直後の位置を返す。なければ -1。 */
function foldEndAt(text: string, i: number): number {
  let k = i;
  if (text.charCodeAt(k) === 13) k += 1;
  if (text.charCodeAt(k) !== 10) return -1;
  k += 1;
  const blank = k;
  while (k < text.length && (text.charCodeAt(k) === 32 || text.charCodeAt(k) === 9)) k += 1;
  return k > blank ? k : -1;
}

/** 行末（CR / LF）または入力の終わりまで、引用符付きの値（改行を含みうる）を 1 つのまとまりとして読み進める。 */
function skipHeaderItems(text: string, from: number, facts: QuoteFacts, tier: QuoteTier): number {
  const n = text.length;
  let i = from;
  while (i < n) {
    const code = text.charCodeAt(i);
    if (code === 13 || code === 10) break;
    if (code === 92 || code === 34 || code === 39) {
      const quotedEnd = matchQuotedAt(text, i, facts, tier);
      if (quotedEnd !== -1) {
        i = quotedEnd;
        continue;
      }
      // 閉じない引用符の列は、連続するバックスラッシュを 1 つずつ試さず、まとめて読み飛ばす（どの位置から試しても結果は同じ）
      i = code === 92 ? backslashRunEnd(text, i) : i + 1;
      continue;
    }
    i += 1;
  }
  return i;
}

/**
 * ヘッダー値の終端（排他的）。引用符付き複数行（行中埋め込み含む）・多重エスケープ引用符・折り返し継続行（RFC 7230 obs-fold）を一括で消費する。
 * 引用符が閉じていない場合は行末まで安全に消費する（HIGH-1）。値が空なら `from` を返す。入力長に対して線形時間で終わる（MEDIUM-1）。
 */
function readHeaderValueEnd(text: string, from: number, facts: QuoteFacts, continuation = false): number {
  const exact = readHeaderValueEndWith(text, from, facts, 'exact', continuation);
  // 引用符のエスケープの深さが混在する入力では、旧実装の閉じ引用符の探し方（`first`）で区切った値の続きも読み、長いほうを値とする（AO-027）
  return facts.lastBackslashedQuote === -1 ? exact : Math.max(exact, readHeaderValueEndWith(text, from, facts, 'first', continuation));
}

/** `continuation` が真なら、`from` が行末で値が空でも、続く折り返し継続行は値に含める（閉じ引用符の後ろを読み続ける `settleRanges` が使う）。 */
function readHeaderValueEndWith(text: string, from: number, facts: QuoteFacts, tier: QuoteTier, continuation: boolean): number {
  let i = skipHeaderItems(text, from, facts, tier);
  if (i === from && !continuation) return from;
  for (let fold = foldEndAt(text, i); fold !== -1; fold = foldEndAt(text, i)) i = skipHeaderItems(text, fold, facts, tier);
  return i;
}

/**
 * ヘッダーの接頭辞（名前・コロンと空白・折り返し）に一致した位置から値を探す。値が空のときは、正規表現の後戻りと同じ順で
 * 空白・タブ 1 文字を値の先頭として読み直す（折り返しの空白が 2 文字以上ならその最後の 1 文字、なければコロンの後の空白の最後の 1 文字）。
 * 値がなければ null。`valueStart` は伏せ字化する範囲の始まり。
 */
function headerValueRange(text: string, nameStart: number, name: string, colonPart: string, foldPart: string, facts: QuoteFacts): { valueStart: number; valueEnd: number } | null {
  const afterPrefix = nameStart + name.length + colonPart.length + foldPart.length;
  const end = readHeaderValueEnd(text, afterPrefix, facts);
  if (end > afterPrefix) return { valueStart: afterPrefix, valueEnd: end };
  const isBlank = (code: number): boolean => code === 32 || code === 9;
  const retry =
    foldPart.length >= 2 && isBlank(foldPart.charCodeAt(foldPart.length - 2))
      ? afterPrefix - 1
      : isBlank(colonPart.charCodeAt(colonPart.length - 1))
        ? nameStart + name.length + colonPart.length - 1
        : -1;
  return retry === -1 ? null : { valueStart: retry, valueEnd: readHeaderValueEnd(text, retry, facts) };
}

/** 秘密キーの値の範囲を集める（値の終端から続ける走査と、値の先頭から続ける走査の両方）。 */
function collectKeyValueRanges(text: string, ranges: SecretRange[], reader: WordReader, skipInertNested = true, report?: { replayed: boolean; charge: number; leftBefore: number }): void {
  // 同じキー名の判定（小文字化・正規化・部分一致）は、2 回の走査で使い回す。結果は呼出しの外に残さない
  const verdicts = new Map<string, boolean>();
  // 直前に判定した 2 つの語と同じ語（同じキーが並ぶ入力・`Basic` と `[REDACTED]` が交互に並ぶ入力）は、語を切り出さず、判定の表も引かない
  let lastWord = '';
  let lastVerdict = false;
  let previousWord = '';
  let previousVerdict = false;
  const isSensitive = (start: number, end: number): boolean => {
    const length = end - start;
    if (length === lastWord.length && end > start && text.startsWith(lastWord, start)) return lastVerdict;
    if (length === previousWord.length && end > start && text.startsWith(previousWord, start)) {
      // 古いほうの語に当たった: 順番を入れ替える（次も同じ語なら、先に比べる）
      const word = previousWord;
      const verdict = previousVerdict;
      previousWord = lastWord;
      previousVerdict = lastVerdict;
      lastWord = word;
      lastVerdict = verdict;
      return verdict;
    }
    const key = text.slice(start, end);
    let verdict = verdicts.get(key);
    if (verdict === undefined) {
      verdict = isSensitiveTextKey(key);
      verdicts.set(key, verdict);
    }
    previousWord = lastWord;
    previousVerdict = lastVerdict;
    lastWord = key;
    lastVerdict = verdict;
    return verdict;
  };
  // 値を 1 つも読まなかったなら、値の先頭から続ける走査も同じ結果（範囲なし）になるため行わない
  const first = ranges.length;
  const trace: KeyValueTrace = { inert: true, reads: [], charge: 0 };
  if (!scanKeyValueRanges(text, ranges, reader, isSensitive, false, trace)) return;
  // 読んだ値のどれにも、値の先頭から続ける走査でだけ見つかる範囲がなく（`isInertValueRegion`）、読みの費用の上限（`reader` が走査の間で共有する）を使い切らない（読みの結果が変わらない）なら、
  // その走査は、同じ範囲を重ねて追加し、同じ位置の読みを同じ順に繰り返すだけ。走査せずに、同じ読みを呼んで（費用と読みの再利用の状態を同じにして）、同じ範囲（同じ順序・同じ内容の別のオブジェクト）を足す
  if (report !== undefined) {
    report.charge = trace.charge;
    report.leftBefore = reader.budgetLeft();
  }
  if (skipInertNested && trace.inert && reader.budgetLeft() > trace.charge) {
    if (report !== undefined) report.replayed = true;
    for (const from of trace.reads) reader.read(from, 'key', 'end');
    const last = ranges.length;
    for (let k = first; k < last; k += 1) {
      const range = ranges[k]!;
      ranges.push({ start: range.start, end: range.end, kind: range.kind, closer: range.closer, core: range.core, origin: range.origin });
    }
    return;
  }
  scanKeyValueRanges(text, ranges, reader, isSensitive, true);
}

/**
 * 検査用（テストが使う）: キー・値の範囲を、`nested` の走査を省く最適化（`skipInertNested`）の有無で集める。省いても、範囲（同じ順序・同じ内容）と読みの費用の残りが変わらないことを確かめるために公開している。
 * `initialBudget` は読みの費用の上限の初期値（境界の分岐の検査用。省略時は公開の処理と同じ）。`replayed` は、省く分岐を通ったか。`charge` / `leftBefore` は、その判定に使った値。
 */
export function collectKeyValueRangesForCheck(
  text: string,
  skipInertNested: boolean,
  initialBudget?: number,
): { ranges: Array<{ start: number; end: number; kind: string; closer: unknown; core: number | undefined; origin: number | undefined }>; budgetLeft: number; replayed: boolean; charge: number; leftBefore: number } {
  const reader = createWordReader(text, quoteFactsOf(text), initialBudget);
  const ranges: SecretRange[] = [];
  const report = { replayed: false, charge: 0, leftBefore: 0 };
  collectKeyValueRanges(text, ranges, reader, skipInertNested, report);
  return {
    ranges: ranges.map((range) => ({ start: range.start, end: range.end, kind: range.kind, closer: range.closer, core: range.core, origin: range.origin })),
    budgetLeft: reader.budgetLeft(),
    ...report,
  };
}

/** キーと値の区切り（`:` `=`）か。 */
function isKeySeparator(code: number): boolean {
  return code === 58 || code === 61;
}

/** ヘッダー値の内側に現れる、別のヘッダー名（`Authorization:` / `Proxy-Authorization:` / `Cookie:` / `Set-Cookie:`）と、その直後の空白。 */
const NESTED_HEADER_PREFIX = /(?:(?:proxy-)?authorization|(?:set-)?cookie)[ \t]*:[ \t]*/gi;

/**
 * ヘッダー値 `[valueStart, valueEnd)` の内側に別のヘッダー名が現れるとき、その内側のヘッダーの値の範囲（語の後ろから、外側の値の終端まで）を 1 つだけ加える（AO-027）。
 * 外側の値を読み飛ばして次を探すため、内側のヘッダーは別の範囲として集まらない。伏せる範囲そのものは外側と同じ（統合で消える）。
 * 引用値の内側に入ったヘッダー名の範囲が外側の閉じ引用符を覆う形を、`settleRanges` が判定するために使う。外側の閉じ引用符より後ろの語は対象にしない。
 */
function pushNestedHeaderRange(text: string, ranges: SecretRange[], valueStart: number, valueEnd: number, closer: QuoteCloser | undefined, origin: number): void {
  const limit = closer === undefined ? valueEnd : closer.start + closer.delim.length;
  NESTED_HEADER_PREFIX.lastIndex = valueStart;
  const m = NESTED_HEADER_PREFIX.exec(text);
  if (m === null || m.index >= limit || m.index + m[0].length >= valueEnd) return;
  // 内側のヘッダー名が、外側のヘッダーと別の行にあるときは、範囲を作らない（起点の行の外を覆わない。base の範囲に任せる）
  if (hasBreakBetween(text, origin, m.index + m[0].length)) return;
  ranges.push({ start: m.index + m[0].length, end: valueEnd, kind: 'plain', origin });
}

/** `Authorization:` / `Proxy-Authorization:` ヘッダーの値の範囲を集める（部分的に伏せ済みの値は再度伏せる。全体が伏せ済みなら対象外）。 */
function collectAuthHeaderRanges(text: string, facts: QuoteFacts, ranges: SecretRange[]): void {
  AUTH_HEADER_PREFIX.lastIndex = 0;
  for (let m = AUTH_HEADER_PREFIX.exec(text); m !== null; m = AUTH_HEADER_PREFIX.exec(text)) {
    const [, name = '', colonPart = '', foldPart = ''] = m;
    // 値が折り返された次の行から始まる（`Authorization:` + 改行 + 空白）ときは、折り返しの終端を走査せずに、範囲を作らず base に任せる（AO-027 の範囲は起点の行の外を覆わない。R11 の M1）。
    // 値の終端まで走査してから別の行と分かると、折り返しの連なりを範囲ごとに読み直して 2 乗時間になる（独立レビュー R12 の M1）
    if (foldPart !== '') continue;
    const range = headerValueRange(text, m.index, name, colonPart, foldPart, facts);
    // 値がヘッダー名と同じ行から始まらない（`Authorization:` + 改行 + 値）ときは、範囲を作らず base に任せる（AO-027 の範囲は起点の行の外を覆わない。R11 の M1）
    if (range === null || hasBreakBetween(text, m.index, range.valueStart)) {
      AUTH_HEADER_PREFIX.lastIndex = m.index + 1;
      continue;
    }
    AUTH_HEADER_PREFIX.lastIndex = range.valueEnd;
    const closer = trailingQuoteCloser(text, range.valueStart, range.valueEnd);
    pushRange(ranges, text, range.valueStart, range.valueEnd, true, { closer, origin: m.index });
    pushNestedHeaderRange(text, ranges, range.valueStart, range.valueEnd, closer, m.index);
  }
}

/** `[from, to)` に実際の改行（LF・CR）があるか。ヘッダーの値の開始位置が、ヘッダー名の行の外（折り返された次の行）にあるかの判定に使う。 */
function hasBreakBetween(text: string, from: number, to: number): boolean {
  for (let i = from; i < to; i += 1) {
    const code = text.charCodeAt(i);
    if (code === 10 || code === 13) return true;
  }
  return false;
}

/** `[start, end)` に、英数字または ASCII 以外の文字が 1 つでもあるか（`Token =` の `=` のような、記号だけの短い値を除くため）。 */
function hasWordChar(text: string, start: number, end: number): boolean {
  for (let i = start; i < end; i += 1) {
    const code = text.charCodeAt(i);
    if (isWordChar(code) || code >= 0x80) return true;
  }
  return false;
}

/**
 * `Bearer` / `Basic` / `Token` スキームの値の範囲を集める。引用符付き（複数行・多重エスケープ・小文字スキーム含む）・単独の値・
 * 改行で折り返された継続トークンが対象。未引用の `basic` / `token` 小文字は英文との衝突を避け、ヘッダー・秘密キーの規則が担う。
 * 値の位置に別のスキームがあり、そのスキームが値を持つ（その範囲が集まる）ときは、スキームの語自体は値として扱わない
 * （`Token Bearer abc` の `Bearer`）。ほかの規則（秘密キー・コマンドライン引数）の語は、値として扱ったうえで、それぞれの規則が自分の値の範囲を集める。
 */
function collectAuthSchemeRanges(text: string, ranges: SecretRange[], reader: WordReader): void {
  type SchemeMatch = { index: number; valueStart: number; valueEnd: number; covered: boolean; closer: QuoteCloser | undefined; core: number | undefined };
  // 一致は順に求め、直前の一致だけを手元の変数に持つ。値の位置に次のスキームが続く（`Token Bearer abc`）連なりだけ、配列にして後ろから決める
  // （一致ごとにオブジェクトを作らない。範囲は連なりごとに決めるので、範囲の追加順は変わるが、範囲は後で整列して統合するので結果は同じ）
  let hasPrev = false;
  let prevIndex = 0;
  let prevValueStart = 0;
  let prevValueEnd = -1;
  let prevCloser: QuoteCloser | undefined;
  let prevCore: number | undefined;
  let chain: SchemeMatch[] | undefined;
  /** 直前の一致で連なりが終わる。連なりの語を後ろから見る: 値の位置のスキームが値を持つ（covered）なら、手前のスキームはその語を値にしない。 */
  const closeChain = (): void => {
    if (chain === undefined) {
      if (prevValueEnd !== -1) pushRange(ranges, text, prevValueStart, prevValueEnd, false, { closer: prevCloser, core: prevCore, origin: prevIndex });
      return;
    }
    chain.push({ index: prevIndex, valueStart: prevValueStart, valueEnd: prevValueEnd, covered: false, closer: prevCloser, core: prevCore });
    for (let k = chain.length - 1; k >= 0; k -= 1) {
      const cur = chain[k]!;
      const next = chain[k + 1];
      const valueIsCoveredScheme = next !== undefined && next.index === cur.valueStart && next.covered;
      cur.covered = valueIsCoveredScheme || cur.valueEnd !== -1;
      if (!valueIsCoveredScheme && cur.valueEnd !== -1) pushRange(ranges, text, cur.valueStart, cur.valueEnd, false, { closer: cur.closer, core: cur.core, origin: cur.index });
    }
    chain = undefined;
  };
  // `AUTH_SCHEME_WORD`（`/(bearer|basic|token)(GAP+)/gi`）の一致を、一致オブジェクトを作らずに順に求める（`schemeWordLengthAt`。一致は重ならず、失敗した位置の次から続ける。正規表現と同じ）
  const textLength = text.length;
  for (let at = 0; at < textLength; ) {
    const first = text.charCodeAt(at) | 32;
    const length = first === 98 || first === 116 ? schemeWordLengthAt(text, at) : 0;
    if (length === 0) {
      at += 1;
      continue;
    }
    let gapEnd = at + length;
    while (gapEnd < textLength && isGapCode(text.charCodeAt(gapEnd))) gapEnd += 1;
    if (gapEnd === at + length) {
      at += 1;
      continue;
    }
    const valueStart = gapEnd;
    const unquotedScheme = isUnquotedAuthSchemeAt(text, at, length);
    let valueEnd = -1;
    let leadingEnd = -1;
    let coreEnd = -1;
    // 引用符で始まる値は、スキームを問わず対象にする。未引用の値は `Bearer` / `Basic` / `Token` に限り、1 文字から伏せる（AO-027）。閉じない引用符で始まる値は入力の終わりまで（小文字の `token` / `basic` も）
    if (startsQuotedValue(text, valueStart) || unquotedScheme) {
      // すでに伏せ字だけの値（前の回の出力 `Basic [REDACTED]`。直後が空白・改行・入力の終わり）は、読まずに終端を決める（値の読みを繰り返さない。独立レビュー R12 の M2）
      const markerEnd = valueStart + REDACTED.length;
      let end: number;
      if (text.startsWith(REDACTED, valueStart) && (markerEnd >= text.length || isIfsCode(text.charCodeAt(markerEnd)))) {
        end = markerEnd;
      } else {
        end = reader.read(valueStart, 'scheme', 'end');
        leadingEnd = reader.leadingEnd;
        coreEnd = reader.coreEnd;
      }
      if (end > valueStart && (end - valueStart >= 3 || startsQuotedValue(text, valueStart) || hasWordChar(text, valueStart, end))) valueEnd = end;
    }
    if (hasPrev) {
      if (at === prevValueStart) {
        // この語は、直前の語の値の位置にある（連なりが続く）
        (chain ??= []).push({ index: prevIndex, valueStart: prevValueStart, valueEnd: prevValueEnd, covered: false, closer: prevCloser, core: prevCore });
      } else {
        closeChain();
      }
    }
    hasPrev = true;
    prevIndex = at;
    prevValueStart = valueStart;
    prevValueEnd = valueEnd;
    prevCloser = valueEnd === -1 ? undefined : leadingCloser(text, valueStart, leadingEnd);
    prevCore = coreEnd === -1 ? undefined : coreEnd;
    at = gapEnd;
  }
  if (hasPrev) closeChain();
}

/**
 * `Cookie:` / `Set-Cookie:` ヘッダーの値の範囲を集める。引用符で囲まれた Cookie（`"Cookie: …"`）は閉じ引用符の手前までを値とし、
 * その中の `Cookie:` は別に読まない（閉じ引用符の外へ広げない）。未引用の Cookie は行末（引用内改行・折り返し継続行を含む）まで。
 */
function collectCookieRanges(text: string, facts: QuoteFacts, ranges: SecretRange[], conditional: ConditionalRange[]): void {
  const quotedSpans: Array<[number, number]> = [];
  for (const m of text.matchAll(QUOTED_INLINE_COOKIE)) {
    const [whole, quote = '', name = '', sep = '', value = ''] = m;
    const start = m.index + quote.length + name.length + sep.length;
    pushRange(ranges, text, start, start + value.length, true, { origin: m.index });
    quotedSpans.push([m.index, m.index + whole.length]);
    // 開き引用符がほかの範囲（`Basic \"\"Cookie:\"` の `\"\"`）に覆われるときは、引用符で囲まれた Cookie ではなく、引用符なしの Cookie として行末まで読む
    conditional.push({
      coverPos: m.index,
      make: () => {
        const unquoted = headerValueRange(text, m.index + quote.length, name, sep, '', facts);
        return unquoted === null || hasBreakBetween(text, m.index, unquoted.valueStart) || isFullyRedactedRange(text, unquoted.valueStart, unquoted.valueEnd) ? null : { start: unquoted.valueStart, end: unquoted.valueEnd, kind: 'plain', origin: m.index };
      },
    });
  }
  let span = 0;
  INLINE_COOKIE_PREFIX.lastIndex = 0;
  for (let m = INLINE_COOKIE_PREFIX.exec(text); m !== null; m = INLINE_COOKIE_PREFIX.exec(text)) {
    while (span < quotedSpans.length && quotedSpans[span]![1] <= m.index) span += 1;
    if (span < quotedSpans.length && quotedSpans[span]![0] <= m.index) continue;
    const [, name = '', colonPart = ''] = m;
    const range = headerValueRange(text, m.index, name, colonPart, '', facts);
    if (range === null || hasBreakBetween(text, m.index, range.valueStart)) {
      INLINE_COOKIE_PREFIX.lastIndex = m.index + 1;
      continue;
    }
    INLINE_COOKIE_PREFIX.lastIndex = range.valueEnd;
    const closer = trailingQuoteCloser(text, range.valueStart, range.valueEnd);
    pushRange(ranges, text, range.valueStart, range.valueEnd, true, { closer, origin: m.index });
    pushNestedHeaderRange(text, ranges, range.valueStart, range.valueEnd, closer, m.index);
  }
}

/** 昇順の配列 `values` のうち、`predicate` が真の最後の位置（なければ -1）。`predicate` は昇順に対して真から偽へ単調に変わるものに限る。 */
function lastIndexWhere(count: number, predicate: (index: number) => boolean): number {
  let lo = 0;
  let hi = count - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (predicate(mid)) {
      found = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return found;
}

/** 閉じ引用符を内側の範囲に消費された引用値の延長に使う、走査量の上限（入力長に対する倍率）。上限を超えたら、その入力の延長はやめる（2 乗時間を避ける）。 */
const CLOSER_SCAN_BUDGET_FACTOR = 4;
/** 1 つの範囲の延長を繰り返す回数の上限。 */
const CLOSER_STEPS_PER_RANGE = 8;

/**
 * 範囲の最終調整。ほかの規則の置換が先に引用符を消費した結果、あとの規則の範囲が延びる形を、原文の上で再現する
 * （順に置換する旧方式では起きていた。範囲を原文から集めて統合する方式では、各規則が自分の引用符の対応づけで範囲を決めるため、延びずに値の続きが残る）。
 * - 条件付きの範囲（`coverPos`）: 引用符で囲まれた Cookie の開き引用符がほかの範囲に覆われるときだけ、引用符なしの Cookie として行末まで読んだ範囲を加える。
 * - 閉じ引用符の消費（`closer`）: 引用値・ヘッダー値の内側から始まる別の範囲が閉じ引用符を覆うとき、その範囲の後ろの同じ引用符までを値に含める
 *   （ヘッダー値は、さらにその行末まで）。外側の範囲が内側を含むだけの形（閉じ引用符の外から始まる範囲）では延ばさない。
 */
function settleRanges(text: string, base: SecretRange[], conditional: ConditionalRange[], facts: QuoteFacts, reader: WordReader): SecretRange[] {
  const hasCloser = base.some((range) => range.closer !== undefined);
  if (conditional.length === 0 && !hasCloser) return base;

  const sorted = base.slice().sort((a, b) => a.start - b.start);
  const n = sorted.length;
  const prefixEnd = new Int32Array(n);
  let running = -1;
  for (let k = 0; k < n; k += 1) {
    running = Math.max(running, sorted[k]!.end);
    prefixEnd[k] = running;
  }
  const isCovered = (pos: number): boolean => {
    const idx = lastIndexWhere(n, (k) => sorted[k]!.start <= pos);
    return idx !== -1 && prefixEnd[idx]! > pos;
  };

  if (hasCloser) {
    // 区間の最大値を引く疎な表。`ends` は範囲の終端（延長前の値）。`reach` は、対になった閉じ引用符を持つ範囲では、その閉じ引用符の位置
    // （同じ閉じ引用符を共有する、対になった範囲 = 同じ引用の組は、その閉じ引用符を消費したとはみなさない。開きと閉じの形が違う範囲は、終端まで覆うとみなす）
    const buildTable = (values: Int32Array): ((lo: number, hi: number) => number) => {
      const levels: Int32Array[] = [values];
      for (let width = 1; width * 2 <= n; width *= 2) {
        const previous = levels[levels.length - 1]!;
        const next = new Int32Array(n - width * 2 + 1);
        for (let k = 0; k < next.length; k += 1) next[k] = Math.max(previous[k]!, previous[k + width]!);
        levels.push(next);
      }
      return (lo, hi) => {
        const level = 31 - Math.clz32(hi - lo + 1);
        const row = levels[level]!;
        return Math.max(row[lo]!, row[hi - (1 << level) + 1]!);
      };
    };
    // 表は、閉じ引用符の手前に別の範囲が始まる範囲があるときだけ作る（作る費用は範囲の数に比例し、多くの入力では不要）
    let tables: { maxCoreIn: (lo: number, hi: number) => number; maxReachIn: (lo: number, hi: number) => number } | undefined;
    const tablesOf = (): NonNullable<typeof tables> =>
      (tables ??= {
        maxCoreIn: buildTable(Int32Array.from(sorted, (range) => range.core ?? range.end)),
        maxReachIn: buildTable(Int32Array.from(sorted, (range) => (range.closer?.paired === true ? range.closer.start : range.end))),
      });
    let budget = CLOSER_SCAN_BUDGET_FACTOR * text.length;
    // 閉じ引用符の後ろの語の読みは、同じ語の途中から読んでも終端が同じとみなして使い回す（長い語で範囲ごとに読み直して 2 乗時間になるのを避ける。引用区画の内側の空白で、終端がより長くなるだけ）
    let wordFrom = -1;
    let wordTo = -1;
    const wordEndFrom = (pos: number): number => {
      if (pos >= wordFrom && pos < wordTo) return wordTo;
      wordFrom = pos;
      wordTo = reader.read(pos, 'word', 'none');
      return wordTo;
    };
    // 位置 `pos` 以降の、同じ種類の引用符（バックスラッシュの個数を問わない）の個数と、最後の位置。範囲を伸ばすときだけ作る接尾辞の和（入力長に比例し、種類ごとに 1 回だけ作る）
    const suffixQuotes = new Map<number, { counts: Int32Array; last: number }>();
    const quoteTable = (quote: number): { counts: Int32Array; last: number } => {
      let table = suffixQuotes.get(quote);
      if (table === undefined) {
        const counts = new Int32Array(text.length + 1);
        let last = -1;
        for (let k = text.length - 1; k >= 0; k -= 1) {
          const hit = text.charCodeAt(k) === quote;
          counts[k] = counts[k + 1]! + (hit ? 1 : 0);
          if (hit && last === -1) last = k;
        }
        table = { counts, last };
        suffixQuotes.set(quote, table);
      }
      return table;
    };
    const remainingQuoteCount = (pos: number, quote: number): number => quoteTable(quote).counts[Math.min(pos, text.length)]!;
    // 対のない引用符の後ろの読みは、種類ごとに最後の引用符の位置が決まっているので、範囲ごとに読み直さず 1 回だけ読む（ヘッダー値の読みを範囲ごとに繰り返して 2 乗時間になるのを避ける。AO-027 独立レビュー R4-H3）
    const unpairedHeaderEnds = new Map<number, number>();
    const unpairedHeaderEnd = (kind: number, lastQuote: number): number => {
      let end = unpairedHeaderEnds.get(kind);
      if (end === undefined) {
        end = readHeaderValueEnd(text, lastQuote + 1, facts, true);
        unpairedHeaderEnds.set(kind, end);
        budget -= end - lastQuote;
      }
      return end;
    };
    const unpairedWordEnds = new Map<number, number>();
    const unpairedWordEnd = (kind: number, lastQuote: number): number => {
      let end = unpairedWordEnds.get(kind);
      if (end === undefined) {
        end = wordEndFrom(lastQuote + 1);
        unpairedWordEnds.set(kind, end);
      }
      return end;
    };
    for (const range of sorted) {
      for (let step = 0; step < CLOSER_STEPS_PER_RANGE && range.closer !== undefined && budget > 0; step += 1) {
        const closer = range.closer;
        const closeEnd = closer.start + closer.delim.length;
        const lo = lastIndexWhere(n, (k) => sorted[k]!.start <= range.start) + 1;
        const hi = lastIndexWhere(n, (k) => sorted[k]!.start < closeEnd);
        if (lo > hi) break;
        // 内側から始まる範囲が閉じ引用符のどの部分にも重ならなければ、閉じは決まっている
        const { maxCoreIn, maxReachIn } = tablesOf();
        if (maxReachIn(lo, hi) <= closer.start) break;
        // 重なるなら、この引用は閉じていないものとして、同じ種類の引用符（バックスラッシュの個数を問わない）が次に現れる位置まで読む（AO-027）
        const from = Math.max(maxCoreIn(lo, hi), closeEnd);
        // 同じ形の閉じ引用符（`\"` 等）が次に現れる位置を探す。なければ、同じ種類の引用符（バックスラッシュの個数を問わない）が次に現れる位置
        const quote = closer.delim.charCodeAt(closer.delim.length - 1);
        let found = closer.delim.length > 1 ? text.indexOf(closer.delim, from) : -1;
        let foundLength = closer.delim.length;
        if (found === -1) {
          found = from;
          while (found < text.length && text.charCodeAt(found) !== quote) found += 1;
          foundLength = 1;
          if (found >= text.length) found = -1;
        }
        budget -= (found === -1 ? text.length : found) - from + 1;
        if (found === -1) {
          // 閉じる引用符がもうない: 閉じていない引用符として、ヘッダー値は内側の範囲の後ろの行末まで、引用値は入力の終わりまで読む
          if (closer.header) range.end = Math.max(range.end, readHeaderValueEnd(text, from, facts, true));
          else range.end = text.length;
          break;
        }
        const closed = found + foundLength;
        let runStart = found;
        while (runStart > from && text.charCodeAt(runStart - 1) === 92) runStart -= 1;
        if (foundLength > 1) runStart = found;
        if (closer.header) {
          range.end = readHeaderValueEnd(text, closed, facts, true);
          budget -= range.end - closed;
          range.closer = trailingQuoteCloser(text, range.start, range.end);
        } else {
          // 閉じ引用符の後ろに空白なしで続く語（`"…"x"y`）も同じ値として読む（シェルの語と同じ）
          range.end = Math.max(range.end, wordEndFrom(closed));
          range.closer = { start: runStart, delim: text.slice(runStart, closed), header: false, paired: true };
        }
        // 伸ばしたあとに、引用符（`"` / `'`。バックスラッシュの個数を問わない）が奇数個残るとき（対のない引用符が、閉じるはずだった引用符）は、その種類の最後の引用符まで
        // （ヘッダー値はその行末まで）を値に含める。内側の語が引用符を消費する形は、引用符の個数が合わなくなり、対のない引用符のあとに残る値を、次の適用で拾えない
        let unpaired = false;
        for (const kind of [34, 39]) {
          const lastQuote = quoteTable(kind).last;
          if (lastQuote >= range.end && remainingQuoteCount(range.end, kind) % 2 === 1) {
            range.end = Math.max(range.end, closer.header ? unpairedHeaderEnd(kind, lastQuote) : unpairedWordEnd(kind, lastQuote));
            unpaired = true;
          }
        }
        if (unpaired) break;
      }
    }
  }
  const added: SecretRange[] = [];
  let addedEnd = -1;
  // 直前に加えた範囲に含まれる位置も、読み直す（引用符が行をまたいで対になるため、始点が違うと同じ行末まででも読み終わりが変わる）。
  // 読み直しの費用に上限を置き、超えたら、直前に加えた範囲に含まれる位置は同じ行の続きとして読み直さない（行ごとに 2 乗時間になる入力を避ける）
  let conditionalBudget = CLOSER_SCAN_BUDGET_FACTOR * text.length;
  for (const { coverPos, make } of conditional) {
    if (!isCovered(coverPos)) continue;
    if (coverPos < addedEnd && conditionalBudget <= 0) continue;
    const range = make();
    if (range === null) continue;
    conditionalBudget -= range.end - range.start + 1;
    added.push(range);
    addedEnd = Math.max(addedEnd, range.end);
  }
  return added.length === 0 ? base : [...base, ...added];
}

/** この実装が base に足す JWT のヘッダー（JSON 空白を挟む `eyA` / `ewk` / `ewo` / `ew0`）の先頭。入力にこれがなければ、JWT は base の処理だけで足りる。 */
const JWT_WHITESPACE_PREFIX = /eyA|ew[ko0]/;

/** 改行（LF・CR）。 */
const LINE_BREAK = /[\r\n]/;

/**
 * 範囲を、その開始位置がある行の行末（改行 LF・CR の手前）で切る（AO-027 独立レビュー R10 の親の裁定。AO-027 の範囲は行末を越えない）。
 * 改行の位置は 1 回だけ集めて二分探索する（改行のない入力は、何もしない）。
 */
function clipRangesToLineEnd(text: string, ranges: SecretRange[]): number {
  if (ranges.length === 0 || !LINE_BREAK.test(text)) return 0;
  let breaks: number[] | undefined;
  let outside = 0;
  // 範囲は、ほとんど起点の昇順に並ぶ。直前の探索の位置から先へ向かって探す（`firstGreaterOrEqual` の `from`）。起点が戻るときだけ、先頭から二分探索する
  let at = 0;
  let previousBound = -1;
  for (const range of ranges) {
    if (range.end <= range.start) continue;
    if (breaks === undefined) {
      breaks = [];
      if (text.indexOf('\r') === -1) {
        // 改行が LF だけなら、`indexOf` で改行の位置を集める（1 文字ずつ見るより速い。同じ位置の配列）
        for (let lf = text.indexOf('\n'); lf !== -1; lf = text.indexOf('\n', lf + 1)) breaks.push(lf);
      } else {
        for (let i = 0; i < text.length; i += 1) {
          const code = text.charCodeAt(i);
          if (code === 10 || code === 13) breaks.push(i);
        }
      }
    }
    if (breaks.length === 0) return outside;
    // 起点の行の行末で切る。範囲が起点の行より後ろから始まるなら、範囲は作らない（起点の行の外を覆わない）
    const bound = range.origin ?? range.start;
    at = firstGreaterOrEqual(breaks, bound, bound >= previousBound ? at : 0);
    previousBound = bound;
    const lineEnd = at < breaks.length ? breaks[at]! : text.length;
    if (range.start > lineEnd) {
      range.end = range.start;
      outside += 1;
    } else if (range.end > lineEnd) {
      range.end = lineEnd;
    }
  }
  // 空になった範囲（行末で切って 0 文字になったもの・起点の行の外から始まるもの）は取り除く（空の範囲を置換すると、伏せ字だけが挿入される）
  if (breaks !== undefined) {
    let kept = 0;
    for (const range of ranges) if (range.end > range.start || range.kind === 'word') ranges[kept++] = range;
    ranges.length = kept;
  }
  return outside;
}

/**
 * 昇順の `values` のうち、`bound` 以上の最初の要素の位置（なければ `values.length`）。`from` は、答えが `from` 以降にあることが分かっている位置
 * （直前の探索の位置。`values[from - 1]` が `bound` 未満）で、そこから倍々に進んでから二分探索する（起点が昇順に並ぶとき、探索の費用が距離の対数になる）。
 */
export function firstGreaterOrEqual(values: readonly number[], bound: number, from = 0): number {
  const n = values.length;
  let lo = from;
  let hi = n;
  if (lo < n && values[lo]! >= bound) return lo;
  if (lo < n) {
    let known = lo;
    let probe = lo + 1;
    let step = 1;
    while (probe < n && values[probe]! < bound) {
      known = probe;
      probe += step;
      step *= 2;
    }
    lo = known + 1;
    hi = Math.min(probe, n);
  }
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (values[mid]! < bound) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

// ---------------------------------------------------------------------------
// コマンドライン引数の値の文法（AO-029、Issue #64）の適用条件
// ---------------------------------------------------------------------------

/** `cli-value.ts` に渡す依存（循環した import を避けるため、引数で渡す）。 */
const CLI_VALUE_DEPS: CliValueDeps = { isSensitiveKey: (key) => isSensitiveTextKey(key), isGapCode: (code) => isGapCode(code) };

/** AO-029 の範囲を、この呼び出しで足すか（公開関数の入口で決め、内部の各パスはこれに従う）。 */
let cliValueApplies = true;
/** 検査用: true の間は、入力にかかわらず AO-029 を適用しない（AO-029 なしの出力 `B` を求める）。 */
let cliValueDisabled = false;
/** false の間は、AO-030 の読みを使わない（AO-029 だけの出力を求める）。 */
let cliEscapedGaps = true;
/** 語を単独で検査する経路（`redactAoPass`）の間は true。AO-029 の規則を呼ばない。 */
let wordJudgeActive = false;

/** 既存の完全な伏せ字（`existingMarkerSpans` と同じ判定）を含むか。含まなければ、候補の文字列の検索だけで終わる。 */
function hasExistingMarker(text: string): boolean {
  if (text.indexOf('[REDACTED') === -1 && text.indexOf('<HOME>') === -1) return false;
  return existingMarkerSpans(text).length > 0;
}

/**
 * AO-029 の適用条件（AO-004 §4.7 の R9）: 公開関数の入力全体が、(a) 物理改行（LF・CRLF・CR）を含まず、(b) 既存の完全な伏せ字を含まないときだけ、AO-029 の範囲を足す。
 * どちらかに当たる入力は、入力全体で AO-029 なし（base main と AO-027 だけの現行の出力 `B`）。
 * 根拠: (a)・(b) を満たす入力には、次の物理行が存在しない。base と返却境界の置換は、必ず範囲を伏せ字に置き換えるので、`B(x)` は、改行が残るか伏せ字を含み、`B` の出力に再適用しても AO-029 は働かない（冪等）。
 */
function withCliValueCondition<T>(text: string, run: () => T): T {
  const prev = cliValueApplies;
  cliValueApplies = !cliValueDisabled && !/[\n\r]/.test(text) && !hasExistingMarker(text);
  try {
    return run();
  } finally {
    cliValueApplies = prev;
  }
}

/** 公開関数（`redactText`・`redactReturnedText` と、公開の 1 回分の関数）の入口で、AO-029 の適用条件を判定して `run` を実行する。返却境界（`dag-runner.ts`）も使う。 */
export function withCliValueGrammar<T>(text: string, run: () => T): T {
  return withCliValueCondition(text, run);
}

/** 検査用: `run` の間、AO-029 を適用しない。AO-029 なしの出力 `B`（自己検査・差分ファジングの比較元）を求める。 */
export function withoutCliValueGrammar<T>(run: () => T): T {
  const prev = cliValueDisabled;
  cliValueDisabled = true;
  try {
    return run();
  } finally {
    cliValueDisabled = prev;
  }
}

/** `run` の間、AO-030 の読みを使わない。 */
function withoutEscapedGaps<T>(run: () => T): T {
  const prev = cliEscapedGaps;
  cliEscapedGaps = false;
  try {
    return run();
  } finally {
    cliEscapedGaps = prev;
  }
}

/**
 * 伏せる範囲（URL 認証情報・認証スキーム・秘密キー・コマンドライン引数・ヘッダー・Cookie の値・既知のトークン・メールアドレス・ホームパス）を、
 * すべて同じ原文から集め、統合して一括で伏せる（AO-026 R2・R4）。
 */
function collectAoRanges(text: string, facts: QuoteFacts = quoteFactsOf(text), trace?: RedactionTrace, baseRanges: readonly LegacyTrackedRange[] = [], firstBase?: FirstBasePass): SecretRange[] {
  const sharedAo = firstBase?.aoBeforeCli;
  if (!cliValueApplies && sharedAo !== undefined) return finishAoRanges(text, sharedAo.slice());
  const ranges: SecretRange[] = [];
  // base main と同じコードの規則（URL 認証情報・ヘッダー行・既知のトークン〔JWT を除く〕・メールアドレス・識別子）は、`legacy-redact.ts` の範囲に常に含まれるので、ここでは集めない（二重に走査しない）
  const reader = createWordReader(text, facts);
  // ヘッダー・Cookie の規則は `:` を、キーと値の規則は `:` か `=` を要する。入力にこの文字がなければ、範囲は 1 つも作られないので、走査を省く
  const hasColon = text.includes(':');
  if (hasColon) collectAuthHeaderRanges(text, facts, ranges);
  collectAuthSchemeRanges(text, ranges, reader);
  const conditional: ConditionalRange[] = [];
  if (hasColon) collectCookieRanges(text, facts, ranges, conditional);
  // コマンドライン引数（`--key value`）の値の読み（AO-029、#64）。適用条件（入力全体が物理改行なし・既存の伏せ字なし）を満たすときだけ、同じ物理行の範囲を足す。
  // 満たさない入力は、base main と同じ（`legacy-redact.ts` の範囲に含まれる）。`--key=value` は、秘密キーの `=` 代入として読む
  if (hasColon || text.includes('=')) collectKeyValueRanges(text, ranges, reader);
  if (cliValueApplies && !wordJudgeActive) {
    const beforeCli = ranges.length;
    // 閉じ引用符や条件付き範囲の成立に影響しないとき、同じ種別以上の base の範囲に収まる
    // CLI 範囲を足しても、統合結果は変わらない。base 範囲を前に進めるだけで探せるものを省く。
    const canSkipCovered = conditional.length === 0 && !ranges.some((range) => range.closer !== undefined);
    let cover = 0;
    let previousCli: SecretRange | undefined;
    for (const [a, b, origin] of collectCliValueRanges(text, { ...CLI_VALUE_DEPS, escapedGaps: cliEscapedGaps, onEscapedGap: () => { if (trace !== undefined) trace.usedEscapedGaps = true; } })) {
      if (canSkipCovered) {
        if (previousCli !== undefined && previousCli.start <= a && previousCli.end >= b) continue;
        while (cover < baseRanges.length && baseRanges[cover]!.end < b) cover += 1;
        const range = baseRanges[cover];
        if (range !== undefined && range.start <= a && (range.kind === 'mask' || range.kind === 'plain')) continue;
      }
      const count = ranges.length;
      pushRange(ranges, text, a, b, false, { origin });
      if (ranges.length > count) previousCli = ranges[count];
    }
    if (ranges.length !== beforeCli) {
      if (trace !== undefined) trace.usedCli = true;
      if (canSkipCovered && firstBase !== undefined) firstBase.aoBeforeCli = ranges.slice(0, beforeCli);
    }
  }
  return finishAoRanges(text, ranges, { conditional, facts, reader });
}

function finishAoRanges(text: string, ranges: SecretRange[], context?: { conditional: ConditionalRange[]; facts: QuoteFacts; reader: WordReader }): SecretRange[] {
  // 既知のトークンは JWT（ヘッダーの JSON 空白を AO-027 で足した）だけ。ほかの形式は base の範囲に含まれる
  if (JWT_WHITESPACE_PREFIX.test(text)) collectWhitespaceJwtRanges(text, ranges);
  const settled = context === undefined ? ranges : settleRanges(text, ranges, context.conditional, context.facts, context.reader);
  collectHomeRanges(text, settled);
  return settled;
}

/**
 * AO-027 の範囲のうち、**起点（キーの区切り・スキームの語）の行より後ろから始まる範囲の数**（行末での切り詰め前に数える）。0 でなければならない: AO-027 の範囲は、起点の行の外を覆わない
 * （独立レビュー R11 の M1。値の開始位置が改行を越える形は、範囲を作らず base に任せる）。ファザーの不変条件 `aoCrossesLine` が使う、開発用の検査。
 */
export function countAoRangesOutsideOriginLine(text: string): number {
  return clipRangesToLineEnd(text, collectAoRanges(text));
}

function redactSecretRanges(text: string, collectExtra?: ExtraRangeCollector, baseRanges: readonly LegacyTrackedRange[] = [], facts?: QuoteFacts, trace?: RedactionTrace, firstBase?: FirstBasePass): string {
  const settled = collectAoRanges(text, facts, trace, baseRanges, firstBase);
  // AO-027 の範囲は、その値の行末（改行の手前）を越えない（独立レビュー R10 の親の裁定）。行をまたぐ値は、和集合に含まれる base の範囲だけが扱う（AO-027 が次の行を初回から取り込まない）
  clipRangesToLineEnd(text, settled);
  // base main が（固定点の反復を含めて）伏せる範囲（入力の座標）を、常に含める（`redactComposed`）
  for (const range of baseRanges) settled.push({ start: range.start, end: range.end, kind: range.kind });
  // 複数の読みを合わせるとき（`combineReadings`）は、どれかの読みが伏せた位置を最も弱い種別で足す（ラベルは、この回の規則の範囲が決める）
  if (firstBase?.masked !== undefined) for (const range of firstBase.masked) settled.push(range);
  if (collectExtra !== undefined) {
    // 呼び出し元が原文の上で決めた範囲は、ほかの範囲と同じく統合してから置換する（先に置換すると値の文法が変わる）
    let merged = mergeSecretRanges(settled);
    const covered: number[] = [];
    for (const range of merged) covered.push(range.start, range.end);
    const extra = collectExtra(text, covered);
    // すでに統合済みの範囲（`covered`）に全体が含まれる語は、`word`（最も弱い種別）として足しても結果が変わらないので、足さない（統合の整列を重ねない）
    let cover = 0;
    let added = false;
    for (let k = 0; k + 1 < extra.length; k += 2) {
      const start = extra[k]!;
      const end = extra[k + 1]!;
      while (cover < covered.length && covered[cover + 1]! < end) cover += 2;
      if (cover < covered.length && covered[cover]! <= start && covered[cover + 1]! >= end) continue;
      settled.push({ start, end, kind: 'word' });
      added = true;
    }
    // 語を 1 つも足さなかったなら、統合した範囲はそのまま使える（同じ範囲の統合をやり直さない）
    if (!added) return applyMergedRanges(text, merged, trace);
  }
  return applySecretRanges(text, settled, trace);
}

/** base の処理（固定点まで反復する）を、置換した範囲を入力の座標で記録しながら行う関数（`legacyRedactTracked` / `legacyRedactReturnedTracked`）。 */
export type BaseTracker = (text: string) => { output: string; ranges: readonly LegacyTrackedRange[] };

/**
 * `BaseTracker` に、同じ入力について求めた引用符の位置の事実（base の規則と AO-027 の規則で共有する）を渡す内部用の形。公開の契約（`BaseTracker`。引数は入力の文字列だけ）とは別の型にしてある
 * （`legacyRedactReturnedTracked` など、第 2 引数に別の意味を持つ関数を、そのまま `BaseTracker` として渡せる契約を保つ）。`redactText` と返却境界の処理が使う。
 */
export type SharedFactsBaseTracker = (text: string, facts: QuoteFacts) => { output: string; ranges: readonly LegacyTrackedRange[] };

/** 固定点に達するまで 1 回分の処理を、結果を変える適用で繰り返す回数の上限（実際の入力では 2〜3 回で収束する。上限は無限ループの保険）。 */
const MAX_REDACTION_PASSES = 8;

/** 同じ原文を読む候補と B の初回で、引用符の位置と legacy の範囲を共有する。 */
type FirstBasePass = {
  input: string;
  prepared?: { facts: QuoteFacts; tracked: ReturnType<SharedFactsBaseTracker> };
  /** 閉じ引用符も条件付き範囲もないときの、CLI 範囲を加える前の AO-027 の範囲。 */
  aoBeforeCli?: SecretRange[];
  /** 初回に必ず伏せる範囲（PEM を置換した後の座標）。`combineReadings` だけが渡す。 */
  masked?: SecretRange[];
};

/**
 * 複数の読みの結果を合わせる: どれかの読み（`traces`）が伏せた原文の位置を、初回にすべて伏せてから、固定点まで反復する。
 * 後続の回は伏せる位置を増やすだけなので、結果は、どの読みが伏せた位置も残さない。
 */
function combineReadings(text: string, base: SharedFactsBaseTracker | undefined, collectExtra: ExtraRangeCollector | undefined, maxPasses: number, traces: readonly RedactionTrace[], firstBase: FirstBasePass, trace: RedactionTrace): string {
  const pem = new RedactionTrace();
  pem.startBatch();
  replacePem(text, pem);
  const kept = pem.survivors(text.length);
  const masked: SecretRange[] = [];
  for (const reading of traces) {
    const spans: number[] = [];
    maskedSpans(reading.survivors(text.length), text.length, spans);
    // 原文の座標を、PEM を置換した後の座標へ移す（PEM のマーカー自体は範囲に含めない）。どちらも昇順の 2 ポインタ
    let first = 0;
    for (let k = 0; k < kept.length; k += 3) {
      const from = kept[k + 1]!;
      const to = from + kept[k + 2]!;
      const shift = kept[k]! - from;
      while (first < spans.length && spans[first + 1]! <= from) first += 2;
      for (let m = first; m < spans.length && spans[m]! < to; m += 2) masked.push({ start: Math.max(spans[m]!, from) + shift, end: Math.min(spans[m + 1]!, to) + shift, kind: 'word' });
    }
  }
  return redactComposedFixedPoint(text, base, collectExtra, maxPasses, trace, { ...firstBase, masked });
}

/** PEM の区画をマーカーに置き換える。 */
function replacePem(text: string, trace?: RedactionTrace): string {
  const pemMarker = '[REDACTED:PRIVATE_KEY]';
  return trace === undefined ? text.replace(PEM_BLOCK, pemMarker) : text.replace(PEM_BLOCK, (match: string, start: number) => {
    trace.replace(start, start + match.length, pemMarker.length);
    return pemMarker;
  });
}

/**
 * AO-027 の規則による 1 回分の伏せ字化。`baseRanges` は、base の処理が（固定点の反復を含めて）伏せる範囲（`text` の座標）で、AO-027 の範囲と**統合してから**一括で置換する。
 */
function composedPass(text: string, base: SharedFactsBaseTracker | undefined, baseKnownFixed: string | undefined, collectExtra: ExtraRangeCollector | undefined, trace?: RedactionTrace, firstBase?: FirstBasePass): { next: string; baseOutput: string | undefined } {
  trace?.startBatch();
  const withoutPem = replacePem(text, trace);
  const shared = firstBase?.input === text ? firstBase : undefined;
  // `withoutPem` が base の固定点そのもの（前の回の base の出力）なら、base は何も変えないので、再び実行しない
  if (base === undefined || withoutPem === baseKnownFixed) return { next: redactSecretRanges(withoutPem, collectExtra, [], undefined, trace, shared), baseOutput: baseKnownFixed };
  // 引用符の位置の事実は、base の規則と AO-027 の規則で同じ入力に 1 回だけ求める
  const facts = shared?.prepared?.facts ?? quoteFactsOf(withoutPem);
  const tracked = shared?.prepared?.tracked ?? base(withoutPem, facts);
  if (shared !== undefined && shared.prepared === undefined) shared.prepared = { facts, tracked };
  return { next: redactSecretRanges(withoutPem, collectExtra, tracked.ranges, facts, trace, shared), baseOutput: tracked.output };
}

/**
 * **base の処理が伏せる範囲（入力の座標。固定点の反復を含む）と AO-027 の範囲を統合して置換し、全体を固定点まで反復する**（AO-027 独立レビュー R7 の親の裁定）。
 * `base` は、base main（`0478823`）の伏せ字処理（`legacy-redact.ts`）または base の返却境界の処理（`legacy-returned.ts`）。範囲は、base が固定点まで反復する間の各回の範囲を、入力の座標へ戻したもの。
 * 結果は、base の最終出力が伏せる断片をすべて含むので、base が（固定点の反復を含めて）伏せる断片を、この実装が残す後退は、構造上起こらない。
 * AO-027 の範囲は、base の出力ではなく**原文**から集める（base の部分的な伏せ字に、引用区画の対応づけを壊されない）。
 * 結果を変える適用は `maxPasses` 回まで許し、その後の検査でも変わるなら（収束しないなら）、全文を `[REDACTED]` にする（安全側。`[REDACTED]` 自体は固定点）。
 */
export function redactComposed(text: string, base: BaseTracker, collectExtra?: ExtraRangeCollector, maxPasses: number = MAX_REDACTION_PASSES): string {
  // 公開の契約（`BaseTracker`）は、入力の文字列だけを渡す。引用符の位置の事実の共有（`redactComposedShared`）は、内部の経路だけが使う
  // `base` が未指定（`undefined`）の呼び出しも、3771d77 と同じく受け付ける（base の処理を行わず、AO-027 の規則だけで固定点まで反復する）
  return redactComposedShared(text, base === undefined ? undefined : (t) => base(t), collectExtra, maxPasses);
}

/** `redactComposed` の本体。base の処理に、同じ入力の引用符の位置の事実を渡す（内部用。`redactText` と返却境界の処理が使う）。 */
export function redactComposedShared(text: string, base: SharedFactsBaseTracker | undefined, collectExtra?: ExtraRangeCollector, maxPasses: number = MAX_REDACTION_PASSES): string {
  return withCliValueCondition(text, () => {
    // 置換のマーカーにハイフンはなく、ハイフンのない入力で CLI のフラグが新たに現れることはない。
    if (!cliValueApplies || !text.includes('-')) return redactComposedFixedPoint(text, base, collectExtra, maxPasses);
    let candidate = new RedactionTrace();
    const firstBase: FirstBasePass = { input: text };
    let output = redactComposedFixedPoint(text, base, collectExtra, maxPasses, candidate, firstBase);
    const escapedGaps = candidate.usedEscapedGaps;
    if (escapedGaps && output !== REDACTED) {
      // AO-030 の置換が後続のフラグの頭を消すと、AO-029 の後続パスが伏せる値が残りうる。AO-029 だけの読みが伏せた元の位置が残る場合は、両方の読みを合わせる
      const previous = new RedactionTrace();
      const previousOutput = withoutEscapedGaps(() => redactComposedFixedPoint(text, base, collectExtra, maxPasses, previous, firstBase));
      if (previousOutput !== text && !preservesBaseline(candidate.survivors(text.length), previous.survivors(text.length))) {
        const combined = new RedactionTrace();
        output = combineReadings(text, base, collectExtra, maxPasses, [candidate, previous], firstBase, combined);
        combined.usedCli = true;
        candidate = combined;
      }
    }
    if (!candidate.usedCli || output === REDACTED) return output;

    // AO-029 の置換により後続パスの認証スキームやキーの文脈が変わる。両方を収束させ、
    // B が伏せた元の位置が一つでも候補に残る場合は、B の出力を使う。
    const baseline = new RedactionTrace();
    const fallback = withoutCliValueGrammar(() => withCliValueCondition(text, () =>
      redactComposedFixedPoint(text, base, collectExtra, maxPasses, baseline, firstBase)));
    if (fallback === text || preservesBaseline(candidate.survivors(text.length), baseline.survivors(text.length))) return output;
    // AO-030 の読みを使った入力では、B だけに戻すとエスケープ空白の後ろの値が残るので、合わせる
    return escapedGaps ? combineReadings(text, base, collectExtra, maxPasses, [candidate, baseline], firstBase, new RedactionTrace()) : fallback;
  });
}

function redactComposedFixedPoint(text: string, base: SharedFactsBaseTracker | undefined, collectExtra: ExtraRangeCollector | undefined, maxPasses: number, trace?: RedactionTrace, firstBase?: FirstBasePass): string {
  let current = text;
  let baseOutput: string | undefined;
  for (let changes = 0; ; changes += 1) {
    const pass = composedPass(current, base, baseOutput, collectExtra, trace, changes === 0 ? firstBase : undefined);
    baseOutput = pass.baseOutput;
    if (pass.next === current) return current;
    if (changes >= maxPasses) {
      trace?.startBatch();
      trace?.replace(0, pass.next.length, REDACTED.length);
      return REDACTED;
    }
    current = pass.next;
  }
}

/** 1 回分（`redactText` はこれを固定点まで繰り返す）: base の範囲と AO-027 の範囲の統合による置換。 */
export function redactTextPass(text: string, collectExtra?: ExtraRangeCollector): string {
  // 公開の 1 回分の関数も、自分の入力に AO-029 の適用条件を適用する（公開関数と入口の判定を共有する）
  return withCliValueCondition(text, () => redactComposedPassShared(text, (t, facts) => legacyRedactTrackedWithFacts(t, undefined, facts), collectExtra));
}

/**
 * AO-027 の規則だけの 1 回分（base の範囲を含めない）。返却境界の語の判定（`hasEmbeddedSecret`）が、base の判定（base の `redactText` が語を変えるか）と分けて、
 * AO-027 の規則が語を変えるかだけを調べるために公開している。`redactText(x) !== x` は、base の `redactText(x) !== x` または `redactAoPass(x) !== x`
 * と同じ（どちらも変えないなら、合成の 1 回目が何も変えず、固定点）。
 */
export function redactAoPass(text: string): string {
  // 語を単独で検査する経路には、AO-029 の規則を含めない（文脈のない語にフラグの規則を当てない。AO-004 §2 の返却境界の契約 (3)）
  const prev = wordJudgeActive;
  wordJudgeActive = true;
  try {
    return composedPass(text, undefined, undefined, undefined).next;
  } finally {
    wordJudgeActive = prev;
  }
}

/** `redactComposed` の 1 回分（固定点まで反復しない）。 */
export function redactComposedPass(text: string, base: BaseTracker, collectExtra?: ExtraRangeCollector): string {
  return redactComposedPassShared(text, base === undefined ? undefined : (t) => base(t), collectExtra);
}

/** `redactComposedPass` の本体（引用符の位置の事実を base に渡す内部用。`redactComposedShared` と対）。 */
export function redactComposedPassShared(text: string, base: SharedFactsBaseTracker | undefined, collectExtra?: ExtraRangeCollector): string {
  return withCliValueCondition(text, () => composedPass(text, base, undefined, collectExtra).next);
}

/** 上限（`maxPasses`）を引数にして公開している（上限に達する分岐の検査用）。通常は `redactText` を使う。 */
export function redactTextWithPassLimit(text: string, maxPasses: number, collectExtra?: ExtraRangeCollector): string {
  return withCliValueCondition(text, () => redactComposedShared(text, (t, facts) => legacyRedactTrackedWithFacts(t, undefined, facts), collectExtra, maxPasses));
}

/**
 * 自由文から秘密値・個人情報を伏せる。冪等。
 * base main の伏せ字処理（固定点まで反復）が伏せる範囲と、AO-027 の処理（値の文法）の範囲を統合して置換し、全体を固定点（もう一度適用しても変わらない文字列）まで繰り返す（`redactComposed`）。
 * 上限（`MAX_REDACTION_PASSES`）までに収束しない入力は、全文を `[REDACTED]` にする。
 */
export function redactText(text: string): string {
  return redactTextWithPassLimit(text, MAX_REDACTION_PASSES);
}

// ---------------------------------------------------------------------------
// 構造化データの伏せ字化
// ---------------------------------------------------------------------------

function redactInner(value: unknown, ancestors: Set<object>): unknown {
  if (value === null || value === undefined) return value;
  switch (typeof value) {
    case 'string':
      return redactText(value);
    case 'number':
    case 'boolean':
    case 'bigint':
      return value;
    case 'function':
    case 'symbol':
      return undefined;
    default:
      break;
  }

  const obj = value as object;
  if (ancestors.has(obj)) return '[Circular]';
  if (obj instanceof Date) return Number.isNaN(obj.getTime()) ? null : obj.toISOString();

  ancestors.add(obj);
  try {
    if (obj instanceof Error) {
      // スタック・cause・独自プロパティは持ち込まない（生のエラーオブジェクトを永続化境界へ通さない）。
      // `ZodError` の `message` は issue 一覧の JSON（利用者のキーを含む）なので、`summarizeError` に任せる
      return summarizeError(obj);
    }
    if (Array.isArray(obj)) return obj.map((item) => redactInner(item, ancestors));
    if (obj instanceof Set) return [...obj].map((item) => redactInner(item, ancestors));

    const entries: [unknown, unknown][] = obj instanceof Map ? [...obj.entries()] : Object.entries(obj);
    const result: Record<string, unknown> = {};
    for (const [rawKey, rawValue] of entries) {
      const key = typeof rawKey === 'string' ? rawKey : String(rawKey);
      const safeKey = redactText(key);
      const safeValue =
        isSensitiveKey(key) && rawValue !== null && rawValue !== undefined ? REDACTED : redactInner(rawValue, ancestors);
      // `__proto__` 等のキーでプロトタイプを書き換えないよう defineProperty を使う
      Object.defineProperty(result, safeKey, { value: safeValue, enumerable: true, writable: true, configurable: true });
    }
    return result;
  } finally {
    ancestors.delete(obj);
  }
}

/**
 * 任意の値を再帰的に伏せ字化した新しい値を返す（入力は変更しない）。
 * 秘密キーの値は全置換し、文字列は `redactText` を適用する。循環参照は `[Circular]` にする。
 */
export function redactValue(value: unknown): unknown {
  return redactInner(value, new Set());
}

type ZodIssueLike = { path: ReadonlyArray<string | number>; code: string };

/** issue が `path`（文字列 / 数値の配列）と `code`（文字列）を持つ形か。 */
function isZodIssueLike(issue: unknown): issue is ZodIssueLike {
  if (typeof issue !== 'object' || issue === null) return false;
  const { path, code } = issue as { path?: unknown; code?: unknown };
  return typeof code === 'string' && isKnownZodIssueCode(code) && Array.isArray(path) && path.every((segment) => typeof segment === 'string' || typeof segment === 'number');
}

/**
 * `ZodError` と名乗るエラーの issue 一覧。`message` は issue 一覧の JSON で、パスに利用者のキー名を含みうる。
 * 名前と配列だけで判定せず、全 issue の形まで検証する。`ZodError` でなければ `undefined`、
 * `ZodError` だが issue の形が不正なら `null`（`message` を信用せず固定の文言にする）。
 */
function zodIssuesOf(error: unknown): ReadonlyArray<ZodIssueLike> | null | undefined {
  if (!(error instanceof Error) || error.name !== 'ZodError') return undefined;
  const issues = (error as { issues?: unknown }).issues;
  return Array.isArray(issues) && issues.every(isZodIssueLike) ? issues : null;
}

/**
 * エラーを永続化・表示してよい最小の形（名前と伏せ字化済みメッセージ）にする。
 * `ZodError` は `message` を使わず、利用者のキーを含まない `パス:コード` の一覧にする（`safeIssuePath`）。
 * ルートスキーマを知らない一般の `ZodError` は数値の添字以外を全て `<key>` にし、`ConfigValidationError` は安全化済みのパスをそのまま使う。
 */
export function summarizeError(error: unknown): { name: string; message: string } {
  // 設定ローダーが投げる `ConfigValidationError` は、検証に使ったルートスキーマで安全化済みの `パス:コード` を持つ（固定のフィールド名は残る）
  const safeIssues = safeConfigIssuesOf(error);
  if (safeIssues !== undefined) return { name: 'ConfigValidationError', message: `schema validation failed (${formatSafeConfigIssues(safeIssues)})` };
  const zodIssues = zodIssuesOf(error);
  if (zodIssues === null) return { name: 'ZodError', message: 'schema validation failed' };
  if (zodIssues !== undefined) {
    return { name: 'ZodError', message: `schema validation failed (${zodIssues.slice(0, 8).map((i) => `${safeIssuePath(i.path)}:${i.code}`).join(', ')})` };
  }
  if (error instanceof Error) return { name: redactText(error.name), message: redactText(error.message) };
  return { name: 'NonError', message: redactText(typeof error === 'string' ? error : String(error)) };
}

// ---------------------------------------------------------------------------
// 冪等キー・ホワイトリスト
// ---------------------------------------------------------------------------

const IDEMPOTENCY_HASH = /^idk_[0-9a-f]{32}$/;

/** 文字列が内部ハッシュ形式（`idk_<32 hex>`）であるか判定する。 */
export function isIdempotencyKeyHash(value: string): boolean {
  return IDEMPOTENCY_HASH.test(value);
}

/** 内部レイヤーが受け取るハッシュ形式を検証する（生キーの混入を拒否）。 */
export function assertIdempotencyKeyHash(value: string): string {
  if (!IDEMPOTENCY_HASH.test(value)) {
    throw new Error('Invalid idempotencyKeyHash format (expected idk_<32 lowercase hex>)');
  }
  return value;
}

/**
 * 呼び出し元の生の冪等キーを常に不可逆・決定的なハッシュ（`idk_<32 hex>`）にする。
 * 生の文字列が `idk_<32 hex>` の形を装っていても例外なくハッシュ化し、生キーの永続化と衝突を防ぐ（H2）。
 */
export function hashIdempotencyKey(rawKey: string): string {
  const digest = createHash('sha256').update(rawKey, 'utf8').digest('hex');
  return `idk_${digest.slice(0, 32)}`;
}

/**
 * 許可したキーだけを残し、各値に `redactValue` を適用する。
 * 想定外のフィールド（生の stderr、任意のエラーオブジェクト等）は永続化境界へ到達しない。
 */
export function sanitizeWhitelistedRecord<T extends Record<string, unknown>>(
  input: T,
  allowedKeys: readonly (keyof T)[],
): Partial<T> {
  const out: Record<string, unknown> = {};
  for (const key of allowedKeys) {
    if (typeof key !== 'string' || !Object.hasOwn(input, key)) continue;
    const value = input[key];
    const safe = isSensitiveKey(key) && value !== null && value !== undefined ? REDACTED : redactValue(value);
    Object.defineProperty(out, key, { value: safe, enumerable: true, writable: true, configurable: true });
  }
  return out as Partial<T>;
}
