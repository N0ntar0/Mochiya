# P0-07 | 入り口と親モデル制御

[計画](../../PHASE0.md) · [一覧](REPORT.md)

## 実施記録

- **判定**: `PARTIAL`（通常チャットの送信前モデル自動ルーティングフックは T3 Code `v0.1.16` に公開APIが存在しないことを確認。初期標準は「明示的 Skill 起動（Phase 1）」＋「明示的 CLI / Workflow 起動（Phase 2〜）」とする）
- **実施日・対象バージョン・前提**:
  - 実施日: 2026-12-18 (JST) / T3 Code `v0.1.16`
- **公開資料のURL・確認日（2026-12-18）**:
  - https://t3.codes/docs/tools （`docs/user/tools.md`）
  - https://t3.codes/docs/outside-agents （`docs/user/outside-agents.md`）
  - https://github.com/pingdotgg/t3code/blob/main/docs/user/composer.md
  - https://github.com/pingdotgg/t3code/blob/main/docs/user/t3-json.md
  - https://github.com/pingdotgg/t3code/blob/main/docs/user/providers-claude.md
  - https://github.com/pingdotgg/t3code/blob/main/docs/user/providers-antigravity.md
  - https://github.com/pingdotgg/t3code/blob/main/docs/user/portable-handoffs.md

## 調査・確認結果

### 1. 通常チャットの送信前フック（Pre-send Routing）の可否

- **判定**: **`UNSUPPORTED`（公開機能なし）**（公式資料 `composer.md`, `tools.md`, `t3-json.md`, `t3 policy settings` 実測で確認）
- T3 Code `v0.1.16` の `settings.json` / `t3.json` / 公開 CLI / MCP に、ユーザーが通常チャットでメッセージを送信する**直前**に外部プログラムへ割り込み、スレッドのプロバイダー・モデルを動的に書き換えてからターンを開始する公開フックは存在しない。
- T3 内部のコンポーザーには自動補完やコンテキスト圧縮の内部処理はあるが、サードパーティ OSS が外部から差し込める公開拡張点ではない（T3 本体改造なしでは実現不可）。
- **結論**: 通常チャットでの完全自動・送信前モデルルーティングは初期要件から外し、**明示起動**を標準入口とする。

### 2. Skill の登録方法とプロバイダー別差異（公式資料 + 実機ディレクトリ確認）

| プロバイダー | グローバル Skill 配置 | プロジェクト Skill 配置 | 明示起動 / 制御 | `disabledSkills` 対応 |
|---|---|---|---|---|
| **Claude** (`claudeAgent`) | `<CLAUDE_CONFIG_DIR>/skills`（実機確認済み: `~/.claude/skills`） | `.claude/skills`（同名時は設定ディレクトリ優先） | `$` で明示起動。`disable-model-invocation` 指定可 | ○ |
| **Codex** (`codex`) | `~/.codex/skills`（実機確認済み） | `.agents/skills` | スキル名参照 | ○ |
| **Antigravity** (`antigravity`) | `~/.gemini/config/skills`, `~/.gemini/antigravity-cli/skills` | `.gemini/skills` → `.agents/skills` → `.agent/skills`（優先順） | スキル自動読込/明示参照 | **×（非対応）**（公式 `tools.md`: 他エージェントは個別非表示不可） |

- 共通配置案: リポジトリ配下に `.agents/skills/mochiya/SKILL.md` を配置しつつ、Claude 向けには `.claude/skills/mochiya` への配置・シンボリックリンク（またはインストーラーによるコピー）を用意することで主要 3 プロバイダーから一貫して利用できる。
- 注意: Skill はプロンプト指示であり強制機構ではない。通常チャットでの自動適用は保証されず、`AGENTS.md` / `CLAUDE.md` に併用ルールを記載してもモデルが従わない可能性が残る。

### 3. 親モデル切替とデッドロック回避

- **実行中ターンの切替制限**: 公式資料 `outside-agents.md` の通り、実行中のターンは現行モデルを維持し、**実行中のプロバイダー変更はブロックされる**。
- **自己待機デッドロックの危険性**: 親エージェントが**自分自身のスレッド**に対して `t3_thread_configure` → `t3_thread_send` → `t3_thread_wait` を呼ぶと、自ターンが終わるまで次ターンが開始されずデッドロック（またはプロバイダー変更拒否）する。
- **安全な切替パターン（検証済み）**:
  1. **外部 Controller 主導（推奨・管理モード）**: Controller（または Workflow）が `t3 thread show --json` でスレッドがアイドル状態（`status: completed|idle`, `activeRunId: null`, `pendingRequestCount: 0`）であることを確認した上で、チェックポイント要約を保存 → `t3 thread configure` で次モデル/プロバイダーを設定 → `t3 thread send --wait` で次ターンを起動する（P0-02 で同一/クロスプロバイダーともに実測成功）。
  2. **対話モード（Skill 経由）**: 親モデル自身のプロバイダーを自ターン内で切り替えようとせず、「サブタスクを `delegate_task` で適格モデルへ委譲する」か、「チェックポイントを出力してターンを終了し、ユーザーまたは外部 CLI に次モデルの切替・続行を委ねる」。

## 制約・推奨方式・代替方式・後続Issue

- **制約**: 通常チャット送信前の透過的モデル自動切替は T3 `v0.1.16` の公開 API では不可。
- **推奨方式**:
  - **Phase 1（対話・助言モード）**: 明示的 Skill 起動（`$mochiya` 等）＋既存 `delegate_task` 活用。
  - **Phase 2〜3（管理・自律モード）**: 明示的 CLI 起動（`mochiya run ...`）または `t3 workflow start` を入口とし、外部 Controller が初回モデル選定・アイドル確認・モデル切替を一貫制御する。
- **代替方式**: T3 本体に将来的に公開 pre-send hook / extensions API が追加された場合は再評価し、アダプター層のみ拡張する。
- **後続Issue**: AO-006, AO-009, AO-011
