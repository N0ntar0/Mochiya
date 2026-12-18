/**
 * Mochiya Controller CLI（`mochiya plan / run / status / report / task show`）を呼ぶ薄い層。
 *
 * - 引数は配列で組み立てる（シェルを介さない）。値は `isSafeArgValue` で検証し、`-` 始まり・制御文字を拒否する。
 * - 出力は `--json` の 1 つの JSON。終了コード（0 成功 / 1 実行時エラー / 2 使い方の誤り / 3 安全停止・承認待ち・拒否）を分類する。
 * - 例外は投げず、結果をデータ（`ControllerOutcome`）で返す。T3 の `step` は失敗すると run が paused になるため、
 *   Controller の拒否・タイムアウトは「データ」として扱い、分岐は本体側で決める。
 * - 標準エラーは生のまま返さない（先頭 1 行・長さ上限・長いトークン状の文字列を伏せる）。
 */
import { isSafeArgValue } from './config.ts';
import type { ControllerConfig } from './config.ts';
import type { ExecFn } from './exec.ts';

export type ControllerCommand =
  | { kind: 'task-show'; taskFile: string }
  | { kind: 'plan'; inputFile: string }
  | { kind: 'run'; inputFile: string }
  | { kind: 'status'; runId: string }
  | { kind: 'report'; inputFile: string };

export type ControllerOutcomeKind = 'ok' | 'halted' | 'usage-error' | 'error' | 'timeout' | 'bad-output' | 'unsafe-argument';

export interface ControllerOutcome {
  kind: ControllerOutcomeKind;
  exitCode: number | null;
  /** 標準出力の JSON（`ok` / `halted` のときだけ）。 */
  json: unknown;
  /** 短く伏せ字化した診断（標準エラーの先頭 1 行）。 */
  diagnostic: string;
}

/** 引数に使えない値が渡されたとき。値は含めない。 */
export class UnsafeArgumentError extends Error {
  readonly flag: string;
  constructor(flag: string) {
    super(`unsafe-argument:${flag}`);
    this.name = 'UnsafeArgumentError';
    this.flag = flag;
  }
}

function pushFlag(args: string[], flag: string, value: string | null): void {
  if (value === null) return;
  if (!isSafeArgValue(value)) throw new UnsafeArgumentError(flag);
  args.push(flag, value);
}

/** コマンドごとに CLI が受け付けるフラグだけを付ける（`task show` は `--db` / `--live` を取らない）。 */
export function buildControllerArgs(config: ControllerConfig, command: ControllerCommand): string[] {
  const args: string[] = [config.cliPath];
  const common = (): void => {
    pushFlag(args, '--repo', config.repoDir);
    pushFlag(args, '--policy', config.policyPath);
    pushFlag(args, '--models', config.modelsPath);
  };
  const stateful = (): void => {
    if (config.live) args.push('--live');
    pushFlag(args, '--catalog', config.catalogPath);
    pushFlag(args, '--db', config.dbPath);
    common();
  };
  const value = (flag: string, v: string): void => {
    if (!isSafeArgValue(v)) throw new UnsafeArgumentError(flag);
    args.push(flag, v);
  };
  switch (command.kind) {
    case 'task-show':
      args.push('task', 'show');
      if (!isSafeArgValue(command.taskFile)) throw new UnsafeArgumentError('taskFile');
      args.push(command.taskFile, '--json');
      common();
      break;
    case 'plan':
      args.push('plan', '--dry-run', '--json');
      value('--input', command.inputFile);
      stateful();
      break;
    case 'run':
      args.push('run', '--json');
      value('--input', command.inputFile);
      stateful();
      break;
    case 'status':
      args.push('status', '--json');
      value('--run', command.runId);
      stateful();
      break;
    case 'report':
      args.push('report', '--json');
      value('--input', command.inputFile);
      stateful();
      break;
  }
  return args;
}

const TOKEN_LIKE = /[A-Za-z0-9_+/=-]{24,}/g;

/** 診断文字列を短く・伏せ字化する。Controller の標準エラーを永続化（step の結果・store）へ流さないための最終防衛線。 */
export function sanitizeDiagnostic(text: string): string {
  const firstLine = text.split(/\r?\n/).find((line) => line.trim() !== '') ?? '';
  // 制御文字除去 → 長いトークン状文字列の伏せ字化 → 長さ制限
  return firstLine.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(TOKEN_LIKE, '[redacted]').trim().slice(0, 200);
}

function outcome(kind: ControllerOutcomeKind, exitCode: number | null, json: unknown, diagnostic: string): ControllerOutcome {
  return { kind, exitCode, json, diagnostic };
}

/** Controller を 1 回呼ぶ。例外は投げない。 */
export async function callController(exec: ExecFn, config: ControllerConfig, command: ControllerCommand): Promise<ControllerOutcome> {
  let args: string[];
  try {
    args = buildControllerArgs(config, command);
  } catch (error) {
    return outcome('unsafe-argument', null, null, error instanceof UnsafeArgumentError ? error.message : 'unsafe-argument');
  }
  let result;
  try {
    result = await exec(config.nodePath, args, { timeoutMs: config.stepTimeoutMs, ...(config.repoDir === null ? {} : { cwd: config.repoDir }) });
  } catch {
    return outcome('error', null, null, 'spawn-failed');
  }
  if (result.timedOut) return outcome('timeout', result.exitCode, null, 'controller-call-timed-out');
  const diagnostic = sanitizeDiagnostic(result.stderr);
  if (result.exitCode === 2) return outcome('usage-error', 2, null, diagnostic);
  if (result.exitCode !== 0 && result.exitCode !== 3) return outcome('error', result.exitCode, null, diagnostic);
  let json: unknown;
  try {
    json = JSON.parse(result.stdout);
  } catch {
    return outcome('bad-output', result.exitCode, null, 'stdout-not-json');
  }
  return outcome(result.exitCode === 0 ? 'ok' : 'halted', result.exitCode, json, diagnostic);
}
