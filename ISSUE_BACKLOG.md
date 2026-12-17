# Mochiya | GitHub Issue投入用バックログ

仕様正本はGitHub Issues。以下の番号は論理IDであり、GitHubの実際の採番を仮定しない。作成時に相互参照を実際の番号へ置換する。リポジトリは独立、初期はprivateを推奨。公開・リモート作成・pushはユーザーの承認を得る。

> **Phase 1 反映済み（2026-12-18）**: ローカル Git 初期化、Phase 0 HIGH-6 先行修正＋HIGH 7 件回帰ゲート固定、AO-001 確定、AO-004・AO-005 仕様策定、AO-006 Skill MVP 実装・3 プロバイダー実機検証、および GPT-6.3 Astra High による Phase 1 独立レビューと全指摘（H1〜H3, M1〜M7, L1〜L2）の修正を完了した。Phase 2（AO-007〜009）は引き続き未着手（No-go）。

ラベル: `phase:0`〜`phase:5`, `type:spec`, `type:research`, `type:implementation`, `type:test`, `priority:critical`, `blocked`。Issue本文は目的、要件、受入基準、依存、範囲外を持ち、関連するREQUIREMENTS.mdの内容を取り込む。

## AO-001 全体仕様・設計原則
- Phase: 0 / type:spec / 状態: **確定（[AO-001-design-principles.md](docs/specs/AO-001-design-principles.md)）**
- 目的: プロジェクトの設計思想・クロスプラットフォーム OSS 方針・非目標を確定。
- 内容: REQUIREMENTS §1–3, §13–16、利用枠の有効活用、追加課金禁止、独立リポジトリ、T3非改造、WSL 非必須のクロスプラットフォーム抽象化（Linux / Windows ネイティブ / macOS）。
- 受入: MUST/SHOULD と `verified / proposed / unsupported / blocked` が区別され、仕様正本の運用・規約境界（技術的可否と無人実行許可の分離）を記載。
- 依存: なし。

## AO-002 T3 Code統合技術検証
- Phase: 0 / type:research / priority:critical / 状態: **Phase 0 完了（[REPORT.md](docs/research/REPORT.md)）**
- 内容: PHASE0 P0-01〜03, P0-05〜10。WSL2 実機、`t3` CLI/MCP、隔離 Workflows、worktree、モデル切替、起動入口、制約。
- 受入: 対応表、再現可能 PoC（`poc/t3-thread-cli/`, `poc/workflow-poc/`, `poc/worktree-and-recovery/`）、[ADR-001](docs/adr/001-t3-integration.md)、未検証事項（Win/macOS 実機・外部 MCP OAuth・`T3.agent` 実課金）と代替方式。AO-003 と統合して判断済み。
- 依存: AO-001。

## AO-003 使用量取得・共有プール検証
- Phase: 0 / type:research / priority:critical / 状態: **Phase 0 完了（[quota-access.md](docs/research/quota-access.md)）**
- 内容: PHASE0 P0-04。短期 (5h)・長期 (7d)・モデル固有枠 (`weekly_scoped` / `limitId`)、鮮度、共有枠分離（例: `claudeAgent` と `antigravity` 3P 枠の分離）、観測と推定の区別。
- 受入: 3 プロバイダーの 0 トークン取得実測（`agy usage --json`, `codex app-server` `account/rateLimits/read`, `claude -p "/usage"` + `auth status`）、匿名 fixture（`poc/quota-and-budget/fixtures/`）、31/31 自動テスト、未文書化 JSON 破壊時の `unknown` 縮退方針、希望と実行先・課金経路の観測可否記録（[dispatch.md](docs/research/dispatch.md)）。
- 依存: AO-001, AO-002の環境インベントリ。

## AO-004 タスク分析・実行モード仕様
- Phase: 1 / type:spec / 状態: **Phase 1 完了（[AO-004-task-analysis-and-modes.md](docs/specs/AO-004-task-analysis-and-modes.md)・独立レビュー反映済み）**
- 内容: REQUIREMENTS §4–5。複雑さ・規模・リスク・独立性を分離し、A〜Eの選択条件・Skill 修飾子 5 種・TaskPacket スキーマを定義。Git 未初期化・未コミット変更があるワークスペースでは並列 Mode D を自動抑止する条件を含める。
- 受入: 低リスクの文言修正、密結合の難題、独立した大規模変更、抑止・降格、高リスク移行の 5 例で判定でき、通常チャット送信前自動切替は非対象（明示起動前提）と明記。
- 依存: AO-001, AO-002。

