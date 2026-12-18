/**
 * AO-011: Workflows アダプターのテスト・E2E 用の「偽の Controller CLI」。
 *
 * 実 Controller（`src/cli/index.ts`）の `--json` 出力の形（キー名・終了コード）だけを再現する決定的な代替で、
 * 実 LLM・T3 スレッド・プロバイダーを一切使わない。永続スロットの保持・解放（`run` で確保、`report` が `finalized` で精算）と、
 * 冪等キーによる起動の重複排除を、`--db` で渡すファイル（JSON）に持つ。これは Workflows アダプターが
 * 「呼び出しをまたいでスロットが保持される Controller」と正しく連携することを確かめるためのもので、実 Controller の
 * スロット実装そのものの検証は tests/integration/（reservation・cli-report-status）が担う。
 *
 * 使い方: `node fake-controller.ts <subcommand> [...flags]`（実 CLI と同じ引数の形）。
 * - DB ファイルが無ければ `{ "limit": 2, ... }` で作る（上限は DB ファイルの `limit` を書き換えて変える）。
 * - タスクの `objective` に `scenario=<名前>` を含めると、挙動を切り替える:
 *     needs-approval … plan が承認必須（dispatchable: false）
 *     hang-once      … 最初の `run` だけ、起動を記録してから応答せずに待つ（応答喪失・タイムアウトの再現）
 *     error-once     … 最初の `run` だけ、起動せず終了コード 1（基盤側エラーの再現）
 */
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';

interface Attempt {
  attemptId: string;
  taskId: string;
  ordinal: number;
  status: 'running' | 'succeeded' | 'failed' | 'cancelled';
}
interface FakeRun {
  runId: string;
  taskId: string;
  idempotencyKey: string;
  attempt: Attempt;
}
interface FakeDb {
  limit: number;
  /** 起動済み・未精算の Run ID（永続スロットを 1 つずつ保持）。 */
  held: string[];
  runs: Record<string, FakeRun>;
  /** `*-once` シナリオを 1 回消費した taskId。 */
  consumed: string[];
}

function loadDb(path: string): FakeDb {
  if (!existsSync(path)) return { limit: 2, held: [], runs: {}, consumed: [] };
  return JSON.parse(readFileSync(path, 'utf8')) as FakeDb;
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
    const task = readJson(file);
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
      out({ status: 'planned', launches: 0, result: { ok: true, outcome: approval ? 'needs-approval' : 'selected', dispatchable: !approval, planId: 'plan-fake' } });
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
      const planResult = { ok: true, outcome: 'selected', dispatchable: true, planId: 'plan-fake', runId, taskId };
      const existing = db.runs[runId];
      if (existing !== undefined && existing.idempotencyKey === key) {
        // 冪等: 同じ冪等キーでの再実行は、新しく起動せず既存の起動結果を返す
        out({ status: 'launched', plan: planResult, dispatch: { ok: true, launched: true, attempt: existing.attempt }, enforcementNotice: 'fake' });
        return 0;
      }
      if (scenario === 'error-once' && !db.consumed.includes(taskId)) {
        db.consumed.push(taskId);
        saveDb(dbPath, db);
        process.stderr.write('fake-controller: simulated runtime error\n');
        return 1;
      }
      if (db.held.length >= db.limit) {
        saveDb(dbPath, db);
        out({ status: 'rejected', plan: planResult, dispatch: { ok: false, launched: false, reason: 'concurrency-exhausted' }, enforcementNotice: 'fake' });
        return 3;
      }
      const attempt: Attempt = { attemptId: `attempt-${randomBytes(3).toString('hex')}`, taskId, ordinal: 1, status: 'running' };
      db.held.push(runId);
      db.runs[runId] = { runId, taskId, idempotencyKey: key, attempt };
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
        out({ status: 'not-found', reason: 'RUN_NOT_FOUND' });
        return 3;
      }
      out({
        status: 'found',
        run: { runId, status: run.attempt.status === 'running' ? 'RUNNING' : 'DONE', replanCount: 0 },
        halted: false,
        tasks: [{ taskId: run.taskId, status: run.attempt.status === 'running' ? 'RUNNING' : 'SUCCEEDED' }],
        attempts: [run.attempt],
        unresolvedIntents: [],
        awaitingVerification: [],
      });
      return 0;
    }
    if (command === 'report') {
      const input = readJson(flagValue(argv, '--input') as string);
      const run = db.runs[String(input.runId)];
      if (run === undefined || run.attempt.attemptId !== input.attemptId) {
        out({ status: 'rejected', result: { ok: false, reason: 'ATTEMPT_NOT_FOUND' } });
        return 3;
      }
      if (input.externalTerminationConfirmed !== true) {
        out({ status: 'not-finalized', awaitingVerification: null, result: { ok: true, finalized: false } });
        return 3;
      }
      const evidence = input.evidence as { checks?: Array<{ result: string }> } | undefined;
      if (input.outcome === 'completed' && !(evidence?.checks !== undefined && evidence.checks.length > 0 && evidence.checks.every((c) => c.result === 'pass'))) {
        out({ status: 'not-finalized', awaitingVerification: [{ taskId: run.taskId, attemptId: run.attempt.attemptId }], result: { ok: true, finalized: false, awaitingVerification: true } });
        return 3;
      }
      run.attempt.status = input.outcome === 'completed' ? 'succeeded' : input.outcome === 'failed' ? 'failed' : 'cancelled';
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
