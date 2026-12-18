/**
 * `scripts/e2e-workflows.ts` の部品（隔離環境・T3 実行ファイルの解決・probe の配置・後始末）。
 *
 * E2E 本体は import しただけで実行されるため、単体テストできる純粋な部分・小さな I/O をここへ分けている
 * （tests/unit/workflows-e2e-support.test.ts）。実 T3 サーバー・実 LLM・契約使用量は一切使わない。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, posix, win32 } from 'node:path';
import { nodeExec } from '../../workflows/lib/exec.ts';
import type { ExecFn } from '../../workflows/lib/exec.ts';

/** 親が T3 スレッドでも汚染されないよう、`T3CODE_*` をすべて除いた環境変数を作る。Windows は名前の大小文字を区別しないため大文字化して判定する。 */
export function isolatedEnv(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, val] of Object.entries(source)) if (!key.toUpperCase().startsWith('T3CODE_') && val !== undefined) env[key] = val;
  return env;
}

/**
 * すべての子プロセス呼び出しに、同じ環境変数（`isolatedEnv` の結果）を渡す `ExecFn`。呼び出し側が `env` を渡していても上書きする
 * （ガード付き `show` / `signal` を含め、T3 の呼び出しが親の `T3CODE_*` を継承しないことを 1 か所で保証する）。
 */
export function envBoundExec(env: NodeJS.ProcessEnv, base: ExecFn = nodeExec): ExecFn {
  return (file, args, options) => base(file, args, { ...options, env });
}

export interface T3Launcher {
  /** 実行する実体（ネイティブの `t3` か Node）。 */
  file: string;
  /** `file` の次に付ける引数（Node のとき JS エントリ）。 */
  prefixArgs: string[];
}

export class LauncherError extends Error {}

/**
 * `--t3-bin` / `MOCHIYA_T3_BIN` / `PATH` から、**シェルを介さずに起動できる** T3 を決める。
 * - JS エントリ（`.js` / `.mjs` / `.cjs`）は `node <entry>` で起動する。
 * - Windows の `.cmd` / `.bat` はシェル無しでは起動できない（近年の Node は `EINVAL`）。同じ場所の `t3.exe` があればそれを使い、
 *   無ければ、ネイティブの `.exe` か JS エントリを `--t3-bin` で指定するよう案内して拒否する。
 */
export function resolveT3Launcher(
  explicit: string | null,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
  exists: (path: string) => boolean = existsSync,
  nodePath: string = process.execPath,
): T3Launcher {
  // パスの規則は対象のプラットフォームのもの（Windows のパスを POSIX のテスト環境でも判定できるように）
  const path = platform === 'win32' ? win32 : posix;
  const candidates: string[] = [];
  if (explicit !== null) candidates.push(explicit);
  else if (env.MOCHIYA_T3_BIN !== undefined && env.MOCHIYA_T3_BIN !== '') candidates.push(env.MOCHIYA_T3_BIN);
  else {
    for (const dir of (env.PATH ?? '').split(path.delimiter)) {
      for (const name of platform === 'win32' ? ['t3.exe', 't3.cmd'] : ['t3']) if (dir !== '') candidates.push(path.join(dir, name));
    }
  }
  const found = candidates.find((c) => path.isAbsolute(c) && exists(c));
  if (found === undefined) throw new LauncherError('t3 実行ファイルが見つかりません。--t3-bin <絶対パス> か MOCHIYA_T3_BIN を指定してください');
  const ext = path.extname(found).toLowerCase();
  if (ext === '.js' || ext === '.mjs' || ext === '.cjs') return { file: nodePath, prefixArgs: [found] };
  if (platform === 'win32' && (ext === '.cmd' || ext === '.bat')) {
    const exe = `${found.slice(0, found.length - ext.length)}.exe`;
    if (exists(exe)) return { file: exe, prefixArgs: [] };
    throw new LauncherError(`${found} はシェル無しでは起動できません（Windows の .cmd / .bat）。ネイティブの t3.exe か、JS エントリ（.js / .mjs）を --t3-bin に指定してください`);
  }
  return { file: found, prefixArgs: [] };
}

