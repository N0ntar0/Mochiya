/**
 * Zod の issue パスを、利用者のキー名を含めない形へ直す（AO-014 / #47）。
 *
 * `z.record` のキー（例: `suitabilityPriors` の任意のキー・プール ID 等）は利用者（または共有された設定）が決める
 * 文字列で、診断出力へそのまま載せると秘密値や個人情報が漏れうる。フィールド名の集合や record の深さだけでは
 * 「`array(record(...))` の中」「ルート自体が record」のような形を見分けられないため、呼び出し側が渡す
 * **ルートスキーマを実際に辿って**各要素を判定する。
 *
 * Zod 4 では各スキーマの定義が `schema._zod.def`（`def.type` が種別）に入る。`refine` / `superRefine` / `brand` は
 * スキーマを包まず、`transform` は `pipe`（入力側と出力側）として表れる。
 *
 * - `object`: スキーマが定義する固定のフィールド名だけを残す。それ以外（`catchall` が `never` 以外 = looseObject 等の未知キー）は `<key>`
 * - `record`: キーは常に `<key>`（固定フィールド名と同じ文字列でも伏せる）。値のスキーマへ進む
 * - `array` / `tuple` / `set`: 数値の添字を残す
 * - `union`（discriminatedUnion を含む）/ `intersection` / `pipe`: 全ての選択肢を候補として辿る。
 *   候補のうち 1 つでも「利用者のキー」として扱うものがあれば `<key>` にする
 * - optional / nullable / nonoptional / default / prefault / catch / readonly / lazy は包みを外して辿る
 * - 辿れない候補（`map`・`custom`・不明な種別・スキーマ定義の欠落・探索上限での打ち切り）が 1 つでもある位置は、
 *   その位置以降を全て `<key>` にする（fail closed。固定名や数値の添字も出さない）。
 *   `string` / `number` / `literal` など子を持たない葉の種別と `any` / `unknown` は候補に影響しない
 * - 数値の添字は、全ての候補が array / tuple（範囲内）/ set の添字だと確認できたときだけ残す。それ以外（`record` / `object` / `map` 等）は `<key>`
 * ルートスキーマが無いとき（任意の `ZodError` の要約など）は、数値の添字以外の全要素を `<key>` にする。
 */
import type { core } from 'zod';

export const DYNAMIC_KEY_PLACEHOLDER = '<key>';

/** 包みを外す・候補を展開する際の上限（循環する `lazy` 対策）。 */
const MAX_UNWRAP = 32;
const MAX_CANDIDATES = 64;

type Def = Record<string, unknown>;

function defOf(schema: unknown): Def | null {
  const def = (schema as { _zod?: { def?: unknown } } | null)?._zod?.def;
  return typeof def === 'object' && def !== null ? (def as Def) : null;
}

/**
 * 子のパス要素を持ち得ない種別（葉）。候補に含まれていても、パスの可視性の判断には影響しない。
 * `any` / `unknown` は値を検証せず子の issue を出さない。`transform` は `pipe` の出力側に現れる。
 */
const INERT_TYPES: ReadonlySet<string> = new Set([
  'string',
  'number',
  'int',
  'boolean',
  'bigint',
  'symbol',
  'date',
  'null',
  'undefined',
  'void',
  'never',
  'nan',
  'literal',
  'enum',
  'template_literal',
  'file',
  'transform',
  'any',
  'unknown',
]);

/**
 * 包み・合成を展開して、具体的な形（object / record / array / tuple / set）の定義だけにする。
 * union / intersection / pipeline は全ての選択肢を返す。
 * 辿れない候補（`map` / `custom` / 不明な種別 / 定義の欠落）や、上限（`MAX_CANDIDATES` / `MAX_UNWRAP`）での
 * 打ち切りがあれば `unsupported: true`。その候補が利用者のキー・値を受け入れる可能性があるため、
 * 呼出元はその位置以降を `<key>` に倒す。
 */
