/**
 * Workflow の各 step が行う Controller 操作（`task show` / `plan --dry-run` / `run` / `status` / `report`）。
 *
 * Workflow 本体（`mochiya-dispatch.ts`）を薄く保ち、**実 CLI に対して単体テストできる**ように、step の中身をここへ置く。
 * `ExecFn` を受け取るので、テストは実 CLI（`runCli`）を呼ぶ `ExecFn` を渡して、実サービスの出力そのもので検証できる。
 * これらは外部 I/O（子プロセス・ファイル）を行うため、**呼び出しは必ず T3 の `step` の中**に閉じ込める。
 *
 * 永続化の規則（AO-011 R1-5）: 戻り値は固定コード・識別子・ダイジェストだけ。タスクの目的文・パケット・標準エラー・例外メッセージ
 * （ファイルパスを含み得る）を戻り値に入れない。step の結果は T3 の耐久ジャーナルに保存されるため。
 *
 * 失敗の扱い: Controller の拒否・タイムアウトは「データ」として返す（例外にしない）。想定外のファイル I/O の失敗だけが例外になり、
 * 呼び出し側（`io`）が固定コードへ丸めて step を失敗（paused・再開可能）にする。
 */
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { ControllerConfig } from './config.ts';
import { callController } from './controller.ts';
import {
  bindAttemptFromStatus,
  buildReportInput,
  checkBoundAttempt,
  deriveControllerRunId,
  deriveTaskId,
  digestOf,
  interpretPlan,
  interpretReport,
  interpretRun,
  parseEvidence,
  parseGeneratedInput,
  planInputFor,
  withDerivedIds,
} from './dispatch.ts';
import type { AttemptBinding, GeneratedInput, Lease, PlanSummary, ReportOutcome, ReportSummary, RunSummary } from './dispatch.ts';
import type { ExecFn } from './exec.ts';

/** 想定外のファイル I/O の失敗を、保存してよい固定コードへ丸める（errno コードだけ。メッセージ・パスは捨てる）。 */
export function ioFailureCode(cause: unknown): string {
  const code = typeof cause === 'object' && cause !== null ? (cause as { code?: unknown }).code : undefined;
  return typeof code === 'string' && /^E[A-Z0-9]{2,20}$/.test(code) ? code : 'unknown';
}

/** 生成した入力を一時ファイルに書き、`use` に渡して、必ず消す（0600）。 */
async function withTempJson<T>(config: ControllerConfig, name: string, value: unknown, use: (file: string) => Promise<T>): Promise<T> {
  await mkdir(config.workDir, { recursive: true });
  const file = join(config.workDir, name);
  await writeFile(file, JSON.stringify(value), { mode: 0o600 });
  try {
    return await use(file);
  } finally {
    await rm(file, { force: true });
  }
}

const safeName = (workflowRunId: string, index: number, label: string): string => `${workflowRunId.replace(/[^A-Za-z0-9._-]/g, '-')}-${index}-${label}.json`;

export type TaskInputResult = { ok: true; input: GeneratedInput; digest: string } | { ok: false; code: string };

/** `task show` を呼び、Workflow 由来の決定的な ID へ差し替えた入力を作る。`expectedDigest` があれば、承認時と同じ内容かを確かめる。 */
export async function loadTaskInput(
  exec: ExecFn,
  config: ControllerConfig,
  request: { taskFile: string; workflowRunId: string; index: number; expectedDigest?: string },
): Promise<TaskInputResult> {
  const out = await callController(exec, config, { kind: 'task-show', taskFile: request.taskFile });
  if (out.kind !== 'ok') return { ok: false, code: `task-show:${out.kind}` };
  const generated = parseGeneratedInput(out.json);
  if (generated === null) return { ok: false, code: 'task-show:bad-shape' };
  const input = withDerivedIds(generated, request.workflowRunId, request.index);
  const digest = digestOf(input);
  if (request.expectedDigest !== undefined && request.expectedDigest !== digest) return { ok: false, code: 'task-changed' };
  return { ok: true, input, digest };
}

