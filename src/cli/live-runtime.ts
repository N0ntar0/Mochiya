/**
 * `--live` 実行時構成（AO-016）。既定の `createDefaultRuntime` は何も起動しない（全ルート catalog-missing）が、
 * 明示 opt-in の `--live` を付けたときだけ、次の 4 部品を組み立てて `MochiyaOrchestratorService` へ注入する。
 *
 * 1. **カタログ**: エージェントが渡した T3 `orchestrator_capabilities` スナップショット（メモリのみ・鮮度内）と
 *    `models.yaml` のプロファイルの積から、`validateRouteAgainstCatalog` を通るルートだけを作る。
 *    スナップショットが無い・鮮度切れ・不正なら全ルート catalog-missing（安全停止。エラーではない）。
 * 2. **課金根拠**: 各プロバイダーの 0 トークンの状態確認コマンド（`classify*Billing` 経由）の結果。
 *    `QuotaSource` の取得と同じ 1 回の実行から使用量スナップショットと課金根拠の両方を得る（二重起動しない）。
 *    同一プローブの再実行は `policy.quota.minRefetchIntervalSeconds` の最小間隔（失敗時はバックオフ）。失敗・不明は `unknown`
 *    （自動委譲しない）。プローブの実行間隔と観測の世代は `LiveProviderMonitor` が**唯一の正本**として管理し、
 *    サービス側のコーディネーターの時計は使わない（AO-016 R2-1）。
 * 3. **QuotaSource**: `models.yaml` の bindings で束ねたプール ID（設定のみ。コアへ埋め込まない）で構成する。
 * 4. **AgentRunner**: `T3AgentRunner`（`t3 thread start` + 起動後の実行先照合）。プロジェクトはリポジトリルート。
 *
 * 外部プロセスはすべて注入された `ProcessRunner` / `BinaryResolver` を通す（テストはモックで検証する）。
 * 生のコマンド出力・生のカタログ JSON は保持・出力・永続化しない（課金区分と固定の根拠ラベルだけを使う）。
 */
import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { detectAntigravityAuthType } from '../adapters/antigravity/auth-status.ts';
import { AntigravityQuotaSource, ANTIGRAVITY_SOURCE_ID } from '../adapters/antigravity/quota-source.ts';
import { ClaudeQuotaSource, CLAUDE_USAGE_SOURCE_ID } from '../adapters/claude/quota-source.ts';
import { CodexQuotaSource, CODEX_SOURCE_ID, hashWindowIdentity } from '../adapters/codex/quota-source.ts';
import { PlatformBinaryResolver } from '../adapters/platform/binary-resolver.ts';
import { SafeProcessRunner } from '../adapters/platform/process-runner.ts';
import { CatalogSnapshotStore, isSnapshotFresh, isSubscriptionVerified, snapshotToLiveCatalog, submitCatalogSnapshot } from '../adapters/t3/capabilities-snapshot.ts';
import type { CapabilitiesSnapshot, CapabilitiesSnapshotReason, SnapshotProvider } from '../adapters/t3/capabilities-snapshot.ts';
import { validateRouteAgainstCatalog } from '../adapters/t3/catalog.ts';
import type { LiveCatalog } from '../adapters/t3/catalog.ts';
import { DEFAULT_EFFORT_OPTION_IDS, T3AdapterRejectedError, T3AgentRunner, T3ThreadAdapter } from '../adapters/t3/thread-adapter.ts';
import type { FrozenLaunch } from '../adapters/t3/thread-adapter.ts';
import { loadModelsConfig, loadPolicyConfig } from '../core/config/loader.ts';
import type { AgentLaunchRequest, AgentRunner, BinaryResolver, ProcessRunner, QuotaSource } from '../core/contracts/ports.ts';
import type { BillingEvidence, ModelsConfig, PolicyConfig, PoolSnapshot, RouteKey } from '../core/contracts/schemas.ts';
import { displayRouteId } from '../core/quota/cache.ts';
import { resolvePoolId } from '../core/quota/pool-binding.ts';
import { canonicalRouteId } from '../core/recovery/failure-classifier.ts';
import { billingRejectReason } from '../core/quota/reservation.ts';
import type { RouterRoute } from '../core/router/router.ts';
import { MochiyaOrchestratorService, WRITER_LEASE_REFUSAL, WriterLeaseHeldError, createLaunchTokenIssuer } from '../mcp/service.ts';
import type { LaunchToken, LaunchTokenVerifier, ObservingQuotaSource, QuotaObservation, RouteCatalogProvider, RouteCatalogSnapshot } from '../mcp/service.ts';
import type { CatalogSubmissionPort } from '../mcp/stdio-server.ts';
import { SqliteStorage, WriterLeaseLostError, dbNeedsWriterLease } from '../storage/index.ts';
import type { WriterLeaseDenial, WriterLeaseOptions } from '../storage/index.ts';
import type { DoctorCatalog, DoctorLiveInput } from './doctor.ts';
import type { CliRuntime } from './index.ts';

// ---------------------------------------------------------------------------
// 定数・型
// ---------------------------------------------------------------------------

/** カタログファイルの最大サイズ（バイト）。 */
const MAX_CATALOG_FILE_BYTES = 4 * 1024 * 1024;

export type LiveProviderKind = 'claude' | 'codex' | 'antigravity';

/**
 * プロバイダーインスタンス ID → 使用量・課金確認アダプターの対応（既定）。T3 の `driverKind` と同名のインスタンスを
 * 想定する。別名のインスタンスは `providerKinds` で明示する。ここに無いインスタンスは使用量・課金を確認できず
 * （`unknown`）、自動委譲されない。
 */
export const DEFAULT_PROVIDER_KINDS: Readonly<Record<string, LiveProviderKind>> = {
  claudeAgent: 'claude',
  codex: 'codex',
  antigravity: 'antigravity',
};

/**
 * T3 スナップショットの `driverKind` → アダプター種別。`providerKinds`（プロバイダーインスタンス ID → アダプター種別）と
 * 一致しないルートは、計画時に除外し起動時にも拒否する（別ドライバーのインスタンスへ別プロバイダーの課金根拠を
 * 当てはめない）。ここに無い `driverKind` は不明として除外する。
 */
export const DEFAULT_DRIVER_KINDS: Readonly<Record<string, LiveProviderKind>> = DEFAULT_PROVIDER_KINDS;

/** アダプターごとの CLI 名（`BinaryResolver` で解決する）。 */
const BINARY_NAMES: Readonly<Record<LiveProviderKind, string>> = { claude: 'claude', codex: 'codex', antigravity: 'agy' };

const SOURCE_IDS: Readonly<Record<LiveProviderKind, string>> = {
  claude: CLAUDE_USAGE_SOURCE_ID,
  codex: CODEX_SOURCE_ID,
  antigravity: ANTIGRAVITY_SOURCE_ID,
};

export interface LiveContextOptions {
  repoRoot: string;
  policy: PolicyConfig;
  models: ModelsConfig;
  /** カタログが無い場合に返す全ルート catalog-missing のカタログ（`createDefaultRuntime` と同じもの）。 */
  offlineCatalog: (models: ModelsConfig, policy: PolicyConfig) => RouteCatalogSnapshot;
  /** 既定は `SafeProcessRunner`。 */
  runner?: ProcessRunner;
  /** 既定は `PlatformBinaryResolver`。 */
  resolver?: BinaryResolver;
  /** API キー環境の検出と子プロセスへ渡す環境変数。未指定なら検出は `process.env`、子プロセスは runner の方針に従う。 */
  env?: Record<string, string | undefined>;
  now?: () => Date;
  /** プロバイダーインスタンス ID → アダプター種別（既定 `DEFAULT_PROVIDER_KINDS` を上書き）。 */
  providerKinds?: Readonly<Record<string, LiveProviderKind>>;
  /** スナップショットの `driverKind` → アダプター種別（既定 `DEFAULT_DRIVER_KINDS`）。 */
  driverKinds?: Readonly<Record<string, LiveProviderKind>>;
  /**
   * Antigravity の認証方式の明示指定（プロバイダーインスタンス ID → 認証方式）。指定したインスタンスは `agy login --status` を
   * 実行せず、この値を使う。未指定のインスタンスは `agy login --status`（0 トークン）の許可リスト判定で確認し、
   * 確認できなければ `subscription-verified` にならない（`unknown`）。
   */
  authTypes?: Readonly<Record<string, string>>;
  /**
   * 起動トークンの検証器（R6-3）。サービスへ渡す発行元と**対**のもの（`createLaunchTokenIssuer()`）を、構成ルートが渡す。
   * 未指定なら発行元の無い検証器を使う（どのトークンも認めない = 起動はすべて `launch-not-evaluated` で事前拒否される）。
   */
  launchTokenVerifier?: LaunchTokenVerifier;
}