function concreteDefs(schemas: readonly unknown[]): { defs: Def[]; unsupported: boolean } {
  const out: Def[] = [];
  let unsupported = false;
  const queue: Array<{ schema: unknown; depth: number }> = schemas.map((schema) => ({ schema, depth: 0 }));
  let visited = 0;
  while (queue.length > 0 && visited < MAX_CANDIDATES) {
    visited++;
    const item = queue.shift();
    if (item === undefined) continue;
    if (item.depth > MAX_UNWRAP) {
      unsupported = true;
      continue;
    }
    const def = defOf(item.schema);
    if (def === null) {
      unsupported = true;
      continue;
    }
    const push = (schema: unknown): void => {
      queue.push({ schema, depth: item.depth + 1 });
    };
    const type = def['type'];
    switch (type) {
      case 'optional':
      case 'nullable':
      case 'nonoptional':
      case 'default':
      case 'prefault':
      case 'catch':
      case 'readonly':
        push(def['innerType']);
        break;
      case 'lazy':
        if (typeof def['getter'] === 'function') push((def['getter'] as () => unknown)());
        else unsupported = true;
        break;
      case 'pipe':
        push(def['in']);
        push(def['out']);
        break;
      case 'union': {
        const options = def['options'];
        if (Array.isArray(options)) for (const option of options) push(option);
        else unsupported = true;
        break;
      }
      case 'intersection':
        push(def['left']);
        push(def['right']);
        break;
      case 'object':
      case 'record':
      case 'array':
      case 'tuple':
      case 'set':
        out.push(def);
        break;
      default:
        if (typeof type !== 'string' || !INERT_TYPES.has(type)) unsupported = true;
        break;
    }
  }
  if (queue.length > 0) unsupported = true;
  return { defs: out, unsupported };
}

function shapeOf(def: Def): Record<string, unknown> {
  const shape = def['shape'];
  return typeof shape === 'object' && shape !== null ? (shape as Record<string, unknown>) : {};
}

/**
 * `catchall` が `never` 以外（= 未知キーを受け入れる値のスキーマ）なら、それを返す。
 * Zod 4 の `looseObject`（旧 passthrough）は `catchall: unknown`、`strictObject` は `catchall: never`、
 * 通常の object（未知キーを捨てる）は `catchall` なし。
 */
function catchallOf(def: Def): unknown {
  const catchall = def['catchall'];
  if (catchall === undefined || catchall === null) return undefined;
  return defOf(catchall)?.['type'] === 'never' ? undefined : catchall;
}

/** 候補スキーマ群に対して、文字列の要素 1 つ分を進める。 */
function stepString(candidates: readonly unknown[], segment: string): { text: string; next: unknown[]; redactRest: boolean } {
  let fixedField = false;
  let dynamicKey = false;
  const next: unknown[] = [];
  const { defs, unsupported } = concreteDefs(candidates);
  if (unsupported) return { text: DYNAMIC_KEY_PLACEHOLDER, next: [], redactRest: true };
  for (const def of defs) {
    switch (def['type']) {
      case 'object': {
        const shape = shapeOf(def);
        if (Object.prototype.hasOwnProperty.call(shape, segment)) {
          fixedField = true;
          next.push(shape[segment]);
        } else {
          // looseObject / catchall の未知キーだけが利用者のキーとしてパスに入る
          // （strictObject / 通常の object の未知キーはパスに入らない。union の他の選択肢が持つ名前は、この選択肢には無関係）
          const catchall = catchallOf(def);
          if (catchall !== undefined) {
            next.push(catchall);
            dynamicKey = true;
          }
        }
        break;
      }
      case 'record':
        dynamicKey = true;
        next.push(def['valueType']);
        break;
      default:
        // array / tuple / set に文字列の要素は来ない。来たら想定外の形として扱う
        dynamicKey = true;
        break;
    }
  }
  return { text: fixedField && !dynamicKey ? segment : DYNAMIC_KEY_PLACEHOLDER, next, redactRest: false };
}