## AO-005 ルーティング・使用枠管理仕様
- Phase: 1 / type:spec / 状態: **Phase 1 完了（[AO-005-routing-and-quota.md](docs/specs/AO-005-routing-and-quota.md)・独立レビュー反映済み）**
- 内容: REQUIREMENTS §6–7, §16。6 軸の独立モデル選定、ハード制約、**`accountPoolId`（契約共有枠）と `modelScopedPoolIds[]`（モデル固有枠）の明示的分離**、匿名 4 プール例、スコア、SQLite 原子予約、未知値、切替コスト、キャッシュ TTL（300s / 最小間隔 60s）、プラン縮小時の再評価、保守的反映判定（過早解放防止）。
- 受入: 低品質候補・課金候補・課金不明候補・期限切れ/null/必須ウィンドウ欠落枠の拒否、枠リセット直前/直後の判定例、プラン縮小（Max→Pro）・古い残量・未精算予約保持、同一モデル別経路独立評価、`/usage` JSON 破損時の縮退モック仕様を含む。
- 依存: AO-003, AO-004。

## AO-006 Skill MVP
- Phase: 1 / type:implementation / 状態: **Phase 1 完了（[SKILL.md](skills/mochiya/SKILL.md)・[利用ガイド](docs/manual/phase1-skill-guide.md)・[実機検証記録](docs/research/phase1-skill-verification.md)・独立レビュー反映済み）**
- 内容: 単一正本 `skills/mochiya/SKILL.md` ＋ `agents/openai.yaml`、クロスプラットフォーム同期スクリプト `scripts/sync-skills.ts`（`.agents/skills/mochiya/`・`.claude/skills/mochiya/` バイト一致・リンク境界検査）、匿名設定テンプレート（`config/policies.yaml`, `config/models.example.yaml`, `config/task-packet.template.yaml`）、日本語利用ガイド、自動検証テスト（29/29 PASS・LF/CRLF 両対応）。
- 受入: Claude (`/mochiya`) / Codex (`$mochiya`) / Antigravity (`/mochiya`) で実機明示起動を確認し、全 6 受入シナリオ（軽微 Mode A、密結合 Mode B、大規模範囲設定＋抑止、課金不明/API 拒否、使用量不明/プラン縮小停止、高リスク承認ゲート＋親モデル切替デッドロック回避＋助言非強制明示）を検証完了。
- 依存: AO-002〜005。

## AO-007 Controller core・設定・状態管理
- Phase: 2 / type:implementation
- 内容: Zod 契約、単調な state machine、YAML 設定、バックエンド中立の `Storage` / `AgentRunner` / `QuotaSource` 契約、決定ログ、SQLite（Node LTS 対応版固定）、`dispatch_intents` 冪等性、Dry run、正規化済み保守的失敗分類器。
- 受入（**Phase 0・Phase 1 独立レビュー必須回帰ゲート含む**）:
  - 永続化境界でのホワイトリスト保存（生 stderr・未許可エラーオブジェクト非保存）、冪等キーの不可逆変換による一意性維持＋シリアライズ前の構造化フィールド伏せ字化＋**全永続テーブル（各 1 行以上存在確認済み）に対する個別秘密値（引用符付き/複数行 Bearer・Basic・Token・Cookie・複合キー含む）非存在アサーション**。
  - 単調状態遷移（`settled` / `released` 予約を `not-started` で再開不可）、タスク単位排他（未解決 attempt 存在下での別 attempt 起動拒否）、中断 `INTENT_RECORDED` 状態の復旧。
  - 失敗分類の正規化（`needs-input` / `needs_input` 一貫分類、reset 時刻単独でのクォータ誤認禁止、`maxSameFailureRetries` / `maxModelSwitches` の永続累積カウント強制）。
  - 空白を含むチェックアウトパス・Windows CRLF 環境でも動作（`fileURLToPath()` + OS 一時ディレクトリ）。T3 非依存で単体テスト可能。YAML 設定の構文解析検証および境界値モード判定試験を含む。
