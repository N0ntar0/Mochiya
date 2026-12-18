/**
 * 実行中の run への `signal` の安全な送信（事前確認 + 事後確認）。
 *
 * Phase 0 の実測（docs/research/workflows.md）: キャンセル済み（や終了済み）の run へ `t3 workflow signal` を送ってもエラーにならず
 * exit 0 で「Kept until a run waits for it.」とバッファされる。送り手には届いたように見えるが、**後で別の待機が同名の質問に達すると
 * その回答として消費される**（この Workflow では完了確認のバッファが、子の終了を確認しないまま精算を進める）。次の 2 段で防ぐ（AO-011 R1-3）。
 *
 * 1. 事前: `t3 workflow show <run> --json` で `run.status === 'waiting'` **かつ** `run.detail`（いま待っている質問名）が `waitName` と
 *    一致するときだけ送る。別の質問（例: 承認待ちの間の完了確認）・`cancelled` / `completed` / `stopped` / 不明は送らない（fail-closed）。
 * 2. 事後: 送信後に再度 `show` で、回答が消費されたこと（その質問で待っていない・`cancelled` ではない）を確かめる。`signal` の出力が
 *    バッファ（`Kept until`）なら即「送れていない」。確認の間に cancel が入った・消費を確認できない場合も `sent: false`
 *    （理由 `run-cancelled-after-signal` / `signal-unconfirmed`）。呼び出し側は `sent: false` を「子の終了が確認済み」と読まない。
 *
 * 確認と送信の間の競合は消せない（`signal` は原子的な比較交換ではない）。残る害は、バッファが後で消費される可能性だけで、
 * 呼び出し側が `sent: false` を受けて Controller 側（`status` / `report`）で状態を確かめる前提にする。
 */
import type { ExecFn } from './exec.ts';

export interface RunState {
  status: string;
  /** いま待っている質問・待機の名前（`waiting` のとき）。 */
  detail: string | null;
}

/** `t3 workflow show --json` の標準出力から run の状態を取り出す。形式が想定外なら null。 */
export function parseRunState(stdout: string): RunState | null {
  let json: unknown;
  try {
    json = JSON.parse(stdout);
  } catch {
    return null;
  }
  if (typeof json !== 'object' || json === null) return null;
  const record = json as Record<string, unknown>;
  const nested = typeof record.run === 'object' && record.run !== null ? (record.run as Record<string, unknown>) : null;
  const source = nested ?? record;
  const status = typeof source.status === 'string' ? source.status : typeof record.status === 'string' ? record.status : null;
  if (status === null || !/^[a-z-]{1,40}$/.test(status)) return null;
  const detail = typeof source.detail === 'string' && source.detail.length <= 200 ? source.detail : null;
  return { status, detail };
}

/** `t3 workflow show --json` の標準出力から run の状態名だけを取り出す。形式が想定外なら null。 */
export function parseRunStatus(stdout: string): string | null {
  return parseRunState(stdout)?.status ?? null;
}

export type SignalDecisionReason = 'ok' | 'run-not-waiting' | 'run-waiting-elsewhere' | 'run-status-unreadable';

export interface SignalDecision {
  allow: boolean;
  status: string | null;
  reason: SignalDecisionReason;
}

/** `waiting` かつ待っている質問名が `waitName` のときだけ許可する。 */
export function decideSignal(state: RunState | null, waitName: string): SignalDecision {
  if (state === null) return { allow: false, status: null, reason: 'run-status-unreadable' };
  if (state.status !== 'waiting') return { allow: false, status: state.status, reason: 'run-not-waiting' };
  if (state.detail !== waitName) return { allow: false, status: state.status, reason: 'run-waiting-elsewhere' };
  return { allow: true, status: state.status, reason: 'ok' };
}

export interface T3Cli {
  /** `t3` 実行ファイルの絶対パス（呼び出し側が解決する。この層では `PATH` を探さない）。 */
  binPath: string;
  /** `binPath` の前に付ける引数（`binPath` が Node 、引数の先頭が `t3` の JS エントリのとき）。 */
  prefixArgs?: readonly string[];
  /** 隔離サーバーなど、既定以外の T3 ホーム。 */
  baseDir: string | null;
  timeoutMs: number;
  /** 子へ渡す環境変数。隔離実行では `T3CODE_*` を除いたものを渡す（省略時は親の環境）。 */
  env?: NodeJS.ProcessEnv;
  /** 送信後に、回答が消費されたことを確かめる最長の時間（既定 15 秒）。 */
  confirmTimeoutMs?: number;
  /** 事後確認の間隔（既定 250 ミリ秒）。 */
  pollIntervalMs?: number;
  /** 事後確認の待機（テストで差し替える）。 */
  sleep?: (ms: number) => Promise<void>;
}

