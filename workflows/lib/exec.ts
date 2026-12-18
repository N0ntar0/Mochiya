/**
 * 外部プロセス実行の最小の抽象。テストではモックを注入し、本番（T3 の `step` 内）では `nodeExec` を使う。
 * シェルは介さない（`shell: false`）。出力は上限付きで、タイムアウト時は子を終了させる。
 */
import { execFile } from 'node:child_process';

export interface ExecResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

export interface ExecOptions {
  timeoutMs: number;
  cwd?: string;
  /** 子へ渡す環境変数（指定したら、それだけを渡す。省略時は親の環境を引き継ぐ）。隔離実行で `T3CODE_*` を除くために使う。 */
  env?: NodeJS.ProcessEnv;
}

export type ExecFn = (file: string, args: readonly string[], options: ExecOptions) => Promise<ExecResult>;

const MAX_BUFFER = 4 * 1024 * 1024;

/** `execFile` による実装。起動失敗・タイムアウトも例外にせず `ExecResult` として返す。 */
export const nodeExec: ExecFn = (file, args, options) =>
  new Promise<ExecResult>((resolve) => {
    execFile(
      file,
      [...args],
      {
        timeout: options.timeoutMs,
        maxBuffer: MAX_BUFFER,
        shell: false,
        windowsHide: true,
        encoding: 'utf8',
        ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
        ...(options.env === undefined ? {} : { env: options.env }),
      },
      (error, stdout, stderr) => {
        if (error === null) {
          resolve({ exitCode: 0, stdout, stderr, timedOut: false });
          return;
        }
        const failure = error as NodeJS.ErrnoException & { killed?: boolean; signal?: string | null };
        const timedOut = failure.killed === true && failure.signal !== null && failure.signal !== undefined;
        resolve({ exitCode: typeof failure.code === 'number' ? failure.code : null, stdout: String(stdout ?? ''), stderr: String(stderr ?? ''), timedOut });
      },
    );
  });
