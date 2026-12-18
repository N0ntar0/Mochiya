/**
 * T3 Code CLI（`t3 thread ...`）によるスレッド制御アダプター（AO-009 / Phase 2C Wave 1A、RG-HIGH-5 必須ゲート）。
 *
 * `start` / `configure` / `send` の**全経路**で、次のうち 1 つでも違反すれば `t3` を 1 回も起動せず拒否する。
 *
 * 1. 明示許可ルート必須（モデル未指定は `route-required`）。
 * 2. 課金証拠検証（共通契約 `BillingEvidence` と `billingRejectReason`。`unknown`・非許可 `paid-api`・古い/未来の証拠は拒否）。
 * 3. ライブカタログ事前検証（`t3 thread configure` は存在しない slug でも exit 0 を返すため）。
 * 4. スレッド単位の直列化ロック（`configure` / `send` / `switchModel` の並行実行を 1 本にする）。
 * 5. 厳格アイドル確認（実行前に `t3 thread show --json`。`activeRunId === null && pendingRequestCount === 0 && status !== 'running'`）。
 * 6. `runtimeMode` 権限モード照合（要求またはポリシー上限があれば、既知ランク順で適合・非昇格を確認。未知モードは拒否）。
 *    CLI は権限モードを指定できないため、`start` で要求・上限が指定された場合は事前検証できず拒否する（MCP 経路を使う）。
 * 7. 切替後反映検証（`configure` 結果と再 `show` / 設定参照の双方が要求と一致）。
 * 8. 実行後の実モデル照合（`start` / `send` 後に実際のルートを観測し `observedRoute` / `routeMatched` を返す）。
 *
 * エラーには生の stderr・入力値・秘密値を載せない（固定理由コードと `redactText` 済みの短い抜粋のみ）。
 * 実 LLM・実 T3 には接続しない設計（テストは `ProcessRunner` のモックで行う）。`poc/` のコードは流用していない。
 */
import { z } from 'zod';
import type {
  AgentLaunchRequest,
  AgentLaunchResult,
  AgentLookupResult,
  AgentRunState,
  AgentRunner,
  BinaryResolver,
  ProcessRunResult,
  ProcessRunner,
} from '../../core/contracts/ports.ts';
import { ReasoningEffortSchema, RouteKeySchema } from '../../core/contracts/schemas.ts';
import type { BillingEvidence, PolicyConfig, ReasoningEffort, RouteKey, TaskPacket } from '../../core/contracts/schemas.ts';
import { billingRejectReason } from '../../core/quota/reservation.ts';
import { isIdempotencyKeyHash, redactText } from '../../core/redaction/redact.ts';
import { PlatformBinaryResolver } from '../platform/binary-resolver.ts';
import { LiveCatalogSchema, validateRouteAgainstCatalog } from './catalog.ts';
import type { LiveCatalog } from './catalog.ts';

// ---------------------------------------------------------------------------
// 権限モード（runtimeMode）
// ---------------------------------------------------------------------------

/** 既知の権限モード。配列の順序が権限の強さ（昇順）。 */
export const RUNTIME_MODES = ['read-only', 'approval-required', 'auto-accept-edits', 'workspace-write', 'full-access'] as const;
export type RuntimeMode = (typeof RUNTIME_MODES)[number];

/** 既知モードのランク（大きいほど強い権限）。未知・非文字列は -1。 */
export function runtimeModeRank(mode: unknown): number {
  return typeof mode === 'string' ? (RUNTIME_MODES as readonly string[]).indexOf(mode) : -1;
}

/**
 * 実スレッドの権限モードを、要求値・ポリシー上限と照合する。違反が無ければ `null`。
 * - `runtime-mode-unknown`: 実値・要求値・上限のいずれかが未知
 * - `runtime-mode-escalation`: 実値または要求値が上限を超える、または実値が要求値を超える
 * - `runtime-mode-mismatch`: 実値が要求値より弱い（要求した権限で動かない）
 */
