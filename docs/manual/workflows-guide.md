# Mochiya T3 Workflows 連携ガイド（任意機能）

T3 Code の **Labs 機能「Workflows」**（`workflowsEnabled: true`）を**自分で有効にした環境**向けの、任意の耐久実行アダプターです（AO-011 / [Issue #11](https://github.com/N0ntar0/Mochiya/issues/11)、[ADR-001](../adr/001-t3-integration.md) の Phase 3）。

> **既定の環境では何も変わりません。** Workflows が OFF（T3 `v0.1.16` の既定）でも、Mochiya は `mochiya plan / run / report / status`（AO-010 まで）だけで完結して動きます。コア（`src/core/`）は Workflows の API を一切知りません（import 方向はテストで検査しています）。

正本仕様: [Issue #11](https://github.com/N0ntar0/Mochiya/issues/11)、実測: [docs/research/workflows.md](../research/workflows.md)、公式仕様: [t3-workflows SKILL.md](https://github.com/pingdotgg/t3code/blob/main/skills/t3-workflows/SKILL.md)。

---

## 1. 何をするものか／しないもの

| する | しない |
|---|---|
| タスクファイルごとに `mochiya task show` → `plan --dry-run` →（T3 の `ask` 承認）→ `run` →（`ask` で終了確認）→ `report` を、T3 の耐久 step から呼ぶ | 判断・使用量予約・永続スロット・状態機械（Controller = `src/core/` が持つ。Workflow は薄いラッパー） |
| 再起動しても run が継続し、同じ冪等キー・Run ID で二重起動しない | 通常チャットの**送信前自動ルーティング**（T3 に公開フックが無く `unsupported`。ADR-001 §2） |
| 起動後の同時実行数は **Controller の永続スロット**が `report` で精算されるまで保持する | `within(pool)` だけで同時数を数えること（Phase 0 MED-1 の是正。`within` は起動呼び出しの入口を絞るだけ） |
| cancel 済み run への `signal` を送る前に状態を確認する | ライブの T3 の Labs 設定の変更（**必ずユーザー承認**。§2） |
| `agent` step を使う任意 probe（`workflows/optional/`）を用意する | 実モデル実行の自動化（契約使用量を消費するため、承認なしには動かさない。§6） |

## 2. 前提条件（事前にユーザーが行うこと）

1. **Labs の Workflows を自分で有効にする**: T3 の *Settings → Labs → Workflows*（`workflowsEnabled: true`）。**既定は OFF** です。Mochiya（および AI エージェント）は、ライブの `~/.t3` の設定を**自動では変更しません**（承認が必要）。
2. Mochiya のリポジトリ（`src/cli/index.ts`）と、Node.js 24 系の実行ファイルの**絶対パス**を控える。
3. Controller の永続 DB（`dbPath`、SQLite ファイル）の置き場所を決める。Controller は呼び出しごとに別プロセスなので、DB を指定しないとスロットが呼び出しをまたいで保持されません（Workflow の設定で必須にしています）。
4. `--live`（実際の起動）を使う場合は、[実行時接続ガイド](live-runtime-guide.md)の手順（個人用 `models.yaml`・カタログ・使用量の取得）を先に済ませる。**`live` を指定しない設定では、Controller は何も起動しません**（安全側）。

## 3. 導入

`workflows/` の定義を T3 ホームの `workflows/` にコピーします（`lib/` ごと。`optional/` は含めない）。

```bash
# T3 ホームは `t3` の設定どおり（既定は ~/.t3、T3CODE_HOME / --base-dir で変更可）
cp -r workflows/mochiya-dispatch.ts workflows/lib "<T3 ホーム>/workflows/"
```

- 直下の `.ts` が定義ファイルとして読まれ、サブフォルダ（`lib/`）は共有ヘルパー置き場です（公式の規則）。**`lib/` の変更を反映するにはサーバーの再起動が必要**です（直下の `.ts` はホットリロード）。
- ファイル名は英数字・`-`・`_`・`.` のみ。

Controller の場所などの設定は、**環境変数ではなく T3 の `store`**（キー `mochiya/config`）に置きます。T3 の常駐サービスはシェルの環境変数を引き継がないことがあるためです。

```bash
t3 workflow store set mochiya/config '{
  "nodePath": "/abs/path/to/node",
  "cliPath": "/abs/path/to/Mochiya/src/cli/index.ts",
  "workDir": "/abs/path/to/work-dir",
  "dbPath": "/abs/path/to/mochiya.db"
}'
```

| キー | 必須 | 意味 |
|---|---|---|
| `nodePath` / `cliPath` / `workDir` / `dbPath` | ○ | すべて絶対パス。`workDir` は生成した入力ファイルを一時的に置く場所（0600・使用後に削除） |
| `repoDir` / `modelsPath` / `policyPath` / `catalogPath` | | Controller の `--repo` / `--models` / `--policy` / `--catalog` |
| `live` | | `true` のときだけ `--live` を渡す（既定 `false` = 何も起動しない）。`catalogPath` は `live` と併用 |
| `stepTimeoutMs` | | Controller 1 回のタイムアウト（既定 120000、1000〜600000）。上流 #48702 の緩和（§5） |
| `maxParallelDispatch` | | 起動 step の入口の並列上限（既定 2、最大 3） |
| `approvalTimeout` / `completionTimeout` | | `ask` の待ち時間（既定 `1 day` / `7 days`）。形式は `<数> second|minute|hour|day` |

不正・未知のキー・相対パスは、Controller を一度も呼ばずに run を `stopped`（`config: config-invalid`）にします。

## 4. 使い方

```bash
t3 workflow start mochiya-dispatch --key <任意の一意キー> \
  --input '{"taskFiles":["/abs/task.yaml"],"evidenceFiles":["/abs/evidence.json"]}'
```

- `taskFiles`: [タスクファイル](task-input-guide.md)（1〜3 件）。`evidenceFiles`: 完了報告に添える証跡 JSON（`taskFiles` と同じ添字。不要な添字は `""`、全件なしなら `[]`）。証跡は `{ "checks": [{"name":"unit","result":"pass"}], "reviewed": true }` の形で、**子または運用者が用意したもの**です（Workflow は検証結果を自分で作りません）。
- `--key` を付けると、同じキーでの再投入は同じ run を返します（二重起動しない。実測済み）。

流れ（`t3 workflow questions` で回答待ちが見えます）:

| 段階 | 内容 |
|---|---|
| `prepare-N` / `plan-N` | `task show` / `plan --dry-run`。何も起動せずスロットも取らない。実サービスの dry-run 応答は常に `dispatchable: false` なので、**受理された `selected` を実行へ進める計画**として読む（起動可否は `run` 時に Controller が再検査する）。Controller 側の承認ゲート（`needs-approval`）は CLI から回答できないため、その場合は起動せず `stopped` |
| `approve-dispatch`（ask） | 計画の要約を見て `approve` / `reject`。期限切れ・拒否なら何も起動しない |
| `dispatch-N` | `run`。**先に `status` で起動済みでないかを突き合わせ**（§5）、未起動のときだけ `run` を呼ぶ。**Controller が永続スロットを確保**し、Workflow は `mochiya/leases/<run>/<N>` に lease（`held`）を記録する。承認時と内容が変わっていたら（`task-changed`）起動しない |
| `resolve-N` | 運用者に終了確認をしてもらう **attempt を `status` で 1 件に特定**し、**起動済み（attempt `RUNNING` かつ対応する意図 `DISPATCHED`）であることを確かめて** lease に束縛する。取消済み・終端・`PLANNED`・結果不明・複数・読めないときは確認の ask へ進まず、スロットを保持したまま終える（lease は `held` のまま）。**例外**: 対象の attempt が終端（`SUCCEEDED` / `FAILED` / `CANCELLED`）で、`status` の `activeSlots` にそのスロットが残っていない（解放済みと確認できた）ときは、`report` も終了確認も送らず lease を `settled`（`endedWith: slot-released`）にして `slot-released` で終える（Workflow の外で精算された場合など。`held` → `orphaned` で残さない）。`activeSlots` を読めない・スロットが残っている・lease に束縛済みの attempt と別の attempt のときは `settled` にしない（fail-closed）。ask の `data` は不変の組 `{ controllerRunId, taskId, attemptId }` で、この値が報告の step にも渡る |
| `confirm-N`（ask） | **子が終了したことを確認してから**回答する: `completed` / `failed` / `cancelled`（終了確認済みとして `report` を送る）または `keep-holding`（何も報告せずスロットを保持したまま終える） |
| `report-N` | 報告の直前に store の lease を読み直し、**運用者に見せた組（ask の `data`）と一致しなければ**（ask の待ち中に lease が差し替えられていたら）`lease-changed` で止まる。そのうえで `status` を再確認し、**見せた attempt が同じ Task の最新の attempt のままのときだけ** `report` を送る（新しい attempt が現れていたら `attempt-changed` で止まる）。精算（`finalized`）が確認できたときだけ lease を `settled` にする。`completed` で証跡が不足なら Controller は検証待ち（`awaitingVerification`）のままにし、スロットも保持される |

### 耐久ジャーナルに残すもの

step の結果・`store`・`ask` の `data`・停止理由は T3 に保存・表示されます。ここには**固定コード・識別子・ダイジェストだけ**を残します。タスクの目的文・パケット・Controller の標準エラー・例外本文（ファイルパス・資格情報を含み得る）は残しません（正規表現の伏せ字化では短い資格情報や引用符付きの値を取りこぼすため、「伏せる」のではなく「そもそも保存しない」方式です）。

- `prepare-N` は内容の SHA-256 ダイジェスト（**正規化した `plan` 全体と `packet` 全体**。`modifier` / `refreshQuota` / 見積り / 実行環境の Git 状態を含む）だけを保存し、`plan-N` / `dispatch-N` は `task show` を呼び直して**同じダイジェストのときだけ**進みます。承認後にタスクファイル・Git の状態・実行に影響する設定が変わっていたら起動しません（`task-changed`）。ダイジェストから外すのは、呼ぶたびに変わる値の許可リスト（`analysis.analysis.analyzedAt`・`environment.observedAt`・`environment.freeChildSlots`）だけで、新しい入力項目は既定でダイジェストに入ります。
- `taskId` は `task show` が呼ぶたびに採番し直すため、Workflow の run id 由来の決定的な値（`mochiya-wf-task-<run>-<N>`）へ差し替えます。Run ID・冪等キーも同様です。
- 想定外のファイル I/O の失敗は、例外本文ではなく errno コード（`step-failed:ENOENT` など）だけで step を失敗（paused・再開可能）にします。
- 理由コードは `UPPER_SNAKE` の拒否コードか既知の小文字語彙（`concurrency-exhausted` など）だけを通します。

### 回答は `signal`、送る前と送ったあとに状態を確認する

キャンセル済み（や終了済み）の run へ `t3 workflow signal` を送ってもエラーにならず、**exit 0 で無言でバッファされます**（`Kept until a run waits for it.`。実測済み）。バッファされた回答は、**あとで同名の質問に達したとき消費されます**。たとえば承認待ちの間に完了確認（`confirm-N`）を送ると、子の終了を確認していない回答で精算が進んでしまいます。次のガードで送ってください。

```ts
import { guardedSignal } from './workflows/lib/signal-guard.ts';
import { nodeExec } from './workflows/lib/exec.ts';
// 事前: run が waiting かつ「いま待っている質問名（show の run.detail）」が waitName と一致するときだけ送る
// 事後: 回答が消費されたこと（その質問でもう待っていない・cancelled ではない）を確かめる。確認できなければ sent:false
const result = await guardedSignal(nodeExec, { binPath: '/abs/t3', baseDir: null, timeoutMs: 30000 }, { runId, waitName: 'confirm-0', valueJson: '{"choice":"completed"}' });
// result.sent が false なら「子の終了が確認済み」と読まない（reason: run-waiting-elsewhere / run-not-waiting / signal-buffered / run-cancelled-after-signal / signal-unconfirmed ...）
```

送れなかった（`sent: false`）ときは、Controller 側（`mochiya status` / `report`）で状態を確かめてください。確認と送信の間の競合（`signal` は原子的な比較交換ではない）は消せないため、事後確認でバッファや cancel を検出します。手で送る場合も、先に `t3 workflow show <run> --json` で `run.status` が `waiting` かつ `run.detail` が質問名と一致することを確認し、送った後にもう一度確認してください。

### 精算前に終わった run（cancel・stop）の後始末

Workflow は子の終了を確認できないため、cancel / stop / 失敗で終わっても**スロットを勝手に解放しません**（解放済みとみなさない = 安全側）。代わりに `onEnd` が lease を `orphaned` に更新して残します。

lease の状態は `held`（スロット保持中）→ `settled`（精算済み、または Controller の `status` で解放済みと確認できた）/ `orphaned`（`held` のまま run が終わった）の 3 つです。`settled` の `endedWith` は、`report` で精算したときは `null`、`report` を経ずに解放済みを確認したときは `slot-released` です。`orphaned` の `endedWith` は run の終わり方（`cancelled` / `stopped` など）です。`settled` は `onEnd` でも変わりません。

```bash
t3 workflow store list mochiya/leases/        # held / settled / orphaned の lease（Controller の runId / taskId / attemptId）
node src/cli/index.ts status --live --run <controllerRunId> --db <dbPath>   # 子の状態を確認
node src/cli/index.ts report --live --input report.yaml --db <dbPath>       # 子の終了を確認できたら精算
```

`report.yaml` は [実行時接続ガイド](live-runtime-guide.md#完了の確定-mochiya-status--mochiya-reportao-023)の形（`externalTerminationConfirmed: true` は子の終了を確認してから）。

## 5. 同時実行・タイムアウト・ACP ファンアウト失敗の緩和

- **永続スロット**: 起動後の同時数は Controller が数え、`report` の精算まで保持します（run が終わっても保持）。上限（既定 2、最大 3）に達すると `run` は `concurrency-exhausted` で拒否され、Workflow は `stopped`（`nothing-launched: concurrency-exhausted`）になります。
- **直列化ロック**: 同じ DB の書込みリースは 1 プロセスだけが持つため、Controller の状態を変える呼び出し（`plan`・`run`・`report`）は `within('mochiya-controller-lock', {limit: 1})` で 1 件ずつに直列化します（サーバー全体）。子の並列実行そのものは直列化されません。
- **上流の既知課題 [#48702](https://github.com/pingdotgg/t3code/issues/48702)**（ACP の失敗ターンがプロセスを約 30 分保持し、ファンアウト失敗でメモリを食う）の緩和: ① すべての Controller 呼び出しにタイムアウト（`stepTimeoutMs`）。② 並列度は `min(件数, maxParallelDispatch)`。③ **基盤側の一時的な失敗（タイムアウト・終了コード 1 の実行時エラー・起動失敗）だけ**を、1 件ずつ・1 回だけ順次でやり直す（`dispatch-N-seq`）。使い方の誤り（終了コード 2）・安全でない引数・出力不正・その他の終了コード・Controller が判断した結果（拒否・承認待ち・スロット不足）はやり直しません（fail-closed）。④ 自動の無限リトライはしません。任意 probe の `agent.try` も同じ方針で、**時間切れ・起動／通信の失敗と読める理由だけ**をやり直し、使用量・ポリシー・権限・認証・課金の拒否と読める理由・理由が不明な失敗はやり直しません（契約使用量を二重に消費しないため。理由の分類は `classifyAgentFailure`。拒否の語は**理由の全文**から探し、長すぎて（500 文字超）読み切れない理由で拒否の語が無いものは「不明」としてやり直しません。T3 は失敗理由を機械可読に分類しないので、実機で理由の文言を確認したら許可リストを更新します）。
- **応答喪失後のやり直しは `run` を再送しません**: 実サービスの `run` は呼ぶたびに計画 ID を採番し直し、冪等キーの照合は計画 ID を含む要求の指紋で行います。起動済みの Run に同じ冪等キーで `run` を呼び直すと `IDEMPOTENCY_KEY_CONFLICT`（同一要求の再送でも `launched: false, duplicate: true`）になり、「起動していない」と読み違えます。そのため `dispatch-N` は毎回、先に `status --run <Run ID>` で突き合わせます: attempt が 1 件に特定でき、**`RUNNING` かつ意図が `DISPATCHED`** なら**起動済み（`launched`）として `run` を呼ばず**、何も無ければ `run` を呼びます。attempt があっても起動済みとは限りません: 起動前の確定拒否（`PRE_LAUNCH_REJECTED`）は `CANCELLED` の attempt を残してスロットを解放するので、終端（`SUCCEEDED` / `FAILED` / `CANCELLED`）は `launched` にせず、再起動もせずに止まります（`activeSlots` にスロットが残っていなければ解放済み、残る・読めないときは保持の可能性ありとして lease を残します）。`PLANNED` / `UNKNOWN_OUTCOME` / 複数・意図だけ・状態が食い違う・読めないときも `run` を呼ばず、スロットを保持している可能性ありとして止まります（lease は `held` → run 終了時に `orphaned`）。`CONFLICT` / `duplicate` が返っても起動済みとして扱い、スロットなしとは読みません。（計画 ID は呼び出し側から指定できないため、計画 ID を固定してやり直す方式は取れません。）
- **T3 の自動再試行との二重化に注意**: step が失敗（例外）すると run は `paused` になり、5・20・80 分後に自動で resume されます。Controller の拒否・タイムアウトは「データ」として返し step を失敗させないので、この二重化は起きません（想定外のファイル I/O 失敗だけが `paused` になります）。

## 6. 隔離 E2E（再現確認）

実機（ライブの T3）に触れずに、使い捨ての T3 サーバーで挙動を確認できます。**`npm test` / CI には含まれません**（手動実行）。

```bash
node scripts/e2e-workflows.ts --i-understand-isolated --t3-bin /abs/path/to/t3
```

- `--i-understand-isolated` が無いと何もせず終了します（終了コード 2）。
- 一時ホーム（`--base-dir`）・非既定ポート（既定 13874。3773 / 3774 は拒否）で起動し、`workflowsEnabled: true` は**その隔離 `settings.json` にだけ**書きます。`T3CODE_*` 環境変数はすべて除き、**T3 への呼び出し（`workflow ...`・ガード付き `show` / `signal`・サーバー起動）は同一の実行器（`T3CODE_*` を除いた環境を必ず渡す）を通ります**。起動待ちは `server-runtime.json` の生成と `t3 workflow list` の成功の両方。ポート使用中の確認は接続ではなくバインドで行います（接続を黙って捨てる環境で固まらないように）。
- 後始末は 1 か所です: 正常終了・失敗・`SIGINT` / `SIGTERM` のどれでも、サーバーを止めて**終了を待ち**（TERM → 8 秒で KILL）、一時ディレクトリを削除します（`--keep` で残す）。T3 の呼び出しは非同期なので、待っている間も Ctrl-C を処理できます。サーバーを起動できなかった場合（`EACCES` / `ENOENT` など）は固定の案内で終了します。
- **Windows**: `.cmd` / `.bat` はシェル無しでは起動できません。ネイティブの `t3.exe`（隣にあれば自動で使います）か、JS エントリ（`--t3-bin C:\abs\entry.mjs`。`node <entry>` で起動）を指定してください。
- 使うシナリオ（実 LLM・契約使用量なし。Controller は `scripts/lib/fake-controller.ts`＝実 CLI の `--json` 形式だけを再現する決定的な代替）:

| シナリオ | 確認すること |
|---|---|
| `controller-call` | Controller 連携・`ask` 承認・完了報告による精算 |
| `persistent-slots` | 永続スロット（2 件保持中に 3 件目が拒否され、精算で空く） |
| `ask-and-cancel-precheck` | 型検証・cancel 済み run への signal 事前確認・cancel 時の lease 保全（`onEnd`） |
| `key-idempotency` | 同一 `--key` で同一 run・二重起動なし |
| `restart-recovery` | サーバー再起動後に待機中の run が継続・二重起動なし |
| `timeout-fallback` | 応答喪失のタイムアウト → 同じ冪等キーでの順次やり直し |

### `T3.agent` 実モデルのシナリオ（要ユーザー承認・契約使用量を消費）

`workflows/optional/mochiya-agent-probe.ts`（`agent.try` の構造化 `returns`・`timeout`・順次フォールバック）は**実モデルを呼び、契約使用量を消費します**。次の 3 つをすべて明示したときだけ走ります。**事前にユーザーの承認を得てください。** 既定のテスト・CI では絶対に実行しません。

```bash
node scripts/e2e-workflows.ts --i-understand-isolated --with-agent --i-understand-quota-consumption --agent-project /abs/throwaway-dir --t3-bin /abs/path/to/t3
```

`--agent-project` は使い捨てのフォルダにしてください（プローブは読み取り専用の質問だけを送りますが、プロジェクトの既定モデル・既定の権限モードで動きます）。モデル・推論強度は Workflow に埋め込んでいません（プロジェクト既定、または payload の `model`）。未実施の間、この受入項目（REQUIREMENTS §14 の `T3.agent` 構造化 step・timeout）は `not-run` です。

このシナリオは次を**別々に**確認します（Workflow の完了だけでは成功としません）: ① 構造化結果の成功: run が `completed` で、戻り値（`show --json`）の `outcomes[0].outcome` が `done` かつ `summary` が非空。② timeout: `timeout: "1 second"`（`retryInfrastructure: false` で呼び出しを 1 回に保つ）で、run が `paused` にならず `completed` になり、`outcomes[0]` が `failed` かつ `failureClass: "timeout"`。②で `unknown` になったら、T3 の失敗理由の文言が `classifyAgentFailure` の許可リストに無いので、実測の文言に合わせて更新してください（理由の本文は保存しません）。

probe は `workflows/optional/` にあり（直下には置かない）、リポジトリ内では共有ヘルパーを `../lib/fanout.ts` として読みます。配置先（`<T3 ホーム>/workflows/` 直下）では `./lib/fanout.ts` になるため、E2E は import 指定子を置き換えて配置します（`scripts/lib/e2e-support.ts` の `deployAgentProbe`）。手で置くときも同じ置き換えが必要です:

```bash
sed "s#'../lib/fanout.ts'#'./lib/fanout.ts'#" workflows/optional/mochiya-agent-probe.ts > "<T3 ホーム>/workflows/mochiya-agent-probe.ts"   # lib/ は導入済み（§3）
```

## 7. 既知の制約

- **Labs 機能（既定 OFF）**: T3 の更新で API が変わる可能性があります（対象は `v0.1.16`）。`lib/` の変更はサーバー再起動が必要です。
- **ACP ファンアウト失敗**: 上流 #48702 は 2026-12-18 時点で open。上の緩和は影響を抑えるもので、上流の修正ではありません。
- **Workflow は子の終了を確認できません**: 終了確認は運用者の `ask` 回答が根拠です。確認なしに `report` を送らず、スロットを解放しません。
- **Controller の承認ゲート（`needs-approval`）** は CLI から回答できないため、その計画は起動せず停止します（T3 の `ask` 承認とは別物）。
- **通常チャット送信前の自動ルーティングは非対応**です。Workflows 経由でも変わりません（明示的な `t3 workflow start` または Skill / CLI から起動します）。
