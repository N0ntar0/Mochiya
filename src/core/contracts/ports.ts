/**
 * バックエンド中立のポート定義（アダプターが実装し、コアはこれにのみ依存する）。
 *
 * T3 Code・プロバイダー CLI・SQLite などの具体型はここに現れない。永続化ポート（`Storage`）は
 * ドメインレコード型だけを公開し、SQL・ドライバー固有の型を漏らさない。
 */
import type {
  ApprovalRecord,
  AttemptProfile,
  AttemptRecord,
  CheckpointRecord,
  DecisionRecord,
  DispatchIntentRecord,
  DispatchIntentStatus,
  ExecutionRecord,
  ExecutionSlotRecord,
  ExecutionSlotStatus,
  PolicyHistoryEntry,
  PoolSnapshot,
  RecordedObservation,
  ConsumptionAttribution,
  ConsumptionSource,
  QuotaReservationRecord,
  QuotaSnapshotRecord,
  ReflectionLedgerRecord,
  ReservationStatus,
  ReservationWindow,
  RouteKey,
  RunRecord,
  RunStatus,
  StoredQuotaWindow,
  TaskPacket,
  TaskRecord,
  UnattributedDriftRecord,
  UsagePoolState,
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
  /**
   * 指定すると、`input` を書き込んだ後も標準入力を**閉じず**、標準出力がこれまでに取り込んだ全文（UTF-8 デコード後）を
   * 渡して `true` を返した時点で閉じる（要求への応答を待ってから EOF を送りたい stdio JSON-RPC 向け）。
   * 標準出力が `maxOutputBytes` に達した場合は、判定に関わらず閉じる（子プロセスが終了できるようにする）。
   * タイムアウトは従来どおり有効。判定関数が例外を投げた場合は閉じる。未指定なら従来どおり `input` の直後に閉じる。
   */
  closeStdinWhen?: (stdoutSoFar: string) => boolean;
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
  /** 要求された権限モード（指定時は起動前・起動後の両方で照合し、保証できない経路は拒否する）。 */
  runtimeMode?: string;
  packet: TaskPacket;
  isolation: 'worktree' | 'none';
  /** 作業ディレクトリの論理参照（絶対パスは永続化しない）。 */
  workspaceRef: string | null;
}

export type RouteCheckOutcome = 'matched' | 'mismatched' | 'unobserved';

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

/** 外部プロセスを起動する前の確定拒否か（`T3AdapterRejectedError` / `UnsafeProcessArgumentError` 等のデータプロパティのみ許可）。 */
export function isPreLaunchRejection(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  try {
    const desc = Object.getOwnPropertyDescriptor(error, 'preLaunchRejected');
    return desc !== undefined && desc.get === undefined && desc.value === true;
  } catch {
    return false;
  }
}

export interface ObservedModelRef {
  providerInstanceId: string;
  modelId: string;
}

export interface AgentLaunchResult {
  /** 外部側の実行識別子（スレッド ID 等）。 */
  externalRunId: string;
  /** 起動後に観測した実際の実行先。観測できなければ null。 */
  observedRoute: RouteKey | null;
  /** 推論強度が取得できない部分観測でも判明したプロバイダー・モデルを保持する（R2-1）。 */
  observedModel?: ObservedModelRef | null;
  /**
   * 起動後のルート照合結果（任意。未指定時は `observedRoute` の一致・null から判定する）。
   * 推論強度が非標準値（例: `ultrathink`）で `observedRoute` が null の場合でも、モデル不一致等を
   * `'mismatched'` として保持するために使う（RG-HIGH-5）。
   */
  routeCheck?: RouteCheckOutcome;
  /** 起動後に観測した権限モード（観測できなければ null / undefined）。 */
  observedRuntimeMode?: string | null;
  startedAt: string;
}

export type AgentRunState = 'running' | 'completed' | 'failed' | 'cancelled' | 'unknown';