export function runtimeModeViolation(input: { actual: unknown; requested?: string | undefined; max?: string | undefined }): string | null {
  const { actual, requested, max } = input;
  if (requested === undefined && max === undefined) return null;
  const actualRank = runtimeModeRank(actual);
  if (actualRank < 0) return 'runtime-mode-unknown';
  let maxRank = Number.POSITIVE_INFINITY;
  if (max !== undefined) {
    maxRank = runtimeModeRank(max);
    if (maxRank < 0) return 'runtime-mode-unknown';
    if (actualRank > maxRank) return 'runtime-mode-escalation';
  }
  if (requested !== undefined) {
    const requestedRank = runtimeModeRank(requested);
    if (requestedRank < 0) return 'runtime-mode-unknown';
    if (requestedRank > maxRank) return 'runtime-mode-escalation';
    if (actualRank > requestedRank) return 'runtime-mode-escalation';
    if (actualRank < requestedRank) return 'runtime-mode-mismatch';
  }
  return null;
}

// ---------------------------------------------------------------------------
// エラー
// ---------------------------------------------------------------------------

/** ゲート違反による拒否。`reason` は固定コード（入力値を含まない）。拒否時に `t3` は起動されていない。 */
export class T3AdapterRejectedError extends Error {
  readonly reason: string;
  constructor(reason: string) {
    super(`t3 adapter rejected: ${reason}`);
    this.name = 'T3AdapterRejectedError';
    this.reason = reason;
  }
}

export type T3CliErrorKind =
  | 'binary-not-found'
  | 'spawn-rejected'
  | 'timeout'
  | 'output-truncated'
  | 'exit-nonzero'
  | 'invalid-output';

/** `t3` 実行・出力解釈の失敗。`detail` は `redactText` 済み・短縮済みの抜粋のみ（生 stderr は保持しない）。 */
export class T3CliError extends Error {
  readonly kind: T3CliErrorKind;
  readonly exitCode: number | null;
  readonly detail: string;
  constructor(kind: T3CliErrorKind, exitCode: number | null, rawDetail = '') {
    super(`t3 command failed: ${kind}${exitCode === null ? '' : ` (exit ${exitCode})`}`);
    this.name = 'T3CliError';
    this.kind = kind;
    this.exitCode = exitCode;
    this.detail = redactText(rawDetail).replace(/\s+/g, ' ').trim().slice(0, DETAIL_MAX_LENGTH);
  }
}

const DETAIL_MAX_LENGTH = 160;

function reject(reason: string): never {
  throw new T3AdapterRejectedError(reason);
}

// ---------------------------------------------------------------------------
// ゲート（全経路共通）
// ---------------------------------------------------------------------------

export interface T3AdapterPolicy {
  allowPaidApi: PolicyConfig['allowPaidApi'];
  quota: Pick<PolicyConfig['quota'], 'maxAgeSeconds'>;
  /** 権限モードの上限（未指定なら上限なし）。CLI 経路では事前検証できないため `start` は拒否される。 */
  maxRuntimeMode?: string;
}

/** ライブカタログの取得元。呼び出しごとに評価する（キャッシュするかは供給側が決める）。 */
export type CatalogSource = () => unknown | Promise<unknown>;

export type ProviderOptions = Record<string, string | boolean>;

export interface RouteRequest {
  /** 明示許可されたルート。未指定・不完全なら `route-required`。 */
  route: RouteKey;
  providerOptions?: ProviderOptions;
  /** 課金証拠。全経路で `billingRejectReason` を適用する。 */
  billing: BillingEvidence;
}

export interface AdmissionContext {
  policy: T3AdapterPolicy;
  now: () => Date;
  catalogSource: CatalogSource;
  effortOptionIds: readonly string[];
}

export interface AdmittedRoute {
  route: RouteKey;
  providerOptions: ProviderOptions;
}

/** CLI 引数・スレッド ID に使う識別子の許可文字（先頭 `-` 禁止でオプション注入を防ぐ）。 */
const SAFE_TOKEN = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,199}$/;
const SAFE_THREAD_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const ProviderOptionsSchema = z.record(z.string(), z.union([z.string(), z.boolean()]));

/**
 * ルート許可ゲート。`t3` を起動する前に必ず通す（`ExternalT3McpAdapter` も共用する）。
 * 順序: ルート必須 → 課金証拠 → ライブカタログ → 引数の安全性。違反は `T3AdapterRejectedError`。
 */
