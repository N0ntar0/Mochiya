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
const db = (env: Env): { limit: number; held: string[]; runs: Record<string, { attempt: { attemptId: string; status: string } }> } => JSON.parse(readFileSync(env.dbPath, 'utf8'));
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
