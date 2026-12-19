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
import {
  RUNTIME_MODES,
  isPreLaunchRejection,
  runtimeModeRank,
  runtimeModeViolation,
} from '../../core/contracts/ports.ts';
import type {
  AgentLaunchRequest,
  AgentLaunchResult,
  AgentLookupResult,
  AgentRunState,
  AgentRunner,
  BinaryResolver,
  ProcessRunResult,
  ProcessRunner,
  RouteCheckOutcome,
  RuntimeMode,
} from '../../core/contracts/ports.ts';
import { ReasoningEffortSchema, RouteKeySchema, safeRecord } from '../../core/contracts/schemas.ts';
import type { BillingEvidence, PolicyConfig, ReasoningEffort, RouteKey, TaskPacket } from '../../core/contracts/schemas.ts';
import { billingRejectReason } from '../../core/quota/reservation.ts';
import { isIdempotencyKeyHash, redactText } from '../../core/redaction/redact.ts';
import { PlatformBinaryResolver } from '../platform/binary-resolver.ts';
import { isWindowsShim } from '../platform/process-runner.ts';
import { LiveCatalogSchema, validateRouteAgainstCatalog } from './catalog.ts';
import type { LiveCatalog } from './catalog.ts';

// ---------------------------------------------------------------------------
// 権限モード（runtimeMode）— ポート定義の正本を再公開
// ---------------------------------------------------------------------------

export { RUNTIME_MODES, isPreLaunchRejection, runtimeModeRank, runtimeModeViolation };
export type { RuntimeMode };

// ---------------------------------------------------------------------------
// エラー
// ---------------------------------------------------------------------------

/**
 * ゲート違反による拒否。`reason` は固定コード（入力値を含まない）。
 * `preLaunchRejected` の既定は `false`（fail-closed / R2-3）。外部起動より前の確定拒否でのみ明示的に `true` を渡す。
 */
