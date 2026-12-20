/**
 * 【base の返却境界の伏せ字処理（AO-027 独立レビュー R7 の親の裁定）】PR #60 マージ後の main（`0478823`）の `src/core/orchestrator/dag-runner.ts` から、
 * `UNBOUNDED_FORMS` から `redactReturnedText` までを写したもの（`redactReturnedText` を `legacyRedactReturnedTracked` に改名し、`./legacy-redact.ts` から読む点と、最後の呼び出しだけが違う）。
 * 違いは、固定点の反復を `legacyRedactTracked`（置換した範囲を入力の座標で記録しながら、`redactTextWithExtraRanges` と同じ処理）で行い、出力と範囲を返す点（名前も `legacyRedactReturnedTracked`）。
 * **AO-028（#62）で、出力を変えない最適化を加えた**（語の切り出しの 1 回化〔`collectWordRanges`〕・短い英数字だけの語の判定の省略・接尾辞の検査を、変わらないと確かめられるものに限って省く〔`lastSuffixToScan`〕など。
 * 出力が元の処理と同じであることは、`redaction-perf-base.test.ts`・`redaction-perf-equivalence.test.ts`・`scripts/fuzz-redaction-vs-main.ts --same-as` で担保する。改変していない元の処理は `scripts/perf-base/`）。
 * `dag-runner.ts` の `redactReturnedText` は、**base の返却境界の処理の出力に AO-027 の処理をかけ、全体を固定点まで反復**する（`redactComposed`）。
 */
import { isRegexSpaceCode, isSensitiveKey, legacyRedactTrackedWithFacts, redactText } from './legacy-redact.ts';
import type { LegacyTrackedRange, QuoteFacts } from './legacy-redact.ts';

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
 * 記号を含む語で、接尾辞を `redactText` で検査する長さの既定上限（検査するのは、最後の対象の記号または接頭辞・語の開始位置までに始まる接尾辞。`lastSuffixToScan`）。検査量は長さの 2 乗に比例しうるため、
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
 * （単独の `sk-`・`"build"token"…` 等）は直前の文字で除外されることがあるため、記号を含む語では、接尾辞を `redactText` で検査する
 * （規則の列挙や窓の長さに頼らない。検査するのは、最後の対象の記号または接頭辞・語の開始位置までに始まる接尾辞で、それより後ろから始まる接尾辞は、検査しても変わらないと確かめられるので省く。`lastSuffixToScan`）。末尾条件を持つ形式（UUID・16 進）は前後条件を外した形式で検査し、
 * 前後条件を外した形式・正規化したキー名の検査は、全体の検査より先に安く判定するために行う。
 * `maxSuffixScan` を超える記号入りの語は秘密値とみなす。過剰な検出（`task-implementation` が単独の `sk-…` に見える等）は許容し、取りこぼしを許容しない。
 */
export function hasEmbeddedSecret(word: string, maxSuffixScan: number = DEFAULT_MAX_SUFFIX_SCAN): boolean {
  return hasEmbeddedSecretWith(word, maxSuffixScan, true);
}

/** `hasEmbeddedSecret` から、接尾辞を省く判定（`lastSuffixToScan`）を外し、すべての接尾辞を検査するもの（検査用。公開の `hasEmbeddedSecret` の型は変えない）。 */
export function hasEmbeddedSecretUnpruned(word: string, maxSuffixScan: number = DEFAULT_MAX_SUFFIX_SCAN): boolean {
  return hasEmbeddedSecretWith(word, maxSuffixScan, false);
}

