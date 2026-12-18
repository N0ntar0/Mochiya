/**
 * 外部プロセスの安全な実行（`ProcessRunner` ポートの実装 / AO-009 Phase 2C Wave 1A）。
 *
 * 方針:
 * - `child_process.spawn` を `shell: false` で呼び、引数はそのまま渡す（シェル展開・コマンド連結は起きない）。
 * - Windows の `.cmd` / `.bat` は直接 `spawn` できない（Node のセキュリティ修正後は EINVAL）ため、`cmd.exe /d /s /c` 経由で実行する。
 *   このとき `cmd.exe` が解釈するメタ文字（`& | < > ^ % ! " 改行 NUL`）を 1 つでも含むコマンドパス・引数は
 *   **実行せずに拒否**する（コマンドインジェクション防止）。プロンプト本文のように任意文字を含む引数は `.exe` 経由で渡すこと。
 * - 子プロセスへは最小の許可リストにある環境変数だけを渡す。API キー・トークン・Cookie 等の秘密値は継承しない。
 * - タイムアウト時はプロセスグループごと SIGKILL（Windows は `child.kill()`）し `timedOut: true` で解決する。
 * - 標準出力・標準エラーは各 `maxOutputBytes` まで取り込み、超過分は捨てて `truncated: true` にする。
 * - `closeStdinWhen` 指定時は、`input` を書いた後も標準入力を開けたままにし、判定関数が `true` を返す（または出力が
 *   上限に達する）まで閉じない。子プロセスが応答前に EOF で終了する CLI（`codex app-server` 等）向け。
 *
 * エラー・結果に生の秘密値を載せない責任は呼び出し側（`redact.ts` 経由）にあるが、本ランナー自身は
 * 例外メッセージへ引数・環境変数の値を含めない。
 */
import { spawn } from 'node:child_process';
import type { ChildProcess, SpawnOptions } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import type { ProcessRunOptions, ProcessRunResult, ProcessRunner } from '../../core/contracts/ports.ts';

export const DEFAULT_TIMEOUT_MS = 120_000;
export const DEFAULT_MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
/** 強制終了後、パイプが閉じない場合に結果を確定するまでの猶予。 */
const FORCE_SETTLE_MS = 1_000;

// ---------------------------------------------------------------------------
// 環境変数のサニタイズ
// ---------------------------------------------------------------------------

/**
 * 既定の許可リスト。`*` で終わる要素は接頭辞一致（大文字小文字不問）、それ以外は完全一致（同）。
 * 接頭辞一致で拾った変数にだけ、下の拒否パターン（秘密値らしい名前）を重ねて適用する。
 */
export const DEFAULT_ENV_ALLOWLIST: readonly string[] = [
  'PATH',
  'HOME',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'APPDATA',
  'LOCALAPPDATA',
  'SYSTEMROOT',
  'WINDIR',
  'COMSPEC',
  'PATHEXT',
  'TMP',
  'TEMP',
  'TMPDIR',
  'LANG',
  'LANGUAGE',
  'LC_*',
  'TERM',
  'NODE_ENV',
  'TZ',
  'USER',
  'USERNAME',
  'LOGNAME',
  'SHELL',
  'XDG_RUNTIME_DIR',
  // R1-12: MOCHIYA_* / T3_* の包括許可を廃止し、秘密値を含まない必要最小限の変数名のみ明示許可する。
  'MOCHIYA_T3_BIN',
  'MOCHIYA_DB_PATH',
  'MOCHIYA_POLICY_PATH',
  'MOCHIYA_MODELS_PATH',
  'T3_BIN',
  'T3_NO_COLOR',
  'NO_COLOR',
];

/** 秘密値・認証情報・接続文字列らしい変数名（カスタム接頭辞許可の範囲に適用）。 */
const SECRET_NAME =
  /(^|_)(API_?KEY|APIKEY|TOKEN|SECRET|PASSWORD|PASSWD|PASSPHRASE|CREDENTIALS?|CRED|COOKIES?|AUTH|AUTHORIZATION|OAUTH|JWT|BEARER|PRIVATE_?KEY|KEY|SESSION|SIGNATURE|DATABASE_?URL|CONNECTION_?STRING|DSN)(_|$)|COOKIE/i;
/** 認証情報を持ち得るプロバイダー接頭辞（接頭辞一致で拾った場合のみ除外する。完全一致の明示許可は尊重する）。 */
const SECRET_PREFIX = /^(ANTHROPIC|OPENAI|GEMINI|GOOGLE|AWS|AZURE|GITHUB|GH|CLAUDE|CODEX|CLOUDFLARE|SUPABASE)_/i;

