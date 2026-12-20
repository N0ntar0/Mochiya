/**
 * 【base の返却境界の伏せ字処理（AO-027 独立レビュー R7 の親の裁定）】PR #60 マージ後の main（`0478823`）の `src/core/orchestrator/dag-runner.ts` から、
 * `UNBOUNDED_FORMS` から `redactReturnedText` までを、**改変せずに**写したもの（`redactReturnedText` を `legacyRedactReturnedTracked` に改名し、`./legacy-redact.ts` から読む点と、最後の呼び出しだけが違う）。
 * 違いは、固定点の反復を `legacyRedactTracked`（置換した範囲を入力の座標で記録しながら、`redactTextWithExtraRanges` と同じ処理）で行い、出力と範囲を返す点（名前も `legacyRedactReturnedTracked`）。
 * `dag-runner.ts` の `redactReturnedText` は、**base の返却境界の処理の出力に AO-027 の処理をかけ、全体を固定点まで反復**する（`redactComposed`）。このファイルは触らない。
 */
import { isSensitiveKey, legacyRedactTracked, redactText } from './legacy-redact.ts';
import type { LegacyTrackedRange } from './legacy-redact.ts';

const UNBOUNDED_FORMS: readonly RegExp[] = [
  /ey[IJKL][A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{3,}\./,
  /[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}/,
  /[0-9a-fA-F]{32}/,
  /[a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:[^\s/@]+@/i,
  /(?:authorization|cookie)[ \t]*:/i,
  /\/home\/[^/\s"'`]+/,
  /\/Users\/[^/\s"'`]+/,
  /\/mnt\/[A-Za-z]\/Users\/[^/\s"'`]+/i,
  /\/root(?=\/|$|["'`])/,
];
/**
 * `redactText` の `key=value` / `key: value` 検出と同じく、キー名に使える文字の並び（区切り `:` `=` の直前）。
 * 共通処理と同じく、キーと区切りの間の JSON エスケープ空白（`\n` `\r` `\t` `\u0009` `\u000a` `\u000d` `\u0020`、多重 `\` 含む）は
 * 長さによらず読み飛ばす（窓の長さに依存しない）。
 */
const KEY_BEFORE_SEPARATOR = /[A-Za-z0-9_.-]+(?=(?:\\+(?:[nrt]|[uU](?:0009|000[aAdD]|0020)))*[:=])/g;
/** `redactText` の規則のうち、前後条件を持つ形式が検出に必要とする記号（区切り・キーと値の区切り・パス・メール・引用符）。 */
const SCAN_RELEVANT_CHAR = /[-_.:=@/\\"'`]/;
/** これより長い空白なしの語は検査せず秘密値とみなす（不透明な長い値は安全側に倒す）。 */
const MAX_SCANNED_WORD = 256;
/**
 * 記号を含む語で、各位置からの接尾辞をすべて `redactText` で検査する長さの既定上限。検査量は長さの 2 乗に比例するため、
 * 返却する自由文ではこれを超える記号入りの語を検査せず語ごと伏せる（過剰な伏せ字化は許容する）。ステップ ID は数が少ないため 200 文字まで検査する。
 */
const DEFAULT_MAX_SUFFIX_SCAN = 128;

/**
 * 区切りの直前のキー名が、前に文字が付いた形も含めて秘密キーか。`redactText` はキー名を正規化（小文字化・記号除去）して判定するため
 * （`T_O_K_E_N=…` → `token`）、正規化後の各接尾辞を `isSensitiveKey` で検査する（`buildp-w-d:…` → `pwd`）。
 */
function hasSensitiveKeyBeforeSeparator(word: string): boolean {
  for (const match of word.matchAll(KEY_BEFORE_SEPARATOR)) {
    const normalized = match[0].toLowerCase().replace(/[^a-z0-9]/g, '');
    for (let i = 0; i < normalized.length; i += 1) {
      if (isSensitiveKey(normalized.slice(i))) return true;
    }
  }
  return false;
}

/**
 * 空白を含まない語に、既知のトークン形式・秘密キーの値が埋め込まれているか。`redactText` の既知形式のうち前後条件が残るもの
 * （単独の `sk-`・`"build"token"…` 等）は直前の文字で除外されることがあるため、記号を含む語ではすべての位置から始まる接尾辞を
 * `redactText` で検査する（規則の列挙や窓の長さに頼らない）。末尾条件を持つ形式（UUID・16 進）は前後条件を外した形式で検査し、
 * 前後条件を外した形式・正規化したキー名の検査は、全体の検査より先に安く判定するために行う。
 * `maxSuffixScan` を超える記号入りの語は秘密値とみなす。過剰な検出（`task-implementation` が単独の `sk-…` に見える等）は許容し、取りこぼしを許容しない。
 */
export function hasEmbeddedSecret(word: string, maxSuffixScan: number = DEFAULT_MAX_SUFFIX_SCAN): boolean {
  if (word.length > MAX_SCANNED_WORD) return true;
  if (redactText(word) !== word) return true;
  if (UNBOUNDED_FORMS.some((form) => form.test(word))) return true;
  if (hasSensitiveKeyBeforeSeparator(word)) return true;
  // 記号を含まない英数字だけの語で `redactText` が変える形式（AKIA・AIza は前後を問わず検出し、16 進は前後条件を外した形式で検査済み）
  if (!SCAN_RELEVANT_CHAR.test(word)) return false;
  if (word.length > maxSuffixScan) return true;
  for (let i = 1; i < word.length; i += 1) {
    const suffix = word.slice(i);
    if (redactText(suffix) !== suffix) return true;
  }
  return false;
}

/**
 * `[start, end)` が、英数字だけの短い語（15 文字以下）か。この語は、`hasEmbeddedSecret` が偽になる（`redactText` の形式は、記号〔`-` `_` `.` `:` `=` `@` `/`〕か 16 文字以上を要する。
 * 秘密キー名は区切りが要る）。密に並ぶ短い語で、語ごとの切り出しと判定の表の検索を省くために使う。`redaction-returned-verdict.test.ts` が、乱数の語で `hasEmbeddedSecret` が偽であることを確かめる。
 */
export function isShortAlnumWord(text: string, start: number, end: number): boolean {
  if (end - start > 15) return false;
  for (let i = start; i < end; i += 1) {
    const code = text.charCodeAt(i);
    if (!((code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122))) return false;
  }
  return true;
}

/** 正規表現の `\s` に一致する文字か（ECMAScript の WhiteSpace と LineTerminator）。語の切り出しを、一致オブジェクトを作らずに行うために使う。 */
export function isRegexSpaceCode(code: number): boolean {
  if (code < 0x80) return code === 32 || (code >= 9 && code <= 13);
  return code === 0xa0 || code === 0x1680 || (code >= 0x2000 && code <= 0x200a) || code === 0x2028 || code === 0x2029 || code === 0x202f || code === 0x205f || code === 0x3000 || code === 0xfeff;
}

/**
 * 自由文の伏せ字化（返却境界用。共通の `redactText` は変えない）。既知形式が埋め込まれた語（`hasEmbeddedSecret`）は、語ごと伏せる。
 * 語の判定は**共通の規則の置換より前の原文**に対して行い、共通の規則の範囲と統合してから一括で置換する（`redactTextWithExtraRanges`。AO-026 R7-1）。
 * 共通の規則で先に置換すると、埋め込まれたトークンがマーカーになって交差していた UUID・16 進値・外側の `sk-` が失われ、語全体を伏せる判定が成立しない
 * （`buildghp_…<UUID>` が `build[REDACTED:API_KEY]-…` のように断片を残す）。固定点の繰り返しと上限での全文伏せも共通の処理のままで、
 * 最後の回でも判定を行うため、結果に語として伏せるべき語は残らない。
 * 語は、共通の規則が伏せる範囲の内側の空白を区切りとみなさずにつなぐ（置換で空白が消えると前後が 1 つの語になるため。`key=' 'tail` の `tail`）。
 * 同じ語の判定は 1 回の呼出しの中（各回の入力をまたいで）で使い回す。判定結果は呼出しの外に残さない。
 * `verdicts`（語 → base の判定）は、呼出し側が渡せる（AO-027 R8 の M1: `redactReturnedText` が、AO-027 側の語の判定で base の判定を再利用して、同じ語の検査を重ねない）。
 */
export function legacyRedactReturnedTracked(text: string, verdicts: Map<string, boolean> = new Map()): { output: string; ranges: LegacyTrackedRange[] } {
  return legacyRedactTracked(text, (current, covered) => {
    const ranges: number[] = [];
    let wordStart = -1;
    let wordEnd = -1;
    let cover = 0;
    const flush = (): void => {
      if (wordStart === -1) return;
      // 短い英数字だけの語は、秘密値にならない（既知の形式・キー名はすべて、記号か 16 文字以上を要する）。語を切り出さず、判定の表も引かない（AO-027 独立レビュー R12 の M2）
      if (isShortAlnumWord(current, wordStart, wordEnd)) return;
      const word = current.slice(wordStart, wordEnd);
      let secret = verdicts.get(word);
      if (secret === undefined) {
        secret = hasEmbeddedSecret(word);
        verdicts.set(word, secret);
      }
      if (secret) ranges.push(wordStart, wordEnd);
    };
    // 語（空白でない文字の連続。`/\S+/g` と同じ）を、一致オブジェクトを作らずに切り出す
    const length = current.length;
    for (let at = 0; at < length; ) {
      while (at < length && isRegexSpaceCode(current.charCodeAt(at))) at += 1;
      if (at >= length) break;
      const start = at;
      while (at < length && !isRegexSpaceCode(current.charCodeAt(at))) at += 1;
      if (wordStart !== -1) {
        // 直前の語との間の空白が、共通の規則の 1 つの範囲に収まるなら、同じ語につなぐ
        while (cover < covered.length && covered[cover + 1]! <= wordEnd) cover += 2;
        if (cover < covered.length && covered[cover]! <= wordEnd && covered[cover + 1]! >= start) {
          wordEnd = at;
          continue;
        }
        flush();
      }
      wordStart = start;
      wordEnd = at;
    }
    flush();
    return ranges;
  });
}
