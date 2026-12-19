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
 * ファンアウト失敗の緩和（上流 #48702）: 呼び出しごとのタイムアウト、並列は上限付き、基盤側の一時的な失敗（タイムアウト・実行時エラー）だけを
 * 1 回・順次でやり直す。やり直しの前に必ず `status` で起動の有無を突き合わせる（`run` を呼び直すと冪等キーの要求が食い違う）。
 *
 * 耐久ジャーナルに残すもの（AO-011 R1-5）: 固定コード・識別子・ダイジェストだけ。タスクの目的文・パケット・標準エラー・例外本文は保存しない
 * （後続の step は `task show` を呼び直し、承認時のダイジェストと一致するときだけ進む）。
 */
import { MAX_TASKS_PER_RUN, parseControllerConfig } from './lib/config.ts';
import { COMPLETION_CHOICES, SLOT_RELEASED_CODE, isSafeTaskFile, leaseKey, leasePrefix, markLeaseEnded, newLease, settleReleasedLease } from './lib/dispatch.ts';
import { nodeExec } from './lib/exec.ts';
import { fanoutConcurrency, mergeRetries, selectSequentialRetries } from './lib/fanout.ts';
import { ioFailureCode, launchTask, planTask, prepareTask, reportTask, resolveAttempt } from './lib/ops.ts';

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

/**
 * Promise を返す処理を Effect にする。内側は例外を投げずデータを返す設計だが、ファイル I/O の想定外はここで step 失敗（paused）にする。
 * 失敗メッセージは T3 が保存・表示するため、例外本文（パスを含み得る）ではなく固定コード（errno 名か `unknown`）だけにする。
 */