function hasEmbeddedSecretWith(word: string, maxSuffixScan: number, pruneInert: boolean): boolean {
  if (word.length > MAX_SCANNED_WORD) return true;
  if (redactText(word) !== word) return true;
  if (UNBOUNDED_FORMS.some((form) => form.test(word))) return true;
  if (hasSensitiveKeyBeforeSeparator(word)) return true;
  // 記号を含まない英数字だけの語で `redactText` が変える形式（AKIA・AIza は前後を問わず検出し、16 進は前後条件を外した形式で検査済み）
  if (!SCAN_RELEVANT_CHAR.test(word)) return false;
  if (word.length > maxSuffixScan) return true;
  // `redactText` が変えない接尾辞（`lastSuffixToScan` より後ろから始まるもの）は検査しない（`pruneInert` を偽にすると、すべての接尾辞を検査する。検査用）
  const lastSuffix = pruneInert ? Math.min(lastSuffixToScan(word), word.length - 1) : word.length - 1;
  for (let i = 1; i <= lastSuffix; i += 1) {
    const suffix = word.slice(i);
    if (redactText(suffix) !== suffix) return true;
  }
  return false;
}

/** `lastSuffixToScan` が、接尾辞の検査を省けない形式として探す語（小文字）: 既知のトークンの接頭辞・JWT のヘッダー・ホームパスの語。 */
const SUFFIX_TRIGGERS: readonly string[] = ['sk-', 'github_pat_', 'xox', 'aiza', 'akia', 'ghp_', 'gho_', 'ghu_', 'ghs_', 'ghr_', 'ey', 'ew', '/home', '/users', '/root', '/mnt'];

/**
 * 語の接尾辞（`word.slice(i)`、`i >= 1`）のうち、`redactText`（base・AO-027 の規則）が変えうるものの開始位置の最大値。これより後ろから始まる接尾辞は、どれも変えないと確かめられる（なければ -1）。
 * 語の末尾側の、英数字と `/` `.` `-` `_` だけでできた部分（ファイル名・パス）は、既知のトークンの接頭辞（`sk-` `github_pat_` `xox` `AIza` `AKIA` `gh?_`）・JWT のヘッダー（`ey` `ew`）・
 * ホームパスの語（`/home` `/Users` `/root` `/mnt`。大文字小文字は区別しない）を含まなければ、その中から始まる接尾辞を、どれも変えない。`redactText` の規則は、次のどれかを要するため:
 * 区切りの記号（`:` `=` `@` `\` と引用符・`<` `[`）、値の前の空白・ゼロ幅の文字（認証スキーム・コマンドライン引数・PEM。語は空白を含まず、上の文字種はこれらを含まない）、
 * 上の接頭辞・語、UUID・16 進値（`hasEmbeddedSecret` が語全体の検査で先に判定する）。したがって、検査が要るのは、末尾側の記号・接頭辞・語（の開始位置）までに始まる接尾辞だけ。
 * 規則を足したときは、この判定を見直す（`redaction-perf-equivalence.test.ts` が、無作為な語で、省いた結果と省かない結果の一致を確かめる）。
 */
