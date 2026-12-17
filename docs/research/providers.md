# 実行経路と利用条件

プロバイダー・認証方式・起動経路・対話/無人ごとに整理する。個人の識別子、メールアドレス、アカウントID、認証値、絶対ホームパスは一切記録しない。技術的可否（実機動作）と公式規約上の利用条件を別列で区別する。

| 経路（Provider / 認証 / 起動 / 形態） | 実機版・動作（技術的可否） | 公式根拠URL・確認日（2026-12-18） | 利用条件（規約上の整理） | 枠の取得元・共有範囲・鮮度 | 公開版で許可する範囲 |
|---|---|---|---|---|---|
| **Claude (`claudeAgent`)** / Claude サブスク OAuth (`claude.ai`, Max) / T3 Code 経由・対話 & 委譲 | `claude 2.1.310` (WSL2)。T3 内部 `delegate_task`・ホスト CLI `t3 thread` ともに動作実測済み | https://code.claude.com/docs/en/legal-and-compliance , https://github.com/pingdotgg/t3code/blob/main/docs/user/providers-claude.md | 利用者本人が認証した未改変の公式 Claude Code 実行と、第三者による認証情報の抽出・仲介・再配布は明確に区別される。OAuth トークンの抽出や非公式ハーネス／プロキシ流用は禁止。商用・常時無人バックエンドは API キー利用が前提 | `claude -p --output-format stream-json --verbose "/usage"`（0トークン、6–8s、未文書化JSON）＋ `claude auth status --json`＋ターン時 `rate_limit_event`。共有範囲: `session` (5h) + `weekly_all` (7d) + 一部モデル `weekly_scoped`（Antigravity 3P とは別プール）。鮮度上限 300s / 最小間隔 60s | **利用者が明示起動するローカル対話・補助経路のみ許可**（未改変の公式 `claude` CLI 認証に委譲、トークン非抽出）。未確認の無人自動実行は既定無効 |
| **Claude (`claudeAgent`)** / Anthropic API キー (`ANTHROPIC_API_KEY`) / ヘッドレス・無人 | 本実機では未設定（モック検証のみ） | https://code.claude.com/docs/en/legal-and-compliance | 従量課金 API。ヘッドレス・自動化用途に公式対応。**ただし追加課金発生** | 契約枠残量APIなし（組織管理者キーのみ `/v1/organizations/rate_limits`）。実残量不明のためサブスク枠と分離 | **`allowPaidApi: false` により既定無効**（ユーザーの明示許可・上限設定時のみ有効化） |
| **Codex (`codex`)** / ChatGPT サブスクログイン (Plus) / T3 Code 経由・対話 & 委譲 | `codex-cli 0.178.0` (WSL2)。`t3 thread configure/send`（クロス切替）および `codex app-server --stdio` 動作実測済み | https://help.openai.com/en/articles/11369540-using-codex-with-your-chatgpt-plan , https://github.com/pingdotgg/t3code/blob/main/docs/user/providers-codex.md | ChatGPT プランでの Codex 利用条件および共有枠はプラン・利用形態に依存する（公式ヘルプ参照）。重い連続ヘッドレス／CI 自動化には API キー利用が推奨される | `codex app-server --stdio` JSON-RPC `account/rateLimits/read`（0トークン、0.7–2.2s）。`primary` (5h) + `secondary` (7d) + `rateLimitsByLimitId` + `planType` + `credits`。鮮度上限 300s / 最小間隔 60s | **利用者が明示起動するローカル対話・補助経路のみ許可**（公式 `codex` CLI ログインに委譲）。未確認の無人ループは既定無効 |
| **Codex (`codex`)** / OpenAI API キー / ヘッドレス・無人 | 本実機では未設定（モック検証のみ） | https://help.openai.com/en/articles/11369540-using-codex-with-your-chatgpt-plan | 従量課金 API。CI/ヘッドレス向け。**追加課金発生** | 契約枠とは別（API クレジット） | **`allowPaidApi: false` により既定無効** |
| **Antigravity (`antigravity`)** / Google アカウント (`oauth-personal`) / T3 Code ACP 経由・対話 | `agy 1.6.0` (WSL2)。親スレッド実行・`agy usage --json` 動作実測済み（個人プラン正式名称は CLI から未確認） | https://antigravity.google/docs/plans , https://github.com/pingdotgg/t3code/blob/main/docs/user/providers-antigravity.md | Google Terms of Service（個人）または Google Cloud / Enterprise Terms（法人）。上限回避プロキシや非公式ラッパー流用は禁止。AI クレジット超過利用 (`useG1Credits`) は設定次第で消費 | `agy usage --json`（0トークン、3.6–3.8s）。`Gemini Models` 群と `Claude and GPT models`（3P 群）の **2 独立プール**、各 `5h` / `weekly`。別環境の同一 Google アカウントは自動重複排除されない（T3 公式 `usage.md`）。鮮度上限 300s / 最小間隔 60s | **利用者が明示起動するローカル対話・補助経路のみ許可**（公式 `agy` CLI 認証に委譲）。3P 枠は `claudeAgent` 枠と厳密分離 |
| **Antigravity (`antigravity`)** / Gemini API Key / Vertex AI | 本実機では未設定（未検証） | https://github.com/pingdotgg/t3code/blob/main/docs/user/providers-antigravity.md | API 従量課金。`agy usage` は利用不可（公式資料） | 取得不可（`unknown`） | **`allowPaidApi: false` により既定無効** |
| **未認証・無効プロバイダー** (`cursor`, `opencode`, `fx`, `kiro`, `muse`, `pi`) | 実機で無効（`Provider instance is disabled.`） | T3 Code `docs/user/providers-*.md` | 個別未確認 | 未検証（`unknown`） | **自動実行無効** |