/**
 * 親環境から子プロセスへ渡す環境変数を作る。`undefined` 値・NUL を含む値は捨てる。
 * 許可リストに無い変数、および接頭辞許可の範囲で秘密値らしい名前の変数は渡さない。
 */
export function sanitizeSpawnEnv(
  env: Record<string, string | undefined>,
  allowlist: readonly string[] = DEFAULT_ENV_ALLOWLIST,
): Record<string, string> {
  const exact = new Set<string>();
  const prefixes: string[] = [];
  for (const entry of allowlist) {
    if (entry.endsWith('*')) prefixes.push(entry.slice(0, -1).toUpperCase());
    else exact.add(entry.toUpperCase());
  }
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined || value.includes('\0') || name === '' || name.includes('=') || name.includes('\0')) continue;
    const upper = name.toUpperCase();
    const allowedExact = exact.has(upper);
    const allowedPrefix = !allowedExact && prefixes.some((p) => upper.startsWith(p));
    if (!allowedExact && !allowedPrefix) continue;
    if (allowedPrefix && (SECRET_NAME.test(name) || SECRET_PREFIX.test(name))) continue;
    out[name] = value;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Windows .cmd / .bat shim
// ---------------------------------------------------------------------------

/** 安全でないコマンド・引数（シェルメタ文字を含む）を検出したときの拒否。メッセージに値を含めない。 */
export class UnsafeProcessArgumentError extends Error {
  readonly position: 'command' | number;
  /** 外部プロセスを起動する前の確定拒否であることを示す（応答喪失と区別する）。 */
  readonly preLaunchRejected = true;
  constructor(position: 'command' | number) {
    super(
      position === 'command'
        ? 'unsafe command path rejected (shell metacharacter or control character)'
        : `unsafe argument #${position} rejected (shell metacharacter or control character)`,
    );
    this.name = 'UnsafeProcessArgumentError';
    this.position = position;
  }
}

