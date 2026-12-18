/**
 * Codex の 0 トークン `QuotaSource`（AO-005 §4.2 / quota-access.md）。
 *
 * `codex app-server` の stdio JSON-RPC へ `initialize` → `initialized` → `account/rateLimits/read` を
 * 1 回の `ProcessRunner.run(..., { input, closeStdinWhen })` で送り、`primary` / `secondary` の `usedPercent` から
 * 残量（`100 - usedPercent`）を求める。追加の `rateLimitsByLimitId` は `scope: 'model'` として扱う。
 *
 * 実機（2026-12-18 計測。CLI 更新時は再確認すること）の `app-server` は、要求を送った直後に標準入力を閉じると
 * `account/rateLimits/read` の応答を返す前に終了する。そのため `id` が一致する応答行を受け取るまで標準入力を開けておき、
 * 受け取ったら閉じる（`closeStdinWhen`。タイムアウト・出力上限は従来どおり有効）。
 *
 * 方針:
 * - 認証ファイルは読まない。プール ID・モデル対応は設定でのみ受け取る。
 * - 失敗時は例外を投げず `schemaStatus: 'invalid'` / `windows: []` / `completeness: 'partial'`。
 * - `usedPercent` が範囲外・非有限・型不正ならスナップショット全体を invalid にする（クランプしない）。
 * - `primary: null` は「不明」であり 0% 使用ではない。`remainingPercent: null` / `confidence: 'unknown'` の窓にする。
 * - `errors` は固定文言を `redactText()` に通したものだけ。生 stderr・応答の断片・応答由来のキー名は含めない。
 * - 応答由来の識別子（`rateLimitsByLimitId` のキー = 追加 `limitId`）は、そのまま `windowId` へ入れず、
 *   固定プレフィックス付き SHA-256 の不可逆ハッシュ（`win_<32 hex>`）へ写す。同じ入力は常に同じ値（追跡は安定）で、
 *   英数字だけの秘密値様のキーが永続化・出力へ残らない（AO-016 R2-2）。設定（`limitModelIds`）は生の `limitId` で引く。
 */
import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { ProcessRunner, QuotaSource } from '../../core/contracts/ports.ts';
import { PoolSnapshotSchema } from '../../core/contracts/schemas.ts';
import type { BillingEvidence, PoolSnapshot, QuotaWindow } from '../../core/contracts/schemas.ts';
import { redactText } from '../../core/redaction/redact.ts';

export const CODEX_SOURCE_ID = 'codex-app-server';

const DEFAULT_COMMAND = 'codex';
const DEFAULT_ARGS: readonly string[] = ['app-server'];
const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_OUTPUT_BYTES = 1_000_000;
const MAX_ERROR_LENGTH = 200;

const INITIALIZE_ID = 1;
const RATE_LIMITS_ID = 2;

/** API キー経路を示す環境変数名（値は読まず、設定の有無だけを見る）。設定で差し替えできる。 */
export const DEFAULT_CODEX_API_KEY_ENV_NAMES: readonly string[] = ['OPENAI_API_KEY', 'CODEX_API_KEY'];

/** サブスクリプション（ChatGPT ログイン）とみなす `authMethod`（正規化後の小文字）。 */
export const DEFAULT_CODEX_SUBSCRIPTION_AUTH_METHODS: readonly string[] = ['chatgpt', 'oauth'];

const PAID_AUTH_METHOD = /api|key/i;

/**
 * 応答由来の識別子を、永続化できる不可逆の窓 ID（`win_<32 hex>`）へ写す。固定プレフィックス付き SHA-256 の
 * 先頭 128 bit。同じ入力は常に同じ出力（プロセスをまたいで安定）。生の値は復元できない。
 */
export function hashWindowIdentity(value: string): string {
  return `win_${createHash('sha256').update(`mochiya:window-identity:v1\0${value}`, 'utf8').digest('hex').slice(0, 32)}`;
}

/** `limitId` / `planType` に許す文字（永続化する識別子として安全な範囲）。 */
const SAFE_IDENTIFIER = /^[A-Za-z0-9._:-]{1,64}$/;