export class T3AdapterRejectedError extends Error {
  readonly reason: string;
  readonly preLaunchRejected: boolean;
  constructor(reason: string, preLaunchRejected = false) {
    super(`t3 adapter rejected: ${reason}`);
    this.name = 'T3AdapterRejectedError';
    this.reason = reason;
    this.preLaunchRejected = preLaunchRejected;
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
  readonly preLaunchRejected: boolean;
  constructor(kind: T3CliErrorKind, exitCode: number | null, rawDetail = '', preLaunchRejected = false) {
    super(`t3 command failed: ${kind}${exitCode === null ? '' : ` (exit ${exitCode})`}`);
    this.name = 'T3CliError';
    this.kind = kind;
    this.exitCode = exitCode;
    this.detail = redactText(rawDetail).replace(/\s+/g, ' ').trim().slice(0, DETAIL_MAX_LENGTH);
    this.preLaunchRejected = preLaunchRejected;
  }
}

const DETAIL_MAX_LENGTH = 160;

function reject(reason: string, preLaunchRejected = true): never {
  throw new T3AdapterRejectedError(reason, preLaunchRejected);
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
/**
 * T3 のスレッド ID（`t3 thread start` が返す `threadId`。Mochiya の `externalRunId`）の許可形式。
 *
 * **検査は文字種・長さだけ**（先頭は英数字・以降は英数字と `._:-`・128 文字以内）で、CLI 引数への注入を防ぐ目的に限る。
 * 実際の T3 のスレッド ID の形式は未検証のため、これ以上は絞っていない（AO-016 R4-4）。この検査は値が秘密でないことを保証しない。
 *
 * **信頼境界の例外**: スレッド ID は、再起動後の照合・取消（`show` / `configure` / `cancel` の引数）で同じスレッドを指す
 * 照合キーなので、意図の外部実行 ID として DB・応答に**平文のまま**保持する（ハッシュ化すると照合できない）。秘密値ではなく、
 * **T3 が発行した識別子だけ**を前提とする（ユーザー入力や他ツールの出力から作った値を渡さない）。同じ流れで T3 が観測する
 * 他の値（実 provider / model / 権限モード等）は保持せず、サービス境界で許可リスト・不可逆ハッシュに置き換わる。
 */
const SAFE_THREAD_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const ProviderOptionsSchema = safeRecord(z.string(), z.union([z.string(), z.boolean()]));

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

  const tokens = [route.providerInstanceId, route.modelId, ...Object.keys(providerOptions), ...Object.values(providerOptions).map(String)];
  if (!tokens.every((t) => SAFE_TOKEN.test(t))) return reject('unsafe-argument');

  // R1-2: 推論強度オプションは必須かつルートの推論強度と完全一致しなければならない。
  // カタログに存在するプロバイダー固有値（例: ultrathink）も含め、標準推論強度と食い違う値・欠落を全経路で拒否する。
  let hasMatchingEffort = false;
  for (const id of ctx.effortOptionIds) {
    if (!Object.hasOwn(providerOptions, id)) continue;
    const value = providerOptions[id];
    if (value !== route.reasoningEffort) return reject('route-option-inconsistent');
    hasMatchingEffort = true;
  }
  if (!hasMatchingEffort) return reject('effort-option-required');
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
  /** 推論強度を標準レベルで観測できた場合のみ非 null。 */
  observedRoute: RouteKey | null;
  /** 観測できた権限モード（観測失敗時は null）。 */
  observedRuntimeMode: string | null;
  /** 判別可能な照合結果。モデルやオプションの不一致を `unobserved` に丸めない（R1-3）。 */
  routeCheck: RouteCheckOutcome;
  /** 観測できなかった場合および不一致時は `false`。 */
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
  /**
   * 凍結済みのライブカタログ（AO-016 R3-1）。指定すると `catalogSource` を呼ばず（＝カタログ取得に伴うプローブ等の
   * 副作用を起こさず）この値だけで照合する。起動直前の最終検証を通したスナップショットを渡すために使う。
   */
  frozenCatalog?: unknown;
  /**
   * 外部プロセス（`t3 thread start`）を起動する**直前**に、await を挟まず同期で呼ぶ最終確認（AO-016 R3-1）。
   * 事前拒否（`T3AdapterRejectedError`、`preLaunchRejected: true`）を投げれば `t3` は起動しない。
   * バイナリ解決の後・`ProcessRunner.run` 呼出しの直前に実行するので、それまでの待機・時計の進みを取り込める。
   */
  beforeSpawn?: () => void;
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

/**
 * スレッド ID の文字種・長さの検査（`SAFE_THREAD_ID`）。秘密でないことの検査ではない: スレッド ID は T3 が発行した
 * 照合キーとして平文で保持する前提の値だけを通す（信頼境界の例外。理由は `SAFE_THREAD_ID` の説明を参照）。
 */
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
    const { route, providerOptions } = await this.admit(input, input.frozenCatalog === undefined ? undefined : () => input.frozenCatalog);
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

    const result = await this.exec(args, input.beforeSpawn);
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
      if (!this.configMatches(config, route, providerOptions)) reject('configure-reflection-mismatch', false);

      const state = (await this.showState(id));
      const reconfirmed = await this.getConfig(id);
      if (!this.stateMatches(state, route) || !this.configMatches(reconfirmed, route, providerOptions)) {
        reject('configure-reflection-mismatch', false);
      }
      const postViolation = runtimeModeViolation({ actual: state.runtimeMode, requested: input.runtimeMode, max: this.policy.maxRuntimeMode });
      if (postViolation !== null) reject(postViolation, false);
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
      // R1-4: 設定取得中に UI 等の外部操作で非 idle・権限昇格・モデル変更が起きた場合を送信直前に再検証する。
      // （CLI 自体に条件付き送信がないため、送信直前の再照合と送信後の事後観測を組み合わせて競合窓を最小化する。）
      const preSendState = await this.assertIdleAndPermitted(id, input.runtimeMode);
      if (!this.stateMatches(preSendState, route)) reject('thread-route-mismatch');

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

  /** 解決される `t3` バイナリパスを事前確認する（読み取り専用・未解決なら null）。 */
  peekResolvedBinary(): string | null {
    return this.resolver.resolve('t3');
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

  private admit(request: Partial<RouteRequest> | undefined, catalogSource: CatalogSource = this.catalogSource): Promise<AdmittedRoute> {
    return admitRoute(request, {
      policy: this.policy,
      now: this.now,
      catalogSource,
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

  /** 実行後の実モデル照合。観測自体が失敗しても実行結果は失わず、`show` で判明した不一致は保持する（R1-3）。 */
  private async observe(threadId: string, route: RouteKey, providerOptions: ProviderOptions): Promise<RouteObservation> {
    let state: ThreadState;
    try {
      state = await this.showState(threadId);
    } catch {
      return { observed: null, observedRoute: null, observedRuntimeMode: null, routeCheck: 'unobserved', routeMatched: false };
    }
    let config: ThreadConfig | null = null;
    try {
      config = await this.getConfig(threadId);
    } catch {
      config = null;
    }
    return this.toObservation(state, config, route, providerOptions);
  }

  /**
   * 観測結果から判別可能な `routeCheck`（`matched` / `mismatched` / `unobserved`）を組み立てる。
   * 推論強度が非標準値（`ultrathink` 等）で `observedRoute` が null になっても、モデル・オプション不一致は
   * `mismatched` として保持し、決して `unobserved` に丸めない（R1-3）。
   */
  private toObservation(
    state: ThreadState,
    config: ThreadConfig | null,
    expected: RouteKey | null,
    providerOptions: ProviderOptions,
  ): RouteObservation {
    const observedRuntimeMode = state.runtimeMode;
    if (config === null) {
      const stateMismatch = expected !== null && !this.stateMatches(state, expected);
      return {
        observed: { providerInstanceId: state.providerInstanceId, model: state.model, options: {} },
        observedRoute: null,
        observedRuntimeMode,
        routeCheck: stateMismatch ? 'mismatched' : 'unobserved',
        routeMatched: false,
      };
    }
    const options = stringifyOptions(config.options);
    const observed: ObservedThreadRoute = { providerInstanceId: state.providerInstanceId, model: state.model, options };
    const stateConfigDisagree = state.providerInstanceId !== config.instanceId || state.model !== config.model;
    const hasNonStandardEffort = this.effortOptionIds.some(
      (id) => options[id] !== undefined && !ReasoningEffortSchema.safeParse(options[id]).success,
    );
    const effort = this.deriveEffort(options);
    const observedRoute: RouteKey | null =
      stateConfigDisagree || hasNonStandardEffort || effort === undefined
        ? null
        : { providerInstanceId: state.providerInstanceId, modelId: state.model, reasoningEffort: effort };

    if (expected === null) {
      return {
        observed,
        observedRoute,
        observedRuntimeMode,
        routeCheck: stateConfigDisagree || hasNonStandardEffort ? 'mismatched' : 'unobserved',
        routeMatched: false,
      };
    }
    const matched =
      !stateConfigDisagree &&
      !hasNonStandardEffort &&
      this.stateMatches(state, expected) &&
      this.configMatches(config, expected, providerOptions);
    return {
      observed,
      observedRoute,
      observedRuntimeMode,
      routeCheck: matched ? 'matched' : 'mismatched',
      routeMatched: matched,
    };
  }

  private resolveBinary(): string {
    const bin = this.resolver.resolve('t3');
    if (bin === null) throw new T3CliError('binary-not-found', null, '', true);
    return bin;
  }

  /**
   * `t3` を実行する。`beforeSpawn` は、バイナリ解決の後・`runner.run` の呼出しの直前に同期で実行する（間に await はない）。
   * 起動を止めたいときは `beforeSpawn` が事前拒否を投げる（`runner.run` は呼ばれない）。
   */
  private async exec(args: readonly string[], beforeSpawn?: () => void): Promise<ProcessRunResult> {
    const bin = this.resolveBinary();
    beforeSpawn?.();
    let result: ProcessRunResult;
    try {
      result = await this.runner.run(bin, args, { timeoutMs: this.timeoutMs, maxOutputBytes: this.maxOutputBytes });
    } catch (error) {
      throw new T3CliError('spawn-rejected', null, error instanceof Error ? error.name : 'NonError', isPreLaunchRejection(error));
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
  /** ルートごとの課金証拠（`AgentLaunchRequest` は課金証拠を持たないため注入する）。`freezeLaunch` 未指定のときに使う。 */
  billingProvider?: (route: RouteKey) => BillingEvidence | Promise<BillingEvidence>;
  /**
   * 凍結した起動コンテキストを作る（AO-016 R3-1）。指定すると `billingProvider` の代わりに使い、ここが**最後の**検証・
   * 観測の場になる。ここを通った後の `admitRoute` / カタログ照合 / バイナリ解決 / 起動は、返した凍結値だけを読み、
   * プローブや再取得をしない。`assertUnchanged` は外部プロセス起動の直前（await なし）に同期で呼ばれる。
   */
  freezeLaunch?: (request: AgentLaunchRequest) => FrozenLaunch | Promise<FrozenLaunch>;
  /** `workspaceRef` から T3 プロジェクトを決める（未指定なら `project` を使う）。 */
  resolveProject?: (workspaceRef: string | null) => string;
  promptBuilder?: (packet: TaskPacket) => string;
  interrupt?: T3InterruptPort;
  now?: () => Date;
}

/** 起動直前の最終検証を通した時点の凍結済みコンテキスト（AO-016 R3-1）。 */
export interface FrozenLaunch {
  billing: BillingEvidence;
  /** 凍結済みのライブカタログ。起動の照合はこれだけを読む。 */
  catalog: unknown;
  /** 起動の直前に同期で呼ぶ最終確認。凍結後に観測・スナップショットが変わった／鮮度が切れた／サービスの起動許可が撤回されたなら事前拒否を投げる。 */
  assertUnchanged: () => void;
}

/** 既定のプロンプト。タスクパケット（JSON）をそのまま渡す。 */
export function buildPacketPrompt(packet: TaskPacket): string {
  return `Mochiya task packet (JSON):\n${JSON.stringify(packet, null, 2)}`;
}

/**
 * Windows `.cmd` / `.bat` シム向けの安全な 1 行プロンプト（R1-11）。
 * `cmd.exe` メタ文字（`& | < > ^ % ! " \r \n \0`）を一切含まない base64url JSON として符号化する。
 */
export function buildWindowsShimSafePacketPrompt(packet: TaskPacket): string {
  const encoded = Buffer.from(JSON.stringify(packet), 'utf8').toString('base64url');
  return `Mochiya task packet (base64url-json): ${encoded}`;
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
  private readonly freezeLaunch: T3AgentRunnerOptions['freezeLaunch'];
  private readonly resolveProject: (workspaceRef: string | null) => string;
  private readonly promptBuilder: ((packet: TaskPacket) => string) | undefined;
  private readonly interrupt: T3InterruptPort | undefined;
  private readonly now: () => Date;

  constructor(options: T3AgentRunnerOptions) {
    this.adapter = options.adapter;
    this.project = options.project;
    this.billingProvider = options.billingProvider;
    this.freezeLaunch = options.freezeLaunch;
    if (options.billingProvider === undefined && options.freezeLaunch === undefined) throw new Error('T3AgentRunner requires billingProvider or freezeLaunch');
    this.resolveProject = options.resolveProject ?? (() => options.project);
    this.promptBuilder = options.promptBuilder;
    this.interrupt = options.interrupt;
    this.now = options.now ?? (() => new Date());
  }

  async launch(request: AgentLaunchRequest): Promise<AgentLaunchResult> {
    const title = mochiyaTitleTag(request.idempotencyKeyHash);
    const frozen: Partial<FrozenLaunch> & { billing: BillingEvidence } =
      this.freezeLaunch !== undefined ? await this.freezeLaunch(request) : { billing: await (this.billingProvider as NonNullable<typeof this.billingProvider>)(request.route) };
    const resolvedBin = this.adapter.peekResolvedBinary();
    const prompt =
      this.promptBuilder !== undefined
        ? this.promptBuilder(request.packet)
        : resolvedBin !== null && isWindowsShim(resolvedBin)
          ? buildWindowsShimSafePacketPrompt(request.packet)
          : buildPacketPrompt(request.packet);
    const started = await this.adapter.start({
      project: this.resolveProject(request.workspaceRef),
      prompt,
      route: request.route,
      providerOptions: request.providerOptions,
      billing: frozen.billing,
      title,
      wait: false,
      ...(frozen.catalog === undefined ? {} : { frozenCatalog: frozen.catalog }),
      ...(frozen.assertUnchanged === undefined ? {} : { beforeSpawn: frozen.assertUnchanged }),
      ...(request.runtimeMode === undefined ? {} : { runtimeMode: request.runtimeMode }),
    });
    return {
      // T3 が発行したスレッド ID。照合キーとして平文で保持される信頼境界の例外（`SAFE_THREAD_ID` の説明を参照）
      externalRunId: started.threadId,
      observedRoute: started.observedRoute,
      observedModel: started.observed === null ? null : { providerInstanceId: started.observed.providerInstanceId, modelId: started.observed.model },
      routeCheck: started.routeCheck,
      observedRuntimeMode: started.observedRuntimeMode,
      startedAt: started.startedAt,
    };
  }

  async lookup(idempotencyKeyHash: string): Promise<AgentLookupResult> {
    const tag = mochiyaTitleTag(idempotencyKeyHash);
    const matches = (await this.adapter.list(this.project)).filter((item) => item.title !== null && item.title.includes(tag));
    const [match, ...rest] = matches;
    if (match === undefined) return { found: false, externalRunId: null, state: 'unknown', observedRoute: null };
    // 同じタグのスレッドが複数ある = 二重起動の疑い。自動で 1 つを選ばず、呼び出し側に確定を委ねる。
    if (rest.length > 0) return reject('lookup-ambiguous', false);
    try {
      const { state, observation } = await this.adapter.inspect(match.threadId);
      return {
        found: true,
        externalRunId: match.threadId,
        state: toRunState(state),
        observedRoute: observation.observedRoute,
        observedModel: observation.observed === null ? null : { providerInstanceId: observation.observed.providerInstanceId, modelId: observation.observed.model },
        ...(observation.routeCheck === 'mismatched' ? { routeCheck: 'mismatched' as const } : {}),
        observedRuntimeMode: observation.observedRuntimeMode,
      };
    } catch {
      return { found: true, externalRunId: match.threadId, state: 'unknown', observedRoute: null };
    }
  }

  async cancel(externalRunId: string): Promise<void> {
    const threadId = assertSafeThreadId(externalRunId);
    if (this.interrupt === undefined || !this.interrupt.isApproved()) {
      return reject('cancel-unsupported-by-cli', false);
    }
    await this.interrupt.interruptThread(threadId);
  }
}
