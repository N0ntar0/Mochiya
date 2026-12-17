# 委譲確認票 | 完了（2026-12-18）

実行ごとに追記する。非公開のアカウント情報・メールアドレス・組織ID・生ログ・秘密値・実機の個人ホームパスは記載しない。

| 作業 | 希望モデル・強度 | 実際の実行先・確認方法 | 課金元・共有枠の確認可否 | 判定と制約 |
|---|---|---|---|---|
| 親の初動（P0-01・公式照合・設計統合） | 通常の Gemini 4 Neon High（`antigravity` / `gemini-4-neon`, `thought_level: high`） | `orchestrator_capabilities` および `t3_thread_configure` / `t3 thread configure --json` にて `antigravity` / `gemini-4-neon` (`thought_level: high`) を実測確認 | `agy usage --json` で `Gemini Models` 共有枠（5h / weekly）を確認。`oauth-personal` Google アカウント（正式プラン名は CLI 未出力） | **PASS**。Orchestrator (Neon) は二重委譲回避のため未使用 |
| 最小委譲プローブ（P0-06 先行確認） | `claudeAgent` / `claude-sonnet-5-5` (`effort: low`) | `delegate_task` 完了後、`t3 thread show <childThreadId> --json` にて `providerInstanceId: "claudeAgent"`, `model: "claude-sonnet-5-5"`, `relationshipToParent: "subagent"`, `status: "completed"` を独立確認 | `claude auth status --json` (`claude.ai` / `max`) および子環境変数に `ANTHROPIC_API_KEY` 非存在を確認。`claudeAgent` 共有枠（5h / 7d）を使用 | **PASS（重要制約発見）**。子スレッドへ `mcp__t3-code__delegate_task` が露出しており、再委譲禁止は指示ベースのみ。途中 `task_cancel` はトークン節約のため実機未実施（スキーマ確認＋Workflow `cancel` 実測で代替） |
| 実装・検証 ①（P0-02・03） | `claudeAgent` / `claude-sonnet-5-5` (`effort: medium`) | `t3 thread show <childThreadId> --json` にて `providerInstanceId: "claudeAgent"`, `model: "claude-sonnet-5-5"`, `status: "completed"` を独立確認。成果物 `poc/t3-thread-cli/` の 13/13 テストを親が再実行して確認 | 同上（Claude Max サブスク共有枠）。クロス切替試験の 1 ターンのみ `codex` / `gpt-6-luna` (`reasoningEffort: low`, ChatGPT Plus 共有枠) を使用 | **PASS**。一時 repo・T3 プロジェクトの後片付け完了を確認 |
| 実装・検証 ②（P0-04・05） | `claudeAgent` / `claude-opus-5-5` (`effort: high`) | `t3 thread show <childThreadId> --json` にて `providerInstanceId: "claudeAgent"`, `model: "claude-opus-5-5"`, `status: "completed"` を独立確認。成果物 `poc/quota-and-budget/` の 31/31 テストおよび隔離サーバー後片付けを親が再確認 | 同上（Claude Max サブスク共有枠）。`claude -p "/usage"` が 0 トークン取得であることを実測確認、Haiku 1 ターンのみ `rate_limit_event` 確認に使用 | **PASS**。同時最大 2 子制約（Sonnet + Opus 並列 2 子）を厳守 |
| 独立レビュー（P0 全体・ADR・権限境界・PoC 監査） | `codex` / `gpt-6.3-astra` (`reasoningEffort: high`) | `t3 thread show <childThreadId> --json` にて `providerInstanceId: "codex"`, `model: "gpt-6.3-astra"`, `status: "completed"` を独立確認。リポジトリ無変更・読み取り専用で 48/48 テスト再実行および境界反例プローブを実施 | `codex app-server` `account/rateLimits/read` にて ChatGPT Plus 枠（5h 残 69% / 7d 残 93%, `ordinaryUsageAllowed: true`, `credits.balance: "0"`）を事前確認済み | **PASS（重大な PoC 反例・判定過大評価を検出）**。未関与モデルによる独立性を確認済み |

## 模擬検証

すべて `poc/quota-and-budget/quota-engine.test.ts` および `poc/t3-thread-cli/t3-cli-adapter.test.ts` で自動テスト実行済み（2026-12-18）。独立レビューで検出された境界反例は下記「レビュー」欄に記録し、Phase 2 必須ゲートへ組み込んだ。

| 事例 | 期待結果 | 観測・根拠 |
|---|---|---|
| 2モデルが同じ枠を参照（例: Claude Opus + Sonnet、Gemini Neon + Hydrogen） | 予約後の残量を共有し、別プロバイダー同名モデル（Antigravity 3P Claude vs `claudeAgent` Claude Max）は独立管理 | **PASS**（`quota-engine.test.ts` シナリオ 3 全 4 ケース） |
| 契約縮小（Claude Max → Pro）、古い残量のみ | 既存予約を消さずに照合対象として保持、古い優先度・残量を無効化し新規割当を保留 | **PARTIAL**（予約試験は PASS だが、独立レビューで `plan-change-pending` 中の `claimLaunch()` 迂回反例を検出 → Phase 2 必須修正） |
| 更新後の枠と候補を取得 | 新しいスナップショットに基づき未着手タスクを再評価し、切替／保留理由を判断ログへ記録 | **PASS**（`quota-engine.test.ts` シナリオ 5） |
| 指定と異なる実行先（`configure` 不一致）、課金元不明 (`unknown`) | 追加委譲・自動切替を止め、モック／保留へ移行し作業状態を維持 | **PARTIAL**（`switchModel` 不一致検知は PASS だが、独立レビューで `start`/`send` の未検証経路を検出 → Phase 2 必須修正） |

