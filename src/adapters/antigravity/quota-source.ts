/**
 * Antigravity の 0 トークン `QuotaSource`（AO-005 §4.2 / quota-access.md）。
 *
 * `agy usage --json` を注入された `ProcessRunner` 経由で実行し、`command.data.groups[].buckets[]` を
 * 厳格に検証して、設定されたグループ → プールの対応ごとに独立した `PoolSnapshot` へ正規化する。
 *
 * 方針:
 * - 認証ファイルは読まない。契約名・プール ID・モデル ID はコンストラクタ設定でのみ受け取る。
 * - 取得・解析・検証のどこで失敗しても例外を投げず、`schemaStatus: 'invalid'` / `windows: []` /
 *   `completeness: 'partial'` を返す（既存の観測窓を消さない契約: AO-005 §4.5）。
 * - 範囲外・非有限・型不正の値は 100% 仮定・補間・クランプをせず、そのグループ全体を invalid にする。
 * - `errors` には固定文言だけを入れ、`redactText()` を通す。生 stderr・出力の断片は含めない。
 */
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { ProcessRunner, QuotaSource } from '../../core/contracts/ports.ts';
import { isoDatetimeWithOffset } from '../../core/contracts/iso-datetime.ts';
import { PoolSnapshotSchema } from '../../core/contracts/schemas.ts';
import type { BillingEvidence, PoolSnapshot, QuotaWindow } from '../../core/contracts/schemas.ts';
import { safeIssuePath } from '../../core/config/issue-path.ts';
import { redactText } from '../../core/redaction/redact.ts';

export const ANTIGRAVITY_SOURCE_ID = 'agy-usage';

const DEFAULT_COMMAND = 'agy';
const DEFAULT_ARGS: readonly string[] = ['usage', '--json'];
const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_OUTPUT_BYTES = 1_000_000;
const MAX_ERROR_LENGTH = 200;

/** API キー・Vertex AI 経路を示す環境変数名（値は読まず、設定の有無だけを見る）。設定で差し替えできる。 */
export const DEFAULT_ANTIGRAVITY_API_KEY_ENV_NAMES: readonly string[] = [
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'GOOGLE_GENAI_USE_VERTEXAI',
];

/** 従量課金経路とみなす認証方式（正規化後の小文字）。 */
const PAID_AUTH_TYPES: ReadonlySet<string> = new Set(['gemini-api-key', 'vertex-ai', 'api-key']);
/** サブスク（アカウント権利）方式とみなす認証方式。`agy login --status` の許可リスト判定（`auth-status.ts`）もこの値へ写す。 */
export const SUBSCRIPTION_AUTH_TYPE = 'oauth-personal';

export interface AntigravityGroupBinding {
  /** `agy usage --json` の `groups[].name`（完全一致）。 */
  groupName: string;
  /** このグループを束ねる `accountPoolId`。 */
  poolId: string;
  /**
   * 利用者本人の申告（`models.yaml` の `bindings[].billingAttestation: subscription-no-overflow`）。このアカウントは上限超過時に
   * AI credits / Pay As You Go を消費しない設定である、という申告があるときだけ true。未指定・false では `subscription-verified` にならない。
   */
  billingAttested?: boolean;
}

export interface AntigravityQuotaSourceOptions {
  runner: ProcessRunner;
  /** 取得対象のグループ → プール対応。未設定のグループは無視する。 */
  groups: readonly AntigravityGroupBinding[];
  /** 既定 `'agy'`。 */
  command?: string;
  /** 既定 `['usage', '--json']`。 */
  args?: readonly string[];
  timeoutMs?: number;
  maxOutputBytes?: number;
  /** API キー検出と子プロセスへの環境変数。未指定なら検出は `process.env`、子プロセスは runner の方針に従う。 */
  env?: Record<string, string | undefined>;
  /** 認証方式（例: `oauth-personal`）。利用者設定・doctor の観測値を渡す。認証ファイルは読まない。未指定では `subscription-verified` にならない。 */
  authType?: string | null;
  apiKeyEnvNames?: readonly string[];
  /** 同一プロバイダーの複数アカウント・複数インスタンスを分離するキー（M2）。省略時は対象プール ID 群から自動生成する。 */
  instanceKey?: string;
  planEpoch?: number;
  now?: () => Date;
}

