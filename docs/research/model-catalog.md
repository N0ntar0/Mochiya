# P0-03 | モデル・権限カタログ

[計画](../../PHASE0.md) · [一覧](REPORT.md)

## 実施記録

- **判定**: `PARTIAL`（T3 内部 MCP `orchestrator_capabilities` からは構造化取得可能だが、ホスト CLI `t3` にはモデル・権限一覧コマンドが存在しない。外部 Controller からは「外部 MCP / 手動カタログ + 起動時検証」の併用が必要）
- **実施日・対象バージョン・前提**:
  - 実施日: 2026-12-18 (JST) / T3 Code `v0.1.16`
- **公開資料のURL・確認日（2026-12-18）**:
  - https://t3.codes/docs/outside-agents （`docs/user/outside-agents.md`）
  - https://t3.codes/docs/permission-modes （`docs/user/permission-modes.md`）
  - https://t3.codes/docs/cli （`docs/user/cli.md`）

## 実測・公式資料による比較（T3 内 vs 外部 MCP vs ホスト CLI）

| 取得対象 | T3 内部エージェント MCP (`t3-code`) | 外部エージェント MCP (`/mcp` OAuth) | ホスト CLI (`t3`) |
|---|---|---|---|
| プロバイダー・モデル・オプション一覧 | **取得可**（実測: `orchestrator_capabilities` で `providerInstanceId`, `driverKind`, `models[].id`, `options[]`, `canRunChildTask`, `constraints` を返却。ただし省略分あり `omittedModels`、`search` で検索可） | **取得可**（公式資料 `outside-agents.md`: Read only 以上で providers/models 参照可。実機は OAuth 未接続のため未実測） | **不可**（実測: `t3 models` / `t3 providers` サブコマンドなし。`t3 thread configure --json` は指定スレッドの現在値のみ） |
| 認証種別・課金区分（Subscription vs Paid API） | **不可**（`orchestrator_capabilities` には含まれない） | **不可**（同左） | **不可**（各プロバイダー CLI 側で個別確認が必要: `claude auth status --json`, `codex login status` / `account/rateLimits/read`, `agy usage --json`） |
| 権限モード (`runtimeMode`) 読取 | **取得可**（`orchestrator_capabilities`, `t3_thread_configure`） | **取得可**（`t3_thread_configure`, `t3_thread_read`） | **読取のみ可**（`t3 thread show --json` の `runtimeMode`） |
| 権限モード (`runtimeMode`) 指定 | **指定可**（`delegate_task`, `t3_thread_launch`；親の権限超過は拒否） | **指定可**（`t3_thread_launch`；OAuth 付与権限上限でキャップ） | **不可**（`t3 thread start/configure` に `--runtime-mode` フラグなし） |
| スレッド委譲 (`delegate_task`) | **利用可**（実測確認） | **利用不可**（公式資料: T3 内部スレッド専用。外部は `t3_thread_launch` を使用） | **利用不可**（`t3 thread start` でトップレベルスレッド起動） |
| スレッド操作 (`t3_thread_*`) | **利用可**（`launch`, `send`, `read`, `wait`, `list`, `configure`, `interrupt`, `organize`, `update`, `search`） | **利用可**（OAuth 権限範囲内） | **一部可**（`start`, `send`, `show`, `configure`, `list`；`interrupt`/`cancel` は CLI になし） |
| ワークフロー操作 | `t3_workflow_stop` のみ確認 | Full access OAuth で管理可（公式資料） | **利用可**（`t3 workflow start/list/show/resume/cancel/signal/withdraw/questions/hooks/store`） |

## ローカルキャッシュに関する補足（参考・非公開構造）

- `<t3-home>/caches/{codex,claudeAgent,antigravity}.json` には全モデル一覧（`omittedModels` 含む: Codex 9 件、Claude 13 件、Antigravity 7 件）と `auth.{status, type, label}` が保存されていることを実測確認した。
- **ただし非文書化の内部キャッシュ**であるため、Mochiya コアの必須依存にはしない。補助的な診断（`mochiya doctor`）候補に留め、採用する場合は版差異耐性（スキーマ検証失敗時は安全にフォールバック）と明示オプトインを条件とする。

## 実測で確認した主要スキーマ要点

1. **`orchestrator_capabilities`（内部 MCP 実測）**:
   - 返却トップレベル: `parentThreadId`, `inheritedProviderInstanceId`, `inheritedModel`, `inheritedOptions`, `runtimeMode`, `interactionMode`, `providers[]`, `features`
   - `features`: `appOwnedSubagents: true`, `asyncPolling: true`, `cancellation: true`, `batchThreadCreation: true`, `threadManagement: true`, `incrementalThreadRead: true`, `scheduledTasks: true`, `maxBatchThreads: 20`
   - オプション ID のプロバイダー差異（実測）:
     - `claudeAgent`: `effort` (`low|medium|high|xhigh|max|ultrathink`), `ultracode` (bool), `fastMode` (bool)
     - `codex`: `reasoningEffort` (`low|medium|high|xhigh|max|ultra|persistent`), `serviceTier` (`default|priority`), `cyberAccessProgram` (`standard`)
     - `antigravity`: `thought_level` (`low|medium|high|xhigh`)
2. **`t3 thread configure` のモデル未検証問題（P0-02 実測）**:
   - 存在しないモデル slug でも `configure` は exit 0 となるため、Mochiya カタログで事前検証しない限り送信時まで失敗に気づけない。

## 課金経路の判定ルール

- 課金経路が不明（`unknown`）なモデル／プロバイダーは**自動候補から無条件除外**する（`poc/t3-thread-cli/t3-cli-adapter.test.ts` および `poc/quota-and-budget/quota-engine.test.ts` で検証済み）。
- プロバイダー別の課金種別確認経路:
  - `claudeAgent`: `claude auth status --json`（`authMethod: "claude.ai"`, `subscriptionType`）＋ `stream-json` `init.apiKeySource === "none"` でサブスク利用を確認。API キー設定時は `paid-api` 扱い。
  - `codex`: `codex login status`（`Logged in using ChatGPT`）＋ `codex app-server` `account/rateLimits/read` の `planType`・`credits` で確認。
  - `antigravity`: `agy usage --json` が成功すれば Google アカウント枠と判定（API キー利用時は `agy usage` 非対応と公式資料に記載）。

## 制約・推奨方式・代替方式・後続Issue

- **制約**: ホスト CLI 単体ではモデル一覧・選択肢・課金区分を取得できない。
- **推奨方式**: 「YAML モデルカタログ（ユーザー設定＋実機スキャン生成） + 起動時検証（`mochiya doctor` で各プロバイダー CLI の認証・利用可能モデルを照合）」。T3 内部スキル経路では `orchestrator_capabilities` を正本とし、外部 Controller 経路ではカタログ＋外部 MCP（有効時）を併用する。
- **代替方式**: OAuth 経由の外部 MCP (`/mcp`) を接続して `orchestrator_capabilities` を動的取得する（ただし OAuth 認可の初期設定が必要）。
- **後続Issue**: AO-002, AO-005, AO-009
