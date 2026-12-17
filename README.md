# Mochiya（餅屋）

契約済みの複数 AI コーディングエージェント（プロバイダー・モデル・推論強度・使用量プール）の適性と残量を踏まえ、タスクに必要な品質を保ちながら実行モードと担当モデルを判断するローカル動作の独立 OSS オーケストレーターです（最初の統合先: T3 Code、非改造前提、Linux / Windows ネイティブ / macOS 対応・WSL2 非必須）。

- **現在のフェーズ**: **Phase 1 実装・検証・独立レビュー完了（Skill MVP / 助言モード）** — AO-001 確定、AO-004・AO-005 仕様作成済み（提案・Phase 1 受入確認待ち）、AO-006 実装済み。Phase 2（外部 Controller・SQLite 原子予約・MCP 強制）は着手前（No-go）
- **採用アーキテクチャ**: [ADR-001 段階的ハイブリッド構成](docs/adr/001-t3-integration.md)

> **Phase 1 の位置づけ（重要）**: Phase 1 の `mochiya` Skill は**明示起動・助言モード**です。予算予約・並列上限・スコープ・再委譲禁止のプログラム強制は未実装であり（Phase 2 対象）、通常チャット送信前の自動モデル切替は T3 Code 公開 API 非対応（`unsupported`）です。

---

## クイックスタート（Phase 1 Skill MVP）

詳細な手順・修飾子・プロバイダー別互換表・カスタマイズ方法は **[Phase 1 Skill 利用ガイド（日本語マニュアル）](docs/manual/phase1-skill-guide.md)** を参照してください。

```bash
# 1. 単一正本 skills/mochiya/ からプロジェクト内配置（.agents / .claude）へ同期（グローバル設定は変更しません）
node scripts/sync-skills.ts

# 2. バイト一致の検証
node scripts/sync-skills.ts --check

# 3. Phase 1 自動検証テスト（Node.js 24 / 外部依存なし）
node --test tests/phase1/skill-mvp.test.ts
```

T3 Code 上で **Restart agent session** 後、以下のように明示起動します（単体 CLI では Claude / Antigravity は `/mochiya`、Codex は `$mochiya`）：

- `$mochiya <開発指示>` — 標準（分析 → モード判定 → モデル選定 → 実行・検証）
- `$mochiya plan <開発指示>` — 計画のみ（編集・子の起動を行わない）
- `$mochiya review <対象>` — 読み取り専用の独立レビュー
- `$mochiya economy <開発指示>` — 品質下限内で消費効率優先
- `$mochiya quality <開発指示>` — 品質・検証優先

---

## 主要ドキュメント

| 領域 | ドキュメント |
|---|---|
| 利用マニュアル | [Phase 1 Skill 利用ガイド](docs/manual/phase1-skill-guide.md) |
| 確定・提案仕様 | [AO-001 全体設計原則（確定）](docs/specs/AO-001-design-principles.md) / [AO-004 タスク分析・実行モード](docs/specs/AO-004-task-analysis-and-modes.md) / [AO-005 ルーティング・使用枠管理](docs/specs/AO-005-routing-and-quota.md) |
| アーキテクチャ決定 | [ADR-001 T3 Code 統合方式](docs/adr/001-t3-integration.md) |
| 設定テンプレート（匿名） | [policies.yaml](config/policies.yaml) / [models.example.yaml](config/models.example.yaml) / [task-packet.template.yaml](config/task-packet.template.yaml) |
| 検証記録 | [Phase 0 判定一覧](docs/research/REPORT.md) / [Phase 1 実機検証記録](docs/research/phase1-skill-verification.md) / [委譲確認票・独立レビュー](docs/research/dispatch.md) / [利用条件](docs/research/providers.md) |
| バックログ・Phase 2 ゲート | [ISSUE_BACKLOG.md](ISSUE_BACKLOG.md) / [Phase 2 必須回帰ゲート（HIGH 7 件）](poc/phase2-regression-gates/README.md) |
| 初期構想・検証計画 | [REQUIREMENTS.md](REQUIREMENTS.md) / [PHASE0.md](PHASE0.md) |
