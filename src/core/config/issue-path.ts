/**
 * Zod の issue パスを、利用者のキー名を含めない形へ直す（AO-014 / #47）。
 *
 * `z.record` のキー（例: `suitabilityPriors` の任意のキー・プール ID 等）は利用者（または共有された設定）が決める
 * 文字列で、診断出力へそのまま載せると秘密値や個人情報が漏れうる。フィールド名の集合や record の深さだけでは
 * 「`array(record(...))` の中」「ルート自体が record」のような形を見分けられないため、呼び出し側が渡す
 * **ルートスキーマを実際に辿って**各要素を判定する。
 *
 * - `object`: スキーマが定義する固定のフィールド名だけを残す。それ以外（passthrough / catchall の未知キー）は `<key>`
 * - `record`: キーは常に `<key>`（固定フィールド名と同じ文字列でも伏せる）。値のスキーマへ進む
 * - `array` / `tuple` / `set`: 数値の添字を残す
 * - `union` / `discriminatedUnion` / `intersection` / `pipeline`: 全ての選択肢を候補として辿る。
 *   候補のうち 1 つでも「利用者のキー」として扱うものがあれば `<key>` にする
 * - optional / nullable / default / effects / lazy / branded / catch / readonly は包みを外して辿る
 * - 辿れなくなった（スキーマ不明・想定外の形）以降の文字列要素は `<key>`（取りこぼしは「出さない」側へ倒れる）
 * ルートスキーマが無いとき（任意の `ZodError` の要約など）は、数値の添字以外の全要素を `<key>` にする。
 */

export const DYNAMIC_KEY_PLACEHOLDER = '<key>';

/** 包みを外す・候補を展開する際の上限（循環する `lazy` 対策）。 */
const MAX_UNWRAP = 32;
const MAX_CANDIDATES = 64;

type Def = Record<string, unknown>;

function defOf(schema: unknown): Def | null {
  const def = (schema as { _def?: unknown } | null)?._def;
  return typeof def === 'object' && def !== null ? (def as Def) : null;
}

/**
 * 包み・合成を展開して、具体的な形（object / record / array / tuple / set）の定義だけにする。
 * union / intersection / pipeline は全ての選択肢を返す。
 * 上限（`MAX_CANDIDATES` / `MAX_UNWRAP`）で探索を打ち切った場合は `truncated: true`。未探索の選択肢が
 * 利用者キーを受け入れる可能性があるため、呼出元はその位置以降を `<key>` に倒す。
 */
function concreteDefs(schemas: readonly unknown[]): { defs: Def[]; truncated: boolean } {
  const out: Def[] = [];
  let truncated = false;
  const queue: Array<{ schema: unknown; depth: number }> = schemas.map((schema) => ({ schema, depth: 0 }));
  let visited = 0;
  while (queue.length > 0 && visited < MAX_CANDIDATES) {
    visited++;
    const item = queue.shift();
    if (item === undefined) continue;
    if (item.depth > MAX_UNWRAP) {
      truncated = true;
      continue;
    }
    const def = defOf(item.schema);
    if (def === null) continue;
    const push = (schema: unknown): void => {
      queue.push({ schema, depth: item.depth + 1 });
    };
    switch (def['typeName']) {
      case 'ZodOptional':
      case 'ZodNullable':
      case 'ZodDefault':
      case 'ZodCatch':
      case 'ZodReadonly':
        push(def['innerType']);
        break;
      case 'ZodBranded':
        push(def['type']);
        break;
      case 'ZodEffects':
        push(def['schema']);
        break;
      case 'ZodLazy':
        if (typeof def['getter'] === 'function') push((def['getter'] as () => unknown)());
        break;
      case 'ZodPipeline':
        push(def['in']);
        push(def['out']);
        break;
      case 'ZodUnion':
      case 'ZodDiscriminatedUnion': {
        const options = def['options'];
        if (Array.isArray(options)) for (const option of options) push(option);
        else if (options instanceof Map) for (const option of options.values()) push(option);
        break;
      }
      case 'ZodIntersection':
        push(def['left']);
        push(def['right']);
        break;
      case 'ZodObject':
      case 'ZodRecord':
      case 'ZodArray':
      case 'ZodTuple':
      case 'ZodSet':
        out.push(def);
        break;
      default:
        break;
    }
  }
  if (queue.length > 0) truncated = true;
  return { defs: out, truncated };
}

