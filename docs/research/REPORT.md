# Mochiya | Phase 0 判定一覧

- **実施日**: 2026-12-18 (JST)
- **対象バージョン**: T3 Code `v0.1.16`（Windows Desktop + WSL2 runtime） / Node.js `v24.22.1` / pnpm `11.7.0` / git `2.56.0`
- **実施環境**: Ubuntu 24.04.2 LTS on WSL2（クロスプラットフォーム設計前提、Windows ネイティブ・macOS 実機は未検証）
- **独立レビュー**: GPT-6.3 Astra High（`codex` / `gpt-6.3-astra`, `reasoningEffort: high`、未関与モデルによる読み取り専用レビュー完了・親裁定反映済み）
- **判定基準**: `PASS / PARTIAL / FAIL / NOT AVAILABLE / BLOCKED`（実測・公式資料・モックを区別し、文書やモックだけで実機成功としない）

| ID | 検証記録 | 判定 | 根拠の種別 | 後続Issue候補 |
|---|---|---|---|---|
| P0-01 | [実行環境インベントリ](environment.md) | `PASS` | 実測 + 公式資料（WSL2 ホスト範囲内。Win/macOS は未検証） | AO-002, AO-014 |
| P0-02 | [スレッド制御・モデル切替](thread-control.md) | `PASS` | 実測 + 公式資料 + モック (13/13)（CLI 範囲内。`exit 2` 未実測） | AO-002, AO-009 |
| P0-03 | [モデル・権限カタログ](model-catalog.md) | `PARTIAL` | 実測 + 公式資料（CLI 一覧・`--runtime-mode` なし） | AO-002, AO-005, AO-009 |
| P0-04 | [使用枠の取得（最重要）](quota-access.md) | `PARTIAL` | 実測 + 公式資料 + モック (31/31)（UI 比較未実施・PoC 境界欠陥あり） | AO-003, AO-005, AO-008 |
| P0-05 | [Workflow最小PoC](workflows.md) | `PARTIAL` | 隔離サーバー実測 + 公式資料（ライブ Labs OFF、`agent` step・timeout 未実測） | AO-002, AO-010, AO-011 |
| P0-06 | [委譲・並列・worktree](delegation.md) | `PARTIAL` | 実測 (委譲 4 件 + 実 Git PoC) + 公式資料（子再委譲露出・rename 迂回・持続スロット未実装） | AO-006, AO-010 |
| P0-07 | [入り口と親モデル制御](entrypoint.md) | `PARTIAL` | 公式資料 + 実測（送信前自動ルーティング非対応） | AO-006, AO-009, AO-011 |
| P0-08 | [失敗・停止・復旧](recovery.md) | `PARTIAL` | モック / SQLite PoC + 公式資料（照合再開・分類・カウンタ反例あり） | AO-007, AO-009, AO-010 |
| P0-09 | [セキュリティ・予算強制範囲](enforcement.md) | `PARTIAL` | 実測 + モック + 公式資料（Bearer 伏せ字欠陥・CLI 検証漏れあり） | AO-008, AO-009, AO-015 |
| P0-10 | [統合方式決定](integration.md) | `PASS` | 実測 + 公式資料 + [ADR-001](../adr/001-t3-integration.md)（独立レビュー反映済み） | AO-001, AO-014, AO-015 |

## Phase 1への判断

- **総合判定**:
  - **Phase 1（明示起動・助言専用の Skill MVP: AO-004〜006）**: **条件付き Go**（ユーザー承認および Phase 1 受入条件の合意後に着手可）。
  - **Phase 2 以降の無人管理実行（AO-007〜011）**: **現時点では No-go**（独立レビューで検出された 7 件の HIGH 欠陥を必須回帰テスト・実装ゲートとして解消することが着手の前提条件）。
- **Skill による手動補助の可否**: **可（Go）** — `.agents/skills/mochiya/`・`.claude/skills/mochiya/` 経由で明示起動し、単体/委譲選択・タスクパケット・既存 `delegate_task` を補助できる。**強制力なし（助言のみ）を明示する**ことが前提。
- **自動ルーティングの可否**:
  - **通常チャット送信前の透過的自動ルーティング**: **不可（`unsupported`）**（T3 `v0.1.16` に公開 pre-send hook なし）。
  - **明示起動による管理型自動ルーティング（Phase 2〜）**: **条件付き可** — 外部 Controller + `t3 thread` CLI（アイドル確認 → カタログ検証 → `configure` → `send`）で技術的には実現可能だが、Phase 2 実装前に HIGH 欠陥（スレッド直列化・課金/権限検証・原子再検証等）の解消が必要。
