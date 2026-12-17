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
 */
import { createHash } from 'node:crypto';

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

// ---------------------------------------------------------------------------
// 自由文の伏せ字化
// ---------------------------------------------------------------------------

const PEM_BLOCK =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|$)/g;

/** `scheme://user:pass@host` の認証情報部分。 */
const URL_USERINFO = /\b([a-z][a-z0-9+.-]*:\/\/)([^\s/:@]+):([^\s/@]+)@/gi;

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
 */
const AUTH_SCHEME =
  /\b(?:([Bb][Ee][Aa][Rr][Ee][Rr]|Basic|BASIC|Token|TOKEN)([ \t]+)(\\+["'][\s\S]*?\\+["']|"(?:[^"\\]|\\[\s\S])*"|'(?:[^'\\]|\\[\s\S])*'|[^\s"'`,;()<>]{3,}(?:\r?\n[ \t]+[A-Za-z0-9._~+/=-]{4,}[ \t]*(?=\r?\n|$))*)|([Bb][Aa][Ss][Ii][Cc]|[Tt][Oo][Kk][Ee][Nn])([ \t]+)(\\+["'][\s\S]*?\\+["']|"(?:[^"\\]|\\[\s\S])*"|'(?:[^'\\]|\\[\s\S])*'))/g;

/** `--password abc` / `-token abc` 形式のコマンドライン引数。 */
const CLI_FLAG = /(^|\s)(--?[A-Za-z][A-Za-z0-9-]*)([ \t]+)(?!-)("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^\s"']+)/gm;

/**
 * `key=value` / `key: value` / `"key":\n\n "value"` / `{\"key\":\\n\\n \"value\"}` / `{"key"\n: "value"}`
 * （区切り前後の空白・複数空行・JSON エスケープ空白 `\\n`/`\\r`/`\\t`・任意深度の JSON 文字列化エスケープを含む: R4-HIGH-1）。
 * キーと区切りだけを先に見つけ、秘密キーのときに限って値を読む。
 */
const KEY_SEP = /(?<![A-Za-z0-9_])(\\*["']?)([A-Za-z_][A-Za-z0-9_.-]*)\1((?:\s|\\+[nrt])*[:=](?:\s|\\+[nrt])*)/g;
const VALUE_AT = /(\\+["'])[\s\S]*?\1|"(?:[^"\\]|\\[\s\S])*"|'(?:[^'\\]|\\[\s\S])*'|[^\s"'`,;&}]+/y;

const JWT = /\beyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]*/g;

/** プロバイダー API キー・トークンの既知形式。 */
const API_KEY_PATTERNS: readonly RegExp[] = [
  /(?<![A-Za-z0-9_-])sk-ant-[A-Za-z0-9_-]{8,}/g,
  /(?<![A-Za-z0-9_-])sk-[A-Za-z0-9_-]{10,}/g,
  /(?<![A-Za-z0-9_])gh[pousr]_[A-Za-z0-9]{16,}/g,
  /(?<![A-Za-z0-9_])github_pat_[A-Za-z0-9_]{16,}/g,
  /(?<![A-Za-z0-9_-])xox[abprsoe]?-[A-Za-z0-9-]{8,}/g,
  /(?<![A-Za-z0-9_-])AIza[0-9A-Za-z_-]{20,}/g,
  /(?<![A-Za-z0-9])AKIA[0-9A-Z]{16}(?![A-Za-z0-9])/g,
];

const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g;

/** ユーザーホーム配下のパス（ユーザー名を含む接頭辞を `<HOME>` に置換する）。 */
const WSL_WINDOWS_HOME = /(?<![A-Za-z0-9_.-])\/mnt\/[A-Za-z]\/Users\/[^/\s"'`]+/gi;
const WSL_UNC_HOME = /\\\\+wsl(?:\$|\.localhost)\\+[^\\\s"']+\\+home\\+[^\\\s"']+/gi;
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

/** `KEY_SEP` に一致した秘密キーの値を伏せる。 */
function redactKeyValues(text: string): string {
  let out = '';
  let cursor = 0;
  for (const match of text.matchAll(KEY_SEP)) {
    const [whole, , key = ''] = match;
    const valueStart = match.index + whole.length;
    if (match.index < cursor || !isSensitiveKey(key)) continue;
    VALUE_AT.lastIndex = valueStart;
    const value = VALUE_AT.exec(text)?.[0];
    if (value === undefined || isFullyRedactedValue(value)) continue;
    out += text.slice(cursor, valueStart) + maskValue(value);
    cursor = valueStart + value.length;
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
    if (match.index < cursor || !isSensitiveKey(name)) continue;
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
  out = out.replace(URL_USERINFO, `$1${REDACTED}@`);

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
    if (!isSensitiveKey(flag)) return match;
    return `${pre}${flag}${space}${maskValue(value)}`;
  });

  out = redactKeyValues(out);

  out = out.replace(JWT, '[REDACTED:JWT]');
  for (const pattern of API_KEY_PATTERNS) out = out.replace(pattern, '[REDACTED:API_KEY]');

  out = out.replace(EMAIL, '[REDACTED:EMAIL]');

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
      // スタック・cause・独自プロパティは持ち込まない（生のエラーオブジェクトを永続化境界へ通さない）
      return { name: redactText(obj.name), message: redactText(obj.message) };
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

/** エラーを永続化・表示してよい最小の形（名前と伏せ字化済みメッセージ）にする。 */
export function summarizeError(error: unknown): { name: string; message: string } {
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