export interface CodexQuotaSourceOptions {
  runner: ProcessRunner;
  /** このアカウントを束ねる `accountPoolId`。 */
  poolId: string;
  /** 既定 `'codex'`。 */
  command?: string;
  /** 既定 `['app-server']`。 */
  args?: readonly string[];
  /** `rateLimitsByLimitId` の追加 `limitId` → 適用モデル ID。未対応の `limitId` は全モデルへ保守適用（`appliesToModels` なし）。 */
  limitModelIds?: Readonly<Record<string, readonly string[]>>;
  timeoutMs?: number;
  maxOutputBytes?: number;
  env?: Record<string, string | undefined>;
  apiKeyEnvNames?: readonly string[];
  /**
   * ログイン方式（例: `chatgpt`）。利用者設定・doctor の観測値を渡す（認証ファイルは読まない）。
   * 未指定・未知の値では `subscription-verified` にならない（AO-005 §5.2）。
   */
  authMethod?: string | null;
  /** サブスクとみなす `authMethod`。既定 `['chatgpt', 'oauth']`。 */
  subscriptionAuthMethods?: readonly string[];
  /** 同一プロバイダーの複数アカウント・複数インスタンスを分離するキー（M2）。省略時は `poolId` を使う。 */
  instanceKey?: string;
  planEpoch?: number;
  now?: () => Date;
}

// ---------------------------------------------------------------------------
// 課金判定
// ---------------------------------------------------------------------------

export interface CodexBillingInput {
  /** `account/rateLimits/read` の応答をスキーマ検証できたか。 */
  parsed: boolean;
  ordinaryUsageAllowed?: boolean | null;
  credits?: { hasCredits?: boolean | null; unlimited?: boolean | null; balance?: string | null } | null;
  planType?: string | null;
  /** 確認済みのログイン方式。未確認なら null / 省略。 */
  authMethod?: string | null;
  subscriptionAuthMethods?: readonly string[];
  env?: Record<string, string | undefined>;
  apiKeyEnvNames?: readonly string[];
  observedAt: string;
}

/**
 * 課金区分を安全側で判定する（AO-005 §5.2）。`subscription-verified` は、API キー環境が無く、ログイン方式が
 * サブスク方式（`authMethod`）と明示確認でき、`planType` が報告され、通常利用が許可され
 * （`ordinaryUsageAllowed === true`）、クレジット残高ゼロが確認できた場合に限る。
 * クレジットが使える状態・API キー系ログイン方式は従量課金経路とみなして `paid-api`、確認できない・矛盾する場合は `unknown`。
 */
export function classifyCodexBilling(input: CodexBillingInput): BillingEvidence {
  const names = input.apiKeyEnvNames ?? DEFAULT_CODEX_API_KEY_ENV_NAMES;
  const envHits = names.filter((name) => {
    const value = (input.env ?? process.env)[name];
    return value !== undefined && value !== '';
  });
  const result = (cls: BillingEvidence['class'], evidence: string[]): BillingEvidence => ({
    class: cls,
    verifiedAt: input.observedAt,
    evidence,
  });
  const authMethod = (input.authMethod ?? '').trim().toLowerCase();

  if (envHits.length > 0) return result('paid-api', envHits.map((name) => `api-key-env:${name}`));
  if (authMethod !== '' && PAID_AUTH_METHOD.test(authMethod)) return result('paid-api', ['auth-method:api']);
  if (!input.parsed) return result('unknown', ['rate-limits-unavailable']);
  if (input.planType == null || input.planType === '') return result('unknown', ['plan-type-missing']);

  const credits = input.credits;
  if (credits == null) return result('unknown', ['credits-unobserved']);

  const balance = parseBalance(credits.balance);
  const positive = credits.unlimited === true || credits.hasCredits === true || (typeof balance === 'number' && balance > 0);
  const zero = credits.hasCredits === false || balance === 0;
  if (positive && zero) return result('unknown', ['credits-contradictory']);
  if (positive) return result('paid-api', ['credits-available']);
  if (!zero) return result('unknown', ['credits-unconfirmed']);
  if (authMethod === '') return result('unknown', ['auth-method-unconfirmed']);
  const subscriptionMethods = (input.subscriptionAuthMethods ?? DEFAULT_CODEX_SUBSCRIPTION_AUTH_METHODS).map((m) => m.toLowerCase());
  if (!subscriptionMethods.includes(authMethod)) return result('unknown', ['auth-method:unrecognized']);
  if (input.ordinaryUsageAllowed !== true) return result('unknown', ['ordinary-usage-not-confirmed']);
  return result('subscription-verified', ['auth-method:subscription', 'plan-type-reported', 'ordinary-usage-allowed', 'credits-zero']);
}

