/**
 * 設定ファイルの検証エラー（利用者のキー名・値を含まない `パス:コード` を持つ `ZodError`）。
 *
 * 設定ローダーが `ZodError` をそのまま投げると、CLI / doctor / MCP の最上位で `summarizeError` がルートスキーマ無しで要約するため、
 * 固定のフィールド名まで `<key>` に伏せられて「どの項目を直すか」が分からなくなる（`schema validation failed (<key>.1.<key>:custom)`）。
 * そこで、検証に使ったルートスキーマを持つ**ローダー側で** `safeIssuePath` を適用し、安全な表記を エラーに載せて運ぶ。
 *
 * - `ZodRealError` を継承するので、`instanceof ZodError` / `instanceof Error` と `issues`（生のパス）は従来どおり使える。
 * - `message`（Zod 標準は issue 一覧の JSON で、record のキーや設定値を含む）は、安全な要約に差し替える。
 *   `superRefine` の `custom` issue の `message` は利用者の ID を埋め込みうるので、パスとコードだけを使う。
 * - `summarizeError` / `redactValue` は `safeConfigIssuesOf` を見て、保存・表示する文言をここで作った安全な一覧にする。
 */
import { ZodRealError } from 'zod';
import type { ZodError, ZodType, output } from 'zod';
import { isKnownZodIssueCode, safeIssuePath } from './issue-path.ts';

/** 安全化済みの issue。`path` は `safeIssuePath` の結果（固定のフィールド名・数値の添字・`<key>` のみ）。 */
export interface SafeConfigIssue {
  readonly path: string;
  readonly code: string;
}

/** メッセージ・要約に載せる issue 数の既定上限。 */
export const SAFE_ISSUE_DISPLAY_LIMIT = 8;

/** `ConfigValidationError` として作った（= 安全化済みの一覧を持つ）インスタンスの目印。名前や形を真似た偽物を通さない。 */
const issued = new WeakMap<object, readonly SafeConfigIssue[]>();
/** そのインスタンスを `new` したクラス（サブクラスを含む）。`instanceof` の判定に使う。 */
const createdWith = new WeakMap<object, abstract new (...args: never[]) => unknown>();

/** `パス:コード` を `, ` で並べた文字列。上限を超えた分は件数だけ示す。 */
export function formatSafeConfigIssues(issues: readonly SafeConfigIssue[], limit: number = SAFE_ISSUE_DISPLAY_LIMIT): string {
  const shown = issues.slice(0, limit).map((i) => `${i.path}:${i.code}`);
  const rest = issues.length - shown.length;
  return rest > 0 ? `${shown.join(', ')}, +${rest} more` : shown.join(', ');
}

/**
 * 設定ファイルの検証エラー。`rootSchema` は、その検証に使ったルートスキーマ
 * （`safeIssuePath` が固定のフィールド名と利用者のキーを見分けるために辿る）。
 */
export class ConfigValidationError extends ZodRealError {
  /**
   * Zod のコンストラクタは `instanceof` を「`Error` のサブクラスなら真」と判定する（`ZodRealError` の親が `Error` のため）。
   * そのままだと全ての `Error` が `ConfigValidationError` に見えるので、このクラスで作ったインスタンスだけを真にする。
   */
  static override [Symbol.hasInstance](value: unknown): boolean {
    if (typeof value !== 'object' || value === null) return false;
    // Zod のコンストラクタは自前のオブジェクトを返すため、プロトタイプ連鎖では判定できない。作ったクラス（new.target）を記録して照合し、
    // サブクラスで判定したときに基底クラスのインスタンスを真にしない（独立レビュー R1-1）
    const createdBy = createdWith.get(value);
    return createdBy !== undefined && (createdBy === this || Object.prototype.isPrototypeOf.call(this.prototype, createdBy.prototype));
  }

  readonly safeIssues: readonly SafeConfigIssue[];

  constructor(error: ZodError, rootSchema: object) {
    super(error.issues);
    const safeIssues: readonly SafeConfigIssue[] = Object.freeze(
      error.issues.map((i) => Object.freeze({ path: safeIssuePath(i.path, rootSchema), code: isKnownZodIssueCode(i.code) ? i.code : 'unknown' })),
    );
    this.name = 'ConfigValidationError';
    this.safeIssues = safeIssues;
    issued.set(this, safeIssues);
    createdWith.set(this, new.target);
    // Zod 標準の `message` は issue 一覧の JSON（record のキー・設定値を含む）。`String(error)` やスタック表示でも漏れないよう差し替える
    Object.defineProperty(this, 'message', {
      value: `schema validation failed (${formatSafeConfigIssues(safeIssues)})`,
      enumerable: false,
      configurable: true,
      writable: true,
    });
  }
}

/** `ConfigValidationError` であれば、その安全化済み issue 一覧（それ以外は `undefined`）。 */
export function safeConfigIssuesOf(error: unknown): readonly SafeConfigIssue[] | undefined {
  return typeof error === 'object' && error !== null ? issued.get(error) : undefined;
}

/**
 * `schema.parse` の代わりに使う。検証に失敗したら、ルートスキーマで安全化した `ConfigValidationError` を投げる。
 * 成功時の値は `schema.parse` と同じ。
 */
export function parseConfig<S extends ZodType>(schema: S, raw: unknown): output<S> {
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw new ConfigValidationError(parsed.error, schema);
  return parsed.data;
}
