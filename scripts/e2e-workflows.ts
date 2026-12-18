/**
 * AO-011: T3 Workflows アダプターの E2E（隔離 T3 サーバー）。**`npm test` / CI には含まれない**（手動・承認後の実行専用）。
 *
 *   node scripts/e2e-workflows.ts --i-understand-isolated [--t3-bin <path>] [--port <n>] [--keep] [--scenario <name>]
 *   node scripts/e2e-workflows.ts --i-understand-isolated --with-agent --i-understand-quota-consumption --agent-project <dir>
 *
 * 隔離の保証（このスクリプトが守ること）:
 * - `--i-understand-isolated` が無ければ何もせず終了する（終了コード 2）。
 * - T3 ホームは `os.tmpdir()` 配下の使い捨てディレクトリ（`--base-dir`）。`workflowsEnabled: true` は**その隔離 `userdata/settings.json` にだけ**書く。
 *   ライブの T3 ホーム配下・ライブの設定・ライブのポート（3773 / 3774）には触れない（該当するパス・ポートは起動前に拒否する）。
 * - 親が T3 スレッドでも汚染されないよう、`T3CODE_*` の環境変数をすべて除いて子（T3 サーバー・`t3 workflow`・ガード付き `show` / `signal`）を
 *   起動する。T3 の呼び出しは**すべて 1 つの `ExecFn`（`envBoundExec`）経由**で、環境変数を呼び出しごとに組み立てない。
 * - 起動待ちは `userdata/server-runtime.json` の生成と `t3 workflow list` の終了コード 0 の両方（ポート疎通だけでは足りない: P0-05 実測）。
 * - 終了時（正常・失敗・SIGINT / SIGTERM）に、サーバーを止めて終了を待ち、`--keep` が無ければ一時ディレクトリを削除する（後始末は 1 か所）。
 *   T3 の呼び出しは非同期（同期の `spawnSync` はシグナルの処理を止めてしまう）。
 * - Windows の `.cmd` はシェル無しで起動できないため、ネイティブの `t3.exe` か JS エントリ（`--t3-bin x.mjs`）を使う。
 *
 * 実 LLM・プロバイダー認証・契約使用量は既定では一切使わない。Controller は `scripts/lib/fake-controller.ts`（実 CLI の `--json` 形式を
 * 再現する決定的な代替）で、`T3.agent` step は使わない。`T3.agent` の実モデル実行（`workflows/optional/mochiya-agent-probe.ts`）は
 * **契約使用量を消費する**ため、`--with-agent` と `--i-understand-quota-consumption`（と使い捨ての `--agent-project`）の
 * 両方を明示したときだけ走る。使用前に利用者の承認を得ること（docs/manual/workflows-guide.md）。
 */
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { closeSync, cpSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ExecFn } from '../workflows/lib/exec.ts';
import { guardedSignal, parseRunStatus } from '../workflows/lib/signal-guard.ts';
import type { T3Cli } from '../workflows/lib/signal-guard.ts';
import { LauncherError, deployAgentProbe, envBoundExec, isolatedEnv, once, parseRunResult, probeOutcomes, resolveT3Launcher } from './lib/e2e-support.ts';
import type { T3Launcher } from './lib/e2e-support.ts';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const LIVE_PORTS = new Set([3773, 3774]);
const DEFAULT_PORT = 13874;

class Refusal extends Error {}
const refuse = (message: string): never => {
  throw new Refusal(message);
};

interface Options {
  t3: T3Launcher;
  port: number;
  keep: boolean;
  scenario: string | null;
  withAgent: boolean;
  agentProject: string | null;
}

