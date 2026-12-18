/**
 * `mochiya` CLI（AO-009）。
 *
 *   mochiya doctor [--json] [--live [--catalog <file>]] [--repo <dir>] [--policy <path>] [--models <path>]
 *   mochiya plan --dry-run [--json] [--live [--catalog <file>]] [--input <file>] [--db <path>] [--repo <dir>] [--policy <path>] [--models <path>]
 *   mochiya run [--json] [--live [--catalog <file>]] [--input <file>] [--db <path>] [--repo <dir>] [--policy <path>] [--models <path>]
 *   mochiya mcp [--live [--catalog <file>]] [--db <path>] [--repo <dir>] [--policy <path>] [--models <path>]
 *   mochiya task show <file> [--json] [--repo <dir>] [--policy <path>] [--models <path>]
 *
 * - `plan --dry-run` / `run` は `--input <file>`（plan / run の既存形式）のかわりに `--task <file>`（タスク 1 件分の最小入力、AO-019）を
 *   取れる。`--task` は目的・taskId・基準コミット・パス境界を 1 か所から生成し、計画とパケットを必ず一致させる（`task-input.ts`）。
 *   `--task` と `--input` は排他（使い方の誤り: 終了コード 2）。`task show` は生成結果（`run --input` と同じ形）を出すだけで、何も起動しない。
 * - `plan --dry-run` は外部起動を一切行わず、`DecisionRecord` と強制範囲外通知を出力する。
 * - `run` は `MochiyaOrchestratorService`（`plan_task` → `dispatch_task`）経由の管理実行だけを行い、
 *   承認待ち・安全停止・実行先不一致停止を構造化して出力する（終了コード 3）。
 * - `mcp` はローカル stdio MCP サーバーを起動する（ネットワーク待受なし）。
 * - 実行時の依存（ライブカタログ・AgentRunner・QuotaSource）は `createRuntime` で注入する。既定の構成はライブカタログを
 *   持たないため全ルートが catalog-missing となり、何も起動しない（安全側）。
 * - `--live`（明示 opt-in、AO-016）を付けたときだけ `createLiveRuntime`（`live-runtime.ts`）で、T3 `orchestrator_capabilities`
 *   スナップショット（MCP `submit_catalog_snapshot` または `--catalog <file>`）・0 トークンの課金/使用量プローブ・`T3AgentRunner`
 *   を接続する。`--catalog` は `--live` なしでは使い方の誤り（終了コード 2）。有効なスナップショットが無ければ全ルート
 *   catalog-missing（安全停止。エラーではない）。
 *
 * 終了コード: 0 = 成功 / 1 = 実行時エラー / 2 = 使い方の誤り / 3 = 安全停止・承認待ち・拒否。
 */
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { pathToFileURL } from 'node:url';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { SafeProcessRunner } from '../adapters/platform/process-runner.ts';
import type { BinaryResolver, ProcessRunner } from '../core/contracts/ports.ts';
import type { ModelsConfig, PolicyConfig } from '../core/contracts/schemas.ts';
import { loadModelsConfig, loadPolicyConfig } from '../core/config/loader.ts';
import { redactText, redactValue, summarizeError } from '../core/redaction/redact.ts';
import type { PoolObservation, RouterRoute } from '../core/router/router.ts';
import { ENFORCEMENT_NOTICE, MochiyaOrchestratorService } from '../mcp/service.ts';
import type { MochiyaToolResult, RouteCatalogSnapshot } from '../mcp/service.ts';
import { MochiyaStdioMcpServer } from '../mcp/stdio-server.ts';
import type { CatalogSubmissionPort } from '../mcp/stdio-server.ts';
import { SqliteStorage } from '../storage/index.ts';
import { formatDoctorReport, runDoctor } from './doctor.ts';
import type { DoctorCatalog } from './doctor.ts';
import { createLiveRuntime } from './live-runtime.ts';
import type { LiveDiagnostics, LiveRuntime, LiveRuntimeOptions } from './live-runtime.ts';
import { readGitEnvironment } from './task-environment.ts';
import { TaskInputError, buildRunInput, loadTaskFile } from './task-input.ts';
import type { GeneratedRunInput } from './task-input.ts';

