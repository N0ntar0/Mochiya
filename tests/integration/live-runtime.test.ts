/**
 * AO-016 統合テスト: `--live`（T3 ライブカタログ + 0 トークンの課金/使用量確認 + T3AgentRunner）の CLI / MCP / サービス結線。
 *
 * - 既定（`--live` なし）: 外部プロセス起動ゼロ・`submit_catalog_snapshot` は構造化された拒否・ツールは 9 つのまま
 * - `--live`: 鮮度内のスナップショットに存在し、課金が subscription-verified で、使用量ハードフィルタを通るルートだけが
 *   選択・起動される。unknown / paid-api の課金・不明 / 鮮度切れの使用量・stale / 不正なスナップショットは自動委譲しない
 * - 起動直前のゲート（カタログ再検証）・起動後の実行先不一致での停止（`T3AgentRunner` 結線）
 * - 秘密値非残留: 課金確認コマンドの出力に含まれるメールアドレス・トークン様の文字列が、CLI の stdout / stderr、MCP 応答、
 *   ログ、SQLite（WAL を含む）のどこにも残らない
 * - AO-024: Antigravity（`agy login --status` の認証方式確認 + `bindings[].match.modelIds` によるモデル → プールの対応付け）の
 *   E2E と、ログインコマンドの出力に含まれるアカウント識別子の非残留
 *
 * 実 LLM・実 CLI・ネットワーク・プロバイダー認証・契約使用量は使わない（モックの ProcessRunner / BinaryResolver のみ）。
 * プロバイダー ID・プール ID・モデル ID はすべて匿名の合成値。
 * 実行: node --test tests/integration/live-runtime.test.ts
 */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { PassThrough } from 'node:stream';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { stringify } from 'yaml';
import { runCli } from '../../src/cli/index.ts';
import type { CliDeps } from '../../src/cli/index.ts';
import { offlineCatalog } from '../../src/cli/index.ts';
import { createLiveRuntime } from '../../src/cli/live-runtime.ts';
import { loadPolicyConfig } from '../../src/core/config/loader.ts';
import type { BinaryResolver, ProcessRunOptions, ProcessRunResult, ProcessRunner } from '../../src/core/contracts/ports.ts';
import type { ExecutionEnvironment, ModelsConfig, PolicyConfig, TaskAnalysis, TaskPacket } from '../../src/core/contracts/schemas.ts';
import { level5 } from '../../src/core/mode-planner/planner.ts';
import type { MochiyaOrchestratorService } from '../../src/mcp/service.ts';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const policyPath = join(repoRoot, 'config', 'policies.yaml');
const policy: PolicyConfig = loadPolicyConfig(policyPath);
const MAX_AGE = policy.quota.maxAgeSeconds;
const tempRoot = mkdtempSync(join(tmpdir(), 'mochiya ao016 live '));
after(() => rmSync(tempRoot, { recursive: true, force: true }));