/** `"0"` / `"12.50"` のような 10 進文字列だけを数値にする。それ以外は null（不明）。 */
function parseBalance(balance: string | null | undefined): number | null {
  if (typeof balance !== 'string' || !/^\d+(?:\.\d+)?$/.test(balance)) return null;
  const value = Number(balance);
  return Number.isFinite(value) ? value : null;
}

// ---------------------------------------------------------------------------
// 応答スキーマ
// ---------------------------------------------------------------------------

const RateLimitWindowSchema = z
  .object({
    usedPercent: z.number().finite().min(0).max(100),
    windowDurationMins: z.number().finite().positive().nullable().optional(),
    resetsAt: z.number().finite().nonnegative().nullable().optional(),
  })
  .passthrough();

const RateLimitSnapshotSchema = z
  .object({
    limitId: z.string().nullable().optional(),
    primary: RateLimitWindowSchema.nullable(),
    secondary: RateLimitWindowSchema.nullable(),
    credits: z
      .object({
        hasCredits: z.boolean().nullable().optional(),
        unlimited: z.boolean().nullable().optional(),
        balance: z.string().nullable().optional(),
      })
      .passthrough()
      .nullable()
      .optional(),
    planType: z.string().nullable().optional(),
  })
  .passthrough();

const RateLimitsResultSchema = z
  .object({
    ordinaryUsageAllowed: z.boolean().nullable().optional(),
    rateLimits: RateLimitSnapshotSchema,
    rateLimitsByLimitId: z.record(z.string(), RateLimitSnapshotSchema).nullable().optional(),
  })
  .passthrough();

type RateLimitWindowValue = z.infer<typeof RateLimitWindowSchema>;

const SLOTS = [
  { slot: 'primary', fallbackKind: 'session' },
  { slot: 'secondary', fallbackKind: 'weekly' },
] as const;

// ---------------------------------------------------------------------------
// アダプター本体
// ---------------------------------------------------------------------------

export class CodexQuotaSource implements QuotaSource {
  readonly sourceId = CODEX_SOURCE_ID;
  readonly instanceKey: string;

  readonly #options: CodexQuotaSourceOptions;
  #billing: BillingEvidence | null = null;

  constructor(options: CodexQuotaSourceOptions) {
    if (options.poolId === '') throw new TypeError('CodexQuotaSource: poolId must be non-empty');
    if (options.instanceKey !== undefined && options.instanceKey.trim() === '') {
      throw new TypeError('CodexQuotaSource: instanceKey must be non-empty when provided');
    }
    this.#options = options;
    this.instanceKey = options.instanceKey !== undefined ? options.instanceKey.trim() : options.poolId;
  }

  /** 直近の取得で判定した課金根拠。未取得なら null。 */
  getBillingEvidence(): BillingEvidence | null {
    return this.#billing;
  }

