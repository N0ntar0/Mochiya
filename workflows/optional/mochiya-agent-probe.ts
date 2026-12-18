/**
 * 【実モデルを使う・契約使用量を消費する】`T3.agent` 構造化 step とタイムアウトの受入確認用 Workflow（AO-011、任意機能）。
 *
 * このファイルは `workflows/` の直下には置かない（サブフォルダはローダーに読まれない）。ユーザーが承認したうえで、
 * 隔離サーバーの `workflows/` 直下へ明示的にコピーしたときだけ有効になる（scripts/e2e-workflows.ts の
 * `--with-agent --i-understand-quota-consumption` がそれを行う。AGENTS.md §5: 既定のテストでは実行しない）。
 *
 * 検証すること（REQUIREMENTS §14 の最終受入シナリオのうち T3 側の部分）:
 * - `agent.try` の構造化結果（`returns`）が妥当な JSON で返ること。
 * - `timeout` 超過・失敗が「データ」として返り、run が paused にならないこと。
 * - ファンアウトが基盤側で失敗したとき（上流 #48702）、失敗した項目だけを 1 件ずつ順次でやり直す緩和が働くこと。
 *
 * モデル・推論強度はここで決めない（契約名・モデル ID を埋め込まない）。`model` を渡さなければプロジェクトの既定が使われる。
 * 渡したい場合は payload の `model`（`{ instanceId, model }`）で明示する。
 */
import { fanoutConcurrency, mergeRetries, selectSequentialRetries } from '../lib/fanout.ts';

const { workflow, agent, stop, title } = T3;

const Payload = Schema.Struct({
  /** プロジェクトのフォルダ（絶対パス）または id。 */
  project: Schema.String,
  /** 並列に走らせる読み取り専用の短い質問（1〜3 件）。ファイルを変更させない内容にする。 */
  briefs: Schema.Array(Schema.String),
  /** 各 agent の時間制限（例 `10 minutes`）。 */
  timeout: Schema.String,
  /** 並列度の上限。 */
  maxParallel: Schema.Number,
  /** 省略したいときは空にする（プロジェクト既定を使う）。 */
  model: Schema.optional(Schema.Struct({ instanceId: Schema.String, model: Schema.String })),
});

const Answer = Schema.Struct({ summary: Schema.String });

workflow(
  'mochiya-agent-probe',
  { version: 1, payload: Payload },
  Effect.fn(function* (input) {
    yield* title(`Mochiya agent probe (${input.briefs.length})`);
    if (input.briefs.length < 1 || input.briefs.length > 3) return yield* stop('brief-count-out-of-range');

    const probe = (i: number, suffix: string) =>
      agent.try(`probe-${i}${suffix}`, {
        project: input.project,
        brief: `${input.briefs[i]}\n\nDo not modify any file. Reply only with the structured result.`,
        returns: Answer,
        timeout: input.timeout,
        ...(input.model === undefined ? {} : { model: input.model }),
      });

    const indexes = Array.from({ length: input.briefs.length }, (_, i) => i);
    let results = yield* Effect.all(indexes.map((i) => probe(i, '')), { concurrency: fanoutConcurrency(indexes.length, input.maxParallel) });
    const retry = selectSequentialRetries(results, (r) => r.outcome === 'failed');
    if (retry.length > 0) {
      const retried = [];
      for (const i of retry) retried.push(yield* probe(i, '-seq'));
      results = mergeRetries(results, retry, retried);
    }
    return { outcomes: results.map((r) => (r.outcome === 'done' ? { outcome: 'done', summary: r.value.summary } : { outcome: 'failed', reason: String(r.reason).slice(0, 200) })) };
  }),
);