export const USAGE = `usage:
  mochiya doctor [--json] [--live [--catalog <file>]] [--repo <dir>] [--policy <path>] [--models <path>]
  mochiya plan --dry-run [--json] [--live [--catalog <file>]] (--input <file> | --task <file>) [--db <path>] [--repo <dir>] [--policy <path>] [--models <path>]
  mochiya run [--json] [--live [--catalog <file>]] (--input <file> | --task <file>) [--db <path>] [--repo <dir>] [--policy <path>] [--models <path>]
  mochiya task show <file> [--json] [--repo <dir>] [--policy <path>] [--models <path>]
  mochiya mcp [--live [--catalog <file>]] [--db <path>] [--repo <dir>] [--policy <path>] [--models <path>]
  mochiya --help

  --live     明示 opt-in。T3 のライブカタログ・0 トークンの課金/使用量確認・T3 起動を接続する（既定は何も起動しない）
  --catalog  --live 用。orchestrator_capabilities の出力ファイル（MCP 経由なら submit_catalog_snapshot で渡す）
  --input    plan / run の入力（plan_task の引数、または { plan, packet, idempotencyKey? }）
  --task     タスク 1 件分の最小入力。plan と packet を 1 か所から生成する（--input とは同時に使えない）
`;

/** `--live` で、同じ DB の起動可能ライターのリースを別のプロセスが保持しているときに stderr へ出す案内（R6）。 */
export const WRITER_LEASE_NOT_HELD_MESSAGE =
  'mochiya: この DB の書込み権（起動可能ライターのリース）を別の Mochiya プロセスが保持しているため、このプロセスは起動できません（読み取り専用で動作し、' +
  'plan_task / dispatch_task / cancel_run / replan_task / report_result 等の状態変更ツールは writer-lease-held で拒否されます）。' +
  '別の --db を指定するか、もう一方のプロセスを停止してから起動し直してください。';

/** `--live` で、DB ファイル（または `-wal` / `-shm`）がハードリンクされていて書込み権を取れないときに stderr へ出す案内（R8-1）。 */
export const DB_HARDLINKED_MESSAGE =
  'mochiya: この DB ファイル（または -wal / -shm）がハードリンクされている（nlink > 1）ため、書込み権（起動可能ライターのリース）を取得できません。' +
  '別名で開いたプロセスが別の WAL で同時に書き、二重起動になるのを防ぐためです（読み取り専用で動作し、状態変更ツールは writer-lease-held で拒否されます）。' +
  'ハードリンクを解除し、実パスだけを --db に指定して起動し直してください。';

export const EXIT = { ok: 0, error: 1, usage: 2, halted: 3 } as const;

export interface CliWriter {
  write(chunk: string): unknown;
}

/** CLI が必要とするサービスの最小形。 */
export interface CliService {
  callTool(name: string, args: unknown): Promise<MochiyaToolResult>;
}

export interface CliRuntime {
  service: CliService;
  close(): void;
  /** `--live` のときだけ設定される `submit_catalog_snapshot` の受け口。 */
  catalogSubmission?: CatalogSubmissionPort;
}

export interface CliRuntimeOptions {
  repoRoot: string;
  dbPath: string;
  policyPath: string;
  modelsPath: string;
}

export interface CliDeps {
  stdout?: CliWriter;
  stderr?: CliWriter;
  cwd?: string;
  env?: Record<string, string | undefined>;
  platform?: NodeJS.Platform;
  binaryResolver?: BinaryResolver;
  catalog?: DoctorCatalog | null;
  billingEvidence?: ReadonlyArray<{ routeId: string; billing: unknown }> | null;
  quotaSnapshots?: readonly PoolObservation[] | null;
  now?: () => Date;
  /** 実行時の構成（サービス・ストレージ）。未指定なら `createDefaultRuntime`。 */
  createRuntime?: (options: CliRuntimeOptions) => CliRuntime | Promise<CliRuntime>;
  /** `--live` の実行時構成。未指定なら `createLiveRuntime`。 */
  createLiveRuntime?: (options: LiveRuntimeOptions) => LiveRuntime | Promise<LiveRuntime>;
  /** `--live` の外部プロセス実行（既定は `SafeProcessRunner`）。 */
  processRunner?: ProcessRunner;
  /** `--task` / `task show` が作業ツリーの Git 状態を読むための実行器（既定は `SafeProcessRunner`）。 */
  gitRunner?: ProcessRunner;
  mcpInput?: Readable;
  mcpOutput?: Writable;
}

// ---------------------------------------------------------------------------
// 引数解析
// ---------------------------------------------------------------------------

class UsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UsageError';
  }
}

interface ParsedArgs {
  command: 'doctor' | 'plan' | 'run' | 'mcp' | 'task' | 'help';
  json: boolean;
  dryRun: boolean;
  input: string | null;
  /** `--task <file>`、または `task show <file>` のファイル。 */
  task: string | null;
  repo: string | null;
  policy: string | null;
  models: string | null;
  db: string | null;
  live: boolean;
  catalog: string | null;
}

const VALUE_FLAGS: Record<ParsedArgs['command'], readonly string[]> = {
  doctor: ['--repo', '--policy', '--models', '--catalog'],
  plan: ['--input', '--task', '--db', '--repo', '--policy', '--models', '--catalog'],
  run: ['--input', '--task', '--db', '--repo', '--policy', '--models', '--catalog'],
  mcp: ['--db', '--repo', '--policy', '--models', '--catalog'],
  task: ['--repo', '--policy', '--models'],
  help: [],
};
const BOOL_FLAGS: Record<ParsedArgs['command'], readonly string[]> = {
  doctor: ['--json', '--live'],
  plan: ['--json', '--dry-run', '--live'],
  run: ['--json', '--live'],
  mcp: ['--live'],
  task: ['--json'],
  help: [],
};

function blankArgs(command: ParsedArgs['command']): ParsedArgs {
  return { command, json: false, dryRun: false, input: null, task: null, repo: null, policy: null, models: null, db: null, live: false, catalog: null };
}

export function parseArgs(argv: readonly string[]): ParsedArgs {
  if (argv.length === 0) throw new UsageError('missing command');
  if (argv.includes('--help') || argv.includes('-h') || argv[0] === 'help') return blankArgs('help');
  const command = argv[0];
  if (command !== 'doctor' && command !== 'plan' && command !== 'run' && command !== 'mcp' && command !== 'task') throw new UsageError('unknown command');
  const out = blankArgs(command);
  let start = 1;
  if (command === 'task') {
    // `task show <file>`: サブコマンドとファイルは位置引数（それ以降はフラグ）
    if (argv[1] !== 'show') throw new UsageError('unknown task subcommand (expected: task show <file>)');
    const file = argv[2];
    if (file === undefined || file === '' || file.startsWith('-')) throw new UsageError('missing <file> for task show');
    out.task = file;
    start = 3;
  }
  for (let i = start; i < argv.length; i += 1) {
    const arg = argv[i] as string;
    const eq = arg.startsWith('--') ? arg.indexOf('=') : -1;
    const flag = eq > 0 ? arg.slice(0, eq) : arg;
    if (BOOL_FLAGS[command].includes(flag) && eq < 0) {
      if (flag === '--json') out.json = true;
      if (flag === '--dry-run') out.dryRun = true;
      if (flag === '--live') out.live = true;
      continue;
    }
    if (VALUE_FLAGS[command].includes(flag)) {
      let value: string | undefined;
      if (eq > 0) value = arg.slice(eq + 1);
      else {
        value = argv[i + 1];
        i += 1;
      }
      if (value === undefined || value === '' || (eq < 0 && value.startsWith('--'))) throw new UsageError(`missing value for ${flag}`);
      const key = flag.slice(2) as 'input' | 'task' | 'repo' | 'policy' | 'models' | 'db' | 'catalog';
      out[key] = value;
      continue;
    }
    throw new UsageError(arg.startsWith('-') ? `unknown flag ${flag}` : 'unexpected argument');
  }
  if (out.catalog !== null && !out.live) throw new UsageError('--catalog requires --live');
  if (command === 'plan' && !out.dryRun) throw new UsageError('plan requires --dry-run (use `mochiya run` for managed execution)');
  if (out.task !== null && out.input !== null) throw new UsageError('--task and --input are mutually exclusive');
  if ((command === 'plan' || command === 'run') && out.input === null && out.task === null) throw new UsageError('missing --input <file> or --task <file>');
  return out;
}

// ---------------------------------------------------------------------------
// 既定の実行時構成
// ---------------------------------------------------------------------------

/**
 * ライブカタログなしの既定カタログ。モデル設定のプロファイルをルートとして並べるが、ライブカタログで確認できないため
 * すべて `inLiveCatalog: false`・課金 `unknown` とし、ルーターは HF-1 / HF-2 で除外する（何も起動しない）。
 */