// ---------------------------------------------------------------------------
// 課金判定
// ---------------------------------------------------------------------------

export interface AntigravityBillingInput {
  /** `agy usage --json` が成功し、スキーマ検証を通ったか。 */
  usageSucceeded: boolean;
  /** 対象グループが応答に含まれていたか。 */
  groupReported: boolean;
  /** 「上限超過時に AI credits / Pay As You Go を消費しない」という利用者本人の申告があるか。未指定は申告なし。 */
  billingAttested?: boolean;
  authType?: string | null;
  env?: Record<string, string | undefined>;
  apiKeyEnvNames?: readonly string[];
  observedAt: string;
}

/**
 * 課金区分を安全側で判定する（AO-005 §5.2）。`subscription-verified` は、API キー環境が無く、認証方式が
 * サブスク方式（`oauth-personal`）と明示確認でき、`agy usage` が成功して対象グループが報告され、さらに利用者本人の
 * 申告（`billingAttested`: 上限超過時に AI credits / Pay As You Go を消費しない設定）がある場合に限る。
 * Google OAuth でのサインインは Pay As You Go / 購入済み AI credits の消費と両立し得るため、認証方式と使用量グループの
 * 報告だけでは追加課金が無いことを証明できない。申告が無ければ `unknown`（`billing-attestation-missing`）。
 * API キー環境と認証方式の矛盾（例: `oauth-personal` + `GEMINI_API_KEY`）は `paid-api` に倒す。
 * 認証方式が未確認・未知なら `unknown`。
 */
export function classifyAntigravityBilling(input: AntigravityBillingInput): BillingEvidence {
  const names = input.apiKeyEnvNames ?? DEFAULT_ANTIGRAVITY_API_KEY_ENV_NAMES;
  const envHits = detectApiKeyEnv(input.env ?? process.env, names);
  const authType = normalizeAuthType(input.authType);
  const result = (cls: BillingEvidence['class'], evidence: string[]): BillingEvidence => ({
    class: cls,
    verifiedAt: input.observedAt,
    evidence,
  });

  if (envHits.length > 0) return result('paid-api', envHits.map((name) => `api-key-env:${name}`));
  if (authType !== null && PAID_AUTH_TYPES.has(authType)) return result('paid-api', ['auth-type:paid-api']);
  if (authType === null) return result('unknown', ['auth-type-unconfirmed']);
  if (authType !== SUBSCRIPTION_AUTH_TYPE) return result('unknown', ['auth-type:unrecognized']);
  if (!input.usageSucceeded) return result('unknown', ['usage-unavailable']);
  if (!input.groupReported) return result('unknown', ['group-not-reported']);
  if (input.billingAttested !== true) return result('unknown', ['billing-attestation-missing']);
  return result('subscription-verified', ['agy-usage-succeeded', 'group-reported', 'auth-type:oauth-personal', 'billing-attested']);
}

// ---------------------------------------------------------------------------
// 応答スキーマ（未知フィールドは許容し、必須フィールドは厳格に検証する）
// ---------------------------------------------------------------------------

const ResponseEnvelopeSchema = z
  .object({
    status: z.string().optional(),
    command: z
      .object({
        data: z.object({ groups: z.array(z.unknown()) }).passthrough(),
      })
      .passthrough(),
  })
  .passthrough();

const GroupNameSchema = z.object({ name: z.string() }).passthrough();

const BucketSchema = z
  .object({
    window: z.string(),
    remaining_fraction: z.number().finite().min(0).max(1),
    reset_time: isoDatetimeWithOffset().nullable().optional(),
  })
  .passthrough();

const GroupSchema = z
  .object({
    name: z.string(),
    buckets: z.array(BucketSchema),
  })
  .passthrough();

interface WindowSpec {
  windowId: string;
  kind: QuotaWindow['kind'];
  durationMinutes: number;
}

const WINDOW_SPECS: ReadonlyMap<string, WindowSpec> = new Map([
  ['5h', { windowId: 'five_hour', kind: 'session', durationMinutes: 300 }],
  ['weekly', { windowId: 'weekly', kind: 'weekly', durationMinutes: 10080 }],
]);

