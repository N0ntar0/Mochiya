# ADR 001 | T3 Code統合方式

- **状態**: 採用（Phase 0 決定版・GPT-6.3 Astra High 独立レビュー反映済み）
- **決定日**: 2026-12-18 (JST)
- **対象バージョン**: T3 Code `v0.1.16` / Node.js `v24.22.1` (TypeScript)
- **根拠**: P0-01〜P0-10（[判定一覧](../research/REPORT.md), [利用条件](../research/providers.md), [委譲確認票](../research/dispatch.md)）

## 候補比較

| 候補 | 公開インターフェース | 入口・親モデル切替 | 枠の強制範囲 | 復旧・重複防止 | 採否と理由 |
|---|---|---|---|---|---|
| **Workflows + Controller** | `t3 workflow` CLI / `T3.*` グローバル (`step`, `agent`, `ask`, `within`, `store`)。Labs 機能で既定 OFF (`workflowsEnabled: false`) | 明示的 `t3 workflow start` / トリガー起動。`agent` step ごとに `model` 指定可 | Controller CLI 呼出し（104–114 ms）＋ `within(pool)` で並列・予算を強制可能（迂回操作は不可） | **最高**。サーバー再起動耐性、`--key` 冪等、`paused`/`resume` を実測確認。ただしキャンセル済 run への `signal` は無言保留、ACP 失敗時に上流 #48702 の懸念 | **Phase 3 オプション実行基盤として採用**。Labs OFF 環境や非 T3 基盤でも動かすためコアを依存させない |
| **外部 Controller + 公開 CLI / MCP** | ホスト CLI (`t3 thread start/send/show/configure/list`) ＋ 任意で外部 MCP (`/mcp` OAuth) ＋ Mochiya ローカル stdio MCP | 明示的 `mochiya` CLI または Skill→Mochiya MCP 起動。外部主導のアイドル確認→`configure`→`send` で同一/クロスプロバイダー切替を実測済み（通常チャット送信前フックは非対応） | **管理経路内はプログラム強制可**（SQLite `BEGIN IMMEDIATE` 原子予約・共有プール重複排除・課金/unknown 遮断・worktree 統合前スコープ検査）。CLI からは `runtimeMode` 指定不可（外部 MCP で補完） | **高**。SQLite `dispatch_intents` outbox/照合で応答喪失・再起動後の重複起動を防止。CLI に `interrupt` がないため中断は MCP 併用または制約明示 | **Phase 2 主軸アーキテクチャとして採用**。既定 T3 (`workflowsEnabled: false`) で即動作し、クロスプラットフォーム・他基盤拡張に最適 |
| **Skill + 手動補助** | `SKILL.md`（`.agents/skills/` + `.claude/skills/`）＋ T3 内部 `orchestrator_capabilities` / `delegate_task` | 通常スレッドから `$mochiya` 等で明示起動。親スレッド自ターン中のプロバイダー変更不可、委譲またはチェックポイント終了で対応 | **強制力なし（助言のみ）**。子の再委譲禁止・予算遵守もプロンプト指示に留まる | 手動チェックポイント・タスクパケットのみ | **Phase 1 MVP として採用**。強制力なしと明示した上で最小コストで実用開始し、Phase 2 で Controller MCP を接続する |
| **T3 本体修正** | 非公開内部 API / フォーク | 送信前フック等も理論上可 | 高 | 独自保守が必要 | **不採用（保留）**。T3 非改造原則と保守コストの観点から選択しない |

## 決定と適用条件

### 1. 採用方式（段階的ハイブリッド構成）と移行条件

1. **Phase 1（Skill MVP / 助言モード）**:
   - リポジトリおよびグローバルへ配置する `SKILL.md`・設定テンプレート・タスクパケット規約で、単体／委譲の判断と既存 `delegate_task` の適切な利用を補助する。
   - **制約明示**: 予算予約・並列上限・再委譲禁止のプログラム強制は未実装（助言のみ）であることを利用者に明示する。
2. **Phase 2（外部 Controller + ローカル stdio MCP + T3 CLI Adapter / 管理モード主軸）**:
   - T3 非依存の TypeScript コア（Task Analyzer 契約・Router・Quota Manager・SQLite 原子予約・State Machine・Outbox 復旧・Quality Gate）を構築する。
   - `t3` ホスト CLI（`T3ThreadAdapter`）と Mochiya ローカル stdio MCP サーバーを提供し、`mochiya run` / `mochiya plan --dry-run` / `mochiya doctor` から管理実行する。
   - 権限モード指定 (`runtimeMode`) やスレッド強制中断 (`t3_thread_interrupt`) が必要な要件では、外部 MCP (`/mcp` OAuth) アダプターを追加接続する。
