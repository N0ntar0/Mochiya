/**
 * Mochiya T3 Workflows アダプター（AO-011、任意機能）。
 *
 * 役割: タスクファイルごとに Mochiya Controller CLI（plan → 承認 → run → 完了報告 → report）を `step` から呼ぶ薄い耐久ラッパー。
 * 判断・使用量予約・永続スロット・状態機械は Controller（src/core）が持つ。この Workflow は T3 の耐久実行・人間承認・再起動復旧だけを担当し、
 * src/core は Workflows API を一切知らない（tests/unit/workflows-adapter.test.ts が import 方向を検査する）。
 *
 * T3 Workflows の制約（docs/research/workflows.md）:
 * - `T3` / `Effect` / `Schema` / `Option` はグローバル。`effect` を import しない。Node 組み込みは import 可。erasable TypeScript のみ。
 * - 本体は再実行（リプレイ）される。外部 I/O・時刻・乱数・store 読み書き・Controller 呼び出しはすべて `step` の中に閉じ込める。
 * - 設定（Controller CLI のパス等）は環境変数ではなく `store` の `mochiya/config` から読む（常駐サービスは環境変数を引き継がないことがある）。
 *   設定: t3 workflow store set mochiya/config '{"nodePath":"/abs/node","cliPath":"/abs/src/cli/index.ts","workDir":"/abs/work","dbPath":"/abs/mochiya.db"}'
 *
 * 永続スロット: 起動後の同時実行数は Controller が `report` で精算されるまで保持する。`within` は起動呼び出しの入口を絞るだけ（Phase 0 MED-1）。
 * Workflow が精算前に終わっても（cancel / stop）、`onEnd` が `store` の lease を `orphaned` として残し、運用者が精算できる。
 *
 * ファンアウト失敗の緩和（上流 #48702）: 呼び出しごとのタイムアウト、並列は上限付き、基盤側の失敗だけを 1 回・順次でやり直す。
 */
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { MAX_TASKS_PER_RUN, parseControllerConfig } from './lib/config.ts';
import { callController } from './lib/controller.ts';
import {
  COMPLETION_CHOICES,
  attemptFromStatus,
  buildReportInput,
  identifiersOf,
  interpretPlan,
  interpretReport,
  interpretRun,
  isSafeTaskFile,
  leaseKey,
  leasePrefix,
  markLeaseEnded,
  newLease,
  parseEvidence,
  parseGeneratedInput,
  planInputFor,
  withDerivedIds,
} from './lib/dispatch.ts';
import { nodeExec } from './lib/exec.ts';
import { fanoutConcurrency, mergeRetries, selectSequentialRetries } from './lib/fanout.ts';

const { workflow, step, ask, within, store, stop, title } = T3;

const Payload = Schema.Struct({
  /** タスクファイル（`mochiya task show` が読む形式）。1〜3 件。 */
  taskFiles: Schema.Array(Schema.String),
  /** 完了報告に添える証跡 JSON のパス（`taskFiles` と同じ添字。使わない添字は空文字。空配列なら全件なし）。 */
  evidenceFiles: Schema.Array(Schema.String),
});

/** すべての step の戻り値。詳細は JSON 文字列に入れ、step の返却スキーマを 1 つに保つ。 */
const StepData = Schema.Struct({ ok: Schema.Boolean, code: Schema.String, json: Schema.String });

const ConfigEntry = Schema.Struct({
  nodePath: Schema.String,
  cliPath: Schema.String,
  workDir: Schema.String,
  dbPath: Schema.String,
  repoDir: Schema.optional(Schema.String),
  modelsPath: Schema.optional(Schema.String),
  policyPath: Schema.optional(Schema.String),
  catalogPath: Schema.optional(Schema.String),
  live: Schema.optional(Schema.Boolean),
  stepTimeoutMs: Schema.optional(Schema.Number),
  maxParallelDispatch: Schema.optional(Schema.Number),
  approvalTimeout: Schema.optional(Schema.String),
  completionTimeout: Schema.optional(Schema.String),
});

const LeaseEntry = Schema.Struct({
  controllerRunId: Schema.String,
  taskId: Schema.String,
  attemptId: Schema.NullOr(Schema.String),
  state: Schema.Literals(['held', 'settled', 'orphaned']),
  endedWith: Schema.NullOr(Schema.String),
});

const data = (ok, code, value) => ({ ok, code, json: JSON.stringify(value ?? null) });

/** Promise を返す処理を Effect にする。内側は例外を投げず `data(...)` を返す設計だが、ファイル I/O の想定外はここで step 失敗（paused）にする。 */
const io = (run) => Effect.tryPromise({ try: run, catch: (cause) => new Error(`step failed: ${String(cause).slice(0, 200)}`) });

/** 生成した入力を一時ファイルに書き、`use` に渡して、必ず消す（0600）。 */
const withTempJson = async (config, name, value, use) => {
  await mkdir(config.workDir, { recursive: true });
  const file = join(config.workDir, name);
  await writeFile(file, JSON.stringify(value), { mode: 0o600 });
  try {
    return await use(file);
  } finally {
    await rm(file, { force: true });
  }
};

