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
| **Phase 2B** | Quota Manager・Model Router（AO-008） | **未実装** | 実使用枠取得、共有プール原子予約、動的ルーティングエンジン |
| **Phase 2C** | MCP・CLI・T3 Adapter（AO-009） | **未実装** | stdio MCP サーバー、T3 CLI Adapter 実機連携 |
| **Phase 3〜5** | 自律実行・統計・配布整備（AO-010〜014） | **未実装** | Worktree 隔離・統合自動化、任意 Workflows 連携、実績統計、インストーラー |
| **非対応** | 通常チャット送信前の自動モデル切替 | **`unsupported`** | T3 Code 公開 API 非対応のため対象外（明示起動・外部オーケストレーションで対応） |

> **現在の利用上の注意**: 現時点で実用提供している `$mochiya` Skill（Phase 1）は**明示起動・助言モード**です。実運用時の予算予約・並列上限・書込みスコープ・再委譲禁止のプログラム強制は Phase 2B〜2C 完了後に有効化されます。

---

## クイックスタート

### 1. 開発・検証テストの実行（Phase 1 + Phase 2A）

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

T3 Code 上で **Restart agent session** 後、以下のように明示起動します（単体 CLI では Claude / Antigravity は `/mochiya`、Codex は `$mochiya`）。詳細は **[Phase 1 Skill 利用ガイド](docs/manual/phase1-skill-guide.md)** を参照してください。

- `$mochiya <開発指示>` — 標準（分析 → モード判定 → モデル選定 → 実行・検証）
- `$mochiya plan <開発指示>` — 計画のみ（編集・子の起動を行わない）
- `$mochiya review <対象>` — 読み取り専用の独立レビュー
- `$mochiya economy <開発指示>` — 品質下限内で消費効率優先
- `$mochiya quality <開発指示>` — 品質・検証優先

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
| 仕様正本（GitHub Issues） | [ISSUE_BACKLOG.md（AO-001〜AO-015 索引・ロードマップ）](ISSUE_BACKLOG.md) |
| 利用マニュアル | [Phase 1 Skill 利用ガイド](docs/manual/phase1-skill-guide.md) |
| 技術仕様 | [AO-001 全体設計原則（確定）](docs/specs/AO-001-design-principles.md) / [AO-004 タスク分析・実行モード](docs/specs/AO-004-task-analysis-and-modes.md) / [AO-005 ルーティング・使用枠管理](docs/specs/AO-005-routing-and-quota.md) |
| アーキテクチャ決定 | [ADR-001 T3 Code 統合方式](docs/adr/001-t3-integration.md) |
| 開発ガイド | [AGENTS.md](AGENTS.md) |
| 設定テンプレート（匿名） | [policies.yaml](config/policies.yaml) / [models.example.yaml](config/models.example.yaml) / [task-packet.template.yaml](config/task-packet.template.yaml) |
| 検証・レビュー証跡 | [Phase 0 判定一覧](docs/research/REPORT.md) / [Phase 1 実機検証](docs/research/phase1-skill-verification.md) / [委譲確認票・独立レビュー](docs/research/dispatch.md) / [利用条件](docs/research/providers.md) |
| 公開準備・回帰ゲート | [公開前最終チェックリスト（AO-015）](docs/release/public-readiness-checklist.md) / [Phase 2 必須回帰ゲート（HIGH 7 件）](poc/phase2-regression-gates/README.md) |

---

## ライセンス

[MIT License](LICENSE)（Copyright (c) 2026 N0ntar0）
