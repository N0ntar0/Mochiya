/**
 * T3 Code CLI (v0.1.16) thread wrapper PoC.
 *
 * 実測済みの挙動（P0-02）に基づく:
 * - `--wait --json` の終了コード: 0=completed / 1=failed / 2=needs-input
 * - `thread configure` は provider/model を検証しない（不正 model でも exit 0。失敗は次の send で exit 1）
 * - `thread configure` の出力は { instanceId, model, options[] } のみ（権限・課金情報なし）
 * - 実行中スレッドへの send は次ターンとしてキューされるため、provider 切替前に idle を自前で確認する
 */
import { spawn } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";

/** T3 固有ではない汎用の実行抽象。テストでは mock を注入する。 */
export interface RunResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}
export interface AgentRunner {
  run(args: string[], opts?: { cwd?: string }): Promise<RunResult>;
}

export interface ModelSpec {
  provider: string;
  model: string;
  options?: Record<string, string>;
}

export interface ThreadRunResult {
  threadId: string;
  runId: string;
  status: "completed" | "failed" | "needs-input";
  reply: string | null;
  error: string | null;
  output?: unknown;
}

export interface ThreadConfig {
  instanceId: string;
  model: string;
  options: { id: string; value: string }[];
}

export interface ThreadState {
  threadId: string;
  projectId: string;
  status: string;
  activeRunId: string | null;
  providerInstanceId: string;
  model: string;
  runtimeMode: string;
  pendingRequestCount: number;
}

export class T3CliError extends Error {
  readonly exitCode: number;
  readonly stderr: string;
  constructor(message: string, exitCode: number, stderr = "") {
    super(message);
    this.exitCode = exitCode;
    this.stderr = stderr;
  }
}

/** 課金区分。unknown の provider への切替は拒否する（予期せぬ従量課金を避ける）。 */
export type Billing = "subscription" | "api" | "unknown";
export type BillingMap = Record<string, Billing>;

export function assertKnownBilling(spec: ModelSpec, billing: BillingMap): void {
  const kind = billing[spec.provider] ?? "unknown";
  if (kind === "unknown") {
    throw new T3CliError(`billing unknown for provider "${spec.provider}"`, -1);
  }
}

// ---------- binary resolution ----------

export interface ResolveDeps {
  platform: NodeJS.Platform;
  env: Record<string, string | undefined>;
  home: string;
  exists: (p: string) => boolean;
  readdir: (p: string) => string[];
}

const defaultResolveDeps = (): ResolveDeps => ({
  platform: process.platform,
  env: process.env,
  home: homedir(),
  exists: existsSync,
  readdir: (p) => readdirSync(p),
});

/**
 * 解決順: MOCHIYA_T3_BIN → PATH → WSL2 runtime（~/.t3/wsl-runtime/sha256-* /t3）。
 * 実測では WSL2 上で `t3` は PATH に無く、wsl-runtime 配下のみに存在した。
 * macOS / Windows の追加候補は未検証（要実機確認）。
 */
export function resolveT3Binary(deps: Partial<ResolveDeps> = {}): string | null {
  const d = { ...defaultResolveDeps(), ...deps };
  const override = d.env.MOCHIYA_T3_BIN;
  if (override) return d.exists(override) ? override : null;

  const exe = d.platform === "win32" ? "t3.exe" : "t3";
  const sep = d.platform === "win32" ? ";" : delimiter;
  for (const dir of (d.env.PATH ?? "").split(sep).filter(Boolean)) {
    const candidate = join(dir, exe);
    if (d.exists(candidate)) return candidate;
  }

  const t3Home = join(d.home, ".t3");
  const runtime = join(t3Home, "wsl-runtime");
  if (d.exists(runtime)) {
    const dirs = d.readdir(runtime).filter((n) => n.startsWith("sha256-")).sort();
    for (const name of dirs) {
      const candidate = join(runtime, name, "t3");
      if (d.exists(candidate)) return candidate;
    }
  }
  return null;
}

// ---------- real runner ----------

export function createProcessRunner(bin: string): AgentRunner {
  return {
    run: (args, opts) =>
      new Promise((resolve, reject) => {
        const child = spawn(bin, args, { cwd: opts?.cwd, stdio: ["ignore", "pipe", "pipe"] });
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (b) => (stdout += b));
        child.stderr.on("data", (b) => (stderr += b));
        child.on("error", reject);
        child.on("close", (code) => resolve({ exitCode: code ?? 1, stdout, stderr }));
      }),
  };
}

// ---------- argument builders ----------

