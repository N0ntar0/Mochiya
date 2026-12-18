# Mochiya 実行時接続（`--live`）ガイド

`--live` は、Mochiya のコントローラー（`plan` / `run` / MCP `dispatch_task`）に**実際のモデルカタログ・課金確認・使用量取得・T3 起動**を接続する、明示 opt-in のフラグです（AO-016 / [Issue #22](https://github.com/N0ntar0/Mochiya/issues/22)）。

> **既定（`--live` なし）は従来どおり何も起動しません。** 全ルートが `catalog-missing` となり、`run` / `dispatch_task` は安全側に停止します。`--live` を付けたときだけ、このガイドの動作になります。

正本仕様: [AO-005](../specs/AO-005-routing-and-quota.md)（ルーティング・使用枠・課金区分）、[ADR-001](../adr/001-t3-integration.md)。

---

## 初回セットアップと推奨する実行順

`--live` を初めて使うときは、次の順に進めてください。いずれも外部へ契約情報を送るものではなく、個人用の設定ファイルは Git に含めません。

1. **個人用の `models.yaml` を用意する**: 匿名テンプレートをコピーして、自分の契約に合わせて編集します。`.mochiya/` は `.gitignore` 済みなのでコミットされません（個人の契約情報・プール ID・優先順位はここにだけ書き、リポジトリへは入れないでください）。
   ```bash
   mkdir -p .mochiya
   cp config/models.example.yaml .mochiya/models.yaml
   ```
2. **`--models` で個人用設定を指定する**: `--live` を付けるコマンドには、毎回 `--models .mochiya/models.yaml` を渡します（省略すると匿名テンプレートが使われ、自分の契約とは一致しません）。
3. **カタログのスナップショットを渡す**: スナップショットがないと全ルートが `catalog-missing` です（[ライブカタログの取得経路](#ライブカタログの取得経路)）。
4. **最初に使用量を一度取得する**: スナップショットを渡しただけでは、使用量が未取得のためルートは選択されません（使用量不明は 100% とみなさない）。初回は `plan_task` の `refreshQuota: true`、または `get_quota_status` の `refresh: true` で使用量を取得してください。以降は 300 秒（`quota.maxAgeSeconds`）を超えるたびに再取得が必要です。
5. **推奨する実行順は `doctor` → `plan --dry-run` → `run`**（`plan` と `run` は**入力ファイルの形が違う**ので、別のファイルを使います。次の例では `plan.yaml` / `run.yaml`）:
   ```bash
   node src/cli/index.ts doctor --live --catalog caps.json --models .mochiya/models.yaml
   node src/cli/index.ts plan --dry-run --live --catalog caps.json --input plan.yaml --models .mochiya/models.yaml
   node src/cli/index.ts run --live --catalog caps.json --input run.yaml --models .mochiya/models.yaml
   ```
   `doctor` で課金区分・使用量・カタログが想定どおりかを確認し、`plan --dry-run`（エージェントを起動しない）でルート選択を確認してから、`run` で実際に起動します。`doctor` に WARN があるまま `run` へ進まないでください。起動した子の完了は、[完了の確定](#完了の確定-mochiya-status--mochiya-reportao-023)の手順（`status` → 証跡付きの `report`）で確定します。

### タスクファイルから組み立てる（推奨）

計画とパケットを手で書く代わりに、タスク 1 件分のファイルから両方を矛盾なく生成できます（タスク ID・冪等キーは毎回自動採番、基準コミット・作業ツリーの状態は Git から読み取り）。

```bash
node src/cli/index.ts task show task.yaml --models .mochiya/models.yaml
node src/cli/index.ts plan --dry-run --live --catalog caps.json --task task.yaml --models .mochiya/models.yaml
node src/cli/index.ts run --live --catalog caps.json --task task.yaml --models .mochiya/models.yaml
```

`task show` は生成される入力を表示するだけで、何も起動しません。書き方は [タスクファイルガイド](task-input-guide.md) を参照してください。曖昧さが大きいタスク（`ambiguity` を `low` 以外にしたい場合）は、下記の手書きの形式を使います。

### 入力ファイルの形（匿名の最小例）

どちらも YAML（JSON も可）です。値はすべて匿名のプレースホルダー（`example-pool` など）なので、自分のタスクに合わせて書き換えてください。`poolId` は `models.yaml` の `pools[].id` に、時刻は現在時刻（ISO 8601）にします。

**`plan.yaml`（`plan --dry-run` 用）— `plan_task` の引数そのもの**。使用量が未取得のときは `refreshQuota: true` を**トップレベル**に置くと、計画の前に使用量を取得します（手順 4）。

```yaml
# plan_task の引数（plan --dry-run が読む）
analysis:
  schemaVersion: 1
  taskId: example-task-1
  objective: Add a small helper function
  kind: feature
  complexity: { score: 1, rationale: small change, confidence: high }
  implementationLoad: { score: 1, rationale: small change, confidence: high }
  risk: { level: normal, floorReasons: [] }
  scope: { repo: example-repo, allowedPaths: [src/example], readOnlyPaths: [], excludedPaths: [], dependencies: [], outOfScope: [] }
  separability: { level: none }
  ambiguity: { level: low, openQuestions: [] }
  requiredCapabilities: []
  acceptanceCriteria: [tests pass]
  estimatedDemand:
    entries:
      - { poolId: example-pool, role: parent-analysis, unit: window-percent, low: 0.1, high: 0.5, uncertainty: low, basis: heuristic }
    totalUpperByPool: { example-pool: 1 }
  assumptions: []
  analysis: { method: parent-ai, stage: S0, analyzedAt: "2026-12-18T00:00:00Z" }
environment:
  isGitRepo: true
  hasInitialCommit: true
  baseCommit: abc1234
  dirty: false
  dirtyPaths: []
  inProgressOperation: null
  worktreeAvailable: true
  freeChildSlots: 2
  maxChildConcurrency: 2
  observedAt: "2026-12-18T00:00:00Z"
refreshQuota: true
```

**`run.yaml`（`run` 用）— `{ plan, packet, idempotencyKey? }`**。`plan:` の中身は `plan.yaml` と同じ（`refreshQuota: true` もここに置く）で、`packet:` が子へ渡すタスクパケット、`idempotencyKey` は省略可（省略すると自動生成）です。取り違えると、`plan --dry-run` に `run.yaml` を渡したときは `ToolInputError: invalid tool arguments`（終了コード 1）、`run` に `plan.yaml` を渡したときは `--input must contain ...` の使い方の誤り（終了コード 2）になります。いずれも何も起動しません。

```yaml
# run が読む: plan（plan_task の引数）・packet（タスクパケット）・idempotencyKey（任意）
plan:
  analysis:

    schemaVersion: 1

    taskId: example-task-1

    objective: Add a small helper function

    kind: feature

    complexity: { score: 1, rationale: small change, confidence: high }

    implementationLoad: { score: 1, rationale: small change, confidence: high }

    risk: { level: normal, floorReasons: [] }

    scope: { repo: example-repo, allowedPaths: [src/example], readOnlyPaths: [], excludedPaths: [], dependencies: [], outOfScope: [] }

    separability: { level: none }

    ambiguity: { level: low, openQuestions: [] }

    requiredCapabilities: []

    acceptanceCriteria: [tests pass]

    estimatedDemand:

      entries:

        - { poolId: example-pool, role: parent-analysis, unit: window-percent, low: 0.1, high: 0.5, uncertainty: low, basis: heuristic }

      totalUpperByPool: { example-pool: 1 }

    assumptions: []

    analysis: { method: parent-ai, stage: S0, analyzedAt: "2026-12-18T00:00:00Z" }

  environment:

    isGitRepo: true

    hasInitialCommit: true

    baseCommit: abc1234

    dirty: false

    dirtyPaths: []

    inProgressOperation: null

    worktreeAvailable: true

    freeChildSlots: 2

    maxChildConcurrency: 2

    observedAt: "2026-12-18T00:00:00Z"

  refreshQuota: true

packet:
  schemaVersion: 1
  taskId: example-task-1
  objective: Add a small helper function
  baseCommit: abc1234
  allowedPaths: [src/example]
  readOnlyPaths: []
  excludedPaths: []
  constraints: []
  acceptanceCriteria: [tests pass]
  requiredChecks: []
  dependencies: []
  permissions: { delegate: false, deploy: false, push: false }
  handoff: { decisions: [], changedFiles: [], testResults: [], unresolved: [] }
idempotencyKey: example-key-1
```

---

## 1. 何が接続されるか

| 部品 | `--live` での動作 |
|---|---|
| ライブカタログ | エージェントが渡した T3 `orchestrator_capabilities` の出力（スナップショット）と `models.yaml` のプロファイルの積から、`validateRouteAgainstCatalog` を通るルートだけを作る |
| 課金確認 | 各プロバイダーの 0 トークンの状態確認コマンドの結果を `classify*Billing` で判定する。`subscription-verified` のルートだけが自動委譲の対象 |
| 使用量（QuotaSource） | `models.yaml` の `bindings`（プール ID は設定のみ）に従い、0 トークンで取得する。課金確認と**同じ 1 回の実行**を共有する |
| 起動（AgentRunner） | `T3AgentRunner`（`t3 thread start`）。起動後に実際のプロバイダー・モデルを照合し、不一致なら以降の委譲を停止する。T3 プロジェクトはリポジトリルート |

### ライブカタログの取得経路

ホストの `t3` CLI には**モデル一覧コマンドがありません**。カタログは T3 内部ツール `orchestrator_capabilities` の出力で、これを T3 スレッド内のエージェントが Mochiya へ渡します。

- **MCP**: `mochiya mcp --live` を起動すると `submit_catalog_snapshot` ツールが公開される（`--live` なしでは構造化された拒否 `live-mode-required`）。
- **CLI**: `--catalog <file>` で出力ファイルを渡す（`plan` / `run` / `mcp` / `doctor`）。`--catalog` は `--live` なしでは使い方の誤り（終了コード 2）。

```jsonc
// submit_catalog_snapshot の引数（MCP）
{ "capabilities": { "providers": [ ... ] }, "capturedAt": "2026-12-18T00:00:00Z" /* 省略時は受信時刻 */ }
```

`--catalog` のファイルは、`orchestrator_capabilities` の出力そのもの（取得時刻はファイルの更新時刻）か、`{ "capabilities": {...}, "capturedAt": "..." }` の包み形式です。どちらの形式でも、取得時刻は**ファイルの更新時刻を上限**にします（`capturedAt` を省略した包み形式は更新時刻、両方あるときは古い方）。更新時刻・`capturedAt` が未来のファイルは `captured-at-in-future` で拒否します。古いファイルを渡し直しても鮮度は延びません。

スナップショットは**メモリ上にだけ**保持し、永続化しません（生の JSON も保存しません）。未知のフィールド（表示名など）は取り込み時に捨てます。

---

## 2. 起動するもの（外部プロセス）

`--live` では、次の**0 トークン**の状態確認コマンドを `BinaryResolver` で解決して実行します（認証ファイルは読まず、トークンの抽出もしません）。同一プローブの再実行は `policies.yaml` の `quota.minRefetchIntervalSeconds`（既定 **60 秒**）以上の間隔で、失敗したあとは `quota.refetchFailureBackoffSeconds` のバックオフに従います。実行間隔・バックオフ・観測の世代は**ライブ構成の内部で一元管理**され（`get_capabilities` / `plan_task` / `get_quota_status` / `dispatch_task` / 起動直前の課金再確認が同じキャッシュを共有します）、キャッシュを取り込んだ時刻を「取得に成功した時刻」として記録することはありません。

| プロバイダー種別 | コマンド | 用途 |
|---|---|---|
| Claude | `claude -p … /usage`、`claude auth status --json` | 使用量・課金区分 |
| Codex | `codex login status`、`codex app-server`（`account/rateLimits/read`） | ログイン方式・使用量・課金区分 |
| Antigravity | `agy login --status`、`agy usage --json` | ログイン方式・使用量・課金区分 |

- プロバイダーインスタンス ID とアダプターの対応は、既定で T3 の `driverKind` と同名（`claudeAgent` / `codex` / `antigravity`）です。別名のインスタンスは `createLiveRuntime` の `providerKinds` で指定します。スナップショットの `driverKind` がインスタンスに結び付けたアダプター種別と一致しない（または未知の）プロバイダーは、計画時にルートから除外し、起動時にも拒否します（別ドライバーのインスタンスへ別プロバイダーの課金根拠を当てはめないため）。
- **Codex のログイン方式**は `codex login status` の出力**全体**を許可リストで判定します。stdout と stderr のうち**どちらか一方だけ**が空でない行をちょうど 1 行持ち、もう一方が（空白・改行を除いて）空で、その行が既知の成功行（`Logged in using ChatGPT`）と完全一致したときだけサブスクリプションと認めます（実機の CLI は成功行を **stderr** へ出し、stdout は空です）。付記（`(revoked)` / メールアドレス / ピリオドなど）・追加の行・stdout と stderr の両方への出力・未知の行が 1 つでもあれば `unknown`（自動委譲しない）です。API キー系の表記は従量課金側、否定・矛盾・未知の形式は `unknown` に倒します。異なる表記になった場合は `unknown` のままになり、自動委譲されません（その場合はコード内の許可リスト `CODEX_CHATGPT_SUCCESS_LINES` を実機の表記に合わせて更新します）。
- **Antigravity のログイン方式**は `agy login --status` の出力**全体**を許可リストで判定します（`agy usage --json` は認証方式を含まないためです）。終了コード 0・stderr が空（空白・改行だけの出力は空とみなします）・stdout が空でない行を**ちょうど 1 行**だけ持ち（前後の空白・改行・空行は無視し、CRLF も受け付けます。Codex と同じ扱い）、その行が `Signed in as <メールアドレス> (Google OAuth).` に完全一致したときだけサブスクリプション（アカウント権利）と認めます（アカウント部分は `local@domain.tld` 形のメールアドレスだけ。`API_KEY` / `vertex-ai` / `x[revoked]` のような識別子は拒否します）。未ログイン（終了コード 1）・否定・API キー表記・別方式の括弧・付記・接尾辞・複数行・stderr への出力・未知の形式はすべて `unknown`（自動委譲しない）です。アカウントの識別子は判定のためにだけ読み、保存・表示・ログ・エラー文言のどこにも出しません。`createLiveRuntime` の `authTypes` でインスタンスごとに認証方式を明示指定した場合は、`agy login --status` を実行せずその値を使います。表記が変わった場合は `unknown` のままになり、自動委譲されません（その場合はコード内の許可リスト（`src/adapters/antigravity/auth-status.ts` の `SIGNED_IN_OAUTH_LINE`）を実機の表記に合わせて更新します）。
- **Antigravity のモデルと使用量プールの対応**は `models.yaml` の `bindings[].match.modelIds`（モデル ID の配列。任意）で書きます。Antigravity は `quotaGroup`（例: Gemini 系・3P 系）ごとに別の使用量プールなので、同じプロバイダーに複数の `quotaGroup` の binding があるときは、各 binding にそのグループのモデル ID を書きます（`config/models.example.yaml` 参照）。ルートのモデル ID を `modelIds` に含む binding のプールへ結び付きます。同じプロバイダーでモデル ID を複数の binding に書くと設定エラー（`check:config` / `doctor` / 設定読込が拒否）です。`modelIds` を持つ binding がある場合、どの `modelIds` にも載っていないモデルは、`quotaGroup` も `modelIds` も持たない binding が 1 件だけあるときはそのプール、無ければプール未結合（`pool-unbound`）になります。`modelIds` を書かない従来の設定は挙動が変わりません（binding が 1 件ならそのプール、複数なら `pool-unbound`）。
- **Antigravity の課金申告（`billingAttestation`）**: Google OAuth でのログインは、Pay As You Go や、上限超過後に購入済みの AI credits を消費する設定と両立し得ます。そのため「OAuth でログイン済み + `agy usage --json` が対象グループを報告」だけでは、追加課金が発生しないことを Mochiya は証明できません。`subscription-verified`（自動委譲の対象）になるのは、これらに加えて、`models.yaml` の該当 binding に **`billingAttestation: subscription-no-overflow`** があるときだけです。この申告は「**このアカウントは上限超過時に AI credits を消費せず、Pay As You Go も無効にしている**」という意味で、**ご自身で Google 側の設定・請求画面を確認したうえで、ご自身で書いてください**（Mochiya もエージェントも代わりに確認・記入しません。公開テンプレート `config/models.example.yaml` ではコメントアウトしてあり、既定では何も申告しません）。申告は binding（= 使用量プール）単位で、`quotaGroup` を持つ binding にだけ書けます。申告が無いプールの課金は `unknown`（根拠コード `billing-attestation-missing`）になり、`mochiya doctor --live` の `billing` が申告の必要性を案内します。申告後にアカウントの課金設定を変えた場合は、申告を外してください。
- **同じプロバイダーの `quotaGroup` と `accountPoolId` は 1 対 1** で書きます。異なる `quotaGroup` が同じ `accountPoolId` を共有する設定（例: `Group-A` と `Group-B` がどちらも `pool-x`）や、同じ `quotaGroup` が別々の `accountPoolId` に結び付く設定は、一方のグループだけの使用量・課金根拠で他方のモデルが選択されてしまうため設定エラーです（`check:config` / `doctor` / 設定読込が拒否します）。
- **Codex の使用量取得（`codex app-server`）**は、`initialize` → `initialized` → `account/rateLimits/read` を送ったあと、`id` が一致する応答の行を受け取るまで**標準入力を開けたまま**にし、受け取ってから閉じます（`ProcessRunOptions.closeStdinWhen`。タイムアウト・出力上限は従来どおりで、判定関数が例外を投げた場合・出力が上限に達した場合も閉じます）。実機の `app-server` は、要求の直後に標準入力を閉じると応答を返す前に終了するためです。応答に含まれる現スキーマにない項目（`accountId`・`rateLimitResetCredits` の `id` / `title` / `description`・`limitName`・`normalModelSlug` など）は読まず、保存・出力・ログのどこにも残しません。

- プラン識別子（Codex の `planType`、Claude の `subscriptionType`）は、使用量プールの「プラン変更の検出」にだけ使い、**不可逆ハッシュ（`plan_<32 桁 16 進>`）としてのみ**保持します。元の値は DB にも出力にも残りません。同様に、応答に含まれるキー名・表示名に由来する窓の識別子（Codex の追加 `limitId`、Claude のモデル固有枠の表示名など）も、設定・アダプター固定の ID を除いて**不可逆ハッシュ（`win_<32 桁 16 進>` など）**に置き換えて保持します（同じ入力は同じ値なので追跡は安定です）。応答由来の文字列がエラー文言として残ることもありません。
- 起動するのは、`plan_task` / `get_capabilities` / `dispatch_task` / `doctor --live` がルートを導出・検証する時点と、`refreshQuota` / `get_quota_status refresh:true` で使用量を更新する時点です。**有効なスナップショットが無いときは、ルート導出のためのプローブは起動しません**（`refreshQuota` を明示した場合を除く）。
- コマンドの出力は、課金区分・固定の根拠ラベル・正規化した使用量だけを使い、**生の出力・メールアドレス等は保持・表示・永続化しません**。

---

## 3. 自動委譲の条件（すべて満たしたルートだけ）

1. **鮮度内のスナップショットに存在する**: プロバイダーが有効（無効化制約なし かつ `canRunChildTask`）、モデル ID が完全一致、推論強度のオプション値がカタログに存在する。
2. **課金が `subscription-verified`**: `unknown`・`paid-api` は常に除外。課金コマンドが失敗・未インストール・API キー環境の場合も `unknown` / `paid-api`。
3. **使用量が確認できる**: 取得できない・古い（`policies.yaml` の `quota.maxAgeSeconds`、既定 300 秒超）窓は不明として除外し、100% とはみなさない。
4. 起動の直前に、使用量を再取得して取り込み（`dispatch_task` が予約の前に実行）、その最新の観測で予約・クレーム（必須の窓・鮮度・安全バッファ・他の予約を引いた残量）を検証する。キャッシュの再利用は、観測の**実際の観測時刻**から最小再取得間隔（既定 60 秒）以内のときだけで、それを超えていれば（直近に `plan_task` などがキャッシュを取り込んでいても）再観測する。取得に失敗した・窓が解析できない・バックオフ中・観測が古いときは、以前の良い値へ戻らず `QUOTA_REFRESH_FAILED` で拒否する（予約・スロットは取らない）。続けて、クレーム後・外部起動の前に、予約に使った観測より**新しい観測**（並行する呼び出しや課金の再確認で得たもの）があれば取り込み、全ての必須窓・安全バッファ・他の予約の控除で予約を再評価する。再評価できない・満たさないときは `PRE_LAUNCH_REJECTED` で外部起動の前に拒否し、予約・スロットを解放する。同じ Run の状態変更ツール（`dispatch_task` / `cancel_run` / `replan_task` / `report_result`、および Run を作成・前進させる `plan_task`）は、**Run ごとの FIFO ロック**の下で本体の全体（外部起動の呼出しを含む）を直列に実行する（同じ Run の操作が `await` をまたいで互いに割り込まない）。ロックはこのプロセス内のもので、**予約・クレームより前に取る**ので、待機中は予約もスロットも持たない。異なる Run は並行に進み、読み取り専用のツール（`get_run_status` / `get_capabilities` / `get_quota_status` / `get_model_statistics`）と `dryRun` の `plan_task`（DB を変更しない）は待たない。`plan_task` の外部の待ち（カタログ取得・使用量の再取得）はロックの前に済ませる。`recoverOnRestart()` は**全体の排他ロック**を取り、すでに実行中の Run 操作（起動の途中の意図を含む）がすべて終わるまで待ってから実行し、照合の間は新しい Run 操作を入口で止める（照合は、このプロセスで起動の途中にある意図を観測しない）。ロックの順序は「全体の照合ロック ＞ Run ごとのロック」で、どちらも再入しない（本体が例外を投げても `finally` で解放する）。したがって、同じプロセスの `cancel_run` は起動の途中の `dispatch_task` の完了を待ち（起動が先に完了していれば `cancelledIntents` に起動済みの意図が入る）、取消の開始後に始まった `dispatch_task` は外部起動せず拒否される（`PLAN_INVALIDATED` など）。その上で、起動の最終確認ではサービスが所有する**起動許可**を `await` の後と外部起動の直前に確認する（ライブ構成では `t3` 起動直前の同期ガードでも同じ許可を確認する）。起動許可は、同じプロセスでは上のロックで割り込みが起きないため、ロックの外の変更（別プロセスが共有する DB での Run の取消・停止の記録など）やプールの plan 変更（planEpoch の不一致）に対する**多重防御**として残る。許可が出ない起動は `PRE_LAUNCH_REJECTED`（`error.name` は `LaunchPermissionRevoked`、`error.message` は `run-not-dispatchable:CANCELLED` / `run-halted` / `pool-plan-change-pending` などの固定コード）で外部起動せず、予約・スロット・意図を解放・取消する。観測の世代の記録（`bindLaunchObservation`）の途中で例外が出た場合も未起動と確定できるので、記録済みの分を（ソースごとに独立して）破棄したうえで `PRE_LAUNCH_REJECTED`（`LaunchBindingFailed`）で拒否する。さらに、最終検証（スナップショットの鮮度・ルートの存在・`driverKind`・使用量観測の有効性と鮮度・課金証拠の鮮度・予約を評価した観測より新しい観測が無いこと）を行い、通過した時点の値を**凍結**する。以降（ルート許可・カタログ照合・バイナリ解決・外部プロセス起動）は凍結した値だけを読み、使用量・課金のプローブも再取得も行わない。なお、ライブの `agentRunner.launch()` は、**サービスが起動（attemptId）ごとに発行する一度きりの起動トークン（予約を評価した観測の世代 ＋ 起動許可）が無い呼び出し（サービスを介さない直接利用）を受け付けません**。使用量の残量・同時実行・課金の評価を誰も行っていないため、プローブも `t3` の起動もせず `launch-not-evaluated`（起動前確定拒否）で拒否します（最終検証は使用量観測の形式と鮮度だけを見て、残量の十分さはサービスの予約が評価します）。**起動トークンは偽造できません**（R6-3）。トークンは `createLiveRuntime`（構成ルート）が作った発行元だけが発行する不透明なオブジェクトで、発行元は**サービスのコンストラクタにだけ**渡され、観測ソースの公開 API（`launchQuotaSources()` が返すソースの `bindLaunchObservation`）や `LiveRuntime` からは取り出せません。ソースは、対の検証器が認めた発行済み・未消費のトークンで、かつその `attemptId` に束縛されたものだけを記録します。呼出し元が作った関数（`() => null` など）・構造だけが同じ偽物・別の起動や別のルートに束縛されたトークン・消費済みのトークンの再記録・すでに記録のある `attemptId` への別のトークンでの上書き（記録ごと破棄）は、いずれも記録されず（または記録を失い）、起動は同じく `launch-not-evaluated` で拒否されます。トークンは起動（`attemptId`・予約・ルート）に束縛され、起動直前のガードは実際に起動するルートが束縛と一致することも確認します。トークンは外部プロセス起動直前の同期ガードの**最後**で原子的に消費され、同じ記録・許可で 2 回起動することも、並行する 2 つの `launch` がどちらも起動することもありません（消費済みのトークンでの 2 回目は `launch-not-evaluated`）。そして `t3` を起動する**直前**に（間に `await` を挟まず）、サービスの起動許可の撤回（`launch-revoked`）・スナップショットの差し替え・観測の世代の変化（世代の基準は、この起動の予約を評価した世代。並行する別の `dispatch_task` が得た観測では隠れない）・使用量観測と課金証拠の鮮度（その瞬間の時刻で、バイナリ解決で進んだ時間も含む）を再確認し、変わっていれば `PRE_LAUNCH_REJECTED` で拒否して予約・スロットを解放する（拒否理由は `catalog-changed` / `quota-observation-changed` / `quota-observation-stale` など）。最後に、サービスの起動許可の確認は**永続化された最新の観測**で予約を再評価する（R6-2）: このプロセスのキャッシュが同じ世代を返していても、同じ DB へ別の接続が書いた新しい観測（`schemaStatus: invalid`・窓の欠落・鮮度切れ・安全バッファを割り込む残量・プールの停止 / plan 変更待ち）があれば、`PRE_LAUNCH_REJECTED`（`error.message` は `quota-schema-invalid` / `quota-reassessment-failed:<理由>`）で外部起動せず、予約・スロット・意図を解放・取消する。
5. 起動後に実際のプロバイダー・モデルを照合し、不一致なら以降の委譲を停止する。T3 が観測した provider / model / 推論強度 / 権限モードは外部入力なので、応答・決定ログ・チェックポイント・DB へは、設定・ルートの識別子に完全一致するものだけ平文で出し、それ以外は不可逆ハッシュ（`obs_` + 32 桁の 16 進）または固定コード `unrecognized` に置き換える（不一致の検知そのものは生の値で行う）。再起動後の照合・取消時の照合も同じ規則に従う。

### 同じ DB の起動可能ライターは 1 つだけ（R6 / R7）

Run ごとのロック（上記）は**プロセス内**の直列化です。同じ SQLite ファイルを開く別のプロセス・別の接続のサービスとは協調できないため、外部起動できる（launch-capable）サービスは **DB ごとに 1 つだけ**にします。リースは**DB ファイル自身の中**（`writer_lease` テーブルの 1 行）にあり、ロックファイルではありません。パスで識別しないので、同じ DB を指すシンボリックリンクの別名は（SQLite が実パスへ解決して同じ WAL を共有するため）同じリースを見ます。**ハードリンクだけは別です**。ハードリンク経由で開いた別のプロセスは、パスが違うので `-wal` / `-shm` も別になり、SQLite は開くのを拒否せず、それぞれが自分の WAL にリース行を書いて**双方が書込み権を得てしまいます**（別プロセスの実機で二重起動を再現済み）。そのためリースはファイルシステム側でも守ります（下記「ハードリンクの拒否」）。

- **取得するもの**: `--live` で `:memory:` 以外の DB を開くと、ストレージの生成時に、`BEGIN IMMEDIATE` の中でリースを取ります。行は `{ owner_token, epoch, pid, host_hash, acquired_at }` だけ（秘密値なし。ホスト名はハッシュのみ保存）。行が無ければ `epoch = 1` で作ります。勝てたときだけ、同じトランザクションで未適用のスキーマ移行も行います。終了（`close`）で、自分のトークンのときだけ行を削除します。`:memory:` と `doctor --live` は不要です。
- **古いリースの引き継ぎ**: 記録された pid が**同じホストで存在しないと証明できる**（`process.kill(pid, 0)` が `ESRCH`）ときだけ、新しい所有者トークンと `epoch = epoch + 1` で引き継ぎます。pid が生きている・別ホストの記録・判定不能は、すべて取得失敗（fail-closed）です。異常終了などで古い行が残った場合も、次の起動が pid の不在を確認して自動で引き継ぎます。別ホスト（共有フォルダ越しなど）の古い行は自動では引き継がないので、他に Mochiya が動いていないことを確かめてから、`writer_lease` の行を削除してください（例: `sqlite3 <db> 'DELETE FROM writer_lease'`）。
- **フェンス（書込みごとの確認）**: リースを取ったストレージは、**書込みトランザクションごとに、最初の書込みの前に、同じトランザクションの中で** `owner_token = 自分 AND epoch = 自分の epoch` を確認します（予約・クレーム・意図・attempt・Run・決定ログ・チェックポイント・使用量の取り込みなど、すべての書込みが 1 か所の経路を通ります）。確認に失敗すれば（引き継がれて epoch が進んだ・行が消された）そのトランザクションは巻き戻され、何も書かれず、`writer-lease-lost` になります。外側のトランザクションは書込みロックを持つので、確認から COMMIT までの間に他者がリースを変えることはありません。
- **ハードリンクの拒否（R8-1）**: リース対象のファイル DB は、DB 本体と `-wal` / `-shm`（存在するもの）の **`nlink` がすべて 1** のときだけ書込み権を取れます。`nlink > 1`（別名のハードリンクがある）なら、**何も書かずに**取得を拒否します（`denial: db-hardlinked`。CLI は stderr に日本語で、ハードリンクを解除して実パスだけを `--db` に指定するよう案内します）。取得できた後も、**書込みトランザクションごとのフェンス**と**外部起動直前の同期ガード**（`holdsWriterLease()`）で、`nlink > 1` になった・取得時と別のファイル（`dev` / `ino` の変化）に入れ替えられた・`stat` できない場合は、リースを保持していない扱い（fail-closed）にします。後から別名が作られても、既存のライターは外部起動せず（`writer-lease-lost`）、別名で開いたプロセスも書込み権を得られないので、二重起動は起きません。シンボリックリンクは、DB のパスを**実パスへ解決してから**検査し、SQLite も同じ実パスで開くので、別名から開いても実体側の `-wal` / `-shm` を検査します（R9-2）。また、書込み権を取った直後に `-wal` / `-shm` を作らせてその同一性（`dev` / `ino`）を固定し、以降それらが**消えた・別のファイルに入れ替えられた**場合もリースを保持していない扱いにします（R9-1。接続を開いている間、SQLite はサイドカーを削除しないため、消失・入れ替えは外部からの操作です）。動作中の DB の `-wal` / `-shm` を手で移動・削除しないでください。`node:sqlite` は接続の fd を公開しないため、fstat ではなくパスの stat で確認します。ハードリンクを作れない OS / ファイルシステム（一部のネットワークドライブなど）では、そもそも別名が作れないので該当しません。
- **取得できなかったとき**: そのプロセスは起動可能になりません。**そのストレージは DB を一切書きません**（スキーマ移行も、プール定義の登録も行いません。書込みは `WriterLeaseNotHeldError`）。`plan_task`（`dryRun` 以外、および `refreshQuota`）/ `dispatch_task` / `cancel_run` / `replan_task` / `report_result` / `get_quota_status` の `refresh: true` / `submit_catalog_snapshot` は固定コード **`writer-lease-held`** で拒否され（DB・外部プロセスに触れません）、`recoverOnRestart()` は `WriterLeaseHeldError` で拒否されます。読み取りツール（`get_capabilities`（`launchCapable: false`）/ `get_run_status` / `get_quota_status` / `get_model_statistics` / `dryRun` の `plan_task`）は動きます。CLI は stderr に日本語で「別の `--db` を指定するか、もう一方のプロセスを停止してください」と案内し、読み取り専用で続行します。保持者のプール定義（必須の窓）を、設定の違う別のプロセスが上書きすることもありません。
- **保持中に行が消された・引き継がれたとき（`writer-lease-lost`）**: 状態変更ツールは次の呼び出しから `writer-lease-held` で拒否します。処理の途中（`await` をまたいだ後）に失った場合は、書込みに進む前の確認と、書込み自体のフェンスの両方で止まり、固定コード **`writer-lease-lost`** を返します（それまでの書込み以外は何も書かれません）。`dispatch_task` の結果には `launchAttempted` / `launched` が付き、外部起動の呼出しに達していた場合は `nextAction: 'reconcile-by-writer'`（新しいライターの `recoverOnRestart()` が照合する。`mcp --live` / `run --live` は起動直後に自動で実行します）になります。古い所有者は、予約・スロット・意図の解放も書けません（新しいライターが引き継いだ状態から解決します。下記「外部起動の前に引き継がれた意図の解決」）。`cancel_run` は、照合（`lookup`）の後にリースを失っていれば、外部の取消も呼びません。
- **外部起動の前に引き継がれた意図の解決（R8-2）**: 起動クレーム（予約・スロット・attempt・`INTENT_RECORDED` の意図を 1 トランザクションで記録）の後、外部起動の呼出しの前にリースが引き継がれると、旧ライターは起動できません（`writer-lease-lost`・`launchAttempted: false`・起動 0）。しかし新しいライターから見た意図は `INTENT_RECORDED` のままで、そのままでは「起動されたかもしれない」と区別できず、照合は `UNKNOWN_OUTCOME` に倒れて人の解決を待つことになります。そこで意図ごとに `dispatch_launch_stages`（スキーマ v9）へ次の 2 つを**フェンス付き**で永続化します（保存するのは識別子・整数・時刻だけで、自由文はありません）。
  - **記録したライター**（`writer_epoch` と、リースのトークンの SHA-256 先頭 16 桁 `writer_ref`）: 起動クレームと同じトランザクションで書く。正常終了で epoch が 1 に戻っても、トークンのハッシュで別のライターと分かる。
  - **起動開始マーカー**（`launch_started_at`）: 外部起動の呼出しの直前（最終確認と同じ同期区間・`await` なし）に書く。書込みはフェンス付きなので、リースを失った旧ライターはマーカーを書けず（`WriterLeaseLostError`）、したがって起動もできません。

  `recoverOnRestart()` は、`lookup` による照合の前に、各 `INTENT_RECORDED` の意図を次の表で分類します。**自動で解放するのは `prior-writer-no-launch` だけ**で、それ以外は従来どおりの保守的な照合（`lookup`。見つからなければ `UNKNOWN_OUTCOME` のまま予約・スロットを保持し、自動では解放しません）です。

  | 段階の記録 | 起動開始マーカー | 記録したライター | 分類 | 処理 |
  |---|---|---|---|---|
  | なし（旧スキーマ・`ControllerCore.dispatchTaskAttempt` の直経路） | - | - | `unknown` | 保守的な `lookup` |
  | あり | あり | 任意 | `launch-started` | 保守的な `lookup`（`not-found` → `UNKNOWN_OUTCOME`） |
  | あり | なし | リースなしのストレージ（epoch 0）/ 自分 / 自分がリースを保持していない | `unknown` | 保守的な `lookup` |
  | あり | なし | リースを保持する**別の**ライター、かつ自分がいまのライター | `prior-writer-no-launch` | **意図を取消し、予約とスロットを解放し、attempt を終了**（チェックポイント `prior-writer-unlaunched-released`）。タスクは再ディスパッチできる（`plan_task` をやり直して新しい冪等キーで `dispatch_task`） |

  マーカーを書いた後に引き継がれた場合（`runner.launch` の `await` 中など）は `launch-started` なので、起動されたかもしれないものとして保守的に扱います（起動が実際には起きていなくても自動では解放しません）。`recoverOnRestart()` の結果には `releasedUnlaunched`（解放した意図の識別子）が載ります。
- **起動直後の自動照合（R8-2）**: `mochiya mcp --live` と `mochiya run --live` は、起動可能ライターになれたとき（`held`）に限り、起動直後に `recoverOnRestart()` を**1 回だけ**自動実行します（外部起動は一切せず、`lookup` による読み取りの照合だけです。`plan --dry-run`・`doctor --live`・リースを取れなかったプロセス・`:memory:` では実行しません）。結果は stderr に 1 行の構造化ログ（件数と固定コードだけ。識別子・冪等キーのハッシュ・生の値は含みません）で出ます。
  ```
  mochiya: startup-recovery {"status":"done","inspected":1,"releasedUnlaunched":1,"outcomes":{"UNKNOWN_OUTCOME":1},"unknownOutcome":1,"haltedRuns":0}
  ```
  `releasedUnlaunched`: 未起動と証明して解放した件数。`outcomes`: `lookup` の照合結果（遷移先の状態ごとの件数）。`unknownOutcome`: 人の判断が必要なまま残る件数。照合に失敗しても起動は止めず、`{"status":"failed","reason":"writer-lease-lost"|"recovery-error"}` を出します（意図・予約は変更されないか、保守的なままです）。
- **`UNKNOWN_OUTCOME` の手動解決手順（R8-2）**: 自動では解決しない（マーカーがある・照合できなかった）意図は、予約・スロット・タスクの排他を保持したまま止まり、同じタスクの再ディスパッチは `TASK_HAS_UNRESOLVED_ATTEMPT` で拒否されます。次の順で、起動の有無を**人が確認してから**報告します（確認できないまま解放しないでください。二重起動になり得ます）。
  1. `get_run_status`（`runId`。CLI では `mochiya status --run <runId>`）で、`dispatchIntents` の `UNKNOWN_OUTCOME` の意図と、その `attemptId` / `taskId` を確認する（`startup-recovery` の `unknownOutcome` 件数と一致します）。
  2. T3 側で、そのタスクのスレッドが**起動されたか**・実行中か・終了したかを確認する（T3 のスレッド一覧・各スレッドの状態）。実行中なら、T3 側でスレッドを止め、終了を確認してから次へ進む。
  3. `report_result`（CLI では `mochiya report --input <file>`。[完了の確定](#完了の確定-mochiya-status--mochiya-reportao-023)）で結果を報告する（`externalTerminationConfirmed: true` が必須。`false` なら何も確定しません）。
     - スレッドが**起動されていなかった／起動後に取消した**: `outcome: "cancelled"`。意図は `CANCELLED`、attempt は終了し、予約は**精算**（使用量の控除を保つ。起動された可能性が残るため解放ではない）、スロットは返ります。
     - 完了していた: `outcome: "completed"`（`evidence.checks` を添える）。失敗していた: `outcome: "failed"`（`failure` を添える）。
  4. その後、`plan_task`（同じ `runId`）で計画し直し、**新しい冪等キー**で `dispatch_task` する。使用量は予約の精算と次の観測で反映されます。
  `report_result` を呼べるのは起動可能ライターだけです（それ以外のプロセスは `writer-lease-held`）。
- **照合で完了が確定したあとの Task / Run（AO-018）**: 起動直後の自動照合で子が `completed` と確定すると、意図は `RECONCILED_COMPLETED`、attempt は `SUCCEEDED`、予約・スロットは精算・返却されます。ただし照合は検証の証跡（`evidence.checks`）を持たないため、`report_result` で証跡なしの完了を報告したときと同じく**品質ゲートは `incomplete`** で、Task・Run は成功にしません（照合だけで成功扱いにしない）。Task と Run は `RUNNING` のまま「検証待ち」として残り、`result-awaiting-verification` のチェックポイントが 1 件記録され、`get_run_status` の `awaitingVerification`（`taskId` と `attemptId` の一覧）にも出ます。完了させるには、成果物を確認したうえで、**確定済みの attempt に対して** `report_result` を呼びます。
  - `outcome: "completed"`・`externalTerminationConfirmed: true`・`evidence: { checks: [{ name, result: "pass" }, ...], reviewed }`（全検査が `pass`）。確定済みの結果が `completed` と一致し、ゲートが `passed` なら、Task は `SUCCEEDED`、全 Task が成功なら Run は `VERIFYING` を経て `SUCCEEDED`（G-RESULT が必要な高リスクの Run は `VERIFYING` で承認待ちに留まる）になります。結果は `replayed: true` で返ります。
  - 証跡なし・`not-run` を含む・`fail` を含む報告、および確定済みの結果と食い違う報告（照合で失敗 / 取消と確定した attempt への `completed` など）は `ALREADY_FINALIZED` で拒否され、何も変わりません。失敗・取消の照合結果は従来どおり自動では成功扱いにならず、`UNKNOWN_OUTCOME` は上の手動解決手順のとおりです。
  - 修正前に照合された過去データ（attempt が `SUCCEEDED`・予約 `settled` のまま Task / Run が `RUNNING`）も、同じ手順で前進します（`awaitingVerification` は attempt の状態から導出するので、チェックポイントが無くても出ます）。完了後の再報告は `ALREADY_FINALIZED` で、状態は変わりません。
  - `cancel_run` の照合で完了が確定した場合は、利用者の取消が優先され Run・Task は `CANCELLED` になります（検証待ちは残りません）。
- **照合で失敗が確定したあとの再計画（AO-020）**: 起動直後の自動照合などで子が `failed` と確定すると、意図は `RECONCILED_FAILED`、attempt は `FAILED`、予約・スロットは精算・返却されますが、Task と Run は `RUNNING` のまま残ります（`get_run_status` で attempt が `FAILED` かつ Task が `RUNNING` なら該当）。続けるには、**その確定済みの attempt に対して** `replan_task` を呼びます（`signal` は必須ですが、確定済みの attempt では無視され、確定時に記録された失敗の種別で判断します。種別が `unknown` のときは `inspect` となり Run は `PAUSED` です）。
  - 通常の失敗報告（`replan_task` の確認済み失敗、`report_result(failed)` → `replan_task`）と同じ規則で、失敗分類・累積リトライ上限（`maxAttemptsPerTask` / `maxModelSwitches` / `maxSameFailureRetries`、`replanCount` を含む）・遷移（入力待ち・要確認は `PAUSED`、上限超過は Run と Task を `FAILED`、再計画・別ルートは `REPLAN`）・チェックポイントを適用します。終了済みの attempt へ二度目の終端記録は書きません。`REPLAN` になれば、通常どおり `plan_task`（同じ `runId`）→ `dispatch_task` で新しい attempt を起動できます。
  - 同じ attempt への再呼び出しは冪等です（`replayed: true`。遷移も `replanCount` も増えません）。対象にできるのは**最新の** attempt だけで、後続の attempt がある古い失敗や、未解決の attempt がある Task、成功・取消で確定した attempt は `ALREADY_FINALIZED` で拒否され、何も変わりません（修正前に照合された過去データも同じ手順で前進します）。
  - 適用済みかの判定は、適用時に残す印（`replan-applied`。適用時の上限評価 `budget=allowed|exceeded` と超過した上限名 `exceeded=` を固定語彙で含みます）に加え、修正前の版の `replan_task` が残したデータ（確定済みの失敗チェックポイントがあり、`result-reported` が無い attempt）も適用済みとみなします。更新後に `plan_task` で `PLANNED` へ戻したあとの `replan_task` でも、`replanCount` は二重に増えません。また再計画・別ルート・上限超過と判断したときは、Run が既に `REPLAN` で遷移しなくても、その Task の古い計画を無効にします（`PLAN_INVALIDATED`）。
  - `UNKNOWN_OUTCOME`（起動の有無が分からない）の attempt への `replan_task` は固定コード `UNKNOWN_OUTCOME_UNRESOLVED` で拒否します（起動済みの可能性があるため。上の手動解決手順で意図を確定してから進めます）。自動では再計画も再起動もしません。`cancel_run` の照合の結果は変わらず、利用者の取消が優先され Run・Task は `CANCELLED` になります。
- **プール定義の不一致（多層防御）**: ライターは、DB に保存されたプール定義（必須の窓）が自分の設定（`models.pools`）と一致しなければ、外部起動せず `PRE_LAUNCH_REJECTED`（`error.message` は `pool-config-mismatch`）で予約・スロット・意図を解放・取消します（リースの外から DB が直接書き換えられた場合などの最後の防御）。
- **複数の T3 スレッドが同じ DB に対して `mochiya mcp --live` を起動した場合**、最初に起動した 1 つだけが起動可能になり、残りは読み取り専用です。スレッドごとに独立して委譲したいときは、`--db` を別にしてください（Run・予約・スロットは DB 単位なので、使用量の予約は DB をまたいで共有されません）。
- 非ライブ（既定）の構成にはリースは関係せず、動作は変わりません（リースの行も作りません）。非ライブのプロセスが同じ DB の状態変更ツールを実行することは、このリースでは防げません（`--live` を使う DB は、`--live` のプロセスだけが書く運用にしてください）。

### スレッド ID（`externalRunId`）は照合キーとして平文で保持する（信頼境界の例外）

T3 が起動時に返すスレッド ID（`t3 thread start` の `threadId`。Mochiya では `externalRunId`）は、上の規則の**唯一の例外**で、意図（dispatch intent）の外部実行 ID として DB に**生のまま**保持し、`dispatch_task` / `cancel_run` の応答にも返します。理由は、再起動後の照合・取消（`t3 thread` の `show` / `configure` への引数）で同じスレッドを指すためのキーだからです。ハッシュ化すると照合・取消ができなくなります。

- **秘密値ではない**: スレッドを指す識別子で、認証情報・トークンではありません。ログイン情報や API キーをスレッド ID として扱ってはいけません。
- **T3 が発行した値だけを使う**: 出どころは T3 CLI の応答（`t3 thread start` の結果）に限ります。ユーザー入力や他のツールの出力から作った値を `externalRunId` に入れません。
- **形式の検査は文字種・長さだけ**: アダプターは `^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$`（先頭は英数字・以降は英数字と `._:-`・128 文字以内）に合う値だけを受け付け、CLI 引数の注入を防ぎます。実際の T3 のスレッド ID の形式は未検証のため、形式をこれ以上は絞っていません（G-OPERATE で実機の形式を確認してから見直します）。この検査は「秘密でないこと」を保証しません。したがって、この値を平文で残してよいのは上記の前提（T3 が発行した識別子）があるからです。
- 同じ流れで T3 が観測する他の値（実際の provider / model / 推論強度 / 権限モード）は、上のとおり設定・ルートの識別子に完全一致するものだけ平文で、それ以外は不可逆ハッシュまたは `unrecognized` に置き換わり、DB・応答に生の値は残りません。

スナップショットの鮮度は `quota.maxAgeSeconds`（既定 300 秒）です。超過・未提出・不正なスナップショットは**エラーではなく** `catalog-missing`（安全停止）で、`plan_task` / `dispatch_task` の直前に渡し直します。

### 完了の確定: `mochiya status` → `mochiya report`（AO-023）

子スレッドの作業が終わったら、`get_run_status` と `report_result` を CLI から呼んで完了を確定します（`mochiya mcp` を起動して JSON-RPC を手書きする必要はありません）。どちらも `run` と同じ `--db`（状態を記録したファイル DB）を指定してください。`--db` を省略すると `MOCHIYA_DB_PATH`、それも無ければ `:memory:`（空の DB）になり、Run は見つかりません。

1. **`status` で状態と検証待ちを確認する**（読み取りのみ。書込みリースを持たないプロセスでも動きます）:
   ```bash
   node src/cli/index.ts status --live --run run-xxxxxxxx --db .mochiya/state.sqlite --models .mochiya/models.yaml
   ```
   Run・Task・attempt の状態、未解決の意図（`unresolvedIntents`。`UNKNOWN_OUTCOME` など）、検証待ち（`awaitingVerification`: 証跡付きの完了報告を待っている `taskId` / `attemptId`）を出します。`--json` なら要約（`run` / `tasks` / `attempts` / `unresolvedIntents` / `awaitingVerification`）と `get_run_status` の結果全体を出します。
2. **成果物を確認し、検査を実行する**（`npm test` など。結果は自分で確認します。Mochiya は検査を実行しません）。
3. **証跡付きで `report` する**: `report_result` の引数を YAML か JSON のファイルに書き、`--input` で渡します（`attemptId` は `status` の出力から）。
   ```yaml
   # report.yaml（report_result の引数そのもの。匿名の例）
   runId: run-xxxxxxxx
   taskId: task-xxxxxxxx
   attemptId: att-xxxxxxxx
   outcome: completed                  # completed / failed / cancelled
   externalTerminationConfirmed: true  # 子の終了を確認済み（false なら何も確定しない）
   evidence:
     checks:                           # 検査の名前と結果だけ（コマンド出力は書かない・保存されない）
       - { name: typecheck, result: pass }
       - { name: unit, result: pass }
     reviewed: true
   ```
   ```bash
   node src/cli/index.ts report --live --input report.yaml --db .mochiya/state.sqlite --models .mochiya/models.yaml
   ```
   全検査が `pass` なら品質ゲートは `passed` で、Task は `SUCCEEDED`、全 Task が成功なら Run も `SUCCEEDED`（G-RESULT が必要な高リスクの Run は `VERIFYING` で承認待ち）になります。照合で完了が確定して検証待ちになった attempt への報告（上の AO-018）も同じ手順です。出力には確定後の Task の状態と、残っている検証待ちが出ます。
4. もう一度 `status` を実行し、`awaitingVerification: 0` と Task / Run の状態を確認します。

終了コード（`report`）: 確定した（`finalized`）なら 0。終了未確認で何も確定しない（`externalTerminationConfirmed: false` → `not-finalized`）・拒否（`ATTEMPT_NOT_FOUND` / `ALREADY_FINALIZED` / `INTENT_NOT_FOUND` / `writer-lease-held` など）は 3、サービス内部のエラーは 1。証跡なし・`not-run` / `fail` を含む完了報告は attempt を確定しても Task を成功にしない（品質ゲート `incomplete` / `failed`。出力の `qualityGate` と `nextAction` を確認してください）ため、合格の証跡で報告し直します。
終了コード（`status`）: 見つかれば 0、未知の Run は固定文言 `status: run not found (RUN_NOT_FOUND)` で 3（runId は出しません）。

- **入力の誤りは終了コード 2**: ファイルが読めない（`report input could not be read`）・YAML / JSON でない（`report input is not valid YAML / JSON`）・オブジェクトでない（`--input must contain a report_result object`）入力は、DB を開く前に固定文言で拒否します。引数のスキーマ違反（未知のキー・不正な `outcome`・秘密値らしい識別子など）は `invalid report_result arguments (<パス>:<種別>)` / `invalid get_run_status arguments (...)` で、入力値は出しません。
- **書込みリース**: `report --live` をファイル DB で実行するとき、同じ DB の書込み権を別の Mochiya プロセス（`mcp --live` など）が保持していれば、stderr に固定の案内を出し、`report: rejected (writer-lease-held)`（終了コード 3）で何も書きません。そのプロセスを止めてから実行するか、そのプロセスの MCP `report_result` を使ってください。`status` はリースが無くても読めます。
- `report` / `status` は起動直後の照合（`startup-recovery`）を行わず、外部プロセスも起動しません。

### 取り込み拒否の理由コード（固定・入力値を含まない）

`arguments-invalid` / `capabilities-invalid` / `captured-at-invalid` / `captured-at-in-future` / `snapshot-stale` / `snapshot-older-than-current`。`--catalog` では加えて `catalog-file-unreadable` / `catalog-file-invalid`（stderr に 1 行だけ出し、`catalog-missing` で続行します）。

---

## 4. 診断: `mochiya doctor --live`

```bash
node src/cli/index.ts doctor --live [--catalog caps.json] [--json]
```

- `liveCatalog`: 鮮度内のスナップショットが検証できれば OK、なければ WARN（理由コード付き）。
- `billing`: プロバイダーごとの課金区分（区分のみ。生の出力は出さない）。
- `liveQuota`: プールごとの使用量が `fresh` か `unknown` か（理由コード付き）。
- `catalog`: `models.yaml` のプロファイルがカタログに存在するか。

`doctor --live` は上記の状態確認コマンドを実行します（SQLite は使わず `:memory:` で動作します）。

---

## 5. 現時点の制限

- **同一プロバイダーに複数の使用量プール**（`quotaGroup` ごと）が結び付いている場合、`bindings[].match.modelIds` でモデルとグループの対応を書かないと、そのプロバイダーのルートは `pool-unbound` として自動委譲しません。`modelIds` に載っていないモデルも同様です（`mochiya doctor` の `catalog` チェックが警告します）。
- **Antigravity の課金判定はプロバイダー単位で保守的**です。結び付けた `quotaGroup` のうち 1 つでも使用量の取得・グループの報告に失敗してその課金根拠が `unknown` になると、そのプロバイダーの全ルートが自動委譲されません（`mochiya doctor --live` の `billing` で確認します）。
- **権限モード（runtimeMode）**は CLI（`t3 thread start`）経路では指定・事前検証できないため、ルートの `runtimeModes` は公開しません（runtimeMode を要するタスクは HF-4 で除外されます）。
- **実行中スレッドの取消はできません（既定の `--live`）**（R6-5）。`t3` CLI には `thread interrupt` が無く、既定の `--live` は中断ポート（承認済みの外部 T3 MCP が実装するもの）を持ちません。このため `cancel_run` は、起動済み（`DISPATCHED`）の意図について `AgentRunner.cancel` が `cancel-unsupported-by-cli` で失敗し、その意図を `unresolvedIntents`（`reason: cancel-failed`）に残します。Run は `CANCELLED` になり、新しい起動は拒否されますが、**意図・予約・スロットは照合まで保持され、スレッドは止まりません**。T3 側でスレッドを止めた（終了を確認した）うえで `report_result`（`outcome: cancelled` / `completed` / `failed`、`externalTerminationConfirmed: true`）を報告すると、意図が確定して予約が精算・スロットが返ります（再起動後の `recoverOnRestart()` の照合でも、スレッドが終了していれば同様に確定します）。
- **実機 CLI の出力形式は CLI の更新で変わり得ます**。次の形式は **2026-12-18（Antigravity は 2026-12-19）に実機（0 トークン）で計測**した結果に基づきます。Codex / Antigravity CLI を更新したあとは `mochiya doctor --live`（0 トークン）で、課金が `subscription-verified`・使用量が `fresh` のままかを再確認してください。
  - `codex login status`: 終了コード 0、stdout は空、stderr に `Logged in using ChatGPT` の 1 行。
  - `codex app-server`: stdin を開けたままにすると `id: 1`（initialize）・通知（`id` なし）・`id: 2`（`account/rateLimits/read`: `rateLimits.primary` / `secondary` の `usedPercent` / `windowDurationMins` / `resetsAt`、`planType`、`credits`、`ordinaryUsageAllowed`、および現スキーマにない `individualLimit` / `spendControlReached` / `rateLimitReachedType` / `rateLimitResetCredits` / `accountId` など）が返り、stdin を閉じると終了コード 0 で終わる。早期に閉じると応答前に終了する。
  - `agy login --status`: 終了コード 0、stdout に `Signed in as <メールアドレス> (Google OAuth).` の 1 行、stderr は空（未ログインは終了コード 1）。
  - `agy usage --json`: `command.data.groups[].name` にグループ名、`buckets[]` に `window` と `remaining_fraction`。認証方式・プランの情報は含まない。
- Mochiya MCP を T3 に登録する操作と、実機での初回 `--live` 実行は、別途の承認（G-OPERATE）の対象です。