export function offlineCatalog(models: ModelsConfig, policy: PolicyConfig): RouteCatalogSnapshot {
  const effort = policy.routing.autoEffortLevels[0] ?? 'medium';
  const routes: RouterRoute[] = models.profiles.map((p) => {
    const binding = models.bindings.find((b) => b.match.providerInstanceId === p.providerInstanceId);
    return {
      routeId: `${p.providerInstanceId}::${p.modelId}::${effort}`,
      providerInstanceId: p.providerInstanceId,
      modelId: p.modelId,
      reasoningEffort: effort,
      providerOptions: {},
      usagePool: { accountPoolId: binding?.accountPoolId ?? null, modelScopedPoolIds: [] },
      billing: { class: 'unknown', verifiedAt: null, evidence: [] },
      allowedInvocations: models.routes.defaults.allowedInvocations,
      profile: { tier: p.tier, capabilities: p.capabilities, suitabilityPriors: p.suitabilityPriors, providerInstanceId: p.providerInstanceId },
      ...(p.modelFamilyKey === undefined ? {} : { modelFamilyKey: p.modelFamilyKey }),
      catalogVersion: 'offline',
      availability: { inLiveCatalog: false, providerEnabled: false, authenticated: false, optionValuesSupported: false },
    };
  });
  return { catalogVersion: 'offline', routes, runtimeModes: [] };
}

/** 既定の構成: ファイル（または `:memory:`）SQLite + ライブカタログなし + AgentRunner なし。 */
export function createDefaultRuntime(options: CliRuntimeOptions): CliRuntime {
  const policy = loadPolicyConfig(options.policyPath);
  const models = loadModelsConfig(options.modelsPath);
  const storage = new SqliteStorage({ dbPath: options.dbPath });
  const service = new MochiyaOrchestratorService({ storage, policy, models, catalog: { getCatalog: () => offlineCatalog(models, policy) } });
  return { service, close: () => storage.close() };
}

// ---------------------------------------------------------------------------
// サブコマンド
// ---------------------------------------------------------------------------