export async function admitRoute(request: Partial<RouteRequest> | undefined, ctx: AdmissionContext): Promise<AdmittedRoute> {
  const candidate = request?.route as Partial<RouteKey> | null | undefined;
  const parsedRoute = RouteKeySchema.safeParse({
    providerInstanceId: candidate?.providerInstanceId,
    modelId: candidate?.modelId,
    reasoningEffort: candidate?.reasoningEffort,
  });
  if (!parsedRoute.success) return reject('route-required');
  const route = parsedRoute.data;

  const parsedOptions = ProviderOptionsSchema.safeParse(request?.providerOptions ?? {});
  if (!parsedOptions.success) return reject('option-value-unsupported');
  const providerOptions = parsedOptions.data;

  const billingReason = billingRejectReason(request?.billing, ctx.policy, ctx.now());
  if (billingReason !== null) return reject(billingReason);

  let rawCatalog: unknown;
  try {
    rawCatalog = await ctx.catalogSource();
  } catch {
    return reject('catalog-unavailable');
  }
  const catalog = LiveCatalogSchema.safeParse(rawCatalog);
  if (!catalog.success) return reject('catalog-invalid');
  const verdict = validateRouteAgainstCatalog(catalog.data, route, providerOptions);
  if (!verdict.ok) return reject(verdict.reason);

  // 推論強度を表すオプションがルートの推論強度と食い違う指示は曖昧なので拒否する。
  for (const id of ctx.effortOptionIds) {
    const value = providerOptions[id];
    if (value !== undefined && ReasoningEffortSchema.safeParse(value).success && value !== route.reasoningEffort) {
      return reject('route-option-inconsistent');
    }
  }

  const tokens = [route.providerInstanceId, route.modelId, ...Object.keys(providerOptions), ...Object.values(providerOptions).map(String)];
  if (!tokens.every((t) => SAFE_TOKEN.test(t))) return reject('unsafe-argument');
  return { route, providerOptions };
}

/** 厳格アイドル判定。実行中・入力待ち・保留リクエストありは拒否する。 */
export function isThreadIdle(state: Pick<ThreadState, 'activeRunId' | 'pendingRequestCount' | 'status'>): boolean {
  return state.activeRunId === null && state.pendingRequestCount === 0 && state.status !== 'running';
}

// ---------------------------------------------------------------------------
// CLI 出力のスキーマ
// ---------------------------------------------------------------------------

const ThreadStateSchema = z.object({
  threadId: z.string().optional(),
  title: z.string().nullable().optional(),
  status: z.string(),
  activeRunId: z.string().nullable(),
  providerInstanceId: z.string().min(1),
  model: z.string().min(1),
  runtimeMode: z.string(),
  pendingRequestCount: z.number().int().min(0),
});
export type ThreadState = z.infer<typeof ThreadStateSchema>;

const ThreadConfigSchema = z.object({
  instanceId: z.string().min(1),
  model: z.string().min(1),
  options: z.array(z.object({ id: z.string().min(1), value: z.union([z.string(), z.boolean(), z.number()]) })),
});
export type ThreadConfig = z.infer<typeof ThreadConfigSchema>;

const RunOutputSchema = z.object({
  threadId: z.string().regex(SAFE_THREAD_ID),
  runId: z.string().nullable().optional(),
  reply: z.string().nullable().optional(),
  error: z.string().nullable().optional(),
  output: z.unknown().optional(),
});

const ThreadListItemSchema = z.object({
  threadId: z.string().regex(SAFE_THREAD_ID).optional(),
  id: z.string().regex(SAFE_THREAD_ID).optional(),
  title: z.string().nullable().optional(),
});
export interface ThreadListItem {
  threadId: string;
  title: string | null;
}

// ---------------------------------------------------------------------------
// 入出力の型
// ---------------------------------------------------------------------------

export interface ObservedThreadRoute {
  providerInstanceId: string;
  model: string;
  /** 設定参照で観測したオプション（値は文字列化）。 */
  options: Record<string, string>;
}

export interface RouteObservation {
  observed: ObservedThreadRoute | null;
  /** 推論強度を観測できた場合のみ非 null。 */
  observedRoute: RouteKey | null;
  /** 観測できなかった場合は `false`。 */
  routeMatched: boolean;
}

export type ThreadRunStatus = 'started' | 'completed' | 'failed' | 'needs-input';

export interface StartThreadInput extends RouteRequest {
  /** T3 プロジェクト（ID またはパス）。 */
  project: string;
  prompt: string;
  /** 照合用タイトルタグ等（`--title`）。 */
  title?: string;
  /** `--wait`（既定 true）。`false` なら起動だけ行い完了は待たない。 */
  wait?: boolean;
  /** 権限モードの要求。CLI では適用・事前検証できないため、指定すると拒否される。 */
  runtimeMode?: string;
}

