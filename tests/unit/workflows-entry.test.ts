/**
 * AO-011 単体テスト: `workflows/mochiya-dispatch.ts`（Workflow 本体）を、偽の T3 ランタイムと偽の Controller CLI で動かす。
 *
 * - 本体は実際に import する（erasable TypeScript として読めること・T3 グローバル以外に依存しないこと・I/O がすべて step 内にあること）。
 * - Controller は `scripts/lib/fake-controller.ts`（実 CLI の `--json` 形式と終了コードだけを再現する決定的な代替）を実プロセスとして呼ぶ。
 *   永続スロットは DB ファイルに残り、Workflow の run が終わっても解放されない（Phase 0 MED-1 の是正）ことを確認する。
 * - 実 T3 サーバー・実 LLM・実プロバイダーは使わない。
 *
 * 実行: node --test tests/unit/workflows-entry.test.ts
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { deriveControllerRunId } from '../../workflows/lib/dispatch.ts';
import { FakeT3 } from '../helpers/fake-t3-runtime.ts';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const fakeController = join(repoRoot, 'scripts', 'lib', 'fake-controller.ts');
const tempRoot = mkdtempSync(join(tmpdir(), 'mochiya ao011 entry '));
after(() => rmSync(tempRoot, { recursive: true, force: true }));

const t3 = new FakeT3();
before(async () => {
  t3.install();
  await import(pathToFileURL(join(repoRoot, 'workflows', 'mochiya-dispatch.ts')).href);
});

interface Env {
  dir: string;
  dbPath: string;
  taskFile: (name: string, objective: string) => string;
}
let seq = 0;
/** 1 テスト 1 環境: 専用の DB・作業ディレクトリ・store 設定。`limit` は偽 Controller の永続スロット上限。 */
function newEnv(options: { limit?: number; stepTimeoutMs?: number; config?: Record<string, unknown> | null } = {}): Env {
  seq += 1;
  const dir = join(tempRoot, `env ${seq}`);
  mkdirSync(dir, { recursive: true });
  const dbPath = join(dir, 'controller-db.json');
  writeFileSync(dbPath, JSON.stringify({ limit: options.limit ?? 2, held: [], runs: {}, consumed: [] }));
  t3.storeData.clear();
  if (options.config !== null) {
    t3.storeData.set('mochiya/config', { nodePath: process.execPath, cliPath: fakeController, workDir: join(dir, 'work'), dbPath, stepTimeoutMs: options.stepTimeoutMs ?? 30_000, ...options.config });
  }
  return {
    dir,
    dbPath,
    taskFile: (name, objective) => {
      const file = join(dir, `${name}.json`);
      writeFileSync(file, JSON.stringify({ objective }));
      return file;
    },
  };
}
interface FakeAttempt {
  attemptId: string;
  taskId: string;
  ordinal: number;
  status: string;
}
interface FakeDbShape {
  limit: number;
  held: string[];
  runs: Record<string, { attempt: FakeAttempt; extraAttempts?: FakeAttempt[] }>;
  runCalls?: Record<string, number>;
  reportCalls?: Record<string, number>;
}
const db = (env: Env): FakeDbShape => JSON.parse(readFileSync(env.dbPath, 'utf8'));
const writeDb = (env: Env, value: FakeDbShape): void => writeFileSync(env.dbPath, JSON.stringify(value));
const lease = (id: string, i: number): { state: string; endedWith: string | null; attemptId: string | null } => t3.storeData.get(`mochiya/leases/${id}/${i}`) as never;
const payload = (taskFiles: string[], evidenceFiles: string[] = []) => ({ taskFiles, evidenceFiles });
let runSeq = 0;
const runId = (): string => `wf-run-${(runSeq += 1)}`;

function evidenceFile(env: Env): string {
  const file = join(env.dir, 'evidence.json');
  writeFileSync(file, JSON.stringify({ checks: [{ name: 'unit', result: 'pass' }], reviewed: true }));
  return file;
}