3. **Phase 3（T3 Workflows 耐久ランナー連携 / オプション）**:
   - ユーザーが明示的に Labs Workflows (`workflowsEnabled: true`) を有効化した環境向けに、`~/.t3/workflows/` から Mochiya Controller CLI を `step` 内で呼び出す薄いアダプター（`within(pool)`・`ask` 承認・再起動耐性）を提供する。
4. **代替案への移行条件**:
   - T3 Code に公式の「モデル一覧 CLI (`t3 models`)」「使用枠読取 API」「送信前ルーティングフック」「子スレッドの `delegate_task` 無効化オプション」が追加された場合は、コアを変更せず `src/adapters/t3/` のみ更新して取り込む。
   - Claude `/usage` の未文書化 JSON 形式が将来の CLI 更新で破壊された場合は、自動的に `unknown` 縮退＋ターン付随 `rate_limit_event`／手動入力へ切り替える。

### 2. 機能別ステータス（`verified / proposed / unsupported / blocked`）

| ステータス | 機能 | 根拠 |
|---|---|---|
| `verified` | T3 内部 `delegate_task` クロスプロバイダー委譲・完了通知 | P0-06（Sonnet/Opus/Astra 計 4 件実測） |
| `verified` | `t3 thread` CLI 起動・JSON 状態取得・`--output-schema`・同一/クロスプロバイダー切替と文脈保持 | P0-02（隔離 repo 実測 + 13 テスト PASS） |
| `verified` | Antigravity (`agy usage --json`)・Codex (`codex app-server` `account/rateLimits/read`)・Claude (`claude -p "/usage"` + `auth status`) の 0 トークン枠取得（取得経路の実測） | P0-04（実測。ただし UI 比較未実施・Claude JSON 未文書化） |
| `verified` | T3 Workflows 隔離サーバーでのコード step・外部 CLI 連携・`within`・`ask`・`cancel`・`resume`・再起動耐性 | P0-05（隔離サーバー実測。ただし `T3.agent` 実課金・timeout・webhook は未実測） |
| `proposed` | SQLite 予算予約・共有プール・プラン縮小・復旧・worktree 統合・秘匿値伏せ字化の本番強制エンジン（Phase 0 PoC で 48/48 テスト通過したが、独立レビューで HIGH 欠陥 7 件を検出したため Phase 2 必須修正ゲート通過後に `verified` 昇格） | P0-04 / P0-06 / P0-08 / P0-09（[dispatch.md](../research/dispatch.md)） |
| `proposed` | バックエンド中立なコア分離（`AgentRunner` / `QuotaSource` / `Storage` 契約の完全隔離）、Mochiya ローカル stdio MCP、外部 T3 MCP (`/mcp` OAuth)、`usageLimitSources` 逆表示連携 | P0-03 / P0-04 / P0-10（Phase 2〜3 実装対象） |
| `proposed` | Windows ネイティブ・macOS 実機検証（OS 抽象化設計とモックのみ実施済み。空白パス・Windows `.cmd` 対応含む） | P0-01（WSL2 実測のみ） |
| `unsupported` | 通常チャット送信前の透過的モデル自動切替（Pre-send hook） | P0-07（T3 `v0.1.16` 公開 API なし） |
| `unsupported` | 子スレッド再委譲 (`delegate_task`) およびプロバイダーネイティブサブエージェントのプログラム遮断 | P0-06 / P0-09（子へのツール露出を実測） |
| `unsupported` | UI 直接送信・他アプリによる枠外消費の事前ブロック | P0-09（観測ドリフト補正で対応） |
| `blocked` | T3 本体改造、ライブサーバーの Labs 設定無断変更、リモート GitHub 作成・npm 公開・課金経路自動移行 | 制約により明示承認が必要 |

### 3. 利用条件・残量が不明な場合の縮退動作

