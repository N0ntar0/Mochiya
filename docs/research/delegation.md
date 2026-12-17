# P0-06 | 委譲・並列・worktree

[計画](../../PHASE0.md) · [一覧](REPORT.md)

## 実施記録

- **判定**: `PARTIAL`（内部 `delegate_task` のクロスプロバイダー委譲・完了通知を 4 件実測確認、隔離 Git worktree の並列編集・順序統合を実 Git PoC で検証済み。ただし ① 子エージェントへの `delegate_task` 露出により再委譲抑止はプログラム強制不可、② 独立レビューで `worktree-integrator.ts` の read-only 配下からの rename 迂回・保護ブランチ直接統合・dirty worktree 強制削除リスクと、完了までの永続同時実行スロット未実装が検出されたため `PARTIAL` とし Phase 2/3 の必須修正対象とする）
- **実施日・対象バージョン・前提**:
  - 実施日: 2026-12-18 (JST) / T3 Code `v0.1.16` / git `2.56.0`
- **公開資料のURL・確認日（2026-12-18）**:
  - https://t3.codes/docs/subagents （`docs/user/subagents.md`）
  - https://t3.codes/docs/outside-agents （`docs/user/outside-agents.md`）
  - https://github.com/pingdotgg/t3code/blob/main/docs/user/project-settings.md

## 実測・公式資料による確認結果

### 1. 内部 `delegate_task` と外部 `t3_thread_launch` の違い

| 観点 | 内部 `delegate_task`（T3 スレッド内） | 外部 `t3_thread_launch` / `t3 thread start` | 根拠 |
|---|---|---|---|
| 利用可能範囲 | T3 内エージェントのみ | 外部 MCP クライアント（OAuth）/ ホスト CLI | 公式資料 + 実測 |
| クロスプロバイダー委譲 | **動作を確認**（Antigravity 親 → `claudeAgent` Sonnet 5.5 / Opus 5.5 へ計 3 件成功） | 動作を確認（CLI `t3 thread start --provider ... --model ...`） | 実測 |
| worktree 隔離 | `isolation: "worktree"` 指定可 | `workspaceStrategy: { type: "worktree", baseRef, ... }` / CLI `--worktree <ref> --branch <name>` | 公式資料 + スキーマ実測 |
| 完了・取消 | 完了時は親スレッドへ自動通知（ポーリング不要）。`task_cancel` は MCP スキーマ・文書で確認（実機途中キャンセルは不要なトークン消費を避け未実測） | `t3_thread_wait` / CLI `--wait` で完了待機。CLI には `thread cancel` なし（MCP `t3_thread_interrupt` または Workflow `cancel` を使用） | 実測 + 公式資料 |
| **子の再委譲制限** | **プログラム強制不可（重要実測）**: 最小委譲プローブで Claude 子スレッドに `mcp__t3-code__delegate_task` が露出していることを確認。さらに各プロバイダーのネイティブサブエージェント（Claude `Agent`, Codex `spawn_agent`, Antigravity `invoke_subagent`）も T3 側から遮断されない | 外部 Controller 経由でトップレベルスレッドを起動した場合でも、起動されたエージェント内部には T3 MCP `delegate_task` やネイティブサブエージェントが見えるため、完全遮断は不可 | **実測** + 公式資料 |

### 2. 隔離 worktree・スコープ検証・順次統合 PoC（実 Git テスト）

- **PoC ファイル**: `poc/worktree-and-recovery/worktree-integrator.ts`, `poc/worktree-and-recovery/worktree-and-recovery.test.ts`
- **実行結果**: `node --test poc/worktree-and-recovery/worktree-and-recovery.test.ts` → **4 / 4 PASS**（うち P0-06 実 Git テスト 2 件）
  1. 共通の `baseCommit` から独立 2 worktree（`mochiya/task-a`, `mochiya/task-b`）を作成し、互いに非重複なファイル（`src/a/file-a.ts`, `src/b/file-b.ts`）を変更 → スコープ検証通過 → 決定的順序で `--no-ff` 統合成功。
  2. 以下の異常系をすべて安全にブロックすることを確認:
     - 同一ファイル・共有 lockfile（`pnpm-lock.yaml`）の並列変更 → `SHARED_LOCKFILE_CONFLICT` で統合前拒否。
     - `readOnlyPaths`（`contracts/api.ts`）への書込 → `SCOPE_VIOLATION` (`MODIFIED_READ_ONLY_PATH`) で統合前拒否。
     - 子タスク失敗（`status: "failed"`）→ `CHILD_TASK_FAILED` で統合拒否。
     - ベースリポジトリに未コミット変更が存在 → worktree 作成・統合ともに拒否しユーザー作業を保護。

### 3. 子スレッド停止と残量予約の対応

- `subagents.md` により、親スレッドを Stop すると T3 委譲サブエージェントも停止する。
- Mochiya Controller 管理下の並列実行では、SQLite の原子予約で同時最大 2 子（設定上限 3）を強制し、子停止・失敗時は実績精算またはスナップショット再取得まで安全側に予約を保持する（`poc/quota-and-budget/quota-engine.ts` で検証済み）。
- なお、ワークスペースが Git リポジトリでない場合（本リポジトリの初期状態を含む）、`project-settings.md` の通り T3 の worktree 作成は不可となるため、並列 worktree 実行の前提条件として「Git 初期化済み＋初回コミット済み＋未コミット変更なし」を検証する。

## 制約・推奨方式・代替方式・後続Issue

- **制約**: 子の再委譲（`delegate_task` およびプロバイダーネイティブサブエージェント）を T3 の仕組みだけで技術的に禁止できない。また `allowedPaths` / `readOnlyPaths` の書込禁止はエージェント実行中には完全強制できない。
- **推奨方式**:
  - 並列実行は必ず独立 worktree 上で行い、マージ前の **差分ベーススコープ検証＋lockfile 衝突検査＋統合担当による順次統合** をプログラムで強制する。
  - 再委譲禁止はタスクパケットへの明示指示＋終了後の子スレッド／イベント監査（`t3_thread_read` の `activity` 確認）による事後検知で補完する。
- **代替方式**: Git 非管理ディレクトリや未コミット変更がある場合は並列モード（Mode D）を自動無効化し、単体実行または順次委譲（Mode A/B/C）へフォールバックする。
- **後続Issue**: AO-006, AO-010