export function lastSuffixToScan(word: string): number {
  // 末尾側の「英数字と / . - _ だけ」の部分の手前（それ以外の文字の最後の位置）
  let lastOther = -1;
  for (let i = word.length - 1; i >= 0; i -= 1) {
    const code = word.charCodeAt(i);
    if (!((code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 47 || code === 46 || code === 45 || code === 95)) {
      lastOther = i;
      break;
    }
  }
  // その部分（ASCII だけなので、小文字にしても位置が変わらない）に含まれる接頭辞・語の、最後の開始位置
  const tail = (lastOther === -1 ? word : word.slice(lastOther + 1)).toLowerCase();
  let lastTrigger = -1;
  for (const trigger of SUFFIX_TRIGGERS) {
    const at = tail.lastIndexOf(trigger);
    if (at > lastTrigger) lastTrigger = at;
  }
  return lastTrigger === -1 ? lastOther : lastOther + 1 + lastTrigger;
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

/** 正規表現の `\s` に一致する文字か（`legacy-redact.ts` の定義。語の切り出しを、一致オブジェクトを作らずに行うために使う）。 */
export { isRegexSpaceCode };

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
  return legacyRedactReturnedTrackedWithFacts(text, verdicts, undefined);
}

/** `legacyRedactReturnedTracked` の本体。呼び出し元が `text` について求めた引用符の位置の事実（`firstFacts`）を、1 回目の走査に使う（内部用。公開の関数の引数は 3771d77 から変えない）。 */
export function legacyRedactReturnedTrackedWithFacts(text: string, verdicts: Map<string, boolean>, firstFacts: QuoteFacts | undefined): { output: string; ranges: LegacyTrackedRange[] } {
  // 直前に判定した語と同じ語（`[REDACTED]` が並ぶ入力など）は、語を切り出さず、判定の表も引かない
  let lastWord = '';
  let lastSecret = false;
  return legacyRedactTrackedWithFacts(
    text,
    (current, covered) =>
      collectWordRanges(current, covered, (start, end) => {
        if (end - start === lastWord.length && current.startsWith(lastWord, start)) return lastSecret;
        const word = current.slice(start, end);
        let secret = verdicts.get(word);
        if (secret === undefined) {
          secret = hasEmbeddedSecret(word);
          verdicts.set(word, secret);
        }
        lastWord = word;
        lastSecret = secret;
        return secret;
      }),
    firstFacts,
  );
}

/**
 * 語（空白でない文字の連続。`/\S+/g` と同じ）を、一致オブジェクトを作らずに切り出し、秘密値として伏せる語の範囲（`[開始, 終了)` を平らに並べた配列）を返す。
 * 共通の規則の範囲（`covered`。統合済み・開始位置の昇順）の内側の空白は、語の区切りとみなさずにつなぐ（置換で空白が消えると前後が 1 つの語になるため）。
 * 短い英数字だけの語（`isShortAlnumWord` と同じ定義。切り出しと同時に判定する）は秘密値にならないので、`isSecret` を呼ばない。語の切り出しの状態は、この関数の局所変数だけに持つ（判定の関数の閉包に持たせない。密な入力で遅くなる）。
 * `redactReturnedText`（`dag-runner.ts`）の AO-027 側の語の判定と、base の判定の両方が使う。
 */
export function collectWordRanges(current: string, covered: readonly number[], isSecret: (start: number, end: number) => boolean): number[] {
  const ranges: number[] = [];
  let wordStart = -1;
  let wordEnd = -1;
  let wordShortAlnum = false;
  let cover = 0;
  const length = current.length;
  for (let at = 0; at < length; ) {
    while (at < length && isRegexSpaceCode(current.charCodeAt(at))) at += 1;
    if (at >= length) break;
    const start = at;
    // ASCII の印字文字（33〜126）は空白でないので、関数を呼ばずに進む。切り出しと同時に、短い英数字だけの語かを調べる（語を 2 回走査しない）
    let alnum = true;
    let code = current.charCodeAt(at);
    while (at < length && ((code > 32 && code < 127) || !isRegexSpaceCode(code))) {
      if (!((code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122))) alnum = false;
      code = current.charCodeAt(++at);
    }
    if (wordStart !== -1) {
      // 直前の語との間の空白が、共通の規則の 1 つの範囲に収まるなら、同じ語につなぐ
      while (cover < covered.length && covered[cover + 1]! <= wordEnd) cover += 2;
      if (cover < covered.length && covered[cover]! <= wordEnd && covered[cover + 1]! >= start) {
        wordEnd = at;
        // つないだ語は、共通の規則の範囲の内側の空白を含むので、英数字だけの語ではない
        wordShortAlnum = false;
        continue;
      }
      if (!wordShortAlnum && isSecret(wordStart, wordEnd)) ranges.push(wordStart, wordEnd);
    }
    wordStart = start;
    wordEnd = at;
    wordShortAlnum = alnum && at - start <= 15;
  }
  if (wordStart !== -1 && !wordShortAlnum && isSecret(wordStart, wordEnd)) ranges.push(wordStart, wordEnd);
  return ranges;
}