export interface ThreadRunResult extends RouteObservation {
  threadId: string;
  runId: string | null;
  status: ThreadRunStatus;
  reply: string | null;
  error: string | null;
  output?: unknown;
  startedAt: string;
}

export interface ConfigureThreadInput extends RouteRequest {
  /** 権限モードの要求（スレッドの現在値が一致すること）。 */
  runtimeMode?: string;
}

export interface ConfigureThreadResult extends RouteObservation {
  threadId: string;
  config: ThreadConfig;
}

export interface SendThreadInput extends RouteRequest {
  message: string;
  runtimeMode?: string;
  /** `--wait`（既定 true）。 */
  wait?: boolean;
}

export interface ThreadInspection {
  state: ThreadState;
  observation: RouteObservation;
}

export interface T3ThreadAdapterOptions {
  runner: ProcessRunner;
  /** 既定は `PlatformBinaryResolver`。`MOCHIYA_T3_BIN` → PATH → OS 別探索で解決する。 */
  resolver?: BinaryResolver;
  catalogSource: CatalogSource;
  policy: T3AdapterPolicy;
  now?: () => Date;
  timeoutMs?: number;
  maxOutputBytes?: number;
  /** 推論強度を表すオプション ID（プロバイダーごとに異なる）。 */
  effortOptionIds?: readonly string[];
}

export const DEFAULT_EFFORT_OPTION_IDS: readonly string[] = ['effort', 'reasoningEffort', 'thought_level'];
const DEFAULT_CLI_TIMEOUT_MS = 30 * 60_000;
const DEFAULT_CLI_MAX_OUTPUT_BYTES = 4 * 1024 * 1024;

// ---------------------------------------------------------------------------
// スレッド単位の直列化ロック
// ---------------------------------------------------------------------------

/** キー単位の非同期ミューテックス（FIFO）。 */
export class KeyedMutex {
  private readonly tails = new Map<string, Promise<void>>();

  async run<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(key) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => gate);
    this.tails.set(key, tail);
    await previous;
    try {
      return await fn();
    } finally {
      release();
      if (this.tails.get(key) === tail) this.tails.delete(key);
    }
  }
}

// ---------------------------------------------------------------------------
// T3ThreadAdapter
// ---------------------------------------------------------------------------

function optionArgs(providerOptions: ProviderOptions): string[] {
  return Object.entries(providerOptions).flatMap(([id, value]) => ['--option', `${id}=${String(value)}`]);
}

function modelArgs(route: RouteKey, providerOptions: ProviderOptions): string[] {
  return ['--provider', route.providerInstanceId, '--model', route.modelId, ...optionArgs(providerOptions)];
}

/** 先頭が `-` の位置引数はフラグとして解釈されうるため、改行を前置して無害化する。 */
function positional(text: string): string {
  return text.startsWith('-') ? `\n${text}` : text;
}

function assertSafeThreadId(threadId: unknown): string {
  if (typeof threadId !== 'string' || !SAFE_THREAD_ID.test(threadId)) return reject('unsafe-argument');
  return threadId;
}

function assertSafeText(value: unknown, reason: string): string {
  if (typeof value !== 'string' || value.trim() === '' || value.includes('\0')) return reject(reason);
  return value;
}

function assertSafeProject(value: unknown): string {
  if (typeof value !== 'string' || value.trim() === '' || value.startsWith('-') || value.length > 1024 || /[\0\r\n]/.test(value)) {
    return reject('project-required');
  }
  return value;
}

function stringifyOptions(options: ThreadConfig['options']): Record<string, string> {
  const out: Record<string, string> = {};
  for (const opt of options) out[opt.id] = String(opt.value);
  return out;
}

export class T3ThreadAdapter {
  private readonly runner: ProcessRunner;
  private readonly resolver: BinaryResolver;
  private readonly catalogSource: CatalogSource;
  private readonly policy: T3AdapterPolicy;
  private readonly now: () => Date;
  private readonly timeoutMs: number;
  private readonly maxOutputBytes: number;
  private readonly effortOptionIds: readonly string[];
  private readonly locks = new KeyedMutex();