- 依存: AO-004, AO-005。

## AO-008 Quota Manager・Router・予約
- Phase: 2 / type:implementation
- 内容: `QuotaSource` アダプター（Antigravity `agy usage --json`、Codex `app-server` `account/rateLimits/read`、Claude `/usage` + `auth status` + `rate_limit_event` 補助）、鮮度キャッシュ（TTL 300s / 最小 60s）、ウィンドウ単位マージとスキーマ破壊耐性、`BEGIN IMMEDIATE` 原子予約、共有枠（`accountPoolId`）とモデル固有枠の分離、永続実行スロット管理。
- 受入（**Phase 0 独立レビュー必須回帰ゲート含む**）:
  - `plan-change-pending` 中の起動要求を原子再検証（プール状態・epoch・鮮度・課金・残量）で確実に拒否。
  - 負値・NaN・無限大など不正な消費予測値を拒否し、全該当ウィンドウ網羅＋安全バッファを強制。
  - scoped のみ報告や部分更新で必須ウィンドウが欠落・消失した場合に `ok: true, windows: []` とせず `unknown` 縮退。
  - 無変化スナップショットで精算済み消費を「反映済み」と誤認せず、部分変化時も観測差分で裏付けられた分のみ減算して未反映残差を保守的に保持（過早解放を禁止）。
  - 完了まで保持される永続同時実行スロットで同時最大子数（既定 2）を強制。競合予約ゲートは安全バッファ整合条件（残 20・バッファ 10 に 7+7 → 1 件承認）で検証。
- 依存: AO-003, AO-005, AO-007。

## AO-009 MCP・CLI・T3 Adapter
- Phase: 2 / type:implementation
- 内容: REQUIREMENTS §11、クロスプラットフォーム `BinaryResolver` / `ProcessRunner`（`MOCHIYA_T3_BIN` → PATH → OS 別探索、Windows `.cmd` shim 対応、WSL 非必須）、`T3ThreadAdapter`、Mochiya ローカル stdio MCP サーバー、`mochiya doctor`、外部 T3 MCP (`/mcp` OAuth) アダプター。
- 受入（**Phase 0 独立レビュー必須回帰ゲート含む**）:
  - `start` / `configure` / `send` の全経路で「明示許可ルート・課金種別・モデル slug 事前検証・スレッド単位直列化・厳格アイドル確認・権限モード照合・切替後反映検証」を強制し、API 課金や未指定モデル実行を遮断。
  - 予約なしの管理経路起動拒否、同一冪等キーの重複起動防止、希望と実際の実行先・課金経路の観測可否記録。
  - Linux / Windows ネイティブ / macOS の 3 OS CI で基本アダプターテストを実行。
- 依存: AO-002, AO-007, AO-008。

## AO-010 自律実行・品質ゲート・フェイルオーバー
- Phase: 3 / type:implementation
- 内容: REQUIREMENTS §8–10。タスク DAG、外部 Controller 主導の親子切替（Portable Handoff 16k 制約を補うチェックポイント再提示）、隔離 Git worktree・統合前検査・順次統合、品質ゲート、承認、復旧、停止、T3 内部再試行と Controller 再試行の合算上限管理。
- 受入（**Phase 0 独立レビュー必須回帰ゲート含む**）:
  - Git 差分検証に NUL 区切り出力（`--name-status -z` 等）を用い、**read-only 配下からの rename によるスコープ迂回**を両端パス検査で確実に遮断。
  - レビュー済みコミット SHA を固定して統合し、保護ブランチ（`main` 等）への直接統合を禁止、dirty worktree を破壊削除せず保全。
  - 模擬使用制限で別枠へ安全切替（課金 API / 不明課金拒否）、失敗分類・上限超過停止、承認待ち、再起動時二重起動防止、終了後の再委譲事後監査ログ。
- 依存: AO-009。