export type CatalogLoadResult =
  | { ok: true; capturedAt: string; providerCount: number }
  | { ok: false; reason: CapabilitiesSnapshotReason | 'catalog-file-unreadable' | 'catalog-file-invalid' };

export interface LiveDiagnostics {
  /** `runDoctor` の `catalog` へ渡す形（鮮度内のスナップショットがあるときだけ）。 */
  doctorCatalog: DoctorCatalog | null;
  /** `runDoctor` の `billingEvidence` へ渡す形（プロバイダーごと）。 */
  billingEvidence: Array<{ routeId: string; billing: BillingEvidence }>;
  live: DoctorLiveInput;
}

export interface LiveContext {
  store: CatalogSnapshotStore;
  catalogProvider: RouteCatalogProvider;
  quotaSources: QuotaSource[];
  /** `dispatch_task` が予約・クレームの前に再取得する使用量ソース（ルートのプールを担うもの。無ければ空）。 */
  launchQuotaSources(route: RouteKey): QuotaSource[];
  /**
   * `t3 thread start` の起動経路。**サービス（`MochiyaOrchestratorService.dispatch_task`）が予約・残量・同時実行・課金を評価し、
   * 起動ごとの記録（`launchQuotaSources` が返すソースの `bindLaunchObservation`）を渡した起動だけを受け付ける**（AO-016 R4-2）。
   * 記録の無い直接の `launch()` は、プローブも外部プロセス起動もせず `launch-not-evaluated` で事前拒否する。
   */
  agentRunner: AgentRunner;
  /** MCP `submit_catalog_snapshot` の本体。 */
  catalogSubmission: CatalogSubmissionPort;
  /** `--catalog <file>` を読み込む。失敗しても例外にせず固定理由コードを返す。 */
  loadCatalogFile(path: string): CatalogLoadResult;
  /** 0 トークンのプローブを（最小間隔内なら再実行せず）実行し、診断用の入力を返す。 */
  diagnose(): Promise<LiveDiagnostics>;
}

// ---------------------------------------------------------------------------
// 課金根拠・使用量のプローブ
// ---------------------------------------------------------------------------

interface ProbeOutcome {
  /** 使用量スナップショット（invalid を含む）。空なら取得できていない。 */
  snapshots: PoolSnapshot[];
  /** プール ID → 課金根拠。 */
  billing: Map<string, BillingEvidence>;
}

interface LiveProbe {
  readonly kind: LiveProviderKind;
  readonly providerInstanceId: string;
  readonly poolIds: readonly string[];
  readonly sourceId: string;
  readonly instanceKey: string;
  run(): Promise<ProbeOutcome>;
}

interface ProbeState {
  lastAttemptAt: number | null;
  outcome: ProbeOutcome | null;
  inflight: Promise<void> | null;
  /** 実行が完了するたびに増える観測の世代（キャッシュを返すだけでは増えない）。 */
  generation: number;
  consecutiveFailures: number;
  lastFailureAt: number | null;
}

function unknownBilling(now: Date, label: string): BillingEvidence {
  return { class: 'unknown', verifiedAt: now.toISOString(), evidence: [label] };
}

/** 取得できなかったプローブの結果（スナップショットなし・全プール課金 unknown）。 */
function failedOutcome(probe: LiveProbe, now: Date, label: string): ProbeOutcome {
  return { snapshots: [], billing: new Map(probe.poolIds.map((poolId) => [poolId, unknownBilling(now, label)] as const)) };
}

/** プローブ結果が取得成功か（スナップショットがあり、不正なものを含まない）。 */
function outcomeSucceeded(outcome: ProbeOutcome): boolean {
  return outcome.snapshots.length > 0 && outcome.snapshots.every((snap) => snap.schemaStatus !== 'invalid');
}

/**
 * 起動（attemptId）ごとの記録（`LiveProviderMonitor.bindLaunch` が作り、起動直前のガードが消費する）。起動の許可そのものは
 * サービスが発行した**起動トークン**（`LaunchTokenVerifier` が認めたものだけ）で、ここは評価された観測の世代と組にして保持する。
 */
interface LaunchRecord {
  /** サービスが予約を評価した観測の世代（プローブごと）。 */
  readonly generations: Map<LiveProbe, number>;
  /** サービスが発行した起動トークン（束縛: attemptId・予約・ルート。許可の確認・取消・停止・計画の失効を含む）。 */
  readonly token: LaunchToken;
}

/**
 * プローブの実行を最小間隔で間引き、観測（結果と世代）を保持する。プローブの実行間隔・失敗バックオフ・観測の世代の
 * **唯一の正本**（サービス側の時計と二重管理しない: R2-1）。`QuotaSource` の取得と課金根拠の収集は同じ 1 回の実行を
 * 共有する（`claude -p /usage` 等を二重に起動しない）。キャッシュの再利用は、直近の実行開始からの経過（実際の観測時刻より
 * 前にはならない）が最小間隔未満のときだけ。
 */
class LiveProviderMonitor {
  readonly #probes: readonly LiveProbe[];
  readonly #now: () => Date;
  readonly #minIntervalMs: number;
  readonly #backoffSeconds: readonly number[];
  readonly #state = new Map<LiveProbe, ProbeState>();
  /**
   * 起動（attemptId）ごとの記録（R5-2 / R6-3）: サービスが予約を評価した観測の世代（他の起動の観測に隠されない: R3-1）と、サービスが
   * 発行した**起動トークン**の組。トークンは `#verifier` が認めたもの（発行元はサービスだけが持つ）に限り、外部プロセス起動の直前の
   * 同期ガードで原子的に消費される。
   */
  readonly #launchTokens = new Map<string, LaunchRecord>();
  readonly #verifier: LaunchTokenVerifier;

  constructor(
    probes: readonly LiveProbe[],
    now: () => Date,
    quota: Pick<PolicyConfig['quota'], 'minRefetchIntervalSeconds' | 'refetchFailureBackoffSeconds'>,
    verifier: LaunchTokenVerifier,
  ) {
    this.#probes = probes;
    this.#verifier = verifier;
    this.#now = now;
    this.#minIntervalMs = quota.minRefetchIntervalSeconds * 1000;
    this.#backoffSeconds = quota.refetchFailureBackoffSeconds;
    for (const probe of probes) {
      this.#state.set(probe, { lastAttemptAt: null, outcome: null, inflight: null, generation: 0, consecutiveFailures: 0, lastFailureAt: null });
    }
  }

  get probes(): readonly LiveProbe[] {
    return this.#probes;
  }

  /** プロバイダー（省略時は全体）のプローブを最小間隔を守って実行する。実行中のものには合流する。 */
  async ensure(providerInstanceId?: string): Promise<void> {
    const targets = this.#probes.filter((p) => providerInstanceId === undefined || p.providerInstanceId === providerInstanceId);
    await Promise.all(targets.map((probe) => this.ensureProbe(probe)));
  }