  async fetchSnapshots(): Promise<PoolSnapshot[]> {
    const observedAt = (this.#options.now ?? defaultNow)().toISOString();
    try {
      return [await this.#fetch(observedAt)];
    } catch {
      this.#setBilling({ parsed: false, observedAt });
      return [this.#invalid(observedAt, 'unexpected adapter failure')];
    }
  }

  async #fetch(observedAt: string): Promise<PoolSnapshot> {
    const response = await this.#run();
    if (!response.ok) {
      this.#setBilling({ parsed: false, observedAt });
      return this.#invalid(observedAt, response.error);
    }

    const parsed = RateLimitsResultSchema.safeParse(response.value);
    if (!parsed.success) {
      this.#setBilling({ parsed: false, observedAt });
      return this.#invalid(observedAt, `unexpected response shape (${describeIssues(parsed.error)})`);
    }
    const result = parsed.data;
    const main = result.rateLimits;

    const windows: QuotaWindow[] = [];
    const ctx = { observedAt, planEpoch: this.#options.planEpoch ?? 0, poolId: this.#options.poolId };
    for (const { slot, fallbackKind } of SLOTS) {
      const built = buildWindow(main[slot], { ...ctx, windowId: slot, fallbackKind, scope: 'account', required: true });
      if (built === null) return this.#failParsed(observedAt, 'invalid reset timestamp');
      windows.push(built);
    }

    const mainLimitId = main.limitId ?? null;
    for (const [limitId, limit] of Object.entries(result.rateLimitsByLimitId ?? {})) {
      if (mainLimitId !== null && limitId === mainLimitId) continue;
      if (!SAFE_IDENTIFIER.test(limitId)) return this.#failParsed(observedAt, 'unsafe limit identifier');
      const limitModelIds = this.#options.limitModelIds;
      const rawModels = limitModelIds !== undefined && Object.hasOwn(limitModelIds, limitId) ? limitModelIds[limitId] : undefined;
      const models = rawModels?.filter((model) => model.trim() !== '');
      for (const { slot, fallbackKind } of SLOTS) {
        const extra = limit[slot];
        if (extra === null) continue; // 追加枠の未報告は「その枠なし」。不明窓は作らない。
        const built = buildWindow(extra, {
          ...ctx,
          windowId: hashWindowIdentity(`${limitId}:${slot}`),
          fallbackKind,
          scope: 'model',
          required: false,
          ...(models && models.length > 0 ? { appliesToModels: [...models] } : {}),
        });
        if (built === null) return this.#failParsed(observedAt, 'invalid reset timestamp');
        windows.push(built);
      }
    }

    this.#setBilling({
      parsed: true,
      ordinaryUsageAllowed: result.ordinaryUsageAllowed ?? null,
      credits: main.credits ?? null,
      planType: main.planType ?? null,
      observedAt,
    });

    const planType = main.planType;
    return finalizeSnapshot({
      poolId: this.#options.poolId,
      planEpoch: ctx.planEpoch,
      observedPlanIdentity: typeof planType === 'string' && SAFE_IDENTIFIER.test(planType) ? planType : null,
      observedAt,
      completeness: 'full',
      schemaStatus: 'ok',
      windows,
      errors: [],
    });
  }

  /** 構造は有効だが窓の変換に失敗した場合。応答を課金根拠に使わない（`parsed: false`）。 */
  #failParsed(observedAt: string, error: string): PoolSnapshot {
    this.#setBilling({ parsed: false, observedAt });
    return this.#invalid(observedAt, error);
  }

  async #run(): Promise<{ ok: true; value: unknown } | { ok: false; error: string }> {
    const o = this.#options;
    const input = [
      JSON.stringify({
        method: 'initialize',
        id: INITIALIZE_ID,
        params: { clientInfo: { name: 'mochiya-quota', title: 'Mochiya Quota Source', version: '0.1.0' } },
      }),
      JSON.stringify({ method: 'initialized' }),
      JSON.stringify({ method: 'account/rateLimits/read', id: RATE_LIMITS_ID }),
    ].join('\n') + '\n';

    let result;
    try {
      result = await o.runner.run(o.command ?? DEFAULT_COMMAND, o.args ?? DEFAULT_ARGS, {
        input,
        closeStdinWhen: createRateLimitsResponseDetector(),
        timeoutMs: o.timeoutMs ?? DEFAULT_TIMEOUT_MS,
        maxOutputBytes: o.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES,
        ...(o.env ? { env: o.env } : {}),
      });
    } catch (error) {
      return { ok: false, error: `process launch failed${launchErrorCode(error)}` };
    }
    if (result.timedOut) return { ok: false, error: 'process timed out' };
    if (result.truncated) return { ok: false, error: 'process output truncated' };
    if (result.exitCode !== 0) {
      return { ok: false, error: result.exitCode === null ? 'process terminated without exit code' : `process exited with code ${result.exitCode}` };
    }

