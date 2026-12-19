/**
 * Claude の 0 トークン `QuotaSource`（AO-005 §4.2 / quota-access.md）。
 *
 * - `claude -p ... "/usage"`（未文書化出力。stream-json / JSON / テキストのいずれにも対応）を厳格に検証して
 *   `session`・`weekly_all`（account）とモデル固有の週次枠（model）へ正規化する。
 * - `claude auth status --json`（設定で有効化）は残量を持たず、課金判定と `observedPlanIdentity` にだけ使う。
 * - `parseClaudeRateLimitEvent` はターン付随の `rate_limit_event` から `completeness: 'partial'` の
 *   スナップショットを作る（`weekly_scoped` を消さないため、未報告の窓は含めない）。
 *
 * 方針:
 * - 認証ファイルは読まない。プール ID・モデル対応は設定でのみ受け取る。
 * - 未文書化形式の破壊・必須窓の欠損・範囲外の値は、既存の観測窓を消さないよう
 *   `schemaStatus: 'invalid'` / `windows: []` を返す（AO-005 §4.5 / HIGH-3）。クランプ・補間はしない。
 * - `errors` は固定文言を `redactText()` に通したものだけ。生 stderr・出力の断片は含めない。
 */
import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { ProcessRunner, QuotaSource } from '../../core/contracts/ports.ts';
import { isoDatetimeWithOffset } from '../../core/contracts/iso-datetime.ts';
import { PoolSnapshotSchema } from '../../core/contracts/schemas.ts';
import type { BillingEvidence, PoolSnapshot, QuotaWindow } from '../../core/contracts/schemas.ts';
import { safeIssuePath } from '../../core/config/issue-path.ts';
import { redactText } from '../../core/redaction/redact.ts';

export const CLAUDE_USAGE_SOURCE_ID = 'claude-usage-cmd';
export const CLAUDE_RATE_LIMIT_EVENT_SOURCE_ID = 'claude-rate-limit-event';

const DEFAULT_COMMAND = 'claude';
/** 実測（v2.1.310）で構造を確認した stream-json 形式。テキスト出力に切り替える場合は `usageArgs` で上書きする。 */
const DEFAULT_USAGE_ARGS: readonly string[] = [
  '-p',
  '--output-format',
  'stream-json',
  '--verbose',
  '--no-session-persistence',
  '/usage',
];
const DEFAULT_AUTH_STATUS_ARGS: readonly string[] = ['auth', 'status', '--json'];
const DEFAULT_TIMEOUT_MS = 60_000; // `claude -p` は 6〜8 秒かかる（quota-access.md）。
const DEFAULT_MAX_OUTPUT_BYTES = 4_000_000;
const MAX_ERROR_LENGTH = 200;

/** API キー・クラウド経路を示す環境変数名（値は読まず、設定の有無だけを見る）。設定で差し替えできる。 */
export const DEFAULT_CLAUDE_API_KEY_ENV_NAMES: readonly string[] = [
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX',
];

/** サブスクリプション認証とみなす `authMethod`（正規化後の小文字）。 */
export const DEFAULT_CLAUDE_SUBSCRIPTION_AUTH_METHODS: readonly string[] = ['claude.ai'];

const PAID_AUTH_METHOD = /api|console|bedrock|vertex|foundry/i;
const SAFE_PLAN_IDENTITY = /^[A-Za-z0-9._-]{1,64}$/;

