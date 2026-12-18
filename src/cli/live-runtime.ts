/**
 * `--live` 実行時構成（AO-016）。既定の `createDefaultRuntime` は何も起動しない（全ルート catalog-missing）が、
 * 明示 opt-in の `--live` を付けたときだけ、次の 4 部品を組み立てて `MochiyaOrchestratorService` へ注入する。
 *
 * 1. **カタログ**: エージェントが渡した T3 `orchestrator_capabilities` スナップショット（メモリのみ・鮮度内）と
 *    `models.yaml` のプロファイルの積から、`validateRouteAgainstCatalog` を通るルートだけを作る。
 *    スナップショットが無い・鮮度切れ・不正なら全ルート catalog-missing（安全停止。エラーではない）。
 * 2. **課金根拠**: 各プロバイダーの 0 トークンの状態確認コマンド（`classify*Billing` 経由）の結果。
 *    `QuotaSource` の取得と同じ 1 回の実行から使用量スナップショットと課金根拠の両方を得る（二重起動しない）。
 *    同一プローブの再実行は最小 60 秒間隔。失敗・不明は `unknown`（自動委譲しない）。
 * 3. **QuotaSource**: `models.yaml` の bindings で束ねたプール ID（設定のみ。コアへ埋め込まない）で構成する。
 * 4. **AgentRunner**: `T3AgentRunner`（`t3 thread start` + 起動後の実行先照合）。プロジェクトはリポジトリルート。
 *
 * 外部プロセスはすべて注入された `ProcessRunner` / `BinaryResolver` を通す（テストはモックで検証する）。
 * 生のコマンド出力・生のカタログ JSON は保持・出力・永続化しない（課金区分と固定の根拠ラベルだけを使う）。
 */
import { readFileSync, statSync } from 'node:fs';
import { AntigravityQuotaSource, ANTIGRAVITY_SOURCE_ID } from '../adapters/antigravity/quota-source.ts';
import { ClaudeQuotaSource, CLAUDE_USAGE_SOURCE_ID } from '../adapters/claude/quota-source.ts';
import { CodexQuotaSource, CODEX_SOURCE_ID } from '../adapters/codex/quota-source.ts';
import { PlatformBinaryResolver } from '../adapters/platform/binary-resolver.ts';
import { SafeProcessRunner } from '../adapters/platform/process-runner.ts';
import { CatalogSnapshotStore, isSnapshotFresh, isSubscriptionVerified, snapshotToLiveCatalog, submitCatalogSnapshot } from '../adapters/t3/capabilities-snapshot.ts';
import type { CapabilitiesSnapshot, CapabilitiesSnapshotReason } from '../adapters/t3/capabilities-snapshot.ts';
import { validateRouteAgainstCatalog } from '../adapters/t3/catalog.ts';
import type { LiveCatalog } from '../adapters/t3/catalog.ts';
import { DEFAULT_EFFORT_OPTION_IDS, T3AgentRunner, T3ThreadAdapter } from '../adapters/t3/thread-adapter.ts';
import { loadModelsConfig, loadPolicyConfig } from '../core/config/loader.ts';
import type { AgentRunner, BinaryResolver, ProcessRunner, QuotaSource } from '../core/contracts/ports.ts';
import type { BillingEvidence, ModelsConfig, PolicyConfig, PoolSnapshot, RouteKey } from '../core/contracts/schemas.ts';
import { displayRouteId } from '../core/quota/cache.ts';
import type { RouterRoute } from '../core/router/router.ts';
import { MochiyaOrchestratorService } from '../mcp/service.ts';
import type { RouteCatalogProvider, RouteCatalogSnapshot } from '../mcp/service.ts';
import type { CatalogSubmissionPort } from '../mcp/stdio-server.ts';
import { SqliteStorage } from '../storage/index.ts';
import type { DoctorCatalog, DoctorLiveInput } from './doctor.ts';
import type { CliRuntime } from './index.ts';

