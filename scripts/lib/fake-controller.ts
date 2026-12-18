/**
 * AO-011: Workflows アダプターのテスト・E2E 用の「偽の Controller CLI」。
 *
 * 実 Controller（`src/cli/index.ts`）の `--json` 出力の形（キー名・終了コード）と、**実サービスの契約**を再現する決定的な代替で、
 * 実 LLM・T3 スレッド・プロバイダーを一切使わない。永続スロットの保持・解放（`run` で確保、`report` が `finalized` で精算）と、
 * 冪等キーによる起動の重複排除を、`--db` で渡すファイル（JSON）に持つ。再現する実契約（AO-011 R1-1 / R1-2）:
 * - `plan --dry-run` の応答は **常に `dispatchable: false`**（`dryRun: true`。実サービスは `selected && !dryRun` だけを起動可とする）。
 * - `run` は呼ぶたびに**計画 ID を採番し直す**。冪等キーの要求指紋は計画 ID を含むため、同じ冪等キーで起動済みの `run` を呼び直すと
 *   `IDEMPOTENCY_KEY_CONFLICT`（`status: rejected`・終了コード 3）になる。同一要求の再送（`exact-duplicate` シナリオ）は
 *   `launched: false, duplicate: true, reason: IDEMPOTENCY_KEY_EXISTS` を返す（新規起動ではない）。
 * - `status` は `{ status: 'found', run, halted, tasks, attempts, unresolvedIntents, awaitingVerification, result: { dispatchIntents, activeSlots } }`
 *   （attempt の状態は `RUNNING | SUCCEEDED | FAILED | CANCELLED`、起動済みの意図は `DISPATCHED`、終端の意図は `RECONCILED_*` / `CANCELLED`。AO-011 R2-1）、
 *   Run 不明は `{ status: 'not-found' }` で終了コード 3。これは Workflows アダプターが
 * 「呼び出しをまたいでスロットが保持される Controller」と正しく連携することを確かめるためのもので、実 Controller の
 * スロット実装そのものの検証は tests/integration/（reservation・cli-report-status）が担う。
 *
 * 使い方: `node fake-controller.ts <subcommand> [...flags]`（実 CLI と同じ引数の形）。
 * - DB ファイルが無ければ `{ "limit": 2, ... }` で作る（上限は DB ファイルの `limit` を書き換えて変える）。
 * - タスクの `objective` に `scenario=<名前>` を含めると、挙動を切り替える:
 *     needs-approval … plan が承認必須（dispatchable: false）
 *     hang-once      … 最初の `run` だけ、起動を記録してから応答せずに待つ（応答喪失・タイムアウトの再現）
 *     error-once     … 最初の `run` だけ、起動せず終了コード 1（基盤側エラーの再現）
 *     usage-error    … `run` が常に終了コード 2（使い方の誤り。やり直してはならない）
 *     leaky-stderr   … `run` が常に終了コード 1 で、標準エラーへ秘密値・絶対パスを出す（永続化に残らないことの検査用）
 *     exact-duplicate… 同じ冪等キーの再送を、同一要求として `duplicate` で返す
 *     cancelled-before-launch … 最初の `run` が起動前の確定拒否（`PRE_LAUNCH_REJECTED`）になる。`CANCELLED` の attempt が残り、スロットは解放される
 * 呼び出し回数は DB の `runCalls` / `reportCalls`（Run ID ごと）に記録する。
 */
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';

interface Attempt {
  attemptId: string;
  taskId: string;
  ordinal: number;
  /** 実サービスの attempt の状態語彙（大文字）。 */
  status: 'RUNNING' | 'SUCCEEDED' | 'FAILED' | 'CANCELLED';
}
interface FakeRun {
  runId: string;
  taskId: string;
  idempotencyKey: string;
  /** 起動時の要求指紋（Run ID・Task ID・計画 ID・パケットのハッシュ）。実サービスと同じく計画 ID を含む。 */
  fingerprint: string;
  attempt: Attempt;
  /** テストが 2 件目以降の attempt（再起動・フェイルオーバー）を作る用。`status` の `attempts` に追加で出る。 */
  extraAttempts?: Attempt[];
}
interface FakeDb {
  limit: number;
  /** 起動済み・未精算の Run ID（永続スロットを 1 つずつ保持）。 */
  held: string[];
  runs: Record<string, FakeRun>;
  /** `*-once` シナリオを 1 回消費した taskId。 */
  consumed: string[];
  /** Run ID ごとの `run` / `report` の呼び出し回数（テストの検査用）。 */
  runCalls?: Record<string, number>;
  reportCalls?: Record<string, number>;
}

function loadDb(path: string): FakeDb {
  if (!existsSync(path)) return { limit: 2, held: [], runs: {}, consumed: [], runCalls: {}, reportCalls: {} };
  const db = JSON.parse(readFileSync(path, 'utf8')) as FakeDb;
  return { ...db, runCalls: db.runCalls ?? {}, reportCalls: db.reportCalls ?? {} };
}
function bump(counter: Record<string, number> | undefined, key: string): void {
  if (counter !== undefined) counter[key] = (counter[key] ?? 0) + 1;
}
function saveDb(path: string, db: FakeDb): void {
  writeFileSync(path, JSON.stringify(db));
}