const safeName = (workflowRunId, index, label) => `${workflowRunId.replace(/[^A-Za-z0-9._-]/g, '-')}-${index}-${label}.json`;

/**
 * Controller の状態を変える呼び出し（plan の使用量再取得・run・report）は、同じ DB の書込みリースを 1 プロセスだけが持つため、
 * 同時に走ると片方が `writer-lease-held` で拒否される。サーバー全体で 1 件ずつに直列化する（pool の `limit: 1` はロックになる）。
 * 子の並列実行そのものは直列化されない: 起動後の同時数は Controller の永続スロットが数える。
 */
const CONTROLLER_LOCK = 'mochiya-controller-lock';
const locked = (effect) => within(CONTROLLER_LOCK, { limit: 1 }, effect);

const leaseOf = (stored) => ({ controllerRunId: stored.controllerRunId, taskId: stored.taskId, attemptId: stored.attemptId, state: stored.state, endedWith: stored.endedWith });

workflow(
  'mochiya-dispatch',
  {
    version: 1,
    payload: Payload,
    asks: { approval: 'Mochiya dispatch approval', completion: 'Mochiya completion report' },
    /** 精算前に終わった run の lease を `orphaned` で残す（run.id でキー付けしているので本体の変数は不要）。 */
    onEnd: (_payload, end) =>
      Effect.gen(function* () {
        const rows = yield* store.entries(leasePrefix(end.id), LeaseEntry);
        for (const row of rows) {
          const next = markLeaseEnded(leaseOf(row.value), end.outcome);
          if (next.state !== row.value.state) yield* store.entry(row.key, LeaseEntry).set(next);
        }
      }),
  },
  Effect.fn(function* (input, run) {
    const count = input.taskFiles.length;
    yield* title(`Mochiya dispatch (${count} task${count === 1 ? '' : 's'})`);
    if (count < 1 || count > MAX_TASKS_PER_RUN) return yield* stop('task-count-out-of-range');
    if (!input.taskFiles.every((f) => isSafeTaskFile(f))) return yield* stop('unsafe-task-file');
    if (input.evidenceFiles.length > count || !input.evidenceFiles.every((f) => f === '' || isSafeTaskFile(f))) return yield* stop('invalid-evidence-files');

    // 設定は store から（環境変数に頼らない）。検証に失敗したら何も呼ばず停止する。
    const loaded = yield* step(
      'config',
      { returns: StepData },
      Effect.gen(function* () {
        const stored = yield* store.entry('mochiya/config', ConfigEntry).get;
        if (Option.isNone(stored)) return data(false, 'config-missing', null);
        const parsed = parseControllerConfig(stored.value);
        return parsed.ok ? data(true, 'ok', parsed.config) : data(false, 'config-invalid', parsed.errors);
      }),
    );
    if (!loaded.ok) return yield* stop(`config: ${loaded.code}`);
    const config = JSON.parse(loaded.json);

    // 1. 準備（task show）と計画（plan --dry-run）。何も起動しない・スロットも取らない。
    const prepared: string[] = [];
    const plans: unknown[] = [];
    for (let i = 0; i < count; i += 1) {
      const prep = yield* step(
        `prepare-${i}`,
        { returns: StepData },
        io(async () => {
          const out = await callController(nodeExec, config, { kind: 'task-show', taskFile: input.taskFiles[i] });
          if (out.kind !== 'ok') return data(false, `task-show:${out.kind}`, { diagnostic: out.diagnostic });
          const generated = parseGeneratedInput(out.json);
          return generated === null ? data(false, 'task-show:bad-shape', null) : data(true, 'ok', withDerivedIds(generated, run.id, i));
        }),
      );
      if (!prep.ok) return yield* stop(`prepare-${i}: ${prep.code}`);
      prepared.push(prep.json);

      const planned = yield* locked(
        step(
          `plan-${i}`,
          { returns: StepData },
          io(async () => {
            const generated = JSON.parse(prep.json);
            const summary = await withTempJson(config, safeName(run.id, i, 'plan'), planInputFor(generated), async (file) => interpretPlan(await callController(nodeExec, config, { kind: 'plan', inputFile: file })));
            return data(summary.accepted && summary.dispatchable, summary.reason ?? summary.outcome ?? 'ok', summary);
          }),
        ),
      );
      // Controller 側の承認ゲート（needs-approval）は CLI から回答できないため、起動せずここで止める。
      if (!planned.ok) return yield* stop(`plan-${i}: ${planned.code}`);
      plans.push(JSON.parse(planned.json));
    }

    // 2. 人間承認（T3 の ask）。期限切れ・拒否なら何も起動しない。
    const approval = yield* ask('approve-dispatch', {
      title: `Dispatch ${count} Mochiya task${count === 1 ? '' : 's'}?`,
      choices: ['approve', 'reject'],
      kind: 'approval',
      data: { plans },
      timeout: config.approvalTimeout,
    });
    if (Option.isNone(approval) || approval.value.choice !== 'approve') return yield* stop('not approved');

    // 3. 起動。入口は within で絞り、並列は上限付き。永続スロットは Controller が保持する。
    const dispatchOne = (i: number, suffix: string) =>
      within(
        'mochiya-dispatch',
        { limit: config.maxParallelDispatch },
        locked(
          step(
            `dispatch-${i}${suffix}`,
            { returns: StepData },
            Effect.gen(function* () {
              const generated = JSON.parse(prepared[i]);
              const summary = yield* io(async () => {
                const out = await withTempJson(config, safeName(run.id, i, 'run'), generated, (file) => callController(nodeExec, config, { kind: 'run', inputFile: file }));
                return interpretRun(out, identifiersOf(generated));
              });
              // 起動した（かもしれない）なら、同じ step の中で lease を記録する。step が再実行されても同じ run id / 冪等キーなので同じ lease になる。
              const lease = newLease(summary);
              if (lease !== null) yield* store.entry(leaseKey(run.id, i), LeaseEntry).set(lease);
              return data(summary.status === 'launched', summary.status, summary);
            }),
          ),
        ),
      );
    const indexes = Array.from({ length: count }, (_, i) => i);
    let results = yield* Effect.all(indexes.map((i) => dispatchOne(i, '')), { concurrency: fanoutConcurrency(count, config.maxParallelDispatch) });
    const retry = selectSequentialRetries(results, (r) => JSON.parse(r.json).status === 'controller-error');
    if (retry.length > 0) {
      const retried = [];
      for (const i of retry) retried.push(yield* dispatchOne(i, '-seq'));
      results = mergeRetries(results, retry, retried);
    }
    const dispatched = results.map((r) => JSON.parse(r.json));
    if (!dispatched.some((d) => d.status === 'launched')) return yield* stop(`nothing-launched: ${dispatched[0].reason ?? dispatched[0].status}`);

    // 4. 完了報告。子の終了を運用者が確認したときだけ report する（確認なしにスロットを解放しない）。
    const outcomes = [];
    for (const i of indexes) {
      const d = dispatched[i];
      if (d.status !== 'launched') {
        outcomes.push({ index: i, dispatch: d.status, completion: 'not-launched' });
        continue;
      }
      const answer = yield* ask(`confirm-${i}`, {
        title: `Task ${i}: has the child finished? (choose only after confirming it is no longer running)`,
        choices: [...COMPLETION_CHOICES],
        kind: 'completion',
        data: { controllerRunId: d.runId, taskId: d.taskId, attemptId: d.attemptId },
        timeout: config.completionTimeout,
      });
      if (Option.isNone(answer) || answer.value.choice === 'keep-holding') {
        outcomes.push({ index: i, dispatch: d.status, completion: 'slot-held' });
        continue;
      }
      const choice = answer.value.choice;
      const reported = yield* locked(
        step(
          `report-${i}`,
          { returns: StepData },
          Effect.gen(function* () {
            const stored = yield* store.entry(leaseKey(run.id, i), LeaseEntry).get;
            if (Option.isNone(stored)) return data(false, 'lease-missing', null);
            const found = yield* io(async () => {
              let lease = leaseOf(stored.value);
              if (lease.attemptId === null) {
                const attempt = attemptFromStatus(await callController(nodeExec, config, { kind: 'status', runId: lease.controllerRunId }), lease.taskId);
                if (attempt === null) return { error: 'attempt-unknown' };
                lease = { ...lease, attemptId: attempt };
              }
              let evidence = null;
              const evidenceFile = input.evidenceFiles[i];
              if (choice === 'completed' && evidenceFile !== undefined && evidenceFile !== '') {
                try {
                  evidence = parseEvidence(JSON.parse(await readFile(evidenceFile, 'utf8')));
                } catch {
                  return { error: 'evidence-unreadable' };
                }
              }
              const body = buildReportInput(lease, choice, true, evidence);
              if (body === null) return { error: 'attempt-unknown' };
              const summary = await withTempJson(config, safeName(run.id, i, 'report'), body, async (file) => interpretReport(await callController(nodeExec, config, { kind: 'report', inputFile: file })));
              return { lease, summary };
            });
            if ('error' in found) return data(false, found.error, null);
            // 精算（finalized）が確認できたときだけ lease を settled にする。それ以外は held のまま。
            if (found.summary.finalized) yield* store.entry(leaseKey(run.id, i), LeaseEntry).set({ ...found.lease, state: 'settled', endedWith: null });
            return data(found.summary.finalized, found.summary.status, found.summary);
          }),
        ),
      );
      outcomes.push({ index: i, dispatch: d.status, completion: reported.ok ? 'settled' : reported.code });
    }
    return { tasks: outcomes };
  }),
);