// ---------------------------------------------------------------------------
// 定数・型
// ---------------------------------------------------------------------------

/** 課金根拠・使用量プローブの最小再実行間隔（秒）。 */
export const LIVE_PROBE_MIN_INTERVAL_SECONDS = 60;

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
  /**
   * 認証方式を 0 トークンで確認できないプロバイダー（Antigravity）の観測値（例: doctor 等で確認した認証方式）。
   * 未指定なら `subscription-verified` にならない（`unknown`）。
   */
  authTypes?: Readonly<Record<string, string>>;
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
}

function unknownBilling(now: Date, label: string): BillingEvidence {
  return { class: 'unknown', verifiedAt: now.toISOString(), evidence: [label] };
}

/** 取得できなかったプローブの結果（スナップショットなし・全プール課金 unknown）。 */
function failedOutcome(probe: LiveProbe, now: Date, label: string): ProbeOutcome {
  return { snapshots: [], billing: new Map(probe.poolIds.map((poolId) => [poolId, unknownBilling(now, label)] as const)) };
}

/**
 * プローブの実行を最小間隔（既定 60 秒）で間引いて結果を保持する。`QuotaSource` の取得と課金根拠の収集は
 * 同じ 1 回の実行を共有する（`claude -p /usage` 等を二重に起動しない）。
 */
class LiveProviderMonitor {
  readonly #probes: readonly LiveProbe[];
  readonly #now: () => Date;
  readonly #minIntervalMs: number;
  readonly #state = new Map<LiveProbe, ProbeState>();

  constructor(probes: readonly LiveProbe[], now: () => Date, minIntervalSeconds: number) {
    this.#probes = probes;
    this.#now = now;
    this.#minIntervalMs = minIntervalSeconds * 1000;
    for (const probe of probes) this.#state.set(probe, { lastAttemptAt: null, outcome: null, inflight: null });
  }

  get probes(): readonly LiveProbe[] {
    return this.#probes;
  }

  /** プロバイダー（省略時は全体）のプローブを最小間隔を守って実行する。実行中のものには合流する。 */
  async ensure(providerInstanceId?: string): Promise<void> {
    const targets = this.#probes.filter((p) => providerInstanceId === undefined || p.providerInstanceId === providerInstanceId);
    await Promise.all(targets.map((probe) => this.ensureProbe(probe)));
  }

