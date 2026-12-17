# P0-10 | 統合方式決定

[計画](../../PHASE0.md) · [一覧](REPORT.md) · [ADR-001](../adr/001-t3-integration.md)

## 実施記録

- **判定**: `PASS`（全 4 候補を実測根拠に基づき比較し、段階的ハイブリッド構成を [ADR-001](../adr/001-t3-integration.md) として策定）
- **実施日・対象バージョン・前提**:
  - 実施日: 2026-12-18 (JST) / T3 Code `v0.1.16` / Node.js `v24.22.1` (WSL2 Ubuntu 24.04.2 LTS)

## 候補比較サマリー

| 候補 | 強み（実測確認済み） | 弱み・制約（実測確認済み） | 採否 |
|---|---|---|---|
| **1. T3 Workflows + Controller** | サーバー再起動耐性、`within(pool)` 並列制御、`ask` 構造化承認、`--key` 冪等性、`store` 永続化が優秀。コード `step` から外部 Controller CLI を 104–114 ms で安定呼出し可能 | Labs 機能であり**既定 OFF**（`workflowsEnabled: false`）。ファイルは Node erasable TS 制約あり、`effect` import 不可、ヘルパー変更に再起動要、ACP ファンアウト失敗時に上流 #48702 の懸念あり | **Phase 3 オプション実行基盤として採用**（Labs 有効環境向け耐久ランナー） |
| **2. 外部 Controller + 公開 CLI / MCP** | Labs 不要で既定の T3 `v0.1.16` で即動作。T3 非依存コア（TS + `node:sqlite`）で予算予約・ルーティング・失敗分類・冪等 outbox を完全に強制可能。クロスプラットフォーム化・他基盤拡張が容易 | ホスト CLI (`t3`) にモデル一覧・`--runtime-mode` 指定・スレッド中断コマンドがなく、CLI 1 呼出し約 500 ms。権限指定や中断には外部 MCP (`/mcp` OAuth) 併用または制約明示が必要 | **Phase 2 主軸アーキテクチャとして採用** |
| **3. Skill + 手動補助** | 既存 T3 スレッド内から `$mochiya` 等で即利用可能。内部 `orchestrator_capabilities` / `delegate_task` を直接活用できる | 強制力なし（助言のみ）。通常チャット送信前の自動ルーティング不可。子の再委譲抑止も指示のみ | **Phase 1 MVP として採用**（強制力なしを明示） |
| **4. T3 本体修正** | 通常チャット送信前フックやネイティブサブエージェント遮断まで理論上可能 | 非改造原則に反し、T3 の高速リリース追従・保守コストが過大 | **不採用（保留）** |

## 機能別ステータス一覧（Phase 0 確定版）

