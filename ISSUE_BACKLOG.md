# Mochiya | GitHub Issue 索引・ロードマップ

> **仕様正本は [GitHub Issues](https://github.com/N0ntar0/Mochiya/issues) です。**
> 本ファイルは、論理 ID（`AO-001`〜`AO-032`）と GitHub Issue 番号の対応、依存関係、全体ロードマップを管理する**索引**です。要求仕様・実装範囲・受入条件の正本は各 GitHub Issue を参照してください（同一仕様を複数箇所で独立管理しません）。

## ドキュメントの役割分担

| 場所 | 役割 |
|---|---|
| **GitHub Issues** | 要求仕様、実装範囲、受入条件、変更履歴の正本 |
| `docs/specs/` | 詳細な技術仕様・データ構造・アルゴリズムの説明 |
| `docs/adr/` | アーキテクチャ上の意思決定と選定理由 |
| `docs/research/` | 実機調査、技術検証、独立レビューの証跡 |
| `ISSUE_BACKLOG.md`（本書） | GitHub Issue へのリンク、論理 ID、依存関係、全体ロードマップの索引 |

---

## Issue 一覧（AO-001〜AO-032）

| 論理 ID | GitHub Issue | Milestone | 状態 | 依存 | 主な関連文書 |
|---|---|---|---|---|---|
| **AO-001** | [#1 全体仕様・設計原則](https://github.com/N0ntar0/Mochiya/issues/1) | Phase 0 - Technical Validation（Closed） | Closed | なし | [AO-001-design-principles.md](docs/specs/AO-001-design-principles.md), [ADR-001](docs/adr/001-t3-integration.md) |
| **AO-002** | [#2 T3 Code統合技術検証](https://github.com/N0ntar0/Mochiya/issues/2) | Phase 0 - Technical Validation（Closed） | Closed | #1 | [REPORT.md](docs/research/REPORT.md), [ADR-001](docs/adr/001-t3-integration.md) |
| **AO-003** | [#3 使用量取得・共有プール検証](https://github.com/N0ntar0/Mochiya/issues/3) | Phase 0 - Technical Validation（Closed） | Closed | #1, #2 | [quota-access.md](docs/research/quota-access.md), [providers.md](docs/research/providers.md) |
| **AO-004** | [#4 タスク分析・実行モード仕様](https://github.com/N0ntar0/Mochiya/issues/4) | Phase 1 - Skill MVP（Closed） | Closed | #1, #2 | [AO-004-task-analysis-and-modes.md](docs/specs/AO-004-task-analysis-and-modes.md) |
| **AO-005** | [#5 ルーティング・使用枠管理仕様](https://github.com/N0ntar0/Mochiya/issues/5) | Phase 1 - Skill MVP（Closed） | Closed | #3, #4 | [AO-005-routing-and-quota.md](docs/specs/AO-005-routing-and-quota.md) |
| **AO-006** | [#6 Skill MVP](https://github.com/N0ntar0/Mochiya/issues/6) | Phase 1 - Skill MVP（Closed） | Closed | #2, #3, #4, #5 | [SKILL.md](skills/mochiya/SKILL.md), [利用ガイド](docs/manual/phase1-skill-guide.md), [実機検証](docs/research/phase1-skill-verification.md) |
| **AO-007** | [#7 Controller Core・永続化・状態管理](https://github.com/N0ntar0/Mochiya/issues/7) | Phase 2A - Controller Core（Closed） | Closed | #4, #5 | [AO-004](docs/specs/AO-004-task-analysis-and-modes.md), [AO-005](docs/specs/AO-005-routing-and-quota.md), [回帰ゲート](poc/phase2-regression-gates/README.md) |
| **AO-008** | [#8 Quota Manager・Model Router](https://github.com/N0ntar0/Mochiya/issues/8) | Phase 2B - Quota and Routing（Closed） | Closed | #3, #5, #7 | [AO-005](docs/specs/AO-005-routing-and-quota.md), [quota-access.md](docs/research/quota-access.md), [回帰ゲート](poc/phase2-regression-gates/README.md) |
| **AO-009** | [#9 MCP・CLI・T3 Adapter](https://github.com/N0ntar0/Mochiya/issues/9) | Phase 2C - MCP and T3 Integration（Closed） | Closed | #2, #7, #8 | [ADR-001](docs/adr/001-t3-integration.md), [thread-control.md](docs/research/thread-control.md), [enforcement.md](docs/research/enforcement.md) |
| **AO-010** | [#10 自律実行・品質ゲート・フェイルオーバー](https://github.com/N0ntar0/Mochiya/issues/10) | Phase 3 - Autonomous Execution（Closed） | Closed | #9 | [delegation.md](docs/research/delegation.md), [recovery.md](docs/research/recovery.md), [回帰ゲート](poc/phase2-regression-gates/README.md) |
| **AO-011** | [#11 T3 Workflows統合・E2E（オプション）](https://github.com/N0ntar0/Mochiya/issues/11) | Phase 3 - Autonomous Execution | Open | #10 | [workflows.md](docs/research/workflows.md), [ADR-001](docs/adr/001-t3-integration.md), [workflows-guide.md](docs/manual/workflows-guide.md) |
| **AO-012** | [#12 実績収集・統計・評価](https://github.com/N0ntar0/Mochiya/issues/12) | Phase 4 - Analytics and Optimization（Closed） | Closed | #10（#11 は任意連携） | [AO-005](docs/specs/AO-005-routing-and-quota.md) |
| **AO-013** | [#13 自動最適化（オプション）](https://github.com/N0ntar0/Mochiya/issues/13) | Phase 4 - Analytics and Optimization | Closed（仕様 PR #45。自動適用の実装は実績データが揃うまで保留） | #12 | [AO-013-auto-optimization.md](docs/specs/AO-013-auto-optimization.md), [AO-005](docs/specs/AO-005-routing-and-quota.md) |
| **AO-014** | [#14 インストール・汎用化](https://github.com/N0ntar0/Mochiya/issues/14) | Phase 5 - Distribution | Closed（PR #46） | #10, #12（#11 は任意連携） | [AO-001](docs/specs/AO-001-design-principles.md), [providers.md](docs/research/providers.md), [install-guide.md](docs/manual/install-guide.md) |
| **AO-015** | [#15 Public化準備・プライバシー保護・OSS配布整備](https://github.com/N0ntar0/Mochiya/issues/15) | Phase 5 - Distribution | Closed | #7, #14（Phase 2A 完了後に先行実施） | [公開前最終チェックリスト](docs/release/public-readiness-checklist.md), [LICENSE](LICENSE), [AO-001](docs/specs/AO-001-design-principles.md) |
| **AO-016** | [#22 実行時構成の実接続（ライブカタログ・AgentRunner・QuotaSource）と明示 opt-in](https://github.com/N0ntar0/Mochiya/issues/22) | Phase 3 - Autonomous Execution（Closed） | Closed | #8, #9, #10 | [ADR-001](docs/adr/001-t3-integration.md), [AO-005](docs/specs/AO-005-routing-and-quota.md), [quota-access.md](docs/research/quota-access.md) |
| **AO-017** | [#26 Codex 実機 CLI との互換修正（login status の出力先・app-server の応答待ち）](https://github.com/N0ntar0/Mochiya/issues/26) | Phase 3 - Autonomous Execution（Closed） | Closed | #22 | [live-runtime-guide.md](docs/manual/live-runtime-guide.md), [AO-005](docs/specs/AO-005-routing-and-quota.md), [quota-access.md](docs/research/quota-access.md) |
| **AO-018** | [#27 照合で完了を確定しても Run / Task が RUNNING のまま残る](https://github.com/N0ntar0/Mochiya/issues/27) | Phase 3 - Autonomous Execution（Closed） | Closed | #22 | [recovery.md](docs/research/recovery.md), [live-runtime-guide.md](docs/manual/live-runtime-guide.md) |
| **AO-019** | [#28 run 入力（plan と packet）をタスク 1 件分から組み立てる補助](https://github.com/N0ntar0/Mochiya/issues/28) | Phase 3 - Autonomous Execution（Closed） | Closed | #22 | [live-runtime-guide.md](docs/manual/live-runtime-guide.md) |
| **AO-020** | [#32 照合で失敗が確定した後の replan_task が例外になる](https://github.com/N0ntar0/Mochiya/issues/32) | Phase 3 - Autonomous Execution（Closed） | Closed | #27 | [recovery.md](docs/research/recovery.md), [live-runtime-guide.md](docs/manual/live-runtime-guide.md) |
| **AO-021** | [#35 タスクファイル実行で使用量を既定で取り直す（refreshQuota の既定を true に）](https://github.com/N0ntar0/Mochiya/issues/35) | Phase 3 - Autonomous Execution（Closed） | Closed | #28 | — |
| **AO-022** | [#37 ルーティングの同点解消（設定検証・tier / 推論強度の相対コスト・タイブレーク順）](https://github.com/N0ntar0/Mochiya/issues/37) | Phase 3 - Autonomous Execution（Closed） | Closed | #8, #12（関連） | — |
| **AO-023** | [#38 CLI に report / status コマンドを追加（完了の確定を CLI から行う）](https://github.com/N0ntar0/Mochiya/issues/38) | Phase 3 - Autonomous Execution（Closed） | Closed | #27（関連） | — |
| **AO-024** | [#41 Antigravity を委譲可能にする（login --status による認証方式確認・モデルと quotaGroup の対応付け）](https://github.com/N0ntar0/Mochiya/issues/41) | Phase 3 - Autonomous Execution（Closed） | Closed | #22, #26（関連） | — |
| **AO-025** | [#57 完遂ポリシー：最初の範囲承認 1 回で最後までやり切る（run-to-completion 既定・保留と継続）](https://github.com/N0ntar0/Mochiya/issues/57) | Phase 3 - Autonomous Execution | Closed | #10（関連）, #4（関連）, #59（関連） | [AO-004 §4.7](docs/specs/AO-004-task-analysis-and-modes.md), [AO-001 SHOULD-5](docs/specs/AO-001-design-principles.md), [phase1-skill-guide.md](docs/manual/phase1-skill-guide.md) |
| **AO-026** | [#59 redactText：英数字が直接付いた既知トークンの検出と、置換順序による部分漏洩の防止](https://github.com/N0ntar0/Mochiya/issues/59) | Phase 3 - Autonomous Execution | Closed | #57（関連・PR #58 の独立レビュー R4-3 / R5-1 / R5-5 / R9 由来） | [redact.ts](src/core/redaction/redact.ts), [AO-004 §4.7](docs/specs/AO-004-task-analysis-and-modes.md) |
| **AO-027** | [#61 redactText：値の文法の取りこぼし（引用の連結・シェルのエスケープ・多重 JSON・CLI と Unicode 空白）](https://github.com/N0ntar0/Mochiya/issues/61) | Phase 3 - Autonomous Execution | Closed（コマンドライン引数の値の文法は AO-029 / #64 へ切り出した） | #59（関連・PR #60 の独立レビュー R3-3 / R3-4 / R3-5 / R4〜R8 由来。main にもある取りこぼし）。値の文法を [AO-004 §4.7](docs/specs/AO-004-task-analysis-and-modes.md) に明文化し、引用の連結・シェルのエスケープ・多重 JSON・CLI の語・Unicode 空白・JWT 空白・短い Bearer・引用値の内側の語・Windows の空白入りユーザー名を実装。記録は [dispatch.md の AO-027 節](docs/research/dispatch.md) | [redact.ts](src/core/redaction/redact.ts), [AO-004 §4.7](docs/specs/AO-004-task-analysis-and-modes.md) |
| **AO-028** | [#62 伏せ字処理の性能（秘密キーの代入が密な入力の倍率・返却境界の接尾辞検査）](https://github.com/N0ntar0/Mochiya/issues/62) | Phase 3 - Autonomous Execution | Closed | #59（関連・PR #60 の独立レビュー R8-1 / R8-2 由来）, #61（関連） | [redact.ts](src/core/redaction/redact.ts), [dag-runner.ts](src/core/orchestrator/dag-runner.ts), [AO-004 §4.7](docs/specs/AO-004-task-analysis-and-modes.md) |
| **AO-029** | [#64 redactText：コマンドライン引数の値のシェル文法（引用区画の内外・引用連結・複数行の引用）](https://github.com/N0ntar0/Mochiya/issues/64) | Phase 3 - Autonomous Execution | Closed（**範囲は同じ物理行に縮小**: 適用は、入力全体が物理改行なし・既存の完全な伏せ字なしのときだけ。次の物理行への継続と次の行の argv は、将来の Issue の候補） | #61（関連・AO-027 の独立レビュー R2〜R5 で、同じ引用符が「外側の区画の閉じ」とも「シェルの引用の開き」とも読める曖昧さに起因する指摘が収束しなかったため、親の裁定で切り出し。AO-027 はコマンドライン引数の読みを base main と同じに戻した） | [redact.ts](src/core/redaction/redact.ts), [AO-004 §4.7（AO-029 の節）](docs/specs/AO-004-task-analysis-and-modes.md), [dispatch.md の AO-029 節](docs/research/dispatch.md) |
| **AO-030** | [#72 JSON エスケープされた空白（\t・\f・　 等）を CLI 値の区切りとして読む](https://github.com/N0ntar0/Mochiya/issues/72) | Phase 3 - Autonomous Execution | Open（AO-029 / PR #71 の独立再レビュー R15 の裁定で切り出し。AO-029 の既知の取りこぼし K17。**AO-029 による後退ではなく、main の出力 B から残っている**） | #64（関連・AO-029）。区切りと値の両方に読める形（`--api_key \foo`・`\f`）の裁定が必要で、区切りとして読むと値が残る・無関係な引数を伏せる後退になる（7a9e48b で発生し、9b92d6c の挙動に戻した） | [AO-004 §5 の K17](docs/specs/AO-004-task-analysis-and-modes.md), [cli-value.ts](src/core/redaction/cli-value.ts) |
| **AO-031** | [#73 独立レビューの収束規則（止める指摘の仕分けと回数の上限）](https://github.com/N0ntar0/Mochiya/issues/73) | Phase 3 - Autonomous Execution | Closed | #4（関連）, #10（関連） | [AO-004 §6.4](docs/specs/AO-004-task-analysis-and-modes.md) |
| **AO-032** | [#75 AO-029 の検査用ファザーに残る見逃し（位置合わせの失敗時・比較対象の登録漏れ）](https://github.com/N0ntar0/Mochiya/issues/75) | Phase 3 - Autonomous Execution | Open（低優先。PR #71 の独立レビュー R21 の残り。製品コードの後退ではない） | #64, #73（関連） | [dispatch.md の AO-029 節](docs/research/dispatch.md) |

---

## 公開方針・ライセンス方針（AO-015 連携）

- 個人利用を主目的としつつ、友人への配布および将来的な利用者拡大を見据えた OSS として開発する。
- ライセンスは **MIT License**（[LICENSE](LICENSE)）を正式採用済み（全依存パッケージの MIT 互換を確認済み）。
- `main` の既存メール履歴書き換え・SHA 参照整合・公開向け `README.md` 整備・最終監査は [#15](https://github.com/N0ntar0/Mochiya/issues/15) および [公開前最終チェックリスト](docs/release/public-readiness-checklist.md) で管理する。

---

## 全体ロードマップ

```text
Phase 0 (Closed): #1 [AO-001] → #2 [AO-002] / #3 [AO-003]
Phase 1 (Closed): #4 [AO-004] / #5 [AO-005] → #6 [AO-006] (Skill MVP 実用開始)
Phase 2A (Closed): #7 [AO-007] (Controller Core・永続化・状態管理 + CI / AGENTS.md)
Phase 2B (Closed): #8 [AO-008] (Quota Manager・Model Router・原子予約)
Phase 2C (Closed): #9 [AO-009] (MCP・CLI・T3 Adapter)
Phase 3:          #10 [AO-010] (自律実行・worktree・品質ゲート・Closed) → #22 [AO-016] (実行時構成の実接続・明示 opt-in・Closed) → #26 [AO-017] (Codex 実機互換・Closed) / #27 [AO-018] (Closed) / #28 [AO-019] (Closed) / #32 [AO-020] (replan_task 修正・Closed) / #35 [AO-021] (Closed) / #37 [AO-022] (Closed) / #38 [AO-023] (Closed) / #41 [AO-024] (Closed) / #57 [AO-025] (完遂ポリシー・Closed) / #59 [AO-026] (redactText の埋め込みトークン検出・Closed) → #61 [AO-027] (redactText の値の文法・Closed) / #62 [AO-028] (伏せ字処理の性能・Closed) → #64 [AO-029] (コマンドライン引数の値の文法) → #72 [AO-030] (JSON エスケープ空白の区切り。K17) / #11 [AO-011] (任意 Workflows)
Phase 4:          #12 [AO-012] (実績統計・#22 の実データを利用・Closed) → #13 [AO-013] (任意自動最適化・仕様のみ Closed)
Phase 5:          #14 [AO-014] (インストール・汎用化・Closed) → #15 [AO-015]（Public化準備・Closed）
```