function shapeOf(def: Def): Record<string, unknown> {
  const shape = typeof def['shape'] === 'function' ? (def['shape'] as () => unknown)() : def['shape'];
  return typeof shape === 'object' && shape !== null ? (shape as Record<string, unknown>) : {};
}

/** `catchall` が `ZodNever` 以外（= 未知キーを受け入れる値のスキーマ）なら、それを返す。 */
function catchallOf(def: Def): unknown {
  const catchall = def['catchall'];
  return defOf(catchall)?.['typeName'] === 'ZodNever' ? undefined : catchall;
}

/** 候補スキーマ群に対して、文字列の要素 1 つ分を進める。 */
function stepString(candidates: readonly unknown[], segment: string): { text: string; next: unknown[]; truncated: boolean } {
  let fixedField = false;
  let dynamicKey = false;
  const next: unknown[] = [];
  const { defs, truncated } = concreteDefs(candidates);
  if (truncated) return { text: DYNAMIC_KEY_PLACEHOLDER, next: [], truncated };
  for (const def of defs) {
    switch (def['typeName']) {
      case 'ZodObject': {
        const shape = shapeOf(def);
        if (Object.prototype.hasOwnProperty.call(shape, segment)) {
          fixedField = true;
          next.push(shape[segment]);
        } else {
          // passthrough / catchall の未知キーだけが利用者のキーとしてパスに入る
          // （`strict` / `strip` の未知キーはパスに入らない。union の他の選択肢が持つ名前は、この選択肢には無関係）
          const catchall = catchallOf(def);
          if (catchall !== undefined) next.push(catchall);
          if (catchall !== undefined || def['unknownKeys'] === 'passthrough') dynamicKey = true;
        }
        break;
      }
      case 'ZodRecord':
        dynamicKey = true;
        next.push(def['valueType']);
        break;
      default:
        // array / tuple / set に文字列の要素は来ない。来たら想定外の形として扱う
        dynamicKey = true;
        break;
    }
  }
  return { text: fixedField && !dynamicKey ? segment : DYNAMIC_KEY_PLACEHOLDER, next, truncated: false };
}

/** 候補スキーマ群に対して、数値の添字 1 つ分を進める。 */
function stepIndex(candidates: readonly unknown[], index: number): unknown[] {
  const next: unknown[] = [];
  const { defs, truncated } = concreteDefs(candidates);
  // 打ち切った場合は候補を捨てる（以降の文字列は全て `<key>` になる）
  if (truncated) return [];
  for (const def of defs) {
    switch (def['typeName']) {
      case 'ZodArray':
        next.push(def['type']);
        break;
      case 'ZodSet':
        next.push(def['valueType']);
        break;
      case 'ZodTuple': {
        const items = def['items'];
        if (Array.isArray(items) && index < items.length) next.push(items[index]);
        else if (def['rest'] !== null && def['rest'] !== undefined) next.push(def['rest']);
        break;
      }
      default:
        break;
    }
  }
  return next;
}

/**
 * `profiles.3.suitabilityPriors.<key>` のように、利用者のキー名を含まない issue パス。
 * `rootSchema` は、そのパスを出した検証に使ったルートスキーマ（複数ならそれぞれを候補として辿る）。
 * 省略時は、数値の添字以外の全要素を `<key>` にする。
 */
export function safeIssuePath(path: ReadonlyArray<string | number>, rootSchema?: object | ReadonlyArray<object>): string {
  if (path.length === 0) return '(root)';
  let candidates: unknown[] = rootSchema === undefined ? [] : Array.isArray(rootSchema) ? [...rootSchema] : [rootSchema];
  return path
    .map((segment) => {
      if (typeof segment === 'number') {
        candidates = stepIndex(candidates, segment);
        return String(segment);
      }
      if (typeof segment !== 'string') {
        candidates = [];
        return DYNAMIC_KEY_PLACEHOLDER;
      }
      const stepped = stepString(candidates, segment);
      candidates = stepped.next;
      return stepped.text;
    })
    .join('.');
}