function flagValue(argv: readonly string[], flag: string): string | null {
  const i = argv.indexOf(flag);
  return i >= 0 && i + 1 < argv.length ? (argv[i + 1] as string) : null;
}
function readJson(path: string): Record<string, unknown> {
  return JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
}
function out(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}
function scenarioOf(objective: unknown): string {
  const m = typeof objective === 'string' ? /scenario=([a-z-]+)/.exec(objective) : null;
  return m?.[1] ?? 'ok';
}

const argv = process.argv.slice(2);
const command = argv[0];
const dbPath = flagValue(argv, '--db');

async function main(): Promise<number> {
  if (command === 'task' && argv[1] === 'show') {
    const file = argv[2] as string;
    let task: Record<string, unknown>;
    try {
      task = readJson(file);
    } catch (error) {
      // 実 CLI は固定文言だが、ここでは「例外本文（パス・内容を含む）が標準エラーに出る」最悪の場合を再現する
      process.stderr.write(`fake-controller: ${String(error)}\n`);
      return 1;
    }
    const taskId = `task-${randomBytes(4).toString('hex')}`;
    out({
      plan: { analysis: { taskId, objective: task.objective }, environment: { isGitRepo: false }, refreshQuota: true },
      packet: { taskId, objective: task.objective },
      idempotencyKey: `${taskId}-${randomBytes(4).toString('hex')}`,
    });
    return 0;
  }
  if (dbPath === null) {
    process.stderr.write('fake-controller: --db is required\n');
    return 2;
  }
  const db = loadDb(dbPath);
  try {
    if (command === 'plan') {
      const input = readJson(flagValue(argv, '--input') as string);
      const analysis = input.analysis as Record<string, unknown>;
      const approval = scenarioOf(analysis.objective) === 'needs-approval';
      // 実サービス: dry-run の応答は常に dispatchable: false（selected でも）
      out({ status: 'planned', launches: 0, result: { ok: true, dryRun: true, outcome: approval ? 'needs-approval' : 'selected', dispatchable: false, planId: `plan-${randomBytes(3).toString('hex')}`, launches: 0 } });
      return 0;
    }
    if (command === 'run') {
      const input = readJson(flagValue(argv, '--input') as string);
      const plan = input.plan as Record<string, unknown>;
      const analysis = plan.analysis as Record<string, unknown>;
      const runId = String(plan.runId);
      const taskId = String(analysis.taskId);
      const key = String(input.idempotencyKey);
      const scenario = scenarioOf(analysis.objective);
      bump(db.runCalls, runId);
      // 実サービスと同じく、`run` のたびに計画 ID を採番し直す（要求指紋に含まれる）
      const planId = `plan-${randomBytes(3).toString('hex')}`;
      const planResult = { ok: true, outcome: 'selected', dispatchable: true, planId, runId, taskId };
      const fingerprint = createHash('sha256').update(JSON.stringify([runId, taskId, scenario === 'exact-duplicate' ? '' : planId, input.packet])).digest('hex').slice(0, 32);
      if (scenario === 'usage-error') {
        saveDb(dbPath, db);
        process.stderr.write('fake-controller: usage error\n');
        return 2;
      }
      if (scenario === 'leaky-stderr') {
        saveDb(dbPath, db);
        process.stderr.write(`fake-controller: failed password=hunter2 token "sk-abc" Authorization: Bearer abc.def at ${dbPath}\n`);
        return 1;
      }
      const existing = db.runs[runId];
      if (existing !== undefined && existing.idempotencyKey === key) {
        saveDb(dbPath, db);
        if (existing.fingerprint !== fingerprint) {
          out({ status: 'rejected', plan: planResult, dispatch: { ok: false, launched: false, reason: 'IDEMPOTENCY_KEY_CONFLICT', existingRunId: existing.runId, existingTaskId: existing.taskId }, enforcementNotice: 'fake' });
          return 3;
        }
        // 同一要求の再送: 新しく起動せず、重複として返す（launched: false）
        out({ status: 'rejected', plan: planResult, dispatch: { ok: true, launched: false, duplicate: true, reason: 'IDEMPOTENCY_KEY_EXISTS', attempt: existing.attempt }, enforcementNotice: 'fake' });
        return 3;
      }
      if (scenario === 'error-once' && !db.consumed.includes(taskId)) {
        db.consumed.push(taskId);
        saveDb(dbPath, db);
        process.stderr.write('fake-controller: simulated runtime error\n');
        return 1;
      }
      if (scenario === 'cancelled-before-launch') {
        // 実サービスの起動前確定拒否: 意図は CANCELLED、attempt は CANCELLED のまま残り、予約とスロットは解放される（外部プロセスは起動していない）
        const cancelled: Attempt = { attemptId: `attempt-${randomBytes(3).toString('hex')}`, taskId, ordinal: 1, status: 'CANCELLED' };
        db.runs[runId] = { runId, taskId, idempotencyKey: key, fingerprint, attempt: cancelled };
        saveDb(dbPath, db);
        out({ status: 'rejected', plan: planResult, dispatch: { ok: false, launched: false, reason: 'PRE_LAUNCH_REJECTED', attempt: cancelled }, enforcementNotice: 'fake' });
        return 3;
      }
      if (db.held.length >= db.limit) {
        saveDb(dbPath, db);
        out({ status: 'rejected', plan: planResult, dispatch: { ok: false, launched: false, reason: 'CLAIM_REJECTED', reasons: ['concurrency-exhausted'] }, enforcementNotice: 'fake' });
        return 3;
      }
      const attempt: Attempt = { attemptId: `attempt-${randomBytes(3).toString('hex')}`, taskId, ordinal: 1, status: 'RUNNING' };
      db.held.push(runId);
      db.runs[runId] = { runId, taskId, idempotencyKey: key, fingerprint, attempt };
      if (scenario === 'hang-once' && !db.consumed.includes(taskId)) {
        db.consumed.push(taskId);
        saveDb(dbPath, db);
        // 起動は記録済みだが応答しない（呼び出し側のタイムアウトで kill される）
        await new Promise((resolve) => setTimeout(resolve, 600_000));
        return 0;
      }
      saveDb(dbPath, db);
      out({ status: 'launched', plan: planResult, dispatch: { ok: true, launched: true, attempt }, enforcementNotice: 'fake' });
      return 0;
    }
    if (command === 'status') {
      const runId = flagValue(argv, '--run') as string;
      const run = db.runs[runId];
      if (run === undefined) {
        out({ status: 'not-found', reason: 'RUN_NOT_FOUND', result: { ok: false, reason: 'RUN_NOT_FOUND' } });
        return 3;
      }
      const attempts = [run.attempt, ...(run.extraAttempts ?? [])];
      const running = run.attempt.status === 'RUNNING';
      const intentStatus = (a: Attempt): string => (a.status === 'RUNNING' ? 'DISPATCHED' : a.status === 'CANCELLED' ? 'CANCELLED' : a.status === 'SUCCEEDED' ? 'RECONCILED_COMPLETED' : 'RECONCILED_FAILED');
      const dispatchIntents = attempts.map((a) => ({ intentId: `intent-${a.attemptId}`, runId, taskId: a.taskId, attemptId: a.attemptId, status: intentStatus(a) }));
      out({
        status: 'found',
        run: { runId, status: running ? 'RUNNING' : 'DONE', replanCount: 0 },
        halted: false,
        tasks: [{ taskId: run.taskId, status: running ? 'RUNNING' : run.attempt.status === 'CANCELLED' ? 'CANCELLED' : 'SUCCEEDED' }],
        attempts,
        unresolvedIntents: dispatchIntents.filter((i) => i.status === 'DISPATCHED').map((i) => ({ taskId: i.taskId, attemptId: i.attemptId, status: i.status })),
        awaitingVerification: [],
        result: { ok: true, dispatchIntents, activeSlots: db.held.includes(runId) ? [{ slotId: `slot-${runId}`, taskId: run.taskId, status: 'held' }] : [] },
      });
      return 0;
    }
    if (command === 'report') {
      const input = readJson(flagValue(argv, '--input') as string);
      bump(db.reportCalls, String(input.runId));
      const run = db.runs[String(input.runId)];
      if (run === undefined || run.attempt.attemptId !== input.attemptId) {
        saveDb(dbPath, db);
        out({ status: 'rejected', result: { ok: false, reason: 'ATTEMPT_NOT_FOUND' } });
        return 3;
      }
      if (input.externalTerminationConfirmed !== true) {
        saveDb(dbPath, db);
        out({ status: 'not-finalized', awaitingVerification: null, result: { ok: true, finalized: false } });
        return 3;
      }
      const evidence = input.evidence as { checks?: Array<{ result: string }> } | undefined;
      if (input.outcome === 'completed' && !(evidence?.checks !== undefined && evidence.checks.length > 0 && evidence.checks.every((c) => c.result === 'pass'))) {
        saveDb(dbPath, db);
        out({ status: 'not-finalized', awaitingVerification: [{ taskId: run.taskId, attemptId: run.attempt.attemptId }], result: { ok: true, finalized: false, awaitingVerification: true } });
        return 3;
      }
      run.attempt.status = input.outcome === 'completed' ? 'SUCCEEDED' : input.outcome === 'failed' ? 'FAILED' : 'CANCELLED';
      db.held = db.held.filter((id) => id !== run.runId);
      saveDb(dbPath, db);
      out({ status: 'finalized', awaitingVerification: [], result: { ok: true, finalized: true } });
      return 0;
    }
    process.stderr.write('fake-controller: unknown command\n');
    return 2;
  } catch {
    process.stderr.write('fake-controller: internal error\n');
    return 1;
  }
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  () => {
    process.exitCode = 1;
  },
);