function parseOptions(argv: readonly string[]): Options {
  const has = (flag: string): boolean => argv.includes(flag);
  const value = (flag: string): string | null => {
    const i = argv.indexOf(flag);
    return i >= 0 ? (argv[i + 1] ?? null) : null;
  };
  for (const arg of argv) {
    if (arg.startsWith('--') && !['--i-understand-isolated', '--t3-bin', '--port', '--keep', '--scenario', '--with-agent', '--i-understand-quota-consumption', '--agent-project'].includes(arg)) refuse(`unknown flag ${arg}`);
  }
  if (!has('--i-understand-isolated')) {
    refuse('このスクリプトは隔離 T3 サーバー（一時ホーム・非既定ポート）を起動します。内容を理解したうえで --i-understand-isolated を付けて実行してください（既定の環境には一切触れません）。');
  }
  const port = Number(value('--port') ?? DEFAULT_PORT);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) refuse('--port は 1024〜65535 の整数');
  if (LIVE_PORTS.has(port)) refuse(`--port ${port} はライブの T3 が使うポートです。使えません`);
  const withAgent = has('--with-agent');
  if (withAgent && !has('--i-understand-quota-consumption')) refuse('--with-agent は契約使用量を消費します。--i-understand-quota-consumption を明示してください（事前にユーザー承認が必要）');
  const agentProject = value('--agent-project');
  if (withAgent && (agentProject === null || !isAbsolute(agentProject))) refuse('--with-agent には使い捨ての絶対パスの --agent-project <dir> が必要です');
  return { t3: launcherFrom(value('--t3-bin')), port, keep: has('--keep'), scenario: value('--scenario'), withAgent, agentProject };
}

function launcherFrom(explicit: string | null): T3Launcher {
  try {
    return resolveT3Launcher(explicit, process.env);
  } catch (error) {
    if (error instanceof LauncherError) return refuse(error.message);
    throw error;
  }
}

/**
 * ポートが使用中か。接続して調べると、接続を黙って捨てる環境（サンドボックス・ファイアウォール）では `error` も `connect` も来ず固まるため、
 * 実際にバインドしてみる（`EADDRINUSE` なら使用中）。バインドできたらすぐ閉じる。
 */
function portInUse(port: number): Promise<boolean> {
  return new Promise((done) => {
    const server = createServer();
    server.once('error', (error: NodeJS.ErrnoException) => done(error.code === 'EADDRINUSE'));
    server.listen(port, '127.0.0.1', () => server.close(() => done(false)));
  });
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------
// 隔離サーバー
// ---------------------------------------------------------------------------

class IsolatedServer {
  readonly baseDir: string;
  /** すべての T3 呼び出し（`workflow ...`・ガード付き `show` / `signal`）が通る実行器。`T3CODE_*` を除いた環境を必ず渡す。 */
  readonly exec: ExecFn;
  readonly env: NodeJS.ProcessEnv;
  private child: ChildProcess | null = null;
  private exited: Promise<void> | null = null;
  private spawnError: string | null = null;

  private readonly options: Options;

  constructor(options: Options, baseDir: string) {
    this.options = options;
    this.baseDir = baseDir;
    this.env = isolatedEnv(process.env);
    this.exec = envBoundExec(this.env);
  }

  private pidFromRuntimeFile(): number | null {
    try {
      const parsed = JSON.parse(readFileSync(join(this.baseDir, 'userdata', 'server-runtime.json'), 'utf8')) as { pid?: unknown };
      return typeof parsed.pid === 'number' ? parsed.pid : null;
    } catch {
      return null;
    }
  }

  /** `t3 workflow <args> --base-dir <隔離ホーム>` を実行する（非同期。シグナルの処理を止めない）。 */
  async t3(args: readonly string[], timeoutMs = 60_000): Promise<{ code: number | null; stdout: string; stderr: string }> {
    const r = await this.exec(this.options.t3.file, [...this.options.t3.prefixArgs, 'workflow', ...args, '--base-dir', this.baseDir], { timeoutMs });
    return { code: r.timedOut ? null : r.exitCode, stdout: r.stdout, stderr: r.stderr };
  }

  async start(): Promise<void> {
    const staleBefore = this.pidFromRuntimeFile();
    const log = openSync(join(this.baseDir, 'server.log'), 'a');
    let child: ChildProcess;
    try {
      child = spawn(this.options.t3.file, [...this.options.t3.prefixArgs, 'serve', '--base-dir', this.baseDir, '--host', '127.0.0.1', '--port', String(this.options.port), '--no-browser', this.baseDir], {
        env: this.env,
        stdio: ['ignore', log, log],
      });
    } finally {
      // 子は自分の複製を持つ。親側の記述子は残さない（起動に失敗しても）
      closeSync(log);
    }
    this.child = child;
    this.exited = new Promise<void>((done) => {
      child.once('exit', () => done());
      // 起動できなかった（ENOENT / EINVAL など）ときは 'exit' が来ない。'error' で記録して終了扱いにする
      child.once('error', (error: NodeJS.ErrnoException) => {
        this.spawnError = typeof error.code === 'string' ? error.code : 'spawn-error';
        done();
      });
    });
    const deadline = Date.now() + 90_000;
    while (Date.now() < deadline) {
      if (this.spawnError !== null) refuse(`T3 サーバーを起動できません（${this.spawnError}）。--t3-bin を確認してください`);
      const pid = this.pidFromRuntimeFile();
      if (child.exitCode !== null) refuse('隔離サーバーが起動直後に終了しました（server.log を確認: --keep）');
      if (pid !== null && pid !== staleBefore && (await this.t3(['list'], 10_000)).code === 0) return;
      await sleep(500);
    }
    refuse('隔離サーバーの起動待ちがタイムアウトしました');
  }

  /** サーバーを止め、**終了を待つ**（TERM → 8 秒待っても残れば KILL）。 */
  async stop(): Promise<void> {
    const child = this.child;
    const exited = this.exited;
    this.child = null;
    this.exited = null;
    if (child === null || exited === null) return;
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM');
      const timer = setTimeout(() => child.kill('SIGKILL'), 8000);
      await exited;
      clearTimeout(timer);
    }
  }
}