let dirSeq = 0;
function tempDir(label: string): string {
  dirSeq += 1;
  const dir = join(tempRoot, `${label} ${dirSeq} with space`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

const T0 = new Date('2026-12-18T00:00:00.000Z');

/** カタログファイルを書き、更新時刻を仮想時計（T0）に合わせる（更新時刻が未来のファイルは拒否される: R1-5）。 */
function writeCatalogFile(path: string, text: string, mtime: Date = T0): void {
  writeFileSync(path, text);
  utimesSync(path, mtime, mtime);
}

// 秘密値・個人識別子マーカー（コマンド出力に混ぜ、どこにも残らないことを検証する）
const EMAIL = 'synthetic.person@example.invalid';
const TOKEN = 'sk-ant-api03-SYNTHETICTOKEN0123456789abcdef';
const ORG = 'SYNTHETICORGMARKER0123456789';
const BEARER = 'SYNTHETICBEARER0123456789abcdef';
const BAD_INPUT = 'BADSNAPSHOTINPUTMARKER0123456789';
/** プラン識別子（許可文字のみの値）。生の値は永続化・出力されず、ハッシュだけが残る（R1-6）。 */
const PLAN_MARKER = 'fixturePrivateValue74';
/** 外部由来の識別子（Codex の追加 limitId のキー / Claude のモデル固有枠の表示名）。英数字だけで、伏せ字化では検出できない（R2-2）。 */
const LIMIT_KEY_MARKER = 'LIMITKEYMARKER74abcdef0123';
const SCOPE_LABEL_MARKER = 'SCOPELABELMARKER75abcdef0123';
const MALFORMED_KEY_MARKER = 'MALFORMEDKEYMARKER76abcdef0123';
/** 外部（T3）が観測した値として混ぜる識別子。英数字だけで、伏せ字化では検出できない（R3-2）。 */
const OBS_MODEL_MARKER = 'OBSERVEDMODELMARKER77abcdef0123';
const OBS_PROVIDER_MARKER = 'OBSERVEDPROVIDERMARKER77abcdef01';
const OBS_EFFORT_MARKER = 'OBSERVEDEFFORTMARKER77abcdef0123';
const OBSERVED_MARKERS = [OBS_MODEL_MARKER, OBS_PROVIDER_MARKER, OBS_EFFORT_MARKER] as const;
/** AO-017: 実機の app-server 応答にある外部由来の新項目（アカウント ID・リセットクレジットの ID / タイトル / 説明・枠の表示名・モデル slug）。永続化・出力されないこと。 */
const ACCOUNT_ID_MARKER = 'ACCOUNTIDMARKER017abcdef0123';
const CREDIT_ID_MARKER = 'CREDITIDMARKER017abcdef0123';
const CREDIT_TITLE_MARKER = 'CREDITTITLEMARKER017abcdef01';
const CREDIT_DESC_MARKER = 'CREDITDESCMARKER017abcdef012';
const LIMIT_NAME_MARKER = 'LIMITNAMEMARKER017abcdef0123';
const MODEL_SLUG_MARKER = 'MODELSLUGMARKER017abcdef0123';
const APP_SERVER_MARKERS = [ACCOUNT_ID_MARKER, CREDIT_ID_MARKER, CREDIT_TITLE_MARKER, CREDIT_DESC_MARKER, LIMIT_NAME_MARKER, MODEL_SLUG_MARKER] as const;
/** AO-024: `agy login --status` の成功行に含まれるアカウント識別子（実機はメールアドレス）。永続化・出力されないこと。 */
const AGY_ACCOUNT_MARKER = 'agy.account.marker024@example.invalid';
const AGY_LOGIN_SUCCESS = `Signed in as ${AGY_ACCOUNT_MARKER} (Google OAuth).`;
const SECRET_MARKERS = [EMAIL, TOKEN, ORG, BEARER, BAD_INPUT, PLAN_MARKER, LIMIT_KEY_MARKER, SCOPE_LABEL_MARKER, MALFORMED_KEY_MARKER, AGY_ACCOUNT_MARKER, ...APP_SERVER_MARKERS] as const;

// ---------------------------------------------------------------------------
// 設定・fixture
// ---------------------------------------------------------------------------

const MODELS: ModelsConfig = {
  pools: [
    { id: 'pool-a', requiredWindowIds: ['session', 'weekly_all'] },
    { id: 'pool-b', requiredWindowIds: ['primary', 'secondary'] },
  ],
  bindings: [
    { match: { providerInstanceId: 'provider-a' }, accountPoolId: 'pool-a' },
    { match: { providerInstanceId: 'provider-b' }, accountPoolId: 'pool-b' },
  ],
  scopeAliases: [],
  routes: { defaults: { allowedInvocations: ['interactive'] } },
  profiles: [
    { providerInstanceId: 'provider-a', modelId: 'model-a', tier: 3, capabilities: ['ui'], suitabilityPriors: { feature: 80 } },
    { providerInstanceId: 'provider-b', modelId: 'model-b', tier: 3, capabilities: ['ui'], suitabilityPriors: { feature: 60 } },
  ],
  estimatePriors: { byImplementationLoad: { '1': { session: [0.5, 1, 2], weekly: [0.1, 0.2, 0.5] } } },
  preferences: { prefer: [] },
};
const modelsPath = (() => {
  const p = join(tempRoot, 'models.yaml');
  writeFileSync(p, stringify(MODELS));
  return p;
})();

const KINDS = { 'provider-a': 'claude', 'provider-b': 'codex', 'provider-g': 'antigravity' } as const;

interface CapsOptions {
  /** provider-b を有効にするか（既定: 無効。選択されるルートを provider-a に限定する）。 */
  bEnabled?: boolean;
  /** model-a の推論強度の値。 */
  efforts?: string[];
  /** model-a を含めるか。 */
  modelA?: boolean;
}

/** 匿名の `orchestrator_capabilities` 生出力。 */
function caps(o: CapsOptions = {}): Record<string, unknown> {
  const bEnabled = o.bEnabled ?? false;
  return {
    providers: [
      {
        providerInstanceId: 'provider-a',
        driverKind: 'claudeAgent',
        displayName: ORG,
        models: o.modelA === false ? [] : [{ id: 'model-a', options: [{ id: 'effort', values: o.efforts ?? ['low', 'medium', 'high'] }] }],
        runtimeModes: ['full-access'],
        canRunChildTask: true,
        canRunCrossProviderChildTask: true,
        constraints: [],
      },
      {
        providerInstanceId: 'provider-b',
        driverKind: 'codex',
        displayName: 'B',
        models: [{ id: 'model-b', options: [{ id: 'effort', values: ['low', 'high'] }] }],
        canRunChildTask: bEnabled,
        canRunCrossProviderChildTask: false,
        constraints: bEnabled ? [] : ['Provider instance is disabled.'],
      },
    ],
    features: {},
  };
}

function env(): ExecutionEnvironment {
  return {
    isGitRepo: true,
    hasInitialCommit: true,
    baseCommit: 'abc1234',
    dirty: false,
    dirtyPaths: [],
    inProgressOperation: null,
    worktreeAvailable: true,
    freeChildSlots: 2,
    maxChildConcurrency: 2,
    observedAt: T0.toISOString(),
  };
}

function analysis(taskId: string, poolId = 'pool-a'): TaskAnalysis {
  return {
    schemaVersion: 1,
    taskId,
    objective: 'sample objective',
    kind: 'feature',
    complexity: { score: level5(1), rationale: 'r', confidence: 'high' },
    implementationLoad: { score: level5(1), rationale: 'r', confidence: 'high' },
    risk: { level: 'normal', floorReasons: [] },
    scope: { repo: 'sample', allowedPaths: ['src/a'], readOnlyPaths: [], excludedPaths: [], dependencies: [], outOfScope: [] },
    separability: { level: 'none' },
    ambiguity: { level: 'low', openQuestions: [] },
    requiredCapabilities: [],
    acceptanceCriteria: ['tests pass'],
    estimatedDemand: {
      entries: [{ poolId, role: 'parent-analysis', unit: 'window-percent', low: 0.1, high: 0.5, uncertainty: 'low', basis: 'heuristic' }],
      totalUpperByPool: { [poolId]: 1 },
    },
    assumptions: [],
    analysis: { method: 'parent-ai', stage: 'S0', analyzedAt: T0.toISOString() },
  };
}

function packet(taskId: string): TaskPacket {
  return {
    schemaVersion: 1,
    taskId,
    objective: 'sample objective',
    baseCommit: 'abc1234',
    allowedPaths: ['src/a'],
    readOnlyPaths: [],
    excludedPaths: [],
    constraints: [],
    acceptanceCriteria: ['tests pass'],
    requiredChecks: [],
    dependencies: [],
    permissions: { delegate: false, deploy: false, push: false },
    handoff: { decisions: [], changedFiles: [], testResults: [], unresolved: [] },
  };
}

// ---------------------------------------------------------------------------
// 外部プロセスのモック（プロバイダー CLI の 0 トークン状態確認 + t3）
// ---------------------------------------------------------------------------

interface Call {
  command: string;
  args: readonly string[];
  options: ProcessRunOptions | undefined;
}

interface Behavior {
  claudeLoggedIn?: boolean;
  /** t3 の起動後に `show` / `configure` が返すモデル（実行先不一致のシミュレーション）。 */
  observedModel?: string;
  /** Claude `/usage` の使用率（%、使用済み）。テスト中に書き換えて他ワークロードによる消費を再現する。 */
  claudeUsed?: { session: number; weekly: number };
  /** `broken`: 課金確認（auth status）は成功するが使用量の窓が解析できない。`fail`: `/usage` が失敗する。 */
  claudeUsage?: 'ok' | 'broken' | 'fail';
  /** Claude `auth status` の `subscriptionType`（既定 `max`）。テスト中に書き換えてプラン変更を再現する。 */
  claudePlan?: string;
  /** Codex の `planType`（既定 `plus`）。 */
  codexPlan?: string;
  /** `codex login status` の出力（既定: stdout が既知の成功行 `Logged in using ChatGPT`、stderr は空）。 */
  codexLogin?: { stdout: string; stderr: string };
  /** Codex `rateLimitsByLimitId` に追加する枠のキー（外部由来の識別子）。 */
  codexExtraLimitKey?: string;
  /** Codex `rateLimitsByLimitId` に追加する、スキーマ違反の枠のキー（スナップショット全体が invalid になる）。 */
  codexMalformedKey?: string;
  /** Claude `/usage` に追加するモデル固有枠の表示名（外部由来の識別子）。 */
  claudeScopedLabel?: string;
  /** t3 の起動後に `show` / `configure` が返すプロバイダー ID（外部観測値のサニタイズ検証用）。 */
  observedProvider?: string;
  /** t3 の起動後に `configure` が返す推論強度オプションの値。 */
  observedEffort?: string;
  /** `agy login --status` の出力（既定: stdout が実機形式の成功行 1 行・stderr 空・終了コード 0）。 */
  agyLogin?: { stdout: string; stderr?: string; exitCode?: number };
  /** `agy usage --json` の残量（0〜1。既定 0.9）。テスト中に書き換えて外部の消費を再現する。 */
  agyRemaining?: number;
  /** `configure`（設定参照）が失敗する（推論強度が取れない部分観測: `show` だけで判明したプロバイダー・モデルが残る）。 */
  configureFails?: boolean;
}

function usageStdout(used: { session: number; weekly: number } = { session: 2, weekly: 11 }, scopedLabel?: string): string {
  const limits = [
    { kind: 'session', group: 'session', percent: used.session, resets_at: '2026-12-18T03:00:00+00:00', scope: null },
    { kind: 'weekly_all', group: 'weekly', percent: used.weekly, resets_at: '2026-12-19T22:00:00+00:00', scope: null },
    ...(scopedLabel === undefined
      ? []
      : [{ kind: 'weekly_scoped', group: 'weekly', percent: used.weekly, resets_at: '2026-12-19T22:00:00+00:00', scope: { model: { display_name: scopedLabel } } }]),
  ];
  const events = [
    { type: 'system', subtype: 'init', apiKeySource: 'none', model: '<synthetic>' },
    {
      type: 'assistant',
      message: { model: '<synthetic>', usage: { input_tokens: 0, output_tokens: 0 } },
      usage_report: { session: { total_cost_usd: 0 }, rate_limits: { limits, extra_usage: { is_enabled: false } } },
    },
  ];
  return events.map((e) => JSON.stringify(e)).join('\n') + '\n';
}

/**
 * `codex app-server` の標準出力（実機 2026-12-18 計測と同形の匿名 fixture）を、到着順のチャンクで返す。
 * 現スキーマにない項目（`accountId` / `rateLimitResetCredits` / `individualLimit` 等）に、永続化されてはならない秘密値マーカーを入れる。
 */
function codexChunks(planType = 'plus', extra: { limitKey?: string; malformedKey?: string } = {}): string[] {
  const limit = {
    limitId: 'main_limit',
    limitName: LIMIT_NAME_MARKER,
    normalModelSlug: MODEL_SLUG_MARKER,
    primary: { usedPercent: 32, windowDurationMins: 300, resetsAt: 1797562800 },
    secondary: { usedPercent: 7, windowDurationMins: 10080, resetsAt: 1797724800 },
    credits: { hasCredits: false, unlimited: false, balance: '0' },
    individualLimit: null,
    spendControlReached: false,
    planType,
    rateLimitReachedType: null,
  };
  const notification = JSON.stringify({ method: 'account/updated', params: { authMode: 'chatgpt', planType, reason: 'placeholder' }, emittedAtMs: 1797000000000 });
  const response = JSON.stringify({
    id: 2,
    result: {
      ordinaryUsageAllowed: true,
      rateLimits: limit,
      rateLimitsByLimitId: {
        main_limit: limit,
        ...(extra.limitKey === undefined ? {} : { [extra.limitKey]: { ...limit, limitId: extra.limitKey, primary: { usedPercent: 10, windowDurationMins: 300, resetsAt: 1797562800 }, secondary: null } }),
        ...(extra.malformedKey === undefined ? {} : { [extra.malformedKey]: { primary: 'not-an-object', secondary: null } }),
      },
      rateLimitResetCredits: {
        availableCount: 1,
        credits: [{ id: CREDIT_ID_MARKER, resetType: 'placeholder', status: 'available', grantedAt: 1797000000, expiresAt: 1799000000, title: CREDIT_TITLE_MARKER, description: CREDIT_DESC_MARKER }],
      },
      accountId: ACCOUNT_ID_MARKER,
      rateLimitUpsell: null,
    },
  });
  const half = Math.floor(response.length / 2);
  return [
    `${JSON.stringify({ id: 1, result: { userAgent: 'synthetic/0.0.0', codexHome: '/synthetic/codex-home', platformFamily: 'placeholder', platformOs: 'placeholder' } })}\n${notification}\n`,
    `${notification}\n${response.slice(0, half)}`,
    `${response.slice(half)}\n`,
    `${notification}\n`,
  ];
}

/** `agy usage --json` の匿名 fixture（実機と同形: `command.data.groups[].buckets[]`）。2 グループとも同じ残量。 */
function agyUsageStdout(remaining = 0.9): string {
  const buckets = [
    { id: 'weekly-bucket', window: 'weekly', remaining_fraction: remaining, reset_time: '2026-12-24T19:33:01Z' },
    { id: 'five-hour-bucket', window: '5h', remaining_fraction: remaining, reset_time: '2026-12-18T03:00:00Z' },
  ];
  return JSON.stringify({
    status: 'SUCCESS',
    command: { name: 'usage', data: { groups: ['Group Alpha', 'Group Beta'].map((name) => ({ name, description: 'synthetic', buckets })) } },
  });
}

class World {
  readonly calls: Call[] = [];
  readonly behavior: Behavior;
  now = T0.getTime();
  readonly #threads = new Map<string, { threadId: string; title: string | null; providerInstanceId: string; model: string; effort: string }>();
  #seq = 0;

  constructor(behavior: Behavior = {}) {
    this.behavior = behavior;
  }

  readonly clock = (): Date => new Date(this.now);
  advance(seconds: number): void {
    this.now += seconds * 1000;
  }

  /** `t3` の解決のたびに（バイナリ解決＝起動の最終確認の手前）呼ばれる。時計の進み・外部の使用量の変化を再現する。 */
  onResolveT3: (() => void) | null = null;
  /** 凍結後〜外部プロセス起動の間（`armLaunchSection` 以降、`t3 start` まで）に呼ばれたプロバイダー CLI（= プローブ）。 */
  readonly probesInLaunchSection: Call[] = [];
  #inLaunchSection = false;

  /** 次に起動が `t3` を解決した時点から `t3 start` までを「起動区間」として監視し、その時点で `effect` を実行する。 */
  armLaunchSection(effect: () => void = () => {}): void {
    this.onResolveT3 = () => {
      this.onResolveT3 = null;
      this.#inLaunchSection = true;
      effect();
    };
  }

  readonly resolver: BinaryResolver = {
    resolve: (name) => {
      if (name === 't3') this.onResolveT3?.();
      return ['claude', 'codex', 'agy', 't3'].includes(name) ? `/opt/bin/${name}` : null;
    },
  };

  readonly runner: ProcessRunner = {
    run: (command, args, options) => {
      const call = { command, args: [...args], options };
      this.calls.push(call);
      if (this.#inLaunchSection) {
        if (!command.endsWith('/t3')) this.probesInLaunchSection.push(call);
        else if (args[1] === 'start') this.#inLaunchSection = false;
      }
      if (command.endsWith('/codex') && args[0] === 'app-server') return Promise.resolve(this.#appServer(options));
      return Promise.resolve(this.#handle(command, args));
    },
  };

  /**
   * 実機の `codex app-server` の再現（AO-017）。標準入力を `input` の直後に閉じる呼び出し（`closeStdinWhen` なし）は、
   * `id: 2` の応答を返す前に終了する。`closeStdinWhen` がある呼び出しは応答（分割して到着）を出し、判定が true になって
   * 標準入力が閉じた後に残りの通知を出して終了コード 0 で終わる。判定が true にならなければタイムアウト。
   */
  #appServer(options: ProcessRunOptions | undefined): ProcessRunResult {
    const chunks = codexChunks(this.behavior.codexPlan, {
      ...(this.behavior.codexExtraLimitKey === undefined ? {} : { limitKey: this.behavior.codexExtraLimitKey }),
      ...(this.behavior.codexMalformedKey === undefined ? {} : { malformedKey: this.behavior.codexMalformedKey }),
    });
    const closeWhen = options?.closeStdinWhen;
    if (closeWhen === undefined) return this.#reply({ stdout: chunks[0] ?? '' });
    let stdout = '';
    for (const [index, chunk] of chunks.entries()) {
      stdout += chunk;
      if (closeWhen(stdout)) return this.#reply({ stdout: stdout + chunks.slice(index + 1).join('') });
    }
    return this.#reply({ stdout, exitCode: null, signal: 'SIGKILL', timedOut: true });
  }

  /** 起動済みスレッドの観測値を書き換える（再起動後の照合・取消時の照合で外部観測が変わった状況を再現する）。 */
  mutateThreads(patch: { providerInstanceId?: string; model?: string }): void {
    for (const t of this.#threads.values()) Object.assign(t, patch);
  }

  /** プロバイダー CLI のみ（t3 を除く）。 */
  providerCalls(): Call[] {
    return this.calls.filter((c) => !c.command.endsWith('/t3'));
  }

  t3Calls(sub?: string): Call[] {
    return this.calls.filter((c) => c.command.endsWith('/t3') && (sub === undefined || c.args[1] === sub));
  }

  #reply(overrides: Partial<ProcessRunResult>): ProcessRunResult {
    return { exitCode: 0, signal: null, stdout: '', stderr: '', timedOut: false, truncated: false, durationMs: 1, ...overrides };
  }

  #handle(command: string, args: readonly string[]): ProcessRunResult {
    if (command.endsWith('/claude')) {
      if (args.includes('/usage')) {
        const mode = this.behavior.claudeUsage ?? 'ok';
        if (mode === 'fail') return this.#reply({ exitCode: 1, stderr: `usage failed ${EMAIL}` });
        const stdout = mode === 'broken' ? `${JSON.stringify({ type: 'system', subtype: 'init', apiKeySource: 'none', model: '<synthetic>' })}\n` : usageStdout(this.behavior.claudeUsed, this.behavior.claudeScopedLabel);
        return this.#reply({ stdout, stderr: `Authorization: Bearer ${BEARER}` });
      }
      if (args[0] === 'auth') {
        const status =
          this.behavior.claudeLoggedIn === false
            ? { loggedIn: false, email: EMAIL }
            : { loggedIn: true, authMethod: 'claude.ai', subscriptionType: this.behavior.claudePlan ?? 'max', email: EMAIL, orgName: ORG, apiToken: TOKEN };
        return this.#reply({ stdout: JSON.stringify(status), stderr: `warning: token ${TOKEN} for ${EMAIL}` });
      }
    }
    if (command.endsWith('/codex')) {
      if (args[0] === 'login') {
        const login = this.behavior.codexLogin ?? { stdout: 'Logged in using ChatGPT', stderr: '' };
        return this.#reply({ stdout: login.stdout, stderr: login.stderr });
      }
    }
    if (command.endsWith('/agy')) {
      if (args[0] === 'login' && args[1] === '--status') {
        const login = this.behavior.agyLogin ?? { stdout: AGY_LOGIN_SUCCESS };
        return this.#reply({ stdout: login.stdout, stderr: login.stderr ?? '', exitCode: login.exitCode ?? 0 });
      }
      if (args[0] === 'usage') return this.#reply({ stdout: agyUsageStdout(this.behavior.agyRemaining) });
    }
    if (command.endsWith('/t3')) return this.#handleT3(args);
    return this.#reply({ exitCode: 1, stderr: `unsupported ${EMAIL}` });
  }

  #handleT3(args: readonly string[]): ProcessRunResult {
    const sub = args[1];
    const flag = (name: string): string | undefined => {
      const i = args.indexOf(name);
      return i >= 0 ? args[i + 1] : undefined;
    };
    if (sub === 'start') {
      this.#seq += 1;
      const threadId = `mcp:live-${this.#seq}`;
      const effortOpt = args.flatMap((a, i) => (args[i - 1] === '--option' ? [a] : [])).find((o) => o.startsWith('effort='));
      this.#threads.set(threadId, {
        threadId,
        title: flag('--title') ?? null,
        providerInstanceId: this.behavior.observedProvider ?? flag('--provider') ?? 'unknown',
        model: this.behavior.observedModel ?? flag('--model') ?? 'unknown',
        effort: this.behavior.observedEffort ?? effortOpt?.slice('effort='.length) ?? 'high',
      });
      return this.#reply({ stdout: JSON.stringify({ threadId, runId: `run-ext-${this.#seq}`, status: 'started', reply: null, error: null }) });
    }
    const t = this.#threads.get(args.at(-1) ?? '');
    if (sub === 'show') {
      if (t === undefined) return this.#reply({ exitCode: 1, stderr: 'not found' });
      return this.#reply({
        stdout: JSON.stringify({
          thread: { threadId: t.threadId, title: t.title, status: 'running', activeRunId: 'run-live', providerInstanceId: t.providerInstanceId, model: t.model, runtimeMode: 'workspace-write', pendingRequestCount: 0 },
        }),
      });
    }
    if (sub === 'configure') {
      if (t === undefined || this.behavior.configureFails === true) return this.#reply({ exitCode: 1, stderr: 'not found' });
      return this.#reply({ stdout: JSON.stringify({ instanceId: t.providerInstanceId, model: t.model, options: [{ id: 'effort', value: t.effort }] }) });
    }
    if (sub === 'list') return this.#reply({ stdout: JSON.stringify([...this.#threads.values()].map((x) => ({ threadId: x.threadId, title: x.title }))) });
    return this.#reply({ exitCode: 1, stderr: 'unsupported' });
  }
}

// ---------------------------------------------------------------------------
// CLI / MCP ハーネス
// ---------------------------------------------------------------------------

class Sink {
  text = '';
  write(chunk: string): boolean {
    this.text += chunk;
    return true;
  }
}

interface RpcMessage {
  id?: number | string | null;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}

/** NDJSON の MCP テストクライアント（`mochiya mcp` の stdin / stdout へ接続する）。 */
class McpClient {
  readonly input = new PassThrough();
  readonly output = new PassThrough();
  raw = '';
  readonly #waiters = new Map<string, (m: RpcMessage) => void>();
  #buf = '';
  #seq = 0;

  constructor() {
    this.output.on('data', (chunk: Buffer) => {
      this.raw += chunk.toString('utf8');
      this.#buf += chunk.toString('utf8');
      for (let nl = this.#buf.indexOf('\n'); nl >= 0; nl = this.#buf.indexOf('\n')) {
        const line = this.#buf.slice(0, nl);
        this.#buf = this.#buf.slice(nl + 1);
        const msg = JSON.parse(line) as RpcMessage;
        const waiter = this.#waiters.get(String(msg.id));
        if (waiter !== undefined) {
          this.#waiters.delete(String(msg.id));
          waiter(msg);
        }
      }
    });
  }