> **公開 OSS 配布原則（REQUIREMENTS §1.2 / §16）**: 技術的に CLI 実行できることと、規約上サードパーティ製品からの無人自動実行が許可されることを明確に分離する。Mochiya は認証情報の抽出・プロキシ・上限回避アカウント切替を行わず、未確認・課金不明な経路は既定で無効とする。

## P0-04 / 08 / 09 の模擬試験

以下 3 スイートで合計 **48 / 48 PASS**（2026-12-18 実測、独立レビューでも再実行確認済み）:
- `poc/quota-and-budget/quota-engine.test.ts`（31 件）
- `poc/t3-thread-cli/t3-cli-adapter.test.ts`（13 件）
- `poc/worktree-and-recovery/worktree-and-recovery.test.ts`（4 件）

※ 独立レビューで検出された境界反例（`plan-change-pending` 中の `claimLaunch` 迂回、負値消費予測、scoped のみ Claude 報告、`not-started` 再開、Bearer トークン残留等）は [dispatch.md](dispatch.md) に記録し、Phase 2 必須回帰テスト対象とした。

| 入力 | 期待する動作 | 実測結果（モック / SQLite 試験） |
|---|---|---|
| 残量 `null`・期限切れ・鮮度切れ・リセット直後・範囲外異常値 | 再取得を要求。確認できるまで満額（100%）扱いせず予約を拒否 | **PASS**（`quota-engine.test.ts` シナリオ 1 全 8 ケース。※ 必須ウィンドウ欠落ケースは Phase 2 必須追加） |
| 同一プールの残り 10 単位に 2 件（別 SQLite 接続ワーカー）が同時に各 7 単位を要求 | `BEGIN IMMEDIATE` 排他により両方を同時に承認しない（1 件承認・1 件 `insufficient:5h` 拒否） | **PASS**（`quota-engine.test.ts` シナリオ 2、5 ラウンド全勝＋ロック除去時の失敗確認済み） |
| 短期枠（5h）に余裕、週間枠（7d）は枯渇 | 該当経路をハードフィルタで除外し、適格な代替枠へフォールバック | **PASS**（`quota-engine.test.ts` シナリオ 4） |
| 起動後に応答が途絶しジョブの状態が不明 (`ECONNRESET`) | `UNKNOWN_OUTCOME` として記録し予約保持。再起動後も状態照合できるまで重複起動しない | **PARTIAL**（基本シナリオは PASS、独立レビューで `not-started` 再開・並行別 attempt 反例を検出 → Phase 2 必須修正） |
| 代替経路が追加課金 (`paid-api`) または課金元不明 (`unknown`) | 自動切替を止めて作業状態を保持（`allowPaidApi: true` でも `unknown` は拒否） | **PARTIAL**（`quota-engine` は PASS、独立レビューで `t3-cli-adapter` 側の未検査経路を検出 → Phase 2 必須修正） |