/** 準備: 内容のダイジェストと決定的な ID だけを返す（目的文・パケットは返さない）。 */
export async function prepareTask(
  exec: ExecFn,
  config: ControllerConfig,
  request: { taskFile: string; workflowRunId: string; index: number },
): Promise<{ ok: true; digest: string; taskId: string } | { ok: false; code: string }> {
  const loaded = await loadTaskInput(exec, config, request);
  if (!loaded.ok) return loaded;
  return { ok: true, digest: loaded.digest, taskId: deriveTaskId(request.workflowRunId, request.index) };
}

/** `plan --dry-run`。承認時のダイジェストと一致しない（タスクが変わった）なら計画せず `task-changed`。 */
export async function planTask(
  exec: ExecFn,
  config: ControllerConfig,
  request: { taskFile: string; workflowRunId: string; index: number; expectedDigest: string },
): Promise<{ ok: true; summary: PlanSummary } | { ok: false; code: string }> {
  const loaded = await loadTaskInput(exec, config, request);
  if (!loaded.ok) return loaded;
  const summary = await withTempJson(config, safeName(request.workflowRunId, request.index, 'plan'), planInputFor(loaded.input), async (file) =>
    interpretPlan(await callController(exec, config, { kind: 'plan', inputFile: file })),
  );
  return { ok: true, summary };
}

const NOT_RUN: Pick<RunSummary, 'slotMayBeHeld' | 'attemptId' | 'retryable'> = { slotMayBeHeld: false, attemptId: null, retryable: false };

/**
 * 起動。**先に `status` で、この Run / Task がすでに起動していないかを突き合わせる**（応答喪失後のやり直し・step の再実行）。
 *
 * 実 CLI の `run` は呼ぶたびに計画 ID を採番し直し、冪等キーの照合は計画 ID を含む要求の指紋で行う。同じ冪等キーで `run` を
 * 呼び直すと、すでに起動していれば `IDEMPOTENCY_KEY_CONFLICT`（要求が違う）になり、起動の有無を読み違える。そのため、
 * 起動済みなら `run` を呼び直さず、`status` の attempt をそのまま起動済みとして返す。
 *
 * - attempt が `RUNNING` かつ意図が `DISPATCHED` → 起動済み（`launched`、再突合）。`run` は呼ばない。
 * - attempt が終端（起動前の確定拒否で `CANCELLED` になった場合を含む）→ **起動していない・または終わっている**。`launched` にせず、再起動もしない。
 *   スロットが残っているかは `status` の `activeSlots` で見る（解放済みなら `slotMayBeHeld: false`）。
 * - `PLANNED` / `UNKNOWN_OUTCOME` / 状態が読み切れない（複数・意図だけ・食い違い）/ `status` が読めない → 起動の有無を決められない。
 *   **`run` を呼ばず**、スロットを保持している可能性ありで返す（fail-closed）。
 * - 何も無い（Run 不明を含む）→ 未起動。`run` を呼ぶ。
 */