export interface ClaudeQuotaSourceOptions {
  runner: ProcessRunner;
  /** このアカウントを束ねる `accountPoolId`。 */
  poolId: string;
  /** 既定 `'claude'`。 */
  command?: string;
  /** `/usage` の起動引数。既定は stream-json 形式。 */
  usageArgs?: readonly string[];
  /** `true` で `claude auth status --json` を実行して課金判定・プラン識別子に使う。既定 `false`。 */
  checkAuthStatus?: boolean;
  authStatusArgs?: readonly string[];
  /**
   * モデル固有の週次枠の表示名 → 適用モデル ID。未対応・空配列は全モデルへ保守適用（`appliesToModels` なし）。
   * 表示名が `^[A-Za-z0-9_-]{1,32}$` の安全な固定識別子でここに登録されている場合だけ `windowId` に使い、
   * それ以外の外部表示名は不可逆ハッシュにする（秘密値の永続化残留を防ぐ）。
   */
  scopeAliases?: Readonly<Record<string, readonly string[]>>;
  cwd?: string;
  timeoutMs?: number;
  maxOutputBytes?: number;
  env?: Record<string, string | undefined>;
  apiKeyEnvNames?: readonly string[];
  subscriptionAuthMethods?: readonly string[];
  /**
   * 既定 `true`: `init.apiKeySource === 'none'` を観測できない限り `subscription-verified` にしない（AO-005 §5.2）。
   * `false` は観測不能な環境の利用者が明示的に緩和する場合だけ指定する。
   */
  requireApiKeySourceNone?: boolean;
  /** 同一プロバイダーの複数アカウント・複数インスタンスを分離するキー（M2）。省略時は `poolId` を使う。 */
  instanceKey?: string;
  planEpoch?: number;
  now?: () => Date;
}

// ---------------------------------------------------------------------------
// 課金判定
// ---------------------------------------------------------------------------

export interface ClaudeAuthStatus {
  loggedIn?: boolean | null;
  authMethod?: string | null;
  subscriptionType?: string | null;
}

export interface ClaudeBillingInput {
  /** `claude auth status --json` の結果。取得・検証に失敗したら null。 */
  authStatus: ClaudeAuthStatus | null;
  /** `system/init` イベントの `apiKeySource`（単一観測）。観測していなければ null。 */
  initApiKeySource?: string | null;
  /** 出力中のすべての `system/init` の `apiKeySource`。`none` と他の値が混在したら矛盾として API キー側へ倒す。 */
  initApiKeySources?: readonly string[];
  env?: Record<string, string | undefined>;
  apiKeyEnvNames?: readonly string[];
  subscriptionAuthMethods?: readonly string[];
  /** 既定 `true`（AO-005 §5.2）。`false` のときだけ `apiKeySource` 未観測でも他の根拠で判定する。 */
  requireApiKeySourceNone?: boolean;
  observedAt: string;
}

/**
 * 課金区分を安全側で判定する（AO-005 §5.2）。`subscription-verified` は、API キー環境が無く、init の
 * `apiKeySource` が `none` だけで観測され（既定）、`auth status` がログイン済みのサブスク認証方式かつ
 * `subscriptionType` を返した場合に限る。API キー系の証拠が 1 つでもあれば（`none` との混在を含む）`paid-api`、
 * 確認できなければ `unknown`。
 */
export function classifyClaudeBilling(input: ClaudeBillingInput): BillingEvidence {
  const names = input.apiKeyEnvNames ?? DEFAULT_CLAUDE_API_KEY_ENV_NAMES;
  const env = input.env ?? process.env;
  const envHits = names.filter((name) => {
    const value = env[name];
    return value !== undefined && value !== '';
  });
  const result = (cls: BillingEvidence['class'], evidence: string[]): BillingEvidence => ({
    class: cls,
    verifiedAt: input.observedAt,
    evidence,
  });

  const sources = [...(input.initApiKeySources ?? []), ...(input.initApiKeySource != null ? [input.initApiKeySource] : [])];
  const sawNone = sources.includes('none');
  const sawKeyed = sources.some((source) => source !== 'none');

  if (envHits.length > 0) return result('paid-api', envHits.map((name) => `api-key-env:${name}`));
  if (sawKeyed) {
    return result('paid-api', sawNone ? ['api-key-source-not-none', 'api-key-source-contradictory'] : ['api-key-source-not-none']);
  }

  const auth = input.authStatus;
  if (auth === null) return result('unknown', ['auth-status-unavailable']);
  if (auth.loggedIn !== true) return result('unknown', ['not-logged-in']);

  const method = (auth.authMethod ?? '').trim().toLowerCase();
  if (method === '') return result('unknown', ['auth-method-missing']);
  if (PAID_AUTH_METHOD.test(method)) return result('paid-api', ['auth-method:api']);

  const subscriptionMethods = (input.subscriptionAuthMethods ?? DEFAULT_CLAUDE_SUBSCRIPTION_AUTH_METHODS).map((m) => m.toLowerCase());
  if (!subscriptionMethods.includes(method)) return result('unknown', ['auth-method:unrecognized']);
  if ((auth.subscriptionType ?? '').trim() === '') return result('unknown', ['subscription-type-missing']);
  if ((input.requireApiKeySourceNone ?? true) && !sawNone) return result('unknown', ['api-key-source-not-observed']);

  return result('subscription-verified', [
    'auth-method:subscription',
    'subscription-type-reported',
    sawNone ? 'api-key-source-none' : 'api-key-source-not-observed',
  ]);
}

