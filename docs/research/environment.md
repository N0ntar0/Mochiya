# P0-01 | 実行環境インベントリ

[計画](../../PHASE0.md) · [一覧](REPORT.md)

## 実施記録

- **判定**: `PASS`（WSL2 実機環境は特定完了。Windows ネイティブ・macOS の実機動作は未検証のためクロスプラットフォーム設計の抽象化境界を整理）
- **実施日・対象バージョン・前提**:
  - 実施日: 2026-12-18 (JST)
  - 対象 T3 Code バージョン: `v0.1.16`（Windows デスクトップ版 `T3 Code (Beta).exe` + WSL2 ランタイム `t3 v0.1.16`）
  - 上流 main ブランチとの差異: 実機は `v0.1.16` リリース版。公式ドキュメント（`pingdotgg/t3code` main）と CLI サブコマンド・設定キー（`workflowsEnabled`, `mcpGatewayEnabled`, `usageLimitSources` 等）は一致するが、詳細仕様は実機 `--help` を優先した。
- **公開資料のURL・確認日（2026-12-18）**:
  - https://t3.codes/docs/cli （`docs/user/cli.md`）
  - https://t3.codes/docs/tools （`docs/user/tools.md`）
  - https://t3.codes/docs/permission-modes （`docs/user/permission-modes.md`）
  - https://github.com/pingdotgg/t3code/blob/main/docs/user/providers-claude.md
  - https://github.com/pingdotgg/t3code/blob/main/docs/user/providers-codex.md
  - https://github.com/pingdotgg/t3code/blob/main/docs/user/providers-antigravity.md

## 実測結果（機密・個人情報除去済み）

### 1. ホスト・ランタイム構成

| 項目 | 実測値 | 根拠 |
|---|---|---|
| OS / カーネル | Ubuntu 24.04.2 LTS on WSL2 (`5.15.167.4-microsoft-standard-WSL2`, x86_64) | 実測 |
| ホスト GUI | Windows 側 `T3 Code (Beta).exe` が WSL2 ランタイムを起動・接続 | 実測 |
| T3 サーバー | `t3` プロセスが WSL2 内で稼働（`host: 0.0.0.0`, `port: 3774`, `serverVersion: 0.1.16`, `/api/health -> 200`） | 実測 |
| T3 ホーム | `~/.t3`（`userdata/`, `caches/`, `worktrees/`, `wsl-runtime/`, `tools/`） | 実測 |
| T3 CLI 実体 | `~/.t3/wsl-runtime/sha256-<hash>/t3`（**Linux `$PATH` には未登録**） | 実測 |
| Node.js / npm / pnpm | Node `v24.22.1`（`node:sqlite`・TS 型除去ネイティブ対応）, npm `11.19.1`, pnpm `11.7.0` | 実測 |
| Git / GitHub CLI | git `2.56.0`, `gh` 導入済み、`sqlite3` CLI 未導入（Node 組み込み `node:sqlite` で代替可） | 実測 |
| 対象リポジトリ状態 | `<repo>` は WSL2 Linux ファイルシステム上に配置（未 `git init`、Windows からの展開に伴う `:Zone.Identifier` が 21 件存在） | 実測 |
| Labs / MCP 設定 | `workflowsEnabled: false`, `mcpGatewayEnabled: false`, `usageLimitSources: {}`, `defaultRuntimeMode: "full-access"` | 実測 |
| 親スレッド環境 | `providerInstanceId: "antigravity"`, `model: "gemini-4-neon"`, `thought_level: "high"`, `runtimeMode: "full-access"` | 実測 |

### 2. プロバイダー CLI と認証・課金経路（WSL2 内実測）

| Provider Instance | CLI / 版 | インストール位置 | 認証状態・課金種別 | 有効モデル数 | 根拠 |
|---|---|---|---|---|---|
| `claudeAgent` (Claude) | `claude` `2.1.310` | `~/.local/bin/claude` | `loggedIn: true`, `authMethod: claude.ai`, `apiProvider: firstParty`, `subscriptionType: max`（環境変数に `ANTHROPIC_API_KEY` なし） | 13（既定: `claude-opus-5-5`） | 実測 |
| `codex` (Codex) | `codex-cli` `0.178.0` | `~/.npm-global/bin/codex` | `Logged in using ChatGPT` / `ChatGPT Plus Subscription`（`planType: plus`, `credits.balance: "0"`） | 9（既定: `gpt-6.3-astra`） | 実測 |
| `antigravity` (Antigravity) | `agy` `1.6.0` | `~/.local/bin/agy` | `oauth-personal` / `Google account`（個人プラン正式名称は CLI 出力からは未取得） | 7（既定: `gemini-4-neon`） | 実測 |
| その他 (`cursor`, `opencode`, `fx`, `kiro`, `muse`, `pi`) | — | — | 無効（`Provider instance is disabled.`） | — | 実測 |

> **重要な実測**: `antigravity` 配下にも `claude-opus-5-5` / `claude-sonnet-5-5` が存在するが、これは Antigravity の 3P 枠（`Claude and GPT models`）であり、`claudeAgent` の Claude Max 枠とは別プール。モデルID単独ではなく必ず `(providerInstanceId, model)` の組で識別する必要がある。

### 3. WSL2 / Windows 相互運用性とクロスプラットフォーム設計への含意

Mochiya はクロスプラットフォーム OSS（Linux / Windows ネイティブ / macOS）として設計し、WSL2 を必須要件にしない。WSL2 実測で判明した OS 依存ポイントと抽象化要件は以下の通り。

