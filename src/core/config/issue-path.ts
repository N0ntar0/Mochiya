/**
 * Zod の issue パスを、利用者のキー名を含めない形へ直す（AO-014）。
 *
 * `z.record` のキー（例: `suitabilityPriors` の任意のキー・プール ID 等）は利用者（または共有された設定）が決める
 * 文字列で、診断出力へそのまま載せると秘密値や個人情報が漏れうる。パスの各要素のうち、数値の添字とスキーマが定義する
 * 固定のフィールド名だけを残し、それ以外は固定のプレースホルダ `<key>` に置き換える。
 * 許可するフィールド名は `contracts/schemas.ts` の全スキーマを辿って集める。辿れなかった要素は `<key>` になる
 * （取りこぼしは「出さない」側へ倒れる）。
 * アダプタが持つローカルのスキーマ（`contracts/schemas.ts` 外）のパスは、`extraSchemas` にそのスキーマを渡すと
 * 同じ規則でフィールド名を許可できる。
 * `z.record` を値に持つフィールドの直後（入れ子の record なら段数分）の要素は、固定フィールド名と同じ文字列でも
 * 利用者のキーとして必ず `<key>` にする（例: `suitabilityPriors.modelId`）。
 */
import * as schemas from '../contracts/schemas.ts';

export const DYNAMIC_KEY_PLACEHOLDER = '<key>';

interface FieldIndex {
  /** スキーマが定義する固定のフィールド名。 */
  readonly names: ReadonlySet<string>;
  /** `z.record` を値に持つフィールド名 → 直後に続く利用者キーの段数（入れ子の record の深さ）。 */
  readonly recordDepth: ReadonlyMap<string, number>;
}

let fieldIndex: FieldIndex | null = null;

/** optional / nullable / default / effects / lazy 等の包みを外した内側のスキーマ定義。 */
function unwrapDef(schema: unknown): Record<string, unknown> | null {
  let current = schema;
  for (let i = 0; i < 32; i++) {
    const def = (current as { _def?: unknown } | null)?._def;
    if (typeof def !== 'object' || def === null) return null;
    const d = def as Record<string, unknown>;
    const next = d['innerType'] ?? d['schema'] ?? d['type'] ?? d['in'] ?? (typeof d['getter'] === 'function' ? (d['getter'] as () => unknown)() : undefined);
    if (d['typeName'] === 'ZodRecord' || d['typeName'] === 'ZodObject' || next === undefined || d['typeName'] === 'ZodArray') return d;
    current = next;
  }
  return null;
}

/** スキーマが（包みを外して）`z.record` なら、その入れ子の深さ。record でなければ 0。 */
function recordDepthOf(schema: unknown): number {
  let depth = 0;
  let def = unwrapDef(schema);
  while (def !== null && def['typeName'] === 'ZodRecord' && depth < 8) {
    depth++;
    def = unwrapDef(def['valueType']);
  }
  return depth;
}

/** Zod（v3）のスキーマ定義を再帰的に辿り、オブジェクトの固定フィールド名を集める。 */
function collectFieldNames(roots: Iterable<unknown>): FieldIndex {
  const names = new Set<string>();
  const recordDepth = new Map<string, number>();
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
            const depth = recordDepthOf(child);
            if (depth > (recordDepth.get(field) ?? 0)) recordDepth.set(field, depth);
            visit(child);
          }
        }
      } else if (key === 'getter' && typeof inner === 'function') {
        visit((inner as () => unknown)());
      } else visit(inner);
    }
  };
  for (const root of roots) visit(root);
  return { names, recordDepth };
}

const extraFieldIndexes = new WeakMap<object, FieldIndex>();

/** `contracts/schemas.ts` 外のスキーマ 1 つ分のフィールド索引（スキーマごとに 1 回だけ作る）。 */
function indexOfExtraSchema(schema: object): FieldIndex {
  let index = extraFieldIndexes.get(schema);
  if (index === undefined) {
    index = collectFieldNames([schema]);
    extraFieldIndexes.set(schema, index);
  }
  return index;
}

/**
 * `profiles.3.suitabilityPriors.<key>` のように、利用者のキー名を含まない issue パス。
 * `extraSchemas` は `contracts/schemas.ts` 外のローカルスキーマ（アダプタの応答スキーマなど）。
 */
export function safeIssuePath(path: ReadonlyArray<string | number>, extraSchemas: ReadonlyArray<object> = []): string {
  fieldIndex ??= collectFieldNames(Object.values(schemas));
  const indexes = [fieldIndex, ...extraSchemas.map(indexOfExtraSchema)];
  if (path.length === 0) return '(root)';
  let dynamicRemaining = 0;
  return path
    .map((segment) => {
      if (dynamicRemaining > 0) {
        dynamicRemaining--;
        return DYNAMIC_KEY_PLACEHOLDER;
      }
      if (typeof segment === 'number') return String(segment);
      if (!indexes.some((index) => index.names.has(segment))) return DYNAMIC_KEY_PLACEHOLDER;
      dynamicRemaining = Math.max(...indexes.map((index) => index.recordDepth.get(segment) ?? 0));
      return segment;
    })
    .join('.');
}
