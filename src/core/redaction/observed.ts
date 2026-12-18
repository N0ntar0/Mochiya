/**
 * 外部（T3）が観測した値の共通サニタイザ（AO-016 R3-2）。
 *
 * T3 が返す provider / model / effort / runtimeMode / スレッドのタイトル等は、Mochiya の設定にも許可ルートにも
 * 由来しない外部入力であり、秘密値・個人識別子が混ざり得る（`redactText` は英数字だけの値を検出できない）。
 * 応答・決定ログ・チェックポイント・WAL など**永続化・返却の境界**へ渡す前に、必ずここを通す。
 *
 * - 許可リスト（ルート・カタログ・設定が持つ識別子）に**完全一致**する値だけ平文で通す。
 * - それ以外は不可逆ハッシュ `obs_<32 hex>`（同じ値は同じ ID になるので不一致の追跡はできる）。
 * - 文字列でない・空の値は固定コード `unrecognized`。
 * 比較（照合・不一致検知）は呼び出し側が**生の値**でメモリ上だけで行い、ここへは表示・保存用の値だけを渡す。
 */
import { createHash } from 'node:crypto';

/** 文字列でない・空の観測値を表す固定コード。 */
export const UNRECOGNIZED_OBSERVED = 'unrecognized';

/** 外部観測値の不可逆ハッシュ（固定プレフィックス付き SHA-256 の先頭 128 bit）。生の値は復元できない。 */
export function hashObservedValue(value: string): string {
  return `obs_${createHash('sha256').update(`mochiya:observed-value:v1\0${value}`, 'utf8').digest('hex').slice(0, 32)}`;
}

/** 外部観測値を表示・保存用に無害化する。`allowed` に完全一致するときだけ平文。 */
export function sanitizeObservedValue(value: unknown, allowed: ReadonlySet<string>): string {
  if (typeof value !== 'string' || value === '') return UNRECOGNIZED_OBSERVED;
  return allowed.has(value) ? value : hashObservedValue(value);
}

export interface ObservedRouteLike {
  providerInstanceId: unknown;
  modelId: unknown;
  reasoningEffort?: unknown;
}

/** 観測した provider / model（と推論強度）をまとめて無害化する。推論強度は与えられたときだけ含める。 */
export function sanitizeObservedRoute(
  route: ObservedRouteLike,
  allowed: ReadonlySet<string>,
): { providerInstanceId: string; modelId: string; reasoningEffort?: string } {
  return {
    providerInstanceId: sanitizeObservedValue(route.providerInstanceId, allowed),
    modelId: sanitizeObservedValue(route.modelId, allowed),
    ...(route.reasoningEffort === undefined ? {} : { reasoningEffort: sanitizeObservedValue(route.reasoningEffort, allowed) }),
  };
}