- **使用枠の信頼性・取得不能時の動作**:
  - 対象 3 プロバイダーすべてで認証情報非抽出・0 トークン取得を確認（Antigravity `agy usage --json`、Codex `codex app-server` `account/rateLimits/read`、Claude `claude -p "/usage"` + `auth status`）。
  - ただし Claude `/usage` JSON は未文書化形式であり、取得に各 0.7〜8.0 秒掛かるため、TTL キャッシュ（300s / 最小 60s）＋必須ウィンドウ検証＋失敗/不明時は `null` として **決して 100% 扱いせず手動確認または `PAUSED` へ縮退**する。
- **強制できる制約と迂回可能な経路**:
  - **強制可能（Phase 2 管理モードで HIGH 修正後）**: 予算予約・共有プール排他・課金 API/不明課金拒否・Controller 並列スロット・冪等重複起動防止・worktree 統合前スコープ（rename 両端含む）/lockfile/未コミット保護・構造化秘匿値ログ非保存。
  - **迂回可能／強制不可**: T3 UI からの直接送信、子スレッドへの `delegate_task` 露出による再委譲、プロバイダーネイティブサブエージェント、他アプリ・別端末での枠外消費。
- **委譲確認・利用条件・独立レビューの要約**:
  - 詳細は [利用条件](providers.md)、[委譲確認票](dispatch.md)、[ADR-001](../adr/001-t3-integration.md) を参照。
  - 親（Antigravity `gemini-4-neon` High）から Claude Sonnet 5.5 / Opus 5.5 へ計 3 件、GPT-6.3 Astra High（Codex）へ独立レビュー 1 件の計 4 件の委譲で希望と実行先の一致・サブスク経路を確認済み。同時最大 2 子制約を遵守。
  - GPT-6.3 Astra High の独立レビューにより 7 件の HIGH 欠陥・7 件の MEDIUM 指摘・2 件の LOW 指摘を検出。親が全件採択し、P0-04/05/06/08/09 を `PARTIAL` へ厳格化、`.gitignore` と `providers.md` を即時修正し、HIGH 7 件を Phase 2 必須ゲートとして `ISSUE_BACKLOG.md` へ反映済み。
- **未解決の重大事項・必要な承認・次の Issue**:
  1. **ローカル Git リポジトリ初期化の承認**（未 `git init`、`:Zone.Identifier` は `.gitignore` に追加済み。`git init`・初期コミット・リモート GitHub 作成・Issue 投入の要否）。
  2. **Phase 1 着手承認**（AO-001 確定 → AO-004 / AO-005 仕様確定 → AO-006 Skill MVP）。
  3. **Phase 2 以降の必須ゲート・未検証事項**: 独立レビュー HIGH 7 件の修正と回帰テスト、Windows ネイティブ / macOS 実機 CI、外部 MCP (`/mcp` OAuth) 検証、Labs Workflows 有効化時の承認と `T3.agent` 実課金検証。
- **変更・作成ファイル・再現手順・試験結果**:
  - PoC 群: `poc/t3-thread-cli/`（13 PASS）, `poc/quota-and-budget/`（31 PASS）, `poc/worktree-and-recovery/`（4 PASS）, `poc/workflow-poc/`（隔離 T3 サーバー実測済み）。
  - 一括テスト再現コマンド:
    ```bash
    node --test poc/t3-thread-cli/t3-cli-adapter.test.ts \
      poc/quota-and-budget/quota-engine.test.ts \
      poc/worktree-and-recovery/worktree-and-recovery.test.ts
    ```
  - 実行結果: **48 / 48 PASS**（親実測 680 ms / 独立レビュー再現 662 ms、Node `v24.22.1`、外部依存なし）。※ PoC 既存テスト外の境界反例 7 件は [dispatch.md](dispatch.md) に記録。
