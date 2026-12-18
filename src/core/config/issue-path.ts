/**
 * Zod の issue パスを、利用者のキー名を含めない形へ直す（AO-014）。
 *
 * `z.record` のキー（例: `suitabilityPriors` の任意のキー・プール ID 等）は利用者（または共有された設定）が決める
 * 文字列で、診断出力へそのまま載せると秘密値や個人情報が漏れうる。パスの各要素のうち、数値の添字とスキーマが定義する
 * 固定のフィールド名だけを残し、それ以外は固定のプレースホルダ `<key>` に置き換える。
 * 許可するフィールド名は `contracts/schemas.ts` の全スキーマを辿って集める。辿れなかった要素は `<key>` になる
 * （取りこぼしは「出さない」側へ倒れる）。
 */
import * as schemas from '../contracts/schemas.ts';

export const DYNAMIC_KEY_PLACEHOLDER = '<key>';

let fixedFieldNames: ReadonlySet<string> | null = null;

/** Zod（v3）のスキーマ定義を再帰的に辿り、オブジェクトの固定フィールド名を集める。 */
function collectFieldNames(): Set<string> {
  const names = new Set<string>();
  const seen = new WeakSet<object>();
  const visit = (value: unknown): void => {
    if (typeof value !== 'object' || value === null || seen.has(value)) return;
    seen.add(value);
    if (Array.isArray(value)) {
      for (const item of value) visit(item);
      return;
    }
    const def = (value as { _def?: unknown })._def;
    if (typeof def !== 'object' || def === null) return;
    for (const [key, inner] of Object.entries(def)) {
      if (key === 'shape' && typeof inner === 'function') {
        const shape = (inner as () => unknown)();
        if (typeof shape === 'object' && shape !== null) {
          for (const [field, child] of Object.entries(shape)) {
            names.add(field);
            visit(child);
          }
        }
      } else if (key === 'getter' && typeof inner === 'function') {
        visit((inner as () => unknown)());
      } else visit(inner);
    }
  };
  for (const exported of Object.values(schemas)) visit(exported);
  return names;
}

/** `profiles.3.suitabilityPriors.<key>` のように、利用者のキー名を含まない issue パス。 */
export function safeIssuePath(path: ReadonlyArray<string | number>): string {
  fixedFieldNames ??= collectFieldNames();
  const known = fixedFieldNames;
  if (path.length === 0) return '(root)';
  return path.map((segment) => (typeof segment === 'number' || known.has(segment) ? String(segment) : DYNAMIC_KEY_PLACEHOLDER)).join('.');
}