  request(method: string, params?: unknown): Promise<RpcMessage> {
    this.#seq += 1;
    const id = this.#seq;
    const p = new Promise<RpcMessage>((res) => this.#waiters.set(String(id), res));
    this.input.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) })}\n`);
    return p;
  }

  async call(name: string, args: unknown): Promise<{ s: Record<string, unknown>; isError: boolean }> {
    const res = await this.request('tools/call', { name, arguments: args });
    assert.equal(res.error, undefined, JSON.stringify(res.error));
    return { s: rec(res.result?.structuredContent), isError: res.result?.isError === true };
  }
}

function rec(v: unknown): Record<string, unknown> {
  assert.ok(typeof v === 'object' && v !== null && !Array.isArray(v), `expected object, got ${JSON.stringify(v)}`);
  return v as Record<string, unknown>;
}

function str(v: unknown): string {
  assert.equal(typeof v, 'string', `expected string, got ${JSON.stringify(v)}`);
  return v as string;
}

interface Session {
  client: McpClient;
  world: World;
  stderr: Sink;
  stdout: Sink;
  plan(taskId: string, extra?: Record<string, unknown>): Promise<Record<string, unknown>>;
  dispatch(plan: Record<string, unknown>, taskId: string, key: string): Promise<Record<string, unknown>>;
  submit(raw?: unknown, capturedAt?: string): Promise<{ s: Record<string, unknown>; isError: boolean }>;
}

function baseDeps(world: World, extra: Partial<CliDeps> = {}): CliDeps {
  return {
    processRunner: world.runner,
    binaryResolver: world.resolver,
    env: {},
    now: world.clock,
    createLiveRuntime: (options) => createLiveRuntime({ ...options, providerKinds: KINDS }),
    ...extra,
  };
}

/** `mochiya mcp [--live]` を起動して fn を実行し、入力を閉じて終了コードを検証する。 */
async function withMcp<T>(
  world: World,
  options: { live: boolean; db?: string; catalogFile?: string },
  fn: (s: Session) => Promise<T>,
): Promise<T> {
  const client = new McpClient();
  const stderr = new Sink();
  const stdout = new Sink();
  const argv = [
    'mcp',
    ...(options.live ? ['--live'] : []),
    ...(options.catalogFile === undefined ? [] : ['--catalog', options.catalogFile]),
    '--db',
    options.db ?? ':memory:',
    '--repo',
    repoRoot,
    '--policy',
    policyPath,
    '--models',
    modelsPath,
  ];
  const done = runCli(argv, baseDeps(world, { mcpInput: client.input, mcpOutput: client.output, stderr, stdout }));
  await client.request('initialize', {});
  const session: Session = {
    client,
    world,
    stderr,
    stdout,
    plan: async (taskId, extra = {}) => (await client.call('plan_task', { analysis: analysis(taskId), environment: env(), ...extra })).s,
    dispatch: async (plan, taskId, key) =>
      (await client.call('dispatch_task', { runId: plan.runId, taskId, planId: plan.planId, idempotencyKey: key, packet: packet(taskId) })).s,
    submit: (raw = caps(), capturedAt = world.clock().toISOString()) => client.call('submit_catalog_snapshot', { capabilities: raw, capturedAt }),
  };
  try {
    return await fn(session);
  } finally {
    client.input.end();
    assert.equal(await done, 0);
  }
}

function exclusionReasons(plan: Record<string, unknown>): string[] {
  const decision = plan.decision === undefined ? {} : rec(plan.decision);
  return ((decision.exclusions ?? []) as Array<{ filter: string; reason: string }>).map((e) => `${e.filter}:${e.reason}`);
}

async function cli(argv: string[], world: World, extra: Partial<CliDeps> = {}): Promise<{ code: number; out: string; err: string }> {
  const stdout = new Sink();
  const stderr = new Sink();
  const code = await runCli(argv, baseDeps(world, { stdout, stderr, ...extra }));
  return { code, out: stdout.text, err: stderr.text };
}

const COMMON = ['--repo', repoRoot, '--policy', policyPath, '--models', modelsPath];

function dbBytes(dbPath: string): string {
  return ['', '-wal', '-shm', '-journal']
    .map((suffix) => `${dbPath}${suffix}`)
    .filter((p) => existsSync(p))
    .map((p) => readFileSync(p).toString('latin1'))
    .join('\n');
}

function assertNoSecrets(label: string, text: string): void {
  for (const secret of SECRET_MARKERS) assert.ok(!text.includes(secret), `${label} leaked ${secret}`);
}

// ---------------------------------------------------------------------------
// 既定（--live なし）
// ---------------------------------------------------------------------------

describe('既定（--live なし）: 外部起動ゼロ・動作不変', () => {
  it('run / plan / doctor / mcp は外部プロセスを 1 つも起動せず、run は全ルート catalog-missing で安全停止する', async () => {
    const world = new World();
    const dir = tempDir('default');
    const input = join(dir, 'input.json');
    writeFileSync(input, JSON.stringify({ plan: { analysis: analysis('task-d'), environment: env(), refreshQuota: true }, packet: packet('task-d') }));

    const planInput = join(dir, 'plan.json');
    writeFileSync(planInput, JSON.stringify({ analysis: analysis('task-d'), environment: env(), refreshQuota: true }));

    const run = await cli(['run', '--json', '--input', input, ...COMMON], world);
    assert.equal(run.code, 3);
    const body = JSON.parse(run.out) as Record<string, unknown>;
    assert.equal(body.status, 'paused');
    assert.ok(exclusionReasons(rec(body.plan)).every((r) => r === 'HF-1:catalog-missing'), exclusionReasons(rec(body.plan)).join(','));
    assert.equal(body.dispatch, null);

    const plan = await cli(['plan', '--dry-run', '--json', '--input', planInput, ...COMMON], world, {});
    assert.equal(plan.code, 0, plan.out + plan.err);
    assert.notEqual(((JSON.parse(plan.out) as { result: Record<string, unknown> }).result).outcome, 'selected');
    const doctor = await cli(['doctor', '--json', ...COMMON], world);
    assert.ok([0, 1].includes(doctor.code));
    assert.ok(!doctor.out.includes('liveCatalog'), '既定の doctor 出力に live チェックは含めない');
    assert.equal(world.calls.length, 0, '既定ではプロバイダー CLI も t3 も起動しない');

    await withMcp(world, { live: false }, async (s) => {
      const list = await s.client.request('tools/list');
      const names = (list.result?.tools as Array<{ name: string }>).map((t) => t.name);
      assert.equal(names.length, 10);
      assert.ok(!names.includes('submit_catalog_snapshot'));
      const refused = await s.submit();
      assert.equal(refused.isError, true);
      assert.equal(refused.s.ok, false);
      assert.equal(refused.s.reason, 'live-mode-required');
      assert.equal(refused.s.tool, 'submit_catalog_snapshot');
      const planned = await s.plan('task-d2', { refreshQuota: true });
      assert.notEqual(planned.outcome, 'selected');
    });
    assert.equal(world.calls.length, 0);
  });

  it('--catalog は --live なしでは使い方の誤り（終了コード 2）で、何も起動しない', async () => {
    const world = new World();
    for (const argv of [['doctor', '--catalog', 'c.json'], ['mcp', '--catalog', 'c.json'], ['run', '--catalog', 'c.json', '--input', 'x.json'], ['plan', '--dry-run', '--catalog', 'c.json', '--input', 'x.json']]) {
      const r = await cli([...argv, ...COMMON], world);
      assert.equal(r.code, 2, argv.join(' '));
      assert.match(r.err, /--catalog requires --live/);
    }
    assert.equal(world.calls.length, 0);
  });
});

// ---------------------------------------------------------------------------
// --live: 選択・起動の条件
// ---------------------------------------------------------------------------

describe('--live: スナップショット × 課金 × 使用量を満たすルートだけが選択・起動される', () => {
  it('E2E: スナップショットなしは catalog-missing → 提出後は使用量が不明なので未選択 → refreshQuota で選択 → dispatch で t3 起動（実行先一致）', async () => {
    const world = new World();
    await withMcp(world, { live: true }, async (s) => {
      const list = await s.client.request('tools/list');
      const names = (list.result?.tools as Array<{ name: string }>).map((t) => t.name);
      assert.equal(names.length, 11);
      assert.ok(names.includes('submit_catalog_snapshot'));

      // 1) スナップショット未提出: 全ルート catalog-missing（エラーではなく安全停止）。プローブも起動しない
      const missing = await s.plan('task-1');
      assert.equal(missing.ok, true);
      assert.equal(missing.outcome, 'paused');
      assert.ok(exclusionReasons(missing).length > 0 && exclusionReasons(missing).every((r) => r === 'HF-1:catalog-missing'));
      assert.equal(world.calls.length, 0);

      // 2) 不正なスナップショット: 固定の理由コードのみ・入力を echo しない・保持しない
      const bad = await s.submit({ providers: BAD_INPUT });
      assert.equal(bad.isError, true);
      assert.deepEqual([bad.s.ok, bad.s.reason], [false, 'capabilities-invalid']);
      assert.ok(!JSON.stringify(bad.s).includes(BAD_INPUT));

      // 3) 提出（メモリのみ）。まだ使用量を取得していないルートは使用量不明で選択されない
      const accepted = await s.submit();
      assert.deepEqual([accepted.isError, accepted.s.ok, accepted.s.persisted], [false, true, false]);
      const unknownQuota = await s.plan('task-2');
      assert.notEqual(unknownQuota.outcome, 'selected');
      assert.equal(world.t3Calls().length, 0);

      // 4) 使用量を取得（0 トークンのプローブを共有）→ 選択される
      const caps2 = await s.client.call('get_capabilities', {});
      const routes = (caps2.s.routes as Array<{ routeId: string }>).map((r) => r.routeId).sort();
      assert.deepEqual(routes, ['provider-a::model-a::high', 'provider-a::model-a::low', 'provider-a::model-a::medium']);
      const selected = await s.plan('task-3', { refreshQuota: true });
      assert.equal(selected.outcome, 'selected', JSON.stringify(selected));
      assert.equal(selected.dispatchable, true);

      // 5) dispatch_task → T3AgentRunner が t3 thread start（プロバイダー・モデル・推論強度オプション）を起動し、実行先が一致
      const dispatched = await s.dispatch(selected, 'task-3', 'live-key-1');
      assert.equal(dispatched.ok, true, JSON.stringify(dispatched));
      assert.equal(dispatched.launched, true);
      assert.equal(dispatched.routeCheck, 'match');
      const start = world.t3Calls('start')[0];
      assert.ok(start);
      assert.equal(start.args[start.args.indexOf('--provider') + 1], 'provider-a');
      assert.equal(start.args[start.args.indexOf('--model') + 1], 'model-a');
      assert.match(start.args[start.args.indexOf('--option') + 1] ?? '', /^effort=(low|medium|high)$/);
      assert.equal(start.args.at(-2), repoRoot, 'T3 プロジェクトはリポジトリルート');
      assert.equal(world.t3Calls('start').length, 1);
    });
  });

  it('課金が unknown（未ログイン）/ paid-api（API キー環境）のプロバイダーは使用量が正常でも選択・起動されない', async () => {
    for (const mode of ['unknown', 'paid-api'] as const) {
      const world = new World({ claudeLoggedIn: mode === 'unknown' ? false : true });
      const runtimeEnv = mode === 'paid-api' ? { ANTHROPIC_API_KEY: 'synthetic' } : {};
      const client = new McpClient();
      const stderr = new Sink();
      const done = runCli(['mcp', '--live', '--db', ':memory:', ...COMMON], baseDeps(world, { mcpInput: client.input, mcpOutput: client.output, stderr, env: runtimeEnv }));
      await client.request('initialize', {});
      assert.equal((await client.call('submit_catalog_snapshot', { capabilities: caps(), capturedAt: world.clock().toISOString() })).s.ok, true);
      const plan = (await client.call('plan_task', { analysis: analysis(`task-${mode}`), environment: env(), refreshQuota: true })).s;
      assert.notEqual(plan.outcome, 'selected', mode);
      assert.equal(plan.dispatchable === true, false);
      const caps2 = (await client.call('get_capabilities', {})).s;
      assert.deepEqual(caps2.routes, [], `${mode}: provider-a のルートは作られない`);
      assert.equal(world.t3Calls('start').length, 0, mode);
      client.input.end();
      assert.equal(await done, 0);
    }
  });

  it('スナップショットが鮮度切れ（maxAge 超過）なら catalog-missing。使用量が鮮度切れのルートも選択されない', async () => {
    const world = new World();
    await withMcp(world, { live: true }, async (s) => {
      await s.submit();
      const first = await s.plan('task-1', { refreshQuota: true });
      assert.equal(first.outcome, 'selected');

      // スナップショットの鮮度切れ → catalog-missing（プローブも起動しない）
      world.advance(MAX_AGE + 1);
      const callsBefore = world.calls.length;
      const stale = await s.plan('task-2');
      assert.equal(stale.outcome, 'paused');
      assert.ok(exclusionReasons(stale).length > 0 && exclusionReasons(stale).every((r) => r === 'HF-1:catalog-missing'));
      assert.equal(world.calls.length, callsBefore);

      // スナップショットだけ新しくしても、DB の使用量窓は古いまま（refreshQuota なし）なので選択されない
      await s.submit();
      const staleQuota = await s.plan('task-3');
      assert.notEqual(staleQuota.outcome, 'selected', JSON.stringify(exclusionReasons(staleQuota)));
      assert.ok(world.providerCalls().length > callsBefore, 'ルート導出のために課金プローブは再実行される（最小間隔経過後）');

      // 使用量を再取得すれば選択できる
      const refreshed = await s.plan('task-4', { refreshQuota: true });
      assert.equal(refreshed.outcome, 'selected', JSON.stringify(exclusionReasons(refreshed)));
      assert.equal(world.t3Calls().length, 0);
    });
  });

  it('スナップショット上で無効なプロバイダー・カタログに無い推論強度の値のルートは作られない（get_capabilities に現れない）', async () => {
    const world = new World();
    await withMcp(world, { live: true }, async (s) => {
      await s.submit(caps({ bEnabled: false, efforts: ['low'] }));
      const routes = ((await s.client.call('get_capabilities', {})).s.routes as Array<{ routeId: string }>).map((r) => r.routeId);
      assert.deepEqual(routes, ['provider-a::model-a::low']);
      // 有効化したプロバイダーは課金が確認できればルートに現れる（直前の除外は無効化が原因だった）
      world.advance(1);
      await s.submit(caps({ bEnabled: true, efforts: ['low'] }));
      const enabled = ((await s.client.call('get_capabilities', {})).s.routes as Array<{ routeId: string }>).map((r) => r.routeId).sort();
      assert.deepEqual(enabled, ['provider-a::model-a::low', 'provider-b::model-b::high', 'provider-b::model-b::low']);
    });
  });

  it('起動直前に再検証する: 計画後にスナップショットからモデル・推論強度の値が消えた / 提供元が無効になったら起動せず拒否する', async () => {
    for (const variant of [caps({ modelA: false }), caps({ efforts: ['low'] }), { ...caps(), providers: (caps().providers as Array<Record<string, unknown>>).map((p) => (p.providerInstanceId === 'provider-a' ? { ...p, canRunChildTask: false, constraints: ['Provider instance is disabled.'] } : p)) }]) {
      const world = new World();
      await withMcp(world, { live: true }, async (s) => {
        await s.submit();
        const selected = await s.plan('task-gate', { refreshQuota: true, requestedRouteId: 'provider-a::model-a::high' });
        assert.equal(selected.outcome, 'selected');
        world.advance(5);
        await s.submit(variant);
        const rejected = await s.dispatch(selected, 'task-gate', 'gate-key');
        assert.equal(rejected.ok, false, JSON.stringify(rejected));
        assert.notEqual(rejected.launched, true);
        assert.equal(world.t3Calls('start').length, 0, '起動前ゲートで拒否し t3 を起動しない');
      });
    }
  });

  it('起動後の実行先不一致で Run を停止し、以降の追加委譲を拒否する（T3AgentRunner 結線）', async () => {
    const world = new World({ observedModel: 'model-other' });
    await withMcp(world, { live: true }, async (s) => {
      await s.submit();
      const p1 = await s.plan('task-mm-1', { refreshQuota: true });
      const p2 = await s.plan('task-mm-2', { runId: str(p1.runId) });
      assert.equal(p1.outcome, 'selected');
      assert.equal(p2.runId, p1.runId);

      const first = await s.dispatch(p1, 'task-mm-1', 'mm-key-1');
      assert.equal(first.launched, true);
      assert.equal(first.ok, false);
      assert.equal(first.halted, true);
      assert.equal(first.reason, 'ROUTE_MISMATCH_HALTED');
      assert.equal(world.t3Calls('start').length, 1);

      const second = await s.dispatch(p2, 'task-mm-2', 'mm-key-2');
      assert.equal(second.ok, false);
      assert.equal(second.reason, 'RUN_HALTED_ROUTE_MISMATCH');
      assert.equal(world.t3Calls('start').length, 1, '停止後は t3 を起動しない');
    });
  });

  it('--catalog <file> でスナップショットを渡せる。古い・読めないファイルは catalog-missing（エラーにしない・固定理由を stderr へ）', async () => {
    const world = new World();
    const dir = tempDir('catalog file');
    const good = join(dir, 'caps.json');
    writeCatalogFile(good, JSON.stringify({ capabilities: caps(), capturedAt: world.clock().toISOString() }));
    const input = join(dir, 'plan.json');
    writeFileSync(input, JSON.stringify({ analysis: analysis('task-f'), environment: env(), refreshQuota: true }));

    const ok = await cli(['plan', '--dry-run', '--json', '--live', '--catalog', good, '--input', input, ...COMMON], world);
    assert.equal(ok.code, 0, ok.out + ok.err);
    const body = JSON.parse(ok.out) as { launches: number; result: Record<string, unknown> };
    assert.equal(body.launches, 0);
    assert.equal(body.result.outcome, 'selected');
    assert.equal(world.t3Calls().length, 0, 'plan は agent を起動しない');
    assert.ok(world.providerCalls().length > 0, '--live では 0 トークンのプローブを実行する');

    const stale = join(dir, 'stale.json');
    writeCatalogFile(stale, JSON.stringify({ capabilities: caps(), capturedAt: new Date(world.now - (MAX_AGE + 5) * 1000).toISOString() }));
    const noRefreshInput = join(dir, 'plan-no-refresh.json');
    writeFileSync(noRefreshInput, JSON.stringify({ analysis: analysis('task-f2'), environment: env() }));
    for (const file of [stale, join(dir, 'missing.json')]) {
      const w = new World();
      const r = await cli(['plan', '--dry-run', '--json', '--live', '--catalog', file, '--input', noRefreshInput, ...COMMON], w);
      const parsed = JSON.parse(r.out) as { result: Record<string, unknown> };
      assert.equal(parsed.result.outcome, 'paused');
      assert.match(r.err, /--catalog was not loaded \((snapshot-stale|catalog-file-unreadable)\); all routes are catalog-missing/);
      assert.equal(w.calls.length, 0);
    }

    // run --live も同様に、スナップショットがなければ t3 を起動せず安全停止（終了コード 3）
    const runInput = join(dir, 'run.json');
    writeFileSync(runInput, JSON.stringify({ plan: { analysis: analysis('task-r'), environment: env() }, packet: packet('task-r') }));
    const w2 = new World();
    const run = await cli(['run', '--json', '--live', '--input', runInput, ...COMMON], w2);
    assert.equal(run.code, 3);
    assert.equal((JSON.parse(run.out) as { status: string }).status, 'paused');
    assert.equal(w2.calls.length, 0);
  });
});

// ---------------------------------------------------------------------------
// 独立レビュー R1 の指摘修正（AO-016）
// ---------------------------------------------------------------------------

/** 読み取り専用の別接続で DB（WAL を含む）を問い合わせる。 */
function dbQuery(dbPath: string, sql: string): Array<Record<string, unknown>> {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return db.prepare(sql).all() as Array<Record<string, unknown>>;
  } finally {
    db.close();
  }
}

/** 解決待ちの予約・保持中のスロットが残っていないこと（拒否した起動が予約・スロットを漏らさない）。 */
function assertNothingHeld(dbPath: string, label: string): void {
  const reservations = dbQuery(dbPath, "SELECT status FROM quota_reservations WHERE status IN ('held','claimed','active','unknown_outcome')");
  const slots = dbQuery(dbPath, "SELECT status FROM execution_slots WHERE status = 'held'");
  assert.deepEqual([reservations.length, slots.length], [0, 0], `${label}: 予約・スロットが残っている`);
}

describe('R1-1: dispatch_task は起動直前に使用量を再取得して取り込み、最新の観測で予約・クレームを検証する', () => {
  const ROUTE = 'provider-a::model-a::high';

  /** 初回の使用量を取得して計画（選択）まで進める。 */
  async function planAt(s: Session, taskId: string): Promise<Record<string, unknown>> {
    await s.submit();
    const selected = await s.plan(taskId, { refreshQuota: true, requestedRouteId: ROUTE });
    assert.equal(selected.outcome, 'selected', JSON.stringify(exclusionReasons(selected)));
    return selected;
  }

  it('対照: 使用量が変わっていなければ最小間隔後の dispatch は再取得して起動する', async () => {
    const dir = tempDir('r11 control');
    const dbPath = join(dir, 'state.sqlite');
    const world = new World({ claudeUsed: { session: 20, weekly: 20 } });
    await withMcp(world, { live: true, db: dbPath }, async (s) => {
      const selected = await planAt(s, 'task-ctl');
      world.advance(90);
      const usageCalls = world.providerCalls().filter((c) => c.args.includes('/usage')).length;
      const dispatched = await s.dispatch(selected, 'task-ctl', 'ctl-key');
      assert.equal(dispatched.launched, true, JSON.stringify(dispatched));
      assert.equal(world.providerCalls().filter((c) => c.args.includes('/usage')).length, usageCalls + 1, '起動直前に使用量を再取得する');
    });
  });

  it('急落: 計画後（90 秒）に別ワークロードが使用量を 0% まで消費したら、課金が検証済みでも起動せず予約・スロットを残さない', async () => {
    const dir = tempDir('r11 drop');
    const dbPath = join(dir, 'state.sqlite');
    const world = new World({ claudeUsed: { session: 20, weekly: 20 } });
    await withMcp(world, { live: true, db: dbPath }, async (s) => {
      const selected = await planAt(s, 'task-drop');
      world.advance(90);
      world.behavior.claudeUsed = { session: 100, weekly: 100 };
      const rejected = await s.dispatch(selected, 'task-drop', 'drop-key');
      assert.equal(rejected.ok, false, JSON.stringify(rejected));
      assert.notEqual(rejected.launched, true);
      assert.ok(['RESERVATION_REJECTED', 'CLAIM_REJECTED'].includes(String(rejected.reason)), String(rejected.reason));
      assert.equal(world.t3Calls('start').length, 0);
      assertNothingHeld(dbPath, 'sudden drop');
    });
  });

  it('無効な窓: 課金（auth status）は確認できるが使用量の窓が解析できない / 使用量の取得が失敗したら、以前の良い値へ戻らず拒否する', async () => {
    for (const mode of ['broken', 'fail'] as const) {
      const dir = tempDir(`r11 invalid ${mode}`);
      const dbPath = join(dir, 'state.sqlite');
      const world = new World({ claudeUsed: { session: 20, weekly: 20 } });
      await withMcp(world, { live: true, db: dbPath }, async (s) => {
        const selected = await planAt(s, `task-${mode}`);
        world.advance(90);
        world.behavior.claudeUsage = mode;
        const rejected = await s.dispatch(selected, `task-${mode}`, `${mode}-key`);
        assert.equal(rejected.ok, false, JSON.stringify(rejected));
        assert.equal(rejected.launched, false);
        assert.equal(rejected.reason, 'QUOTA_REFRESH_FAILED', mode);
        assert.deepEqual(rejected.reasons, ['quota-refresh-failed'], mode);
        assert.equal(world.t3Calls('start').length, 0, mode);
        assertNothingHeld(dbPath, mode);

        // バックオフ中の再試行も、直前の良い観測（90 秒前）で通さず拒否し続ける
        world.advance(5);
        world.behavior.claudeUsage = 'ok';
        const again = await s.dispatch(selected, `task-${mode}`, `${mode}-key-2`);
        assert.equal(again.ok, false, JSON.stringify(again));
        assert.equal(again.reason, 'QUOTA_REFRESH_FAILED', mode);
        assert.equal(world.t3Calls('start').length, 0, mode);
        assertNothingHeld(dbPath, `${mode} retry`);
      });
    }
  });

  it('プラン変更: 計画後にプラン識別子が変わったら（課金は検証済みのままでも）起動せず予約・スロットを残さない', async () => {
    const dir = tempDir('r11 plan');
    const dbPath = join(dir, 'state.sqlite');
    const world = new World({ claudeUsed: { session: 20, weekly: 20 }, claudePlan: 'plan-small' });
    await withMcp(world, { live: true, db: dbPath }, async (s) => {
      const selected = await planAt(s, 'task-plan');
      world.advance(90);
      world.behavior.claudePlan = 'plan-large';
      const rejected = await s.dispatch(selected, 'task-plan', 'plan-key');
      assert.equal(rejected.ok, false, JSON.stringify(rejected));
      assert.notEqual(rejected.launched, true);
      assert.ok(['RESERVATION_REJECTED', 'CLAIM_REJECTED'].includes(String(rejected.reason)), String(rejected.reason));
      assert.equal(world.t3Calls('start').length, 0);
      assertNothingHeld(dbPath, 'plan change');
    });
  });

  it('R1-4（起動時）: 計画後のスナップショットで driverKind が別アダプター種別に変わったら起動前に拒否する', async () => {
    const world = new World();
    await withMcp(world, { live: true }, async (s) => {
      const selected = await planAt(s, 'task-drv');
      world.advance(5);
      const mismatched = caps();
      for (const p of mismatched.providers as Array<{ providerInstanceId: string; driverKind: string }>) if (p.providerInstanceId === 'provider-a') p.driverKind = 'codex';
      await s.submit(mismatched);
      const rejected = await s.dispatch(selected, 'task-drv', 'drv-key');
      assert.equal(rejected.ok, false, JSON.stringify(rejected));
      assert.notEqual(rejected.launched, true);
      assert.equal(world.t3Calls('start').length, 0);
    });
  });

  it('R1-4（計画時）: driverKind が一致しないプロバイダーのルートは get_capabilities に現れず、plan も選択しない', async () => {
    const world = new World();
    await withMcp(world, { live: true }, async (s) => {
      const mismatched = caps();
      for (const p of mismatched.providers as Array<{ providerInstanceId: string; driverKind: string }>) if (p.providerInstanceId === 'provider-a') p.driverKind = 'codex';
      await s.submit(mismatched);
      const routes = ((await s.client.call('get_capabilities', {})).s.routes as Array<{ routeId: string }>).map((r) => r.routeId);
      assert.deepEqual(routes, []);
      const plan = await s.plan('task-drv2', { refreshQuota: true });
      assert.notEqual(plan.outcome, 'selected');
    });
  });
});

describe('R2-3: codex 認証方式は出力全体が許可リストに一致しなければ unknown（自動委譲しない）', () => {
  const CODEX_ROUTE = 'provider-b::model-b::high';
  const variants: Array<[string, { stdout: string; stderr: string }]> = [
    ['stderr に auth_method=unknown', { stdout: 'Logged in using ChatGPT', stderr: 'auth_method=unknown' }],
    ['肯定行に (revoked)', { stdout: 'Logged in using ChatGPT (revoked)', stderr: '' }],
    ['stderr に別方式（SSO）', { stdout: 'Logged in using ChatGPT', stderr: 'Logged in using SSO' }],
    ['後置のメール・トークン様の文字列', { stdout: `Logged in using ChatGPT as ${EMAIL} (${TOKEN})`, stderr: '' }],
    ['前置の別行', { stdout: 'warning: token refresh pending\nLogged in using ChatGPT', stderr: '' }],
  ];

  it('対照: 既知の成功行だけなら codex の課金は subscription-verified で、ルートが選択・起動できる', async () => {
    const dir = tempDir('r23 control');
    const world = new World();
    const file = join(dir, 'caps.json');
    writeCatalogFile(file, JSON.stringify({ capabilities: caps({ bEnabled: true }), capturedAt: world.clock().toISOString() }));
    const report = JSON.parse((await cli(['doctor', '--live', '--json', '--catalog', file, ...COMMON], world)).out) as { checks: Array<{ id: string; details: string[] }> };
    assert.ok(report.checks.find((c) => c.id === 'billing')?.details.includes('provider-b: subscription-verified'));
    await withMcp(world, { live: true }, async (s) => {
      await s.submit(caps({ bEnabled: true }));
      await s.client.call('get_capabilities', {});
      const selected = await s.plan('task-ctl', { refreshQuota: true, requestedRouteId: CODEX_ROUTE });
      assert.equal(selected.outcome, 'selected', JSON.stringify(exclusionReasons(selected)));
      assert.equal((await s.dispatch(selected, 'task-ctl', 'ctl-key')).launched, true);
      assert.equal(world.t3Calls('start').length, 1);
    });
  });

  it('AO-017: 実機形式（login は stdout 空・stderr に成功行 1 行 / app-server は早期 EOF で応答前に終了）でも、課金は subscription-verified・使用量は fresh で、ルートが選択・起動できる', async () => {
    const dir = tempDir('ao017 real cli shape');
    const world = new World({ codexLogin: { stdout: '', stderr: 'Logged in using ChatGPT\n' } });
    const file = join(dir, 'caps.json');
    writeCatalogFile(file, JSON.stringify({ capabilities: caps({ bEnabled: true }), capturedAt: world.clock().toISOString() }));
    const doctor = await cli(['doctor', '--live', '--json', '--catalog', file, ...COMMON], world);
    const report = JSON.parse(doctor.out) as { checks: Array<{ id: string; details: string[] }> };
    assert.ok(report.checks.find((c) => c.id === 'billing')?.details.includes('provider-b: subscription-verified'));
    const quotaDetails = report.checks.find((c) => c.id === 'liveQuota')?.details ?? [];
    assert.ok(quotaDetails.includes('pool-b: fresh (ok)'), quotaDetails.join('|'));
    const appServer = world.calls.find((c) => c.command.endsWith('/codex') && c.args[0] === 'app-server');
    assert.equal(typeof appServer?.options?.closeStdinWhen, 'function', 'app-server は応答を待ってから標準入力を閉じる');
    assertNoSecrets('doctor ao017', doctor.out + doctor.err);
    await withMcp(world, { live: true }, async (s) => {
      await s.submit(caps({ bEnabled: true }));
      await s.client.call('get_capabilities', {});
      const selected = await s.plan('task-ao017', { refreshQuota: true, requestedRouteId: CODEX_ROUTE });
      assert.equal(selected.outcome, 'selected', JSON.stringify(exclusionReasons(selected)));
      assert.equal((await s.dispatch(selected, 'task-ao017', 'ao017-key')).launched, true);
    });
  });

  it('AO-017: モックの再現性 — app-server は標準入力を早期に閉じられると応答前に終了し、応答を待てば新項目（秘密値マーカー）つきの応答を返す', async () => {
    const world = new World();
    const early = await world.runner.run('/opt/bin/codex', ['app-server'], { input: 'x\n' });
    assert.ok(!early.stdout.includes('"id":2'), '早期 EOF では id: 2 の応答が出ない');
    const full = await world.runner.run('/opt/bin/codex', ['app-server'], { input: 'x\n', closeStdinWhen: (out) => out.includes('"id":2') });
    assert.ok(full.stdout.includes('"id":2') && full.exitCode === 0);
    for (const marker of APP_SERVER_MARKERS) assert.ok(full.stdout.includes(marker), `fixture に ${marker} が含まれる（残留検査が空振りしない）`);
  });

  for (const [label, login] of variants) {
    it(`${label}: 課金は unknown になり、codex のルートは現れず選択も起動もされない（t3 start ゼロ）`, async () => {
      const dir = tempDir('r23 variant');
      const world = new World({ codexLogin: login });
      const file = join(dir, 'caps.json');
      writeCatalogFile(file, JSON.stringify({ capabilities: caps({ bEnabled: true }), capturedAt: world.clock().toISOString() }));
      const doctor = await cli(['doctor', '--live', '--json', '--catalog', file, ...COMMON], world);
      const checks = (JSON.parse(doctor.out) as { checks: Array<{ id: string; status: string; details: string[] }> }).checks;
      const details = checks.find((c) => c.id === 'billing')?.details ?? [];
      assert.ok(details.includes('provider-a: subscription-verified'), details.join('|'));
      assert.ok(details.some((d) => d.startsWith('provider-b: UNKNOWN billing')), details.join('|'));
      assertNoSecrets('doctor r2-3', doctor.out + doctor.err);

      await withMcp(world, { live: true }, async (s) => {
        await s.submit(caps({ bEnabled: true }));
        const routes = ((await s.client.call('get_capabilities', {})).s.routes as Array<{ routeId: string }>).map((r) => r.routeId);
        assert.ok(routes.length > 0 && routes.every((id) => id.startsWith('provider-a::')), routes.join(','));
        const plan = await s.plan('task-var', { refreshQuota: true, requestedRouteId: CODEX_ROUTE });
        assert.notEqual(plan.outcome, 'selected');
        const rejected = await s.dispatch(plan, 'task-var', 'var-key');
        assert.equal(rejected.ok, false);
        assert.notEqual(rejected.launched, true);
      });
      assert.equal(world.t3Calls('start').length, 0);
    });
  }
});

describe('R2-1: 観測のキャッシュと最小間隔は 1 つの正本（実際の観測時刻）で管理し、古いキャッシュで予約・起動しない', () => {
  const ROUTE = 'provider-a::model-a::high';
  const usageCalls = (world: World): number => world.providerCalls().filter((c) => c.args.includes('/usage')).length;

  it('再現（0 / 50 / 65 秒）: get_capabilities が観測（80% 残）→ plan_task(refreshQuota) はキャッシュを取り込むだけ → 外部で 0% 残まで消費 → dispatch は古い観測で予約せず、起動しない', async () => {
    const dir = tempDir('r21 repro');
    const dbPath = join(dir, 'state.sqlite');
    const world = new World({ claudeUsed: { session: 20, weekly: 20 } });
    await withMcp(world, { live: true, db: dbPath }, async (s) => {
      await s.submit();
      // t=0: get_capabilities がモニターに観測（80% 残）させる
      await s.client.call('get_capabilities', {});
      assert.equal(usageCalls(world), 1);

      // t=50: plan_task(refreshQuota) はモニターのキャッシュ（実際の観測は t=0）を取り込む。再取得もしない
      world.advance(50);
      const selected = await s.plan('task-r21', { refreshQuota: true, requestedRouteId: ROUTE });
      assert.equal(selected.outcome, 'selected', JSON.stringify(exclusionReasons(selected)));
      assert.equal(usageCalls(world), 1, '最小間隔内はキャッシュを再利用する（外部プロセスを再実行しない）');

      // t=65: 別ワークロードが使用量を使い切る。dispatch は実際の観測時刻（t=0）から 60 秒を超えたキャッシュで予約しない
      world.advance(15);
      world.behavior.claudeUsed = { session: 100, weekly: 100 };
      const rejected = await s.dispatch(selected, 'task-r21', 'r21-key');
      assert.equal(rejected.ok, false, JSON.stringify(rejected));
      assert.notEqual(rejected.launched, true);
      assert.ok(['RESERVATION_REJECTED', 'CLAIM_REJECTED', 'PRE_LAUNCH_REJECTED', 'QUOTA_REFRESH_FAILED'].includes(String(rejected.reason)), String(rejected.reason));
      assert.equal(usageCalls(world), 2, 'dispatch は（実観測から 60 秒超のため）再観測して最新の値で判定した');
      assert.equal(world.t3Calls('start').length, 0, 't3 start は一度も呼ばれない');
      assertNothingHeld(dbPath, '0/50/65');
    });
  });

  it('境界: 実際の観測から 59 秒以内のキャッシュは再利用して起動できる（外部プロセスは再実行しない）', async () => {
    const world = new World({ claudeUsed: { session: 20, weekly: 20 } });
    await withMcp(world, { live: true }, async (s) => {
      await s.submit();
      await s.client.call('get_capabilities', {});
      world.advance(30);
      const selected = await s.plan('task-r21-b', { refreshQuota: true, requestedRouteId: ROUTE });
      assert.equal(selected.outcome, 'selected', JSON.stringify(exclusionReasons(selected)));
      world.advance(29);
      const dispatched = await s.dispatch(selected, 'task-r21-b', 'r21-b-key');
      assert.equal(dispatched.launched, true, JSON.stringify(dispatched));
      assert.equal(usageCalls(world), 1, '実観測から 59 秒なのでキャッシュを再利用する');
      assert.equal(world.t3Calls('start').length, 1);
    });
  });

  it('plan_task が取り込んだキャッシュは「成功した取得」として記録されない: 実観測から 60 秒を過ぎたら refreshQuota は再観測する', async () => {
    const world = new World({ claudeUsed: { session: 20, weekly: 20 } });
    await withMcp(world, { live: true }, async (s) => {
      await s.submit();
      await s.client.call('get_capabilities', {});
      world.advance(50);
      await s.plan('task-r21-c1', { refreshQuota: true, requestedRouteId: ROUTE });
      assert.equal(usageCalls(world), 1);
      world.advance(15); // 実観測（t=0）から 65 秒。直近の plan（t=50）からは 15 秒
      await s.plan('task-r21-c2', { refreshQuota: true, requestedRouteId: ROUTE });
      assert.equal(usageCalls(world), 2, 'コーディネーターの時計（t=50）ではなく実観測時刻から判断して再観測する');
    });
  });

  it('失敗のバックオフ: 取得に失敗した直後の dispatch は再試行せず拒否し続け、バックオフ後に回復する', async () => {
    const dir = tempDir('r21 backoff');
    const dbPath = join(dir, 'state.sqlite');
    const world = new World({ claudeUsed: { session: 20, weekly: 20 } });
    await withMcp(world, { live: true, db: dbPath }, async (s) => {
      await s.submit();
      const selected = await s.plan('task-r21-d', { refreshQuota: true, requestedRouteId: ROUTE });
      assert.equal(selected.outcome, 'selected', JSON.stringify(exclusionReasons(selected)));
      world.advance(61);
      world.behavior.claudeUsage = 'fail';
      const failed = await s.dispatch(selected, 'task-r21-d', 'r21-d-1');
      assert.equal(failed.reason, 'QUOTA_REFRESH_FAILED');
      const calls = usageCalls(world);
      world.advance(5);
      world.behavior.claudeUsage = 'ok';
      const again = await s.dispatch(selected, 'task-r21-d', 'r21-d-2');
      assert.equal(again.reason, 'QUOTA_REFRESH_FAILED', 'バックオフ中は以前の良い観測へ戻らず拒否する');
      assert.equal(usageCalls(world), calls, 'バックオフ中は外部プロセスを再実行しない');
      world.advance(policy.quota.refetchFailureBackoffSeconds[0] ?? 60);
      const recovered = await s.dispatch(selected, 'task-r21-d', 'r21-d-3');
      assert.equal(recovered.launched, true, JSON.stringify(recovered));
      assert.equal(world.t3Calls('start').length, 1);
    });
  });
});

describe('R3-1: 起動は凍結した最終検証の値だけを読み、外部プロセス起動の直前に再確認する（プローブしない）', () => {
  const ROUTE = 'provider-a::model-a::high';
  const usageCalls = (world: World): number => world.providerCalls().filter((c) => c.args.includes('/usage')).length;

  it('再現（0 / 59 / 61 秒）: 最終検証の後にバイナリ解決で時計が 2 秒進み使用量が 0% になっても、起動区間でプローブせず、起動直前の確認で拒否して予約・スロットを残さない', async () => {
    const dir = tempDir('r31 repro');
    const dbPath = join(dir, 'state.sqlite');
    const world = new World({ claudeUsed: { session: 20, weekly: 20 } });
    await withMcp(world, { live: true, db: dbPath }, async (s) => {
      await s.submit();
      // t=0: 両方の窓が 80% 残で観測され、計画される
      await s.client.call('get_capabilities', {});
      const selected = await s.plan('task-r31', { refreshQuota: true, requestedRouteId: ROUTE });
      assert.equal(selected.outcome, 'selected', JSON.stringify(exclusionReasons(selected)));
      assert.equal(usageCalls(world), 1);

      // t=59: dispatch は予約・クレーム・再評価・最終検証を通る。その後のバイナリ解決（peekResolvedBinary）で時計が 2 秒進み、
      // 外部で両方の窓が 0% になる。修正前はカタログ取得が t=61 に再プローブして 0% を見たまま launched=true になった。
      world.advance(59);
      world.armLaunchSection(() => {
        world.advance(2);
        world.behavior.claudeUsed = { session: 100, weekly: 100 };
      });
      const rejected = await s.dispatch(selected, 'task-r31', 'r31-key');
      assert.equal(rejected.ok, false, JSON.stringify(rejected));
      assert.notEqual(rejected.launched, true);
      assert.equal(rejected.reason, 'PRE_LAUNCH_REJECTED', JSON.stringify(rejected));
      assert.match(str(rec(rejected.error).message), /quota-observation-stale/);
      assert.equal(world.t3Calls('start').length, 0, 't3 start は一度も呼ばれない');
      assert.equal(usageCalls(world), 1, '/usage は最初の 1 回だけ（起動区間で再プローブしない）');
      assert.deepEqual(world.probesInLaunchSection, [], '凍結後〜起動直前に ProcessRunner でプローブしない');
      assertNothingHeld(dbPath, 'r31 repro');
    });
  });

  it('対照: 起動区間で何も変わらなければ（凍結した値のままなので）プローブせず起動できる', async () => {
    const dir = tempDir('r31 control');
    const dbPath = join(dir, 'state.sqlite');
    const world = new World({ claudeUsed: { session: 20, weekly: 20 } });
    await withMcp(world, { live: true, db: dbPath }, async (s) => {
      await s.submit();
      await s.client.call('get_capabilities', {});
      const selected = await s.plan('task-r31-c', { refreshQuota: true, requestedRouteId: ROUTE });
      world.advance(59);
      world.armLaunchSection();
      const launched = await s.dispatch(selected, 'task-r31-c', 'r31-c-key');
      assert.equal(launched.launched, true, JSON.stringify(launched));
      assert.equal(world.t3Calls('start').length, 1);
      assert.equal(usageCalls(world), 1);
      assert.deepEqual(world.probesInLaunchSection, []);
    });
  });
});

describe('R3-2: 外部（T3）が観測した provider / model / effort は、許可リストに無ければ平文で応答・決定ログ・チェックポイント・DB（WAL を含む）へ出さない', () => {
  const ROUTE = 'provider-a::model-a::high';
  const OBS_HASH = 'obs_[0-9a-f]{32}';

  function assertNoObservedMarkers(label: string, text: string): void {
    for (const marker of OBSERVED_MARKERS) assert.ok(!text.includes(marker), `${label} leaked ${marker}`);
  }

  /** 応答・全テーブル・開いたままの WAL を走査する。WAL が実在し空でないことも確かめる。 */
  function scanOpenDb(label: string, dbPath: string): void {
    const walPath = `${dbPath}-wal`;
    assert.ok(existsSync(walPath) && readFileSync(walPath).length > 0, `${label}: 接続中は WAL が存在し空でない`);
    assertNoObservedMarkers(`${label} sqlite bytes (open, incl. WAL)`, dbBytes(dbPath));
    assertNoObservedMarkers(`${label} wal (open)`, readFileSync(walPath).toString('latin1'));
  }

  /** 決定ログの `executed.routeId` を列挙する。 */
  function executedLabels(status: Record<string, unknown>): string[] {
    return (status.decisions as Array<{ executed: unknown }>).flatMap((d) => (typeof d.executed === 'object' && d.executed !== null ? [String((d.executed as { routeId: string }).routeId)] : []));
  }

  async function mismatchScenario(
    name: string,
    behavior: ConstructorParameters<typeof World>[0],
  ): Promise<{ dispatched: Record<string, unknown>; status: Record<string, unknown>; world: World }> {
    const dir = tempDir(`r32 ${name}`);
    const dbPath = join(dir, 'state db.sqlite');
    const world = new World(behavior);
    let result: { dispatched: Record<string, unknown>; status: Record<string, unknown> } | null = null;
    await withMcp(world, { live: true, db: dbPath }, async (s) => {
      await s.submit();
      const p1 = await s.plan(`task-r32-${name}-1`, { refreshQuota: true, requestedRouteId: ROUTE });
      const p2 = await s.plan(`task-r32-${name}-2`, { runId: str(p1.runId), requestedRouteId: ROUTE });
      assert.equal(p1.outcome, 'selected', JSON.stringify(exclusionReasons(p1)));
      const dispatched = await s.dispatch(p1, `task-r32-${name}-1`, `r32-${name}-key`);
      const status = (await s.client.call('get_run_status', { runId: p1.runId })).s;
      // 不一致の検知と停止は引き続き働く（検知は生の値で行い、表示・保存の値だけを無害化する）
      assert.equal(dispatched.launched, true, JSON.stringify(dispatched));
      assert.equal(dispatched.halted, true, `${name}: 実行先不一致で Run を停止する`);
      assert.equal(dispatched.reason, 'ROUTE_MISMATCH_HALTED');
      assert.equal(status.halted, true);
      const next = await s.dispatch(p2, `task-r32-${name}-2`, `r32-${name}-key-2`);
      assert.equal(next.reason, 'RUN_HALTED_ROUTE_MISMATCH', `${name}: 停止後は追加委譲を拒否する`);
      assert.equal(world.t3Calls('start').length, 1);
      // 応答（MCP 全体）・全テーブル・開いたままの WAL に、観測値のマーカーが無い
      assertNoObservedMarkers(`${name} responses`, s.client.raw);
      assertNoObservedMarkers(`${name} dispatch`, JSON.stringify(dispatched));
      assertNoObservedMarkers(`${name} run status`, JSON.stringify(status));
      scanOpenDb(name, dbPath);
      result = { dispatched, status };
    });
    assertNoObservedMarkers(`${name} sqlite bytes (closed)`, dbBytes(dbPath));
    assert.ok(result !== null);
    return { ...(result as { dispatched: Record<string, unknown>; status: Record<string, unknown> }), world };
  }

  it('observedModel（完全観測）: マーカーは obs_<32 hex> に写り、許可リストの識別子（provider-a / high）は平文のまま。不一致検知・Run 停止は働く', async () => {
    const { status } = await mismatchScenario('model', { observedModel: OBS_MODEL_MARKER });
    const labels = executedLabels(status);
    assert.ok(labels.some((l) => new RegExp(`^provider-a::${OBS_HASH}::high$`).test(l)), labels.join(','));
    const checkpoints = JSON.stringify(status.checkpoints);
    assert.match(checkpoints, new RegExp(`executed=provider-a::${OBS_HASH}::high`));
  });

  it('observedProvider + observedModel の両方がマーカー: どちらも不可逆ハッシュになり、検知・停止は働く', async () => {
    const { status } = await mismatchScenario('provider', { observedProvider: OBS_PROVIDER_MARKER, observedModel: OBS_MODEL_MARKER });
    const labels = executedLabels(status);
    assert.ok(labels.some((l) => new RegExp(`^${OBS_HASH}::${OBS_HASH}::high$`).test(l)), labels.join(','));
  });

  it('observedEffort（推論強度オプションの値）がマーカー: 非標準の推論強度として不一致になり、値は決定ログにもチェックポイントにも出ない', async () => {
    const { status } = await mismatchScenario('effort', { observedEffort: OBS_EFFORT_MARKER });
    const labels = executedLabels(status);
    assert.ok(labels.length > 0 && labels.every((l) => !l.includes(OBS_EFFORT_MARKER)), labels.join(','));
  });

  it('部分観測（設定参照が失敗し show だけで判明）: provider・model の部分観測ラベルも許可リスト外はハッシュにする', async () => {
    const { status } = await mismatchScenario('partial', { configureFails: true, observedModel: OBS_MODEL_MARKER, observedProvider: OBS_PROVIDER_MARKER });
    const labels = executedLabels(status);
    assert.ok(labels.some((l) => new RegExp(`^${OBS_HASH}::${OBS_HASH}::unobserved$`).test(l)), labels.join(','));
  });

  it('対照: 設定に載っている別の識別子（model-b）が観測されたときは平文のまま（原因を追える）', async () => {
    const { status } = await mismatchScenario('known', { observedModel: 'model-b' });
    assert.ok(executedLabels(status).includes('provider-a::model-b::high'), executedLabels(status).join(','));
  });

  it('再起動後の照合（recoverOnRestart）: 応答の reconciliations・決定ログ・チェックポイント・DB（WAL を含む）に観測値のマーカーが無く、不一致は検知して Run を停止する', async () => {
    const dir = tempDir('r32 recovery');
    const dbPath = join(dir, 'state db.sqlite');
    const world = new World();
    let runId = '';
    await withMcp(world, { live: true, db: dbPath }, async (s) => {
      await s.submit();
      const plan = await s.plan('task-r32-rec', { refreshQuota: true, requestedRouteId: ROUTE });
      const dispatched = await s.dispatch(plan, 'task-r32-rec', 'r32-rec-key');
      assert.equal(dispatched.launched, true, JSON.stringify(dispatched));
      runId = str(plan.runId);
    });
    // プロセス再起動後、スレッドの実際のルートが（UI 操作等で）マーカーを含む識別子に変わっていた
    world.mutateThreads({ providerInstanceId: OBS_PROVIDER_MARKER, model: OBS_MODEL_MARKER });
    const runtime = createLiveRuntime({
      repoRoot,
      dbPath,
      policyPath,
      modelsPath,
      offlineCatalog,
      runner: world.runner,
      resolver: world.resolver,
      env: {},
      now: world.clock,
      providerKinds: KINDS,
    });
    try {
      const service = runtime.service as unknown as MochiyaOrchestratorService;
      const recovered = await service.recoverOnRestart();
      assert.deepEqual(recovered.haltedRuns, [runId], '不一致は検知して Run を停止する');
      const reconciliation = recovered.reconciliations[0] as Record<string, unknown>;
      assert.ok(reconciliation !== undefined && reconciliation.found === true);
      assert.match(JSON.stringify(reconciliation.observedModel), new RegExp(`${OBS_HASH}`));
      assertNoObservedMarkers('recovery response', JSON.stringify(recovered));
      const status = service.getRunStatus({ runId });
      assert.equal(status.halted, true);
      assertNoObservedMarkers('recovery run status', JSON.stringify(status));
      assert.ok(executedLabels(status).some((l) => new RegExp(`^${OBS_HASH}::${OBS_HASH}::`).test(l)), executedLabels(status).join(','));
      scanOpenDb('recovery', dbPath);
    } finally {
      runtime.close();
    }
    assertNoObservedMarkers('recovery sqlite bytes (closed)', dbBytes(dbPath));
  });

  it('取消時の照合（cancel_run）: 観測値のマーカーが応答・決定ログ・チェックポイント・DB（WAL を含む）に無く、不一致は検知される', async () => {
    const dir = tempDir('r32 cancel');
    const dbPath = join(dir, 'state db.sqlite');
    const world = new World();
    await withMcp(world, { live: true, db: dbPath }, async (s) => {
      await s.submit();
      const plan = await s.plan('task-r32-can', { refreshQuota: true, requestedRouteId: ROUTE });
      const dispatched = await s.dispatch(plan, 'task-r32-can', 'r32-can-key');
      assert.equal(dispatched.launched, true, JSON.stringify(dispatched));
      world.mutateThreads({ providerInstanceId: OBS_PROVIDER_MARKER, model: OBS_MODEL_MARKER });
      const cancelled = await s.client.call('cancel_run', { runId: plan.runId });
      const status = (await s.client.call('get_run_status', { runId: plan.runId })).s;
      assert.equal(status.halted, true, '取消時の照合でも不一致を検知して記録する');
      assert.ok(executedLabels(status).some((l) => new RegExp(`^${OBS_HASH}::${OBS_HASH}::`).test(l)), executedLabels(status).join(','));
      assertNoObservedMarkers('cancel response', JSON.stringify(cancelled.s));
      assertNoObservedMarkers('cancel run status', JSON.stringify(status));
      assertNoObservedMarkers('cancel responses (all)', s.client.raw);
      scanOpenDb('cancel', dbPath);
    });
    assertNoObservedMarkers('cancel sqlite bytes (closed)', dbBytes(dbPath));
  });
});

describe('R6-5: 既定の --live（thread interrupt なし）では、実行中スレッドの取消は cancel-unsupported-by-cli で未解決のまま残る', () => {
  const ROUTE = 'provider-a::model-a::high';
  it('cancel_run は起動済みの意図を取り消せず（cancel-failed）、意図・予約・スロットを保持する。外部で終了を確認して report_result で照合すれば解決する', async () => {
    const dir = tempDir('r65 cancel');
    const dbPath = join(dir, 'state db.sqlite');
    const world = new World();
    await withMcp(world, { live: true, db: dbPath }, async (s) => {
      await s.submit();
      const plan = await s.plan('task-r65', { refreshQuota: true, requestedRouteId: ROUTE });
      const dispatched = await s.dispatch(plan, 'task-r65', 'r65-key');
      assert.equal(dispatched.launched, true, JSON.stringify(dispatched));
      const intentId = String((dispatched.intent as { intentId: string }).intentId);
      const attemptId = String((dispatched.attempt as { attemptId: string }).attemptId);
      assert.equal(world.t3Calls('start').length, 1);

      const cancelled = (await s.client.call('cancel_run', { runId: plan.runId })).s;
      assert.equal(cancelled.ok, true, JSON.stringify(cancelled));
      assert.equal(cancelled.runStatus, 'CANCELLED');
      assert.deepEqual(cancelled.cancelledIntents, [], '実行中のスレッドは取り消せていない');
      assert.deepEqual(cancelled.unresolvedIntents, [{ intentId, status: 'DISPATCHED', reason: 'cancel-failed' }]);
      assert.equal((cancelled.heldSlots as unknown[]).length, 1, 'スロットは照合まで保持される');
      assert.equal(world.t3Calls().filter((c) => c.args.includes('interrupt')).length, 0, 'CLI には中断コマンドが無く、呼び出さない');

      const status = (await s.client.call('get_run_status', { runId: plan.runId })).s;
      const intent = (status.dispatchIntents as Array<{ intentId: string; status: string }>).find((i) => i.intentId === intentId);
      assert.equal(intent?.status, 'DISPATCHED', '意図は未解決のまま');
      assert.equal((status.reservations as Array<{ status: string }>).filter((r) => r.status === 'active').length, 1);

      // 外部（T3 側）でスレッドの終了を確認した呼び出し元が report_result で報告すれば、照合されて解決する
      const reported = (
        await s.client.call('report_result', { runId: plan.runId, taskId: 'task-r65', attemptId, outcome: 'cancelled', externalTerminationConfirmed: true })
      ).s;
      assert.equal(reported.ok, true, JSON.stringify(reported));
      assert.equal(reported.finalized, true);
      const after = (await s.client.call('get_run_status', { runId: plan.runId })).s;
      assert.equal((after.activeSlots as unknown[]).length, 0, '照合でスロットが返る');
    });
  });
});

// ---------------------------------------------------------------------------
// doctor --live
// ---------------------------------------------------------------------------

describe('doctor --live', () => {
  it('カタログ（OK/WARN）・プロバイダー別の課金区分・プール別の使用量を報告し、個人識別子・秘密値を出さない', async () => {
    const dir = tempDir('doctor');
    const world = new World();
    const file = join(dir, 'caps.json');
    writeCatalogFile(file, JSON.stringify({ capabilities: caps({ bEnabled: true }), capturedAt: world.clock().toISOString() }));

    const withCatalog = await cli(['doctor', '--live', '--json', '--catalog', file, ...COMMON], world);
    const report = JSON.parse(withCatalog.out) as { checks: Array<{ id: string; status: string; summary: string; details: string[] }> };
    const byId = Object.fromEntries(report.checks.map((c) => [c.id, c]));
    assert.equal(byId.liveCatalog?.status, 'ok');
    assert.equal(byId.liveQuota?.status, 'ok');
    assert.deepEqual(byId.liveQuota?.details, ['pool-a: fresh (ok)', 'pool-b: fresh (ok)']);
    assert.equal(byId.billing?.status, 'ok');
    assert.deepEqual(byId.billing?.details, ['provider-a: subscription-verified', 'provider-b: subscription-verified']);
    assert.equal(byId.catalog?.status, 'ok');
    assertNoSecrets('doctor json', withCatalog.out + withCatalog.err);

    const text = await cli(['doctor', '--live', '--catalog', file, ...COMMON], world);
    assert.match(text.out, /\[OK  \] liveCatalog: live catalog snapshot is fresh/);
    assert.match(text.out, /\[OK  \] liveQuota/);
    assertNoSecrets('doctor text', text.out + text.err);

    // スナップショットなし → WARN（エラーにしない）
    const noCatalog = await cli(['doctor', '--live', '--json', ...COMMON], new World());
    const warn = (JSON.parse(noCatalog.out) as { checks: Array<{ id: string; status: string; details: string[] }> }).checks.find((c) => c.id === 'liveCatalog');
    assert.equal(warn?.status, 'warn');
    assert.ok(warn?.details.includes('reason: no-snapshot-submitted'));

    // 課金・使用量が確認できない場合は WARN で、課金は unknown と表示する
    const unknownWorld = new World({ claudeLoggedIn: false });
    const unknown = await cli(['doctor', '--live', '--json', '--catalog', file, ...COMMON], unknownWorld);
    const checks = (JSON.parse(unknown.out) as { checks: Array<{ id: string; status: string; details: string[] }> }).checks;
    assert.equal(checks.find((c) => c.id === 'billing')?.status, 'warn');
    assert.ok(checks.find((c) => c.id === 'billing')?.details.some((d) => d.startsWith('provider-a: UNKNOWN billing')));
    assertNoSecrets('doctor unknown', unknown.out + unknown.err);
  });
});

// ---------------------------------------------------------------------------
// 秘密値非残留
// ---------------------------------------------------------------------------

/** 永続テーブルごとの行数（`sqlite_*` を除く）。 */
function tableRowCounts(dbPath: string): Record<string, number> {
  const names = dbQuery(dbPath, "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").map((r) => String(r.name));
  return Object.fromEntries(names.map((name) => [name, Number(dbQuery(dbPath, `SELECT COUNT(*) AS n FROM "${name}"`)[0]?.n)]));
}

describe('秘密値非残留: 課金確認コマンドの出力（メール・トークン様）が出力・ログ・SQLite のどこにも残らない', () => {
  it('フルフロー（提出 → 計画 → 起動 → 結果報告）の全出力と DB を、接続を開いたまま（WAL を含む）と閉じた後の両方で走査する', async () => {
    const dir = tempDir('residue');
    const dbPath = join(dir, 'state db.sqlite');
    // プラン識別子（許可文字のみの秘密値様の文字列）を Claude / Codex の両方に混ぜる（R1-6）
    // 外部由来の識別子（Codex の追加 limitId のキー・Claude のモデル固有枠の表示名）も混ぜる（R2-2）
    const world = new World({
      claudePlan: PLAN_MARKER,
      codexPlan: PLAN_MARKER,
      claudeUsed: { session: 2, weekly: 11 },
      codexExtraLimitKey: LIMIT_KEY_MARKER,
      claudeScopedLabel: SCOPE_LABEL_MARKER,
    });
    const transcript: string[] = [];

    const client = new McpClient();
    const stderr = new Sink();
    const stdout = new Sink();
    const done = runCli(['mcp', '--live', '--db', dbPath, ...COMMON], baseDeps(world, { mcpInput: client.input, mcpOutput: client.output, stderr, stdout }));
    await client.request('initialize', {});
    await client.call('submit_catalog_snapshot', { capabilities: caps({ bEnabled: true }), capturedAt: world.clock().toISOString() });
    await client.call('submit_catalog_snapshot', { capabilities: { providers: BAD_INPUT }, capturedAt: world.clock().toISOString() });
    const quota = await client.call('get_quota_status', { refresh: true });
    transcript.push(JSON.stringify(quota.s));
    const plan = (await client.call('plan_task', { analysis: analysis('task-s'), environment: env(), refreshQuota: true })).s;
    assert.equal(plan.outcome, 'selected', JSON.stringify(exclusionReasons(plan)));
    const dispatched = (await client.call('dispatch_task', { runId: plan.runId, taskId: 'task-s', planId: plan.planId, idempotencyKey: 'residue-key', packet: packet('task-s') })).s;
    assert.equal(dispatched.launched, true, JSON.stringify(dispatched));
    const attempt = rec(dispatched.attempt);
    await client.call('report_result', {
      runId: plan.runId,
      taskId: 'task-s',
      attemptId: attempt.attemptId,
      outcome: 'completed',
      externalTerminationConfirmed: true,
      evidence: { checks: [{ name: 'unit', result: 'pass' }], reviewed: true },
    });
    const status = await client.call('get_run_status', { runId: plan.runId });
    transcript.push(JSON.stringify(status.s));
    // 全テーブルに 1 行以上入れる: 明示指定ルートが未登録の計画（needs-approval → approvals）と、
    // 予約のない窓の使用量減少（unattributed_drift）
    const needsApproval = (await client.call('plan_task', { analysis: analysis('task-na'), environment: env(), requestedRouteId: 'provider-z::model-z::high' })).s;
    assert.equal(needsApproval.outcome, 'needs-approval');
    world.advance(MAX_AGE + 10); // 取得の TTL を超えて再取得させる
    world.behavior.claudeUsed = { session: 30, weekly: 30 };
    transcript.push(JSON.stringify((await client.call('get_quota_status', { refresh: true })).s));
    const capabilities = await client.call('get_capabilities', {});
    transcript.push(JSON.stringify(capabilities.s));

    // R1-7: 接続を開いたまま（書込みはコミット済み）で WAL を走査する。WAL が存在し空でないことを確認する
    // （チェックポイントで消えた後に走査しても何も検証できない）。
    const walPath = `${dbPath}-wal`;
    assert.ok(existsSync(walPath), '接続中は WAL ファイルが存在する');
    assert.ok(readFileSync(walPath).length > 0, 'WAL ファイルは空でない（コミット済みの書込みを含む）');
    assertNoSecrets('sqlite bytes (open, incl. WAL)', dbBytes(dbPath));
    assertNoSecrets('wal bytes (open)', readFileSync(walPath).toString('latin1'));
    const openCounts = tableRowCounts(dbPath);
    const emptyTables = Object.entries(openCounts).filter(([, n]) => n < 1).map(([name]) => name);
    assert.deepEqual(emptyTables, [], '全ての永続テーブルに 1 行以上ある状態で走査する（空のテーブルは何も検証できない）');

    client.input.end();
    assert.equal(await done, 0);

    assert.ok(world.calls.some((c) => c.command.endsWith('/claude')), 'プローブが実際に実行された（マーカーを含む出力を受け取った）');
    assert.ok(world.calls.some((c) => c.command.endsWith('/codex') && c.args[0] === 'app-server'), 'codex のプラン識別子も取り込まれた');
    assertNoSecrets('mcp responses', client.raw);
    assertNoSecrets('mcp transcript', transcript.join('\n'));
    assertNoSecrets('mcp log (stderr)', stderr.text);
    assertNoSecrets('cli stdout', stdout.text);
    assertNoSecrets('sqlite bytes (closed)', dbBytes(dbPath));
    // 閉じるとリース行（writer_lease）は解放で消える。それ以外は同じ行数（走査対象が変わっていない）
    assert.deepEqual(tableRowCounts(dbPath), { ...openCounts, writer_lease: 0 }, '閉じた後も同じ行数（走査対象が変わっていない）。リース行だけ解放で消える');

    // 提出されたスナップショット由来の表示名（未知フィールド）も DB・応答に残らない
    assert.ok(!dbBytes(dbPath).includes(ORG));
    // プラン識別子はハッシュ（`plan_<32 hex>`）としてだけ残る
    const identities = dbQuery(dbPath, 'SELECT observed_plan_identity AS id FROM quota_pools WHERE observed_plan_identity IS NOT NULL').map((r) => String(r.id));
    assert.ok(identities.length >= 2 && identities.every((id) => /^plan_[0-9a-f]{32}$/.test(id)), identities.join(','));
    // R2-2: 外部由来の窓 ID は不可逆ハッシュとしてだけ残る（追加 limitId / モデル固有枠は実際に窓として取り込まれている）
    const windowIds = dbQuery(dbPath, 'SELECT DISTINCT window_id AS id FROM quota_windows').map((r) => String(r.id));
    assert.ok(windowIds.includes('primary') && windowIds.includes('secondary'), `Codex の主枠が取り込まれていない（新項目つきの応答が有効なスナップショットになった）: ${windowIds.join(',')}`);
    assert.ok(windowIds.some((id) => /^win_[0-9a-f]{32}$/.test(id)), `Codex の追加枠が win_ ハッシュで取り込まれていない: ${windowIds.join(',')}`);
    assert.ok(windowIds.some((id) => /^weekly_scoped:h[0-9a-f]{16}$/.test(id)), `Claude のモデル固有枠がハッシュで取り込まれていない: ${windowIds.join(',')}`);
    assert.ok(windowIds.every((id) => ['session', 'weekly_all', 'primary', 'secondary'].includes(id) || /^(?:win_[0-9a-f]{32}|weekly_scoped:h[0-9a-f]{16})$/.test(id)), windowIds.join(','));
  });

  it('R2-2: スキーマ違反の追加 limitId のキー（errors_json 経由）も、応答・全テーブル・開いたままの WAL のどこにも残らない', async () => {
    const dir = tempDir('residue malformed');
    const dbPath = join(dir, 'state db.sqlite');
    const world = new World({ codexMalformedKey: MALFORMED_KEY_MARKER });
    const client = new McpClient();
    const stderr = new Sink();
    const stdout = new Sink();
    const done = runCli(['mcp', '--live', '--db', dbPath, ...COMMON], baseDeps(world, { mcpInput: client.input, mcpOutput: client.output, stderr, stdout }));
    await client.request('initialize', {});
    await client.call('submit_catalog_snapshot', { capabilities: caps({ bEnabled: true }), capturedAt: world.clock().toISOString() });
    const quota = await client.call('get_quota_status', { refresh: true });
    const text = JSON.stringify(quota.s);
    assert.ok(world.calls.some((c) => c.command.endsWith('/codex') && c.args[0] === 'app-server'), 'codex のプローブが実行された');
    assert.match(text, /QuotaSnapshotInvalid|failed/, '不正な応答は取得失敗として扱われる');
    assertNoSecrets('malformed responses', client.raw + text);
    const walPath = `${dbPath}-wal`;
    assert.ok(existsSync(walPath) && readFileSync(walPath).length > 0, 'WAL が存在し空でない');
    assertNoSecrets('malformed sqlite bytes (open, incl. WAL)', dbBytes(dbPath));
    assertNoSecrets('malformed wal (open)', readFileSync(walPath).toString('latin1'));
    const errorsJson = dbQuery(dbPath, 'SELECT errors_json AS e FROM quota_snapshots').map((r) => String(r.e)).join('\n');
    assert.match(errorsJson, /rateLimitsByLimitId\.<key>\.primary/, 'errors にはマスクされたパスだけが残る');
    client.input.end();
    assert.equal(await done, 0);
    assertNoSecrets('malformed cli', stdout.text + stderr.text);
    assertNoSecrets('malformed sqlite bytes (closed)', dbBytes(dbPath));
  });
});

// ---------------------------------------------------------------------------
// AO-024: Antigravity（agy login --status + modelIds）
// ---------------------------------------------------------------------------

const AGY_MODELS: ModelsConfig = {
  pools: [
    { id: 'pool-gem', requiredWindowIds: ['five_hour', 'weekly'] },
    { id: 'pool-3p', requiredWindowIds: ['five_hour', 'weekly'] },
  ],
  bindings: [
    { match: { providerInstanceId: 'provider-g', quotaGroup: 'Group Alpha', modelIds: ['model-g1'] }, accountPoolId: 'pool-gem', billingAttestation: 'subscription-no-overflow' },
    { match: { providerInstanceId: 'provider-g', quotaGroup: 'Group Beta', modelIds: ['model-g2'] }, accountPoolId: 'pool-3p', billingAttestation: 'subscription-no-overflow' },
  ],
  scopeAliases: [],
  routes: { defaults: { allowedInvocations: ['interactive'] } },
  profiles: [
    { providerInstanceId: 'provider-g', modelId: 'model-g1', tier: 3, capabilities: ['ui'], suitabilityPriors: { feature: 80 } },
    { providerInstanceId: 'provider-g', modelId: 'model-g2', tier: 3, capabilities: ['ui'], suitabilityPriors: { feature: 60 } },
  ],
  estimatePriors: MODELS.estimatePriors,
  preferences: { prefer: [] },
};
const agyModelsPath = (() => {
  const p = join(tempRoot, 'models-agy.yaml');
  writeFileSync(p, stringify(AGY_MODELS));
  return p;
})();
const AGY_COMMON = ['--repo', repoRoot, '--policy', policyPath, '--models', agyModelsPath];

/** Antigravity だけを提供する匿名の `orchestrator_capabilities` 生出力（model-g1 / model-g2 は別グループのモデル）。 */
function capsAgy(): Record<string, unknown> {
  return {
    providers: [
      {
        providerInstanceId: 'provider-g',
        driverKind: 'antigravity',
        displayName: ORG,
        models: ['model-g1', 'model-g2'].map((id) => ({ id, options: [{ id: 'effort', values: ['low', 'medium', 'high'] }] })),
        runtimeModes: ['full-access'],
        canRunChildTask: true,
        canRunCrossProviderChildTask: true,
        constraints: [],
      },
    ],
    features: {},
  };
}

describe('AO-024: Antigravity は agy login --status で課金が確認でき、modelIds で対応付けたモデルのルートが正しいプールで選択・起動される', () => {
  it('E2E: ルートがモデルごとに別プール（pool-gem / pool-3p）へ結び付き、subscription-verified で選択 → t3 起動。login --status は 0 トークンの 1 回だけ', async () => {
    const world = new World();
    const client = new McpClient();
    const stderr = new Sink();
    const done = runCli(['mcp', '--live', '--db', ':memory:', ...AGY_COMMON], baseDeps(world, { mcpInput: client.input, mcpOutput: client.output, stderr, stdout: new Sink() }));
    await client.request('initialize', {});
    await client.call('submit_catalog_snapshot', { capabilities: capsAgy(), capturedAt: world.clock().toISOString() });
    const caps2 = await client.call('get_capabilities', {});
    const routes = caps2.s.routes as Array<{ routeId: string; usagePool?: unknown; billing?: { class?: string } }>;
    assert.deepEqual(routes.map((r) => r.routeId).sort(), [
      'provider-g::model-g1::high',
      'provider-g::model-g1::low',
      'provider-g::model-g1::medium',
      'provider-g::model-g2::high',
      'provider-g::model-g2::low',
      'provider-g::model-g2::medium',
    ]);
    const quota = await client.call('get_quota_status', { refresh: true });
    const pools = quota.s.pools as Array<{ poolId: string; windows: Array<{ windowId: string; fresh: boolean }> }>;
    assert.deepEqual(pools.map((p) => p.poolId).sort(), ['pool-3p', 'pool-gem']);
    for (const pool of pools) assert.deepEqual(pool.windows.map((w) => w.windowId).sort(), ['five_hour', 'weekly']);

    for (const [model, pool] of [['model-g1', 'pool-gem'], ['model-g2', 'pool-3p']] as const) {
      const plan = (await client.call('plan_task', { analysis: analysis(`task-${model}`, pool), environment: env(), requestedRouteId: `provider-g::${model}::high`, refreshQuota: true })).s;
      assert.equal(plan.outcome, 'selected', JSON.stringify(exclusionReasons(plan)));
      const dispatched = (await client.call('dispatch_task', { runId: plan.runId, taskId: `task-${model}`, planId: plan.planId, idempotencyKey: `agy-${model}`, packet: packet(`task-${model}`) })).s;
      assert.equal(dispatched.launched, true, JSON.stringify(dispatched));
      assert.equal(dispatched.routeCheck, 'match');
    }
    const starts = world.t3Calls('start');
    assert.deepEqual(
      starts.map((c) => [c.args[c.args.indexOf('--provider') + 1], c.args[c.args.indexOf('--model') + 1]]),
      [['provider-g', 'model-g1'], ['provider-g', 'model-g2']],
    );
    const loginCalls = world.calls.filter((c) => c.command.endsWith('/agy') && c.args[0] === 'login');
    assert.ok(loginCalls.length >= 1 && loginCalls.every((c) => c.args.join(' ') === 'login --status'));
    assert.equal(world.calls.filter((c) => c.command.endsWith('/agy') && c.args[0] !== 'login' && c.args[0] !== 'usage').length, 0, 'agy は 0 トークンの 2 コマンドだけ');
    client.input.end();
    assert.equal(await done, 0);
  });

  const unknownLogins: Array<[string, { stdout: string; stderr?: string; exitCode?: number }]> = [
    ['未ログイン（終了コード 1）', { stdout: '', stderr: 'Not signed in', exitCode: 1 }],
    ['API キー表記', { stdout: `Signed in as ${AGY_ACCOUNT_MARKER} (API key).` }],
    ['付記', { stdout: `${AGY_LOGIN_SUCCESS} (revoked)` }],
    ['複数行', { stdout: `${AGY_LOGIN_SUCCESS}\nplan: example` }],
  ];
  for (const [label, agyLogin] of unknownLogins) {
    it(`認証方式を確認できない（${label}）なら、課金は unknown でルートは作られず選択も起動もされない。アカウント識別子は出力に出ない`, async () => {
      const world = new World({ agyLogin });
      await withAgy(world, async (s) => {
        await s.submit(capsAgy());
        const routes = (await s.client.call('get_capabilities', {})).s.routes as unknown[];
        assert.deepEqual(routes, []);
        const plan = await s.plan('task-unknown', { refreshQuota: true });
        assert.notEqual(plan.outcome, 'selected');
        assert.equal(world.t3Calls('start').length, 0);
        assertNoSecrets('agy unknown responses', s.client.raw);
      });
      const doctor = await cli(['doctor', '--live', '--json', ...AGY_COMMON], world);
      assertNoSecrets('agy unknown doctor', doctor.out + doctor.err);
    });
  }

  it('R1-2: 課金申告（billingAttestation）が無い設定は、OAuth・使用量報告があってもルートが作られず選択・起動されない。doctor --live は申告の必要性を固定文言で案内する', async () => {
    const dir = tempDir('agy unattested');
    const noAttestPath = join(dir, 'models-unattested.yaml');
    writeFileSync(noAttestPath, stringify({ ...AGY_MODELS, bindings: AGY_MODELS.bindings.map(({ billingAttestation: _omitted, ...rest }) => rest) }));
    const common = ['--repo', repoRoot, '--policy', policyPath, '--models', noAttestPath];
    const world = new World();
    const client = new McpClient();
    const done = runCli(['mcp', '--live', '--db', ':memory:', ...common], baseDeps(world, { mcpInput: client.input, mcpOutput: client.output, stderr: new Sink(), stdout: new Sink() }));
    await client.request('initialize', {});
    await client.call('submit_catalog_snapshot', { capabilities: capsAgy(), capturedAt: world.clock().toISOString() });
    assert.deepEqual((await client.call('get_capabilities', {})).s.routes, []);
    const plan = (await client.call('plan_task', { analysis: analysis('task-unattested', 'pool-gem'), environment: env(), refreshQuota: true })).s;
    assert.notEqual(plan.outcome, 'selected');
    assert.equal(world.t3Calls('start').length, 0);
    client.input.end();
    assert.equal(await done, 0);

    const file = join(dir, 'caps.json');
    writeCatalogFile(file, JSON.stringify({ capabilities: capsAgy(), capturedAt: world.clock().toISOString() }));
    const res = await cli(['doctor', '--live', '--json', '--catalog', file, ...common], world);
    const billing = (JSON.parse(res.out) as { checks: Array<{ id: string; status: string; details: string[] }> }).checks.find((c) => c.id === 'billing');
    assert.equal(billing?.status, 'warn');
    assert.ok(billing?.details.includes('provider-g: UNKNOWN billing — excluded from routing'), JSON.stringify(billing?.details));
    assert.ok(billing?.details.some((d) => d.startsWith('provider-g: ') && d.includes('billingAttestation: subscription-no-overflow')), JSON.stringify(billing?.details));
    assertNoSecrets('agy unattested doctor', res.out + res.err);
  });

  it('R1-1: 異なる quotaGroup が同じ accountPoolId を共有する設定は読込時に拒否され、doctor / mcp --live は起動も選択もしない', async () => {
    const dir = tempDir('agy shared pool');
    const sharedPath = join(dir, 'models-shared.yaml');
    writeFileSync(sharedPath, stringify({ ...AGY_MODELS, bindings: AGY_MODELS.bindings.map((b) => ({ ...b, accountPoolId: 'pool-gem' })) }));
    const common = ['--repo', repoRoot, '--policy', policyPath, '--models', sharedPath];
    const world = new World();
    const doctor = await cli(['doctor', '--live', '--json', ...common], world);
    assert.equal(doctor.code, 1);
    assert.equal(doctor.out, '');
    // Issue #47: ZodError は message（設定値を含みうる）を出さない。ローダーがルートスキーマで安全化した `パス:コード` だけを出す
    // （固定のフィールド名 `bindings` / `accountPoolId` は残り、プール ID の値や custom の message は出ない）
    assert.match(doctor.err, /schema validation failed \(bindings\.1\.accountPoolId:custom\)/);
    assert.ok(!doctor.err.includes('pool-gem'), doctor.err);
    assert.ok(!doctor.err.includes('unknown accountPoolId'), doctor.err);
    const mcp = await cli(['mcp', '--live', '--db', ':memory:', ...common], world);
    assert.notEqual(mcp.code, 0);
    assert.equal(world.t3Calls('start').length, 0);
    assert.equal(world.calls.filter((c) => c.command.endsWith('/agy') && c.args[0] === 'usage').length, 0, '設定エラーでは使用量も取得しない');
  });

  it('doctor --live: Antigravity の課金は subscription-verified・使用量は 2 プールとも fresh。modelIds が無い従来の設定は pool-unbound を警告する', async () => {
    const dir = tempDir('agy doctor');
    const world = new World();
    const file = join(dir, 'caps.json');
    writeCatalogFile(file, JSON.stringify({ capabilities: capsAgy(), capturedAt: world.clock().toISOString() }));
    const res = await cli(['doctor', '--live', '--json', '--catalog', file, ...AGY_COMMON], world);
    const checks = (JSON.parse(res.out) as { checks: Array<{ id: string; status: string; details: string[] }> }).checks;
    const byId = Object.fromEntries(checks.map((c) => [c.id, c]));
    assert.deepEqual(byId.billing?.details, ['provider-g: subscription-verified']);
    assert.deepEqual(byId.liveQuota?.details, ['pool-gem: fresh (ok)', 'pool-3p: fresh (ok)']);
    assert.equal(byId.catalog?.status, 'ok');
    assertNoSecrets('agy doctor json', res.out + res.err);

    // modelIds を外した従来の設定: 同じプロバイダーに 2 グループがあるとモデルとの対応が決まらず、doctor が警告する
    const legacyPath = join(dir, 'models-legacy.yaml');
    writeFileSync(legacyPath, stringify({ ...AGY_MODELS, bindings: AGY_MODELS.bindings.map((b) => ({ ...b, match: { providerInstanceId: b.match.providerInstanceId, quotaGroup: b.match.quotaGroup } })) }));
    const legacy = await cli(['doctor', '--live', '--json', '--catalog', file, '--repo', repoRoot, '--policy', policyPath, '--models', legacyPath], world);
    const legacyCatalog = (JSON.parse(legacy.out) as { checks: Array<{ id: string; status: string; details: string[] }> }).checks.find((c) => c.id === 'catalog');
    assert.equal(legacyCatalog?.status, 'warn');
    assert.ok(legacyCatalog?.details.some((d) => d.startsWith('pool-unbound: provider-g/model-g1')), JSON.stringify(legacyCatalog?.details));
  });
});

describe('AO-024: 秘密値非残留 — agy login --status のアカウント識別子が出力・ログ・SQLite（WAL を含む全テーブル）のどこにも残らない', () => {
  it('フルフロー（提出 → 計画 → 起動 → 結果報告 → 使用量変動）の全出力と DB を、接続を開いたまま（WAL を含む）と閉じた後の両方で走査する', async () => {
    const dir = tempDir('agy residue');
    const dbPath = join(dir, 'state db.sqlite');
    const world = new World();
    const transcript: string[] = [];
    const client = new McpClient();
    const stderr = new Sink();
    const stdout = new Sink();
    const done = runCli(['mcp', '--live', '--db', dbPath, ...AGY_COMMON], baseDeps(world, { mcpInput: client.input, mcpOutput: client.output, stderr, stdout }));
    await client.request('initialize', {});
    await client.call('submit_catalog_snapshot', { capabilities: capsAgy(), capturedAt: world.clock().toISOString() });
    await client.call('submit_catalog_snapshot', { capabilities: { providers: BAD_INPUT }, capturedAt: world.clock().toISOString() });
    transcript.push(JSON.stringify((await client.call('get_quota_status', { refresh: true })).s));
    const plan = (await client.call('plan_task', { analysis: analysis('task-s', 'pool-gem'), environment: env(), requestedRouteId: 'provider-g::model-g1::high', refreshQuota: true })).s;
    assert.equal(plan.outcome, 'selected', JSON.stringify(exclusionReasons(plan)));
    const dispatched = (await client.call('dispatch_task', { runId: plan.runId, taskId: 'task-s', planId: plan.planId, idempotencyKey: 'agy-residue-key', packet: packet('task-s') })).s;
    assert.equal(dispatched.launched, true, JSON.stringify(dispatched));
    const attempt = rec(dispatched.attempt);
    await client.call('report_result', {
      runId: plan.runId,
      taskId: 'task-s',
      attemptId: attempt.attemptId,
      outcome: 'completed',
      externalTerminationConfirmed: true,
      evidence: { checks: [{ name: 'unit', result: 'pass' }], reviewed: true },
    });
    transcript.push(JSON.stringify((await client.call('get_run_status', { runId: plan.runId })).s));
    // 全テーブルに 1 行以上入れる: 未登録ルートの明示指定（needs-approval → approvals）と、予約のない窓の使用量減少（unattributed_drift）
    const needsApproval = (await client.call('plan_task', { analysis: analysis('task-na', 'pool-gem'), environment: env(), requestedRouteId: 'provider-z::model-z::high' })).s;
    assert.equal(needsApproval.outcome, 'needs-approval');
    world.advance(MAX_AGE + 10);
    world.behavior.agyRemaining = 0.3;
    transcript.push(JSON.stringify((await client.call('get_quota_status', { refresh: true })).s));
    transcript.push(JSON.stringify((await client.call('get_capabilities', {})).s));

    const walPath = `${dbPath}-wal`;
    assert.ok(existsSync(walPath), '接続中は WAL ファイルが存在する');
    assert.ok(readFileSync(walPath).length > 0, 'WAL ファイルは空でない（コミット済みの書込みを含む）');
    assertNoSecrets('agy sqlite bytes (open, incl. WAL)', dbBytes(dbPath));
    assertNoSecrets('agy wal bytes (open)', readFileSync(walPath).toString('latin1'));
    const openCounts = tableRowCounts(dbPath);
    const emptyTables = Object.entries(openCounts).filter(([, n]) => n < 1).map(([name]) => name);
    assert.deepEqual(emptyTables, [], '全ての永続テーブルに 1 行以上ある状態で走査する（空のテーブルは何も検証できない）');

    client.input.end();
    assert.equal(await done, 0);

    // マーカーを含む出力を実際に受け取っている（走査が空振りしていない）
    const loginCall = world.calls.find((c) => c.command.endsWith('/agy') && c.args[0] === 'login');
    assert.ok(loginCall, 'agy login --status が実行された');
    assert.ok(AGY_LOGIN_SUCCESS.includes(AGY_ACCOUNT_MARKER));
    assertNoSecrets('agy mcp responses', client.raw);
    assertNoSecrets('agy mcp transcript', transcript.join('\n'));
    assertNoSecrets('agy mcp log (stderr)', stderr.text);
    assertNoSecrets('agy cli stdout', stdout.text);
    assertNoSecrets('agy sqlite bytes (closed)', dbBytes(dbPath));
    assert.deepEqual(tableRowCounts(dbPath), { ...openCounts, writer_lease: 0 }, '閉じた後も同じ行数（走査対象が変わっていない）。リース行だけ解放で消える');
    // 課金根拠は区分と固定ラベルだけが残る（認証方式の表記・アカウントは残らない）
    assert.ok(!dbBytes(dbPath).includes('Google OAuth'), '成功行の文言（出力の断片）も DB に残らない');
  });

  it('認証方式を確認できなかったときの出力（アカウント識別子入りの API キー表記・stderr）も、応答・ログ・CLI 出力・DB のどこにも残らない', async () => {
    const dir = tempDir('agy residue unknown');
    const dbPath = join(dir, 'state db.sqlite');
    const world = new World({ agyLogin: { stdout: `Signed in as ${AGY_ACCOUNT_MARKER} (API key).`, stderr: `warning: ${AGY_ACCOUNT_MARKER}`, exitCode: 1 } });
    const client = new McpClient();
    const stderr = new Sink();
    const stdout = new Sink();
    const done = runCli(['mcp', '--live', '--db', dbPath, ...AGY_COMMON], baseDeps(world, { mcpInput: client.input, mcpOutput: client.output, stderr, stdout }));
    await client.request('initialize', {});
    await client.call('submit_catalog_snapshot', { capabilities: capsAgy(), capturedAt: world.clock().toISOString() });
    const quota = await client.call('get_quota_status', { refresh: true });
    const caps2 = await client.call('get_capabilities', {});
    const plan = (await client.call('plan_task', { analysis: analysis('task-u', 'pool-gem'), environment: env(), refreshQuota: true })).s;
    assert.notEqual(plan.outcome, 'selected');
    assert.ok(world.calls.some((c) => c.command.endsWith('/agy') && c.args[0] === 'login'), 'login --status が実行された');
    assertNoSecrets('agy unknown responses', client.raw + JSON.stringify(quota.s) + JSON.stringify(caps2.s));
    const walPath = `${dbPath}-wal`;
    if (existsSync(walPath)) assertNoSecrets('agy unknown wal (open)', readFileSync(walPath).toString('latin1'));
    assertNoSecrets('agy unknown sqlite (open)', dbBytes(dbPath));
    client.input.end();
    assert.equal(await done, 0);
    assertNoSecrets('agy unknown cli', stdout.text + stderr.text);
    assertNoSecrets('agy unknown sqlite (closed)', dbBytes(dbPath));
    const doctor = await cli(['doctor', '--live', '--json', ...AGY_COMMON], world);
    assertNoSecrets('agy unknown doctor', doctor.out + doctor.err);
  });
});

/** `mochiya mcp --live`（Antigravity 用の設定）を起動して fn を実行する。 */
async function withAgy<T>(world: World, fn: (s: Session) => Promise<T>): Promise<T> {
  const client = new McpClient();
  const stderr = new Sink();
  const stdout = new Sink();
  const done = runCli(['mcp', '--live', '--db', ':memory:', ...AGY_COMMON], baseDeps(world, { mcpInput: client.input, mcpOutput: client.output, stderr, stdout }));
  await client.request('initialize', {});
  const session: Session = {
    client,
    world,
    stderr,
    stdout,
    plan: async (taskId, extra = {}) => (await client.call('plan_task', { analysis: analysis(taskId, 'pool-gem'), environment: env(), ...extra })).s,
    dispatch: async (plan, taskId, key) => (await client.call('dispatch_task', { runId: plan.runId, taskId, planId: plan.planId, idempotencyKey: key, packet: packet(taskId) })).s,
    submit: (raw = capsAgy(), capturedAt = world.clock().toISOString()) => client.call('submit_catalog_snapshot', { capabilities: raw, capturedAt }),
  };
  try {
    return await fn(session);
  } finally {
    client.input.end();
    assert.equal(await done, 0);
  }
}