const AuthStatusSchema = z
  .object({
    loggedIn: z.boolean(),
    authMethod: z.string().nullable().optional(),
    subscriptionType: z.string().nullable().optional(),
  })
  .passthrough();

// ---------------------------------------------------------------------------
// `/usage` 出力の解析（未文書化。JSON・stream-json・テキストを厳格に検証する）
// ---------------------------------------------------------------------------

type RawKind = 'session' | 'weekly_all' | 'weekly_scoped';

interface RawLimit {
  kind: RawKind;
  /** 使用率（%）。 */
  usedPercent: number;
  resetsAt: string | null;
  /** `weekly_scoped` のモデル表示名。 */
  modelLabel: string | null;
}

interface ExtractedUsage {
  limits: RawLimit[];
}

type ExtractResult = ({ ok: true } & ExtractedUsage) | { ok: false; error: string };

const UsedPercent = z.number().finite().min(0).max(100);
const IsoWithOffset = isoDatetimeWithOffset();

const LimitEntrySchema = z
  .object({
    kind: z.string(),
    percent: UsedPercent,
    resets_at: IsoWithOffset.nullable().optional(),
    scope: z
      .object({
        model: z.object({ display_name: z.string().min(1) }).passthrough().nullable().optional(),
      })
      .passthrough()
      .nullable()
      .optional(),
  })
  .passthrough();

const LimitsReportSchema = z.object({ limits: z.array(LimitEntrySchema) }).passthrough();

const KeyedEntrySchema = z
  .object({
    used: UsedPercent,
    resets_at: IsoWithOffset.nullable().optional(),
  })
  .passthrough();

const KeyedReportSchema = z.object({ '5h': KeyedEntrySchema, weekly: KeyedEntrySchema }).passthrough();