  ensureProbe(probe: LiveProbe): Promise<void> {
    const state = this.#state.get(probe);
    if (state === undefined) return Promise.resolve();
    if (state.inflight !== null) return state.inflight;
    const nowMs = this.#now().getTime();
    if (state.lastAttemptAt !== null && nowMs - state.lastAttemptAt < this.#minIntervalMs) return Promise.resolve();
    state.lastAttemptAt = nowMs;
    state.inflight = (async () => {
      try {
        state.outcome = await probe.run();
      } catch {
        // 例外の内容（メッセージ・stderr 由来の文字列）は保持しない
        state.outcome = failedOutcome(probe, this.#now(), 'probe-failed');
      } finally {
        state.inflight = null;
      }
    })();
    return state.inflight;
  }

  outcome(probe: LiveProbe): ProbeOutcome | null {
    return this.#state.get(probe)?.outcome ?? null;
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

/** プローブを `QuotaSource` として見せる。使用量スナップショットはモニターの結果を返し、取得できていなければ失敗にする。 */
class MonitoredQuotaSource implements QuotaSource {
  readonly sourceId: string;
  readonly instanceKey: string;
  readonly #probe: LiveProbe;
  readonly #monitor: LiveProviderMonitor;

  constructor(probe: LiveProbe, monitor: LiveProviderMonitor) {
    this.sourceId = probe.sourceId;
    this.instanceKey = probe.instanceKey;
    this.#probe = probe;
    this.#monitor = monitor;
  }

  async fetchSnapshots(): Promise<PoolSnapshot[]> {
    await this.#monitor.ensureProbe(this.#probe);
    const outcome = this.#monitor.outcome(this.#probe);
    if (outcome === null || outcome.snapshots.length === 0) throw new Error('live probe produced no snapshot');
    return outcome.snapshots;
  }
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
    const text = `${result.stdout}\n${result.stderr}`.toLowerCase();
    // API キー系は従量課金側へ倒すため先に判定する
    if (/api[ -]?key/.test(text)) return 'api-key';
    if (/chatgpt/.test(text)) return 'chatgpt';
    return null;
  } catch {
    return null;
  }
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
  const missingBinary = (poolIds: readonly string[]): ProbeOutcome => {
    const now = ctx.now();
    return { snapshots: [], billing: new Map(poolIds.map((poolId) => [poolId, unknownBilling(now, 'binary-not-found')] as const)) };
  };

  for (const [providerInstanceId, bindings] of byProvider) {
    const kind = Object.hasOwn(kinds, providerInstanceId) ? kinds[providerInstanceId] : undefined;
    if (kind === undefined) continue;
    const binary = BINARY_NAMES[kind];

    if (kind === 'antigravity') {
      const groups: Array<{ groupName: string; poolId: string }> = [];
      for (const b of bindings) {
        const groupName = b.match.quotaGroup;
        if (groupName === undefined) continue;
        if (groups.some((g) => g.groupName === groupName || g.poolId === b.accountPoolId)) continue;
        groups.push({ groupName, poolId: b.accountPoolId });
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
          const source = new AntigravityQuotaSource({
            runner: ctx.runner,
            groups,
            command,
            authType: ctx.authTypes[providerInstanceId] ?? null,
            now: ctx.now,
            ...(ctx.env === undefined ? {} : { env: ctx.env }),
          });
          const snapshots = await source.fetchSnapshots();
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
            const snapshots = await source.fetchSnapshots();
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
            const snapshots = await source.fetchSnapshots();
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

/**
 * プロバイダーの使用量プールを一意に決める。バインディングがちょうど 1 件のときだけ確定する。
 * 複数（例: `quotaGroup` ごとに別プール）はモデルとの対応が設定に無く曖昧なため null（pool-unbound で除外）。
 */
function resolvePoolId(models: ModelsConfig, providerInstanceId: string): string | null {
  const bindings = models.bindings.filter((b) => b.match.providerInstanceId === providerInstanceId);
  return bindings.length === 1 ? (bindings[0]?.accountPoolId ?? null) : null;
}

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
  const maxAgeSeconds = policy.quota.maxAgeSeconds;
  const policyView = { allowPaidApi: policy.allowPaidApi, quota: { maxAgeSeconds } };

  const store = new CatalogSnapshotStore();
  const probes = buildProbes(
    { runner, resolve: (binary) => resolver.resolve(binary, options.env), env: options.env, now, models, authTypes: options.authTypes ?? {} },
    kinds,
  );
  const monitor = new LiveProviderMonitor(probes, now, LIVE_PROBE_MIN_INTERVAL_SECONDS);
  const quotaSources = probes.map((p) => new MonitoredQuotaSource(p, monitor));
  let catalogLoad: CatalogLoadResult | null = null;

  const isVerified = (b: BillingEvidence): boolean => isSubscriptionVerified(b, policyView, now());
  const providerVerified = (providerInstanceId: string): boolean => {
    const b = monitor.providerBilling(providerInstanceId, isVerified);
    return b !== null && isVerified(b);
  };
  const liveCatalogOf = (snapshot: CapabilitiesSnapshot): LiveCatalog => snapshotToLiveCatalog(snapshot, providerVerified);

  const routeBilling = (providerInstanceId: string): BillingEvidence => {
    const poolId = resolvePoolId(models, providerInstanceId);
    return (poolId === null ? null : monitor.billingForPool(poolId)) ?? unknownBilling(now(), 'billing-not-collected');
  };

  const deriveRoutes = (snapshot: CapabilitiesSnapshot): RouterRoute[] => {
    const live = liveCatalogOf(snapshot);
    const catalogVersion = `t3-capabilities@${snapshot.capturedAt}`;
    const routes: RouterRoute[] = [];
    for (const p of models.profiles) {
      const effort = effortOption(live, p.providerInstanceId, p.modelId);
      if (effort === null) continue; // 推論強度オプションが無いモデルは起動ゲート（effort-option-required）を通れない
      const binding = resolvePoolId(models, p.providerInstanceId);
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
          billing: routeBilling(p.providerInstanceId),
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
      const snapshot = store.current(now(), maxAgeSeconds);
      if (snapshot === null) return options.offlineCatalog(models, policy);
      await monitor.ensure();
      return { catalogVersion: `t3-capabilities@${snapshot.capturedAt}`, routes: deriveRoutes(snapshot), runtimeModes: [] };
    },
  };

  const adapter = new T3ThreadAdapter({
    runner,
    resolver,
    policy: policyView,
    now,
    catalogSource: async () => {
      const snapshot = store.current(now(), maxAgeSeconds);
      if (snapshot === null) throw new Error('catalog-missing');
      await monitor.ensure();
      return liveCatalogOf(snapshot);
    },
  });
  const agentRunner = new T3AgentRunner({
    adapter,
    project: options.repoRoot,
    now,
    billingProvider: async (route) => {
      await monitor.ensure(route.providerInstanceId);
      return routeBilling(route.providerInstanceId);
    },
  });

  const accept = (): { now: Date; maxAgeSeconds: number } => ({ now: now(), maxAgeSeconds });

  return {
    store,
    catalogProvider,
    quotaSources,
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
      // `{ capabilities, capturedAt? }` の包みか、`orchestrator_capabilities` の出力そのもの（取得時刻はファイル更新時刻）。
      const enveloped = isRecord(value) && Object.hasOwn(value, 'capabilities');
      const capturedAt = enveloped ? (value as Record<string, unknown>).capturedAt : mtime;
      if (capturedAt !== undefined && typeof capturedAt !== 'string' && !(capturedAt instanceof Date)) {
        return (catalogLoad = { ok: false, reason: 'catalog-file-invalid' });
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

export interface LiveRuntimeOptions extends Omit<LiveContextOptions, 'policy' | 'models'> {
  dbPath: string;
  policyPath: string;
  modelsPath: string;
  /** `--catalog <file>`（解決済みの絶対パス）。 */
  catalogPath?: string | null;
}

export interface LiveRuntime extends CliRuntime {
  catalogSubmission: CatalogSubmissionPort;
  /** `--catalog` の読込結果（未指定なら null）。 */
  catalogLoad: CatalogLoadResult | null;
  diagnose(): Promise<LiveDiagnostics>;
}

/** 実行時構成（`--live`）: SQLite + ライブカタログ（提出されたスナップショット）+ QuotaSource + `T3AgentRunner`。 */
export function createLiveRuntime(options: LiveRuntimeOptions): LiveRuntime {
  const policy = loadPolicyConfig(options.policyPath);
  const models = loadModelsConfig(options.modelsPath);
  const storage = new SqliteStorage({ dbPath: options.dbPath });
  try {
    const context = createLiveContext({ ...options, policy, models });
    const catalogLoad = options.catalogPath === undefined || options.catalogPath === null ? null : context.loadCatalogFile(options.catalogPath);
    const service = new MochiyaOrchestratorService({
      storage,
      policy,
      models,
      catalog: context.catalogProvider,
      runner: context.agentRunner,
      quotaSources: context.quotaSources,
      ...(options.now === undefined ? {} : { now: options.now }),
    });
    return {
      service,
      close: () => storage.close(),
      catalogSubmission: context.catalogSubmission,
      catalogLoad,
      diagnose: () => context.diagnose(),
    };
  } catch (error) {
    storage.close();
    throw error;
  }
}
