/**
 * バックエンド中立のポート定義（アダプターが実装し、コアはこれにのみ依存する）。
 *
 * T3 Code・プロバイダー CLI・SQLite などの具体型はここに現れない。永続化ポート（`Storage`）は
 * ドメインレコード型だけを公開し、SQL・ドライバー固有の型を漏らさない。
 */
import type {
  ApprovalRecord,
  AttemptRecord,
  CheckpointRecord,
  DecisionRecord,
  DispatchIntentRecord,
  DispatchIntentStatus,
  PoolSnapshot,
  RouteKey,
  RunRecord,
  RunStatus,
  TaskPacket,
  TaskRecord,
} from './schemas.ts';

// ---------------------------------------------------------------------------
// 外部プロセス・バイナリ解決
// ---------------------------------------------------------------------------

export interface ProcessRunOptions {
  cwd?: string;
  /** 子プロセスへ渡す環境変数。未指定なら呼び出し側の方針（最小の許可リスト）に従う。 */
  env?: Record<string, string | undefined>;
  /** 標準入力へ渡す文字列。 */
  input?: string;
  timeoutMs?: number;
  /** 取り込む標準出力・標準エラーの最大バイト数（超過分は切り捨て、`truncated` を立てる）。 */
  maxOutputBytes?: number;
}

export interface ProcessRunResult {
  /** シグナル終了・起動失敗時は null。 */
  exitCode: number | null;
  signal: string | null;
  stdout: string;
  /** 生の標準エラー。永続化・ログ出力の前に必ず `redact.ts` のホワイトリスト経由にすること。 */
  stderr: string;
  timedOut: boolean;
  truncated: boolean;
  durationMs: number;
}

export interface ProcessRunner {
  /** シェルを介さずに `command` を直接起動する（引数はそのまま渡す）。 */
  run(command: string, args: readonly string[], options?: ProcessRunOptions): Promise<ProcessRunResult>;
}

export interface BinaryResolver {
  /** 実行ファイルの解決結果（絶対パス）。見つからなければ null。 */
  resolve(name: string, env?: Record<string, string | undefined>): string | null;
}

// ---------------------------------------------------------------------------
// エージェント実行
// ---------------------------------------------------------------------------

export interface AgentLaunchRequest {
  /** `hashIdempotencyKey` の出力。生の冪等キーは渡さない。 */
  idempotencyKeyHash: string;
  runId: string;
  taskId: string;
  attemptId: string;
  /** 起動先ルート。アダプターは自身のカタログと照合し、不一致なら起動を拒否する。 */
  route: RouteKey;
  /** ルート別オプション（例: 推論強度に対応するオプション ID と値）。暗黙継承に依存しない。 */
  providerOptions: Record<string, string | boolean>;
  packet: TaskPacket;
  isolation: 'worktree' | 'none';
  /** 作業ディレクトリの論理参照（絶対パスは永続化しない）。 */
  workspaceRef: string | null;
}

export interface AgentLaunchResult {
  /** 外部側の実行識別子（スレッド ID 等）。 */
  externalRunId: string;
  /** 起動後に観測した実際の実行先。観測できなければ null。 */
  observedRoute: RouteKey | null;
  startedAt: string;
}

export type AgentRunState = 'running' | 'completed' | 'failed' | 'cancelled' | 'unknown';

export interface AgentLookupResult {
  found: boolean;
  externalRunId: string | null;
  state: AgentRunState;
  observedRoute: RouteKey | null;
}

export interface AgentRunner {
  /** 子を起動する。応答喪失時は例外ではなく `lookup` による照合で結果を確定する。 */
  launch(request: AgentLaunchRequest): Promise<AgentLaunchResult>;
  /** 冪等キーのハッシュで既存の実行を照合する（二重起動を避けるため、不明な状態では必ず先に呼ぶ）。 */
  lookup(idempotencyKeyHash: string): Promise<AgentLookupResult>;
  cancel(externalRunId: string): Promise<void>;
}

// ---------------------------------------------------------------------------
// 使用枠の取得
// ---------------------------------------------------------------------------

export interface QuotaSource {
  /** 取得経路の識別子（例: スナップショットの `source` に入る値）。 */
  readonly sourceId: string;
  /** 観測値を正規化して返す。取得・検証に失敗した場合は `schemaStatus: 'invalid'` のスナップショットを返す。 */
  fetchSnapshots(): Promise<PoolSnapshot[]>;
}

// ---------------------------------------------------------------------------
// 永続化（Wave 2 で SQLite アダプターが実装する）
// ---------------------------------------------------------------------------

export interface RunRepository {
  insert(record: RunRecord): void;
  get(runId: string): RunRecord | null;
  updateStatus(runId: string, status: RunStatus, updatedAt: string): void;
  /** `replanCount` を 1 増やし、増やした後の値を返す（`REPLAN` 遷移と同じトランザクション内で呼ぶ）。 */
  incrementReplanCount(runId: string, updatedAt: string): number;
  list(filter?: { status?: RunStatus }): RunRecord[];
}

export interface TaskRepository {
  insert(record: TaskRecord): void;
  get(taskId: string): TaskRecord | null;
  listByRun(runId: string): TaskRecord[];
  update(taskId: string, patch: Partial<Omit<TaskRecord, 'taskId' | 'runId'>>): void;
}

export interface AttemptRepository {
  insert(record: AttemptRecord): void;
  get(attemptId: string): AttemptRecord | null;
  listByTask(taskId: string): AttemptRecord[];
  update(attemptId: string, patch: Partial<Omit<AttemptRecord, 'attemptId' | 'runId' | 'taskId'>>): void;
}

/** 冪等キーは呼び出し側（Controller 境界）でハッシュ済みの `idk_<32 hex>` だけを受け付ける。生キーは拒否する。 */
export interface DispatchIntentRepository {
  insert(record: DispatchIntentRecord): void;
  getByIdempotencyKeyHash(idempotencyKeyHash: string): DispatchIntentRecord | null;
  listByStatus(status: DispatchIntentStatus): DispatchIntentRecord[];
  updateStatus(intentId: string, status: DispatchIntentStatus, updatedAt: string, externalRunId?: string | null): void;
}

export interface DecisionRepository {
  insert(record: DecisionRecord): void;
  get(decisionId: string): DecisionRecord | null;
  listByRun(runId: string): DecisionRecord[];
}

export interface CheckpointRepository {
  insert(record: CheckpointRecord): void;
  listByRun(runId: string): CheckpointRecord[];
}

export interface ApprovalRepository {
  insert(record: ApprovalRecord): void;
  get(approvalId: string): ApprovalRecord | null;
  listByRun(runId: string): ApprovalRecord[];
  decide(approvalId: string, status: 'approved' | 'rejected', decidedAt: string, note: string | null): void;
}

export interface Storage {
  /**
   * `fn` を単一トランザクションで実行する。例外ならロールバックして再送出する。
   * `fn` は同期関数に限る（Promise / thenable を返したらロールバックして拒否する）。
   */
  transaction<T>(fn: () => T): T;
  /** トランザクション（入れ子を含む）の内側で呼ばれているか。外部起動の前に outbox を確定させる検査に使う。 */
  isInTransaction(): boolean;
  readonly runs: RunRepository;
  readonly tasks: TaskRepository;
  readonly attempts: AttemptRepository;
  readonly dispatchIntents: DispatchIntentRepository;
  readonly decisions: DecisionRepository;
  readonly checkpoints: CheckpointRepository;
  readonly approvals: ApprovalRepository;
  close(): void;
}