function extractUsage(stdout: string): ExtractResult {
  const trimmed = stripAnsi(stdout).trim();
  if (trimmed === '') return { ok: false, error: 'usage output is empty' };

  const documents = parseJsonDocuments(trimmed);
  if (documents === null) return extractFromText(trimmed);

  const candidates: unknown[] = [];
  for (const doc of documents) {
    for (const event of Array.isArray(doc) ? doc : [doc]) {
      if (!isRecord(event)) continue;
      const report = findReport(event);
      if (report !== undefined) candidates.push(report);
    }
  }
  if (candidates.length === 0) return { ok: false, error: 'usage report not found in JSON output' };
  const first = JSON.stringify(candidates[0]);
  if (candidates.some((candidate) => JSON.stringify(candidate) !== first)) {
    return { ok: false, error: 'usage report appeared more than once with different contents' };
  }

  const report = candidates[0];
  if (isRecord(report) && Array.isArray(report.limits)) {
    const parsed = LimitsReportSchema.safeParse(report);
    if (!parsed.success) return { ok: false, error: `unexpected usage report shape (${describeIssues(parsed.error, LimitsReportSchema)})` };
    const limits: RawLimit[] = [];
    for (const entry of parsed.data.limits) {
      const resetsAt = entry.resets_at == null ? null : new Date(entry.resets_at).toISOString();
      if (entry.kind === 'session' || entry.kind === 'weekly_all') {
        limits.push({ kind: entry.kind, usedPercent: entry.percent, resetsAt, modelLabel: null });
      } else if (entry.kind === 'weekly_scoped') {
        const label = entry.scope?.model?.display_name;
        if (label === undefined) return { ok: false, error: 'scoped limit without model scope' };
        limits.push({ kind: 'weekly_scoped', usedPercent: entry.percent, resetsAt, modelLabel: label });
      } else {
        return { ok: false, error: 'unrecognized limit kind' };
      }
    }
    return { ok: true, limits };
  }

  const keyed = KeyedReportSchema.safeParse(report);
  if (!keyed.success) return { ok: false, error: `unexpected usage report shape (${describeIssues(keyed.error, KeyedReportSchema)})` };
  const toIso = (value: string | null | undefined): string | null => (value == null ? null : new Date(value).toISOString());
  return {
    ok: true,
    limits: [
      { kind: 'session', usedPercent: keyed.data['5h'].used, resetsAt: toIso(keyed.data['5h'].resets_at), modelLabel: null },
      { kind: 'weekly_all', usedPercent: keyed.data.weekly.used, resetsAt: toIso(keyed.data.weekly.resets_at), modelLabel: null },
    ],
  };
}

/**
 * 出力中のすべての `system/init` イベントから `apiKeySource` を集める。使用量レポートの検証結果とは独立に実行する
 * （数値異常・形式崩れでも API キー証拠を失わないため）。文字列以外の値は未知の API キー経路として扱う。
 */
function collectInitApiKeySources(stdout: string): string[] {
  const documents = parseJsonDocuments(stripAnsi(stdout).trim());
  if (documents === null) return [];
  const sources: string[] = [];
  for (const doc of documents) {
    for (const event of Array.isArray(doc) ? doc : [doc]) {
      if (!isRecord(event) || event.type !== 'system' || event.subtype !== 'init' || !('apiKeySource' in event)) continue;
      sources.push(typeof event.apiKeySource === 'string' ? event.apiKeySource : 'unrecognized');
    }
  }
  return sources;
}

/** イベント 1 件から使用量レポート候補（`limits` 配列または `5h` キー形式）を探す。 */
function findReport(event: Record<string, unknown>): unknown {
  const nested = (value: unknown, key: string): unknown => (isRecord(value) ? value[key] : undefined);
  const spots = [
    nested(event.usage_report, 'rate_limits'),
    event.rate_limits,
    nested(event.usage, 'rate_limits'),
    event.usage,
    event,
  ];
  for (const spot of spots) {
    if (isRecord(spot) && (Array.isArray(spot.limits) || '5h' in spot)) return spot;
  }
  return undefined;
}

/** 全体が 1 つの JSON、または 1 行 1 JSON（JSONL）なら値の配列を返す。JSON が 1 件も無ければ null。 */
function parseJsonDocuments(text: string): unknown[] | null {
  try {
    return [JSON.parse(text) as unknown];
  } catch {
    // JSONL を試す
  }
  const documents: unknown[] = [];
  for (const line of text.split(/\r?\n/)) {
    const candidate = line.trim();
    if (!candidate.startsWith('{') && !candidate.startsWith('[')) continue;
    try {
      documents.push(JSON.parse(candidate) as unknown);
    } catch {
      // 壊れた行は無視する。必要な報告が見つからなければ後段で invalid にする。
    }
  }
  return documents.length > 0 ? documents : null;
}

const TEXT_LIMIT_LINE = /^[\s│|┃]*current\s+(session|week\s*\(([^()]*)\))\s*:?\s*(\d+(?:\.\d+)?)\s*%\s*used\b(.*)$/i;
const TEXT_LIMIT_PREFIX = /^[\s│|┃]*current\s+(?:session|week)\b/i;
const ISO_TIMESTAMP = /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})\b/;