/** probe（`workflows/optional/`）の、リポジトリ内での共有ヘルパーの import 指定子と、配置先（`workflows/` 直下）での指定子。 */
export const PROBE_REPO_IMPORT = "'../lib/fanout.ts'";
export const PROBE_DEPLOYED_IMPORT = "'./lib/fanout.ts'";

/**
 * 実モデルを使う probe を、隔離 T3 ホームの `workflows/` 直下へ配置する。リポジトリ内（`workflows/optional/`）では共有ヘルパーを
 * `../lib/` として読むが、配置先（直下）では `./lib/`（すでにコピー済み）になるため、import 指定子を置き換える。
 * 置換対象が無い・複数あるなら配置しない（ファイル構成の変更に気付けるように）。
 */
export function deployAgentProbe(repoRoot: string, workflowsDir: string): string {
  const source = readFileSync(join(repoRoot, 'workflows', 'optional', 'mochiya-agent-probe.ts'), 'utf8');
  const occurrences = source.split(PROBE_REPO_IMPORT).length - 1;
  if (occurrences !== 1) throw new Error(`probe の共有ヘルパー import（${PROBE_REPO_IMPORT}）が 1 件ではありません（${occurrences} 件）`);
  mkdirSync(workflowsDir, { recursive: true });
  const target = join(workflowsDir, 'mochiya-agent-probe.ts');
  writeFileSync(target, source.replace(PROBE_REPO_IMPORT, PROBE_DEPLOYED_IMPORT));
  return target;
}

/**
 * `t3 workflow show <run> --json` の出力から、Workflow の戻り値（構造化結果）を取り出す。T3 は run の戻り値を `run.result`
 * （または `run.value` / `run.output`）に入れる想定で、見つからなければ null（想定外の形式は成功と読まない）。
 */
export function parseRunResult(stdout: string): unknown {
  let json: unknown;
  try {
    json = JSON.parse(stdout);
  } catch {
    return null;
  }
  if (typeof json !== 'object' || json === null) return null;
  const root = json as Record<string, unknown>;
  const run = typeof root.run === 'object' && root.run !== null ? (root.run as Record<string, unknown>) : root;
  for (const key of ['result', 'value', 'output', 'returns']) {
    const found = run[key] ?? root[key];
    if (found !== undefined && found !== null) {
      if (typeof found === 'string') {
        try {
          return JSON.parse(found);
        } catch {
          return found;
        }
      }
      return found;
    }
  }
  return null;
}

export interface ProbeOutcome {
  outcome: string;
  summary?: string;
  failureClass?: string;
}

/** probe の戻り値（`{ outcomes: [...] }`）を検証して取り出す。形式が違えば null。 */
export function probeOutcomes(result: unknown): ProbeOutcome[] | null {
  if (typeof result !== 'object' || result === null || !Array.isArray((result as { outcomes?: unknown }).outcomes)) return null;
  const outcomes: ProbeOutcome[] = [];
  for (const item of (result as { outcomes: unknown[] }).outcomes) {
    if (typeof item !== 'object' || item === null || typeof (item as { outcome?: unknown }).outcome !== 'string') return null;
    const record = item as Record<string, unknown>;
    outcomes.push({
      outcome: record.outcome as string,
      ...(typeof record.summary === 'string' ? { summary: record.summary } : {}),
      ...(typeof record.failureClass === 'string' ? { failureClass: record.failureClass } : {}),
    });
  }
  return outcomes;
}

/**
 * 一度だけ実行される後始末（正常終了・失敗・Ctrl-C のどれから呼ばれても 1 回だけ）。2 回目以降は同じ結果（Promise）を返す。
 */
export function once<T>(fn: () => Promise<T>): () => Promise<T> {
  let running: Promise<T> | null = null;
  return () => {
    running ??= fn();
    return running;
  };
}
