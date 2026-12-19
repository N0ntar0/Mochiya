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

/** `://` の直後に続く `user:pass@`（`scheme://user:pass@host` の認証情報部分）。スキームの側は `redactUrlUserinfo` が線形時間で探す。 */
const URL_USERINFO_AT = /[^\s/:@]+:[^\s/@]+@/y;

/** 行頭のヘッダー風 `Name:` 接頭辞。名前が秘密キーのときだけ値を読む（非秘密行の未閉引用符で後続行を飛ばさない）。 */
const HEADER_PREFIX = /^([ \t]*)([A-Za-z][A-Za-z0-9_-]*)([ \t]*:[ \t]*)/gm;
/**
 * ヘッダー値本体: 引用符付き複数行（行中埋め込み含む）・多重エスケープ引用符・折り返し継続行（RFC 7230 obs-fold）を一括で消費する。
 * 引用符が閉じていない場合は `[^\r\n]` へフォールバックして行末まで安全に消費する（HIGH-1）。
 */
const HEADER_VALUE_AT =
  /(?:\\+["'][\s\S]*?\\+["']|"(?:[^"\\]|\\[\s\S])*"|'(?:[^'\\]|\\[\s\S])*'|[^\r\n])+(?:\r?\n[ \t]+(?:\\+["'][\s\S]*?\\+["']|"(?:[^"\\]|\\[\s\S])*"|'(?:[^'\\]|\\[\s\S])*'|[^\r\n])*)*/y;

/** 行頭・行中を問わない `Authorization:` / `Proxy-Authorization:` ヘッダー（大文字小文字不問・複数行引用値・折り返し継続行含む）。 */
const AUTH_HEADER =
  /(?<![A-Za-z0-9_-])((?:proxy-)?authorization)([ \t]*:[ \t]*(?:\r?\n[ \t]+)?)((?:\\+["'][\s\S]*?\\+["']|"(?:[^"\\]|\\[\s\S])*"|'(?:[^'\\]|\\[\s\S])*'|[^\r\n])+(?:\r?\n[ \t]+(?:\\+["'][\s\S]*?\\+["']|"(?:[^"\\]|\\[\s\S])*"|'(?:[^'\\]|\\[\s\S])*'|[^\r\n])*)*)/gi;

/** 引用符で囲まれた Cookie / Set-Cookie ヘッダー（大文字小文字不問）。閉じ引用符までを伏せて後続の URL 等を保つ。 */
const QUOTED_INLINE_COOKIE = /(["'`])((?:set-)?cookie)([ \t]*:[ \t]*)([^\r\n]*?)\1/gi;

/** 行頭以外（`log COOKIE: sid=first;\n pref=FoldedProbe` 等）の未引用 Cookie ヘッダー。引用内改行および折り返し継続行を含む。 */
const INLINE_COOKIE =
  /(?<![A-Za-z0-9_-])((?:set-)?cookie)([ \t]*:[ \t]*)((?:\\+["'][\s\S]*?\\+["']|"(?:[^"\\]|\\[\s\S])*"|'(?:[^'\\]|\\[\s\S])*'|[^\r\n])+(?:\r?\n[ \t]+(?:\\+["'][\s\S]*?\\+["']|"(?:[^"\\]|\\[\s\S])*"|'(?:[^'\\]|\\[\s\S])*'|[^\r\n])*)*)/gi;

/**
 * `Bearer` / `Basic` / `Token` スキーム。引用符付き（複数行・多重エスケープ・小文字スキーム含む）・単独の値・
 * 改行で折り返された継続トークンを伏せる。未引用の `basic` / `token` 小文字は英文との衝突を避け、ヘッダー規則が担う。
 * 直前に英数字が付いた形（`buildBearer demo`）も対象にするため語境界は要求しない（過剰な伏せ字化は許容する）。
 */
const AUTH_SCHEME =
  /(?:([Bb][Ee][Aa][Rr][Ee][Rr]|Basic|BASIC|Token|TOKEN)([ \t]+)(\\+["'][\s\S]*?\\+["']|"(?:[^"\\]|\\[\s\S])*"|'(?:[^'\\]|\\[\s\S])*'|[^\s"'`,;()<>]{3,}(?:\r?\n[ \t]+[A-Za-z0-9._~+/=-]{4,}[ \t]*(?=\r?\n|$))*)|([Bb][Aa][Ss][Ii][Cc]|[Tt][Oo][Kk][Ee][Nn])([ \t]+)(\\+["'][\s\S]*?\\+["']|"(?:[^"\\]|\\[\s\S])*"|'(?:[^'\\]|\\[\s\S])*'))/g;

/** `--password abc` / `-token abc` 形式のコマンドライン引数。 */
const CLI_FLAG = /(^|\s)(--?[A-Za-z][A-Za-z0-9-]*)([ \t]+)(?!-)("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^\s"']+)/gm;

/**
 * 既知のトークン形式。いずれも直前の文字を条件にしない（`build_ghp_…` のように英数字が直接付いた形も伏せる）。
 * 一致範囲は未置換の原文に対してすべて集め、重なる範囲を統合してから一括で置換する（`redactKnownTokens`）。
 * 形式を足すときは、実在する形式の接頭辞と長さに基づき、通常の識別子・ファイル名と衝突しない範囲に絞る。
 */
const TOKEN_PATTERNS: readonly RegExp[] = [
  // Anthropic: `sk-ant-api03-…`。接頭辞が固有なので前後を問わない
  /sk-ant-[A-Za-z0-9_-]{8,}/g,
  // OpenAI のプロジェクト・サービスアカウント・管理キー。`risk-admin-panel` 等との衝突を避け、先頭 60 文字以内に数字を含み 20 文字以上のものに限る
  /sk-(?:proj|svcacct|admin)-(?=[A-Za-z0-9_-]{0,60}[0-9])[A-Za-z0-9_-]{20,}/g,
  // 汎用 `sk-`: 単独の語として現れるときは 10 文字以上（従来どおり）。
  /(?<![A-Za-z0-9_-])sk-[A-Za-z0-9_-]{10,}/g,
  // 英数字が直接付いた旧形式（`sk-` + 48 文字程度のランダムな英数字）。`task-implementation-plan` や `task-<16 進の ID>` 等を壊さないよう、
  // 区切りを含まず、先頭 60 文字以内に数字・大文字・小文字をすべて含む 32 文字以上に限る
  /sk-(?=[A-Za-z0-9]{0,60}[0-9])(?=[A-Za-z0-9]{0,60}[A-Z])(?=[A-Za-z0-9]{0,60}[a-z])[A-Za-z0-9]{32,}/g,
  /gh[pousr]_[A-Za-z0-9]{16,}/g,
  /github_pat_[A-Za-z0-9_]{16,}/g,
  /xox[abprsoe]?-[A-Za-z0-9-]{8,}/g,
  /AIza[0-9A-Za-z_-]{20,}/g,
];

/** AKIA は固定長のため、先頭が重なる形（`AKIAAKIA…`）の取りこぼしを避けるよう先読みで全開始位置を列挙する。 */
const AKIA_AT = /(?=(AKIA[0-9A-Z]{16}))/g;

/** デコードした JWT ヘッダーの先頭（`{"alg":` / `{"typ":` / `{"kid":` 等。最初のキーまでを見る）。 */
const JWT_HEADER_DECODED = /^\{"[A-Za-z0-9_$.-]{1,24}"\s*:/;
/** ヘッダーの判定に使う先頭の文字数（デコードして最初のキーまで読めれば足りる。長いヘッダーでも検査量を一定にする）。 */
const JWT_HEADER_PROBE = 48;

type TokenRange = { start: number; end: number; jwt: boolean };

function isBase64UrlCode(code: number): boolean {
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95 || code === 45;
}

/** `text[start..end)` が JWT ヘッダー（`eyJ` + base64url で、デコードすると `{"<キー>":` で始まる）か。 */
function isJwtHeader(text: string, start: number, end: number): boolean {
  if (end - start < 3 + 4) return false;
  const probe = text.slice(start, Math.min(end, start + JWT_HEADER_PROBE));
  return JWT_HEADER_DECODED.test(Buffer.from(probe, 'base64url').toString('latin1'));
}

/**
 * JWT（`ヘッダー.ペイロード.署名`）の範囲を線形時間で列挙する。ヘッダーは base64url の区画（直前に英数字が付いていてもよい）の
 * 末尾側にある `eyJ` から始まる部分で、`isJwtHeader` を満たすものに限る（`keyJsonParser.test.ts` のような名前を JWT とみなさない）。
 * 区画は高々 3 回しか読まず、1 区画内の `eyJ` ごとの判定は先頭の一定長だけを見る。
 */
function findJwtRanges(text: string): TokenRange[] {
  const n = text.length;
  const ranges: TokenRange[] = [];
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
    const payloadStart = headEnd + 1;
    const payloadEnd = text.charCodeAt(headEnd) === 46 ? segmentEnd(payloadStart) : -1;
    if (payloadEnd - payloadStart >= 4 && text.charCodeAt(payloadEnd) === 46) {
      const signatureEnd = segmentEnd(payloadEnd + 1);
      let found = -1;
      for (let p = i; p + 2 < headEnd && found === -1; p += 1) {
        if (text.charCodeAt(p) === 101 /* e */ && text.charCodeAt(p + 1) === 121 /* y */ && text.charCodeAt(p + 2) === 74 /* J */ && isJwtHeader(text, p, headEnd)) found = p;
      }
      if (found !== -1) {
        ranges.push({ start: found, end: signatureEnd, jwt: true });
        i = signatureEnd;
        continue;
      }
    }
    i = headEnd;
  }
  return ranges;
}

/**
 * 既知のトークン形式を伏せる。全形式の一致範囲を未置換の原文に対して集め、重なる（または隣り合う）範囲を統合してから
 * 一括で置換する。形式ごとに順に置換すると、内側の形式（`ghp_`）が先に置換されて外側の形式（`github_pat_…`）の一部が断片として残るため。
 */
function redactKnownTokens(text: string): string {
  const ranges: TokenRange[] = findJwtRanges(text);
  for (const pattern of TOKEN_PATTERNS) {
    for (const match of text.matchAll(pattern)) ranges.push({ start: match.index, end: match.index + match[0].length, jwt: false });
  }
  for (const match of text.matchAll(AKIA_AT)) ranges.push({ start: match.index, end: match.index + (match[1] ?? '').length, jwt: false });
  if (ranges.length === 0) return text;

  ranges.sort((a, b) => a.start - b.start || b.end - a.end);
  let out = '';
  let cursor = 0;
  let current: TokenRange | undefined;
  const flush = (): void => {
    if (current === undefined) return;
    out += text.slice(cursor, current.start) + (current.jwt ? '[REDACTED:JWT]' : '[REDACTED:API_KEY]');
    cursor = current.end;
  };
  for (const range of ranges) {
    if (current !== undefined && range.start <= current.end) {
      // 統合後の種別（`[REDACTED:JWT]` / `[REDACTED:API_KEY]`）は、より広く覆う側に合わせる
      const wider = range.end - range.start > current.end - current.start;
      current = { start: current.start, end: Math.max(current.end, range.end), jwt: wider ? range.jwt : current.jwt };
      continue;
    }
    flush();
    current = { ...range };
  }
  flush();
  return out + text.slice(cursor);
}

/** メールアドレスの `@` の直後（ドメイン部分）。ローカル部は `redactEmails` が線形時間で探す。 */
const EMAIL_DOMAIN_AT = /[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/y;

/** ユーザーホーム配下のパス（ユーザー名を含む接頭辞を `<HOME>` に置換する）。 */
const WSL_WINDOWS_HOME = /(?<![A-Za-z0-9_.-])\/mnt\/[A-Za-z]\/Users\/[^/\s"'`]+/gi;
const WSL_UNC_HOME = /(?<!\\)\\\\+wsl(?:\$|\.localhost)\\+[^\\\s"']+\\+home\\+[^\\\s"']+/gi;
const WINDOWS_HOME = /[A-Za-z]:[\\/]{1,2}Users[\\/]{1,2}[^\\/\r\n"'<>|?*:]+/gi;
const MACOS_HOME = /(?<![A-Za-z0-9_.-])\/Users\/[^/\s"'`]+/g;
const LINUX_HOME = /(?<![A-Za-z0-9_.-])\/home\/[^/\s"'`]+/g;
const ROOT_HOME = /(?<![A-Za-z0-9_.-])\/root(?=\/|\s|$|["'`])/g;

const UUID = /\b[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\b/g;
const LONG_HEX = /\b[0-9a-fA-F]{32,}\b/g;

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
 * `scheme://user:pass@host` の認証情報を `[REDACTED]` にする。`://` を起点に左右を読むため、長い英数字の連続でも線形時間で終わる
 * （スキームの先頭を各位置から試す正規表現は、区切りの多い長い入力で 2 乗時間になる）。
 */
function redactUrlUserinfo(text: string): string {
  let out = '';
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
        out += `${text.slice(cursor, sep + 3)}${REDACTED}@`;
        cursor = sep + 3 + userinfo.length;
        sep = text.indexOf('://', cursor);
        continue;
      }
    }
    sep = text.indexOf('://', sep + 3);
  }
  return out + text.slice(cursor);
}

/** メールアドレスを `[REDACTED:EMAIL]` にする。`@` を起点に左右を読むため、長い英数字の連続でも線形時間で終わる。 */
function redactEmails(text: string): string {
  let out = '';
  let cursor = 0;
  let at = text.indexOf('@');
  while (at !== -1) {
    let start = at;
    while (start > cursor && isEmailLocalChar(text.charCodeAt(start - 1))) start -= 1;
    if (start < at) {
      EMAIL_DOMAIN_AT.lastIndex = at + 1;
      const domain = EMAIL_DOMAIN_AT.exec(text)?.[0];
      if (domain !== undefined) {
        out += `${text.slice(cursor, start)}[REDACTED:EMAIL]`;
        cursor = at + 1 + domain.length;
        at = text.indexOf('@', cursor);
        continue;
      }
    }
    at = text.indexOf('@', at + 1);
  }
  return out + text.slice(cursor);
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
 * 線形時間 O(N) のキー・値スキャナ（R5-HIGH-1 / R5-LOW-1 / R5-LOW-2）。
 * - `key=value` / `key: value` / `"key"\n:\n"value"` / 多重 JSON 文字列化（`\"` / `\\\"` / `\n` / `\t` / `\u000a`）をすべて検出し、
 *   秘密キーのときだけ値を伏せる。
 * - `\n`・`\t`・`\` の大量連続入力でもバックトラックせず線形時間で完了する。
 */
function redactKeyValues(text: string): string {
  const n = text.length;
  let out = '';
  let cursor = 0;
  let i = 0;
  let escapedBoundary = -1;

  while (i < n) {
    const ch = text[i] ?? '';

    // 1. バックスラッシュ始まり: `\token=X` / `\refresh_token=X` のように `\` 直後の `t`/`r`/`n` が秘密キー先頭である場合を先に検査し、
    //    該当しなければエスケープ空白として読み飛ばす（R6-HIGH-1）。エスケープ引用符はキー候補として検査する。
    if (ch === '\\') {
      let bs = i;
      while (bs < n && text.charCodeAt(bs) === 92) bs += 1;
      const escSpaceEnd = matchEscapedSpace(text, i);
      if (escSpaceEnd !== -1) {
        if (bs < n && isIdentStart(text.charCodeAt(bs))) {
          let keyEnd = bs + 1;
          while (keyEnd < n && isIdentChar(text.charCodeAt(keyEnd))) keyEnd += 1;
          const maybeKey = text.slice(bs, keyEnd);
          if (isSensitiveTextKey(maybeKey)) {
            const sepPos = skipSpaceOrEscapedSpace(text, keyEnd);
            if (sepPos < n && (text[sepPos] === ':' || text[sepPos] === '=')) {
              const valueStart = skipSpaceOrEscapedSpace(text, sepPos + 1);
              const valueEnd = readValueEnd(text, valueStart);
              if (valueEnd > valueStart) {
                const value = text.slice(valueStart, valueEnd);
                if (!isFullyRedactedValue(value)) {
                  out += text.slice(cursor, valueStart) + maskValue(value);
                  cursor = valueEnd;
                }
                i = valueEnd;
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
      const keyStart = bs + 1;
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
        let cbs = keyEnd;
        while (cbs < n && text.charCodeAt(cbs) === 92) cbs += 1;
        if (cbs > keyEnd && cbs < n && text[cbs] === quoteChar) afterClose = cbs + 1;
      }
      if (afterClose === -1) {
        i = keyEnd;
        continue;
      }
      const key = text.slice(keyStart, keyEnd);
      if (!isSensitiveTextKey(key)) {
        i = afterClose;
        continue;
      }
      const sepPos = skipSpaceOrEscapedSpace(text, afterClose);
      if (sepPos >= n || (text[sepPos] !== ':' && text[sepPos] !== '=')) {
        i = afterClose;
        continue;
      }
      const valueStart = skipSpaceOrEscapedSpace(text, sepPos + 1);
      const valueEnd = readValueEnd(text, valueStart);
      if (valueEnd <= valueStart) {
        i = valueStart;
        continue;
      }
      const value = text.slice(valueStart, valueEnd);
      if (!isFullyRedactedValue(value)) {
        out += text.slice(cursor, valueStart) + maskValue(value);
        cursor = valueEnd;
      }
      i = valueEnd;
      continue;
    }

    // 2. 通常引用符で囲まれたキー（`"client_secret": ...` / `"\token": ...` / `'password': ...`）
    if (ch === '"' || ch === "'") {
      let keyStart = i + 1;
      if (keyStart < n && text[keyStart] === '\\') keyStart += 1;
      if (keyStart >= n || !isIdentStart(text.charCodeAt(keyStart))) {
        i += 1;
        continue;
      }
      let keyEnd = keyStart + 1;
      while (keyEnd < n && isIdentChar(text.charCodeAt(keyEnd))) keyEnd += 1;
      if (keyEnd >= n || text[keyEnd] !== ch) {
        i += 1;
        continue;
      }
      const afterClose = keyEnd + 1;
      const key = text.slice(keyStart, keyEnd);
      if (!isSensitiveTextKey(key)) {
        i = afterClose;
        continue;
      }
      const sepPos = skipSpaceOrEscapedSpace(text, afterClose);
      if (sepPos >= n || (text[sepPos] !== ':' && text[sepPos] !== '=')) {
        i = afterClose;
        continue;
      }
      const valueStart = skipSpaceOrEscapedSpace(text, sepPos + 1);
      const valueEnd = readValueEnd(text, valueStart);
      if (valueEnd <= valueStart) {
        i = valueStart;
        continue;
      }
      const value = text.slice(valueStart, valueEnd);
      if (!isFullyRedactedValue(value)) {
        out += text.slice(cursor, valueStart) + maskValue(value);
        cursor = valueEnd;
      }
      i = valueEnd;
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
      const key = text.slice(i, keyEnd);
      if (!isSensitiveTextKey(key)) {
        i = keyEnd;
        continue;
      }
      const sepPos = skipSpaceOrEscapedSpace(text, keyEnd);
      if (sepPos >= n || (text[sepPos] !== ':' && text[sepPos] !== '=')) {
        i = keyEnd;
        continue;
      }
      const valueStart = skipSpaceOrEscapedSpace(text, sepPos + 1);
      const valueEnd = readValueEnd(text, valueStart);
      if (valueEnd <= valueStart) {
        i = valueStart;
        continue;
      }
      const value = text.slice(valueStart, valueEnd);
      if (!isFullyRedactedValue(value)) {
        out += text.slice(cursor, valueStart) + maskValue(value);
        cursor = valueEnd;
      }
      i = valueEnd;
      continue;
    }

    i += 1;
  }

  return out + text.slice(cursor);
}

/** `HEADER_PREFIX` に一致した秘密ヘッダーの値を伏せる（複数行引用値・折り返し継続行・部分伏せ字の再検査を含む）。 */
function redactHeaderLines(text: string): string {
  let out = '';
  let cursor = 0;
  for (const match of text.matchAll(HEADER_PREFIX)) {
    const [whole, , name = ''] = match;
    const valueStart = match.index + whole.length;
    if (match.index < cursor || !isSensitiveTextKey(name)) continue;
    HEADER_VALUE_AT.lastIndex = valueStart;
    const value = HEADER_VALUE_AT.exec(text)?.[0];
    if (value === undefined || value.trim() === '' || isFullyRedactedValue(value)) continue;
    out += text.slice(cursor, valueStart) + REDACTED;
    cursor = valueStart + value.length;
  }
  return out + text.slice(cursor);
}

/** 自由文から秘密値・個人情報を伏せる。冪等。 */
export function redactText(text: string): string {
  let out = text;

  out = out.replace(PEM_BLOCK, '[REDACTED:PRIVATE_KEY]');
  out = redactUrlUserinfo(out);

  // 引用符付き複数行 Bearer/Basic/Token（小文字スキーム含む）および Authorization ヘッダーを先に処理する（H1）
  out = out.replace(AUTH_HEADER, (match, name: string, sep: string, value: string) => {
    if (isFullyRedactedValue(value)) return match;
    return `${name}${sep}${REDACTED}`;
  });
  out = out.replace(
    AUTH_SCHEME,
    (_m, s1: string | undefined, sp1: string | undefined, v1: string | undefined, s2: string | undefined, sp2: string | undefined, v2: string | undefined) => {
      const scheme = s1 ?? s2 ?? '';
      const space = sp1 ?? sp2 ?? ' ';
      const value = v1 ?? v2 ?? '';
      return `${scheme}${space}${maskValue(value)}`;
    },
  );

  out = redactHeaderLines(out);
  out = out.replace(QUOTED_INLINE_COOKIE, (_m, quote: string, name: string, sep: string) => `${quote}${name}${sep}${REDACTED}${quote}`);
  out = out.replace(INLINE_COOKIE, (match, name: string, sep: string, value: string, offset: number, full: string) => {
    if (isFullyRedactedValue(value)) return match;
    const prev = offset > 0 ? full[offset - 1] : '';
    if ((prev === "'" || prev === '"' || prev === '`') && value.startsWith(`${REDACTED}${prev}`)) return match;
    return `${name}${sep}${REDACTED}`;
  });

  out = out.replace(CLI_FLAG, (match, pre: string, flag: string, space: string, value: string) => {
    if (!isSensitiveTextKey(flag)) return match;
    return `${pre}${flag}${space}${maskValue(value)}`;
  });

  out = redactKeyValues(out);

  out = redactKnownTokens(out);

  out = redactEmails(out);

  out = out.replace(WSL_UNC_HOME, '<HOME>');
  out = out.replace(WSL_WINDOWS_HOME, '<HOME>');
  out = out.replace(WINDOWS_HOME, '<HOME>');
  out = out.replace(MACOS_HOME, '<HOME>');
  out = out.replace(LINUX_HOME, '<HOME>');
  out = out.replace(ROOT_HOME, '<HOME>');

  out = out.replace(UUID, '[REDACTED:UUID]');
  out = out.replace(LONG_HEX, '[REDACTED:HEX]');

  return out;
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
