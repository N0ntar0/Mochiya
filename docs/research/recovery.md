# P0-08 | 失敗・停止・復旧

[計画](../../PHASE0.md) · [一覧](REPORT.md)

## 実施記録

- **判定**: `PARTIAL`（失敗分類・応答喪失時の重複起動防止・再起動復旧の基本シナリオを SQLite PoC で確認。ただし独立レビューで ① `not-started` 照合による精算済み予約の再開・二重起動、② 未解決 attempt 存在下での別 attempt 起動、③ `needs-input` の `unknown` 誤分類および reset 時刻単独でのクォータ誤分類、④ `maxSameFailureRetries` / `maxModelSwitches` 未使用という境界反例が検出されたため `PARTIAL` とし Phase 2 必須回帰ゲートへ組み込む）
- **実施日・対象バージョン・前提**:
  - 実施日: 2026-12-18 (JST) / T3 Code `v0.1.16`
- **公開資料のURL・確認日（2026-12-18）**:
  - https://t3.codes/docs/outside-agents （`docs/user/outside-agents.md`）
  - https://t3.codes/docs/workflows （`docs/user/workflows.md`）
  - https://github.com/pingdotgg/t3code/blob/main/skills/t3-workflows/SKILL.md
  - 上流既知不具合（参考）: https://github.com/pingdotgg/t3code/issues/48702 （ACP 失敗ターンが 30 分プロセス残留する問題、`open`）

## 実測・公式資料から確認した T3 の状態・エラー機械判定範囲

| 事象 | T3 CLI (`--wait --json`) / Workflow の観測信号 | 機械判定の確実性 | Mochiya の扱い |
|---|---|---|---|
| 正常終了 | CLI `exit 0`, `status: "completed"` | 確実（実測） | 品質ゲートへ遷移 |
| 入力・承認待ち | CLI `exit 2`（`--help` 確認）, `thread show` の `pendingRequestCount > 0` / `waitingForInput: true`, Workflow `status: "waiting"` | 高（公式仕様 + モック） | `PAUSED`（ユーザー応答待ち） |
| ユーザーキャンセル | Workflow `status: "cancelled"`, `t3_thread_list` `statuses: ["cancelled", "interrupted"]` | 高（Workflow 実測） | 終端 `CANCELLED`、再試行禁止 |
| 使用制限 (quota / rate limit) | Codex `app-server` は `usageLimitExceeded` / `rateLimitExceeded` を構造化返却。Claude `stream-json` は `rate_limit_event` / `resetsAt` を返却。一方、T3 `thread start/send` の `error` 文字列はプロバイダーエラーが丸められる場合あり（例: `Claude gave up after repeated API errors.`） | 中（CLI 出力のみでは曖昧な場合あり） | 明示的レート制限シグナルまたは `QuotaSource` 再取得で枯渇確認できた場合**のみ** `quota_rate_limit` と判定 |
| 一般障害・クラッシュ・タイムアウト | CLI `exit 1`, `status: "failed"`, `error` テキスト | 中〜低（原因混在） | ネットワーク/タイムアウト明示時は `transient_infra`（同モデル指数バックオフ）、それ以外は **`unknown`（絶対にクォータ枯渇と誤認しない）** |
| ACP 失敗時のプロセス残留 | 上流 Issue #48702（ACP 失敗ターンが 30 分プロセスを保持し、ファンアウト失敗時にメモリ膨張） | 既知リスク（公式 Issue） | Antigravity 等の ACP プロバイダーで並列失敗を連発させない（同時最大 2 子＋失敗時即クールダウン） |

## 二重起動・二重再試行の衝突防止設計と検証

### 1. T3 内部再試行との衝突リスク（公式資料 + P0-05 実測）

- T3 Workflows のコード `step` は失敗時に自動リトライ（既定 5/20/80 分の `resumeAfter`）を行う。
- T3 Workflows の `agent` step はターン強制終了時に自動で 1 回再試行し、構造化出力 (`returns`) 不一致時は最大 2 回訂正を促す。
- 対策:
  1. Workflow から Mochiya Controller を呼ぶ場合、Controller 側が `attemptNumber + t3InternalRetryCount` を合算して `maxAttemptsPerTask`（既定 4）を強制し、二重リトライ暴走を防ぐ。
  2. コード `step` 内の外部副作用には冪等キー（`runId:taskId:attempt`）を必須とし、Workflow のリプレイ・自動再開でも重複課金・重複起動を起こさない。
  3. キャンセル済み Workflow run に `t3 workflow signal` を送っても exit 0 で保留される仕様（P0-05 実測）があるため、Controller は `signal` 送信前に必ず `workflow show --json` で `waiting` 状態を確認する。

### 2. 応答喪失・再起動後の復旧（PoC 実測・モック検証）

- **PoC ファイル**:
  - `poc/worktree-and-recovery/recovery-controller.ts`, `poc/worktree-and-recovery/worktree-and-recovery.test.ts`
  - `poc/quota-and-budget/quota-engine.ts`, `poc/quota-and-budget/quota-engine.test.ts`（シナリオ 8）
- **検証済み挙動（全テスト PASS）**:
  1. **Outbox / Intent 先行記録**: 起動命令を送る前に SQLite へ `INTENT_RECORDED` を永続化。
  2. **応答喪失 (`ECONNRESET`)**: 起動要求送信後に応答が途絶した場合、`UNKNOWN_OUTCOME` として記録し予約を解放せず `PAUSED` で停止。
  3. **再起動後の照合**: 再起動後に同じ冪等キーで再投入されても `launch()` を二度目呼び出さず、`lookupByIdempotencyKey` で既存スレッドを照合して状態復帰する（照合不能な場合は安全停止を継続）。
  4. **失敗分類の保守性**: 汎用エラー（`unexpected provider crash segfault`）は `unknown` (`assumeQuotaExhausted: false`) となり、誤って別モデルへ無断切替しない。

## 制約・推奨方式・代替方式・後続Issue

- **制約**: T3 CLI の `error` 文字列だけでは全エラーを 100% 機械分類できない。また `t3 thread` CLI にはスレッド中断コマンドがない（停止は MCP `t3_thread_interrupt` / `task_cancel` または `t3 workflow cancel` を使用）。
- **推奨方式**: SQLite `dispatch_intents` による outbox/照合パターン＋保守的エラー分類器＋失敗時の `QuotaSource` 再取得確認。
- **代替方式**: 照合キーを持たない T3 CLI 経由の起動では、起動直前に一意な `--title` タグ（例: `[mochiya:<idempotencyKey>]`）を付与し、応答喪失時は `t3 thread list --json` からタイトル照合する。
- **後続Issue**: AO-007, AO-009, AO-010