// ---------------------------------------------------------------------------
// アダプター本体
// ---------------------------------------------------------------------------

type Fetched = { ok: true; value: unknown } | { ok: false; error: string };

export class AntigravityQuotaSource implements QuotaSource {
  readonly sourceId = ANTIGRAVITY_SOURCE_ID;
  readonly instanceKey: string | undefined;

  readonly #options: AntigravityQuotaSourceOptions;
  readonly #groups: readonly AntigravityGroupBinding[];
  readonly #billing = new Map<string, BillingEvidence>();

  constructor(options: AntigravityQuotaSourceOptions) {
    if (options.instanceKey !== undefined && options.instanceKey.trim() === '') {
      throw new TypeError('AntigravityQuotaSource: instanceKey must be non-empty when provided');
    }
    const groupNames = new Set<string>();
    const poolIds = new Set<string>();
    for (const binding of options.groups) {
      if (binding.groupName === '' || binding.poolId === '') {
        throw new TypeError('AntigravityQuotaSource: groupName and poolId must be non-empty');
      }
      if (groupNames.has(binding.groupName) || poolIds.has(binding.poolId)) {
        throw new TypeError('AntigravityQuotaSource: groupName and poolId must be unique');
      }
      groupNames.add(binding.groupName);
      poolIds.add(binding.poolId);
    }
    this.#options = options;
    this.#groups = [...options.groups];
    this.instanceKey =
      options.instanceKey !== undefined
        ? options.instanceKey.trim()
        : poolIds.size > 0
          ? [...poolIds].sort().join(',')
          : undefined;
  }

  /** 直近の取得で判定した課金根拠。未取得なら null。 */
  getBillingEvidence(poolId: string): BillingEvidence | null {
    return this.#billing.get(poolId) ?? null;
  }

  async fetchSnapshots(): Promise<PoolSnapshot[]> {
    const now = (this.#options.now ?? defaultNow)();
    const observedAt = now.toISOString();
    try {
      return await this.#fetch(observedAt);
    } catch {
      // 想定外の例外でもプロセスを落とさない。詳細は出さない。
      return this.#allInvalid(observedAt, ['unexpected adapter failure']);
    }
  }

  async #fetch(observedAt: string): Promise<PoolSnapshot[]> {
    const fetched = await this.#run();
    if (!fetched.ok) return this.#allInvalid(observedAt, [fetched.error]);

    const envelope = ResponseEnvelopeSchema.safeParse(fetched.value);
    if (!envelope.success) {
      return this.#allInvalid(observedAt, [`unexpected response shape (${describeIssues(envelope.error, ResponseEnvelopeSchema)})`]);
    }
    if (envelope.data.status !== undefined && envelope.data.status !== 'SUCCESS') {
      return this.#allInvalid(observedAt, ['usage command did not report success']);
    }

    const rawGroups = envelope.data.command.data.groups;
    return this.#groups.map((binding) => this.#normalizeGroup(binding, rawGroups, observedAt));
  }