const io = <T>(run: () => Promise<T>) => Effect.tryPromise({ try: run, catch: (cause) => new Error(`step-failed:${ioFailureCode(cause)}`) });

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
    version: 2,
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
    // 保存するのはダイジェストと固定コードだけ。後続の step は task show を呼び直し、承認時のダイジェストと一致するときだけ進む。
    const digests: string[] = [];
    const plans: unknown[] = [];
    for (let i = 0; i < count; i += 1) {
      const prep = yield* step(
        `prepare-${i}`,
        { returns: StepData },
        io(async () => {
          const out = await prepareTask(nodeExec, config, { taskFile: input.taskFiles[i], workflowRunId: run.id, index: i });
          return out.ok ? data(true, 'ok', { digest: out.digest, taskId: out.taskId }) : data(false, out.code, null);
        }),
      );
      if (!prep.ok) return yield* stop(`prepare-${i}: ${prep.code}`);
      const digest = JSON.parse(prep.json).digest;
      digests.push(digest);

      const planned = yield* locked(
        step(
          `plan-${i}`,
          { returns: StepData },
          io(async () => {
            const out = await planTask(nodeExec, config, { taskFile: input.taskFiles[i], workflowRunId: run.id, index: i, expectedDigest: digest });
            if (!out.ok) return data(false, out.code, null);
            const summary = out.summary;
            return data(summary.accepted && summary.dispatchable, summary.reason ?? summary.outcome ?? 'ok', summary);
          }),
        ),
      );
      // Controller 側の承認ゲート（needs-approval）は CLI から回答できないため、起動せずここで止める。
      if (!planned.ok) return yield* stop(`plan-${i}: ${planned.code}`);
      plans.push({ index: i, ...JSON.parse(planned.json) });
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
              const summary = yield* io(() => launchTask(nodeExec, config, { taskFile: input.taskFiles[i], workflowRunId: run.id, index: i, expectedDigest: digests[i] }));
              // 起動した（かもしれない）なら、同じ step の中で lease を記録する。step が再実行されても同じ Run / Task なので同じ lease になる。
              const lease = newLease(summary);
              if (lease !== null) yield* store.entry(leaseKey(run.id, i), LeaseEntry).set(lease);
              return data(summary.status === 'launched', summary.status, summary);
            }),
          ),
        ),
      );
    const indexes = Array.from({ length: count }, (_, i) => i);
    let results = yield* Effect.all(indexes.map((i) => dispatchOne(i, '')), { concurrency: fanoutConcurrency(count, config.maxParallelDispatch) });
    // 順次でやり直すのは、基盤側の一時的な失敗（タイムアウト・実行時エラー）だけ。使い方の誤り・安全でない引数・不明な失敗はやり直さない。
    const retry = selectSequentialRetries(results, (r) => JSON.parse(r.json).retryable === true);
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
      // 運用者に確認してもらう attempt を、ask の前に 1 件へ特定して lease に束縛する（特定できないものは確認させない）。
      const resolved = yield* locked(
        step(
          `resolve-${i}`,
          { returns: StepData },
          Effect.gen(function* () {
            const stored = yield* store.entry(leaseKey(run.id, i), LeaseEntry).get;
            if (Option.isNone(stored)) return data(false, 'lease-missing', null);
            const lease = leaseOf(stored.value);
            // 前回の実行がスロット解放を確認して settled にした後、step の完了記録前に中断していたら、同じ結果を返す（再実行時の表示を安定させる）
            if (lease.state === 'settled' && lease.endedWith === SLOT_RELEASED_CODE) return data(false, SLOT_RELEASED_CODE, null);
            // 起動済み（RUNNING + DISPATCHED）であることを、lease に attempt が記録済みでも毎回 status で確かめる（取消済み・不明な attempt を確認させない）。
            const binding = yield* io(() => resolveAttempt(nodeExec, config, lease));
            // 対象の attempt がすでに終端で、Controller のスロットも解放済みなら、report を送らず lease を settled にする（held → orphaned で残さない）。
            const released = settleReleasedLease(lease, binding);
            if (released !== null) {
              yield* store.entry(leaseKey(run.id, i), LeaseEntry).set(released);
              return data(false, SLOT_RELEASED_CODE, null);
            }
            if (binding.kind !== 'bound') return data(false, `attempt-${binding.kind}`, null);
            if (lease.attemptId !== null && lease.attemptId !== binding.attemptId) return data(false, 'attempt-changed', null);
            if (lease.attemptId === null) yield* store.entry(leaseKey(run.id, i), LeaseEntry).set({ ...lease, attemptId: binding.attemptId });
            return data(true, 'ok', { controllerRunId: lease.controllerRunId, taskId: lease.taskId, attemptId: binding.attemptId });
          }),
        ),
      );
      if (!resolved.ok) {
        outcomes.push({ index: i, dispatch: d.status, completion: resolved.code });
        continue;
      }
      // 運用者に見せる不変の対象の組。ask の `data` にし、同じ値を報告の step へ渡して、store の lease が差し替わっていないかを突き合わせる（R2-3）。
      const shown = JSON.parse(resolved.json);
      const answer = yield* ask(`confirm-${i}`, {
        title: `Task ${i}: has the child finished? (choose only after confirming it is no longer running)`,
        choices: [...COMPLETION_CHOICES],
        kind: 'completion',
        data: shown,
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
            const lease = leaseOf(stored.value);
            const out = yield* io(() => reportTask(nodeExec, config, { lease, shown, workflowRunId: run.id, index: i, choice, evidenceFile: input.evidenceFiles[i] ?? null }));
            if (!out.ok) return data(false, out.code, null);
            // 精算（finalized）が確認できたときだけ lease を settled にする。それ以外は held のまま。
            if (out.summary.finalized) yield* store.entry(leaseKey(run.id, i), LeaseEntry).set({ ...lease, state: 'settled', endedWith: null });
            return data(out.summary.finalized, out.summary.status, out.summary);
          }),
        ),
      );
      outcomes.push({ index: i, dispatch: d.status, completion: reported.ok ? 'settled' : reported.code });
    }
    return { tasks: outcomes };
  }),
);
