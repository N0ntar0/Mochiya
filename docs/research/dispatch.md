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

> **残課題**: Phase 0 の PoC コード自体は「検証時スナップショット＋再現反例」として保全しており、上記 7 件の HIGH 欠陥のうち HIGH-6 は Phase 1 着手前に先行修正済み、残り 6 件（HIGH-1〜5・7）は `poc/phase2-regression-gates/` で反例を固定し Phase 2 実装（AO-007〜010）における**必須回帰テスト・マージゲート**として管理する。

---

## Phase 1 委譲・検証・独立レビュー記録（2026-12-18）

| 作業 | 希望モデル・強度 | 実際の実行先・確認方法 | 課金元・共有枠の確認可否 | 判定と制約 |
|---|---|---|---|---|
| 親（事前対応・AO-001 確定・実機検証・レビュー修正） | 通常の Gemini 4 Neon High（`antigravity` / `gemini-4-neon`, `thought_level: high`） | `orchestrator_capabilities` 確認済み。事前 0 トークン残量（Antigravity Gemini 5h 残 89%/7d 97%、3P 100%/100%）を確認 | `agy usage --json`（0 トークン） | **PASS**。ローカル Git 初期化、HIGH-6 先行修正・HIGH 7 件反例固定、AO-001 確定、3 プロバイダー実機起動・6 シナリオ検証、独立レビュー指摘全件修正を実施 |
| AO-004 タスク分析・実行モード仕様 | `claudeAgent` / `claude-sonnet-5-5` (`effort: high`) | `t3 thread show <childThreadId> --json` にて `providerInstanceId: "claudeAgent"`, `model: "claude-sonnet-5-5"`, `status: "completed"` を独立確認 | 事前 `claude -p "/usage"` にて 5h 残 95% / 7d 残 89%（サブスク共有枠）を確認 | **PASS**。単一ファイル（`docs/specs/AO-004-task-analysis-and-modes.md`）のみ作成、再委譲なし |
| AO-005 ルーティング・使用枠管理仕様 | `claudeAgent` / `claude-opus-5-5` (`effort: high`) | `t3 thread show <childThreadId> --json` にて `providerInstanceId: "claudeAgent"`, `model: "claude-opus-5-5"`, `status: "completed"` を独立確認 | 同上（Claude Max サブスク共有枠）。AO-004 と同時 2 子並列（最大 2 子厳守） | **PASS**。単一ファイル（`docs/specs/AO-005-routing-and-quota.md`）のみ作成、再委譲なし |
| AO-006 Skill MVP・同期スクリプト・テンプレート・マニュアル・テスト | `claudeAgent` / `claude-sonnet-5-5` (`effort: high`) | `t3 thread show <childThreadId> --json` にて `providerInstanceId: "claudeAgent"`, `model: "claude-sonnet-5-5"`, `status: "completed"` を独立確認 | 同上（Claude Max サブスク共有枠）。AO-004/005 完了後に単独起動 | **PASS**。許可パス内 12 ファイルのみ作成、グローバル設定無変更、28/28 テスト PASS |
| Phase 1 独立レビュー（読み取り専用） | `codex` / `gpt-6.3-astra` (`reasoningEffort: high`) | `t3 thread show <childThreadId> --json` にて `providerInstanceId: "codex"`, `model: "gpt-6.3-astra"`, `status: "completed"` を独立確認。リポジトリ無変更（`git status` 空）を確認 | 事前 `codex app-server` `account/rateLimits/read` にて ChatGPT Plus 枠（5h 残 52% / 7d 残 91%, `credits.balance: "0"`）を確認 | **PASS（Conditional Go・HIGH 3 件 / MEDIUM 7 件 / LOW 2 件を検出）**。未関与モデルによる独立性を確認済み |

### Phase 1 独立レビュー指摘事項と親の裁定

- **実施モデル・独立性**: `codex` / `gpt-6.3-astra` (`reasoningEffort: high`)。Phase 1 の全仕様・Skill・スクリプト・テスト・HIGH-6 修正に一切関与していない未関与モデルによる読み取り専用レビュー（`reviewIndependence: independent`）。
- **レビュー時点判定**: **Conditional Go**（Phase 1 助言 Skill は実用開始可能だが、HIGH-6 修正の残存漏えい・退行 H1〜H3 の解消を Phase 1 完了承認の条件とする。Phase 2 は引き続き **No-go**）。

| 重大度 | 指摘内容と根拠 | 親の裁定・対応 |
|---|---|---|
| **HIGH (H1)** | `reserve()` 成功時に `idempotency_key`・`task_id`・`pool_id` 等の秘密値が SQLite の 4 テーブルへ未伏せ字のまま保存される（`quota-engine.ts:329-338, 360-367, 426`） | **採用・即時修正**。`SqliteStorage` の永続化境界で `idempotency_key` を不可逆 SHA-256 ハッシュ化（`hashIdempotencyKey`）し、全 4 テーブルの文字列・JSON 列へ `redact()` / `redactValue()` を適用 |
| **HIGH (H2)** | `redactValue()` の完全一致キー判定により `client_secret` / `Proxy-Authorization` / `X-ApiKey` が退行し、自由文でも引用符付き `Bearer`/`Basic`/`Token`・単引用符 `password`・複数 `Cookie`・改行分割トークンが残留 | **採用・即時修正**。キー名を正規化＋部分一致トークン群で検査し、自由文正規表現で引用符付き・複数行・`Cookie` 行全体・複合キーをすべて伏せ字化 |
| **HIGH (H3)** | `quota-engine.test.ts` と `high-findings.test.ts` が空テーブル（`reservations` / `drift` が 0 行）を走査して合格していた | **採用・即時修正**。正常予約→起動→精算→別時刻 2 回観測で全 4 テーブルに実データを生成し、`rows.length >= 1` を事前アサートした上で個別秘密値の非残留を検証 |
| **MEDIUM (M1)** | `AO-005` の競合ゲート `RG-CONC` が「残 10 に 7+7 → 1 件承認」で `stop ≤ 10`・バッファ 10 と矛盾 | **採用・即時修正**。`AO-005` §7.3・§11 を「残 20・バッファ 10 に 7+7 → 1 件目 13 承認・2 件目 6 拒否」へ修正 |
| **MEDIUM (M2)** | `AO-005` §9.2 で精算済み予約（例: 20）が `observedDelta = 1` で全量反映済み扱いとなり過早解放される | **採用・即時修正**。観測差分で裏付けられた分のみ FIFO 減算し、未裏付け残差を保守的に保持するよう §9.2 とシナリオ C を修正 |
| **MEDIUM (M3)** | `AO-004` の `complexity 4/load 4`→Mode C 例・例 3 の Mode C 削減率 10% (<15%)、`SKILL.md` の `quality` 下限 3・60 分超分割と Mode E 衝突・直接優先 5 点差の欠落 | **採用・即時修正**。`AO-004` および `skills/mochiya/SKILL.md` を整合修正し、`sync-skills.ts` で再同期 |
| **MEDIUM (M4)** | `SKILL.md` の `modelScopedPoolId` 単数表記・Antigravity 課金証拠の対象グループ条件不足、`AO-005:447` の手動値なし承認単独許可、`models.example.yaml` 事前見積り窓対応規則不足 | **採用・即時修正**。`modelScopedPoolIds[]` 統一、Antigravity 対象グループ明記、使用量不明限定実行は「全必須窓の有効手動入力＋明示承認の両方」必須化、`models.example.yaml` へ抽象キー対応規則を追記 |
| **MEDIUM (M5)** | `poc/phase2-regression-gates/` に Phase 0 原指摘の一部サブ項目が未収録 | **採用・即時修正**。`high-findings.test.ts` に HIGH-2 (`-Infinity`/残量 15→22 確認)・HIGH-3 事前存在確認・HIGH-6 4 テーブル非空検証を追加し、`README.md` へ全サブ項目の対応表を整備 |
| **MEDIUM (M6)** | `scripts/sync-skills.ts` が正本親シンボリックリンク（`skills/`）とハードリンク配置先を拒否しない | **採用・即時修正**。正本・配置先双方の親経路シンボリックリンク検証、ハードリンク（`nlink > 1`）拒否、全配置先事前検証、上書き前 `rmSync` を実装し回帰テストを追加 |
| **MEDIUM (M7)** | Windows の CRLF 環境で `tests/phase1/skill-mvp.test.ts` が 25/28（3 件失敗） | **採用・即時修正**。`.gitattributes` を追加し、内容検査テストの改行を正規化（バイト一致検査は独立維持）。一時 CRLF 複製環境で **29/29 PASS** を実測確認 |
| **LOW (L1-L2)** | ① 配布衛生テストの走査範囲が `README.md`・仕様書・研究記録・バックログ未包含、② `README.md` と `AO-004`/`AO-005` ステータス表記の差異・Antigravity 暗黙起動陰性試験の未実測明記 | **採用・即時修正**。衛生テスト対象を全仕様・研究・バックログ・README へ拡大（合成 fixture・ポリシー文言の明示例外管理）、`README.md`・利用ガイド・検証記録の表記を厳密化 |

- **修正後再検証結果**: `node scripts/sync-skills.ts --check` exit 0、全 5 テストスイート **84 / 84 PASS（LF）**、CRLF 模擬複製で **29 / 29 PASS**。条件付き承認の解除条件（H1〜H3）および M1〜M7・L1〜L2 をすべて解消済み。

---

## Phase 2A（AO-007 / Issue #7 / PR #16）委譲・検証・独立レビュー記録（2026-12-18）

| 作業 | 希望モデル・強度 | 実際の実行先・確認方法 | 課金元・共有枠の確認可否 | 判定と制約 |
|---|---|---|---|---|
| 親（基盤整備・Wave 統合・レビュー修正・CI/PR 管理） | 通常の Gemini 4 Neon High（`antigravity` / `gemini-4-neon`, `thought_level: high`） | `orchestrator_capabilities` 確認済み。事前 0 トークン残量確認（Antigravity Gemini 5h 残 70% / 7d 残 93%） | `agy usage --json`（0 トークン） | **PASS**。PR #16 作成、Round 1 親側修正（H1/H2/H8/M1/M2/M7–M9/L1–L3）、Round 2 修正（HIGH-1〜6・M-1〜5）、Round 3 根本修正（HIGH-1〜6・MEDIUM-1〜2）を実施 |
| AO-007 Wave 1（Contracts / Redaction / Config / Mode Planner） | `claudeAgent` / `claude-sonnet-5-5` (`effort: high`) | `delegate_task` 完了後、許可パス内 10 ファイル新規作成・`poc/` 非参照・208/208 テスト PASS を親が再検証 | Claude Max サブスク共有枠（事前 5h 残 92% / 7d 残 88%） | **PASS**。再委譲なし・コミット `3af0721` |
| AO-007 Wave 2（State Machine / Failure Classifier / SQLite Storage / Controller Core） | `claudeAgent` / `claude-opus-5-5` (`effort: high`) | `delegate_task` 完了後、`node:sqlite` の `src/storage/` 隔離・`poc/` 非参照・336/336 テスト PASS を親が再検証 | 同上（Claude Max サブスク共有枠） | **PASS**。再委譲なし・コミット `f4027f0` |
| Phase 2A 独立レビュー Round 1（`f4027f0`・読み取り専用） | `codex` / `gpt-6.3-astra` (`reasoningEffort: high`) | リポジトリ無変更（`git status` 0 行）で `git archive` 複製上検証＋独自反例再現を実施 | ChatGPT Plus サブスク共有枠（事前 5h 残 38% / 7d 残 88%） | **No-go（HIGH 8 件 / MEDIUM 9 件 / LOW 3 件検出）**。未関与モデルによる独立レビュー（`reviewIndependence: independent`） |
| AO-007 Wave 3（Round 1 指摘 H2–H7・M3–M6 修正） | `claudeAgent` / `claude-opus-5-5` (`effort: high`) | 許可パス内修正・380/380 テスト PASS を親が通常・空白パス・CRLF で再検証 | Claude Max サブスク共有枠 | **PASS**。親側修正と統合しコミット `75d77b8` |
| Phase 2A 独立再レビュー Round 2（`75d77b8`・読み取り専用） | `codex` / `gpt-6.3-astra` (`reasoningEffort: high`) | リポジトリ無変更（0 行）・通常/空白/CRLF 検証＋独自境界再現を実施 | ChatGPT Plus サブスク共有枠 | **No-go（前回 20 件中 12 解消・8 部分解消／残存・新規 HIGH 6 件・MEDIUM 5 件・LOW 0 件）** |
| Phase 2A 独立再レビュー Round 3（`a64b5d6`・読み取り専用） | `codex` / `gpt-6.3-astra` (`reasoningEffort: high`) | リポジトリ無変更（0 行）・全 3 環境 392/392 PASS 確認＋追加境界再現を実施 | ChatGPT Plus サブスク共有枠 | **No-go（前回 11 件中 4 解消・7 部分解消／残存・新規 HIGH 6 件・MEDIUM 2 件・LOW 0 件）** |
| Phase 2A 独立再レビュー Round 4（`2056b8a`・読み取り専用） | `codex` / `gpt-6.3-astra` (`reasoningEffort: high`) | 起動時に ChatGPT Plus 5h 使用量上限到達（次回リセット 08:43 JST）で実行不可 | ChatGPT Plus 5h 枠枯渇を検知・有料切替や無断プロバイダー変更を禁止し停止 | **BLOCKED（枠枯渇のため `not-run`）**。回復（08:43 JST）後に再レビュー予定 |
| Phase 2A 代替再レビュー Round 4（`fec39f5`・読み取り専用） | `claudeAgent` / `claude-opus-5-5` (`effort: high`、ユーザー明示承認の代替モデル) | 事前 `claude -p "/usage"` で Claude Max 枠（5h 残 85% / 7d 残 87%）を確認後、リポジトリ無変更（0 行）・全 3 環境 399/399 PASS・独自プローブ 22 ベクタ・ReDoS 計測（12.5ms 以下）を実施 | Claude Max サブスク共有枠（サブスク確認済み） | **Conditional Go（R4-HIGH-1 1 件・R4-MED-1〜2 2 件・R4-LOW-1〜3 3 件検出）**。※差分 `a64b5d6..fec39f5` は親モデル実装のため差分単位では別モデル検証、PR 全体は Wave 2/3 同系担当のため `non-independent` 注記付き |
| Phase 2A 代替再レビュー Round 5（`9cffb7b`・読み取り専用） | `claudeAgent` / `claude-opus-5-5` (`effort: high`、ユーザー明示承認の代替モデル) | リポジトリ無変更（0 行）・`npm test` 401/401 PASS・R4 全 6 件の解消を確認した上で追加境界プローブと処理時間計測を実施 | 同上（Claude Max サブスク共有枠） | **Conditional Go（R5-HIGH-1 1 件・R5-MED-1 1 件・R5-LOW-1〜2 2 件検出）**。すべて線形スキャナ化・許可/禁止の対称分離・v5 トリガーで根本修正 |
| Phase 2A 代替最終確認 Round 6（`bcfa4d7`・読み取り専用） | `claudeAgent` / `claude-opus-5-5` (`effort: high`、ユーザー明示承認の代替モデル) | リポジトリ無変更（0 行）・`npm test` 402/402 PASS・R5 全項目の解消を確認した上で R6-HIGH-1（`\token=` 系）と R6-LOW-1（値中 `\` 連続）の 2 件を検出 | 同上（Claude Max サブスク共有枠） | **Conditional Go（R6-HIGH-1 1 件・R6-LOW-1 1 件の修正＋テスト追加で Go）**。2 件とも `ad951df` で即時修正・20 万文字ベンチマークおよび全 3 環境通しテスト・全 3 OS CI PASS で条件充足 |

### Phase 2A 独立レビュー指摘事項と親の裁定（Rounds 1〜3 全件）

- **実施モデル・独立性**: Rounds 1〜3 は `codex` / `gpt-6.3-astra` (`reasoningEffort: high`、`reviewIndependence: independent`、未関与モデル)。Rounds 4〜6 は Codex 5h 枠枯渇（08:43 JST リセット）に伴いユーザー承認のうえで代替モデル `claudeAgent` / `claude-opus-5-5` (`effort: high`) による読み取り専用再レビューを実施（差分 `a64b5d6..ad951df` 単位では別モデル検証、PR 全体としては `non-independent` 注記付き。Codex 回復後は既定の `gpt-6.3-astra` へ戻す運用）。
- **最終状態**: Rounds 1〜6 の全指摘を修正・回帰テスト固定済み（マージコミット `25b491c`、Linux / Windows / macOS 全 3 OS CI PASS）。※本表のコミット SHA は AO-015（2026-12-18）のメール履歴書き換え後の新 SHA に整合済み。なお v3→v4 移行（R4-LOW-3）は Phase 2A 未リリース段階の変更であり、旧開発 DB に未精算予約と未終了 attempt の共存行が残る場合は精算・終了後に開く必要がある。

| ラウンド | 重大度・ID | 指摘内容と根拠 | 親の裁定・根本対応と固定コミット |
|---|---|---|---|
| **Round 1** (`f4027f0`) | **H1** | 複数行引用 Bearer・行中 Cookie・三重 JSON エスケープ `client_secret` が全 7 テーブル・WAL へ残留 | **採用・修正**（`75d77b8` → `a64b5d6` → `2056b8a`）。`AUTH_HEADER` / `HEADER_VALUE_AT` / `INLINE_COOKIE` / `KEY_SEP` 統合と `isFullyRedactedValue` 導入 |
| Round 1 | **H2** | `idk_<32hex>` 偽装生キーが再ハッシュされずバイパス可能 | **採用・修正**（`75d77b8`）。`hashIdempotencyKey` を常時 SHA-256 化、Storage はハッシュ済み契約のみ受領（Round 2 で **Resolved**） |
| Round 1 | **H3** | 外側ロールバック時の Outbox 消失・非同期 `transaction()` 継続起動 | **採用・修正**（`75d77b8` → `a64b5d6` → `2056b8a`）。`isInTransaction()`＋`AsyncLocalStorage` による拒否済み非同期継続の接続横断遮断・カスタム thenable 非呼出し |
| Round 1 | **H4** | 終了未確認の失敗分類でタスク排他が早期解放 | **採用・修正**（`75d77b8`）。`externalTerminationConfirmed: true` かつ `DISPATCHED` のみ終端化（Round 2 で **Resolved**） |
| Round 1 | **H5** | Task/Attempt 終端保護・PAUSED 拒否・`replanCount` 加算 | **採用・修正**（`75d77b8` → `a64b5d6`）。schema v2 トリガー・非 dispatchable 拒否・`replanCount` 累積算入（Round 3 で M-2 **Resolved**） |
| Round 1 | **H6** | 内部リトライ減少・任意 `routeId` 偽装・`failureKind` 欠落による上限迂回 | **採用・修正**（`75d77b8` → `a64b5d6` → `2056b8a`）。`canonicalRouteId` の不可逆 SHA-256 指紋 `rt_<32hex>` 化・schema v3 `route_id` 不変トリガー・単調非減少強制 |
| Round 1 | **H7** | dispatch 前の `TaskPacket` 未検証・読取専用制約迂回 | **採用・修正**（`75d77b8` → `a64b5d6` → `2056b8a`）。`TaskPacketSchema` 実行時検証・I8 読取専用強制・矛盾スコープ拒否・正規化パス引渡し |
| Round 1 | **H8** | Mode D パス正規化漏れ・親範囲外・`readOnlyPaths` 衝突・降格後の範囲外残存 | **採用・修正**（`75d77b8` → `a64b5d6` → `2056b8a`）。`TaskAnalysisSchema` 親パス検証・`excludedPaths` の読取重複禁止・降格先 `effectiveAllowed` / `effectiveParentReadOnly` 適用 |
| Round 1 | **M1–M9 / L1–L3** | `independentFor` 反映、非有限/省略スコア、`errorCode` 優先、数値マップ秘密キー削除、WAL 走査、`DISPATCHED` 復旧、CI ユーザー名誤検知、空白パス/CRLF、Actions SHA 固定、文書同期 | **全件採用・修正**（`75d77b8` → `a64b5d6`）。M1/M3/M4/M5/M7/M8/M9/L1–L3 は Round 2 で **Resolved**、M-1/M-2/M-3/M-4 は Round 3 で **Resolved** |
| **Round 2** (`75d77b8`) | **HIGH-1〜6 / M-1〜5** | 大文字 `COOKIE`/改行 JSON/小文字 `basic` 残留、未精算予約と次 attempt 共存、拒否 async 継続起動、`::` 経路衝突・履歴改変、I8 読取専用/逸脱パス、親制約継承、40 桁 SHA 誤拒否、再計画上限、両スコア省略、復旧競合中断、`TaskAnalysis` 未検証 | **全件採用・修正**（`a64b5d6`）。M-1〜M-4 は Round 3 で **Resolved**、残る境界条件 8 件を Round 3 にて根本修正 |
| **Round 3** (`a64b5d6`) | **HIGH-1** | 複数空行 JSON・`[REDACTED]; pref=...` 部分伏せ字・折り返し Cookie・引用内改行 Cookie が 7 テーブル/WAL/TaskPacket へ残留 | **採用・根本修正**（`2056b8a`）。`KEY_SEP` `\s*` 化、`isFullyRedactedValue` 厳密一致、引用内改行＋折り返し継続行の統一パーサ導入。全 7 テーブル・WAL・DB・TaskPacket 回帰テスト固定 |
| Round 3 | **HIGH-2** | 独立した 2 個の部分 UNIQUE により未精算予約（4 状態）と未終了 attempt が共存可能／終了済み attempt へ新規予約後付け可能 | **採用・根本修正**（`2056b8a`）。schema v4 で単一部分 UNIQUE `attempts_one_active_or_unsettled_per_task` へ統合＋`attempts_no_new_reservation_after_end` トリガー・API 拒否追加 |
| Round 3 | **HIGH-3** | カスタム thenable の `.then()` 呼出しによる副作用起動、および同一 DB 別 `SqliteStorage` 接続からの遅延起動 | **採用・根本修正**（`2056b8a` → Round 4 補強）。未改変ネイティブ Promise のみ `Promise.prototype.then.call` で未処理拒否を抑制し、仮に getter 等が走っても中断済み非同期コンテキスト内で全ストレージ接続の書込み・起動を遮断 |
| Round 3 | **HIGH-4** | 異なる 40 桁 hex モデル ID が保存時伏せ字化で同一 `[REDACTED:HEX]` に潰れて切替上限を迂回 | **採用・根本修正**（`2056b8a`）。`canonicalRouteId` を不可逆 SHA-256 指紋 `rt_<32hex>` に分離（`redactText` 非干渉・衝突不能） |
| Round 3 | **HIGH-5** | `src\child/../../outside` の POSIX/Windows パス解釈差および `allowedPaths`/`excludedPaths` 矛盾スコープ | **採用・根本修正**（`2056b8a`）。`\` と `..` 混在・NUL 文字を `normalizeRepoRelPath` で拒否、矛盾スコープ拒否、`validateDispatchPacket` で正規化済み POSIX パスを Runner へ受渡し |
| Round 3 | **HIGH-6** | 親 `excludedPaths` を子 `readOnlyPaths` に指定可能／不正親 `readOnlyPaths` の継承 | **採用・根本修正**（`2056b8a`）。`TaskAnalysisSchema` で親スコープ全パス検証、子 `readOnlyPaths` と親 `excludedPaths` 重複拒否、`effectiveParentReadOnly` から除外 |
| Round 3 | **MEDIUM-1 / MEDIUM-2** | 型迂回した抑止フラグ（`"false"`/`"true"`）通過、`directPreferenceMargin: 0` 時の劣後スコア採用 | **採用・根本修正**（`2056b8a`）。`ModePlannerInputRuntimeSchema`（`.strict()`）による全入力実行時検証、`margin === 0` でもスコア存在時は `margin >= 0` を要求 |
| **Round 4** (`fec39f5`, Claude 代替) | **R4-HIGH-1** | `JSON.stringify('{"client_secret":\n\n "X"}')` のエスケープ空白および `{"client_secret"\n: "X"}`（コロン前改行）が DB/WAL/TaskPacket に残留 | **採用・即時修正**（`9cffb7b`）。`KEY_SEP` で区切り前後の `\s` およびエスケープ空白（`\\+[nrt]`）を許可し、全 7 テーブル・WAL・DB・TaskPacket 回帰テストへ追加 |
| Round 4 | **R4-MED-1 / R4-MED-2** | 大文字小文字差・末尾ドット/空白・ADS（`::$DATA`）によるパス比較迂回、およびカーブアウト付き Mode E review 単位と `TaskPacketSchema` の非対称不整合 | **採用・即時修正**（`9cffb7b`）。`normalizeRepoRelPath` で末尾 `.`/空白・`:` を拒否、`isPathWithin`/`pathsOverlap` を大文字小文字不問化、`readOnlyPaths` vs `excludedPaths` を `isPathWithin` に統一してカーブアウト整合 |
| Round 4 | **R4-LOW-1〜3** | ① Promise インスタンス上書き `then`/getter の厳密記述、② `attempts.update` 同時終了＋`held` 付与、③ v3→v4 既存開発 DB 移行注記 | **全件採用・即時対応**（`9cffb7b`）。`Promise.prototype.then.call`＋getter 事前汚染化、`attempts.update` 同時終了＋新規予約拒否、v3→v4 移行注記を本記録へ明記 |
| **Round 5** (`9cffb7b`, Claude 代替) | **R5-HIGH-1 / R5-LOW-1 / R5-LOW-2** | キー直前の `\n`/`\t` エスケープによる `client_secret`/`token` 漏れ、`\n`/`\` 大量連続入力での 2 乗時間、`\u000a` 直後の値漏れ | **採用・根本修正**（`bcfa4d7`）。`redactKeyValues` を正規表現から線形時間 O(N) 文字スキャナへ置換し、キー前後および区切り前後の `\n`/`\r`/`\t`/`\u0009`/`\u000a`/`\u000d`/`\u0020` と多重エスケープ引用符をバックトラックなしで処理。全 7 テーブル・WAL・DB 回帰テストおよび 10 万文字線形時間テストを固定 |
| Round 5 | **R5-MED-1** | 大文字小文字不問化により親 `allowedPaths: ['src']` に対して子 `['SRC/a']` が許可される退行 | **採用・即時修正**（`bcfa4d7`）。許可判定（`isPathWithin`）を大文字小文字厳密区別に戻し、禁止・重複判定（`isPathWithinInsensitive` / `pathsOverlap`）のみ大文字小文字不問＋Unicode NFC 正規化へ分離（双方フェイルクローズ） |
| Round 5 | **INFO** | 生 SQL の単一 UPDATE で終了と新規予約を同時実行した場合のトリガー補強 | **採用・即時対応**（`bcfa4d7`）。schema v5 で `attempts_no_new_reservation_after_end` が `OLD.*` と `NEW.*` の双方を検査するよう拡張し、生 SQL 回帰テストを追加 |
| **Round 6** (`bcfa4d7`, Claude 代替) | **R6-HIGH-1 / R6-LOW-1** | `\` 直後の `t`/`r`/`n` 始まり秘密キー（`\token=` / `C:\app\token=` / `\refresh_token=` / `"\token":`）の取りこぼし、および秘密キー値中の大量連続 `\` での 2 乗時間 | **採用・即時修正**（`ad951df`）。`redactKeyValues` でエスケープ空白スキップ前に `\` 直後の秘密キーを優先検査し、`readValueEnd` 内の連続 `\` を一括スキップ（O(N) 保証）。全 7 テーブル・WAL・DB 回帰テストおよび 20 万文字値中 `\` ベンチマーク（< 10ms）で条件充足 |

---

## Phase 2B（AO-008 / Issue #8 / PR #19）委譲・検証・独立レビュー記録（2026-12-18）

| 作業 | 希望モデル・強度 | 実際の実行先・確認方法 | 課金元・共有枠の確認可否 | 判定と制約 |
|---|---|---|---|---|
| 親（設計統括・Wave 統合・E2E 結合・Round 2〜5 修正・PR 管理） | Antigravity 親モデル | 0 トークン残量確認の上で Wave 分割・契約統一・Round 2〜5 全指摘の修正と 3 環境検証を実施 | `agy usage --json`（0 トークン） | **PASS**。マージせず PR #19 で保留 |
| AO-008 Wave 1A（0 トークン `QuotaSource` アダプター 3 種） | `claudeAgent` / `claude-sonnet-5-5` (`effort: high`) | `delegate_task` 完了後、`src/adapters/{antigravity,codex,claude}/quota-source.ts` と単体テスト 73 件 PASS を再検証 | Claude Max サブスク共有枠（0 トークン確認済み） | **PASS**。コミット `c07d97c` |
| AO-008 Wave 1B（Quota Manager・SQLite 原子予約/永続スロット・6 軸 Router） | `claudeAgent` / `claude-opus-5-5` (`effort: high`) | `delegate_task` 完了後、schema v6・`poc/` 非参照・567/567 PASS（3 環境）を再検証 | Claude Max サブスク共有枠 | **PASS**。コミット `b0d0a67` |
| Phase 2B 独立レビュー Round 1（`b0d0a67`・読み取り専用） | `codex` / `gpt-6.3-astra` (`reasoningEffort: high`) | リポジトリ無変更（0 行）・独自境界再現を実施（`reviewIndependence: independent`） | ChatGPT Plus サブスク共有枠（事前 5h 残 100% / 7d 残 82%） | **No-go（HIGH 8 件 H1–H8 / MEDIUM 6 件 M1–M6 / LOW 1 件 L1）** |
| AO-008 Wave 2A / 2B（Round 1 全 15 件修正） | Wave 2A: `claude-sonnet-5-5` / Wave 2B: `claude-opus-5-5` | 親で共通 `BillingEvidenceSchema` 追加・`instanceKey` 配線・Wave 1A↔1B E2E 結合テスト（実ファイル WAL 非残留含む）を追加し 3 環境 611/611 PASS | Claude Max サブスク共有枠 | **PASS**。コミット `29f6565`・PR #19 CI PASS |
| Phase 2B 独立再レビュー Round 2（`29f6565`・読み取り専用） | `codex` / `gpt-6.3-astra` (`reasoningEffort: medium`、ユーザー指定により燃費最適化) | リポジトリ無変更（0 行）・`git archive` 複製 611/611 PASS＋独自境界再現（`reviewIndependence: independent`） | ChatGPT Plus サブスク共有枠（事前 5h 残 87% / 7d 残 80%） | **No-go（前回 15 件中 10 解消・5 部分解消／R2-1〜R2-5 HIGH 5 件）** |
| Phase 2B 独立再レビュー Round 3（`06ceb20`・読み取り専用） | `codex` / `gpt-6.3-astra` (`reasoningEffort: medium`) | リポジトリ無変更（0 行）・616/616 PASS＋独自境界再現（`reviewIndependence: independent`） | ChatGPT Plus サブスク共有枠（事前 5h 残 83% / 7d 残 80%） | **No-go（R2-1 解消・4 部分解消／R3-1〜R3-4 HIGH 4 件）** |
| Phase 2B 独立再レビュー Round 4（`6e3962d`・読み取り専用） | `codex` / `gpt-6.3-astra` (`reasoningEffort: medium`) | リポジトリ無変更（0 行）・620/620 PASS＋独自境界再現（`reviewIndependence: independent`） | ChatGPT Plus サブスク共有枠（事前 5h 残 80% / 7d 残 79%） | **No-go（R3-1/R3-3/R3-4 解消・R3-2 部分解消／R4-1 HIGH 1 件・R4-2 MEDIUM 1 件）** |
| Phase 2B 独立再レビュー Round 5（`8e582fc`・読み取り専用） | `codex` / `gpt-6.3-astra` (`reasoningEffort: medium`) | リポジトリ無変更（0 行）・622/622 PASS＋独自境界再現（`reviewIndependence: independent`） | ChatGPT Plus サブスク共有枠（事前 5h 残 78% / 7d 残 79%） | **Conditional Go（R4-1 HIGH 解消・HIGH 0 件／R5-1・R5-2 MEDIUM 2 件の修正＋回帰テスト追加で Go）** |

### Phase 2B 独立レビュー指摘事項と親の裁定（Rounds 1〜5 全件）

| ラウンド | 重大度・ID | 指摘内容と根拠 | 親の裁定・根本対応と固定コミット |
|---|---|---|---|
| **Round 1** (`b0d0a67`) | **H1–H8 / M1–M6 / L1** | Claude `display_name` 秘密値残留（H1）、課金証拠欠落・矛盾（H2）、遅延/未来/epoch 開始前観測・`providerBlocked` 解除・`epochStartedAt` 後退（H3）、起動前減少誤帰属（H4）、不可信観測・未到来リセット・リセット跨ぎ精算の過早解消（H5）、空 `appliesToModels`/空必須窓/部分のみ/他プール窓注入（H6）、非同期 `onClaimed`/不変 `attemptId`/省略クレーム（H7）、高リスク独立レビュー/明示ルート/`runtimeMode`（H8）、共通 `BillingEvidence`（M1）、`instanceKey` 分離（M2）、推定見出し検証（M3）、予約なし急減停止（M4）、DB 側スロット上限強制 schema v7（M5）、計画単位 HF 順評価（M6）、循環依存計画除外（L1） | **全 15 件採用・Wave 2A/2B 修正＋結合 E2E 追加**（`29f6565`）。H1/H5/H7/M1–M6/L1 は Round 2 で完全解消 |
| **Round 2** (`29f6565`) | **R2-1〜R2-5 (HIGH 5)** | 空 `evidence` 配列通過（R2-1）、手動・推定・無関係窓での `providerBlocked` 解除（R2-2）、`estimated` を挟む起動前減少の後発予約誤帰属（R2-3）、空・全窓不正 `full` での `lastFullObservedAt` 更新（R2-4）、実装前/無依存レビューによる HF-5 通過（R2-5） | **全 5 件採用・即時修正＋回帰テスト追加**（`06ceb20`）。R2-1 は Round 3 で完全解消 |
| **Round 3** (`06ceb20`) | **R3-1〜R3-4 (HIGH 4)** | 同一 `windowId` の別モデル固有窓によるブロック解除（R3-1）と `full` 迂回（R3-3）、複数後発予約への起動後減少の重複帰属（R3-2）、独立二系列の分割レビューによる HF-5 通過（R3-4） | **全 4 件採用・即時修正＋回帰テスト追加**（`6e3962d`）。垂直残量区間 `[toRemainingPercent, fromRemainingPercent]` による共有帰属上限、アカウント必須窓の `scope === 'account'` 照合、単一最終独立レビュー必須化。R3-1/R3-3/R3-4 は Round 4 で完全解消 |
| **Round 4** (`6e3962d`) | **R4-1 (HIGH) / R4-2 (MEDIUM)** | 両端点欠落の旧形式永続台帳からの再開時に消費済み区間が復活し重複控除（R4-1）、先発予約を先に精算すると下端消費により後発予約の帰属領域が消失し不要ドリフト（R4-2） | **全 2 件採用・即時修正＋回帰テスト追加**（`8e582fc`）。旧形式イベントのフェイルクローズ化、予約ごとの許容区間上端 `[highAllowed - c, highAllowed]` からの消費＋断片保持。R4-1 HIGH は Round 5 で完全解消 |
| **Round 5** (`8e582fc`) | **R5-1 / R5-2 (MEDIUM 2)** | 同一観測時刻の保留断片（`[70,73]`・`[75,80]`）が下端側から消費される誤ドリフト（R5-1）、`explainable` 照合で古い観測時刻より新しい区間を先に照合し起動時刻制約を取り逃がす誤ドリフト（R5-2） | **全 2 件採用・即時修正＋回帰テスト追加**（本 PR 最終コミット）。同一観測時刻断片の上端優先ソート、`explainable` の観測時刻昇順ソートへ修正し 3 環境（通常・空白パス・CRLF）で 624/624 PASS・Conditional Go 条件充足 |

---

## Phase 2C（AO-009 / Issue #9 / PR #20）委譲・検証・独立レビュー記録（2026-12-18）

| 作業 | 希望モデル・強度 | 実際の実行先・確認方法 | 課金元・共有枠の確認可否 | 判定と制約 |
|---|---|---|---|---|
| 親（設計統括・Wave 統合・E2E 結合・Rounds 1〜5 修正・PR 管理） | Antigravity 親モデル | 0 トークン残量確認の上で Wave 分割・契約統合・Rounds 1〜5 全指摘の修正と 3 環境・3-OS CI 検証を実施 | `agy usage --json`（0 トークン） | **PASS**。マージせず PR #20（`feat/ao-008-quota-router` 積み上げ）で保留 |
| AO-009 Wave 1A（Platform `BinaryResolver`/`ProcessRunner`・`T3ThreadAdapter`・`ExternalT3McpAdapter`） | `claudeAgent` / `claude-sonnet-5-5` (`effort: high`) | `delegate_task` 完了後、`src/adapters/{platform,t3}/` と単体テスト 113 件 PASS を再検証 | Claude Max サブスク共有枠（0 トークン確認済み） | **PASS**。コミット `e6b5b2d` |
| AO-009 Wave 1B（Stdio MCP サーバー 9 ツール・Orchestrator Service・`mochiya` CLI） | `claudeAgent` / `claude-opus-5-5` (`effort: high`) | `delegate_task` 完了後、`src/mcp/`・`src/cli/`・Wave 1A↔1B フルスタック E2E を統合し 3 環境 761/761 PASS を確認 | Claude Max サブスク共有枠 | **PASS**。コミット `145c9a7` |
| Phase 2C 独立レビュー Round 1（`145c9a7`・読み取り専用） | `codex` / `gpt-6.3-astra` (`reasoningEffort: medium`) | リポジトリ無変更（0 行）・`git archive` 複製 761/761 PASS＋独自境界再現（`reviewIndependence: independent`） | ChatGPT Plus サブスク共有枠（0 トークン確認済み） | **No-go（HIGH 7 件 R1-1〜R1-7 / MEDIUM 5 件 R1-8〜R1-12）** |
| Phase 2C 独立再レビュー Round 2（`831a4f1`・読み取り専用） | `codex` / `gpt-6.3-astra` (`reasoningEffort: medium`) | リポジトリ無変更（0 行）・775/775 PASS・3-OS CI (`50204424774`) 全 PASS＋独自境界再現 | ChatGPT Plus サブスク共有枠 | **No-go（R1 の 8 件解消・4 件部分解消／R2-1〜R2-3 HIGH 3・R2-4 MEDIUM 1）** |
| Phase 2C 独立再レビュー Round 3（`33c07b5`・読み取り専用） | `codex` / `gpt-6.3-astra` (`reasoningEffort: medium`) | リポジトリ無変更（0 行）・778/778 PASS・3-OS CI (`50205217443`) 全 PASS＋独自境界再現 | ChatGPT Plus サブスク共有枠 | **No-go（R2-2・R2-4 解消／R3-1 HIGH 1・R3-2 MEDIUM 1）** |
| Phase 2C 独立再レビュー Round 4（`6f41418`・読み取り専用） | `codex` / `gpt-6.3-astra` (`reasoningEffort: medium`) | リポジトリ無変更（0 行）・779/779 PASS・3-OS CI (`50205822536`) 全 PASS＋独自境界再現 | ChatGPT Plus サブスク共有枠 | **No-go（R3-2 解消／R4-1 HIGH 1）** |
| Phase 2C 独立再レビュー Round 5（`5b25f43`・読み取り専用） | `codex` / `gpt-6.3-astra` (`reasoningEffort: medium`) | リポジトリ無変更（0 行）・779/779 PASS・3-OS CI (`50206234542`) 全 PASS＋独自境界再現 | ChatGPT Plus サブスク共有枠 | **No-go（R5-1 HIGH 1）** |
| Phase 2C 独立再レビュー Round 6（`6a0e2b7`・読み取り専用） | `codex` / `gpt-6.3-astra` (`reasoningEffort: medium`) | リポジトリ無変更（0 行）・779/779 PASS・独自境界再現（悪意ある getter / revoked Proxy 等）全 PASS | ChatGPT Plus サブスク共有枠 | **Go（残存指摘 0 件・3-OS CI `50206639077` 全 OS SUCCESS 確認済み）** |

### Phase 2C 独立レビュー指摘事項と親の裁定（Rounds 1〜6 全件）

| ラウンド | 重大度・ID | 指摘内容と根拠 | 親の裁定・根本対応と固定コミット |
|---|---|---|---|
| **Round 1** (`145c9a7`) | **R1-1〜R1-7 (HIGH 7)** | `runtimeMode` の起動ポート未伝播（R1-1）、推論強度オプション欠落・固有値通過（R1-2）、実行先不一致の `unobserved` 化（R1-3）、`send` 直前の UI 並行変更見逃し（R1-4）、応答喪失復旧時の不一致無視（R1-5）、起動確認済み取消での予約解放（R1-6）、不正/重複 `Content-Length` 本文の NDJSON 再実行（R1-7） | **全 7 件採用・修正＋回帰テスト追加**（`831a4f1`）。`runtimeMode` 伝播と CLI 事前拒否、`effortOptionIds` 必須一致、判別可能 `routeCheck`、`send` 直前再照合、`dispatch-expectation` 永続化と復旧/取消共通検証、起動確認済み取消の `settled` 固定、`#abortFraming()` 導入。R1-1/2/4/6 は Round 2 で完全解消 |
| Round 1 | **R1-8〜R1-12 (MEDIUM 5) + Win CI** | `dryRun` の DB 変更による後続計画阻害（R1-8）、同一冪等キー別要求の成功扱い（R1-9）、計画外 `TaskPacket` 通過（R1-10）、Windows `.cmd` 既定パケット拒否と起動前拒否の `UNKNOWN_OUTCOME` 化（R1-11）、`MOCHIYA_*`/`T3_*` 包括環境変数許可（R1-12）、Windows CI の `PATH` 区切りテスト不具合 | **全件採用・修正＋回帰テスト追加**（`831a4f1`）。`dryRun` 無書込み化、要求 SHA-256 フィンガープリント衝突拒否、計画範囲/基準コミット/目的検証、Windows シム向け base64url パケット符号化と `PRE_LAUNCH_REJECTED` 予約解放、明示非秘密環境変数リスト化、`path.delimiter` 対応。R1-8/9/10/12 は Round 2 で完全解消 |
| **Round 2** (`831a4f1`) | **R2-1〜R2-3 (HIGH 3) / R2-4 (MEDIUM 1)** | `configure` 失敗時の部分モデル観測喪失（R2-1）、非英字先頭ヘッダー（`-Content-Length`）本文の NDJSON 実行（R2-2）、外部 MCP 起動後応答不正の `preLaunchRejected: true` 誤分類（R2-3）、正常復旧時の `DecisionRecord.executed` 未記録（R2-4） | **全 4 件採用・修正＋回帰テスト追加**（`33c07b5`）。`observedModel` と不可逆 `pm_<32hex>` 指紋導入、`{`/`[`・ASCII 英字以外の先頭バイト即時フレーム遮断、`T3AdapterRejectedError` 既定 `preLaunchRejected = false` 化、完全観測ルートの `unobserved = false` 化。R2-2/R2-4 は Round 3 で完全解消 |
| **Round 3** (`33c07b5`) | **R3-1 (HIGH) / R3-2 (MEDIUM)** | 外部起動成功後のクライアント例外（`preLaunchRejected: true`）伝播（R3-1）、`pm=` 欠落の旧形式チェックポイント復旧時の部分観測検知漏れ（R3-2） | **全 2 件採用・修正＋回帰テスト追加**（`6f41418`）。`launchThread` 以降の `normalizePostLaunchError` 適用、旧形式 `routeLabel` の `canonicalRouteId` 暗号検証復元＋欠落時フェイルクローズ化。R3-2 は Round 4 で完全解消 |
| **Round 4** (`6f41418`) | **R4-1 (HIGH)** | 起動後の同期 throw（`interruptThread` 同期例外・`threadId` getter 同期例外）の正規化漏れ | **採用・修正＋回帰テスト追加**（`5b25f43`）。`client.launchThread()` から事後検証・`interruptThread`・返却までを単一 `try/catch` で包括保護 |
| **Round 5** (`5b25f43`) | **R5-1 (HIGH)** | 悪意ある例外オブジェクトの `preLaunchRejected` getter による throw / 値反転（初回 `false`→次回 `true`） | **採用・根本修正＋回帰テスト追加**（`6a0e2b7`）。`normalizePostLaunchError` が常に新規 `T3AdapterRejectedError(reason, false)` を生成し外部例外を返さない設計＋`isPreLaunchRejection` のデータプロパティ限定（getter 非呼出し）。Round 6 で **完全解消・残存指摘 0 件・Go** |

---

## Phase 3（AO-010 / Issue #10 / PR #21）委譲・検証・独立レビュー記録（2026-12-18）

| 作業 | 希望モデル・強度 | 実際の実行先・確認方法 | 課金元・共有枠の確認可否 | 判定と制約 |
|---|---|---|---|---|
| 親（設計統括・Wave 統合・E2E 結合・Rounds 3〜18 修正・PR 管理） | Antigravity 親モデル | 0 トークン残量確認の上で Wave 分割・契約統合・全指摘の根本修正と 3 環境・3-OS CI 検証を実施 | `agy usage --json`（0 トークン） | **PASS**。マージせず PR #21（`feat/ao-009-mcp-cli-t3-adapter` 積み上げ）で保留 |
| AO-010 Wave 1A（Worktree Integrator `RG-HIGH-7`・Quality Gate・子再委譲監査） | `claudeAgent` / `claude-sonnet-5-5` (`effort: high`) | `delegate_task` 完了後、`src/core/worktree/`・`src/core/quality-gate/`・単体テスト 35 件 PASS を再検証 | Claude Max サブスク共有枠（0 トークン確認済み） | **PASS**。コミット `6954b6f` |
| AO-010 Wave 1B（安全フェイルオーバー・DAG ランナー・親モデル切替） | `claudeAgent` / `claude-opus-5-5` (`effort: high`) | `delegate_task` 完了後、`src/core/failover/`・`src/core/orchestrator/`・自律実行結合テスト統合で 3 環境 851/851 PASS | Claude Max サブスク共有枠 | **PASS**。コミット `6954b6f` |
| Phase 3 独立レビュー Round 1（`6954b6f`・読み取り専用） | `codex` / `gpt-6.3-astra` (`reasoningEffort: medium`) | リポジトリ無変更（0 行）・`git archive` 複製 851/851 PASS＋実 Git 独自再現（`reviewIndependence: independent`） | ChatGPT Plus サブスク共有枠（0 トークン確認済み） | **No-go（HIGH 7 件 R1-1〜R1-7 / MEDIUM 6 件 R1-8〜R1-13）** |
| AO-010 Wave 2A / 2B（Round 1 全 13 件修正） | Wave 2A: `claude-sonnet-5-5` / Wave 2B: `claude-opus-5-5` | Worktree・Quality Gate・Failover・DAG Runner の全 13 件を修正・回帰テスト追加 | Claude Max サブスク共有枠 | **PASS**。コミット `1fc2ebc` |
| Phase 3 独立再レビュー Round 2（`1fc2ebc`・読み取り専用） | `codex` / `gpt-6.3-astra` (`reasoningEffort: medium`) | リポジトリ無変更（0 行）・実 Git 独自再現（`reviewIndependence: independent`） | ChatGPT Plus サブスク共有枠 | **No-go（11 解消・2 部分解消／R2-1〜R2-3 HIGH 3・R2-4 MEDIUM 1＋Win/macOS CI 互換修正要）。Quality Gate / Failover / DAG Runner は以後指摘 0 件で確定** |
| AO-010 Wave 3（Round 2 全 4 件＋3-OS CI 互換修正） | `claudeAgent` / `claude-sonnet-5-5` (`effort: high`) | `--no-relative`・ルート統一・パス正規化・3-OS 互換を修正 | Claude Max サブスク共有枠 | **PASS**。コミット `5bfaed4` |
| Phase 3 独立再レビュー Rounds 3〜9（`5bfaed4`〜`81d34ee`・読み取り専用） | `codex` / `gpt-6.3-astra` (`reasoningEffort: medium`) | 各ラウンド実 Git 独自再現・3 環境検証（`reviewIndependence: independent`） | ChatGPT Plus サブスク共有枠 | ライブチェックアウト統合方式の TOCTOU・競合限界を順次解消し、純オブジェクトストア統合へ刷新 |
| Phase 3 独立再レビュー Rounds 10〜13（`b2ce43e`〜`36f7444`・読み取り専用） | `codex` / `gpt-6.3-astra` (`reasoningEffort: medium`) | 各ラウンド実 Git 独自再現・3-OS CI 検証（`reviewIndependence: independent`） | ChatGPT Plus サブスク共有枠 | `--no-replace-objects`、ゼロ OID 作成専用公開、`refs/mochiya/integrations/*` 名前空間分離で **`integrateSequentially` は Round 14 以降指摘 0 件で完全確定** |
| Phase 3 独立再レビュー Rounds 14〜18（`5d96229`〜`67c6da5`・読み取り専用） | `codex` / `gpt-6.3-astra` (`reasoningEffort: medium`) | 各ラウンド実 Git 独自再現・3-OS CI 検証（`reviewIndependence: independent`） | ChatGPT Plus サブスク共有枠 | `cleanupWorktree` の dirty worktree 非破壊保全（`writerStopped: true`・vault 隔離・排他 `index.lock`/`HEAD.lock`/`locked`・非再帰 `rmdir(2)`・生 Buffer `readlinkSync`・原子 `linkSync`/`symlinkSync` 復元・`<linkedGitDir>` 原子隔離・`chmod 000` 外部ロック復元）を完成 |
| Phase 3 独立再レビュー Round 19（`6177778`・読み取り専用） | `codex` / `gpt-6.3-astra` (`reasoningEffort: medium`) | リポジトリ無変更（0 行）・`git archive` 複製 890/890 PASS・実 Git 独自再現全 PASS（`reviewIndependence: independent`） | ChatGPT Plus サブスク共有枠 | **Go（R18-1 完全解消・新規指摘 HIGH 0 / MEDIUM 0 / LOW 0・Issue #10 受入条件全 PASS・3-OS CI 確認済み）** |

### Phase 3 独立レビュー主要指摘事項と親の裁定（Rounds 1〜19 要約）

| ラウンド | 重大度・ID | 指摘内容と根拠 | 親の裁定・根本対応と固定コミット |
|---|---|---|---|
| **Round 1** (`6954b6f`) | **R1-1〜R1-7 (HIGH 7) / R1-8〜R1-13 (MEDIUM 6)** | コピー両端スコープ検証（R1-1）、マージ後ツリー再検証（R1-2）、保護ブランチ既定 `production`（R1-3）、`\` パス解釈（R1-4）、`high`/`critical` 承認ゲート非緩和（R1-5）、プール除外漏れ（R1-6）、親切替重複送信（R1-7）、空実装者レビュー拒否（R1-8）、DAG 途中中断・監査・空 `HOME` テスト互換（R1-9〜R1-13） | **全 13 件採用・Wave 2A/2B 修正＋回帰テスト追加**（`1fc2ebc`）。Quality Gate・Failover・DAG Runner の指摘は Round 2 で完全解消 |
| **Round 2** (`1fc2ebc`) | **R2-1〜R2-3 (HIGH 3) / R2-4 (MEDIUM 1)** | `diff.relative=true`・サブディレクトリ `repoDir` 迂回（R2-1）、統合失敗時復旧（R2-2）、ベース配下 symlink 作成拒否（R2-3）、大文字小文字区別（R2-4）＋Win/macOS CI 互換 | **全 4 件採用・Wave 3 修正**（`5bfaed4`） |
| **Rounds 3〜9** (`5bfaed4`〜`81d34ee`) | **R3〜R9 (Worktree 統合の保護ブランチ・並行編集保全)** | `diff.ignoreSubmodules=all` 下の gitlink、symlink+`..`、`merge --abort` によるステージ変更消失、保護ブランチ `HEAD` 切替競合、ignore ファイル上書き | **全件採用・純オブジェクトストア方式へ根本刷新**（`68d289f`〜`b2ce43e`）。ベース作業ツリー・`.git/index` を一切触らず不変ツリーからコミット構築 |
| **Rounds 10〜13** (`b2ce43e`〜`36f7444`) | **R10〜R13 (`integrateSequentially` 最終堅牢化＋`cleanupWorktree` 基盤)** | `git replace` 迂回（R10-2）、`refs/heads/*` 公開と `git switch`/`switch --orphan` 競合（R10-1/R11-1/R12-1/R13-1）、自動ロールバック禁止（R11-2）、`cleanupWorktree` の ignore・index 省略フラグ・遅延ファイル（R10-3/R11-3/R11-4/R12-2/R13-2） | **全件採用・根本対応**（`4239b0c`〜`5d96229`）。全 Git 呼出に `--no-replace-objects`、`refs/mochiya/integrations/<targetBranch>` へのゼロ OID 作成専用原子公開により **`integrateSequentially` は Round 14 以降指摘 0 件** |
| **Rounds 14〜17** (`5d96229`〜`ab35526`) | **R14〜R17 (`cleanupWorktree` 非破壊保全の厳密化)** | 退避後ステージ変更・`HEAD` 基準（R14-1/R15-2）、復元競合時の vault 保護と非上書き原子復元（R14-2/R15-1/R16-1）、オープン FD/cwd 検知（R14-3）、`core.fileMode` 実行ビット（R14-4）、`.gitattributes` 順序（R14-5）、排他 `locked` 所有トークンと原子隔離（R16-2/R17-1）、非 UTF-8 symlink 生 Buffer 照合（R17-2） | **全件採用・根本対応**（`7ab7a62`〜`67c6da5`）。排他 `index.lock`/`HEAD.lock`/`locked`、`linkSync`/`symlinkSync` 非上書き復元、`<linkedGitDir>` 原子隔離、`readlinkSync(..., { encoding: 'buffer' })` を実装 |
| **Round 18** (`67c6da5`) | **R18-1 (HIGH 1)** | `chmod 000` 等の読取り不能な外部 `locked` ファイルで `releaseWorktreeLockIfOwned()` が隔離先を元位置へ戻さずロック無効化 | **採用・根本修正＋回帰テスト追加**（`6177778`）。`lstatSync().isFile()` かつ内容一致のみ所有と判定し、読取り失敗・非通常ファイルは外部ロックとして `linkSync` 復元（復元不能時は `RESTORE_CONFLICT` 返却・隔離先保全）。Round 19 で **完全解消・残存指摘 0 件・Go** |

---

## AO-016（Issue #22）実行時構成の実接続 委譲・検証・独立レビュー記録（2026-12-18）

| 作業 | 希望モデル・強度 | 実際の実行先・確認方法 | 課金元・共有枠の確認可否 | 判定と制約 |
|---|---|---|---|---|
| 親（G-PLAN 作成・裁定・統合・Rounds 9〜11 の小規模修正・PR 管理） | `claudeAgent` / `claude-opus-5-5` (`effort: medium`) | 各 Wave の差分を allowedPaths と照合し、統合後に `npm test` を再実行 | `claude auth status --json` で claude.ai 認証・`max` を確認。残量は 0 トークン経路で未取得（不明・100% 扱いなし） | **PASS**。G-PLAN はユーザー承認済み |
| Wave 1〜8（初期実装・Round 1〜7 指摘の修正） | `claudeAgent` / `claude-sonnet-5-5` (`effort: high`) | `delegate_task`（`isolation: worktree`）。起動後の `providerInstanceId` / `model` / `effort` が希望と一致することを確認。各 Wave 完了後に親が範囲照合・全テスト再実行 | Claude Max サブスク共有枠 | **PASS**。再委譲なし・push なし |
| 独立レビュー Rounds 1〜12（読み取り専用） | `codex` / `gpt-6.3-astra` (`reasoningEffort: medium`) | `delegate_task`（`isolation: worktree`）。各ラウンドで独自再現（モック・一時 DB・別プロセス）を実施（`reviewIndependence: independent`） | ChatGPT Plus サブスク共有枠 | Rounds 1〜11 **No-Go** → Round 12（`4469192`）**Conditional Go（3-OS CI 全成功が条件）・新規指摘 0 件** |

### AO-016 独立レビュー主要指摘事項と親の裁定（Rounds 1〜12 要約）

| ラウンド | 重大度・ID | 指摘内容 | 親の裁定・対応と固定コミット |
|---|---|---|---|
| **Round 1** (`341df82`) | HIGH 4 / MEDIUM 3 / LOW 1 | 起動直前の再取得が予約判定に未反映（R1-1）、await 中のカタログ失効（R1-2）、Codex 認証の部分文字列判定（R1-3）、`driverKind` 未照合（R1-4）、`capturedAt` 省略ファイルの鮮度（R1-5）、プラン識別子の平文保存（R1-6）、WAL 検査の不足（R1-7）、手順書不足（R1-8） | **全件採用**（`e47ad43`） |
| **Round 2** (`e47ad43`) | HIGH 3 / LOW 1 | 二重の再取得間隔管理による残量 0% 起動（R2-1）、追加枠キーの平文保存（R2-2）、Codex 認証の未知・失効形式受理（R2-3）、入力例の誤り（R2-4） | **全件採用**。観測世代の一元化、外部由来識別子のハッシュ化、出力全体の許可リスト化（`766cf5a`） |
| **Round 3** (`766cf5a`) | HIGH 2 | 起動処理内の再プローブ（R3-1）、T3 観測値の平文保存（R3-2） | **全件採用・構造変更**。起動コンテキストの凍結と同期ガード、観測値サニタイザ（`09cc389`） |
| **Round 4** (`09cc389`) | HIGH 1 / MEDIUM 1 / LOW 2 | 再検証中の取消後の起動（R4-1）、評価なし直接起動（R4-2）、例外時の後始末（R4-3）、threadId の平文例外（R4-4） | **全件採用**。起動許可と撤回、未評価起動の拒否、例外安全化、文書化（`54936f6`） |
| **Round 5** (`54936f6`) | HIGH 1 / MEDIUM 2 | 取消処理中の別タスク起動（R5-1）、許可なし bind（R5-2）、復旧との競合（R5-3） | **全件採用・構造変更**。Run 単位の直列化、復旧の排他、一度きりの起動トークン（`1c0d077`） |
| **Round 6** (`1c0d077`) | HIGH 2 / MEDIUM 2 / LOW 1 | 共有 DB 上の別サービスとの競合（R6-1・R6-2・R6-4）、起動許可の偽造（R6-3）、取消制約の文書（R6-5） | **全件採用・設計判断**: `--live` の DB は書込みプロセス 1 つに限定。永続状態での起動直前再評価、偽造不能トークン（`f868eb5`） |
| **Round 7** (`f868eb5`) | HIGH 2 / MEDIUM 1 | 非ライターによる必須窓の上書き（R7-1）、シンボリックリンク別名によるロック迂回（R7-2）、リース喪失後の書込み（R7-3） | **全件採用・構造変更**: DB 内のフェンス付き書込みリース（スキーマ v8）、非ライターの読み取り専用化（`990baa0`） |
| **Round 8** (`990baa0`) | HIGH 1 / MEDIUM 1 | 別プロセスのハードリンクによる二重ライター（R8-1）、未起動予約の取り残し（R8-2） | **全件採用**。`nlink` 検査、起動段階マーカー（スキーマ v9）、起動時の自動復旧（`852665c`） |
| **Round 9** (`852665c`) | HIGH 1 / MEDIUM 1 | 使用中サイドカーの入れ替え（R9-1）、別名での実体サイドカー見落とし（R9-2） | **全件採用・親が修正**。サイドカー同一性の固定、実パスでの検査と open（`a4c639f`） |
| **Round 10** (`a4c639f`) | MEDIUM 2 | 未作成 DB を指すシンボリックリンク（R10-1）、Windows での使用中ファイル rename（R10-2） | **全件採用・親が修正**（`d698a73`） |
| **Round 11** (`d698a73`) | MEDIUM 1 | 実パス解決と dangling 判定の間の競合（R11-1） | **採用・親が修正**。解決失敗時点で判定を確定（`4469192`）。対象外の脅威（動作中 DB ファイルの手動操作）との組合せだが、拒否を厳しくするだけの変更のため修正 |
| **Round 12** (`4469192`) | なし | R11-1 解消を独自再現で確認 | **Conditional Go**（3-OS CI 全成功が条件） |

- 脅威モデル（Round 10 以降に明示）: 単一ライターのリースは、複数プロセス・パスの別名・異常終了・引き継ぎ・通常の SQLite / OS の挙動による誤用を防ぐ。動作中の SQLite ファイルを手作業で意図的に操作する行為は対象外（LOW）。
- 既知の制約（ガイドに記載）: `--live` の DB は `--live` のプロセスだけが書く／書込みプロセス以外からの取消は不可／既定構成では実行中スレッドを中断できない／壊れた・他ホストのリース記録は手動で解消。
- 3-OS CI（`4469192`、[run 50299490053](https://github.com/N0ntar0/Mochiya/actions/runs/50299490053)）: Linux / Windows / macOS すべて成功し、Round 12 の条件を満たして **Go**。Windows では使用中サイドカーの rename を OS が `EBUSY` で拒否したため、R9-1 の 2 テストは理由付きの `not-run`（入れ替え自体が起きない）。それ以外のハードリンク・シンボリックリンクのテストは Windows でも実行・成功。

---

## AO-017（Issue #26）Codex 実機 CLI 互換修正 委譲・検証・独立レビュー記録（2026-12-18）

| 作業 | 希望モデル・強度 | 実際の実行先・確認方法 | 課金元・共有枠 | 判定と制約 |
|---|---|---|---|---|
| 親（実機測定・G-PLAN 記録・統合・R1 修正・PR 管理） | `claudeAgent` / `claude-opus-5-5` | 実機 `codex login status`・`codex app-server` の出力形式を 0 トークンで測定。修正後に実機で `CodexQuotaSource`（`schemaStatus: ok`）と `doctor --live`（codex `subscription-verified`・`chatgpt_plus: fresh`）を確認 | Claude Max | **PASS** |
| Wave 1（実装） | `claudeAgent` / `claude-sonnet-5-5` (`effort: high`) | `delegate_task`（`isolation: worktree`）。実行先一致を確認。親が範囲照合・全テスト再実行 | Claude Max | **PASS**（`d8d35f1`） |
| 独立レビュー Round 1（`d8d35f1`・読み取り専用） | `codex` / `gpt-6.3-astra` (`reasoningEffort: medium`) | 独自再現あり（`reviewIndependence: independent`） | ChatGPT Plus | **Conditional Go**（HIGH 0 / MEDIUM 0 / LOW 2） |

| 重大度・ID | 指摘内容 | 親の裁定・対応 |
|---|---|---|
| R1-1 (LOW) | stdout が出力上限とちょうど同じ長さのとき stdin が閉じず、タイムアウトまで待つ | **採用・親が修正**。上限到達（`>=`）で閉じる。境界値テストを追加し、修正を外すと失敗することを確認 |
| R1-2 (LOW) | 細かいチャンクごとに出力全体を連結・再解析して処理量が二次的に増える | **採用・親が修正**。`StringDecoder` による差分復号と、判定済みの行を記録する検出器。マルチバイト分割・伸びる出力のテストを追加 |

- レビュアーの条件（R1-1 の修正と境界値テスト）を満たし **Go**。
## AO-018（Issue #27）照合後の Run / Task 前進 委譲・検証・独立レビュー記録（2026-12-18）

| 作業 | 希望モデル・強度 | 実際の実行先・確認方法 | 課金元・共有枠 | 判定と制約 |
|---|---|---|---|---|
| 親（不具合の実機観測・統合・R1 修正・PR 管理） | `claudeAgent` / `claude-opus-5-5` | 初回 `--live` 実行で、照合後に Run / Task が `RUNNING` のまま残ることを観測。範囲照合・全テスト再実行 | Claude Max | **PASS** |
| Wave 1（実装） | `claudeAgent` / `claude-sonnet-5-5` (`effort: high`) | `delegate_task`（`isolation: worktree`）。実行先一致を確認 | Claude Max | **PASS**（`58f2800`） |
| 独立レビュー Round 1（`58f2800`） | `codex` / `gpt-6.3-astra` (`reasoningEffort: medium`) | 独自再現あり（`reviewIndependence: independent`） | ChatGPT Plus | **No-Go**（HIGH 1 / LOW 1） |
| 独立レビュー Round 2（`10fb838`） | 同上 | 独自再現で R1 解消を確認 | ChatGPT Plus | **Go**（新規指摘 0 件） |

| 重大度・ID | 指摘内容 | 親の裁定・対応 |
|---|---|---|
| R1-1 (HIGH) | 古い attempt への再報告で、後続 attempt が実行中・失敗済みでも Task / Run を成功にできた | **採用・親が修正**（`10fb838`）。検証待ちの一覧と再報告の適格性を共通の判定（最新 attempt が成功・未解決の attempt なし）に統一し、それ以外は `notLatestAttempt` で拒否 |
| R1-2 (LOW) | 停止中の Run に、実行できない検証待ちが表示された | **採用・親が修正**（`10fb838`）。停止中は一覧に出さない |

- 未解決: `RECONCILED_FAILED` 後の `replan_task` が例外になる（別 Issue 候補）。DAG runner 独自の復旧は対象外。
## AO-019（Issue #28）タスクファイルから run 入力を組み立てる補助 委譲・検証・独立レビュー記録（2026-12-18）

| 作業 | 希望モデル・強度 | 実際の実行先・確認方法 | 課金元・共有枠 | 判定と制約 |
|---|---|---|---|---|
| 親（課題の実機観測・統合・R1/R2 修正・PR 管理） | `claudeAgent` / `claude-opus-5-5` | 初回 `--live` 実行で手書き入力が 2 回拒否されたことを観測。実リポジトリで `task show` を確認。範囲照合・全テスト再実行 | Claude Max | **PASS** |
| Wave 1（実装） | `claudeAgent` / `claude-sonnet-5-5` (`effort: high`) | `delegate_task`（`isolation: worktree`）。実行先一致を確認 | Claude Max | **PASS**（`ca6150a`） |
| 独立レビュー Round 1（`ca6150a`） | `codex` / `gpt-6.3-astra` (`reasoningEffort: medium`) | 独自再現あり（`reviewIndependence: independent`） | ChatGPT Plus | **Conditional Go**（HIGH 1 / MEDIUM 1 / LOW 3） |
| 独立レビュー Round 2（`d4c09a9`） | 同上 | 独自再現で R1 の解消を確認 | ChatGPT Plus | **Conditional Go**（LOW 1） → 親が修正して条件を満たし **Go** |

| 重大度・ID | 指摘内容 | 親の裁定・対応 |
|---|---|---|
| R1-1 (HIGH) | 未知の YAML タグで、パーサーの警告が入力行（秘密値を含み得る）をそのまま stderr に出した | **採用・親が修正**。`parseDocument` で警告・エラーを検査し固定文言で拒否。実 CLI を子プロセスで実行して stderr を検査するテストを追加 |
| R1-2 (MEDIUM) | Git 設定（`status.showUntrackedFiles=no`）で未追跡ファイルを見落とした | **採用・親が修正**。`--untracked-files=normal --ignore-submodules=none` を明示 |
| R1-3 (LOW) | 進行中の操作の確認失敗をクリーンと表示した | **採用・親が修正**。判定不能は dirty 扱い |
| R1-4 (LOW) | Issue 指定の既存ガイドに使い方がない | **採用・親が修正**。`live-runtime-guide.md` に `--task` の節を追加（既存テストの禁止条件を本来の意図に絞った） |
| R1-5 (LOW) | `task show` の出力に YAML アンカーが含まれた | **採用・親が修正** |
| R2-1 (LOW) | 判定不能時に既知の変更パスが一部だけ残り、書込み範囲との重なりを否定できた | **採用・親が修正**。判定不能時は変更パスを列挙しない |

---

## AO-020（Issue #32）照合で失敗が確定した後の replan_task 委譲・検証・独立レビュー記録（2026-12-19）

| 作業 | 希望モデル・強度 | 実際の実行先・確認方法 | 課金元・共有枠 | 判定と制約 |
|---|---|---|---|---|
| 親（G-PLAN 記録・統合・R2 修正・PR 管理） | `claudeAgent` / `claude-opus-5-5` | 範囲照合・全テスト再実行。R2-1 を修正し障害注入テストを追加 | Claude Max | **PASS** |
| Wave 1 / Wave 2（実装・R1 修正） | `claudeAgent` / `claude-sonnet-5-5` (`effort: high`) | `delegate_task`（`isolation: worktree`）。実行先一致を確認 | Claude Max | **PASS**（`af90935` / `9263940`） |
| 独立レビュー Round 1（`af90935`） | `codex` / `gpt-6.3-astra` (`reasoningEffort: medium`) | 読み取り専用（`reviewIndependence: independent`） | ChatGPT Plus | **Conditional Go**（MEDIUM 2 / LOW 1） |
| 独立レビュー Round 2（`9263940`） | 同上 | 障害注入で独自再現 | ChatGPT Plus | **Conditional Go**（MEDIUM 1） → 親が修正して条件を満たし **Go** |

| 重大度・ID | 指摘内容 | 親の裁定・対応 |
|---|---|---|
| R1-1 (MEDIUM) | 旧版で適用済みの再計画を、更新後に再び適用して二重に計数できた | **採用**（`9263940`）。旧版データの形（確定済み失敗チェックポイントあり・`result-reported` なし）を適用済みとみなし、迷う場合は拒否 |
| R1-2 (MEDIUM) | Run が既に REPLAN のとき、後続 Task の旧計画が失効しなかった | **採用**（`9263940`）。Run の遷移の有無ではなく判断の内容で計画を失効 |
| R1-3 (LOW) | 再利用するチェックポイントと適用時の予算評価が食い違った | **採用**（`9263940`）。適用時の予算判定を印に固定語彙で記録 |
| R2-1 (MEDIUM) | 通常経路のトランザクション境界により、途中で止まると新規データが旧版の適用済みと誤認された | **採用・親が修正**。`report_result(failed)` と通常の `replan_task` を分類から最後の記録まで 1 トランザクションに。障害注入の回帰テストを追加 |

- 範囲外（レビュアー裁定: 現行仕様では許容）: 停止中・終端の Run でも適用の印が書かれる件は、再開機能を追加するときに別 Issue で扱う。

---

## AO-023（Issue #38）CLI の report / status コマンド 委譲・検証・独立レビュー記録（2026-12-19）

| 作業 | 希望モデル・強度 | 実際の実行先・確認方法 | 課金元・共有枠 | 判定と制約 |
|---|---|---|---|---|
| 実装（Mochiya を使った開発の 4 回目） | Mochiya のルーターが選定: `claudeAgent::claude-opus-5-5::high`（Mode A） | `run --live --task` で起動。起動後の照合で実行先一致。許可パス 3 ファイルのみ変更を親が確認 | Claude Max（Mochiya の予約・精算経由） | **PASS**。完了は新しい `status` / `report` コマンド自身で確定（`SUCCEEDED`） |
| 親（Issue 作成・確認・R1 修正・PR 管理） | `claudeAgent` / `claude-opus-5-5` | 差分・全テスト再実行 | Claude Max | **PASS** |
| 独立レビュー Round 1 | `codex` / `gpt-6.3-astra` (`reasoningEffort: medium`) | 独自再現あり（`reviewIndependence: independent`） | ChatGPT Plus | **Conditional Go**（HIGH 1 / LOW 2） → 親が修正して条件を満たし **Go** |

| 重大度・ID | 指摘内容 | 親の裁定・対応 |
|---|---|---|
| R1-1 (HIGH) | YAML の複合キー（コレクションのキー）の内容が、`toJS()` の Node 警告として stderr に出る | **採用・親が修正**。`parseDocument(..., { stringKeys: true })` で変換前にエラーとして拒否。同じ読み方の `task-input.ts`（AO-019）も修正。子プロセスで stderr を検査する回帰テスト |
| R1-2 (LOW) | live の DB で `status` の次操作案内に `--live` がない | **採用**。`--live` と同じ `--db` 等の指定を案内 |
| R1-3 (LOW) | 初回の品質ゲート未合格時に再報告の案内が出ない | **採用**。この attempt が検証待ちなら再報告の手順を表示 |

---

## AO-022（Issue #37）ルーティングの同点解消 委譲・検証・独立レビュー記録（2026-12-19）

| 作業 | 希望モデル・強度 | 実際の実行先・確認方法 | 課金元・共有枠 | 判定と制約 |
|---|---|---|---|---|
| 親（原因調査・G-PLAN・範囲追加の裁定・R2 修正・PR 管理） | `claudeAgent` / `claude-opus-5-5` | 実カタログ・実使用量での `plan --dry-run` 比較（文書タスク: Haiku high → low、機能タスク: Opus high → Sonnet low）。範囲照合・全テスト再実行 | Claude Max | **PASS** |
| Wave 1 / Wave 2（実装・R1 修正） | `claudeAgent` / `claude-sonnet-5-5` (`effort: high`) | `delegate_task`（`isolation: worktree`）。実行先一致を確認 | Claude Max | **PASS**（`931e7b9` / `102454e`） |
| 独立レビュー Round 1（`931e7b9`） | `codex` / `gpt-6.3-astra` (`reasoningEffort: medium`) | 匿名 fixture で独自再現（`reviewIndependence: independent`） | ChatGPT Plus | **Conditional Go**（HIGH 1 / MEDIUM 1） |
| 独立レビュー Round 2（`505be38`） | 同上 | 独自再現 | ChatGPT Plus | **Conditional Go**（MEDIUM 1） → 親が修正して条件を満たし **Go** |

| 重大度・ID | 指摘内容 | 親の裁定・対応 |
|---|---|---|
| R1-1 (HIGH) | complexity 由来の最低推論強度がなく、既定のコスト係数で complexity 5 でも `low` が選ばれた（AO-004 §3 の未実装部分が顕在化） | **採用・範囲追加**（Issue #37 に記録）。`modePolicy.minEffortByComplexity`（既定 1–2: low / 3: medium / 4–5: high）を HF-5 で強制（`effort-below-floor`）。下位設定による引き下げは拒否 |
| R1-2 (MEDIUM) | 係数表の一部指定で、省略キー（1.0）を含む実効値の単調性が保証されなかった | **採用**。実効値で単調性を検証 |
| R2-1 (MEDIUM) | 独立レビュー必須時、HF-5 の前に組み合わせを 50 件で打ち切るため、経路の並び順次第で `paused` になった | **採用・親が修正**。組み合わせの生成前に下限未満の経路を除外。並び順を変えた回帰テストを追加 |

---

## AO-024（Issue #41）Antigravity を委譲可能にする 委譲・検証・独立レビュー記録（2026-12-19）

| 作業 | 希望モデル・強度 | 実際の実行先・確認方法 | 課金元・共有枠 | 判定と制約 |
|---|---|---|---|---|
| 親（実機測定・Issue 作成・裁定・R2 修正・PR 管理） | `claudeAgent` / `claude-opus-5-5` | `agy login --status` / `agy usage --json` の形式を 0 トークンで測定。実装後、`modelIds` を設定したコピーで `doctor --live` を実行し 3 プロバイダーの課金確認・4 プールの使用量 fresh を確認（申告前） | Claude Max | **PASS** |
| Wave 1 / Wave 2（実装・R1 修正） | `claudeAgent` / `claude-sonnet-5-5` (`effort: high`) | `delegate_task`（`isolation: worktree`）。実行先一致を確認 | Claude Max | **PASS**（`f907084` / `c93be7d`） |
| 独立レビュー Round 1（`f907084`） | `codex` / `gpt-6.3-astra` (`reasoningEffort: medium`) | 公式資料と静的確認（`reviewIndependence: independent`） | ChatGPT Plus | **Conditional Go**（MEDIUM 2 / LOW 1） |
| 独立レビュー Round 2（`c93be7d`） | 同上 | 静的確認 | ChatGPT Plus | **Conditional Go**（MEDIUM 1 / LOW 1） → 親が修正して条件を満たし **Go** |

| 重大度・ID | 指摘内容 | 親の裁定・対応 |
|---|---|---|
| R1-1 (MEDIUM) | 異なる quotaGroup が同じプールを共有すると、未報告グループのモデルが他グループの残量・課金根拠で選択された | **採用**。quotaGroup とプールを 1 対 1 に強制 |
| R1-2 (MEDIUM) | Google OAuth は Pay As You Go・AI credits の消費と両立し得る（公式資料）。OAuth とグループ報告だけでは追加課金なしを証明できない | **採用・範囲追加**（Issue #41 に記録）。個人設定での本人の申告（`billingAttestation: subscription-no-overflow`）を必須化。申告がなければ `unknown` |
| R1-3 (LOW) | アカウント部分の許可範囲が広い | **採用**。メールアドレス形式に限定 |
| R2-1 (MEDIUM) | グループ未指定の binding が、同じプールの申告済みグループの課金根拠・残量を継承できた | **採用・親が修正**。同一プロバイダー・同一プールでグループの有無の混在を拒否 |
| R2-2 (LOW) | 出力の空白の扱いがガイドの記述より広い | **採用・親が修正**。ガイドに空白・改行の正規化（Codex と同じ）を明記 |
## AO-012（Issue #12）実績収集・統計・評価 委譲・検証・独立レビュー記録（2026-12-19）

| 作業 | 希望モデル・強度 | 実際の実行先・確認方法 | 課金元・共有枠 | 判定と制約 |
|---|---|---|---|---|
| 親（着手判断・main 取込みの衝突解消・R2 修正・PR 管理） | `claudeAgent` / `claude-opus-5-5` | AO-022 取込み後の二重 import と予測値（コスト係数）を修正。範囲照合・全テスト再実行 | Claude Max | **PASS** |
| Wave 1 / Wave 2（実装・R1 修正） | `claudeAgent` / `claude-sonnet-5-5` (`effort: high`) | `delegate_task`（`isolation: worktree`）。実行先一致を確認 | Claude Max | **PASS**（`e9e44cf` / `1afce93`） |
| 独立レビュー Round 1（`b1b990c`） | `codex` / `gpt-6.3-astra` (`reasoningEffort: medium`) | 独自再現あり（`reviewIndependence: independent`） | ChatGPT Plus | **No-Go**（HIGH 2 / MEDIUM 3 / LOW 1） |
| 独立レビュー Round 2（`1afce93`） | 同上 | 独自再現あり | ChatGPT Plus | **Conditional Go**（MEDIUM 1 / LOW 2） → 親が修正して条件を満たし **Go** |

| 重大度・ID | 指摘内容 | 親の裁定・対応 |
|---|---|---|
| R1-1 (HIGH) | `stats` が書き込み可能な接続で DB を変更した（ジャーナル方式・移行） | **採用**。真の読み取り専用モード。古い・空のスキーマは固定文言で拒否し DB 不変 |
| R1-2 (HIGH) | 検証の再報告で、実績の更新が Task 成功と別トランザクションだった | **採用**。同じ最外トランザクションに統合 |
| R1-3 (MEDIUM) | 再報告で既知の任意証跡が消えた | **採用**。省略は既存値を保持、既知の値は上書きしない |
| R1-4 (MEDIUM) | 検証結果の一度限りの更新を強制できなかった | **採用**。確定値に限定し、V11 のトリガーで強制 |
| R1-5 (MEDIUM) | ルートの絞り込み入力が出力に再掲された | **採用**。形式を検証し、一致した正規 ID か `unmatched` だけを表示 |
| R1-6 (LOW) | 観測待ちの先頭 200 件で後続が滞留した | **採用**。カーソル走査 |
| R2-1 (MEDIUM) | 識別子の許可が自由文（人名など）を通した | **採用・親が修正**。識別子形式（空白なし）に限定 |
| R2-2 (LOW) | 1 回の走査上限（1 万件）を超えると先頭詰まりが再発した | **採用・親が修正**。走査位置を次回へ引き継ぎ、末尾で先頭へ戻る |
| R2-3 (LOW) | 窓別の観測不明件数が過少だった | **採用・親が修正**。観測の無い予測窓を unknown に算入（既存テストの期待値 0→1 を仕様どおりに更新） |
## AO-013（Issue #13）自動最適化 仕様策定 委譲・検証・独立レビュー記録（2026-12-19）

| 作業 | 希望モデル・強度 | 実際の実行先・確認方法 | 課金元・共有枠 | 判定と制約 |
|---|---|---|---|---|
| 親（タスク定義・Mochiya 実行・R2 修正・PR 管理） | `claudeAgent` / `claude-opus-5-5` | `mochiya run --live --task` で起動、`mochiya report` で確定。全テスト再実行 | Claude Max | **PASS** |
| 仕様執筆（Mochiya ルーター選定） | ルーター選定: `codex` / `gpt-6.2-sol` (`reasoningEffort: medium`) | complexity 3 のため HF-5 が `low` 強度・下位 Tier を除外。`delegate_task` 実行先一致を確認 | ChatGPT Plus | **PASS**（`68e7117`） |
| 独立レビュー Round 1（`68e7117`） | `codex` / `gpt-6.3-astra` (`reasoningEffort: medium`) | 静的確認（`reviewIndependence: independent`。執筆モデルと別モデル） | ChatGPT Plus | **No-Go**（MEDIUM 2 / LOW 1） |
| 独立レビュー Round 2（`7c4afd2`） | 同上 | 静的確認 | ChatGPT Plus | **No-Go**（MEDIUM 1 / LOW 1、文言の整合のみ） → 親が修正（`621bf22`）して **Go** |

| 重大度・ID | 指摘内容 | 親の裁定・対応 |
|---|---|---|
| R1-1 (MEDIUM) | 確定試行 30 件に取消・検証待ちが含まれ、成功率の有効母数が不足し得た | **採用**。成功率は各側・各セルで `sampleSize`（成功＋失敗）≥ 30 かつ異なるタスク 30 件以上を必須化。境界の受入項目を追加 |
| R1-2 (MEDIUM) | 上側見積りの非減少条件が、引き上げ候補の復元（引下げ）を拒否した | **採用**。非減少は候補の生成・評価・適用に限定し、復元は直前版との完全一致・スキーマ・HF-1〜HF-7 の独立規則で検証 |
| R1-3 (LOW) | 組み込み収集は `exact` を生成せず、消費事前値の変更条件を満たせない | **採用**。試行単位の測定経路ができるまで常に保留と明記 |
| R2-1 (MEDIUM) | §6.4 が許可リストの再検証を要求し、§2.2 の独立規則と矛盾 | **採用・親が修正**。§6.4 を独立規則 (a)〜(c) の再検証に変更 |
| R2-2 (LOW) | 「直前版より小さくなる復元」が完全一致条件と両立しない | **採用・親が修正**。「現在有効な適用版より小さくなる復元」に訂正 |
## AO-014（Issue #14）インストーラー・設定移行・doctor 拡張 委譲・検証・独立レビュー記録（2026-12-19）

| 作業 | 希望モデル・強度 | 実際の実行先・確認方法 | 課金元・共有枠 | 判定と制約 |
|---|---|---|---|---|
| 親（範囲確定・main 取込みの衝突解消・R3 修正・PR 管理） | `claudeAgent` / `claude-opus-5-5` | AO-012 `stats` と AO-014 `config` の CLI 統合を和集合で解消。範囲照合・全テスト再実行 | Claude Max | **PASS** |
| 実装・R1 修正・R2 修正 | `claudeAgent` / `claude-sonnet-5-5` (`effort: high`) | `delegate_task`。各修正に変異確認（修正を戻すと回帰テストが失敗）を実施 | Claude Max | **PASS**（`9563a63` / `3d15600` / `cfc7c2f`） |
| 独立レビュー Round 1（`9563a63`） | `codex` / `gpt-6.3-astra` (`reasoningEffort: medium`) | 一時ディレクトリでの独自再現あり（`reviewIndependence: independent`） | ChatGPT Plus | **No-Go**（HIGH 4 / MEDIUM 3 / LOW 1） |
| 独立レビュー Round 2（`3d15600`） | 同上 | 独自再現あり | ChatGPT Plus | **No-Go**（HIGH 2 / MEDIUM 1） |
| 独立レビュー Round 3（`cfc7c2f`） | 同上 | 独自再現あり・`npm test` 1,650 PASS | ChatGPT Plus | **Conditional Go**（LOW 1） → 親が修正して条件を満たし **Go** |

| 重大度・ID | 指摘内容 | 親の裁定・対応 |
|---|---|---|
| R1-1 (HIGH) | 配置先がホームのとき、`--global --yes` なしでホーム直下へ導入された | **採用**。実体パス比較（win32/darwin は大文字小文字を畳む）で project モードのホーム導入を拒否 |
| R1-2 (HIGH) | 改ざんした台帳で利用者ファイルを所有物と宣言し削除できた | **採用**。自動削除・退避なし上書きを信頼できる配布リストに限定（R2-1 で内容ハッシュまで強化） |
| R1-3 (HIGH) | 字下げされた正常な YAML を移行で破損し、`valid` を報告した | **採用**。ルートの字下げを維持し、移行後の構文エラーで書込み禁止。BOM 付きの別欠陥も修正 |
| R1-4 (HIGH) | 移行で 0600 の設定が 0644 になった | **採用**。一時ファイルを 0600 で作成し元の権限へ合わせてから置換 |
| R1-5 (MEDIUM) | 検査後に編集されたファイルが削除された | **採用**。破壊的操作の直前に種別・リンク・ハッシュを再検査 |
| R1-6 (MEDIUM) | doctor が未検証の文字列（未知キー名・台帳の版）を出力した | **採用**。規則名と件数に集約、版は semver 形式のみ表示 |
| R1-7 (MEDIUM) | Skill 配置先内の退避ファイルで doctor が FAIL した | **採用**。退避先を `.mochiya/backups/` へ移動 |
| R1-8 (LOW) | 台帳の親リンク検査が存在確認より後だった | **採用**。存在確認前と書込み直前に検査 |
| R2-1 (HIGH) | 台帳ハッシュを利用者の編集後内容に合わせると個人設定・Skill が削除された | **採用**。正本から作る配布内容のハッシュと一致する場合だけ削除。更新は常に退避付き |
| R2-2 (HIGH) | symlink 経由の移行でリンクが 0644 の通常ファイルに置換された | **採用**。通常ファイル以外を書込み前に拒否（終了コード 1） |
| R2-3 (MEDIUM) | doctor の `config` チェックが Zod パスの利用者キーを出力した | **採用**。スキーマ外のキーを `<key>` に置換。他経路の Zod パス出力は横断的な後続 Issue（レビュアーも妥当と裁定） |
| R3-1 (LOW) | 固定フィールド名と同名の record キー（例 `suitabilityPriors.modelId`）が露出した | **採用・親が修正**。`z.record` を値に持つフィールドの直後の要素は常に `<key>`。変異確認済み |
## Issue #47 Zod issue パスの利用者キー秘匿 委譲・検証・独立レビュー記録（2026-12-19）

| 作業 | 希望モデル・強度 | 実際の実行先・確認方法 | 課金元・共有枠 | 判定と制約 |
|---|---|---|---|---|
| 親（Issue 起票・R2 修正・PR 管理） | `claudeAgent` / `claude-opus-5-5` | R2 の探索打ち切り・偽 code を修正、変異確認・全テスト再実行 | Claude Max | **PASS** |
| 実装・R1 修正 | `claudeAgent` / `claude-sonnet-5-5` (`effort: high`) | `delegate_task`（`isolation: worktree`）。各修正に変異確認 | Claude Max | **PASS**（`511010d` / `6d0b6d9`） |
| 独立レビュー Round 1（`511010d`） | `codex` / `gpt-6.3-astra` (`reasoningEffort: medium`) | 独自再現あり（`reviewIndependence: independent`） | ChatGPT Plus | **Conditional Go**（MEDIUM 2 / LOW 2） |
| 独立レビュー Round 2（`6d0b6d9`） | 同上 | 独自再現あり・`npm test` 1,680 PASS | ChatGPT Plus | **Conditional Go**（MEDIUM 1 / LOW 1） → 親が修正して条件を満たし **Go** |

| 重大度・ID | 指摘内容 | 親の裁定・対応 |
|---|---|---|
| R1 (MEDIUM) | `redactValue()` が入れ子の ZodError の `message` をそのまま扱った | **採用**。Error 分岐を `summarizeError` に統一 |
| R2 (MEDIUM) | 固定フィールド名の集合による判定が `array(record)`・ルート record のキーを露出した | **採用**。ルートスキーマを辿る実装に変更し全呼出元へスキーマを渡す。スキーマ不明時は数値以外を全て `<key>` |
| R3 (LOW) | Claude / Antigravity の独自パス整形が残った | **採用**。`safeIssuePath` に統一 |
| R4 (LOW) | 形の不正な偽 ZodError で `summarizeError` が例外になった | **採用**。issue の形を検証し固定文言へフォールバック |
| R2-1 (MEDIUM) | 候補数・展開深度の上限で打ち切ると、未探索の record を無視して固定名を表示した | **採用・親が修正**。打ち切りを呼出元へ通知し、その位置以降を `<key>`。両上限の回帰テスト・変異確認 |
| R2-2 (LOW) | 偽 ZodError の任意 `code` を出力した | **採用・親が修正**。`ZodIssueCode` の既知値のみ許可 |
| 診断の減少 | スキーマを持たない CLI 最上位の設定エラーが `<key>.1.<key>:custom` になる。`superRefine` の文言は利用者 ID を補間するため非表示 | **許容**（レビュアー裁定）。ローダーで検証済みスキーマから安全なパスを持つ専用エラーへ変換する改善は後続候補 |

## AO-011 T3 Workflows アダプター（承認不要範囲） 委譲・検証・独立レビュー記録（2026-12-19）

| 作業 | 希望モデル・強度 | 実際の実行先・確認方法 | 課金元・共有枠 | 判定と制約 |
|---|---|---|---|---|
| 親（範囲確定・Windows CI 修正・R3 修正・PR 管理） | `claudeAgent` / `claude-opus-5-5` | Windows 専用のテスト失敗 3 件（環境変数の順序・パス区切り・POSIX 前提の SIGINT）と R3-1 を修正、変異確認 | Claude Max | **PASS** |
| 実装・R1 修正・R2 修正 | `claudeAgent` / `claude-sonnet-5-5` (`effort: high`) | `delegate_task`（`isolation: worktree`）。隔離 `--base-dir` の実 T3 v0.1.16 で E2E 6/6 PASS（`--with-agent` は not-run）。各修正に変異確認 | Claude Max | **PASS**（`fe6b034` / `a8306d8` / `2d3da4e`） |
| 独立レビュー Round 1（`fe6b034`） | `codex` / `gpt-6.3-astra` (`reasoningEffort: medium`) | 実 Controller の契約（`src/mcp/service.ts`）と照合（`reviewIndependence: independent`） | ChatGPT Plus | **No-Go**（HIGH 5 / MEDIUM 4） |
| 独立レビュー Round 2（`a8306d8`） | 同上 | 独自再現あり・対象テスト 86 PASS | ChatGPT Plus | **No-Go**（HIGH 3 / MEDIUM 1） |
| 独立レビュー Round 3（`58815a6`） | 同上 | 対象テスト 82 PASS | ChatGPT Plus | **Go**（LOW 2） |

| 重大度・ID | 指摘内容 | 親の裁定・対応 |
|---|---|---|
| R1-1 (HIGH) | 実 Controller の dry-run は常に `dispatchable: false` で、実運用では承認前に必ず止まった。偽 Controller が `true` を返し隠していた | **採用**。受理された dry-run の `selected` を進める計画とし、起動可否は `run` 時に再検査。実 CLI の統合テストを追加 |
| R1-2 (HIGH) | 応答喪失後の `run` 再送が計画 ID の再採番で衝突し、重複時も `launched:false` だった | **採用**。`run` の前に `status` で突き合わせる reconcile-first に変更（計画 ID はサーバー採番のため固定不可） |
| R1-3 (HIGH) | 承認の `ask` 待ち中に完了 signal を送れ、取消との競合で偽の成功を返した | **採用**。待機名の一致を必須化し、送信後のバッファ・取消を検出して `sent:false` |
| R1-4 (HIGH) | E2E のガード付き show/signal が親の `T3CODE_*` を継承した | **採用**。すべての T3 呼出しに同じ隔離環境を強制する実行器 |
| R1-5 (HIGH) | 耐久ステップ結果に packet 全体・stderr・例外本文が残った | **採用**。固定コード・識別子・ダイジェストのみ保存 |
| R1-6 (MEDIUM) | 終了確認の前に attempt を確定せず、別の attempt を精算し得た | **採用**。`ask` 前に attempt を束縛し報告前に再検証 |
| R1-7 (MEDIUM) | 利用誤り・未分類の失敗も再試行し、probe は割当超過後も再実行し得た | **採用**。timeout と起動失敗のみ再試行、他は fail-closed |
| R1-8 (MEDIUM) | 配置した probe の相対 import が解決できず、失敗した agent 結果も合格扱いだった | **採用**。配置時に import を書換え、成功と timeout を個別に検証 |
| R1-9 (MEDIUM) | Windows の `.cmd` 起動・spawn エラー・fd・SIGINT 時の後始末 | **採用**。node 起動／`t3.exe` 解決、error 処理、fd close、後始末の一元化 |
| R2-1 (HIGH) | 突合せが起動前に取消された attempt 等も `launched` にした | **採用**。RUNNING かつ一致する DISPATCHED 意図が各 1 件の場合のみ起動済み。終端・未起動・不明は個別に扱い再起動しない |
| R2-2 (HIGH) | 承認ダイジェストが `modifier`・`refreshQuota` 等を含まなかった | **採用**。揮発値 3 項目を除く plan と packet 全体をハッシュ化（未知の新フィールドも既定で対象） |
| R2-3 (HIGH) | 完了確認の待機中に lease が替わると別の attempt を精算し得た | **採用**。`ask` に示した (run, task, attempt) の組を固定し、lease と Controller 状態を照合 |
| R2-4 (MEDIUM) | 500 文字で切った分類で、末尾の割当超過を基盤障害として再試行した | **採用**。全文の拒否語検索を先に行い、長大で曖昧なものは再試行しない |
| R3-1 (LOW) | Windows では環境変数名の大小文字が区別されず `T3Code_Home` 等が残り得た | **採用・親が修正**。大文字化して判定、混在ケースのテストと変異確認 |
| R3-2 (LOW) | SIGINT テストの Windows スキップで全 CLI 呼出しの環境隔離検証も外れた | **許容**（レビュアー裁定）。環境注入の単体テストが Windows でも走る。正常終了シナリオへの分離は後続候補 |
| 範囲外 | 実モデル `T3.agent` E2E とライブ T3 の Labs 有効化 | **未実施**。割当消費・ライブ設定変更のため利用者承認待ち。Issue #11 は open のまま |

## zod 3 → 4 移行（Dependabot #18 の置換） 委譲・検証・独立レビュー記録（2026-12-19）

| 作業 | 希望モデル・強度 | 実際の実行先・確認方法 | 課金元・共有枠 | 判定と制約 |
|---|---|---|---|---|
| 親（範囲確定・Windows CI 修正・R2 修正・PR 管理） | `claudeAgent` / `claude-opus-5-5` | Windows の一時ディレクトリ削除 EPERM を再試行で修正。R2-1 / R2-2 を修正し変異確認 | Claude Max | **PASS** |
| 実装・R1 修正 | `claudeAgent` / `claude-sonnet-5-5` (`effort: high`) | `delegate_task`（`isolation: worktree`）。zod 3.25.76 を別ディレクトリに入れて挙動を比較。各修正に変異確認 | Claude Max | **PASS**（`3b3e967` / `b3f5201`） |
| 独立レビュー Round 1（`3b3e967`） | `codex` / `gpt-6.3-astra` (`reasoningEffort: medium`) | Zod 3 / 4 の実挙動を比較（`reviewIndependence: independent`） | ChatGPT Plus | **No-Go**（HIGH 1 / MEDIUM 2） |
| 独立レビュー Round 2（`238e200`） | 同上 | 独自再現あり・`npm test` 1,835 PASS | ChatGPT Plus | **No-Go**（HIGH 1 / MEDIUM 1 / LOW 1）→ 親が修正 |

| 重大度・ID | 指摘内容 | 親の裁定・対応 |
|---|---|---|
| R1-1 (HIGH) | 未対応スキーマ（`z.map`）を含む union で、別候補の固定名により利用者キーが露出した | **採用**。辿れない候補があればその位置以降を `<key>`。数値は全候補が配列・タプル・Set の添字と確認できる場合だけ表示 |
| R1-2 (MEDIUM) | Zod 4 の `z.record` が自身の `__proto__` を黙って捨て、AO-022 の未知キー拒否が緩んだ | **採用**。`safeRecord` で `__proto__` を拒否（Zod 3 より厳しい） |
| R1-3 (MEDIUM) | Zod 4 の datetime が `+0900` 等の旧来受理していた形式を拒否した | **採用**。Zod 3.25 と同じ正規表現の `isoDatetimeWithOffset()` で互換を回復（30 形式で一致を確認） |
| R2-1 (HIGH) | Codex の `rateLimitsByLimitId` が `safeRecord` 未適用で、`__proto__` を含む不正応答を full / subscription-verified と判定した | **採用・親が修正**。`safeRecord` を適用し、invalid・非 verified の回帰テスト。変異確認済み |
| R2-2 (MEDIUM) | T3 の `providerOptions` が `__proto__` を黙って捨てた | **採用・親が修正**。`safeRecord` を適用し、拒否の回帰テスト。変異確認済み |
| R2-3 (LOW) | スキーマなしの要約で数値の Map キーが表示される | **許容**。移行前からの挙動で、スキーマなしの経路では配列の添字との区別ができず、診断の手掛かりを失うため。`src/` に `z.map` の利用はない |
| 互換性変更 | `.int()` が安全な整数範囲（±(2^53−1)）だけを受理する。エラーコード名が Zod 4 のもの（`invalid_value` / `invalid_format` 等）になる | **許容**。2^53 を超え得る整数項目はない |

## 設定エラーで固定フィールド名を示す（ConfigValidationError） 委譲・検証・独立レビュー記録（2026-12-19）

| 作業 | 希望モデル・強度 | 実際の実行先・確認方法 | 課金元・共有枠 | 判定と制約 |
|---|---|---|---|---|
| 親（範囲確定・R1 修正・PR 管理） | `claudeAgent` / `claude-opus-5-5` | R1-1 / R1-2 を修正し変異確認、全テスト再実行 | Claude Max | **PASS** |
| 実装 | `claudeAgent` / `claude-sonnet-5-5` (`effort: high`) | `delegate_task`（`isolation: worktree`）。各経路に変異確認 | Claude Max | **PASS**（`67ec741`） |
| 独立レビュー Round 1（`67ec741`） | `codex` / `gpt-6.3-astra` (`reasoningEffort: medium`) | 秘密値の目印で stringify / stack / JSON / inspect を独自確認（`reviewIndependence: independent`） | ChatGPT Plus | **Go**（LOW 2） |

| 重大度・ID | 指摘内容 | 親の裁定・対応 |
|---|---|---|
| R1-1 (LOW) | 継承した `Symbol.hasInstance` により、基底クラスのインスタンスがサブクラスの `instanceof` で真になった | **採用・親が修正**。Zod のコンストラクタは自前のオブジェクトを返しプロトタイプ連鎖で判定できないため、`new.target` を記録して照合。回帰テスト・変異確認 |
| R1-2 (LOW) | 公開コンストラクタが `issue.code` を信用し、プログラムで作った ZodError の任意のコードが要約に出た | **採用・親が修正**。Zod 4 の issue コード表を `issue-path.ts` に移して共有し、未知のコードは `unknown`。回帰テスト・変異確認 |
| 残る注意 | 生の `issues`（ZodError 互換のため保持）は利用者のキー・値を含む | **許容**（レビュアー確認）。本番の直列化経路はなく、表示・保存は `safeIssues` だけを使う |

## AO-011 後続（解放済みスロットの lease の精算・Windows の環境隔離テスト） 委譲・検証・独立レビュー記録（2026-12-19）

| 作業 | 希望モデル・強度 | 実際の実行先・確認方法 | 課金元・共有枠 | 判定と制約 |
|---|---|---|---|---|
| 親（範囲確定・R1 修正・PR 管理） | `claudeAgent` / `claude-opus-5-5` | R1-1〜R1-3 を修正し、R1-1 / R1-3 を変異確認。全テスト再実行 | Claude Max | **PASS** |
| 実装 | `claudeAgent` / `claude-sonnet-5-5` (`effort: high`) | `delegate_task`（`isolation: worktree`）。隔離 E2E 6/6 PASS（`--with-agent` は not-run）。変異 10 種を検出 | Claude Max | **PASS**（`2d78a02`） |
| 独立レビュー Round 1（`2d78a02`） | `codex` / `gpt-6.3-astra` (`reasoningEffort: medium`) | 独自再現あり・対象テスト 87 PASS（`reviewIndependence: independent`） | ChatGPT Plus | **No-Go**（MEDIUM 1 / LOW 2）→ 親が修正 |

| 重大度・ID | 指摘内容 | 親の裁定・対応 |
|---|---|---|
| R1-1 (MEDIUM) | `activeSlots` が `[null]` / `[{}]` / `[{taskId:3}]` のように形の読めない要素を含むと、対象スロットの有無を判定できないのに `settled` になった | **採用・親が修正**。識別子の `taskId` を持たない要素があれば保持とみなす（fail-closed）。回帰テスト・変異確認 |
| R1-2 (LOW) | Windows では大小文字違いの環境変数が spawn 時に統合され、混在表記の検証が抜け得た | **採用・親が修正**。大文字版と重複しない `T3Code_MixedProbe` を追加 |
| R1-3 (LOW) | `settled` の保存後、step の完了記録前に中断すると、再実行時に `attempt-terminal` を返した | **採用・親が修正**。既存の `settled / slot-released` を認識して同じ結果を返す。回帰テスト・変異確認 |

## AO-025（Issue #57）完遂ポリシー（run-to-completion 既定・保留と継続） 委譲・検証・独立レビュー記録（2026-12-19）

| 作業 | 希望モデル・強度 | 実際の実行先・確認方法 | 課金元・共有枠 | 判定と制約 |
|---|---|---|---|---|
| 親（範囲確定・仕様・R1〜R11 の裁定と修正・PR 管理） | `claudeAgent` / `claude-opus-5-5` | ユーザーの範囲承認 1 回（Issue・仕様・Skill・コード・マージまで）。各修正で変異確認、`npm test` 全件を再実行。R8 以降は旧方式との差分ファジングを実施 | Claude Max | **PASS** |
| 実装 | `claudeAgent` / `claude-sonnet-5-5` (`effort: high`) | `delegate_task`（`0541ccc`〜`8efdb4a`）。worktree 隔離が使えず共有チェックアウトに入ったため、子が自ら PR の worktree に切り替えた | Claude Max | **PASS** |
| 独立レビュー R1〜R12 | `codex` / `gpt-6.3-astra` (`reasoningEffort: medium`) | 毎回読み取り専用で実施し、匿名の合成値で独自に再現した（`reviewIndependence: independent`） | ChatGPT Plus | R1〜R11 は **No-Go** → 親が修正。R12（`296f58d`）で **Go**（LOW 1） |

| ラウンド・指摘 | 内容 | 親の裁定・対応 |
|---|---|---|
| R1-1〜R1-5 | 保留の前提条件（外部終了の確認・安全系の証拠の併存）、並列停止後の保留、再開時の Handoff 引き継ぎ、全テーブルの秘密値非残留テスト | **採用・修正**（`03801c9` / `3571c00`）。終了未確認は `AWAITING_TERMINATION` で全体停止、`priorHandoffs` を追加 |
| R2-1〜R2-3 | 入力待ちの保留を拒否リスト式から許可リスト式へ。ステップ ID を識別子に限定。再開できる停止すべてで Handoff を返す | **採用・修正**（`b4c8406`） |
| R3-1〜R3-3 | 非 ASCII の構造化シグナル、接頭辞付きトークン・長い不透明区画を含むステップ ID | **採用・修正**（`f106840`） |
| R4-1〜R4-4 | attempt 上限を超えた入力待ちの保留、埋め込みトークン、正規化すると空になるメッセージ | **採用・修正**（`2445faa`） |
| R5-1〜R5-5 | R4 の共通 `redact.ts` 変更が誤検出と部分漏洩を招いた。Handoff の未知フィールド、数値の `rateLimitResetAt` | **採用**。`redact.ts` を差し戻し、共通処理の改修は **Issue #59 に分離**。Handoff は既知フィールドだけで組み立て直す（`bbf78b9`） |
| R6-1 (HIGH) / R6-2 (HIGH) / R6-3 (MEDIUM) | 新設した `completedHandoffs` の返却経路と、ステップ ID に接頭辞付きの既知トークンが残る。契約外の Handoff で例外が出る | **採用・修正**（`37cbd1b`）。返却境界で埋め込みトークンを含む語を語ごと伏せる。`normalizeHandoff` で契約外の値を安全側に倒す |
| R7-1 (MEDIUM) / R7-2 (MEDIUM) | 全位置検査の性能（64 KiB で数秒）。契約外の品質証拠が正常な報告に変わる | **採用・修正**（`cce57d5`）。目印方式・WeakMap。不正な値は `failed` / `not-run` / `[INVALID]` に置き換える |
| R8-1 (HIGH) / R8-2 (MEDIUM) | 目印が重なると検査が漏れる。正規化されるキー名（`T_O_K_E_N`）を検出できない | **採用・修正**（`1a3fb9c`）。前後条件を外した形式の照合と、正規化キーの検査に変更 |
| R9-1 (HIGH) / R9-2 (MEDIUM) | エスケープ空白を挟むキー、小文字の WSL ホームパス（どちらも旧方式からの退行） | **採用・修正**（`0422027`）。64 文字の窓による検査を補完として追加 |
| R10-1 (HIGH) | 窓を超える長さのエスケープ空白 | **採用・修正**（`1b58e7c`）。キー検査でエスケープ空白を長さによらず読み飛ばす |
| R11-1 (HIGH) | 引用符付きキーも窓の長さに依存して漏れる | **採用・根本対策**（`296f58d`）。窓を廃止し、記号入りの語は全接尾辞を `redactText` で検査する。返却する自由文では 128 文字を超える記号入りの語を語ごと伏せる（ステップ ID は 200 文字まで検査） |
| R12-1 (LOW) | 128 文字を超える正常なパス・URL・コマンドが返却 Handoff で伏せ字になり、情報量が下がる | **不採用（今回の範囲外）**。AO-004 §4.7 で許容した過剰な伏せ字化。長さ制限を示すマーカーは将来の改善候補 |

教訓: R8〜R11 は「規則の列挙」や「窓の長さ」に頼った検査の隙を突く指摘が続いた。旧方式（全位置検査）と同じ意味を保ったまま、検査対象の長さに上限を設けて計算量を抑える形に落ち着いた。返却境界の対策は暫定で、共通 `redactText` の改修（Issue #59。空白をまたぐ形を含む）で置き換える。

## AO-026（Issue #59）redactText の埋め込みトークン検出と範囲統合 委譲・検証・独立レビュー記録（2026-12-19）

| 作業 | 希望モデル・強度 | 実際の実行先・確認方法 | 課金元・共有枠 | 判定と制約 |
|---|---|---|---|---|
| 親（範囲確定・R1 の再現と裁定・PR 管理） | `claudeAgent` / `claude-opus-5-5` | 指摘 HIGH-1〜3・LOW-1 を匿名の合成値で再現し、修正を子へ委譲。マージはユーザー承認後 | Claude Max | **PASS** |
| 実装（R1 の修正） | `claudeAgent` / `claude-sonnet-5-5` | `delegate_task`（`de73190`）。各修正の変異確認、修正前の PR head（`4c0c052`）との差分ファジング（ヘッダー・Cookie の規則は 120 万件で出力が完全一致）、`npm test` 全件を再実行 | Claude Max | **PASS** |
| 独立レビュー R1 | `codex` / `gpt-6.3-astra` (`reasoningEffort: medium`) | 読み取り専用で実施（`reviewIndependence: independent`） | ChatGPT Plus | R1 は **No-Go**（HIGH 4 / MEDIUM 2 / LOW 1）→ 修正（`de73190`）。再レビュー待ち |

| ラウンド・指摘 | 内容 | 親の裁定・対応 | 検証 |
|---|---|---|---|
| R1-1 (HIGH) | 同形式の一致が重なると後続トークンが漏れる（`buildghp_…ghp_…` → `build[REDACTED:API_KEY]_QRST…`）。dag-runner の返却境界でも漏れる（origin/main では漏れない退行） | **採用・修正**（`de73190`）。`ghp_` と旧形式 `sk-` は接頭辞に本体の文字種にない文字（`_` / `-`）を含み、次の開始位置が前の一致の本体の末尾と重なる。先読みで全開始位置を列挙する（本体は区切りで終わるため区画は重ならず、走査量は入力長に比例）。他の形式は接頭辞が本体の文字種に含まれ、途中から始まる一致の終端が先頭と同じなので順に探して足りる | 変異（先読みを外す）で 4 / 3 件が落ちる。全形式の同形式 2 連結が 1 つにまとまる。返却境界（`completedHandoffs` と `priorHandoffs`）で漏れない。`ghp_` の連続 64 KiB は 3.6〜4.8ms |
| R1-2 (HIGH) | 埋め込まれたスキームが後続の認証スキームを消費する（`buildToken Bearer <値>` で `Bearer` が値として消費され、後ろの `<値>` が残る）。複数行・エスケープ引用符・`--password` でも漏れる | **採用・修正**（`de73190`）。`AUTH_SCHEME` の正規表現を走査に置き換え、値の位置に別のスキーム・値を伴う秘密のコマンドライン引数（小文字のケバブ形式に限る）が続くときは消費せず後続の規則へ渡す（`buildToken Bearer [REDACTED]` ・ `buildToken --password [REDACTED]`）。秘密キー（`password: x` / `"token": "x"`）はキーと同じ行の値の終端まで 1 つの値として消費する。折り返された継続行を伴う値は従来どおり全体を伏せる | 変異（先送り・キー消費を外す）で 7 / 2 件が落ちる。旧 PR head との差分ファジングで、新たに値が見える退行は 7 シード × 30 万件中、キー名の接頭辞が見える極端な隣接入力のみ（値は伏せる） |
| R1-3 (HIGH) | JWT 同士が重なると後続 JWT の断片が残る（`i = signatureEnd` で次のヘッダーを検査しない） | **採用・修正**（`de73190`）。一致後も次の区画から検査を続け、重なる候補を範囲統合に渡す。各区画は先頭・ペイロード・署名として高々 3 回しか読まない | 変異（署名末尾へ飛ばす）で 4 件が落ちる。`eyJ.` の連続・JWT の連なり 64 KiB は 4.6 / 5.8ms |
| R1-4 (HIGH) | 正当な JSON ヘッダー（`{"https://example.org/key":1,"alg":"HS256"}`）の JWT を検出できない（origin/main では伏せていた退行） | **採用・修正**（`de73190`）。ヘッダーのデコード結果を、JSON オブジェクトの最初の文字列キー（印字可能な ASCII とエスケープ列、長さ不問）+ `:` で判定する。読む範囲（64 文字）までにキーも `:` も確定しない候補は保守的に JWT とみなし、ヘッダー全体を読み切って不完全なものは JWT とみなさない。`keyJsonParser.test.ts` 等の非検出テストは維持 | 変異（旧規則に戻す）で 2 件が落ちる。返却境界は緩い形の JWT の保険で別途保護 |
| R1-5 (MEDIUM) | `'buildtoken: ' + '\\'.repeat(65524)` が 2 乗時間（64 KiB で 1.9 秒） | **採用・修正**（`de73190`）。同型の正規表現を持つ `Authorization:` / `Cookie:`（2.4 / 2.7 秒）も同じ原因のため合わせて修正。引用符の位置（エスケープされていない `"` `'` の最後の位置など）を一度だけ前計算し、閉じる引用符がなければ走査せず失敗させ、閉じない引用符の列はバックスラッシュ列ごと一括で読み飛ばす | 変異（一括スキップを外す）で 7 件が落ちる。バックスラッシュ列 64 KiB は 0.5〜1.3ms（旧 1.9〜2.7 秒）。ヘッダー・Cookie の規則は旧正規表現と 120 万件の乱数入力で出力が完全一致 |
| R1-6 (MEDIUM) | `'buildsk-proj-' + 'Z'.repeat(65) + '1234567890'` が残る（数字を先頭 60 文字までしか見ない） | **採用・修正**（`de73190`）。`sk-proj-` / `sk-svcacct-` / `sk-admin-` と旧形式 `sk-` は本体の区画全体を線形に走査して判定する。本体の途中から始まる一致は区画の終端まで飛ばす | 変異（60 文字に戻す）で 1 件が落ちる。`sk-proj-` の長い本体 64 KiB は 2.7ms |
| R1-7 (LOW) | `task-ant-analysis.ts` が `ta[REDACTED:API_KEY].ts` になる | **採用・修正**（`de73190`）。英数字・`_`・`-` が直接付いた `sk-ant-` は実在する形式の構造（小文字 2〜10 字 + 数字 2 桁 + `-` + 本体 8 文字以上。`api03` / `admin01` / `sid01` / `oat01`）を要求する。単独の語としての `sk-ant-` は従来どおり 8 文字以上で伏せる（見逃しを増やさない） | 変異（構造要求を外す）で 1 件が落ちる。負例 6 件・正例（各接頭辞 × 前後 4 通り）をテスト化 |

検証: `npm test` 全件 PASS（単体 1494 / 統合 597 / PoC ゲート 55）。PR #58 の R6〜R11 の回帰テスト（`failover-and-dag-runner.test.ts`）は全て維持して PASS。新規テスト: `redaction-embedded-tokens.test.ts` に R1 の節（redactText 単体・性能 32 種・冪等）、`failover-and-dag-runner.test.ts` に返却境界の節（10 入力 × `completedHandoffs` と `priorHandoffs`）。性能テストの上限は 64 KiB で 1000ms 未満（実測は数 ms）。

教訓: 範囲統合は「別形式の重なり」は解くが、同じ形式の先頭が前の一致の本体と重なる場合は一致の走査自体が飛ばす。接頭辞が本体の文字種に含まれない形式（`ghp_` / `sk-`）は開始位置を列挙し、正規表現の後戻りに依存する走査（バックスラッシュ列 + 引用符）は事実を前計算した線形の走査に置き換えるのが確実だった。

### AO-026 独立レビュー R2（PR #60）

| 作業 | 希望モデル・強度 | 実際の実行先・確認方法 | 課金元・共有枠 | 判定と制約 |
|---|---|---|---|---|
| 実装（R2 の修正） | `claudeAgent` / `claude-sonnet-5-5` | 親からの委譲（`7b39a29`）。各修正の変異確認、旧版（R1 の head `2da7fe2`・R1 前 `4c0c052`）との差分ファジング、`npm test` 全件を再実行 | Claude Max | **PASS** |
| 独立レビュー R2 | `codex` / `gpt-6.3-astra` (`reasoningEffort: medium`) | 読み取り専用で実施（`reviewIndependence: independent`）。親が main と PR の両方で再現（`△` は main にもある既存の漏れ） | ChatGPT Plus | R2 は **No-Go**（R2-1〜R2-5）→ 修正（`7b39a29`）。再レビュー（R3）は No-Go |

| ラウンド・指摘 | 内容（すべて匿名の合成値） | 親の裁定・対応 | 検証 |
|---|---|---|---|
| R2-1 | `buildToken` + `buildBearer` + 値 / `buildToken` + `Bearer` + 値に `Token` を含む語 + 引用符付きの値 で値が残る（△ main でも `Token` + `buildBearer` + 値が漏れる） | **採用・修正**（`7b39a29`）。根本原因は規則を順に置換して値を消費させていたこと。認証スキーム・秘密キー・コマンドライン引数・ヘッダー・Cookie の値の範囲を未置換の原文からすべて集め、重なる・隣り合う範囲を統合してから一括で置換する構造に改めた（`redactContextValues` / `applyValueRanges`）。範囲は互いを消費しないため、R1 で足した「後続の規則へ譲る」判定（`otherRuleHandling`）は不要になり削除した。スキームの値が別のスキーム（その値が範囲になるもの）のときだけ、スキームの語自体は伏せない（`buildToken Bearer [REDACTED]`）。秘密キーの値が別の秘密キーのとき（`token: token: abc`）に備え、キーの走査は値の先頭からも再開する | 変異で 15 件（スキームの消費）・8 件（キーの消費）・4 件（「値がスキームの語」の判定）が落ちる |
| R2-2 | `buildToken --apiKey DEMOVALUE` / `--Password` で値が残る（main では伏せていたので後退。△ `Token --apiKey DEMOVALUE` は main でも漏れる） | **採用・修正**。コマンドライン引数の判定を `CLI_FLAG_HEAD` + `isSensitiveTextKey` の 1 か所に集約した。スキームの規則は引数の名前を見ない（小文字のケバブ形式に限った `CLI_OPTION_NEXT` を削除）ため、単独・埋め込みで判定が分かれない。スキームの直後の引数名は値として伏せ、引数の値は引数の規則が伏せる（`buildToken [REDACTED] [REDACTED]`） | 変異（小文字のみ認識）で 10 件が落ちる |
| R2-3 | `buildToken` + `Bearer` + `--password` + エスケープ引用符の値（`\"one two\"`） が `--password [REDACTED]"one two\"` になる（△ main でも漏れる） | **採用・修正**。引数の値をシェルの語として読む（`readShellWordEnd`）。空白で終わり、引用符付き・エスケープ引用符（`\"…\"`）の部分は空白を含めて 1 つのまとまりにする。閉じない引用符はただの文字 | 変異（エスケープ引用符を読まない）で 4 件が落ちる |
| R2-4 | `buildToken token: DEMOVALUE\n  TAILVALUE`（継続行）で `TAILVALUE` が残る。再適用で消えるので冪等性も破れている | **採用・修正**。未引用の値（スキーム・秘密キー・コマンドライン引数）の終端を決めたあと、その位置から継続行を検査する（`createValueExtender`。継続トークンだけの行 = 4 文字以上の英数字等のみで行末まで）。継続行の連なりの読みは覚えて使い回す（連なりが全体に続く入力で 2 乗時間になるのを避ける） | 変異（継続行なし）で 7 件、（読み直し）で 3 件が落ちる |
| R2-5 | JWT ヘッダー `{"a名":1,"alg":"HS256"}` の JWT 全体が残る（JSON 文字列中の非 ASCII を拒否） | **採用・修正**。ヘッダーを base64url のバイト列のまま UTF-8 の JSON 文字列として読む（制御文字と不正な先頭・継続バイトは拒否）。検査の上限（64 文字 = 48 バイト）で多バイト文字が途中で切れたときは、判定できないものとして伏せる。`keyJsonParser.test.ts` 等の非検出テストは維持 | 変異（非 ASCII を拒否 / 途中切れを伏せない）で各 1 件が落ちる |

構造の変更で観測した、同じ原因（走査が前の規則の置換結果に依存していた）の小さな漏れも直した（回帰テスト付き）: 閉じ引用符のないエスケープ引用符の直後のキー（`x \"token=abc` が main でも漏れていた）、`\n` の直後の値の位置のキー、`buildAuthorization:` / `x_Cookie:` のように直前に英数字が付いたヘッダー名（`AUTH_HEADER_PREFIX` / `INLINE_COOKIE_PREFIX` の直前条件を外した。値は行末まで）、エスケープ引用符の値の直後に付いた文字（`\"a b\"c` の `c`。伏せたあとに断片が付いて再適用で変わる）。

検証:
- `npm test` 全件 PASS（単体 1550 / 統合 597 / PoC ゲート 55）。PR #58 の R6〜R11 の回帰テストと R1 の回帰テストは維持して PASS。R1 の期待値のうち、文字列がそのまま変わったのは 5 件（スキームの直後の秘密キー・引数の名前も伏せるようになったため。`buildToken --password DEMOVALUE` は `buildToken --password [REDACTED]` から `buildToken [REDACTED] [REDACTED]`）。値が残らないことの確認は同じ
- 組み合わせ網羅（`redaction-context-matrix-cases.ts`）: 接頭辞（なし / `build` / `x_` / `x.`。先頭の要素だけ / 付けられる要素すべて）× 要素 15 種（`Bearer` `Basic` `Token` `token:` `password=` `api_key:` `client_secret=` `Authorization:` `Cookie:` `Set-Cookie:` `--password` `--apiKey` `--Password` `-token` `"password":`）の 1〜3 個の連鎖（3,615 通り）× 値の形 5 種（素の値・二重引用・単一引用・エスケープ引用・継続行）= **126,525 件**で、カナリア（`CANARYZQ` と引用値・継続行の前後の語）が `redactText` の出力に残らず、冪等であることを確認。追加の接頭辞（`(` `[` `{` `,` `;` `=` 改行）を 1 / 6 に間引いた約 4.2 万件も同様。dag-runner の返却境界（`completedHandoffs` と `priorHandoffs` の置換後）は 1 / 40 に間引いた約 3,160 件で確認
- 性能（`redactText`）: 64 KiB の敵対的入力（スキームの連鎖・引用符のない長い値・バックスラッシュ列・継続行の連なりなど）は各 20ms 未満（上限 1000ms）。256 KiB で 2 乗時間になる入力（値・継続行の読みを覚えていないと、手元で 5〜19 秒）も 1000ms 未満
- R1 で作ったヘッダー・Cookie の差分ファジング（旧版との比較）を新しい構造に対して再実行: 乱数入力（規則名・区切り・引用符・改行・カナリアの語を乱数で並べた文字列。7 シード × 30 万件、カナリア約 551 万個）で、**R1 の head・R1 前（`4c0c052`）のどちらと比べても、値が新たに見えるようになった退行は 0 件**。逆に R1 の head では見えていたのが伏せられたカナリアが約 7.5 万個。引用符・エスケープのでたらめな並びを含む広い語彙（規則 22 種 + 区切り）の同条件では、新たに見える退行が 4 件 / 210 万件（引用符の対応づけが置換後の文字列と異なる極端な入力のみ）、冪等でない入力は旧版の約 1 / 3（2,000 件台 → 600 件台、いずれも再適用でさらに伏せる向き）
- 誤検出: `task-ant-analysis.ts`・`keyJsonParser.test.ts`・`maxToken: 5` 等の既存の非検出テストは維持。`7b39a29` の追跡ファイル 188 本・86,263 行を 1 行ずつ旧版（`2da7fe2`）と比べ、出力が違うのは 63 行（テストの入力文字列・本節や `redact.ts` のコメントのような記述・`poc/` の期待値文字列・`token: LaunchToken = …` の型注釈。いずれも漏れを減らす向きで、識別子・ファイル名の誤検出は増えていない。後者は値の位置の `LaunchToken =` も秘密キーとして値を伏せるようになった過剰な伏せ字化）

既知の限界（範囲外）: 直前に引用符（`"` `'` `` ` `` `\"`）が付いた `Cookie:` を含む連鎖では、値は残らないが再適用でさらに伏せる（冪等でない。追加の接頭辞のうち引用符のものを網羅テストに含めていない）。未引用の値は従来どおり引用符・`,` `;` `&` `}` で終わる（`password=abc"def"` の `"def"` は残る。JSON の区切りと区別できないため）。

教訓: R1 までは「次の規則へ譲る」例外を足したが、根本原因は規則の順次置換だった。各規則が互いの値を消費しない（原文から範囲だけを集める）構造にすると、スキーム・キー・オプション・ヘッダーの組み合わせで起きる漏れは、規則の対ごとの例外なしに網羅テストで確かめられる。一方、引用符の対応づけ（どの `"` が開きか）は走査の開始位置で変わるため、キーの走査は値の終端から続ける版と値の先頭から続ける版の両方の範囲を集める。性能は「同じ語・同じ継続行の連なりを再び読まない」ことを、64 KiB より大きい入力（256 KiB）で確かめる。

### AO-026 独立レビュー R3（PR #60）

| 作業 | 希望モデル・強度 | 実際の実行先・確認方法 | 課金元・共有枠 | 判定と制約 |
|---|---|---|---|---|
| 実装（R3 の修正） | `claudeAgent` / `claude-sonnet-5-5` (`effort: high`) | 親からの委譲。各修正の変異確認、旧版（R2 の head `cf80641`）との比較、`npm test` 全件を再実行 | Claude Max | **PASS** |
| 独立レビュー R3 | `codex` / `gpt-6.3-astra` (`reasoningEffort: medium`) | 読み取り専用で実施（`reviewIndependence: independent`）。親が main と PR の両方で再現 | ChatGPT Plus | R3 は **No-Go**（R3-1〜R3-8）→ 範囲を絞って修正。再レビュー待ち |

| ラウンド・指摘 | 内容（すべて匿名の合成値） | 親の裁定・対応 | 検証 |
|---|---|---|---|
| R3-1 (HIGH) | JWT のヘッダーの最初のキーが非 ASCII 文字で始まる（`{"名":1,"alg":"HS256"}` → `buildeyLlkI0iOjEs….eyJhIjoxfQ.TAILSIGNATURE`）と JWT 全体が残る。`eyJ` で始まる区画しか候補にしていない。返却境界の緩い JWT 検査（`eyJ…`）も同じ | **採用・修正**。`{"` の base64url は `ey` + 3 文字目で、3 文字目は次の 1 バイトの上位 2 ビットで決まる（`I`: 制御文字 / `J`: ASCII / `K`・`L`: 非 ASCII）ため、`eyI` / `eyJ` / `eyK` / `eyL` を候補にして既存のヘッダー検証にかける。dag-runner の緩い検査も `ey[IJKL]` に揃えた。`keyJsonParser.test.ts` 等の非検出は維持 | `redactText` 単体（2・3・4 バイト文字・エスケープで始まるキー・接頭辞あり / なし・JWT の連なり）と返却境界（`completedHandoffs` / `priorHandoffs`）の回帰。変異（`eyJ` のみ）で 7 件、（dag-runner を旧 regex に戻す）で 3 件が落ちる |
| R3-2 (HIGH) | ペイロードが `e30`（`{}`）の JWT が残る（`buildeyJhbGciOiJIUzI1NiJ9.e30.TAILSIGNATURE`）。ペイロードを 4 文字以上に限っていた。返却境界も同じ | **採用・修正**。ヘッダーを検証できた区画に限りペイロードを 3 文字から受け入れる（誤検出は増えない）。dag-runner の緩い検査もペイロードを 3 文字以上にした | 単体・返却境界の回帰。変異（4 文字以上に戻す）で 1 件が落ちる |
| R3-3 / R3-4 / R3-5 | 引用の連結（`password=abc"def"` 等）、シェルのエスケープ空白（`--password abc\ CANARY` 等）、多重 JSON の引用符。**main にも以前からある**値の文法の取りこぼし | **#61（AO-027）へ切り出し**（PR #60 による後退ではない。CLI と Unicode 空白もあわせて扱う）。この PR では修正しない | — |
| R3-6 (MEDIUM) | エスケープした引用値 + CRLF・タブの継続行（`--password \"abc\"` + CRLF + タブ + `CANARY`、`Bearer \"abc\"`、`password=\"abc\"`）で初回に値が残り、再適用で消えて冪等でない。R2 で足した「エスケープ引用符の直後に付いた文字まで伸ばす」処理が継続行の検査を飛ばしていた（この PR で生じた後退） | **採用・修正**。`createValueExtender` で、エスケープ引用値の終端を広げたあとにも継続行の判定（連なりの再利用を含む）を適用した | 3 形 × 継続行（CRLF・LF・空白・複数行・直後に文字が付く形）の単体と、返却境界 3 入力の回帰（冪等も確認）。変異（継続行を外す）で 6 件が落ちる |
| R3-6 の既知の限界 (i) | 直前に引用符が付いた `Cookie:` の連鎖が冪等でない | **同じ原因ではないため修正しない**。4 種の引用符 × 連鎖（長さ 2 まで）× 値の形 5 種の 4,800 入力で確認したところ、継続行に由来する非冪等は 0 件。残る非冪等 88 件はすべて「引用符で始まる `Cookie:` の中に引用符付きのキー（`"password":`）が続く」形で、閉じ引用符の対応づけ（Cookie の値が次の `"` で一度切れる）による別の原因。値は残らない（返却境界でも残らない）。引用符で始まるコマンドライン引数（`"--password CANARY`）が伏せられないのは main も同じ（CLI の文法として #61） | 再現入力で値が残らないことをテストに固定（`"Cookie: "password": CANARYZQ`） |
| R3-7 (MEDIUM) | 返却境界の網羅テストが `matrixInputs(40, 7)` のため値の形が 1 種類（単一引用）に固定される（値の形は 5 種類で、40 は 5 の倍数） | **採用・修正**。`matrixInputs` の間引きを連鎖の単位（接頭辞 × 付け方 × 連鎖）にし、採った単位では値の形を全件展開する。抽出結果に全形式が含まれ、形式ごとの件数が等しいことをアサート（単体・返却境界の 2 か所）。件数は約 3,160 件のまま | 変異（値の形を含む通し番号で間引く）で 3 件が落ちる。返却境界の約 3,165 件（5 形式 × 各 633）でカナリアが残らない |
| R3-8 (LOW) | `const maxToken = 123;` や `Use buildToken for parsing` が過剰に伏せられる | **許容（コード変更なし）**。取りこぼしを許容しない方針のもと、安全側に倒した誤検出。AO-004 §4.7 に代表例と理由を記録し、現状を固定するテストを追加 | `maxToken = [REDACTED];` / `buildToken [REDACTED] parsing` を固定。`redactValue({ maxToken: 123 })` は変えない |

検証:
- `npm test` 全件 PASS（単体 1590 / 統合 597 / PoC ゲート 55）。R1 / R2 の回帰テスト・PR #58 の R6〜R11・組み合わせ網羅（126,525 件）・伏せないことを確かめるテストは全て維持して PASS。R2-5 の非検出テストのうち `{"é":1}` だけは、R3-1 の裁定（`eyL` で始まるヘッダーは伏せる）で JWT になったため非検出の一覧から外した
- 性能（`redactText`、64 KiB の敵対的入力、5 回の最大値）: `eyL.` の連続 8.4ms、`eyJ.` の連続 4.6ms、`eyK. eyI. eyL. eyJ.` の連続 3.7ms、継続行の連鎖（エスケープ引用値 + CRLF・タブ）14.2ms / 8.6ms / 12.8ms、継続行だけが続く入力 6.1ms。いずれも上限 1000ms を大きく下回る
- 旧版（`cf80641`）との比較: 追跡ファイル 195 本・86,879 行を 1 行ずつ両版に通し、出力が違うのは 1 行（本 PR で追加した `e30` ペイロードのテスト入力そのもの）。識別子・ファイル名の誤検出は増えていない
- 3-OS CI: PR 本文を参照

教訓: JWT の候補を「`eyJ` で始まる」と決め打ちにすると、base64url の境界（バイトの切れ目と 6 ビットの切れ目が合わない）でキーの先頭バイトによって 3 文字目が変わる取りこぼしが出る。接頭辞は文字列ではなくビット列から導く。間引いた網羅テストは、入力の並びの内側の軸（値の形）と間引きの周期が約数の関係にならないよう、単位を外側の軸にして内側を全件展開する。

### AO-026 独立レビュー R4（PR #60）

| 作業 | 希望モデル・強度 | 実際の実行先・確認方法 | 課金元・共有枠 | 判定と制約 |
|---|---|---|---|---|
| 実装（R4 の修正） | `claudeAgent` / `claude-sonnet-5-5` | 親からの委譲。main との差分ファジング、各修正の変異確認、`npm test` 全件を再実行 | Claude Max | **PASS** |
| 独立レビュー R4 | `codex` / `gpt-6.3-astra` (`reasoningEffort: medium`) | 読み取り専用で実施（`reviewIndependence: independent`）。親が main と PR の両方で再現 | ChatGPT Plus | R4 は **No-Go**（main と比べた後退 4 件 + R4-5 / R4-6）→ 後退のみ修正。再レビュー待ち |

親の裁定: この PR の合格条件は **main と比べて後退がない**こと（main で伏せていた値が残らない・main で冪等だった入力が冪等でなくならない・性能が悪化しない）。main にも以前からある問題（R4-5 `eyA…` の JWT、R4-6 短い Bearer 値、および引用の連結・シェルのエスケープ・多重 JSON・CLI と Unicode 空白）は #61（AO-027）に追記済みで、この PR では直さない。

| ラウンド・指摘 | 内容（すべて匿名の合成値） | 親の裁定・対応 | 検証 |
|---|---|---|---|
| R4-1 (HIGH) | alice・GitHub トークン・`@`・ドメインの連結: main は `[REDACTED:EMAIL]`、PR は `alice[REDACTED:API_KEY]@domain.tld`（既知トークンを置換したあとでメールを検査するため分断される）。返却境界でも漏れる | **採用・修正**。URL 認証情報・メールアドレスの範囲も、トークン・文脈依存の規則と同じ未置換の原文から集め、重なる範囲を統合して一括で置換する（`collectUrlUserinfoRanges` / `collectEmailRanges` / `applySecretRanges`）。順に置換する箇所は残っていない（PEM とホームパス・UUID・16 進は main と同じく先頭・末尾の別処理で、値の範囲と交差しない）。種別は、値の規則 > 最も手前から始まる範囲（同位置ならメールよりトークン）。URL 認証情報の `@` はメールとして扱わない | 包含（`alice` + トークン + `@host`）・交差（``bob` + `@` + ドメイン` + 末尾にはみ出す AKIA）・トークン始まり（5 形式）・URL 認証情報で単体と返却境界の回帰。変異（メールだけ後から順に置換）で 4 件が落ちる |
| R4-2 (HIGH) | `--password \"password": CANARY`（開き引用符の直前にだけバックスラッシュ 1 個）: main は `--password [REDACTED]"password": [REDACTED]`、PR は `--password [REDACTED] CANARY`（再適用しても残る） | **採用・修正**。キーの閉じ引用符のエスケープの深さが開きと違っても、安全側でキーの閉じ引用符とみなす（`\"key"` / `"key\"` / `\\\"key"` 等。閉じ側のバックスラッシュを読み飛ばす）。CLI の範囲とキーの値の範囲は統合され、`--password [REDACTED] [REDACTED]` になる。あわせて `\"\token":` の引用符の直後のバックスラッシュも読み飛ばす | 4 フラグ × 3 キー × 7 組の深さ × 4 区切りの全組み合わせ + 行頭・スキーム・Cookie の位置で値が残らず冪等。変異（深さの許容を戻す）で 4 件が落ちる。誤検出しない（`name` 等）ことも固定 |
| R4-3 (MEDIUM) | `<スキーム> password="password": CANARY`（スキームは Bearer・Basic・Token）: main は冪等、PR は 1 回目 `Bearer [REDACTED]: [REDACTED]`、2 回目 `Bearer [REDACTED] [REDACTED]` | **採用・修正**。範囲の統合で引用符が消えてコロンが新たに未引用値の一部になる形は、`redactText` が固定点（もう一度適用しても変わらない文字列）まで繰り返す。結果は 1 回目から `Bearer [REDACTED] [REDACTED]`。1 回分の `redactTextPass` は検証用に公開（統合の結果が値の続きを残す形を、範囲の拡張ではなく固定点で閉じる方針。理由は下記「方針の選択」） | `Bearer` / `Basic` / `Token` / `bearer` の 4 入力で冪等・値なし。変異（繰り返しの上限を 1 回にする）で 14 件が落ちる |
| R4-4 (MEDIUM) | `"Cookie: "password": CANARYZQ`: main は冪等、PR は 1 回目 `"Cookie: [REDACTED]: [REDACTED]`、2 回目 `"Cookie: [REDACTED]` | **採用・修正**（R4-3 と同じ固定点）。結果は 1 回目から `"Cookie: [REDACTED]` | 8 入力（`Set-Cookie`・単一引用符・接頭辞付き）で冪等・値なし。固定点の個別テスト |

方針の選択（R4-3 / R4-4）: 提案された「統合した範囲の終端を引用付きキーの値の終端まで広げる」方法は、キーの位置・引用符の種類・エスケープの深さごとに個別の拡張が要り、差分ファジングで見つかる別の形（`Password="Authorization:Q"` + 改行 + 値 等）に追随できない。固定点まで繰り返す方法は、範囲を増やす向きにしか変えず（伏せる範囲は単調に増える）、結果が「もう一度適用しても変わらない」ことを構造として保証できる。伏せるものがない入力は 1 回の検査で返す。ファジング 200 万件で固定点までの回数の最大は 3 回、64 KiB の敵対的入力は全て 35ms 未満。

main との差分ファジング（`scripts/fuzz-redaction-vs-main.ts`）:
- 入力: 構造化した合成入力（接頭辞 / スキーム / 秘密キー / コマンドライン引数 / ヘッダー / Cookie / メール / URL 認証情報 / 既知トークン（GitHub・AKIA・Slack・AIza・sk-ant・sk-proj・旧 sk-）/ JWT / 引用符の種類・エスケープの深さ（0〜2 段の JSON 文字列化を含む）/ 改行・継続行 / PEM・UUID・16 進・ホームパスの埋め草）を 1〜5 部品、無作為な区切りで連結。部品ごとに値の位置へ固有のカナリアを埋める。`main` の `redact.ts` は `git show origin/main:src/core/redaction/redact.ts` を一時ディレクトリへ置いて読み込む（リポジトリへは置かない）
- 判定: (a) main ではカナリアの断片（`CANARY<タグ>` / `<タグ>ZQ`）が消えるのに PR では残る入力、(b) main では冪等なのに PR では冪等でない入力
- 再計測: `for i in $(seq 1 20); do node scripts/fuzz-redaction-vs-main.ts --count 100000 --seed $((i*4271+9)); done`（20 × 10 万件 = **200 万件**）
- 結果（`cd8c059`）: **(b) 0 件**、(a) **9 件**（200 万件中。0.00045%）。参考値: 固定点まで繰り返さない 1 回分（`redactTextPass`）の非冪等は 70,213 件（3.5%）で、`redactText` の繰り返しで全件が安定する。シード 4280 の 1 本（10 万件）は (a) 1 件・(b) 0 件・1 回分の非冪等 3,555 件（`maxPasses` 3）で、再計測して同じ値になる
- 修正の過程で数が減った経緯（12 シード × 6 万件 + 20 シード × 10 万件の累計の目安）: 統合のみ（固定点なし）では (b) が 1,100 件 / 3 万件、固定点を入れて (a) 24 件 / 72 万件、閉じ引用符の消費の再現（`settleRanges`）を入れて 7〜11 件 / 200 万件、最終 9 件 / 200 万件（生成器に PEM・UUID・16 進・ホームパスの埋め草を足した別シードのため件数は一致しない）

(a) が 0 件にならなかった入力（最終ランで見つかった 9 件の最小化。いずれも合成値・本文の引用符・バックスラッシュのエスケープは JSON 表記）:
```
-Password<TAB>"Proxy-Authorization:""" "<LF>dZQ"
ApiKey:d\"Bearer Q\\"<LF>eZQ\"
COOKIE:"Proxy-Authorization:\""<LF>fZQ"
Cookie:""BEARER ZQ\"\"<LF>"eZQ
Cookie:"""Bearer<TAB>ZQ\""<LF>dZQ"
\"Authorization\":"Authorization:\""<LF>dZQ
eAuthorization:"Authorization:\"\"'"<LF>eZQ'
password="token \"\\"\eZQ
token\n:\n"Proxy-Authorization:d"<LF>\"\"dZQ
```
理由（すべて同じ種類）: main は規則を順に置換するため、先に置換される規則（`Authorization:` の値・スキームの値）が**引用符またはその直前のバックスラッシュを消費**した結果、あとの規則（ヘッダー・キーの引用値）の引用符の対応づけが変わり、値が次の行へ延びる。PR は範囲を原文から集めるため、各規則が自分の引用符の対応づけで範囲を決める。`settleRanges` は、内側の範囲が外側の閉じ引用符を覆う形（閉じ引用符の位置が一致するときは同じ引用の組として除く）を再現するが、(i) 閉じ引用符が内側の範囲と部分的に重なる（`\"` と `"` で長さが違う）形、(ii) 内側の範囲が閉じ引用符の直前のバックスラッシュだけを消費して、残った引用符が新たに閉じ引用符になる形は再現していない（9 件のうち、(i) は `password="token \\"\\\\"\\eZQ`、(ii) は `Cookie:""BEARER ZQ\\"\\"…` 等で確認。残りは同じ系統と推定で、個別には未確認）。いずれも「引用符付きの値の中に別のヘッダー・スキームの語が、引用符・エスケープを噛み合わせて入る」入力で、実ログに現れる頻度は極めて低い（上の 9 件は最小化後の形で、共通して `Cookie:` / `Authorization:` / `Bearer` / `token` の語が引用符の内側にある）。返却境界（`completedHandoffs` / `priorHandoffs`）でのこれらの入力は未検証。#61 の対象（値の文法）に追記する候補として親へ報告する

検証:
- `npm test` 全件 PASS（単体 1640 / 統合 597 / PoC ゲート 55。`cd8c059`）。R1 / R2 / R3 の回帰・PR #58 の R6〜R11・組み合わせ網羅（126,525 件）・伏せないことを確かめるテストは全て維持して PASS。R4 の回帰（単体 + 返却境界の `completedHandoffs` / `priorHandoffs`）は 50 件追加
- 変異確認（修正を外すとテストが落ちる）: メールを後から順に置換 4 件、キーの閉じ引用符の深さの許容を戻す 4 件、固定点の上限を 1 回にする 14 件、`settleRanges` を外す 8 件、引用付き Cookie の条件付き範囲を外す 3 件
- 性能（`redactText`、64 KiB の敵対的入力、3 回の最大値。手元の Linux。上限 1000ms）: メール + トークンの連続 15.6ms、`@` の連続 13.5ms、URL 認証情報の連続 19.6ms、深さの違うキー 18.3ms、引用符の消費（閉じ引用符を内側の範囲が覆う）15.8ms、Cookie と Authorization 27.6ms、Bearer + 引用付きキー 32.4ms、スキームが Cookie の開き引用符を覆う形 24.9ms、複数回かかる入力 23.9ms、継続行の連鎖 17.7ms。R3 の head（`ef8f66b`）の同じ入力は 5〜10ms 台で、R4 は 2〜3 倍だが全て 35ms 未満。main の `ghp_` 連続は 3,158ms、`eyJ.` 連続は 3,956ms（既知の 2 乗時間）で、PR は 3〜5ms
- 3-OS CI: PR 本文を参照

教訓: 順次置換を範囲の統合に置き換えると、統合された範囲の外側（引用符の対応づけ・コロン・同じ行の続き）が、旧方式では「前の規則が置換した結果」として暗黙に果たしていた役割を失う。個別の拡張を足すより、(1) すべての種別（URL 認証情報・メール・トークン・値）を同じ原文から集めて統合する、(2) 結果が固定点になるまで繰り返す、(3) main との差分ファジングで後退を数える、の 3 点で後退を体系的に防ぐ。ファジングの最小化は、カナリアが偶然ドメイン側へ移って見かけの漏れになる形（トークンがローカル部を占めるメール）も見つけたため、その形はトークンの種別 + 全体を伏せる方向に倒した。

### AO-026 独立レビュー R5（PR #60）

| 作業 | 希望モデル・強度 | 実際の実行先・確認方法 | 課金元・共有枠 | 判定と制約 |
|---|---|---|---|---|
| 実装（R5 の修正） | `claudeAgent` / `claude-sonnet-5-5` | 親からの委譲。main との差分ファジング 200 万件、各修正の変異確認、`npm test` 全件、3-OS CI を再実行 | Claude Max | **PASS**（PR 本文を参照） |
| 独立レビュー R5 | `codex` / `gpt-6.3-astra` (`reasoningEffort: medium`) | 読み取り専用で実施（`reviewIndependence: independent`）。親が main と PR の両方で再現 | ChatGPT Plus | R5 は **No-Go**（R5-1〜R5-5）→ 全件修正。再レビュー待ち |

親の裁定: R4 と同じく、合格条件は **main と比べて後退がない**こと（値の残留・冪等性・性能）。例外は R4 節の 9 件と、同じ系統（引用符付きの値の内側にヘッダー・スキームの語が入り、引用符の対応づけが置換の順序に依存する形）だけで、#61 で扱う。#61 にある main 既存の問題（値の文法・Unicode や制御文字の空白・短い Bearer 等）は直さない。

| ラウンド・指摘 | 内容（すべて匿名の合成値。実機のパス・メールアドレス形・API キー形式の文字列は配布衛生テストのため書かない） | 親の裁定・対応 | 検証 |
|---|---|---|---|
| R5-1 (HIGH) | Windows のホームパスのユーザー名に GitHub トークンが入り、その後ろに文字が続く入力: main は `<HOME>` + 残りのパス、PR は `<HOME>:API_KEY]_…`（トークンの置換後に Windows のユーザー名の規則がマーカー内の `:` で止まり、伏せ字が分断される。再適用しても消えない）。返却境界でも同じ | **採用・修正**。ホームパス（WSL の UNC・マウント、Windows、macOS、Linux、ルート）も未置換の原文から範囲（`home`）として集め、トークン・メールアドレス・値の規則の範囲と統合する（`collectHomeRanges`）。統合の優先順位は 値の規則 > ホームパス > トークン・メール（ユーザー名に入ったトークンは全体が `<HOME>`）。Windows のユーザー名は空白を含みうるため、前の一致が次のドライブのパスの先頭文字を飲み込む形（`<ドライブ>:\…\a D:\…\b`）を、先読みで全開始位置を列挙して拾う（ユーザー名は `:` で終わるので走査量は入力長に比例） | 単体（7 形式 × トークン・JWT・メール）と返却境界の回帰。変異（ホームを順に置換）で単体 9 件・返却境界 3 件が落ちる、先読みを外すと 1 件が落ちる |
| R5-1 の確認（PEM・UUID・16 進） | 「PEM・ホームパス・UUID・16 進は値の範囲と交差しない」という R4 の前提は **PEM で崩れていた**: ホームパスの直後に PEM が続く入力は、PEM の置換結果 `[REDACTED:PRIVATE_KEY]` 内の `:` でユーザー名が止まり、`<HOME>:PRIVATE_KEY]` になる（main も同じ）。UUID・16 進は、マーカーの文字が語境界を作らず 32 文字以上の連続を作れないため、マーカーを分断できない（組み合わせテストで確認） | **採用・修正**。PEM は先頭の 1 回の置換を残し、範囲の境界が原文にすでにある伏せ字（先に置換した PEM のマーカー・前の適用の出力）の内側に入るときは、伏せ字の全体へ広げる（`absorbExistingMarkers`。伏せ字の位置と範囲を線形の 2 ポインタで突き合わせる）。PEM の範囲化は、PEM の本文の中を読む規則の範囲が PEM の外へはみ出す変化を避けるため採らなかった | 変異（`absorbExistingMarkers` を外す）で単体 5 件・返却境界 1 件が落ちる。PEM・UUID・16 進 × 前後 20 種の文脈、伏せ字を作る 12 種の入力 × 19 種の文脈の全組み合わせで、断片が残らず冪等 |
| R5-2 (HIGH) | トークン + `@` + 短いドメイン + `@` + 別のドメイン: main は `[REDACTED:API_KEY]@[REDACTED:EMAIL]`、PR は後続のドメインが残る（最初の一致の後でカーソルをドメインの末尾まで進め、後続のローカル部を再検査しない）。返却境界でも同じ | **採用・修正**。`@` をそれぞれ独立した候補として左右を検査し、重なる範囲は統合する（結果は全体が `[REDACTED:API_KEY]`。値は残らない）。ローカル部の左端は直前の `@` で止まるため各区画は左右から 1 回ずつしか読まず、線形時間。URL 認証情報の `@` を除く処理は維持 | 単体・返却境界の回帰。変異（カーソルを戻す）で単体 2 件・返却境界 1 件が落ちる。64 KiB の `@` の連続 6.5ms、メール鎖 12.3ms |
| R5-5 (LOW) | `task-proj-<日付>-integration-test.ts` が `ta[REDACTED:API_KEY].ts` になる（main は変化なし。`sk-proj-` の本体が 20 文字以上で数字を含むだけで一致する後退） | **採用・修正**。**規則**: 前に英数字・`_`・`-` が付く `sk-proj-` / `sk-svcacct-` / `sk-admin-` は、**本体 40 文字以上で、数字と大文字を含む**ものに限る（実在する形式はランダムな base64url の 40 文字以上で、数字と大文字を含まない確率は無視できる。小文字だけのケバブケースの名前を除外する）。単独の語（直前が英数字・`_`・`-` でない）は従来どおり 20 文字以上・数字を含むもので、検出率は変えない。数字と大文字だけを求め、小文字を要求しないのは、既存の R1 の回帰テスト（大文字 + 数字だけの本体）を維持するため。**返却境界**: `hasEmbeddedSecret` の接尾辞検査が、`ta` の後ろの `sk-proj-…` を単独の語として検出するため、語ごと `[REDACTED]` になる（main も `sk-` の緩い検査で語ごと伏せていた。後退ではない。断片 `ta[REDACTED…` は残らない） | 単体の回帰（誤検出 5 件・正例 3 種 × 2 形・短い／数字なし／大文字なしの負例・単独の語）。変異（旧規則へ戻す）で 2 件が落ちる |
| R5-3 (MEDIUM) | ファジングの検証の欠陥: 生成器が AKIA のタグを `toUpperCase()` で大文字にしているため、小文字のタグの断片（`CANARY<タグ>` / `<タグ>ZQ`）を探す判定器が AKIA のカナリアを検出できない。メール・ホームパスの部品も足りない | **採用・修正**（`scripts/fuzz-redaction-vs-main.ts`）。(1) `CanaryBank.note` で、生成した文字列に対応する断片（AKIA はタグの大文字版）を登録する。(2) 部品を追加: ホームパス（Windows 3 形式・Linux・macOS・WSL のマウント・UNC のユーザー名の内部・末尾）、ホームパスとトークンの交差（トークンの後ろにもカナリア）、メールの鎖（後続のドメイン・連続する `@`）、メールとトークンの交差。(3) 判定を追加: `marker`（出力の伏せ字が分断されている。絶対判定）、`leakMainMarker`（main の出力自体が分断された伏せ字で、main がカナリアを消したのは偶発）、`leakMainHome`（ホームパスの語を無害な語にしても main が残す = main がカナリアを消したのは、Windows のユーザー名が空白を含み、先の置換で引用符・バックスラッシュ・コロンの消えた行の残りを飲み込んだ偶発） | 判定器の変異（40,000 件 × 3 シード。変異前は 0 件）: AKIA の検出を外す → leak 731 / 736 / 725 件、メールの範囲を最初の 1 件だけにする → 1,876 / 1,807 / 1,860 件、ホームパスを順に置換に戻す（0b8c126 の挙動）→ leak 382 / 405 + marker 1,575 / 1,558 件（2 シード） |
| R5-4 (MEDIUM) | 固定点の上限（8 回）に達した場合、未収束の結果をそのまま返す。上限の分岐をテストできない。マーカーが後続の規則で分断されないことがテストで固定されていない | **採用・修正**。`redactTextWithPassLimit(text, maxPasses)` を公開し、変更ありの適用を `maxPasses` 回まで許し、その後の検査でも変わるなら全文を `[REDACTED]`（固定点）にする。`redactText` は既定の上限 8 で呼ぶ。マーカーの分断は、前項の `absorbExistingMarkers` と、伏せ字を作る入力 × 文脈の全組み合わせのテストで固定 | 単体: 収束する入力は `redactText` と同じ・上限未満の入力は固定の伏せ字・結果が常に固定点（3,000 件）。変異（上限到達時に未収束の結果を返す）で 1 件が落ちる |

main との差分ファジング（`scripts/fuzz-redaction-vs-main.ts`、修正した生成器。再計測: `for i in $(seq 1 20); do node scripts/fuzz-redaction-vs-main.ts --count 100000 --seed $((i*4271+9)); done`）:
- 200 万件（20 シード × 10 万件）の結果: **(b) 冪等性の後退 0 件**、**marker（伏せ字の分断）0 件**、(a) 値の残留は 12 件。固定点までの回数の最大は 3 回、固定点まで繰り返さない 1 回分の非冪等は 64,274 件（3.2%）で `redactText` の繰り返しで全件が安定する。
- (a) 12 件のうち 6 件は `leakMainHome`（main の偶発）、6 件は R4 節の 9 件と同じ系統。1 件ずつ最小化して実際に確認した（下記。JSON 表記）。

R4 と同じ系統（6 件）。いずれも引用符付きの値の内側に `Cookie:` / `Authorization:` / `Bearer` 等の語が入り、引用符の対応づけが置換の順序に依存する形。**確認方法**: 内側の語を無害な語（`Authorizatxon` / `bearxr`）に置き換えると、main も同じカナリアを残す（6 件すべて）。つまり main が消すのは意図した検出ではなく、先に置換される規則が引用符を消費した副作用。
```
Cookie:"""Authorization:\""<LF>eZQ"
Cookie:Q\"Bearer ZQ\""<LF>eZQ\"
ApiKey:Bearer @=\"\'<LF>eZQ"
-secret "Proxy-Authorization:"<TAB>"<LF>dZQ"
Cookie:\""Bearer<TAB>\"\""<LF>eZQ"
COOKIE:"""BEARER ZQ\""<LF>dZQ"
```
`leakMainHome`（6 件。main の偶発であり、#61 の値の文法の取りこぼしを main が Windows のユーザー名の飲み込みで隠していた形）。**確認方法**: ホームパスの語（`Users` / `home`）を無害な語に置き換えると、main も同じカナリアを残す（判定器が自動で実行）。main は規則を順に置換するため、値の規則が引用符・バックスラッシュ・コロンを消したあとに、空白を含みうる Windows のユーザー名の規則が行の残りを飲み込む。PR は範囲を原文から集めるため、ユーザー名は `\` や引用符で止まる。残るカナリアは、いずれも #61 の取りこぼし（引用の連結 `password=\"\" x`、`-token \ x` のシェルのエスケープ空白、CLI の語）か、ホームパスが続く形そのもの:
```
<ドライブ>:\Users\Password=\"\" cZQ          （#61 引用部分の連結。ホームを無害な語にすると main も cZQ を残す）
<ドライブ>:/<ユーザー用ディレクトリ>/refreshtoken=\"\" fZQ      （同上）
<ドライブ>:\Users\password=\"\" bZQ          （同上）
<ドライブ>:\Users\ -token \ bZQ              （#61 シェルのエスケープ空白）
<ドライブ>:/<ユーザー用ディレクトリ>/ -apiKey \ cZQ             （同上）
/home/\\wsl$\u\home\/\fZQ                    （ホームパス同士が連なる形。後ろのパスが残る。main は前の置換結果を飲み込む偶発）
```
（ドライブ・ユーザーのディレクトリ名は、実機のパスとみなされないよう書き換えて示した。実際の入力は `C:` / `c:` と、ユーザーのディレクトリ名。）

返却境界（`completedHandoffs` と `priorHandoffs`）: R5-1 / R5-2 / R5-5 の入力は返却値に残らず、伏せ字も分断されず、冪等。上の 12 件は `redactText` と同じく返却境界でも残る（同じ入力・同じ理由。語単位の検査で単独の語として伏せられないため）。

検証:
- 変異確認（修正を外すとテストが落ちる。単体 / 返却境界）: ホームを順に置換 9 / 3 件、メールのカーソルを戻す 2 / 1 件、`sk-proj-` の旧規則 2 / 0 件、固定点の上限で未収束を返す 1 件、`absorbExistingMarkers` を外す 5 / 1 件、Windows の先読みを外す 1 件
- 性能（`redactText`、64 KiB の敵対的入力、5 回の最大値。手元の Linux。上限 1000ms）: `@` の連続 6.5ms、`a@` の連続 19.7ms、メール鎖 12.3ms、TLD なしの鎖 9.4ms、Windows のホームパスの連続 10.2ms、ユーザー名に空白 8.9ms、次のドライブを飲み込む連続 7.8ms、POSIX のホームパスの連続 13.0ms、ホームパスとトークンの交差 7.9ms、ホームパスとメールの交差 10.5ms、トークンとメールの鎖 7.1ms、伏せ字とホームパス 9.9ms
- `npm test` と 3-OS CI: PR 本文を参照

教訓: 「別処理だから交差しない」という前提は、マーカーという**出力の文字列**が後続の規則の入力になる限り崩れる（PEM のマーカー内の `:`）。前提の確認は、規則の列挙ではなく、全組み合わせの文脈テストと差分ファジングの絶対判定（伏せ字が分断されていないこと）で行う。ファジングの判定器は、検出対象の生成物（大文字化したタグ等）と断片の対応を、変異（検出を外して leak が増えること）で確かめる。差分ファジングで main が消す入力は、意図した検出か偶発かを、無害な語への置き換え（対照実験）で 1 件ずつ分ける。

### AO-026 独立レビュー R6（PR #60）

| 作業 | 希望モデル・強度 | 実際の実行先・確認方法 | 課金元・共有枠 | 判定と制約 |
|---|---|---|---|---|
| 実装（R6 の修正） | `claudeAgent` / `claude-sonnet-5-5` | 親からの委譲。main との差分ファジング 320 万件、各修正の変異確認、`npm test` 全件、3-OS CI を再実行 | Claude Max | **PASS**（PR 本文を参照） |
| 独立レビュー R6 | `codex` / `gpt-6.3-astra` (`reasoningEffort: medium`) | 読み取り専用で実施（`reviewIndependence: independent`）。親が main と PR の両方で再現 | ChatGPT Plus | R6 は **No-Go**（R6-1〜R6-4）→ 全件修正。再レビュー待ち |

親の裁定: R5 と同じく、合格条件は **main と比べて後退がない**こと。例外は、引用符まわりの系統（R4 節の 9 件と同じ系統）と、main の偶発（対照実験で分けたもの）だけ。R6-3 は安全側の誤検出として許容する。

| ラウンド・指摘 | 内容（すべて匿名の合成値。メールアドレス形・API キー形式の文字列は配布衛生テストのため書かない） | 親の裁定・対応 | 検証 |
|---|---|---|---|
| R6-1 (HIGH) | メールのドメインに UUID・16 進値が続く入力（`@` が 2 つ続く形の 2 つ目のドメイン + UUID）: main は `[REDACTED:EMAIL]@host.[REDACTED:UUID]`（または `…[REDACTED:HEX]`）、PR は `[REDACTED:EMAIL]12-3456-7890-1234-123456789abc`（UUID の後半）/ `[REDACTED:EMAIL]12abcdef12abcdef12abcdef12`（16 進の後半）。メールのドメインの規則は、英字だけの末尾（`abcdef`）で止まるため、UUID の先頭 6 文字だけが範囲になり、残りは別処理の UUID の規則の語境界（`\b`）を満たさなくなる。返却境界（`completedHandoffs` / `priorHandoffs`）でも同じ。単独のメールと UUID の交差（`a@host.<UUID>`）は main でも末尾が残った | **採用・修正**。UUID・16 進値も未置換の原文から範囲（`uuid` / `hex`）として集めて統合し（`collectIdentifierRanges`）、末尾の別置換をなくした。統合の種別は、値の規則・ホームパス・トークン・メールのいずれかと交差すればそちらを優先し、UUID・16 進値だけなら従来どおり `[REDACTED:UUID]` / `[REDACTED:HEX]`。語境界は、原文の語境界に加えて、ほかの範囲の端（直前が終端・直後が始端）も境界とみなす（順に置換する方式では、先に置換された範囲の前後が語境界になって伏せられていたため。トークンの直後の 16 進値、UUID の直後のドライブ文字を消費するホームパス）。16 進の連続の途中に範囲の端があるときは、その位置で区切った部分も検査する。単独のメールと UUID の交差も直った（全体が `[REDACTED:EMAIL]`） | 単体 + 返却境界の回帰（メール・JWT・トークン・PEM・ホームパスとの交差、大文字、前後の文字の有無、1 回分での単一パス）。変異（末尾の別置換へ戻す）で単体 9 + 返却境界 4 件が落ちる。ほかの範囲の端を語境界とみなす処理を外すと 2 件が落ちる |
| R6-1 の棚卸し | 「未移行の規則を残さない」: `redact.ts` の全規則を確認した（下の表） | 移していない規則は **PEM のみ**。理由と、マーカーが分断されない根拠は下記 | 全規則の組み合わせは差分ファジング（JWT と PEM の交差を含む）の絶対判定 `marker` 0 件で確認 |
| R6-2 (MEDIUM) | `'eyJhbGciOiJub25lIn0.eyJhIjoxfQ.sig '.repeat(130000)` で `RangeError: Maximum call stack size exceeded`（`ranges.push(...findJwtRanges(text))`。可変長引数の展開は、要素数が約 12 万を超えるとスタックを使い切る）。main では通っていた入力 | **採用・修正**。`findJwtRanges` を `collectJwtRanges(text, ranges)` に変え、`ranges` へ直接追加する。`redact.ts` と dag-runner（`out.push(...lines)`）から、可変長引数の展開をすべてなくした。ほかのモジュールの `push(...)` は、要素数が入力の長さに比例しない（failover の詳細・統合の拒否理由・MCP の注記）ため、この PR の対象外 | 単体: 13 万個の JWT（約 4.6 MB）が例外にならず 5 秒未満で末尾まで伏せられる。短い JWT・トークン・メール・ホームパス・UUID・16 進値の混在（約 3.6 MB）も同様。ソースに `push(...` が無いことの検査。返却境界の回帰（4.6 MB の Handoff）。変異（展開へ戻す）で単体 2 件・返却境界 1 件が落ちる |
| R6-3 (LOW) | `task-proj-20261219-Integration-Tests-Windows-Release.ts` → `ta[REDACTED:API_KEY].ts`（本体 42 文字で数字と大文字を含む） | **許容**（親の裁定）。実在形式の `sk-proj-` を、構造（単語の並び・区切りの位置）で区別しようとすると見逃す危険が出る。実在形式を落とさずに区別できる簡単な条件は見つからなかったため、条件は変えない。AO-004 §4.7 に具体例と許容する範囲を記録 | 現状を固定するテスト（許容の範囲の内外・実在形式は前に英数字が付いても伏せる）を追加 |
| R6-4 (MEDIUM) | ファジングの不足（UUID・16 進値が値として生成されない、メールのドメインと値の先頭の一致、JWT と PEM の交差、`classify` が最初の 1 件で返す） | **採用・修正**（`scripts/fuzz-redaction-vs-main.ts`）。(1) UUID・16 進値を値として生成し（大文字を含む）、固有の断片（先頭・末尾・内側）を `CanaryBank.note` で登録（16 進の文字だけで作る）。(2) 部品を追加: 単独の値（値の規則・引用符・パスとの組み合わせ）、メールのドメイン・ローカル部と値の先頭の一致、トークン・ホームパスの直後の値、JWT と PEM の交差（PEM が署名・ヘッダー・ペイロードの位置・隣り合う・本体に引用符）。(3) `classify` は、漏れ（断片ごとに分類し、最も重いものを採る）・冪等性・マーカー分断を独立に判定して、種別ごとに件数を数え、断片の漏れの件数 `leakFragments` も出す（最初の 1 件で返さない） | 変異（R6-1 の修正を外す）で、3 シード × 4 万件の leak が 0 / 0 / 0 → 88 / 95 / 99 件（`leakFragments` 221 / 248 / 257）。ほかの範囲の端を語境界とみなす処理を外した変異は、ファジングでは 6 万件では差が出ず（4 件 / 220 万件の希な形）、単体の回帰テストが検出する |

規則の棚卸し（`redact.ts` の自由文の規則。**範囲として原文から集める**か、別処理か）:

| 規則 | 方式 |
|---|---|
| PEM の秘密鍵ブロック | **別処理**（先頭で 1 度だけ原文から置換）。理由: 本体は引用符・区切り・改行を含む任意の文字でありうるため、範囲として集めると、本体の引用符が値の文法（引用符の対応づけ・継続行・Cookie の閉じ引用符）を狂わせて、ほかの規則の範囲が本体の外へ伸びる。先に本体を消せば、ほかの規則は本体を読まない。マーカーが分断されない根拠: (1) 置換後の `[REDACTED:PRIVATE_KEY]` は、後続の規則が読む原文にすでにある伏せ字として扱い、範囲の境界がマーカーの途中に入るときはマーカー全体へ広げる（`absorbExistingMarkers`）。(2) 後続の規則がマーカーの内側から始まる範囲（キー名の判定）を作らないことは、PEM × 20 種の文脈・伏せ字を作る 12 種の入力 × 19 種の文脈の全組み合わせと、差分ファジングの絶対判定 `marker`（JWT と PEM の交差を含む 320 万件で 0 件）で確認 |
| URL 認証情報・メールアドレス | 範囲（R4） |
| ホームパス（WSL の UNC・マウント、Windows、macOS、Linux、ルート） | 範囲（R5） |
| 認証スキーム・秘密キー（`key=value`）・コマンドライン引数・`Authorization:` ヘッダー・ヘッダー行・Cookie | 範囲（R2。`settleRanges` で引用符の消費を原文の上で再現） |
| 既知のトークン形式（接頭辞が固有のもの・列挙するもの・OpenAI の範囲指定・旧形式）・JWT | 範囲（R1。R6 で JWT も直接追加） |
| UUID・長い 16 進値 | 範囲（**R6 で移行**） |
| 固定点までの繰り返し・上限の分岐 | 各回が上記の規則を適用する（上限に達したら全文を `[REDACTED]`） |
| dag-runner の `redactReturnedText`（返却境界の語単位の検査） | `redactText` の出力に対し、秘密値が埋め込まれた語を**語全体**を `[REDACTED]` に置き換える。語の一部だけを置き換えないため、マーカーを分断しない |

main との差分ファジング（`scripts/fuzz-redaction-vs-main.ts`、R6 の生成器。再計測: `for seed in 101 102 103 104; do node scripts/fuzz-redaction-vs-main.ts --count 550000 --seed $seed; done` と `for seed in 201 202; do node scripts/fuzz-redaction-vs-main.ts --count 500000 --seed $seed; done`）:
- **320 万件**（220 万件 + 100 万件）の結果: **(b) 冪等性の後退 0 件**、**marker（伏せ字の分断）0 件**、(a) 値の残留は 9 件（`leak` 4、`leakMainHome` 5。`leakMainMarker` 0）。固定点までの回数の最大は 3 回、1 回分の非冪等は約 2.5%（`redactText` の繰り返しで全件が安定する）。
- 1 回目の計測では、UUID・16 進値に関する新しい形が 4 件あった（UUID の直後がドライブ文字（16 進の文字）で始まるホームパス: main は、ホームパスの置換がドライブ文字を消費して UUID の末尾に語境界ができ、UUID を伏せる）。**ほかの範囲の端を語境界とみなす処理**を足して 0 件になった（このクラスは残っていない）。
- (a) の 9 件を 1 件ずつ最小化し、対照実験で分類した。**正規の値（語境界のある UUID・32 文字以上の 16 進値・既知トークン）が漏れている入力は 0 件**。

引用符まわりの系統（`leak` 4 件。R4 節の 9 件と同じ系統。いずれも引用符付きの値の内側に `Cookie:` / `Authorization:` / `Bearer` / `token` の語が入り、引用符の対応づけが置換の順序に依存する形。**対照実験**: 内側の語を無害な語（`Authorizatxon` / `bearxr`）に置き換えると、main も同じカナリアを残す。4 件すべてで確認。JSON 表記）:
```
Cookie:"Authorization:\""<LF>cZQ"
\"secret\":"Proxy-Authorization:Q'"<LF>fZQ
Cookie:\"\""BEARER "<LF>"\"<LF>eZQ"
token:"bearer ZQ\"\""<LF>dZQ"
```
（いずれも最小化後の形で、実ログに現れる頻度は極めて低い。#61 の受入条件に追記済み。）

`leakMainHome`（5 件。main の偶発。**対照実験**: ホームパスの語（`Users` / `home`）を無害な語に置き換えると、main も同じカナリアを残す。判定器が自動で実行）:
- Windows のユーザー名が空白を含むため、ホームパスの規則が行の残りを飲み込み、main はその中のコマンドライン引数・スキームの値（シェルのエスケープ空白・`Bearer` の値）を `<HOME>` ごと消す。PR は範囲を原文から集めるため、ユーザー名は引用符・区切りで止まり、値の規則が別に値を伏せる。残るカナリアは #61 の取りこぼし（`-token \ x` のシェルのエスケープ空白・`Bearer` の値）で、4 件。
- POSIX と WSL の UNC が連結した不完全なパス（`/<ユーザー用ディレクトリ>/\\wsl$\u\home\/\dZQ`）: main は前の置換結果を飲み込む偶発。#61 に追記済みの形で、1 件。

返却境界（`completedHandoffs` と `priorHandoffs`）: R6-1 の入力は返却値に残らず、伏せ字も分断されず、冪等。R6-2 の 4.6 MB の Handoff は例外にならず末尾まで伏せられる。上の (a) の 9 件は `redactText` と同じく返却境界でも残る（同じ入力・同じ理由）。

検証:
- `npm test` 全件 PASS（単体 1726 / 統合 597 / PoC ゲート 55。型チェック・Skill 同期・設定検証を含む）。R1〜R5 の回帰・PR #58 の R6〜R11・組み合わせ網羅・伏せないことを確かめるテストは全て維持して PASS。R6 の回帰は単体・返却境界に追加（UUID・16 進値の交差、巨大入力、長いファイル名の固定、64 KiB の性能 10 種）
- 変異確認（修正を外すとテストが落ちる。単体 / 返却境界）: UUID・16 進値を末尾の別置換へ戻す 9 / 4 件、ほかの範囲の端を語境界とみなす処理を外す 2 / 0 件、JWT の可変長引数の展開へ戻す 2 / 1 件
- 性能（`redactText`、64 KiB の敵対的入力、3 回の最大値。手元の Linux。上限 1000ms）: 16 進の連続 10.1ms、16 進 + 語の文字 6.3ms、UUID の連続 12.9ms、UUID の鎖 8.6ms、16 進値とメールの交差 14.3ms、UUID とメールの交差 9.7ms、トークンと 16 進値の連続 6.4ms、16 進値とホームパスの連続 10.7ms、JWT の連続 9.9ms。大量入力: JWT 13 万個（約 4.6 MB）592ms、混在（約 3.6 MB）631ms
- 3-OS CI: PR 本文を参照

教訓: 「別処理だから値の範囲と交差しない」という前提は、R4（PEM）・R5（ホームパス）に続いて、UUID・16 進でも崩れた（メールのドメインの末尾が UUID の途中で止まる）。前提は、規則を列挙して確かめるのではなく、**交差しうる文字種を持つ部品を、ファジングの生成器の値として生成して**確かめる（前回の生成器は、UUID・16 進値を値として作らず、固定の埋め草としてしか混ぜていなかったため見えなかった）。語境界の判定も、順に置換する方式では置換結果が暗黙に作っていたもの（ほかの範囲の前後の境界）で、範囲の統合では明示して再現する必要がある。可変長引数の展開（`push(...大きな配列)`）は、入力の大きさがそのままスタックの深さになる。要素数が入力に比例する配列は、ループで追加する。

### AO-026 独立レビュー R7（PR #60）

| 作業 | 希望モデル・強度 | 実際の実行先・確認方法 | 課金元・共有枠 | 判定と制約 |
|---|---|---|---|---|
| 実装（R7 の修正） | `claudeAgent` / `claude-sonnet-5-5` | 親からの委譲（head `1dea02f` から）。返却境界の main との差分ファジング 60 万件、`redactText` の差分ファジング 200 万件、R6 の版との出力の一致 220 万件、各修正の変異確認、`npm test` 全件、3-OS CI を再実行 | Claude Max | **PASS**（PR 本文を参照） |
| 独立レビュー R7 | `codex` / `gpt-6.3-astra` (`reasoningEffort: medium`) | 読み取り専用で実施（`reviewIndependence: independent`）。親が main と PR の両方で再現 | ChatGPT Plus | R7 は **No-Go**（R7-1 HIGH / R7-2 MEDIUM）→ 全件修正。再レビュー待ち |

親の裁定: R7-1 は main と比べた後退のため修正する。R7-2 は完全な同等性を求めず、**範囲の収集・整列・固定点の確認・マーカーの吸収の内訳を報告し、数 MB の正常な入力が main の 2.5 倍以内・4.5 MB で 1 秒未満**を合格条件にする（許容する差は AO-004 §4.7 に記録）。

| ラウンド・指摘 | 内容（すべて匿名の合成値） | 親の裁定・対応 | 検証 |
|---|---|---|---|
| R7-1 (HIGH) | 返却境界の後退。`'build' + 'ghp_' + 'Z'×16 + <UUID>` → main は語全体が `[REDACTED]`、PR は `build[REDACTED:API_KEY]-3456-7890-1234-123456789abc`。`'buildAKIA' + 'Z'×8 + 'ABCDEF12' + 'abcdef12'×3 + 'G'` → `build[REDACTED:API_KEY]abcdef12abcdef12abcdef12G`。`'buildsk-SECRETghp_' + 'A'×27` → `buildsk-SECRET[REDACTED:API_KEY]`（`completedHandoffs` と `priorHandoffs` の両方）。原因: `redactReturnedText` が `redactText` で置換した**後**の文字列を語単位で検査しており、埋め込まれたトークンが先にマーカーへ置換されると、交差していた UUID・16 進値・外側の `sk-` の一部が失われて、語全体を伏せる検査が成立しない | **採用・修正**。`redact.ts` に `redactTextWithExtraRanges(text, collectExtra)` を公開した。`collectExtra` は各回の入力と、共通の規則が伏せる範囲を受け取り、追加で伏せる範囲を返す。dag-runner は、**原文の語**のうち `hasEmbeddedSecret` が真になるものを範囲として渡し、共通の規則の範囲と統合してから一括で置換する（統合の種別 `word` は最も弱く、ほかの種別と交差すればそちらの表示になる）。固定点の繰り返しと上限での全文伏せは `redactText` と同じ経路（各回で語を判定するため、結果に伏せるべき語は残らない）。語は、共通の規則が伏せる範囲の内側の空白を区切りとみなさずにつなぐ（置換で空白が消えると前後が 1 つの語になる形。例: 引用値の内側の空白で語が分かれると、後ろの断片 `bZQ` が語から外れて残る。初版の差分ファジングで見つけた）。語を先に置換する方式は取らない（`token:` だけが `[REDACTED]` になり、値の文法が変わるため）。置換後の語の再検査は、各回の判定が同じ語に対して行われるため冗長になり、外した | 返却境界の回帰 4 入力（上の 3 入力 + #61 の `ghp_` + UUID の形）× `completedHandoffs` / `priorHandoffs`（語全体が 1 つの伏せ字・断片なし・冪等）、語の置換が値の文法を変えない 4 入力、通常の語を残す 1 件。**変異**: (1) 旧方式（`redactText` の後に語を置換）へ戻す → R7-1 の 4 件、R6-2、R7-2 の性能の 6 件が落ちる。(2) 語を先に置換して `redactText` を適用 → 既存の 12 件と新規 1 件の 13 件が落ちる。(3) 返却境界の差分ファジングも、(1) の変異を **40,000 件中 327 件の漏れ**（`leakFragments` 703）として検出する（修正後は 0） |
| R7-1 の報告 | `'ghp_' + 'Z'×16 + <UUID>`（接頭辞なし）は main でも PR でも `redactText` 単体で UUID の後半が残る（#61） | **返却境界の修正で直る**（`hasEmbeddedSecret` が UUID の形を含む語を検出し、語全体を伏せる）。`redactText` 単体は変えず、#61 の対象のまま | 上の回帰テストに含めた（返却境界では語全体が伏せられ、断片が残らない） |
| R7-2 (MEDIUM) | 数 MB の正常な入力で、PR の `redactText` は main の約 4 倍（JWT 13 万個 4.55 MB: main 約 123 ms / PR 約 530 ms、混在 3.3 MB: 約 130 ms / 約 580 ms）。64 KiB の敵対的入力は PR のほうが速い | **採用・最適化**（出力は変えない）。内訳を計測し、安く削れる部分を削った（下の表）。**許容する差は AO-004 §4.7 に記録** | 計測と内訳は下記。数 MB の性能テスト（`redactText` 3 種、`redactReturnedText` 2 種。上限は CI の揺れを考えて 4〜6 秒） |

R7-2 の内訳（`redactText` 1 回あたり、ms。手元の Linux、5 回の中央値。JWT 13 万個・4.55 MB。R6 の版 `1dea02f` / R7）:

| 区分 | R6 | R7 | 備考 |
|---|---|---|---|
| 範囲の収集: キーと値（`key=value`） | 278 | 47〜68 | キー名の正規化と部分一致が全識別子で走っていた。キー名の判定を使い回し（同じキーは 1 回）、値を 1 つも読まなかった走査では、値の先頭から続ける 2 回目の走査を省く |
| 範囲の収集: 既知トークン（JWT・API キー） | 95 | 62 | 一致に必ず含まれる語（`sk-`・`ghp_`・`AKIA` 等）が入力にあるときだけ、先頭が先読み・後読みの正規表現を走らせる |
| 範囲の収集: UUID・16 進値 | 90 | 21 | UUID は `-` を起点に検出（8 桁の 16 進は直前を直接確認）。16 進の連続は 1 回の走査。範囲の端の集合は、候補があるときだけ作る |
| 範囲の収集: ヘッダー・スキーム・Cookie・CLI・URL | 17 | 18 | 変更なし |
| 範囲の収集: メール・ホームパス | 15 | 3 | ホームパスの各形式も、必ず含まれる語があるときだけ走らせる |
| 範囲の収集: 引用符の事実 | 13 | 12 | 変更なし |
| 範囲の整列と統合（`mergeSecretRanges`） | 6 | 6 | 範囲 13 万件でも小さい |
| マーカーの吸収（`absorbExistingMarkers`） | 13 | 12 | 変更なし |
| 置換 | 4 | 3〜5 | |
| **固定点の確認（2 回目の走査）** | 約 170 | 約 65 | 全体の約 3 割〜4 割。出力が変わりうる場合に限って省く判定は、置換が作る新しい文脈を安く判定する根拠がないため入れていない（取りこぼしを許容しない） |
| **合計** | **約 534** | **約 180〜210** | main 約 123 |

`redactText` の main との比（中央値。R7）: JWT 4.55 MB 約 1.4〜1.7 倍（約 180〜210 ms）、混在 3.3 MB 約 1.85 倍（約 240 ms）、通常の文章 4.2 MB 約 0.6〜0.8 倍（約 100〜130 ms。main より速い）、`key: value` の密な行 3.45 MB 約 2.5 倍（約 410 ms）。**4.5 MB で 1 秒未満**を満たす。`key: value` の密な行は 2.5 倍に近い（キーの判定・ヘッダー行の規則・2 回目の走査が、行ごとに範囲を作るため）。返却境界（`redactReturnedText`）は、main の約 4 秒（語ごとに `redactText` を呼ぶ）に対して約 0.15〜0.55 秒で、main より大幅に速い。

出力が変わっていないことの確認: R6 の版（`1dea02f`）と最適化後の `redactText` の出力を、差分ファジングの生成器の入力で 1 件ずつ比べ、**220 万件（最適化の途中版で 120 万件、最終版で 100 万件。別のシード）で完全一致**（出力の違い 0 件・冪等性の後退 0 件・分断 0 件）。

main との差分ファジング（`scripts/fuzz-redaction-vs-main.ts`。R7 で `--boundary` を追加。返却境界は、main の dag-runner の `UNBOUNDED_FORMS` から `redactReturnedText` までを `git show origin/main:src/core/orchestrator/dag-runner.ts` で一時ディレクトリへ切り出して比べる）:
- 返却境界（`--boundary`、6 シード × 10 万件 = **60 万件**）: **(b) 冪等性の後退 0 件、marker（伏せ字の分断）0 件**、(a) 値の残留は 3 件（`leak` 1、`leakMainHome` 2）。`leak` の 1 件は R4 の系統（引用符付きの値の内側にスキームの語が入る形。**対照実験**: `Basic` を無害な語（`Bxsic`）に置き換えると、main も同じカナリアを残す）で、`-secret " bZQ\Basic ZQ\"`。`leakMainHome` の 2 件は main の偶発（Windows のユーザー名が空白を含み、後続の値を `<HOME>` ごと消す。ホームパスの語を無害な語に置き換えると main も残す）。
- `redactText`（20 シード × 10 万件 = **200 万件**）: **(b) 冪等性の後退 0 件、marker 0 件**、(a) は 11 件（`leak` 4 = R4 の系統、`leakMainHome` 7 = main の偶発）。R6 の記録（320 万件で 9 件、`leak` 4 / `leakMainHome` 5）と同じ系統で、新しい形はない。
- 再計測: `for i in $(seq 1 6); do node scripts/fuzz-redaction-vs-main.ts --boundary --count 100000 --seed $((i*7919+3)); done` と `for i in $(seq 1 20); do node scripts/fuzz-redaction-vs-main.ts --count 100000 --seed $((i*4271+9)); done`

検証:
- `npm test` 全件 PASS（結果は PR 本文を参照）。R1〜R6 の回帰・PR #58 の R6〜R11・組み合わせ網羅・64 KiB の敵対的入力（全て 1000ms 未満）は全て維持して PASS。
- 3-OS CI: PR 本文を参照。

教訓: 「共通の処理の後に、語単位で検査して置換する」二段構えは、共通の処理が語の一部を先にマーカーにすると、語の検査に使う文字列が変わる（交差していた値が消える）。語の検査は、共通の処理が見る**同じ原文**の上で行い、範囲として統合する。語の定義も、置換で消える空白（範囲の内側）を区切りとみなさないように揃える必要がある（二段構えでは、置換後の文字列が暗黙にそうしていた）。性能は、規則ごとの正規表現が全位置で試されること（先頭の先読み・後読み）と、全識別子でのキー名の正規化が、数 MB の入力で支配的だった。ファジングの判定器は、旧方式へ戻す変異で漏れが出ること（40,000 件中 327 件）を確かめてから信頼する。

### AO-026 独立レビュー R8（PR #60）

| 作業 | 希望モデル・強度 | 実際の実行先・確認方法 | 課金元・共有枠 | 判定と制約 |
|---|---|---|---|---|
| 独立レビュー R8（`0516f37`） | `codex` / `gpt-6.3-astra` (`reasoningEffort: medium`) | 読み取り専用で実施（`reviewIndependence: independent`）。別シードで差分ファジング（`redactText` 6 万件・返却境界 4 万件）を実行し、値の後退・冪等性の後退・分断はいずれも 0 件 | ChatGPT Plus | **No-Go**（HIGH 0 / MEDIUM 2 / LOW 1。R7-1 は解消、性能の条件が未達） |
| R8-3 の修正 | 親（`claude-opus-5-5`） | 回帰テストを 1 件追加した。変異（範囲の内側の空白で語をつなぐ条件を常に偽にする）でテストが落ちることを確認 | Claude Max | **PASS** |

| 指摘 | 内容（すべて匿名の合成値） | 親の裁定・対応 |
|---|---|---|
| R8-1 (MEDIUM) | 秘密キーの代入が密に並ぶ入力（`token=` + 連番 6 桁 + 改行を約 4.5 MB）で、`redactText` が main の 3.38 倍（main 約 158 ms / PR 約 534 ms）。出力は main と一致する | **#62（AO-028）へ切り出す**。親が R7 で決めた「main の 2.5 倍以内」は超えるが、「4.5 MB で 1 秒未満」は満たす。全行に秘密値がある入力では、伏せる処理そのものが仕事の大半を占める。秘密値の検出に関わる指摘は R8 で 0 件になったため、性能の追い込みは検出の網羅性と切り離して扱う。AO-004 §4.7 の許容範囲に、この例外を追記した |
| R8-2 (MEDIUM) | 返却境界で、互いに異なるファイル名を約 4.5 MB 並べると 10 秒を超える（main 9.7 秒 / PR 10.4 秒） | **main にもある問題として #62 に切り出す**。後退は約 7% で、語の接尾辞をすべて検査する既存の方式（`hasEmbeddedSecret`）による |
| R8-3 (LOW) | 範囲の内側の空白で語をつなぐ処理を外す変異を、テストが検出しない（`token=' 'tail`、`password=' 'tail`） | **採用・修正**。2 入力について、`completedHandoffs` と `priorHandoffs` の両方で語全体が 1 つの伏せ字になり、冪等であることを確かめるテストを追加した。変異で落ちることを確認済み |
| 参考 | JSON を自由文として返すと、返却境界では語全体を伏せる方針により `status` などの通常の値も失われる | 原文の語全体を伏せる方針どおりの安全側の挙動として許容する |
| #61 へ追記 | U+2003（EM SPACE）の後ろの値が残る（main にもある） | #61 に追記済み |

### AO-026 独立レビュー R9（PR #60）

| 作業 | 希望モデル・強度 | 実際の実行先・確認方法 | 課金元・共有枠 | 判定と制約 |
|---|---|---|---|---|
| 独立レビュー R9（`ba030fe`） | `codex` / `gpt-6.3-astra` (`reasoningEffort: medium`) | 読み取り専用で実施（`reviewIndependence: independent`）。`0516f37` から src の差分がないことを確認した。R8-3 のテストが変異を検出することを独立に再現し、返却境界の性能を実測した（異なるパス 2,978 件で 159 ms、11,915 件で 637 ms。秘密キーが密に並ぶ 4.5 MB は 525 ms） | ChatGPT Plus | **Go**（HIGH 0 / MEDIUM 0 / LOW 2。R8-1 と R8-2 を #62 に切り出す裁定は妥当と判定） |

| 指摘 | 内容 | 対応 |
|---|---|---|
| R9-1 (LOW) | ISSUE_BACKLOG.md の Phase 3 ロードマップに #62 が載っていない | **採用・修正**。ロードマップに #62 [AO-028] を追記した |
| R9-2 (LOW) | dispatch.md の末尾に余分な空行があり、`git diff --check` が失敗する | **採用・修正**。末尾の空行を削除した |
| 推奨 | `HandoffSchema` に文字数と要素数の上限がないため、大量の入力で同期処理を長時間占有する余地が残る（main にもある問題） | #62 に着手するときに、比較の基準となる main のコミットを固定し、「数秒以内」を数値で決める |

## AO-027（Issue #61）redactText の値の文法 委譲・検証記録（2026-12-19〜20）

| 作業 | 希望モデル・強度 | 実際の実行先・確認方法 | 課金元・共有枠 | 判定と制約 |
|---|---|---|---|---|
| 実装（仕様の明文化・実装・回帰テスト・差分ファジング） | `claudeAgent` / `claude-sonnet-5-5` | 親からの委譲。仕様（AO-004 §4.7）を先に書いてから実装。変異確認、main（`0478823`）・旧 main（`0478823^1`）との差分ファジング、追跡ファイル全体の比較、`npm test` を再実行。実 LLM・認証は使っていない | Claude Max | **PASS**（未解決 2 件を下に記録） |
| 独立レビュー | — | 親が別途実施（`reviewIndependence: independent`） | — | 親が実施予定 |

### 仕様の決定（AO-004 §4.7「値の文法（AO-027）」）

秘密キー・認証スキーム・コマンドライン引数の値の終端を、1 つの読み方（`createWordReader`）で決める。PR #60 までは規則ごとに読み方が違い（キーは引用符で止まり、コマンドライン引数だけがシェルの語、スキームは 3 文字以上の未引用の語）、同じ入力でも規則によって残る部分が違った。PR #60 の構造（未置換の原文から範囲を集めて統合し、固定点まで繰り返す）は変えず、順に置換する処理は足していない。原則は「曖昧なときは、値が長くなる側へ倒す」。

| 要素 | 決めた扱い（要約。詳細は仕様の表） | 許容する過剰な伏せ字化 |
|---|---|---|
| 引用（二重・単一・エスケープ） | 同じ種類の閉じまでを 1 区画。エスケープ引用 `\\+"` は、**同じ引用符で直前のバックスラッシュがちょうど r 個**の閉じまで（多重 JSON の深さに対応）。なければ従来の探し方 | 深さの違う引用符を含む内容は、従来より長く読む |
| 連結 | 区画の間に値の終端がなければ 1 つの値。閉じない先頭の引用符は入力の終わりまで（コマンドライン引数はただの文字）。行の中の文字列を閉じる引用符（同じ行に同じ引用符の開きが奇数個あり、直後が英数字・`_` 以外）は連結せず終える | `"abc"def` のように引用符の直後に英数字が続く形、コード中の `x = foo('a')` の式全体 |
| 終端 | ASCII の空白（IFS）と構造記号。Unicode 空白・垂直タブ・フォームフィードは値の中の文字 | `password=abc　を設定` の全角空白のあとの語 |
| エスケープ | バックスラッシュの連なり + 空白は個数を問わず値に含める（多重 JSON では偶数個も `\ `）。LF・CRLF は行継続でインデントも読み飛ばす。`\n` `\t` `\u0020` 等の JSON エスケープ空白は、キーの値では終端 | `abc\\ next` の `next`、継続した行のインデントの後ろの語 |
| CLI | 名前に `_` `.`、直前は引用符・括弧・JSON エスケープ空白でもよい、値が `-` で始まってもよい、名前と値の間は Unicode 空白・VT・FF | `--no-password --verbose` の `--verbose` |
| JWT 空白 | ヘッダーが `{` + JSON 空白 + `"` のもの（先頭 3 文字が `eyA` / `ewk` / `ewo` / `ew0`）も JWT（デコードで確認）。返却境界の緩い検査も同じ 8 通り | 返却境界の緩い検査は `renewkeyring.config.json` のような語も伏せる |
| 短い Bearer | `Bearer` / `Basic` / `Token` の未引用の値は 1〜2 文字でも、英数字か ASCII 以外を含めば伏せる（記号だけの短い値は伏せない） | `bearer in` の `in` のような英文の短い語 |
| 引用値の内側の語 | 内側の範囲が外側の閉じ引用符のどの部分にでも重なる（対になっていない範囲）とき、外側は閉じていないものとして、次の同じ形の閉じ引用符（なければ同じ種類の引用符）まで値を伸ばす。ヘッダー値の内側のヘッダー名は、外側の終端までの範囲を 1 つ足して判定する。R4 / R5 の 9 件は残さない | 引用符までの文章（最大で次の行の引用符の位置まで、ヘッダー値は行末と継続行まで） |
| Windows の空白入りユーザー名 | パス区切りで終わる並びは全体、そうでなければ最初の 2 語（名・姓） | 1 語の名前の直後の語、区切りなしの 3 語目以降は残る |
| 不完全な UNC | 名前が空・区切りだけなら、続く語を伏せる | 続く語 |

実装中に見つけて直した、仕様の細部を決める原因になった入力（いずれも最小化した合成値）:
- 引用符で囲まれた値の `:` の前後（`Bearer "password": "x"` の `:` を値に含めると、キーと値の構造が崩れる）→ 引用区画の直後の `:` が空白・引用符・行末の前なら終端。
- 数字で始まるキー（`2token=…`、UUID に続く `…-password=…`）は、識別子が数字で始まれないために、キーの境界を見失っていた（PR #60 までは、トークンの置換後に初めて境界ができる固定点の 2 回目で伏せていた）。
- 開き引用符のないキー（`client_secret": x`、行の途中で切れた JSON）と、開きと閉じの引用符の種類が違うキー（`'client_secret": x`）。
- `Bearer` の値の中の JSON エスケープ空白（`\n`）は終端にしない（旧実装どおり）。キーの値だけが終端にする。

### 検証

- `npm test` 全件 PASS（単体 1878 / 統合 597 / PoC ゲート 55）。PR #60 の回帰・伏せないことを確かめるテスト（`keyJsonParser.test.ts`・`task-ant-analysis.ts`・`maxToken: 5` 等）は全て維持して PASS。
- 回帰テスト: `tests/unit/redaction-value-grammar.test.ts`（`redactText` 単体）と `failover-and-dag-runner.test.ts`（返却境界。`completedHandoffs` と `priorHandoffs`）が、`tests/unit/redaction-value-grammar-cases.ts` の同じ 87 入力（#61 の本文と R1〜R8 のコメントの全入力・R4 / R5 の 9 件・ファジングで見つかった形）を検査する。各入力で、断片が残らない・冪等・伏せ字が分断されない。固定点の 1 回分を繰り返した結果が `redactText` と一致する。出力そのものを固定したケース 18 件、過剰に伏せない 8 件、64 KiB の敵対的入力 22 件。
- 87 入力のうち、main（`0478823`）で値が残るのは **70 件**、この PR では **0 件**: 連結 8 / 10、シェルのエスケープ 7 / 8、改行による継続 3 / 4、多重 JSON 6 / 6、CLI 8 / 9、Unicode 空白 10 / 12、JWT 空白 5 / 5、短い Bearer 4 / 4、引用値の内側の語 13 / 19、キー 4 / 6、ホームパス 2 / 4（左が main で残る件数、右が入力数）。
- 変異確認（修正を外すと落ちる）: 引用符の深さの対応を外す（単体 7 / 返却境界 2）、連結を外す（4 / 1）、エスケープ空白（2 / 1）、CLI の名前（3 / 2）、CLI の値の `-`（3 / 1）、CLI の直前の引用符（3 / 1）、空白の集合を空白・タブに戻す（10 / 2）、空白の集合を ASCII に戻す（1 / 1）、Unicode 空白を終端にする（3 / 1）、JWT 空白（2 / 0）、返却境界の緩い JWT 検査を戻す（0 / 1）、短い Bearer を 3 文字に戻す（5 / 2）、内側のヘッダー名の範囲（2 / 1）、条件付き Cookie の読み直し（2 / 1）、同じ形の閉じ引用符の探索（1 / 1）、数字で始まるキー（2 / 1）、閉じ引用符だけのキー（3 / 1）、Windows の名前の絞り込み（2 / 1）、UNC の続き（3 / 0）、行継続のインデント（1 / 1）、引用区画の直後の `:`（2 / 0）、行の中の文字列の閉じ引用符（3 / 0）、閉じない先頭の引用符（2 / 1）。ほかに、閉じ引用符を共有する対になったヘッダー値を例外にする変異は、テストとファジングのいずれでも検出されないため、実装から外した（対になった範囲の例外は R4 のまま）。
- 性能（`redactText`、手元の Linux、5 回の中央値。64 KiB の敵対的入力は上限 1000 ms）: 新しい形 22 種はすべて 17 ms 以下（`password="token \""` + LF の連続 17.3、`Cookie:"Authorization:"` + LF の連続 22.6）。main（`0478823`）より遅くなったもの: `Bearer　a`（U+3000 の連続）1.4 → 5.4、`Bearer a` の連続 2.5 → 9.3、`Cookie:"Authorization:"` + LF の連続 15.6 → 22.6、`password="token \""` + LF の連続 11.0 → 17.3、`--password "a ` の連続 4.1 → 9.6、`--password \"a ` の連続 3.9 → 9.9、Windows のユーザー名（空白の連続）2.0 → 3.6。いずれも上限の 1/40 以下。4.5 MB 前後の正常な入力（main → PR）: JWT 13 万個 182 → 176 ms、混在 91 → 91 ms、通常の文章 116 → 113 ms、秘密値が密な入力 397 → 481 ms（1.21 倍）、`key=value` の行 329 → 364 ms（1.11 倍）。性能の改善そのものは #62 で扱う。

### main との差分ファジング（`scripts/fuzz-redaction-vs-main.ts`）

比較先を PR #60 のマージ後の main（`0478823`）に切り替え、生成器に値の文法の 6 部品（引用の連結・シェルのエスケープ・改行継続・Unicode 空白・CLI の語を含む値、多重 JSON 文字列化、JWT ヘッダーの JSON 空白、短い Bearer 値、引用値の内側のヘッダー名・スキームの語、Windows の空白入りユーザー名）を足した。4 件に 1 件は部品を 1 つだけ置き、構成した値の位置に埋めたカナリアが出力に残らないことを、比較元に依存せずに判定する（`absLeak`）。Windows のホームパスのあとは改行で区切る（ユーザー名が空白を含みうる規則が、同じ行の別の部品の値を偶然に飲み込んで消すのを、比較元の挙動に依存して数えないため。ホームパスの扱いは単体テストで固定）。`improved` は、比較元では値が残り、この PR では消える入力。

| 計測 | 件数 | leak（値の残留の後退） | idem（冪等性の後退） | marker（マーカーの分断） | absLeak（絶対判定） | improved（比較元では残り、PR では消える） |
|---|---|---|---|---|---|---|
| `redactText`（20 シード × 10 万件） | 200 万 | **2** | **0** | **0** | **0**（判定対象 300,822 件） | 775,711（38.8%） |
| `--boundary`（12 シード × 5 万件） | 60 万 | **0** | **0** | **0** | **0**（判定対象 90,099 件） | 191,048（31.8%） |
| 参考: `redactText`、比較先を旧 main（`0478823^1`） | 200 万 | 30（+ ホームパス 3） | 0 | 0 | 0 | 1,137,031 |

`redactText` の improved の内訳（入力が含む部品。1 件が複数の部品を含む）: 一般の組み合わせ 472,546、連結・エスケープ・CLI・Unicode 空白の値 383,502、短い Bearer 194,098、JWT の JSON 空白 131,370、多重 JSON 106,261、引用値の内側の語 66,023、Windows の名前 49,293。

PR #60 の例外系統（`leakMainMarker` / `leakMainHome`）は使っていない（比較元が PR #60 以降のため、比較元の出力が伏せ字を分断せず、`leakMainMarker` は 0。`leakMainHome` も 0）。残った入力は最小化して、1 件ずつ確認した。

**`leak` が 0 にならなかった入力（2 件。合成値。JSON 表記）**:

1. `"ewkiYWxnIiA6.In0.COOKIE:\"Bearer \"\\\"\\\"\\\"\\\"\"\n\\\\\\\" cZQ"`（main は `…In0.COOKIE:[REDACTED]`、PR は `[REDACTED:JWT]:[REDACTED] cZQ`）
   - 確認: 先頭の `ewk…` が `{` + タブ + `"` の JWT ヘッダーで、署名が `COOKIE`。新しい JWT 判定で署名の `COOKIE` が 1 回目に `[REDACTED:JWT]` へ置換され、`Cookie:` のヘッダー名が消えるため、2 回目の適用でヘッダーの値の続き（` cZQ`）が伏せられない。main は同じ形を JWT とみなさないので `COOKIE:` が残る。
   - **同じ原因は main にもある**: 先頭を `eyJhbGciOiJIUzI1NiJ9.In0.` に替えた入力は、main も PR も `[REDACTED:JWT]:[REDACTED] cZQ` で同じ（`scratchpad` で確認）。新しい JWT 判定の対象が広がったため、既存の「署名がヘッダー名を飲み込む」型が、この入力でも起きる。署名にヘッダー名が連なる実在のログはないため、修正しない。
2. `"-secret \\\"\\\"Authorization\\\\\":\\\" \\\"\\\\\"\"\" cZQ\""`（main は `-secret [REDACTED]`、PR は `-secret [REDACTED] cZQ"`）
   - 確認: 引用符が 7 個ある、深さの混在した入力。main は 1 回目で値を短く切り、残った `\\"""` と ` cZQ"` が 2 回目の引用符の対応づけで 1 つの引用区画になって伏せられる。この PR は 1 回目でより長く読むので、2 回目に引用符の文脈が残らず、末尾の `cZQ"` が残る。値の文法として、この `cZQ"` は最後の孤立した引用符のあとの文章で、どの規則の値にもならない（シェルでも、この引用符は閉じないので、入力の終わりまでが引用の中）。修正しない。

旧 main（`0478823^1`）基準の 30 件（+ ホームパス 3 件）は、PR #60 が「#61 で扱う」とした 9 件と同じ系統の追加分（引用値の内側にヘッダー名・スキームの語が入り、単一引用符・引用符の連なり・改行が噛み合う形）。**9 件そのものと、同じ形（`Cookie:"Authorization:"` + 改行 + 引用符、`token\n:\n"Proxy-Authorization:Q"` 等）は残らない**。残る 30 件は、`eAuthorization:"""Authorization:d"'` + 改行 + `aZQ"`（値の末尾に対のない単一引用符 `'` が付き、閉じが入力の終わりまで見つからない）のように、**対のない引用符が値の最後に付く形**。この形は main（`0478823`）も同じで、旧 main は引用符の置換結果の偶然で次の行まで伸ばしていた。値の末尾の対のない引用符を入力の終わりまでとして読むと、英文の `don't` を含む複数行の文章すべてを伏せるため、採らない（#61 の範囲では扱わない）。ホームパス 3 件は `<POSIX のユーザー用ディレクトリ>/<ドライブ>:/<Windows のユーザー用ディレクトリ>\Q\dZQ` のように、ユーザー名の後ろのパス（`\dZQ`）で、ユーザー名ではない。

### 誤検出（追跡ファイル全体を main と PR に通し、出力が変わる行）

追跡ファイル 197 本・89,852 行を 1 行ずつ両版に通し、出力が違うのは **251 行**。内訳:
- 今回追加・更新した回帰入力・仕様・記録そのもの（`redaction-value-grammar-cases.ts` 82、`redaction-embedded-tokens.test.ts` 58、`failover-and-dag-runner.test.ts` 44、`redaction-value-grammar.test.ts` 21、`dispatch.md` 17、`AO-004` 4、`fuzz-redaction-vs-main.ts` 4、`redact.ts` のコメント 7）: 237 行。新しい文法の入力・例を含む行で、PR #60 の差の範囲（引用符の連結・エスケープ空白・CLI 名）に入る。
- 既存のコード・テスト（14 行）: コマンドライン引数の直前に引用符・バッククォートが付く形が新たに伏せられる改善（`redaction.test.ts` の `['--password cliPW123 --verbose', …]` 等 3 行）。引用符の中に値のように見える式が入る形で、**過剰な伏せ字化が増える**:
  - `quota-source.ts:286`: `… : 'unrecognized');` → main は `'[REDACTED]');`、PR は `[REDACTED];`（引用値の直後の `)` まで値に含める。文法の連結の帰結）
  - `writer-lease.ts:119`: `const token = randomBytes(16).toString('hex');` → main は `[REDACTED]'hex');`（伏せ字の後ろに断片）、PR は `[REDACTED];`（式の全体を伏せる）
  - `quota-adapters.test.ts:1048`: `leaked bearer in ${label}` → PR は `bearer [REDACTED]`（短い Bearer の値）
  - `quota-adapters.test.ts:344` ほか 5 行: main も既に壊して伏せる行（`['CUSTOM_KEY']` 等）で、断片の位置が変わる程度
- **許容する**: コード中の引用符付きの文字列を含む式と、`bearer` の直後の英単語が、安全側（取りこぼしを許容しない）に倒して余分に伏せられる。仕様（AO-004 §4.7）の許容する過剰な伏せ字化に記録した。`keyJsonParser.test.ts`・`task-ant-analysis.ts`・`maxToken: 5`・`const maxToken = 123;` は伏せない（維持して PASS。`Token = 1` の `=` のような記号だけの短い値も伏せない）。

### 教訓

- 値の読み方が規則ごとに違うと、同じ入力の残り方が規則ごとに違う。値の終端は 1 つの読み方で決め、各規則は値の範囲を集めるだけにする。
- 引用符のエスケープの深さは、開きの深さと閉じの深さを対応させて読む（多重 JSON の内容の引用符は、段ごとにバックスラッシュが倍になる）。「次に同じ文字列が現れる位置」で閉じにすると、内容の引用符の末尾で途中で閉じる。
- main との差分ファジングは、「main が消した値をこの PR が残す」を数えるので、main の読み方より値を短く読む変更（先頭の区画で連結を止める等）を、ファジングの失敗として見つけられる。変更ごとに 200 万件を 1 分で再計測できるようにしておくと、1 件ずつ原因を分けて直せる（70 件 → 28 → 12 → 4 → 1 → 2 と減らした）。
- 比較元の出力は、シュリンク（最小化）のたびに入力が変わるので、再現入力は必ず別プロセスで main に通して確かめる（シュリンクの途中で比較元の判定が変わる入力があった）。

### AO-027 独立レビュー R1（PR #63。head `db08a05`）

| 作業 | 希望モデル・強度 | 実際の実行先・確認方法 | 課金元・共有枠 | 判定と制約 |
|---|---|---|---|---|
| 実装（R1 の修正） | `claudeAgent` / `claude-sonnet-5-5` | 親からの委譲（再委譲なし）。再現 → 修正 → 回帰テスト → 変異確認 → 差分ファジングの再計測 → `npm test` | Claude Max | **PASS**（未解決を下に記録） |
| 独立レビュー R1 | `codex` / `gpt-6.3-astra` (`reasoningEffort: medium`) | 読み取り専用で実施（`reviewIndependence: independent`） | ChatGPT Plus | R1 は **No-Go**（HIGH 4 / MEDIUM 1 / LOW 1）→ 全件対応。再レビュー待ち |

| 指摘 | 内容（すべて匿名の合成値。メール形・Bearer の実値風・実機のパスは書かない） | 親の裁定・対応 | 検証 |
|---|---|---|---|
| H1 (HIGH) | 引用区画の読みの費用の上限を使い切ると、値の途中の引用符を通常の文字として値を短く切り、あとのコマンドライン引数の値が漏れる（`Bearer　` を 14 回 + `"a" --password abc"one CANARY"`。main は伏せ、PR は `CANARY"` が残る。返却境界も同じ） | **採用・修正**。上限を超えても値を短く切らず、値の途中の引用符から入力の終わりまでを値とする（引用符は行をまたいで対になるため、行末では切らない）。上限は入力長の 8 倍 + 4096。あわせて原因（読みの使い回しがないこと）を H2 で直した | 再現入力と、スキーム・エスケープ引用の連結の 3 形で単体と返却境界の回帰。上限を 0 にする変異で単体 6 / 返却境界 1 が落ちる。**注**: 再現入力は H2 の使い回しで上限に届かなくなったため、「値を短く切る」変異を直接落とす固定入力は作れていない（上限の挙動は 64 KiB の敵対的入力と上限 0 の変異で確認） |
| H2 (HIGH) | `Bearer　` を 7,200 回 + `\"a\"`（64,805 B）で、main 6 ms に対し PR 1.6〜3.5 秒。エスケープ引用を含む語が、使い回し（`plainRuns`）から外れ、スキームごとに末尾まで読み直していた | **採用・修正**。語の読みの使い回しを、引用区画・エスケープ引用を含む語にも広げた。直前の読みの語（終端と、閉じ引用符の探し方ごとの引用区画の一覧）を覚え、引用区画の**外**から始まる読みは同じ終端を返す（先頭が引用符・バックスラッシュ・`:` の読みは使わない）。同じ 3 形が 22 ms 前後 | `Bearer　` + `\"a\"`（64 KiB）、同上の連続、`password:　a\"` の連続、返却境界の 3 形が < 1000 ms。使い回しを外す変異で単体 2 / 返却境界 1 が落ちる |
| H3 (HIGH・#61 の範囲) | 内容がバックスラッシュで終わる多重 JSON 文字列（`JSON.stringify(JSON.stringify({ password: 'one" two CANARY\\' }))`）で、`two CANARY` が残る（main も同じ。返却境界も） | **採用・修正**。閉じ引用符の直前のバックスラッシュは、開き r 個に対して `r + k × (2r + 2)` 個（k は閉じの直前にある内容のバックスラッシュの個数。内容のバックスラッシュは `2r + 2` 個、内容の引用符は `2r + 1 + k × (2r + 2)` 個で書かれ、両者は重ならない）。閉じの探索の早期終了の表（`lastQuoteByRun`）も同じ条件に変えた。AO-004 §4.7 の「エスケープした引用」の行を更新 | 段数 2〜5 × 末尾のバックスラッシュ 0〜4 個の 20 入力を単体・返却境界で検査。「ちょうど r 個」へ戻す変異で単体 17 / 返却境界 1 が落ちる |
| H4 (HIGH・仕様の不整合) | `--password=abc,"one CANARY"`・`--password=abc,one\ CANARY`: `redactText` はコンマで値が終わり、返却境界も `CANARY` が残る | **採用・修正**。`-` / `--` の直後の名前の `=` 形式（直前の `-` の列が 1〜2 個で、その前が語の文字でない。JSON エスケープ空白 `\n` の直後も含む）の値は、`--key value` と同じシェルの語として読む（`cliEq`。空白だけで終わる。`,` `;` `&` `}` で終わらない）。閉じない先頭の引用符だけは、`--key=value` では入力の終わりまで（キーの値と同じ）。**`\n--api_key=…` の `n` を、エスケープ空白ではなくキーの先頭として読んでいた**のも直した。AO-004 §4.7 の「コマンドライン引数」の行に明記 | 5 形（コンマ・セミコロン・アンパサンド・波括弧・短い形式）を単体・返却境界で検査。`=` 形式を key 用に戻す変異で単体 6 / 返却境界 1 が落ちる |
| M1 (MEDIUM) | ファザーが main と共通の漏れを見逃す（複合入力で `abs` が空、差分判定が共通の断片を除外、冪等性は比較元が冪等なときだけ検査） | **採用・修正**（`scripts/fuzz-redaction-vs-main.ts`）。(1) 文法の部品 2〜4 個を行（改行）で区切って並べる複合入力でも、各部品の `abs` を合わせて絶対判定する（行をまたぐ引用符の対は、前置きの引用符が対になっていれば影響しない）。(2) この実装の出力が固定点であることを、比較元に依存せず検査（`idemSub`）。(3) H1〜H4 の部品を追加（`budgetPrefix`: 予算の消費前置き、`nestedTrailing`: 末尾のバックスラッシュ、`cliEquals`: CLI 等号形式 + コンマ・引用・エスケープ・行継続） | 追加した部品が、修正前の実装で絶対判定に失敗することを確認（H1〜H4 の再現）。最終の計測は下の表 |
| L1 (LOW) | `Basic is easy to learn.` → `Basic [REDACTED] easy…`、`Token is required.` → `Token [REDACTED] required.` | **許容（コード変更なし）**。短いスキーム値を伏せる仕様どおり。AO-004 §4.7 の短い Bearer の行に誤検出例を明記し、回帰テスト（出力の固定 + 過剰に伏せない入力）で固定 | 単体 2 件 |

R1 の修正で、さらに見つけて直したもの:
- ファジングの再計測で、`--key=value` を CLI の語にした結果、`-token=" cZQ`（閉じない先頭の引用符）が main より短く読まれた → `cliEq` で入力の終わりまで。
- 引用区画に未引用の語が続く値（`"a"x`）の折り返し継続行を伏せない（`secret":"bearer "token:e""c` + 継続行。返却境界で語ごと伏せたあとに文脈が消える）→ 引用符で始まり**同じ引用符で終わる**値だけを継続行の対象から外す。
- 引用符を消費する形で値を伸ばしたあと、`"` / `'` が奇数個残る（対のない引用符。`-Password "Bearer "` + 改行 + `""""` + 改行 + `cZQ"`）→ その種類の最後の引用符まで（ヘッダー値は行末まで）を値に含める。

### R1 の残り 5 件への親の裁定と修正

| 対象 | 親の裁定 | 修正・記録 | 検証 |
|---|---|---|---|
| `redactText` の 4 件（引用符が奇数個で、main の 2 回目の置換が偶然 1 つの引用区画を作る形） | **許容**（理由: main の伏せ方は置換順に依存した偶発で、仕様として定義できない。奇数個の引用符で全文を伏せると `don't` を含む文章を壊す）。PR #60 の「main が偶発的に伏せていた形」の例外と同じ扱い | 値が残ることを**既知の限界として下に記録するだけ**にした。テストでは漏れを固定していない | — |
| 返却境界の 1 件（`secret":bearer token:""` + 継続行） | **修正する** | 統合した値の範囲（`plain` / `mask`）が行末で終わるときに、折り返し継続行（行頭が空白で 4 文字以上の語だけの行）も含める（`extendMergedContinuation`）。キーの値と、スキームの値と、隣り合う別の規則の範囲（`""`）を統合した終端で判定するため、1 回目から継続行まで伏せる。空でない引用値で終わる範囲（`password="abc"`）は継続行を伴わない（空の引用 `""` で終わる範囲は対象）。AO-004 §4.7 の「改行による継続」の行に明記 | キー（`secret":` / `"secret":` / `secret:` / `secret=`）× スキーム（`Bearer` / `Basic` / `Token` / `bearer`）× 値（`abc` / `token:""` / `ab"c`）× 改行（LF・CRLF）× インデント（空白・タブ）の **192 入力**を、単体（1 回目の `redactTextPass` を含む）と返却境界（`completedHandoffs` / `priorHandoffs`）で検査。main では 80 件で値が残り、この PR では 0 件。引用値の直後の行は伏せない入力（単体・返却境界）を追加。変異: 統合後の継続行を外す（単体 16 / 返却境界 1）、空でない引用値で終わる範囲の除外を外す（単体 1 / 返却境界 1） |

### R1 後の検証（裁定への対応後）

- `npm test` 全件 PASS（単体 2115 / 統合 597 / PoC ゲート 55）。`git diff --check` も通る。
- 差分ファジング（比較先 `0478823`）:

| 計測 | 件数 | leak（値の残留の後退） | idem / idemSub | marker | absLeak（絶対判定。複合入力を含む） | improved |
|---|---|---|---|---|---|---|
| `redactText`（20 シード × 10 万件） | 200 万 | **4（すべて下の許容系統）** | 0 / 0 | 0 | **0**（対象 656,229） | 1,065,144 |
| `--boundary`（12 シード × 5 万件） | 60 万 | **0** | 0 / 0 | 0 | **0**（対象 196,998） | 267,858 |
| 参考: 旧 main（`0478823^1`）基準の `redactText` | 200 万 | 16（+ ホームパス 1） | 0 / 0 | 0 | 0 | 1,328,748 |

- 性能（5 回の中央値。64 KiB の敵対的入力の上限 1000 ms）: R1 の 3 形（H2）は 22 ms 前後、新しい形・既存の形はすべて 23 ms 以下（main 比で遅い入力は `Cookie:"Authorization:"` + LF の連続 15.6 → 22.4、`password="token \""` + LF の連続 11.5 → 20.6、`--password \"` の連続 3.9 → 12.6 など）。4.5 MB 前後の正常な入力（main → PR）: JWT 176 → 175 ms、混在 94 → 92、通常の文章 115 → 115、秘密値が密な入力 390 → 501（1.28 倍）、`key=value` の行 336 → 384（1.14 倍）。すべて 1 秒未満・2.5 倍以内。
- 追跡ファイルの差は、自己参照（今回追加・更新した入力・仕様・記録）以外の既存のコード・テストで R0 と同じ 14 行（今回の変更で増えた行はない）。
- 回帰入力は 119 + 継続行の組み合わせ 192。main（`0478823`）で値が残るのは、119 のうち 98 件、192 のうち 80 件で、この PR ではどちらも 0 件。

**既知の限界（親の裁定: 許容。値が残る。テストでは固定しない）**

`redactText` の 4 件。いずれも、引用符が奇数個の入力で、シェルの意味でも対になっていない引用符のあとの文章であり、どの規則の値かを決められない。main は 1 回目の置換で引用符の個数が偶然合い、2 回目の適用で 1 つの引用区画ができて伏せていた。この PR は 1 回目でより長く読むため、2 回目に引用符の文脈が残らない。引用符を奇数個含む文書のすべてを伏せる（入力の終わりまでを値とする）扱いは、`don't` を含む複数行の文章を壊すため採らない。合成値、JSON 表記:
1. `"token\\n:\\n'Authorization:\"\"\"'\"\ntoken\\n:\\n\"' \"\ndZQ"`（`dZQ` が残る。`"` 7 個・`'` 3 個）
2. `"-Password \\\"password:\"\\ \"\"\"\"\"}\"\ncZQ\""`（`cZQ"` が残る。エスケープ空白 + `"` が奇数個）
3. `"COOKIE:'Bearer\t\"'Authorization:\"\"''\n\"\ndZQ"`（`dZQ` が残る。単一・二重の引用符が混在して奇数個）
4. `"\"Cookie:\"\"'\npassword=\"'\"\n'cZQ"`（`'cZQ` が残る。`'` が 3 個）

旧 main 基準の 16 件（+ ホームパス 1 件）も同じ系統（値の末尾に対のない引用符が付く形）。PR #60 が「#61 で扱う」とした 9 件そのものは残らない。

### AO-027 独立レビュー R2（PR #63。head `5f7845c`）

| 作業 | 希望モデル・強度 | 実際の実行先・確認方法 | 課金元・共有枠 | 判定と制約 |
|---|---|---|---|---|
| 実装（R2 の修正） | `claudeAgent` / `claude-sonnet-5-5` | 親からの委譲（再委譲なし）。再現 → 修正 → 回帰テスト（両境界） → 変異確認 → 性能スイープ → 差分ファジングの再計測 → `npm test` | Claude Max | **PASS**（未解決を下に記録） |
| 独立レビュー R2 | `codex` / `gpt-6.3-astra` (`reasoningEffort: medium`) | 読み取り専用で実施（`reviewIndependence: independent`） | ChatGPT Plus | R2 は **No-Go**（HIGH 3 / MEDIUM 1）→ 全件対応。再レビュー待ち |

| 指摘 | 内容（すべて匿名の合成値） | 親の裁定・対応 | 検証 |
|---|---|---|---|
| R2-H1 (HIGH・既存・#61 の範囲) | 6 段以上の多重 JSON（`'one" two CANARY end\\'` を 6〜8 回 `JSON.stringify`）で `two CANARY end` が残る。`quoteFactsOf` が閉じ候補の登録を開きのバックスラッシュ 16 本以下に限っていたため、6 段（開き 31 本・閉じ 95 本）が索引に載らない | **採用・修正**。閉じ候補の索引を、引用符ごとに直前のバックスラッシュの個数 `run` から「閉じになりうる開き r 個」を求めて作る（`run = r + k × (2r + 2)` を k = 0, 1, … で解く。1 つの引用符につき高々 run / 2 回で、入力全体では総数に比例）。段数に上限はない。ファザー `nestedTrailing` の段数を 1〜9 に拡張 | 段数 6〜11 × 末尾のバックスラッシュ 0〜4 個の 30 入力を、単体・返却境界の両方で検査。段数 1〜12 × 末尾 0 / 1 / 3 個で漏れ 0。段数の上限 16 に戻す変異で単体 30 / 返却境界 2 が落ちる |
| R2-H2 (HIGH・既存・#61 の範囲) | `password="one":"two CANARY"` → `password="[REDACTED]":"two CANARY"`（返却境界は `[REDACTED] CANARY"`）。`Bearer "a":"two CANARY"` も同じ。引用区画の直後の `:` を、常に JSON のキーと値の区切りとみなしていた | **採用・修正**。直後の `:` で値を終えるのは、引用区画の中身が秘密キーの名前（または、伏せ済みの `[REDACTED]`。再適用で結果を変えない）のときに限る（`Bearer "password": "x y"` の保持と両立）。中身がキー名でなければ、連結した値の続き。AO-004 §4.7 の「連結」の行に明記 | 4 形（key=・スキーム・`--key=`・`:` + 空白）を単体・返却境界で検査。コロンを常に区切りにする変異で単体 3 / 返却境界 1 が落ちる |
| R2-H3 (HIGH・新規・性能) | `'Basic\v:'.repeat(9362)`（65,534 B）が PR 1.07〜1.24 s（main 1〜5 ms）、`'Bearer　:'.repeat(6500)` も 794〜1,660 ms で 2 乗傾向。値が `:` や `\` で始まると読みの再利用から外れ、引用区画がないと走査予算も減らず、各スキームから末尾まで読み直していた | **採用・修正**。(1) 読みの再利用を、`:` と `\` で始まる読み（`:` は引用区画の直後を除く。`\` は引用符に続くものを除く）と、直前の読みの引用区画の**先頭**から始まる読みにも広げた。(2) 読みの費用の上限（入力長の 8 倍 + 4096）を、引用区画の有無を問わず、使い回せなかった読みの走査量の合計に対して数える。超えたら、値を短く切らず入力の終わりまでを値とする（H1 と同じ安全側）。同じ入力が 10 ms 前後 | 代表 96 単位の性能テスト（下）。再利用が効いていること（上限を使い切って後ろの行まで伏せない）を `KEEPLINE` の保持で検査。変異: コロン開始の再利用を外す（単体 1）、区画の先頭からの再利用を外す（単体 1） |
| R2-M1 (MEDIUM・新規・誤検出) | `const args = ["--password=abc", "--verbose"];\nconsole.log("done");` → PR は `const args = ["--password=[REDACTED]` 以降をすべて消す（main は `--verbose` と次行を保持）。返却境界は `const args = [REDACTED]`。`{"msg":"x --password=abc","user":"alice"}` も兄弟キーを失う。コマンドライン引数の語が、外側の引用符の閉じを新しい引用区画の開きにしていた | **採用・修正**。コマンドライン引数の語（`--key value` と `--key=value`）にも、「行の中の文字列を閉じる引用符」の判定を適用する。条件は、(a) その引用符の直前に同じ種類・同じ深さの引用符が奇数個ある、(b) 語の先頭より前に、同じ引用符の開きがある（語が文字列の中にある）、(c) 引用符の直前が未引用の文字、(d) 直後が入力の終わり・`,` `;` `)` `]` `}`。空白・改行・`:` が続く形は、シェルの語としての連結と区別できないので、連結として読む。H4（`--password=abc,"one CANARY"`）の回帰は維持。§4.7 の「連結」の行に明記 | 5 形（配列・JSON 文字列・関数の引数・ログの引数）の次の引数・兄弟のキー・次の行が、main と同じく残る（単体・返却境界）。変異: 判定を外す（単体 4 / 返却境界 1）、直後の文字に空白・`:` を足す（単体 2 / 返却境界 1） |

R2 の修正で、さらに見つけて直したもの:
- `--key=value` の値で外側の引用符を判定すると、`-password "\"\"\"` のような引用符の連なりの入力が、main より短く読まれた（ファジングで 199 件 / 200 万）→ 条件 (a)〜(d) に絞った（上の M1）。
- `\n--api_key=x` の `n` を、キーの先頭として読んでいた（`\n` の次が `-` のとき）→ エスケープ空白だけとして読む。

#### 依頼された 2 つの体系的な対策

1. **性能スイープ**（`tests/unit/redaction-perf-sweep-units.ts`、`tests/unit/redaction-perf-sweep.test.ts`、`scripts/perf-sweep-redaction.ts`）: スキーム語 4 種（`Bearer` / `Basic` / `Token` / `bearer`）× 空白・制御文字 8 種（空白・タブ・垂直タブ・フォームフィード・U+3000・U+00A0・U+2003・U+200B）× 値の先頭 7 種（`:` `\` `"` `'` `=` `,` `a`）× 断片 9 種（`a`・引用・エスケープ引用・多重 JSON の断片・`--password a`・`--password=a,b`・`x"y"`・`\ a`・継続行）= **2,016 単位**を 16 / 32 / 64 KiB に繰り返し、`redactText` と返却境界の両方を計測した。判定は、64 KiB で 1000 ms 未満、かつ（64 KiB が 100 ms を超えるとき）32 → 64 KiB の伸びが 3 倍以内。
   - 全組み合わせ（スクリプト）: `redactText` は最大 70 ms、返却境界は最大 36 ms、**1000 ms 以上 0 件・2 乗傾向 0 件**（実行 73 秒）。修正前（R2 の head）は、`Basic\v:` / `Bearer　:` の連続で 1 秒前後だった。
   - 代表 96 単位（スキーム 2 × 空白 3 × 先頭 4 × 断片 4）は、CI の性能回帰テストに入れた（`npm test` に含まれる。約 3 秒）。
2. **伏せすぎ（main 比）の判定をファザーに追加**（`overRedact`）: 引数・値を囲む外側の引用符（コード・JSON の文字列）の中に `--key=value` / `password="..."` / `--key value` / `Bearer ...` が埋め込まれた形（配列・JSON 文字列値・関数の引数・ログの引数・次の行）を生成し、後続の目印（`KEEP` + タグ）が、比較元では残るのに、この実装で消えた入力を数える。部品を 1 つだけ置いた入力に限る（複合入力では、ほかの部品の引用符が奇数個になる形が後続を伏せるため）。合格条件は 0 件。

### R2 後の検証

- `npm test` 全件 PASS（単体 2160 / 統合 597 / PoC ゲート 55）。`git diff --check` も通る。
- 差分ファジング（比較先 `0478823`）:

| 計測 | 件数 | leak | idem / idemSub | marker | absLeak | overRedact（伏せすぎ） | improved |
|---|---|---|---|---|---|---|---|
| `redactText`（20 シード × 10 万件） | 200 万 | **4（+ ホームパス 1）** | 0 / 0 | 0 | **0**（対象 673,194） | **0** | 1,041,169 |
| `--boundary`（12 シード × 5 万件） | 60 万 | **1** | 0 / 0 | 0 | **0**（対象 201,653） | **0** | 257,306 |
| 参考: 旧 main（`0478823^1`）基準の `redactText` | 200 万 | 20 | 0 / 0 | 0 | 0 | — | 1,297,161 |

- 追跡ファイル 200 本・90,578 行の差は 327 行。自己参照（今回追加・更新した入力・仕様・記録・コメント）以外の既存のコード・テストは R0・R1 と同じ 14 行で、増えていない。
- 性能（5 回の中央値。64 KiB の敵対的入力の上限 1000 ms）: 既存の形・新しい形はすべて 35 ms 以下。main 比で遅い入力は `Cookie:"Authorization:"` + LF の連続 15.7 → 31.9、`Bearer a` の連続 4.2 → 16.1、`--password "` の連続 4.1 → 12.5 など。4.5 MB 前後の正常な入力（main → PR）: JWT 175 → 177 ms、混在 91 → 91、通常の文章 113 → 113、秘密値が密な入力 393 → 518（1.32 倍）、`key=value` の行 334 → 377（1.13 倍）。すべて 1 秒未満・2.5 倍以内。

**`leak` が 0 にならなかった入力（最小化して 1 件ずつ確認。すべて、引用符が奇数個の入力で、R1 の許容系統と同じ分類）**

引用符を、種類と直前のバックスラッシュの個数（深さ）ごとに数えると、残った入力のすべてで、少なくとも 1 つの種類が奇数個。シェルの意味でも対になっていない引用符のあとの文章で、main は 2 回目の適用で偶然 1 つの引用区画ができて伏せていた。`redactText` の 4 件（合成値、JSON 表記）:
1. `"\\\\\\\" -apiKey Q\\\\\\\", \\\\\\\"eZQ"`（`"` の深さ 3 が 3 個。外側の引用符の閉じの直後の `,` 以降の要素 `\\\"eZQ` が残る。**R2-M1 の仕様の帰結**: 外側の引用符を閉じたあとの要素は、引数ではない）
2. `"password=\"Bearer \"\"token\t\\\" \\\\\\\" dZQ"`（`"` の深さ 0 が 5 個）
3. `"\"Cookie:\"\"'\npassword=\"'\"\n'cZQ"`（R1 の 4 件目と同じ。`'` が 3 個）
4. 引用符の深さが 15・16 に及ぶ 200 文字の入力（`-secret` の値。複数の深さで引用符が奇数個）

ホームパスの 1 件: `bearer n'secret: /Users/\n/eZQ`（main は `/Users/` の名前の後ろのパスの語 `/eZQ` を行の残りと一緒に伏せる。PR はユーザー名 `\n` だけを `<HOME>` にして、パスの続きは残す。ユーザー名ではない）。返却境界の 1 件も、深さ 15・16 の同じ入力（上の 4）。

旧 main 基準の 20 件も同じ系統（値の末尾に対のない引用符が付く形）。PR #60 が「#61 で扱う」とした 9 件そのものは残らない。

**R3-L1 による訂正**（上の分類の記述に不正確なものがあった。R3 で `redactTextPass` により 1 件ずつ測り直した結果は「AO-027 独立レビュー R3」の表に記録する）: 入力 1 は R2-M1 の判定に由来する形（R3 で字句解析に置き換えたので、いまは「区画の閉じ引用符で値が終わる」形）で、main は 1 回目で消す。入力 2 の `"` は深さ 0 が 3 個（5 個は誤り）で、深さ 1 が 1 個・深さ 3 が 1 個、main は 1 回目で消す。入力 4（深さ 15・16 の 200 文字）は、最小化した入力を記録しておらず、R3 の 200 万件では再現しなかった。

### AO-027 独立レビュー R3（PR #63。head `fc73fa6`）

> **注（R5 の裁定）**: この節のコマンドライン引数の値の読みに関する実装（`--key=value` のシェルの語化・曖昧時の統合・行末の打ち切り・開始位置の拡張）は、収束しなかったため撤去し、AO-029（#64）へ切り出した。この節の記録は経緯として残す。現在の実装と、CLI の入力の扱いは「AO-027 独立レビュー R5」を参照。

親の指摘は No-Go（HIGH 4 / MEDIUM 3 / LOW 1）。方針は「R2-M1 の偶奇・直後の文字の推測をやめ、行ごとに左から 1 回走査する引用区画の字句解析 1 つで、値がどの区画の中から始まるかを決める」。

| 指摘 | 内容（すべて匿名の合成値） | 親の裁定・対応 | 検証 |
|---|---|---|---|
| R3-H1 (HIGH) | `cmd --quote '"' --password abc", CANARY" --quote '"'`（`";` の形も）で `CANARY` が残る。別の引数の `'"'` が R2-M1 の「同じ行の引用符の個数の偶奇」を狂わせた | **採用・修正（字句解析）**。`quoteEnclosures`: 行の先頭で状態を空にし、区画の外で開く引用符を開き、同じ種類・閉じの条件（`run ≥ r` かつ `(run − r) % (2r + 2) = 0`）の最初の引用符を閉じとする。区画の中の別の種類の引用符は数えない。各位置を囲む閉じ引用符の位置を前計算（`Int32Array`）。値の語が区画の中から始まるときは、その閉じ引用符で終える（直後が何であっても）。区画の外からは、シェルの語として読む（連結）。R2-M1 の判定（偶奇・直後の文字・外側の開きの有無）は全廃 | 4 形（`--key value`・`key=value`・スキーム・`";`）を単体・返却境界に固定。変異（打ち切りを外す）: 単体 10 / 返却境界 1 |
| R3-H2 (HIGH) | 引用区画の直後の `:` を、キーとして読めない名前（`password!`・`password foo`・`p a s s w o r d`・`secret#`）や伏せ済みの `[REDACTED]` でもキーと値の区切りとみなし、連結した `"two CANARY"` が残る | **採用・修正**。コロン規則の判定を、キー走査（`scanKeyValueRanges`）が引用付きのキーとして読む文法と同じ関数（`isScannerKeyContent`: 先頭が英字・`_`、続きが英数字・`_`・`.`・`-`、バックスラッシュ 1 個を先頭に許す + `isSensitiveTextKey`）に統一。`[REDACTED]` は区切りの根拠にしない（`Bearer "password": "x y"` の固定点は `Bearer [REDACTED] "[REDACTED]"`。1 回目は `Bearer "[REDACTED]": "[REDACTED]"`） | 6 名 × (キー・スキーム) = 12 入力を、単体（1 回目の `redactTextPass` を含む）と返却境界に固定。変異（緩い判定 `isSensitiveTextKey`）: 単体 8 / 返却境界 1、（常に区切り）: 単体 14 / 返却境界 1 |
| R3-H3 (HIGH・性能) | `'password="' + '\\'.repeat(65516) + 'x":"abc"'` が 2.26 s。`segmentContent` の正規表現がバックスラッシュ列で 2 乗 | **採用・修正**。正規表現をやめ、両端から線形に走査 | 65,534 B で 4 ms（返却境界 2 ms。main 3 ms）。変異（`/\\+$/` の置換）: 性能テスト 2 |
| R3-H4 (HIGH・性能) | `'pwd=""'.repeat(10922)` が 2 乗。再利用した読みの「区画の先頭より後の最初の区画」を、先頭から線形に探していた | **採用・修正**。区画は昇順なので二分探索（`spanLowerBound`） | 65,532 B で 16 ms（返却境界 11 ms。main 33 ms）、131,064 B で 20 ms（18 ms。main 46 ms）。変異（線形探索）: 性能テスト 1 |
| R3-M1 (MEDIUM・誤検出) | `args="--password=abc"` + 改行 + `name="KEEP"` と `{"msg":"x --password=abc" , "user":"KEEP"}` が、後ろの行・キーを失う（R2-M1 の判定が、直後の空白で連結とみなした） | **採用・修正（H1 の字句解析で解消）**。区画の中から始まる値は、直後が空白でも閉じ引用符で終わる | 2 入力の次の行・兄弟のキーが残る（単体・返却境界）。ファザーの `overRedact` に空白つきの形を追加 |
| R3-M2 (MEDIUM) | `"run\\u0020--password CANARY"`（`\\u0009`・`\\u000a`・`\\u000d`）と `run.--password=abc,"one CANARY"` が残る。空白形（`--key value`）と `=` 形で、コマンドライン引数の開始位置の判定が別だった | **採用・修正**。開始の判定を 1 つ（`CLI_FLAG_HEAD` の先読みと `isCliFlagName`）にし、JSON エスケープ空白の集合をキー走査の `matchEscapedSpace`（`\n` `\r` `\t` `\u0020` `\u0009` `\u000a` `\u000d`）に揃えた。AO-004 §4.7 の「コマンドライン引数」の行と矛盾しない | 6 入力（`\u0020`・`\u0009`・`\u000a`・`\u000D`・`=` 形・`.` の直後）を単体・返却境界に固定。変異（空白形から外す）: 単体 1 / 返却境界 1 / 性能 1、（`=` 形から外す）: 単体 1 / 返却境界 1 |
| R3-M3 (MEDIUM・ファザー) | `overRedact` の目印が入力の中で一意でなく、別の部品の目印と取り違える。外側の引用符の直後の空白・改行後の引用文字列・異種の引用符（`'"'`）の形を生成していない | **採用・修正**。目印を位置ごとに一意（`KEEP` + 位置の添字）にし、3 形を部品として生成 | 生成した形を含む 200 万件・60 万件で `overRedact` は 0 件（下の表） |
| R3-L1 (LOW・記録) | dispatch.md の「既知の限界」の分類が不正確（上の R2 の訂正のとおり） | **採用**。字句解析の導入後に残るものを `redactTextPass` で 1 件ずつ測り直す（下の表）。許容系統でないものは修正対象 | 下の表 |

#### R3-L1: 残る `leak` の再検証（1 件ずつ `redactTextPass` で測定）

200 万件の `redactText` で残る `leak` は 3 件（下の 1〜3。合成値、JSON 表記）。R1・R2 の記録にあった入力（4〜9）も同じ方法で測り直した。引用符の個数は「種類 `@` 直前のバックスラッシュの個数」で数える（`"@0` は素の二重引用符）。「main が消す回」は、main（`0478823`）に 1 回ずつ `redactTextPass` を適用して、目印の語が消える回。PR は固定点まで繰り返しても目印が残る。

| # | 入力 | 引用符 | main が消す回 | 残るもの・理由 |
|---|---|---|---|---|
| 1 | `"x -client-secret \"token\"=CANARYaZQ` + `Token　\\\"a\\\"` の反復（554 文字）+ ` --password abc\"one CANARYbZQ\",  --Password DEMO\r\n\tCANARYcZQ'--apiKey\t\"CANARYeZQ"` | `"@0` 5・`"@1` 80・`'@0` 1 | **2 回目**（1 回目の出力には `CANARYcZQ'` が残る。R4-L1 で訂正） | `CANARYcZQ'`（`--Password DEMO` の次の行の語）。2 行目は引用符が閉じない（行末で区画が開いたまま）。**main も、引用符を揃えた入力（同じ継続行 `\r\n\tCANARYcZQ'--apiKey\t"CANARYeZQ"`）では残す**（行頭が空白で 4 文字以上の語だけの行でないため継続行でない）。main は 1 回目の出力に偶然 1 つの引用区画ができ、2 回目で入力の終わりまで伏せる（最終の出力は `x -client-secret [REDACTED]`） |
| 2 | `"-password \"\"\\\"\\\"token\\\":\\\" \\\"\"\"}\" cZQ\\-token=,\""` | `"@0` 6・`"@1` 5 | 2 回目 | `cZQ\`。1 行で、行末で区画が開いたまま。シェルの意味でも `\"""}"` のあとの `"` が閉じない文字列を開き、そのあとの語が値かどうかを決められない。main は 1 回目の出力に偶然 1 つの引用区画ができ、2 回目で消す |
| 3 | `"\" -password\tc\"\ncZQ\""` | `"@0` 3 | 1 回目 | `cZQ"`（次の行の行頭）。1 行目で `" -password\tc"` が閉じた区画で、`c` が値。2 行目の `"` が閉じない。次の行は値ではない（継続行は、行頭が空白の折り返し行だけ）。main は 1 回目で次の行まで伏せる（`c"` を連結として読む） |
| 4 | `"token\\n:\\n'Authorization:\"\"\"'\"\ntoken\\n:\\n\"' \"\ndZQ"`（R1 の 1） | `'@0` 3・`"@0` 6 | 1 回目 | `dZQ`。1 行目の末尾の `"` が閉じない（`'Authorization:"""'` は閉じ、そのあとの `"` が開いたまま。R4-L1 で訂正: 「`'` が閉じない」は誤り） |
| 5 | `"-Password \\\"password:\"\\ \"\"\"\"\"}\"\ncZQ\""`（R1 の 2） | `"@1` 1・`"@0` 8 | 2 回目 | `cZQ"`。両方の行で区画が開いたまま |
| 6 | `"COOKIE:'Bearer\t\"'Authorization:\"\"''\n\"\ndZQ"`（R1 の 3） | `'@0` 4・`"@0` 4（個数はどちらも偶数） | 1 回目 | `dZQ`。1 行目は `'Bearer\t"'` と空の引用符で閉じる。2 行目の `"` だけが閉じない（**種類ごとの個数が偶数でも、行ごとに読むと閉じない行がある**。R1 の記録の「単一・二重の引用符が混在して奇数個」は不正確） |
| 7 | `"\"Cookie:\"\"'\npassword=\"'\"\n'cZQ"`（R1 の 4） | `"@0` 5・`'@0` 3 | 2 回目 | `'cZQ`。1 行目と 3 行目で区画が開いたまま |
| 8 | `"\\\\\\\" -apiKey Q\\\\\\\", \\\\\\\"eZQ"`（R2 の 1） | `"@3` 3 | 1 回目 | `\\\"eZQ`。フラグは `\\\" … \\\"` の区画の中。値は閉じ引用符（`Q\\\"`）で終わる（R3 の方針。次の `, \\\"eZQ` は別の要素）。main は連結として読む |
| 9 | `"password=\"Bearer \"\"token\t\\\" \\\\\\\" dZQ"`（R2 の 2） | `"@0` 3・`"@1` 1・`"@3` 1 | 1 回目 | `dZQ`。区画が開いたまま |

結論: 9 件すべてで、**行ごとに読んだときに、行末で区画が開いたままの行がある**（シェル・JSON の意味でも対になっていない引用符）。旧 main 基準の 200 万件の `leak` 18 件も、すべて同じ（18 件とも行末で開いたままの行がある）。R1 の裁定（許容。奇数個の引用符を含む文書すべてを伏せると `don't` を含む文章を壊す）の範囲に収まる。**R2-M1 の判定に由来していた入力（上の 8 の旧説明）は、字句解析の仕様の帰結（区画の閉じ引用符で値が終わる）として明記**した。許容系統でない `leak` は 0 件。

ファザーの「区画の中・閉じ引用符より後ろ」の判定（`leakEnclosed`）は、閉じ引用符の位置を字句解析と同じ規則で求める（秘密鍵のブロックは範囲を集める前に置換されるので、本体の引用符を数えない。区画の外では、語の文字の直後・`:` の直前の引用符を開きに数えない）ように合わせた。この判定により、`leak` から `leakEnclosed` へ移るのは、フラグが閉じた区画の中にある入力だけ（`" -password c"fZQ`・`\"-password c\" dZQ'` 等）。

#### 敵対的な入力の試行（新しい規則を悪用して、値の後半を区画・キーの外に出す形）

新しい規則ごとに、後半を区画の外・キーの外に出す入力を作って試した（合成値。`C` は目印の語）。PR が残すのは、main も残す入力だけ（9 件）で、main が伏せて PR が残す入力は 0 件。

| 規則 | 試した入力 | 結果 |
|---|---|---|
| 字句解析（区画の閉じで終える） | L1 `"x" --password abc" C`（引用の外に閉じない引用符）、L2 `"--password abc"C"`、L3 `'--password abc'"C"`、L4 JSON エスケープの中の区画、L5 `--password "a" "b C"`、L7 `"cmd --password abc" C` | 残る（main も残る）。区画の閉じのあとは、引数ではない |
| 字句解析 | L6 `echo '"' && cmd --password abc" C"`、L8 エスケープした引用符は区画を閉じない、L9 値の引用符の中に閉じ引用符に見える文字 | 伏せる（main も伏せる） |
| コロン規則（キー走査と同じ文法） | K1 `Bearer "pass-word":"two C"`、K2 キーと `:` の間の空白、K3 `:` の直後が英字、K4 大文字のキー名、K5 `:` のあとの改行、K6 `password="token":"C"`、K7 二重のキー名 | すべて伏せる |
| コマンドライン引数の開始 | C1 `\\u0020`（二重エスケープ）、C2 NBSP の直後、C3 `foo--password C`（語の途中）、C4 `-x--password=abc,"one C"`、C5 `run.--password=abc,\"one C\"` | C3 だけ残る（main も残る。語の途中の `--`）。ほかは伏せる |
| 区画の外の兄弟 | E1 `{"msg":"x --password=abc","y":"C"}`、E2 `["--password", "C"]`、E3 `["--password=C", "x"]` | E1・E2 は残る（main も残る。別の要素・別のキー）、E3 は伏せる |

#### 体系的な対策（親の依頼）

1. **性能スイープの拡張**（`tests/unit/redaction-perf-sweep-units.ts`、`scripts/perf-sweep-redaction.ts`、`tests/unit/redaction-perf-sweep.test.ts`）: 従来の 2,016 単位（16 / 32 / 64 KiB）に加えて、「長い単一の区画 × 前 12 種（`password="` 等）× 本体 8 種（バックスラッシュ列・文字・空白・タブ・全角空白・ゼロ幅・引用符）× 終端 10 種（`x":"abc"`・`"`・`",x`・`"` + LF・`}` + LF・継続行・` --password a`・`":"b"`・`\` 等）= 960 形」と「空の区画の反復（`pwd=""`・`password=""`・`password=\"\"`・`--password ""`・`Bearer ""` 等 12 種 × 区切り 4 種 = 48 形）」を **32 → 64 → 128 KiB** で測り、64 KiB で 1000 ms 以上、または 64 → 128 KiB と 32 → 64 KiB の両方で 3 倍超の伸びを数える。CI には代表 288 形（前 6 × 本体 4 × 終端 10 + 空の区画 48）を入れた。
   - 結果（スクリプト。実行 88 秒）: 2,016 単位は `redactText` 最大 28 ms、返却境界 最大 23 ms。**長い区画 + 空の区画の 1,008 形は、128 KiB で `redactText` 最大 71 ms（`pwd=""` + LF の反復）、返却境界 最大 56 ms。1000 ms 以上 0 件・2 乗傾向 0 件**。
2. **差分ファジングの拡張**（`scripts/fuzz-redaction-vs-main.ts`）: `overRedact` の目印の一意化、外側の引用符の直後の空白・改行後の引用文字列・異種の引用符（`'"'`）の生成（R3-M3）、`--kind`（種類ごとの再実行）、長い入力（600 文字超）の文字ごとの縮小の打ち切り。

### R3 後の検証

- `npm test` 全件 PASS（単体 2200 / 統合 597 / PoC ゲート 55）。`git diff --check origin/main` も通る。
- 差分ファジング（比較先 `0478823`）:

| 計測 | 件数 | leak | leakEnclosed | idem / idemSub | marker | absLeak | overRedact（伏せすぎ） | improved |
|---|---|---|---|---|---|---|---|---|
| `redactText`（20 シード × 10 万件） | 200 万 | **3（上の 1〜3。すべて許容系統）** | 1,695（区画の閉じより後ろ。仕様） | 0 / 0 | 0 | **0**（対象 685,033） | **0** | 1,082,640 |
| `--boundary`（12 シード × 5 万件） | 60 万 | **0** | 262 | 0 / 0 | 0 | **0**（対象 205,649） | **0** | 274,932 |
| 参考: 旧 main（`0478823^1`）基準の `redactText` | 200 万 | 18（+ ホームパス 1） | 0 | 0 / 0 | 0 | 0 | 0 | 1,345,929 |

- 改善件数（#61 に記録された入力 176 件。main が値を残す件数 / この PR で残る件数）: 150 / **0**（R3 の入力 22 件のうち 18 件を main が残す）。
- 誤検出（追跡ファイル 200 本・90,858 行を main と PR に通した出力の差）: 375 行。自己参照（今回追加・更新した入力・仕様・記録・コメント）以外の既存のコード・テストは R0〜R2 と同じ 14 行で、増えていない。
- 性能（5 回の中央値。64 KiB の敵対的入力の上限 1000 ms）: 既存の形・新しい形はすべて 26 ms 以下（main → PR。`Cookie:"Authorization:"` + LF の連続 14.9 → 25.6、`password="token \""` + LF 12.0 → 23.7、`token=\\"` の連続 23.6 → 15.8、`Bearer a` の連続 2.8 → 10.9 等）。4.5 MB 前後の正常な入力（main → PR。ms）: JWT 170 → 175（1.03 倍）、混在 91 → 91、通常の文章 112 → 114、秘密値が密な入力 390 → 543（1.39 倍）、`key=value` の行 339 → 423（1.24 倍）。すべて 1 秒未満・2.5 倍以内。
- CI（macOS の `full_os_matrix` 実行）で、性能スイープの代表 96 単位のうち 1 単位が、32 → 64 KiB で 18 → 113 ms と 1 回だけ遅く計測されて失敗した（Linux・Windows と、同じ head の PR の CI は成功。再現しない揺れ）。**テストの判定を、基準を超えたら 3 回の最小で測り直す形にした**（実装の変更なし。2 乗傾向の変異は引き続き検出される）。
- 変異: 上の表のとおり、R3 の各規則（打ち切り・コロン規則の 2 通り・コマンドライン引数の開始 2 通り・二分探索・線形の `segmentContent`）を外す変異は、すべて単体・返却境界・性能のいずれかで検出される。

### AO-027 独立レビュー R4（PR #63。head `55bdd67`）

> **注（R5 の裁定）**: この節のコマンドライン引数の値の読みに関する実装（`--key=value` のシェルの語化・曖昧時の統合・行末の打ち切り・開始位置の拡張）は、収束しなかったため撤去し、AO-029（#64）へ切り出した。この節の記録は経緯として残す。現在の実装と、CLI の入力の扱いは「AO-027 独立レビュー R5」を参照。

親（独立レビュー R4: codex gpt-6.3-astra high）の指摘は No-Go（HIGH 5 / MEDIUM 3 / LOW 1）。R3 の再現入力はすべて解消していたが、行ごとの字句解析が「外側の区画の閉じ」と「シェルの引用の開き」を取り違える新しい漏れを生んでいた。R2〜R4 の CLI 関連の指摘は、**同じ引用符が「外側の区画の閉じ」とも「シェルの引用の開き」とも読める曖昧さ**が根。字句解析を精緻にし続けるのをやめ、曖昧なときの規則を親が決めた。

#### 親の裁定: 曖昧時の規則（AO-004 §4.7 に明記）

コマンドライン引数の語（`--key value` / `--key=value`）が、同じ行で閉じる引用区画の中から始まるときは、次の 3 つの読みの範囲を**統合**する。
- (a) 区画の閉じ引用符で打ち切る読み（従来の R3）。
- (b) 区画がないものとして、シェルの語として読む読み（閉じ引用符を引用の開きとして読む）。
- (c) 閉じ引用符を区画の閉じとして読み飛ばし、その後ろをシェルの語として読み続ける読み（実装の都合で追加。`"--password=abc""x y CANARY"` のように、閉じの直後に別の区画が続く形は、(b) では閉じが開きと対になって語が切れる）。

(b)・(c) が (a) より長いときは、**フラグのある行の行末（LF・CR の手前）で打ち切って**採る。行をまたいで延ばさない。区画の外から始まる（曖昧でない）ときは (b) だけ（引用内改行・行継続を含む値は行をまたいでよい）。この結果、同じ行のフラグより後ろ（`{"msg":"x --password=abc" , "user":"KEEP"}` の `user`）が main より多く伏せられることがあるが、**漏れより伏せすぎを選ぶ親の裁定として許容**。行をまたぐ伏せすぎ（次の行が消える）は許容しない。キー・スキームの値には統合を適用しない（`password=abc", CANARY"` は、区画の閉じで値を終え、兄弟のキーを保つ。同じ行の区画の外のカナリアは、区画の中で閉じる読みを採る。これは main と同じ）。

#### 指摘と対応

| 指摘 | 内容（すべて匿名の合成値） | 対応 | 検証 |
|---|---|---|---|
| R4-H1 (HIGH・新規・漏れ) | `cmd a":b" --password abc"one CANARY" --foo d":d"` で `"one CANARY"` が残る（main は伏せる）。語の直後・`:` の直前の引用符を、常にキーの閉じとして無視し、`a":b"` の対を取り違えた | **統合（上）** + 字句解析の「無視する引用符」を、直前の識別子が**秘密キーの名前**のときに絞った（`closesSensitiveKey`。実際のキー候補と照合） | 単体・返却境界。変異（照合を外す）: 単体 1 / 返却境界 1 / 性能 1、（統合を外す）: 単体 4 / 返却境界 1 |
| R4-H2 (HIGH・新規・漏れ) | `cmd --arg "a\` + LF + `b" --password abc"one CANARY"`（CRLF、バックスラッシュなしの引用内改行も）が残る | 統合で解消。さらに、**区画の中の行継続（行末の奇数個のバックスラッシュ + LF / CRLF）は区画を次の行へ引き継ぐ**（字句解析。キー・スキームにも効く: `cmd --arg "a\` + LF + `b" Bearer abc",CANARY"`）。バックスラッシュなしの引用内改行は、シェルでは引用が続くが JSON では閉じない曖昧な形なので、コマンドライン引数だけ統合で扱う | 単体・返却境界（3 形 + キー・スキーム 2 形）。変異（引き継ぎを外す）: 単体 2 / 返却境界 1 |
| R4-H3 (HIGH・新規・性能) | `('Cookie:"pwd="\n'.repeat(floor(s/28)) + '"' + '\\\n '.repeat(s)).slice(0, s)` が 64 KiB で 1.6 s、128 KiB で 6.3 s。`settleRanges` の対のない引用符の後ろの読み（`readHeaderValueEnd(lastQuote + 1)`）を、範囲ごとに同じ位置から繰り返していた | **採用・修正**。種類ごとに最後の引用符の位置は決まっているので、種類（とヘッダー値か否か）ごとに 1 回だけ読む。ヘッダー値の読みの走査量を予算（入力長の 4 倍）に数える | 128 KiB で 52 ms（修正前 6,235 ms。main 73 ms）。変異（毎回読む）: 性能テスト 1 |
| R4-H4 (HIGH・新規・性能) | `'pwd=""'.repeat(floor(s/12)) + 'a' + '\v'.repeat(s/2 - 1)` が 128 KiB で 460〜490 ms、2 乗の伸び。同じ末尾を持つ多数の範囲が、`pushRange` で `value.trim()` を繰り返していた | **採用・修正**。完全な伏せ字の判定（`isFullyRedactedRange`）を、値の切り出し・`trim` なしに、先頭から伏せ字の語を確かめ、一致したときだけ残りが空白かを見る形にした。**最初に入れた修正（直前の空白の区間を覚える）は、性能スイープで 2 乗の退行を見つけて取り消した**（同じ長さの別の文字列との `===` が、前半が同じ入力で全文を比較していた。モジュールの状態に頼らない形にした） | 128 KiB で 11 ms（修正前 465 ms。main 32 ms）。変異（切り出し + `trim` に戻す）: 性能テスト 1 |
| R4-H5 (HIGH・既存) | `cmd "--password=abc"'one CANARY'`（Bash では 1 引数）と `cmd --password abc\"def"one CANARY"`（`\"` はリテラル）で後半が残る | 前者は統合（(b)・(c)）で、後者は**コマンドライン引数の語では、奇数個のバックスラッシュのあとの引用符をリテラルとして読む**（エスケープした引用として閉じるときを除く）ことで解消 | 単体・返却境界。変異（リテラル扱いをやめる）: 単体 2 / 返却境界 1 |
| R4-M1 (MEDIUM・R3-M2 の漏れ) | `run.-password=abc,"one CANARY"` が残る（空白形は OK）。`identEmbedsFlag` が `--` だけを見ていた。`\U0020--password CANARY` も、`isCliFlagName` は大文字 `U` を受けるのに、空白形の正規表現は受けなかった | **開始の判定を本当に 1 つの関数（`isCliFlagName`）にした**。空白形は正規表現の後読みをやめ、`-` を探して同じ関数で判定する手書きの走査（線形）。`=` 形の識別子の途中も同じ関数 | 単体・返却境界。変異（単一の `-` を外す）: 単体 1 / 返却境界 1、（`\U` を外す）: 単体 2 / 返却境界 1 |
| R4-M2 (MEDIUM・新規・伏せすぎ) | `args="--password=don't"` + LF + `name='KEEP'` で次の行が消える。内側の `matchQuotedAt` が、確定した外側の閉じを越えて、次の行の `'` と対にしていた | **採用・修正**。コマンドライン引数では、外側の閉じを越えて閉じる引用符（先頭の区画を除く）は区画の中の引用として読まない。統合の行末打ち切りとあわせて、次の行を残す | 単体・返却境界（keep 3 形）。変異（越えるのを許す）: 単体 1 / 返却境界 1 |
| R4-M3 (MEDIUM・検証) | ファザーの `leakEnclosed` が、main が消して PR が残した断片を、断片との対応を見ずに成功扱い（終了コードに反映されない） | **採用・修正**。`leakEnclosed` を廃止し、**すべて `leak` として数える**。許容系統は、**どれかの行の末尾で引用区画が開いたまま**の入力（`leakUnbalanced`。実装とは独立に書いた字句解析で、入力そのものから判定）と、曖昧な読みを行末で打ち切った結果の断片（`leakClipped`。引数の行の次の行以降で、シェルの引用が行をまたぐ入力）だけ。どちらも件数を出力する。終了コードは、どちらでもない `leak` で失敗。さらに、絶対判定（`absLeak`。生成器が値と確定した断片）は、この分類に依存しない | `leakUnbalanced` 382・`leakClipped` 0 と、それ以外の `leak` 0（下の表） |
| R4-L1 (LOW・記録) | dispatch.md の既知の限界の記録の誤り | **採用**。R3 の表の入力 1（`Token　\"a\"` を 40 回反復）は、main が 1 回目に残し **2 回目に消す**（1 回目の出力に `CANARYcZQ'` が残る。測るときの目印の語を取り違えていた）。入力 4 の 1 行目の閉じない引用符は、**二重引用符**（`'Authorization:"""'` は閉じ、そのあとの `"` が開いたまま）。両方を表で訂正し、下で測り直した | 下の表 |
| E2（裁定: 範囲外） | `["--password", "C"]`（argv の配列の別要素に値）は #61 の範囲外。マージ後に親が別 Issue にする | dispatch.md には「範囲外・別 Issue」とだけ記録（修正しない。main も残す） | — |

#### R4-L1: 残る `leak` の再検証（現在の実装で、1 件ずつ `redactTextPass` で測定）

R3 の表の 9 件を、統合の導入後に測り直した（PR の出力に残る目印の語を使い、main が何回目で消すかを数える。引用符は「種類 `@` 直前のバックスラッシュの個数」）。**9 件のうち 2 件（R1 の 2、R2 の 1）は解消した**。残る 7 件は、すべて行末で区画が開いたままの行がある（旧 main 基準の残りも同じ）。

| # | 出どころ | 引用符 | main が消す回 | PR に残る | 開いたままの行 |
|---|---|---|---|---|---|
| 1 | R1 の 1 | `'@0` 3・`"@0` 6 | 1 回目 | `dZQ` | 1 行目（末尾の `"`） |
| 2 | R1 の 2 | `"@1` 1・`"@0` 8 | 1 回目 | なし（解消） | — |
| 3 | R1 の 3 | `'@0` 4・`"@0` 4 | 1 回目 | `dZQ` | 2 行目（`"` のみ） |
| 4 | R1 の 4 | `"@0` 5・`'@0` 3 | **2 回目** | `cZQ` | 1・3 行目 |
| 5 | R2 の 1 | `"@3` 3 | 1 回目 | なし（解消。コマンドライン引数の統合） | — |
| 6 | R2 の 2 | `"@0` 3・`"@1` 1・`"@3` 1 | 1 回目 | `dZQ` | 1 行目 |
| 7 | R3 の 2 | `"@0` 6・`"@1` 5 | **2 回目** | `cZQ` | 1 行目 |
| 8 | R3 の 3 | `"@0` 3 | 1 回目 | `cZQ` | 2 行目（`"` のみ） |
| 9 | R3 の 1 | `"@0` 5・`"@1` 80・`'@0` 1 | **2 回目** | `cZQ` | 2 行目 |

200 万件の `redactText` で残る `leak` は、すべて `leakUnbalanced`（382 件）。許容系統でない `leak` は 0 件（`absLeak` は、この分類に依存せず 0 件。対象 685,886）。

#### 統合規則を逆手に取る入力（R4 で自分で試した。合成値、`C` は目印の語。main との比較つき）

| 狙い | 入力 | 結果 |
|---|---|---|
| 行末打ち切りで値を次行へ出す | U1 `cmd "--password=abc"'one` + LF + `C'`、U2（CRLF）、U3 `cmd "--password=abc""one` + LF + `C"`、U22 `cmd "--password abc"` + LF + `"C" "x"` | **残る**（main も残す）。区画の閉じを越えるシェルの引用が行をまたぐ形は、`don't` の形（M2 の keep）と構造が同じで区別できない。**裁定の帰結として許容**（ファザーでは `leakClipped`） |
| 行継続・引用内改行で値を次行へ | U4 `"cmd --password abc\` + LF + `C"`、U5 `cmd --password abc\` + LF + `C`、U6・U7（区画の外の `--password "abc` + LF + `C"`、`=` 形） | 伏せる（U4・U5 は main が残す） |
| 区画の外と誤認させる | U8 `echo 'it --password abc"one C"`、U9 `echo "a" "b --password abc"one C" tail`、U20 `a":b" --password abc"one C" c":d"`、U21 `mypassword": --token abc"one C"` | 伏せる |
| 区画の閉じの直後に別のフラグ・区画 | U10 `cmd "--token=abc" --password=def"one C"`、U11 `cmd "--token=abc"--password=def,"one C"`、U12 `cmd "--password=abc""x y C"` | 伏せる（U10・U11・U12 は main が残す。U12 は (c) を足した理由） |
| 区画の中の閉じない引用符 | U13 `{"cmd":"--password abc\" C"}`、U14 `cmd --password abc\"def\"one C"`、U15 `abc\\"one C"` | U13・U15 は伏せる、U14 は `C"` が残る（シェルでは `\"` はリテラルで `C` は語の外。main も残す） |
| 識別子・キー候補 | U16 `run.-password C`、U17 `foo-password C`、U19 `x password": "--token=abc" C` | U16・U19 は伏せる。U17 は残る（語の途中の `-`。フラグではない。main も残す） |
| エスケープ空白 | U18 `{"cmd":"run\U0020--password abc\" C\""}` | 伏せる（main は残す） |

#### 体系的な対策（親の依頼）

1. **性能スイープの穴埋め**（`SWEEP_FRONT_TAIL`）: 「反復する前半（ヘッダー・キー・空の区画・スキーム 12 種）+ 長い末尾（バックスラッシュ + 改行・空白・制御文字・引用符なしの長い語など 15 種）」の 180 形を、32 → 64 → 128 KiB で測る（スクリプトの全形は 1,188 形）。R4-H3・H4 の生成式そのものと代表（前半の半分 + 空の区画 48 形 + 長い区画 240 形）を CI の性能テストに入れた。再計測は、閾値を超えたときに 3 回の最小で行い、**比率（2 乗傾向）の判定にも同じ再計測を使う**。比率の判定の下限は 128 KiB で 25 ms（以前は 64 KiB で 100 ms）。**このスイープが、R4-H4 の最初の修正の退行（128 KiB で 365 ms）を見つけた**。
   - 結果（スクリプト。実行 103 秒）: 従来の 2,016 単位は最大 30 ms。**長い区画・空の区画・前半 + 末尾の 1,188 形は、128 KiB で `redactText` 最大 72 ms、返却境界 最大 56 ms。1000 ms 以上 0 件・2 乗傾向 0 件**。
2. **ファザー**（`scripts/fuzz-redaction-vs-main.ts`）: `leakEnclosed` の廃止と `leakUnbalanced` / `leakClipped`（上の R4-M3）。`overRedact` は、フラグより後ろの同一行の目印（その行の前に、その入力の秘密値がある目印）だけを除外し、次の行・前方の目印を判定する（除外条件は「同じ行の前に秘密値がある」だけ）。曖昧な形の生成（`a":b"`・引用内改行・行継続・`"--password=abc"'one C'`・`\"` のリテラル・`run.-password=`・`\U0020`・`"--password=abc""x y C"`・区画の中の閉じない `\"`）と、`args="--password=don't"` + 次の行の目印を追加。

### R4 後の検証

- `npm test` 全件 PASS（単体 2218 / 統合 597 / PoC ゲート 55）。`git diff --check origin/main` も通る。
- 差分ファジング（比較先 `0478823`）:

| 計測 | 件数 | leak（すべて数える） | うち `leakUnbalanced` | `leakClipped` | idem / idemSub | marker | absLeak | overRedact（次行・前方） | improved |
|---|---|---|---|---|---|---|---|---|---|
| `redactText`（20 シード × 10 万件） | 200 万 | 382 | **382（残り 0）** | 0 | 0 / 0 | 0 | **0**（対象 685,886） | **0** | 1,098,708 |
| `--boundary`（12 シード × 5 万件） | 60 万 | 94 | **94（残り 0）** | 0 | 0 / 0 | 0 | **0**（対象 206,412） | **0** | 277,728 |
| 参考: 旧 main（`0478823^1`）基準の `redactText` | 200 万 | 14（+ ホームパス 1） | 13 | 0 | 0 / 0 | 0 | 0 | 0 | 1,346,984 |

旧 main 基準の 14 件のうち、許容系統でない 1 件は `\"Authorization\":"BEARER \""\"\" bZQ`（行ごとに閉じている）。**main（`0478823`）と R3 の head（`55bdd67`）も同じく残す**（旧 main だけが伏せていた形。退行ではない）。

- 改善件数（#61 に記録された入力 191 件。main が値を残す件数 / この PR で残る件数）: 161 / **0**（R4 の入力 15 件のうち 11 件を main が残す）。
- 誤検出（追跡ファイル 200 本・91,229 行を main と PR に通した出力の差）: 399 行。自己参照（今回追加・更新した入力・仕様・記録・コメント）以外の既存のコード・テストは R0〜R3 と同じ 14 行で、増えていない。
- 性能（5 回の中央値。64 KiB の敵対的入力の上限 1000 ms）: 既存の形・新しい形はすべて 29 ms 以下（main → PR。`Cookie:"Authorization:"` + LF の連続 15.2 → 28.1、`password="token \""` + LF 10.5 → 24.0、`--password "` の連続 4.2 → 15.7 等）。4.5 MB 前後の正常な入力（main → PR。ms）: JWT 169 → 174（1.03 倍）、混在 92 → 92、通常の文章 114 → 116、秘密値が密な入力 392 → 548（1.40 倍）、`key=value` の行 347 → 440（1.27 倍）。すべて 1 秒未満・2.5 倍以内。
- 変異: R4 の各規則（統合・行末の打ち切り・`\"` のリテラル扱い・外側の閉じを越えない・キー候補の照合・単一の `-`・`\U`・行継続の引き継ぎ・統合の (b)・(c) の片方・区画の中の閉じない引用符・対のない引用符の後ろの読みの 1 回化・完全な伏せ字の判定）を外す 13 種の変異は、すべて単体・返却境界・性能のいずれかで検出される。

### AO-027 独立レビュー R5（PR #63。head `d49bf2e`）

独立レビュー R5（codex high）も No-Go（HIGH 5 / MEDIUM 2 / LOW 1）。HIGH・MEDIUM のほぼすべてが、コマンドライン引数の値の読み（引用区画の内外・曖昧時の統合・行末の打ち切り）に由来し、R2〜R5 で同じ型の指摘が収束しなかった。**親の裁定（スコープの切り直し）: コマンドライン引数の値の文法を AO-029（Issue #64。設計先行）へ切り出し、この PR では base main（`0478823`）の読みに戻す。** なお、この作業の依頼文には R5 の個別の再現入力（H1〜H3・M1・M2）は含まれていなかった。入力ごとの再検証はしていない（CLI の読み全体を main へ戻し、R1-H4 以降の CLI の入力をすべて「main と同じ出力」に固定したことで、まとめて扱った）。

#### 裁定と実装

| 項目 | 裁定・対応 |
|---|---|
| 1. CLI の値の読みを base main に戻す | **撤去**: `--key=value` のシェルの語化（`cliEq`）・引用区画の字句解析との統合（曖昧時の 3 つの読みの統合・行末の打ち切り）・外側の閉じの判定・CLI 用のバックスラッシュのリテラル読み・`isCliFlagName` / `identEmbedsFlag` による開始判定の拡張・空白形の開始位置の拡張（`_` `.` を含む名前、`-` で始まる値、直前の引用符・JSON エスケープ空白）。**戻した先**: `collectCliFlagRanges` は base main の正規表現（`(?<=^|\s)(--?[A-Za-z][A-Za-z0-9-]*)([ \t]+)(?!-)`）・`readShellWordEnd`（`isSpaceCode` で終わる語。閉じない引用符はただの文字）・値の延長（base main の `createValueExtender`。`attachedRunEnd`）。**引用区画の読みも base main の `matchQuotedAt` / `QuoteFacts`（`legacyMatchQuotedAt` / `legacyQuoteFactsOf`）を、コマンドライン引数の読み専用に残した**（AO-027 で改良した閉じ引用符の探し方〔`lastQuoteByRun`・`QuoteTier`〕を使うと、エスケープ引用の入力で範囲が main と変わるため）。`--key=value` は、コマンドライン引数ではなく秘密キー `key` の `=` 代入として、キーの値の読み（AO-027 の値の文法）で読む |
| 共有コードの切り分け（どちらに倒したか） | **CLI の呼び出し側だけを base の読みに戻した**。読み手（`createWordReader`）の `word` モード（旧 `cli`）は、**コマンドライン引数ではなく、引用値の閉じ引用符の後ろの語（`settleRanges` の延長）の読み**で、キー・スキーム・ヘッダー・Cookie の規則が使うため残した。その読みには、区画の閉じと引用の開きの曖昧さの統合（`free` / `through` の読みのうち最長）と、区画の中の閉じない引用符は区画の終わりまでを値とする規則を残した（外すと、ファジングで見つかった 3 入力 `ApiKey:"Bearer ""` + 改行 + `Cookie:"Q"` + 改行 + `dZQ` 等が漏れた。回帰テストに入れた）。R4 で入れた行末の打ち切りと、`\"` のリテラル読みは、この読みで効果がなく（外しても全テスト・200 万件のファジングで差が出ない）、テストで固定できないため撤去した。引用区画の字句解析（R3）・秘密キーの名前の直後の `":` だけを無視する規則（R4-H1）・区画の中の行継続の引き継ぎ（R4-H2）は、キー・スキームの区画の判定なので残した |
| `=` 形の外側の閉じを越える区画（R4-M2） | キーの値（`key` モード）にも、「値が引用区画の中から始まるとき、確定した閉じ引用符を越えて、次の行の引用符と対になる区画（先頭を除く）は読まない」を足した（`args="--password=don't"` + 改行 + `name='KEEP'` が、`=` 形をキーとして読む結果、次の行を伏せるため） |
| R1-H1（走査予算の消費で後続の値が短く切れる） | 予算超過時に値を短く切らない修正は、CLI 以外にも効くので残した |
| R4-H3 / H4（性能）、R4-H1・H2 のキー・スキームへの効果 | CLI 以外の修正として残した |
| 2. CLI 関連のテスト | **削除せず、「#64 で扱う既知の取りこぼし」として、base main と同じ出力に固定した**。R1-H4・R2-M1・R3・R4 の CLI の入力と、AO-027 の初期の CLI の入力（`_` を含む名前・`-` で始まる値・エスケープ空白・行継続・U+3000 等）の **45 入力**を、`redactText` と返却境界の両方で、base main の出力（`redaction-cli-deferred-fixtures.ts`。一度だけ生成して貼り付け）と一致することを確かめる。**漏れを正しいとするものではない**（ファイルの冒頭・テスト名に #64 を明記）。**例外が 1 件**: `cmd --password=abc\"def"one CANARYZQ"` は、`=` 形をキーの値の文法で読むので main と出力が異なり（`[REDACTED] CANARYZQ"`。main は `…"def"one CANARYZQ"`）、この PR の出力を固定している |
| 3. 仕様 | AO-004 §4.7 の「コマンドライン引数」の行を base の記述に戻し、「シェル文法は #64（AO-029）」と注記。連結の行から R4 の統合・行末打ち切りの記述を削除。`ISSUE_BACKLOG.md` に AO-029（#64）を追加 |
| 4. ファザーの許容（R5-H5） | `leakEnclosed`・`leakUnbalanced`・`leakClipped` による一括の許容を**すべて廃止**。唯一の例外は、機械的に判定できる**比較元の偶発 `leakMainLaterPass`**（比較元の 1 回分の適用〔`0478823` の `redactTextPass`〕ではその断片が残り、2 回目以降の反復で初めて消える入力）。件数を報告し、終了コードには数えない。CLI を含む入力の差の件数（`cliDiff`〔空白形〕・`cliEqDiff`〔`=` 形〕。部品を 1 つだけ置いた入力）も報告する。絶対判定（`absLeak`）は、`-` / `--` に続く秘密キーの名前の語を含む部品の値を対象から外した（#64 まで、読みは比較元と同じなので） |
| 5. 性能 | R5-H4（`'"--pwd=x"\n'` の反復 64 KiB で 2.2 s）は、CLI の撤去で消えた（64 KiB で 15 ms、128 KiB で 42 ms。main 18 / 29 ms）。性能スイープの前半に `"--pwd=x"` + LF と `'--password abc'` + LF を追加し、CI の代表に R5-H4 の生成式を加えた |

#### R5 後の検証

- `npm test` 全件 PASS（単体 2221 / 統合 597 / PoC ゲート 55）。`git diff --check origin/main` も通る。
- 差分ファジング（比較先 `0478823`）:

| 計測 | 件数 | leak（`leakMainLaterPass` を除く） | `leakMainLaterPass` | cliDiff（空白形）/ cliEqDiff（`=` 形） | idem / idemSub | marker | absLeak | overRedact（次行・前方） | improved |
|---|---|---|---|---|---|---|---|---|---|
| `redactText`（20 シード × 10 万件） | 200 万 | **9** | 10 | **1** / 14,767 | 0 / 0 | 0 | **0**（対象 489,878） | **0** | 739,928 |
| `--boundary`（12 シード × 5 万件） | 60 万 | **4** | 0 | **1** / 3,419 | 0 / 0 | 0 | **0**（対象 147,295） | **0** | 178,484 |
| 参考: 旧 main（`0478823^1`）基準の `redactText` | 200 万 | 124 | 0 | 1,063 / 16,067 | 0 / 0 | 0 | 0 | 0 | 1,054,647 |

- **コマンドライン引数の空白形の差は 1 件**（部品 1 つの入力）: `--x-api-key = \"CANARYaZQ`（空白 + `=` + 空白の形）。この実装が `[REDACTED] [REDACTED]` まで伏せ、main は `\"CANARYaZQ` の `"CANARYaZQ` を残す（`=` を秘密キーの代入として読む結果の改善。退行ではない）。`=` 形の差（14,767 / 3,419）は、`--key=value` を秘密キーの値の文法で読む結果で、すべて値が多く伏せられる側（例: `cmd --password="a b"CANARYaZQ` → main は `"CANARYaZQ` を残し、この実装は `[REDACTED]`。`--password=one"two"CANARYaZQ` → main は `"two"CANARYaZQ` を残す）。
- **許容系統でない `leak` が残った（9 件 + 返却境界 4 件。重複を除くと 11 入力）。解消できていない。親の裁定が必要**。いずれもコマンドライン引数を含まない、**ヘッダー・Cookie・スキーム・キーの引用値に、行をまたぐ引用符が混じる入力**で、base main は 1 回目の適用で消し、この実装は残す。R4 の head（`d49bf2e`）も同じく残す（R5 の変更による退行ではなく、R1〜R4 では `leakUnbalanced` の一括の許容に数えていた入力。一括の許容の廃止で表に出た。R1 で親が許容と裁定した「main が偶然伏せていた形」とは違い、main は 1 回目で消す）。入力の例（合成値、JSON 表記）:
  1. `"ApiKey:\"Bearer \"\"Cookie:\"\"\n'\ndZQ"`（`dZQ` が残る。引用符 `"` 5・`'` 1。1・2 行目で区画が開いたまま。main の出力 `ApiKey:[REDACTED]`）
  2. `"COOKIE:\\\"Bearer \"\\\"\\\"\\\"\n\"\"\" \"\n\"dZQ\""`（`dZQ"` が残る。`"@1` 4・`"@0` 7。各行の引用符は閉じている）
  3. `"token \\\"\\\"<dZQ"`（`dZQ` が残る。`"@1` 2。1 行。スキーム `token` の値 `\"\"` の直後の `<`。main は `<dZQ` まで伏せる。AO-004 §4.7 のスキームの終端に `<` を含めたことによる差）
  いずれも、ヘッダー値・引用値の延長（`settleRanges`）が、引用符の対応づけの違い（AO-027 の値の文法が値を長く読む結果、2 回目に引用の文脈が残らない）で、行をまたぐ引用符を含む範囲を main と違う範囲にする。対応は、(a) 親が許容として裁定する、(b) 別 Issue にする、(c) この PR で `settleRanges` の延長を見直す（範囲が大きく、新しい指摘を生むおそれがある）のいずれか。
- 改善件数（#61 に記録された入力 154 件。main が値を残す件数 / この PR で残る件数）: 121 / **0**（CLI の入力は #64 へ切り出したので、CLI の行は 1 / 0）。
- 誤検出（追跡ファイル 200 本・91,353 行を main と PR に通した出力の差）: 323 行。自己参照以外の既存のコード・テストは **11 行**（R0〜R4 の 14 行から、CLI の改善〔`redaction.test.ts` の `--password cliPW123 --verbose` 等 3 行〕が main と同じになったため減った）。
- 性能（5 回の中央値。64 KiB の敵対的入力の上限 1000 ms）: すべて 28 ms 以下（main → PR。`Cookie:"Authorization:"` + LF の連続 14.9 → 27.9 等）。4.5 MB 前後の正常な入力（main → PR。ms）: JWT 210 → 178、混在 112 → 92、通常の文章 141 → 114、秘密値が密な入力 447 → 533（1.19 倍）、`key=value` の行 389 → 408（1.05 倍）。性能スイープ（スクリプト。実行 105 秒）: 従来の 2,016 単位は最大 30 ms、長い区画・空の区画・前半 + 末尾の 1,218 形は、128 KiB で最大 68 ms（返却境界 59 ms）。1000 ms 以上 0 件・2 乗傾向 0 件。
- 変異（R5 で残した規則）: 統合を外す（単体 3 / 返却境界 2）、外側の閉じを越える区画を許す（1 / 1）、キー候補の照合を外す（1 / 1 / 性能 1）、行継続の引き継ぎを外す（2 / 1）、対のない引用符の後ろの読みを毎回読む・完全な伏せ字の判定を切り出しに戻す（性能 1 / 1）、コマンドライン引数の読みを main から変える（`(?!-)` を外す: 3、`isSpaceCode` の U+3000 を外す: 2、`legacyMatchQuotedAt` をやめる: 単体 9 / 返却境界 3）は、すべて検出される。

#### R5 の残り 11 入力は #64 へ（親の裁定）と、R6 途中の指摘

**残った 11 入力（行をまたぐ引用符の系統）は、親の裁定で「個別に裁定した既知の取りこぼし」として #64 に移した**（#64 にコメント済み）。`token \"\"<dZQ` は、スキームの値の終端 `<` の仕様どおりの差。R6 後のファジングで残る `leak` は、この一覧と照合した（200 万件 `redactText` の 8 件 + `--boundary` 60 万件の 3 件。重複を除いて 9 入力）。**8 入力が一覧と同一**で、残る 1 入力（`"ApiKey:\"Bearer \"\"Cookie:\" \"\ndZQ"`）は、一覧の `ApiKey:"Bearer ""Cookie:""` + 改行 + `'` + 改行 + `dZQ` と同じ系統（ヘッダーの引用値に行をまたぐ引用符が混じる）の最小化の違い。R4 の head（`d49bf2e`）・main の出力と同じ（main は 1 回目で消し、R4 の head も残す）。許容系統は、ほかにない。

**R6 途中の指摘（独立レビュー R6 は実行が途中で失敗し、判定なし。確認されていた 1 件）: 次の行が base main より多く消える（両境界）**

- 入力: `--password ""` + 改行 + `name=KEEP`、`--password=abc"z"` + 改行 + `name=KEEP`（インデントあり・なしの両方）。
- 原因の特定（どの段で次の行を取り込むか）: **(1) `extendMergedContinuation`（統合後の範囲の継続行の延長）**: R1 で足した「空の引用 `""` で終わる範囲は継続行の対象」の規則が、`--password ""`・`password=""`・`Bearer ''` のような**引用符で始まる値**（base main は継続行を取り込まない）にも効いていた（コマンドライン引数の範囲は、統合の前に base main の `createValueExtender` で継続行を取り込まないのに、統合後に取り込んでいた）。**(2) `abc"z"`・`"a"b` の値**: 値の読み（AO-027）が引用区画を連結して値を長く読むので、値が引用符で終わり、`extend`（継続行の延長）が未引用の値と同じく次の行を取り込んでいた（base main は値が `abc` で終わる）。**(3) 固定点の 2 回目**: 1 回目の出力 `--password=[REDACTED]` + 改行 + `    name=KEEP` を、2 回目に「未引用の値 `[REDACTED]` + 継続行」として取り込んで消していた（1 回目に取り込まなかったのに、2 回目で base main より多く消える）。
- 修正（継続行を取り込むのは、取り込む理由のある値だけ）:
  1. `SecretRange.cont`: 値の範囲に、統合後の継続行の延長を抑止する印（`cont: false`）を付ける。引用符で始まる値、閉じた空でない引用区画を含む値、コマンドライン引数の値（base main と同じ読みで継続行を取り込まない）に付ける。統合した範囲は、値の規則（`plain` / `mask`）の範囲がすべて `false` のときだけ `false`（返却境界の語の範囲・トークンの範囲は数えない）。
  2. 値の延長（`createValueExtender`）: **閉じた空でない引用区画**（同じ種類の引用符の隣り合う 2 つの間が 1 文字以上。エスケープした引用符は数えない）を含む値は、継続行を取り込まない。`secret":bearer token:""`（未引用の語に空の引用が続く）と、閉じない引用符（`ab"c`）を含む値は、継続行を取り込む（R1 の裁定・192 入力の組み合わせの回帰は維持）。判定は、短い値（256 文字以下）は範囲の中を直接見て、長い値は入力ごとの表（開始位置の昇順と後ろ向きの最小の終了位置）の二分探索（線形）。
  3. すでに伏せ字だけの値（`[REDACTED]`。前の適用の出力）は、次の行を継続行として取り込まない（2 回目で base main より多く消さない）。
  4. R1 で足した `"a"x`（引用区画に未引用の語が続く値）の継続行を取り込む規則は、親の「次の行が base main より多く消えるのは許容しない」と両立しないため、外した（`password="a"x` + 改行 + `  DEMOVALUE` は、base main と同じく次の行を取り込まない。回帰入力は KEEP の入力に移した）。エスケープした引用符で始まる値（`\"abc\"`）は、従来どおり取り込む（base main と同じ。AO-026 R3-6）。
- 回帰の固定（両境界）: `redaction-next-line.test.ts`。**頭 6（`--password ` / `--password=` / `password=` / `password:` / `Bearer ` / `Cookie:`）× 値 7（`""` / `''` / `abc"z"` / `"a"b` / `\"\"` / `abc` / `"abc"`）× 次の行 5（`name=KEEP` / インデント付き / `\tKEEP` / `"KEEP"` / `- KEEP`）× 改行 2（LF・CRLF）= 420 入力**で、base main が次の行の目印を残す入力（`redactText` 324・返却境界 324。`redaction-next-line-fixtures.ts`）のすべてで、この実装も残す（**base main より多く消えた件数は、修正前 56（両境界とも）→ 0**）。256 文字を超える値の入力も追加。ファザーの部品に同じ形（頭・値・次の行の組み合わせ + 目印）を追加し、`overRedact` を 0 で確認。
- 変異: 統合後の継続行の抑止を外す（次の行のテスト 4 / 単体 1 / 返却境界 1）、閉じた空でない引用区画の判定を常に許可（直接の走査: 4 / 1 / 1、表: 1）、伏せ字だけの値の例外を外す（4 / 1 / 0）、コマンドライン引数の継続行の抑止を外す（3）、引用符で始まる値の抑止を外す（3）は、すべて検出される。
- R6 の確認で見つけた副作用: 上の 2. が、エスケープした引用符で始まる値（`Password=\""Q"\"` + 継続行）の継続行を、内側の引用符の対で抑止して漏らした（ファジングで検出）。エスケープした引用符で始まる値は、抑止の対象から外し、回帰入力を追加。
- 性能: 継続行の判定を、行末で終わる範囲だけ、短い値は直接・長い値は表で行うようにした（秘密値が密な入力 4.5 MB 前後で、main 比 1.41 倍まで。最初の実装は 1.9 倍だった）。

##### R6 対応後の検証

- `npm test` 全件 PASS（単体 2231 / 統合 597 / PoC ゲート 55）。`git diff --check origin/main` も通る。
- 差分ファジング（比較先 `0478823`）: `redactText` 200 万件: leak 8（`leakMainLaterPass` 10 を除く。#64 の一覧の系統）、`absLeak` / `idem` / `idemSub` / `marker` / `overRedact` はすべて 0（絶対判定の対象 490,654）、cliDiff 1 / cliEqDiff 14,740、改善 740,195。`--boundary` 60 万件: leak 3（`leakMainLaterPass` 1 を除く。同じ系統）、ほかは 0（対象 147,409）、cliDiff 0 / cliEqDiff 3,416、改善 178,366。参考（旧 main 基準）: leak 124、`overRedact` 187（比較先が旧 main の参考値。base main〔`0478823`〕との比較は 0。内訳は調べていない）。
- 性能スイープ（スクリプト。実行 108 秒）: 従来の 2,016 単位は最大 30 ms、長い区画・空の区画・前半 + 末尾の 1,218 形は 128 KiB で最大 72 ms（返却境界 69 ms）。1000 ms 以上 0 件・2 乗傾向 0 件。4.5 MB 前後の正常入力（main → PR。ms）: JWT 169 → 177、混在 91 → 92、通常の文章 114 → 115、秘密値が密な入力 406 → 571（1.41 倍）、`key=value` の行 334 → 417（1.25 倍）。
- 誤検出（追跡ファイル 201 本・91,784 行）: 340 行。自己参照以外の既存のコード・テストは 11 行のまま。改善件数（#61 に記録された入力 155 件）: main が値を残す 120 / この PR で残る 0。

### AO-027 独立レビュー R6（再実施。PR #63。head `250161c`）

> **R7 で置き換え済み**: 下の「base の範囲との和集合」（`legacy-ranges.ts`）は、R7 で「base の最終出力をさらに伏せる合成」（`legacy-redact.ts` / `legacy-returned.ts` の範囲の記録 + `redactComposed`）に置き換えた。`legacyRangeEnd`（base の範囲を短くする処理）と `leakMainLaterPass` は廃止した。現行の構造は下の R7 節と AO-004 §4.7 冒頭を参照。

独立レビュー R6（codex high。再実施）は No-Go（HIGH 3 / MEDIUM 4 / LOW 2）。R6 途中の指摘（次の行が base main より多く消える）の修正は確認された。

#### 親の裁定: base の範囲との和集合（構造的な後退防止）と、その理由

「main は伏せるのに PR は残す」型の HIGH が、ラウンドごとに R1: 4、R2: 3、R3: 4、R4: 5、R5: 5、R6: 3 件と、個別の修正で減らなかった（修正のたびに、AO-027 の読みが base と違う場所で、別の断片を残した）。そこで、**構造で後退を防ぐ**。
1. base main（`0478823`）の範囲収集（置換前に原文から集める部分すべて。値の規則・トークン・メール・URL 認証情報・ホームパス・識別子・`settleRanges` の後処理）を、**改変せずに** `src/core/redaction/legacy-ranges.ts` へ写した（末尾の `collectLegacyRanges` だけが追加）。
2. `redactTextPass` は、**base の範囲 ∪ AO-027 の範囲**を統合してから置換する。固定点の反復・`absorbExistingMarkers`・PEM の先行処理は現行どおり。返却境界の追加の範囲も、この実装の統合結果に対するものと、base の統合結果に対するもの（base の返却境界が決める範囲）の和集合。
3. これにより、base が 1 回目で伏せる断片を AO-027 の読みが残す後退は、構造上起こらない。残りうるのは、AO-027 の範囲による伏せすぎと、固定点の 2 回目以降の相互作用だけ。
4. 性能: 範囲収集が 2 系統になる（最初は秘密値が密な入力で main の 2.8 倍・1.0 s）。AO-027 側で base と同じコードの規則（URL 認証情報・ヘッダー行・既知のトークン〔JWT のヘッダーの JSON 空白を除く〕・メール・識別子）の収集を外し、引用符・バックスラッシュを含まない語の読みの近道、`pushRange` のオブジェクトの形の固定、`quoteFactsOf` の共有、base の統合結果の遅延計算で削った（legacy 側は削っていない）。
5. **この裁定の帰結**: (a) `Windows の空白入りユーザー名` の同じ行の続きは、base と同じく名前として伏せる（AO-027 の「名・姓の 2 語に絞る」は、base の範囲に含まれて効かない）。(b) コマンドライン引数の読みは、AO-027 側の収集を外し、base の範囲だけにした（#64 まで）。AO-004 §4.7 の冒頭に「base の範囲を常に含む」と明記した。

#### R6 の指摘と対応

| 指摘 | 対応 | 検証 |
|---|---|---|
| H1 `password=abc\<LF>  abcd <LF>  CANARY`（行継続の途中の行の末尾の空白。CRLF・タブ・`Bearer`・`--password=` も） | **和集合で解消**（base が 1 回目で伏せる） | 5 入力（両境界） |
| H2 `password=　\token= CANARY`（U+00A0・`--password=`・`secret=` も） | **和集合で解消**。加えて、`skipSpaceOrEscapedSpace` で、エスケープ空白の文字（`\t`）が秘密キーの先頭（`\token=`）で直後が区切りのとき、キー候補を先に判定する（`startsEscapeLetterKey`） | 6 入力 + 出力の固定。変異（判定を外す）: 単体 1 |
| H3 `Bearer [REDACTED]` + 改行 + `  CANARY`（`password=[REDACTED]`・`--password=[REDACTED]` も） | **和集合で解消**（base は伏せ字だけの値にも継続行を取り込む）。H3 と次の行の保護の両立は、下の「両立しない 1 系統」 | 3 入力（両境界） |
| M1【伏せすぎ】次の行が `KEEP` を失う（`--password=abc\"\"`・`password=abc\ def`・`password=abc\"xy\"`・`Bearer aa` + `    name=KEEP`） | (1) 独立した `key=value` の代入の行（`    name=KEEP`）を、この実装の継続行にしない（`VALUE_CONTINUATION`）。(2) この実装の継続行の延長は、**引用符を消費する形**（`secret":bearer token:""`・`ab"c`）の値だけ（引用符のない値・閉じた空でない引用区画を含む値〔エスケープした引用符も数える〕には足さない。継続行は base の範囲が取り込む）。(3) base の値の範囲（伏せ字だけの値）の後ろの代入の行は、2 回目の適用で取り込まない（`legacyRangeEnd`）。(4) `secret":bearer token:""` の継続行の保護（R1 の裁定）は維持（192 入力） | 次の行の網羅テスト（下）。変異: 各条件を外すと 1〜5 件が落ちる |
| M2【伏せすぎ】`args="Bearer don't"` + 改行 + `name='KEEP'` | 確定した外側の閉じ引用符を越える区画の抑止を、スキームにも適用（区画と別の種類の引用符だけ。同じ種類は、区画の閉じにも開きにも読めるので、従来どおり） | Bearer・Basic・Token の対照（両境界）。変異: 単体 4 / 返却境界 1 |
| M3【ファザー】`--boundary` の `leakMainLaterPass` が、返却境界の 1 回目の処理を比較元から取っていない | 比較元の返却境界の 1 回目の処理（`redactTextPass` を追加の範囲の関数に差し替えた複製）を使う | 再計測（下の表） |
| M4【ファザー】CLI を絶対判定から外す除外（`CLI_FORM_IN_PIECE`）が `--password=…` の `=` 代入や `x-token=` まで覆っていた | 生成器の部品に「#64 のシェル文法か」の印（`shell`）を持たせ、印があるものだけを除外する（`=` 代入・`x-token=`・`--password-hint` は対象のまま） | `absLeak` 0（対象 522,743） |
| L1 `cliDiff` の `CLI_SPACE_FLAG` が `--password abc` を拾っていない | 本体のフラグ認識（`legacy-ranges.ts` の `CLI_FLAG_HEAD`）と同じ正規表現で拾い直した | 再集計（下の表） |
| L2 記述の不一致 | §4.7 の冒頭と CLI の行、`createValueExtender` のコメント、fixture の件数（46 入力: base main と単体・返却境界の両方が同じ 45 入力と、PR の出力を固定した 1 入力）をそろえた | — |

#### 両立しない 1 系統（親に報告）

**H3（`K=[REDACTED]` + 改行 + 語だけの継続行を、1 回目で伏せる）と、次の行の保護（この実装が base より長く伏せた値の後ろの `\tKEEP`）は、同じ形の文字列に対する逆の要求で、両立しない。** `--password=abc"z"` + 改行 + `\tKEEP` の 1 回目の出力は `--password=[REDACTED]` + 改行 + `\tKEEP` になるが、これは H3 の入力（`--password=[REDACTED]` + 改行 + `  CANARY`）と同じ形で、2 回目の適用が（base の範囲として）継続行を伏せる。H3（漏れ）を優先した。base の範囲を常に含める裁定に従う限り、避けられない。次の行の網羅テスト（頭 6 × 値 10 × 次の行 5 × 改行 2 = 600 入力）では、base が目印を残す 464 入力のうち、**26 入力**（引用符・エスケープ・短い値のどれかを含む値の後ろの、語だけの継続行 `\tKEEP`）が、base より多く消える。ファザーでも、同じ形を `overRedactConflict`（失敗にしない）として別に数える（200 万件で 60、返却境界 60 万件で 4）。それ以外の次の行は、すべて残る（網羅テスト・ファザーの `overRedact` は 0）。親の判断（許容するか、別の対応か）が必要。

また、独立した代入の行を切り落とす例外（3）により、`Bearer token:""` + 改行 + `    name=KEEP` は、base（2 回目で取り込む）と違い、次の行を残す（取り込む継続行の判定を、代入の行に限って base より狭くした）。

#### R6 後の検証

- `npm test` 全件 PASS（単体 2254 / 統合 597 / PoC ゲート 55）。`git diff --check origin/main` も通る。
- 次の行の網羅テスト（`redaction-next-line.test.ts`）: 頭 6（`--password ` / `--password=` / `password=` / `password:` / `Bearer ` / `Cookie:`）× 値 10（空の引用・`abc"z"`・`"a"b`・エスケープ引用・`abc`・`"abc"`・エスケープ空白・エスケープ引用を含む値・短い値）× 次の行 5 × 改行 2 = **600 入力**。base が目印を残す 464 入力（単体・返却境界とも）のうち、base より多く消えるのは上の 26 入力のみ（記録した数を超えたら失敗）。修正前（R6 途中の指摘）は 56 件。
- 差分ファジング（比較先 `0478823`）:

| 計測 | 件数 | leak | `leakMainLaterPass` | idem / idemSub | marker | absLeak | overRedact（次行・前方） | `overRedactConflict` | cliDiff / cliEqDiff | 改善 |
|---|---|---|---|---|---|---|---|---|---|---|
| `redactText` | 200 万 | **0** | 11 | 0 / 0 | 0 | **0**（対象 522,743） | **0** | 60 | 10,791 / 14,740 | 738,202 |
| `--boundary`（返却境界） | 60 万 | **0** | 0 | 0 / 0 | 0 | **0**（対象 157,169） | **0** | 4 | 3,121 / 3,352 | 177,713 |

- **和集合で、R5 の「#64 へ移した 11 入力」の系統の leak は 0 になった**（`leak` はすべて 0）。残る `leakMainLaterPass` の 11 入力は、base の **2 回目以降の反復で偶然消える**形（base の 1 回目の出力に残った引用符が 2 回目に 1 つの区画を作る）で、この実装は 1 回目に base より多く伏せるので、その偶発が起きない。うち 2 入力（`...-token:Q` + 改行 + `\tb=cZQ`・`<UUID>.ApiKey:Q` + 改行 + `\tb=dZQ`）は、1 つ前の項目 M1(3)（伏せ字だけの値の跡の後ろの代入の行を取り込まない）による意図した差。cliDiff は、部品 1 つの入力のうち、この実装が多く伏せる差（`=` 形は、キーの値の文法の改良）。
- 性能スイープ（スクリプト。実行 137 秒）: 従来の 2,016 単位は最大 42 ms（返却境界 37 ms）、長い区画・空の区画・前半 + 末尾の 1,218 形は 128 KiB で最大 100 ms。1000 ms 以上 0 件・2 乗傾向 0 件。**4.5 MB 前後の正常入力（main → PR。ms）: JWT 170 → 238（1.40 倍）、混在 91 → 131（1.43 倍）、通常の文章 112 → 174（1.54 倍）、秘密値が密な入力 378 → 841（2.23 倍。最初の実装は 1,041 ms・2.81 倍）、`key=value` の行 336 → 603（1.80 倍）**。すべて 2.5 倍以内・1 秒未満。
- 誤検出（追跡ファイル 203 本・91,709 行）: 355 行。自己参照以外の既存のコード・テストは 11 行のまま。改善件数（#61 に記録された入力 168 件）: main が値を残す 120 / この PR で残る 0。
- 変異: base の範囲の和集合を外す（単体 104 / 返却境界 5）、代入の行の切り落としを外す（次の行 5 / 単体 4 / 返却境界 1）、切り落としを伏せ字だけの値に限らない（次の行 1）、継続行の判定の各条件・スキームの別の種類の引用符の抑止・エスケープ空白のキー先頭の判定・JWT のヘッダーの JSON 空白の判定は、いずれも検出される。**検出されない変異が 1 つ**: 返却境界の追加の範囲を base の統合結果でも求める部分（`legacyCovered`）を外しても、全テストと、ファジング 36 万件（返却境界）で差が出ない。裁定どおりに残している。

### AO-027 独立レビュー R7（PR #63。head `0c88343`）

独立レビュー R7（codex GPT-6.3-astra high）は No-Go（HIGH 2 / MEDIUM 4 / LOW 2）。

#### 指摘と親の裁定

| 指摘 | 内容 | 親の裁定 |
|---|---|---|
| H1 | base の範囲を短くする処理（`legacyRangeEnd`）が、base が伏せる断片を残す | **短くする処理を廃止**。base の範囲は短くしない |
| H2 | 範囲の和集合は 1 回分の範囲でしかなく、base の固定点の反復（2 回目以降）で伏せる断片を残す | 構造を「**base の最終出力を、さらに伏せる**」合成にする（base は固定点まで反復し、境界では base の返却境界の固定点を先に適用）。`leakMainLaterPass` は廃止し、leak に例外の別枠を置かない |
| M1 | `password=abc""` + 改行 + `\tKEEP` が次の行を失う | 回帰テストに追加（値の行列に `abc""` を追加）。`secret":bearer token:""` の保護は維持 |
| M2 | `password=don't` + 改行 + `name='KEEP'` が次の行を失う | 語の途中の `'`（文字 `'` 文字）は、行をまたぐ引用の開きにしない。回帰テストに追加 |
| M3 | ファザーの `overRedactConflict` が広い（基準・形） | **厳格化**: 経路ごとの 1 回目の出力を基準にし、形で `overRedactConflict`（語だけの継続行）と `overRedactConflictAssign`（代入の行）を分けて数える |
| M4 | 性能 | 密な敵対入力が main の 3.0 倍以内（同一プロセスで交互に計測した中央値）。1 秒の絶対上限は外す。通常の入力は 2.5 倍以内で 2 乗傾向なし。それ以上の高速化は #62 |
| L1 | `password=[REDACTED]` + 改行 + ` a=CANARYaZQ` の境界の回帰 | 回帰テストに追加して維持 |
| L2 | §4.7:323 の記述の不一致。`redaction-next-line.test.ts` の判定基準 | §4.7 を修正。境界は境界自身の 1 回目の出力（`redactReturnedTextPass`）を基準にし、失う件数を経路ごとに固定 |

#### 対応した構造

1. `src/core/redaction/legacy-redact.ts`（base main の `redact.ts` を**改変せず**に写し、末尾に `legacyRedactTracked` を追加）: base の固定点の反復をそのまま実行し、各回で置換した範囲を、**入力の座標**に戻して記録する（`TrackedSegment[]`）。出力は base の `redactText` と同じ（`redaction-legacy-tracked.test.ts`）。座標の変換（現在の座標 → 入力の座標）は、区間の配列に対する**二分探索**（1 回あたり O(log n)）で、置換した範囲の数に対して O(n log n)。置換の適用で区間を作り直すときの、変更のない部分の区間の探索は、単調な位置で進める（置換ごとに先頭から探さない）。
2. `src/core/redaction/legacy-returned.ts`（base の返却境界の処理を改変せずに写し、`legacyRedactReturnedTracked` を追加）。
3. `redactComposed(text, base, collectExtra, maxPasses)`: 各回で、base の記録した範囲（入力の座標。base の固定点の反復を含む）と、AO-027 の範囲（原文から集める）を統合して置換し、固定点まで反復する。結果は base の最終出力が伏せる断片をすべて含むので、「main は伏せるのに PR は残す」後退は構造上起こらない（base の範囲は短くしない）。`redactText` と `redactReturnedText` は、base と追加の範囲だけが違う同じ関数。
4. `legacy-ranges.ts` と `legacyRangeEnd` を削除。AO-027 側の base と重複する収集は、性能のため一部外した（出力は base の範囲に含まれる）。

**裁定からの逸脱（理由つき）**: 裁定は「`redactText(x)` = AO(base の固定点(x)) の固定点」。文字どおりに base の出力へ AO を適用すると、base の伏せ字が引用符・行の文脈を壊し、AO の単体テスト 143 件が落ちた。そこで、base の置換**範囲**を入力の座標で記録し、AO の範囲と統合して**原文**に適用する形にした。base の最終出力が伏せる断片を含む点（H1/H2 の要求）は同じ。

#### 両立しない 1 系統（`overRedactConflict`。親の裁定済み・R6 から継続）

AO-027 が base より長く伏せた値の跡 `K=[REDACTED]` + 改行 + 継続行に見える行は、1 回目の出力が `Bearer [REDACTED]` + 改行 + `  CANARY`（R6 の H3。伏せなければ漏れる）と同じ形になり、次の回の base が取り込む。H3 を優先した。形は 2 種: 語だけの行（`\tKEEP`）と代入の行（`    name=KEEP`）。**この系統以外で「base main が残す次の行を PR が失う」入力は 0**。経路ごとの件数（次の行の網羅 660 入力）: `redactText` 52、返却境界 20（`redaction-next-line.test.ts` で固定）。

`M3` の補足（128 文字を超える語）: 反例 `Bearer x` + 改行 + ` KEEPaa=…`（語が 128 文字を超える）は、main も KEEP を失う（取り込む判定は base と同じ）ので、この系統の外ではなく、base と同じ挙動。

#### R7 後の検証

- `npm test` 全件 PASS（単体 2259 / 統合 597 / PoC ゲート 55）。`git diff --check origin/main` も通る。配布衛生（Windows ユーザーの絶対パス）を、§4.7 の記述が踏まないよう直した。
- 差分ファジング（比較先 `0478823`。**leak / absLeak / idem / idemSub / marker / overRedact はすべて 0**）:

| 計測 | 件数 | leak | idem / idemSub | marker | absLeak | overRedact | `overRedactConflict` / `Assign` | cliDiff / cliEqDiff | 改善 |
|---|---|---|---|---|---|---|---|---|---|
| `redactText` | 200 万 | **0** | 0 / 0 | 0 | **0**（対象 522,743） | **0** | 60 / 56 | 10,748 / 14,740 | 737,709 |
| `--boundary`（返却境界） | 60 万 | **0** | 0 / 0 | 0 | **0** | **0** | 4 / 2（境界自身の 1 回目の出力を基準） | 3,117 / 3,352 | 177,580 |

- 性能（`redactText`。main と PR を**同じプロセスで交互に**実行し、9 回の中央値。入力は約 4.5 MB 前後。方法: `node perf11.ts 9`〔作業用のスクリプト。リポジトリ外〕）:

| 入力 | main（ms） | PR（ms） | 倍率 |
|---|---|---|---|
| JWT 13 万個 | 181 | 295 | 1.62 |
| 混在 | 91 | 138 | 1.52 |
| 通常の文章 | 114 | 180 | 1.57 |
| 秘密値が密（敵対） | 386 | 896 | **2.32**（上限 3.0） |
| `key=value` の行 | 332 | 612 | 1.85 |

  性能スイープ（`scripts/perf-sweep-redaction.ts`。151 秒）: 従来の 2,016 単位は最大 43 ms（返却境界 47 ms）、128 KiB の 1,218 形は最大 103 ms。2 乗傾向 0 件。記録つきの base の実行で `Token\t=\ a` の反復が 2 乗になっていた箇所（置換区間の先頭からの探索）を単調な位置で進める探索にして、2 乗をなくした（16〜512 KiB で、入力長に対しておおむね線形。座標の変換が二分探索なので、厳密には O(n log n)）。
- 誤検出（追跡ファイル全体）: 変わる行は自己参照のみ。改善（#61 に記録された入力 172 件）: main が値を残す 120 / この PR で残る 0。
- 変異で検出できない箇所: base の返却境界の語の範囲（AO-027 側の収集と重複するため、外しても出力が変わらない）。冗長だが、構造上の安全のために残している。
- 回帰テスト: H1 / H2 / L1 の入力（`password=[REDACTED]` + 改行 + ` a=CANARYaZQ` を含む）、M1 / M2（`abc""`・語の途中の `'`）、記録つきの base の等価性（`redaction-legacy-tracked.test.ts`）、境界の基準の次の行の網羅。
- #64（AO-029）へ送ったコマンドライン引数の fixture（46 入力）は、base main の出力に固定のまま（1 入力のみ PR の出力に固定）。

### AO-027 独立レビュー R8（途中停止。PR #63。head `2250e90`）

独立レビュー R8（codex）は、Codex の安全判定で途中停止し、**判定は出ていない**。親が、途中までの 2 点の示唆と、R7 の構造（base の置換範囲を入力座標に記録して原文に適用する方式。裁定からの逸脱）を受け入れる裁定を伝えた。

| 示唆 | 対応 |
|---|---|
| 性能（2 乗）: `pwd=` の連なりの後に空の引用（`""`）を繰り返す入力で、入力長を倍にすると時間が約 4 倍（`redactText`・返却境界の両方） | 下の「原因と修正」。再現: `pwd=` × N + `""` × N は 16 / 32 / 64 / 128 KiB で 45 / 131 / 349 / 1371 ms（返却境界も同程度）。**main（`0478823`）は 2 / 3 / 4 / 14 ms なので、base 由来ではなく R7 の変更（`pushRange` の末尾の空の引用の除去）で入った退行** |
| 引用の連結で目印の文字列が残る例がある（具体的な入力は得られなかった） | 下の「連結の差分ファジング」。base が伏せて PR が残す断片は見つからなかった（0 件） |

#### 原因と修正

- 原因: `pushRange` が、引用符で始まらない値の末尾の空の引用（`abc""` の `""`）を 1 組ずつ後ろから落とす（M1 の修正）。`pwd=pwd=…pwd=""""…` では、N 個の `pwd=` の範囲がすべて入力の末尾まで続くので、**範囲ごとに、同じ末尾の M 組を走査し直し**、N × M になっていた（CPU プロファイルで `pushRange` が 99% 以上）。
- 修正: 範囲の配列ごとに、「終端 → 末尾に連なる空の引用の組の数」を覚える（`WeakMap`）。同じ終端の範囲は走査せず、`min(組の数, 開始位置から数えた上限)` 組を落とす。元の逐次の除去と同じ結果であることを、30 万のランダムな文字列（引用符・バックスラッシュ・英字）× 開始・終端で照合した（差 0）。
- 結果（`pwd=` × N + `""` × N）: 128 KiB で 1371 ms → 22 ms（返却境界 25 ms。main 12 ms）。`pwd=a""` × N は 47 ms（main 32）、`pwd=""` × N は 49 ms（main 37）、`pwd=` × N は 21 ms（main 12）。**倍率は main の 2 倍以内で、2 乗傾向はない**。

#### 追加した検査

- 性能スイープ（`redaction-perf-sweep-units.ts` の `SWEEP_CHAINS`）: キーの連なり 9（`pwd=` / `password=` / `pwd=a` / `token:` / `Bearer ` / `--password ` / `--password=` / `"secret": ` / `Cookie:`）× 末尾の引用の反復 11（`""` / `''` / `"` / `'` / `\"\"` / ` ""` / 改行 + `""` / `"a"` / `""x` / `"" ` / `\`）= **99 形**を、32 / 64 / 128 KiB で、両経路に対して計測する。空の区画の反復にも、`pwd=a""`・`pwd=a"" `・`--password a""`・`password=""""` を追加（5 種 × 区切り 4）。スクリプトの実行（165 秒）: 従来の 2,016 単位は最大 44 ms（返却境界 55 ms）、128 KiB の 1,333 形は最大 102 ms。**1000 ms 以上 0 件・2 乗傾向 0 件**。
- 単体テスト（`redaction-perf-sweep.test.ts`）: 代表に `SWEEP_CHAINS` の 3 分の 1 を追加。親が示した 3 形（`pwd=` × N + `""` × M、`pwd=a""` × N、`pwd=""` × N）を、128 KiB で 1000 ms 未満・64 → 128 KiB で 3 倍以内の個別のテストにした。
- 変異: `pushRange` の覚える処理を元の逐次の除去に戻すと、このテストと代表のスイープが落ちる（2 件）ことを確認した（戻して通過）。

#### 連結の差分ファジング（base と PR の目印の比較。`redactText` と返却境界）

引用の連結を重点的に組み合わせた入力で、**base main が伏せる目印を、PR が残す（leak）**入力を探した。
- 頭 10（`password=` / `pwd:` / `--password ` / `--password=` / `Bearer ` / `Cookie: ` / `"secret": ` / `Authorization: Basic ` / `api_key=` / `x --token `）× 値（部品 15 種〔`X` / `"X"` / `'X'` / `""` / `''` / 閉じない `"X` `'X` / 閉じだけ `X"` `X'` / `\"X\"` / `\"X` / 単独の `"` `'` / `X\ X` / `` `X` ``〕の連結）× 末尾 9（なし・語・改行 + 語・インデント・引用符・`--password X`・`,X`・代入の行）。部品の個数 1〜3 は**全数**（325,350 入力）、4〜6 はランダム（**300 万入力**）。
- 結果: **`redactText` 0 件・返却境界 0 件**（比較元は `legacy-redact.ts` と `legacyRedactReturnedTracked`＝base main の出力）。差分ファジング（下の表）の連結の部品（`a"b"c`・`"a""b"`・`'a'"b"`・空の引用の連続・閉じない引用との混在）の `leak` も 0 件。
- 具体的な入力が得られていないため、「例がある」という示唆に対応する漏れは、この方法では再現していない。見つかれば、この方法で同じ形を足して調べる。

#### R8 後の検証

- `npm test` 全件 PASS（単体 2260 / 統合 597 / PoC ゲート 55）。`git diff --check origin/main` も通る。
- 差分ファジング（比較先 `0478823`）: `redactText` 200 万件・`--boundary` 60 万件で、leak / absLeak / idem / idemSub / marker / overRedact は**すべて 0**、`overRedactConflict` / `Assign` は 60 / 56 と 4 / 2、改善は 737,709 と 177,580（R7 と同じ件数。`pushRange` の変更が出力を変えない）。

### AO-027 独立レビュー R8（再実施。PR #63。head `67f119f`）

独立レビュー R8（再実施）は No-Go（HIGH 0 / MEDIUM 2 / LOW 2）。位置の写像・base の再現（438 入力で差 0）・冪等性・`pushRange` に問題はなかった。

| 指摘 | 内容 | 対応 |
|---|---|---|
| M1 | 返却経路の性能が正常入力の基準（2.5 倍）を超える。異なるファイル名の連番 2 万行 × 12 反復（4.43 MB）で 2.68 倍（935 ms → 2509 ms）、1,000 行・5,000 行で 2.7 倍。密な入力（`token=` 連番 35 万行）は 2.86〜3.29 倍と振れる | 下の「M1: 原因と修正」 |
| M2 | `overRedactConflict` の分類が緩い（目印の右端に行末の条件がなく、`KEEPaa=more` のような代入の行が語だけの行として分類される） | 下の「M2」 |
| L1 | §4.7 の性能基準が旧基準（絶対時間 1 秒未満）。dispatch.md の「線形時間」が二分探索の実態と合わない | §4.7 を R7 の裁定（同一プロセスで交互・中央値の比。正常 2.5 倍・密 3.0 倍・絶対上限なし）に更新。R7 節の記述を、座標の変換は二分探索（O(log n)）・区間の探索は単調な位置、に訂正 |
| L2 | 返却経路の冪等性テストが `redactText` の再適用だけ | `failover-and-dag-runner.test.ts` の 2 か所に、`redactReturnedText` 自身の再適用（`redactReturnedText(text) === text`）を追加（全件通る） |

#### M1: 原因と修正

- 計測（`perf12.ts`。main の `redactReturnedText` と現行を同一プロセスで交互に 9 回、中央値）: 異なるファイル名の連番 5,000 行で main 191 ms / PR 524 ms（2.74 倍）。**費用の大半は語の検査**: `hasEmbeddedSecret` を 5,000 語に適用すると、base 186 ms・現行 325 ms（base の境界全体 193 ms のほぼすべて）。現行の検査は、語ごとに各接尾辞を**共通の `redactText`（合成。base の処理 + AO-027 の処理）**で検査していて、base 側の語の検査（base の `redactText`）と同じ接尾辞を二度検査していた。
- 修正: 語の判定を「**base の判定 ∪ AO-027 の規則だけの判定**」に分けた。base の判定は、base の処理（`legacyRedactReturnedTracked`）が同じ呼出しで求めた語の判定（語 → 真偽の `Map`）を共有して再利用する。AO-027 側（`hasEmbeddedSecretBeyondBase`）は、base の判定が偽の語に対して、語全体・既知の形式・キー名（この実装の規則は base より広い。例: JWT ヘッダーの JSON 空白の形式 `ew[ko0]…`）と、各接尾辞を AO-027 の規則だけ（`redactAoPass`）が変えるか、だけを調べる。`redactText(x) !== x` は、base の `redactText(x) !== x` または `redactAoPass(x) !== x` と同じ（どちらも変えないなら、合成の 1 回目が何も変えず固定点）。安全性の構造（base の全範囲を含む）は変えていない。
- 同じ判定になることの検査（`redaction-returned-verdict.test.ts`）: 文法の入力の語・ファイル名・生成した語（約 2 万語。秘密値と判定される語が 100 以上）で、元の定義（`hasEmbeddedSecret`）と分解した判定（`legacyHasEmbeddedSecret(word) || hasEmbeddedSecretBeyondBase(word)`）が一致する。作成中に、JWT の形式が base と違う語（`renewkeyring.config.json`）の不一致を見つけ、既知の形式・キー名の判定も AO-027 側に含めた。
- 結果（`scripts/perf-ratio-redaction.ts`。main の代わりに base の写し〔`legacy-redact.ts` / `legacy-returned.ts`〕と現行を同一プロセスで交互に 9 回、中央値）:

| 入力 | `redactText` | `redactReturnedText` |
|---|---|---|
| 異なるファイル名 1,000 行 | 1.55 倍 | 1.67 倍（2.74 倍から） |
| 異なるファイル名 5,000 行 | 1.81 倍 | 1.69 倍（2.74 倍から） |
| 異なるファイル名 2 万行 × 12（4.43 MB） | 1.62 倍 | 1.69 倍（2.58〜2.68 倍から） |
| JWT 13 万個 | 1.69 倍 | 1.55 倍 |
| 混在 | 1.47 倍 | 1.60 倍 |
| 通常の文章 | 1.60 倍 | 1.73 倍 |
| `key=value` の行 | 1.91 倍 | 1.83 倍 |
| 密（`token=` + `password:` + スキーム） | 2.27 倍 | 2.19 倍 |
| 密（`token=` 連番 35 万行） | **2.46 倍** | 1.38 倍 |

  正常入力はすべて 2.5 倍以内（最大 1.91 倍）。密な入力は、レビュアーの計測の振れ（2.86〜3.29 倍）に対し、この環境で最大 2.46 倍（目標 2.7 倍以内。この環境の実測で、余裕は 0.24 倍）。**残る費用の内訳**（35 万行の密な入力の `redactText`。CPU プロファイル）: キー名の判定（base と AO-027 の両方）各 7〜8%、`scanKeyValueRanges` 各 6%、GC 11%、範囲の追加・統合 各 3〜6%。1 か所に集中せず、base と AO-027 の両方が同じキー・値の走査を行う構造上の費用（それ以上は #62）。base の返却境界の「base」は、範囲の記録つきの実行（記録のない main と同じ時間: 同じ入力で main 972 ms / 記録つき 957 ms）。
- 検査の追加: `scripts/perf-ratio-redaction.ts`（比の計測。正常 2.5 倍・密 3.0 倍を超えると終了コード 1。`npm test` には入れない）、`redaction-perf-sweep.test.ts` に「異なるファイル名 5,000 行が入力のまま返り、1000 ms 未満」。

#### M2: `overRedactConflict` の分類の厳格化

- 分類を、1 回目の出力の**行末まで一致**する「語だけの継続行」（`[REDACTED]` + 改行 + 空白 + 語 + 行末）に限った（`fuzz-redaction-vs-main.ts`・`redaction-next-line.test.ts`）。語のあとに続きがある行（`KEEPaa=more`）は系統に入れない。代入の行は、別計上の許容ではなく失敗（`overRedactAssign`。終了コードに含める）にした。
- 親の指示のもう 1 点（`"Bearer abc"z"` + 改行 + `    KEEPaa=more"` の PR の挙動の確認）: **先頭に引用符がある形（指摘の入力を、実際の引用符・バックスラッシュあり／なしの両方で再現）は、PR の出力が base main と同じ**で次の行を残す（`"Bearer [REDACTED]"z"` + 改行 + `    KEEPaa=more"`）。**先頭の引用符がない形**（`Bearer abc"z"` + 改行 + `    KEEPaa=more`）は、base main は次の行を残し、PR は消す（1 回目の出力は `"Bearer [REDACTED]` + 改行 + `    KEEPaa=more"` で、2 回目の base の処理が `[REDACTED]` に続く行として取り込む）。**修正できない**: base main 自身が、`K=[REDACTED]` + 改行 + 継続行を、**行の形によらず**（語だけ・代入・`KEEPaa=more` のいずれも）伏せる（`password=[REDACTED]` / `--password=[REDACTED]` / `Bearer [REDACTED]` + 改行 + インデントの行はすべて main の出力で消える。`password:` / `--password ` / `Cookie:` では、main は元の入力の段階で取り込む）。よって、この実装の 1 回目の出力（`K=[REDACTED]` + 改行 + 行）が、base を含む固定点にならない。これを避けるには、1 回目の出力で値の跡を `[REDACTED]` にしないしかなく、R6 の H3（`Bearer [REDACTED]` + 改行 + `  CANARY` を伏せる）と矛盾する。語だけの行の系統（合意済み）と同じ原因なので、代入の行にも適用される。
- テスト（`redaction-next-line.test.ts`）: 系統の外の入力（代入の行）は、**1 回目の出力に base main をかけると、その行が消える**ことを機械的に確かめ（`forcedByBase`）、件数を経路ごとに固定した（`redactText` 26 / 返却境界 10。失う入力の総数は 52 / 20 のまま）。

#### R8（再実施）後の検証

- `npm test` 全件 PASS（単体 2263 / 統合 597 / PoC ゲート 55）。`git diff --check origin/main` も通る。性能スイープ（スクリプト）は M1 の変更後に再実行していないが、`pushRange` の変更後の実行（1000 ms 以上・2 乗傾向 0 件）から、返却境界の語の判定だけが変わった（出力は同じ）。
- 差分ファジング（比較先 `0478823`。分類を厳格化したあと）:

| 計測 | 件数 | leak | idem / idemSub | marker | absLeak | `overRedact`（系統の外） | `overRedactConflict`（語だけの行） | `overRedactAssign`（代入の行。失敗として計上） | 改善 |
|---|---|---|---|---|---|---|---|---|---|
| `redactText` | 200 万 | **0** | 0 / 0 | 0 | **0** | **0** | 60 | **56** | 737,709 |
| `--boundary` | 60 万 | **0** | 0 / 0 | 0 | **0** | **0** | 4 | **2** | 177,580 |

  出力は R7 / R8 と同じ件数（M1 の変更は出力を変えない）。**`overRedactAssign` は 56 / 2 件で、終了コードは 1**（親の指示で、代入の行を系統の外として失敗に数えた。上の M2 のとおり、base main 自身が `K=[REDACTED]` + 改行 + 継続行を行の形によらず伏せるので、修正できない。親の裁定が必要: 代入の行を、語だけの行と同じ系統として許容するか、仕様として許容しない〔H3 を撤回する〕か）。

#### M2 の親の裁定（R8 再実施後）と許容の定義

- 裁定: **代入の行の消失も許容する。H3 は撤回しない**。理由: base main 自身が `K=[REDACTED]` + 改行 + 継続行を、行の形によらず伏せる。そのため、「1 回目に PR が base より長く値を伏せる」ことと、冪等性・base の範囲の包含を両立できるのは、行の形によらずこの形だけ。
- 許容の定義（形ではなく機械的な条件。AO-004 §4.7 に記録）: **消えた次の行が、この実装の 1 回目の出力に base main の写しの `redactText`（返却境界では base の返却境界の処理）をかけると消える**。この条件で、語だけの行（`overRedactConflict`）と代入の行（`overRedactAssign`）をまとめて許容し、**別々に数え続ける**。条件を満たさない次の行の消失は失敗（`overRedact`。終了コードに含める）。
- 実装: ファザー（`fuzz-redaction-vs-main.ts`）は、比較元（その経路の base）に 1 回目の出力をかけて消えるかを判定し、消えるものを行の形で `overRedactConflict` / `overRedactAssign` に分け（終了コードに含めない）、消えないものを `overRedact`（失敗）にする。`redaction-next-line.test.ts` は、消えた入力のすべてが条件を満たすこと（満たさない入力は 0）と、語だけの行・代入の行の件数を経路ごとに固定する（`redactText` 26 / 26、返却境界 10 / 10）。

#### M2 の裁定後の再検証

- `npm test` 全件 PASS（単体 2263 / 統合 597 / PoC ゲート 55）。`git diff --check origin/main` も通る。
- 差分ファジング（比較先 `0478823`。許容を「1 回目の出力に base をかけると消える」の機械的な条件にしたあと）: `redactText` 200 万件・`--boundary` 60 万件で、**leak / absLeak / idem / idemSub / marker / overRedact（条件を満たさない消失）はすべて 0**、終了コードは 0。許容する消失は、語だけの行（`overRedactConflict`）が 60 と 4、代入の行（`overRedactAssign`）が 56 と 2（別々に計上。件数は分類の厳格化前と同じ）。改善は 737,709 と 177,580。
- 性能スイープ（スクリプト。180 秒）: 従来の 2,016 単位は最大 41 ms（返却境界 53 ms）、128 KiB の 1,333 形は最大 110 ms（返却境界 112 ms）。1000 ms 以上・2 乗傾向 0 件。
- 比の計測（`scripts/perf-ratio-redaction.ts`。9 回の中央値。終了コード 0）: 正常入力は 1.46〜1.89 倍（`redactText`）・1.54〜1.86 倍（返却境界。異なるファイル名 1.65〜1.67 倍）、密な入力は 2.32 倍と 2.40 倍（`redactText`）・2.02 倍と 1.35 倍（返却境界）。上限（正常 2.5・密 3.0）以内。

### AO-027 独立レビュー R9（PR #63。head `58a00a9`）

独立レビュー R9 は No-Go（HIGH 0 / MEDIUM 3 / LOW 1）。base に対する秘密値の再露出、語の判定の分解、共有 `Map`、base の再現、冪等性には問題がなかった。

| 指摘 | 内容 | 対応 |
|---|---|---|
| M1 | `password=ab"c` + 改行 + `name="KEEPaa"` で、PR は初回から次の行を消し（base は残す）、許容条件（1 回目の出力に base をかけると消える）の抜け道で `overRedactAssign` として許容されていた | 下の「M1」 |
| M2 | 返却経路の網羅テストの `forcedByBase` が、返却経路でも `redactText` の base を使っていた | `legacyRedactReturnedTracked(firstPass).output` を使う（`redaction-next-line.test.ts` の `baseBoundary`） |
| M3 / L1 | AO-027 が新たに検出する JWT 形式（`eyA` / `ewk` / `ewo` / `ew0`）の返却経路の緩い検査が、`renewkeyring.config.json` を `[REDACTED]` にする（ファイル名の返却経路の 3.31 倍）。JSON 空白入りの JWT が密な入力が、通常 3.13 倍・返却 3.81 倍 | 下の「M3」 |

#### M1: 許容条件の抜け道と初回の過剰な伏せ

- 許容条件に「**この実装の 1 回目の出力に目印が残っていること**」を加えた（ファジング `fuzz-redaction-vs-main.ts` と `redaction-next-line.test.ts` の両方。初回で消えたものは `overRedact` の失敗）。
- 原因: 値の途中の引用符（`ab"c`）が、次の行の `name="KEEPaa"` の引用符と対になる区画として読まれ、その行が値に取り込まれていた（行をまたぐ区画の読みは R1 以来の設計）。語の途中のアポストロフィ（R7 の M2）と同じ扱いにするため、**語の途中の引用符（直前が英数字）の区画が、次の行の独立した代入の行（インデントのあとの `ident=値`）をまたぐときは、その区画を読まない**（引用符もただの文字として読み、値は行末まで。`crossesAssignmentLine`）。広く「語の途中の引用符が行をまたぐ区画は読まない」にすると、600,000 件の差分ファジングで改善が約 570 件（0.26%。base が漏らし、この実装が伏せていた形）減るため、代入の行に限った。
- R1 が意図して初回から取り込む形は残した: 閉じない引用符を含む値の継続行（インデントのある語だけの行 `\tKEEP`）、行頭の引用符で始まる行（`"KEEP"`。値の中の閉じない引用符が次の行の引用符と対になる。長い側へ倒す）、`secret":bearer token:""` + 継続行。**この 2 つの次の行は、`ab"c` / `ab'c` の値との組み合わせだけ、いったん網羅テストから除いた**が、親の裁定（下の「閉じない引用の継続の裁定」）で、除外をやめて許容する形として固定した。
- 網羅テスト: 値に `ab"c` / `ab'c`、次の行に `name="KEEP"` / `    name="KEEP"` を加えた（頭 6 × 値 13 × 次の行 7 × 改行 2 = 1,092 入力。裁定後の件数は下）。回帰: `password=ab"c` + 改行 + `name="KEEPaa"`・`password=ab'c` + 改行 + `name='KEEP'`・`Bearer ab"c` + 改行 + `name="KEEP"`・`--password=ab"c` + CRLF + `    name="KEEP"` が、`redactText`・返却境界の両方で次の行を残す。

#### M3: JWT の検査と性能

- **ファイル名の誤検出（返却経路）**: 原因は、返却境界の緩い JWT の検査に、R-JSON 空白の形式（`eyA` / `ew[ko0]`）を `ey[IJKL]` と同じ緩さ（前に文字が付く形・デコードしない）で含めていたこと。`renewkeyring.config.json` の `ewk` + `eyring` + `.config.` + `json` が一致する。修正: 先頭が `eyA` / `ew[ko0]` の形は、`ey[IJKL]`（base と同じ）の検査から分け（`hasWhitespaceJwtForm`）、**区画 3 つ（ヘッダー・ペイロード・署名）が続く語のうち、既知のファイルの拡張子（`.json`・`.ts`・`.local` 等）で終わる語を除いて**伏せる。既存の検査（前に文字が付く `buildewk…`・ヘッダーが JSON でない形）は変えない（検出力を落とさない）。回帰テスト（`redaction-returned-verdict.test.ts`）: `renewkeyring.config.json` など 8 語が、返却境界で変わらない。JSON 空白入りの JWT の 4 形式（本物のヘッダー `{ "alg":"HS256"}` / タブ / LF / CR）が、返却境界で伏せられ、前に文字が付いても伏せられる。
- **性能**（`scripts/perf-ratio-redaction.ts`。9 回の中央値）: JWT 風のファイル名 6 万行は、`redactText` 2.01 倍・返却境界 1.72 倍（3.31 倍から。語の判定の共有〔R8 の M1〕と誤検出の除去）。**JSON 空白入りの JWT が密に並ぶ入力**（4 形式 × 約 5.9 MB。base は検出せず何もしない）: `redactText` 2.62 倍、返却境界 2.89 倍。CPU プロファイルは 1 か所に集中しない（`collectJwtRanges` が AO-027 側 8%・base 側 7%、`scanKeyValueRanges`・16 進の走査・語の検査が各 4〜5%）。base は何も検出しないのに、この実装は 11 万個の JWT を検出して置換する、検出そのものの費用。縮めきれない分は **#62** に記録する。
- **基準の補足（親の裁定。§4.7 に記録）**: base が全く検出しない形式だけが密に並ぶ入力は、2 乗の傾向がなく、同一プロセスの交互計測で base の 4.0 倍以内、3 MB あたり 500 ms 未満なら合格。実測: 1.4 / 2.8 / 5.6 / 11.2 MB で返却境界 95 / 171 / 333 / 715 ms（線形）、3 MB あたり約 200 ms。`perf-ratio-redaction.ts` に種別 `new`（4.0 倍・3 MB あたり 500 ms）を追加し、AO-027 が新たに検出する JWT 形式の密な入力と、JWT に似たファイル名の入力を加えた。性能テスト（`redaction-perf-sweep.test.ts`）にも、3 MB の密な入力が 2 乗にならない（1.5 MB → 3 MB が 3.2 倍未満）・1000 ms 未満であるテストを追加。
- `ewk` 等で始まる普通の語（`ewkeyring.config.json` 等。区画が 3 つ続かない・既知の拡張子で終わる）は伏せない。拡張子の一覧にない 3 区画の語（`renewkeyring.config.foo`）は、安全側で伏せる（過剰な伏せ字化を許容）。

#### R9 後の検証

- `npm test` 全件 PASS（単体 2270 / 統合 597 / PoC ゲート 55）。`git diff --check origin/main` も通る。
- 差分ファジング（比較先 `0478823`）: `redactText` 200 万件・`--boundary` 60 万件で、leak / absLeak / idem / idemSub / marker / overRedact はすべて 0。許容する消失は、語だけの行 60 / 4・代入の行 56 / 2（「初回の出力に目印が残る」条件を加えても、件数は同じ）。改善は 737,662 と 177,566（R8 より 47 と 14 少ない。`ab"c` + 代入の行が、初回から次の行を残すようになったため）。
- 性能スイープ（スクリプト。162 秒）: 従来の 2,016 単位は最大 36 ms（返却境界 46 ms）、128 KiB の 1,333 形は最大 97 ms（返却境界 90 ms）。1000 ms 以上・2 乗傾向 0 件。
- 比の計測（`perf-ratio-redaction.ts`。終了コード 0）: 正常入力は 1.48〜2.00 倍（`redactText`）・1.57〜1.81 倍（返却境界）、密な入力 2.27 / 2.39 倍（`redactText`）・2.07 / 1.34 倍（返却境界）、JSON 空白入りの JWT の密な入力 2.62 / 2.89 倍（上限 4.0）。

#### 閉じない引用の継続の裁定（R9 後）

- 裁定: `ab"c` の値と `\tKEEP`・`"KEEP"` の組み合わせは、**R1 の設計として認める**。閉じていない引用符を含む値は、行をまたいで続く可能性があり、漏れを防ぐ側を優先して、初回から次の行（インデント付きの語だけの行、行頭が引用符で始まる行）を取り込んでよい。ただし、**テストで黙って除外しない**。
- 種別 `unclosedQuoteContinuation`（機械的な条件）: **値の行に閉じていない引用符（エスケープされていない `"` または `'` が奇数個）があり、かつ次の行が、インデント付きの語だけの行（代入の行を除く）、または引用符で始まる行**。
- 網羅テスト（`redaction-next-line.test.ts`）: `skip` を外し（1,092 入力）、base が残す 854 入力のうち PR が失う入力を、次の 3 種に分けて件数を経路ごとに固定した。閉じない引用の継続は、条件で先に分ける。残りは、従来の許容条件（1 回目の出力に目印が残り、その出力に base をかけると消える）を満たすもののみ（満たさない入力は 0）。

| 経路 | 失う入力の合計 | 閉じない引用の継続 | 語だけの行（`overRedactConflict`） | 代入の行（`overRedactAssign`） |
|---|---|---|---|---|
| `redactText` | 82 | 18 | 26 | 38 |
| 返却境界 | 42 | 18 | 10 | 14 |

- ファザー: 同じ条件（目印の行の前の行に閉じていない引用符があり、目印の行がインデント付きの語だけの行または引用符で始まる行）の消失を、`overRedactUnclosedQuote` として別に数える（終了コードに含めない）。条件から外れる消失は、従来どおり許容条件を満たさなければ `overRedact`（失敗）。
- §4.7 に、この裁定と条件を書き足した。

#### 閉じない引用の継続の裁定後の再検証

- `npm test` 全件 PASS（単体 2270 / 統合 597 / PoC ゲート 55）。`git diff --check origin/main` も通る。
- 差分ファジング（比較先 `0478823`）: `redactText` 200 万件・`--boundary` 60 万件で、leak / absLeak / idem / idemSub / marker / overRedact はすべて 0（終了コード 0）。許容する消失: 語だけの行 60 / 4、代入の行 56 / 2、**閉じない引用の継続（`overRedactUnclosedQuote`）0 / 0**（ファザーの生成する入力には、この形が現れない。網羅テストの 18 / 18 が、この形の件数の固定）。改善は 737,662 と 177,566（変更なし）。

### AO-027 独立レビュー R10（PR #63。head `c57f1b8`）

独立レビュー R10 は No-Go（HIGH 0 / MEDIUM 3 / LOW 2）。HIGH は R8 から 3 回続けて 0（base に対する漏れは、和集合の構造で防げている）。残る指摘は毎回「AO-027 自身が行をまたいで次の行を初回から取り込む」形の過剰な伏せで、形ごとに直しても収束しなかった。

| 指摘 | 内容 | 対応 |
|---|---|---|
| M1 | `password=ab_"c` + 改行 + `name="KEEP"`、`status "KEEP"` が、初回から次の行を取り込む | 裁定: 構造で止める（下の「裁定」） |
| M2 | `info: Bearer abc""` + 改行 + `    KEEP`、`ab"c` + 改行 + `KEEP` + 改行 + `MORE` | 同上 |
| M3 | 短い空白入り JWT（`eyAiYWxnIjoibm9uZSJ9.e30. ` 約 3 MB）の返却経路が 4.16 倍 | 下の「M3」 |
| L1 | 返却経路で `"renewkeyring.config.json"`・`renewkeyring.config.json:42`・`…json,` を伏せる。`dag-runner.ts:246` のコメントの「デコードする」が誤り | 拡張子の判定の前に末尾の句読点・引用符・`:行番号` を除いた。コメントと §4.7 の JWT の記述を直した。回帰テストを追加 |
| L2 | ファザーの許容の分類（(a)）が目印ごとでない | 目印ごとに判定（条件を満たさない目印が 1 つでもあれば `overRedact`） |

#### 裁定: AO-027 の範囲は行末を越えない

- AO-027 の範囲を、すべて**その値の行末（改行の手前）で切る**（`clipRangesToLineEnd`）。行をまたぐ値は、和集合に含まれる base main の範囲だけが扱う。これにより、初回から次の行が base より多く消えることは、構造上起きない。許容に残るのは (a)「1 回目の出力に目印が残り、base をかけると消える」形だけ（`overRedactConflict` / `overRedactAssign`。別々に数え続ける）。
- **(b)「閉じない引用の継続」の裁定（R9）は撤回**: 網羅テストの `unclosedQuoteContinuation` とファザーの `overRedactUnclosedQuote` を外した。
- AO-027 の範囲を行またぎに延ばす処理を外した: 折り返し継続行の延長（`extendMergedContinuation`・`extendWithContinuation`・`VALUE_CONTINUATION`・`SecretRange.cont`・`ValueExtender`・`allowsOwnContinuation`・`continuationFlag`・`followsKeySeparator`）、閉じない引用符・空の引用の継続（R1）、バックスラッシュ + 改行の行継続（値は行末で終える）、R7 の M2（語の途中のアポストロフィ）と R9 の M1（語の途中の引用符が代入の行をまたぐ区画）の特例。**行をまたぐ引用区画の読み取りは、読みの機構としては残っている**（値の範囲は `clipRangesToLineEnd` が行末で切るので、値の行より先は伏せない）。機構ごと外すかは、#64 の設計（行をまたぐ値の文法）で決める。
- ファザーの不変条件 `aoCrossesLine`（開発用の検査。失敗として数え、終了コードに含める）: AO-027 の規則だけの 1 回分（`redactAoPass`）の出力で、改行の数が変わらない（PEM は先頭で別に置換するので除く）。2 万 → 200 万件で 0。
- 絶対判定（`absLeak`）は、値の目印が部品の先頭の行より後の行にある部品（行をまたぐ値）を対象から外した（#64 で扱う。`leak` で base と比べる）。

#### 移管: #64（AO-029）の行をまたぐ値の入力一覧（92 入力）

R1 以降に AO-027 が行をまたいで伏せていた入力。いまは、**次の行以降は base main と同じ出力**（漏れは base と同じ）。**同じ行**は、92 入力のうち 43 件が base main と同じ出力、49 件が base main より多く伏せる（AO-027 の同じ行の読みが base より広いため。R11 の L1 で訂正）。（回帰入力は `tests/unit/redaction-multiline-deferred-fixtures.ts` に、base main の出力〔main と異なる入力は、この PR の出力。49 入力は同じ行の前半を base より多く伏せる〕として固定。`redaction-value-grammar.test.ts` の「#64」の節が検査する）。#64 で行をまたぐ値の文法を決めるとき、この一覧を正しい期待値（行をまたいで伏せる）に置き換える。

| 区分 | 件数 | 内容 |
|---|---|---|
| 改行による継続 | 1 | `password=one\` + 改行 + `twoCANARYZQ`（`key=value` の行継続） |
| 引用値の内側の語 | 9 | R4-2〜R4-7（`ApiKey` / `COOKIE` + `Proxy-Authorization` / `Cookie` + `BEARER` / `Cookie` + `Bearer` + タブ / 引用付きキー + `Authorization` / `eAuthorization` + 単一引用符 + エスケープ引用）、閉じ引用符の直前のバックスラッシュだけを覆う形、ヘッダー値の中の `Authorization` / `Proxy-Authorization` が閉じ引用符を覆う形（旧 main 比）の 3 件 |
| 独立レビュー R1 | 82 | 引用符を消費する形のあとの折り返し継続行（返却境界で語ごと伏せたあとも残さない）・引用符を消費する形のあと対のない引用符が残る形の 2 件、と、**キー（`secret":` / `"secret":` / `secret:` / `secret=`）× スキーム語（`Bearer` / `Basic` / `Token` / `bearer`）× 値（`token:""` / `ab"c`）× 継続行（LF・CRLF × 空白 2 つ・タブ）の組み合わせ 80 件**（`secret":bearer token:""` + 継続行など） |

- 失うもの: 行をまたぐ値の改善（base が漏らし、AO-027 が伏せていた形）。base より悪化はしない。ファジングの「改善」件数: 737,662 → 684,748（`redactText`。−7.2%）、177,566 → 162,102（返却境界。−8.7%）。
- #64 に親がコメントする（この一覧と、`redaction-multiline-deferred-fixtures.ts`・`redaction-next-line.test.ts` の許容の定義への参照）。

#### M3: 短い空白入り JWT の返却経路

- 再現（`perf-ratio-redaction.ts` に追加した `jwt-ws short`: `eyAiYWxnIjoibm9uZSJ9.e30. ` × 115,000 = 約 3 MB。base は検出しない）: 返却境界 base 65 ms / 現行 264 ms（4.04〜4.09 倍）、`redactText` 50 / 195 ms（3.9 倍）。
- 費用の内訳（返却境界。1 回目 182 ms + 2 回目 約 100 ms）: 1 回目 = base の返却境界 68 + AO-027 の収集 80（JWT の収集 24%・base64url のデコード 9%・キー値の走査 9%・キー判定 8%）+ 統合・置換 約 34、2 回目（1 回目の出力 `[REDACTED:JWT] …` を base と AO-027 でもう一度検査）= base 58 + AO-027 29 + 統合。base は何も検出しないので、その分だけが上乗せで、1 か所に集中しない。
- 削った処理: (1) AO-027 の JWT の収集を、JSON 空白入りの形（`eyA` / `ew[ko0]`）だけにした（`ey[IJKL]` は base の範囲が同じ判定で集める）。さらに、全文字の走査をやめ、候補の 3 文字（`eyA` / `ewk` / `ewo` / `ew0`）の位置へ正規表現で飛んで調べる（`collectWhitespaceJwtRanges`。旧実装と同じ範囲であることを 20 万入力で照合）。(2) base64url のデコードを、判定のたびの `Buffer` の生成から、使い回す領域への書き込みにした（`Buffer.from(…, 'base64url')` と同じ結果であることを 30 万入力で照合）。(3) 範囲の整列の比較を `indexOf` から位置の表引きへ。(4) すでに統合済みの範囲に含まれる語を、`word` として足さない。(5) 改行のない入力で、行末の切り詰めが全文を走査しない。
- 結果: 返却境界 247 ms / 63 ms = 3.92〜3.95 倍、`redactText` 178 / 48 = 3.75〜3.78 倍（ノイズの少ない測定。比の計測の 9 回の中央値は、この環境が混んだ回で `redactText` 3.42〜3.51 倍・返却境界 3.63〜3.96 倍）。**基準（base の 4.0 倍以内・2 乗でない・3 MB あたり 500 ms 未満）は満たすが、余裕は 0.05〜0.08 倍で小さい**（レビュアーの測定 4.16 倍に対して、この環境では 4.04〜4.09 倍だったものを下げた）。**縮めきれない分**: 2 回目の検査（1 回目の置換が文脈を作らないことの確認）は、取りこぼしを許容しない方針で省けず、base が何も検出しない形式では、検出と置換そのものが上乗せになる。#62 に記録する（R11 の再裁定で、この種の入力は比ではなく絶対条件で判定することになった）。

#### R10 後の検証

- `npm test` 全件 PASS（単体 2271 / 統合 597 / PoC ゲート 55）。`git diff --check origin/main` も通る。
- 差分ファジング（比較先 `0478823`）: `redactText` 200 万件・`--boundary` 60 万件で、leak / absLeak / idem / idemSub / marker / overRedact / aoCrossesLine は**すべて 0**（終了コード 0）。許容する消失は、語だけの行 60 / 4、代入の行 56 / 2（件数は R9 と同じ）。改善は 684,748 と 162,102。
- 網羅テスト（`redaction-next-line.test.ts`。1,092 入力）: base が残す 854 入力のうち、PR が失う入力は `redactText` 76（語だけの行 38 + 代入の行 38）、返却境界 28（14 + 14）。すべて「1 回目の出力に目印が残り、その出力に base をかけると消える」条件を満たす（満たさない入力は 0。閉じない引用の継続の区分は撤回）。
- 性能スイープ（スクリプト。194 秒）: 従来の 2,016 単位は最大 73 ms（返却境界 94 ms）、128 KiB の 1,333 形は最大 107 ms（返却境界 118 ms）。1000 ms 以上・2 乗傾向 0 件。
- 比の計測（`perf-ratio-redaction.ts`。終了コード 0）: 正常入力 1.47〜2.02 倍（`redactText`）・1.55〜1.86 倍（返却境界）、密な入力 2.29 / 2.31 倍（`redactText`）・2.06 / 1.23 倍（返却境界）、JSON 空白入りの JWT の密な入力 2.18 / 2.74 倍、短い形 3.42 / 3.63 倍（上限 4.0）。

### AO-027 独立レビュー R11（PR #63。head `7a1d94a`）

独立レビュー R11 は No-Go（HIGH 0 / MEDIUM 2 / LOW 3）。R10 の指定 7 例、JWT の最適化の同値性、固定点、移管 fixture（49 件の説明を含む）に問題はなかった。

| 指摘 | 内容 | 対応 |
|---|---|---|
| M1 | 値の開始位置が改行を越える: `password=` + U+3000 + 改行 + `name=KEEP`、`2token=` + 改行（LF・CRLF・CR）+ `name=KEEP` で、初回から次の行を `[REDACTED]` にする。`skipSpaceOrEscapedSpace` が改行を読み飛ばし、行末での切り詰めは範囲の開始の行を基準にするため防げない | 下の「M1」 |
| M2 | さらに短い JWT（`eyAiYSI6MX0.e30. ` × 3 MB）が 4.3〜4.6 倍 | 親の再裁定: 比ではなく絶対条件（2 乗にならない・3 MB あたり 1000 ms 未満）。下の「M2」 |
| L1 | §4.7 などの「92 入力は base と同じ出力」が不正確 | 43 件は同じ出力、49 件は同じ行を base より多く伏せる、次の行以降に差はない、に訂正（§4.7・dispatch.md の R10 節・`redaction-value-grammar.test.ts` の describe） |
| L2 | ファザーの複合入力は `keeps` が空で、目印ごとの判定が働かない | 複合入力にも `keeps` を渡した。許容と失敗が混在する入力の回帰テストを追加 |
| L3 | `redaction-returned-verdict.test.ts` のファイル名 2,000 件のテストが、全文を検査していない。古い関数名 `redactTextWithExtraRanges` がコメントに残る | 全文を `redactReturnedText` に渡し、出力が入力と一致することを検査。コメントを `redactComposed` の `collectExtra` に直した（base main の写しの `legacy-*.ts` は、base の名前のまま） |

#### M1: 値の開始位置はキーと同じ行に限る

- 原因: `skipSpaceOrEscapedSpace` が、実際の改行（LF・CR）を空白として読み飛ばし、`valueStart` が次の行に入る。`clipRangesToLineEnd` は範囲の開始の行で切るので、開始が次の行にあるとき（`password=` + 改行 + `name=KEEP` の値 `name=KEEP`）は防げない。
- 修正（裁定どおり）:
  1. 値の開始位置を探す空白の読み飛ばしは、**実際の改行（LF・CR）で止まる**。キーの後ろで値が空のまま行が終わるときは、AO-027 の範囲を作らず、base に任せる。JSON エスケープ空白（文字としての `\` + `n`）は、これまでどおり読み飛ばす。
  2. ヘッダー名の次の行から値が始まる形（`Authorization:` + 改行 + 値。折り返し）も、範囲を作らない（`collectAuthHeaderRanges`・インラインの Cookie・引用符で囲まれた Cookie の再読。内側のヘッダー〔`pushNestedHeaderRange`〕も、外側のヘッダーと別の行にあるときは作らない）。base main は伏せるので、base より悪化しない。
  3. **行末での切り詰めの基準を、範囲の開始ではなく「起点の行」に変えた**: `SecretRange.origin`（キーの区切り〔値の直前の、空白・改行を除く最初の文字〕・スキームの語・ヘッダー名の位置）を持たせ、起点の行の行末で切る。起点の行より後ろから始まる範囲は作らない（0 文字の範囲は取り除く。空の範囲を置換すると、伏せ字だけが挿入されるため）。
  4. ファザーの不変条件 `aoCrossesLine` を強めた: (1) AO-027 の規則だけの 1 回分で改行の数が変わらない、(2) **AO-027 の範囲が、起点の行より後ろから始まらない**（`countAoRangesOutsideOriginLine`。切り詰め前に数える。0 でなければならない）。変異（改行を読み飛ばす旧挙動に戻す）で、再現例の 4 入力すべてが 2 件の違反として検出されることを確認した。
  5. §4.7 の「キーは改行も読み飛ばす」を、行末を越えない裁定を優先する形に直した。
- 回帰テスト（`redaction-next-line.test.ts`）: 頭 13（`password=` / `password=` + U+3000 / `password:` + タブ / `2token=` / `2token=` + U+2003 / `api_key =` / `api_key` + U+3000 + `=` + U+3000 / `--password=` / `"password":` / `Bearer` / `Basic ` / `Cookie:` / `Authorization:`）× 改行 3（LF・CRLF・CR）× 次の行 4 の 156 入力で、AO-027 の範囲が起点の行の外から始まらず、AO-027 の 1 回分が次の行を残し、base が残すなら 1 回目の出力でも残す。再現例（U+3000 / `2token=` の LF・CRLF・CR）も明示。

#### M2: さらに短い JWT の絶対条件

- 再裁定: base が検出しない形式だけが密に並ぶ入力は、分母（base）がほぼ何もしないため、比は検出単位が短く密になるほど悪化し、基準として意味を持たない。**比ではなく絶対条件**（2 乗の傾向がない: 1.5 MB → 3 MB が 3.0 倍未満、3 MB あたり 1000 ms 未満）で判定する。それ以外（正常 2.5 倍・密 3.0 倍）の比は変えない。
- `perf-ratio-redaction.ts`: 種別 `new` を絶対条件に変え（比は参考として表示）、`eyAiYSI6MX0.e30. ` × 176,000（約 3 MB）を追加。`redaction-perf-sweep.test.ts`: 長い形・短い形・さらに短い形の 3 つの密な入力（3 MB）を、1000 ms 未満・伸び 2.4 倍未満で検査。§4.7 の性能基準を更新。
- 実測（9 回の中央値。base との比は参考）: 長い形 `redactText` 142 ms・返却境界 174 ms（比 2.49 / 2.66）、短い形 189 / 264 ms（3.28 / 3.59）、さらに短い形 245 / 353 ms（3.92 / 4.17）。伸びはいずれも 1.92〜1.96 倍。絶対条件を満たす。
- 安く削れる処理: 追加の最適化は入れていない（R10 の 5 件を除く）。

#### R11 後の検証

- `npm test` 全件 PASS（単体 2429 / 統合 597 / PoC ゲート 55）。`git diff --check origin/main` も通る。
- 比の計測（`perf-ratio-redaction.ts`。終了コード 0）: 正常入力 1.50〜1.93 倍（`redactText`）・1.55〜1.88 倍（返却境界）、密な入力 2.23 / 2.28 倍・2.06 / 1.32 倍、JWT 風のファイル名 1.89 / 1.68 倍。性能スイープ（スクリプト。159 秒）: 従来の 2,016 単位は最大 41 ms（返却境界 47 ms）、128 KiB の 1,333 形は最大 95 ms（返却境界 109 ms）。1000 ms 以上・2 乗傾向 0 件。
- 差分ファジング（比較先 `0478823`。複合入力にも目印を渡し、起点の行の不変条件を強めたあと）: `redactText` 200 万件・`--boundary` 60 万件で、leak / absLeak / idem / idemSub / marker / **overRedact / aoCrossesLine はすべて 0**（終了コード 0）。許容する消失: 語だけの行 170 / 14、代入の行 227 / 18（複合入力に目印を渡したため、R10 の 60 / 4・56 / 2 から増えた。すべて「1 回目に残り、base をかけると消える」条件を満たす）、**行の結合（`overRedactLineJoined`）2 / 0**。改善は 682,964 と 161,620。
- 強めた不変条件が、途中で 2 つの取りこぼしを見つけた（どちらも修正済み）: (1) 外側のヘッダー（`Cookie:"` 等）の値が複数行のとき、次の行にある内側のヘッダー名（`Authorization:`）の値の範囲が、起点（外側のヘッダー）の行の外から始まっていた → 別の行の内側のヘッダーは範囲を作らない（200 万件で 4,462 件 → 0）。(2) 1 回目の出力が、行をまたぐ置換で行を結合する形（下）。
- **行の結合（条件 (c)。`overRedactLineJoined`。許容する形として、別に数える。R12 で親が承認済み）**: 200 万件に 2 件。例: `password="""BEARER "\"` + CRLF + `'CANARYcZQ'` + LF + `Bearer ""` + CRLF + TAB + `"KEEPda`（複合入力）。base main 自身が、複数行の範囲を 1 つの伏せ字に置き換えるので、出力で `KEEPda` が伏せ字と同じ行（`password="[REDACTED]""BEARER "[REDACTED]"KEEPda`）になる。この実装の 1 回目の出力も同じ形（`password="[REDACTED]"KEEPda`）で `KEEPda` は残るが、2 回目の AO-027 が、同じ行に連結した語（`"[REDACTED]"KEEPda`。引用区画に未引用の語が続く値）として読んで伏せる。許容条件（1 回目に残り、その出力に base をかけると消える）は満たさない（base は 1 回目の出力の `KEEPda` を残す）。機械的な条件: 「1 回目の出力に目印が残り、比較元（base）の出力が、目印を `[REDACTED]` と同じ行に置く」。これを別の許容（`overRedactLineJoined`。終了コードに含めない）として数えた。構造では防げない（base の複数行の置換が行を結合したあとの、2 回目以降の読み）。

#### R11 後の訂正（親の裁定の訂正。CI の揺れ）

- `1e9d330` と `68bb90c` で、PR の CI の Compatibility (Windows / Node 24) が `redaction-perf-sweep.test.ts` の「密な JSON 空白入りの JWT」のテストで失敗した（`redactReturnedText "eyAiYSI6MX0.e30. "` が 1.5 MB で 250 ms・3 MB で 613 ms〔2.45 倍〕、`redactText "eyAiYWxnIjoiSFMyNTYifQ.e"` が 136 ms・341 ms〔2.5 倍〕。絶対条件の 1000 ms 未満は満たしていた）。共有ランナーでは GC やキャッシュの揺れで、線形でも伸びが 2.5 倍前後まで揺れる。
- **親の裁定の訂正**: 伸びの上限を 2.4 倍から **3.0 倍**に緩める。入力を倍にしたとき、線形なら 2 倍、2 乗なら 4 倍なので、3.0 倍でも 2 乗の傾向は確実に検出できる。テストは、上限を超えたら 3 回ずつ最大 2 回測り直し、各サイズの最小値で判定する仕組みを併用する（2 乗なら、最小値でも伸びは約 4 倍のまま）。`perf-ratio-redaction.ts` の上限、§4.7 の性能基準（「1.5 MB → 3 MB が 3.0 倍未満」）も合わせて直した。

### AO-027 独立レビュー R12（PR #63。head `365996c`）

独立レビュー R12 は No-Go（HIGH 0 / MEDIUM 3 / LOW 2）。R11 の再現例、起点の行での切り詰め（追加の 378 入力で、初回に次の行が消えたものは 0 件）、base の再現、#64 への移管、条件 (c)（行の結合）の本体に問題はなかった。条件 (c) は親が承認済み。

| 指摘 | 内容 | 対応 |
|---|---|---|
| M1 | 折り返しヘッダー（`Authorization:` + 改行 + 空白）が並ぶと 2 乗時間（`Authorization:\n ` × N + `"sample"`。32 → 64 KiB で 3.97 倍・64 KiB で 301 ms。base は 5 ms） | 下の「M1」 |
| M2 | `Basic x\n` を 3 MB 分並べると返却経路が 1062〜1181 ms（base は検出しない。伸びは線形） | 下の「M2」 |
| M3 | ファザーの `followsSecretOnSameLine` が `lastIndexOf('\n')` だけで行境界を見るので、単独の CR の後ろの目印を同じ行として除外する | 下の「M3」 |
| L1 | 承認済みの条件 (c) の記録。dispatch.md の「親の判断が必要」 | §4.7 に (a)・(c) の 2 条件を明記。dispatch.md の該当の「親の判断が必要」「親が判断する」を削除（(c) は R12 で承認済みと記録） |
| L2 | `perf-ratio-redaction.ts` の古いコメント（4.0 倍以内・500 ms 未満） | 現在の絶対条件（1.5 MB → 3 MB の伸びが 3.0 倍未満・3 MB あたり 1000 ms 未満）に直した |

#### M1: 折り返しヘッダーの 2 乗時間

- 原因: `collectAuthHeaderRanges` が、`Authorization:` + 改行 + 空白（折り返し）の match のたびに、`headerValueRange` で折り返しの連なりの終端まで走査してから、値の開始位置が別の行（R11 で範囲を作らないことにした形）と分かり、`lastIndex` を `m.index + 1` に戻していた。折り返しが N 個並ぶと、全体を N 回走査する。
- 修正: **値の開始位置が別の行になること（match の折り返し部分が空でない）を、走査の前に判定**して、走査せずに次へ進む（`foldPart !== ''` なら `continue`。範囲は作らず base に任せる点は R11 と同じ）。
- 結果（`Authorization:\n ` × N + `sample`。`redactText` / 返却境界 / base（ms））: 32 KiB 18 / 9 / 5、64 KiB 9 / 10 / 5、128 KiB 12 / 13 / 10。`Authorization:\r\n\t`・`Cookie:\n `・`Proxy-Authorization:\n  `・`Authorization: \n ` も 128 KiB で 11〜43 ms（線形）。
- 検査: 性能スイープに、ヘッダーの折り返しの反復（頭 8 × 折り返し 6 × 末尾 5 = 240 形。スイープ全体で 128 KiB の形が 1,333 → 1,573 形になった。代表は 4 分の 1）を追加（生成器が、ヘッダーの折り返しの反復を網羅していなかった点を補った）。性能テスト（`redaction-perf-sweep.test.ts`）に、5 つの形（`Authorization:` の LF・CRLF + タブ、`Proxy-Authorization:`、`Cookie:`、`Set-Cookie:`）の 64 / 128 KiB のテストを追加。修正を外す変異で、このテストが落ちる。

#### M2: 短い Basic / Bearer / Token の値が密に並ぶ入力

- 再現: `Basic x\n` × 375,000（3 MB）。base は検出せず（`redactText` 128 ms・返却境界 168 ms）、現行は全行を `Basic [REDACTED]` にして、返却境界 1054 ms（伸びは線形）。費用の内訳（CPU プロファイル。フラット）: 1 回目の出力が 6.4 MB に増える（`x` → `[REDACTED]`）ので、2 回目の検査（base 261 ms + AO-027 189 ms + 統合）が 1 回目と同じ程度かかる。GC 約 10%、AO-027 の認証スキームの収集 約 20%（走査と範囲の生成）、`pushRange` 約 13%、統合・切り詰め 約 6%。
- 削った処理: (1) **語の切り出し**: 返却境界の 2 つの語の収集（base 側・AO-027 側）が、`matchAll(/\S+/g)` の一致オブジェクトを語ごとに作っていたのを、文字の走査に（`isRegexSpaceCode`。`/\s/` と全コード単位で一致することをテストで確認）。(2) **短い英数字だけの語**（15 文字以下）は、秘密値にならないので、切り出しと判定の表の検索を省く（`isShortAlnumWord`。10 万個の乱数の語で `hasEmbeddedSecret` が偽であることをテストで確認）。(3) **すでに伏せ字だけの値**（2 回目の `Basic [REDACTED]`）は、値を読まずに終端を決める。(4) `pushRange` の末尾の空の引用の除去が、末尾が引用符でない値でも、表（`WeakMap`）を引いていたのを、末尾が引用符のときだけにした（旧実装と同じ結果であることを、30 万のランダムな入力で再確認）。(5)（試して戻した）認証スキームの収集を、語ごとのオブジェクトから数値配列にする案は、かえって遅くなった（AO-027 のみの 1 回分が 291 → 398 ms）ので採らなかった。
- 結果（9 回の中央値。`perf-ratio-redaction.ts`）: 返却境界 `Basic x` 899 ms / `Bearer a` 820 ms / `Token b` 922 ms、`redactText` 761 / 695 / 766 ms（3 MB あたり）。**1000 ms 未満（合意済みの絶対条件）。伸びは 2.0〜2.2 倍**（上限 3.0 倍）。余裕は約 8%（最悪の `Token b` 返却境界）で、レビュアーの環境では、これより遅い可能性がある（修正前は、手元 1054 ms に対して、レビュアー 1062〜1181 ms）。比は 5.8〜6.3 倍（参考。分母の base がほぼ何もしない）。
- `perf-ratio-redaction.ts` の「base が検出しない形式」の種別（`new`）を、JWT 以外（短い `Basic` / `Bearer` / `Token` の値）にも広げた。性能テストにも、同じ 3 入力を追加した（テストは他のテストと並列に走るので、絶対上限は 2000 ms。3 MB あたり 1000 ms 未満の判定は、逐次に走る `perf-ratio-redaction.ts` で行う）。
- 縮めきれない分: 1 回目で値が長くなる（`x` → `[REDACTED]`）形式では、2 回目の検査の入力が 2 倍になる。2 回目の検査は、取りこぼしを許容しない方針で省けない。#62 に記録する。

#### M3: ファザーの行境界

- 原因: `followsSecretOnSameLine` が、目印の直前の行境界を `lastIndexOf('\n')` だけで求め、単独の CR（`\r`）の後ろの目印を、同じ行にある（伏せすぎの判定から除外してよい）とみなしていた。
- 修正: CR と LF の両方から求める。ファザーの「伏せすぎ」の分類（`followsSecretOnSameLine`・`classifyLostKeeps`）を `scripts/fuzz-classify.ts` に切り出し、**単体テストで確かめられるようにした**（`tests/unit/redaction-fuzz-classify.test.ts`: LF・CRLF・単独の CR の同じ行の判定、語だけの行・代入の行の分類、初回から消す形〔変異: 1 回目の出力に目印がない〕が失敗になること、目印ごとの分類〔許容と失敗が混在する入力〕）。再現入力 `password="CANARYaZQ Bearer ""` + CR + `"KEEPda` は、別の行として判定される。
- 行境界の判定の確認（ほかの箇所）: ファザーの `valueOnLaterLine`・`aoCrossesLine` の改行の数・行の結合の判定（`split(/\r\n|\n|\r/)`）、分類の正規表現（`[REDACTED]` + 行境界 + 空白 + 目印 + 行末。`\r\n|\n|\r`）、網羅テストの `CONFLICT_SHAPE` を、すべて LF・CRLF・単独の CR に対応させた。**単独の CR の扱い（R13 の L1 で訂正）**: base main は、単独の CR を、折り返し継続行の改行（`[REDACTED]` + 改行 + 空白で始まる行）として扱わない。このため、**語だけの行・代入の行の条件 (a) に当たる消失は、LF・CRLF だけ**（`Bearer abc"z"` + CR + `    KEEPaa` は、base も PR も次の行を残す）。ただし、**単独の CR の後ろの行も、条件 (c)（行の結合）で消えることがある**: 例 `password="CANARYaZQ Bearer ""` + CR + `"KEEPda`（base main の出力 `password="[REDACTED]"KEEPda` は、複数行の範囲を 1 つの伏せ字にして行を結合し、目印を伏せ字と同じ行に置く。この実装の 2 回目が、結合した行の連結した語として伏せる。`overRedactLineJoined`）。

#### R12 後の検証

- `npm test` 全件 PASS（単体 2440 / 統合 597 / PoC ゲート 55）。`git diff --check origin/main` も通る。
- 差分ファジング（比較先 `0478823`）: `redactText` 200 万件・`--boundary` 60 万件で、leak / absLeak / idem / idemSub / marker / **overRedact / aoCrossesLine はすべて 0**（終了コード 0）。許容する消失: 語だけの行 170 / 14、代入の行 227 / 18、行の結合 2 / 0（R11 と同じ件数。目印の判定を CR・LF の両方にしても変わらない）。改善は 682,964 と 161,620。
- 性能スイープ（スクリプト。179 秒）: 従来の 2,016 単位は最大 36 ms（返却境界 43 ms）、128 KiB の 1,573 形は最大 101 ms（返却境界 92 ms）。1000 ms 以上・2 乗傾向 0 件。
- 比の計測（`perf-ratio-redaction.ts`。終了コード 0）: 正常入力 1.49〜1.85 倍（`redactText`）・1.55〜1.74 倍（返却境界）、密な入力 2.29 / 2.05 倍・1.95 / 1.30 倍。base が検出しない形式は絶対条件で判定（上の M2 と R11 の表。3 MB あたり 193〜922 ms、伸び 1.94〜2.19 倍）。

#### R12 後の訂正（CI の揺れ）

- dispatch（3-OS）の CI の Verify (Linux) で、`redaction-perf-sweep.test.ts` の「base が検出しない形式が密に並ぶ入力」のテストが落ちた（`redactReturnedText "Token b\n"` が 2002 ms。絶対上限を 2 倍の 2000 ms にしていた。PR の CI は success）。共有ランナーは手元の約 2 倍遅く、テストは並列に走る。
- 訂正: テストの絶対上限を、破局的な遅さ（2 乗なら数十秒）を捕まえる 5 倍（5000 ms）にした。**3 MB あたり 1000 ms 未満の判定は、手元で逐次に走る `perf-ratio-redaction.ts` が行い**（合意済みの絶対条件）、**2 乗の傾向は、テストの伸び（1.5 MB → 3 MB が 3.0 倍未満。測り直して各サイズの最小値で判定）が捕まえる**。

### AO-027 独立レビュー R13（PR #63。head `8b1f309`）

独立レビュー R13 は No-Go（HIGH 0 / MEDIUM 1 / LOW 2）。R12 の M1〜M3、M2 の最適化の同値性（1,764 入力で差 0）、base の一致、安定性に問題はなかった。No-Go の理由は、性能の判定の信頼性だけ。製品コード（`src/`）は変えていない。

| 指摘 | 内容 | 対応 |
|---|---|---|
| M1 | perf-ratio の返却経路の比較元（`legacyRedactReturnedTracked`）に、R12 の最適化（短い英数字の判定の省略・語の切り出し）と範囲の記録の費用が入っていて、実際の base と一致しない | 比較元を `0478823` の元の処理にした（下の「M1」） |
| L1 | dispatch.md の「単独の CR の後ろの行は消さない」は、条件 (c) で消える場合があり不正確。§4.7 に条件 (a) だけを許容する旧説明が残っていないか | 両文書を、許容は (a) と (c)・目印ごとに判定、に統一（下の「L1」） |
| L2 | 長い空白入り JWT だけ、2.97 → 5.94 MB で計測して 3 MB に換算していた | 規定どおり 1.5 → 3 MB（繰り返しを半分に）で計測 |

#### M1: perf-ratio の比較元

- 比較元を、`0478823` の元の処理に差し替えた。`scripts/perf-base/base-redact.ts`（`git show 0478823:src/core/redaction/redact.ts` を**改変せずに**写した。import の相対パスだけ、置き場に合わせて直した）と、`scripts/perf-base/base-returned.ts`（`git show 0478823:src/core/orchestrator/dag-runner.ts` の `UNBOUNDED_FORMS` から `redactReturnedText` までを**改変せずに**写した。import だけ `./base-redact.ts` から読む形にした）。ファイル冒頭に、写したこととコミットを書いた。配布衛生テスト（`distribution-hygiene.test.ts`）は通る。`scripts/perf-ratio-redaction.ts` は、`redactText` と返却処理の両方で、この写しを比較元にする（範囲の記録も R12 の最適化も入っていない）。
- 新しいテスト（`tests/unit/redaction-perf-base.test.ts`）: 写した base の出力が、追跡版（`legacy-redact.ts` の `redactText`・`legacy-returned.ts` の `legacyRedactReturnedTracked`）の出力と一致することを、既存の回帰入力（文法・目印・キー + スキーム + 継続行・CLI・行をまたぐ値の移管入力）と、頭 10 × 値 12 × 次の行 5 × 改行 3 の行列 1,800 入力、複合入力で確かめる（2 つの経路とも）。これにより、R12 の最適化（短い英数字の語の省略・語の切り出し）が出力を変えていないことも、追跡版を通して確認できる。
- 新しい比較元で perf-ratio を測り直した（9 回の中央値。終了コード 0。全種別が基準内）:

| 種別 | 入力 | `redactText` | 返却境界 |
|---|---|---|---|
| 正常（2.5 倍以内） | ファイル名 1k / 5k / 20k × 12 行 | 2.29（1 ms 台で、ノイズ）/ 1.80 / 1.61 | 1.63 / 1.65 / 1.66 |
| 正常 | JWT / 混在 / 文章 / `key=value` | 1.62 / 1.50 / 1.63 / 1.81 | 1.74 / 1.53 / 1.36 / 1.85 |
| 密（3.0 倍以内） | `token=` + `password:` + スキーム / `token=` 連番 35 万行 | 2.21 / 2.08 | 2.09 / 1.34 |
| base が検出しない形式（絶対条件: 1.5 → 3 MB の伸び 3.0 倍未満・3 MB あたり 1000 ms 未満） | JSON 空白入り JWT（長い形・短い形・さらに短い形） | 141 / 195 / 253 ms、伸び 1.97〜1.99 | 190 / 277 / 364 ms、伸び 1.95〜2.06 |
| 同上 | 短い `Basic x` / `Bearer a` / `Token b` | 739 / 681 / 737 ms、伸び 1.97〜2.05 | 880 / 825 / 897 ms、伸び 1.99〜2.09 |
| 参考 | JWT 風のファイル名 | 1.85 | 1.68 |

- 返却経路の比較元を元の処理にしても、正常入力（1〜3 ms 台でノイズの大きいファイル名 1k 行の 2.29 倍を除いて最大 1.85 倍。1k 行も基準の 2.5 倍以内）・密な入力（最大 2.21 倍）の比は、基準内（旧比較元とほぼ同じ）。base が検出しない形式の絶対条件は、変わらず満たす（最悪 897 ms）。

#### L1: 単独の CR と条件 (c)

- R12 の M3 の記述「単独の CR の後ろの次の行は、この実装も消さない（許容する消失は LF・CRLF のみ）」は、条件 (a) についてだけ正しい。**条件 (c)（行の結合）では、単独の CR の後ろの行も消える**: 例 `password="CANARYaZQ Bearer ""` + CR + `"KEEPda` は、base main の出力 `password="[REDACTED]"KEEPda`（複数行の範囲を 1 つの伏せ字にして行を結合し、目印を伏せ字と同じ行に置く）に対し、この実装の 2 回目が、結合した行の連結した語として伏せる（`overRedactLineJoined`）。上の例を、`classifyLostKeeps` で `overRedactLineJoined` に分類されることを確認した。
- 直した記述: dispatch.md の R12 節（行境界の確認の項）に、単独の CR の扱い（(a) は LF・CRLF だけ、(c) は単独の CR の後ろでも起きる）を書いた。AO-004 §4.7（値の文法の項）: 「許容に残るのは (1 回目に残り、base をかけると消える形)」だけ、という旧説明を、「(a) と (c) の 2 つだけ。目印ごとに判定する」に直し、「許容する次の行の消失の定義」に (a)・(c) の 2 条件と、(a) は LF・CRLF だけ・(c) は単独の CR の後ろでも起きうることを明記した。

#### R13 後の検証

- `npm test` 全件 PASS（単体 2443 / 統合 597 / PoC ゲート 55）。`git diff --check origin/main` も通る。製品コード（`src/`）の変更なし（差分ファジング・性能スイープの再実行は不要。最後の測定は R12 の記録）。

### AO-027 独立レビュー R14（Codex GPT-6.3-astra high、head d9cb1d7）

- 判定: **Go**（HIGH 0 / MEDIUM 0 / LOW 3）。`8b1f309..d9cb1d7` の `src/` 差分は空、`scripts/perf-base/` は `0478823` の該当部分と出典コメント・import 以外で差分 0、perf-ratio は全 32 ケース合格（短い Basic / Bearer / Token の混在も 3 MB あたり返却境界 880 ms、伸び 1.95 倍）、差分ファジング両経路各 3 万件で全分類 0。
- L1（通常経路のテストが追跡関数を直接検査していない）: `redaction-perf-base.test.ts` に `legacyRedactTracked(input).output` との直接比較を追加した（親が対応）。
- L2（テストコメントの単独 CR の旧説明）: `redaction-fuzz-classify.test.ts` のコメントを、(a) は LF・CRLF のみ、(c) は単独の CR の後ろでも起きる、に直した（親が対応）。
- L3（R13 の性能要約の最大値）: 上の R13 節の要約に、ファイル名 1k 行の 2.29 倍を除いた最大値であることを明記した（親が対応）。

## AO-028（Issue #62）伏せ字処理の性能 実装・検証記録（2026-12-20）

- ブランチ `perf/ao-028-redaction-performance`（`3771d77` = PR #63〔AO-027〕のマージ直後から）。比較の基準は 2 つ: 出力の比較元は `3771d77`（最適化の前の実装。出力を 1 文字も変えない）、性能の比較元は `0478823` の元の処理（`scripts/perf-base/`）。測定はすべてこの環境（Linux・Node 24）の手元。実 LLM・認証・契約使用量は使っていない（合成入力のみ）。
- 実装は親の指示で、サブエージェント（Sonnet 5.5）が行った。**独立レビューは親が実施する**（この節は実装時の記録で、レビューの結果は未記載）。

### 現状の測定（`3771d77`。Issue の受入条件のうち、#63 で満たしたものの確認）

| 項目 | 測定（最適化の前） | 判定 |
|---|---|---|
| R8-1 秘密キーの代入が密な入力（`redactText`・4.5 MB。base の元の処理との比） | `token=` + 連番 1.9〜2.7 倍（5 回の中央値 2.5 倍前後で揺れる）、`token=a\n` 2.1〜2.4 倍、`token: ` + 連番 1.9〜2.3 倍。混在の密な入力（perf-ratio の `dense`）2.17 / 2.02 倍 | 受入条件の 2.5 倍以内を**安定して満たさない**（揺れで超える。目標の 2.0 倍には届かない） |
| R8-2 異なるファイル名（`src/core/fileNNNNNN.ts`・4.5 MB・返却境界） | base（`0478823` の元の処理）10.4 秒、**`3771d77` は 17.4 秒（1.65 倍遅い）**。1 MB で 2.3 秒 → 3.8 秒 | **未達**。「#63 で main の写しより速くなった可能性」は外れた（AO-027 の語の判定が、base の判定に AO-027 の接尾辞の検査を重ねるため、base より遅くなっていた）。数秒以内に届かない |
| 短い `Basic x` / `Bearer a` / `Token b` の密な入力（3 MB） | `redactText` 749 / 705 / 785 ms・返却境界 903 / 818 / 905 ms（伸びは線形） | 1000 ms 未満は満たすが、目標の 600 ms 未満には届かない |
| JSON 空白入りの JWT の密な入力（3 MB） | `redactText` 141〜259 ms・返却境界 189〜350 ms | 満たす（600 ms 未満・線形） |

### 費用の内訳（`scripts/perf-stages-redaction.ts`。5 回の中央値。ms。**例外: 異なるファイル名 4.5 MB の返却境界（base の元の処理・全体・語の判定）は、1 回が約 10 秒かかるので 1 回の測定**。同じ入力の `redactText` の段階は 5 回の中央値）

公開している関数を段階ごとに単独で実行して、差から求めた（内部の関数は書き換えていない）。「base の 1 回目」は `legacyRedactTracked` の全体から固定点の確認を引いたもの。AO-027 の収集は `countAoRangesOutsideOriginLine`（範囲の収集 + 行末での切り詰め）。「二重に作られる範囲の統合ほか」は、1 回分（`redactTextPass`）から base の全体と AO-027 の収集（1 回目）を引いたもの。

| 入力（`redactText`） | base の元の処理 | 全体 | base の 1 回目 | base の固定点の確認 | AO-027 の収集（1 回目） | 統合・置換 | 2 回目以降の反復（AO-027 の走査） |
|---|---|---|---|---|---|---|---|
| `token=` + 連番（4.5 MB）最適化前 | 521 | 1364 | 363 | 227 | 397 | 188 | 189 |
| 同 最適化後 | 530 | 866 | 306 | 128 | 198 | 91 | 143 |
| `token=a`（4.5 MB）最適化前 | 830 | 1847 | 695 | 369 | 369 | 143 | 271 |
| 同 最適化後 | 817 | 1272 | 450 | 184 | 236 | 201 | 200 |
| `token: ` + 連番（4.5 MB）最適化前 | 718 | 1526 | 500 | 275 | 391 | 164 | 197 |
| 同 最適化後 | 694 | 991 | 328 | 192 | 171 | 134 | 166 |
| `Basic x`（3 MB）最適化前 | 117 | 745 | 0 | 119 | 162 | 75 | 388 |
| 同 最適化後 | 120 | 340 | 0 | 42 | 99 | 64 | 135 |
| `Token b`（3 MB）最適化前 | 116 | 746 | 0 | 119 | 171 | 93 | 363 |
| 同 最適化後 | 121 | 365 | 0 | 37 | 111 | 60 | 158 |

返却境界（`redactReturnedText`）:

| 入力 | base の元の処理 | 全体（最適化前 → 後） | 語の判定（接尾辞の検査を含む） | 接尾辞をすべて検査する場合 |
|---|---|---|---|---|
| 異なるファイル名 4.5 MB（19.5 万語） | 10,536〜10,770 | 17,393 → 1,355 | 16,694 → 976 | 17,653 → 5,683（R1 の L3 で、判定の構成を同じにして省く判定の有無だけを切り替えた値。最適化前の 17,653 は省く判定がなく、`dag-runner.ts` の判定で測った値） |
| `token=` + 連番 4.5 MB | 2,677 | 3,606 → 2,329 | 1,938 → 1,110（34.5 万語） | 3,568 → 2,291 |
| `token=a` 4.5 MB | 841 | 1,877 → 1,175 | 1 語（`token=a`。計測上 0 ms） | — |
| `Basic x` 3 MB | 167 | 887 → 458 | 0 語（短い英数字だけ。計測上 0 ms） | — |
| `Token b` 3 MB | 164 | 899 → 456 | 0 語（短い英数字だけ。計測上 0 ms） | — |

読み取れること:
- **R8-2 の主因は接尾辞の検査**（最適化前の返却境界の 4.5 MB で、語の判定が 16.7 秒 / 17.4 秒＝96%。接尾辞をすべて検査すると語ごとに最大 22 回の `redactText` を base と AO-027 の両方で呼ぶ）。
- 密な代入の `redactText` は、固定点の確認（base の 2 回目 + AO-027 の 2 回目）が全体の約 35〜40%、AO-027 の収集（1 回目）が約 20〜30%。**キー・値の走査が base と AO-027 に 1 回ずつあり、それぞれ値の先頭から続ける 2 回目の走査も行う**ことが、収集の費用の約半分を占めていた（CPU プロファイル）。
- 短い `Basic` / `Token` の入力は、1 回目で値が長くなる（`x` → `[REDACTED]`）ので、2 回目の検査の入力が 2 倍になり、base の 1 回目が何も検出しない分、AO-027 の収集と 2 回目の走査だけが上乗せになる。ヘッダー・Cookie・キー・値・コマンドライン引数の収集は、入力に `:` も `=` も `-` もなくても全体を走査していた。

### 最適化（出力は 1 文字も変えない）

詳細な根拠は AO-004 §4.7「AO-028」。要約:

1. **値の先頭から続ける走査（キー・値の 2 回目の走査）を、省ける入力で省く**（`isInertValueRegion`。base 側 `legacy-redact.ts`・AO-027 側 `redact.ts`）。1 回目の走査が読んだ値の領域のどこにも、その走査でだけ見つかる範囲がない（バックスラッシュ・引用符つきのキーの候補・秘密キーの語がなく、領域の外へはみ出す語がない）ときは、2 回目の走査は同じ範囲を重ねて追加するだけなので、走査せずに同じ範囲（同じ順序・同じ内容の別のオブジェクト）を足す。AO-027 側は、読みの費用の上限（走査の間で共有する）と読みの再利用の状態も同じにするため、1 回目の走査が呼んだ `reader.read` を同じ順に呼び直す。上限に近い入力（残りが読みの費用の合計以下）では省かない。
2. **規則が必ず要する文字がない入力で、その規則の収集を省く**: ヘッダー・Cookie は `:`、キーと値は `:` か `=`、コマンドライン引数は `-`。引用符の位置の事実の走査は、base と AO-027 で同じ入力に 1 回だけ（`legacyRedactTracked` の `firstFacts`）。JWT の収集は、`ey[IJKL]` がない入力で省く。
3. **返却境界の語の接尾辞の検査を、検査しても変わらないと確かめられる接尾辞に限って省く**（`lastSuffixToScan`）: 語の末尾側の、英数字と `/ . - _` だけの部分に、既知のトークンの接頭辞・JWT のヘッダー（`ey` `ew`）・ホームパスの語がなければ、その中から始まる接尾辞は、どの規則も要する文字・語を含まないので変わらない。**検査する接尾辞の候補の位置を絞る**（受入条件）。検査するのは、**最後の対象の記号（英数字と `/ . - _` 以外の文字）の位置、または最後の接頭辞・語の開始位置までに始まる接尾辞**（それより後ろから始まる接尾辞だけを省く）。記号も接頭辞・語もない語は、接尾辞を 1 つも検査しない。語全体の検査・UNBOUNDED の形式・キー名の検査は先に行うまま。
4. **割り当ての削減**: 認証スキームの語を、一致オブジェクトを作らずに探す（`schemeWordLengthAt`）・スキームの一致を配列に貯めず、値の位置に次のスキームが続く連なりだけ配列にする・値の位置の語を数値で比べる・伏せ字の位置を `indexOf` で探す（`existingMarkerSpans`。範囲がなければ探さない）・秘密キーの語の判定を直前の 2 語で使い回す・秘密キーになりえない語（英字が 3 文字未満）の判定をしない（`mightBeSensitiveKey`。数字だけの値が表を膨らませていた）・範囲がすでに整列していれば整列しない・語を足さなかったときは統合をやり直さない・行末の探索を前回の位置から進める・語の切り出しを 1 回の走査にして、短い英数字だけの語を判定に回さない（`collectWordRanges`）。

### 出力の同値性の検証

- **単体**（`tests/unit/redaction-perf-equivalence.test.ts`。16 件〔R1 で 15 → 16〕）: 最適化した部品ごとに、元の定義（正規表現・省かない手順）と同じ結果になることを、無作為な入力（再現できる乱数列）で確かめる。スキームの語の探索を元の 2 つの正規表現と各 20 万件、空白の判定を全コード単位、未引用の値の終端を元の正規表現と 10 万件、伏せ字の位置を `EXISTING_MARKER` と 20 万件、秘密キーの必要条件を 20 万語、**値の先頭から続ける走査を省く最適化の有無で、範囲（順序・内容）と読みの費用の残りが一致すること**を base 側・AO-027 側で各 20 万件（費用の上限に近い入力を含む）、行末の探索を先頭からの二分探索と 5 万配列、**接尾辞の検査を省く最適化の有無で、語の判定が一致すること**を 4 万語（既知のトークンの接頭辞・JWT・ホームパス・記号・空白・Unicode を含む。30 万語の確認も実施。71 秒）。変異で、テストが落ちることを確認した（`isInertValueRegion` が領域の語の秘密キー判定を外す → 2 件、`lastSuffixToScan` が `sk-` を対象から外す → 2 件、接尾辞の検査を省く判定を既定で外す → `redaction-perf-ao028.test.ts` の異なるパスの返却境界が落ちる）。
- **既存の回帰入力・網羅テスト**: `redaction*.test.ts`・`failover-and-dag-runner.test.ts` など（1,325 件）が全件 PASS。
- **差分ファジング（最適化の前後の出力の比較）**: `node scripts/fuzz-redaction-vs-main.ts --same-as 3771d77`（構造化した入力と、記号・キー名・スキームの語・引用符・バックスラッシュ・改行を無作為に並べた入力を半分ずつ。**両経路**の出力を文字列として比較）。seed 201〜212 × 10 万件 = **120 万件（両経路で 240 万回の比較）で差 0**（最終のコードで実施。実行は約 3 分 20 秒 × 12 並列）。開発中の seed 1〜13・101〜106 の実行も、すべて差 0。
- **差分ファジング（`0478823` との比較。AO-027 のレビューと同じ基準）**: `redactText` 200 万件（seed 301〜310 × 20 万件）・`--boundary` 60 万件（seed 401〜404 × 15 万件）で、**leak / absLeak / idem / idemSub / marker / overRedact / aoCrossesLine はすべて 0**（終了コード 0）。許容する消失（`overRedactConflict` / `overRedactAssign` / `overRedactLineJoined`）の件数は、最適化の前後で出力が一致するため、AO-027 の記録と同じ分類・同じ傾向（`redactText` 合計 130 / 224 / 4、`--boundary` 17 / 17 / 0。seed が異なるので件数は AO-027 の記録と一致しない）。改善（比較元では値が残る）は 68,000 件前後 / 20 万件。

### 測定結果（最適化後。`scripts/perf-ratio-redaction.ts`・9 回の中央値。終了コード 0。**例外: 異なるファイル名 4.5 MB は、base の返却境界が約 10 秒かかるので 3 回の中央値**）

| 種別 | 入力 | `redactText` | 返却境界 |
|---|---|---|---|
| 正常（2.5 倍以内） | ファイル名 1k / 5k / 20k × 12 行 | 0.24 / 0.28 / 0.54 | 0.17 / 0.15 / 0.32 |
| 正常 | JWT / 混在 / 文章 / `key=value` | 1.13 / 1.47 / 0.58 / 1.31 | 1.48 / 1.69 / 0.78 / 1.67 |
| 正常 | JWT 風のファイル名 6 万行 | 0.47 | 0.34（base 5.4 秒 → 1.9 秒） |
| 異なる語（返却境界は base 以下・5000 ms 未満） | 異なるファイル名 4.5 MB | 0.28 | **0.13（10.4 秒 → 1.37 秒）** |
| 密（2.5 倍以内） | 連番入りの JWT 7 万個 / 混在 / `token=` 35 万行 | 0.67 / 1.88 / 1.84 | 0.80 / 1.76 / 1.02 |
| 秘密キーの代入が密（2.5 倍以内。目標 2.0 倍以内） | `token=` + 連番 / `token=a` / `token: ` + 連番（各 4.5 MB） | **1.65 / 1.64 / 1.44**（最適化前 2.0〜2.7） | 0.89 / 1.40 / 0.79 |
| base が検出しない形式（絶対条件: 伸び 3.0 倍未満・3 MB あたり 600 ms 未満） | JSON 空白入りの JWT（長い形・短い形・さらに短い形） | 103 / 124 / 160 ms、伸び 1.94〜1.96 | 174 / 219 / 283 ms、伸び 1.99〜2.04 |
| 同上 | 短い `Basic x` / `Bearer a` / `Token b` | 290 / 274 / 306 ms、伸び 1.80〜2.18 | 459 / 412 / 462 ms、伸び 1.91〜2.04 |

- 目標との対応: 密な代入は **2.0 倍以内を達成**（最悪 1.65 倍。受入条件の 2.5 倍以内は余裕を持って満たす）。base が検出しない形式の密な入力は **3 MB あたり 600 ms 未満を達成**（最悪 462 ms。最適化前は最悪 905 ms）。正常な入力は 2.5 倍以内（最大 1.69 倍）。2 乗の傾向は 0 件（性能スイープ: 下記）。

### 性能スイープ（`scripts/perf-sweep-redaction.ts`。131 秒。終了コード 0）

従来の 2,016 単位（16 / 32 / 64 KiB）は最大 32 ms（`redactText`）・33 ms（返却境界）、128 KiB の 1,573 形は最大 70 ms・89 ms。1000 ms 以上・2 乗傾向（32 → 64 KiB の伸びが 3 倍超）は **0 件**（AO-027 R12 の記録: 最大 36 / 43 ms、101 / 92 ms と同程度）。

### 性能テスト（`tests/unit/redaction-perf-ao028.test.ts`。Issue の受入条件）

対象は、異なるパス・連番入りの JWT・異なる代入値（`token=NNNNNN` / `token=a` / `token: NNNNNN`）。CI の共有ランナーで揺れても落ちない形にした: (1) 絶対上限は破局的な遅さだけを捕まえる値（3 MB の異なるパスの返却境界 6 秒。最適化の前は手元で 11 秒を超え、現行は約 0.9 秒）、(2) base（`scripts/perf-base/`）との比は、同じプロセスで交互に測った最小値の比（上限 3.5 倍。手元は 0.1〜1.9 倍。異なるパスの返却境界は、手元で 0.13 倍、接尾辞の検査を省く判定を外すと 0.7 倍なので、上限は 0.5 倍）、(3) 入力を倍にしたときの伸びは 3.0 倍未満で、上限を超えたら測り直して各サイズの最小値で判定する。目標の倍率（密な代入 2.0 倍以内など）は、手元で逐次に走る `perf-ratio-redaction.ts` が判定する。

### 未解決・縮めきれない分

- **固定点の確認（2 回目の走査）**: 密な代入で全体の約 35〜40%（base の 2 回目 128〜192 ms + AO-027 の 2 回目 143〜200 ms。4.5 MB）。1 回目の出力が入力より長くなる形式（`x` → `[REDACTED]`）では、2 回目の入力が長くなる。「差分のある行だけを再検査する」案は、引用符の位置の事実・継続行・複数行の値・ヘッダーの折り返しが行をまたいで文脈を作るため、出力が変わらないことを根拠づけられず（出力の同値性は無作為な入力では証明できない）、取りこぼしを許容しない方針に反するので入れていない。
- 記号（`:` `=` `@` `\` や引用符）を含む語は、（長さ 128 文字以下で）**最後の記号の位置までに始まる接尾辞**を検査する（記号より後ろの、英数字と `/ . - _` だけの接尾辞は省く。語が `file:42` のように記号で終わらないなら、検査する接尾辞の数は語の長さのおおむね全体）。異なる語が大量に並ぶ入力で、記号を含む語（`file:42:7` など）が密だと、返却境界は引き続き遅い（base と同じ O(語数 × 長さ) の形）。`ew`・`ey` を含む語（`renewkeyring`）は、その位置までの接尾辞を検査する。

### AO-028 独立レビュー R1（PR #65。head `e3c3ff5`）

独立レビュー R1 は No-Go（HIGH 0 / MEDIUM 2 / LOW 3）。製品コードの出力の回帰・性能基準の違反はなし。指摘は**すべて採用**（親の裁定）。

| 指摘 | 内容 | 裁定・修正 |
|---|---|---|
| M1 (MEDIUM) | `redaction-perf-ao028.test.ts` の `growthOf` が、全体 250 ms 以下で 0 を返すため、40 ms → 160 ms のような 4 倍の伸びでも合格する | **採用・修正**。省く条件を撤廃し、全ケースで伸びを判定する。半分の入力の 1 回が短いときは、合計が 250 ms 以上になるまで同じ入力を繰り返し（半分・全体とも同じ回数。上限 200 回）、1 回あたりの時間で比べる。上限（3.0 倍）を超えたら、最大 3 回、各サイズの最小値で測り直す仕組みは維持。**確認**: `redactText` の経路に、入力長の 2 乗の空ループを足す変異で、伸びの判定が落ちる |
| M2 (MEDIUM) | 「読みの費用を使い切る」とされる 3 入力が、終了時に 80% 以上の費用を残しており、境界に達していない | **採用・修正**。`createWordReader` に初期の費用の上限の引数（既定は従来どおり入力長の 8 倍 + 4096。公開の処理は既定のまま）を足し、検査用の `collectKeyValueRangesForCheck` から初期値と、通った分岐（`replayed`）・判定に使った値（`charge` / `leftBefore`）を指定・取得できるようにした。テストは、4 入力で、1 回目の走査の後の残りを `charge` の 1・半分・−1・同値・+1・+2・10 倍にして、**省く分岐を通るのは残りが `charge` を上回るときだけ**（下回る・同じなら省かずに走査する）こと、範囲と費用の残りが、省かない場合（最適化の前）と一致することを確かめる。費用を使い切る側の分岐が、範囲を実際に変える入力があること（検査が空振りでないこと）も確かめる。**確認**: 判定を `>=` に変える変異で落ちる |
| L1 (LOW) | `isAoGap` と `gapFromRegex` が、同じ `AUTH_SCHEME_WORD.source` 由来で、自己比較になっている | **採用・修正**。本番の `isGapCode`（`redact.ts` から公開）を、独立に書いた期待集合（仕様の列挙。U+0020・U+0009・U+000B・U+000C・U+0085・U+00A0・U+1680・U+180E・U+2000〜U+200D・U+2028・U+2029・U+202F・U+205F・U+2060・U+3000・U+FEFF）と、正規表現（`GAP_CLASS`）の両方と、全 65,536 コード単位で比べる。スキーム語の探索のテストも、本番の `isGapCode` を使う |
| L2 (LOW) | 文書は「記号を含む語はすべての接尾辞を検査」と書くが、実装は最後の対象の記号または接頭辞の開始位置まで（`lastSuffixToScan`）。`legacy-redact.ts` / `legacy-returned.ts` 冒頭の「改変せずに写した」も不正確 | **採用・修正**。dispatch.md（AO-028 の節の最適化 3 と未解決）と AO-004 §4.7 を、実装（最後の対象の記号・最後の接頭辞または語の開始位置までに始まる接尾辞を検査し、それより後ろから始まるものだけを省く）に合わせた。両ファイルの冒頭の注釈を、AO-028 で出力を変えない最適化を加えたこと（出力の同値は `redaction-perf-base.test.ts`・`redaction-perf-equivalence.test.ts`・`--same-as` で担保。改変していない元の処理は `scripts/perf-base/`）に更新。`lastSuffixToScan` の注釈が指していたテストの名前も直した |
| L3 (LOW) | `perf-stages-redaction.ts` の接尾辞省略の効果が、判定の構成の違い（省く側は base ∪ AO-027 だけ、省かない側は `dag-runner.ts` の `hasEmbeddedSecret`）で、省略の効果だけを分離していない | **採用・修正**。両方とも `legacyHasEmbeddedSecret ∪ hasEmbeddedSecretBeyondBase` で、`pruneInert` の有無だけを切り替える。異なるファイル名 4.5 MB の測定: 省く 960 ms / 省かない 5,683 ms（修正前の比較は 976 / 6,995。構成が違った） |

#### R1 後の検証（新しい head）

- `npm test` 全件 PASS（単体 2467 / 統合 597 / PoC ゲート 55）。`git diff --check` も通る。
- `node scripts/fuzz-redaction-vs-main.ts --same-as 3771d77`（seed 501〜512 × 10 万件 = **120 万件、両経路で 240 万回の比較**）: 差 0（終了コード 0）。
- `scripts/perf-ratio-redaction.ts`（9 回の中央値。異なるファイル名 4.5 MB だけ 3 回の中央値。終了コード 0。`failed: 0`）: 密な代入 1.73 / 1.61 / 1.45 倍（`redactText`）、返却境界 0.88 / 1.46 / 0.72、異なるファイル名 4.5 MB の返却境界 10.5 秒 → 1.37 秒（0.13 倍）、base が検出しない形式は最悪 467 ms / 3 MB・伸び 1.78〜2.15、正常な入力は最大 1.71 倍、密な混在 1.88 / 1.70 倍。R1 前（e3c3ff5）の測定と同じ範囲（製品コードの変更は、検査用の引数と `isGapCode` の公開だけ）。

#### R1 の修正後の CI の失敗と対応（head `0c92d71`）

- PR の CI と dispatch（3-OS）の Verify (Linux / Node 24) が、`redaction-perf-ao028.test.ts` の「`token=a`: … 伸びが線形」の `redactText` の伸びの判定（上限 3.0 倍）で失敗した。原因は M1 の修正（250 ms 以下を判定から外す条件の撤廃）で、これまで判定されていなかった短い時間の形が判定の対象になり、共有ランナーの揺れ（と、数 MB で 1 回の時間が飛ぶ GC の影響）で 1 組の測定が上限を超えたこと。製品コードの非線形ではない（手元の測定: `token=a` / `token=NNNNNN` / `token: NNNNNN` の `redactText`・返却境界で、半分 → 全体（`token=a` で 0.1 → 0.2 / 0.2 → 0.4 / 0.4 → 0.8 MB。ほかの形も同じ行数）の伸びは 1.92〜2.48 倍。どの大きさでも 2 乗の傾向はない。1.6 → 3.2 MB の `redactText` も 2.35 倍）。
- 対応（閾値 3.0 倍と、全ケースで判定することは維持）: (1) 伸びは 0.4 → 0.8 MB 程度の大きさで見る（GC の閾値をまたぐ数 MB を避ける）、(2) 半分と全体を 1 組として最大 12 組測り、各サイズの最小値で伸びを求め、上限未満になった時点（2 組目以降）で終える（失敗時の再測定を伸びの判定すべてに適用）、(3) 1 回が短い入力は、合計 250 ms 以上になるまで同じ入力を繰り返して 1 回あたりで比べる。**検出力の確認**: `redactText` の経路に入力長の 2 乗の空ループを足す変異で、異なるパス・連番入りの JWT・3 種の代入値のすべてが落ちる。**安定性の確認**: 24 コアに CPU を占有する 26 個の無限ループを走らせた状態でも、7 件とも PASS。

### AO-028 独立レビュー R2（PR #65。head `6b6d743`）

独立レビュー R2 は No-Go（HIGH 0 / MEDIUM 2 / LOW 2）。指摘は**すべて採用**（親の裁定）。

| 指摘 | 内容 | 裁定・修正 |
|---|---|---|
| M1 (MEDIUM。新規・互換性) | 引用符情報の共有のため、`redactComposed` / `redactComposedPass` が `base(withoutPem, facts)` と呼ぶようになり、従来の `BaseTracker` の契約（引数は入力の文字列だけ）と衝突した。3771d77 で動いた `redactComposed('token=abc', legacyRedactTracked)`・`legacyRedactReturnedTracked` を渡す呼び出しが、第 2 引数の意味の違い（`collectExtra` / `verdicts`）で TypeError になり、`tsc` も TS2345 | **採用・修正**。公開の `BaseTracker` は元の契約（`(text) => …`）に戻した。facts の共有は内部の別の型（`SharedFactsBaseTracker`）・別の関数（`redactComposedShared` / `redactComposedPassShared`）に分け、`redactText`・`redactTextPass`・`redactTextWithPassLimit` と返却境界（`dag-runner.ts`）だけが使う。公開の `redactComposed` / `redactComposedPass` は、追跡関数に入力の文字列だけを渡す。**回帰テスト**（`redaction-perf-equivalence.test.ts`）: 3771d77 の出力（2 入力 × 4 通り: `redactComposed` / `redactComposedPass` × `legacyRedactTracked` / `legacyRedactReturnedTracked`。`token=abc` → `token=[REDACTED]` / `[REDACTED]` ほか）と一致すること、追跡関数が受け取る引数が 1 つだけであること |
| M2 (MEDIUM。R1 の M1 の残り) | 伸びの測定の反復回数を、初回の 1 回の測定から決め、実測の合計が 250 ms 以上か確認していない（半分の合計が 121〜236 ms だった）。模擬計測「初回 100 ms・以降 半分 40 ms / 全体 160 ms・最初の 2 組だけ半分に各 45 ms の遅延」で、2.91 倍になり誤って合格する | **採用・修正**。`measureGrowth(callOnce)` に切り出し、(1) 半分の入力を、**実測の合計が 250 ms 以上になるまで**反復し（上限 200 回）、その実際の反復回数を全体の測定にも使う、(2) 半分と全体を 1 組として測り、各サイズの最小値で判定する。**最低 4 組**は測り（最初の数組の遅延で、伸びが小さく見えて合格にならない）、上限以上なら 12 組まで測り続ける。計時を引数に注入できるので、**模擬の計時のテスト**を追加: 安定して 40 → 160 ms は不合格、指摘の形（初回 100 ms・最初の 2 組の半分が遅い）も不合格（最低の組数を 2 に下げる変異で落ちる）、線形（40 → 80 ms）と全体の最初の数回だけ遅い揺れは合格、反復の回数は半分の実測の合計で決まり、全体も同じ回数（300 ms の呼び出しは 1 回、10 ms の呼び出しは 25 回） |
| L1 (LOW) | `legacy-returned.ts` と `dag-runner.ts` に、「記号を含む語ではすべての位置から始まる接尾辞を検査」の旧説明が残る | **採用・修正**。両ファイルの 2 か所ずつを、`lastSuffixToScan` の実際（最後の対象の記号または接頭辞・語の開始位置までに始まる接尾辞を検査し、それより後ろから始まるものは、検査しても変わらないと確かめられるので省く）に直した |
| L2 (LOW) | `perf-ratio-redaction.ts` の注釈に旧上限 1000 ms が残る（実判定は 600 ms）。dispatch.md の `token=a` の「語の判定なし」が不正確 | **採用・修正**。注釈を 600 ms（AO-028 で 1000 ms から締めた）に直した。表の `token=a` を「1 語（`token=a`。計測上 0 ms）」、`Basic x` / `Token b` を「0 語（短い英数字だけ。計測上 0 ms）」に訂正した |

#### R2 後の検証（新しい head）

- `npm test` 全件 PASS（単体 2473 / 統合 597 / PoC ゲート 55）。`tsc` も通る。
- `node scripts/fuzz-redaction-vs-main.ts --same-as 3771d77`（seed 601〜612 × 10 万件 = 120 万件、両経路）: 差 0。
- `scripts/perf-ratio-redaction.ts`（9 回の中央値。異なるファイル名 4.5 MB だけ 3 回の中央値）: 1 回目の全体の実行で、`Token b` の返却境界が 798 ms（FAIL）。同じ実行の base の時間が他の実行より大きく（`Token b` で 272 ms。ほかの実行は 117〜176 ms。`Bearer a` も 201 ms）、環境（ほかのプロセスの負荷）の揺れによる。同じ入力の再実行（`--only "short "`）は `failed: 0`（`Basic x` 350 / 455、`Bearer a` 247 / 371、`Token b` 325 / 430 ms。いずれも 3 MB あたり 600 ms 未満）。ほかの入力は 1 回目の実行でも基準内（密な代入 1.58 / 1.70 / 1.47 倍、異なるファイル名 4.5 MB の返却境界 0.12 倍・1.5 秒、連番入りの JWT 0.64 / 0.82 倍、混在 1.83 / 1.72 倍）。

### AO-028 独立レビュー R3（PR #65。head `c063f91`）

独立レビュー R3 は No-Go（HIGH 0 / MEDIUM 1 / LOW 2）。R2 の M1・L1・L2 の解消は確認済みで、製品の出力差・性能基準の違反はなし。指摘は**すべて採用**（親の裁定）。

| 指摘 | 内容 | 裁定・修正 |
|---|---|---|
| M1 (MEDIUM。R2 の M2 の残り) | 250 ms の下限の確保が最初の組だけで、最初の呼び出しが遅いと、以降の組が少ない反復回数のまま判定される。半分を 260, 55, 55, 55, 40, 40, … ms・全体を常に 160 ms とする模擬計時で、反復 1 回・4 組で終わり 160 / 55 = 2.91 倍で誤って合格になる（定常は 4.00 倍）。実計測でも、半分の合計が 290 / 253 / 223 / 206 ms のように 250 ms を割る。「初回 1 回の所要時間だけから反復回数を決める」旧方式に戻す変異でも、追加済みの模擬テスト 4 件がすべて通る | **採用・修正**。**各組ごとに**、半分の入力を、その組の実測の合計が 250 ms に達するまで反復し（呼び出しが長ければ 1 回。上限 200 回）、同じ組の全体も同じ回数だけ実行して、1 回あたりの時間（合計 / 回数）で各サイズの最小値を更新する。最低 4 組・上限以上なら 12 組まで、は R2 のまま。**模擬テスト**: 指摘の再現例（260, 55, 55, 55, 40, …）は不合格・各組で半分の実測の合計が 250 ms 以上かつ全体も同じ回数、初回 100 ms・以降 40 ms の半分は最初の組の較正が 5 回（100 + 40 × 4 = 260 ms）で全体も 5 回、R2 の再現例・安定した 4 倍も不合格、線形と全体の揺れは合格、反復は各組で半分の実測の合計で決まる（300 ms は 1 回・10 ms は 25 回）。**変異の確認**: 最初の組で反復回数を決めて以降の組に使い回す旧方式に戻すと、指摘の再現例のテストと R2 の再現例のテストが落ちる |
| L1 (LOW) | `pruneInert?: boolean` の追加で、`['a.ts', 'b.ts'].some(hasEmbeddedSecretBeyondBase)` のような既存の関数参照が TS2345 になる（3771d77 は診断 0）。`hasEmbeddedSecret`・legacy 側も同様 | **採用・修正**。公開の関数は従来のシグネチャに戻した（`hasEmbeddedSecret(word, maxSuffixScan?)`・`hasEmbeddedSecretBeyondBase(word)`・legacy の `hasEmbeddedSecret(word, maxSuffixScan?)`）。省略の有無を切り替える検査用の関数は別の関数に分離した（`hasEmbeddedSecretUnpruned` / `hasEmbeddedSecretBeyondBaseUnpruned` / legacy の `hasEmbeddedSecretUnpruned`）。同値性のテスト・段階測定のスクリプトは、検査用の関数を使う。**型互換の回帰テスト**: 3 つの公開関数をコールバックの型（`(word, index, all) => boolean`）へ代入でき、`some` / `map` に渡せること。`hasEmbeddedSecretBeyondBase` の引数を 1 つ足す変異で、`tsc` が TS2322 で落ちる |
| L2 (LOW) | 異なるファイル名 4.5 MB は、段階測定で返却境界・語の判定が 1 回、比率測定で 3 回の測定なのに、見出しと表は 5 回 / 9 回の中央値 | **採用・修正**。dispatch.md の「費用の内訳」「測定結果」と R1・R2 後の perf-ratio の記述の見出しに、例外（段階測定の返却境界・語の判定は 1 回、比率測定は 3 回）を明記した。`perf-stages-redaction.ts` と `perf-ratio-redaction.ts` の冒頭の注釈にも、例外を書いた |

#### R3 後の検証（新しい head）

- `npm test` 全件 PASS（単体 2476 / 統合 597 / PoC ゲート 55）。`tsc` も通る。
- `node scripts/fuzz-redaction-vs-main.ts --same-as 3771d77`（seed 701〜712 × 10 万件 = 120 万件、両経路）: 差 0。
- `scripts/perf-ratio-redaction.ts`（9 回の中央値。異なるファイル名 4.5 MB だけ 3 回の中央値。終了コード 0。`failed: 0`）: 密な代入 1.73 / 1.68 / 1.35 倍（`redactText`）・0.87 / 1.49 / 0.72（返却境界）、異なるファイル名 4.5 MB の返却境界 10.6 秒 → 1.36 秒（0.13 倍）、base が検出しない形式は `redactText` 300 / 269 / 302 ms・返却境界 462 / 413 / 489 ms（3 MB あたり。いずれも 600 ms 未満）、混在 1.70 / 1.67 倍。製品コードの出力と性能は、R2 後と同じ（このラウンドの製品コードの変更は、公開関数のシグネチャの整理だけ）。

### AO-028 独立レビュー R4（PR #65。head `8048320`）

独立レビュー R4 は No-Go（HIGH 0 / MEDIUM 1 / LOW 2）。R3 の 3 件は解消確認済み。レビュアーの所見は「M1 の修正後、LOW のみなら Go 可」。指摘は**すべて採用**（親の裁定）。

| 指摘 | 内容 | 裁定・修正 |
|---|---|---|
| M1 (MEDIUM。互換性) | 公開の `legacyRedactTracked` / `legacyRedactReturnedTracked` に足した第 3 引数 `firstFacts?: QuoteFacts` が、3771d77 で有効だった 3 引数のコールバック型 `(text, options, lineNo: number) => { output }` と衝突する（TS2322 × 2）。実行時も、第 3 引数の行番号が引用符の位置の事実として読まれ、`a('Basic "a b"', () => [], 1)` が、3771d77 の `Basic "[REDACTED]"`（範囲 `[{ start: 6, end: 11, kind: "mask" }]`）から `Basic "a b"`（範囲なし）に変わる | **採用・修正**。公開の 2 関数を 3771d77 と同じ引数・同じ arity に戻した（`legacyRedactTracked(text, collectExtra?)`・`legacyRedactReturnedTracked(text, verdicts = new Map())`）。引用符の位置の事実を受け取る本体は、内部用の別名の関数に分けた（`legacyRedactTrackedWithFacts` / `legacyRedactReturnedTrackedWithFacts`）。`redactText` の経路（`redact.ts`）と返却境界（`dag-runner.ts`）は、内部用の関数を呼ぶ。**回帰テスト**: 3771d77 の 3 引数のコールバック型へ代入でき（`tsc` が通る）、arity が 2 / 1 のままで、実行結果が 3771d77 と一致すること（`Basic "a b"` が `Basic "[REDACTED]"`・範囲 `[{ start: 6, end: 11, kind: "mask" }]`、返却境界の `see build-sk-…ts` が `see [REDACTED]`・範囲 `[{ start: 4, end: 36, kind: "word" }]`。期待値は 3771d77 の実行で得た）。**変異の確認**: 公開の `legacyRedactTracked` に第 3 引数を戻すと、`tsc` が TS2322 で落ちる。**全エクスポートの比較**（下） |
| L1 (LOW) | 伸びの判定は、有限回の測定の限界として許容するが、テストを補強する: 5 組目以降に回復して合格／不合格になるケースと、反復の上限に達するケースの模擬テスト。`GROWTH_MAX_ROUNDS` 12 → 4・`GROWTH_MAX_REPS` 200 → 25 の変異で落ちること | **採用・修正**。模擬テストを 3 件追加した（数値はリテラルで確かめ、定数を変える変異で落ちる）: (1) 最初の 4 組が 160 ms・以降 100 ms（半分 40 ms）→ 5 組目で合格（2.5 倍）、(2) 回復が 11 組までなら合格（12 組で終了）・12 組まで遅いと不合格（12 組で終了）、(3) 1 回が 1 ms の半分・2 ms の全体は、反復が上限の 200 回で止まる（半分・全体とも）。**変異の確認**: `GROWTH_MAX_ROUNDS` 12 → 4 で (1)(2) の 2 件が、`GROWTH_MAX_REPS` 200 → 25 で (3) が落ちる |
| L2 (LOW) | テスト名（初回 100 ms・以降 40 ms・5 回・260 ms）と実際の期待値（`[100, 85, 85]`・3 回・270 ms）が合っていない | **採用・修正**。R2 の再現例のテストの名前を、実際の期待値（較正は 3 回〔100 + 85 + 85 = 270 ms〕）に合わせた。5 回・260 ms の較正は、別のテスト（R3 の「初回 100 ms・以降 40 ms」）が確かめている |

#### 全エクスポートの比較（3771d77 と現 head）

`tsc --declaration --emitDeclarationOnly` で、両方の `src/` の宣言を生成して比較した（`export` の行）。さらに、実行時の `Function.length`（arity）を、`redact.ts`・`legacy-redact.ts`・`legacy-returned.ts`・`dag-runner.ts` の既存のエクスポートの関数 40 個で比べた。
- **既存のエクスポートの型・arity の差は 0**（追加の関数と型だけ。`legacy-returned.ts` の `isRegexSpaceCode` は、`legacy-redact.ts` の定義を再エクスポートする形に変わったが、同じ関数・同じ型）。
- 追加したエクスポート（22 関数・2 型・2 定数）: `redact.ts`: `redactComposedShared` / `redactComposedPassShared` / `SharedFactsBaseTracker`（型）/ `collectKeyValueRangesForCheck` / `firstGreaterOrEqual` / `isGapCode` / `isSensitiveTextKey` / `AUTH_SCHEME_WORD`（定数）。`legacy-redact.ts`: `legacyRedactTrackedWithFacts` / `quoteFactsOf` / `QuoteFacts`（型）/ `existingMarkerSpans` / `EXISTING_MARKER`（定数）/ `isInertValueRegion` / `mightBeSensitiveKey` / `schemeWordLengthAt` / `isUnquotedAuthSchemeAt` / `unquotedAuthValueEnd` / `isRegexSpaceCode` / `collectKeyValueRangesForCheck`。`legacy-returned.ts`: `legacyRedactReturnedTrackedWithFacts` / `collectWordRanges` / `lastSuffixToScan` / `hasEmbeddedSecretUnpruned`。`dag-runner.ts`: `hasEmbeddedSecretUnpruned` / `hasEmbeddedSecretBeyondBaseUnpruned`。すべて内部の最適化と検査用で、既存の関数の引数は増やしていない。

#### R4 後の検証（新しい head）

- `npm test` 全件 PASS（単体 2480 / 統合 597 / PoC ゲート 55）。`tsc` も通る。
- `node scripts/fuzz-redaction-vs-main.ts --same-as 3771d77`（seed 801〜812 × 10 万件 = 120 万件、両経路）: 差 0。
- `scripts/perf-ratio-redaction.ts`（9 回の中央値。異なるファイル名 4.5 MB だけ 3 回の中央値。終了コード 0。`failed: 0`）: 密な代入 1.67 / 1.62 / 1.54 倍（`redactText`）・0.87 / 1.54 / 0.76（返却境界）、異なるファイル名 4.5 MB の返却境界 10.5 秒 → 1.36 秒（0.13 倍）、base が検出しない形式は `redactText` 294 / 262 / 297 ms・返却境界 466 / 395 / 476 ms（3 MB あたり。いずれも 600 ms 未満）、混在 1.78 / 1.70 倍。

### AO-028 独立レビュー R5（PR #65。head `07732f6`）

独立レビュー R5 は No-Go（HIGH 0 / MEDIUM 1 / LOW 2）。R4 の M1・L1 は解消確認済みで、既存 40 関数の型・arity・既定値・実行時の出力も 3771d77 と一致。レビュアーの所見は「M1 の解消後、LOW のみなら Go 可」。指摘は**すべて採用**（親の裁定）。

| 指摘 | 内容 | 裁定・修正 |
|---|---|---|
| M1 (MEDIUM。互換性) | 公開の `redactComposed` / `redactComposedPass` が `base` を無条件に `(t) => base(t)` で包むため、3771d77 の `composedPass` にあった `base === undefined` の分岐に届かない。`redactComposed('token=abc', undefined)`・`redactComposedPass('token=abc', undefined)`・第 2 引数の省略は、3771d77 では `token=[REDACTED]`、現 head では `TypeError: base is not a function` | **採用・修正**。公開の関数は `base === undefined ? undefined : (t) => base(t)` として内部の共有関数へ `undefined` を通す。内部の `redactComposedShared` / `redactComposedPassShared` の `base` の型は `SharedFactsBaseTracker \| undefined`。**回帰テスト**（`redaction-perf-equivalence.test.ts`）: 2 関数 × 明示 `undefined` / 省略（6 通り）が 3771d77 の出力（base の処理を行わず、AO-027 の規則だけで固定点まで反復。`token=[REDACTED] Basic [REDACTED]` + 改行 + `--password hunter2 …`）と一致、既存の追跡関数を渡す呼び出し・ほかの省略可能な引数が `undefined` の呼び出し（`redactTextPass(x, undefined)`・`redactTextWithPassLimit(x, 8, undefined)`・`legacyRedactTracked(x, undefined)`・`legacyRedactReturnedTracked(x, undefined)`・`hasEmbeddedSecret(w, undefined)` など）も一致。**変異の確認**: 無条件に包む形へ戻すと、このテストが落ちる。**同種の差の確認**: 公開関数が内部の共有関数・`*WithFacts`・`*With` へ委譲する箇所すべて（`redactComposed` / `redactComposedPass` / `redactTextPass` / `redactTextWithPassLimit` / `redactAoPass` / `legacyRedactTracked` / `legacyRedactReturnedTracked` / `hasEmbeddedSecret`〔`dag-runner.ts`・`legacy-returned.ts`〕/ `hasEmbeddedSecretBeyondBase` / `redactReturnedText` / `redactReturnedTextPass`）に、`undefined`・省略・既定値の引数を渡し、3771d77 と現 head の出力・例外の有無を 22 通りで比べた: **差は 0**（M1 の修正前は `redactComposed*` の 6 通りだけが TypeError）。既定値（`maxPasses`・`maxSuffixScan`・`verdicts`）は、公開の関数の引数に残っていて、`undefined` を渡しても同じ既定値になる |
| L1 (LOW) | テスト名「最初の 2 組だけ半分に各 45 ms の遅延」が実際と合わない（呼び出しの通し番号が 10 未満: 初回 100 ms・続く 9 回 85 ms で、4 組目の先頭まで遅延する） | **採用・修正**。名前を実際（半分の最初の 10 回〔初回 100 ms + 続く 9 回 85 ms。各 45 ms の遅延。最初の 3〜4 組に当たる〕だけ遅い）に合わせた |
| L2 (LOW) | `fuzz-redaction-vs-main.ts` の `--count 50_000` のような無効な件数が、`checked: 0` のまま終了コード 0。`perf-ratio-redaction.ts` の `--only no-such-shape` が、測定 0 件のまま `failed: 0`・終了コード 0 | **採用・修正**。`fuzz-redaction-vs-main.ts`: `--count` / `--seed` は 1 以上の整数（桁区切りなし）に限り、無効ならエラー（終了コード 2）。`--show` も 0 以上の整数。`--same-as` は比較元の指定が必須で、比較が 0 件なら失敗（終了コード 1）。`perf-ratio-redaction.ts`: 各引数は正の数に限り（無効ならエラー）、`--only` が当たる入力が 0 件なら `failed` に数えて非 0 で終える。`perf-stages-redaction.ts` も同様（`--runs` の検査、対象が 0 件なら非 0）。**テスト**（`tests/unit/redaction-perf-scripts.test.ts`）: 無効な件数（`50_000`・`0`・`1.5`・`abc`・`-3`。通常と `--same-as` の両方）・`--seed 0`・比較元が空・`--only` が当たらない・無効な `--runs` が、期待の終了コードになること。有効な `--same-as HEAD --count 20` は、`checked: 40`・`differ: 0` で成功すること |

#### R5 後の検証（新しい head）

- `npm test` 全件 PASS（単体 2486 / 統合 597 / PoC ゲート 55）。`tsc` も通る。
- `node scripts/fuzz-redaction-vs-main.ts --same-as 3771d77`（seed 901〜912 × 10 万件 = 120 万件、両経路）: 差 0。
- `scripts/perf-ratio-redaction.ts`（9 回の中央値。異なるファイル名 4.5 MB だけ 3 回の中央値。終了コード 0。`failed: 0`）: 密な代入 1.70 / 1.68 / 1.43 倍（`redactText`）・0.89 / 1.51 / 0.77（返却境界）、異なるファイル名 4.5 MB の返却境界 10.5 秒 → 1.37 秒（0.13 倍）、base が検出しない形式は `redactText` 307 / 269 / 305 ms・返却境界 473 / 415 / 471 ms（3 MB あたり。いずれも 600 ms 未満）、混在 1.91 / 1.67 倍。

### 追跡 Issue #66（R6 の LOW 2 件。検証スクリプトの引数検証）

PR #65 の独立レビュー R6 の LOW 2 件。`src/` は変更しない。

- **R6-L1**（`--runs 0.5` が `growth xNaN`・終了 0）: `--runs` を正の安全な整数に限定した（`0.5`・`1.5`・桁区切り・巨大値は終了 2）。倍率系（`--normal` / `--dense` / `--assign`）は小数許容のまま。
- **R6-L2**（末尾の `--seed` / `--runs` / `--count` が既定値に戻る）: オプションの省略（既定値）と、指定済みで値がない場合（末尾、または次が別の `--` オプション）を区別し、後者は終了 2 にした。`--only` / `--ref` / `--show` / `--kind` / `--same-as` / `--normal` 等も同じ。
- 3 スクリプトで重複していた引数の解析を `scripts/lib/cli-args.ts` に集約した。
- 回帰テスト: `tests/unit/redaction-perf-scripts.test.ts` に Issue の再現例すべて（`--runs 0.5` / `1.5`、`--same-as 3771d77 --count 1 --seed`、`--only '1k lines' --runs`、末尾の `--count`）と、省略時の既定値の確認を追加。

#### #66 の独立レビュー（PR #67。No-Go: HIGH 0 / MEDIUM 2 / LOW 1。指摘はすべて採用）

| 指摘 | 内容 | 裁定・修正 |
|---|---|---|
| M1 (MEDIUM) | `indexOf` が最初の出現だけを検査するため、重複指定の後ろの値の欠落・不正値を見逃す（`--seed 1 --seed`・`--runs 1 --runs 0.5` が成功） | **採用・修正**。値付きオプションの重複指定を終了 2 で拒否（`rawArg`）。回帰テスト追加 |
| M2 (MEDIUM) | `--same-as` の分岐で、使わない既知の値付きオプション（`--show` / `--ref` / `--kind`）の欠落を見逃す | **採用・修正**。モードの分岐前に `requireWellFormedOptions` で全モードの値付きオプションを検査。回帰テスト追加 |
| L1 (LOW) | 省略時の既定値のテストが終了コードのみ | **採用・修正**。出力の `seed: 1` も検証 |

- 参考（変更なし）: 共通化により、`--show 1.0` と perf-stages の `--runs 1.0` は新たに拒否される（整数の表記のみ許可）。

## AO-029（Issue #64）コマンドライン引数の値の文法 設計・実装計画（2026-12-20〜21）

| 作業 | 希望モデル・強度 | 実際の実行先・確認方法 | 課金元・共有枠 | 判定と制約 |
|---|---|---|---|---|
| 設計（仕様・試作・反例探索・実装計画）。独立レビュー R1〜R6 の反映と、ユーザー指示による範囲の縮小（R7）、縮小後の R8〜R11 の反映（個別の規則、出力比較ガードの順に試し、R11 の指摘で、適用条件「物理改行なし・既存の伏せ字なし」に縮小した） | `claudeAgent` / `claude-sonnet-5-5` | 親からの委譲（設計フェーズ。`src/` は変更しない）。仕様は AO-004 §4.7 に追記。試作は scratch で、`src/` に一時的に組み込んで実関数の出力・既存テスト・差分ファジングを測り、**すべて元に戻した（コミットしない）**。実 LLM・認証は使っていない | Claude Max | **範囲を同じ物理行に縮小して、R12 まで反映し、設計は Go（PR #68 マージ済み）。実装は「実装記録」の節（実装 PR。`Closes #64`）** |
| 独立レビュー R1〜R6（PR #68。親が別途実施。`reviewIndependence: independent`。読み取り専用） | — | — | — | **すべて No-Go**（HIGH 3/2/… と MEDIUM・LOW。R1: HIGH 3 / MEDIUM 4 / LOW 3、R2: 4 / 3 / 2、R3: 2 / 4 / 3、R4: 1 / 4 / 2、R5: 2 / 4 / 2、R6: 2 / 3 / 4）。各ラウンドで全指摘に対応した。R7 は、ユーザー指示で範囲を縮小したため取り消し。**縮小後の R8（head `d43ae1a`）は No-Go（HIGH 2 / MEDIUM 2 / LOW 2）**で、方針は妥当と判断された。全件対応（「範囲縮小後の独立レビュー R8」の表）。**縮小後の R8〜R11 もすべて No-Go**（HIGH 2・3・2・2。個別の規則・出力比較ガードでは反例が尽きなかった）。R11 の裁定で、適用条件を「物理改行を含まず、既存の完全な伏せ字を含まない入力」に縮小した（「範囲縮小後の独立レビュー R8〜R11」の表）。**R12 を最終レビュー**とし、絶対条件に反する HIGH が出たら、#64 を K の記録だけで閉じる |

- ブランチ `docs/ao-029-cli-value-grammar-design`（`7a30ae9` = PR #65 / #67 のマージ後の main から）。変更はドキュメントのみ（`docs/specs/AO-004-task-analysis-and-modes.md`・この節・`ISSUE_BACKLOG.md`）。
- 現行の構成（`3771d77` 以降）は、base main（`0478823`）の範囲 ∪ AO-027 の範囲を統合する `redactComposed`。AO-029 は、この構成を変えずに、AO-029 の範囲を足す。

### 経緯と裁定（ユーザー指示による範囲の縮小）

設計は R1 から R6 まで 6 ラウンド続き、指摘の大半は、**次の物理行への継続**（バックスラッシュ + 改行の C1・C2・代入の C1 と、次の行の argv の要素）が、返却境界の語の結合・語長 128 の判定・固定点の反復・既存の範囲（`Bearer` の引用値など）との交差と組み合わさって、後ろの閉じ記号・語を消す形に集中した。継続先の終端を詰めるたびに、別の形（閉じ記号・JSON 空白・AO-027 の追加空白・予算枯渇後の元の語の終端・語長の境界）が見つかった。

**ユーザー指示（2026-12-21。親経由）「設計レビューが長引いているので、範囲を絞って早く進めて」**を受けた親の裁定（R7 レビューは取り消し）:

1. **次の物理行への継続は、すべて AO-029 の範囲から外す**（C1・C2・代入の C1・JSON に包んだ `\n` の継続）。AO-029 が追加する範囲は、すべて**同じ物理行の中に閉じる**。base・現行も次の行の値は残すので、悪化ではない。
2. 範囲内に残すのは、**同じ物理行の CLI 値の文法**: 引用区画の内外・引用の連結・エスケープ空白・`=` 形・同じ物理行の argv の要素。絶対条件 (2)（次の行を伏せすぎない）は、「AO-029 は次の行に一切追加しない」に単純化される。
3. 次の行への継続の形（R6 の H1・H2、K13・K15〜K18、枯渇時の C1 など）は、下の「将来の Issue の候補」に短く要約する。
4. 仕様（AO-004 §4.7 の AO-029 小節）は、同じ行の規則と対象外の記録だけに簡素化した。継続・予算枯渇時の C1・継続先の終端・既存の範囲との交差の記述は削除。期待表は 59 行（経路別の残留列は維持）。
5. 試作の表の生成と自己検査は、同じ行の範囲で回した（結果は「設計時の試作と測定」）。

R1〜R6 の指摘ごとの対応表は、この節の履歴（git の履歴）にある。同じ行の範囲に残った決定（5 通りの読みの最長・R4 の `=` 形の終端・R5 の同じ物理行の argv・R8 の区画の判定の取り消し・返却境界の語の単独検査・K2 の個別固定）は、下の要約と AO-004 に反映済み。

### 範囲縮小後の独立レビュー R8〜R11 と、適用条件への縮小（最終）

縮小後も、R8（HIGH 2）・R9（HIGH 3）・R10（HIGH 2）・R11（HIGH 2）で、**AO-029 の同じ行の範囲が、次の行の語を消す**反例が出続けた。個別の規則（R9 の (i)・(ii)）、出力比較ガード（AO-029 なしの出力 `B` との行単位の比較。R10 で起点行の単独評価・完全なマーカーとの隣接・反復の契約を追加）の順に塞いだが、原因は毎回別だった（行結合後の再判定・R5 の置換による語長 128 の跨ぎ・AO-027 の引用区画の引き継ぎ・R8 の `quoteEnclosures` の変更）。R11 の HIGH は 2 件とも、「`B` が行を結合した後の再判定で、元の次の行が消える」形で、**R10 の裁定で予告した打ち切り条件に当たった**。

**親の裁定（R11）**: **AO-029 は、公開関数の入力全体が、(a) 物理改行（LF・CRLF・CR）を含まず、(b) 既存の完全な伏せ字（`existingMarkerSpans` と同じ判定）を含まないときだけ適用する**。どちらかに当たる入力は、入力全体で AO-029 なし（現行 `B`）。出力比較ガード（(a)〜(c)・(c')・反復の契約・上限 4 回・全文フォールバック）と、マーカーとの隣接の規則は、すべて削除した。AO-004 §2 の **R9** に、この適用条件と、絶対条件を満たす根拠（下の表）を書いた。**R12 を最終レビューとし、絶対条件に反する HIGH が出たら、#64 を K の記録だけで閉じる**。

| 指摘 | 内容 | 裁定・修正 | 検証（試作） |
|---|---|---|---|
| H1 (HIGH) | `--api_key a'"' Bearer "x` + 改行 + `y" Bearer abc"one KEEP"`。初回は `B` が行を結合するが、再判定は 1 行なので `A` が選ばれ、CLI 値 `a'"'` の置換で引用区画の対応が変わり、AO-027 が `"one KEEP"` を消す（PEM 版も） | **適用条件で解消**: 複数行の入力は入力全体で `B`。`B` の出力は、改行が残るか、行の結合で伏せ字を含むので、再適用でも AO-029 は働かない | R11 の H1（Bearer 版・PEM 版）で、両経路とも出力が `B` と同じ。冪等。**ガード版（R11）では `B` と違う出力になる**（検出） |
| H2 (HIGH) | `["--password","x"]` + PEM の開始行 + 改行 + PEM の終了行 + `,KEEP` + `z` × 80 + ` SECOND`。結合後、R5 の置換で語長が 128 を超え、返却境界が `,KEEP…` を語ごと伏せる | 同上 | 両経路で出力が `B` と同じ。ガード版では `B` と違う（検出） |
| M1 (MEDIUM) | 「全反復での保持」と「公開関数の最終出力での保持」が文書で混在 | **採用・修正**。受入条件を**公開関数の最終出力**に統一（AO-004 §7 の (7)、返却境界の契約 (5)、実装計画のテスト 6）。全反復の保持を求める記述は削除。内部パスの観測は、テスト口の検査に限ると明記 | 文言 |
| M2 (MEDIUM) | 実装計画が「先頭以外」のままで、R9 (5) と食い違う | **ガードとマーカー隣接の規則ごと削除**したので、該当の記述はない（実装計画を適用条件に書き直した） | 文言 |
| M3 (MEDIUM) | 予算が枯渇した後の R4 (i)・R5 の閉じ探索の方法と優先順位が未決 | **採用・明記**（AO-004 §2 の R3 の費用の行）: (1) R4 (ii) の行ローカルの区画の閉じ位置は、行ごとに 1 回の線形な字句解析の表（共有予算の外の別の線形上限）で、枯渇後も使う。(2) R4 (i)・R3 の J・D の読みは、共有予算に課金するので、枯渇後は行わず行末まで（同じ行の伏せすぎ）。(3) R5 の閉じ引用符は、最後の位置の表と開き位置ごとの記憶で、枯渇後も 1 回の走査以内。(4) 優先順位: 隣接する開き引用符がある `=` 形は枯渇後に (i) の短縮をせず行末まで、ない形は (ii) の閉じ位置。残る形は **K16** | 試作の動作の確認（`c.budget <= 0` で (i) の閉じ探索を行わない。(ii) は表の参照） |
| L1 (LOW) | AO-004 L340・L384 と dispatch に、R8 を AO-027 に適用する旧記述が残る | **採用・修正**。L340 の記述を削除し、R8 は R4 (ii) の行ローカルの区画だけと明記。K15 に AO-027 の `quoteEnclosures` の変更を記録 | 文言 |
| 冪等性の根拠 | 適用条件のもとで `f(f(x)) = f(x)` が成り立つこと（親の要求） | AO-004 §2 の R9 に書いた。**複数行の入力**: base の本体と返却境界のテキストの置換は、すべて範囲を伏せ字（`maskValue`・`RANGE_LABELS`・`PEM_BLOCK` の置換・全文 `[REDACTED]`）に置き換えるので、行の結合は必ず伏せ字を置く。よって `B(x)` は、改行が残るか伏せ字を含み、`f(B(x)) = B(B(x)) = B(x)`。**単一行・伏せ字なし**: `A(x)` は、何も伏せなければ `x`、伏せれば伏せ字を含むので `f(A(x)) = B(A(x))`。これが `A(x)` と一致すること（base 単独の固定点）を、ファザーで検証 | 8 万件で冪等性の失敗 0 件。公開の 1 回分の関数（`redactTextPass`・`redactReturnedTextPass`）も、自分の入力に同じ条件を適用する（既存の「固定点である」単体テストが PASS） |
| 縮小の効果 | 期待表の改善行（現行で値が残り、実装後に残らない行） | **59 行のうち 19 行が直る。19 行すべてが物理改行を含まない入力**（物理改行を含む入力の改善は、M2 の形が 1 行あったが、適用条件で外れた）。出力が現行から変わる 22 行もすべて物理改行を含まない | 表から計数 |

### 設計の決定の要約（詳細は AO-004 §4.7 の「コマンドライン引数の値の文法（AO-029）」）

| 決めること | 決定 | 過去の失敗との関係 |
|---|---|---|
| 優先順位 | 漏れ > 同じ行の伏せすぎ（上限は値の開始位置から行末） > 次の行の伏せすぎ（許容しない）。**AO-029 は、物理的な次の行に一切範囲を足さない**（範囲は起点の行の行末で切る） | R4 の裁定を規則に落とした。「次の行が base より多く消える」ことの検査を、構造（起点の行で切る）と機械的な条件で行う |
| 区画の中のフラグ | CLI の値に、引用符の個数・偶奇を数える字句解析を**使わない**。値は、フラグの位置から読むシェルの語（同じ行）。短く切る根拠は、`=` 形の (i) 隣接する開き引用符と (ii) **同じ行で開いて閉じる**区画だけ（前の行から引き継がない） | R2〜R5 の根は、「外側の区画の閉じ」と「シェルの引用の開き」の曖昧さを、行の先頭からの字句解析で解こうとしたこと |
| エスケープした引用符・JSON 空白 | 深さ（JSON に包んだ回数）が決められないので、**J と D0〜D3 の 5 通りの読みの最長**を採る。深さが合う場合にも、シェルのエスケープとして読む経路を持つ。JSON の `\n` は次の行（語の終端）。シェルのバックスラッシュ付きの `\n`（JSON に包まれた行継続）も、語の終端で、次の行へは続けない（K11） | 独立レビュー R1 の H1・H2 |
| AO-029 の適用条件（R9。R11 の裁定。出力比較ガードを置き換え） | 公開関数（`redactText`・`redactReturnedText`、および公開の 1 回分の関数）の入力全体が、(a) 物理改行（LF・CRLF・CR）を含まず、(b) 既存の完全な伏せ字（`existingMarkerSpans` と同じ判定）を含まないときだけ、AO-029 の範囲を足す。どちらかに当たる入力は、入力全体で AO-029 なし（現行 `B`）。内部のパスは、公開関数の入力で決めた条件に従う | 個別の規則・出力比較ガードでは、R8〜R11 で反例が尽きなかった（行結合後の再判定・語長 128 の跨ぎ・引用区画の引き継ぎ）。(2) 次の行の保護は、次の行が存在しない入力だけに適用するので自明。(1) は和集合。(3) 冪等性は、base の置換が必ず伏せ字を置くことによる（AO-004 §2 の R9）。適用しない入力は K13・K14 |
| 次の行への継続・次の行の argv | **範囲外**（K11・K12）。バックスラッシュ + 改行の行継続の次の行の語、整形された配列の次の行の要素を、AO-029 は伏せない | R1〜R6 の指摘の大半の原因（上の「経緯」）。base・現行も残す形で、悪化はない |
| 返却境界の語単独の検査 | **語を単独で検査する経路（`hasEmbeddedSecretBeyondBase` が呼ぶ `redactAoPass`）には、AO-029 の規則を含めない**。AO-029 の規則は文全体の範囲として働く。語を単独で検査すると、既存の範囲（`Bearer "…"` の引用値）が包む語の中のフラグが範囲を作り、後ろの閉じ記号・語ごと語として伏せてしまう | R6 の H1（返却境界で `",` + U+3000 + `KEEP` が消えた）。R5 の表で `{"args":["--token","CANARY"]}` の返却境界が語全体を伏せていた（`[REDACTED]`）のも同じ原因で、`{"args":["--token","[REDACTED]"]}`（`redactText` と同じ）に改善した |
| argv の配列 | 対象にする。**フラグと要素が同じ物理行のときだけ**: フラグの要素が閉じて `,` が続く、局所の構造だけで次の要素 1 個を伏せる（後ろに何が続いても適用。同じ行の伏せすぎの扱い）。要素は閉じ引用符まで（閉じがなければ適用しない）。各フラグが独立に処理する | R4-E2 で「別 Issue」とした。R1 の M2・R3 の H2・R4 の M1・M3・R5 の H1 |
| 92 入力 | **全 92 入力が今回の対象外**（引用値の内側の語 10 入力 = 次の行の引用符との対、R1 の 81 入力 = 引用符を含む値の後ろの継続行、C1 の 1 入力 = K11）。現行の出力に固定し、入力別の残留を記録する（永久の決定ではない） | 1 と 3 が衝突する形は、今回は 3（次の行を伏せすぎない）を優先する |
| 11 入力 | 現行の和集合ですでに値は残らない。回帰入力に加える（AO-029 は触れない） | R7 の和集合で解消済み |
| 区画の判定（R8。R4 (ii) の CLI の行ローカルの区画だけ） | 開き引用符の直前が語の文字の区画は、「値を囲む区画」の判定を取り消す（`it's --password=abc'one CANARY'`）。対応づけは変えない。**AO-027 の `quoteEnclosures` は変えない**（`it's password=abc'one CANARY'` は K15） | 対応づけを変える案は、差分ファジングで絶対判定の漏れ 6 件 |

### 将来の Issue の候補（次の物理行への継続。今回の範囲外）

代表的な入力（いずれも、現行の head と同じ出力。AO-029 は第 1 行の `one\` などの同じ行の語だけ伏せる）:

1. C1: `--password one\` + 改行 + `twoCANARY` — 次の行の語 `twoCANARY` が残る。
2. C2: `--password \` + 改行 + `  CANARY` — 値が次の行から始まる形。
3. 代入の C1: `password=one\` + 改行 + `twoCANARY`。
4. 既存の範囲と交差する形: `Bearer "--api_key one\` + 改行 + `CANARY",` + U+3000 + `KEEP` — 継続先の範囲が base の範囲の端を伸ばすと、閉じ記号・後ろの語が消える（R6 の H1）。
5. 閉じ記号: `--api_key one\` + 改行 + `CANARY"],) KEEP` — 継続先を閉じ記号の手前で終えないと `"],)` が消える（R6 の H2）。

未解決の論点（R1〜R6 で出た順に、継続先を「1 語」に絞っても残ったもの）:

- 継続先の終端: 返却境界の区切り集合（`isRegexSpaceCode`）・行末・閉じ記号（`"` `'` `` ` `` `]` `)` `}` `,` `;`）の手前。AO-027 の追加空白（U+0085 など）と JSON 空白を含む語は、返却境界と区切りが食い違うので、継続しない。閉じ記号の直前のバックスラッシュは閉じ記号の側に残す。
- 既存の範囲（base の追跡範囲・AO-027 の範囲）と重なる・隣接する継続先は足さない（既存の範囲の端を伸ばさない）。AO-029 自身の先頭の範囲は、この判定に使わない。
- 閉じ記号を継続先に含めない結果の残留: 継続先の語が閉じ記号を含む秘密値（`abc,def` の `,def`）は残る。閉じ記号で終えた継続先と空白のない長い語が、返却境界の同じ語になり、置換前後の語長が 128 文字を跨ぐと、後ろの語ごと伏せられる。
- 予算を使い切った後の元の語の終端（R3 の J と同じ文法の表）と、C1 の判定（R4 適用後・枯渇による拡大の前）。代入の C1 の語頭へ戻る上限（1,024 文字）。
- 次の行の argv の要素: 返却境界の語の結合（範囲の内側の空白をつなぐ）・129 文字の長さ判定・接尾辞の既存の CLI 判定・固定点の反復を含めて、設計し直す必要がある。
- **AO-029 を物理改行を含む入力へ広げる設計**: 出力比較ガード（`B` との行単位の比較・起点行の単独評価・完全なマーカーとの隣接・反復の契約）を、R9〜R11 で試作した（8 万件の自己検査で 0 件）が、R11 の反例（行結合後の再判定で `A` が選ばれ、引用区画の対応・語長が変わる）で、ガードの外側の再判定の整合が取れなかった。広げるなら、`f(B(x)) = B(x)` を構成で保証する設計（例: 結果が伏せ字を含むときの再適用の禁止を、パスの内部まで含めて定義する）から始める。
- **AO-027 の `quoteEnclosures` の変更（R8。R10 の裁定で外した）**: 開き引用符の直前が語の文字の区画は、「値を囲む区画」の判定を取り消す。`it's password=abc'one CANARY'`（残る: `'one CANARY'`）を伏せる。ただし、AO-027 の範囲が行末まで延び、次の反復で base が次の行を消す形がある（`it's Bearer abc'one CANARY'` + 改行 + `    name=KEEP`）。AO-027 側の設計（範囲の延長と次の行の関係）として扱う。
- 設計時の試作（コミットしない）には、継続の収集関数・既存の範囲との交差の判定・語の単独検査の除外を実装し、8 万件の自己検査で 0 件だった（R6 の最終版）。**ただし、実装計画に含めず、将来の Issue で再設計する**。

### 対象外の入力別の残留（将来の改善を妨げないための記録）

実装 PR は、これらを回帰テストに固定する（組にない漏れは失敗にする）。表の出力は、設計時の試作の `redactText` / `redactReturnedText`。**漏れを正しいとするものではない**。

**K7（引用値の内側の語 + 次の行の引用符。10 入力。残留断片は `redactText` / 返却境界とも）**

| 入力 | 残る断片（`redactText`） | 残る断片（返却境界） |
|---|---|---|
| `"ApiKey:d\\\"Bearer Q\\\\\"\neZQ\\\""` | eZQ | eZQ |
| `"COOKIE:\"Proxy-Authorization:\\\"\"\nfZQ\""` | fZQ | fZQ |
| `"Cookie:\"\"BEARER ZQ\\\"\\\"\n\"eZQ"` | eZQ | eZQ |
| `"Cookie:\"\"\"Bearer\tZQ\\\"\"\ndZQ\""` | dZQ | dZQ |
| `"\\\"Authorization\\\":\"Authorization:\\\"\"\ndZQ"` | dZQ | dZQ |
| `"eAuthorization:\"Authorization:\\\"\\\"'\"\neZQ'"` | eZQ | eZQ |
| `"Cookie:\\\"Authorization:d\\\"\naZQ"` | aZQ | aZQ |
| `"-Password\t\"Bearer \"\n\"\"\"\"\ncZQ\""` | なし | cZQ |
| `"eAuthorization:\"Authorization:Q\"\nbZQ\""` | bZQ | bZQ |
| `"eAuthorization:\"Proxy-Authorization:Q\"\ncZQ\""` | cZQ | cZQ |

**K6（キー・スキームの値の末尾の空の引用・対のない引用符の後ろの継続行。81 入力）**: `tests/unit/redaction-multiline-deferred-fixtures.ts` の実体は、**20 の先頭行 × 4 つの継続形式（LF / CRLF × 空白 2 つ・タブ）= 80 入力**と、`secret":"bearer "token:e""c` + 継続行（`DEMOVALUE`・`YeZQ`）の 1 入力（fixture の先頭から 9 番目）。Issue 本文の `キー 4 × スキーム語 4 × 値 2 × 改行 2 × 継続 2` の積（128）は、実際の fixture と一致しない。残る断片: `DEMOVALUE`・`TAILVALUE`（`redactText`・返却境界）、`YeZQ`（`redactText` のみ）。固定する出力は、fixture の現行の出力。**CLI の fixture（46 入力）の `-Password\t'Bearer "'` + 改行 + `""'` + 改行 + `dZQ"` は、92 入力ではなく CLI の入力**で、K7 の系統（次の行の引用符との対）。

**K1・K3〜K5・K8〜K12（個別の入力）**

| 番号 | 入力 | 残る断片 | 理由 |
|---|---|---|---|
| K1 (i) | `cmd "--password=abc` + 改行 + `def CANARY"` | `def CANARY"` | 引数全体の引用の閉じが次の行にある（引用符を行をまたいで対にしない） |
| K1 (ii) | `--password=abc"def` + 改行 + `ghi" CANARY` | `ghi" CANARY` | `=` 形の値の途中の引用の閉じが次の行にある |
| K1 (iii') | `--password 'abc def` | `def` | 閉じのない引用符はただの文字（base・AO-026 R2-3 の固定） |
| K8 | `--password $(cat file)` | `file)` | 引用符のない展開は読まない（残るのは秘密値でなく、コマンドの引数） |
| K9 (a) | `--password=abc,one\twoCANARY` | `\twoCANARY` | `\t` を JSON の空白として優先する（`=` 形） |
| K9 (b) | `--api_key one\twoCANARY KEEP` | `\twoCANARY` | 同上（空白形。base も伏せない） |
| K9 (c) | `--password　one\twoCANARY KEEP`（区切りは U+3000） | `\twoCANARY` | 同上（空白形。base も伏せない） |
| （K9 の形だが残らない） | `--password -one\twoCANARY KEEP` | なし | 値が `-` で始まる形は、AO-029 の読みの後に残らない（記録のみ） |
| K10 | `{"cmd":"--password abc\" CANARY"}` | ` CANARY` | D1〜D3 の読みは、エンコードされた閉じだけを閉じとする（JSON の文字列の閉じを引用の閉じに読まない） |
| K12 | `["--password",` + 改行 + ` "CANARY"]` | `CANARY` | 次の行の argv の要素は範囲外（R5 の H1）。base・現行も値を残す |
| K12 | `[` + 改行 + `  "--password",` + 改行 + `  "CANARY",` + 改行 + `  "--verbose"` + 改行 + `]`（整形された配列） | `CANARY` | 同上 |
| K12 | `["--password",` + 改行 + ` "CANARY", "KEEP"]` | `CANARY` | 同上 |
| K3 | `x--password CANARY` | `CANARY` | 語の途中のフラグ（base と同じ） |
| K4 | `["--password", value]` / `"--password" "abc"` / `["--password", "CANARY]` | `value` / `abc` / `CANARY` | 引用符なしの要素・`,` のない並び・閉じ引用符のない要素（R5 は閉じ引用符がなければ適用しない） |
| K5 | `-p CANARY` | `CANARY` | 短縮形は秘密キーの名前でない。（`--password:abc` は、現行の秘密キーの値の文法で伏せる。残留なし） |
| K11 | `--password one\` + 改行 + `twoCANARY`（C1）・`--password \` + 改行 + `CANARY`（C2）・`password=one\` + 改行 + `twoCANARY`（代入） | `twoCANARY` / `CANARY` / `twoCANARY`（次の行の語） | 次の物理行への継続は範囲外（ユーザー指示による縮小）。base・現行も残す |
| K13 | **物理改行を含む入力は AO-029 を適用しない**（R9 (a)）: `--api_key CANARY` + 改行 + `    name=KEEP`・`--password abc\ def` + 改行 + `    name=KEEP`・`--api_key "Bearer 'x"` + 改行 + `y',KEEP" SECOND`・PEM の置換で行が結合する入力・`--api_key "abc\` + 改行 + `Bearer abc"one KEEP"`（第 3 行を含む。LF・CRLF・CR）・第 2 行にもフラグがある形 | `CANARY` / ` def` / `abc` など、`B` と同じ断片 | AO-029 を適用すると、返却境界の語の結合・R5 の置換による語長の変化・引用区画の引き継ぎで、次の行・第 3 行が消える形が、R8〜R11 で尽きなかった |
| K14 | **既存の完全な伏せ字を含む入力は AO-029 を適用しない**（R9 (b)）: `--api_key abc[REDACTED]CANARY`（リテラルの `[REDACTED]` を含む入力を含む） | `abc`・`CANARY` | 伏せ字を含む入力は、base が一度伏せた出力の再適用や、行を結合した結果に当たる。base も同じ |
| K15 | `it's password=abc'one CANARY'`（AO-027 の経路） | `'one CANARY'` | `quoteEnclosures` の変更（R8）は、AO-027 の範囲が行末まで延びて次の行を消す形があるので、今回の範囲外 |
| K16 | 予算を使い切った後の、隣接する開き引用符がある `=` 形: 値は第 1 行の行末まで（`cmd "--password=abc CANARY" tail` の `tail` まで伏せる） | 漏れではない（同じ行の伏せすぎ） | 枯渇後は (i) の閉じ探索をしない（共有予算の線形の上限を保つ） |

**K2（区画の判定が誤る形。敵対的な生成の 3 万件・seed 1 の全 19 入力。最終の適用条件〔R9〕で集計し直した。残留断片は、各入力のカナリア）**

**物理改行を含む 7 入力は、R9 (a) で `B`（AO-029 なし）に固定**されるので、残留は現行と同じ（K13 の一部。表の「現行」と同じ断片）。**単一行の 12 入力**は、AO-029 を適用した結果の残留で、現行より減るもの（`CANYJUZ`・`CAN136WZ`・`CAN1DLMZ` など）と、現行と同じものがある。経路別の残留を分けて固定する。

| 入力 | 物理改行 | 現行（redactText / 返却境界） | 実装後（redactText） | 実装後（返却境界） |
|---|---|---|---|---|
| `"\\\"--Password=\"CANM\"\"NZ　CAN\"\"MOZ\\\"CANMPZ , \"\"CANMQZ\" \"\nKEEPNEXT line"` | 含む（`B` 固定） | なし / `CANMQZ` | なし | `CANMQZ` |
| `" \"--api_key='CAN17TZ'\" , CAN17UZ;C\"AN17VZ \"x\"\nKEEPNEXT line"` | 含む（`B` 固定） | `CAN17UZ` / `CAN17UZ` | `CAN17UZ` | `CAN17UZ` |
| `"\\\"--access.token=CA'N4'\"W2Z\\\"\"\"CAN4W\"\"3Z CAN4W4Z,CAN4W5Z\" tail\nKEEPNEXT line"` | 含む（`B` 固定） | なし / `CAN4W4Z`・`CAN4W5Z` | なし | `CAN4W4Z`・`CAN4W5Z` |
| `"[\"--secret=CAN8'FLZ '\", CAN8FMZ\" tail"` | 含まない | `CAN8FMZ` / `CAN8FMZ` | `CAN8FMZ` | `CAN8FMZ` |
| `"\"--access.token=CANARUZ\" CANARVZ CANARWZ\"=CANARXZ --verbose"` | 含まない | `CANARVZ`・`CANARWZ`・`CANARXZ` / `CANARVZ`・`CANARWZ`・`CANARXZ` | `CANARVZ`・`CANARWZ`・`CANARXZ` | `CANARVZ`・`CANARWZ`・`CANARXZ` |
| `"\"--password=CANDOYZ\" CANDOZZ'C\"\"ANDP\"0Z'"` | 含まない | `CANDOZZ` / `CANDOZZ` | `CANDOZZ` | `CANDOZZ` |
| `"\"--api_key=CANQ46Z\" , CANQ47Z\" tail\nKEEPNEXT line"` | 含む（`B` 固定） | `CANQ47Z` / `CANQ47Z` | `CANQ47Z` | `CANQ47Z` |
| `" \"--access.token=CANV4AZ\\ ,\" CANV4BZ'CANV4CZ\"\"]"` | 含まない | `CANV4BZ`・`CANV4CZ` / `CANV4BZ`・`CANV4CZ` | `CANV4BZ`・`CANV4CZ` | `CANV4BZ`・`CANV4CZ` |
| `"\\\"--access.token=\"CANVFZZ\\\"CAN\"\"VG0Z\\\"CANVG1Z CANVG2Z\"'"` | 含まない | `CANVG2Z` / `CANVG2Z` | `CANVG2Z` | `CANVG2Z` |
| `"\\\"--password='CANVJB'\"Z\\\"CANVJCZ CANVJDZ\"\\'CANVJEZ --verbose"` | 含まない | なし / `CANVJDZ`・`CANVJEZ` | なし（R16） | `CANVJDZ`・`CANVJEZ` |
| `"\"--Password='CANW9FZ'\" , CANW9GZ\"\"]\nKEEPNEXT line"` | 含む（`B` 固定） | `CANW9GZ` / `CANW9GZ` | `CANW9GZ` | `CANW9GZ` |
| `" \"--api_key=CANYJTZ'\"CANYJUZ ''CANYJVZ' '"` | 含まない | `CANYJUZ`・`CANYJVZ` / `CANYJVZ` | `CANYJVZ` | `CANYJVZ` |
| `"\\\"--access.token='CAN12U'\"WZ'CAN12UXZ\\\"CAN12UYZ \"\"CAN12UZZ\""` | 含まない | なし / `CAN12UZZ` | なし（R16） | `CAN12UZZ` |
| `"'--secret=CAN136V\"Z'CAN136WZ CAN1\"36XZ\\ CAN136YZ, \"u\":\"v\"}"` | 含まない | `CAN136WZ`・`CAN136YZ` / `CAN136YZ` | `CAN136YZ` | `CAN136YZ` |
| `"'--secret=CAN19QNZ\\ ,\\ CAN19QOZ\\ ', CAN19QPZ' '\nKEEPNEXT line"` | 含む（`B` 固定） | `CAN19QOZ`・`CAN19QPZ` / `CAN19QOZ`・`CAN19QPZ` | `CAN19QOZ`・`CAN19QPZ` | `CAN19QOZ`・`CAN19QPZ` |
| `" \"--api_key=CAN1DLLZ,CAN1DLMZ\\ ,\" CAN1DLNZ:CAN1DLOZ\"\"]"` | 含まない | `CAN1DLMZ`・`CAN1DLNZ`・`CAN1DLOZ` / `CAN1DLNZ`・`CAN1DLOZ` | `CAN1DLNZ`・`CAN1DLOZ` | `CAN1DLNZ`・`CAN1DLOZ` |
| `"'--access.token=CA'N1EVAZ\"CAN1EVB'\"Z CA\"N1EVCZ\\　CAN1EVDZ, \"u\":\"v\"}\nKEEPNEXT line"` | 含む（`B` 固定） | `CAN1EVDZ` / `CAN1EVDZ` | `CAN1EVDZ` | `CAN1EVDZ` |
| `" \"-token=CAN1EZ2Z\" CAN1EZ3Z\""` | 含まない | `CAN1EZ3Z` / `CAN1EZ3Z` | `CAN1EZ3Z` | `CAN1EZ3Z` |
| `"[\"--access.token=C'AN1J0EZ,CAN1J0''FZ ,'\" CAN1J0GZ\"\"]"` | 含まない | `CAN1J0GZ` / `CAN1J0GZ` | `CAN1J0GZ` | `CAN1J0GZ` |

理由（共通）: フラグの直前の隣接する開き引用符、または同じ行の先頭側の開き引用符の閉じが、エスケープされていない値の中の引用符に当たり、`=` 形の値が、その閉じで終わる（R4 の (i)・(ii)）。外側の文字列と値の中の引用符を、構文として区別できない。


### 設計時の試作と測定（scratch。コミットしない）

試作は、新しい収集関数（頭・区切り・値の語の 5 通りの読み・`=` 形の終端・行内の区画・同じ物理行の argv）を `src/core/redaction/redact.ts` の `collectAoRanges` から呼ぶ形で、`src/` に一時的に組み込み、実関数（`redactText`・`redactReturnedText`）・既存テスト・差分ファジングで測った（その後、`git checkout -- src` で元に戻した。コミットしていない）。R7（範囲の縮小）の測定は、**継続先の範囲を足さない設定（同じ物理行の範囲だけ）**で回した。

**規則を決めた過程で、試作が否定した案**（同じ行の規則。継続先の読みに関する案は、上の「将来の Issue の候補」に回した）:

| 案 | 結果 | 決定 |
|---|---|---|
| 隣接する開き引用符（E1）を、空白形にも使い、語の読みの代わりにする | 敵対的な合成入力（前置き 15 種 × 後置き 11 種 × 秘密値）で、空白形の漏れが約 40 件 / 4 万件 | E1 は `=` 形だけ。空白形は、base と同じく語の終端まで（和集合で維持） |
| 引用区画の字句解析で、語の途中の引用符を開きとして数えない（`it's` を無視） | 差分ファジング 10 万件で、絶対判定の漏れ 6 件（後続の引用符の開き・閉じが入れ替わる） | 対応づけは変えない。開きが語の文字の直後の区画は、「値を囲む」判定だけ取り消す（R8）。同じファジングで 0 件 |
| R8 を、両隣が英数字の引用符に限る（狭い版） | 敵対的な生成の `=` 形の漏れが 3 万件に約 55 件（`students'`） | 開きの直前が語の文字なら取り消す（広い版） |
| 閉じない引用符を、行末まで続く引用として読む | 既存の固定（AO-026 R2-3: `run --password "unclosed next` → `[REDACTED] next`）に反する | 閉じない引用符は、ただの文字（base と同じ）。K1 に記録 |
| エスケープした引用符で、深さの合う閉じがないとき、バックスラッシュの個数の偶奇だけでシェルのエスケープかどうかを決める | JSON に包まれるとバックスラッシュが倍になるため、各種のシェルの値で漏れ | 5 通りの読み（J・D0〜D3）の最長（R1 の H1 でさらに、深さが合う場合も） |
| JSON の `\n` `\t` を、復号できない深さの読みで「ただの文字」とする | `{"c":"--password one\nnext KEEP"}` で、論理上の次の行の `next` まで伏せる（原則 3 の違反） | 復号できない・m = 0 は終端（JSON の空白）。m ≥ 1 だけが継続・エスケープされた空白 |
| 行末の位置を、フラグごとに行末まで走査して求める | 64 KiB の `--password x ` の反復が **21 秒**（2 乗） | 改行の位置の配列を 1 回だけ作り、二分探索・前進する位置 |
| D1〜D3 の `"` 区画の閉じに、バックスラッシュのない `"`（JSON の文字列の閉じ）も含める（R1 までの試作） | 根拠なしに、JSON の文字列の残り全体を値にする。規則の説明が複雑（R2 の M3）。削っても、敵対的でない生成（4 シード × 4 万件）の漏れは 0 | **削る**。エンコードされた閉じだけ。`{"cmd":"--password abc\" CANARY"}` は K10 |
| 前の行から引き継ぐ `quoteEnclosures` を、CLI の区画の判定に流用する | `x "` + `\` + 改行 + `y --password=abc,"one CANARY"` で漏れる（R1 の M1） | 行ごとにリセットする版を別に持つ |

**試作の測定結果（R7。同じ物理行の範囲）**:

| 測定 | 件数 | 結果 |
|---|---|---|
| 期待出力の表（AO-004 §6 の 59 行。`redactText`・`redactReturnedText`） | 59 | 実装後も断片が残るのは対象外の 24 行。**現行で値が残る 43 行のうち、19 行が直る（19 行すべてが物理改行を含まない入力）**。出力が現行から変わるのは 22 行（すべて物理改行を含まない入力）。許容する残留断片は、出力に残る断片そのものを、`redactText` と `redactReturnedText` で別の列に固定。`KEEP` が出力から消えるのは 2 行（base 自身が消す `name=KEEP` 1 行・JSON に包んだ同じ物理行 1 行）。**物理改行を含む入力は、すべて `B` と一致**。表の全行を実関数に通して、表と実装の出力の一致を確認（59 行・差 0） |
| **自己検査のファザー（R12）。比較は 3 つ**: (i) 基準 `0478823`（base main）に対する秘密値の後退（同じ行の `SLQZK`）、(ii) 物理改行または既存の伏せ字を含む入力は、公開関数の最終出力が `B`（AO-029 なしの現行）と**完全に一致**（伏せ字を除かない。入力ごと。両経路）、(iii) 冪等性 `f(f(x)) == f(x)`。生成: 外側の文脈 8 種・第 1 行の形 36 種（R10・R11 の反例: PEM の置換で行が結合する形・第 2 行にもフラグがある形・引用区画の引き継ぎが変わる形・`it's …` を含む）・次の行（乱数の語・インデント・閉じ記号・区切り・AO-027 の追加空白・JSON 空白・後続語・既存の伏せ字）・改行（LF 70%・CRLF・CR）・**単一行化（改行を空白に置き換えた形。35%）**・予算を使い切る前置き 15%。JSON 化 25% | 80,000 件（seed 4 通り × 2 万件。各件で両経路） | **(i)(ii)(iii) とも失敗 0 件**。物理改行を含む入力は、約 90,400 件（両経路の合計）がすべて `B` と一致。単一行・伏せ字なしで `A` が `B` と違う入力は約 25,500 件。**ガード版（R11）では 4,000 件に 1,237 件を検出**（R11 の 2 入力と R10 の反例も、`B` と違う出力になる） |
| 差分ファジング（`scripts/fuzz-redaction-vs-main.ts`、比較先 `0478823`。既存の生成器のまま） | `redactText` seed 1 × 20 万、`--boundary` seed 1 × 20 万 | `leak` 0 / `idem` 0 / `idemSub` 0 / `marker` 0 / `absLeak` 0 / `aoCrossesLine` 0 / `overRedactLineJoined` 0（`redactText`・返却境界とも）。**次の行の変化は基準（AO-029 なし。同じ生成器・同じ seed）と同じ件数**: `overRedactConflict` 11 / 2・`overRedactAssign` 16 / 2（基準も 11 / 2・16 / 2）。`overRedact` は 86 / 86（基準は 0。単一行の同じ行の後ろの目印。R10 の版の 672 から、複数行の入力に適用しなくなって減った） |
| 既存の redaction の単体テスト | 2,453（性能スイープを除く） | 2,410 件 PASS・43 件失敗。失敗は、想定した固定の更新だけ: `#64:` の出力の固定 41 件・`--same-as` 1 件・`base` が undefined の出力 1 件。次の行の目印の件数の検査・AO-027 R10 の固定・「固定点である」の検査（公開の 1 回分の関数にも適用条件を適用する）は PASS |
| 性能スイープ（`redaction-perf-sweep.test.ts`。**単独で実行**） | 10 テスト | **10 件 PASS（67 秒）**。閾値は緩めていない。適用条件の判定（物理改行・伏せ字の有無）は入力長に対して線形（1 回の走査）。密な 128 KiB の入力（1 行ごとにフラグ。物理改行あり）は `B` なので基準と同じ（14 / 23 ms。基準 17 ms） |

**試作の測定の注意**: 試作は、設計の判断材料を得るためのもので、実装の正本ではない。実装 PR は、この節の計画に従って新規に実装する（`poc/` の扱いと同じく、試作を `src/` に流用しない）。

### 実装計画

**変更するファイル**

| ファイル | 変更 |
|---|---|
| `src/core/redaction/cli-value.ts`（新規） | フラグの頭・区切り・値の語（5 通りの読み）・`=` 形の終端・行ローカルの区画・同じ物理行の argv の要素を収集する純粋関数（**頭ごとに、その頭に到達した時点の残りの予算を返すテスト口を持つ**）。依存（`isSensitiveTextKey`・`isGapCode`・範囲を足す関数）は引数で受け取る |
| `src/core/redaction/redact.ts` | `collectAoRanges` から、`collectKeyValueRanges` の後ろで収集関数を呼ぶ（頭の `-` がなければ、走査を省く）。**語を単独で検査する経路（`redactAoPass`）では呼ばない**（AO-004 §2 の返却境界の契約 (3)）。**適用条件（R9）**: 公開関数（`redactText`・`redactReturnedText`・公開の 1 回分の関数）の入口で、入力が物理改行を含まず、既存の完全な伏せ字を含まないかを 1 回だけ判定し（`existingMarkerSpans`）、条件を満たさないときは AO-029 の収集を呼ばない（内部の各パスは、入口の判定に従う）。`quoteEnclosures` は変えない（R10。K15）。`SecretRange.origin`: 起点の行の行末で切る |
| `src/core/redaction/legacy-redact.ts`・`legacy-returned.ts` | **変更しない**（base main の写し。`redaction-legacy-tracked.test.ts` の同値性検査を維持） |
| `src/core/orchestrator/dag-runner.ts` | `redactReturnedText`・`redactReturnedTextPass` の入口に、適用条件の判定を置く（返却境界の本体は変えない）。語の判定（`hasEmbeddedSecretBeyondBase`）が呼ぶ `redactAoPass` は、AO-029 の収集関数を呼ばない（AO-004 §2 の返却境界の契約 (3)）。語の判定の費用は、AO-027 の規則だけのまま |
| `docs/specs/AO-004-task-analysis-and-modes.md` | 実装 PR で、表の「コマンドライン引数」の行を、AO-029 の節への参照に置き換える。「状態: 設計（実装前）」の注記を外す |
| `tests/unit/redaction-cli-grammar-cases.ts`・`redaction-cli-grammar.test.ts`（新規） | AO-004 §6 の期待出力の表の全入力（`redactText` と `redactReturnedText` の両方）。**対象外は、現行の出力に固定せず、設計の期待出力と、経路別の許容する残留断片を、別々に固定する** |
| `tests/unit/redaction-cli-deferred-fixtures.ts` | 出力が変わる入力（`#64:` の 41 入力）は、新しい出力に置き換える。**既存の CLI fixture は 46 入力で、単一行は 39 入力**（物理改行を含む 7 入力は `B` なので、出力が変わらない）。変わらない入力（K7・K6 の系統）は、現行の出力のまま、対象外として残す |
| `tests/unit/redaction-next-line.test.ts` | **更新不要**: `KNOWN_LOST_UNIT` / `KNOWN_LOST_BOUNDARY` / `KNOWN_BARE_*` の件数は、AO-029 なしの基準と同じ（R9 の適用条件: 物理改行を含む入力は AO-029 なし）。試作で、次の行の目印の件数の検査 2 件は PASS |
| `scripts/fuzz-redaction-vs-main.ts` | 下の「差分ファジング」 |
| `tests/unit/redaction-perf-sweep-units.ts`・`scripts/perf-ratio-redaction.ts` | 下の「性能」 |
| `ISSUE_BACKLOG.md` | AO-029 の状態を更新（設計 PR → 実装 PR） |

**範囲の起点と終点の決め方**

| 要素 | 起点（`origin`） | 範囲の開始 | 範囲の終了 |
|---|---|---|---|
| 空白形・`=` 形の値 | フラグの頭の位置 | 区切りの後ろの最初の語の文字 | 値の語の終端（R3。5 通りの最長）。`=` 形は R4 の (i)・(ii) を適用。最後に `clipRangesToLineEnd` が、**起点の行の行末で切る**。 |
| argv の要素（**フラグと同じ物理行のときだけ**） | **フラグの頭の位置**（`clipRangesToLineEnd` が、フラグの行の行末で切るので、要素が同じ物理行にあることが構造で保たれる。R8 の M2） | 次の要素の引用符の内側の先頭 | 次の要素の閉じ引用符の手前（通常時・予算を使い切った後とも。閉じ引用符がなければ適用しない。次の行の要素は範囲外） |

**適用条件**（AO-004 §2 の R9。R11 の裁定で、出力比較ガードを置き換えた）: 公開関数の入力全体が、(a) 物理改行（LF・CRLF・CR）を含まず、(b) 既存の完全な伏せ字（`existingMarkerSpans` と同じ判定）を含まないときだけ、AO-029 の範囲を足す。どちらかに当たる入力は、入力全体で AO-029 なし。**費用**: 判定は入力長に対して線形（改行の有無の走査と、伏せ字の位置の収集を 1 回ずつ）。AO-029 を適用しない入力は、現行と同じ費用。**絶対条件の根拠**は、AO-004 §2 の R9 に書いた（次の行が存在しない・和集合・base の置換が必ず伏せ字を置く）。

**計算量の根拠**（AO-004 §2 の R3 の「費用（予算）」・§4 の「性能」と同じ内容。実装の不変条件）: (1) 頭の収集は、1 回の走査（`-` がなければ省く）。名前の判定は、名前ごとに結果を覚える。(2) 頭の名前は最長一致で取り、次の探索は名前の終端から再開する（重なる頭を列挙しない）。(3) 行末の位置は、改行位置の配列（1 回だけ作る）の二分探索（O(log 行数)）で求める。(4) 語の読み・閉じの探索・argv の要素・読みの各通りの走査量を、1 つの予算（入力長の 8 倍 + 4096）に課金し、使い切ったら第 1 行の語は行末まで。(5) 区画の判定（R4 の (ii)）は、行ごとに 1 回だけ字句解析して覚える。(6) 伏せ字だけの値の判定は、既存の伏せ字の位置の表の二分探索（O(log 伏せ字数)）。(7) argv の閉じ引用符は、行ごとに 1 回作る引用符の表（種類ごと・開きの連なりごとの閉じの位置の昇順）の二分探索。**全体は O((入力長 + フラグ数) log 入力長)**（R14 の指摘で、「償却 O(1)」の記述を実装に合わせて訂正）。

**テスト**

1. 回帰テスト（`redactText` と `redactReturnedText`）: AO-004 §6 の期待出力の表の全入力（Issue の対象 1〜7・追記の入力・既存の 46 入力）。各入力で、カナリアが残らない（対象外を除く）・冪等・伏せ字が分断されない・**入口の判定を保持する内部パスの反復の結果が `redactText` と一致する**（公開の `redactTextPass` は自分の入力に R9 を適用するので、公開の `*Pass` の反復は、公開関数と一致しない場合がある。例: 期待表の JSON に包んだ `--password one\\\\ntwoCANARY`。**公開の `*Pass` は、最終出力の固定点 `pass(f(x)) == f(x)` の検査にだけ使う**）。
2. **JSON を 0〜3 回包んだ形 × 引用符（二重・単一）・エスケープ空白の絶対判定**（生成器とテスト）。
3. 変異確認（修正を外すと落ちる）: 頭の直前の文脈の拡張・区切りの Unicode 空白・値の語の記号・エスケープ空白・5 通りの読み（J のみにする・D0 を外す・D1 を外す）・E1・行ローカルの区画（前の行から引き継ぐ版）・R8 の取り消し・argv・予算・**語の単独検査から AO-029 を除く（外すと H1 の入力が落ちる）**。**これらの変異は、収集関数を直接呼ぶテストで検査する**（公開関数の入口の判定（R9）が、複数行の入力で収集関数を呼ばないので、公開関数からは、外した変異が見えない入力がある）。
4. 区画の取り消し（R8）の網羅: 開きの直前が語の文字の引用符 × 値の引用符 × 後ろの兄弟のキー。
5. **予算を使い切る入力**（U+3000 つきの `Bearer` の反復・`--password=""` の連結）の後ろに、同じ行の正例（空白形・`=` 形・同じ物理行の argv）と負例（**単一行**の `cmd "x --password=abc",other KEEP SECOND`〔R4 (ii) で値が閉じる形。適用条件に当たる〕。元の複数行の入力〔`cmd "x --password=abc",other\` + 改行 + `KEEP SECOND`〕は、`B` と完全に一致するかの検査として別に置く）を置き、**対象の頭に到達した時点の残りの予算が 0 以下であること**を観測した上で、結果を確かめる。
6. **適用条件の検査**（AO-004 §7 の (7)）: 物理改行または既存の伏せ字を含む入力は、公開関数（`redactText`・`redactReturnedText`）の**最終出力**が `B`（AO-029 なし）と完全に一致する。内部パスの観測（`redactTextPass`・`redactReturnedTextPass` の反復）は、テスト口の検査に限る。
7. argv: フラグと要素が同じ物理行は要素が伏せられ、次の行の要素は伏せられない（K12）。
8. 語の単独検査（`redactAoPass`）に AO-029 の規則が含まれないこと（`{"args":["--token","CANARY"]}` の返却境界が値だけを伏せる。`Bearer "--api_key one\` + 改行 + `CANARY",` + U+3000 + `KEEP` が base と同一）。
9. **適用条件（R9）**: R11 の 2 入力（`--api_key a'"' Bearer "x` + 改行 + `y" Bearer abc"one KEEP"`、`["--password","x"]` + PEM の開始行 + 改行 + PEM の終了行 + `,KEEP` + `z` × 80 + ` SECOND`）・R10 の反例（PEM の置換で行が結合する入力・第 2 行にもフラグがある形・引用区画の引き継ぎが変わる形）・M2（`--api_key CANARY` + 改行 + `    name=KEEP`）・`--password abc\ def` + 改行 + `    name=KEEP` が、`redactText`・`redactReturnedText` の両方で出力が `B` と一致する。**既存の伏せ字を含む単一行**（`--api_key abc[REDACTED]CANARY`・リテラルの `[REDACTED]`）も `B` と一致。**単一行・伏せ字なし**は AO-029 が効く（表の改善行）。**冪等性** `f(f(x)) == f(x)`（単一行の `A(x)` が base 単独の固定点であること）。**変異確認**: (a)・(b) の条件のそれぞれを外すと、対応する入力が落ちる。公開の 1 回分の関数にも同じ条件を適用する（「固定点である」の単体テストが PASS）。
10. 既存の固定の更新（上の表）。

**差分ファジング**（`scripts/fuzz-redaction-vs-main.ts`。受入条件: `leak` / `idem` / `marker` / `absLeak` / `aoCrossesLine` を 0 件、**次の行以降の変化は AO-029 なしの基準と同じ件数**。許容は、個別に裁定した入力と断片の組だけで、分類による一括の許容はしない）

- 生成器に、コマンドライン引数の部品を足す: シェルとして正しい符号化（引用符の種類・連結・エスケープ・Unicode 空白）× 形（空白形・`=` 形・全体を引用・JSON に包む〔0〜3 回〕・argv の配列〔1 行〕）× 文脈（前置き・後置き・次の行の目印）。各部品の `abs`（絶対判定）を有効にする。
- **`overRedact` の判定（R8 の M1）**: 既存の判定（L758・L1014。`overRedact` を失敗扱い）を、**目印ごと**の判定に置き換える。目印が、起点（フラグ）と同じ物理行で消えた場合は許容（同じ行の伏せすぎ。設計時の試作で 86 件。複数行の入力に適用しなくなったので、R10 の版の 672 件から減った）、**次の物理行以降で消えた場合は失敗**。基準（AO-029 なし）との件数の一致（`overRedactConflict`・`overRedactAssign`）も、受入条件に含める。
- **敵対的な前置き**（フラグより前に、閉じる引用符の開きがある形）も生成に含める。**K2 の系統を一括して除外しない**。漏れた入力は、上の K2 の表（入力と残留断片の組）に一致するときだけ許容し、組にない漏れは失敗にする（組の追加は、1 件ずつ親の裁定を要する）。
- `--same-as <実装前の ref>` での同値性の検査は、AO-029 の差（意図した改善）で不一致になるため使わない。代わりに、`leak` / `improved` の件数の内訳（`improvedByPart` に CLI の部品を足す）を記録する。
- 件数: `redactText` 200 万件（20 シード × 10 万）・返却境界 60 万件（12 シード × 5 万）。

**性能**（受入条件: 64 KiB が 1000 ms 未満、32 → 64 → 128 KiB で 2 乗の傾向がない。**閾値は緩めない**）

- `redaction-perf-sweep-units.ts` に足す: 短い単位の反復（`--password x `・`--password=x `・`--password "a `・`--password \"a `・`--password \\\"a `〔深さの違う引用符〕・`"--password=x"` + 改行・`--password　x　`・`["--password", "a"],`）、単一の長い区画、反復する前半と長い末尾、`('--password.').repeat(n) + ' x'`。
- `perf-ratio-redaction.ts` に、CLI の密な入力（4.5 MB 前後。`--password=x` の行・引用したフラグの行）を足し、base main の 2.5 倍以内を確認する。返却境界の語の判定（接尾辞ごとの `redactAoPass`）は、AO-029 の規則を呼ばないので、費用は増えない。
- **予算を使い切る入力**: 上の「テスト」の 5。先読みのヒントには、`+` を含む正規表現を使わない（試作の途中の版で、バックスラッシュ 65,000 個が 2.7 秒かかった）。
- **定数倍の抑制**（試作で、既存の性能スイープの 1 テストが、定数倍の増加で閾値に触れたため）: 名前ごとの判定の結果を覚える・範囲オブジェクトの割り当てを減らす。

**実装の順序（推奨するコミット）**: (1) R8 の取り消し（R4 (ii) の行ローカルの区画だけ）と、アポストロフィの入力の回帰テスト。(2) 頭・区切り・値の語（空白形。J の読みだけ）と回帰テスト。(3) 5 通りの読み。(4) `=` 形（R4 の (i)・(ii)。行ローカルの区画）。(5) 同じ物理行の argv。(6) 固定の更新・ファザーの部品（`abs`）・次の行の保持判定。(7) 性能スイープ・perf-ratio の追加と、閾値の確認。

### 実装記録（実装 PR。`Closes #64`。ブランチ `feat/ao-029-cli-value-grammar`）

設計（PR #68。R1〜R12 の指摘を反映し、範囲を同じ物理行に縮小）のとおり、試作を `src/` に正式に実装した。範囲は R1〜R9 と、R9 の適用条件（入力全体が、物理改行を含まず、既存の完全な伏せ字を含まない）。実 LLM・認証は使っていない。

**変更したファイル**

| ファイル | 変更 |
|---|---|
| `src/core/redaction/cli-value.ts`（新規） | フラグの頭・区切り・値の語（J と D0〜D3 の 5 通りの読みの最長）・`=` 形の終端（R4 の (i)・(ii)。行ローカルの区画と R8 の取り消し）・同じ物理行の argv の要素（R5）を収集する純粋関数 `collectCliValueRanges`。依存（`isSensitiveTextKey`・`isGapCode`）は引数 `CliValueDeps` で受け取る（循環した import を避ける）。テスト口 `collectCliValueRangesObserved` が、頭ごとの残りの予算を返す。行末・行頭は、改行位置の配列（1 回だけ作る `Lines`）と二分探索 |
| `src/core/redaction/redact.ts` | 適用条件（R9）の入口の判定 `withCliValueCondition`（物理改行の有無と、既存の完全な伏せ字の有無。伏せ字は、候補の文字列がなければ検索だけで終わる）。`collectAoRanges` が、条件を満たすときだけ収集関数を呼び、範囲を `pushRange`（`origin` は起点）で足す。**公開関数の入口**（`redactText`・`redactTextWithPassLimit`・`redactTextPass`・`redactComposedShared`・`redactComposedPassShared`）に判定を置き、内部の各パスは入口の判定に従う。`redactAoPass`（語を単独で検査する経路）は AO-029 を呼ばない。検査用に `withoutCliValueGrammar`（AO-029 なしの出力 `B` を求める）と `withCliValueGrammar` |
| `src/core/orchestrator/dag-runner.ts` | `redactReturnedText`・`redactReturnedTextPass` の入口に、同じ判定を置く（返却境界の本体は変えない） |
| `tests/unit/redaction-cli-grammar-cases.ts`・`redaction-cli-grammar.test.ts`（新規） | 期待表の 59 行（`redactText`・返却境界の出力と、経路別の許容する残留断片。物理改行を含む行は `B` と一致。冪等性・公開 `*Pass` の固定点）、R9 の適用条件（R9〜R12 の反例 17 入力が `B` と完全に一致・冪等）、内部パスの反復（`redactTextWithPassLimit`）と、公開 `*Pass` の反復が公開関数と一致しない場合の記録、語の単独検査、収集関数の直接の検査、予算枯渇（対象の頭の残りの予算が 0 以下を観測。単一行の正例・負例と、元の複数行の `B` 一致）。91 テスト |
| `tests/unit/redaction-cli-deferred-fixtures.ts`・`redaction-value-grammar.test.ts` | 想定どおり変わる既存の固定の更新（下） |
| `tests/unit/redaction-perf-sweep-units.ts`・`scripts/perf-ratio-redaction.ts` | 性能スイープの代表に、コマンドライン引数の単一行の形（短い単位の反復 14 種と、頭の名前が重なる入力）を追加。perf-ratio に、フラグが 1 行に密に並ぶ入力（4.5 MB 前後）を追加 |
| `scripts/fuzz-redaction-ao029.ts`（新規） | AO-029 の自己検査: (i) 基準 `0478823` に対する秘密値の後退、(ii) 物理改行または既存の伏せ字を含む入力は公開関数の最終出力が `B` と完全に一致、(iii) 冪等性と公開 `*Pass` の固定点。終了コードは失敗があれば 1 |
| `scripts/fuzz-redaction-vs-main.ts` | シェル文法の部品の絶対判定（`shellAbs`）を、適用条件を満たす入力でだけ有効にした。目印ごとの判定を、適用条件に合わせた（同じ物理行の同じ秘密値の後ろの目印の消失は許容、次の物理行以降は失敗）。既知の取りこぼし K10 の入力と断片の組だけを許容（`knownCliMisses`）。K の一括除外はしない |
| `docs/specs/AO-004-task-analysis-and-modes.md`・`ISSUE_BACKLOG.md` | AO-029 を「実装済み」に。#57・#59・#61・#62 を Closed に直した |

**想定どおり変わる既存テスト（試作で予告した 43 件）と、変更の理由**

| 件数 | テスト | 理由・対応 |
|---|---|---|
| 41 | `redaction-value-grammar.test.ts` の `#64:`（コマンドライン引数・行継続の固定） | AO-027 までは、コマンドライン引数の読みを base main と同じに固定していた。AO-029 が、単一の物理行の入力で値を伏せるので、出力が変わる。**固定ファイル（46 入力）を、実装後の出力で再生成**（39 入力の出力が変わる。物理改行を含む 7 入力は `B` なので変わらない）。describe とテスト名を「AO-029」に直した |
| 1 | `redaction-perf-scripts.test.ts` の `--same-as HEAD` | 作業ツリーが HEAD と違う間は差が出る（意図した変更）。コミット後は差 0 で PASS |
| 1 | `redaction-perf-equivalence.test.ts` の「`base` が undefined でも 3771d77 と同じ」 | 公開の組み立て関数（`redactComposed`・`redactComposedPass`）の入口にも適用条件を置いたので、複数行の入力は AO-027 だけの出力のまま（PASS に戻った） |

**試作との差**（実装で整理した点）

- 試作の、次の物理行への継続の収集（C1・C2・代入の C1）と、予算枯渇後の C1 の判定は、設計の縮小（R7）で不要になったので、実装しない。
- 実際の物理改行のない入力で、JSON の `\n`（シェルのバックスラッシュ付き）が現れる形は、**語の終端として `\n` までを値に含める**（仕様どおり）。試作は、継続先が有効なときだけ `\n` までを含め、無効なときは手前で終えていた。差分ファジング（試作と実装の公開関数の出力の比較。6 万件 × 両経路）で、出力が違うのは 455 件（0.4%）で、**漏れが増える入力は 0 件**・減る入力が 38 件・同数が 417 件（JSON のエスケープも伏せる形）。
- 公開の `*Pass` は自分の入力に適用条件を適用する（実装が単純。AO-004 §2 の R9）。内部パスの反復の検査は、`redactTextWithPassLimit` で行う。

**検証（実装後。実関数。独立レビュー R13 の修正前の測定。修正後の再検証は、次の「実装 PR #71 の独立レビュー（R13）」の節）**

| 測定 | 結果 |
|---|---|
| `npm test` | PASS（結果は PR 本文） |
| 自己検査（`scripts/fuzz-redaction-ao029.ts`。seed 81〜84 × 2 万件。各件で両経路） | **(i)(ii)(iii) とも失敗 0 件**（後退・`B` との不一致・冪等性・公開 `*Pass` の固定点）。物理改行を含む入力は約 90,000 件がすべて `B` と一致。単一行で AO-029 の出力が `B` と違う入力が約 26,400 件 |
| 差分ファジング（`fuzz-redaction-vs-main.ts`、比較元 `0478823`。`redactText`・`--boundary` が各 20 万件、seed 1） | `leak` 0 / `idem` 0 / `idemSub` 0 / `marker` 0 / `absLeak` 0 / `aoCrossesLine` 0 / `overRedact` 0 / `overRedactLineJoined` 0（終了コード 0）。`overRedactConflict` 11 / 2・`overRedactAssign` 16 / 2 は、AO-029 なしの基準と同じ。既知の取りこぼし（K10）の組は 252 件（失敗ではない）。`absChecked` は 56,443 件（シェル文法の部品を含む） |
| 性能スイープ（単独実行） | 10 テスト PASS。閾値は緩めていない。追加した CLI の形（14 種 + 頭の名前が重なる入力）も、32 → 64 → 128 KiB で 2 乗傾向なし |
| perf-ratio（フラグが 1 行に密に並ぶ入力。4.5 MB 前後） | 基準の 1.5〜1.8 倍（上限 2.5 倍）。引数の配列は、base が読まない新しい検出なので、3 MB あたり 278〜384 ms（上限 600 ms）・半分の長さからの伸び 2.1 倍以下（上限 3） |

**未解決・残る取りこぼし**: AO-004 §5 の K1〜K16（特に K11: 次の物理行への継続、K12: 次の行の argv、K13: 物理改行を含む入力、K14: 既存の伏せ字を含む入力、K15: AO-027 の `quoteEnclosures`）。次の行への継続の設計は、「将来の Issue の候補」に要約した。GitHub Issue #64 の本文に、範囲の縮小（適用条件）を反映するかは、親の判断（正本は Issue）。


### 実装 PR #71 の独立レビュー（R13）の指摘と対応

実装 PR #71 の独立レビュー（head `56ffb9e`。No-Go。HIGH 2・MEDIUM 4・LOW 1）の指摘に対する、親の裁定（全件修正）と、修正・再検証の記録。

| 指摘 | 内容 | 対応 |
|---|---|---|
| H1 | `isRedactedOnly` が `[REDACTED:` から `]` までの中身を検証せず、`--api_key [REDACTED:123]`・`["--api_key","[REDACTED:abc CANARY]"]` が伏せられない（両経路） | 判定を `existingMarkerSpans` と同じ定義の表（`MarkerTable`）に統一。中身が規則を満たさないものは伏せ字とせず、値として伏せる。両経路の回帰テスト・収集関数の直接テストを追加 |
| H2 | 予算の枯渇後、各値の終端が行末になり、`isRedactedOnly` が開始位置ごとに行末まで再走査して 2 乗（収集関数で 32 KiB→17 ms・64→67 ms・128→263 ms） | 同じ表と二分探索（O(log 伏せ字数)）に変更。伏せ字の連なりの末尾を事前に求める。再現入力（深さの違う未閉鎖の引用 51 個で予算を使い切る前置き + `--password [REDACTED:a ` の反復）で、修正前は 32→64→128 KiB が 46→148→555 ms、修正後は 1→3→5 ms。この入力を性能スイープに追加（7 形） |
| M1 | R3 の予算がバックスラッシュの連なりを文字数で課金していない。R5 が枯渇後も `findCloser` を呼ぶ（深さの違う未閉鎖の要素 128 個で予算が −2,586,752） | R3: 連なりの長さを課金（バックスラッシュ 100 個の値で消費 100 以上）。R5: 行ごとに 1 回作る引用符の表（`QuoteTable`。引用符の種類 × 開きの直前の連なり r ごとの閉じの位置の昇順の配列。閉じの規則から導く）を二分探索で引き、走査と共有予算への課金をなくした（深さの違う未閉鎖の要素 128 個で、予算は減らない）。ランダムな 6,000 行で、定義どおりの素朴な走査と同じ位置を返すことをテスト。dead code（閉じ記号の末尾の走査）も削除 |
| M2 | `fuzz-redaction-vs-main.ts` の K10 の許容が広すぎる | 裁定済みの組だけにした: 部品 `{"cmd":"--password abc\" <値>"}` の、`\"` + 空白の直後の英数字 1 語と、その語の断片だけ。組にない漏れは `absLeak` |
| M3 | `fuzz-redaction-ao029.ts` が返却境界でも `legacyRedactText` を比較元にし、`SLQZK` を含む出力を除外 | 返却境界は `legacyRedactReturnedTracked`（base の返却境界。`legacy-returned.ts`）を比較元にし、除外を削除 |
| M4 | §7 の必須検証の不足 | 予算枯渇後の正例を `=` 形・argv に追加。JSON の包みの深さ 0〜3 × 引用符・エスケープの 10 形の回帰テスト（`redaction-cli-json-depth.test.ts`。40 件。出力の完全一致）を追加。自己検査の `PREFIX` を単一行に修正（旧版は末尾の改行で、前置きを含む入力が必ず R9 で無効だった）。差分ファジングの件数を計画に合わせた（下） |
| L1 | argv の `origin` を頭にする・`cli-value.ts` 末尾の空行 | 収集関数が `[開始, 終了, 起点]` を返し、起点を範囲を作ったフラグの頭にした（`redact.ts` の `pushRange` へ渡す）。空行を削除（`git diff --check` クリーン） |

**再検証（修正後）**

| 測定 | 結果 |
|---|---|
| `npm test` | PASS（単体 2,639・統合 597・PoC 55。失敗 0） |
| 自己検査（`fuzz-redaction-ao029.ts`。seed 1〜4 × 2 万件。単一行の前置きを含む） | 全シード `fails` 0・`idemFails` 0・`passFixedFails` 0・`slReg` 0（返却境界の比較元は base の返却境界。除外なし） |
| 差分ファジング（比較元 `0478823`）`redactText` | **200 万件**（seed 1〜10 × 20 万）: `leak` 0 / `idem` 0 / `idemSub` 0 / `marker` 0 / `absLeak` 0 / `overRedact` 0 / `aoCrossesLine` 0、全プロセスの終了コード 0。既知の取りこぼし（K10）の組 2,710 件（失敗ではない）。`absChecked` 563,540 件 |
| 差分ファジング `--boundary` | **60 万件**（seed 1〜6 × 10 万）: 同じく全項目 0、終了コード 0。K10 の組 797 件。`absChecked` 169,208 件 |
| `overRedactConflict`・`overRedactAssign`・`overRedactLineJoined` | 200 万件で 152・194・2、60 万件で 14・19・0。いずれも物理改行を含む入力（`B` と一致。AO-029 なしの基準と同じ）の AO-026・AO-027 由来の既知の系統で、終了コードに影響しない。`overRedactLineJoined` の 2 件は、`B` と出力が一致することを確認した |
| 性能スイープ（単独実行。7 形を追加） | 10 テスト PASS。閾値は緩めていない |
| perf-ratio（`scripts/perf-ratio-redaction.ts`） | `failed` 0。密な入力は基準の 1.0〜2.0 倍（上限 2.5）。引数の配列は 318〜465 ms / 3 MB（上限 600）・伸び 2.0 倍以下（上限 3）。**測定のばらつき**: 機器の負荷が高い間に 2 回、引数の配列の絶対値が 600 ms を超えた（修正前の head `56ffb9e` の `cli-value.ts` に戻しても同じく超えた）。修正前後を同じ条件で交互に測ると差はなく（収集関数だけの測定で 177〜226 ms 同士）、負荷の低い測定で PASS。閾値は変えていない |

### 実装 PR #71 の独立再レビュー（R14）の指摘と対応

R13 の修正（head `9b92d6c`）の独立再レビュー（R14。No-Go。H1/H2/M3/L1 は解消済み。MEDIUM 4・LOW 1）の指摘に対する、親の裁定（全件修正）と、修正・再検証の記録。

| 指摘 | 内容 | 対応 |
|---|---|---|
| M1（R13-M1 未解消） | R3 の予算が、二重引用符の中でバックスラッシュの次に飛ばす文字を計上していない（`'--password "' + '\\x'.repeat(100) + '" --password b'` の消費が 103。通常文字なら 203） | `findCloser` の J（r = 0 の二重引用符）で、飛ばした 1 文字も課金。語の読みでも、エスケープされた空白・任意の文字・引用符（飛ばす 1 文字）・JSON 空白の残りを課金。陽性テスト: `\x` × 100 の消費が 200 以上・通常の文字 200 個と同等以上、エスケープ空白・`\z`・`\'` の反復 × 100 で 200 以上 |
| M2（R13-M2 未解消） | K10 の許容判定が広い（`run --password abc\" CANARYaZQ`・`run --password abc\" CANARYaZQ\"` まで許容） | 判定を `scripts/lib/known-cli-miss.ts` に分け、**JSON の文字列の中**（`{"cmd":"--password abc\" <値>"}`。包みの深さ 0〜3 のバックスラッシュの個数まで検証）の、`\"` + 空白の直後の値（英数字 1 語）の断片だけを許容。さらに、**生成した部品が返した断片（`knownMiss`）と入力の構造の両方が一致する組**だけを許容（`sample.k10`）。単体検査 `known-cli-miss.test.ts` に、指摘の 3 例（文脈の外・閉じ引用符の有無）と、別の語の断片・別の深さの個数を入れた |
| M3（新規） | argv の引用符の表のキー `kind * 1_000_003 + r` が (種類, 連なり) を一意にしない（`r` が約 500 万で、二重引用符と単一引用符のキーが衝突） | 引用符の種類ごとに独立した `Map`（キーは `r` のみ）にした。回帰テスト: 二重引用符の直前のバックスラッシュが 5,000,015 個ある行で、単一引用符の要素が正しい閉じ（`'`）まで伏せられる（旧実装のキーに戻すと失敗することを確認） |
| M4（R13-M4 一部未解消） | ファジングの生成範囲: CLI 部品の JSON 包みが深さ 0〜3 でない・同じ物理行の argv の専用生成器がない | `fuzz-redaction-vs-main.ts`: 絶対判定に、同一行の argv の専用生成器（`argvLine`。引用符・配列の形・`{"cmd":"…"}` に包んだ深さ 0〜3）と、シェルの行の生成器（`shellLine`。空白形・`=` 形・二重/単一引用符・エスケープ空白・引用連結・エスケープした引用符 × 深さ 0〜3）を追加。既存のシェル文法の部品は、標本全体を深さ 1〜3 で包む。`fuzz-redaction-ao029.ts`: 包みの深さを 1〜3 にし、同じ物理行の絶対判定（空白形・`=` 形・引用・エスケープ空白・argv × 深さ 0〜3 × 前置きの有無）を追加（`absLeak`） |
| M4 の付記（`overRedactLineJoined` 2 件と受入条件 0 件の不一致） | 200 万件で 2 件（`B` と一致）があり、AO-004 §4.7 の「0 件」と合わない | **出力が AO-029 なしの出力 `B` と一致する入力は、AO-029 が原因ではない**（AO-026・AO-027 由来の既知の系統。R12 で承認済みの許容する形）ので、ファザーが `baselineOver` に別に数える（失敗にしない）。AO-029 が原因（出力が `B` と異なる）のものは 0 件でなければならず、終了コードに入れた。AO-004 §4.7 の受入条件を、この定義に同期した |
| L5 | 計算量の記述が実装と合わない（閉じ位置・行末は二分探索。「償却 O(1)」ではない） | 実装は変えず、記述を **O((入力長 + フラグ数) log 入力長)** に正した（AO-004 §4.7 の R3 の行・性能の根拠・dispatch.md の計算量の根拠。R5 の表の説明を実装に合わせて更新） |

**ファジングで見つかった未対応の入力（R14 の M4 の対応中）**: JSON でエスケープされた AO-027 の空白（`\f`・`\u000b`・`\u00a0`・`\u3000` など）が、フラグと値の区切り・頭の直前の区切りになる形（`--api_key\u000b--CANARY…`）は、値が残っていた（`absLeak` 3 件 / 3 万件）。`escSpace`（区切り）と頭の先読み（`HEAD`）が、`n` `r` `t` `u0020` `u0009` `u000a` `u000d` だけを JSON エスケープ空白として扱っていたため。**区切り・頭の直前に限り**、`f` と AO-027 の空白の `uXXXX` も JSON エスケープ空白として読むようにした（語の中の読みは変えない。AO-004 §4.7 の R2 の行に反映）。回帰テストを 24 件追加（12 形 × 区切り・頭の直前）と、区切りにしない文字（`\q`・桁の足りない `\u00a`・`\u0041`）の負例。

**分類の補正（ファザー）**: 生成器の拡張で、複数行の部品が JSON 包みで 1 行に結合されるようになり、次の行の目印が同じ物理行に載った。(1) 同じ物理行の秘密キーのフラグの後ろで消えた目印は、AO-004 §4.7 の許容（同じ行の伏せすぎ）に当たるので、`followsCliFlagOnSameLine` で許容（`fuzz-classify.ts`。単体検査を追加）。(2) 出力が `B` と一致する伏せすぎ（`Bearer` の JSON 包みなど。AO-027 の挙動で、AO-029 が原因ではない）は、`baselineOver.overRedact` に別に数える（200 万件で 5 件）。

**再検証（修正後。head は PR に記載）**

| 測定 | 結果 |
|---|---|
| `npm run typecheck`・`git diff --check` | PASS・クリーン |
| `npm test` | PASS（単体 2,673・統合 597・PoC 55。失敗 0） |
| 自己検査（`fuzz-redaction-ao029.ts`。seed 1〜4 × 2 万件。絶対判定を各 1 万件追加） | 全シード `fails` 0・`idemFails` 0・`passFixedFails` 0・`slReg` 0・`absLeak` 0（`absChecked` 計 4 万件） |
| 差分ファジング（比較元 `0478823`）`redactText` | **200 万件**（seed 1〜10 × 20 万）: `leak` 0 / `idem` 0 / `idemSub` 0 / `marker` 0 / `absLeak` 0 / `overRedact` 0 / `overRedactConflict` 0 / `overRedactAssign` 0 / `overRedactLineJoined` 0 / `aoCrossesLine` 0、全プロセス終了コード 0。K10 の組 2,966 件（部品の断片と構造の両方が一致するものだけ）。`absChecked` 555,580 件。`baselineOver`（出力が `B` と一致。AO-029 が原因ではない）: `overRedact` 5・`overRedactConflict` 125・`overRedactAssign` 166・`overRedactLineJoined` 2 |
| 差分ファジング `--boundary` | **60 万件**（seed 1〜6 × 10 万）: 同じく全項目 0、終了コード 0。K10 の組 877 件。`absChecked` 166,481 件。`baselineOver`: `overRedactConflict` 13・`overRedactAssign` 12 |
| 性能スイープ（単独実行） | 10 テスト PASS。閾値は緩めていない |
| perf-ratio | `failed` 0（全出力を保存して確認）。引数の配列は 305〜445 ms / 3 MB（上限 600）・伸び 2.0 倍以下（上限 3）。**測定のばらつき**: 同じ作業ツリーで 3 回測り、2 回が `failed` 0、1 回が `failed` 3（末尾 16 行に FAIL がなく、AO-029 の行ではない。出力を保存しておらず、どの行かは特定できなかった。機器の負荷による既知のばらつき）。閾値は変えていない |

### 実装 PR #71 の独立再レビュー（R15）の指摘と、親の裁定・対応

R14 の修正（head `7a9e48b`）の独立再レビュー（R15。No-Go。R14 の M1〜M3 は解消済み）の指摘と、親の裁定（**範囲を広げずに進めるため、JSON エスケープ空白を区切りとして読む扱いは、新 Issue #72（AO-030）に切り出した**）・修正の記録。

| 指摘 | 内容 | 裁定・対応 |
|---|---|---|
| HIGH 1（7a9e48b による後退） | 7a9e48b で足した「フラグと値の間・頭の直前で JSON エスケープ空白を区切りとして読む」処理が、値がバックスラッシュで始まる入力で値を消費する（`--api_key \foo KEEP`・`--api_key \f KEEP`・`--api_key 　`）。9b92d6c は `[REDACTED]` に伏せていた | **取り除き、9b92d6c の挙動に戻した**（`escSpace` と頭の先読み `HEAD` を 9b92d6c と同一に。差分なしを確認）。回帰テスト（`redaction-cli-grammar.test.ts`）: `--api_key \foo KEEP`・`\f`・`\u000b`・`\u3000x` を、JSON の包み 0〜2 段、両経路で `[REDACTED]` に伏せることを固定（9b92d6c の出力と一致。`--api_key 　x KEEP` は区切りの全角空白を残して `　[REDACTED] KEEP`。`--api_key 　`〔値なし〕は範囲を作らず、9b92d6c と同じ）。R14 で足した「エスケープ空白を区切りとして伏せる」24 件の期待は外した。区切りにしない負例（`\q`・`\u00a`・`\u0041`）は残した。K17 の現状（値が残る）は、解消されたら検知できる形で 1 件固定 |
| HIGH 2（B から残っていたもの） | タブ区切りの引用フラグ・argv を JSON に包んだ形が残る（`JSON.stringify({cmd: 'cmd\t"--password=abc CANARY" KEEP'})`・`JSON.stringify({cmd: '["--password",\t"CANARY"]'})`） | **修正しない**。K17 に含めて記録（#72 の対象）。ファザーの許容は、生成部品と断片の組に限る（下） |
| MEDIUM 1 | K2 の個別照合が未実装: 敵対的な前置きの生成と、K2 の入力・残留断片の照合。引用符から始まる組み合わせを生成段階で制限している。`\"--password=''\"b CANARY"` が `B` と違う | **実装した**。(1) 生成: 敵対的な前置き 15 種 × フラグ 6 種 × 区切り（`=`・空白）× 後置き 11 種（`k2Adversarial`）。(2) 生成段階の制限（`grammarValuePart` の、引用符で始まる語に値の形を制限していた箇所）を外した。(3) 照合: `isKnownCliMissK2`（`scripts/lib/known-cli-miss.ts`）の**構造の定義**（フラグの前の同じ行に開き引用符があり、残留断片がフラグの後ろの最初の引用符より後ろにある）と、**生成した部品が返した断片**の両方が一致する組だけ許容。閉じより前の断片・開き引用符のない入力・閉じのない入力は失敗にする。(4) 単体検査: 上の **dispatch.md の裁定済みの表（19 入力）の単一行 12 入力の全残留断片が、構造の定義に当たる**ことと、残留断片がこの実装の出力に実際に残ることを、表を読み取って確かめる。**未裁定の組は失敗として検出される**（反例の単体検査あり）。(5) `\"--password=''\"b CANARY"` の裁定: 下 |
| LOW 1 | AO-004:332 の「入力長に対して線形時間で読む」 | **O((入力長 + フラグ数) log 入力長)** に統一した |
| 追記 | AO-004 §4.7 と ISSUE_BACKLOG.md に #72（AO-030）を追記 | AO-004 §4.7 の状態の注記・§5 の K17 の行・ISSUE_BACKLOG.md（一覧と依存関係の流れ）に追記した |

**`\"--password=''\"b CANARY"` の裁定（R16 で更新）**。R15 ではこの系統を K2 の補足として許容した。実測では `redactText` の B は `collectKeyValueRanges` で、初回に [13,16)、2 回目に [13,33) を集める（各回の入力上の位置）。AO-029 ありの候補は初回に [13,18) を伏せ、2 回目に範囲を作らない。この差で候補に ` CANARY"` が残る。返却境界は B でも同じ断片を残す。R16 では不変条件で `redactText` の後退も修正した。返却境界の既知の残留は回帰テストに固定した。

**再検証（修正後）**

| 測定 | 結果 |
|---|---|
| `npm run typecheck`・`git diff --check` | PASS・クリーン |
| 差分ファジング（比較元 `0478823`）`redactText` | **200 万件**（seed 1〜10 × 20 万）: `leak` 0 / `idem` 0 / `idemSub` 0 / `marker` 0 / `absLeak` 0 / `overRedact` 0 / `overRedactConflict` 0 / `overRedactAssign` 0 / `overRedactLineJoined` 0 / `aoCrossesLine` 0、全プロセス終了コード 0。許容した取りこぼし 31,269 件（K10 2,563・K2 8,718・K17 19,988。すべて、生成した部品の断片と入力の構造の両方が一致する組）。`absChecked` 535,969 件。`baselineOver`（出力が `B` と一致。AO-029 が原因ではない）: `overRedact` 2・`overRedactConflict` 103・`overRedactAssign` 145 |
| 差分ファジング `--boundary` | **60 万件**（seed 1〜6 × 10 万）: 同じく全項目 0、終了コード 0。許容した取りこぼし 10,575 件（K10 767・K2 3,711・K17 6,097）。`absChecked` 161,072 件。`baselineOver`: `overRedactConflict` 7・`overRedactAssign` 11 |
| 自己検査（seed 1〜4 × 2 万件。絶対判定 各 1 万件） | `fails` 0・`idemFails` 0・`passFixedFails` 0・`slReg` 0・`absLeak` 0（K17 の形〔AO-027 の空白の JSON エスケープ〕は生成しない） |
| 性能スイープ（単独実行） | 10 テスト PASS。閾値は緩めていない |
| perf-ratio（全出力を保存して確認） | `failed` 0・FAIL 行 0。引数の配列は 320〜465 ms / 3 MB（上限 600）・伸び 2.1 倍以下（上限 3）。密な入力は基準の 2.5 倍以内 |

### AO-029 独立再レビュー R16 と親の裁定

R16 は head `15b6f81` に対して No-Go。修正後の独立再レビューは未実施。

| 指摘 | 裁定・修正 |
|---|---|
| HIGH 1 | `'--password='a" b' Bearer abc"one CANARY"` では、AO-029 の初回の置換が Bearer の先頭を消費し、後続パスで値が残った。両経路で AO-029 ありと B をそれぞれ固定点まで実行し、置換の座標を原文に戻して比較する。B が伏せた位置を候補が残すときは B を返す。AO-029 の範囲を採らなかった経路は比較を省く。両経路の出力の回帰テストと、同じカナリアが秘密値の外にも登場するテストを追加した。 |
| MEDIUM 1 | K2 の許容を同じ引用符とバックスラッシュ深さで閉じた箇所より後ろの断片に限定し、次のフラグを越えて探さない。生成部品は条件を満たす断片だけを K2 候補として渡す。内側の引用符で始まる値と後続 `--token` の値の負例を追加した。`--self-check` は入力をそのまま返す関数で `leak`・`absLeak`・`baselineLeak` が失敗になることを検査する。 |
| MEDIUM 2 | `0478823` の比較に現行 B との比較を追加した。任意に組み合わせた入力でも、生成した部品の `abs` を B との断片比較に渡す。seed 16・2 万件で修正前は `redactText` 5 件（2941、5700、12009、14426、18246）、返却境界 2 件（3021、5700）。両経路の B に対する許容リストは空。 |
| LOW 1 | K2 補足の原因は上の `collectKeyValueRanges` の実測に訂正した。例外を設けず、不変条件で `redactText` の後退も修正する。返却境界の残留は B と同じ。 |

比較を加えた最初の版では、密な CLI 入力の測定が 2.5 倍の閾値を超えた。閉じ引用符や条件付き範囲に影響せず、すでに同等以上の範囲に覆われている CLI 範囲は追加しない。候補と B が同じ原文を走査する初回の引用符の位置・legacy の範囲を共有し、閉じ引用符や条件付き範囲がない場合は AO-027 の範囲も共有する。

**R16 の再検証**

| 測定 | 結果 |
|---|---|
| `npm run typecheck`・`git diff --check` | PASS |
| 関連単体テスト・差分ファザーの `--self-check` | 173 件 PASS・9 アサーション PASS |
| 差分ファジング（seed 16・2 万件ずつ） | `redactText` と返却境界ともに `baselineLeak` 0・`0478823` に対する `leak` 0・冪等性、伏せ字の分断、伏せすぎの後退 0。`absLeak` 各 9 件で終了コード 1。9 入力の全残留断片は両経路とも `15b6f81` と B に残ることを照合した。閉じの深さが異なる形や、対応する閉じがない形が含まれる。K2 の許容を広げず、絶対判定の失敗として残した。 |
| `fuzz-redaction-ao029.ts`（seed 16） | 最終実装で 4,000 入力・絶対判定 2,000 入力。両経路の `fails`・`idemFails`・`passFixedFails`・`slReg`・`baselineLeak`・`absLeak` はすべて 0。初回走査の共有を追加する前に実施した 20,000 入力・絶対判定 10,000 入力でも全項目 0。 |
| `npm test` | PASS。単体 2,675 件、統合 597 件、PoC ゲート 55 件。 |
| perf-ratio（全項目、既定 9 回。paths は 3 回） | 25 入力 × 2 経路、`failed` 0。argv は `redactText` 311 ms/3 MB・伸び 1.94 倍、返却境界 476 ms/3 MB・伸び 1.97 倍。 |
| perf-ratio（全項目、3 回） | 25 入力 × 2 経路、`failed` 1。短い Basic 値の返却境界が 604 ms/3 MB（上限 600 ms）。同ケースの 3 回の再測定では 737 ms と 452 ms、既定回数の全計測では 508 ms。argv は `redactText` 349 ms/3 MB・伸び 2.14 倍、返却境界 484 ms/3 MB・伸び 1.93 倍。閾値は変更していない。 |

### AO-029 独立再レビュー R17 と親の裁定

R17 は head `b3bb6f8`（R16 の対応。別の実装者が引き継いだ版）に対して No-Go。不変条件の実装と性能は妥当と判断された（59 行が一致し、改善の 19 行も維持、改行ありまたは既存マーカーありの入力は B との差がない）。以下を修正した。

| 指摘 | 裁定・修正 |
|---|---|
| HIGH 1（絶対判定の失敗） | seed 16 の両経路で 9 件、seed 1 は先頭 560 件で `absLeak` 1 件（20,000 件で 17 件）。例: `x "--api_key ''\"b CANARYaZQ"` は、両経路で `x "--api_key [REDACTED] CANARYaZQ"`。`origin/main`（`ed902f6`）と `15b6f81` でも同じ断片が残るので後退ではない。**裁定**: 引用符の曖昧さ（`''` のあとに `\"` が続く形など）による取りこぼしで、K2 の補足と同じ系統。本 PR では直さない。**対応**: 下の表に、25 入力（seed 16 の 9 件と seed 1 の 17 件の重複を除く。いずれも `isKnownCliMissK2` が真）を個別に固定した。K2 を構造の定義（AO-004 §5 の K2 の R17 の補足）で狭く表現した。構造に当たらない入力は 0 件（許容を広げていない） |
| MEDIUM 1 | K2 が、値の先頭の引用符を外側の閉じと誤認し、リテラルの `\t` の後ろのフラグを見落としていた。(a) 値の先頭を囲む引用符（`=`・空白の直後）は、閉じとしない。(b) フラグの前後の JSON エスケープ空白（リテラルのバックスラッシュ + `t` など）も、次のフラグの境界にする。単体テストの負例に、`cmd '--access.token='CANARYaZQ" CANARYbZQ' CANARYcZQ tail`（`CANARYa` は偽。`CANARYc` は真）と `"--password=abc" --token\tCANARYaZQ"`（偽）を入れた。自己検査（`fuzz-redaction-vs-main.ts --self-check`）に、この 2 入力を、入力をそのまま返す関数で判定すると `absLeak`・`baselineLeak`・`leak` を検出することを足した（15 アサーション）。`fuzz-redaction-ao029.ts` にも `--self-check`（12 アサーション）を足した |
| LOW 1 | K17 の構造判定で、閉じ引用符が必須でなかった。(3)・(4) のパターンに閉じ引用符を必須にした。`isKnownCliMissK17('\t"--password=abc CANARYaZQ', 'CANARYa')` は偽。単体テストの負例に入れた |

**25 入力の個別の記録**（型 P: 空の引用符 `''` + 開きと同じ種類の引用符 + `b` + 空白 + カナリア。型 Q: 値を単一引用符で囲み、その中に開きと同じ種類の引用符を含み、閉じの後ろにカナリアが続く形、または開きの閉じが値の中の引用符に当たる形。「残留」は `redactText` / 返却境界の順。`origin/main` は `ed902f6`）:

| # | 型 | 入力 | 残留 | `redactText` の出力 | 返却境界の出力 | `origin/main` の `redactText` | `origin/main` の返却境界 | `origin/main` の残留 |
|---|---|---|---|---|---|---|---|---|
| 1 | P | `"x \"--api_key ''\\\"b CANARYaZQ\""` | `CANARYa` / `CANARYa` | `"x \"--api_key [REDACTED] CANARYaZQ\""` | `"x \"--api_key [REDACTED] CANARYaZQ\""` | `"x \"--api_key ''\\\"b CANARYaZQ\""` | `"x \"--api_key ''\\\"b CANARYaZQ\""` | `CANARYa` / `CANARYa` |
| 2 | P | `"[\\\"--secret ''\\\\\\\"b CANARYaZQ\\\""` | `CANARYa` / `CANARYa` | `"[\\\"--secret [REDACTED] CANARYaZQ\\\""` | `"[\\\"--secret [REDACTED] CANARYaZQ\\\""` | `"[\\\"--secret ''\\\\\\\"b CANARYaZQ\\\""` | `"[\\\"--secret ''\\\\\\\"b CANARYaZQ\\\""` | `CANARYa` / `CANARYa` |
| 3 | P | `"cmd  \"--secret ''\\\"b CANARYaZQ\""` | `CANARYa` / `CANARYa` | `"cmd  \"--secret [REDACTED] CANARYaZQ\""` | `"cmd  \"--secret [REDACTED] CANARYaZQ\""` | `"cmd  \"--secret ''\\\"b CANARYaZQ\""` | `"cmd  \"--secret ''\\\"b CANARYaZQ\""` | `CANARYa` / `CANARYa` |
| 4 | P | `"cmd  \"--api_key ''\\\"b CANARYaZQ\""` | `CANARYa` / `CANARYa` | `"cmd  \"--api_key [REDACTED] CANARYaZQ\""` | `"cmd  \"--api_key [REDACTED] CANARYaZQ\""` | `"cmd  \"--api_key ''\\\"b CANARYaZQ\""` | `"cmd  \"--api_key ''\\\"b CANARYaZQ\""` | `CANARYa` / `CANARYa` |
| 5 | P | `"  x \\\"--secret ''\\\\\\\"b CANARYaZQ\\\""` | `CANARYa` / `CANARYa` | `"  x \\\"--secret [REDACTED] CANARYaZQ\\\""` | `"  x \\\"--secret [REDACTED] CANARYaZQ\\\""` | `"  x \\\"--secret ''\\\\\\\"b CANARYaZQ\\\""` | `"  x \\\"--secret ''\\\\\\\"b CANARYaZQ\\\""` | `CANARYa` / `CANARYa` |
| 6 | P | `"  \\\\\\\\\\\\\\\"--secret ''\\\\\\\"b CANARYaZQ\\\""` | `CANARYa` / `CANARYa` | `"  \\\\\\\\\\\\\\\"--secret [REDACTED] CANARYaZQ\\\""` | `"  \\\\\\\\\\\\\\\"--secret [REDACTED] CANARYaZQ\\\""` | `"  \\\\\\\\\\\\\\\"--secret ''\\\\\\\"b CANARYaZQ\\\""` | `"  \\\\\\\\\\\\\\\"--secret ''\\\\\\\"b CANARYaZQ\\\""` | `CANARYa` / `CANARYa` |
| 7 | Q | `"[\\\"--secret 'CANARYaZQ\" CANARYbZQ' CANARYcZQ"` | `CANARYc` / `CANARYc` | `"[\\\"--secret '[REDACTED]' CANARYcZQ"` | `"[\\\"--secret '[REDACTED]' CANARYcZQ"` | `"[\\\"--secret 'CANARYaZQ\" CANARYbZQ' CANARYcZQ"` | `"[\\\"--secret 'CANARYaZQ\" CANARYbZQ' CANARYcZQ"` | `CANARYc` / `CANARYc` |
| 8 | Q | `"  \\\"--secret 'CANARYaZQ\" CANARYbZQ' CANARYcZQ"` | `CANARYc` / `CANARYc` | `"  \\\"--secret '[REDACTED]' CANARYcZQ"` | `"  \\\"--secret '[REDACTED]' CANARYcZQ"` | `"  \\\"--secret 'CANARYaZQ\" CANARYbZQ' CANARYcZQ"` | `"  \\\"--secret 'CANARYaZQ\" CANARYbZQ' CANARYcZQ"` | `CANARYc` / `CANARYc` |
| 9 | P | `"  (\\\"--password ''\\\\\\\"b CANARYaZQ\\\"\\nnext line"` | `CANARYa` / `CANARYa` | `"  (\\\"--password [REDACTED] CANARYaZQ\\\"\\nnext line"` | `"  (\\\"--password [REDACTED] CANARYaZQ\\\"\\nnext line"` | `"  (\\\"--password ''\\\\\\\"b CANARYaZQ\\\"\\nnext line"` | `"  (\\\"--password ''\\\\\\\"b CANARYaZQ\\\"\\nnext line"` | `CANARYa` / `CANARYa` |
| 10 | P | `"  \\\\\\\\\\\\\\\"--Password ''\\\\\\\"b CANARYaZQ\\\"\\nnext line"` | `CANARYa` / `CANARYa` | `"  \\\\\\\\\\\\\\\"--Password [REDACTED] CANARYaZQ\\\"\\nnext line"` | `"  \\\\\\\\\\\\\\\"--Password [REDACTED] CANARYaZQ\\\"\\nnext line"` | `"  \\\\\\\\\\\\\\\"--Password ''\\\\\\\"b CANARYaZQ\\\"\\nnext line"` | `"  \\\\\\\\\\\\\\\"--Password ''\\\\\\\"b CANARYaZQ\\\"\\nnext line"` | `CANARYa` / `CANARYa` |
| 11 | Q | `"cmd \\\"--secret='CANARYaZQ'\" CANARYbZQ ''CANARYcZQ' '"` | `CANARYb`・`CANARYc` / `CANARYb`・`CANARYc` | `"cmd \\\"--secret=[REDACTED] CANARYbZQ ''CANARYcZQ' '"` | `"cmd [REDACTED] CANARYbZQ ''CANARYcZQ' '"` | `"cmd \\\"--secret='[REDACTED]'\" CANARYbZQ ''CANARYcZQ' '"` | `"cmd [REDACTED] CANARYbZQ ''CANARYcZQ' '"` | `CANARYb`・`CANARYc` / `CANARYb`・`CANARYc` |
| 12 | Q | `"  [\\\"--access.token='CANARYaZQ\" CANARYbZQ' CANARYcZQ"` | `CANARYc` / `CANARYc` | `"  [\\\"--access.token='[REDACTED]' CANARYcZQ"` | `"  [REDACTED] CANARYcZQ"` | `"  [\\\"--access.token='[REDACTED]' CANARYcZQ"` | `"  [REDACTED] CANARYcZQ"` | `CANARYc` / `CANARYc` |
| 13 | Q | `"\\\\\\\"--password='CANARYaZQ'\\\" CANARYbZQ ''CANARYcZQ' '"` | `CANARYb`・`CANARYc` / `CANARYb`・`CANARYc` | `"\\\\\\\"--password=[REDACTED] CANARYbZQ ''CANARYcZQ' '"` | `"[REDACTED] CANARYbZQ ''CANARYcZQ' '"` | `"\\\\\\\"--password=[REDACTED]\" CANARYbZQ ''CANARYcZQ' '"` | `"[REDACTED] CANARYbZQ ''CANARYcZQ' '"` | `CANARYb`・`CANARYc` / `CANARYb`・`CANARYc` |
| 14 | Q | `"[\\\"--access.token='CANARYaZQ'\" CANARYbZQ ''CANARYcZQ' '"` | `CANARYb`・`CANARYc` / `CANARYb`・`CANARYc` | `"[\\\"--access.token=[REDACTED] CANARYbZQ ''CANARYcZQ' '"` | `"[REDACTED] CANARYbZQ ''CANARYcZQ' '"` | `"[\\\"--access.token='[REDACTED]'\" CANARYbZQ ''CANARYcZQ' '"` | `"[REDACTED] CANARYbZQ ''CANARYcZQ' '"` | `CANARYb`・`CANARYc` / `CANARYb`・`CANARYc` |
| 15 | Q | `"\\\\\\\"--api_key='CANARYaZQ'\" CANARYbZQ ''CANARYcZQ' ' tail"` | `CANARYb`・`CANARYc` / `CANARYb`・`CANARYc` | `"\\\\\\\"--api_key=[REDACTED] CANARYbZQ ''CANARYcZQ' ' tail"` | `"[REDACTED] CANARYbZQ ''CANARYcZQ' ' tail"` | `"\\\\\\\"--api_key='[REDACTED]'\" CANARYbZQ ''CANARYcZQ' ' tail"` | `"[REDACTED] CANARYbZQ ''CANARYcZQ' ' tail"` | `CANARYb`・`CANARYc` / `CANARYb`・`CANARYc` |
| 16 | Q | `"\\n\\\"--access.token='CANARYaZQ'\\\" CANARYbZQ ''CANARYcZQ' '"` | `CANARYb`・`CANARYc` / `CANARYb`・`CANARYc` | `"\\n\\\"--access.token=[REDACTED] CANARYbZQ ''CANARYcZQ' '"` | `"[REDACTED] CANARYbZQ ''CANARYcZQ' '"` | `"\\n\\\"--access.token=[REDACTED]\" CANARYbZQ ''CANARYcZQ' '"` | `"[REDACTED] CANARYbZQ ''CANARYcZQ' '"` | `CANARYb`・`CANARYc` / `CANARYb`・`CANARYc` |
| 17 | Q | `"\\\\\\\\n\\\\\\\\\\\\\\\"--secret=CANARYaZQ\\\\\\\\\\\\\\\" CANARYbZQ\\\\\\\\\\\\\\\"]"` | `CANARYb` / `CANARYb` | `"\\\\\\\\n\\\\\\\\\\\\\\\"--secret=[REDACTED] CANARYbZQ\\\\\\\\\\\\\\\"]"` | `"[REDACTED] CANARYbZQ\\\\\\\\\\\\\\\"]"` | `"\\\\\\\\n\\\\\\\\\\\\\\\"--secret=[REDACTED]\" CANARYbZQ\\\\\\\\\\\\\\\"]"` | `"[REDACTED] CANARYbZQ\\\\\\\\\\\\\\\"]"` | `CANARYb` / `CANARYb` |
| 18 | Q | `"cmd [\\\\\\\\\\\\\\\"--Password='CANARYaZQ\\\\\\\" CANARYbZQ' CANARYcZQ"` | `CANARYc` / `CANARYc` | `"cmd [\\\\\\\\\\\\\\\"--Password='[REDACTED]' CANARYcZQ"` | `"cmd [REDACTED] CANARYcZQ"` | `"cmd [\\\\\\\\\\\\\\\"--Password='[REDACTED]' CANARYcZQ"` | `"cmd [REDACTED] CANARYcZQ"` | `CANARYc` / `CANARYc` |
| 19 | Q | `"  \\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\"-token='CANARYaZQ\\\\\\\" CANARYbZQ' CANARYcZQ"` | `CANARYc` / `CANARYc` | `"  \\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\"-token='[REDACTED]' CANARYcZQ"` | `"  [REDACTED] CANARYcZQ"` | `"  \\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\"-token='[REDACTED]' CANARYcZQ"` | `"  [REDACTED] CANARYcZQ"` | `CANARYc` / `CANARYc` |
| 20 | P | `"cmd {\\\\\\\"args\\\\\\\":[\\\\\\\"--Password ''\\\\\\\\\\\\\\\"b CANARYaZQ\\\\\\\" tail"` | `CANARYa` / `CANARYa` | `"cmd {\\\\\\\"args\\\\\\\":[\\\\\\\"--Password [REDACTED] CANARYaZQ\\\\\\\" tail"` | `"cmd {\\\\\\\"args\\\\\\\":[\\\\\\\"--Password [REDACTED] CANARYaZQ\\\\\\\" tail"` | `"cmd {\\\\\\\"args\\\\\\\":[\\\\\\\"--Password ''\\\\\\\\\\\\\\\"b CANARYaZQ\\\\\\\" tail"` | `"cmd {\\\\\\\"args\\\\\\\":[\\\\\\\"--Password ''\\\\\\\\\\\\\\\"b CANARYaZQ\\\\\\\" tail"` | `CANARYa` / `CANARYa` |
| 21 | Q | `"[\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\"--secret='CANARYaZQ\\\\\\\\\\\\\\\" CANARYbZQ' CANARYcZQ"` | `CANARYc` / `CANARYc` | `"[\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\"--secret='[REDACTED]' CANARYcZQ"` | `"[REDACTED] CANARYcZQ"` | `"[\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\"--secret='[REDACTED]' CANARYcZQ"` | `"[REDACTED] CANARYcZQ"` | `CANARYc` / `CANARYc` |
| 22 | P | `"\\\\\\\\n\\\\\\\\\\\\\\\"--access.token=''\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\"b CANARYaZQ\\\\\\\\\\\\\\\""` | `CANARYa` / `CANARYa` | `"\\\\\\\\n\\\\\\\\\\\\\\\"--access.token=[REDACTED] CANARYaZQ\\\\\\\\\\\\\\\""` | `"[REDACTED] CANARYaZQ\\\\\\\\\\\\\\\""` | `"\\\\\\\\n\\\\\\\\\\\\\\\"--access.token=[REDACTED] CANARYaZQ\\\\\\\\\\\\\\\""` | `"[REDACTED] CANARYaZQ\\\\\\\\\\\\\\\""` | `CANARYa` / `CANARYa` |
| 23 | Q | `"\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\"--access.token='CANARYaZQ\\\\\\\" CANARYbZQ' CANARYcZQ"` | `CANARYc` / `CANARYc` | `"\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\"--access.token='[REDACTED]' CANARYcZQ"` | `"[REDACTED] CANARYcZQ"` | `"\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\"--access.token='[REDACTED]' CANARYcZQ"` | `"[REDACTED] CANARYcZQ"` | `CANARYc` / `CANARYc` |
| 24 | P | `"\\\\\\\\nx \\\\\\\\\\\\\\\"--password ''\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\"b CANARYaZQ\\\\\\\\\\\\\\\" tail"` | `CANARYa` / `CANARYa` | `"\\\\\\\\nx \\\\\\\\\\\\\\\"--password [REDACTED] CANARYaZQ\\\\\\\\\\\\\\\" tail"` | `"\\\\\\\\nx \\\\\\\\\\\\\\\"--password [REDACTED] CANARYaZQ\\\\\\\\\\\\\\\" tail"` | `"\\\\\\\\nx \\\\\\\\\\\\\\\"--password ''\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\"b CANARYaZQ\\\\\\\\\\\\\\\" tail"` | `"\\\\\\\\nx \\\\\\\\\\\\\\\"--password ''\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\"b CANARYaZQ\\\\\\\\\\\\\\\" tail"` | `CANARYa` / `CANARYa` |
| 25 | Q | `"  [\\\\\\\\\\\\\\\"--access.token='CANARYaZQ\\\\\\\" CANARYbZQ' CANARYcZQ\\\\nnext line"` | `CANARYc` / `CANARYc` | `"  [\\\\\\\\\\\\\\\"--access.token='[REDACTED]' CANARYcZQ\\\\nnext line"` | `"  [REDACTED] CANARYcZQ\\\\nnext line"` | `"  [\\\\\\\\\\\\\\\"--access.token='[REDACTED]' CANARYcZQ\\\\nnext line"` | `"  [REDACTED] CANARYcZQ\\\\nnext line"` | `CANARYc` / `CANARYc` |

いずれも、入力は 1 行（物理改行なし）で、両経路で `absLeak` の対象（K2 の許容がなければ失敗）。`origin/main` は、同じ断片を、同じかより多く残す（「`origin/main` の残留」が、AO-029 の残留の上位集合）。

**R17 の再検証（修正後。実測の結果は、PR 本文にも同じ値を記載）**

| 測定 | 結果 |
|---|---|
| `npm run typecheck`・`git diff --check` | PASS・クリーン |
| `fuzz-redaction-vs-main.ts --self-check`・`fuzz-redaction-ao029.ts --self-check` | PASS（15 アサーション・12 アサーション）。終了コード 0 |
| 関連単体（`known-cli-miss.test.ts` 9 件・`redaction-perf-scripts.test.ts` 12 件ほか） | PASS |
| 差分ファジング（比較元 `0478823`、現行 `ed902f6` との `baselineLeak` 込み）`redactText` | seed 1・16 を各 **20 万件**、seed 2〜5 を各 20 万件（計 120 万件）。全 6 本で `baselineLeak` 0 / `leak` 0 / `idem` 0 / `idemSub` 0 / `marker` 0 / `absLeak` 0 / `overRedact`・`overRedactConflict`・`overRedactAssign`・`overRedactLineJoined` 0 / `aoCrossesLine` 0、**終了コード 0**。許容した取りこぼし（K10・K2・K17）は seed 1 で 3,192 件（K10 249・K2 943・K17 2,000）、seed 16 で 3,025 件（K10 241・K2 856・K17 1,928）。`absChecked` は seed 1 で 53,621 件・seed 16 で 53,481 件 |
| 差分ファジング `--boundary` | seed 1・16 を各 **20 万件**、seed 2〜5 を各 10 万件（計 80 万件）。全 6 本で同じく全項目 0、**終了コード 0**。許容は seed 1 で 3,599 件（K10 249・K2 1,350・K17 2,000）、seed 16 で 3,386 件（K10 241・K2 1,217・K17 1,928）。`absChecked` は seed 1 で 53,621 件・seed 16 で 53,481 件 |
| 修正前の失敗の再現と解消 | 修正前の判定（`b3bb6f8`）で seed 16・2 万件は両経路 `absLeak` 9 件、seed 1・2 万件は両経路 17 件。修正後は、両経路・両シードで 0 件・終了コード 0 |
| AO-029 の自己検査（`fuzz-redaction-ao029.ts`。seed 1・2・3・16 × 2 万件。絶対判定は各 1 万件） | 全シードで `fails` 0・`idemFails` 0・`passFixedFails` 0・`slReg` 0・`baselineLeak` 0・`absLeak` 0。終了コード 0 |
| 性能スイープ（単独実行） | 10 テスト PASS。閾値は緩めていない |
| perf-ratio（既定 9 回。全出力を保存して確認。負荷 1 分平均 2.9 → 1.1） | `failed` 0・FAIL 行 0。引数の配列は `redactText` 300 ms/3 MB・伸び 1.96 倍、返却境界 471 ms/3 MB・伸び 1.97 倍（上限 600 ms・3 倍） |
| `npm test` | PASS（単体 2,676・統合 597・PoC 55。失敗 0） |

### AO-029 独立再レビュー R18 と、方式変更の裁定

R18 は head `3dea488` に対して No-Go。**本体の後退（HIGH）はない**: R16 の不変条件は保たれ、main との独自比較でも不一致は 0 件だった。残る指摘は、ファザーの許容判定が広すぎること（M1・M2・L1）、個別裁定と構造による許容の範囲が一致しないこと（M3）、自己検査のアサーション数の記録違い（L2。R18 の時点で 17 件）だった。

**方式変更の裁定**（Issue #64 のコメント「受入条件の変更」。親の裁定）: R13〜R18 で、K2・K10・K17 の構造の判定（`scripts/lib/known-cli-miss.ts`）は、毎回、広すぎるか狭すぎるかの指摘を受けた。原因は、判定関数が本体のシェル文法をもう一度書き直したものになっていること。完全に狭くするには、本体と同じ文法を二重に実装するしかない。そこで、判定の合否の方式を変えた。

| 項目 | 変更前（R13〜R17） | 変更後（R18） |
|---|---|---|
| 絶対判定（`absLeak`）の免除 | K2・K10・K17 の構造の判定と、生成した部品の断片が一致する組を許容 | **同じ経路の B（AO-029 なしの現行）の出力にも同じ断片が残る**場合だけ、`baselineMiss` として失敗から外す（件数を別に数える）。B が伏せた断片が残る入力は `baselineLeak`、B にない残留は `absLeak`。どちらも失敗 |
| K2・K10・K17 の構造の判定 | 合否に使う | **報告用の分類にだけ使う**（`baselineMiss` の内訳）。合否には使わない。**分類の正確さは求めない**（コメントと AO-004 §4.7・§5 に明記）。分類の負例テストは残した |
| 改善の維持 | ファザーの `leak`・期待表の固定 | 改善を固定した入力の集合（`scripts/lib/cli-improvements.ts`）を、単体テストと両 fuzz の `--self-check` で検査する |

**改善を固定した入力の集合**（R18 の時点で 55 入力・118 組。**R19 の M2 で 59 入力・126 組に直した**。下の R19 の節）: (a) 期待表（59 行）のうち、B が秘密値の断片を残し AO-029 が残さない行。**R18 では `CANARY` だけを数えて 15 行（`redactText` 15・返却境界 14）としたが、誤り**（`CANARY` 以外の断片を持つ 4 行〔行 4・13・23・24〕が抜けた。仕様の「改善 19 行」が正しい。R18 で「設計時の見積もり」と書いたのは誤りで、R19 で撤回した）。(b) 差分ファジング（seed 16）で見つかった改善例 40 件（`--print-improved` で列挙。形ごとに 1 件ずつ選んだ。**seed 16 の 14790 番 `"--password "a\" CANARYaZQ"` を含む**）。各入力で、B が固定した断片を残し、AO-029 ありの出力は残さない。**B を返す模擬関数**（改善が消える）と**入力をそのまま返す模擬関数**は、すべての組で失敗することを、自己検査で確かめる。

| 指摘 | 対応 |
|---|---|
| M1・M2・L1・M3（判定の広さ・個別裁定との範囲の不一致） | 上の方式変更で解消（構造の判定を合否に使わない）。`absLeak` の免除は B の出力だけで決まる。dispatch.md の R17 の 25 入力の個別記録は、そのまま残した（経緯の記録として。`origin/main` が同じ断片を残すので、新しい方式でも `baselineMiss`） |
| L2（アサーション数の記録違い） | 両 fuzz の `--self-check` の表示を、**実行したアサーションの数**に変えた（固定の文字列をやめた）。現在の数: `fuzz-redaction-vs-main.ts` が 29（改善 118 組）、`fuzz-redaction-ao029.ts` が 16（改善 118 組）。R17 の記録の「15 アサーション・12 アサーション」は、実数と違った（R18 の時点の実数は 17）ので、この節の数に置き換える。単体テストが、表示が `PASS (N assertions, 改善 M 組)` の形で、N が 16 以上であることを確かめる |

**R18 の再検証（head は PR に記載。実測の結果は、PR 本文にも同じ値を記載）**

| 測定 | 結果 |
|---|---|
| `npm run typecheck`・`git diff --check` | PASS・クリーン |
| `fuzz-redaction-vs-main.ts --self-check`・`fuzz-redaction-ao029.ts --self-check` | PASS（29 アサーション・改善 118 組／16 アサーション・改善 118 組）。終了コード 0 |
| 関連単体（`cli-improvements.test.ts` 3 件・`known-cli-miss.test.ts` 9 件・`redaction-perf-scripts.test.ts` 12 件） | PASS |
| 差分ファジング（比較元 `0478823`。現行 B との `baselineLeak` 込み）`redactText` | seed 1・16・2・3 を各 **20 万件**（計 80 万件）。全 4 本で `baselineLeak` 0 / `leak` 0 / `idem` 0 / `idemSub` 0 / `marker` 0 / **`absLeak` 0** / `overRedact*` 0 / `aoCrossesLine` 0、**終了コード 0**。`baselineMiss`（B にも同じ断片が残る。失敗ではない）: seed 1 が 3,192 件（K10 249・K2 943・K17 2,000。分類は報告用）、seed 16 が 3,025 件（241/856/1,928）、seed 2 が 3,140 件、seed 3 が 3,131 件。分類できない（`other`）は 0 件 |
| 差分ファジング `--boundary` | seed 1・16・2・3 を各 **20 万件**（計 80 万件）。全 4 本で同じく全項目 0（`absLeak` 0・`baselineLeak` 0）、**終了コード 0**。`baselineMiss`: seed 1 が 3,599 件（249/1,350/2,000）、seed 16 が 3,386 件（241/1,217/1,928）、seed 2 が 3,492 件、seed 3 が 3,504 件 |
| AO-029 の自己検査（`fuzz-redaction-ao029.ts`。seed 1・16・2・3 × 2 万件。絶対判定は各 1 万件） | 全シードで `fails` 0・`idemFails` 0・`passFixedFails` 0・`slReg` 0・`baselineLeak` 0・`absLeak` 0。終了コード 0 |
| 性能スイープ（単独実行） | 10 テスト PASS。閾値は緩めていない |
| perf-ratio（既定 9 回。全出力を保存。負荷 1 分平均 5.8 → 1.1） | `failed` 0・FAIL 行 0。引数の配列は `redactText` 296 ms/3 MB・伸び 1.92 倍、返却境界 465 ms/3 MB・伸び 1.95 倍（上限 600 ms・3 倍） |
| `npm test` | PASS（単体 2,679・統合 597・PoC 55。失敗 0） |

### AO-029 独立再レビュー R19

R19 は head `7f9344f`（R18 の方式変更）に対して No-Go。**本体の後退はない**（HIGH 0）。R18 の指摘は、方式変更により不要化か解消済み。残りは検査側の 2 件（MEDIUM）と 1 件（LOW）だった。

| 指摘 | 対応 |
|---|---|
| M1（断片が重複すると後退を見逃す） | `baselineMiss` と `baselineLeak` が `includes(fragment)` で判定していた。**断片の出現ごと**に判定する方式に変えた（`scripts/lib/occurrences.ts`）: 出力を、伏せ字で区切った「残った断片の列」として入力へ位置合わせし（最も左と最も右の当てはめが一致するときだけ、位置が一意）、各出現が残ったかを求める。位置が決まらない（一意でない・入力に伏せ字の文字列がある）ときは、出現の個数で比べる。A が残した出現の中に、B が残さなかった出現があれば `baselineLeak`、免除（`baselineMiss`）も出現ごと。**自己検査**（`--self-check`）に、次の 3 例を入れた（各経路）: (1) 指摘の入力 `CANARYaZQ '--password='a" b' Bearer abc"one CANARYaZQ"` と、**15b6f81 の実際の出力**（`CANARYaZQ '--password=[REDACTED] CANARYaZQ"`。後半の断片が残る）— 旧方式は `kinds: []` で見逃した、(2) 残る個数が同じで位置だけが入れ替わる出力（B は後半を伏せ、A は前半を伏せて後半を残す）、(3) seed 1 の 915 番（断片 `Qc` が `CANARYaZQcmd` の中にも、末尾の `Token　Qc` にも出る）の、末尾だけを残した出力。B と同じ出力は、いずれも後退としない。単体検査（`tests/unit/fuzz-occurrences.test.ts` 9 件）で、位置合わせ・一意でない場合の `null`・個数の比較を確かめた |
| M2（改善の固定集合から 4 行が抜けている） | **改善は 19 行が正しい**。R18 は、`CANARY` だけを数えて 15 行と誤った（行ごとの断片を数えなかった）。抜けていた 4 行（行 4 `cmd "--password=abc""x y C"` の `y C`・行 13 `["--password", "C"]` の `"C"`・行 23・24 の長い argv の `x` 24 個）を、両経路で固定集合に足した（**59 入力・126 組**）。この 4 行だけを B に戻した模擬関数は、両 fuzz の `--self-check` と単体テストで、その 4 行（8 組）で失敗する。AO-004 の読み方・受入条件・上の R18 の節の「15 行」「設計時の見積もり」という説明を、19 行に戻し、数え方を誤った経緯を記録した（R18 で「設計時の見積もり」と書いたのも誤りで撤回） |
| L1（旧方式の説明が残る） | `fuzz-redaction-vs-main.ts` の 4 か所と `known-cli-miss.ts` の冒頭・K2・K10・K17 のコメントを、「分類専用で、合否には使わない。合否は、同じ経路の B にも同じ断片が残るかだけ」に直した |

**R19 の再検証（head は PR に記載。実測の結果は、PR 本文にも同じ値を記載）**

| 測定 | 結果 |
|---|---|
| `npm run typecheck`・`git diff --check` | PASS・クリーン |
| `fuzz-redaction-vs-main.ts --self-check`・`fuzz-redaction-ao029.ts --self-check` | PASS（40 アサーション・改善 126 組／17 アサーション・改善 126 組）。終了コード 0 |
| 関連単体（`cli-improvements.test.ts` 4 件・`fuzz-occurrences.test.ts` 9 件・`known-cli-miss.test.ts` 9 件・`redaction-perf-scripts.test.ts` 12 件） | PASS |
| 差分ファジング（比較元 `0478823`。現行 B との `baselineLeak` 込み・出現ごと）`redactText` | seed 1・16・2・3 を各 **20 万件**（計 80 万件）。全 4 本で `baselineLeak`・`leak`・`idem`・`idemSub`・`marker`・`absLeak`・`overRedact*`・`aoCrossesLine` が 0、**終了コード 0**。`baselineMiss`（B にも同じ出現が残る。失敗ではない）: seed 1 が 3,192 件（K10 249・K2 943・K17 2,000。分類は報告用）、seed 16 が 3,025 件（241/856/1,928）、seed 2 が 3,140 件、seed 3 が 3,131 件。分類できない（`other`）は 0 件 |
| 差分ファジング `--boundary` | seed 1・16・2・3 を各 **20 万件**（計 80 万件）。全 4 本で同じく全項目 0、**終了コード 0**。`baselineMiss`: seed 1 が 3,599 件（249/1,350/2,000）、seed 16 が 3,386 件（241/1,217/1,928）、seed 2 が 3,492 件、seed 3 が 3,504 件 |
| AO-029 の自己検査（`fuzz-redaction-ao029.ts`。seed 1・16・2・3 × 2 万件。絶対判定は各 1 万件） | 全シードで `fails` 0・`idemFails` 0・`passFixedFails` 0・`slReg` 0・`baselineLeak` 0・`absLeak` 0。終了コード 0 |
| 性能スイープ（単独実行） | 10 テスト PASS。閾値は緩めていない |
| perf-ratio（既定 9 回。全出力を保存。負荷 1 分平均 4.5 → 1.0） | `failed` 0・FAIL 行 0。引数の配列は `redactText` 322 ms/3 MB・伸び 2.09 倍、返却境界 477 ms/3 MB・伸び 1.99 倍（上限 600 ms・3 倍） |
| `npm test` | **R19 の報告の `npm test` は、最終コミットで再実行していなかった**: 配布物衛生の検査（`distribution-hygiene.test.ts` と `skill-mvp` 系の検査。スキーム語 `Bearer` に 8 文字以上の合成値が続く形）が、この行に書いた自己検査の入力の例（`Bearer` に続く合成値）に当たり、最終コミット `cb4e0de` で単体テストが 2 件失敗し、CI の Linux も失敗した（R20 の M3）。R20 で、この行の書き方を「`Bearer` に続く合成値」に直した。R20 では、dispatch.md を書き換えたあとにも `npm test` を再実行した |

### AO-029 独立再レビュー R20

R20 は head `cb4e0de`（R19 の対応）に対して No-Go。**本体には変更も後退もない**（HIGH 0。`src` の tree ID も一致）。R19 の M2・L1 は解消済み。**CI の Linux が失敗**した。

| 指摘 | 対応 |
|---|---|
| M3（CI 失敗。最優先） | 配布物衛生の検査（`distribution-hygiene.test.ts` と `tests/phase1/skill-mvp.test.ts`。スキーム語 `Bearer` に 8 文字以上の合成値が続く形）が、dispatch.md の R19 の記録の `npm test` の行に書いた自己検査の入力の例に当たっていた。**R19 の報告の `npm test` PASS は、最終コミットで再実行していなかった**（自己検査のスクリプトの修正後には実行したが、そのあとに dispatch.md の行を書き足し、再実行せずにコミットした）ので、最終コミットでは単体テストが 2 件失敗した。**R20 で、その行を「`Bearer` に続く合成値」と書く形に直した**（検査と同じパターンで、docs・scripts・skills・ISSUE_BACKLOG.md を走査し、当たりが 0 件であることを確認）。**R20 では、dispatch.md を書き換えたあと・コミットしたあと・push したあとに、`npm test` を再実行した**（下の記録） |
| M1（曖昧な位置合わせで、位置の入れ替わりを見逃す） | `alignKept` を、断片ごとに位置を決める方式に置き換えた（`alignStatus`）。当てはめ方が複数あるとき、入力の各文字を「確実に残った」「確実に伏せた」「不明」に分ける（各断片の、当てはめられる位置の範囲〔最も左と最も右の当てはめの間で文字列が合う位置〕を求め、そのすべてに含まれる文字は確実に残った、どこにも含まれない文字は確実に伏せた）。**無関係な曖昧さ（`x`）で、確定する位置（`Qc`）を失わない**（例 2）。出現ごとの比較は**保守的**: A が残す（または残すかもしれない）出現が、B の確実に残した出現でなければ、後退。A が確実に伏せた出現と、B が確実に残した出現だけが、後退でない。**例 1**（入力 `Qc Qc Qc Qc`・B `Qc [REDACTED]`・A `[REDACTED] Qc [REDACTED]`）と**例 2**（入力 `Qc x x x x Qc`・B `Qc [REDACTED]`・A `[REDACTED] x [REDACTED] Qc`）を、両経路の `--self-check` に入れた（`baselineLeak` かつ `absLeak`。B と同じ出力は後退でない）。単体テスト（`fuzz-occurrences.test.ts` 11 件）。位置合わせできない（null。探索の上限超過・出力が入力の伏せ字化として説明できない）ときだけ、出現の個数で比べる。生成器が一意な断片だけを作る方式は採らなかった（複合入力・K の形で、断片の重複を避けると生成の範囲が狭まるため） |
| M2（AO-029 自己検査に旧方式の比較が残る） | `fuzz-redaction-ao029.ts` の `baselineLeak` の判定と `slReg`（基準 `0478823` との比較）を、同じ出現ごとの判定（`regressesVsBaseline`）に置き換えた。`--self-check` に、指摘の例（入力 `--api_key CANARY CANARY KEEPNEXT`、B `--api_key [REDACTED] CANARY KEEPNEXT`）と、残る位置が入れ替わる出力を足した（入力のままの出力は後退・B と同じ出力は後退でない）。部分文字列の衝突（`SLQZK` と `SLQZK2`）は、生成側で避けた（`SLQZK2` を `SLWYB` に変えた） |
| L1（コメントと実装の不一致） | `cli-value.ts` の 2 か所（行継続で次の行の 1 語まで読む・次行の argv 要素を条件付きで読む）を、実装（K11・K12・R9 のとおり、次の物理行を対象外にする）に合わせて直した |

**R20 の再検証（head は PR に記載。実測の結果は、PR 本文にも同じ値を記載）**

| 測定 | 結果 |
|---|---|
| `npm run typecheck`・`git diff --check` | PASS・クリーン |
| `fuzz-redaction-vs-main.ts --self-check`・`fuzz-redaction-ao029.ts --self-check` | PASS（48 アサーション・改善 126 組／20 アサーション・改善 126 組）。終了コード 0 |
| 関連単体（`fuzz-occurrences.test.ts` 11 件・`cli-improvements.test.ts` 4 件・`known-cli-miss.test.ts` 9 件・`redaction-perf-scripts.test.ts` 12 件） | PASS |
| 差分ファジング（比較元 `0478823`。現行 B との `baselineLeak` 込み・出現ごと・保守的）`redactText` | seed 1・16・2・3 を各 **20 万件**（計 80 万件）。全 4 本で `baselineLeak`・`leak`・`idem`・`idemSub`・`marker`・`absLeak`・`overRedact*`・`aoCrossesLine` が 0、**終了コード 0**。`baselineMiss`: seed 1 が 3,192 件、seed 16 が 3,025 件、seed 2 が 3,140 件、seed 3 が 3,131 件（保守的な方式でも、R19 と同じ件数。曖昧さによる誤検出はなかった）。`other` 0 件 |
| 差分ファジング `--boundary` | seed 1・16・2・3 を各 **20 万件**（計 80 万件）。全 4 本で同じく全項目 0、**終了コード 0**。`baselineMiss`: seed 1 が 3,599 件、seed 16 が 3,386 件、seed 2 が 3,492 件、seed 3 が 3,504 件 |
| AO-029 の自己検査（`fuzz-redaction-ao029.ts`。seed 1・16・2・3 × 2 万件。絶対判定は各 1 万件） | 全シードで `fails` 0・`idemFails` 0・`passFixedFails` 0・`slReg` 0・`baselineLeak` 0・`absLeak` 0。終了コード 0 |
| 性能スイープ（単独実行） | 10 テスト PASS。閾値は緩めていない |
| perf-ratio（既定 9 回。全出力を保存。負荷 1 分平均 4.1 → 1.2） | `failed` 0・FAIL 行 0。引数の配列は `redactText` 297 ms/3 MB・伸び 1.93 倍、返却境界 464 ms/3 MB・伸び 1.97 倍（上限 600 ms・3 倍） |
| `npm test`・CI | 最終コミットでの結果は、PR 本文に記載（コミット・push のあとに再実行し、`gh pr checks 71` で CI の結果を確認した） |

### 未決・対象外（実装前に親が裁定するもの）

- 対象外（既知の取りこぼし）K1〜K16（AO-004 §5 の一覧と、この節の入力別の残留の表）。実装に進む前に、一覧を確認する（特に、K1 の `=` 形の複数行の引用、K6・K7・K11 の扱い。いずれも将来の改善を妨げない形で記録した）。
- `settleRanges` の対のない引用符の最後の引用符までの延長（R10 のクリップで、行をまたぐ部分は常に捨てられる）と、`quoteEnclosures` の区画の行継続の引き継ぎ（`endsWithLineContinuation`）は、AO-029 では**削除しない**（同じ行の出力が変わりうる）。削除は、出力を 1 文字も変えない最適化として、`--same-as` のファジングで同値を確認できる別の Issue で扱う（提案。AO-028 の方式）。
- **次の物理行への継続（K11）と次の行の argv の要素（K12）**は、ユーザー指示により今回の範囲外。将来の Issue で、上の「将来の Issue の候補」の論点（閉じ記号・既存の範囲との交差・予算枯渇後の判定・返却境界の語長・語の結合）を含めて設計し直す。
- 同じ行の伏せすぎ（`=` 形の区画も隣接する開き引用符もない JSON の 1 行〔NDJSON〕で、フラグの後ろが行末まで伏せられる）の影響は、実装 PR で、リポジトリの追跡ファイル全体を現行と新実装に通した差（AO-027 の「誤検出」と同じ測定）で記録する。

## AO-030（Issue #72）: JSON エスケープ空白を CLI 値の区切りとして読む

実装は親（Claude Opus 5.6）、独立レビューは codex `gpt-6.3-astra`（effort medium、読み取り専用）。実 LLM をテストに使っていない。

| 指摘 | 内容 | 裁定・対応 |
|---|---|---|
| R1-1 HIGH（product / regression） | `{"cmd":"--api_key\f:--password one\\\nCANARY KEEP"}` で、足した範囲が後続の `--password` を消し、次のパスが値の続きを読めず `CANARY` が残る。main は伏せる | **修正**。AO-030 の読みを使った入力だけ、AO-030 を除いた読みも固定点まで求め、それが伏せる元の位置が残る場合はその出力を使う（R16 の不変条件と同じ仕組み）。main との差分ファジングに行継続と後続フラグの部品を足し、修正前は 6 万件で後退 57 件、修正後は 12 万件で 0 件 |
| R1-2 LOW（documentation・main からある） | 区切りの後ろの値が `\\token…` のように `\t` などと読める形で始まると残る（K9）ことが、R2 に書かれていない | **R2 に K9 の例外として明記** |
| R2-1 HIGH（product / acceptance-unmet・main でも残る） | `{"cmd":"--token\fSECRET KEEP --api_key\f:--password one\\\nCANARY KEEP"}` で、R1-1 の対応が入力全体を AO-029 だけの読みに戻すため、無関係な `SECRET` が残る | 2 回の上限に達したため `escalate`。**ユーザーが「直してからマージ」と、上限を超える 3 回目のレビューを選択**。**修正**: 出力を戻さず、両方の読みが伏せた元の位置を初回に合わせて伏せ、固定点まで反復する（`combineReadings`）。AO-030 の読みを使った入力では、AO-029 なしの基準へ戻す側も同じ方法にした。main との差分ファジング（12 万件、`--token\fSECRET` を前に付けた絶対判定を追加）で、後退・残留・冪等性の破れは 0 件 |