export interface AgentLookupResult {
  found: boolean;
  externalRunId: string | null;
  state: AgentRunState;
  observedRoute: RouteKey | null;
  /** `configure` 取得失敗時でも `show` で判明したプロバイダー・モデルを保持する（R2-1）。 */
  observedModel?: ObservedModelRef | null;
  /** 照合時のルート整合（`show` と `configure` の相互不一致等を `'mismatched'` として伝える）。 */
  routeCheck?: RouteCheckOutcome;
  /** 照合時に観測した権限モード。 */
  observedRuntimeMode?: string | null;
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
  /** 取得経路の識別子（例: スナップショットの `source` に入る値）。同種プロバイダーでは同じ値になり得る。 */
  readonly sourceId: string;
  /**
   * 同じ `sourceId` を持つ別インスタンス・別アカウントを区別するキー（例: 対象プール ID）。秘密値・個人識別子を含めない。
   * 鮮度キャッシュ・single-flight・バックオフはこのキーと `sourceId` の組で分離する（M2）。
   */
  readonly instanceKey?: string;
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

// ---------------------------------------------------------------------------
// 使用枠・予約・永続スロット（AO-008）
// ---------------------------------------------------------------------------

/** 窓の同一性キー。`scopeKey` は `appliesToModels` から導出した不可逆キー（未指定 = `*`）。 */
export interface QuotaWindowKey {
  poolId: string;
  windowId: string;
  scopeKey: string;
}

/** 予約の窓別内訳に、所属予約の状態を付けた読み出し専用ビュー（控除量・反映判定の計算用）。 */
export interface ReservationWindowView extends ReservationWindow {
  reservationId: string;
  taskId: string;
  status: ReservationStatus;
  scopeKey: string;
  claimedAt: string | null;
  settledAt: string | null;
}

export interface ReservationPatch {
  status?: ReservationStatus;
  attemptId?: string | null;
  updatedAt: string;
  claimedAt?: string | null;
  activeAt?: string | null;
  settledAt?: string | null;
  releasedAt?: string | null;
  releaseReason?: string | null;
}

export interface ReservationWindowPatch {
  unreflectedPercent?: number;
  baselineRemainingPercent?: number | null;
  periodResetsAt?: string | null;
  baselineObservedAt?: string | null;
}

/**
 * 使用枠の永続化ポート。すべての検査と書込みは呼び出し側が `Storage.transaction`（`BEGIN IMMEDIATE`）の
 * 内側で行う。実装はホワイトリスト保存と伏せ字化を担い、判定ロジックは持たない。
 */
export interface QuotaRepository {
  upsertPool(pool: UsagePoolState): void;
  getPool(poolId: string): UsagePoolState | null;
  listPools(): UsagePoolState[];

  insertSnapshot(record: QuotaSnapshotRecord): void;
  getSnapshot(snapshotId: string): QuotaSnapshotRecord | null;

  getWindow(key: QuotaWindowKey): StoredQuotaWindow | null;
  listWindows(poolIds: readonly string[]): StoredQuotaWindow[];
  upsertWindow(window: StoredQuotaWindow): void;

  insertReservation(record: QuotaReservationRecord): void;
  getReservation(reservationId: string): QuotaReservationRecord | null;
  hasUnresolvedReservation(taskId: string): boolean;
  listReservationsByStatus(statuses: readonly ReservationStatus[]): QuotaReservationRecord[];
  updateReservation(reservationId: string, patch: ReservationPatch): void;
  updateReservationWindow(reservationId: string, key: QuotaWindowKey, patch: ReservationWindowPatch): void;
  /** 解放済み以外の予約の窓別内訳（控除・反映判定の対象）。 */
  listReservationWindows(poolIds: readonly string[]): ReservationWindowView[];

  insertSlot(record: ExecutionSlotRecord): void;
  getSlotByReservation(reservationId: string): ExecutionSlotRecord | null;
  listSlots(status?: ExecutionSlotStatus): ExecutionSlotRecord[];
  endSlot(slotId: string, status: Exclude<ExecutionSlotStatus, 'held'>, endedAt: string): void;
  /** 永続スロット上限ポリシー（1–3、既定 2）。SQLite トリガーが挿入時にも強制する（M5）。 */
  getSlotPolicy(): number;
  setSlotPolicy(maxSlots: number, updatedAt: string): void;

