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
function isSensitiveTextKey(key: string): boolean {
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
 */
const AUTH_SCHEME_WORD = new RegExp(`(bearer|basic|token)(${GAP_CLASS}+)`, 'gi');
/** 未引用の値が、改行で折り返された継続トークン（行末まで）を伴う場合の続き。スキーム・秘密キー・コマンドライン引数の未引用の値に共通して使う。 */
const VALUE_CONTINUATION = /(?:\r?\n[ \t]+[A-Za-z0-9._~+/=-]{4,}[ \t]*(?=\r?\n|$))*/y;

/**
 * `--password abc` / `-token abc` 形式のコマンドライン引数の、名前と直後の空白（値は `readShellWordEnd` が読む）。直前は行頭か空白。
 * **base main（`0478823`）と同じ。コマンドライン引数の値の文法（`--key=value`・エスケープ空白の直後・引用区画との関係・名前の `_` `.`）は AO-029（#64）で扱う。**
 */
const CLI_FLAG_HEAD = /(?<=^|\s)(--?[A-Za-z][A-Za-z0-9-]*)([ \t]+)(?!-)/gm;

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
 * `word` は呼び出し元が追加した範囲（`redactTextWithExtraRanges`）。ほかの種別と統合するとその種別が優先され（種別の表示を保つ）、単独なら `[REDACTED]`。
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
  /**
   * 値の規則（`plain` / `mask`）の範囲に限る。`false` なら、統合後の範囲の終端で、折り返し継続行を取り込まない（`extendMergedContinuation`）。引用符で始まる値（`password=""`・`Bearer ''`）と、
   * コマンドライン引数の値（base main と同じ読みで、継続行を取り込まない）は、継続行を取り込まない。統合した範囲は、値の規則の範囲がすべて `false` のときだけ `false`（未指定は取り込んでよい）。
   */
  cont?: boolean;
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

/** `text[start..end)` が JWT ヘッダー（`ey[IJKLA]` / `ew[ko0]` + base64url で、デコードすると JSON オブジェクトの最初の文字列キーで始まる）か。 */
function isJwtHeader(text: string, start: number, end: number): boolean {
  if (end - start < 3 + 4) return false;
  const truncated = end - start > JWT_HEADER_PROBE;
  const probe = text.slice(start, truncated ? start + JWT_HEADER_PROBE : end);
  return isJwtHeaderPrefix(Buffer.from(probe, 'base64url'), truncated);
}

/**
 * JWT（`ヘッダー.ペイロード.署名`）の範囲を線形時間で `ranges` へ集める（可変長引数の展開は、大量の JWT でスタックを使い切るため使わない。AO-026 R6-2）。ヘッダーは base64url の区画（直前に英数字が付いていてもよい）の
 * 末尾側にある `{"` または `{` + JSON の空白 + `"` の base64url（`ey[IJKLA]` / `ew[ko0]`）から始まる部分で、`isJwtHeader` を満たすものに限る（`keyJsonParser.test.ts` のような名前を JWT とみなさない）。
 * 区画は、先頭として・ペイロードとして・署名として高々 3 回しか読まず、1 区画内の `ey[IJKL]` ごとの判定は先頭の一定長だけを見る。
 * 一致したあとも次の区画から検査を続ける（署名の区画が次の JWT のヘッダーを兼ねる `JWT1.JWT2…` の連なりの断片を残さない）。
 * 重なる候補は、呼び出し側が範囲統合で 1 つにまとめる。
 */
function collectJwtRanges(text: string, ranges: TokenRange[]): void {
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
          if (isJwtHeaderStart(text.charCodeAt(p), text.charCodeAt(p + 1), text.charCodeAt(p + 2)) && isJwtHeader(text, p, headEnd)) found = p;
        }
        if (found !== -1) ranges.push({ start: found, end: segmentEnd(payloadEnd + 1), kind: 'jwt' });
      }
    }
    i = headEnd;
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

/**
 * 既知のトークン形式の範囲を集める。全形式の一致範囲を未置換の原文に対して集め、他の範囲と統合してから一括で置換する
 * （`applySecretRanges`）。形式ごとに順に置換すると、内側の形式（`ghp_`）が先に置換されて外側の形式（`github_pat_…`）の一部が断片として残るため。
 */