function extractFromText(text: string): ExtractResult {
  const limits: RawLimit[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (!TEXT_LIMIT_PREFIX.test(line)) continue;
    const match = TEXT_LIMIT_LINE.exec(line);
    if (match === null) return { ok: false, error: 'unrecognized usage line format' };
    const used = Number(match[3]);
    if (!Number.isFinite(used) || used < 0 || used > 100) return { ok: false, error: 'usage percent out of range' };

    let resetsAt: string | null = null;
    const stamp = ISO_TIMESTAMP.exec(match[4] ?? '');
    if (stamp !== null) {
      const date = new Date(stamp[0]);
      if (!Number.isFinite(date.getTime())) return { ok: false, error: 'invalid reset timestamp' };
      resetsAt = date.toISOString();
    }

    if (match[1]?.toLowerCase() === 'session') {
      limits.push({ kind: 'session', usedPercent: used, resetsAt, modelLabel: null });
      continue;
    }
    const label = (match[2] ?? '').trim();
    if (label === '') return { ok: false, error: 'unrecognized usage line format' };
    if (label.toLowerCase() === 'all models') {
      limits.push({ kind: 'weekly_all', usedPercent: used, resetsAt, modelLabel: null });
    } else {
      limits.push({ kind: 'weekly_scoped', usedPercent: used, resetsAt, modelLabel: label });
    }
  }
  if (limits.length === 0) return { ok: false, error: 'usage report not found in text output' };
  return { ok: true, limits };
}

interface BuildContext {
  poolId: string;
  observedAt: string;
  planEpoch: number;
  /** 表示名（小文字）→ 適用モデル。空配列・未設定は `undefined`（全モデルへ保守適用）。 */
  aliases: ReadonlyMap<string, readonly string[] | undefined>;
}

/** 検証済みの生の枠を `QuotaWindow[]` にする。必須枠（session / weekly_all）の欠落・重複は失敗にする。 */
function buildUsageWindows(limits: readonly RawLimit[], ctx: BuildContext): { ok: true; windows: QuotaWindow[] } | { ok: false; error: string } {
  const windows: QuotaWindow[] = [];
  const seen = new Set<string>();
  for (const limit of limits) {
    let windowId: string;
    let scope: QuotaWindow['scope'] = 'account';
    let kind: QuotaWindow['kind'] = 'weekly';
    let durationMinutes = 10080;
    let appliesToModels: string[] | undefined;
    let required = true;
    if (limit.kind === 'session') {
      windowId = 'session';
      kind = 'session';
      durationMinutes = 300;
    } else if (limit.kind === 'weekly_all') {
      windowId = 'weekly_all';
    } else {
      const label = limit.modelLabel ?? '';
      windowId = `weekly_scoped:${scopeWindowSuffix(label, ctx.aliases)}`;
      scope = 'model';
      required = false;
      const models = ctx.aliases.get(label.trim().toLowerCase());
      if (models !== undefined) appliesToModels = [...models];
    }
    if (seen.has(windowId)) return { ok: false, error: 'duplicate window in usage report' };
    seen.add(windowId);
    windows.push({
      poolId: ctx.poolId,
      windowId,
      kind,
      scope,
      remainingPercent: roundPercent(100 - limit.usedPercent),
      resetsAt: limit.resetsAt,
      durationMinutes,
      observedAt: ctx.observedAt,
      source: CLAUDE_USAGE_SOURCE_ID,
      confidence: 'verified',
      ...(appliesToModels ? { appliesToModels } : {}),
      required,
      planEpoch: ctx.planEpoch,
    });
  }
  for (const id of ['session', 'weekly_all']) {
    if (!seen.has(id)) return { ok: false, error: `required window missing: ${id}` };
  }
  return { ok: true, windows };
}

const SAFE_SCOPE_ID = /^[A-Za-z0-9_-]{1,32}$/;