// ---------------------------------------------------------------------------
// シナリオの道具
// ---------------------------------------------------------------------------

interface Ctx {
  server: IsolatedServer;
  options: Options;
  work: string;
  t3cli: T3Cli;
  /** 偽 Controller の DB を作り、store の設定を書く。 */
  resetController(settings?: { limit?: number; stepTimeoutMs?: number }): Promise<string>;
  taskFile(name: string, objective: string): string;
}

const readJson = (text: string): unknown => JSON.parse(text);
const fakeDb = (path: string): { limit: number; held: string[]; runs: Record<string, unknown> } => readJson(readFileSync(path, 'utf8')) as never;

function runIdOf(stdout: string): string {
  const parsed = readJson(stdout) as { run?: { runId?: string } };
  const id = parsed.run?.runId;
  if (typeof id !== 'string') throw new Error('start の出力から runId を読めません');
  return id;
}

async function startRun(ctx: Ctx, workflow: string, input: unknown, key: string): Promise<string> {
  const r = await ctx.server.t3(['start', workflow, '--key', key, '--input', JSON.stringify(input), '--json']);
  if (r.code !== 0) throw new Error(`start failed (exit ${r.code}): ${r.stderr.slice(0, 200)}`);
  return runIdOf(r.stdout);
}

async function showRun(ctx: Ctx, runId: string): Promise<{ status: string | null; detail: string | null; raw: string }> {
  const r = await ctx.server.t3(['show', runId, '--json']);
  const parsed = r.code === 0 ? (readJson(r.stdout) as { run?: { detail?: string | null } }) : {};
  return { status: parseRunStatus(r.stdout), detail: parsed.run?.detail ?? null, raw: r.stdout };
}

async function waitFor(ctx: Ctx, runId: string, predicate: (s: { status: string | null; detail: string | null }) => boolean, label: string, timeoutMs = 60_000): Promise<{ status: string | null; detail: string | null; raw: string }> {
  const deadline = Date.now() + timeoutMs;
  let last = await showRun(ctx, runId);
  while (Date.now() < deadline) {
    last = await showRun(ctx, runId);
    if (predicate(last)) return last;
    await sleep(300);
  }
  throw new Error(`timeout waiting for ${label} (last status=${last.status} detail=${last.detail})`);
}

