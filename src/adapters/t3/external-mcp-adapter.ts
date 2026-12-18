/**
 * 外部 T3 MCP（`/mcp`、OAuth）アダプターの境界（AO-009 / Phase 2C Wave 1A）。
 *
 * CLI にない能力（`runtimeMode` 指定付きの起動、`interrupt`、capabilities 取得）を、外部 MCP 経由で提供するための
 * ポート（`ExternalT3McpClient`）と、承認・ゲートを強制するアダプター。実際の MCP トランスポート・OAuth は
 * ここでは実装しない（クライアントは呼び出し側が注入する）。
 *
 * - 既定は `approved: false`。未承認の間は**クライアントへ一切触れず** `ExternalMcpApprovalRequiredError` で拒否する。
 * - 起動（`launchThread`）は CLI 経路と同じゲート（ルート必須・課金証拠・ライブカタログ）に加え、
 *   `runtimeMode` が親権限（`parentRuntimeMode`）・ポリシー上限（`maxRuntimeMode`）を超えないことを事前・事後に検証する。
 * - クライアントの応答は `unknown` として受け取り、スキーマで検証してから使う。エラーに応答本文を載せない。
 */
import { z } from 'zod';
import type { RouteKey } from '../../core/contracts/schemas.ts';
import { LiveCatalogSchema } from './catalog.ts';
import type { LiveCatalog } from './catalog.ts';
import { DEFAULT_EFFORT_OPTION_IDS, T3AdapterRejectedError, admitRoute, runtimeModeRank, runtimeModeViolation } from './thread-adapter.ts';
import type { ProviderOptions, RouteRequest, T3AdapterPolicy, T3InterruptPort, ThreadState } from './thread-adapter.ts';

/** 外部 MCP の利用が未承認であることを示す。クライアントは呼ばれていない。 */
export class ExternalMcpApprovalRequiredError extends Error {
  readonly preLaunchRejected = true;
  constructor() {
    super('external T3 MCP use requires explicit approval (approved: false)');
    this.name = 'ExternalMcpApprovalRequiredError';
  }
}

/** 外部 MCP へ渡す起動要求（ゲート通過後の値のみ）。 */
export interface ExternalLaunchRequest {
  project: string;
  prompt: string;
  providerInstanceId: string;
  model: string;
  options: ProviderOptions;
  /** 権限モード。未指定ならクライアント側の既定（親権限等）に従い、起動後に上限を事後検証する。 */
  runtimeMode?: string;
  title?: string;
}

/** 外部 T3 MCP のポート。戻り値は未検証の `unknown`（アダプターがスキーマ検証する）。 */
export interface ExternalT3McpClient {
  listCapabilities(): Promise<unknown>;
  launchThread(request: ExternalLaunchRequest): Promise<unknown>;
  interruptThread(threadId: string): Promise<void>;
  readThread(threadId: string): Promise<unknown>;
}

export interface ExternalT3McpAdapterOptions {
  client: ExternalT3McpClient;
  /** 利用承認。既定 `false`（未承認では接続・呼出しを行わない）。 */
  approved?: boolean;
  policy: T3AdapterPolicy;
  /** 親スレッドの権限モード。これを超える権限での起動は拒否する。 */
  parentRuntimeMode?: string;
  now?: () => Date;
  effortOptionIds?: readonly string[];
}

export interface ExternalLaunchInput extends RouteRequest {
  project: string;
  prompt: string;
  runtimeMode?: string;
  title?: string;
}

export interface ExternalLaunchResult {
  threadId: string;
  runtimeMode: string;
  /** 事後に読み取った実プロバイダー・モデルが要求ルートと一致したか。 */
  routeMatched: boolean;
}

const LaunchResponseSchema = z.object({ threadId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/) });
const ThreadResponseSchema = z.object({
  status: z.string(),
  activeRunId: z.string().nullable(),
  providerInstanceId: z.string().min(1),
  model: z.string().min(1),
  runtimeMode: z.string(),
  pendingRequestCount: z.number().int().min(0),
});

export class ExternalT3McpAdapter implements T3InterruptPort {
  private readonly client: ExternalT3McpClient;
  private readonly approved: boolean;
  private readonly policy: T3AdapterPolicy;
  private readonly parentRuntimeMode: string | undefined;
  private readonly now: () => Date;
  private readonly effortOptionIds: readonly string[];

  constructor(options: ExternalT3McpAdapterOptions) {
    this.client = options.client;
    this.approved = options.approved ?? false;
    this.policy = options.policy;
    this.parentRuntimeMode = options.parentRuntimeMode;
    this.now = options.now ?? (() => new Date());
    this.effortOptionIds = options.effortOptionIds ?? DEFAULT_EFFORT_OPTION_IDS;
  }

  isApproved(): boolean {
    return this.approved;
  }

  /** ライブカタログ（正規化済み）を取得する。応答が不正なら `catalog-invalid`。 */
  async listCapabilities(): Promise<LiveCatalog> {
    this.assertApproved();
    const raw = await this.client.listCapabilities();
    const parsed = LiveCatalogSchema.safeParse(raw);
    if (!parsed.success) throw new T3AdapterRejectedError('catalog-invalid', false);
    return parsed.data;
  }