/**
 * モデル固有枠の `windowId` 接尾辞。外部の表示名は秘密値を含み得るため、生文字列を slug 化して永続化しない。
 * 設定の `scopeAliases` に明示登録された安全な固定識別子（`redactText` で不変かつ `^[A-Za-z0-9_-]{1,32}$`）だけを
 * 小文字で使い、それ以外はすべて不可逆 SHA-256 の先頭 16 桁（`h<hex>`）にする。
 */
function scopeWindowSuffix(label: string, aliases: ReadonlyMap<string, readonly string[] | undefined>): string {
  if (SAFE_SCOPE_ID.test(label) && redactText(label) === label && aliases.has(label.toLowerCase())) return label.toLowerCase();
  return `h${createHash('sha256').update(label).digest('hex').slice(0, 16)}`;
}

// ---------------------------------------------------------------------------
// ターン付随 `rate_limit_event`
// ---------------------------------------------------------------------------

const UnifiedWindowSchema = z
  .object({
    /** 使用率（0–1）。 */
    utilization: z.number().finite().min(0).max(1),
    resetsAt: z.number().finite().nonnegative().nullable().optional(),
  })
  .passthrough();

const RateLimitEventSchema = z
  .object({
    type: z.literal('rate_limit_event'),
    rate_limit_info: z
      .object({
        unifiedWindows: z
          .object({
            five_hour: UnifiedWindowSchema.optional(),
            seven_day: UnifiedWindowSchema.optional(),
          })
          .passthrough(),
      })
      .passthrough(),
  })
  .passthrough();

export interface ClaudeRateLimitEventOptions {
  poolId: string;
  /** `auth status` 等で観測済みのプラン識別子があれば渡す。 */
  observedPlanIdentity?: string | null;
  /** 同一プロバイダーの複数アカウント・複数インスタンスを分離するキー（M2）。省略時は `poolId` を使う。 */
  instanceKey?: string;
  planEpoch?: number;
  now?: () => Date;
}

/**
 * ターン付随の `rate_limit_event`（JSON を解析済みのオブジェクト）を `completeness: 'partial'` の
 * スナップショットにする。報告された `five_hour` → `session`、`seven_day` → `weekly_all` だけを含め、
 * 未報告の窓（`weekly_scoped` 等）は含めない（既存観測を消さない: AO-005 §4.5）。例外は投げない。
 */
export function parseClaudeRateLimitEvent(event: unknown, options: ClaudeRateLimitEventOptions): PoolSnapshot {
  const observedAt = (options.now ?? defaultNow)().toISOString();
  const planEpoch = options.planEpoch ?? 0;
  const invalid = (error: string): PoolSnapshot =>
    finalizeSnapshot(CLAUDE_RATE_LIMIT_EVENT_SOURCE_ID, {
      poolId: options.poolId,
      planEpoch,
      observedPlanIdentity: null,
      observedAt,
      completeness: 'partial',
      schemaStatus: 'invalid',
      windows: [],
      errors: [error],
    });

  try {
    const parsed = RateLimitEventSchema.safeParse(event);
    if (!parsed.success) return invalid(`unexpected rate limit event shape (${describeIssues(parsed.error, RateLimitEventSchema)})`);
    const unified = parsed.data.rate_limit_info.unifiedWindows;
    const specs = [
      { value: unified.five_hour, windowId: 'session', kind: 'session', durationMinutes: 300 },
      { value: unified.seven_day, windowId: 'weekly_all', kind: 'weekly', durationMinutes: 10080 },
    ] as const;

    const windows: QuotaWindow[] = [];
    for (const spec of specs) {
      if (spec.value === undefined) continue;
      let resetsAt: string | null = null;
      if (spec.value.resetsAt != null) {
        const date = new Date(spec.value.resetsAt * 1000);
        if (!Number.isFinite(date.getTime())) return invalid('invalid reset timestamp');
        resetsAt = date.toISOString();
      }
      windows.push({
        poolId: options.poolId,
        windowId: spec.windowId,
        kind: spec.kind,
        scope: 'account',
        remainingPercent: roundPercent(100 - spec.value.utilization * 100),
        resetsAt,
        durationMinutes: spec.durationMinutes,
        observedAt,
        source: CLAUDE_RATE_LIMIT_EVENT_SOURCE_ID,
        confidence: 'verified',
        required: true,
        planEpoch,
      });
    }
    if (windows.length === 0) return invalid('rate limit event reported no windows');

    const identity = options.observedPlanIdentity ?? null;
    return finalizeSnapshot(CLAUDE_RATE_LIMIT_EVENT_SOURCE_ID, {
      poolId: options.poolId,
      planEpoch,
      observedPlanIdentity: identity !== null && SAFE_PLAN_IDENTITY.test(identity) ? identity : null,
      observedAt,
      completeness: 'partial',
      schemaStatus: 'ok',
      windows,
      errors: [],
    });
  } catch {
    return invalid('unexpected adapter failure');
  }
}

