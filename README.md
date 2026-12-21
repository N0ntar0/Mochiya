# Mochiya（餅屋）

契約済みの複数 AI コーディングエージェント（プロバイダー・モデル・推論強度・使用量プール）の適性と残量を踏まえ、タスクに必要な品質を保ちながら実行モードと担当モデルを判断する、ローカル動作の独立 OSS オーケストレーターです。

- **最初の統合先**: [T3 Code](https://github.com/pingdotgg/t3code)（非改造前提）
- **対応環境**: Linux / Windows ネイティブ / macOS（**WSL2 非必須**）、Node.js 24 LTS
- **採用アーキテクチャ**: [ADR-001 段階的ハイブリッド構成](docs/adr/001-t3-integration.md)（Phase 1 Skill MVP → Phase 2 外部 Controller + stdio MCP + T3 Adapter → Phase 3 任意 Workflows）
- **ライセンス**: [MIT License](LICENSE)

---

## 実装済み機能と未実装機能

| フェーズ | 領域 | 状態 | 内容 |
|---|---|---|---|
| **Phase 0** | 技術検証・設計原則（AO-001〜003） | **完了** | T3 Code 統合方式決定（ADR-001）、0 トークン使用量取得調査、Phase 2 必須回帰ゲート（HIGH 7 件）の固定 |
| **Phase 1** | Skill MVP（AO-004〜006） | **実装・検証済み（実用可能）** | 明示起動・**助言モード** Skill（`$mochiya` / `/mochiya`、修飾子 `plan` / `review` / `economy` / `quality`）、単一正本同期スクリプト、匿名設定テンプレート、日本語マニュアル |
| **Phase 2A** | Controller Core・永続化・状態管理（AO-007） | **実装・CI 検証済み** | バックエンド中立な Zod 契約、設定ローダー、線形時間秘密値伏せ字化境界、決定的実行モード判定、単調状態機械、保守的失敗分類・累積リトライ予算、SQLite 永続化・write-ahead outbox 復旧（Linux / Windows / macOS 全 CI PASS） |
| **Phase 2B** | Quota Manager・Model Router（AO-008） | **実装・CI 検証済み** | 0 トークン経路の使用枠取得アダプター、全必須ウィンドウ一括判定・共有プール原子予約、ハードフィルタ優先の動的ルーティングエンジン |
| **Phase 2C** | MCP・CLI・T3 Adapter（AO-009） | **実装・3-OS CI 検証済み** | ローカル stdio MCP サーバー、`mochiya` CLI（`doctor` / `plan --dry-run` / `run` / `mcp`）、Platform BinaryResolver・ProcessRunner、T3 Thread Adapter |
| **Phase 3** | 自律実行・品質ゲート・フェイルオーバー（AO-010） | **実装・3-OS CI 検証済み** | 隔離 worktree の作成・決定的順次統合・安全な後片付け、リスク階層別品質ゲート・子の再委譲の事後監査、安全な使用制限フェイルオーバー、タスク DAG ランナー・再起動復旧・親モデル切替 |
| **Phase 3（実接続）** | 実行時構成の実接続・明示 opt-in（AO-016） | **実装・3-OS CI 検証済み** | 明示的な `--live` フラグによるライブカタログ・AgentRunner・QuotaSource の接続。詳細は **[実行時接続（`--live`）ガイド](docs/manual/live-runtime-guide.md)** を参照 |
| **Phase 5（一部）** | インストール・汎用化（AO-014） | **一部実装（3 OS 実機の手動検証・公開前の判断事項は未完了）** | プロジェクト内インストーラー／アンインストーラー（台帳・退避・`--dry-run`）、明示同意のグローバル導入、設定の版移行（`config migrate`）、`doctor` 拡張、他基盤アダプターガイド。詳細は **[インストールガイド](docs/manual/install-guide.md)** / **[アダプターガイド](docs/manual/adapter-guide.md)** |
| **Phase 3（任意）** | T3 Workflows 連携（AO-011） | **承認不要範囲を実装（隔離 E2E 済み・`T3.agent` 実モデル検証と Issue クローズは承認待ち）** | Labs Workflows（`workflowsEnabled: true`）を自分で有効にした環境向けの薄い耐久アダプター（`workflows/`）。既定（Labs OFF）では使わず、AO-010 までで完結。詳細は **[T3 Workflows 連携ガイド](docs/manual/workflows-guide.md)** |
| **Phase 4** | 実績統計（AO-012） | **実装・3-OS CI 検証済み** | 実行実績の記録、層別統計（母数・Wilson 区間・フラグ）、ポリシー調整履歴、`mochiya stats` / MCP `get_model_statistics`。詳細は **[統計ガイド](docs/manual/statistics-guide.md)** |
| **Phase 4（任意）** | 自動最適化（AO-013） | **仕様のみ（実装は実績データが揃うまで保留）** | 自動調整の条件・ロールバック規則・必要サンプル数を [AO-013 仕様](docs/specs/AO-013-auto-optimization.md) で定義 |
| **非対応** | 通常チャット送信前の自動モデル切替 | **`unsupported`** | T3 Code 公開 API 非対応のため対象外（明示起動・外部オーケストレーションで対応） |

> **現在の利用上の注意**: Controller（Phase 2〜3）のコードはマージ済みですが、既定の実行構成にはライブモデルカタログ・エージェント起動（AgentRunner）・実使用枠取得がまだ接続されていません。そのため `mochiya run` や MCP の `dispatch_task` は全経路を `catalog-missing` として安全側に停止し、何も起動しません。日常の開発で実用できるのは、`$mochiya` Skill（Phase 1・**明示起動・助言モード**）と、CLI の `doctor` / `plan --dry-run`（判断の記録のみ・外部起動なし）です。予算予約・並列上限・書込みスコープ・再委譲禁止のプログラム強制は、実行時の接続が入るまで実運用では有効になりません。明示 opt-in の `--live`（[クイックスタート 4](#4-実行時の接続live明示-opt-in)）でライブカタログ・課金/使用量確認・T3 起動を接続できます（既定は変わりません）。

---

## クイックスタート

### 1. 開発・検証テストの実行

テストおよび CI はすべてモックと匿名 fixture のみで動作し、**実 LLM 呼出し・プロバイダー認証・契約使用量の消費は一切行いません**。

```bash
# 依存関係のインストール（Node.js 24 LTS）
npm ci

# 型チェック・Skill 同期検証・YAML 設定検証・単体・統合・PoC 回帰ゲートを一括実行
npm test
```

### 2. Phase 1 Skill MVP の配置（プロジェクト内限定）

```bash
# 単一正本 skills/mochiya/ からプロジェクト内配置（.agents / .claude）へ同期
# ※ ~/.claude / ~/.codex / ~/.gemini / ~/.t3 等のグローバル設定は変更しません
npm run sync:skills

# バイト一致の検証
npm run check:skills
```

他のプロジェクトへ導入する場合は、インストーラーを使います（既存ファイルを破壊せず、再実行しても安全で、台帳に基づいて元へ戻せます）。詳細は **[インストールガイド](docs/manual/install-guide.md)**。

```bash
# 計画だけを表示（何も書かない）→ 導入 → 状態確認 → 削除。<mochiya> はこのリポジトリ、<project> は対象プロジェクト
node <mochiya>/scripts/install.ts install --project <project> --dry-run
node <mochiya>/scripts/install.ts install --project <project>
node <mochiya>/scripts/install.ts status --project <project>
node <mochiya>/scripts/install.ts uninstall --project <project>
```

別内容の既存ファイルは `--yes` を付けるまで上書きせず（差分サマリを表示。上書き時は必ず `.mochiya/backups/<timestamp>/` へ退避）、アンインストールは台帳に記録され現行の配布ファイルに含まれる未変更のファイルだけを削除します。配置先がホームディレクトリ自身のプロジェクト内導入は拒否します。グローバル導入（`--global --yes`）は利用者自身が明示したときだけの任意機能で、エージェントは代行しません。

T3 Code 上で **Restart agent session**（コマンドパレット `Ctrl+K` / `Cmd+K` から実行）後、以下のように明示起動します（単体 CLI では Claude / Antigravity は `/mochiya`、Codex は `$mochiya`）。詳細は **[Phase 1 Skill 利用ガイド](docs/manual/phase1-skill-guide.md)** を参照してください。

- `$mochiya <開発指示>` — 標準（分析 → モード判定 → モデル選定 → 実行・検証）
- `$mochiya plan <開発指示>` — 計画のみ（編集・子の起動を行わない）
- `$mochiya review <対象>` — 読み取り専用の独立レビュー
- `$mochiya economy <開発指示>` — 品質下限内で消費効率優先
- `$mochiya quality <開発指示>` — 品質・検証優先

### 3. Controller CLI（環境診断と判断の記録）

```bash
# 環境診断（OS・Node 版・t3/claude/codex/agy の解決・設定と版・Skill 同期・導入台帳・課金証拠・カタログ・使用枠の状態）
node src/cli/index.ts doctor

# 個人用設定を使う場合（.mochiya/ は .gitignore 済み。個人の契約情報はコミットしない）
node src/cli/index.ts doctor --models .mochiya/models.yaml

# 判断だけを記録する（外部起動なし）
node src/cli/index.ts plan --dry-run --input plan.yaml --models .mochiya/models.yaml
```

```bash
# 設定の版検出と既知の改名の移行（既定は dry-run。--write で <file>.bak-<timestamp> へ退避してから書き換え）
node src/cli/index.ts config migrate --models .mochiya/models.yaml
```

個人用設定は [config/models.example.yaml](config/models.example.yaml) をコピーし、T3 Code の `orchestrator_capabilities` で確認した実在のモデル ID だけを書きます。

タスク 1 件分の最小入力（タスクファイル）から `plan` / `packet` を整合して組み立てる `run --task` / `plan --dry-run --task` / `task show` は [docs/manual/task-input-guide.md](docs/manual/task-input-guide.md) を参照してください。

### 4. 実行時の接続（`--live`、明示 opt-in）

既定の構成は何も起動しません。T3 のライブカタログ・0 トークンの課金/使用量確認・`T3AgentRunner` を接続するには、`--live` を付けます（`plan` / `run` / `mcp` / `doctor`）。カタログは T3 の `orchestrator_capabilities` の出力を MCP の `submit_catalog_snapshot` か `--catalog <file>` で渡します（`--catalog` は `--live` 専用）。有効なスナップショットが無ければ全ルート `catalog-missing` で安全停止します。

```bash
# 接続状態の診断（カタログ・課金区分・プール別の使用量）
node src/cli/index.ts doctor --live --catalog caps.json

# 管理実行（unknown / paid-api の課金・不明な使用量・古いカタログは自動委譲しない）
node src/cli/index.ts run --live --catalog caps.json --input run.yaml --models .mochiya/models.yaml

# MCP サーバー（--live のときだけ submit_catalog_snapshot ツールを公開）
node src/cli/index.ts mcp --live --models .mochiya/models.yaml
```

`plan.yaml`（`plan_task` の引数）と `run.yaml`（`{ plan, packet, ... }`）は形式が異なります。入力例と `refreshQuota: true` の位置は、[実行時接続（`--live`）ガイド](docs/manual/live-runtime-guide.md)を参照してください。

---

## プライバシー・安全性・個人環境設定の除外方針

- **安全な既定値**: `allowPaidApi: false` 固定、課金区分 `unknown` は常時除外、使用量不明を残量 100% とみなさない設計を契約・テストの両面で強制しています。
- **個人環境設定の非同梱**: リポジトリに含める設定は匿名テンプレート（[config/policies.yaml](config/policies.yaml) / [config/models.example.yaml](config/models.example.yaml) / [config/task-packet.template.yaml](config/task-packet.template.yaml)）のみとし、個人契約名・モデル優先順位・実機絶対パス・秘密情報・ローカル検証メモ（`LOCAL_RUN.md` 等）は一切含めません。
- **永続化境界の秘密値遮断**: SQLite 永続化層はホワイトリスト保存と線形時間伏せ字化・冪等キーの不可逆ハッシュ化を強制し、全永続テーブルと WAL 生バイトに秘密値が残留しないことを回帰テストで検証しています。
- **グローバル設定の無断変更禁止**: スクリプト・テストはプロジェクト外（ホーム配下の各エージェント設定ディレクトリ）を参照・変更しません。

---

## 主要ドキュメント

| 領域 | ドキュメント |
|---|---|
| 仕様正本（GitHub Issues） | [ISSUE_BACKLOG.md（AO-001〜AO-028 索引・ロードマップ）](ISSUE_BACKLOG.md) |
| 利用マニュアル | [Phase 1 Skill 利用ガイド](docs/manual/phase1-skill-guide.md) / [インストール・診断・アンインストールガイド](docs/manual/install-guide.md) / [実行時接続（`--live`）ガイド](docs/manual/live-runtime-guide.md) / [実績・統計ガイド（`mochiya stats`）](docs/manual/statistics-guide.md) / [他基盤アダプター追加ガイド](docs/manual/adapter-guide.md) / [T3 Workflows 連携ガイド（任意・Labs）](docs/manual/workflows-guide.md) |
| 技術仕様 | [AO-001 全体設計原則（確定）](docs/specs/AO-001-design-principles.md) / [AO-004 タスク分析・実行モード](docs/specs/AO-004-task-analysis-and-modes.md) / [AO-005 ルーティング・使用枠管理](docs/specs/AO-005-routing-and-quota.md) |
| アーキテクチャ決定 | [ADR-001 T3 Code 統合方式](docs/adr/001-t3-integration.md) |
| 開発ガイド | [AGENTS.md](AGENTS.md) |
| 設定テンプレート（匿名） | [policies.yaml](config/policies.yaml) / [models.example.yaml](config/models.example.yaml) / [task-packet.template.yaml](config/task-packet.template.yaml) |
| 検証・レビュー証跡 | [Phase 0 判定一覧](docs/research/REPORT.md) / [Phase 1 実機検証](docs/research/phase1-skill-verification.md) / [委譲確認票・独立レビュー](docs/research/dispatch.md) / [利用条件](docs/research/providers.md) |
| 公開準備・回帰ゲート | [公開前最終チェックリスト（AO-015。配布物衛生・証跡コマンド・未確認の無人経路の既定無効は §4）](docs/release/public-readiness-checklist.md) / [Phase 2 必須回帰ゲート（HIGH 7 件）](poc/phase2-regression-gates/README.md) |

---

## ライセンス

[MIT License](LICENSE)（Copyright (c) 2026 N0ntar0）
