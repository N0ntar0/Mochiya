/**
 * 【base の伏せ字処理（AO-027 独立レビュー R7 の親の裁定）】PR #60 マージ後の main（`0478823`）の `src/core/redaction/redact.ts` を写したもの（`redactText` は固定点まで反復する base の伏せ字処理）。
 * AO-027 で置換した範囲を入力の座標で記録する処理（`legacyRedactTracked`）を足し、**AO-028（#62）で、出力を変えない最適化を加えた**
 * （規則が要する文字がない入力での収集の省略・キー・値の走査の省略・割り当ての削減など。詳細は AO-004 §4.7「AO-028」。出力が `0478823` の元の処理と同じであることは、
 * `tests/unit/redaction-perf-base.test.ts`〔`scripts/perf-base/` の写しとの比較〕・`redaction-perf-equivalence.test.ts`・`scripts/fuzz-redaction-vs-main.ts --same-as` で担保する）。
 * 改変していない元の処理は `scripts/perf-base/` にある（性能の比較元）。`redact.ts` の `redactText` は、**base の出力に AO-027 の処理をかけ、全体を固定点まで反復**する
 * （`redactComposed`）。PR の出力は「base の最終出力を、さらに伏せたもの」になり、base に対する漏れは、固定点の反復を含めて構造上起きない。
 * 読みを直すときは `redact.ts` 側で直す（このファイルは base の挙動を保つ）。
 */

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
 * スキームの直後の未引用の値（空白・引用符・区切りを含まない 3 文字以上。正規表現 `/[^\s"'`,;()<>]{3,}/y` と同じ）の終端。3 文字に満たなければ -1。
 * 正規表現の一致オブジェクトを作らずに読む（短い値が密に並ぶ入力の割り当てを減らす）。
 */
export function unquotedAuthValueEnd(text: string, from: number): number {
  const n = text.length;
  let i = from;
  while (i < n) {
    const code = text.charCodeAt(i);
    if (code === 34 || code === 39 || code === 96 || code === 44 || code === 59 || code === 40 || code === 41 || code === 60 || code === 62 || isRegexSpaceCode(code)) break;
    i += 1;
  }
  return i - from >= 3 ? i : -1;
}

/** 正規表現の `\s` に一致する文字か（ECMAScript の WhiteSpace と LineTerminator）。 */
export function isRegexSpaceCode(code: number): boolean {
  if (code < 0x80) return code === 32 || (code >= 9 && code <= 13);
  return code === 0xa0 || code === 0x1680 || (code >= 0x2000 && code <= 0x200a) || code === 0x2028 || code === 0x2029 || code === 0x202f || code === 0x205f || code === 0x3000 || code === 0xfeff;
}
/** 未引用の値が、改行で折り返された継続トークン（行末まで）を伴う場合の続き。スキーム・秘密キー・コマンドライン引数の未引用の値に共通して使う。 */
const VALUE_CONTINUATION = /(?:\r?\n[ \t]+[A-Za-z0-9._~+/=-]{4,}[ \t]*(?=\r?\n|$))*/y;

/** `--password abc` / `-token abc` 形式のコマンドライン引数の、名前と直後の空白（値は `readShellWordEnd` が読む）。直前は行頭か空白。 */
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
type QuoteCloser = { start: number; delim: string; header: boolean };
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
  if (n < 2 || bytes[0] !== 123 /* { */ || bytes[1] !== 34 /* " */) return false;
  let i = 2;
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
 */
function isJwtHeaderThirdChar(code: number): boolean {
  return code === 73 /* I */ || code === 74 /* J */ || code === 75 /* K */ || code === 76 /* L */;
}

/** `text[start..end)` が JWT ヘッダー（`ey[IJKL]` + base64url で、デコードすると JSON オブジェクトの最初の文字列キーで始まる）か。 */
function isJwtHeader(text: string, start: number, end: number): boolean {
  if (end - start < 3 + 4) return false;
  const truncated = end - start > JWT_HEADER_PROBE;
  const probe = text.slice(start, truncated ? start + JWT_HEADER_PROBE : end);
  return isJwtHeaderPrefix(Buffer.from(probe, 'base64url'), truncated);
}

/** JWT のヘッダーの先頭（`{"` の base64url）。入力にこの並びがなければ、JWT の範囲は集まらない。 */
const JWT_HEADER_ANY = /ey[IJKL]/;

/**
 * JWT（`ヘッダー.ペイロード.署名`）の範囲を線形時間で `ranges` へ集める（可変長引数の展開は、大量の JWT でスタックを使い切るため使わない。AO-026 R6-2）。ヘッダーは base64url の区画（直前に英数字が付いていてもよい）の
 * 末尾側にある `ey[IJKL]`（`{"` の base64url）から始まる部分で、`isJwtHeader` を満たすものに限る（`keyJsonParser.test.ts` のような名前を JWT とみなさない）。
 * 区画は、先頭として・ペイロードとして・署名として高々 3 回しか読まず、1 区画内の `ey[IJKL]` ごとの判定は先頭の一定長だけを見る。
 * 一致したあとも次の区画から検査を続ける（署名の区画が次の JWT のヘッダーを兼ねる `JWT1.JWT2…` の連なりの断片を残さない）。
 * 重なる候補は、呼び出し側が範囲統合で 1 つにまとめる。
 */
function collectJwtRanges(text: string, ranges: TokenRange[]): void {
  // ヘッダーは `ey[IJKL]` で始まるので、入力にこの並びがなければ、範囲は 1 つも作られない（区画の走査を省く）
  if (!JWT_HEADER_ANY.test(text)) return;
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
          if (text.charCodeAt(p) === 101 /* e */ && text.charCodeAt(p + 1) === 121 /* y */ && isJwtHeaderThirdChar(text.charCodeAt(p + 2)) && isJwtHeader(text, p, headEnd)) found = p;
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

/** 値全体がすでに `[REDACTED]`（または引用符付き `"[REDACTED]"`）だけであるか判定する。部分的な `[REDACTED]; pref=...` はスキップしない（HIGH-1）。 */
function isFullyRedactedValue(value: string): boolean {
  const trimmed = value.trim();
  return trimmed === REDACTED || trimmed === `"${REDACTED}"` || trimmed === `'${REDACTED}'`;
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

/** ホームパスの範囲を集める。未置換の原文からすべて集め、トークン・メールアドレス等の範囲と統合する（AO-026 R5-1）。 */
function collectHomeRanges(text: string, ranges: SecretRange[]): void {
  for (const [quick, pattern] of HOME_PATTERNS) {
    if (!quick.test(text)) continue;
    for (const match of text.matchAll(pattern)) ranges.push({ start: match.index, end: match.index + (match[1] ?? match[0]).length, kind: 'home' });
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
    if (code === 32 || code === 9 || code === 10 || code === 13 || code === 12 || code === 11) {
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

/** `pos` から秘密値（多重エスケープ引用符・引用符付き文字列・未引用トークン）を線形時間で読み取る。 */
function readValueEnd(text: string, pos: number): number {
  const n = text.length;
  if (pos >= n) return pos;
  const first = text[pos];
  if (first === '\\') {
    let bs = pos;
    while (bs < n && text.charCodeAt(bs) === 92) bs += 1;
    if (bs < n && (text[bs] === '"' || text[bs] === "'")) {
      const delim = text.slice(pos, bs + 1);
      const closeIdx = text.indexOf(delim, bs + 1);
      if (closeIdx !== -1) return closeIdx + delim.length;
    }
  }
  if (first === '"' || first === "'") {
    let i = pos + 1;
    while (i < n) {
      const ch = text[i];
      if (ch === '\\') {
        i += 2;
        continue;
      }
      if (ch === first) return i + 1;
      i += 1;
    }
    return n;
  }
  let i = pos;
  while (i < n) {
    const ch = text[i] ?? '';
    if (ch === '\\') {
      let bs = i;
      while (bs < n && text.charCodeAt(bs) === 92) bs += 1;
      if (bs < n) {
        const next = text[bs];
        if (next === 'n' || next === 'r' || next === 't') break;
        if ((next === 'u' || next === 'U') && bs + 5 <= n) {
          const hex = text.slice(bs + 1, bs + 5).toLowerCase();
          if (hex === '0009' || hex === '000a' || hex === '000d' || hex === '0020') break;
        }
      }
      // エスケープ空白でない連続 `\` は一括スキップして線形時間 O(N) を保証する（R6-LOW-1）
      i = bs;
      continue;
    }
    if (
      ch === ' ' ||
      ch === '\t' ||
      ch === '\r' ||
      ch === '\n' ||
      ch === '"' ||
      ch === "'" ||
      ch === '`' ||
      ch === ',' ||
      ch === ';' ||
      ch === '&' ||
      ch === '}'
    ) {
      break;
    }
    i += 1;
  }
  return i;
}

/**
 * 文脈依存の規則（認証スキーム・秘密キー・コマンドライン引数・ヘッダー・Cookie）の値の範囲は、`SecretRange` として集める。
 * 順に置換すると、前の規則が値を消費した結果、後続の規則の文脈（`buildToken` の直後の `Bearer` が後ろの値のスキームであること等）が消える。
 * `plain` は、引用符を残さず `[REDACTED]` にする範囲（ヘッダー・Cookie）。そうでなければ、引用符付きの値は引用符を保つ（`mask` = `maskValue`）。
 */

/** 範囲を追加する。値全体がすでに `[REDACTED]` なら（置換しても変わらないため）追加しない。 */
function pushRange(ranges: SecretRange[], text: string, start: number, end: number, plain: boolean, extra?: Pick<SecretRange, 'closer'>): void {
  if (end < start || isFullyRedactedValue(text.slice(start, end))) return;
  ranges.push({ start, end, kind: plain ? 'plain' : 'mask', closer: extra?.closer });
}

/** 引用符（`"` / `'` / `\"`）で始まり、同じ引用符で閉じた値 `[start, end)` の閉じ引用符。そうでなければ undefined。 */
function quotedCloser(text: string, start: number, end: number): QuoteCloser | undefined {
  let bs = start;
  while (bs < end && text.charCodeAt(bs) === 92) bs += 1;
  const quote = text.charCodeAt(bs);
  if (bs >= end || (quote !== 34 && quote !== 39)) return undefined;
  const delim = text.slice(start, bs + 1);
  const closeStart = end - delim.length;
  return closeStart > bs && text.startsWith(delim, closeStart) ? { start: closeStart, delim, header: false } : undefined;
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
  return { start: from, delim: text.slice(from, last + 1), header: true };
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
  return a.start - b.start || leadOrderOf(a) - leadOrderOf(b) || b.end - a.end || KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind);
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

/** 原文にすでにある伏せ字（先に置換した PEM のマーカー・前の適用の出力・呼び出し元が持ち込んだもの）。 */
export const EXISTING_MARKER = /\[REDACTED(?::[A-Z_]+)?\]|<HOME>/g;

/**
 * 原文にある伏せ字（`EXISTING_MARKER` の一致）の `[開始, 終了)` を、開始位置の昇順に平らに並べた配列（`[s0, e0, s1, e1, …]`）で返す。
 * 正規表現の一致オブジェクト（伏せ字ごとに配列と文字列）を作らず、`indexOf` で候補を探す（伏せ字が密に並ぶ入力の割り当てを減らす）。一致は重ならない。
 * 一致の規則は `EXISTING_MARKER` と同じ: `[REDACTED]`・`[REDACTED:` + 大文字と `_` の 1 文字以上 + `]`・`<HOME>`。候補が規則を満たさないときは、次の位置から探し直す。
 */
export function existingMarkerSpans(text: string): number[] {
  const spans: number[] = [];
  const n = text.length;
  let redacted = text.indexOf('[REDACTED');
  let home = text.indexOf('<HOME>');
  while (redacted !== -1 || home !== -1) {
    if (home === -1 || (redacted !== -1 && redacted < home)) {
      let end = -1;
      const at = redacted + 9;
      if (text.charCodeAt(at) === 93) {
        end = at + 1;
      } else if (text.charCodeAt(at) === 58) {
        let k = at + 1;
        while (k < n && ((text.charCodeAt(k) >= 65 && text.charCodeAt(k) <= 90) || text.charCodeAt(k) === 95)) k += 1;
        if (k > at + 1 && text.charCodeAt(k) === 93) end = k + 1;
      }
      if (end === -1) {
        redacted = text.indexOf('[REDACTED', redacted + 1);
      } else {
        spans.push(redacted, end);
        redacted = text.indexOf('[REDACTED', end);
        if (home !== -1 && home < end) home = text.indexOf('<HOME>', end);
      }
    } else {
      const end = home + 6;
      spans.push(home, end);
      home = text.indexOf('<HOME>', end);
      if (redacted !== -1 && redacted < end) redacted = text.indexOf('[REDACTED', end);
    }
  }
  return spans;
}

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

/** 統合した範囲を一括で置換する。 */
function applySecretRanges(text: string, ranges: SecretRange[]): string {
  const merged = absorbExistingMarkers(text, mergeSecretRanges(ranges));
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
  // 継続行は `\r?\n[ \t]+` で始まる。値の直後がそうでなければ（多くの値は行末のすぐ後に次の行が始まる）、正規表現を使わずに 0 を返す
  let next = end;
  if (text.charCodeAt(next) === 13) next += 1;
  if (text.charCodeAt(next) !== 10) return end;
  const lead = text.charCodeAt(next + 1);
  if (lead !== 32 && lead !== 9) return end;
  VALUE_CONTINUATION.lastIndex = end;
  return end + (VALUE_CONTINUATION.exec(text)?.[0].length ?? 0);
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

/** 値が引用符（`"` / `'`）、またはバックスラッシュの列に続く引用符（`\\"`）で始まるか。 */
function startsQuotedValue(text: string, start: number): boolean {
  const first = text.charCodeAt(start);
  if (first === 34 || first === 39) return true;
  if (first !== 92) return false;
  const quote = text.charCodeAt(backslashRunEnd(text, start));
  return quote === 34 || quote === 39;
}

/** 値 `[start, end)` を、伏せたあとに残る断片が出ない終端まで広げる関数（`createValueExtender`）。 */
type ValueExtender = (start: number, end: number) => number;

/**
 * 値の終端を広げる関数を作る（1 つの入力に対して 1 つ。直前に読んだ継続行の連なりを覚える）。
 * - 引用符（`"` / `'`）で始まる値: そのまま（引用符を保って伏せる）
 * - エスケープされた引用符（`\"…\"`）で始まる値: 引用符ごと伏せるため、直後に空白なしで付いた文字（`\"a b\"c` の `c`）も含める。その終端の後ろの継続行も含める
 * - 未引用の値: 折り返された継続行まで含める。継続行の連なりの途中の行末から読んでも終端は同じなので、同じ連なりを何度も読まない
 *   （継続行が長く続く入力で、キーごとに連なりの終わりまで読み直して 2 乗時間になるのを避ける）
 */
function createValueExtender(text: string): ValueExtender {
  let chainFrom = -1;
  let chainTo = -1;
  return (start, end) => {
    const first = text.charCodeAt(start);
    if (first === 34 || first === 39) return end;
    // エスケープ引用符の値は、直後に付いた文字まで終端を広げたあとにも継続行を検査する（広げた終端の直後が行末のとき、
    // 継続行を残すと初回に値が残り、再適用で伏せ字になって冪等でなくなる）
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

/** `nested` でない走査が、`nested` の走査を省けるかの判定のために記録する事実（`isInertValueRegion`）。 */
type KeyValueTrace = { inert: boolean };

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
function scanKeyValueRanges(text: string, ranges: SecretRange[], extend: ValueExtender, isSensitive: (start: number, end: number) => boolean, nested: boolean, trace?: KeyValueTrace): boolean {
  const n = text.length;
  let i = 0;
  let escapedBoundary = -1;
  let tookAny = false;

  /** 値 `[valueStart, valueEnd)` を範囲に追加し、走査を再開する位置を返す。 */
  const take = (valueStart: number, valueEnd: number): number => {
    tookAny = true;
    const end = extend(valueStart, valueEnd);
    pushRange(ranges, text, valueStart, end, false, { closer: quotedCloser(text, valueStart, valueEnd) });
    if (!nested) {
      if (trace !== undefined && trace.inert && !isInertValueRegion(text, valueStart, end, isSensitive, false)) trace.inert = false;
      return end;
    }
    // 値の直前は区切り（`:` `=` 空白・エスケープ空白）なので、値の位置のキーは語の境界にある（`\\n` の直後の `Set-Cookie:` 等）
    escapedBoundary = valueStart;
    return valueStart;
  };

  // 未引用の値は、同じ語の途中から読んでも終端が同じ（`token=token=token=…` や `Cookie:\\Cookie:\\…` で 2 乗時間にならない）ため、直前の読みを使い回す
  let runStart = -1;
  let runEnd = -1;
  const readValue = (valueStart: number): number => {
    const quoted = startsQuotedValue(text, valueStart);
    if (!quoted && valueStart >= runStart && valueStart < runEnd) return runEnd;
    const end = readValueEnd(text, valueStart);
    if (!quoted && end > valueStart) {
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
        if (bs < n && isIdentStart(text.charCodeAt(bs))) {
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

    // 3. 未引用キー（`token=X` / `\ttoken=X` / `client_secret: X`）
    if (isIdentStart(text.charCodeAt(i))) {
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
      const sepPos = skipSpaceOrEscapedSpace(text, keyEnd);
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

/**
 * 引用符の位置に関する事実。引用符付きの値の探索を、閉じる引用符がないときに 1 回も走査せず失敗させるために使う。
 * base の規則（このファイル）と AO-027 の規則（`redact.ts`）は同じ事実を使い、同じ入力では 1 回だけ求める（`legacyRedactTracked` の `firstFacts`）。base の規則は先頭の 3 つの項目だけを読む。
 */
export type QuoteFacts = {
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

export function quoteFactsOf(text: string): QuoteFacts {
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
 * `i` から始まる引用符付きの値の終端（排他的）を返す。引用符付きでなければ -1。次の 3 形式（優先順）を線形時間で読む。
 * - 多重エスケープ引用符 `\\+["']` から、直前がバックスラッシュの次の引用符まで（改行を含む）
 * - `"…"` / `'…'`（`\` は次の 1 文字を飲み込む。改行を含む）
 * 閉じる引用符がないときは、位置ごとの走査を繰り返さず `QuoteFacts` で即座に -1 にする。
 */
function matchQuotedAt(text: string, i: number, facts: QuoteFacts): number {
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
function skipHeaderItems(text: string, from: number, facts: QuoteFacts): number {
  const n = text.length;
  let i = from;
  while (i < n) {
    const code = text.charCodeAt(i);
    if (code === 13 || code === 10) break;
    if (code === 92 || code === 34 || code === 39) {
      const quotedEnd = matchQuotedAt(text, i, facts);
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
function readHeaderValueEnd(text: string, from: number, facts: QuoteFacts): number {
  let i = skipHeaderItems(text, from, facts);
  if (i === from) return from;
  for (let fold = foldEndAt(text, i); fold !== -1; fold = foldEndAt(text, i)) i = skipHeaderItems(text, fold, facts);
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
function collectKeyValueRanges(text: string, ranges: SecretRange[], extend: ValueExtender, skipInertNested = true): void {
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
  const trace: KeyValueTrace = { inert: true };
  if (!scanKeyValueRanges(text, ranges, extend, isSensitive, false, trace)) return;
  if (trace.inert && skipInertNested) {
    // 読んだ値のどれにも、値の先頭から続ける走査でだけ見つかる範囲がない（`isInertValueRegion`）。その走査は、同じ範囲を重ねて追加するだけなので、走査せずに同じ範囲（同じ順序・同じ内容の別のオブジェクト）を足す
    const last = ranges.length;
    for (let k = first; k < last; k += 1) {
      const range = ranges[k]!;
      ranges.push({ start: range.start, end: range.end, kind: range.kind, closer: range.closer });
    }
    return;
  }
  scanKeyValueRanges(text, ranges, extend, isSensitive, true);
}

/** キーと値の区切り（`:` `=`）か。 */
function isKeySeparator(code: number): boolean {
  return code === 58 || code === 61;
}

/**
 * 識別子の語 `text[start, end)`（`[A-Za-z0-9_.-]` だけ）が、秘密キーになりうるか。必要条件だけを見る: `false` なら、`isSensitiveTextKey` も `false`
 * （秘密キーの判定は、小文字化・英数字だけにした語が、英字だけの既知の語〔最短は `pwd`〕を含む・で終わることを要するので、英字が 3 文字未満の語は秘密キーにならない）。
 * 数字だけの値・短い語で、語ごとの切り出しと判定の表の検索を省くために使う。
 */
export function mightBeSensitiveKey(text: string, start: number, end: number): boolean {
  if (end - start < 3) return false;
  let letters = 0;
  for (let i = start; i < end; i += 1) {
    const lower = text.charCodeAt(i) | 32;
    if (lower >= 97 && lower <= 122 && ++letters === 3) return true;
  }
  return false;
}

/**
 * キー・値の走査（`scanKeyValueRanges`）が、値の領域 `[start, end)`（走査の再開位置までの、値とその継続行）に、`nested` の走査でだけ見つかる範囲を持たないことの判定。
 * `nested` の走査は、値の先頭から走査を続けるので、値の中の語が秘密キー（`token=token=abc`）なら、その値も範囲にする。領域にバックスラッシュがなく（エスケープの規則が読む）、
 * 引用符で囲まれたキーの候補（`"ident"`）がなく、領域の語が秘密キーにならず（`isSensitive`）、領域の外へはみ出す語がなければ、`nested` の走査は、領域を読み飛ばして同じ位置から続けるだけで、同じ範囲を重ねて追加する。
 * 走査の分岐（未引用キーの候補の語と、それ以外の 1 文字ずつの読み飛ばし）と同じ手順で領域を読む。`digitStart` は、数字で始まる語もキーの候補にするか（AO-027 の走査は真）。
 */
export function isInertValueRegion(text: string, start: number, end: number, isSensitive: (start: number, end: number) => boolean, digitStart: boolean): boolean {
  const n = text.length;
  let i = start;
  while (i < end) {
    const code = text.charCodeAt(i);
    // バックスラッシュは、エスケープの規則が読むので、判定しない
    if (code === 92) return false;
    if (code === 34 || code === 39) {
      // 引用符（通常引用符で囲まれたキーの候補: `"ident"`）。引用符の次が識別子の先頭でない・識別子のあとに同じ引用符が続かない（`"hello world"` の開き引用符）なら、候補ではなく 1 文字だけ進む
      const next = text.charCodeAt(i + 1);
      if (next === 92) return false;
      if (isIdentStart(next)) {
        let keyEnd = i + 2;
        while (keyEnd < n && isIdentChar(text.charCodeAt(keyEnd))) keyEnd += 1;
        let closeAt = keyEnd;
        while (closeAt < n && text.charCodeAt(closeAt) === 92) closeAt += 1;
        if (closeAt < n && text.charCodeAt(closeAt) === code) return false;
      }
      i += 1;
      continue;
    }
    if (isIdentStart(code) || (digitStart && isDigitCode(code))) {
      let keyEnd = i + 1;
      while (keyEnd < n && isIdentChar(text.charCodeAt(keyEnd))) keyEnd += 1;
      if (keyEnd > end) return false;
      // 領域の先頭は、値の直前が区切りなので語の境界。それ以外は、直前の文字が語の文字でないときだけ境界
      const atBoundary = i === start || !isWordChar(text.charCodeAt(i - 1));
      if (atBoundary && mightBeSensitiveKey(text, i, keyEnd) && isSensitive(i, keyEnd)) return false;
      i = keyEnd;
    } else {
      i += 1;
    }
  }
  return true;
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
    pushRange(ranges, text, range.valueStart, range.valueEnd, true, { closer: trailingQuoteCloser(text, range.valueStart, range.valueEnd) });
  }
}

/**
 * `Bearer` / `Basic` / `Token` スキームの語（大文字小文字不問）と直後の空白（`[ \t]+`）は、`collectAuthSchemeRanges` が `schemeWordLengthAt` で探す。値は `collectAuthSchemeRanges` が読む。
 * 直前に英数字が付いた形（`buildBearer demo`）も対象にするため語境界は要求しない（過剰な伏せ字化は許容する）。
 *
 * `text[at..]` が認証スキームの語（`bearer` / `basic` / `token`。大文字小文字を区別しない）で始まるなら、その語の長さ。なければ 0。
 * 正規表現 `/(bearer|basic|token)/i` と同じ一致を、一致オブジェクトを作らずに判定する（`| 32` は ASCII の英字の大文字小文字をそろえる。英字以外の文字は、目的の英字と一致しない）。
 * 密に並ぶ入力で、一致のたびに配列を作る費用（GC）を避けるために使う。
 */
export function schemeWordLengthAt(text: string, at: number): number {
  const first = text.charCodeAt(at) | 32;
  const second = text.charCodeAt(at + 1) | 32;
  if (first === 98) {
    // b-e-a-r-e-r / b-a-s-i-c
    if (second === 101) return (text.charCodeAt(at + 2) | 32) === 97 && (text.charCodeAt(at + 3) | 32) === 114 && (text.charCodeAt(at + 4) | 32) === 101 && (text.charCodeAt(at + 5) | 32) === 114 ? 6 : 0;
    if (second === 97) return (text.charCodeAt(at + 2) | 32) === 115 && (text.charCodeAt(at + 3) | 32) === 105 && (text.charCodeAt(at + 4) | 32) === 99 ? 5 : 0;
    return 0;
  }
  // t-o-k-e-n
  if (first === 116 && second === 111) return (text.charCodeAt(at + 2) | 32) === 107 && (text.charCodeAt(at + 3) | 32) === 101 && (text.charCodeAt(at + 4) | 32) === 110 ? 5 : 0;
  return 0;
}

/** 認証スキームの語（`text[at, at + length)`。`schemeWordLengthAt` が一致した語）のうち、小文字・混在（`basic` / `token` 等）は引用符付きの値だけを対象にする（英文との衝突を避ける）。 */
export function isUnquotedAuthSchemeAt(text: string, at: number, length: number): boolean {
  if (length === 6) return true;
  return text.startsWith('Basic', at) || text.startsWith('BASIC', at) || text.startsWith('Token', at) || text.startsWith('TOKEN', at);
}

/**
 * `Bearer` / `Basic` / `Token` スキームの値の範囲を集める。引用符付き（複数行・多重エスケープ・小文字スキーム含む）・単独の値・
 * 改行で折り返された継続トークンが対象。未引用の `basic` / `token` 小文字は英文との衝突を避け、ヘッダー・秘密キーの規則が担う。
 * 値の位置に別のスキームがあり、そのスキームが値を持つ（その範囲が集まる）ときは、スキームの語自体は値として扱わない
 * （`Token Bearer abc` の `Bearer`）。ほかの規則（秘密キー・コマンドライン引数）の語は、値として扱ったうえで、それぞれの規則が自分の値の範囲を集める。
 */
function collectAuthSchemeRanges(text: string, facts: QuoteFacts, ranges: SecretRange[], extend: ValueExtender): void {
  type SchemeMatch = { index: number; valueStart: number; valueEnd: number; covered: boolean; closer: QuoteCloser | undefined };
  // 一致は順に求め、直前の一致だけを手元の変数に持つ。値の位置に次のスキームが続く（`Token Bearer abc`）連なりだけ、配列にして後ろから決める
  // （一致ごとにオブジェクトを作らない。範囲は連なりごとに決めるので、範囲の追加順は変わるが、範囲は後で整列して統合するので結果は同じ）
  let hasPrev = false;
  let prevIndex = 0;
  let prevValueStart = 0;
  let prevValueEnd = -1;
  let prevCloser: QuoteCloser | undefined;
  let chain: SchemeMatch[] | undefined;
  /** 直前の一致で連なりが終わる。連なりの語を後ろから見る: 値の位置のスキームが値を持つ（covered）なら、手前のスキームはその語を値にしない。 */
  const closeChain = (): void => {
    if (chain === undefined) {
      if (prevValueEnd !== -1) pushRange(ranges, text, prevValueStart, prevValueEnd, false, { closer: prevCloser });
      return;
    }
    chain.push({ index: prevIndex, valueStart: prevValueStart, valueEnd: prevValueEnd, covered: false, closer: prevCloser });
    for (let k = chain.length - 1; k >= 0; k -= 1) {
      const cur = chain[k]!;
      const next = chain[k + 1];
      const valueIsCoveredScheme = next !== undefined && next.index === cur.valueStart && next.covered;
      cur.covered = valueIsCoveredScheme || cur.valueEnd !== -1;
      if (!valueIsCoveredScheme && cur.valueEnd !== -1) pushRange(ranges, text, cur.valueStart, cur.valueEnd, false, { closer: cur.closer });
    }
    chain = undefined;
  };
  // `/(bearer|basic|token)([ \t]+)/gi` の一致を、一致オブジェクトを作らずに順に求める（`schemeWordLengthAt`。一致は重ならず、失敗した位置の次から続ける。正規表現と同じ）
  const n = text.length;
  for (let at = 0; at < n; ) {
    const first = text.charCodeAt(at) | 32;
    const length = first === 98 || first === 116 ? schemeWordLengthAt(text, at) : 0;
    if (length === 0) {
      at += 1;
      continue;
    }
    let gapEnd = at + length;
    while (gapEnd < n && (text.charCodeAt(gapEnd) === 32 || text.charCodeAt(gapEnd) === 9)) gapEnd += 1;
    if (gapEnd === at + length) {
      at += 1;
      continue;
    }
    const valueStart = gapEnd;
    let valueEnd = matchQuotedAt(text, valueStart, facts);
    const closer = valueEnd === -1 ? undefined : quotedCloser(text, valueStart, valueEnd);
    if (valueEnd === -1 && isUnquotedAuthSchemeAt(text, at, length)) {
      const wordEnd = unquotedAuthValueEnd(text, valueStart);
      if (wordEnd !== -1) valueEnd = wordEnd;
    }
    if (valueEnd !== -1) valueEnd = extend(valueStart, valueEnd);
    if (hasPrev) {
      if (at === prevValueStart) {
        // この語は、直前の語の値の位置にある（連なりが続く）
        (chain ??= []).push({ index: prevIndex, valueStart: prevValueStart, valueEnd: prevValueEnd, covered: false, closer: prevCloser });
      } else {
        closeChain();
      }
    }
    hasPrev = true;
    prevIndex = at;
    prevValueStart = valueStart;
    prevValueEnd = valueEnd;
    prevCloser = closer;
    at = gapEnd;
  }
  if (hasPrev) closeChain();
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
        return unquoted === null || isFullyRedactedValue(text.slice(unquoted.valueStart, unquoted.valueEnd)) ? null : { start: unquoted.valueStart, end: unquoted.valueEnd, kind: 'plain' };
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
    pushRange(ranges, text, range.valueStart, range.valueEnd, true, { closer: trailingQuoteCloser(text, range.valueStart, range.valueEnd) });
  }
}

function isSpaceCode(code: number): boolean {
  return (code >= 9 && code <= 13) || code === 32 || code === 0xa0 || code === 0x1680 || (code >= 0x2000 && code <= 0x200a) || code === 0x2028 || code === 0x2029 || code === 0x202f || code === 0x205f || code === 0x3000 || code === 0xfeff;
}

/**
 * シェルの語（空白で終わる。引用符付きの部分は空白を含んでよく、エスケープされた引用符 `\"…\"` も 1 つのまとまりとして読む）の終端。
 * 閉じない引用符は、ただの文字として読む。
 */
function readShellWordEnd(text: string, from: number, facts: QuoteFacts): number {
  const n = text.length;
  let i = from;
  while (i < n) {
    const code = text.charCodeAt(i);
    if (isSpaceCode(code)) break;
    if (code === 92 || code === 34 || code === 39) {
      const quotedEnd = matchQuotedAt(text, i, facts);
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

/** `--password abc` / `-token abc` 形式のコマンドライン引数（名前が秘密キー）の値の範囲を集める。名前の判定は単独・埋め込みを問わず `isSensitiveTextKey`。 */
function collectCliFlagRanges(text: string, facts: QuoteFacts, ranges: SecretRange[], extend: ValueExtender): void {
  // コマンドライン引数は `-` で始まる（`CLI_FLAG_HEAD`）。入力に `-` がなければ、一致しない
  if (!text.includes('-')) return;
  for (const m of text.matchAll(CLI_FLAG_HEAD)) {
    if (!isSensitiveTextKey(m[1] ?? '')) continue;
    const valueStart = m.index + m[0].length;
    const wordEnd = readShellWordEnd(text, valueStart, facts);
    if (wordEnd === valueStart) continue;
    pushRange(ranges, text, valueStart, extend(valueStart, wordEnd), false);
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
function settleRanges(text: string, base: SecretRange[], conditional: ConditionalRange[], facts: QuoteFacts): SecretRange[] {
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
    // 区間の最大値を引く疎な表。`ends` は範囲の終端（延長前の値）。`reach` は、閉じ引用符を持つ範囲では、その閉じ引用符の位置
    // （同じ閉じ引用符を共有する範囲 = 同じ引用の組は、その閉じ引用符を消費したとはみなさない）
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
    let tables: { maxEndIn: (lo: number, hi: number) => number; maxReachIn: (lo: number, hi: number) => number } | undefined;
    const tablesOf = (): NonNullable<typeof tables> =>
      (tables ??= {
        maxEndIn: buildTable(Int32Array.from(sorted, (range) => range.end)),
        maxReachIn: buildTable(Int32Array.from(sorted, (range) => range.closer?.start ?? range.end)),
      });
    let budget = CLOSER_SCAN_BUDGET_FACTOR * text.length;
    for (const range of sorted) {
      for (let step = 0; step < CLOSER_STEPS_PER_RANGE && range.closer !== undefined && budget > 0; step += 1) {
        const closer = range.closer;
        const closeEnd = closer.start + closer.delim.length;
        const lo = lastIndexWhere(n, (k) => sorted[k]!.start <= range.start) + 1;
        const hi = lastIndexWhere(n, (k) => sorted[k]!.start < closeEnd);
        if (lo > hi) break;
        const { maxEndIn, maxReachIn } = tablesOf();
        if (maxReachIn(lo, hi) <= closer.start) break;
        const from = Math.max(maxEndIn(lo, hi), range.end);
        const found = text.indexOf(closer.delim, from);
        budget -= (found === -1 ? text.length : found) - from + 1;
        if (found === -1) {
          // 閉じる引用符がもうない: 閉じていない引用符として、ヘッダー値は内側の範囲の後ろの行末まで、`"` / `'` の引用値は入力の終わりまで読む
          if (closer.header) range.end = Math.max(range.end, readHeaderValueEnd(text, from, facts));
          else if (closer.delim.length === 1) range.end = text.length;
          break;
        }
        const closed = found + closer.delim.length;
        range.end = closer.header ? readHeaderValueEnd(text, closed, facts) : closed;
        range.closer = closer.header ? trailingQuoteCloser(text, range.start, range.end) : { start: found, delim: closer.delim, header: false };
      }
    }
  }
  const added: SecretRange[] = [];
  let addedEnd = -1;
  for (const { coverPos, make } of conditional) {
    // 直前に加えた範囲（行末までの読み）に含まれる位置は、同じ行の続きなので読み直さない（行ごとに 2 乗時間になる入力を避ける）
    if (coverPos < addedEnd || !isCovered(coverPos)) continue;
    const range = make();
    if (range === null) continue;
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
  // ヘッダー・Cookie の規則は `:` を、キーと値の規則は `:` か `=` を要する。入力にこの文字がなければ、範囲は 1 つも作られないので、走査を省く
  const hasColon = text.includes(':');
  const hasSeparator = hasColon || text.includes('=');
  collectUrlUserinfoRanges(text, ranges, userinfoAts);
  if (hasColon) collectAuthHeaderRanges(text, facts, ranges);
  collectAuthSchemeRanges(text, facts, ranges, extend);
  if (hasColon) collectHeaderLineRanges(text, facts, ranges);
  const conditional: ConditionalRange[] = [];
  if (hasColon) collectCookieRanges(text, facts, ranges, conditional);
  collectCliFlagRanges(text, facts, ranges, extend);
  if (hasSeparator) collectKeyValueRanges(text, ranges, extend);
  collectTokenRanges(text, ranges);
  const settled = settleRanges(text, ranges, conditional, facts);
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

// ---------------------------------------------------------------------------
// 以下は、base の処理（上の写し）を、置換した範囲を**入力の座標で記録しながら**実行する追加（AO-027 独立レビュー R7）。上の写しは改変していない。
// ---------------------------------------------------------------------------

/** base が（固定点の反復を含めて）伏せた範囲。入力の座標（`[start, end)`）。`kind` は base の範囲の種別。 */
export type LegacyTrackedRange = { start: number; end: number; kind: RangeKind };

/** 現在の文字列の区間と、入力の区間の対応。`replaced` は、置換で入った文字列（伏せ字）で、入力の区間 `[os, oe)` の全体に対応する。 */
type TrackedSegment = { cs: number; ce: number; os: number; oe: number; replaced: boolean };

/**
 * `redactTextWithPassLimit`（`MAX_REDACTION_PASSES`、`collectExtra` つき）と同じ処理を、置換した範囲を入力の座標で記録しながら行う。
 * `output` は `redactTextWithPassLimit` と同じ出力（固定点）。`ranges` は、各回に置換した範囲を、入力の座標へ戻したもの（伏せ字の途中から始まる範囲は、伏せ字の全体へ広げてある）。
 * 収束しない入力は、`redactTextWithPassLimit` と同じく全文を `[REDACTED]` にし、`ranges` は全体の 1 範囲。
 */
export function legacyRedactTracked(text: string, collectExtra?: ExtraRangeCollector): { output: string; ranges: LegacyTrackedRange[] } {
  return legacyRedactTrackedWithFacts(text, collectExtra, undefined);
}

/**
 * `legacyRedactTracked` の本体。呼び出し元が `text` について求めた引用符の位置の事実（`firstFacts`）があれば、1 回目の走査に使う（同じ入力の走査を重ねない。内部用）。
 * 公開の `legacyRedactTracked` の引数（入力・追加の範囲の収集関数）は、3771d77 から変えない。
 */
export function legacyRedactTrackedWithFacts(text: string, collectExtra: ExtraRangeCollector | undefined, firstFacts: QuoteFacts | undefined): { output: string; ranges: LegacyTrackedRange[] } {
  const recorded: LegacyTrackedRange[] = [];
  let current = text;
  let segments: TrackedSegment[] = [{ cs: 0, ce: text.length, os: 0, oe: text.length, replaced: false }];

  /** 現在の座標 `p` を、入力の座標へ（`end` が真なら、区間の終わりとして）。 */
  const toOriginal = (p: number, end: boolean): number => {
    // `end` なら cs < p <= ce の区間、そうでなければ cs <= p < ce の区間（区間は隙間なく並ぶ）。二分探索
    let lo = 0;
    let hi = segments.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      const s = segments[mid]!;
      if (end ? p <= s.ce : p < s.ce) hi = mid;
      else lo = mid + 1;
    }
    const s = segments[lo]!;
    if (s.replaced) return end ? s.oe : s.os;
    return s.os + Math.min(p - s.cs, s.ce - s.cs);
  };

  /** 置換（現在の座標。開始位置の昇順・重ならない）を適用し、記録・区間の対応を更新する。 */
  const apply = (replacements: ReadonlyArray<{ start: number; end: number; label: string; kind: RangeKind }>): void => {
    if (replacements.length === 0) return;
    scanFrom = 0;
    let out = '';
    let cursor = 0;
    const next: TrackedSegment[] = [];
    for (const r of replacements) {
      const os = toOriginal(r.start, false);
      const oe = toOriginal(r.end, true);
      recorded.push({ start: os, end: oe, kind: r.kind });
      // 置換の手前の、変わらない文字列の区間（現在の区間を分割して引き継ぐ）
      pushUnchanged(next, cursor, r.start, out.length);
      out += current.slice(cursor, r.start);
      next.push({ cs: out.length, ce: out.length + r.label.length, os, oe, replaced: true });
      out += r.label;
      cursor = r.end;
    }
    pushUnchanged(next, cursor, current.length, out.length);
    out += current.slice(cursor);
    current = out;
    segments = next;
  };

  /**
   * 現在の区間 `[from, to)` を、変わらない文字列として、新しい座標 `newStart` から並べる（入力の座標は、含まれる区間の対応から求める）。
   * 呼び出しは `from` の昇順なので、読み始める区間の位置 `scanFrom` は後ろへ進むだけ（置換ごとに先頭から探して 2 乗時間にならない）。
   */
  let scanFrom = 0;
  const pushUnchanged = (target: TrackedSegment[], from: number, to: number, newStart: number): void => {
    let pos = from;
    let at = newStart;
    while (scanFrom < segments.length && segments[scanFrom]!.ce <= pos) scanFrom += 1;
    for (let k = scanFrom; k < segments.length; k += 1) {
      const s = segments[k]!;
      if (s.cs >= to) break;
      const a = Math.max(pos, s.cs);
      const b = Math.min(to, s.ce);
      if (b <= a) continue;
      if (s.replaced) target.push({ cs: at, ce: at + (b - a), os: s.os, oe: s.oe, replaced: true });
      else target.push({ cs: at, ce: at + (b - a), os: s.os + (a - s.cs), oe: s.os + (b - s.cs), replaced: false });
      at += b - a;
      pos = b;
    }
  };

  for (let changes = 0; ; changes += 1) {
    const before = current;
    // PEM のブロックの置換
    const pem: Array<{ start: number; end: number; label: string; kind: RangeKind }> = [];
    for (const match of current.matchAll(PEM_BLOCK)) pem.push({ start: match.index, end: match.index + match[0].length, label: '[REDACTED:PRIVATE_KEY]', kind: 'plain' });
    apply(pem);
    // 範囲の収集と置換（`redactSecretRanges` と `applySecretRanges` の手順）
    // 呼び出し元が `text` について求めた事実があり、1 回目の入力が `text` のままなら（PEM の置換が何も変えなかった）、それを使う（同じ入力の走査を重ねない）
    const facts = firstFacts !== undefined && changes === 0 && current === text ? firstFacts : quoteFactsOf(current);
    const ranges: SecretRange[] = [];
    const userinfoAts = new Set<number>();
    const extend = createValueExtender(current);
    // ヘッダー・Cookie の規則は `:` を、キーと値の規則は `:` か `=` を要する。入力にこの文字がなければ、範囲は 1 つも作られないので、走査を省く
    const hasColon = current.includes(':');
    const hasSeparator = hasColon || current.includes('=');
    collectUrlUserinfoRanges(current, ranges, userinfoAts);
    if (hasColon) collectAuthHeaderRanges(current, facts, ranges);
    collectAuthSchemeRanges(current, facts, ranges, extend);
    if (hasColon) collectHeaderLineRanges(current, facts, ranges);
    const conditional: ConditionalRange[] = [];
    if (hasColon) collectCookieRanges(current, facts, ranges, conditional);
    collectCliFlagRanges(current, facts, ranges, extend);
    if (hasSeparator) collectKeyValueRanges(current, ranges, extend);
    collectTokenRanges(current, ranges);
    const settled = settleRanges(current, ranges, conditional, facts);
    collectEmailRanges(current, settled, userinfoAts);
    collectHomeRanges(current, settled);
    collectIdentifierRanges(current, settled);
    let mergedBeforeExtra: SecretRange[] | undefined;
    if (collectExtra !== undefined) {
      mergedBeforeExtra = mergeSecretRanges(settled);
      const covered: number[] = [];
      for (const range of mergedBeforeExtra) covered.push(range.start, range.end);
      const extra = collectExtra(current, covered);
      // 語を 1 つも足さなかったなら、統合した範囲はそのまま使える（同じ範囲の統合をやり直さない）
      if (extra.length > 0) mergedBeforeExtra = undefined;
      for (let k = 0; k + 1 < extra.length; k += 2) settled.push({ start: extra[k]!, end: extra[k + 1]!, kind: 'word' });
    }
    const merged = absorbExistingMarkers(current, mergedBeforeExtra ?? mergeSecretRanges(settled));
    apply(
      merged.map((range) => ({
        start: range.start,
        end: range.end,
        label: range.kind === 'mask' ? maskValue(current.slice(range.start, range.end)) : RANGE_LABELS[range.kind],
        kind: range.kind,
      })),
    );
    if (current === before) return { output: current, ranges: recorded };
    if (changes >= MAX_REDACTION_PASSES) return { output: REDACTED, ranges: [{ start: 0, end: text.length, kind: 'plain' }] };
  }
}

/**
 * 検査用（テストが使う）: キー・値の範囲を、`nested` の走査を省く最適化（`skipInertNested`）の有無で集める。省いても、範囲（同じ順序・同じ内容）が変わらないことを確かめるために公開している。
 */
export function collectKeyValueRangesForCheck(text: string, skipInertNested: boolean): Array<{ start: number; end: number; kind: string; closer: unknown }> {
  const ranges: SecretRange[] = [];
  collectKeyValueRanges(text, ranges, createValueExtender(text), skipInertNested);
  return ranges.map((range) => ({ start: range.start, end: range.end, kind: range.kind, closer: range.closer }));
}