- 残量 `null`、鮮度超過（既定 300 秒超）、`resetsAt` 経過後の未再取得、異常値（0–100 範囲外）はすべて `unknown` と扱い、**決して残量 100% とみなさない**。
- 課金区分が `unknown` または `paid-api`（`allowPaidApi: false` 時）の経路はハードフィルタで除外し、自動フェイルオーバーを行わず作業状態を保持して `PAUSED` とする。
- 利用規約上、サードパーティ製品からの無人自動実行が未確認のサブスクリプション経路は、公開 OSS 版では既定で「ユーザー明示起動のローカル対話／補助モード」に限定する。

### 4. T3 依存箇所・クロスプラットフォーム抽象化・実測性能

- **境界分離（Phase 2 で確立する設計目標）**: コア（`src/core/`, `src/storage/`）は `AgentRunner`, `QuotaSource`, `Storage`, `BinaryResolver`, `ProcessRunner` のバックエンド中立契約のみに依存し、T3 固有実装を `src/adapters/t3/`、各プロバイダー CLI 実装を `src/adapters/{claude,codex,antigravity}/` に隔離する（Phase 0 PoC にはプロバイダーID埋込や SQLite 直接所有が残るため Phase 2 で完全分離する）。
- **クロスプラットフォーム OSS 要件**: 主開発環境は WSL2 Ubuntu とするが、**WSL を動作要件にしない**。Linux・Windows ネイティブ・macOS で動作するよう、`BinaryResolver`（`MOCHIYA_T3_BIN` → `PATH` → OS 別フォールバック）、`ProcessRunner`（`shell: false` 基調・Windows `.cmd` shim 対応）、`fileURLToPath()` / 空白パス対応、`path` 正規化、および認証ファイル非参照（公式 CLI 委譲）で OS 差異を隔離し、Phase 2 前に 3 OS CI を整備する。
- **Node.js / SQLite 互換性**: Node v24 の組み込み `node:sqlite` は公式ドキュメント上 Release Candidate 位置づけであるため、対応 Node LTS 版を `engines` で明示固定し、必要時に代替ドライバへ差し替え可能な `Storage` 境界を維持する。
- **性能実測（Ubuntu 24.04.2 LTS WSL2 / Node `v24.22.1`）**:
  - コア内部判定（SQLite 予約含む）: **2.7〜3.1 ms**
  - Node CLI 起動＋内部判定: **104〜114 ms**
  - `t3 --version`: 平均 **38 ms**（5 回） / `t3 thread list --json`: 平均 **503 ms**（5 回）
  - クォータ取得 CLI: Codex **0.7〜2.2 s** / Antigravity **3.6〜3.8 s** / Claude `/usage` **5.9〜8.0 s**（各 2 回）
  - 初期版は TypeScript / Node.js LTS + 組み込み `node:sqlite` で完結させ、Rust 化は現段階で採用しない（将来課題が生じた場合のみ別 ADR で比較）。

### 5. 配布候補・ライセンス・公開前確認事項（AO-015）

- **CLI 名**: `mochiya`（仮称、未登録）
- **npm 配布名候補**: 第一候補 `mochiya`、代案 `@mochiya-ai/cli`（既存の第三者スコープ `@mochiya` は使用しない）。内部パッケージは `private`。
- **OSS ライセンス候補**: 第一候補 `Apache-2.0`、次点 `MIT`。
- **Phase 0 での非実施事項**: 名称取得、商標調査、npm スコープ登録、GitHub リポジトリ作成・push・公開は一切行っていない。
- **公開前必須チェック（AO-015）**: パッケージ名・商標衝突確認、依存ライセンス・NOTICE 整備、`LOCAL_RUN.md` / 実機パス / アカウント情報 / 私的ログの非混入検査、未確認無人実行経路の既定無効確認。

### 6. Phase 1 で許容する範囲・保留事項・再評価条件

- **Phase 1 で許容**: 明示的 Skill 起動（強制力なしと明記）、タスク分析・実行モード判定指針、タスクパケット標準化、既存 `delegate_task` の安全な運用テンプレート。
- **Phase 2 以降へ保留**: SQLite 予算予約のプログラム強制、外部 Controller / MCP サーバー、自動フェイルオーバー、並列 worktree 統合自動化、T3 Workflows 連携、Windows ネイティブ / macOS 実機テスト。
- **再評価条件**: T3 Code のメジャー更新、Claude `/usage` JSON 出力変更、Codex `app-server` 仕様変更、または公式 pre-send hook / quota read API の登場時に本 ADR を再評価する。
