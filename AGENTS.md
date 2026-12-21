# AGENTS.md — Mochiya 開発ガイド

## 1. プロジェクトの目的
**Mochiya（餅屋）** は、契約済みの複数 AI コーディングエージェント（プロバイダー・モデル・推論強度・使用量プール）の適性と残量を踏まえ、品質を担保しながら実行モードと担当モデルを決定するローカル動作の独立 OSS オーケストレーターである。最初の統合先は T3 Code（非改造前提）で、Linux / Windows ネイティブ / macOS に対応する（**WSL2 は必須要件にしない**）。

採用構成は [ADR-001](docs/adr/001-t3-integration.md) の段階的ハイブリッド構成（Phase 1 Skill MVP 助言モード → Phase 2 外部 Controller + stdio MCP + T3 Adapter → Phase 3 任意 Workflows）。

## 2. 仕様正本とドキュメントの役割

| 場所 | 役割 |
|---|---|
| **GitHub Issues** | **仕様の正本**（要求仕様・実装範囲・受入条件・依存関係・変更履歴） |
| `docs/specs/` | 詳細な技術仕様・データ構造・アルゴリズム（AO-001 / AO-004 / AO-005 等） |
| `docs/adr/` | アーキテクチャ上の意思決定と選定理由（ADR-001 等） |
| `docs/research/` | 実機調査・技術検証・独立レビュー・裁定の証跡 |
| `ISSUE_BACKLOG.md` | GitHub Issue へのリンク・論理 ID（AO-番号）・依存関係・全体ロードマップの索引 |

- **同一仕様を複数箇所で独立管理しない**。仕様変更時は該当 GitHub Issue を先に更新し、関連する `docs/specs/`・`ISSUE_BACKLOG.md`・`skills/mochiya/SKILL.md` を同期する。

## 3. 作業開始時の読み込み手順（コンテキスト節約）
1. 担当する **GitHub Issue**（受入条件・実装範囲・対象外・回帰テスト項目）を最初に読む。
2. Issue に記載された**関連仕様書・関連 ADR・対象ディレクトリのコードのみ**を読む。
3. **無関係なファイルの全件読み込みを行わない**。`poc/` は過去検証スナップショットであり参照のみ可（本番流用禁止）。

## 4. 開発ブランチ・PR 運用
- `main` は安定版。**`main` への直接 push・force push・自動マージは禁止**。
- Issue 単位で開発ブランチを作成する（例: `feat/ao-007-controller-core`, `fix/ao-008-quota-validation`, `test/ao-009-adapter-integration`, `docs/ao-001-design-principles`）。
- 論理的な変更単位でコミットし、完了後に Pull Request を作成する。
- PR 本文には **関連 Issue（`Closes #N` 等）・変更内容と受入条件の対応・テスト結果・未解決事項・独立レビュー結果** を記載する。
- **ユーザーの明示承認までマージしない**。
- 複数エージェントが同時作業する場合は、所有パスと隔離 Git worktree を分離し、同一ブランチ・同一ファイルの並行編集を避ける。

## 5. テスト・検証方法
ローカル・CI ともに**実 LLM 呼出し・プロバイダー認証・契約使用量の消費を行わない**（モックと匿名 fixture のみ）。

```bash
npm run typecheck          # TypeScript strict 型チェック
npm run check:skills       # 単一正本 skills/mochiya/ と配置先のバイト一致検証
npm run check:config       # config/*.yaml の構文・Zod スキーマ検証
npm run test:unit          # 単体テスト + Phase 1 検証テスト
npm run test:integration   # 統合テスト + 全永続テーブル秘密値非残留テスト
npm run test:poc-gates     # Phase 0 PoC および Phase 2 必須回帰ゲート（HIGH 7 件）
npm test                   # 上記一括実行（型チェック・Skill同期・設定検証・単体・統合・PoCゲート）
```

- 未実行・環境不備のテストを PASS 扱いしない（`not-run` と明記）。
- `skills/mochiya/` を変更した場合は必ず `node scripts/sync-skills.ts` を実行し、`--check` の PASS を確認する。

## 6. 禁止事項
- **`poc/` コードの本番（`src/`）流用禁止**: Phase 0 PoC には既知欠陥があるため、`src/` は仕様と回帰ゲートに基づき新規実装する。
- **ハードコード禁止**: 契約名・モデル ID・個人優先順位をコアや公開既定値に埋め込まない。
- **課金・不明値の緩和禁止**: `allowPaidApi: false` 既定、`unknown` 課金は常時除外、使用量不明を残量 100% とみなさない。
- **グローバル設定・無承認操作の禁止**: `~/.claude`, `~/.codex`, `~/.gemini`, `~/.t3` 等の無断変更、Public 化・削除・force push・有料サービス利用・無断外部送信を禁止する。
- **配布衛生違反の禁止**: 秘密情報、個人情報、実機絶対パス、`LOCAL_RUN.md`、`:Zone.Identifier` をコミットしない。

## 7. セキュリティ方針
- 永続化境界（SQLite / ログ）は**ホワイトリスト保存**を原則とし、生 stderr・未許可エラーオブジェクト・生トークンを保存しない。
- `idempotency_key` 等の呼出元入力識別子は不可逆ハッシュ化等で一意性を保ちつつ秘密値残留を防ぐ。
- すべての永続テーブルに対し、**各テーブル 1 行以上の実データを投入した状態で個別秘密値（引用符付き/複数行 Bearer・Basic・Token・Cookie・複合キー等）が残留しないこと**を回帰テストで検証する。

## 8. Mochiya 自身を開発に利用する方針
- 開発作業でも Mochiya の設計原則（AO-001 / AO-004 / AO-005）および `$mochiya` スキルを適用する。
- 6 軸（必要能力・モデル・プロバイダー・使用量プール・推論強度・実行モード）を独立評価し、軽微な作業は委譲しない。
- 同時子エージェント上限は既定 **2**（最大 3、レビュアー含む）、子の再委譲は禁止（`permissions.delegate: false`）、親の消費も予算に含める。
- 実行前に 0 トークン経路で使用枠を確認し、残量不明・課金不明の経路へ自動委譲しない。

## 9. 独立レビューの実施基準
- Phase 完了時、高リスク変更（認証・秘密情報・永続化境界・課金・契約互換）、および主要 PR では、**実装・設計に関与していない別モデル（`reviewIndependence: independent`）による読み取り専用レビュー**を実施する。
- レビュアーには実装者の結論だけでなく、**対象 Issue・関連仕様・差分・テスト証拠**を渡す。
- 検出された指摘（HIGH / MEDIUM / LOW）と親の裁定・修正結果・再検証結果は PR および `docs/research/dispatch.md` に記録する。
- 止める指摘の基準と回数の上限は [AO-004 §6.4](docs/specs/AO-004-task-analysis-and-modes.md) に従う。レビューのたびに `assess_review`（または同じ規則）で判定し、変更単位で通算 `review.maxRounds` 回（既定 2）を超えて自動で再レビューしない。