describe('AO-011 Workflow 本体（偽 T3 + 偽 Controller）', () => {
  it('正常系: plan → 承認 → 起動 → 完了報告 → 精算。lease は settled、スロットは解放され、I/O は step 内だけ', async () => {
    const env = newEnv();
    const id = runId();
    const result = await t3.run('mochiya-dispatch', payload([env.taskFile('a', 'do a')], [evidenceFile(env)]), { id, answers: { 'approve-dispatch': 'approve', 'confirm-0': 'completed' } });
    assert.equal(result.error, null);
    assert.equal(result.outcome, 'completed');
    assert.deepEqual(result.value, { tasks: [{ index: 0, dispatch: 'launched', completion: 'settled' }] });
    assert.equal(lease(id, 0).state, 'settled');
    assert.deepEqual(db(env).held, []);
    assert.ok(t3.stepsRun.length > 0);
  });

  it('入力検査: タスク数の範囲外・安全でないファイル名は何も呼ばずに停止する', async () => {
    const env = newEnv();
    const files = [1, 2, 3, 4].map((n) => env.taskFile(`t${n}`, 'x'));
    assert.equal((await t3.run('mochiya-dispatch', payload(files), { id: runId() })).reason, 'task-count-out-of-range');
    assert.equal((await t3.run('mochiya-dispatch', payload([]), { id: runId() })).reason, 'task-count-out-of-range');
    assert.equal((await t3.run('mochiya-dispatch', payload(['--db']), { id: runId() })).reason, 'unsafe-task-file');
    assert.equal((await t3.run('mochiya-dispatch', payload([files[0] as string], ['a', 'b']), { id: runId() })).reason, 'invalid-evidence-files');
    assert.deepEqual(db(env).held, []);
  });

  it('設定が無い・不正なときは Controller を呼ばずに停止する（環境変数にフォールバックしない）', async () => {
    const missing = newEnv({ config: null });
    const stepsBefore = t3.stepsRun.length;
    const r1 = await t3.run('mochiya-dispatch', payload([missing.taskFile('a', 'x')]), { id: runId() });
    assert.equal(r1.reason, 'config: config-missing');
    const invalid = newEnv({ config: { nodePath: 'node' } });
    const r2 = await t3.run('mochiya-dispatch', payload([invalid.taskFile('a', 'x')]), { id: runId() });
    assert.equal(r2.reason, 'config: config-invalid');
    assert.deepEqual(t3.stepsRun.slice(stepsBefore), ['config', 'config'], '設定の step 以外は何も実行しない');
    assert.deepEqual(db(invalid).held, []);
  });

  it('承認が拒否・期限切れなら何も起動しない', async () => {
    for (const answer of ['reject', null]) {
      const env = newEnv();
      const id = runId();
      const r = await t3.run('mochiya-dispatch', payload([env.taskFile('a', 'x')]), { id, answers: { 'approve-dispatch': answer } });
      assert.equal(r.reason, 'not approved');
      assert.deepEqual(db(env).held, []);
      assert.equal(lease(id, 0), undefined);
    }
  });

  it('Controller 側で承認必須の計画は、T3 の承認を待たずに停止する（CLI から回答できないため起動しない）', async () => {
    const env = newEnv();
    const askedBefore = t3.asked.length;
    const r = await t3.run('mochiya-dispatch', payload([env.taskFile('a', 'scenario=needs-approval x')]), { id: runId(), answers: { 'approve-dispatch': 'approve' } });
    assert.equal(r.reason, 'plan-0: needs-approval');
    assert.deepEqual(t3.asked.slice(askedBefore), []);
    assert.deepEqual(db(env).held, []);
  });

  it('永続スロット: run が終わってもスロットは解放されず、次の run は Controller に拒否される（入口の within だけでは数えない）', async () => {
    const env = newEnv({ limit: 2 });
    const files = [1, 2, 3].map((n) => env.taskFile(`t${n}`, `task ${n}`));
    const first = runId();
    // 3 件投入。上限 2 なので 3 件目は Controller が concurrency-exhausted で拒否する。2 件は完了報告を保留（keep-holding）。
    const r = await t3.run('mochiya-dispatch', payload(files), {
      id: first,
      answers: { 'approve-dispatch': 'approve', 'confirm-0': 'keep-holding', 'confirm-1': 'keep-holding' },
    });
    assert.equal(r.outcome, 'completed');
    assert.deepEqual(r.value, {
      tasks: [
        { index: 0, dispatch: 'launched', completion: 'slot-held' },
        { index: 1, dispatch: 'launched', completion: 'slot-held' },
        { index: 2, dispatch: 'rejected', completion: 'not-launched' },
      ],
    });
    assert.equal(db(env).held.length, 2, 'Workflow が終わっても Controller のスロットは保持されたまま');
    // onEnd は精算されていない lease を orphaned として残す（運用者が mochiya report で精算できる）
    assert.deepEqual([lease(first, 0).state, lease(first, 0).endedWith], ['orphaned', 'completed']);
    assert.equal(lease(first, 2), undefined, '起動できなかったタスクの lease は作らない');
    // 別の run は、上限に達しているので 1 件も起動できない
    const second = await t3.run('mochiya-dispatch', payload([env.taskFile('t4', 'task 4')]), { id: runId(), answers: { 'approve-dispatch': 'approve' } });
    assert.equal(second.reason, 'nothing-launched: concurrency-exhausted');
    assert.equal(db(env).held.length, 2);
    // 入口の within は上限（既定 2）を超えず、Controller の状態を変える呼び出しはロックで 1 件ずつ
    assert.ok((t3.pools.get('mochiya-dispatch')?.maxActive ?? 0) <= 2);
    assert.equal(t3.pools.get('mochiya-controller-lock')?.maxActive, 1);
    assert.ok((t3.pools.get('mochiya-controller-lock')?.acquired ?? 0) > 0);
  });

  it('キャンセル: 完了待ちの途中でキャンセルされても lease は orphaned として残り、スロットは保持される', async () => {
    const env = newEnv();
    const id = runId();
    const r = await t3.run('mochiya-dispatch', payload([env.taskFile('a', 'x')]), { id, answers: { 'approve-dispatch': 'approve', 'confirm-0': 'CANCEL' } });
    assert.equal(r.outcome, 'cancelled');
    assert.deepEqual([lease(id, 0).state, lease(id, 0).endedWith], ['orphaned', 'cancelled']);
    assert.equal(db(env).held.length, 1);
  });

  it('完了報告: 証跡なしの completed は精算されず（検証待ち）、lease は held のまま。failed / cancelled は終了確認済みで精算される', async () => {
    const env = newEnv();
    const id = runId();
    const r = await t3.run('mochiya-dispatch', payload([env.taskFile('a', 'x')]), { id, answers: { 'approve-dispatch': 'approve', 'confirm-0': 'completed' } });
    assert.deepEqual(r.value, { tasks: [{ index: 0, dispatch: 'launched', completion: 'not-finalized' }] });
    assert.equal(db(env).held.length, 1);
    assert.equal(lease(id, 0).state, 'orphaned', 'run 終了時に held のままなら orphaned で残る');

    const env2 = newEnv();
    const id2 = runId();
    const r2 = await t3.run('mochiya-dispatch', payload([env2.taskFile('a', 'x')]), { id: id2, answers: { 'approve-dispatch': 'approve', 'confirm-0': 'failed' } });
    assert.deepEqual(r2.value, { tasks: [{ index: 0, dispatch: 'launched', completion: 'settled' }] });
    assert.deepEqual(db(env2).held, []);
    assert.equal(lease(id2, 0).state, 'settled');
  });

  it('リプレイ: 完了済みの step / ask は再実行されず、Controller の状態は変わらない（再起動復旧の模擬）', async () => {
    const env = newEnv();
    const id = runId();
    const answers = { 'approve-dispatch': 'approve', 'confirm-0': 'completed' };
    const first = await t3.run('mochiya-dispatch', payload([env.taskFile('a', 'x')], [evidenceFile(env)]), { id, answers });
    const before = readFileSync(env.dbPath, 'utf8');
    const stepsBefore = t3.stepsRun.length;
    const replay = await t3.run('mochiya-dispatch', payload([env.taskFile('a', 'x')], [evidenceFile(env)]), { id, answers, journal: first.journal });
    assert.deepEqual(replay.value, first.value);
    assert.equal(t3.stepsRun.length, stepsBefore, '履歴にある step は再実行しない');
    assert.equal(readFileSync(env.dbPath, 'utf8'), before);
  });

  it('ACP ファンアウト緩和: 応答喪失（タイムアウト）は kill され、同じ冪等キーの順次やり直しで二重起動せず lease が確定する', async () => {
    const env = newEnv({ stepTimeoutMs: 1500 });
    const id = runId();
    const r = await t3.run('mochiya-dispatch', payload([env.taskFile('a', 'scenario=hang-once x')]), { id, answers: { 'approve-dispatch': 'approve', 'confirm-0': 'keep-holding' } });
    assert.equal(r.error, null);
    assert.ok(t3.stepsRun.includes('dispatch-0'));
    assert.ok(t3.stepsRun.includes('dispatch-0-seq'), '基盤側の失敗だけを 1 件ずつ順次でやり直す');
    assert.equal(db(env).held.length, 1, '同じ冪等キーなので 2 回目は新規起動にならない');
    assert.equal(Object.keys(db(env).runs).length, 1);
    assert.deepEqual(r.value, { tasks: [{ index: 0, dispatch: 'launched', completion: 'slot-held' }] });
    assert.notEqual(lease(id, 0).attemptId, null);
    // R1-2: 実 Controller は run を呼び直すと IDEMPOTENCY_KEY_CONFLICT になる。やり直しは status で起動済みを突き合わせ、run を再送しない
    const controllerRunId = deriveControllerRunId(id, 0);
    assert.equal(db(env).runCalls?.[controllerRunId], 1, 'タイムアウトのあとのやり直しは run を呼ばず、status の attempt を起動済みとして使う');
    assert.equal(lease(id, 0).attemptId, db(env).runs[controllerRunId]?.attempt.attemptId, 'lease は Controller が実際に持つ attempt に束縛される');
  });

  it('R1-2: 同じ step の再実行（クラッシュ後の再開）でも、起動済みなら run を再送せず同じ attempt を使う（スロットを二重に取らない）', async () => {
    const env = newEnv();
    const id = runId();
    const first = await t3.run('mochiya-dispatch', payload([env.taskFile('a', 'x')]), { id, answers: { 'approve-dispatch': 'approve', 'confirm-0': 'keep-holding' } });
    assert.equal(first.error, null);
    const controllerRunId = deriveControllerRunId(id, 0);
    const attempt = db(env).runs[controllerRunId]?.attempt.attemptId;
    // dispatch-0 の記録だけ失われた状況（step は終わったが耐久ジャーナルに残らなかった）を、ジャーナルから消して再現する
    const journal = new Map(first.journal);
    journal.delete('dispatch-0');
    const replay = await t3.run('mochiya-dispatch', payload([env.taskFile('a', 'x')]), { id, answers: { 'approve-dispatch': 'approve', 'confirm-0': 'keep-holding' }, journal });
    assert.equal(replay.error, null);
    assert.equal(db(env).runCalls?.[controllerRunId], 1, 'run は 1 回だけ');
    assert.equal(db(env).held.length, 1);
    assert.equal(lease(id, 0).attemptId, attempt);
    assert.deepEqual(replay.value, { tasks: [{ index: 0, dispatch: 'launched', completion: 'slot-held' }] });
  });

  it('R1-7: 使い方の誤り（終了コード 2）はやり直さない。順次やり直しの step も走らない', async () => {
    const env = newEnv();
    const before = t3.stepsRun.length;
    const r = await t3.run('mochiya-dispatch', payload([env.taskFile('a', 'scenario=usage-error x')]), { id: runId(), answers: { 'approve-dispatch': 'approve' } });
    assert.equal(r.reason, 'nothing-launched: usage-error');
    assert.ok(!t3.stepsRun.slice(before).some((step) => step.endsWith('-seq')), 'やり直し step を実行しない');
    const calls = Object.values(db(env).runCalls ?? {});
    assert.deepEqual(calls, [1], 'run は 1 回だけ');
    assert.deepEqual(db(env).held, []);
  });

  it('R1-6: 運用者が終了を確認した attempt を ask の前に束縛し、確認後に新しい attempt が現れたら別の attempt を精算せず止める', async () => {
    const env = newEnv();
    const id = runId();
    const controllerRunId = deriveControllerRunId(id, 0);
    const bound: string[] = [];
    const r = await t3.run('mochiya-dispatch', payload([env.taskFile('a', 'x')]), {
      id,
      answers: {
        'approve-dispatch': 'approve',
        'confirm-0': () => {
          // ask の時点で束縛済みの attempt を記録し、運用者が答える間に別の attempt（再起動・フェイルオーバー）が現れた状況を作る
          bound.push(String(lease(id, 0).attemptId));
          const current = db(env);
          const run = current.runs[controllerRunId];
          if (run === undefined) throw new Error('run missing');
          run.extraAttempts = [{ attemptId: 'attempt-later', taskId: run.attempt.taskId, ordinal: 2, status: 'RUNNING' }];
          writeDb(env, current);
          return 'failed';
        },
      },
    });
    assert.equal(r.error, null);
    assert.deepEqual(bound, [db(env).runs[controllerRunId]?.attempt.attemptId], 'ask の前に attempt が lease に束縛されている');
    assert.deepEqual(r.value, { tasks: [{ index: 0, dispatch: 'launched', completion: 'attempt-changed' }] });
    assert.equal(db(env).reportCalls?.[controllerRunId] ?? 0, 0, '別の attempt を終了済みとして report しない');
    assert.equal(db(env).held.length, 1, 'スロットは保持されたまま');
    assert.equal(lease(id, 0).state, 'orphaned');
  });

  it('R2-3: ask の待ち中に store の lease が差し替えられたら、運用者に見せた (runId, taskId, attemptId) と食い違うので報告せず止まる（置換後の lease を検証して報告しない）', async () => {
    const variants: Array<[string, (stored: { controllerRunId: string; taskId: string; attemptId: string | null }, later: string) => Record<string, unknown>]> = [
      ['attemptId', (stored, later) => ({ ...stored, attemptId: later })],
      ['controllerRunId', (stored) => ({ ...stored, controllerRunId: 'mochiya-wf-run-other-0' })],
      ['taskId', (stored) => ({ ...stored, taskId: 'mochiya-wf-task-other-0' })],
    ];
    for (const [label, replace] of variants) {
      const env = newEnv();
      const id = runId();
      const controllerRunId = deriveControllerRunId(id, 0);
      const shownInAsk: unknown[] = [];
      const r = await t3.run('mochiya-dispatch', payload([env.taskFile('a', 'x')]), {
        id,
        answers: {
          'approve-dispatch': 'approve',
          'confirm-0': () => {
            const key = `mochiya/leases/${id}/0`;
            const stored = t3.storeData.get(key) as { controllerRunId: string; taskId: string; attemptId: string | null };
            // 運用者に見せた tuple（ask の data）を記録してから、lease を別の対象へ差し替える。差し替え後の対象は Controller 上では実在し最新（旧実装なら検証を通る）
            shownInAsk.push(t3.askData.get('confirm-0'));
            const current = db(env);
            const run = current.runs[controllerRunId];
            if (run === undefined) throw new Error('run missing');
            run.extraAttempts = [{ attemptId: 'attempt-later', taskId: run.attempt.taskId, ordinal: 2, status: 'RUNNING' }];
            writeDb(env, current);
            t3.storeData.set(key, replace(stored, 'attempt-later'));
            return 'failed';
          },
        },
      });
      assert.equal(r.error, null, label);
      assert.deepEqual(r.value, { tasks: [{ index: 0, dispatch: 'launched', completion: 'lease-changed' }] }, label);
      assert.equal(db(env).reportCalls?.[controllerRunId] ?? 0, 0, `${label}: 置換後の lease で report しない`);
      assert.equal(db(env).held.length, 1, `${label}: スロットは保持されたまま`);
      const shown = shownInAsk[0] as { controllerRunId: string; taskId: string; attemptId: string };
      assert.deepEqual(shown, { controllerRunId, taskId: db(env).runs[controllerRunId]?.attempt.taskId, attemptId: db(env).runs[controllerRunId]?.attempt.attemptId }, `${label}: 運用者に見せた組は元の対象`);
    }
  });

  it('R2-3: 運用者に見せる ask の data は、step で確定した不変の組（controllerRunId / taskId / attemptId）', async () => {
    const env = newEnv();
    const id = runId();
    const r = await t3.run('mochiya-dispatch', payload([env.taskFile('a', 'x')]), { id, answers: { 'approve-dispatch': 'approve', 'confirm-0': 'keep-holding' } });
    assert.equal(r.error, null);
    const controllerRunId = deriveControllerRunId(id, 0);
    assert.deepEqual(t3.askData.get('confirm-0'), { controllerRunId, taskId: db(env).runs[controllerRunId]?.attempt.taskId, attemptId: db(env).runs[controllerRunId]?.attempt.attemptId });
  });

  it('R2-1: 起動前の確定拒否（CANCELLED の attempt が残る）は launched ではなく停止し、step の再実行でも run を再送しない（スロットは解放済み）', async () => {
    const env = newEnv();
    const id = runId();
    const answers = { 'approve-dispatch': 'approve' };
    const first = await t3.run('mochiya-dispatch', payload([env.taskFile('a', 'scenario=cancelled-before-launch x')]), { id, answers });
    assert.equal(first.reason, 'nothing-launched: PRE_LAUNCH_REJECTED');
    const controllerRunId = deriveControllerRunId(id, 0);
    assert.equal(db(env).runs[controllerRunId]?.attempt.status, 'CANCELLED');
    assert.deepEqual(db(env).held, []);
    assert.equal(lease(id, 0), undefined, 'スロットを持たないので lease は作らない');
    // dispatch-0 の記録だけ失われた再実行: status に unique な CANCELLED の attempt が見える。旧実装はこれを起動済み（launched）と読んで ask へ進んだ
    const journal = new Map(first.journal);
    journal.delete('dispatch-0');
    t3.askData.delete('confirm-0');
    const replay = await t3.run('mochiya-dispatch', payload([env.taskFile('a', 'scenario=cancelled-before-launch x')]), { id, answers, journal });
    assert.equal(replay.reason, 'nothing-launched: attempt-cancelled');
    assert.equal(t3.askData.has('confirm-0'), false, '完了確認の ask へ進まない');
    assert.equal(db(env).runCalls?.[controllerRunId], 1, 'run は 1 回だけ（再起動しない）');
    assert.deepEqual(db(env).held, []);
    assert.equal(lease(id, 0), undefined);
  });

  /**
   * 起動（`dispatch-0`）のあと `resolve-0` の前に、子が終わって Controller 側でも状態が変わった状況を再現する（応答喪失・resume を模して `resolve-0` 以降の記録を消して再開する）。
   * 1 回目は `confirm-0` を keep-holding で終え、`onEnd` の orphaned を held に戻したうえで、DB を `mutate` し、`resolve-0` / `confirm-0` をジャーナルから消して再実行する。
   */
  async function resolveAfter(label: string, mutate: (db: FakeDbShape, controllerRunId: string) => void, confirm: string | null = 'completed') {
    const env = newEnv();
    const id = runId();
    const controllerRunId = deriveControllerRunId(id, 0);
    const answers = { 'approve-dispatch': 'approve', 'confirm-0': 'keep-holding' };
    const first = await t3.run('mochiya-dispatch', payload([env.taskFile('a', label)], [evidenceFile(env)]), { id, answers });
    assert.equal(first.error, null, label);
    const key = `mochiya/leases/${id}/0`;
    t3.storeData.set(key, { ...(t3.storeData.get(key) as object), state: 'held', endedWith: null });
    const current = db(env);
    mutate(current, controllerRunId);
    writeDb(env, current);
    const journal = new Map(first.journal);
    journal.delete('resolve-0');
    journal.delete('confirm-0');
    t3.askData.delete('confirm-0');
    const replay = await t3.run('mochiya-dispatch', payload([env.taskFile('a', label)], [evidenceFile(env)]), { id, answers: { ...answers, 'confirm-0': confirm }, journal });
    assert.equal(replay.error, null, label);
    return { env, id, controllerRunId, replay };
  }

  it('settle: resolve 時に attempt が終端でスロットも解放済みなら、report も終了確認も送らず lease を settled（slot-released）にする。run 終了時に orphaned へ戻らない', async () => {
    for (const status of ['SUCCEEDED', 'FAILED', 'CANCELLED'] as const) {
      const { env, id, controllerRunId, replay } = await resolveAfter(status, (current, runIdValue) => {
        const run = current.runs[runIdValue];
        if (run === undefined) throw new Error('run missing');
        run.attempt.status = status;
        current.held = current.held.filter((h) => h !== runIdValue);
      });
      assert.deepEqual(replay.value, { tasks: [{ index: 0, dispatch: 'launched', completion: 'slot-released' }] }, status);
      assert.deepEqual([lease(id, 0).state, lease(id, 0).endedWith], ['settled', 'slot-released'], status);
      assert.equal(lease(id, 0).attemptId, db(env).runs[controllerRunId]?.attempt.attemptId, status);
      assert.equal(db(env).reportCalls?.[controllerRunId] ?? 0, 0, `${status}: report を送らない（終了確認を送らない）`);
      assert.equal(t3.askData.has('confirm-0'), false, `${status}: 完了確認の ask へ進まない`);
      assert.deepEqual(db(env).held, [], status);
    }
  });

  it('settle（独立レビュー R1-3）: settled にした後 step の完了記録前に中断して再実行しても、同じ slot-released を返す', async () => {
    const { env, id, replay } = await resolveAfter('interrupted', (current, runIdValue) => {
      const run = current.runs[runIdValue];
      if (run === undefined) throw new Error('run missing');
      run.attempt.status = 'SUCCEEDED';
      current.held = current.held.filter((h) => h !== runIdValue);
    });
    assert.equal(lease(id, 0).state, 'settled');
    const journal = new Map(replay.journal);
    journal.delete('resolve-0');
    const again = await t3.run('mochiya-dispatch', payload([env.taskFile('a', 'interrupted')], [evidenceFile(env)]), { id, answers: { 'approve-dispatch': 'approve', 'confirm-0': 'completed' }, journal });
    assert.equal(again.error, null);
    assert.deepEqual(again.value, { tasks: [{ index: 0, dispatch: 'launched', completion: 'slot-released' }] });
    assert.deepEqual([lease(id, 0).state, lease(id, 0).endedWith], ['settled', 'slot-released']);
  });

  it('settle: attempt が終端でもスロットが残っている（activeSlots に載っている）なら settled にせず held のまま（run 終了時に orphaned）。report も送らない', async () => {
    const { env, id, controllerRunId, replay } = await resolveAfter('slot-held', (current, runIdValue) => {
      const run = current.runs[runIdValue];
      if (run === undefined) throw new Error('run missing');
      run.attempt.status = 'FAILED';
      // held は残したまま（Controller はスロットを保持している）
    });
    assert.deepEqual(replay.value, { tasks: [{ index: 0, dispatch: 'launched', completion: 'attempt-terminal' }] });
    assert.deepEqual([lease(id, 0).state, lease(id, 0).endedWith], ['orphaned', 'completed']);
    assert.equal(db(env).reportCalls?.[controllerRunId] ?? 0, 0);
    assert.equal(db(env).held.length, 1);
  });

  it('settle: 終端でない・特定できない attempt（RUNNING のまま・複数）は、スロットが無くても settled にしない（held のまま）', async () => {
    // 解放済みに見えても、attempt が RUNNING のままなら束縛して確認へ進む（ここでは keep-holding なので lease は orphaned で残る）
    const running = await resolveAfter('running', (current) => {
      current.held = [];
    }, 'keep-holding');
    assert.deepEqual(running.replay.value, { tasks: [{ index: 0, dispatch: 'launched', completion: 'slot-held' }] });
    assert.equal(lease(running.id, 0).state, 'orphaned');
    // 終端の attempt が複数ある（どれが対象か決められない）
    const ambiguous = await resolveAfter('ambiguous', (current, runIdValue) => {
      const run = current.runs[runIdValue];
      if (run === undefined) throw new Error('run missing');
      run.attempt.status = 'SUCCEEDED';
      run.extraAttempts = [{ attemptId: 'attempt-later', taskId: run.attempt.taskId, ordinal: 2, status: 'FAILED' }];
      current.held = [];
    });
    assert.deepEqual(ambiguous.replay.value, { tasks: [{ index: 0, dispatch: 'launched', completion: 'attempt-ambiguous' }] });
    assert.equal(lease(ambiguous.id, 0).state, 'orphaned');
    assert.equal(db(ambiguous.env).reportCalls?.[ambiguous.controllerRunId] ?? 0, 0);
  });

  it('R1-5: 耐久ジャーナル・store・停止理由に、目的文の秘密値・標準エラーの秘密値・絶対パスを残さない', async () => {
    const SECRETS = ['hunter2', 'sk-abc', 'Bearer abc.def', 'sk-live-TOPSECRET', 'objective-password'];
    const leakyObjective = 'objective-password=hunter2 key sk-live-TOPSECRET "quoted-secret"';
    /** `config` step の結果は、運用者が store に置いた設定（Controller の場所）そのもの。ここで検査するのは、それ以外の step が残す値。 */
    const journalText = (journal: Map<string, string>): string => [...journal.entries()].filter(([name]) => name !== 'config').map(([, value]) => value).join('\n');
    const notLeaked = (label: string, text: string, env: Env): void => {
      for (const secret of [...SECRETS, 'quoted-secret', env.dir]) assert.ok(!text.includes(secret), `${label} に ${secret} が残っている`);
    };

    // (a) 正常系: 目的文・パケットは step の結果にもジャーナルにも入らない（task show で呼び直す）
    const ok = newEnv();
    const okId = runId();
    const done = await t3.run('mochiya-dispatch', payload([ok.taskFile('a', leakyObjective)]), { id: okId, answers: { 'approve-dispatch': 'approve', 'confirm-0': 'keep-holding' } });
    assert.equal(done.error, null);
    notLeaked('journal', journalText(done.journal), ok);
    notLeaked('store(lease)', JSON.stringify([...t3.storeData.entries()].filter(([key]) => key.startsWith('mochiya/leases/'))), ok);
    assert.ok(t3.stepsRun.includes('prepare-0') && done.journal.get('prepare-0') !== undefined);

    // (b) Controller の標準エラー（秘密値・絶対パス入り）: 固定コードだけ
    const leaky = newEnv();
    const leakyRun = await t3.run('mochiya-dispatch', payload([leaky.taskFile('a', `scenario=leaky-stderr ${leakyObjective}`)]), { id: runId(), answers: { 'approve-dispatch': 'approve' } });
    assert.equal(leakyRun.outcome, 'stopped');
    notLeaked('journal(leaky stderr)', journalText(leakyRun.journal), leaky);
    notLeaked('stop reason', String(leakyRun.reason), leaky);

    // (c) task show が失敗（読めないタスクファイル。例外本文にパス・内容が入る）: 固定コードだけ
    const broken = newEnv();
    const file = join(broken.dir, 'broken.json');
    writeFileSync(file, `{ not json ${leakyObjective}`);
    const brokenRun = await t3.run('mochiya-dispatch', payload([file]), { id: runId() });
    assert.equal(brokenRun.reason, 'prepare-0: task-show:error');
    notLeaked('journal(task show failure)', journalText(brokenRun.journal) + String(brokenRun.reason), broken);

    // (d) ファイル I/O の失敗（作業ディレクトリが通常ファイル）: 例外本文（パスを含む）ではなく errno コードだけで step が失敗する
    const fsEnv = newEnv();
    writeFileSync(join(fsEnv.dir, 'work'), 'a file, not a directory');
    const fsRun = await t3.run('mochiya-dispatch', payload([fsEnv.taskFile('a', 'x')]), { id: runId() });
    assert.equal(fsRun.outcome, 'paused');
    assert.match(String(fsRun.error), /^step-failed:E[A-Z]+$/, String(fsRun.error));
    notLeaked('error message', String(fsRun.error) + journalText(fsRun.journal), fsEnv);
  });

  it('R1-5: 承認後にタスクファイルが書き換えられていたら、起動せず task-changed で止まる（承認した内容だけを起動する）', async () => {
    const env = newEnv();
    const file = env.taskFile('a', 'original objective');
    const id = runId();
    const r = await t3.run('mochiya-dispatch', payload([file]), {
      id,
      answers: {
        'approve-dispatch': () => {
          writeFileSync(file, JSON.stringify({ objective: 'changed after approval' }));
          return 'approve';
        },
      },
    });
    assert.equal(r.reason, 'nothing-launched: task-changed');
    assert.deepEqual(db(env).held, []);
    assert.equal(Object.keys(db(env).runCalls ?? {}).length, 0, 'run を呼ばない');
  });

  it('基盤側エラー（exit 1）は 1 回だけ順次でやり直す。Controller の拒否（スロット不足）はやり直さない', async () => {
    const env = newEnv();
    const r = await t3.run('mochiya-dispatch', payload([env.taskFile('a', 'scenario=error-once x')]), { id: runId(), answers: { 'approve-dispatch': 'approve', 'confirm-0': 'keep-holding' } });
    assert.ok(t3.stepsRun.includes('dispatch-0-seq'));
    assert.deepEqual(r.value, { tasks: [{ index: 0, dispatch: 'launched', completion: 'slot-held' }] });

    const full = newEnv({ limit: 0 });
    const before = t3.stepsRun.length;
    const rejected = await t3.run('mochiya-dispatch', payload([full.taskFile('a', 'x')]), { id: runId(), answers: { 'approve-dispatch': 'approve' } });
    assert.equal(rejected.reason, 'nothing-launched: concurrency-exhausted');
    assert.ok(!t3.stepsRun.slice(before).some((s) => s.endsWith('-seq')));
  });

  it('複数タスク: 各タスクの step 名が一意（偽ランタイムが重複を例外にする）で、2 件とも起動できる', async () => {
    const env = newEnv();
    const files = [env.taskFile('a', 'x'), env.taskFile('b', 'y')];
    const r = await t3.run('mochiya-dispatch', payload(files), { id: runId(), answers: { 'approve-dispatch': 'approve', 'confirm-0': 'keep-holding', 'confirm-1': 'keep-holding' } });
    assert.equal(r.error, null);
    assert.equal(db(env).held.length, 2);
  });
});
