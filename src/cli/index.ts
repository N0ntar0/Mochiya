/**
 * `mochiya` CLI（AO-009）。
 *
 *   mochiya doctor [--json] [--live [--catalog <file>]] [--repo <dir>] [--policy <path>] [--models <path>]
 *   mochiya plan --dry-run [--json] [--live [--catalog <file>]] [--input <file>] [--db <path>] [--repo <dir>] [--policy <path>] [--models <path>]
 *   mochiya run [--json] [--live [--catalog <file>]] [--input <file>] [--db <path>] [--repo <dir>] [--policy <path>] [--models <path>]
 *   mochiya mcp [--live [--catalog <file>]] [--db <path>] [--repo <dir>] [--policy <path>] [--models <path>]
 *   mochiya task show <file> [--json] [--repo <dir>] [--policy <path>] [--models <path>]
 *   mochiya report --input <file> [--json] [--live [--catalog <file>]] [--db <path>] [--repo <dir>] [--policy <path>] [--models <path>]
 *   mochiya status --run <runId> [--json] [--live [--catalog <file>]] [--db <path>] [--repo <dir>] [--policy <path>] [--models <path>]
 *   mochiya config migrate [--models <file>] [--policy <file>] [--write] [--json]
 *   mochiya stats [--json] [--db <path>] [--kind <taskKind>] [--route <routeId>] [--min-sample <n>] [--policies] [--repo <dir>] [--policy <path>]
 *
 * - `plan --dry-run` / `run` は `--input <file>`（plan / run の既存形式）のかわりに `--task <file>`（タスク 1 件分の最小入力、AO-019）を
 *   取れる。`--task` は目的・taskId・基準コミット・パス境界を 1 か所から生成し、計画とパケットを必ず一致させる（`task-input.ts`）。
 *   `--task` と `--input` は排他（使い方の誤り: 終了コード 2）。`task show` は生成結果（`run --input` と同じ形）を出すだけで、何も起動しない。
 * - `plan --dry-run` は外部起動を一切行わず、`DecisionRecord` と強制範囲外通知を出力する。
 * - `run` は `MochiyaOrchestratorService`（`plan_task` → `dispatch_task`）経由の管理実行だけを行い、
 *   承認待ち・安全停止・実行先不一致停止を構造化して出力する（終了コード 3）。
 * - `mcp` はローカル stdio MCP サーバーを起動する（ネットワーク待受なし）。
 * - `report` / `status`（AO-023）は、子の完了を CLI から確定するための入口。`report --input` は `report_result` の引数（YAML / JSON）を
 *   そのままサービスへ渡し、`status --run` は `get_run_status` の要約（Run・Task・attempt・検証待ち `awaitingVerification`）を出す。
 *   引数の検証・伏せ字・書込みリース（`--live` のファイル DB）はサービスと `openLiveRuntime` の既存の仕組みをそのまま使う。
 * - `stats`（AO-012）は、確定した試行の実績記録を「タスク種別 × 複雑さの帯 × ルート」へ層別した統計（母数・成功率の Wilson 区間・消費の
 *   平均/中央値/散らばり・`insufficient-sample` / `inseparable-consumption`）を出す。`--policies` はポリシー調整履歴（版・ハッシュ・変更セクション）。
 *   読み取り専用（DB を読み取り専用接続で開く。書込みリースを取らず、WAL への切替え・スキーマ移行・ポリシー履歴の追記もしない）。
 *   DB ファイルが無い、またはスキーマが未作成・古い（移行が必要）ときは、DB を変更せず固定文言で終了コード 1（書込み可能な Mochiya で一度開くと移行される）。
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
import { existsSync, readFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseDocument, parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { SafeProcessRunner } from '../adapters/platform/process-runner.ts';
import type { BinaryResolver, ProcessRunner } from '../core/contracts/ports.ts';
import { TaskKindSchema } from '../core/contracts/schemas.ts';
import type { AttemptRecord, DispatchIntentRecord, ModelsConfig, PolicyConfig, RunRecord, TaskRecord } from '../core/contracts/schemas.ts';
import { formatSafeConfigIssues, safeConfigIssuesOf } from '../core/config/config-error.ts';
import { loadModelsConfig, loadPolicyConfig } from '../core/config/loader.ts';
import { NotRegularFileError, migrateConfigFile, summarizeMigration } from '../core/config/migrate.ts';
import type { MigratableConfigKind, MigrateFileResult } from '../core/config/migrate.ts';
import { redactText, redactValue, summarizeError } from '../core/redaction/redact.ts';
import type { PoolObservation, RouterRoute } from '../core/router/router.ts';
import { isTerminalDispatchIntentStatus } from '../core/state-machine/state-machine.ts';
import { ENFORCEMENT_NOTICE, MochiyaOrchestratorService, ToolInputError, isValidRouteFilter } from '../mcp/service.ts';
import type { MochiyaToolResult, RouteCatalogSnapshot } from '../mcp/service.ts';
import { MochiyaStdioMcpServer } from '../mcp/stdio-server.ts';
import type { CatalogSubmissionPort } from '../mcp/stdio-server.ts';
import { SqliteStorage, StorageSchemaUnavailableError } from '../storage/index.ts';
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
  mochiya report --input <file> [--json] [--live [--catalog <file>]] [--db <path>] [--repo <dir>] [--policy <path>] [--models <path>]
  mochiya status --run <runId> [--json] [--live [--catalog <file>]] [--db <path>] [--repo <dir>] [--policy <path>] [--models <path>]
  mochiya config migrate [--models <file>] [--policy <file>] [--write] [--json]
  mochiya stats [--json] [--db <path>] [--kind <taskKind>] [--route <routeId>] [--min-sample <n>] [--policies] [--repo <dir>] [--policy <path>]
  mochiya --help

  --live     明示 opt-in。T3 のライブカタログ・0 トークンの課金/使用量確認・T3 起動を接続する（既定は何も起動しない）
  --catalog  --live 用。orchestrator_capabilities の出力ファイル（MCP 経由なら submit_catalog_snapshot で渡す）
  --input    plan / run の入力（plan_task の引数、または { plan, packet, idempotencyKey? }）
  --task     タスク 1 件分の最小入力。plan と packet を 1 か所から生成する（--input とは同時に使えない）
  report の --input は report_result の引数（runId / taskId / attemptId / outcome / externalTerminationConfirmed / evidence? / failure?）
  --run      status 用。get_run_status で要約する Run の ID
  config migrate は models.yaml の schemaVersion / policies.yaml の policyVersion を検出し、既知の改名だけを移行する
             （既定は dry-run。--write で <file>.bak-<timestamp> へ退避してから書き換える。未知のキーは推測せず報告する）
  stats      確定した試行の実績を、種別 × 複雑さの帯 × ルートへ層別して表示する（読み取り専用）。--policies はポリシー調整履歴
             --route は正規ルート ID（rt_<32 hex>）か <provider>::<model>::<effort> だけ。結果の filters には一致した正規ルート ID（無ければ unmatched）を出す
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

/** `stats` が、スキーマ未作成・古い DB（読み取り専用では移行できない）に対して stderr へ出す固定文言。パスは出さない。 */
export const STATS_SCHEMA_UNAVAILABLE_MESSAGE =
  'mochiya: stats: the database schema is missing or older than this version; stats is read-only and never migrates (open the database once with a writable mochiya command, e.g. `mochiya mcp`, then retry)';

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
  /**
   * 読み取り専用の利用（`stats`）。モデル設定を読まず、プール登録・ポリシー履歴の追記など DB への書込みを行わない。
   * DB は読み取り専用接続で開く（ジャーナルモードの変更・スキーマ移行・リース取得をしない。古い・空のスキーマは `StorageSchemaUnavailableError`）。
   */
  readOnly?: boolean;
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
  /** 同梱の `config/` を探す Mochiya 本体の場所（テスト用。既定はこの CLI ファイルの位置から求める）。 */
  toolRoot?: string;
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
  command: 'doctor' | 'plan' | 'run' | 'mcp' | 'task' | 'report' | 'status' | 'config' | 'stats' | 'help';
  json: boolean;
  dryRun: boolean;
  /** `config migrate --write`。 */
  write: boolean;
  input: string | null;
  /** `--task <file>`、または `task show <file>` のファイル。 */
  task: string | null;
  /** `status --run <runId>`。 */
  run: string | null;
  repo: string | null;
  policy: string | null;
  models: string | null;
  db: string | null;
  live: boolean;
  catalog: string | null;
  /** `stats --kind <taskKind>`。 */
  kind: string | null;
  /** `stats --route <routeId>`（正規ルート ID または `<provider>::<model>::<effort>`）。 */
  route: string | null;
  /** `stats --min-sample <n>`（既定は設定のポリシー側 `minStatisticsSample`）。 */
  minSample: string | null;
  /** `stats --policies`: ポリシー調整履歴を表示する。 */
  policies: boolean;
}