  /**
   * `runtimeMode` 指定付きでスレッドを起動する（CLI では不可）。起動前にルート・課金・カタログ・権限上限を検証し、
   * 起動後にスレッドを読み取って実ルートと権限モードを再確認する。権限超過を検出した場合は中断を試みて拒否する。
   */
  async launchThread(input: ExternalLaunchInput): Promise<ExternalLaunchResult> {
    this.assertApproved();
    const { route, providerOptions } = await admitRoute(input, {
      policy: this.policy,
      now: this.now,
      catalogSource: () => this.client.listCapabilities(),
      effortOptionIds: this.effortOptionIds,
    });
    const ceiling = this.ceiling();
    // ポリシー上限・親権限自体が未知モードの場合は、runtimeMode 未指定でも起動前に拒否する。
    if (ceiling !== undefined && runtimeModeRank(ceiling) < 0) throw new T3AdapterRejectedError('runtime-mode-unknown', true);
    if (input.runtimeMode !== undefined) {
      const violation = runtimeModeViolation({ actual: input.runtimeMode, max: ceiling });
      if (violation !== null) throw new T3AdapterRejectedError(violation, true);
      if (runtimeModeRank(input.runtimeMode) < 0) throw new T3AdapterRejectedError('runtime-mode-unknown', true);
    }
    if (typeof input.project !== 'string' || input.project.trim() === '' || input.project.startsWith('-') || /[\0\r\n]/.test(input.project)) {
      throw new T3AdapterRejectedError('project-required', true);
    }
    if (typeof input.prompt !== 'string' || input.prompt.trim() === '' || input.prompt.includes('\0')) {
      throw new T3AdapterRejectedError('message-required', true);
    }
    if (input.title !== undefined && (typeof input.title !== 'string' || input.title.trim() === '' || input.title.startsWith('-') || /[\0\r\n]/.test(input.title))) {
      throw new T3AdapterRejectedError('unsafe-argument', true);
    }

    // R2-3 / R3-1 / R4-1: 外部起動要求の送出から事後検証・中断・返却までを単一の try/catch で囲み、
    // 同期 throw（getter / interruptThread 等）を含む一切の例外を未起動確定（preLaunchRejected: true）として伝播させない。
    try {
      const rawLaunch = await this.client.launchThread({
        project: input.project,
        prompt: input.prompt,
        providerInstanceId: route.providerInstanceId,
        model: route.modelId,
        options: providerOptions,
        ...(input.runtimeMode === undefined ? {} : { runtimeMode: input.runtimeMode }),
        ...(input.title === undefined ? {} : { title: input.title }),
      });
      const launched = LaunchResponseSchema.safeParse(rawLaunch);
      if (!launched.success) throw new T3AdapterRejectedError('external-response-invalid', false);
      const threadId = launched.data.threadId;

      const state = await this.readThread(threadId);
      const violation = runtimeModeViolation({ actual: state.runtimeMode, requested: input.runtimeMode, max: ceiling });
      if (violation !== null) {
        try {
          await this.client.interruptThread(threadId);
        } catch {
          // 中断自体の同期・非同期失敗は握り潰し、本来の権限違反（preLaunchRejected: false）を保持する。
        }
        throw new T3AdapterRejectedError(violation, false);
      }
      return { threadId, runtimeMode: state.runtimeMode, routeMatched: stateMatchesRoute(state, route) };
    } catch (error) {
      throw normalizePostLaunchError(error);
    }
  }

  async interruptThread(threadId: string): Promise<void> {
    this.assertApproved();
    if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(threadId)) throw new T3AdapterRejectedError('unsafe-argument', false);
    await this.client.interruptThread(threadId);
  }

  async readThread(threadId: string): Promise<ThreadState> {
    this.assertApproved();
    if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(threadId)) throw new T3AdapterRejectedError('unsafe-argument', false);
    const parsed = ThreadResponseSchema.safeParse(await this.client.readThread(threadId));
    if (!parsed.success) throw new T3AdapterRejectedError('external-response-invalid', false);
    return { threadId, ...parsed.data };
  }

  private assertApproved(): void {
    if (!this.approved) throw new ExternalMcpApprovalRequiredError();
  }

  /** 親権限とポリシー上限のうち弱い方（どちらも無ければ上限なし）。未知モードはそのまま渡して検証側で拒否させる。 */
  private ceiling(): string | undefined {
    const candidates = [this.parentRuntimeMode, this.policy.maxRuntimeMode].filter((m): m is string => m !== undefined);
    if (candidates.length === 0) return undefined;
    if (candidates.some((m) => runtimeModeRank(m) < 0)) return candidates.find((m) => runtimeModeRank(m) < 0);
    return candidates.reduce((lowest, m) => (runtimeModeRank(m) < runtimeModeRank(lowest) ? m : lowest));
  }
}

function stateMatchesRoute(state: Pick<ThreadState, 'providerInstanceId' | 'model'>, route: RouteKey): boolean {
  return state.providerInstanceId === route.providerInstanceId && state.model === route.modelId;
}

/**
 * 外部起動送出以降のあらゆる例外を、必ず `preLaunchRejected: false` 固定の新しい内部エラーへ変換する（R3-1 / R4-1 / R5-1）。
 * 外部由来の例外オブジェクトをそのまま返さず、getter 評価による副作用や反転も起こさない。
 */
function normalizePostLaunchError(error: unknown): T3AdapterRejectedError {
  let reason = 'external-launch-post-error';
  try {
    if (error instanceof T3AdapterRejectedError) {
      const desc = Object.getOwnPropertyDescriptor(error, 'reason');
      if (desc !== undefined && desc.get === undefined && typeof desc.value === 'string' && desc.value.length > 0) {
        reason = desc.value;
      }
    }
  } catch {
    reason = 'external-launch-post-error';
  }
  return new T3AdapterRejectedError(reason, false);
}