  getLedger(key: QuotaWindowKey): ReflectionLedgerRecord | null;
  upsertLedger(record: ReflectionLedgerRecord): void;
  deleteLedger(key: QuotaWindowKey): void;

  insertDrift(record: UnattributedDriftRecord): void;
  listDrift(poolId?: string): UnattributedDriftRecord[];
}

/** 使用枠リポジトリを持つストレージ（SQLite 実装が提供する）。 */
export interface QuotaStorage extends Storage {
  readonly quota: QuotaRepository;
}

// ---------------------------------------------------------------------------
// 実績・ポリシー調整履歴（AO-012）
// ---------------------------------------------------------------------------

/** 確定時に追記する実績記録（`recordedAt` と観測の反映状態はストレージ側で付ける）。 */
export type NewExecutionRecord = Omit<
  ExecutionRecord,
  'observed' | 'observedAttribution' | 'observedSource' | 'observedAt' | 'concurrentAttempts' | 'externalDrift'
>;

/** 検証待ち（品質ゲートが `incomplete` / `unknown`）の記録を、検証結果で一度だけ更新する内容。 */
export type ExecutionVerificationPatch = Pick<
  ExecutionRecord,
  'qualityGate' | 'tests' | 'reviewIndependence' | 'rework' | 'apiListPriceUsd'
>;

/** 観測消費の反映（記録ごとに一度だけ）。 */
export interface ExecutionObservationPatch {
  observed: RecordedObservation[];
  attribution: ConsumptionAttribution;
  source: ConsumptionSource;
  observedAt: string;
  concurrentAttempts: number;
  externalDrift: boolean;
}

/**
 * 実績・ポリシー調整履歴の永続化ポート。書込みはライターのフェンスを通る（リースを持たないストレージは書かない）。
 * 実績は追記のみで、確定後に書き換えられるのは「観測消費の反映（一度だけ）」と「検証待ちの記録の検証結果（一度だけ）」に限る。
 */
export interface AnalyticsRepository {
  /** 起動クレームと同じトランザクションで、計画時プロファイルを固定する。 */
  insertProfile(profile: AttemptProfile): void;
  getProfile(attemptId: string): AttemptProfile | null;
  /** 追記。同じ試行の記録が既にあれば何もしない（冪等）。追記したら true。 */
  insertExecutionRecord(record: NewExecutionRecord): boolean;
  getExecutionRecord(attemptId: string): ExecutionRecord | null;
  /** 読み取り専用。フィルターは完全一致。古い DB（テーブルなし）では空。 */
  listExecutionRecords(filter?: { kind?: string; routeId?: string; runId?: string }): ExecutionRecord[];
  /**
   * 観測消費が未反映の記録（確定の古い順 = `(endedAt, attemptId)` の昇順）。`after` を渡すと、その位置より後（カーソル。排他）から返す
   * （R1-6: 古い保留が先頭を占めても、後続を順に走査できる）。
   */
  listRecordsAwaitingObservation(limit?: number, after?: { endedAt: string; attemptId: string }): ExecutionRecord[];
  /** 未反映の記録に観測消費を反映する。反映したら true（既に反映済みなら何もしない）。 */
  attachObservation(attemptId: string, patch: ExecutionObservationPatch): boolean;
  /** 検証待ちの記録に検証結果を反映する。更新したら true（既に検証済みなら何もしない）。 */
  applyVerification(attemptId: string, patch: ExecutionVerificationPatch): boolean;

  /** 直近のポリシー履歴（版の降順）。 */
  listPolicyHistory(limit?: number): PolicyHistoryEntry[];
  /**
   * 有効ポリシーが直近の記録と異なるときだけ、新しい版を追記する。追記したらその項目、同じなら null。
   * 比較は `policyHash` と `tuningHash` の両方。
   */
  recordPolicyIfChanged(entry: Omit<PolicyHistoryEntry, 'version'>): PolicyHistoryEntry | null;
}

/** 実績リポジトリを持つストレージ（SQLite 実装が提供する）。 */
export interface AnalyticsStorage extends Storage {
  readonly analytics: AnalyticsRepository;
}