  #backoffMs(consecutiveFailures: number): number {
    const list = this.#backoffSeconds;
    return (list[Math.min(consecutiveFailures - 1, list.length - 1)] ?? list[list.length - 1] ?? 300) * 1000;
  }

  ensureProbe(probe: LiveProbe): Promise<void> {
    const state = this.#state.get(probe);
    if (state === undefined) return Promise.resolve();
    if (state.inflight !== null) return state.inflight;
    const nowMs = this.#now().getTime();
    if (state.lastAttemptAt !== null && nowMs - state.lastAttemptAt < this.#minIntervalMs) return Promise.resolve();
    if (state.consecutiveFailures > 0 && state.lastFailureAt !== null && nowMs < state.lastFailureAt + this.#backoffMs(state.consecutiveFailures)) return Promise.resolve();
    state.lastAttemptAt = nowMs;
    state.inflight = (async () => {
      let outcome: ProbeOutcome;
      try {
        outcome = await probe.run();
      } catch {
        // 例外の内容（メッセージ・stderr 由来の文字列）は保持しない
        outcome = failedOutcome(probe, this.#now(), 'probe-failed');
      } finally {
        state.inflight = null;
      }
      state.outcome = outcome;
      state.generation += 1;
      if (outcomeSucceeded(outcome)) {
        state.consecutiveFailures = 0;
        state.lastFailureAt = null;
      } else {
        state.consecutiveFailures += 1;
        state.lastFailureAt = this.#now().getTime();
      }
    })();
    return state.inflight;
  }

  /** プローブを（最小間隔・バックオフを守って）実行し、最新の観測と世代を消費側へ渡す。 */
  async observe(probe: LiveProbe): Promise<{ generation: number; outcome: ProbeOutcome | null }> {
    await this.ensureProbe(probe);
    const state = this.#state.get(probe);
    if (state === undefined) return { generation: 0, outcome: null };
    return { generation: state.generation, outcome: state.outcome };
  }

  outcome(probe: LiveProbe): ProbeOutcome | null {
    return this.#state.get(probe)?.outcome ?? null;
  }

  /** プローブの現在の観測世代（読むだけ。プローブは起動しない）。 */
  generationOf(probe: LiveProbe): number {
    return this.#state.get(probe)?.generation ?? 0;
  }

  /**
   * サービスが評価した起動を記録する。**サービスが発行した**起動トークン（`#verifier` が認める発行済み・未消費のもの）で、かつ
   * この `attemptId` に束縛されたものだけを受け付ける。呼出し元が作った関数・構造だけが同じ偽物・別の起動のトークン・消費済みの
   * トークンは記録せず（その起動は `launch-not-evaluated` で事前拒否される）、すでにある記録と**別の**トークンでの再記録は
   * 記録ごと破棄する（fail-closed。トークンの差し替えで起動させない）。
   */
  bindLaunch(attemptId: string, probe: LiveProbe, generation: number, token: unknown): void {
    const binding = this.#verifier.binding(token);
    if (binding === null || binding.attemptId !== attemptId) return;
    const existing = this.#launchTokens.get(attemptId);
    if (existing !== undefined && existing.token !== token) {
      this.#launchTokens.delete(attemptId);
      return;
    }
    const record: LaunchRecord = existing ?? { generations: new Map<LiveProbe, number>(), token: token as LaunchToken };
    record.generations.set(probe, generation);
    this.#launchTokens.set(attemptId, record);
  }

  unbindLaunch(attemptId: string): void {
    this.#launchTokens.delete(attemptId);
  }

  /** 起動の記録（無ければ undefined）。 */
  launchRecord(attemptId: string): LaunchRecord | undefined {
    return this.#launchTokens.get(attemptId);
  }

  /** 起動トークンの束縛（偽造・消費済みは null）。 */
  tokenBinding(record: LaunchRecord): ReturnType<LaunchTokenVerifier['binding']> {
    return this.#verifier.binding(record.token);
  }

  /** 起動許可の確認（許可なら null、撤回・消費済み・例外は理由コード）。 */
  tokenDenial(record: LaunchRecord): string | null {
    return this.#verifier.denial(record.token);
  }

  /**
   * 起動トークンを消費する（同期・原子的）。`record` が現在の記録と同一で、トークンが未消費のときだけ消費・破棄して true を返す。
   * すでに消費・破棄・差し替えされていれば false（同じ記録・許可で 2 回起動させない: R5-2 / R6-3）。
   */
  consumeLaunchToken(attemptId: string, record: LaunchRecord): boolean {
    if (this.#launchTokens.get(attemptId) !== record) return false;
    this.#launchTokens.delete(attemptId);
    return this.#verifier.consume(record.token);
  }

  /** プール単位の課金根拠。未取得なら null。 */
  billingForPool(poolId: string): BillingEvidence | null {
    for (const probe of this.#probes) {
      const evidence = this.outcome(probe)?.billing.get(poolId);
      if (evidence !== undefined) return evidence;
    }
    return null;
  }

  /** プロバイダー単位の課金根拠。全プールが確認済みなら最初の根拠、そうでなければ確認済みでない最初の根拠。未取得なら null。 */
  providerBilling(providerInstanceId: string, isVerified: (b: BillingEvidence) => boolean): BillingEvidence | null {
    const evidences: BillingEvidence[] = [];
    for (const probe of this.#probes) {
      if (probe.providerInstanceId !== providerInstanceId) continue;
      const outcome = this.outcome(probe);
      if (outcome === null) continue;
      for (const poolId of probe.poolIds) {
        const e = outcome.billing.get(poolId);
        if (e !== undefined) evidences.push(e);
      }
    }
    return evidences.find((e) => !isVerified(e)) ?? evidences[0] ?? null;
  }

  /** プールの最新スナップショット（観測時刻が最も新しいもの）。 */
  latestSnapshot(poolId: string): PoolSnapshot | null {
    let best: PoolSnapshot | null = null;
    for (const probe of this.#probes) {
      for (const snap of this.outcome(probe)?.snapshots ?? []) {
        if (snap.poolId === poolId && (best === null || Date.parse(snap.observedAt) > Date.parse(best.observedAt))) best = snap;
      }
    }
    return best;
  }

  hasPool(poolId: string): boolean {
    return this.#probes.some((p) => p.poolIds.includes(poolId));
  }

  probeOutcomeFailed(poolId: string): boolean {
    return this.#probes.some((p) => p.poolIds.includes(poolId) && this.outcome(p) !== null && (this.outcome(p)?.snapshots.length ?? 0) === 0);
  }
}

/**
 * プローブを `ObservingQuotaSource` として見せる。観測のキャッシュ・最小間隔・バックオフ・世代はモニターが一元管理し、
 * ここでは結果を返すだけ（取得できていなければ失敗にする。以前の良い値へは戻らない）。
 */
class MonitoredQuotaSource implements ObservingQuotaSource {
  readonly selfThrottled = true as const;
  readonly sourceId: string;
  readonly instanceKey: string;
  readonly poolIds: readonly string[];
  readonly #probe: LiveProbe;
  readonly #monitor: LiveProviderMonitor;

  constructor(probe: LiveProbe, monitor: LiveProviderMonitor) {
    this.sourceId = probe.sourceId;
    this.instanceKey = probe.instanceKey;
    this.poolIds = probe.poolIds;
    this.#probe = probe;
    this.#monitor = monitor;
  }

  async observe(): Promise<QuotaObservation> {
    const { generation, outcome } = await this.#monitor.observe(this.#probe);
    if (outcome === null || outcome.snapshots.length === 0) throw new Error('live probe produced no snapshot');
    return { generation, snapshots: outcome.snapshots };
  }

  async fetchSnapshots(): Promise<PoolSnapshot[]> {
    return (await this.observe()).snapshots;
  }

  bindLaunchObservation(attemptId: string, generation: number, token: LaunchToken): void {
    this.#monitor.bindLaunch(attemptId, this.#probe, generation, token);
  }

  unbindLaunchObservation(attemptId: string): void {
    this.#monitor.unbindLaunch(attemptId);
  }
}

/** 認証方式の否定・失敗を示す語。API キー系の判定でのみ使う（API キー言及＋否定は断定せず `null`）。 */
const AUTH_NEGATION = /\b(?:not|never|without|unauthenticated|logged out|failed|expired)\b|n't|^error\b/i;
/** API キー系の表記（`api_key` / `API key` / `apikey` / 環境変数名など）。 */
const API_KEY_MENTION = /api[ _-]?key/i;
/** ChatGPT への言及（矛盾検出用）。 */
const CHATGPT_MENTION = /chatgpt/i;
/**
 * ChatGPT 方式の成功を示す、既知の出力行（正規化後の行全体と大文字小文字を無視して完全一致）。
 * 前置・後置の付記（`(revoked)` / `as <メール>` / `.` など）は一致しない。
 */
const CODEX_CHATGPT_SUCCESS_LINES: readonly string[] = ['logged in using chatgpt'];

/** 出力を改行コードで分割し、各行を trim して空行を除く。 */
function normalizeOutputLines(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '');
}

/**
 * `codex login status` の出力からログイン方式を判定する（純粋関数。生の出力は保持しない）。
 *
 * 判定は出力全体に対する fail-closed の許可リスト方式:
 * - `chatgpt`: stdout と stderr のうち**一方だけ**が（正規化後に）空でない行をちょうど 1 行持ち、もう一方が空で、その行が
 *   既知の成功行（`Logged in using ChatGPT`）と完全一致するときだけ。実機の `codex login status` は成功行を stderr へ出す
 *   （2026-12-18 計測）ため、どちらの出力先も受け付ける。付記・追加行・両方への出力・未知の行が 1 つでもあれば `null`。
 * - `api-key`（従量課金側）: API キー系の表記があり、ChatGPT への言及も否定語も無いとき。
 * - それ以外（否定・矛盾・複数方式・未知の形式・空出力）はすべて `null`（= unknown。自動委譲しない）。
 *
 * **注意**: ここで許す出力形式は 2026-12-18 の実機計測（成功行 1 行が stderr、stdout は空）に基づく。CLI の更新で表記・出力先が
 * 変わった場合は `doctor --live` で再確認し、`CODEX_CHATGPT_SUCCESS_LINES` を更新すること（更新までは `null` に倒れて自動委譲されない）。
 */
export function parseCodexAuthMethod(stdout: string, stderr: string): 'chatgpt' | 'api-key' | null {
  const out = normalizeOutputLines(stdout);
  const err = normalizeOutputLines(stderr);
  const all = [...out, ...err];
  if (all.length === 0) return null;
  if (all.some((line) => API_KEY_MENTION.test(line))) {
    if (all.some((line) => CHATGPT_MENTION.test(line) || AUTH_NEGATION.test(line))) return null;
    return 'api-key';
  }
  // 成功行は stdout / stderr のどちらか一方に 1 行だけ（もう一方は空）。両方への出力・複数行は未知の形式として拒否する。
  if (all.length !== 1) return null;
  const line = all[0] ?? '';
  return CODEX_CHATGPT_SUCCESS_LINES.includes(line.toLowerCase()) ? 'chatgpt' : null;
}

/** `codex login status`（0 トークン）の結果からログイン方式だけを取り出す。出力の生文字列は保持しない。 */
async function detectCodexAuthMethod(
  runner: ProcessRunner,
  command: string,
  env: Record<string, string | undefined> | undefined,
): Promise<string | null> {
  try {
    const result = await runner.run(command, ['login', 'status'], {
      timeoutMs: 15_000,
      maxOutputBytes: 64 * 1024,
      ...(env === undefined ? {} : { env }),
    });
    if (result.timedOut || result.truncated || result.exitCode !== 0) return null;
    return parseCodexAuthMethod(result.stdout, result.stderr);
  } catch {
    return null;
  }
}

/**
 * プラン識別子（Codex `planType` / Claude `subscriptionType`）の不可逆ハッシュ。生の値は永続化・出力しない。
 * 用途は「前回と同じプランか」の等値比較（プラン変更検出）だけなので、固定プレフィックス付き SHA-256 の先頭 128 bit を使う。
 * 同じ入力は常に同じ出力になる（プロセスをまたいで安定）。
 */
export function hashPlanIdentity(value: string): string {
  return `plan_${createHash('sha256').update(`mochiya:plan-identity:v1\0${value}`, 'utf8').digest('hex').slice(0, 32)}`;
}

/**
 * アダプターが固定で付ける窓 ID（外部入力ではない）。Claude: `session` / `weekly_all`、Codex: `primary` / `secondary`、
 * Antigravity: `five_hour` / `weekly`。
 */
const ADAPTER_FIXED_WINDOW_IDS: readonly string[] = ['session', 'weekly_all', 'primary', 'secondary', 'five_hour', 'weekly'];
/** 既にアダプターが不可逆ハッシュへ写した窓 ID（Codex 追加枠 `win_<32 hex>` / Claude 未登録のモデル固有枠 `weekly_scoped:h<16 hex>`）。 */
const HASHED_WINDOW_ID = /^(?:win_[0-9a-f]{32}|weekly_scoped:h[0-9a-f]{16})$/;

/** 永続化してよい窓 ID の許可リスト: 設定（必須窓・スコープ別名）とアダプター固定の ID。それ以外は不可逆ハッシュへ写す。 */
export function allowedWindowIds(models: ModelsConfig): ReadonlySet<string> {
  const ids = new Set<string>(ADAPTER_FIXED_WINDOW_IDS);
  for (const pool of models.pools) for (const id of pool.requiredWindowIds) ids.add(id);
  for (const alias of models.scopeAliases) ids.add(`weekly_scoped:${alias.scopeDisplayName.trim().toLowerCase()}`);
  return ids;
}

/**
 * プローブ出力を永続化境界の手前で無害化する（AO-016 R1-6 / R2-2）。
 * - `observedPlanIdentity`（外部のプラン種別）は不可逆ハッシュへ置き換える。
 * - 窓 ID は、設定・アダプター固定の許可リストか既に不可逆なハッシュ形式のものだけをそのまま通し、それ以外（外部由来の
 *   可能性がある値）は `win_<32 hex>` へ写す。ハッシュは決定的なので同じ窓は同じ ID で追跡できる。
 * それ以外のフィールド（`poolId` / `appliesToModels` は設定由来、`errors` は各アダプターが固定文言だけを返す）は変更しない。
 */
export function sanitizeSnapshots(snapshots: PoolSnapshot[], allowed: ReadonlySet<string>): PoolSnapshot[] {
  return snapshots.map((snap) => ({
    ...snap,
    observedPlanIdentity: snap.observedPlanIdentity === null ? null : hashPlanIdentity(snap.observedPlanIdentity),
    windows: snap.windows.map((w) => (allowed.has(w.windowId) || HASHED_WINDOW_ID.test(w.windowId) ? w : { ...w, windowId: hashWindowIdentity(w.windowId) })),
  }));
}

interface ProbeFactoryContext {
  runner: ProcessRunner;
  resolve(binary: string): string | null;
  env: Record<string, string | undefined> | undefined;
  now: () => Date;
  models: ModelsConfig;
  authTypes: Readonly<Record<string, string>>;
}

/** `models.yaml` の bindings からプローブを構成する。プール ID は設定のみから取る（コアへ埋め込まない）。 */
function buildProbes(ctx: ProbeFactoryContext, kinds: Readonly<Record<string, LiveProviderKind>>): LiveProbe[] {
  const probes: LiveProbe[] = [];
  const byProvider = new Map<string, ModelsConfig['bindings']>();
  for (const binding of ctx.models.bindings) {
    const list = byProvider.get(binding.match.providerInstanceId) ?? [];
    byProvider.set(binding.match.providerInstanceId, [...list, binding]);
  }
  const windowAllowList = allowedWindowIds(ctx.models);
  const missingBinary = (poolIds: readonly string[]): ProbeOutcome => {
    const now = ctx.now();
    return { snapshots: [], billing: new Map(poolIds.map((poolId) => [poolId, unknownBilling(now, 'binary-not-found')] as const)) };
  };

  for (const [providerInstanceId, bindings] of byProvider) {
    const kind = Object.hasOwn(kinds, providerInstanceId) ? kinds[providerInstanceId] : undefined;
    if (kind === undefined) continue;
    const binary = BINARY_NAMES[kind];

    if (kind === 'antigravity') {
      const groups: Array<{ groupName: string; poolId: string; billingAttested: boolean }> = [];
      for (const b of bindings) {
        const groupName = b.match.quotaGroup;
        if (groupName === undefined) continue;
        // スキーマが「quotaGroup ↔ accountPoolId は 1 対 1」を保証するので、同じ組の binding は同一グループの重複記述。
        // 申告は、そのグループを書いた binding のすべてが明示しているときだけ有効（一部だけの申告を全体へ広げない）。
        const existing = groups.find((g) => g.groupName === groupName && g.poolId === b.accountPoolId);
        if (existing !== undefined) {
          existing.billingAttested = existing.billingAttested && b.billingAttestation === 'subscription-no-overflow';
          continue;
        }
        if (groups.some((g) => g.groupName === groupName || g.poolId === b.accountPoolId)) continue;
        groups.push({ groupName, poolId: b.accountPoolId, billingAttested: b.billingAttestation === 'subscription-no-overflow' });
      }
      if (groups.length === 0) continue;
      const poolIds = groups.map((g) => g.poolId);
      probes.push({
        kind,
        providerInstanceId,
        poolIds,
        sourceId: SOURCE_IDS[kind],
        instanceKey: [...poolIds].sort().join(','),
        async run() {
          const command = ctx.resolve(binary);
          if (command === null) return missingBinary(poolIds);
          // 明示指定が無ければ `agy login --status`（0 トークン）で確認する。確認できなければ null（unknown）。
          const authType = (Object.hasOwn(ctx.authTypes, providerInstanceId) ? ctx.authTypes[providerInstanceId] : undefined) ?? (await detectAntigravityAuthType(ctx.runner, command, ctx.env));
          const source = new AntigravityQuotaSource({
            runner: ctx.runner,
            groups,
            command,
            authType,
            now: ctx.now,
            ...(ctx.env === undefined ? {} : { env: ctx.env }),
          });
          const snapshots = sanitizeSnapshots(await source.fetchSnapshots(), windowAllowList);
          const now = ctx.now();
          return {
            snapshots,
            billing: new Map(poolIds.map((poolId) => [poolId, source.getBillingEvidence(poolId) ?? unknownBilling(now, 'billing-not-observed')] as const)),
          };
        },
      });
      continue;
    }

    const poolIds = [...new Set(bindings.filter((b) => b.match.quotaGroup === undefined).map((b) => b.accountPoolId))];
    for (const poolId of poolIds) {
      const base = { kind, providerInstanceId, poolIds: [poolId], sourceId: SOURCE_IDS[kind], instanceKey: poolId } as const;
      if (kind === 'claude') {
        const scopeAliases: Record<string, readonly string[]> = {};
        for (const alias of ctx.models.scopeAliases) {
          if (alias.providerInstanceId === providerInstanceId) scopeAliases[alias.scopeDisplayName] = alias.modelIds;
        }
        probes.push({
          ...base,
          async run() {
            const command = ctx.resolve(binary);
            if (command === null) return missingBinary([poolId]);
            const source = new ClaudeQuotaSource({
              runner: ctx.runner,
              poolId,
              command,
              checkAuthStatus: true,
              scopeAliases,
              now: ctx.now,
              ...(ctx.env === undefined ? {} : { env: ctx.env }),
            });
            const snapshots = sanitizeSnapshots(await source.fetchSnapshots(), windowAllowList);
            return { snapshots, billing: new Map([[poolId, source.getBillingEvidence() ?? unknownBilling(ctx.now(), 'billing-not-observed')]]) };
          },
        });
      } else {
        probes.push({
          ...base,
          async run() {
            const command = ctx.resolve(binary);
            if (command === null) return missingBinary([poolId]);
            const authMethod = await detectCodexAuthMethod(ctx.runner, command, ctx.env);
            const source = new CodexQuotaSource({
              runner: ctx.runner,
              poolId,
              command,
              authMethod,
              now: ctx.now,
              ...(ctx.env === undefined ? {} : { env: ctx.env }),
            });
            const snapshots = sanitizeSnapshots(await source.fetchSnapshots(), windowAllowList);
            return { snapshots, billing: new Map([[poolId, source.getBillingEvidence() ?? unknownBilling(ctx.now(), 'billing-not-observed')]]) };
          },
        });
      }
    }
  }
  return probes;
}

// ---------------------------------------------------------------------------
// ルートの導出
// ---------------------------------------------------------------------------

/** カタログ中のモデルの推論強度オプション（enum のみ）。複数 ID があれば `DEFAULT_EFFORT_OPTION_IDS` の順に最初のもの。 */
function effortOption(live: LiveCatalog, providerInstanceId: string, modelId: string): { id: string; values: readonly string[] } | null {
  const model = live.providers.find((p) => p.providerInstanceId === providerInstanceId)?.models.find((m) => m.id === modelId);
  for (const id of DEFAULT_EFFORT_OPTION_IDS) {
    const def = model?.options?.find((o) => o.id === id);
    if (def !== undefined && def.type === 'enum') return { id: def.id, values: def.values };
  }
  return null;
}

// ---------------------------------------------------------------------------
// コンテキスト
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** ストレージを持たないライブ構成の中核（`createLiveRuntime` と `doctor --live` が共用する）。 */
export function createLiveContext(options: LiveContextOptions): LiveContext {
  const { policy, models } = options;
  const now = options.now ?? (() => new Date());
  const runner = options.runner ?? new SafeProcessRunner();
  const resolver = options.resolver ?? new PlatformBinaryResolver(options.env === undefined ? {} : { deps: { env: options.env } });
  const kinds = options.providerKinds ?? DEFAULT_PROVIDER_KINDS;
  const driverKinds = options.driverKinds ?? DEFAULT_DRIVER_KINDS;
  const maxAgeSeconds = policy.quota.maxAgeSeconds;
  const policyView = { allowPaidApi: policy.allowPaidApi, quota: { maxAgeSeconds } };

  const store = new CatalogSnapshotStore();
  const probes = buildProbes(
    { runner, resolve: (binary) => resolver.resolve(binary, options.env), env: options.env, now, models, authTypes: options.authTypes ?? {} },
    kinds,
  );
  const monitor = new LiveProviderMonitor(probes, now, policy.quota, options.launchTokenVerifier ?? createLaunchTokenIssuer().verifier);
  const quotaSources = probes.map((p) => new MonitoredQuotaSource(p, monitor));
  let catalogLoad: CatalogLoadResult | null = null;

  const isVerified = (b: BillingEvidence): boolean => isSubscriptionVerified(b, policyView, now());
  const providerVerified = (providerInstanceId: string): boolean => {
    const b = monitor.providerBilling(providerInstanceId, isVerified);
    return b !== null && isVerified(b);
  };
  /**
   * スナップショットの `driverKind` が、プロバイダーインスタンスに結び付けたアダプター種別と一致するか（R1-4）。
   * 不一致・未知は false（課金根拠はアダプター種別ごとの証拠なので、別ドライバーのインスタンスへ当てはめない）。
   */
  const driverMatches = (provider: SnapshotProvider): boolean => {
    const expected = Object.hasOwn(kinds, provider.providerInstanceId) ? kinds[provider.providerInstanceId] : undefined;
    const actual = Object.hasOwn(driverKinds, provider.driverKind) ? driverKinds[provider.driverKind] : undefined;
    return expected !== undefined && actual === expected;
  };
  const liveCatalogOf = (snapshot: CapabilitiesSnapshot): LiveCatalog =>
    snapshotToLiveCatalog(snapshot, (providerInstanceId) => {
      const provider = snapshot.providers.find((p) => p.providerInstanceId === providerInstanceId);
      return provider !== undefined && driverMatches(provider) && providerVerified(providerInstanceId);
    });

  const routeBilling = (providerInstanceId: string, modelId: string): BillingEvidence => {
    const poolId = resolvePoolId(models, providerInstanceId, modelId);
    return (poolId === null ? null : monitor.billingForPool(poolId)) ?? unknownBilling(now(), 'billing-not-collected');
  };

  const deriveRoutes = (snapshot: CapabilitiesSnapshot): RouterRoute[] => {
    const live = liveCatalogOf(snapshot);
    const catalogVersion = `t3-capabilities@${snapshot.capturedAt}`;
    const routes: RouterRoute[] = [];
    for (const p of models.profiles) {
      const effort = effortOption(live, p.providerInstanceId, p.modelId);
      if (effort === null) continue; // 推論強度オプションが無いモデルは起動ゲート（effort-option-required）を通れない
      const binding = resolvePoolId(models, p.providerInstanceId, p.modelId);
      for (const level of policy.routing.autoEffortLevels) {
        if (!effort.values.includes(level)) continue;
        const providerOptions = { [effort.id]: level };
        if (!validateRouteAgainstCatalog(live, { providerInstanceId: p.providerInstanceId, modelId: p.modelId }, providerOptions).ok) continue;
        const key: RouteKey = { providerInstanceId: p.providerInstanceId, modelId: p.modelId, reasoningEffort: level };
        routes.push({
          routeId: displayRouteId(key),
          ...key,
          providerOptions,
          usagePool: { accountPoolId: binding, modelScopedPoolIds: [] },
          billing: routeBilling(p.providerInstanceId, p.modelId),
          allowedInvocations: models.routes.defaults.allowedInvocations,
          profile: { tier: p.tier, capabilities: p.capabilities, suitabilityPriors: p.suitabilityPriors, providerInstanceId: p.providerInstanceId },
          ...(p.modelFamilyKey === undefined ? {} : { modelFamilyKey: p.modelFamilyKey }),
          catalogVersion,
          availability: { inLiveCatalog: true, providerEnabled: true, authenticated: true, optionValuesSupported: true },
        });
      }
    }
    return routes;
  };

  const catalogProvider: RouteCatalogProvider = {
    async getCatalog(): Promise<RouteCatalogSnapshot> {
      if (store.current(now(), maxAgeSeconds) === null) return options.offlineCatalog(models, policy);
      await monitor.ensure();
      // R1-2: プローブの await の間にスナップショットが鮮度切れ・差し替えになり得るため、await の後で読み直す
      const snapshot = store.current(now(), maxAgeSeconds);
      if (snapshot === null) return options.offlineCatalog(models, policy);
      return { catalogVersion: `t3-capabilities@${snapshot.capturedAt}`, routes: deriveRoutes(snapshot), runtimeModes: [] };
    },
  };

  const adapter = new T3ThreadAdapter({
    runner,
    resolver,
    policy: policyView,
    now,
    // R3-1: 起動経路（`T3AgentRunner`）は凍結済みカタログを渡すのでここは通らない。保持中のスナップショットを読むだけで、
    // プローブ・再取得はしない（起動経路ではサービスが先に観測・評価し、`freezeLaunch` はプローブしない: R4-2）。
    catalogSource: () => {
      const snapshot = store.current(now(), maxAgeSeconds);
      if (snapshot === null) throw new Error('catalog-missing');
      return liveCatalogOf(snapshot);
    },
  });

  /** 使用量の観測が起動に使える鮮度か。同じ基準（最小再取得間隔・最大の古さの小さい方）を最終検証と起動直前の確認で使う。 */
  const quotaFreshForLaunch = (quota: PoolSnapshot, at: Date): boolean => {
    if (quota.schemaStatus !== 'ok' || quota.windows.length === 0) return false;
    const age = at.getTime() - Date.parse(quota.observedAt);
    return age >= 0 && age <= Math.min(policy.quota.minRefetchIntervalSeconds, maxAgeSeconds) * 1000;
  };

  /**
   * 起動の最終検証と凍結（R1-2 / R1-1 / R2-1 / R3-1 / R4-1 / R4-2）。`T3AgentRunner` が外部プロセスを起動する前の**最後の**
   * 検証で、スナップショットの鮮度・ルートの存在・ドライバー種別・使用量観測の有効性と鮮度・課金根拠を読み直す。
   * 満たさなければ起動前確定拒否（予約・スロットは呼び出し側が解放する）。以前の良い値へはフォールバックしない。
   *
   * **サービスが評価した起動の記録（`bindLaunchObservation`）が必須**（R4-2）。記録が無い起動（サービスを介さない直接利用）は、
   * 予約・残量・同時実行・課金の評価を誰も行っていないので、プローブも外部プロセス起動もせず `launch-not-evaluated` で
   * 事前拒否する。`quotaFreshForLaunch` は観測の形式と鮮度だけを見る（残量の十分さはサービスの予約が評価する）。
   *
   * 通過したら、その時点のスナップショット・カタログ・課金根拠・使用量観測・観測の世代を**凍結**して返す。以降
   * （`admitRoute` / カタログ照合 / バイナリ解決 / 外部プロセス起動）はこの凍結値だけを読み、プローブも
   * `monitor.ensure()` も呼ばない。外部プロセスを起動する直前に `assertUnchanged` を（await なしで）呼び、
   * 世代・スナップショット・鮮度が検証時から変わっていれば、またサービスの起動許可が撤回されていれば事前拒否する。
   *
   * 観測の世代の基準は、サービスが予約を評価した世代（起動ごとの記録）。
   */
  const freezeLaunch = async (request: AgentLaunchRequest): Promise<FrozenLaunch> => {
    const route = request.route;
    // R4-2 / R5-2 / R6-3: サービスが発行した起動トークン（評価した世代 + 起動許可）が無ければ、プローブも起動もせず拒否する。
    // トークンは構成ルートの発行元が作ったものだけを認め（偽造・消費済みは null）、この起動（attemptId・ルート）に束縛されていなければならない。
    const record = monitor.launchRecord(request.attemptId);
    if (record === undefined) throw new T3AdapterRejectedError('launch-not-evaluated', true);
    const binding = monitor.tokenBinding(record);
    if (binding === null || binding.attemptId !== request.attemptId || binding.routeId !== canonicalRouteId(route)) {
      throw new T3AdapterRejectedError('launch-not-evaluated', true);
    }
    const bound = record.generations;
    // R4-1: サービスの起動許可（取消・停止・計画の失効の撤回を含む）。ここから外部プロセス起動まで await を挟まない
    // （プローブ・再取得・待機をしない）。外部プロセス起動の直前にも `assertUnchanged` で再確認する。
    /** 起動許可が撤回されているか。確認が例外を投げたら撤回扱い（fail-closed）。 */
    const revoked = (): boolean => {
      try {
        return monitor.tokenDenial(record) !== null;
      } catch {
        return true;
      }
    };
    if (revoked()) throw new T3AdapterRejectedError('launch-revoked', true);
    const at = now();
    const snapshot = store.current(at, maxAgeSeconds);
    if (snapshot === null) throw new T3AdapterRejectedError('catalog-missing', true);
    const provider = snapshot.providers.find((p) => p.providerInstanceId === route.providerInstanceId);
    if (provider === undefined || !provider.enabled) throw new T3AdapterRejectedError('provider-unavailable', true);
    if (!driverMatches(provider)) throw new T3AdapterRejectedError('driver-kind-mismatch', true);
    const model = provider.models.find((m) => m.id === route.modelId);
    const effort = model === undefined ? undefined : model.options.find((o) => DEFAULT_EFFORT_OPTION_IDS.includes(o.id) && o.type === 'enum' && o.values.includes(route.reasoningEffort));
    if (model === undefined || effort === undefined) throw new T3AdapterRejectedError('route-not-in-snapshot', true);
    const poolId = resolvePoolId(models, route.providerInstanceId, route.modelId);
    const quota = poolId === null ? null : monitor.latestSnapshot(poolId);
    if (poolId === null || quota === null || !quotaFreshForLaunch(quota, at)) throw new T3AdapterRejectedError('quota-unverified', true);

    // R3-1: 起動に関わる全プローブ（このプールを担うもの・このプロバイダーの課金根拠を出すもの）の世代の基準を固定する。
    const relevant = monitor.probes.filter((p) => p.poolIds.includes(poolId) || p.providerInstanceId === route.providerInstanceId);
    const baseline = new Map<LiveProbe, number>();
    for (const probe of relevant) {
      const current = monitor.generationOf(probe);
      const evaluated = bound.get(probe);
      // サービスが評価した世代より新しい観測が既にある: その観測では予約を評価していない
      if (evaluated !== undefined && evaluated !== current) throw new T3AdapterRejectedError('quota-observation-changed', true);
      baseline.set(probe, evaluated ?? current);
    }
    const billing = routeBilling(route.providerInstanceId, route.modelId);
    const catalog = liveCatalogOf(snapshot);

    return {
      billing,
      catalog,
      assertUnchanged: (): void => {
        // R5-2 / R6-3: この起動の記録が消費済み・破棄・差し替えされていれば（並行する別の launch が先に消費した等）、評価済みではない
        if (monitor.launchRecord(request.attemptId) !== record || monitor.tokenBinding(record) === null) throw new T3AdapterRejectedError('launch-not-evaluated', true);
        // R4-1: 外部プロセス起動の直前（await なし）に、サービスの起動許可が撤回されていないか確認する
        if (revoked()) throw new T3AdapterRejectedError('launch-revoked', true);
        const nowAt = now();
        // スナップショットが差し替わった・鮮度が切れた
        const current = store.current(nowAt, maxAgeSeconds);
        if (current === null) throw new T3AdapterRejectedError('catalog-missing', true);
        if (current !== snapshot) throw new T3AdapterRejectedError('catalog-changed', true);
        // 検証後に（並行する呼び出し等が）新しい観測を得た
        for (const [probe, generation] of baseline) {
          if (monitor.generationOf(probe) !== generation) throw new T3AdapterRejectedError('quota-observation-changed', true);
        }
        // この瞬間の now() で、検証に使った使用量観測・課金根拠がまだ鮮度内か（バイナリ解決等で時計が進んだ分も含む）
        if (!quotaFreshForLaunch(quota, nowAt)) throw new T3AdapterRejectedError('quota-observation-stale', true);
        const billingReason = billingRejectReason(billing, policyView, nowAt);
        if (billingReason !== null) throw new T3AdapterRejectedError(billingReason, true);
        // R5-2: 最後に起動トークンを原子的に消費する（この直後の外部プロセス起動まで await はない）。同じ記録・許可での
        // 2 回目の起動、トークンの破棄・再発行後の起動はここで事前拒否される。
        if (!monitor.consumeLaunchToken(request.attemptId, record)) throw new T3AdapterRejectedError('launch-not-evaluated', true);
      },
    };
  };
  const agentRunner = new T3AgentRunner({
    adapter,
    project: options.repoRoot,
    now,
    freezeLaunch,
  });

  const accept = (): { now: Date; maxAgeSeconds: number } => ({ now: now(), maxAgeSeconds });

  return {
    store,
    catalogProvider,
    quotaSources,
    launchQuotaSources(route: RouteKey): QuotaSource[] {
      const poolId = resolvePoolId(models, route.providerInstanceId, route.modelId);
      return poolId === null ? [] : quotaSources.filter((source) => source.poolIds.includes(poolId));
    },
    agentRunner,
    catalogSubmission: { submit: (args) => submitCatalogSnapshot(store, args, accept()) },

    loadCatalogFile(path: string): CatalogLoadResult {
      let text: string;
      let mtime: Date;
      try {
        const st = statSync(path);
        if (!st.isFile() || st.size > MAX_CATALOG_FILE_BYTES) return (catalogLoad = { ok: false, reason: 'catalog-file-invalid' });
        text = readFileSync(path, 'utf8');
        mtime = st.mtime;
      } catch {
        return (catalogLoad = { ok: false, reason: 'catalog-file-unreadable' });
      }
      let value: unknown;
      try {
        value = JSON.parse(text);
      } catch {
        return (catalogLoad = { ok: false, reason: 'catalog-file-invalid' });
      }
      // `{ capabilities, capturedAt? }` の包みか、`orchestrator_capabilities` の出力そのもの。取得時刻は、
      // 包みの `capturedAt`（省略可）とファイル更新時刻のうち古い方（どちらも無ければ更新時刻）。未来のものは拒否する。
      // 包み形式で `capturedAt` を省略したときに「今」を採用して鮮度チェックを素通りさせない（R1-5）。
      const enveloped = isRecord(value) && Object.hasOwn(value, 'capabilities');
      const declared = enveloped ? (value as Record<string, unknown>).capturedAt : undefined;
      if (declared !== undefined && typeof declared !== 'string') return (catalogLoad = { ok: false, reason: 'catalog-file-invalid' });
      const at = now();
      if (mtime.getTime() > at.getTime()) return (catalogLoad = { ok: false, reason: 'captured-at-in-future' });
      let capturedAt: string | Date = mtime;
      if (declared !== undefined) {
        const declaredMs = Date.parse(declared);
        // 形式不正は `store.submit` が `captured-at-invalid` で拒否する（宣言値をそのまま渡す）
        // 未来の宣言値は更新時刻で隠さず、そのまま渡して `captured-at-in-future` で拒否させる
        capturedAt = Number.isFinite(declaredMs) && declaredMs > mtime.getTime() && declaredMs <= at.getTime() ? mtime : declared;
      }
      const result = store.submit(enveloped ? (value as Record<string, unknown>).capabilities : value, capturedAt, accept());
      return (catalogLoad = result);
    },

    async diagnose(): Promise<LiveDiagnostics> {
      await monitor.ensure();
      const at = now();
      const latest = store.latest();
      const snapshot = store.current(at, maxAgeSeconds);

      let catalog: DoctorLiveInput['catalog'];
      if (snapshot !== null) {
        catalog = {
          status: 'fresh',
          capturedAt: snapshot.capturedAt,
          ageSeconds: Math.round((at.getTime() - Date.parse(snapshot.capturedAt)) / 1000),
          providerCount: snapshot.providers.length,
          enabledProviderCount: snapshot.providers.filter((p) => p.enabled).length,
        };
      } else if (latest !== null && !isSnapshotFresh(latest, at, maxAgeSeconds)) {
        catalog = { status: 'stale', reason: 'snapshot-stale' };
      } else {
        catalog = { status: 'missing', reason: catalogLoad !== null && !catalogLoad.ok ? catalogLoad.reason : 'no-snapshot-submitted' };
      }

      const quota: DoctorLiveInput['quota'] = models.pools.map((pool) => {
        if (!monitor.hasPool(pool.id)) return { poolId: pool.id, status: 'unknown' as const, reason: 'no-source' };
        const snap = monitor.latestSnapshot(pool.id);
        if (snap === null) return { poolId: pool.id, status: 'unknown' as const, reason: monitor.probeOutcomeFailed(pool.id) ? 'probe-failed' : 'not-fetched' };
        if (snap.schemaStatus !== 'ok' || snap.windows.length === 0) return { poolId: pool.id, status: 'unknown' as const, reason: 'snapshot-invalid' };
        const age = at.getTime() - Date.parse(snap.observedAt);
        if (!(age >= 0 && age <= maxAgeSeconds * 1000)) return { poolId: pool.id, status: 'unknown' as const, reason: 'stale' };
        return { poolId: pool.id, status: 'fresh' as const, reason: 'ok' };
      });

      const billingEvidence = [...new Set(probes.map((p) => p.providerInstanceId))].flatMap((providerInstanceId) => {
        const billing = monitor.providerBilling(providerInstanceId, isVerified);
        return billing === null ? [] : [{ routeId: providerInstanceId, billing }];
      });

      return {
        doctorCatalog:
          snapshot === null
            ? null
            : {
                catalogVersion: `t3-capabilities@${snapshot.capturedAt}`,
                models: snapshot.providers.filter((p) => p.enabled).flatMap((p) => p.models.map((m) => ({ providerInstanceId: p.providerInstanceId, modelId: m.id }))),
              },
        billingEvidence,
        live: { catalog, quota },
      };
    },
  };
}

// ---------------------------------------------------------------------------
// ランタイム
// ---------------------------------------------------------------------------

export interface LiveRuntimeOptions extends Omit<LiveContextOptions, 'policy' | 'models' | 'launchTokenVerifier'> {
  dbPath: string;
  policyPath: string;
  modelsPath: string;
  /** `--catalog <file>`（解決済みの絶対パス）。 */
  catalogPath?: string | null;
  /** テスト用: DB 内リースの取得オプション（pid・ホスト・生存確認）。 */
  writerLeaseOptions?: WriterLeaseOptions;
}

/**
 * 起動直後の再起動照合（`recoverOnRestart()`）の結果の要約（R8-2）。秘密値・自由文を含まない（件数と固定コードだけ）。
 * `skipped`: 起動可能ライターではない（照合しない）。`failed`: 照合を完了できなかった（意図・予約は変更されないか、保守的なまま）。
 * `done`: `releasedUnlaunched` は「外部起動の前にリースを失った旧ライターの、未起動と証明できた意図」を解放した件数、`outcomes` は
 * `lookup` による照合の結果（遷移先の状態ごとの件数）、`unknownOutcome` は人の判断が必要なまま残る件数（`report_result` で解決する）。
 */
export type StartupRecoverySummary =
  | { status: 'skipped'; reason: 'writer-lease-not-held' | 'no-persistent-db' }
  | { status: 'failed'; reason: 'writer-lease-lost' | 'recovery-error' }
  | {
      status: 'done';
      inspected: number;
      releasedUnlaunched: number;
      outcomes: Record<string, number>;
      unknownOutcome: number;
      haltedRuns: number;
    };

export interface LiveRuntime extends CliRuntime {
  catalogSubmission: CatalogSubmissionPort;
  /** `--catalog` の読込結果（未指定なら null）。 */
  catalogLoad: CatalogLoadResult | null;
  diagnose(): Promise<LiveDiagnostics>;
  /**
   * 起動可能ライターのリースの状態（R6）。`held`: このプロセスが DB の唯一の起動可能ライター。`not-held`: 別のプロセスが保持している
   * （または判定不能）ため、状態変更ツールは `writer-lease-held` で拒否され、外部起動しない。`not-required`: `:memory:` の DB。
   */
  writerLease?: { status: 'held' | 'not-required' } | { status: 'not-held'; denial: WriterLeaseDenial };
  /**
   * 起動可能ライターになれたとき、起動直後に 1 回だけ `recoverOnRestart()` で未解決の意図を照合する（R8-2。`mcp --live` / `run --live` が呼ぶ）。
   * 外部起動の前にリースを失った旧ライターの意図は、未起動と証明できれば解放され、タスクは再ディスパッチできる。起動は一切しない。
   * 失敗しても例外にせず（起動を止めない）、要約だけを返す。
   */
  recoverOnStartup?(): Promise<StartupRecoverySummary>;
}

/** `recoverOnRestart()` の結果を要約する（件数だけ。意図・attempt の識別子や照合の生の値は載せない）。 */
function summarizeRecovery(result: Awaited<ReturnType<MochiyaOrchestratorService['recoverOnRestart']>>): StartupRecoverySummary {
  const outcomes: Record<string, number> = {};
  for (const rec of result.reconciliations) {
    const to = typeof rec === 'object' && rec !== null ? (rec as { to?: unknown }).to : undefined;
    if (typeof to === 'string') outcomes[to] = (outcomes[to] ?? 0) + 1;
  }
  return {
    status: 'done',
    inspected: result.inspected,
    releasedUnlaunched: result.releasedUnlaunched.length,
    outcomes,
    unknownOutcome: outcomes['UNKNOWN_OUTCOME'] ?? 0,
    haltedRuns: result.haltedRuns.length,
  };
}

/** 実行時構成（`--live`）: SQLite + ライブカタログ（提出されたスナップショット）+ QuotaSource + `T3AgentRunner`。 */
export function createLiveRuntime(options: LiveRuntimeOptions): LiveRuntime {
  const policy = loadPolicyConfig(options.policyPath);
  const models = loadModelsConfig(options.modelsPath);
  // R6 / R7: ファイル DB では、外部起動できるサービスを DB ごとに 1 つに限る。リースは DB ファイル自身の 1 行（フェンス付き）で、
  // ストレージの生成時に取りに行く。取得できなくても起動は続ける（読み取りだけの縮退。そのストレージは一切書かない）。
  let storage: SqliteStorage | null = null;
  try {
    storage = new SqliteStorage({
      dbPath: options.dbPath,
      ...(dbNeedsWriterLease(options.dbPath) ? { writerLease: options.writerLeaseOptions ?? {} } : {}),
    });
    const db = storage;
    const writerLease: NonNullable<LiveRuntime['writerLease']> =
      db.writerLease.status === 'not-held'
        ? { status: 'not-held', denial: db.writerLease.denial }
        : { status: db.writerLease.status === 'held' ? 'held' : 'not-required' };
    const guard = writerLease.status === 'not-required' ? undefined : { isHeld: () => db.holdsWriterLease() };
    // R6-3: 起動トークンの発行元と検証器の対。発行元（minter）はサービスのコンストラクタにだけ渡し、検証器だけをライブ構成へ渡す。
    // どちらも `LiveRuntime` からは取り出せない（観測ソースの公開 API から許可を発行する手段を作らない）。
    const issuer = createLaunchTokenIssuer();
    const context = createLiveContext({ ...options, policy, models, launchTokenVerifier: issuer.verifier });
    const catalogLoad = options.catalogPath === undefined || options.catalogPath === null ? null : context.loadCatalogFile(options.catalogPath);
    const service = new MochiyaOrchestratorService({
      storage: db,
      policy,
      models,
      catalog: context.catalogProvider,
      runner: context.agentRunner,
      quotaSources: context.quotaSources,
      launchQuotaSources: (route) => context.launchQuotaSources(route),
      launchTokenIssuer: issuer.minter,
      ...(guard === undefined ? {} : { writerLease: guard }),
      ...(options.now === undefined ? {} : { now: options.now }),
    });
    return {
      service,
      close: () => db.close(),
      // 起動可能ライターでないプロセスは、カタログの提出も受け付けない（launch-capable でないので使い道がなく、他方と混同させない）
      catalogSubmission: { submit: (args) => (guard !== undefined && !guard.isHeld() ? { ok: false, reason: WRITER_LEASE_REFUSAL } : context.catalogSubmission.submit(args)) },
      catalogLoad,
      diagnose: () => context.diagnose(),
      writerLease,
      recoverOnStartup: async () => {
        if (writerLease.status === 'not-required') return { status: 'skipped', reason: 'no-persistent-db' };
        if (writerLease.status !== 'held') return { status: 'skipped', reason: 'writer-lease-not-held' };
        try {
          return summarizeRecovery(await service.recoverOnRestart());
        } catch (error) {
          return { status: 'failed', reason: error instanceof WriterLeaseLostError || error instanceof WriterLeaseHeldError ? 'writer-lease-lost' : 'recovery-error' };
        }
      },
    };
  } catch (error) {
    storage?.close();
    throw error;
  }
}