const waitingAt = (name: string) => (s: { status: string | null; detail: string | null }): boolean => s.status === 'waiting' && s.detail === name;
const ended = (s: { status: string | null }): boolean => ['completed', 'stopped', 'cancelled', 'skipped', 'paused'].includes(s.status ?? '');

/** guardedSignal で回答する（質問名の一致・消費の確認つき）。送れなければ例外。 */
async function answer(ctx: Ctx, runId: string, waitName: string, choice: string): Promise<void> {
  const result = await guardedSignal(ctx.server.exec, ctx.t3cli, { runId, waitName, valueJson: JSON.stringify({ choice }) });
  if (!result.sent) throw new Error(`signal not sent: ${result.reason} (status=${result.status})`);
}

async function storeText(ctx: Ctx, prefix: string): Promise<string> {
  return (await ctx.server.t3(['store', 'list', prefix])).stdout;
}

function check(condition: boolean, message: string): void {
  if (!condition) throw new Error(`assertion failed: ${message}`);
}

interface Scenario {
  name: string;
  /** 受入条件との対応。 */
  covers: string;
  run(ctx: Ctx): Promise<string>;
}

const evidence = (ctx: Ctx): string => {
  const file = join(ctx.work, 'evidence.json');
  writeFileSync(file, JSON.stringify({ checks: [{ name: 'unit', result: 'pass' }], reviewed: true }));
  return file;
};

