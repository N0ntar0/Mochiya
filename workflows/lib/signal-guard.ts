/**
 * キャンセル済み run への `signal` 事前確認。
 *
 * Phase 0 の実測（docs/research/workflows.md）: キャンセル済み（や終了済み）の run へ `t3 workflow signal` を送ってもエラーにならず
 * exit 0 で「Kept until a run waits for it.」とバッファされる。送り手には届いたように見えるため、送信前に run の状態を
 * `t3 workflow show <run> --json` で確認し、`waiting` のときだけ送る（不明・読めない状態は fail-closed で送らない）。
 *
 * 確認と送信の間に状態が変わる競合は残る（その場合も signal はバッファされるだけで、害は無言保留に限られる）。
 */
import type { ExecFn } from './exec.ts';

/** `t3 workflow show --json` の標準出力から run の状態を取り出す。形式が想定外なら null。 */
export function parseRunStatus(stdout: string): string | null {
  let json: unknown;
  try {
    json = JSON.parse(stdout);
  } catch {
    return null;
  }
  if (typeof json !== 'object' || json === null) return null;
  const record = json as Record<string, unknown>;
  const nested = typeof record.run === 'object' && record.run !== null ? (record.run as Record<string, unknown>) : null;
  const status = typeof record.status === 'string' ? record.status : nested !== null && typeof nested.status === 'string' ? nested.status : null;
  return status !== null && /^[a-z-]{1,40}$/.test(status) ? status : null;
}

export type SignalDecisionReason = 'ok' | 'run-not-waiting' | 'run-status-unreadable';

export interface SignalDecision {
  allow: boolean;
  status: string | null;
  reason: SignalDecisionReason;
}

/** `waiting`（質問・signal 待ち）のときだけ許可する。`cancelled` / `completed` / `stopped` / `failed` / 不明は拒否。 */
export function decideSignal(status: string | null): SignalDecision {
  if (status === null) return { allow: false, status, reason: 'run-status-unreadable' };
  if (status !== 'waiting') return { allow: false, status, reason: 'run-not-waiting' };
  return { allow: true, status, reason: 'ok' };
}

export interface T3Cli {
  /** `t3` 実行ファイルの絶対パス（呼び出し側が解決する。この層では `PATH` を探さない）。 */
  binPath: string;
  /** 隔離サーバーなど、既定以外の T3 ホーム。 */
  baseDir: string | null;
  timeoutMs: number;
}

export interface GuardedSignalRequest {
  runId: string;
  /** `ask` / `wait` の名前（`--wait`）。 */
  waitName: string;
  /** signal の値（JSON 文字列。例 `{"choice":"completed"}`）。 */
  valueJson: string;
}

export interface GuardedSignalResult {
  sent: boolean;
  reason: SignalDecisionReason | 'invalid-request' | 'signal-failed';
  status: string | null;
  exitCode: number | null;
}

const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;

function withBaseDir(args: string[], baseDir: string | null): string[] {
  return baseDir === null ? args : [...args, '--base-dir', baseDir];
}

/** 状態を確認し、`waiting` のときだけ `signal` を送る。 */
export async function guardedSignal(exec: ExecFn, t3: T3Cli, request: GuardedSignalRequest): Promise<GuardedSignalResult> {
  if (!ID_PATTERN.test(request.runId) || !ID_PATTERN.test(request.waitName)) return { sent: false, reason: 'invalid-request', status: null, exitCode: null };
  try {
    JSON.parse(request.valueJson);
  } catch {
    return { sent: false, reason: 'invalid-request', status: null, exitCode: null };
  }
  const shown = await exec(t3.binPath, withBaseDir(['workflow', 'show', request.runId, '--json'], t3.baseDir), { timeoutMs: t3.timeoutMs });
  const decision = decideSignal(shown.exitCode === 0 && !shown.timedOut ? parseRunStatus(shown.stdout) : null);
  if (!decision.allow) return { sent: false, reason: decision.reason, status: decision.status, exitCode: shown.exitCode };
  const sent = await exec(t3.binPath, withBaseDir(['workflow', 'signal', request.valueJson, '--run', request.runId, '--wait', request.waitName], t3.baseDir), { timeoutMs: t3.timeoutMs });
  if (sent.exitCode !== 0 || sent.timedOut) return { sent: false, reason: 'signal-failed', status: decision.status, exitCode: sent.exitCode };
  return { sent: true, reason: 'ok', status: decision.status, exitCode: 0 };
}