  constructor(options: T3ThreadAdapterOptions) {
    this.runner = options.runner;
    this.resolver = options.resolver ?? new PlatformBinaryResolver();
    this.catalogSource = options.catalogSource;
    this.policy = options.policy;
    this.now = options.now ?? (() => new Date());
    this.timeoutMs = options.timeoutMs ?? DEFAULT_CLI_TIMEOUT_MS;
    this.maxOutputBytes = options.maxOutputBytes ?? DEFAULT_CLI_MAX_OUTPUT_BYTES;
    this.effortOptionIds = options.effortOptionIds ?? DEFAULT_EFFORT_OPTION_IDS;
  }

  // ---- 公開 API（ゲート対象） ------------------------------------------------

  /**
   * スレッドを新規起動する。ルート・課金・カタログを検証し、CLI で適用できない権限モードの要求・上限があれば拒否する。
   * 起動後に実ルートを観測して `observedRoute` / `routeMatched` を返す。
   */
  async start(input: StartThreadInput): Promise<ThreadRunResult> {
    const { route, providerOptions } = await this.admit(input);
    if (input.runtimeMode !== undefined || this.policy.maxRuntimeMode !== undefined) reject('runtime-mode-requires-mcp');
    const project = assertSafeProject(input.project);
    const prompt = assertSafeText(input.prompt, 'message-required');
    const title = input.title === undefined ? undefined : assertSafeText(input.title, 'unsafe-argument');
    if (title !== undefined && (title.startsWith('-') || /[\r\n]/.test(title))) reject('unsafe-argument');
    const wait = input.wait ?? true;

    const startedAt = this.now().toISOString();
    const args = ['thread', 'start', ...modelArgs(route, providerOptions)];
    if (title !== undefined) args.push('--title', title);
    if (wait) args.push('--wait');
    args.push('--json', project, positional(prompt));

    const result = await this.exec(args);
    const parsed = this.parseRun(result, wait);
    const observation = await this.locks.run(parsed.threadId, () => this.observe(parsed.threadId, route, providerOptions));
    return { ...parsed, ...observation, startedAt };
  }

  /**
   * 既存スレッドのモデル・オプションを切り替える。アイドル確認・権限モード照合の後に `configure` を実行し、
   * 結果と再取得の双方が要求と一致することを確認する（不一致は `configure-reflection-mismatch`）。
   */
  async configure(threadId: string, input: ConfigureThreadInput): Promise<ConfigureThreadResult> {
    const id = assertSafeThreadId(threadId);
    const { route, providerOptions } = await this.admit(input);
    return this.locks.run(id, async () => {
      await this.assertIdleAndPermitted(id, input.runtimeMode);

      const result = await this.exec(['thread', 'configure', ...modelArgs(route, providerOptions), '--json', id]);
      const config = this.parseData(result, ThreadConfigSchema);
      if (!this.configMatches(config, route, providerOptions)) reject('configure-reflection-mismatch');

      const state = (await this.showState(id));
      const reconfirmed = await this.getConfig(id);
      if (!this.stateMatches(state, route) || !this.configMatches(reconfirmed, route, providerOptions)) {
        reject('configure-reflection-mismatch');
      }
      return { threadId: id, config: reconfirmed, ...this.toObservation(state, reconfirmed, route, providerOptions) };
    });
  }

  /** `configure` の別名（モデル切替）。 */
  switchModel(threadId: string, input: ConfigureThreadInput): Promise<ConfigureThreadResult> {
    return this.configure(threadId, input);
  }

  /**
   * 既存スレッドへ送信する。スレッドの現在のルート（プロバイダー・モデル・オプション）が許可されたルートと
   * 一致しなければ `thread-route-mismatch`（先に `configure` する）。完了後に実ルートを観測する。
   */
  async send(threadId: string, input: SendThreadInput): Promise<ThreadRunResult> {
    const id = assertSafeThreadId(threadId);
    const { route, providerOptions } = await this.admit(input);
    const message = assertSafeText(input.message, 'message-required');
    const wait = input.wait ?? true;
    return this.locks.run(id, async () => {
      const state = await this.assertIdleAndPermitted(id, input.runtimeMode);
      const config = await this.getConfig(id);
      if (!this.stateMatches(state, route) || !this.configMatches(config, route, providerOptions)) reject('thread-route-mismatch');

      const startedAt = this.now().toISOString();
      const args = ['thread', 'send'];
      if (wait) args.push('--wait');
      args.push('--json', id, positional(message));
      const result = await this.exec(args);
      const parsed = this.parseRun(result, wait);
      if (parsed.threadId !== id) throw new T3CliError('invalid-output', result.exitCode);
      const observation = await this.observe(id, route, providerOptions);
      return { ...parsed, ...observation, startedAt };
    });
  }