const scenarios: Scenario[] = [
  {
    name: 'controller-call',
    covers: 'Controller CLI 連携・ask 承認・完了報告による精算',
    async run(ctx) {
      const db = await ctx.resetController();
      const run = await startRun(ctx, 'mochiya-dispatch', { taskFiles: [ctx.taskFile('a', 'do a')], evidenceFiles: [evidence(ctx)] }, 'e2e-controller-call');
      await waitFor(ctx, run, waitingAt('approve-dispatch'), 'approval ask');
      await answer(ctx, run, 'approve-dispatch', 'approve');
      await waitFor(ctx, run, waitingAt('confirm-0'), 'completion ask');
      check(fakeDb(db).held.length === 1, 'dispatch 後は Controller がスロットを 1 つ保持している');
      check((await storeText(ctx, `mochiya/leases/${run}/`)).includes('"state":"held"'), 'lease が held で記録されている');
      await answer(ctx, run, 'confirm-0', 'completed');
      const done = await waitFor(ctx, run, ended, 'run end');
      check(done.status === 'completed', `run が completed になる (実際: ${done.status})`);
      // Workflow の戻り値を show --json から構造化データとして読める（probe の成功・timeout の判定が同じ経路に依存する）
      check(JSON.stringify(parseRunResult(done.raw)) === JSON.stringify({ tasks: [{ index: 0, dispatch: 'launched', completion: 'settled' }] }), `show --json から戻り値を読める (実際: ${JSON.stringify(parseRunResult(done.raw))})`);
      check(fakeDb(db).held.length === 0, '精算後にスロットが解放されている');
      check((await storeText(ctx, `mochiya/leases/${run}/`)).includes('"state":"settled"'), 'lease が settled');
      return `run ${run.slice(0, 8)} completed, slot settled`;
    },
  },
  {
    name: 'persistent-slots',
    covers: '永続スロット（入口 within だけの計数にしない・Phase 0 MED-1）',
    async run(ctx) {
      const db = await ctx.resetController({ limit: 2 });
      const ev = evidence(ctx);
      const mk = (n: string): Promise<string> => startRun(ctx, 'mochiya-dispatch', { taskFiles: [ctx.taskFile(n, `task ${n}`)], evidenceFiles: [ev] }, `e2e-slots-${n}`);
      const [a, b] = [await mk('a'), await mk('b')];
      for (const r of [a, b]) {
        await waitFor(ctx, r, waitingAt('approve-dispatch'), 'approval ask');
        await answer(ctx, r, 'approve-dispatch', 'approve');
        await waitFor(ctx, r, waitingAt('confirm-0'), 'completion ask');
      }
      check(fakeDb(db).held.length === 2, '2 件起動した時点でスロットが 2 つ埋まっている（入口の dispatch step はすでに終わっている）');
      const c = await mk('c');
      await waitFor(ctx, c, waitingAt('approve-dispatch'), 'approval ask (c)');
      await answer(ctx, c, 'approve-dispatch', 'approve');
      const cEnd = await waitFor(ctx, c, ended, 'run c end');
      check(cEnd.status === 'stopped' && cEnd.raw.includes('concurrency-exhausted'), `3 件目は Controller のスロット上限で停止する (実際: ${cEnd.status})`);
      check(fakeDb(db).held.length === 2, '拒否された run はスロットを増やさない');
      await answer(ctx, a, 'confirm-0', 'completed');
      await waitFor(ctx, a, ended, 'run a end');
      check(fakeDb(db).held.length === 1, '精算された分だけスロットが空く');
      const d = await mk('d');
      await waitFor(ctx, d, waitingAt('approve-dispatch'), 'approval ask (d)');
      await answer(ctx, d, 'approve-dispatch', 'approve');
      await waitFor(ctx, d, waitingAt('confirm-0'), 'completion ask (d) — 空いたスロットで起動できる');
      for (const r of [b, d]) {
        await answer(ctx, r, 'confirm-0', 'completed');
        await waitFor(ctx, r, ended, 'cleanup end');
      }
      return 'slots held across runs; 3rd refused by Controller; freed slot reusable';
    },
  },
  {
    name: 'ask-and-cancel-precheck',
    covers: 'ask 承認・キャンセル済み run への signal 事前確認・cancel 時の lease 保全（onEnd）',
    async run(ctx) {
      const db = await ctx.resetController();
      const run = await startRun(ctx, 'mochiya-dispatch', { taskFiles: [ctx.taskFile('a', 'x')], evidenceFiles: [] }, 'e2e-cancel');
      await waitFor(ctx, run, waitingAt('approve-dispatch'), 'approval ask');
      const bogus = await ctx.server.t3(['signal', '{"choice":"bogus"}', '--run', run, '--wait', 'approve-dispatch']);
      check(bogus.code !== 0, '選択肢外の回答は型検証で拒否される');
      await answer(ctx, run, 'approve-dispatch', 'approve');
      await waitFor(ctx, run, waitingAt('confirm-0'), 'completion ask');
      check((await ctx.server.t3(['cancel', run, '--reason', 'e2e'])).code === 0, 'cancel が成功する');
      const c = await waitFor(ctx, run, (s) => s.status === 'cancelled', 'cancelled');
      check(c.status === 'cancelled', 'cancelled になる');
      const guarded = await guardedSignal(ctx.server.exec, ctx.t3cli, { runId: run, waitName: 'confirm-0', valueJson: '{"choice":"completed"}' });
      check(!guarded.sent && guarded.reason === 'run-not-waiting' && guarded.status === 'cancelled', 'キャンセル済み run への signal は送られない');
      const raw = await ctx.server.t3(['signal', '{"choice":"completed"}', '--run', run, '--wait', 'confirm-0']);
      const hazard = raw.code === 0 && raw.stdout.includes('Kept until');
      check(fakeDb(db).held.length === 1, 'cancel しても Controller のスロットは保持されたまま（報告なしに解放しない）');
      const leases = await storeText(ctx, `mochiya/leases/${run}/`);
      check(leases.includes('"state":"orphaned"') && leases.includes('"endedWith":"cancelled"'), 'onEnd が lease を orphaned で残す');
      return `guard refused signal to cancelled run; raw signal hazard ${hazard ? 'reproduced (exit 0, buffered)' : 'NOT reproduced (upstream behaviour changed?)'}; lease orphaned`;
    },
  },
  {
    name: 'key-idempotency',
    covers: '`--key` 冪等性（同一 key で同一 run・二重起動なし）',
    async run(ctx) {
      const db = await ctx.resetController();
      const input = { taskFiles: [ctx.taskFile('a', 'x')], evidenceFiles: [] };
      const first = await startRun(ctx, 'mochiya-dispatch', input, 'e2e-key');
      const second = await startRun(ctx, 'mochiya-dispatch', input, 'e2e-key');
      check(first === second, '同じ --key は同じ runId を返す');
      await waitFor(ctx, first, waitingAt('approve-dispatch'), 'approval ask');
      await answer(ctx, first, 'approve-dispatch', 'approve');
      await waitFor(ctx, first, waitingAt('confirm-0'), 'completion ask');
      check(Object.keys(fakeDb(db).runs).length === 1, 'Controller の起動は 1 件だけ');
      await answer(ctx, first, 'confirm-0', 'failed');
      await waitFor(ctx, first, ended, 'run end');
      return `same runId for repeated start; 1 launch`;
    },
  },
  {
    name: 'restart-recovery',
    covers: 'サーバー再起動後の復旧（待機中の run が継続し、二重起動しない）',
    async run(ctx) {
      const db = await ctx.resetController();
      const run = await startRun(ctx, 'mochiya-dispatch', { taskFiles: [ctx.taskFile('a', 'x')], evidenceFiles: [] }, 'e2e-restart');
      await waitFor(ctx, run, waitingAt('approve-dispatch'), 'approval ask');
      await answer(ctx, run, 'approve-dispatch', 'approve');
      await waitFor(ctx, run, waitingAt('confirm-0'), 'completion ask (before restart)');
      await ctx.server.stop();
      await ctx.server.start();
      const after = await waitFor(ctx, run, waitingAt('confirm-0'), 'completion ask (after restart)');
      check(after.status === 'waiting', '再起動後も同じ質問で待機している');
      check(Object.keys(fakeDb(db).runs).length === 1 && fakeDb(db).held.length === 1, '再起動で二重起動していない');
      await answer(ctx, run, 'confirm-0', 'cancelled');
      const done = await waitFor(ctx, run, ended, 'run end');
      check(done.status === 'completed' && fakeDb(db).held.length === 0, '再起動後に完了報告して精算できる');
      return 'run resumed after server restart; no double launch; settled';
    },
  },
  {
    name: 'timeout-fallback',
    covers: 'ACP ファンアウト失敗の緩和（呼び出しタイムアウト・順次フォールバック・冪等な再実行）',
    async run(ctx) {
      const db = await ctx.resetController({ stepTimeoutMs: 3000 });
      const run = await startRun(ctx, 'mochiya-dispatch', { taskFiles: [ctx.taskFile('a', 'scenario=hang-once x')], evidenceFiles: [] }, 'e2e-timeout');
      await waitFor(ctx, run, waitingAt('approve-dispatch'), 'approval ask');
      await answer(ctx, run, 'approve-dispatch', 'approve');
      const w = await waitFor(ctx, run, waitingAt('confirm-0'), 'completion ask (after sequential retry)', 90_000);
      check(w.raw.includes('dispatch-0-seq'), '順次フォールバック step（dispatch-0-seq）が実行された');
      check(Object.keys(fakeDb(db).runs).length === 1 && fakeDb(db).held.length === 1, '応答喪失後の再実行でも二重起動していない');
      await answer(ctx, run, 'confirm-0', 'failed');
      await waitFor(ctx, run, ended, 'run end');
      return 'hung Controller call timed out, retried sequentially with same key, single launch';
    },
  },
];