/**
 * 候補スキーマ群に対して、数値の添字 1 つ分を進める。
 * 全ての候補が array / tuple（範囲内）/ set の添字だと確認できたときだけ `confirmed: true`。
 * `record` / `object` / `map` など添字を持たない候補、辿れない候補が 1 つでもあれば `confirmed: false`
 * （数値に見えるキー名や Map のキーを添字として出さない）。
 */
function stepIndex(candidates: readonly unknown[], index: number): { next: unknown[]; confirmed: boolean } {
  const next: unknown[] = [];
  const { defs, unsupported } = concreteDefs(candidates);
  if (unsupported || defs.length === 0) return { next: [], confirmed: false };
  let confirmed = true;
  for (const def of defs) {
    switch (def['type']) {
      case 'array':
        next.push(def['element']);
        break;
      case 'set':
        next.push(def['valueType']);
        break;
      case 'tuple': {
        const items = def['items'];
        if (Array.isArray(items) && index < items.length) next.push(items[index]);
        else if (def['rest'] !== null && def['rest'] !== undefined) next.push(def['rest']);
        else confirmed = false;
        break;
      }
      default:
        confirmed = false;
        break;
    }
  }
  return confirmed ? { next, confirmed } : { next: [], confirmed };
}

/**
 * `profiles.3.suitabilityPriors.<key>` のように、利用者のキー名を含まない issue パス。
 * `rootSchema` は、そのパスを出した検証に使ったルートスキーマ（複数ならそれぞれを候補として辿る）。
 * 省略時は、数値の添字以外の全要素を `<key>` にする。
 */
export function safeIssuePath(path: ReadonlyArray<PropertyKey>, rootSchema?: object | ReadonlyArray<object>): string {
  if (path.length === 0) return '(root)';
  const withSchema = rootSchema !== undefined;
  let candidates: unknown[] = rootSchema === undefined ? [] : Array.isArray(rootSchema) ? [...rootSchema] : [rootSchema];
  // 辿れない位置が出たら、以降は（数値の添字も含めて）全て伏せる
  let redactRest = false;
  return path
    .map((segment) => {
      if (redactRest) return DYNAMIC_KEY_PLACEHOLDER;
      if (typeof segment === 'number') {
        // スキーマ無しの要約（任意の ZodError）は、添字としてそのまま出す
        if (!withSchema) return String(segment);
        const stepped = stepIndex(candidates, segment);
        candidates = stepped.next;
        if (!stepped.confirmed) {
          redactRest = true;
          return DYNAMIC_KEY_PLACEHOLDER;
        }
        return String(segment);
      }
      if (typeof segment !== 'string') {
        redactRest = true;
        return DYNAMIC_KEY_PLACEHOLDER;
      }
      const stepped = stepString(candidates, segment);
      candidates = stepped.next;
      if (stepped.redactRest) redactRest = true;
      return stepped.text;
    })
    .join('.');
}

/**
 * Zod 4 が定義する issue コード（`z.core.$ZodIssue['code']`）。`Record` にして型で過不足を検査するため、
 * Zod の更新でコードが増減するとここで型エラーになる。
 */
const ZOD_ISSUE_CODES: Record<core.$ZodIssue['code'], true> = {
  invalid_type: true,
  too_big: true,
  too_small: true,
  invalid_format: true,
  not_multiple_of: true,
  unrecognized_keys: true,
  invalid_union: true,
  invalid_key: true,
  invalid_element: true,
  invalid_value: true,
  custom: true,
};

/** これ以外の `code` を名乗る issue は偽の ZodError として固定文言に倒す。 */
const KNOWN_ZOD_ISSUE_CODES: ReadonlySet<string> = new Set(Object.keys(ZOD_ISSUE_CODES));

/** Zod 4 が定義する issue コードか。これ以外を名乗る issue は偽物として扱い、コードを表示しない。 */
export function isKnownZodIssueCode(code: unknown): code is core.$ZodIssue['code'] {
  return typeof code === 'string' && KNOWN_ZOD_ISSUE_CODES.has(code);
}