| 観点 | WSL2 での実測事実 | クロスプラットフォーム抽象化方針（Phase 2〜） |
|---|---|---|
| **バイナリ探索・パス解決** | `t3` は `$PATH` になく `~/.t3/wsl-runtime/sha256-<hash>/t3` に配置。Windows 側 `PATH` 31 件が WSL `$PATH` に混入（例: `/mnt/c/.../antigravity` と Linux `~/.local/bin/agy` が併存）。 | `BinaryResolver` を OS 別に抽象化：`MOCHIYA_T3_BIN` 明示 → `PATH`（Windows は `t3.exe` / `.cmd`）→ プラットフォーム既定探索（WSL のみ `~/.t3/wsl-runtime/*/t3`）。`path.posix` / `path.normalize` でリポジトリ相対パスを正規化。 |
| **プロセス管理** | `t3`, `claude`, `codex`, `agy` すべて Linux ネイティブバイナリとして WSL 内で起動。T3 スレッド内から起動すると `T3CODE_THREAD_ID`, `T3CODE_DESKTOP_HOST_SCOPE` 等の環境変数が継承される。 | `ProcessRunner` 抽象で `spawn(..., { shell: false })` を基本とし（Windows の `.cmd` shim 起動時のみ最小限のラッパー対応・要 Windows 実機検証）、隔離起動時は `T3CODE_*` 環境変数をサニタイズ。 |
| **認証境界** | 各 CLI の認証は WSL Linux 側（`~/.claude`, `~/.codex`, Antigravity ローカル認証）で完結し、Windows 側資格情報への直接参照は不要。 | Mochiya は認証ファイルを一切読まず、各公式 CLI のログイン状態・サブコマンドのみに委ねる（OS 固有の Keychain / DPAPI / ファイル保存差異を隠蔽）。 |
| **Windows 相互運用ノイズ** | Windows からコピーしたファイルに NTFS ADS 由来の `*:Zone.Identifier` が残存（本作業ディレクトリで 21 件）。 | Git 操作・差分検証時に `Zone.Identifier` 等の OS メタデータや改行コード（CRLF/LF）の誤検知を防ぐ設定・ドキュメントを用意。 |
| **サーバー接続** | Windows Desktop が WSL2 内 `127.0.0.1:3774` の T3 サーバーへ接続。CLI は `<t3-home>/userdata/server-runtime.json` を参照して自動発見する。 | `T3_HOME` / `--base-dir` を明示指定可能にし、Windows ネイティブ・macOS・Linux それぞれの既定データディレクトリへ透過対応。 |

### 4. 主要 `t3` CLI コマンド仕様（実機 `v0.1.16` `--help` 実測）

- トップレベル: `serve`, `app`, `pair`, `auth`, `environment`, `browser`, `project`, `thread`, `feedback`, `workflow`, `up`, `status`, `service`, `update`, `install`, `uninstall`, `theme`, `trace`, `doctor`, `policy`, `triage`, `connect`
- `t3 thread`: `list`, `start`, `send`, `show`, `configure`
  - 注意: `t3 thread list` は位置引数 `.` を受け付けず `--project <id|path>`（既定は cwd）と `--json` を取る。
- `t3 workflow`: `start`, `list`, `show`, `resume`, `cancel`, `signal`, `withdraw`, `questions`, `hooks`, `store`
- `t3 project`: `add`, `remove`, `rename`（`--json` フラグなし）
- **不在コマンド（実測確認）**: `t3 models`, `t3 usage`, `t3 quota` に相当するサブコマンドは存在しない。

### 5. モデルカタログサンプル（実測スナップショット・匿名化済み）

実機 `orchestrator_capabilities` および `~/.t3/caches/{claudeAgent,codex,antigravity}.json` から確認した構造サンプル（実運用時は動的取得または設定ファイルから読み込み、ハードコードしない）。

```yaml
providers:
  claudeAgent:
    authType: subscription # Claude Max Subscription (verified via claude auth status)
    models:
      - id: claude-opus-5-5
        options: { effort: [low, medium, high, xhigh, max, ultrathink], ultracode: boolean, fastMode: boolean }
      - id: claude-sonnet-5-5
        options: { effort: [low, medium, high, xhigh, max, ultrathink], ultracode: boolean }
      - id: claude-haiku-5-5
        options: { effort: [low, medium, high, xhigh, max, ultrathink], ultracode: boolean }
  codex:
    authType: subscription # ChatGPT Plus Subscription (verified via codex login status + app-server)
    models:
      - id: gpt-6.3-astra
        options: { reasoningEffort: [low, medium, high, xhigh, max, ultra, persistent], serviceTier: [default, priority] }
      - id: gpt-6-luna
        options: { reasoningEffort: [low, medium, high, xhigh, max], serviceTier: [default, priority] }
  antigravity:
    authType: subscription # Google account oauth-personal (plan tier name unconfirmed via CLI)
    pools:
      - id: antigravity:gemini
        models: [gemini-4-neon, gemini-4-carbon, gemini-4-hydrogen]
        options: { thought_level: [low, medium, high, xhigh] }
      - id: antigravity:3p # Separate from claudeAgent Claude Max pool!
        models: [claude-opus-5-5, claude-sonnet-5-5]
        options: { thought_level: [low, medium, high] }
```

## 制約・再検証条件・後続Issue

- **制約**: Windows ネイティブおよび macOS での実機検証は未実施（推定箇所は `poc/t3-thread-cli/t3-cli-adapter.ts` にモックテストのみ）。WSL2 で T3 更新時に `wsl-runtime/sha256-*` が複数世代残る挙動は未確認。
- **推奨経路**: `MOCHIYA_T3_BIN` → `PATH` → OS 別フォールバックの `BinaryResolver` を実装し、起動時 `doctor` で解決パスと版を診断する。
- **後続Issue**: AO-002, AO-009, AO-014