  // ---- 読み取り専用 API（ゲート対象外：モデルを消費しない） -------------------

  async show(threadId: string): Promise<ThreadState> {
    return this.showState(assertSafeThreadId(threadId));
  }

  async getConfig(threadId: string): Promise<ThreadConfig> {
    const id = assertSafeThreadId(threadId);
    return this.parseData(await this.exec(['thread', 'configure', '--json', id]), ThreadConfigSchema);
  }

  async list(project: string): Promise<ThreadListItem[]> {
    const result = await this.exec(['thread', 'list', '--project', assertSafeProject(project), '--json']);
    const data = this.parseData(result, z.array(z.unknown()));
    const items: ThreadListItem[] = [];
    for (const raw of data) {
      const item = ThreadListItemSchema.safeParse(raw);
      const threadId = item.success ? (item.data.threadId ?? item.data.id) : undefined;
      if (item.success && threadId !== undefined) items.push({ threadId, title: item.data.title ?? null });
    }
    return items;
  }

  /** スレッドの状態と実ルートの観測（読み取り専用。進行中の `configure` / `send` と直列化する）。 */
  inspect(threadId: string): Promise<ThreadInspection> {
    const id = assertSafeThreadId(threadId);
    return this.locks.run(id, async () => {
      const state = await this.showState(id);
      let config: ThreadConfig | null = null;
      try {
        config = await this.getConfig(id);
      } catch {
        config = null;
      }
      return { state, observation: this.toObservation(state, config, null, {}) };
    });
  }

  // ---- 内部 -----------------------------------------------------------------

  private admit(request: Partial<RouteRequest> | undefined): Promise<AdmittedRoute> {
    return admitRoute(request, {
      policy: this.policy,
      now: this.now,
      catalogSource: this.catalogSource,
      effortOptionIds: this.effortOptionIds,
    });
  }

  /** アイドル確認 → 権限モード照合。通過したスレッド状態を返す。 */
  private async assertIdleAndPermitted(threadId: string, requestedRuntimeMode: string | undefined): Promise<ThreadState> {
    const state = await this.showState(threadId);
    if (!isThreadIdle(state)) reject('thread-not-idle');
    const violation = runtimeModeViolation({
      actual: state.runtimeMode,
      requested: requestedRuntimeMode,
      max: this.policy.maxRuntimeMode,
    });
    if (violation !== null) reject(violation);
    return state;
  }

  private async showState(threadId: string): Promise<ThreadState> {
    const result = await this.exec(['thread', 'show', '--json', threadId]);
    return this.parseData(result, z.object({ thread: ThreadStateSchema })).thread;
  }

  private stateMatches(state: Pick<ThreadState, 'providerInstanceId' | 'model'>, route: RouteKey): boolean {
    return state.providerInstanceId === route.providerInstanceId && state.model === route.modelId;
  }

  private configMatches(config: ThreadConfig, route: RouteKey, providerOptions: ProviderOptions): boolean {
    if (config.instanceId !== route.providerInstanceId || config.model !== route.modelId) return false;
    const observed = stringifyOptions(config.options);
    if (!Object.entries(providerOptions).every(([id, value]) => observed[id] === String(value))) return false;
    // 推論強度オプションが観測された場合、未承認のプロバイダー固有値（ultrathink 等）を含め要求と一致必須
    for (const id of this.effortOptionIds) {
      if (observed[id] !== undefined && observed[id] !== route.reasoningEffort) return false;
    }
    return true;
  }

  private deriveEffort(options: Record<string, string>): ReasoningEffort | undefined {
    for (const id of this.effortOptionIds) {
      const parsed = ReasoningEffortSchema.safeParse(options[id]);
      if (parsed.success) return parsed.data;
    }
    return undefined;
  }

  /** 実行後の実モデル照合。観測自体が失敗しても実行結果は失わず、`routeMatched: false` で返す。 */
  private async observe(threadId: string, route: RouteKey, providerOptions: ProviderOptions): Promise<RouteObservation> {
    try {
      const state = await this.showState(threadId);
      const config = await this.getConfig(threadId);
      return this.toObservation(state, config, route, providerOptions);
    } catch {
      return { observed: null, observedRoute: null, routeMatched: false };
    }
  }