## AO-011 T3 Workflows統合・E2E（オプション）
- Phase: 3 / type:implementation
- 内容: [ADR-001](docs/adr/001-t3-integration.md) に従うオプション耐久実行基盤（Labs `workflowsEnabled: true` 環境向け）。`step` 内から Mochiya Controller CLI を呼ぶ薄いワークフロー（完了まで保持する永続スロット連携・`ask` 承認・`store`・`--key` 冪等性・キャンセル済み run への `signal` 事前状態確認）。ACP ファンアウト失敗時の上流 #48702 緩和策を組み込む。
- 受入: REQUIREMENTS §14 の最終受入シナリオを専用隔離 repo で再現（`T3.agent` 構造化 step・timeout 含む）。通常チャット入口の制約と Labs 有効化の事前要件を明記。
- 依存: AO-010。

## AO-012 実績収集・統計・評価
- Phase: 4 / type:implementation
- 内容: モデル、effort、タスク分類、成功、観測消費（パーセントポイント・API 定価換算と明確に分離）、時間、再試行、レビュー、手直し。任意連携として T3 HTTP Quota Source (`usageLimitSources`) への予約後残量表示エクスポートを検討。
- 受入: 分類・母数・不確実性別表示、個別消費不明の明示、ポリシー調整を記録。
- 依存: AO-010（AO-011 は任意連携）。

## AO-013 自動最適化（オプション）
- Phase: 4 / type:spec
- 内容: シャドー評価、実績による適性更新、承認、ロールバック。
- 受入: 品質・権限・課金のハード制約を維持し、現行ルールとの比較結果を提示。
- 依存: AO-012。十分なデータがない場合は保留。

## AO-014 インストール・汎用化
- Phase: 5 / type:implementation
- 内容: インストーラー（`.agents/skills/`・`.claude/skills/` 連携含む）、アンインストール、`doctor`、設定移行、バージョン互換、Windows ネイティブ・macOS 実機 CI/検証、他基盤アダプター。
- 受入: Linux / Windows ネイティブ / macOS の新規環境で再現可能（WSL 非必須）、既存設定を破壊しない、公開は別途承認。
- 依存: AO-010, AO-012（AO-011 は任意連携）。

## AO-015 OSS配布前の確認
- 対象は初回公開前。判断材料は AO-001〜003 から記録し、AO-014 と連携する。Phase 0 の完了条件に公開作業を加えない。
- 名称と配布名（`mochiya` / `@mochiya-ai/cli`）の衝突、商標、npm スコープ所有権を確認。CLI 名とパッケージ名を分けてテストする。
- Apache-2.0（第一候補）/ MIT（次点）の選択を記録し、依存・同梱物のライセンスと帰属表示を確認。LICENSE、必要な NOTICE、第三者表示、README、SECURITY、CONTRIBUTING、データ取扱いとプロバイダー別の利用条件（[providers.md](docs/research/providers.md)）を整備する。
- 受入条件: 新規環境でのローカルパッケージ導入・削除、`LOCAL_RUN.md`・`:Zone.Identifier`・実機絶対パス・秘密情報・私的ログの非混入検査、未確認の無人自動実行経路が既定無効であること。公開判断と未解決事項を記録する。リモート作成、名前の登録、公開は別途承認を得る。

## 推奨実施順

```text
AO-001 (確定) → [AO-002 / AO-003 完了]
              → AO-004 / AO-005 → AO-006 (Phase 1 実用開始: Skill MVP)
              → AO-007 → AO-008 → AO-009 (Phase 2: Controller / MCP / T3 Adapter)
              → AO-010 → AO-011 (Phase 3: 自律実行 / 任意 Workflows 連携)
              → AO-012 → AO-013 (任意)
              → AO-014 → AO-015（初回公開前）
```

## 追加受入条件（要求仕様16章）

- AO-003・009 で希望と実際の実行先、課金経路の観測可否を記録する。
- AO-005・008 でプラン縮小、古い残量、未精算予約のあるケースをモック試験する（Phase 0 PoC で雛形検証済み）。
- AO-015 で個人用メモ（`LOCAL_RUN.md`）と実機情報が配布物に含まれないことを確認する。