## レビュー

- **実施モデル・独立性**: `codex` / `gpt-6.3-astra` (`reasoningEffort: high`)。PoC 実装および Phase 0 文書執筆に一切関与していない未関与モデルによる読み取り専用レビューを実施。
- **レビュー対象**: `REQUIREMENTS.md`, `PHASE0.md`, `START_PROMPT.md`, `ISSUE_BACKLOG.md`, `docs/research/*`, `docs/adr/001-t3-integration.md`, `poc/**`（48/48 テストを独立コピー上で 662 ms で再現確認＋プライバシー走査で実機秘密情報ゼロを確認）。
- **総合判断（レビュー結果）**: **Phase 1（明示起動・助言専用 Skill MVP）は条件付き Go / Phase 2（無人管理実行）は HIGH 指摘解消まで No-go**。

### 指摘事項と親の裁定

| 重大度 | 指摘内容と根拠 | 親の裁定・対応 |
|---|---|---|
| **HIGH (1)** | `plan-change-pending` 中に `claimLaunch()` が `true` を返す迂回経路を再現（`poc/quota-and-budget/quota-engine.ts:772-781`） | **採用**。P0-04 を `PARTIAL` へ引き下げ、Phase 2（AO-008）の必須受入条件として「起動直前の原子再検証（プール状態・epoch・鮮度・課金・残量）」を明記 |
| **HIGH (2)** | 負値（`-7`）や不正な予測消費単位が受理され残量が増加する不具合を再現（`quota-engine.ts:680-685`, `controller-cli.ts:49-50`） | **採用**。AO-008 に「有限非負値検証・全該当ウィンドウ網羅・安全バッファ強制」を必須ゲートとして追加 |
| **HIGH (3)** | Claude の scoped のみ報告で Opus に対し `ok: true, windows: []` が返る／新しい stream イベントで scoped 枠が消失する欠陥（`quota-engine.ts:674-695, 1166-1176`） | **採用**。P0-04 を `PARTIAL` 化し、AO-008 に「必須ウィンドウ存在検証・ウィンドウ単位マージ・スキーマ変化時の `unknown` 縮退」を追加 |
| **HIGH (4)** | 精算済み予約が `not-started` 照合で再開・二重起動でき、未解決 attempt が残る状態で別 attempt キー起動が可能（`quota-engine.ts:813-825`, `recovery-controller.ts:182-218`） | **採用**。P0-08 を `PARTIAL` 化し、AO-007/009 に「単調状態遷移・タスク単位排他・中断 `INTENT_RECORDED` 復旧」を必須ゲート追加 |
| **HIGH (5)** | `t3-cli-adapter.ts` で API 課金・モデル未指定 `start`・未検証 `send` がモックを通過、また `show → configure → send` 間の UI 並行操作競合がある（`t3-cli-adapter.ts:71-75, 213-253`） | **採用**。P0-09 を `PARTIAL` 化し、AO-009 に「明示許可ルート必須・スレッド単位直列化・厳格アイドル確認・権限照合」を追加 |
| **HIGH (6)** | 合成 `Authorization: Bearer ...` のトークン本体が SQLite に残留する伏せ字欠陥（テストが文字列全体一致のみ検証していた、`quota-engine.ts:181-183`, `quota-engine.test.ts:525-536`） | **採用**。P0-09 を `PARTIAL` 化し、AO-007 に「シリアライズ前の構造化フィールド伏せ字化＋全永続テーブルに対する個別秘密値非存在アサーション」を必須化 |
| **HIGH (7)** | `worktree-integrator.ts` で read-only 配下からの rename 変更が allowed 配下として `main` へ統合される迂回を再現。また保護ブランチへの直接統合や dirty worktree 強制削除の危険あり（`worktree-integrator.ts:58-77, 147-183`） | **採用**。P0-06 を `PARTIAL` 化し、AO-010 に「NUL 区切り Git 差分による rename 両端検証・レビュー済み SHA 固定・保護ブランチ直接統合禁止・dirty worktree 保全」を必須化 |
| **MEDIUM (1-7)** | ① 並列スロット強制の過大表記（`p0-poc.ts` は入口ステップのみ・インメモリ DB）、② 変化なしスナップショットでの消費反映誤認、③ `needs-input` 誤分類・reset 時刻単独でのクォータ誤認・再試行上限未使用、④ プロバイダー規約の一次 URL 不足、⑤ 空白含むパスでの SQLite 失敗・Windows `.cmd` 未対応・Node 24 `node:sqlite` RC 位置づけ、⑥ コア分離は未完了（`proposed`）、⑦ `ISSUE_BACKLOG.md` の AO-011 必須依存および Phase 1 受入不足 | **全件採用**。`REPORT.md`（P0-04/05/06/08/09 を `PARTIAL` 化）、`providers.md`（OpenAI/Anthropic 公式一次 URL 追記）、`ADR-001`（検証済み範囲の厳密化と `node:sqlite` RC 注記）、`ISSUE_BACKLOG.md`（Phase 1 受入追加・AO-011 依存解除・`accountPoolId` 分離）へ即時反映済み |
| **LOW (1-2)** | ① `.gitignore` に `*:Zone.Identifier` 未記載、② `providers.md` の 48 テスト帰属が 2 スイート（35 件）のみ記載 | **全件採用・即時修正済み**（`.gitignore` 更新、`providers.md` へ 3 スイート計 48 件を明記） |

> **残課題**: Phase 0 の PoC コード自体は「検証時スナップショット＋再現反例」として保全しており、上記 7 件の HIGH 欠陥修正は Phase 1 承認後の Phase 2 実装（AO-007〜010）における**必須回帰テスト・マージゲート**として管理する。