| 機能 | ステータス | 根拠・制約 |
|---|---|---|
| クロスプロバイダー委譲 (`delegate_task`) | `verified` | Antigravity → Claude Sonnet/Opus 計 3 件実測成功 |
| ホスト CLI スレッド起動・待機・JSON 取得 (`t3 thread`) | `verified` | P0-02 実測（~500 ms/call, `--output-schema` 含む） |
| アイドル時モデル／プロバイダー切替・文脈保持 | `verified` | 同一・クロスプロバイダーともに実測成功（Portable Handoff 16k 上限・slug 事前検証必須） |
| ゼロトークン使用枠取得（Antigravity / Codex / Claude） | `verified` | 3 プロバイダーすべて 0 トークン取得を実測（Claude `/usage` JSON は未文書化リスクあり・要キャッシュ & フォールバック） |
| SQLite 原子予算予約・共有プール重複排除・プラン変更再評価 | `verified` | `poc/quota-and-budget/` 31/31 テスト PASS（別接続競合試験含む） |
| 隔離 Git worktree 並列編集・スコープ検証・順次統合 | `verified` | `poc/worktree-and-recovery/` 実 Git テスト PASS |
| 応答喪失時の重複起動防止・再起動復旧・保守的失敗分類 | `verified` | `poc/worktree-and-recovery/` + `quota-engine` テスト PASS |
| T3 Workflows 耐久実行・外部 Controller 連携・`within`・`ask` | `verified` | P0-05 隔離サーバー実測（ライブは Labs OFF 既定、`agent` step 実課金は未実測） |
| Mochiya ローカル MCP サーバー (stdio) 経由の Skill 連携 | `proposed` | Phase 2 で実装（要件 §11 の薄いインターフェース） |
| 外部 MCP (`/mcp` OAuth) 経由の `t3_thread_launch` / `interrupt` | `proposed` | 公式 `outside-agents.md` 確認済み・実機 OAuth 未接続のため Phase 2 で実測 |
| T3 HTTP Quota Source (`usageLimitSources`) への残量逆表示 | `proposed` | 公式仕様確認済み・表示連携オプションとして分離 |
| Windows ネイティブ / macOS での実機動作・CLI パス解決 | `proposed` | 抽象化設計とモックテストのみ（実機は WSL2 のみ検証） |
| 通常チャット送信前の透過的モデル自動切替（Pre-send hook） | `unsupported` | T3 `v0.1.16` に公開フックなし |
| 子スレッド再委譲・ネイティブサブエージェントのプログラム遮断 | `unsupported` | 子に `mcp__t3-code__delegate_task` が露出することを実測 |
| Controller 迂回操作（UI 直接送信・他アプリ消費）の事前防止 | `unsupported` | 観測ドリフトとして事後補正する設計 |
| T3 本体への直接パッチ・Labs 無断有効化・リモート公開 | `blocked` | 制約によりユーザー明示承認なしでは実行不可 |

## アダプター境界と実測レイテンシ内訳（PHASE0 追加観点）

- **境界分離（現状 `proposed`）**: Phase 0 PoC で `AgentRunner`, `QuotaSource`, `Storage` の分離方針を試作したが、独立レビューの指摘通り PoC 段階では `quota-engine.ts` にプロバイダーIDが埋め込まれており、`recovery-controller.ts` も SQLite を直接所有している。完全なバックエンド中立の実行・保存契約の確立は Phase 2（AO-007〜009）の受入条件とする。また Node v24 の `node:sqlite` は公式ドキュメント上 Release Candidate 位置づけであるため、Node 対応版を明示固定する。
- **クロスプラットフォーム補足**: PoC テストは空白を含むパスで `fileURLToPath()` 未適用により SQLite オープン失敗が再現され、`t3-cli-adapter.ts` は Windows `.cmd` shim 対応が未実装である。Phase 2 着手前に OS 3 環境（Linux / Windows ネイティブ / macOS）向け CI とパス処理を整備する。
- **レイテンシ分離（実測: Ubuntu 24.04.2 LTS WSL2 / Node `v24.22.1`）**:
  - Mochiya コア内部判定（SQLite 予約・ルーティング判定）: **2.7〜3.1 ms**（Workflow PoC 実測）
  - Node CLI プロセス起動＋内部判定（`controller-cli.ts`）: **104〜114 ms**（Workflow PoC 実測）
  - `t3 --version`: 平均 **38 ms**（5 回試行: 40, 39, 37, 36, 37 ms）
  - `t3 thread list --json` / `show` / `configure`: 平均 **480〜503 ms**（5 回試行: 546, 490, 496, 492, 491 ms）
  - クォータ取得 CLI: Codex `0.7〜2.2 s` / Antigravity `3.6〜3.8 s` / Claude `/usage` `5.9〜8.0 s`（各 2 回試行）
  - LLM ターン応答: `2.3〜5.1 s`（軽量 Haiku/Sonnet/Luna 短応答）
- **所見**: ボトルネックは圧倒的に外部プロセス通信とプロバイダー応答にあり、TypeScript / Node.js コアの内部処理（約 3 ms）は十分高速。初期版は TypeScript / Node.js LTS（Rust 不使用）で進める判断に妥当性がある（性能合否・Rust 化判定は Phase 0 スコープ外）。

## 後続Issue

AO-001, AO-006, AO-007, AO-008, AO-009, AO-011, AO-014, AO-015