function collectTokenRanges(text: string, ranges: SecretRange[]): void {
  collectJwtRanges(text, ranges);
  for (const [literal, pattern] of TOKEN_PATTERNS) {
    if (!text.includes(literal)) continue;
    for (const match of text.matchAll(pattern)) ranges.push({ start: match.index, end: match.index + match[0].length, kind: 'api-key' });
  }
  for (const [quick, pattern] of ENUMERATED_TOKEN_PATTERNS) {
    if (!quick.test(text)) continue;
    for (const match of text.matchAll(pattern)) ranges.push({ start: match.index, end: match.index + (match[1] ?? '').length, kind: 'api-key' });
  }
  findOpenAiScopedKeyRanges(text, ranges);
  findOpenAiLegacyKeyRanges(text, ranges);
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

/**
 * UUID・長い 16 進値の範囲を、未置換の原文から集める（AO-026 R6-1）。後から別に置換すると、メールアドレスのドメインや JWT・トークンの末尾と交差した値が
 * 範囲の置換後に断片として残る（`@` が 2 つ続く形の 2 つ目のドメインに UUID が続く入力は、ドメインの英字の末尾までがメールアドレスの範囲になり、UUID の残りが露出する）。
 *
 * 語境界は、原文の語境界（直前・直後が語の文字でない）に加えて、ほかの範囲の端も境界とみなす（直前がほかの範囲の終端、または直後がほかの範囲の始端）。
 * 順に置換する方式では、先に置換された範囲の直後・直前（`]` / `>` 等）が語境界になり、UUID・16 進値として伏せられていた（`AKIA…` の直後の 16 進、UUID の直後の
 * ドライブ文字を消費するホームパス）ため、それを 1 回の走査で再現する。16 進の連続の途中にほかの範囲の端があるときは、その位置で区切った部分も検査する。
 */
function collectIdentifierRanges(text: string, ranges: SecretRange[]): void {
  const n = text.length;
  // ほかの範囲の端の集合は、UUID・16 進値の候補があるときだけ作る（範囲が数十万あっても、候補のない入力では作らない）
  // （この関数が加える UUID・16 進値の範囲は含めない。集める範囲の数を覚えておく）
  const baseCount = ranges.length;
  let startSet: Set<number> | undefined;
  let endSet: Set<number> | undefined;
  const boundaries = (): { starts: Set<number>; ends: Set<number> } => {
    if (startSet === undefined || endSet === undefined) {
      startSet = new Set<number>();
      endSet = new Set<number>();
      for (let k = 0; k < baseCount; k += 1) {
        startSet.add(ranges[k]!.start);
        endSet.add(ranges[k]!.end);
      }
    }
    return { starts: startSet, ends: endSet };
  };
  const openBefore = (i: number): boolean => i === 0 || !isWordChar(text.charCodeAt(i - 1)) || boundaries().ends.has(i);
  const openAfter = (i: number): boolean => i >= n || !isWordChar(text.charCodeAt(i)) || boundaries().starts.has(i);
  const isHexCode = (code: number): boolean => (code >= 48 && code <= 57) || (code >= 65 && code <= 70) || (code >= 97 && code <= 102);
  for (const match of text.matchAll(UUID_AT)) {
    const start = match.index - UUID_FIRST_DASH;
    if (start < 0) continue;
    let head = true;
    for (let k = start; k < match.index && head; k += 1) head = isHexCode(text.charCodeAt(k));
    if (!head) continue;
    const end = start + UUID_LENGTH;
    if (openBefore(start) && openAfter(end)) ranges.push({ start, end, kind: 'uuid' });
  }
  let edges: number[] | undefined;
  for (const [runStart, runEnd] of longHexRuns(text)) {
    if (openBefore(runStart) && openAfter(runEnd)) ranges.push({ start: runStart, end: runEnd, kind: 'hex' });
    // ほかの範囲の端（連続の途中）で区切った部分。区切りの位置は、その位置が範囲の終端なら部分の左端、始端なら右端の境界として扱う
    const { starts, ends } = boundaries();
    edges ??= [...new Set([...starts, ...ends])].sort((x, y) => x - y);
    const cuts: number[] = [runStart];
    for (let lo = firstAbove(edges, runStart); lo < edges.length && edges[lo]! < runEnd; lo += 1) cuts.push(edges[lo]!);
    if (cuts.length === 1) continue;
    cuts.push(runEnd);
    for (let k = 0; k + 1 < cuts.length; k += 1) {
      const a = cuts[k]!;
      const b = cuts[k + 1]!;
      if (b - a < LONG_HEX_MIN) continue;
      const leftOk = a === runStart ? openBefore(a) : ends.has(a);
      const rightOk = b === runEnd ? openAfter(b) : starts.has(b);
      if (leftOk && rightOk) ranges.push({ start: a, end: b, kind: 'hex' });
    }
  }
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

/**
 * `scheme://user:pass@host` の認証情報（`user:pass`。`@` は含まない）の範囲を集める。`://` を起点に左右を読むため、長い英数字の連続でも線形時間で終わる
 * （スキームの先頭を各位置から試す正規表現は、区切りの多い長い入力で 2 乗時間になる）。
 * 返す `userinfoAts` は、認証情報の `@` の位置。この `@` はメールアドレスの区切りとして扱わない（`https://[REDACTED]@host` を残す）。
 */
function collectUrlUserinfoRanges(text: string, ranges: SecretRange[], userinfoAts: Set<number>): void {
  let cursor = 0;
  let sep = text.indexOf('://');
  while (sep !== -1) {
    let runStart = sep;
    while (runStart > cursor && isSchemeChar(text.charCodeAt(runStart - 1))) runStart -= 1;
    // スキームは英字で始まり、直前が語の文字でない位置（`\b`）から数える。最も左の候補を採る
    let schemeStart = runStart;
    while (schemeStart < sep && !(isLetterCode(text.charCodeAt(schemeStart)) && (schemeStart === 0 || !isWordChar(text.charCodeAt(schemeStart - 1))))) schemeStart += 1;
    if (schemeStart < sep) {
      URL_USERINFO_AT.lastIndex = sep + 3;
      const userinfo = URL_USERINFO_AT.exec(text)?.[0];
      if (userinfo !== undefined) {
        const end = sep + 3 + userinfo.length - 1;
        ranges.push({ start: sep + 3, end, kind: 'plain' });
        userinfoAts.add(end);
        cursor = end + 1;
        sep = text.indexOf('://', cursor);
        continue;
      }
    }
    sep = text.indexOf('://', sep + 3);
  }
}

/**
 * メールアドレスの範囲を集める。`@` を起点に左右を読むため、長い英数字の連続でも線形時間で終わる。
 * `@` はそれぞれ独立した候補として左右を検査する（`@` が 2 つ続く形は、1 つ目の `@` を中心にした候補と 2 つ目の `@` を中心にした候補の 2 つで、重なる範囲は統合する。AO-026 R5-2）。
 * ローカル部の左端は直前の `@`（ローカル部の文字ではない）で止まるため、各区画は左から 1 回・右から 1 回しか読まない。
 * URL 認証情報の `@`（`userinfoAts`）は対象にしない（`https://[REDACTED]@host` の `@` 以降をメールアドレスとして伏せない）。
 * ローカル部がほかの範囲（既知のトークン等）と重なる形は、`alice` + `ghp_…` + `@host` のように、置換後はメールアドレスとして読めなくなるため、
 * 全体を 1 つの範囲に統合する（`mergeSecretRanges`）。
 */
function collectEmailRanges(text: string, ranges: SecretRange[], userinfoAts: ReadonlySet<number>): void {
  let at = text.indexOf('@');
  while (at !== -1) {
    let start = at;
    while (start > 0 && isEmailLocalChar(text.charCodeAt(start - 1))) start -= 1;
    if (start < at && !userinfoAts.has(at)) {
      EMAIL_DOMAIN_AT.lastIndex = at + 1;
      const domain = EMAIL_DOMAIN_AT.exec(text)?.[0];
      if (domain !== undefined) ranges.push({ start, end: at + 1 + domain.length, kind: 'email' });
    }
    at = text.indexOf('@', at + 1);
  }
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

/** 空白および JSON エスケープ空白を線形時間 O(k) で読み飛ばす（R4-HIGH-1 / R5-LOW-1 / R5-LOW-2）。 */
function skipSpaceOrEscapedSpace(text: string, pos: number): number {
  let i = pos;
  const n = text.length;
  while (i < n) {
    const code = text.charCodeAt(i);
    if (code === 10 || code === 13 || isGapCode(code)) {
      i += 1;
      continue;
    }
    const escEnd = matchEscapedSpace(text, i);
    if (escEnd !== -1) {
      i = escEnd;
      continue;
    }
    break;
  }
  return i;
}

/**
 * 文脈依存の規則（認証スキーム・秘密キー・コマンドライン引数・ヘッダー・Cookie）の値の範囲は、`SecretRange` として集める。
 * 順に置換すると、前の規則が値を消費した結果、後続の規則の文脈（`buildToken` の直後の `Bearer` が後ろの値のスキームであること等）が消える。
 * `plain` は、引用符を残さず `[REDACTED]` にする範囲（ヘッダー・Cookie）。そうでなければ、引用符付きの値は引用符を保つ（`mask` = `maskValue`）。
 */

/** 範囲を追加する。値全体がすでに `[REDACTED]` なら（置換しても変わらないため）追加しない。 */
function pushRange(ranges: SecretRange[], text: string, start: number, end: number, plain: boolean, extra?: Pick<SecretRange, 'closer' | 'core' | 'cont'>): void {
  if (end < start || isFullyRedactedRange(text, start, end)) return;
  ranges.push({ start, end, kind: plain ? 'plain' : 'mask', ...extra });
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
  const leadOrder = (r: SecretRange): number => (r.kind === 'word' ? 3 : r.kind === 'uuid' || r.kind === 'hex' ? 2 : r.kind === 'email' ? 1 : 0);
  ranges.sort((a, b) => a.start - b.start || leadOrder(a) - leadOrder(b) || b.end - a.end || KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind));
  const merged: SecretRange[] = [];
  // 値の規則（`plain` / `mask`）の範囲の数と、そのうち継続行を取り込まない（`cont === false`）範囲の数
  let valueRanges = 0;
  let suppressed = 0;
  const settle = (r: SecretRange): SecretRange => {
    r.cont = valueRanges > 0 && valueRanges === suppressed ? false : undefined;
    return r;
  };
  let current = { ...ranges[0]! };
  let leadKind = current.kind;
  if (current.kind === 'plain' || current.kind === 'mask') {
    valueRanges = 1;
    suppressed = current.cont === false ? 1 : 0;
  }
  for (let k = 1; k < ranges.length; k += 1) {
    const range = ranges[k]!;
    if (range.start <= current.end) {
      const rank = kindRank(range.kind);
      if (rank > kindRank(leadKind)) leadKind = range.kind;
      current = { start: current.start, end: Math.max(current.end, range.end), kind: leadKind };
      if (range.kind === 'plain' || range.kind === 'mask') {
        valueRanges += 1;
        if (range.cont === false) suppressed += 1;
      }
      continue;
    }
    merged.push(settle(current));
    current = { ...range };
    leadKind = current.kind;
    valueRanges = 0;
    suppressed = 0;
    if (current.kind === 'plain' || current.kind === 'mask') {
      valueRanges = 1;
      suppressed = current.cont === false ? 1 : 0;
    }
  }
  merged.push(settle(current));
  return merged;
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

/** 原文にすでにある伏せ字（先に置換した PEM のマーカー・前の適用の出力・呼び出し元が持ち込んだもの）。 */
const EXISTING_MARKER = /\[REDACTED(?::[A-Z_]+)?\]|<HOME>/g;

/**
 * 範囲の境界が原文の伏せ字の途中に入るとき、その範囲を伏せ字の全体へ広げる（統合した範囲を返す）。
 * 伏せ字の途中で範囲が終わる・始まると、置換後に伏せ字が分断される（`C:\\<ユーザー名>` のユーザー名が PEM のマーカー内の `:` で止まる等。AO-026 R5-1）。
 * 範囲は増える方向にしか変わらない。伏せ字の位置と範囲を線形の 2 ポインタで突き合わせる。
 */
function absorbExistingMarkers(text: string, merged: SecretRange[]): SecretRange[] {
  const markers: Array<{ start: number; end: number }> = [];
  for (const match of text.matchAll(EXISTING_MARKER)) markers.push({ start: match.index, end: match.index + match[0].length });
  if (markers.length === 0) return merged;
  let changed = false;
  let first = 0;
  for (const range of merged) {
    while (first < markers.length && markers[first]!.end <= range.start) first += 1;
    if (first < markers.length && markers[first]!.start < range.start) {
      range.start = markers[first]!.start;
      changed = true;
    }
    for (let k = first; k < markers.length && markers[k]!.start < range.end; k += 1) {
      if (markers[k]!.end > range.end) {
        range.end = markers[k]!.end;
        changed = true;
      }
    }
  }
  return changed ? mergeSecretRanges(merged) : merged;
}

/** 統合した範囲を一括で置換する。 */
/**
 * 統合した値の範囲（`plain` / `mask`）が行末で終わるとき、続く折り返し継続行（行頭が空白で、4 文字以上の語だけの行）も含める（AO-027）。
 * 継続行は、値ごとの範囲の終端で判定すると、統合したあとの終端（`secret":bearer token:""` の `token:` と `""` のように、別の規則が集めた隣り合う範囲）では判定されず、
 * 1 回目で伏せたあとにスキームの文脈が消えて、継続行が残る。空でない引用値で終わる範囲は、継続行を伴わない（`extend` と同じ）。
 */
function extendMergedContinuation(text: string, merged: SecretRange[]): SecretRange[] {
  let changed = false;
  for (const range of merged) {
    if ((range.kind !== 'plain' && range.kind !== 'mask') || range.cont === false) continue;
    const next = text.charCodeAt(range.end);
    if (next !== 10 && next !== 13) continue;
    // 空でない引用値で終わる範囲（`password="abc"`。範囲が語（返却境界）や、キーを含んで始まっていてもよい）は、継続行を伴わない。空の引用（`""`）で終わる範囲は、対象
    const last = text.charCodeAt(range.end - 1);
    if ((last === 34 || last === 39) && range.end - 2 >= range.start && text.charCodeAt(range.end - 2) !== last) continue;
    const to = extendWithContinuation(text, range.end);
    if (to > range.end) {
      range.end = to;
      changed = true;
    }
  }
  return changed ? mergeSecretRanges(merged) : merged;
}

function applySecretRanges(text: string, ranges: SecretRange[]): string {
  const merged = absorbExistingMarkers(text, extendMergedContinuation(text, mergeSecretRanges(ranges)));
  if (merged.length === 0) return text;
  let out = '';
  let cursor = 0;
  for (const range of merged) {
    const label = range.kind === 'mask' ? maskValue(text.slice(range.start, range.end)) : RANGE_LABELS[range.kind];
    out += text.slice(cursor, range.start) + label;
    cursor = range.end;
  }
  return out + text.slice(cursor);
}

/** 未引用の値の終端 `end` の後ろに、折り返された継続トークンの行が続くなら、その終端まで広げる。 */
function extendWithContinuation(text: string, end: number): number {
  VALUE_CONTINUATION.lastIndex = end;
  return end + (VALUE_CONTINUATION.exec(text)?.[0].length ?? 0);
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
 * 値 `text[start, end)` が、閉じた空でない引用区画（`abc"z"`・`"a"b`・`\"a\"`）を含まないか。折り返し継続行を取り込んでよい値の条件（AO-027 独立レビュー R6）。
 * 閉じた空でない引用区画を含む値は、base main が継続行を取り込まない（値の終端が引用符で終わる）ので、継続行を取り込まない（次の行を base main より多く伏せない）。
 * `secret":bearer token:""`（未引用の語に空の引用が続く）と、閉じない引用符（`ab"c`）を含む値は、継続行を取り込む（R1 の裁定）。線形時間（同じ種類の引用符は、次の 1 つまでを探す）。
 */
function hasOnlyEmptyQuotes(text: string, start: number, end: number): boolean {
  let i = start;
  while (i < end) {
    const code = text.charCodeAt(i);
    if (code !== 34 && code !== 39 && code !== 92) {
      i += 1;
      continue;
    }
    const bs = backslashRunEnd(text, i);
    const quote = text.charCodeAt(bs);
    if ((quote !== 34 && quote !== 39) || bs >= end) {
      i = bs === i ? i + 1 : bs;
      continue;
    }
    const open = text.slice(i, bs + 1);
    const close = text.indexOf(open, bs + 1);
    if (close === -1 || close + open.length > end) {
      i = bs + 1;
      continue;
    }
    if (close !== bs + 1) return false;
    i = close + open.length;
  }
  return true;
}

/**
 * 値 `[start, end)` が、折り返し継続行を取り込んでよいかを答える関数（`createValueExtender` の `allows`）。**閉じた空でない引用区画**（`abc"z"`・`"a"b`・`\"a\"`）を含む値は、
 * base main が継続行を取り込まない（値の終端が引用符で終わる）ので、取り込まない（次の行を base main より多く伏せない。AO-027 独立レビュー R6）。
 * `secret":bearer token:""`（未引用の語に空の引用が続く）と、閉じない引用符（`ab"c`）を含む値は、取り込む（R1 の裁定）。
 * 判定は、同じ種類の引用符の隣り合う 2 つ（間が 1 文字以上）が範囲に収まるか。入力ごとに、そうした対の（開始位置の昇順の）表と、後ろ向きの最小の終了位置を 1 回だけ作り、二分探索で答える
 * （長い値の中で範囲ごとに走査して 2 乗時間にならない）。
 */
/** 継続行を取り込んでよいかの判定で、範囲の中を直接見る値の長さの上限（これを超える値は、入力ごとの表で答える）。 */
const DIRECT_SCAN_LIMIT = 256;

function createContinuationGuard(text: string): (start: number, end: number) => boolean {
  let starts: Int32Array | undefined;
  let minEnds: Int32Array | undefined;
  const build = (): void => {
    const openStarts: number[] = [];
    const openEnds: number[] = [];
    let lastDouble = -1;
    let lastSingle = -1;
    for (let i = 0; i < text.length; i += 1) {
      const code = text.charCodeAt(i);
      if (code !== 34 && code !== 39) continue;
      // エスケープした引用符（`\"abc\"`）は数えない（base main は、エスケープした引用符の値の後ろの継続行を取り込む）
      if (i > 0 && text.charCodeAt(i - 1) === 92) continue;
      const last = code === 34 ? lastDouble : lastSingle;
      if (last !== -1 && i - last > 1) {
        openStarts.push(last);
        openEnds.push(i);
      }
      if (code === 34) lastDouble = i;
      else lastSingle = i;
    }
    // 開始位置の昇順に並べ替える（2 種類の引用符の対が入り交じる）
    const order = openStarts.map((_, k) => k).sort((a, b) => openStarts[a]! - openStarts[b]!);
    starts = Int32Array.from(order, (k) => openStarts[k]!);
    const ends = Int32Array.from(order, (k) => openEnds[k]!);
    minEnds = new Int32Array(ends.length + 1).fill(2147483647);
    for (let k = ends.length - 1; k >= 0; k -= 1) minEnds[k] = Math.min(minEnds[k + 1]!, ends[k]!);
  };
  return (start, end) => {
    // 短い値は、範囲の中を直接見る（表を作らない。`key=value` が密な入力で、表の費用を払わない）
    if (end - start <= DIRECT_SCAN_LIMIT) {
      let lastDouble = -1;
      let lastSingle = -1;
      for (let i = start; i < end; i += 1) {
        const code = text.charCodeAt(i);
        if ((code !== 34 && code !== 39) || (i > 0 && text.charCodeAt(i - 1) === 92)) continue;
        const last = code === 34 ? lastDouble : lastSingle;
        if (last !== -1 && i - last > 1) return false;
        if (code === 34) lastDouble = i;
        else lastSingle = i;
      }
      return true;
    }
    if (starts === undefined) build();
    let lo = 0;
    let hi = starts!.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (starts![mid]! >= start) hi = mid;
      else lo = mid + 1;
    }
    return minEnds![lo]! >= end;
  };
}

/**
 * 値の範囲の `SecretRange.cont`。統合後の範囲の終端で継続行を取り込むのは、範囲が行末で終わるときだけなので、行末で終わらない範囲は判定しない（未指定）。
 * 引用符で始まる値と、閉じた空でない引用区画を含む値は、取り込まない（`false`）。
 */
function continuationFlag(text: string, extend: ValueExtender, start: number, end: number): false | undefined {
  const next = text.charCodeAt(end);
  if (next !== 10 && next !== 13) return undefined;
  return startsQuotedValue(text, start) || !extend.allows(start, end) ? false : undefined;
}

/** 値 `[start, end)` を、伏せたあとに残る断片が出ない終端まで広げる関数（`createValueExtender`）。 */
type ValueExtender = ((start: number, end: number) => number) & {
  /** 値の範囲が、統合後の範囲の終端で折り返し継続行を取り込んでよいか（`SecretRange.cont`）。 */
  allows: (start: number, end: number) => boolean;
};

/** コマンドライン引数の値を広げる関数（base main と同じ）。 */
type CliValueExtender = (start: number, end: number) => number;

/**
 * 値の終端を広げる関数を作る（1 つの入力に対して 1 つ。直前に読んだ継続行の連なりを覚える）。値の読み（`createWordReader`）は、連結した引用区画・
 * エスケープ引用符の直後に付いた文字まで終端に含める。ここでは、折り返された継続行だけを足す。
 * - 値が引用符（`"` / `'`）で始まり、同じ引用符で終わるとき: そのまま（引用符を保って伏せる）
 * - ほかの値（未引用・エスケープ引用符 `\"…\"` で始まる値）: 折り返された継続行まで含める。継続行の連なりの途中の行末から読んでも終端は同じなので、同じ連なりを何度も読まない
 *   （継続行が長く続く入力で、キーごとに連なりの終わりまで読み直して 2 乗時間になるのを避ける）
 */
function createValueExtender(text: string): ValueExtender {
  let chainFrom = -1;
  let chainTo = -1;
  const guard = createContinuationGuard(text);
  const extend = (start: number, end: number): number => {
    const first = text.charCodeAt(start);
    // 引用符で始まり、同じ引用符で終わる値はそのまま。引用区画に未引用の語が続いて終わる値（`"a"x`）は、未引用の値と同じく、折り返された継続行まで含める
    if ((first === 34 || first === 39) && text.charCodeAt(end - 1) === first) return end;
    // すでに伏せ字だけの値（前の適用の出力。`abc"z"` を伏せた `[REDACTED]`）は、次の行を継続行として取り込まない（1 回目に取り込まなかった次の行を、2 回目に伏せて、base main より多く消さない）
    if (end - start === REDACTED.length && text.startsWith(REDACTED, start)) return end;
    const next = text.charCodeAt(end);
    if ((next === 10 || next === 13) && end >= chainFrom && end <= chainTo) return chainTo;
    // 閉じた空でない引用区画を含む値は、継続行を取り込まない（base main と同じ。独立レビュー R6）。継続行が続く可能性があるときだけ判定する（線形）
    if ((next === 10 || next === 13) && text.charCodeAt(start) !== 92 && !guard(start, end)) return end;
    const to = extendWithContinuation(text, end);
    if (to > end) {
      chainFrom = end;
      chainTo = to;
    }
    return to;
  };
  return Object.assign(extend, { allows: guard });
}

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
function scanKeyValueRanges(text: string, ranges: SecretRange[], extend: ValueExtender, reader: WordReader, isSensitive: (key: string) => boolean, nested: boolean): boolean {
  const n = text.length;
  let i = 0;
  let escapedBoundary = -1;
  let tookAny = false;

  /** 値 `[valueStart, valueEnd)` を範囲に追加し、走査を再開する位置を返す。 */
  const take = (valueStart: number, valueEnd: number): number => {
    tookAny = true;
    const end = extend(valueStart, valueEnd);
    pushRange(ranges, text, valueStart, end, false, { closer: leadingCloser(text, valueStart, startsQuotedValue(text, valueStart) ? leadingEndOfRead : -1), core: coreEndOfRead === -1 ? undefined : coreEndOfRead, cont: continuationFlag(text, extend, valueStart, end) });
    if (!nested) return end;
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
          if (isSensitive(text.slice(bs, keyEnd))) {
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
      if (!isSensitive(text.slice(keyStart, keyEnd))) {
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
      if (!isSensitive(text.slice(keyStart, keyEnd))) {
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
      if (!isSensitive(text.slice(i, keyEnd))) {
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

/** 引用符の位置に関する事実。引用符付きの値の探索を、閉じる引用符がないときに 1 回も走査せず失敗させるために使う。 */
type QuoteFacts = {
  /** エスケープされていない `"` の最後の位置（なければ -1）。奇数個のバックスラッシュの直後の引用符はエスケープ済みとみなす。 */
  lastUnescapedDouble: number;
  /** エスケープされていない `'` の最後の位置（なければ -1）。 */
  lastUnescapedSingle: number;
  /** 直前がバックスラッシュである `"` / `'` の最後の位置（なければ -1）。 */
  lastBackslashedQuote: number;
  /**
   * 開きのバックスラッシュが r 個（r ≥ 1）のエスケープ引用の閉じ引用符になりうる引用符（直前のバックスラッシュの個数が `r + k * (2r + 2)`。`k` は閉じの直前にある内容のバックスラッシュの個数）の最後の位置。
   * キーは `r * 2 + (引用符が ' なら 1、" なら 0)`。段数に上限はない（AO-027。多重 JSON の閉じ引用符を、開きの深さと対応させる）。
   */
  lastQuoteByRun: Map<number, number>;
};

function quoteFactsOf(text: string): QuoteFacts {
  const facts: QuoteFacts = { lastUnescapedDouble: -1, lastUnescapedSingle: -1, lastBackslashedQuote: -1, lastQuoteByRun: new Map() };
  let run = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code === 92) {
      run += 1;
      continue;
    }
    if (code === 34 || code === 39) {
      if (run % 2 === 0) {
        if (code === 34) facts.lastUnescapedDouble = i;
        else facts.lastUnescapedSingle = i;
      }
      if (run > 0) {
        facts.lastBackslashedQuote = i;
        // 直前のバックスラッシュが `run` 個の引用符は、`run = r + k × (2r + 2)`（k ≥ 0）を満たす開き r 個の閉じになりうる。k ごとに r を求める（段数に上限を置かない。
        // 1 つの引用符につき高々 run / 2 回で、入力全体では引用符の直前のバックスラッシュの総数に比例する）
        const kind = code === 39 ? 1 : 0;
        for (let k = 0; 2 * k <= run; k += 1) {
          const rest = run - 2 * k;
          if (rest >= 1 && rest % (1 + 2 * k) === 0) facts.lastQuoteByRun.set((rest / (1 + 2 * k)) * 2 + kind, i);
        }
      }
    }
    run = 0;
  }
  return facts;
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
function isGapCode(code: number): boolean {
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

function createWordReader(text: string, facts: QuoteFacts): WordReader {
  const n = text.length;
  let budget = WORD_SCAN_BUDGET_FACTOR * n + WORD_SCAN_BUDGET_FLOOR;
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
        else if (isGapCode(next) || next === 10 || next === 13) {
          i = bs + 1;
          if (next === 13 && text.charCodeAt(i) === 10) i += 1;
          if (next === 10 || next === 13) while (i < n && (text.charCodeAt(i) === 32 || text.charCodeAt(i) === 9)) i += 1;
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
      // 秘密キーの値が引用区画の中から始まるとき、確定した区画の閉じ引用符を越えて、次の行の引用符と対になる区画は読まない（`args="--password=don't"` + 改行 + `name='KEEP'`。先頭の区画を除く）
      if ((mode === 'key' || mode === 'word') && quotedEnd > limit && limit !== -1 && !leading) quotedEnd = -1;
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
  type Run = { from: number; to: number; firstSegment: number; limit: number; spanLists: number[][] };
  const runs: Record<WordMode, Run | undefined> = { key: undefined, scheme: undefined, word: undefined };
  const reader: WordReader = {
    segments: false,
    leadingEnd: -1,
    coreEnd: -1,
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
        run.limit === enclosureOf(from) &&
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
function collectKeyValueRanges(text: string, ranges: SecretRange[], extend: ValueExtender, reader: WordReader): void {
  // 同じキー名の判定（小文字化・正規化・部分一致）は、2 回の走査で使い回す。結果は呼出しの外に残さない
  const verdicts = new Map<string, boolean>();
  const isSensitive = (key: string): boolean => {
    let verdict = verdicts.get(key);
    if (verdict === undefined) {
      verdict = isSensitiveTextKey(key);
      verdicts.set(key, verdict);
    }
    return verdict;
  };
  // 値を 1 つも読まなかったなら、値の先頭から続ける走査も同じ結果（範囲なし）になるため行わない
  if (scanKeyValueRanges(text, ranges, extend, reader, isSensitive, false)) scanKeyValueRanges(text, ranges, extend, reader, isSensitive, true);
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
function pushNestedHeaderRange(text: string, ranges: SecretRange[], valueStart: number, valueEnd: number, closer: QuoteCloser | undefined): void {
  const limit = closer === undefined ? valueEnd : closer.start + closer.delim.length;
  NESTED_HEADER_PREFIX.lastIndex = valueStart;
  const m = NESTED_HEADER_PREFIX.exec(text);
  if (m === null || m.index >= limit || m.index + m[0].length >= valueEnd) return;
  ranges.push({ start: m.index + m[0].length, end: valueEnd, kind: 'plain' });
}

/** `Authorization:` / `Proxy-Authorization:` ヘッダーの値の範囲を集める（部分的に伏せ済みの値は再度伏せる。全体が伏せ済みなら対象外）。 */
function collectAuthHeaderRanges(text: string, facts: QuoteFacts, ranges: SecretRange[]): void {
  AUTH_HEADER_PREFIX.lastIndex = 0;
  for (let m = AUTH_HEADER_PREFIX.exec(text); m !== null; m = AUTH_HEADER_PREFIX.exec(text)) {
    const [, name = '', colonPart = '', foldPart = ''] = m;
    const range = headerValueRange(text, m.index, name, colonPart, foldPart, facts);
    if (range === null) {
      AUTH_HEADER_PREFIX.lastIndex = m.index + 1;
      continue;
    }
    AUTH_HEADER_PREFIX.lastIndex = range.valueEnd;
    const closer = trailingQuoteCloser(text, range.valueStart, range.valueEnd);
    pushRange(ranges, text, range.valueStart, range.valueEnd, true, { closer });
    pushNestedHeaderRange(text, ranges, range.valueStart, range.valueEnd, closer);
  }
}

/** `[start, end)` に、英数字または ASCII 以外の文字が 1 つでもあるか（`Token =` の `=` のような、記号だけの短い値を除くため）。 */
function hasWordChar(text: string, start: number, end: number): boolean {
  for (let i = start; i < end; i += 1) {
    const code = text.charCodeAt(i);
    if (isWordChar(code) || code >= 0x80) return true;
  }
  return false;
}

/** 認証スキームの語のうち、小文字・混在（`basic` / `token` 等）は引用符付きの値だけを対象にする（英文との衝突を避ける）。 */
function isUnquotedAuthScheme(word: string): boolean {
  return /^bearer$/i.test(word) || word === 'Basic' || word === 'BASIC' || word === 'Token' || word === 'TOKEN';
}

/**
 * `Bearer` / `Basic` / `Token` スキームの値の範囲を集める。引用符付き（複数行・多重エスケープ・小文字スキーム含む）・単独の値・
 * 改行で折り返された継続トークンが対象。未引用の `basic` / `token` 小文字は英文との衝突を避け、ヘッダー・秘密キーの規則が担う。
 * 値の位置に別のスキームがあり、そのスキームが値を持つ（その範囲が集まる）ときは、スキームの語自体は値として扱わない
 * （`Token Bearer abc` の `Bearer`）。ほかの規則（秘密キー・コマンドライン引数）の語は、値として扱ったうえで、それぞれの規則が自分の値の範囲を集める。
 */
function collectAuthSchemeRanges(text: string, ranges: SecretRange[], extend: ValueExtender, reader: WordReader): void {
  type SchemeMatch = { index: number; valueStart: number; valueEnd: number; covered: boolean; closer: QuoteCloser | undefined; core: number | undefined };
  const matches: SchemeMatch[] = [];
  AUTH_SCHEME_WORD.lastIndex = 0;
  for (let m = AUTH_SCHEME_WORD.exec(text); m !== null; m = AUTH_SCHEME_WORD.exec(text)) {
    const valueStart = m.index + m[0].length;
    const unquotedScheme = isUnquotedAuthScheme(m[1] ?? '');
    let valueEnd = -1;
    let leadingEnd = -1;
    let coreEnd = -1;
    // 引用符で始まる値は、スキームを問わず対象にする。未引用の値は `Bearer` / `Basic` / `Token` に限り、1 文字から伏せる（AO-027）。閉じない引用符で始まる値は入力の終わりまで（小文字の `token` / `basic` も）
    if (startsQuotedValue(text, valueStart) || unquotedScheme) {
      const end = reader.read(valueStart, 'scheme', 'end');
      leadingEnd = reader.leadingEnd;
      coreEnd = reader.coreEnd;
      if (end > valueStart && (end - valueStart >= 3 || startsQuotedValue(text, valueStart) || hasWordChar(text, valueStart, end))) valueEnd = extend(valueStart, end);
    }
    const closer = valueEnd === -1 ? undefined : leadingCloser(text, valueStart, leadingEnd);
    matches.push({ index: m.index, valueStart, valueEnd, covered: false, closer, core: coreEnd === -1 ? undefined : coreEnd });
  }
  // 後ろから見る: 値の位置のスキームが値を持つ（covered）なら、手前のスキームはその語を値にしない
  for (let k = matches.length - 1; k >= 0; k -= 1) {
    const cur = matches[k]!;
    const next = matches[k + 1];
    const valueIsCoveredScheme = next !== undefined && next.index === cur.valueStart && next.covered;
    cur.covered = valueIsCoveredScheme || cur.valueEnd !== -1;
    if (!valueIsCoveredScheme && cur.valueEnd !== -1) pushRange(ranges, text, cur.valueStart, cur.valueEnd, false, { closer: cur.closer, core: cur.core, cont: continuationFlag(text, extend, cur.valueStart, cur.valueEnd) });
  }
}

/** 行頭の秘密ヘッダー（`Name: value`、名前が秘密キー）の値の範囲を集める（複数行引用値・折り返し継続行・部分伏せ字の再検査を含む）。 */
function collectHeaderLineRanges(text: string, facts: QuoteFacts, ranges: SecretRange[]): void {
  let cursor = 0;
  for (const match of text.matchAll(HEADER_PREFIX)) {
    const [whole, , name = ''] = match;
    const valueStart = match.index + whole.length;
    if (match.index < cursor || !isSensitiveTextKey(name)) continue;
    const valueEnd = readHeaderValueEnd(text, valueStart, facts);
    const value = text.slice(valueStart, valueEnd);
    if (value === '' || value.trim() === '') continue;
    pushRange(ranges, text, valueStart, valueEnd, true, { closer: trailingQuoteCloser(text, valueStart, valueEnd) });
    cursor = valueEnd;
  }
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
    pushRange(ranges, text, start, start + value.length, true);
    quotedSpans.push([m.index, m.index + whole.length]);
    // 開き引用符がほかの範囲（`Basic \"\"Cookie:\"` の `\"\"`）に覆われるときは、引用符で囲まれた Cookie ではなく、引用符なしの Cookie として行末まで読む
    conditional.push({
      coverPos: m.index,
      make: () => {
        const unquoted = headerValueRange(text, m.index + quote.length, name, sep, '', facts);
        return unquoted === null || isFullyRedactedRange(text, unquoted.valueStart, unquoted.valueEnd) ? null : { start: unquoted.valueStart, end: unquoted.valueEnd, kind: 'plain' };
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
    if (range === null) {
      INLINE_COOKIE_PREFIX.lastIndex = m.index + 1;
      continue;
    }
    INLINE_COOKIE_PREFIX.lastIndex = range.valueEnd;
    const closer = trailingQuoteCloser(text, range.valueStart, range.valueEnd);
    pushRange(ranges, text, range.valueStart, range.valueEnd, true, { closer });
    pushNestedHeaderRange(text, ranges, range.valueStart, range.valueEnd, closer);
  }
}

/**
 * base main（`0478823`）の引用符の事実と引用区画の読み。**コマンドライン引数の値の読みだけが使う**（AO-029 / #64 まで、base main と同じ範囲を返す。
 * AO-027 で改良した閉じ引用符の探し方〔`QuoteFacts.lastQuoteByRun`・`QuoteTier`〕は、キー・スキーム・ヘッダー・Cookie の読みに使う）。
 */
type LegacyQuoteFacts = { lastUnescapedDouble: number; lastUnescapedSingle: number; lastBackslashedQuote: number };

function legacyQuoteFactsOf(text: string): LegacyQuoteFacts {
  const facts: LegacyQuoteFacts = { lastUnescapedDouble: -1, lastUnescapedSingle: -1, lastBackslashedQuote: -1 };
  let run = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code === 92) {
      run += 1;
      continue;
    }
    if (code === 34 || code === 39) {
      if (run % 2 === 0) {
        if (code === 34) facts.lastUnescapedDouble = i;
        else facts.lastUnescapedSingle = i;
      }
      if (run > 0) facts.lastBackslashedQuote = i;
    }
    run = 0;
  }
  return facts;
}

/** base main の `matchQuotedAt`（多重エスケープ引用符 `\\+["']` は、直前がバックスラッシュの次の引用符まで。`"…"` / `'…'` は `\` が次の 1 文字を飲み込む）。 */
function legacyMatchQuotedAt(text: string, i: number, facts: LegacyQuoteFacts): number {
  const n = text.length;
  const code = text.charCodeAt(i);
  if (code === 92) {
    const bs = backslashRunEnd(text, i);
    const quote = bs < n ? text.charCodeAt(bs) : -1;
    if ((quote !== 34 && quote !== 39) || facts.lastBackslashedQuote < bs + 2) return -1;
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

function isSpaceCode(code: number): boolean {
  return (code >= 9 && code <= 13) || code === 32 || code === 0xa0 || code === 0x1680 || (code >= 0x2000 && code <= 0x200a) || code === 0x2028 || code === 0x2029 || code === 0x202f || code === 0x205f || code === 0x3000 || code === 0xfeff;
}

/**
 * シェルの語（空白で終わる。引用符付きの部分は空白を含んでよく、エスケープされた引用符 `\"…\"` も 1 つのまとまりとして読む）の終端。
 * 閉じない引用符は、ただの文字として読む。コマンドライン引数の値の読み（base main と同じ。AO-029 まで）。
 */
function readShellWordEnd(text: string, from: number, facts: LegacyQuoteFacts): number {
  const n = text.length;
  let i = from;
  while (i < n) {
    const code = text.charCodeAt(i);
    if (isSpaceCode(code)) break;
    if (code === 92 || code === 34 || code === 39) {
      const quotedEnd = legacyMatchQuotedAt(text, i, facts);
      if (quotedEnd !== -1) {
        i = quotedEnd;
        continue;
      }
      i = code === 92 ? backslashRunEnd(text, i) : i + 1;
      continue;
    }
    i += 1;
  }
  return i;
}

/** `from` から、空白・引用符・区切り・バックスラッシュのいずれかまで（値の直後に空白なしで付いた文字）の終端。 */
function attachedRunEnd(text: string, from: number): number {
  let i = from;
  while (i < text.length) {
    const code = text.charCodeAt(i);
    if (isSpaceCode(code) || code === 34 || code === 39 || code === 96 || code === 44 || code === 59 || code === 38 || code === 125 || code === 92) break;
    i += 1;
  }
  return i;
}

/** コマンドライン引数の値を広げる関数（base main の `createValueExtender`。エスケープ引用符の値は、直後に付いた文字まで広げる）。 */
function createCliValueExtender(text: string): CliValueExtender {
  let chainFrom = -1;
  let chainTo = -1;
  return (start, end) => {
    const first = text.charCodeAt(start);
    if (first === 34 || first === 39) return end;
    const base = startsQuotedValue(text, start) ? attachedRunEnd(text, end) : end;
    const next = text.charCodeAt(base);
    if ((next === 10 || next === 13) && base >= chainFrom && base <= chainTo) return chainTo;
    const to = extendWithContinuation(text, base);
    if (to > base) {
      chainFrom = base;
      chainTo = to;
    }
    return to;
  };
}

/**
 * `--password abc` / `-token abc` 形式のコマンドライン引数（名前が秘密キー）の値の範囲を集める。名前の判定は単独・埋め込みを問わず `isSensitiveTextKey`。
 * **コマンドライン引数の値の読みは、AO-029（#64）まで base main（`0478823`）と同じ**（名前・空白・値の探し方・シェルの語の終端・値の延長）。
 * R1-H4 以降に入れたシェルの語としての読み（`--key=value` の語化・引用区画の字句解析との統合・行末の打ち切り・開始位置の拡張）は、収束しなかったため撤去した。
 */
function collectCliFlagRanges(text: string, ranges: SecretRange[], extend: CliValueExtender): void {
  let facts: LegacyQuoteFacts | undefined;
  for (const m of text.matchAll(CLI_FLAG_HEAD)) {
    if (!isSensitiveTextKey(m[1] ?? '')) continue;
    const valueStart = m.index + m[0].length;
    facts ??= legacyQuoteFactsOf(text);
    const wordEnd = readShellWordEnd(text, valueStart, facts);
    if (wordEnd === valueStart) continue;
    pushRange(ranges, text, valueStart, extend(valueStart, wordEnd), false, { cont: false });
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

/**
 * 伏せる範囲（URL 認証情報・認証スキーム・秘密キー・コマンドライン引数・ヘッダー・Cookie の値・既知のトークン・メールアドレス・ホームパス）を、
 * すべて同じ原文から集め、統合して一括で伏せる（AO-026 R2・R4）。
 */
function redactSecretRanges(text: string, collectExtra?: ExtraRangeCollector): string {
  const facts = quoteFactsOf(text);
  const ranges: SecretRange[] = [];
  const userinfoAts = new Set<number>();
  const extend = createValueExtender(text);
  const reader = createWordReader(text, facts);
  collectUrlUserinfoRanges(text, ranges, userinfoAts);
  collectAuthHeaderRanges(text, facts, ranges);
  collectAuthSchemeRanges(text, ranges, extend, reader);
  collectHeaderLineRanges(text, facts, ranges);
  const conditional: ConditionalRange[] = [];
  collectCookieRanges(text, facts, ranges, conditional);
  collectCliFlagRanges(text, ranges, createCliValueExtender(text));
  collectKeyValueRanges(text, ranges, extend, reader);
  collectTokenRanges(text, ranges);
  const settled = settleRanges(text, ranges, conditional, facts, reader);
  collectEmailRanges(text, settled, userinfoAts);
  collectHomeRanges(text, settled);
  collectIdentifierRanges(text, settled);
  if (collectExtra !== undefined) {
    // 呼び出し元が原文の上で決めた範囲は、ほかの範囲と同じく統合してから置換する（先に置換すると値の文法が変わる）
    const covered: number[] = [];
    for (const range of mergeSecretRanges(settled)) covered.push(range.start, range.end);
    const extra = collectExtra(text, covered);
    for (let k = 0; k + 1 < extra.length; k += 2) settled.push({ start: extra[k]!, end: extra[k + 1]!, kind: 'word' });
  }
  return applySecretRanges(text, settled);
}

/**
 * 1 回分の伏せ字化。範囲を原文から集めて統合するため、置換の結果が次の入力として別の文脈になる形（値を伏せたあとに残る引用符・コロン・同じ行の続き）では、
 * 出力に再適用すると変わることがある。通常は `redactText`（固定点まで繰り返す）を使う。固定点に達するまでの回数を測る検証用に公開している。
 */
export function redactTextPass(text: string, collectExtra?: ExtraRangeCollector): string {
  let out = text;

  out = out.replace(PEM_BLOCK, '[REDACTED:PRIVATE_KEY]');
  out = redactSecretRanges(out, collectExtra);

  return out;
}

/** 固定点に達するまで `redactTextPass` を変更ありで繰り返す回数の上限（実際の入力では 2〜3 回で収束する。上限は無限ループの保険）。 */
const MAX_REDACTION_PASSES = 8;

/**
 * 固定点（もう一度適用しても変わらない文字列）まで `redactTextPass` を繰り返す。結果を変える適用は `maxPasses` 回まで許し、その後の検査でも変わるなら、
 * 未収束の結果（後続の規則で分断された伏せ字・値の断片が残りうる）は返さず、全文を `[REDACTED]` にする（安全側。`[REDACTED]` 自体は固定点）。
 * 上限に達する分岐を検査するため、上限を引数にして公開している。通常は `redactText` を使う。
 */
export function redactTextWithPassLimit(text: string, maxPasses: number, collectExtra?: ExtraRangeCollector): string {
  let current = text;
  for (let changes = 0; ; changes += 1) {
    const next = redactTextPass(current, collectExtra);
    if (next === current) return current;
    if (changes >= maxPasses) return REDACTED;
    current = next;
  }
}

/**
 * 自由文から秘密値・個人情報を伏せる。冪等。
 * 範囲の統合で値の一部だけが残る形（引用符が消えて、直後のコロンや同じ行の続きが新たに値の一部になる等）でも、結果が固定点
 * （もう一度適用しても変わらない文字列）になるまで繰り返す。伏せる範囲は増える方向にしか変わらない。
 * 上限（`MAX_REDACTION_PASSES`）までに収束しない入力は、全文を `[REDACTED]` にする（`redactTextWithPassLimit`）。
 */
export function redactText(text: string): string {
  return redactTextWithPassLimit(text, MAX_REDACTION_PASSES);
}

/**
 * `redactText` に、呼び出し元が決める追加の範囲を加えたもの（返却境界が、語ごと伏せる語を指定するために使う。AO-026 R7-1）。
 * `collectExtra` は、各回の入力文字列を受け取り、その文字列の上で伏せる範囲を `[開始, 終了)` の組を平らに並べた配列（`[s0, e0, s1, e1, …]`）で返す。
 * 追加の範囲は共通の規則の範囲と同じ原文から集めて統合し、一括で置換する。共通の規則より先に語を置換してはいけない
 * （`token:` だけが先に伏せられて値の `one two` が残る等、値の文法が変わるため）。固定点の繰り返しと上限での全文伏せは `redactText` と同じ。
 */
export function redactTextWithExtraRanges(text: string, collectExtra: ExtraRangeCollector): string {
  return redactTextWithPassLimit(text, MAX_REDACTION_PASSES, collectExtra);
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