function readInputFile(path: string): unknown {
  const text = readFileSync(path, 'utf8');
  // JSON は YAML のサブセットなので YAML パーサーで両方を読む
  return parseYaml(text);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function emit(out: CliWriter, json: boolean, payload: Record<string, unknown>, text: string[]): void {
  const safe = redactValue(payload);
  if (json) out.write(`${JSON.stringify(safe, null, 2)}\n`);
  else out.write(`${redactText(text.join('\n'))}\n`);
}

function summaryOf(result: MochiyaToolResult): string {
  const decision = result.decision;
  return isRecord(decision) && typeof decision.summary === 'string' ? decision.summary : '';
}

/** `--live` の実行時構成を開く。`--catalog` が読めない場合も安全停止（catalog-missing）で続行し、固定の理由コードだけを stderr へ出す。 */
async function openLiveRuntime(
  deps: CliDeps,
  args: ParsedArgs,
  options: CliRuntimeOptions,
  cwd: string,
  env: Record<string, string | undefined>,
  recoverOnStartup = false,
): Promise<LiveRuntime> {
  const runtime = await (deps.createLiveRuntime ?? createLiveRuntime)({
    ...options,
    offlineCatalog,
    catalogPath: args.catalog === null ? null : resolve(cwd, args.catalog),
    ...(deps.processRunner === undefined ? {} : { runner: deps.processRunner }),
    ...(deps.binaryResolver === undefined ? {} : { resolver: deps.binaryResolver }),
    ...(deps.env === undefined ? {} : { env }),
    ...(deps.now === undefined ? {} : { now: deps.now }),
  });
  if (runtime.catalogLoad !== null && !runtime.catalogLoad.ok) {
    (deps.stderr ?? process.stderr).write(`mochiya: --catalog was not loaded (${runtime.catalogLoad.reason}); all routes are catalog-missing\n`);
  }
  if (runtime.writerLease?.status === 'not-held') {
    const message = runtime.writerLease.denial === 'db-hardlinked' ? DB_HARDLINKED_MESSAGE : WRITER_LEASE_NOT_HELD_MESSAGE;
    (deps.stderr ?? process.stderr).write(`${message}（理由: ${runtime.writerLease.denial}）\n`);
  }
  // R8-2: 起動可能ライターになれたら、起動直後に 1 回だけ未解決の意図を照合する。外部起動の前にリースを失った旧ライターの意図は
  // 未起動と証明できれば解放される。結果（件数と固定コードだけ）を 1 行の構造化ログで stderr に出す。照合の失敗は起動を止めない。
  if (recoverOnStartup && runtime.recoverOnStartup !== undefined) {
    const summary = await runtime.recoverOnStartup();
    if (summary.status !== 'skipped') (deps.stderr ?? process.stderr).write(`mochiya: startup-recovery ${JSON.stringify(summary)}\n`);
  }
  return runtime;
}

/** `--repo` / `--policy` / `--models` の解決（既定は `<repo>/config/` の匿名テンプレート）。 */
function resolveConfigPaths(args: ParsedArgs, deps: CliDeps): { cwd: string; repoRoot: string; policyPath: string; modelsPath: string } {
  const cwd = deps.cwd ?? process.cwd();
  const repoRoot = resolve(cwd, args.repo ?? '.');
  return {
    cwd,
    repoRoot,
    policyPath: resolve(cwd, args.policy ?? join(repoRoot, 'config', 'policies.yaml')),
    modelsPath: resolve(cwd, args.models ?? join(repoRoot, 'config', 'models.example.yaml')),
  };
}

async function withRuntime<T>(deps: CliDeps, args: ParsedArgs, fn: (runtime: CliRuntime) => Promise<T>): Promise<T> {
  // 起動直後の照合は、状態を変える常駐・実行コマンド（`mcp` / `run`）だけ。`plan --dry-run` は DB を変更しない
  const recoverOnStartup = args.command === 'mcp' || args.command === 'run';
  const { cwd, repoRoot, policyPath, modelsPath } = resolveConfigPaths(args, deps);
  const env = deps.env ?? process.env;
  const runtimeOptions: CliRuntimeOptions = {
    repoRoot,
    dbPath: args.db === null ? (env.MOCHIYA_DB_PATH ?? ':memory:') : args.db === ':memory:' ? ':memory:' : resolve(cwd, args.db),
    policyPath,
    modelsPath,
  };
  const runtime = args.live ? await openLiveRuntime(deps, args, runtimeOptions, cwd, env, recoverOnStartup) : await (deps.createRuntime ?? createDefaultRuntime)(runtimeOptions);
  try {
    return await fn(runtime);
  } finally {
    runtime.close();
  }
}

async function cmdDoctor(args: ParsedArgs, deps: CliDeps, out: CliWriter): Promise<number> {
  const cwd = deps.cwd ?? process.cwd();
  const repoRoot = resolve(cwd, args.repo ?? '.');
  // `--live`: 0 トークンの状態確認コマンドでカタログ・課金・使用量の診断入力を集める（ストレージは使わず `:memory:`）。
  let liveInput: LiveDiagnostics | null = null;
  if (args.live) {
    const env = deps.env ?? process.env;
    const runtimeOptions: CliRuntimeOptions = {
      repoRoot,
      dbPath: ':memory:',
      policyPath: resolve(cwd, args.policy ?? join(repoRoot, 'config', 'policies.yaml')),
      modelsPath: resolve(cwd, args.models ?? join(repoRoot, 'config', 'models.example.yaml')),
    };
    const runtime = await openLiveRuntime(deps, args, runtimeOptions, cwd, env);
    try {
      liveInput = await runtime.diagnose();
    } finally {
      runtime.close();
    }
  }
  const report = runDoctor({
    repoRoot,
    ...(deps.platform === undefined ? {} : { platform: deps.platform }),
    ...(deps.binaryResolver === undefined ? {} : { binaryResolver: deps.binaryResolver }),
    ...(deps.env === undefined ? {} : { env: deps.env }),
    ...(liveInput !== null
      ? { catalog: liveInput.doctorCatalog, billingEvidence: liveInput.billingEvidence, live: liveInput.live }
      : {
          ...(deps.catalog === undefined ? {} : { catalog: deps.catalog }),
          ...(deps.billingEvidence === undefined ? {} : { billingEvidence: deps.billingEvidence }),
        }),
    ...(deps.quotaSnapshots === undefined ? {} : { quotaSnapshots: deps.quotaSnapshots }),
    ...(deps.now === undefined ? {} : { now: deps.now }),
    ...(args.policy === null ? {} : { policyConfigPath: resolve(cwd, args.policy) }),
    ...(args.models === null ? {} : { modelsConfigPath: resolve(cwd, args.models) }),
  });
  if (args.json) out.write(`${JSON.stringify(report, null, 2)}\n`);
  else out.write(formatDoctorReport(report));
  return report.ok ? EXIT.ok : EXIT.error;
}

/**
 * `--task` / `task show`: タスクファイルと作業ツリーの Git 状態から、整合した `plan` / `packet` / 冪等キーを組み立てる（AO-019）。
 * 外部起動も DB 書込みもしない（Git は読み取りのみ）。`taskId` と冪等キーは呼び出しごとに新しく採番される。
 * 不正なタスクファイル・読めない設定は `TaskInputError`（固定文言。使い方の誤りとして終了コード 2）。
 */
async function buildTaskRunInput(args: ParsedArgs, deps: CliDeps): Promise<GeneratedRunInput> {
  const { cwd, repoRoot, policyPath, modelsPath } = resolveConfigPaths(args, deps);
  const task = loadTaskFile(resolve(cwd, args.task as string));
  let policy: PolicyConfig;
  let models: ModelsConfig;
  try {
    policy = loadPolicyConfig(policyPath);
    models = loadModelsConfig(modelsPath);
  } catch {
    throw new TaskInputError('the policy or models config could not be loaded (check --policy / --models)');
  }
  const now = (deps.now ?? (() => new Date()))();
  const git = await readGitEnvironment(deps.gitRunner ?? new SafeProcessRunner(), repoRoot);
  // 並行数は設定の上限（モード判定側の上限との小さい方）。実際の空きスロットはサービスが管理する
  const maxChildConcurrency = Math.min(policy.maxChildConcurrency, policy.modePolicy.maxChildConcurrency);
  return buildRunInput(task, {
    environment: { ...git, freeChildSlots: maxChildConcurrency, maxChildConcurrency, observedAt: now.toISOString() },
    poolIds: models.pools.map((pool) => pool.id),
    now,
  });
}

async function cmdPlan(args: ParsedArgs, deps: CliDeps, out: CliWriter): Promise<number> {
  const input: unknown = args.task !== null ? (await buildTaskRunInput(args, deps)).plan : readInputFile(resolve(deps.cwd ?? process.cwd(), args.input as string));
  if (!isRecord(input)) throw new UsageError('--input must contain a plan_task object');
  return withRuntime(deps, args, async (runtime) => {
    const result = await runtime.service.callTool('plan_task', { ...input, dryRun: true });
    emit(out, args.json, { status: result.ok ? 'planned' : 'rejected', launches: 0, result }, [
      `plan (dry-run): ${result.ok ? String(result.outcome) : `rejected (${String(result.reason ?? 'error')})`}`,
      `planId: ${String(result.planId ?? '-')}`,
      `launches: 0`,
      summaryOf(result),
      `notice: ${ENFORCEMENT_NOTICE}`,
    ]);
    return result.ok ? EXIT.ok : EXIT.halted;
  });
}

type RunStatusLabel = 'launched' | 'approval-required' | 'paused' | 'halted-route-mismatch' | 'unknown-outcome' | 'rejected';

async function cmdRun(args: ParsedArgs, deps: CliDeps, out: CliWriter): Promise<number> {
  const input: unknown = args.task !== null ? await buildTaskRunInput(args, deps) : readInputFile(resolve(deps.cwd ?? process.cwd(), args.input as string));
  if (!isRecord(input) || !isRecord(input.plan) || input.packet === undefined) {
    throw new UsageError('--input must contain { plan: <plan_task args>, packet: <TaskPacket>, idempotencyKey?, stepId? }');
  }
  const planArgs = input.plan;
  return withRuntime(deps, args, async (runtime) => {
    const plan = await runtime.service.callTool('plan_task', { ...planArgs, dryRun: false });
    let status: RunStatusLabel;
    let dispatch: MochiyaToolResult | null = null;
    if (!plan.ok) status = 'rejected';
    else if (plan.outcome === 'needs-approval') status = 'approval-required';
    else if (plan.outcome !== 'selected' || plan.dispatchable !== true) status = 'paused';
    else {
      const idempotencyKey = typeof input.idempotencyKey === 'string' && input.idempotencyKey !== '' ? input.idempotencyKey : `cli-${randomBytes(12).toString('hex')}`;
      dispatch = await runtime.service.callTool('dispatch_task', {
        runId: plan.runId,
        taskId: plan.taskId,
        planId: plan.planId,
        idempotencyKey,
        packet: input.packet,
        ...(typeof input.stepId === 'string' ? { stepId: input.stepId } : {}),
      });
      if (dispatch.halted === true) status = 'halted-route-mismatch';
      else if (dispatch.reason === 'LAUNCH_OUTCOME_UNKNOWN') status = 'unknown-outcome';
      else if (dispatch.ok && dispatch.launched === true) status = 'launched';
      else status = 'rejected';
    }
    emit(out, args.json, { status, plan, dispatch, enforcementNotice: ENFORCEMENT_NOTICE }, [
      `run: ${status}`,
      `plan: ${String(plan.outcome ?? plan.reason ?? '-')} (planId ${String(plan.planId ?? '-')})`,
      dispatch === null ? 'dispatch: not attempted' : `dispatch: ${dispatch.launched === true ? 'launched' : `not launched (${String(dispatch.reason ?? 'error')})`}`,
      summaryOf(plan),
      `notice: ${ENFORCEMENT_NOTICE}`,
    ]);
    return status === 'launched' ? EXIT.ok : EXIT.halted;
  });
}

/** `task show <file>`: 生成される `{ plan, packet, idempotencyKey }`（`run --input` と同じ形）を出力する。何も起動せず DB も使わない。 */
async function cmdTaskShow(args: ParsedArgs, deps: CliDeps, out: CliWriter): Promise<number> {
  const generated = await buildTaskRunInput(args, deps);
  emit(out, args.json, { ...generated }, [
    '# task show: タスクファイルから生成した run 入力（`run --input` と同じ形。何も起動していません）',
    '# taskId / idempotencyKey は実行のたびに採番されます。`run --task` は毎回新しい値を使うので、この出力はそのまま渡さず確認用に使ってください',
    stringifyYaml({ ...generated }, { aliasDuplicateObjects: false }).trimEnd(),
  ]);
  return EXIT.ok;
}

async function cmdMcp(args: ParsedArgs, deps: CliDeps, err: CliWriter): Promise<number> {
  return withRuntime(deps, args, async (runtime) => {
    const server = new MochiyaStdioMcpServer({
      service: runtime.service,
      ...(runtime.catalogSubmission === undefined ? {} : { catalogSubmission: runtime.catalogSubmission }),
      ...(deps.mcpInput === undefined ? {} : { input: deps.mcpInput }),
      ...(deps.mcpOutput === undefined ? {} : { output: deps.mcpOutput }),
      log: err,
    });
    await server.start();
    return EXIT.ok;
  });
}

/** CLI のエントリポイント（テストから直接呼べる）。終了コードを返す。 */
export async function runCli(argv: readonly string[], deps: CliDeps = {}): Promise<number> {
  const out = deps.stdout ?? process.stdout;
  const err = deps.stderr ?? process.stderr;
  let args: ParsedArgs;
  try {
    args = parseArgs(argv);
  } catch (error) {
    err.write(`mochiya: ${error instanceof Error ? redactText(error.message) : 'invalid arguments'}\n${USAGE}`);
    return EXIT.usage;
  }
  try {
    switch (args.command) {
      case 'help':
        out.write(USAGE);
        return EXIT.ok;
      case 'doctor':
        return await cmdDoctor(args, deps, out);
      case 'plan':
        return await cmdPlan(args, deps, out);
      case 'run':
        return await cmdRun(args, deps, out);
      case 'mcp':
        return await cmdMcp(args, deps, err);
      case 'task':
        return await cmdTaskShow(args, deps, out);
    }
  } catch (error) {
    if (error instanceof TaskInputError) {
      err.write(`mochiya: ${redactText(error.message)}\n`);
      return EXIT.usage;
    }
    if (error instanceof UsageError) {
      err.write(`mochiya: ${redactText(error.message)}\n${USAGE}`);
      return EXIT.usage;
    }
    const safe = summarizeError(error);
    err.write(`mochiya: ${safe.name}: ${safe.message}\n`);
    return EXIT.error;
  }
}

// 直接実行されたときだけ起動する（テストからの import では何もしない）
const entry = process.argv[1];
if (entry !== undefined && import.meta.url === pathToFileURL(resolve(entry)).href) {
  runCli(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    () => {
      process.exitCode = EXIT.error;
    },
  );
}