/** 実モデルを使うシナリオ。`--with-agent --i-understand-quota-consumption` のときだけ（契約使用量を消費する）。 */
const agentScenario: Scenario = {
  name: 'agent-structured-step',
  covers: '`T3.agent` 構造化 step の成功と timeout の失敗を別々に確認（REQUIREMENTS §14）— 実モデルを使う',
  async run(ctx) {
    const project = ctx.options.agentProject as string;
    mkdirSync(project, { recursive: true });
    const brief = 'Reply with one short sentence describing what this folder contains. Do not change any file.';

    // (1) 構造化結果の成功: run が completed で、戻り値の outcomes[0] が done（summary あり）
    const success = await startRun(ctx, 'mochiya-agent-probe', { project, briefs: [brief], timeout: '10 minutes', maxParallel: 1 }, 'e2e-agent-success');
    const okEnd = await waitFor(ctx, success, ended, 'agent probe (success) end', 15 * 60_000);
    check(okEnd.status === 'completed', `成功 probe の run が completed になる (実際: ${okEnd.status})`);
    const okOutcomes = probeOutcomes(parseRunResult(okEnd.raw));
    check(okOutcomes !== null && okOutcomes.length === 1, '成功 probe の戻り値（outcomes）を show --json から読める（読めなければ成功と見なさない）');
    const first = okOutcomes?.[0];
    check(first?.outcome === 'done' && typeof first.summary === 'string' && first.summary.length > 0, `構造化結果が返る (実際: ${first?.outcome} ${first?.failureClass ?? ''})`);

    // (2) timeout: 1 秒で必ず超過させ、失敗が「データ」として返ること（run は paused にならず completed）。呼び出しは 1 回に保つ（再試行しない）
    const timeout = await startRun(ctx, 'mochiya-agent-probe', { project, briefs: [brief], timeout: '1 second', maxParallel: 1, retryInfrastructure: false }, 'e2e-agent-timeout');
    const toEnd = await waitFor(ctx, timeout, ended, 'agent probe (timeout) end', 5 * 60_000);
    check(toEnd.status === 'completed', `timeout した probe の run が paused にならず completed になる (実際: ${toEnd.status})`);
    const toOutcomes = probeOutcomes(parseRunResult(toEnd.raw));
    check(toOutcomes !== null && toOutcomes.length === 1, 'timeout probe の戻り値（outcomes）を読める');
    const failed = toOutcomes?.[0];
    check(failed?.outcome === 'failed', `timeout は failed として返る (実際: ${failed?.outcome})`);
    check(failed?.failureClass === 'timeout', `timeout の失敗理由が timeout と分類される (実際: ${failed?.failureClass}。unknown なら fanout.ts の classifyAgentFailure を実測の文言に合わせて更新)`);
    return 'structured success (done) and timeout (failed/timeout, run completed) verified separately';
  },
};