const VALUE_FLAGS: Record<ParsedArgs['command'], readonly string[]> = {
  doctor: ['--repo', '--policy', '--models', '--catalog'],
  plan: ['--input', '--task', '--db', '--repo', '--policy', '--models', '--catalog'],
  run: ['--input', '--task', '--db', '--repo', '--policy', '--models', '--catalog'],
  mcp: ['--db', '--repo', '--policy', '--models', '--catalog'],
  task: ['--repo', '--policy', '--models'],
  report: ['--input', '--db', '--repo', '--policy', '--models', '--catalog'],
  status: ['--run', '--db', '--repo', '--policy', '--models', '--catalog'],
  config: ['--policy', '--models'],
  stats: ['--db', '--repo', '--policy', '--kind', '--route', '--min-sample'],
  help: [],
};
const BOOL_FLAGS: Record<ParsedArgs['command'], readonly string[]> = {
  doctor: ['--json', '--live'],
  plan: ['--json', '--dry-run', '--live'],
  run: ['--json', '--live'],
  mcp: ['--live'],
  task: ['--json'],
  report: ['--json', '--live'],
  status: ['--json', '--live'],
  config: ['--json', '--write'],
  stats: ['--json', '--policies'],
  help: [],
};

function blankArgs(command: ParsedArgs['command']): ParsedArgs {
  return { command, json: false, dryRun: false, write: false, input: null, task: null, run: null, repo: null, policy: null, models: null, db: null, live: false, catalog: null, kind: null, route: null, minSample: null, policies: false };
}