  /** `expected` が null のときは照合せず観測値だけを返す（`routeMatched` は false）。 */
  private toObservation(
    state: ThreadState,
    config: ThreadConfig | null,
    expected: RouteKey | null,
    providerOptions: ProviderOptions,
  ): RouteObservation {
    if (config === null) return { observed: null, observedRoute: null, routeMatched: false };
    const options = stringifyOptions(config.options);
    const observed: ObservedThreadRoute = { providerInstanceId: state.providerInstanceId, model: state.model, options };
    const effort = this.deriveEffort(options);
    const observedRoute: RouteKey | null =
      effort === undefined ? null : { providerInstanceId: state.providerInstanceId, modelId: state.model, reasoningEffort: effort };
    const routeMatched =
      expected !== null &&
      state.providerInstanceId === config.instanceId &&
      state.model === config.model &&
      this.stateMatches(state, expected) &&
      this.configMatches(config, expected, providerOptions);
    return { observed, observedRoute, routeMatched };
  }

  private resolveBinary(): string {
    const bin = this.resolver.resolve('t3');
    if (bin === null) throw new T3CliError('binary-not-found', null);
    return bin;
  }

  private async exec(args: readonly string[]): Promise<ProcessRunResult> {
    const bin = this.resolveBinary();
    let result: ProcessRunResult;
    try {
      result = await this.runner.run(bin, args, { timeoutMs: this.timeoutMs, maxOutputBytes: this.maxOutputBytes });
    } catch (error) {
      throw new T3CliError('spawn-rejected', null, error instanceof Error ? error.name : 'NonError');
    }
    if (result.timedOut) throw new T3CliError('timeout', result.exitCode, result.stderr);
    if (result.truncated) throw new T3CliError('output-truncated', result.exitCode, result.stderr);
    return result;
  }

  private parseJson(result: ProcessRunResult): unknown {
    try {
      return JSON.parse(result.stdout) as unknown;
    } catch {
      throw new T3CliError('invalid-output', result.exitCode, result.stderr);
    }
  }

  /** 終了コード 0 のデータ系コマンド（show / configure / list）の出力を検証する。 */
  private parseData<S extends z.ZodTypeAny>(result: ProcessRunResult, schema: S): z.infer<S> {
    if (result.exitCode !== 0) throw new T3CliError('exit-nonzero', result.exitCode, result.stderr);
    const parsed = schema.safeParse(this.parseJson(result));
    if (!parsed.success) throw new T3CliError('invalid-output', result.exitCode, result.stderr);
    return parsed.data;
  }

  /** `start` / `send` の出力。`--wait` では 0=completed / 1=failed / 2=needs-input（exit 1 でも stdout に JSON が出る）。 */
  private parseRun(result: ProcessRunResult, waited: boolean): Omit<ThreadRunResult, keyof RouteObservation | 'startedAt'> {
    const allowed = waited ? [0, 1, 2] : [0];
    if (result.exitCode === null || !allowed.includes(result.exitCode)) {
      throw new T3CliError('exit-nonzero', result.exitCode, result.stderr);
    }
    const parsed = RunOutputSchema.safeParse(this.parseJson(result));
    if (!parsed.success) throw new T3CliError('invalid-output', result.exitCode, result.stderr);
    const status: ThreadRunStatus = !waited ? 'started' : result.exitCode === 2 ? 'needs-input' : result.exitCode === 1 ? 'failed' : 'completed';
    const { threadId, runId, reply, error, output } = parsed.data;
    return {
      threadId,
      runId: runId ?? null,
      status,
      reply: reply ?? null,
      error: error === undefined || error === null ? null : redactText(error),
      ...(output === undefined ? {} : { output }),
    };
  }
}

// ---------------------------------------------------------------------------
// T3AgentRunner（AgentRunner ポート実装）
// ---------------------------------------------------------------------------

/** タイトルタグ。ハッシュ済みの `idk_<32 hex>` のみを埋め込む（生の冪等キーは受け付けない）。 */
export function mochiyaTitleTag(idempotencyKeyHash: string): string {
  if (!isIdempotencyKeyHash(idempotencyKeyHash)) return reject('idempotency-key-hash-invalid');
  return `[mochiya:${idempotencyKeyHash}]`;
}

