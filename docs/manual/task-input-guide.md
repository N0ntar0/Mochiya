# タスクファイル（`run --task`）ガイド

`run` の入力（`plan`＝`plan_task` の引数と `packet`＝タスクパケット）は、**同じ値（目的・taskId・基準コミット・パス境界）を 2 か所に書く**形式のため、手書きでは食い違いやすく、起動前に拒否されることがあります（AO-016 の初回 `--live` 実行では `INVALID_TASK_PACKET` と `TASK_RUN_MISMATCH` で 2 回止まりました。どちらも検証が設計どおり働いた結果です）。

**タスクファイル**は、タスク 1 件分の最小入力です。ここから整合した `plan` と `packet` を 1 か所で組み立てるので、食い違いを起こせません（AO-019 / [Issue #28](https://github.com/N0ntar0/Mochiya/issues/28)）。既存の `--input`（`plan.yaml` / `run.yaml`）の形式は変わりません。

> 補助が行うのは**入力の組み立てだけ**です。安全判定（検証・ルーティング・承認ゲート・使用量・課金）は、これまでどおり `plan_task` / `dispatch_task` が行います。

## 使い方

```bash
# 1. 生成される plan / packet を確認する（何も起動せず、DB も使わない）
node src/cli/index.ts task show task.yaml --models .mochiya/models.yaml

# 2. 判断だけを記録する（外部起動なし）
node src/cli/index.ts plan --dry-run --live --catalog caps.json --task task.yaml --models .mochiya/models.yaml

# 3. 管理実行
node src/cli/index.ts run --live --catalog caps.json --task task.yaml --models .mochiya/models.yaml
```

- `--task` は `plan --dry-run` と `run` で、`--input` のかわりに使えます。**`--task` と `--input` は同時に使えません**（使い方の誤り、終了コード 2）。
- `task show <file>` は、生成した `{ plan, packet, idempotencyKey }`（`run --input` と同じ形）を YAML（`--json` で JSON）で出力します。**何も起動せず、DB も開きません。** 推奨する実行順は `doctor` → `task show`（内容の確認）→ `plan --dry-run --task` → `run --task` です。
- `--repo <dir>`（既定はカレントディレクトリ）の Git 状態を読みます。`--policy` / `--models` の既定と意味は他のコマンドと同じです（個人用の `.mochiya/models.yaml` を使うときは毎回渡してください）。
- **タスクファイルはリポジトリの外、または `.gitignore` 済みの場所（`.mochiya/` など）に置いてください。** リポジトリ内の未追跡ファイルは作業ツリーを dirty にし、計画の判断（Mode D の抑止など）に反映されます。

## タスクファイルの形

YAML（JSON も可）。未知のキーは拒否されます。

```yaml
objective: Add a small helper function     # 必須。計画とパケットの両方へそのまま入る
kind: feature                              # 必須。research | documentation | ui | feature | bugfix | refactor | migration | review | ops
allowedPaths: [src/example]                # 必須（1 件以上）。書込みを許す、リポジトリ相対のパス
readOnlyPaths: [docs]                      # 任意。読み取り専用
excludedPaths: [secrets]                   # 任意。触れさせない
constraints: [no new dependencies]         # 任意。子への制約（パケットの constraints）
acceptanceCriteria: [tests pass]           # 必須（1 件以上）
requiredChecks: [npm test]                 # 任意。パケットの requiredChecks
risk: normal                               # 必須。low | normal | high | critical、または { level, floorReasons: [...] }
complexity: 1                              # 必須。1–5、または { score, rationale, confidence: low|medium|high }
implementationLoad: { score: 1, rationale: small change }   # 必須。書式は complexity と同じ
requiredCapabilities: []                   # 任意
estimatedDemand:                           # 任意。省略すると「不明」を明示する（下記）
  - { poolId: example-pool, low: 0.1, high: 0.5, uncertainty: low }
estimatedWallClockMinutes: { low: 5, high: 20 }   # 任意
modifier: default                          # 任意。default | economy | quality
refreshQuota: true                         # 任意。計画の前に使用量を取り直す（省略時は true。取り直さないときだけ false を明示）
repo: example-repo                         # 任意。論理名（実機の絶対パスは書かない。省略時は local-repo）
specRef: "Issue #28"                       # 任意。仕様の参照（全文を貼らない）
```

- **パス**は、リポジトリ相対でなければなりません（`../` で外へ出るもの・絶対パス・`allowedPaths` そのものを `readOnlyPaths` / `excludedPaths` が覆う重なりは拒否されます。許可したディレクトリの配下の一部だけを読み取り専用・除外にすることはできます）。`./` の除去・重複の除去などの正規化は、計画とパケットで同じ結果になります。
- **`modifier`** は書込みを伴う `default` / `economy` / `quality` だけです。読み取り専用の `plan` / `review` は `allowedPaths` を持てないため、タスクファイルでは扱えません（従来の `--input` を使ってください）。
- **`refreshQuota`**: 省略すると **`true`**（計画の前に使用量を取り直す）になります。古い・空の使用量のまま計画しないための既定です。取り直しを避けたいときだけ `refreshQuota: false` を明示してください（そのまま `false` で渡ります）。この既定は `--task` / `task show` だけのもので、従来の `--input` では `plan_task` の引数に書いたとおり（省略時は取り直さない）です。
- **`estimatedDemand`**: プール ID は、`--models` の設定の `pools[].id` のものだけが使えます（設定にない ID は拒否）。値は親の分析・計画段階の消費（ウィンドウ消費率 %）の見積りとして記録され、`uncertainty` を省略すると `medium` になります。**省略すると数値は作らず、設定の全プールを「不明（`unit: unknown`）」として明示します**（使用量不明を残量ありとみなさない）。実際のルート選択は、これまでどおり `models.yaml` の事前見積り（`estimatePriors`）と観測した使用量で行われます。

## 何が自動で入るか

| 項目 | 内容 |
|---|---|
| `taskId` | `<目的の英数字スラッグ>-<YYYYMMDDHHmmss>-<乱数 8 桁>`。**呼び出しごとに新しく採番**され、計画とパケットで同一。目的が日本語だけのときは `task-…` |
| 冪等キー | `<taskId>-<乱数 8 桁>`（呼び出しごとに別。DB には不可逆ハッシュだけが残る） |
| `baseCommit` | `git rev-parse` の HEAD を **12 桁以上の短縮 ID** で。計画の `environment.baseCommit` とパケットの `baseCommit` に同じ値を入れる（完全な SHA は CLI の出力で長い 16 進として伏せ字になり、`task show` の出力を再利用できなくなるため）。Git でない・初回コミットなしは `null` |
| `environment` | `isGitRepo` / `hasInitialCommit` / `dirty` / `dirtyPaths`（`git status --porcelain`。リネームは新旧両方）/ `inProgressOperation`（merge・rebase・cherry-pick の進行中）/ `worktreeAvailable`（`git worktree list` が使える）/ `observedAt`（現在時刻） |
| 並行数 | `maxChildConcurrency` と `freeChildSlots` は `policies.yaml` の上限（`maxChildConcurrency` と `modePolicy.maxChildConcurrency` の小さい方）。実際の空きスロットは `dispatch_task` が管理する |
| パケットの権限 | `delegate` / `deploy` / `push` はすべて `false`、`handoff` は空 |
| その他の分析項目 | `separability: none` / `ambiguity: low` / `assumptions: []` などの固定の既定値（`analysis.method: parent-ai`, `stage: S0`） |

Git を読めなかった項目は**問題なしにしません**: `git status` が失敗・出力切り捨てなら `dirty: true`（変更パス不明）、Git が起動できなければ Git リポジトリでないものとして扱います（`git` は読み取りのみ。`--no-optional-locks` で、`core.fsmonitor` は無効化して実行します）。

## エラー（終了コード 2）

タスクファイルの誤りは、**固定の文言**で標準エラー出力に出し、何も起動せず DB も開きません。値そのものは表示せず、`パス:コード` だけです（秘密値らしい文字列を含むタスクは `task file contains a secret-like value` で拒否し、値を表示しません）。

| 文言 | 意味 |
|---|---|
| `task file could not be read` / `task file is not valid YAML` | ファイルが読めない / YAML として不正（パス・内容は表示しない） |
| `task file is invalid: <path>:<code>, …` | スキーマ違反（必須項目の欠落・未知のキー・パス不正・重なりなど） |
| `task file is invalid: estimatedDemand.N.poolId:unknown-pool` | 見積りのプール ID が `--models` の設定にない |
| `estimatedDemand is omitted but the models config defines no usage pools` | 見積りを省略したが、設定にプールが無い |
| `the policy or models config could not be loaded (check --policy / --models)` | `--policy` / `--models` が読めない |
| `the policy or models config could not be loaded (check --policy / --models): policies: <path>:<code>, …`（`models:` のこともある） | 読めたがスキーマ違反。項目名（固定フィールド）は表示し、利用者が決めるキー名は `<key>`、設定値は表示しない |
| `--task and --input are mutually exclusive` | `--task` と `--input` の併用 |

`plan_task` / `dispatch_task` 側の拒否や安全停止（承認待ち・課金不明・使用量不明など）は、従来の `run` と同じく終了コード 3 です。

## 現時点の制限

- `modifier: plan` / `review`、複数ステップ・分割実行（`separability`）、`ambiguity` の指定には対応していません（従来の `--input` を使ってください）。
- 同じ DB の同時実行数の上限（既定 2）を超える起動は、`TASK_RUN_MISMATCH` ではなく `concurrency-exhausted` で止まります（別の安全判定）。