    const messages = new Map<number, Record<string, unknown>>();
    for (const line of result.stdout.split(/\r?\n/)) {
      if (line.trim() === '') continue;
      let value: unknown;
      try {
        value = JSON.parse(line);
      } catch {
        continue; // ログ行などの非 JSON は無視する。応答が見つからなければ後段で invalid にする。
      }
      if (isRecord(value) && typeof value.id === 'number' && !messages.has(value.id)) messages.set(value.id, value);
    }

    const init = messages.get(INITIALIZE_ID);
    if (init === undefined || 'error' in init || !('result' in init)) return { ok: false, error: 'initialize did not succeed' };
    const read = messages.get(RATE_LIMITS_ID);
    if (read === undefined) return { ok: false, error: 'rate limits response not found' };
    if ('error' in read) {
      const code = isRecord(read.error) && typeof read.error.code === 'number' && Number.isFinite(read.error.code) ? ` (code ${read.error.code})` : '';
      return { ok: false, error: `rate limits request failed${code}` };
    }
    return { ok: true, value: read.result };
  }

  #setBilling(partial: Omit<CodexBillingInput, 'env' | 'apiKeyEnvNames' | 'authMethod' | 'subscriptionAuthMethods'>): void {
    this.#billing = classifyCodexBilling({
      ...partial,
      authMethod: this.#options.authMethod ?? null,
      ...(this.#options.subscriptionAuthMethods ? { subscriptionAuthMethods: this.#options.subscriptionAuthMethods } : {}),
      ...(this.#options.env ? { env: this.#options.env } : {}),
      ...(this.#options.apiKeyEnvNames ? { apiKeyEnvNames: this.#options.apiKeyEnvNames } : {}),
    });
  }

  #invalid(observedAt: string, error: string): PoolSnapshot {
    return finalizeSnapshot({
      poolId: this.#options.poolId,
      planEpoch: this.#options.planEpoch ?? 0,
      observedPlanIdentity: null,
      observedAt,
      completeness: 'partial',
      schemaStatus: 'invalid',
      windows: [],
      errors: [error],
    });
  }
}

// ---------------------------------------------------------------------------
// ヘルパー
// ---------------------------------------------------------------------------

interface WindowContext {
  poolId: string;
  windowId: string;
  fallbackKind: QuotaWindow['kind'];
  scope: QuotaWindow['scope'];
  required: boolean;
  observedAt: string;
  planEpoch: number;
  appliesToModels?: string[];
}

/** 変換できない（リセット時刻が不正）なら null。`window` が null の枠は「不明」窓にする。 */
function buildWindow(window: RateLimitWindowValue | null, ctx: WindowContext): QuotaWindow | null {
  const base = {
    poolId: ctx.poolId,
    windowId: ctx.windowId,
    scope: ctx.scope,
    observedAt: ctx.observedAt,
    source: CODEX_SOURCE_ID,
    required: ctx.required,
    planEpoch: ctx.planEpoch,
    ...(ctx.appliesToModels ? { appliesToModels: ctx.appliesToModels } : {}),
  };
  if (window === null) {
    return { ...base, kind: ctx.fallbackKind, remainingPercent: null, resetsAt: null, confidence: 'unknown' };
  }
  let resetsAt: string | null = null;
  if (window.resetsAt != null) {
    resetsAt = epochSecondsToIso(window.resetsAt);
    if (resetsAt === null) return null;
  }
  const duration = window.windowDurationMins ?? undefined;
  return {
    ...base,
    kind: kindFromDuration(duration) ?? ctx.fallbackKind,
    remainingPercent: roundPercent(100 - window.usedPercent),
    resetsAt,
    ...(duration !== undefined ? { durationMinutes: duration } : {}),
    confidence: 'verified',
  };
}

/** 300 分 = 5 時間枠、10080 分 = 週次枠。それ以外は `other`。未報告なら null（スロット既定に従う）。 */
function kindFromDuration(minutes: number | undefined): QuotaWindow['kind'] | null {
  if (minutes === undefined) return null;
  if (minutes === 300) return 'session';
  if (minutes === 10080) return 'weekly';
  return 'other';
}