/** `cancel` で用いる中断ポート。CLI に `thread interrupt` は無いため、承認済みの外部 T3 MCP が実装する。 */
export interface T3InterruptPort {
  isApproved(): boolean;
  interruptThread(threadId: string): Promise<void>;
}

export interface T3AgentRunnerOptions {
  adapter: T3ThreadAdapter;
  /** 照合・既定起動先の T3 プロジェクト（ID またはパス）。 */
  project: string;
  /** ルートごとの課金証拠（`AgentLaunchRequest` は課金証拠を持たないため注入する）。 */
  billingProvider: (route: RouteKey) => BillingEvidence | Promise<BillingEvidence>;
  /** `workspaceRef` から T3 プロジェクトを決める（未指定なら `project` を使う）。 */
  resolveProject?: (workspaceRef: string | null) => string;
  promptBuilder?: (packet: TaskPacket) => string;
  interrupt?: T3InterruptPort;
  now?: () => Date;
}

/** 既定のプロンプト。タスクパケット（JSON）をそのまま渡す。 */
export function buildPacketPrompt(packet: TaskPacket): string {
  return `Mochiya task packet (JSON):\n${JSON.stringify(packet, null, 2)}`;
}

function toRunState(state: ThreadState): AgentRunState {
  if (state.activeRunId !== null || state.pendingRequestCount > 0 || state.status === 'running') return 'running';
  switch (state.status.toLowerCase()) {
    case 'completed':
    case 'idle':
    case 'done':
      return 'completed';
    case 'failed':
    case 'error':
      return 'failed';
    case 'cancelled':
    case 'canceled':
    case 'interrupted':
      return 'cancelled';
    default:
      return 'unknown';
  }
}

export class T3AgentRunner implements AgentRunner {
  private readonly adapter: T3ThreadAdapter;
  private readonly project: string;
  private readonly billingProvider: T3AgentRunnerOptions['billingProvider'];
  private readonly resolveProject: (workspaceRef: string | null) => string;
  private readonly promptBuilder: (packet: TaskPacket) => string;
  private readonly interrupt: T3InterruptPort | undefined;
  private readonly now: () => Date;

  constructor(options: T3AgentRunnerOptions) {
    this.adapter = options.adapter;
    this.project = options.project;
    this.billingProvider = options.billingProvider;
    this.resolveProject = options.resolveProject ?? (() => options.project);
    this.promptBuilder = options.promptBuilder ?? buildPacketPrompt;
    this.interrupt = options.interrupt;
    this.now = options.now ?? (() => new Date());
  }

  async launch(request: AgentLaunchRequest): Promise<AgentLaunchResult> {
    const title = mochiyaTitleTag(request.idempotencyKeyHash);
    const billing = await this.billingProvider(request.route);
    const started = await this.adapter.start({
      project: this.resolveProject(request.workspaceRef),
      prompt: this.promptBuilder(request.packet),
      route: request.route,
      providerOptions: request.providerOptions,
      billing,
      title,
      wait: false,
    });
    return { externalRunId: started.threadId, observedRoute: started.observedRoute, startedAt: started.startedAt };
  }

  async lookup(idempotencyKeyHash: string): Promise<AgentLookupResult> {
    const tag = mochiyaTitleTag(idempotencyKeyHash);
    const matches = (await this.adapter.list(this.project)).filter((item) => item.title !== null && item.title.includes(tag));
    const [match, ...rest] = matches;
    if (match === undefined) return { found: false, externalRunId: null, state: 'unknown', observedRoute: null };
    // 同じタグのスレッドが複数ある = 二重起動の疑い。自動で 1 つを選ばず、呼び出し側に確定を委ねる。
    if (rest.length > 0) return reject('lookup-ambiguous');
    try {
      const { state, observation } = await this.adapter.inspect(match.threadId);
      return { found: true, externalRunId: match.threadId, state: toRunState(state), observedRoute: observation.observedRoute };
    } catch {
      return { found: true, externalRunId: match.threadId, state: 'unknown', observedRoute: null };
    }
  }

  async cancel(externalRunId: string): Promise<void> {
    const threadId = assertSafeThreadId(externalRunId);
    if (this.interrupt === undefined || !this.interrupt.isApproved()) {
      return reject('cancel-unsupported-by-cli');
    }
    await this.interrupt.interruptThread(threadId);
  }
}