// ---------------------------------------------------------------------------
// アダプター本体
// ---------------------------------------------------------------------------

type RunResult = { ok: true; stdout: string } | { ok: false; error: string };

export class ClaudeQuotaSource implements QuotaSource {
  readonly sourceId = CLAUDE_USAGE_SOURCE_ID;
  readonly instanceKey: string;

  readonly #options: ClaudeQuotaSourceOptions;
  readonly #aliases: ReadonlyMap<string, readonly string[] | undefined>;
  #billing: BillingEvidence | null = null;

  constructor(options: ClaudeQuotaSourceOptions) {
    if (options.poolId === '') throw new TypeError('ClaudeQuotaSource: poolId must be non-empty');
    if (options.instanceKey !== undefined && options.instanceKey.trim() === '') {
      throw new TypeError('ClaudeQuotaSource: instanceKey must be non-empty when provided');
    }
    this.#options = options;
    this.instanceKey = options.instanceKey !== undefined ? options.instanceKey.trim() : options.poolId;
    this.#aliases = new Map(
      Object.entries(options.scopeAliases ?? {}).map(([label, models]) => {
        // 空配列・空文字のみは「対応モデル不明」。`appliesToModels: []`（全モデル対象外）にしない（AO-005 §3）。
        const cleaned = models.filter((model) => model.trim() !== '');
        return [label.trim().toLowerCase(), cleaned.length > 0 ? cleaned : undefined] as const;
      }),
    );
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
      this.#classify(observedAt, null, [], false);
      return [this.#invalid(observedAt, 'unexpected adapter failure')];
    }
  }

  async #fetch(observedAt: string): Promise<PoolSnapshot> {
    const o = this.#options;
    const usageRun = await this.#run(o.usageArgs ?? DEFAULT_USAGE_ARGS);
    if (!usageRun.ok) {
      this.#classify(observedAt, null, [], false);
      return this.#invalid(observedAt, usageRun.error);
    }

    const extracted = extractUsage(usageRun.stdout);
    let authStatus: ClaudeAuthStatus | null = null;
    const errors: string[] = [];
    if (o.checkAuthStatus === true) {
      const auth = await this.#fetchAuthStatus();
      if (auth.ok) authStatus = auth.status;
      else errors.push(auth.error);
    }
    // API キー証拠は使用量レポートの検証結果と独立に集める（数値異常でも失わない）。
    this.#classify(observedAt, authStatus, collectInitApiKeySources(usageRun.stdout), extracted.ok);

    if (!extracted.ok) return this.#invalid(observedAt, extracted.error);

    const built = buildUsageWindows(extracted.limits, {
      poolId: o.poolId,
      observedAt,
      planEpoch: o.planEpoch ?? 0,
      aliases: this.#aliases,
    });
    if (!built.ok) return this.#invalid(observedAt, built.error);

    const subscriptionType = authStatus?.subscriptionType ?? null;
    return finalizeSnapshot(CLAUDE_USAGE_SOURCE_ID, {
      poolId: o.poolId,
      planEpoch: o.planEpoch ?? 0,
      observedPlanIdentity: subscriptionType !== null && SAFE_PLAN_IDENTITY.test(subscriptionType) ? subscriptionType : null,
      observedAt,
      completeness: 'full',
      schemaStatus: 'ok',
      windows: built.windows,
      errors,
    });
  }

  async #fetchAuthStatus(): Promise<{ ok: true; status: ClaudeAuthStatus } | { ok: false; error: string }> {
    const run = await this.#run(this.#options.authStatusArgs ?? DEFAULT_AUTH_STATUS_ARGS);
    if (!run.ok) return { ok: false, error: `auth status unavailable: ${run.error}` };
    let value: unknown;
    try {
      value = JSON.parse(run.stdout);
    } catch {
      return { ok: false, error: 'auth status unavailable: stdout is not valid JSON' };
    }
    const parsed = AuthStatusSchema.safeParse(value);
    if (!parsed.success) return { ok: false, error: 'auth status unavailable: unexpected response shape' };
    // 個人識別子を含み得るため、判定に必要な 3 項目だけを取り出して残りは捨てる。
    return {
      ok: true,
      status: {
        loggedIn: parsed.data.loggedIn,
        authMethod: parsed.data.authMethod ?? null,
        subscriptionType: parsed.data.subscriptionType ?? null,
      },
    };
  }

  async #run(args: readonly string[]): Promise<RunResult> {
    const o = this.#options;
    let result;
    try {
      result = await o.runner.run(o.command ?? DEFAULT_COMMAND, args, {
        timeoutMs: o.timeoutMs ?? DEFAULT_TIMEOUT_MS,
        maxOutputBytes: o.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES,
        ...(o.cwd ? { cwd: o.cwd } : {}),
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
    return { ok: true, stdout: result.stdout };
  }

  #classify(observedAt: string, authStatus: ClaudeAuthStatus | null, initApiKeySources: readonly string[], usageValid: boolean): void {
    const o = this.#options;
    const evidence = classifyClaudeBilling({
      authStatus,
      initApiKeySources,
      observedAt,
      ...(o.env ? { env: o.env } : {}),
      ...(o.apiKeyEnvNames ? { apiKeyEnvNames: o.apiKeyEnvNames } : {}),
      ...(o.subscriptionAuthMethods ? { subscriptionAuthMethods: o.subscriptionAuthMethods } : {}),
      ...(o.requireApiKeySourceNone !== undefined ? { requireApiKeySourceNone: o.requireApiKeySourceNone } : {}),
    });
    // 使用量レポートが検証できない取得はサブスク確認の根拠にしない。API キー証拠（paid-api）は保持する。
    this.#billing =
      !usageValid && evidence.class === 'subscription-verified'
        ? { class: 'unknown', verifiedAt: observedAt, evidence: ['usage-report-invalid'] }
        : evidence;
  }

  #invalid(observedAt: string, error: string): PoolSnapshot {
    return finalizeSnapshot(CLAUDE_USAGE_SOURCE_ID, {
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function defaultNow(): Date {
  return new Date();
}

/** 端末の色・カーソル制御シーケンスを取り除く。 */
function stripAnsi(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, '');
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

/** Zod の指摘をパスとコードだけに要約する（受け取った値は含めない）。 */
function describeIssues(error: z.ZodError, schema: object): string {
  return error.issues
    .slice(0, 3)
    .map((issue) => `${safeIssuePath(issue.path, schema)}:${issue.code}`)
    .join(', ');
}

function safeError(message: string): string {
  return redactText(message).slice(0, MAX_ERROR_LENGTH);
}

type SnapshotParts = Omit<PoolSnapshot, 'snapshotId' | 'source'>;

/** `errors` を伏せ字化し、`PoolSnapshotSchema` を満たすことを保証する。満たせない場合は invalid へ縮退する。 */
function finalizeSnapshot(source: string, parts: SnapshotParts): PoolSnapshot {
  const candidate = {
    ...parts,
    snapshotId: `snap_${randomUUID()}`,
    source,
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
