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
| `prepare-N` / `plan-N` | `task show` / `plan --dry-run`。何も起動せずスロットも取らない。Controller 側の承認ゲート（`needs-approval`）は CLI から回答できないため、その場合は起動せず `stopped` |
| `approve-dispatch`（ask） | 計画の要約を見て `approve` / `reject`。期限切れ・拒否なら何も起動しない |
| `dispatch-N` | `run`。**Controller が永続スロットを確保**し、Workflow は `mochiya/leases/<run>/<N>` に lease（`held`）を記録する |
| `confirm-N`（ask） | **子が終了したことを確認してから**回答する: `completed` / `failed` / `cancelled`（終了確認済みとして `report` を送る）または `keep-holding`（何も報告せずスロットを保持したまま終える） |
| `report-N` | `report`。精算（`finalized`）が確認できたときだけ lease を `settled` にする。`completed` で証跡が不足なら Controller は検証待ち（`awaitingVerification`）のままにし、スロットも保持される |

### 回答は `signal`、送る前に必ず状態を確認する

キャンセル済み（や終了済み）の run へ `t3 workflow signal` を送ってもエラーにならず、**exit 0 で無言でバッファされます**（`Kept until a run waits for it.`。実測済み）。送り手には届いたように見えるため、次のガード付きで送ってください。

```ts
import { guardedSignal } from './workflows/lib/signal-guard.ts';
import { nodeExec } from './workflows/lib/exec.ts';
// run が waiting のときだけ送る（cancelled / completed / stopped / 不明は送らない）
await guardedSignal(nodeExec, { binPath: '/abs/t3', baseDir: null, timeoutMs: 30000 }, { runId, waitName: 'confirm-0', valueJson: '{"choice":"completed"}' });
```

手で送る場合も、先に `t3 workflow show <run> --json` で `run.status` が `waiting` であることを確認してください。

### 精算前に終わった run（cancel・stop）の後始末

Workflow は子の終了を確認できないため、cancel / stop / 失敗で終わっても**スロットを勝手に解放しません**（解放済みとみなさない = 安全側）。代わりに `onEnd` が lease を `orphaned` に更新して残します。

```bash
t3 workflow store list mochiya/leases/        # held / orphaned の lease（Controller の runId / taskId / attemptId）
node src/cli/index.ts status --live --run <controllerRunId> --db <dbPath>   # 子の状態を確認
node src/cli/index.ts report --live --input report.yaml --db <dbPath>       # 子の終了を確認できたら精算
```

`report.yaml` は [実行時接続ガイド](live-runtime-guide.md#完了の確定-mochiya-status--mochiya-reportao-023)の形（`externalTerminationConfirmed: true` は子の終了を確認してから）。

## 5. 同時実行・タイムアウト・ACP ファンアウト失敗の緩和

- **永続スロット**: 起動後の同時数は Controller が数え、`report` の精算まで保持します（run が終わっても保持）。上限（既定 2、最大 3）に達すると `run` は `concurrency-exhausted` で拒否され、Workflow は `stopped`（`nothing-launched: concurrency-exhausted`）になります。
- **直列化ロック**: 同じ DB の書込みリースは 1 プロセスだけが持つため、Controller の状態を変える呼び出し（`plan`・`run`・`report`）は `within('mochiya-controller-lock', {limit: 1})` で 1 件ずつに直列化します（サーバー全体）。子の並列実行そのものは直列化されません。
- **上流の既知課題 [#48702](https://github.com/pingdotgg/t3code/issues/48702)**（ACP の失敗ターンがプロセスを約 30 分保持し、ファンアウト失敗でメモリを食う）の緩和: ① すべての Controller 呼び出しにタイムアウト（`stepTimeoutMs`）。② 並列度は `min(件数, maxParallelDispatch)`。③ **基盤側の失敗（タイムアウト・実行時エラー・出力不正）だけ**を、1 件ずつ・1 回だけ順次でやり直す（`dispatch-N-seq`）。やり直しは同じ冪等キー・Run ID なので二重起動しません。Controller が判断した結果（拒否・承認待ち・スロット不足）はやり直しません。④ 自動の無限リトライはしません。任意 probe の `agent.try` も同じ方針です（`timeout` 付き・失敗分だけ順次）。
- **T3 の自動再試行との二重化に注意**: step が失敗（例外）すると run は `paused` になり、5・20・80 分後に自動で resume されます。Controller の拒否・タイムアウトは「データ」として返し step を失敗させないので、この二重化は起きません（想定外のファイル I/O 失敗だけが `paused` になります）。

## 6. 隔離 E2E（再現確認）

実機（ライブの T3）に触れずに、使い捨ての T3 サーバーで挙動を確認できます。**`npm test` / CI には含まれません**（手動実行）。

```bash
node scripts/e2e-workflows.ts --i-understand-isolated --t3-bin /abs/path/to/t3
```

- `--i-understand-isolated` が無いと何もせず終了します（終了コード 2）。
- 一時ホーム（`--base-dir`）・非既定ポート（既定 13874。3773 / 3774 は拒否）で起動し、`workflowsEnabled: true` は**その隔離 `settings.json` にだけ**書きます。`T3CODE_*` 環境変数はすべて除きます。起動待ちは `server-runtime.json` の生成と `t3 workflow list` の成功の両方。終了時にサーバー停止と一時ディレクトリの削除を行います（`--keep` で残す）。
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

## 7. 既知の制約

- **Labs 機能（既定 OFF）**: T3 の更新で API が変わる可能性があります（対象は `v0.1.16`）。`lib/` の変更はサーバー再起動が必要です。
- **ACP ファンアウト失敗**: 上流 #48702 は 2026-12-18 時点で open。上の緩和は影響を抑えるもので、上流の修正ではありません。
- **Workflow は子の終了を確認できません**: 終了確認は運用者の `ask` 回答が根拠です。確認なしに `report` を送らず、スロットを解放しません。
- **Controller の承認ゲート（`needs-approval`）** は CLI から回答できないため、その計画は起動せず停止します（T3 の `ask` 承認とは別物）。
- **通常チャット送信前の自動ルーティングは非対応**です。Workflows 経由でも変わりません（明示的な `t3 workflow start` または Skill / CLI から起動します）。