function modelArgs(spec: ModelSpec): string[] {
  const args = ["--provider", spec.provider, "--model", spec.model];
  for (const [k, v] of Object.entries(spec.options ?? {})) args.push("--option", `${k}=${v}`);
  return args;
}

export function buildStartArgs(
  project: string,
  message: string,
  o: { model?: ModelSpec; wait?: boolean; outputSchemaPath?: string; title?: string } = {},
): string[] {
  const a = ["thread", "start"];
  if (o.model) a.push(...modelArgs(o.model));
  if (o.title) a.push("--title", o.title);
  if (o.outputSchemaPath) a.push("--output-schema", o.outputSchemaPath);
  if (o.wait) a.push("--wait");
  a.push("--json", project, message);
  return a;
}

export function buildSendArgs(
  threadId: string,
  message: string,
  o: { wait?: boolean; outputSchemaPath?: string } = {},
): string[] {
  const a = ["thread", "send"];
  if (o.outputSchemaPath) a.push("--output-schema", o.outputSchemaPath);
  if (o.wait) a.push("--wait");
  a.push("--json", threadId, message);
  return a;
}

export function buildConfigureArgs(threadId: string, spec?: ModelSpec): string[] {
  return ["thread", "configure", ...(spec ? modelArgs(spec) : []), "--json", threadId];
}

// ---------- adapter ----------

function parseJson<T>(r: RunResult): T {
  try {
    return JSON.parse(r.stdout) as T;
  } catch {
    throw new T3CliError(`invalid JSON from t3 (exit ${r.exitCode})`, r.exitCode, r.stderr);
  }
}

/** --wait --json の結果。exit 1 でも stdout に JSON が出るため、先に JSON を読む。 */
function toRunResult(r: RunResult): ThreadRunResult {
  if (r.exitCode !== 0 && r.exitCode !== 1 && r.exitCode !== 2) {
    throw new T3CliError(`t3 exited with ${r.exitCode}`, r.exitCode, r.stderr);
  }
  const j = parseJson<Omit<ThreadRunResult, "status"> & { status: string }>(r);
  const status = r.exitCode === 2 ? "needs-input" : r.exitCode === 1 ? "failed" : "completed";
  return { ...j, status };
}

function toData<T>(r: RunResult): T {
  if (r.exitCode !== 0) throw new T3CliError(r.stderr.trim() || r.stdout.trim() || "t3 failed", r.exitCode, r.stderr);
  return parseJson<T>(r);
}

export class T3ThreadAdapter {
  private readonly runner: AgentRunner;
  private readonly billing: BillingMap;
  constructor(runner: AgentRunner, billing: BillingMap = {}) {
    this.runner = runner;
    this.billing = billing;
  }

  async start(
    project: string,
    message: string,
    o: { model?: ModelSpec; outputSchemaPath?: string; title?: string } = {},
  ): Promise<ThreadRunResult> {
    if (o.model) assertKnownBilling(o.model, this.billing);
    return toRunResult(await this.runner.run(buildStartArgs(project, message, { ...o, wait: true })));
  }

  async send(threadId: string, message: string, o: { outputSchemaPath?: string } = {}): Promise<ThreadRunResult> {
    return toRunResult(await this.runner.run(buildSendArgs(threadId, message, { ...o, wait: true })));
  }

  async show(threadId: string): Promise<ThreadState> {
    const j = toData<{ thread: ThreadState }>(await this.runner.run(["thread", "show", "--json", threadId]));
    return j.thread;
  }

  async list(project: string): Promise<ThreadState[]> {
    return toData<ThreadState[]>(await this.runner.run(["thread", "list", "--project", project, "--json"]));
  }

  async getConfig(threadId: string): Promise<ThreadConfig> {
    return toData<ThreadConfig>(await this.runner.run(buildConfigureArgs(threadId)));
  }

  /**
   * モデル/プロバイダ切替。実行中・入力待ちのスレッドでは拒否する。
   * configure 自体は model slug を検証しないため、切替後に getConfig で反映を確認する。
   */
  async switchModel(threadId: string, spec: ModelSpec): Promise<ThreadConfig> {
    assertKnownBilling(spec, this.billing);
    const st = await this.show(threadId);
    if (st.activeRunId !== null || st.pendingRequestCount > 0 || st.status === "running") {
      throw new T3CliError(`thread ${threadId} is not idle (status=${st.status})`, -2);
    }
    const cfg = toData<ThreadConfig>(await this.runner.run(buildConfigureArgs(threadId, spec)));
    if (cfg.instanceId !== spec.provider || cfg.model !== spec.model) {
      throw new T3CliError("configure did not apply requested provider/model", -3);
    }
    return cfg;
  }
}