function epochSecondsToIso(seconds: number): string | null {
  const date = new Date(seconds * 1000);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

/** 1 行が `account/rateLimits/read` への応答（`id` 一致・`result` または `error` を持つ JSON）か。 */
function isRateLimitsResponseLine(line: string): boolean {
  const text = line.trim();
  if (!text.startsWith('{')) return false;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return false;
  }
  return isRecord(value) && value.id === RATE_LIMITS_ID && ('result' in value || 'error' in value);
}

/**
 * `closeStdinWhen` の判定を作る。標準出力の全文に、`account/rateLimits/read` への応答（`id` 一致・`result` または `error` を
 * 持つ JSON 行）が含まれるか（応答を受け取るまで標準入力を閉じない）。通知・ログ行・途中までの行は無視する。
 * 判定済みの完全な行は記録し、次の呼出しでは新しい行と末尾の未完の行だけを解析する（毎回全行を解析し直さない。R1-2）。
 */
export function createRateLimitsResponseDetector(): (stdout: string) => boolean {
  let scanned = 0;
  return (stdout: string): boolean => {
    let newline = stdout.indexOf('\n', scanned);
    while (newline >= 0) {
      if (isRateLimitsResponseLine(stdout.slice(scanned, newline))) return true;
      scanned = newline + 1;
      newline = stdout.indexOf('\n', scanned);
    }
    // 改行で終わっていない最後の行も、その時点で完全な JSON なら応答として扱う
    return isRateLimitsResponseLine(stdout.slice(scanned));
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function defaultNow(): Date {
  return new Date();
}

/** 浮動小数点の誤差だけを落とす（範囲の補正ではない。範囲外は検証で既に拒否済み）。 */
function roundPercent(value: number): number {
  return Math.round(value * 1e6) / 1e6;
}

/** `ENOENT` 等のエラーコードだけを取り出す（メッセージ・パスは出さない）。 */
function launchErrorCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && /^[A-Z0-9_]{1,32}$/.test(code) ? ` (${code})` : '';
}

/** 応答スキーマが定義する固定のフィールド名。ここに無いパス要素（応答由来のレコードキーなど）は `*` に伏せる。 */
const SCHEMA_FIELD_NAMES: ReadonlySet<string> = new Set([
  'rateLimits',
  'rateLimitsByLimitId',
  'ordinaryUsageAllowed',
  'limitId',
  'primary',
  'secondary',
  'credits',
  'planType',
  'usedPercent',
  'windowDurationMins',
  'resetsAt',
  'hasCredits',
  'unlimited',
  'balance',
]);

/**
 * Zod の指摘をパスとコードだけに要約する（受け取った値は含めない）。パス要素は、固定のフィールド名と配列添字だけを残し、
 * 応答由来のレコードキー（追加 `limitId` など）は `*` に伏せる（`errors` は永続化されるため）。
 */
function describeIssues(error: z.ZodError): string {
  return error.issues
    .slice(0, 3)
    .map((issue) => {
      const path = issue.path.map((segment) => (typeof segment === 'number' ? String(segment) : SCHEMA_FIELD_NAMES.has(segment) ? segment : '*')).join('.');
      return `${path === '' ? '<root>' : path}:${issue.code}`;
    })
    .join(', ');
}

function safeError(message: string): string {
  return redactText(message).slice(0, MAX_ERROR_LENGTH);
}

type SnapshotParts = Omit<PoolSnapshot, 'snapshotId' | 'source'>;

/** `errors` を伏せ字化し、`PoolSnapshotSchema` を満たすことを保証する。満たせない場合は invalid へ縮退する。 */
function finalizeSnapshot(parts: SnapshotParts): PoolSnapshot {
  const candidate = {
    ...parts,
    snapshotId: `snap_${randomUUID()}`,
    source: CODEX_SOURCE_ID,
    errors: parts.errors.map(safeError),
  };
  const parsed = PoolSnapshotSchema.safeParse(candidate);
  if (parsed.success) return parsed.data;
  return PoolSnapshotSchema.parse({
    ...candidate,
    completeness: 'partial',
    schemaStatus: 'invalid',
    observedPlanIdentity: null,
    windows: [],
    errors: [safeError('normalized snapshot failed validation')],
  });
}