  #normalizeGroup(binding: AntigravityGroupBinding, rawGroups: readonly unknown[], observedAt: string): PoolSnapshot {
    const matches = rawGroups.filter((raw) => {
      const named = GroupNameSchema.safeParse(raw);
      return named.success && named.data.name === binding.groupName;
    });
    const failed = (error: string): PoolSnapshot => {
      this.#billing.set(
        binding.poolId,
        classifyAntigravityBilling({
          // グループが見つからないだけなら応答自体は有効。形が壊れている場合は課金根拠として使わない。
          usageSucceeded: matches.length === 0,
          groupReported: false,
          billingAttested: binding.billingAttested === true,
          authType: this.#options.authType ?? null,
          ...this.#envForDetection(),
          observedAt,
        }),
      );
      return this.#invalid(binding.poolId, observedAt, [error]);
    };

    if (matches.length === 0) return failed('configured group not reported');
    if (matches.length > 1) return failed('configured group reported more than once');

    const group = GroupSchema.safeParse(matches[0]);
    if (!group.success) return failed(`unexpected group shape (${describeIssues(group.error, GroupSchema)})`);

    const windows: QuotaWindow[] = [];
    const seen = new Set<string>();
    for (const bucket of group.data.buckets) {
      const spec = WINDOW_SPECS.get(bucket.window);
      if (spec === undefined) return failed('unrecognized window label');
      if (seen.has(spec.windowId)) return failed('duplicate window in group');
      seen.add(spec.windowId);
      windows.push({
        poolId: binding.poolId,
        windowId: spec.windowId,
        kind: spec.kind,
        scope: 'account',
        remainingPercent: roundPercent(bucket.remaining_fraction * 100),
        resetsAt: bucket.reset_time == null ? null : new Date(bucket.reset_time).toISOString(),
        durationMinutes: spec.durationMinutes,
        observedAt,
        source: ANTIGRAVITY_SOURCE_ID,
        confidence: 'verified',
        required: true,
        planEpoch: this.#options.planEpoch ?? 0,
      });
    }
    for (const spec of WINDOW_SPECS.values()) {
      if (!seen.has(spec.windowId)) return failed(`required window missing: ${spec.windowId}`);
    }

    this.#billing.set(
      binding.poolId,
      classifyAntigravityBilling({
        usageSucceeded: true,
        groupReported: true,
        billingAttested: binding.billingAttested === true,
        authType: this.#options.authType ?? null,
        ...this.#envForDetection(),
        observedAt,
      }),
    );
    return finalizeSnapshot({
      poolId: binding.poolId,
      planEpoch: this.#options.planEpoch ?? 0,
      observedPlanIdentity: null,
      observedAt,
      completeness: 'full',
      schemaStatus: 'ok',
      windows,
      errors: [],
    });
  }

  async #run(): Promise<Fetched> {
    const o = this.#options;
    let result;
    try {
      result = await o.runner.run(o.command ?? DEFAULT_COMMAND, o.args ?? DEFAULT_ARGS, {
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
    try {
      return { ok: true, value: JSON.parse(result.stdout) as unknown };
    } catch {
      return { ok: false, error: 'stdout is not valid JSON' };
    }
  }

  #envForDetection(): { env?: Record<string, string | undefined>; apiKeyEnvNames?: readonly string[] } {
    return {
      ...(this.#options.env ? { env: this.#options.env } : {}),
      ...(this.#options.apiKeyEnvNames ? { apiKeyEnvNames: this.#options.apiKeyEnvNames } : {}),
    };
  }

  #allInvalid(observedAt: string, errors: string[]): PoolSnapshot[] {
    return this.#groups.map((binding) => {
      this.#billing.set(
        binding.poolId,
        classifyAntigravityBilling({
          usageSucceeded: false,
          groupReported: false,
          billingAttested: binding.billingAttested === true,
          authType: this.#options.authType ?? null,
          ...this.#envForDetection(),
          observedAt,
        }),
      );
      return this.#invalid(binding.poolId, observedAt, errors);
    });
  }

  #invalid(poolId: string, observedAt: string, errors: string[]): PoolSnapshot {
    return finalizeSnapshot({
      poolId,
      planEpoch: this.#options.planEpoch ?? 0,
      observedPlanIdentity: null,
      observedAt,
      completeness: 'partial',
      schemaStatus: 'invalid',
      windows: [],
      errors,
    });
  }
}

// ---------------------------------------------------------------------------
// ヘルパー
// ---------------------------------------------------------------------------

function defaultNow(): Date {
  return new Date();
}

/** 浮動小数点の誤差だけを落とす（範囲の補正ではない。範囲外は検証で既に拒否済み）。 */
function roundPercent(value: number): number {
  return Math.round(value * 1e6) / 1e6;
}

function normalizeAuthType(authType: string | null | undefined): string | null {
  if (authType == null) return null;
  const normalized = authType.trim().toLowerCase();
  return normalized === '' ? null : normalized;
}

/** 値は読まず、非空で設定されている環境変数の名前だけを返す。 */
function detectApiKeyEnv(env: Record<string, string | undefined>, names: readonly string[]): string[] {
  return names.filter((name) => {
    const value = env[name];
    return value !== undefined && value !== '';
  });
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
function finalizeSnapshot(parts: SnapshotParts): PoolSnapshot {
  const candidate = {
    ...parts,
    snapshotId: `snap_${randomUUID()}`,
    source: ANTIGRAVITY_SOURCE_ID,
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
