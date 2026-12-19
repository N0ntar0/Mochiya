/**
 * ISO 8601 日時文字列のスキーマ（Zod 3 互換）。
 *
 * Zod 4 の `z.string().datetime({ offset: true })` は Zod 3 より厳格で、`+0900`（コロン無しのオフセット）・
 * 秒の無い `2025-01-01T00:00+09:00`・`+24:00` 等の範囲外オフセットを拒否する。永続化済みの値と外部ツールの出力が
 * Zod 3 で受理されていた形を、移行で黙って拒否しないよう、Zod 3.25 の `datetimeRegex({ offset: true })` と同じ
 * 正規表現を保持する（`tests/unit/iso-datetime-compat.test.ts` が形式ごとの受理・拒否を固定する）。
 *
 * 受理: `YYYY-MM-DDTHH:mm[:ss[.fff…]]` + (`Z` | `±HH:mm` | `±HHmm`)。うるう年を含む日付の妥当性は検証する。
 * 拒否: 小文字 `z`、オフセット無し、`±HH` のみ、空白区切り、日付のみ。
 */
import { z } from 'zod';

const DATE_SOURCE =
  '((\\d\\d[2468][048]|\\d\\d[13579][26]|\\d\\d0[48]|[02468][048]00|[13579][26]00)-02-29|\\d{4}-((0[13578]|1[02])-(0[1-9]|[12]\\d|3[01])|(0[469]|11)-(0[1-9]|[12]\\d|30)|(02)-(0[1-9]|1\\d|2[0-8])))';
const TIME_SOURCE = '([01]\\d|2[0-3]):[0-5]\\d(:[0-5]\\d(\\.\\d+)?)?';

/** Zod 3.25 の `datetimeRegex({ offset: true })` と同一。 */
export const ISO_DATETIME_WITH_OFFSET = new RegExp(`^${DATE_SOURCE}T${TIME_SOURCE}(Z|([+-]\\d{2}:?\\d{2}))$`);

/** Zod 3 の `z.string().datetime({ offset: true })` と同じ文字列を受理するスキーマ。 */
export function isoDatetimeWithOffset(): z.ZodString {
  return z.string().regex(ISO_DATETIME_WITH_OFFSET, 'Invalid datetime');
}