export async function launchTask(
  exec: ExecFn,
  config: ControllerConfig,
  request: { taskFile: string; workflowRunId: string; index: number; expectedDigest: string },
): Promise<RunSummary> {
  const runId = deriveControllerRunId(request.workflowRunId, request.index);
  const taskId = deriveTaskId(request.workflowRunId, request.index);
  const held = { ...NOT_RUN, slotMayBeHeld: true, runId, taskId };

  const binding = bindAttemptFromStatus(await callController(exec, config, { kind: 'status', runId }), taskId);
  if (binding.kind === 'bound') return { status: 'launched', ...held, attemptId: binding.attemptId, reason: null };
  if (binding.kind === 'terminal') {
    return { status: 'rejected', ...held, slotMayBeHeld: binding.slotHeld, attemptId: binding.attemptId, reason: `attempt-${binding.attemptStatus.toLowerCase()}` };
  }
  if (binding.kind === 'planned') return { status: 'unknown-outcome', ...held, attemptId: binding.attemptId, reason: 'attempt-planned' };
  if (binding.kind === 'unknown-outcome') return { status: 'unknown-outcome', ...held, attemptId: binding.attemptId, reason: 'attempt-unknown-outcome' };
  if (binding.kind === 'ambiguous') return { status: 'unknown-outcome', ...held, reason: 'attempt-ambiguous' };
  if (binding.kind === 'unreadable') return { status: 'controller-error', ...held, reason: 'status-unreadable', retryable: binding.retryable };

  const loaded = await loadTaskInput(exec, config, request);
  if (!loaded.ok) return { status: 'controller-error', ...NOT_RUN, runId: null, taskId: null, reason: loaded.code };
  const out = await withTempJson(config, safeName(request.workflowRunId, request.index, 'run'), loaded.input, (file) => callController(exec, config, { kind: 'run', inputFile: file }));
  return interpretRun(out, { runId, taskId });
}

/** 起動後（`ask` の前）に、この Task の attempt を 1 件に特定し、起動済み（`RUNNING` + `DISPATCHED`）であることを確かめる。そうでなければ確認の ask へ進まない。 */
export async function resolveAttempt(exec: ExecFn, config: ControllerConfig, lease: Pick<Lease, 'controllerRunId' | 'taskId'>): Promise<AttemptBinding> {
  return bindAttemptFromStatus(await callController(exec, config, { kind: 'status', runId: lease.controllerRunId }), lease.taskId);
}

export type ReportResult = { ok: true; summary: ReportSummary } | { ok: false; code: string };

/** 運用者に見せた（`ask` の `data` にした）、不変の対象の組。報告はこの組に対してだけ送る（AO-011 R2-3）。 */
export interface ShownAttempt {
  controllerRunId: string;
  taskId: string;
  attemptId: string;
}

/**
 * 完了報告。**運用者に見せた対象（`shown`）**に対してだけ報告する。store から読み直した lease が `shown` と一致しない
 * （ask の待ち中に lease が差し替えられた）なら送らない。そのうえで Controller の `status` でも、`shown` の attempt が
 * 同じ Task の最新の attempt のままであることを確かめてから送る。証跡ファイルは `completed` のときだけ読む（読めなければ報告しない）。
 */
export async function reportTask(
  exec: ExecFn,
  config: ControllerConfig,
  request: { lease: Lease; shown: ShownAttempt; workflowRunId: string; index: number; choice: ReportOutcome; evidenceFile: string | null },
): Promise<ReportResult> {
  const { lease, shown } = request;
  if (lease.controllerRunId !== shown.controllerRunId || lease.taskId !== shown.taskId || lease.attemptId !== shown.attemptId) return { ok: false, code: 'lease-changed' };
  if (lease.state !== 'held') return { ok: false, code: 'lease-not-held' };
  const check = checkBoundAttempt(await callController(exec, config, { kind: 'status', runId: shown.controllerRunId }), shown.taskId, shown.attemptId);
  if (check !== 'ok') return { ok: false, code: check };
  let evidence = null;
  if (request.choice === 'completed' && request.evidenceFile !== null && request.evidenceFile !== '') {
    try {
      evidence = parseEvidence(JSON.parse(await readFile(request.evidenceFile, 'utf8')));
    } catch {
      return { ok: false, code: 'evidence-unreadable' };
    }
  }
  const body = buildReportInput({ ...lease, controllerRunId: shown.controllerRunId, taskId: shown.taskId, attemptId: shown.attemptId }, request.choice, true, evidence);
  if (body === null) return { ok: false, code: 'attempt-unknown' };
  const summary = await withTempJson(config, safeName(request.workflowRunId, request.index, 'report'), body, async (file) => interpretReport(await callController(exec, config, { kind: 'report', inputFile: file })));
  return { ok: true, summary };
}