export function parseArgs(argv: readonly string[]): ParsedArgs {
  if (argv.length === 0) throw new UsageError('missing command');
  if (argv.includes('--help') || argv.includes('-h') || argv[0] === 'help') return blankArgs('help');
  const command = argv[0];
  if (command !== 'doctor' && command !== 'plan' && command !== 'run' && command !== 'mcp' && command !== 'task' && command !== 'report' && command !== 'status' && command !== 'config' && command !== 'stats') {
    throw new UsageError('unknown command');
  }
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
  if (command === 'config') {
    if (argv[1] !== 'migrate') throw new UsageError('unknown config subcommand (expected: config migrate)');
    start = 2;
  }
  for (let i = start; i < argv.length; i += 1) {
    const arg = argv[i] as string;
    const eq = arg.startsWith('--') ? arg.indexOf('=') : -1;
    const flag = eq > 0 ? arg.slice(0, eq) : arg;
    if (BOOL_FLAGS[command].includes(flag) && eq < 0) {
      if (flag === '--json') out.json = true;
      if (flag === '--dry-run') out.dryRun = true;
      if (flag === '--live') out.live = true;
      if (flag === '--write') out.write = true;
      if (flag === '--policies') out.policies = true;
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
      if (flag === '--min-sample') out.minSample = value;
      else {
        const key = flag.slice(2) as 'input' | 'task' | 'run' | 'repo' | 'policy' | 'models' | 'db' | 'catalog' | 'kind' | 'route';
        out[key] = value;
      }
      continue;
    }
    throw new UsageError(arg.startsWith('-') ? `unknown flag ${flag}` : 'unexpected argument');
  }
  if (out.catalog !== null && !out.live) throw new UsageError('--catalog requires --live');
  if (command === 'plan' && !out.dryRun) throw new UsageError('plan requires --dry-run (use `mochiya run` for managed execution)');
  if (out.task !== null && out.input !== null) throw new UsageError('--task and --input are mutually exclusive');
  if ((command === 'plan' || command === 'run') && out.input === null && out.task === null) throw new UsageError('missing --input <file> or --task <file>');
  if (command === 'report' && out.input === null) throw new UsageError('missing --input <file> (report_result arguments)');
  if (command === 'status' && out.run === null) throw new UsageError('missing --run <runId>');
  if (command === 'config' && out.models === null && out.policy === null) throw new UsageError('config migrate requires --models <file> and/or --policy <file>');
  if (out.kind !== null && !TaskKindSchema.safeParse(out.kind).success) throw new UsageError(`--kind must be one of: ${TaskKindSchema.options.join(', ')}`);
  // R1-5: 自由入力は受け付けない（人名などが統計出力へ出ないようにする）。入力値はエラーにも含めない
  if (out.route !== null && !isValidRouteFilter(out.route)) throw new UsageError('--route must be a canonical route id (rt_<32 hex>) or <provider>::<model>::<effort>');
  if (out.minSample !== null && !/^[1-9][0-9]{0,3}$/.test(out.minSample)) throw new UsageError('--min-sample must be an integer between 1 and 1000');
  if (out.minSample !== null && Number(out.minSample) > 1000) throw new UsageError('--min-sample must be an integer between 1 and 1000');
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
  // 読み取り専用（`stats`）はモデル設定を読まず、プール登録とポリシー履歴の追記を行わない
  const models = options.readOnly === true ? null : loadModelsConfig(options.modelsPath);
  // 読み取り専用（`stats`）は DB を読み取り専用接続で開き、WAL 切替え・スキーマ移行・リース取得をしない（R1-1）
  const storage = new SqliteStorage({ dbPath: options.dbPath, ...(options.readOnly === true ? { readOnly: true } : {}) });
  const service = new MochiyaOrchestratorService({
    storage,
    policy,
    ...(models === null ? { recordPolicyHistory: false } : { models }),
    catalog: { getCatalog: () => (models === null ? { catalogVersion: 'offline', routes: [], runtimeModes: [] } : offlineCatalog(models, policy)) },
  });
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

/** Mochiya 本体の置き場所（この CLI ファイルの 2 つ上）。同梱の `config/` の探索先。 */
const TOOL_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

/** CLI の設定パスの解決結果。 */
export interface CliConfigPaths {
  cwd: string;
  /** 対象プロジェクト（T3 の起動先・Git 状態の読取り先）。既定は cwd。 */
  repoRoot: string;
  policyPath: string;
  modelsPath: string;
}

/**
 * `--repo` / `--policy` / `--models` の解決。明示した値は cwd 基準の相対パスとして解決する。
 * 既定は `<repo>/config/` の匿名テンプレートで、そこに無ければ Mochiya 本体の同梱版へフォールバックする
 * （`mochiya doctor` と同じ規則）。T3 Code は MCP を開いているプロジェクトのフォルダで起動するため、
 * Mochiya 以外のフォルダから `--repo` なしで起動しても設定を読めるようにする。
 * `repoRoot` 自体は対象プロジェクトを表すので、既定は cwd のまま変えない。
 */
export function resolveCliConfigPaths(
  options: { repo: string | null; policy: string | null; models: string | null },
  cwd: string,
  toolRoot: string = TOOL_ROOT,
): CliConfigPaths {
  const repoRoot = resolve(cwd, options.repo ?? '.');
  const pick = (explicit: string | null, file: string): string => {
    if (explicit !== null) return resolve(cwd, explicit);
    const local = join(repoRoot, 'config', file);
    return existsSync(local) ? local : join(toolRoot, 'config', file);
  };
  return { cwd, repoRoot, policyPath: pick(options.policy, 'policies.yaml'), modelsPath: pick(options.models, 'models.example.yaml') };
}

/** 設定ファイルが見つからない（使い方の誤りとして 1 行で報告する）。 */
class ConfigFileMissingError extends Error {}

/**
 * 設定パスを解決し、既定のパス（明示していないもの）が見つからなければ `ConfigFileMissingError` にする。
 * 明示したパスの読込エラーは、従来どおり各コマンドの文言で報告する。
 */
function resolveConfigPaths(args: ParsedArgs, deps: CliDeps): CliConfigPaths {
  const paths = resolveCliConfigPaths(args, deps.cwd ?? process.cwd(), deps.toolRoot);
  // 読み取り専用の `stats` はモデル設定を読まない（`--models` も受け付けない）ので、ポリシーだけを確認する
  const required: { option: string; explicit: string | null; path: string }[] = [{ option: '--policy', explicit: args.policy, path: paths.policyPath }];
  if (args.command !== 'stats') required.push({ option: '--models', explicit: args.models, path: paths.modelsPath });
  for (const { option, explicit, path } of required) {
    if (explicit === null && !existsSync(path)) throw new ConfigFileMissingError(`config file not found: ${path} (specify ${option} <file>, or --repo <dir> containing config/)`);
  }
  return paths;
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
    ...(args.command === 'stats' ? { readOnly: true } : {}),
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
    const { policyPath, modelsPath } = resolveConfigPaths(args, deps);
    const runtimeOptions: CliRuntimeOptions = { repoRoot, dbPath: ':memory:', policyPath, modelsPath };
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
  // 検証エラー（`ConfigValidationError`）なら、直す項目が分かるよう安全化済みの `パス:コード` だけを添える。読めない・構文エラーは固定文言のまま
  const loadConfig = <T>(label: string, load: () => T): T => {
    try {
      return load();
    } catch (error) {
      const issues = safeConfigIssuesOf(error);
      const where = issues === undefined ? '' : `: ${label}: ${formatSafeConfigIssues(issues)}`;
      throw new TaskInputError(`the policy or models config could not be loaded (check --policy / --models)${where}`);
    }
  };
  const policy: PolicyConfig = loadConfig('policies', () => loadPolicyConfig(policyPath));
  const models: ModelsConfig = loadConfig('models', () => loadModelsConfig(modelsPath));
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

/**
 * `report --input` の入力（`report_result` の引数）を読む。DB を開く前に読み、読めない・YAML でない・オブジェクトでない入力は
 * 固定文言の使い方の誤り（終了コード 2）にする。`parse()` は未知のタグ等の警告を入力行ごと stderr に出すため（伏せ字を通らない）、
 * `loadTaskFile` と同じく `parseDocument` で警告・エラーを自分で検査し、パーサーの詳細（入力の一部を含み得る）は出さない。
 */
function readReportInput(path: string): Record<string, unknown> {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    throw new UsageError('report input could not be read');
  }
  let raw: unknown;
  try {
    const doc = parseDocument(text, { stringKeys: true });
    if (doc.errors.length > 0 || doc.warnings.length > 0) throw new Error('yaml issues');
    raw = doc.toJS();
  } catch {
    throw new UsageError('report input is not valid YAML / JSON');
  }
  if (!isRecord(raw)) throw new UsageError('--input must contain a report_result object');
  return raw;
}

/**
 * `report` / `status` からツールを呼ぶ。引数の検証失敗（`ToolInputError`。`path:code` だけで入力値を含まない）は使い方の誤り
 * （終了コード 2）にする。
 */
async function callToolForCli(runtime: CliRuntime, tool: 'report_result' | 'get_run_status' | 'get_model_statistics', args: Record<string, unknown>): Promise<MochiyaToolResult> {
  try {
    return await runtime.service.callTool(tool, args);
  } catch (error) {
    if (error instanceof ToolInputError) throw new UsageError(`invalid ${tool} arguments (${error.issues.join(', ')})`);
    throw error;
  }
}

function listOf<T>(value: unknown): T[] {
  return Array.isArray(value) ? (value as T[]) : [];
}

/** `get_run_status` の結果から、Run・Task・attempt・検証待ちの要約を作る（識別子と状態だけ。目的文やチェックポイント本文は載せない）。 */
function summarizeRunStatus(result: MochiyaToolResult): {
  run: { runId: string; status: string; replanCount: number } | null;
  halted: boolean;
  tasks: Array<{ taskId: string; status: string }>;
  attempts: Array<{ attemptId: string; taskId: string; ordinal: number; status: string; routeId: string | null }>;
  unresolvedIntents: Array<{ taskId: string; attemptId: string; status: string }>;
  awaitingVerification: Array<{ taskId: string; attemptId: string }>;
} {
  const run = isRecord(result.run) ? (result.run as unknown as RunRecord) : null;
  return {
    run: run === null ? null : { runId: run.runId, status: run.status, replanCount: run.replanCount },
    halted: result.halted === true,
    tasks: listOf<TaskRecord>(result.tasks).map((t) => ({ taskId: t.taskId, status: t.status })),
    attempts: listOf<AttemptRecord>(result.attempts).map((a) => ({ attemptId: a.attemptId, taskId: a.taskId, ordinal: a.ordinal, status: a.status, routeId: a.routeId })),
    unresolvedIntents: listOf<DispatchIntentRecord>(result.dispatchIntents)
      .filter((i) => !isTerminalDispatchIntentStatus(i.status))
      .map((i) => ({ taskId: i.taskId, attemptId: i.attemptId, status: i.status })),
    awaitingVerification: listOf<{ taskId: string; attemptId: string }>(result.awaitingVerification),
  };
}

type ReportStatusLabel = 'finalized' | 'not-finalized' | 'rejected' | 'error';

/**
 * `report --input <file>`: `report_result` を呼ぶ（AO-023）。検証待ちの Task は、確定済みの attempt に対して
 * `outcome: completed`・`externalTerminationConfirmed: true`・合格の `evidence` を渡すと `SUCCEEDED` になる。
 *
 * 終了コード: 確定した（`finalized: true`）なら 0。終了未確認で何も確定しない（`await_termination`）・拒否（`ATTEMPT_NOT_FOUND` /
 * `ALREADY_FINALIZED` / `writer-lease-held` 等）は 3。サービス内部のエラーは 1。
 */
async function cmdReport(args: ParsedArgs, deps: CliDeps, out: CliWriter): Promise<number> {
  const input = readReportInput(resolve(deps.cwd ?? process.cwd(), args.input as string));
  return withRuntime(deps, args, async (runtime) => {
    const result = await callToolForCli(runtime, 'report_result', input);
    const status: ReportStatusLabel = !result.ok ? (result.error !== undefined ? 'error' : 'rejected') : result.finalized === true ? 'finalized' : 'not-finalized';
    // 確定後の Task の状態と残りの検証待ちを、読み取りだけの get_run_status で添える（runId は検証済みの値）
    const after = result.ok ? summarizeRunStatus(await runtime.service.callTool('get_run_status', { runId: input.runId })) : null;
    const task = after?.tasks.find((t) => t.taskId === input.taskId) ?? null;
    const attempt = isRecord(result.attempt) ? result.attempt : null;
    const run = isRecord(result.run) ? result.run : null;
    const checks = isRecord(result.checks) ? result.checks : null;
    emit(out, args.json, { status, task, awaitingVerification: after?.awaitingVerification ?? null, result }, [
      `report: ${status === 'rejected' || status === 'error' ? `${status} (${String(result.reason ?? 'error')})` : status}`,
      ...(result.qualityGate === undefined
        ? []
        : [`qualityGate: ${String(result.qualityGate)}${checks === null ? '' : ` (checks pass=${String(checks.pass)} fail=${String(checks.fail)} notRun=${String(checks.notRun)})`}`]),
      ...(attempt === null ? [] : [`attempt: ${String(attempt.attemptId)} ${String(attempt.status)}`]),
      ...(task === null ? [] : [`task: ${task.taskId} ${task.status}`]),
      ...(run === null ? [] : [`run: ${String(run.runId)} ${String(run.status)}`]),
      // 初回の報告で品質ゲートを通らなかった場合も、この attempt が検証待ちなら再報告の手順を示す（R1-3）
      ...(result.awaitingVerification === true || (after?.awaitingVerification ?? []).some((w) => w.attemptId === input.attemptId)
        ? ['awaitingVerification: yes (report again with outcome: completed and all checks passing)']
        : []),
      ...(result.nextAction === undefined ? [] : [`nextAction: ${String(result.nextAction)}`]),
      `notice: ${ENFORCEMENT_NOTICE}`,
    ]);
    if (status === 'finalized') return EXIT.ok;
    return status === 'error' ? EXIT.error : EXIT.halted;
  });
}

/**
 * `status --run <runId>`: `get_run_status` を呼び、Run・Task・attempt・未解決の意図・検証待ち（`awaitingVerification`）を要約する
 * （AO-023）。読み取りだけなので、書込みリースを持たないプロセスでも動く。未知の Run は固定文言（runId を出さない）で終了コード 3。
 */
async function cmdStatus(args: ParsedArgs, deps: CliDeps, out: CliWriter): Promise<number> {
  return withRuntime(deps, args, async (runtime) => {
    const result = await callToolForCli(runtime, 'get_run_status', { runId: args.run as string });
    if (!result.ok) {
      const notFound = result.reason === 'RUN_NOT_FOUND';
      const reason = String(result.reason ?? 'error');
      emit(out, args.json, { status: notFound ? 'not-found' : 'error', reason, result }, [`status: ${notFound ? 'run not found' : 'error'} (${reason})`]);
      return result.error !== undefined ? EXIT.error : EXIT.halted;
    }
    const summary = summarizeRunStatus(result);
    emit(out, args.json, { status: 'found', ...summary, result }, [
      `run: ${summary.run?.runId ?? '-'} ${summary.run?.status ?? '-'}${summary.halted ? ' (halted)' : ''}`,
      `tasks: ${summary.tasks.length}`,
      ...summary.tasks.map((t) => `  - ${t.taskId} ${t.status}`),
      `attempts: ${summary.attempts.length}`,
      ...summary.attempts.map((a) => `  - ${a.attemptId} (task ${a.taskId} #${a.ordinal}) ${a.status}${a.routeId === null ? '' : ` route ${a.routeId}`}`),
      ...(summary.unresolvedIntents.length === 0
        ? []
        : [`unresolvedIntents: ${summary.unresolvedIntents.length}`, ...summary.unresolvedIntents.map((i) => `  - task ${i.taskId} attempt ${i.attemptId} ${i.status}`)]),
      `awaitingVerification: ${summary.awaitingVerification.length}`,
      ...summary.awaitingVerification.map((w) => `  - task ${w.taskId} attempt ${w.attemptId}`),
      ...(summary.awaitingVerification.length === 0
        ? []
        : [
            // live の DB は live のプロセスだけが書く（書込みリース）。案内にも --live と同じ --db を付ける（R1-2）
            `next: mochiya report${args.live ? ' --live' : ''} --input <file>${args.live ? ' (same --db / --models / --catalog as this command)' : ''} (outcome: completed, externalTerminationConfirmed: true, evidence.checks all pass)`,
          ]),
    ]);
    return EXIT.ok;
  });
}

/**
 * `config migrate`（AO-014）: `models.yaml` / `policies.yaml` の版検出と既知の改名の移行。
 * 既定は dry-run。`--write` のときだけ、バックアップ（`<file>.bak-<timestamp>`）を取ってから書き換える。
 * 出力にはファイル名（ディレクトリは含めない）・規則名・設定内パスだけを出し、設定値は出さない。
 * 終了コード: 0 = 未解決なしで移行後に読める / 1 = 未解決（未知キー・衝突・新しすぎる版等）が残る・ファイルが読めない。
 */
function cmdConfigMigrate(args: ParsedArgs, deps: CliDeps, out: CliWriter): number {
  const cwd = deps.cwd ?? process.cwd();
  const targets: Array<{ kind: MigratableConfigKind; path: string }> = [
    ...(args.models === null ? [] : [{ kind: 'models' as const, path: resolve(cwd, args.models) }]),
    ...(args.policy === null ? [] : [{ kind: 'policy' as const, path: resolve(cwd, args.policy) }]),
  ];
  const results: Array<{ file: string } & ReturnType<typeof summarizeMigration>> = [];
  let allOk = true;
  const lines = [`mochiya config migrate (${args.write ? 'write' : 'dry-run'})`];
  for (const target of targets) {
    const file = basename(target.path);
    let result: MigrateFileResult;
    try {
      result = migrateConfigFile(target.kind, target.path, { write: args.write, ...(deps.now === undefined ? {} : { now: deps.now }) });
    } catch (error) {
      const code = error instanceof Error ? (error as { code?: unknown }).code : undefined;
      lines.push(
        error instanceof NotRegularFileError
          ? `${target.kind} (${file}): refusing to write: the target is not a regular file (symbolic link or special file); nothing was written`
          : `${target.kind} (${file}): cannot read or write (${typeof code === 'string' ? code : 'error'})`,
      );
      allOk = false;
      continue;
    }
    const summary = summarizeMigration(result);
    results.push({ file, ...summary });
    if (!result.ok) allOk = false;
    const from = result.fromVersion === null ? (result.versionSource === 'invalid' ? 'invalid' : 'absent') : String(result.fromVersion);
    lines.push(`${target.kind} (${file}): ${VERSION_LABEL[target.kind]} ${from} -> ${result.toVersion}`);
    for (const c of result.changes) lines.push(`  change: ${c.rule} ${c.path} (${c.detail})`);
    for (const u of result.unresolved) lines.push(`  unresolved${u.blocking ? ' (blocking)' : ''}: ${u.rule} ${u.path} (${u.detail})`);
    if (!result.valid && result.issues.length > 0) lines.push(`  invalid after migration: ${result.issues.join(', ')}`);
    const state = result.written
      ? `migrated (backup: ${result.backup ?? '-'})`
      : result.needsMigration
        ? args.write
          ? 'not written (blocking issue)'
          : 'migration pending (re-run with --write)'
        : 'up to date';
    lines.push(`  result: ${state}; valid=${result.valid ? 'yes' : 'no'}`);
  }
  if (args.json) out.write(`${JSON.stringify({ dryRun: !args.write, ok: allOk, files: results }, null, 2)}\n`);
  else out.write(`${redactText(lines.join('\n'))}\n`);
  return allOk ? EXIT.ok : EXIT.error;
}

const VERSION_LABEL: Record<MigratableConfigKind, string> = { models: 'schemaVersion', policy: 'policyVersion' };
// ---------------------------------------------------------------------------
// stats（AO-012）
// ---------------------------------------------------------------------------

const pct = (v: number): string => `${(v * 100).toFixed(1)}%`;
const pp = (v: number): string => `${v.toFixed(1)}pp`;

interface IntervalView {
  rate: number;
  lower: number;
  upper: number;
}
interface SpreadView {
  n: number;
  mean: number;
  median: number;
  stdDev: number | null;
  min: number;
  max: number;
}

function intervalText(sampleSize: number, interval: IntervalView | null): string {
  return interval === null ? 'success n/a (sampleSize 0)' : `success ${pct(interval.rate)} (95% CI ${pct(interval.lower)}–${pct(interval.upper)}, sampleSize ${sampleSize})`;
}

function spreadText(spread: SpreadView): string {
  return `n=${spread.n} mean ${pp(spread.mean)} median ${pp(spread.median)} sd ${spread.stdDev === null ? 'n/a' : pp(spread.stdDev)} range ${pp(spread.min)}–${pp(spread.max)}`;
}

function flagsText(flags: unknown): string {
  const list = listOf<string>(flags);
  return list.length === 0 ? '' : `  [${list.join(', ')}]`;
}

/** 層別統計をテキストにする（サブスクの % ポイントと API 定価換算（USD）は別の行・別の単位で出し、混ぜない）。 */
function statsTextLines(result: MochiyaToolResult): string[] {
  const records = isRecord(result.records) ? result.records : {};
  const lines = [`stats: ${String(records.total ?? 0)} execution record(s), minSampleSize ${String(result.minSampleSize)}`];
  const strata = listOf<Record<string, unknown>>(result.strata);
  if (strata.length === 0) lines.push('(no finalized attempts recorded yet)');
  for (const stratum of strata) {
    const counts = isRecord(stratum.counts) ? stratum.counts : {};
    lines.push(
      `[${String(stratum.kind)} × complexity ${String(stratum.complexityBand)}] ${intervalText(Number(stratum.sampleSize), (stratum.successRate as IntervalView | null) ?? null)}` +
        ` — succeeded ${String(counts.succeeded)} / failed ${String(counts.failed)} / unverified ${String(counts.unverified)} / cancelled ${String(counts.cancelled)}${flagsText(stratum.flags)}`,
    );
    for (const route of listOf<Record<string, unknown>>(stratum.routes)) {
      const label = route.providerInstanceId === null || route.modelId === null ? '' : ` (${String(route.providerInstanceId)}::${String(route.modelId)}::${String(route.reasoningEffort)})`;
      lines.push(`  route ${String(route.routeId)}${label}: ${intervalText(Number(route.sampleSize), (route.successRate as IntervalView | null) ?? null)}${flagsText(route.flags)}`);
      const duration = route.durationSeconds as SpreadView | null;
      if (duration !== null) lines.push(`    duration: n=${duration.n} mean ${duration.mean.toFixed(1)}s median ${duration.median.toFixed(1)}s`);
      const attribution = isRecord(route.attributionCounts) ? route.attributionCounts : {};
      lines.push(
        `    consumption attribution: exact ${String(attribution.exact)} / aggregate-delta ${String(attribution['aggregate-delta'])} (個別消費は分離不能な集計差分) / unknown ${String(attribution.unknown)}` +
          `; contaminated by concurrent/external use ${String(route.contaminatedObservations)}`,
      );
      for (const w of listOf<Record<string, unknown>>(route.consumption)) {
        const predicted = isRecord(w.predicted) ? w.predicted : {};
        const observed = w.observed as SpreadView | null;
        lines.push(
          `    ${String(w.poolId)}/${String(w.windowId)}: predicted expected ${pp(Number(predicted.expectedMean))} upper ${pp(Number(predicted.upperMean))} (n=${String(predicted.n)}); ` +
            (observed === null ? 'observed: none yet' : `observed ${spreadText(observed)}`),
        );
      }
      const price = route.apiListPriceUsd as SpreadView | null;
      if (price !== null) lines.push(`    API list price (USD, separate from subscription %): n=${price.n} mean $${price.mean.toFixed(4)} median $${price.median.toFixed(4)}`);
    }
  }
  lines.push('legend: insufficient-sample = sampleSize < minSampleSize / inseparable-consumption = 集計差分を含み、個別の消費として分離できない');
  return lines;
}

function policyTextLines(history: Array<Record<string, unknown>>): string[] {
  if (history.length === 0) return ['policy history: (none recorded yet)'];
  return [
    `policy history: ${history.length} version(s), newest first`,
    ...history.map((h) => {
      const changed = h.changedSections === null ? 'initial' : listOf<string>(h.changedSections).join(',') || '-';
      return `  v${String(h.version)} ${String(h.recordedAt)} policyVersion ${String(h.policyVersion)} policy ${String(h.policyHash)} tuning ${h.tuningHash === null ? '-' : String(h.tuningHash)} changed: ${changed}${h.tuningChanged === true ? ' +tuning' : ''}`;
    }),
  ];
}

/**
 * `stats`（AO-012）: `get_model_statistics` を呼んで、実績の層別統計（母数・成功率の信頼区間・消費・フラグ）または `--policies` のポリシー調整履歴を出す。
 * 読み取り専用。DB ファイルが存在しなければ作らずに終了コード 1。引数の検証失敗は使い方の誤り（終了コード 2）。
 */
async function cmdStats(args: ParsedArgs, deps: CliDeps, out: CliWriter): Promise<number> {
  const cwd = deps.cwd ?? process.cwd();
  const env = deps.env ?? process.env;
  const dbPath = args.db === null ? (env.MOCHIYA_DB_PATH ?? ':memory:') : args.db === ':memory:' ? ':memory:' : resolve(cwd, args.db);
  if (dbPath !== ':memory:' && !existsSync(dbPath)) {
    (deps.stderr ?? process.stderr).write('mochiya: stats: the database file does not exist (check --db / MOCHIYA_DB_PATH)\n');
    return EXIT.error;
  }
  try {
    return await cmdStatsOpened(args, deps, out);
  } catch (error) {
    if (error instanceof StorageSchemaUnavailableError) {
      (deps.stderr ?? process.stderr).write(`${STATS_SCHEMA_UNAVAILABLE_MESSAGE}\n`);
      return EXIT.error;
    }
    throw error;
  }
}

async function cmdStatsOpened(args: ParsedArgs, deps: CliDeps, out: CliWriter): Promise<number> {
  return withRuntime(deps, args, async (runtime) => {
    const result = await callToolForCli(runtime, 'get_model_statistics', {
      ...(args.kind === null ? {} : { kind: args.kind }),
      ...(args.route === null ? {} : { routeId: args.route }),
      ...(args.minSample === null ? {} : { minSampleSize: Number(args.minSample) }),
      ...(args.policies ? { includePolicyHistory: true } : {}),
    });
    if (!result.ok) {
      emit(out, args.json, { status: 'error', result }, [`stats: error (${String(result.reason ?? 'error')})`]);
      return result.error !== undefined ? EXIT.error : EXIT.halted;
    }
    // R1-5: 絞り込みの入力値ではなく、サービスが解決した値（一致した正規ルート ID / 固定の `unmatched`）を出す
    const resolved = isRecord(result.statisticsMethod) && isRecord(result.statisticsMethod.filters) ? result.statisticsMethod.filters : {};
    const filters = { kind: args.kind, route: args.route === null ? null : typeof resolved.routeId === 'string' ? resolved.routeId : null };
    if (args.policies) {
      const policyHistory = listOf<Record<string, unknown>>(result.policyHistory);
      emit(out, args.json, { status: 'ok', policyHistory }, policyTextLines(policyHistory));
      return EXIT.ok;
    }
    emit(out, args.json, { status: 'ok', filters, minSampleSize: result.minSampleSize, records: result.records, strata: result.strata, statisticsMethod: result.statisticsMethod }, statsTextLines(result));
    return EXIT.ok;
  });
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
      case 'report':
        return await cmdReport(args, deps, out);
      case 'status':
        return await cmdStatus(args, deps, out);
      case 'config':
        return cmdConfigMigrate(args, deps, out);
      case 'stats':
        return await cmdStats(args, deps, out);
    }
  } catch (error) {
    if (error instanceof ConfigFileMissingError) {
      // パスに改行が入っても 1 行に収める
      err.write(`mochiya: ${redactText(error.message).replace(/\r/g, '\\r').replace(/\n/g, '\\n')}\n`);
      return EXIT.usage;
    }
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