export interface GuardedSignalRequest {
  runId: string;
  /** `ask` / `wait` の名前（`--wait`）。 */
  waitName: string;
  /** signal の値（JSON 文字列。例 `{"choice":"completed"}`）。 */
  valueJson: string;
}

export type GuardedSignalReason = SignalDecisionReason | 'invalid-request' | 'signal-failed' | 'signal-buffered' | 'run-cancelled-after-signal' | 'signal-unconfirmed';

export interface GuardedSignalResult {
  /** 回答が送られ、run がそれを消費したと確認できた。 */
  sent: boolean;
  reason: GuardedSignalReason;
  status: string | null;
  exitCode: number | null;
}

const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;
const BUFFERED_PATTERN = /kept until/i;

function t3Args(t3: T3Cli, args: string[]): string[] {
  return [...(t3.prefixArgs ?? []), ...args, ...(t3.baseDir === null ? [] : ['--base-dir', t3.baseDir])];
}

function run(exec: ExecFn, t3: T3Cli, args: string[]): ReturnType<ExecFn> {
  return exec(t3.binPath, t3Args(t3, args), { timeoutMs: t3.timeoutMs, ...(t3.env === undefined ? {} : { env: t3.env }) });
}

async function showState(exec: ExecFn, t3: T3Cli, runId: string): Promise<{ state: RunState | null; exitCode: number | null }> {
  const shown = await run(exec, t3, ['workflow', 'show', runId, '--json']);
  return { state: shown.exitCode === 0 && !shown.timedOut ? parseRunState(shown.stdout) : null, exitCode: shown.exitCode };
}

const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** 質問に答える。事前確認（`waiting` かつ質問名一致）→ 送信 → 事後確認（消費された・cancel されていない）。 */
export async function guardedSignal(exec: ExecFn, t3: T3Cli, request: GuardedSignalRequest): Promise<GuardedSignalResult> {
  if (!ID_PATTERN.test(request.runId) || !ID_PATTERN.test(request.waitName)) return { sent: false, reason: 'invalid-request', status: null, exitCode: null };
  try {
    JSON.parse(request.valueJson);
  } catch {
    return { sent: false, reason: 'invalid-request', status: null, exitCode: null };
  }
  const before = await showState(exec, t3, request.runId);
  const decision = decideSignal(before.state, request.waitName);
  if (!decision.allow) return { sent: false, reason: decision.reason, status: decision.status, exitCode: before.exitCode };

  const sent = await run(exec, t3, ['workflow', 'signal', request.valueJson, '--run', request.runId, '--wait', request.waitName]);
  if (sent.exitCode !== 0 || sent.timedOut) return { sent: false, reason: 'signal-failed', status: decision.status, exitCode: sent.exitCode };
  // バッファされた（受け手がいない）なら、送れていない。cancel との競合で起きる
  if (BUFFERED_PATTERN.test(`${sent.stdout}\n${sent.stderr}`)) return { sent: false, reason: 'signal-buffered', status: decision.status, exitCode: 0 };

  const sleep = t3.sleep ?? defaultSleep;
  const interval = t3.pollIntervalMs ?? 250;
  const deadline = Date.now() + (t3.confirmTimeoutMs ?? 15_000);
  let last: RunState | null = null;
  for (;;) {
    last = (await showState(exec, t3, request.runId)).state;
    // 同じ質問でまだ待っている = まだ消費されていない（読めない場合も確認できていない）
    const stillWaiting = last !== null && last.status === 'waiting' && last.detail === request.waitName;
    if (last !== null && !stillWaiting) {
      if (last.status === 'cancelled') return { sent: false, reason: 'run-cancelled-after-signal', status: last.status, exitCode: 0 };
      return { sent: true, reason: 'ok', status: last.status, exitCode: 0 };
    }
    if (Date.now() >= deadline) return { sent: false, reason: 'signal-unconfirmed', status: last?.status ?? null, exitCode: 0 };
    await sleep(interval);
  }
}