/** `cmd.exe` が特別扱いする文字・制御文字。1 つでも含めば拒否する。 */
const CMD_METACHARS = /[&|<>^%!"\r\n\0]/;
/** Windows `cmd.exe` のコマンドライン上限（8191 文字）に対する安全側の上限。 */
const CMD_MAX_LINE_LENGTH = 8_000;

export function isWindowsShim(command: string): boolean {
  return /\.(cmd|bat)$/i.test(command);
}

export interface WindowsShimInvocation {
  command: string;
  args: string[];
  /** `cmd.exe /s /c "…"` の引用符をそのまま渡すため `true`（Node が再エスケープしない）。 */
  windowsVerbatimArguments: true;
}

function quoteForCmd(token: string, position: 'command' | number): string {
  if (token === '' || /[\s,;=()]/.test(token)) {
    // `\"` として解釈されうる末尾のバックスラッシュは拒否する（引用符の閉じが崩れるため）。
    if (token.endsWith('\\')) throw new UnsafeProcessArgumentError(position);
    return `"${token}"`;
  }
  return token;
}

/**
 * `.cmd` / `.bat` を `cmd.exe /d /s /c` 経由で実行する引数を組み立てる（純粋関数・テスト可能）。
 * コマンドパスまたはいずれかの引数がシェルメタ文字を含む場合、または `cmd.exe` のコマンドライン長上限を
 * 超える場合は `UnsafeProcessArgumentError` を投げる。
 */
export function buildWindowsShimInvocation(
  command: string,
  args: readonly string[],
  comSpec: string = 'cmd.exe',
): WindowsShimInvocation {
  if (comSpec === '' || comSpec.includes('\0') || /[\r\n]/.test(comSpec)) throw new UnsafeProcessArgumentError('command');
  if (command === '' || CMD_METACHARS.test(command)) throw new UnsafeProcessArgumentError('command');
  args.forEach((arg, i) => {
    if (CMD_METACHARS.test(arg)) throw new UnsafeProcessArgumentError(i);
  });
  const tokens = [quoteForCmd(command, 'command'), ...args.map((a, i) => quoteForCmd(a, i))];
  const commandLine = `"${tokens.join(' ')}"`;
  if (commandLine.length > CMD_MAX_LINE_LENGTH) {
    throw new UnsafeProcessArgumentError(args.length > 0 ? args.length - 1 : 'command');
  }
  // `/s` は先頭・末尾の引用符 1 組を剥がす。全体を 1 組の引用符で包めば内側の引用符は保持される。
  return { command: comSpec, args: ['/d', '/s', '/c', commandLine], windowsVerbatimArguments: true };
}

// ---------------------------------------------------------------------------
// SafeProcessRunner
// ---------------------------------------------------------------------------

export type SpawnFn = (command: string, args: readonly string[], options: SpawnOptions) => ChildProcess;

export interface SafeProcessRunnerOptions {
  /** 子プロセスの起動関数（テスト用）。既定は `child_process.spawn`。 */
  spawnFn?: SpawnFn;
  platform?: NodeJS.Platform;
  /** `options.env` 未指定時に許可リストで絞り込む親環境。既定は `process.env`。 */
  baseEnv?: Record<string, string | undefined>;
  envAllowlist?: readonly string[];
  /** Windows の `cmd.exe` のパス。未指定なら環境の `COMSPEC`、無ければ `cmd.exe`。 */
  comSpec?: string;
  defaultTimeoutMs?: number;
  defaultMaxOutputBytes?: number;
}

function positiveFinite(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback;
}

export class SafeProcessRunner implements ProcessRunner {
  private readonly spawnFn: SpawnFn;
  private readonly platform: NodeJS.Platform;
  private readonly baseEnv: Record<string, string | undefined>;
  private readonly envAllowlist: readonly string[];
  private readonly comSpec: string | undefined;
  private readonly defaultTimeoutMs: number;
  private readonly defaultMaxOutputBytes: number;

  constructor(options: SafeProcessRunnerOptions = {}) {
    this.spawnFn = options.spawnFn ?? ((command, args, opts) => spawn(command, [...args], opts));
    this.platform = options.platform ?? process.platform;
    this.baseEnv = options.baseEnv ?? process.env;
    this.envAllowlist = options.envAllowlist ?? DEFAULT_ENV_ALLOWLIST;
    this.comSpec = options.comSpec;
    this.defaultTimeoutMs = positiveFinite(options.defaultTimeoutMs, DEFAULT_TIMEOUT_MS);
    this.defaultMaxOutputBytes = positiveFinite(options.defaultMaxOutputBytes, DEFAULT_MAX_OUTPUT_BYTES);
  }

  run(command: string, args: readonly string[], options: ProcessRunOptions = {}): Promise<ProcessRunResult> {
    if (command === '' || command.includes('\0') || args.some((a) => a.includes('\0'))) {
      return Promise.reject(new UnsafeProcessArgumentError(command === '' || command.includes('\0') ? 'command' : args.findIndex((a) => a.includes('\0'))));
    }

    let file = command;
    let argv: readonly string[] = args;
    let verbatim = false;
    if (this.platform === 'win32' && isWindowsShim(command)) {
      try {
        const shim = buildWindowsShimInvocation(
          command,
          args,
          this.comSpec ?? this.baseEnv.COMSPEC ?? this.baseEnv.ComSpec ?? 'cmd.exe',
        );
        file = shim.command;
        argv = shim.args;
        verbatim = shim.windowsVerbatimArguments;
      } catch (error) {
        return Promise.reject(error);
      }
    }

    const env = sanitizeSpawnEnv(options.env ?? this.baseEnv, this.envAllowlist);
    const timeoutMs = positiveFinite(options.timeoutMs, this.defaultTimeoutMs);
    const maxBytes = Math.floor(positiveFinite(options.maxOutputBytes, this.defaultMaxOutputBytes));
    const posix = this.platform !== 'win32';

    const spawnOptions: SpawnOptions = {
      cwd: options.cwd,
      env,
      shell: false,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      // POSIX ではプロセスグループを作り、タイムアウト時に孫プロセスごと終了できるようにする。
      detached: posix,
      windowsVerbatimArguments: verbatim,
    };

    return new Promise<ProcessRunResult>((resolve) => {
      const startedAt = Date.now();
      const stdout: Buffer[] = [];
      const stderr: Buffer[] = [];
      let stdoutBytes = 0;
      let stderrBytes = 0;
      let truncated = false;
      let timedOut = false;
      let settled = false;
      let timeoutTimer: NodeJS.Timeout | undefined;
      let forceTimer: NodeJS.Timeout | undefined;

      const finish = (exitCode: number | null, signal: string | null, failure?: string): void => {
        if (settled) return;
        settled = true;
        if (timeoutTimer) clearTimeout(timeoutTimer);
        if (forceTimer) clearTimeout(forceTimer);
        const err = Buffer.concat(stderr).toString('utf8');
        resolve({
          exitCode,
          signal,
          stdout: Buffer.concat(stdout).toString('utf8'),
          stderr: failure === undefined ? err : err === '' ? failure : `${err}\n${failure}`,
          timedOut,
          truncated,
          durationMs: Date.now() - startedAt,
        });
      };

      let child: ChildProcess;
      try {
        child = this.spawnFn(file, argv, spawnOptions);
      } catch (error) {
        finish(null, null, `spawn failed: ${errorCode(error)}`);
        return;
      }

      const collect = (chunks: Buffer[], used: number, chunk: Buffer): number => {
        const room = maxBytes - used;
        if (room <= 0) {
          truncated = true;
          return used;
        }
        if (chunk.length > room) {
          chunks.push(chunk.subarray(0, room));
          truncated = true;
          return used + room;
        }
        chunks.push(chunk);
        return used + chunk.length;
      };
      const stdin = child.stdin;
      let stdinEnded = false;
      const endStdin = (): void => {
        if (stdinEnded || stdin === null || stdin === undefined) return;
        stdinEnded = true;
        stdin.end();
      };
      const closeWhen = options.closeStdinWhen;
      // 判定に渡す取り込み済みの全文は、チャンクごとに差分だけを復号して伸ばす（毎回の全体連結・再復号をしない。R1-2）。
      // マルチバイト文字がチャンク境界で分かれても StringDecoder が次のチャンクとつなぐ。
      const decoder = new StringDecoder('utf8');
      let stdoutText = '';
      child.stdout?.on('data', (chunk: Buffer) => {
        const before = stdoutBytes;
        stdoutBytes = collect(stdout, stdoutBytes, chunk);
        if (closeWhen === undefined || stdinEnded) return;
        if (stdoutBytes > before) stdoutText += decoder.write(stdout[stdout.length - 1] as Buffer);
        // 出力上限に達したら（ちょうど上限の場合も含む。R1-1）、それ以上は読めないので待たずに閉じる
        let done = truncated || stdoutBytes >= maxBytes;
        if (!done) {
          try {
            done = closeWhen(stdoutText);
          } catch {
            done = true; // 判定に失敗したら待たずに閉じる（子が終了できなくなるのを防ぐ）。
          }
        }
        if (done) endStdin();
      });
      child.stderr?.on('data', (chunk: Buffer) => {
        stderrBytes = collect(stderr, stderrBytes, chunk);
      });
      child.on('error', (error) => finish(null, null, `spawn failed: ${errorCode(error)}`));
      child.on('close', (code, signal) => finish(code, signal));

      timeoutTimer = setTimeout(() => {
        if (settled) return;
        timedOut = true;
        this.kill(child, posix);
        // 孫プロセスがパイプを保持して `close` が来ない場合でも、結果を確定させてリソースを解放する。
        forceTimer = setTimeout(() => {
          child.stdout?.destroy();
          child.stderr?.destroy();
          finish(null, 'SIGKILL');
        }, FORCE_SETTLE_MS);
      }, timeoutMs);

      if (stdin !== null && stdin !== undefined) {
        stdin.on('error', () => undefined); // 子が先に終了した場合の EPIPE は結果（終了コード）で表現する。
        if (closeWhen !== undefined) {
          // 応答を待ってから閉じる。入力が空でも開けたままにし、閉じるのは判定関数・出力上限・タイムアウトに任せる。
          if (options.input !== undefined) stdin.write(options.input);
        } else if (options.input !== undefined) {
          stdin.end(options.input);
          stdinEnded = true;
        } else {
          endStdin();
        }
      }
    });
  }

  private kill(child: ChildProcess, posix: boolean): void {
    try {
      if (posix && child.pid !== undefined) {
        process.kill(-child.pid, 'SIGKILL');
        return;
      }
    } catch {
      // グループ終了に失敗したら単体終了へフォールバックする。
    }
    try {
      child.kill('SIGKILL');
    } catch {
      // 既に終了している。
    }
  }
}

/** 例外から固定のエラーコード（`ENOENT` 等）だけを取り出す。メッセージ（パスを含み得る）は使わない。 */
function errorCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && /^[A-Z0-9_]{1,32}$/.test(code) ? code : 'UNKNOWN';
}