// ---------------------------------------------------------------------------
// 実行
// ---------------------------------------------------------------------------

async function main(): Promise<number> {
  const options = parseOptions(process.argv.slice(2));
  const baseDir = mkdtempSync(join(tmpdir(), 'mochiya-e2e-wf-'));
  let server: IsolatedServer | null = null;
  // 後始末は 1 か所（正常終了・失敗・SIGINT / SIGTERM のどれからでも 1 回だけ）: サーバーを止めて終了を待ち、一時ディレクトリを消す
  const cleanup = once(async () => {
    try {
      await server?.stop();
    } finally {
      if (options.keep) process.stdout.write(`\n(--keep) 隔離ホームを残しました: ${baseDir}\n`);
      else rmSync(baseDir, { recursive: true, force: true });
    }
  });
  const interrupted = (signal: NodeJS.Signals): void => {
    process.stderr.write(`\n${signal}: 隔離サーバーを止めて一時ディレクトリを削除します\n`);
    void cleanup().finally(() => process.exit(130));
  };
  const onSigint = (): void => interrupted('SIGINT');
  const onSigterm = (): void => interrupted('SIGTERM');
  process.once('SIGINT', onSigint);
  process.once('SIGTERM', onSigterm);
  const results: Array<{ name: string; covers: string; ok: boolean; detail: string }> = [];
  try {
    const real = realpathSync(baseDir);
    const home = realpathSync(homedir());
    if (real === home || real.startsWith(join(home, '.t3') + sep)) return refuse('一時ホームがライブの T3 ホーム配下になります。TMPDIR を変えてください');
    if (await portInUse(options.port)) return refuse(`ポート ${options.port} は使用中です。別の --port を指定してください`);

    server = new IsolatedServer(options, baseDir);
    const live = server;
    // 隔離ホームだけに Labs を有効化し、Workflow 定義（lib ごと）を置く
    mkdirSync(join(baseDir, 'userdata'), { recursive: true });
    writeFileSync(join(baseDir, 'userdata', 'settings.json'), JSON.stringify({ workflowsEnabled: true }));
    cpSync(join(repoRoot, 'workflows'), join(baseDir, 'workflows'), { recursive: true, filter: (src) => !src.includes(`${sep}optional`) });
    if (options.withAgent) deployAgentProbe(repoRoot, join(baseDir, 'workflows'));
    const work = join(baseDir, 'e2e-work');
    mkdirSync(work, { recursive: true });
    process.stdout.write(`isolated T3 home: ${baseDir} (port ${options.port}) — workflowsEnabled only in this home\n`);
    await live.start();

    const ctx: Ctx = {
      server: live,
      options,
      work,
      t3cli: { binPath: options.t3.file, prefixArgs: options.t3.prefixArgs, baseDir, timeoutMs: 30_000, env: live.env },
      async resetController(settings = {}) {
        const dbPath = join(work, `controller-${Date.now()}-${Math.random().toString(16).slice(2, 8)}.json`);
        writeFileSync(dbPath, JSON.stringify({ limit: settings.limit ?? 2, held: [], runs: {}, consumed: [], runCalls: {}, reportCalls: {} }));
        const config = { nodePath: process.execPath, cliPath: join(repoRoot, 'scripts', 'lib', 'fake-controller.ts'), workDir: join(work, 'wf-tmp'), dbPath, stepTimeoutMs: settings.stepTimeoutMs ?? 30_000 };
        const set = await live.t3(['store', 'set', 'mochiya/config', JSON.stringify(config)]);
        if (set.code !== 0) throw new Error('store set mochiya/config failed');
        return dbPath;
      },
      taskFile(name, objective) {
        const file = join(work, `task-${name}-${Math.random().toString(16).slice(2, 8)}.json`);
        writeFileSync(file, JSON.stringify({ objective }));
        return file;
      },
    };

    const selected = [...scenarios, ...(options.withAgent ? [agentScenario] : [])].filter((s) => options.scenario === null || s.name === options.scenario);
    if (selected.length === 0) refuse(`シナリオ ${options.scenario} は存在しません`);
    for (const scenario of selected) {
      process.stdout.write(`\n▶ ${scenario.name} — ${scenario.covers}\n`);
      try {
        const detail = await scenario.run(ctx);
        results.push({ name: scenario.name, covers: scenario.covers, ok: true, detail });
        process.stdout.write(`  PASS ${detail}\n`);
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        results.push({ name: scenario.name, covers: scenario.covers, ok: false, detail });
        process.stdout.write(`  FAIL ${detail}\n`);
      }
    }
  } finally {
    await cleanup();
    process.removeListener('SIGINT', onSigint);
    process.removeListener('SIGTERM', onSigterm);
  }
  const failed = results.filter((r) => !r.ok);
  process.stdout.write(`\n${results.length - failed.length}/${results.length} scenarios passed\n`);
  if (!options.withAgent) process.stdout.write('not-run: agent-structured-step（T3.agent 実モデル。--with-agent --i-understand-quota-consumption が必要・要ユーザー承認）\n');
  return failed.length === 0 ? 0 : 1;
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    if (error instanceof Refusal) {
      process.stderr.write(`e2e-workflows: ${error.message}\n`);
      process.exitCode = 2;
      return;
    }
    process.stderr.write(`e2e-workflows: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  },
);
