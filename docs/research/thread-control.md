# P0-02 | スレッド制御・モデル切替

[計画](../../PHASE0.md) · [一覧](REPORT.md)

## 実施記録

- **判定**: `PASS`（主要操作・同一/クロスプロバイダー切替・文脈保持・構造化出力を実測確認。ただしモデル slug 未検証の仕様制約と `exit 2` の実機未再現あり）
- **実施日・対象バージョン・前提**:
  - 実施日: 2026-12-18 (JST) / T3 Code `v0.1.16`（WSL2 ランタイムバイナリ経由）
  - 隔離環境: 一時 Git リポジトリ `<temp-repo>` を作成・登録し、検証完了後に `t3 project remove <temp-repo> --force` とディレクトリ削除で完全クリーンアップ済み。
  - 検証担当: Claude Sonnet 5.5（`claudeAgent` / `claude-sonnet-5-5`, `effort: medium`）が実施、親がテストと証跡を再確認。
- **公開資料のURL・確認日（2026-12-18）**:
  - https://t3.codes/docs/cli （`docs/user/cli.md`）
  - https://t3.codes/docs/outside-agents （`docs/user/outside-agents.md`）
  - https://github.com/pingdotgg/t3code/blob/main/docs/user/portable-handoffs.md

## 実測の再現手順・期待値・観測値

### 1. ホスト CLI ライフサイクルとレイテンシ（実測）

| 操作 | コマンド概要 | 終了コード | 実測時間 | 観測結果（匿名化済み） |
|---|---|---|---|---|
| プロジェクト登録 | `t3 project add <temp-repo> --title ...` | 0 | 493 ms | テキスト出力 `Added project <uuid> (...)`。`--json` フラグなし |
| スレッド起動 | `t3 thread start --provider claudeAgent --model claude-haiku-5-5 --option effort=low --wait --json <temp-repo> "..."` | 0 | 2,277 ms | `{threadId:"mcp:<uuid>", runId, status:"completed", reply:"POC_OK", error:null}` |
| 状態取得 | `t3 thread show <threadId> --json` | 0 | ~500 ms | `thread.{status, activeRunId, providerInstanceId, model, runtimeMode, pendingRequestCount, link}` + `messages[]` |
| 設定参照 | `t3 thread configure <threadId> --json` | 0 | ~480 ms | `{instanceId, model, options:[{id, value}]}` |
| 一覧取得 | `t3 thread list --project <temp-repo> --json` | 0 | ~500 ms | スレッドオブジェクト配列 |
| 構造化出力 | `t3 thread send <threadId> --output-schema <schema.json> --wait --json "..."` | 0 | 5,097 ms | `output: { token: "MOCHIYA-P0-7731" }` が返却。`reply` は自然文のまま |

> CLI の基本オーバーヘッド（プロセス起動＋ローカルサーバー通信）は **約 480〜500 ms**（`t3 --version` 単体は 5 回平均 **38 ms**、`t3 thread list --json` は 5 回平均 **503 ms**）。

### 2. モデル切替・文脈引き継ぎ（実測）

1. **同一プロバイダー切替**（アイドル状態: `claudeAgent` `claude-haiku-5-5` → `claude-sonnet-5-5`, `effort=low`）
   - `t3 thread configure` が exit 0 で受理・反映。
   - 後続 `t3 thread send --wait --json` で前ターンのトークン `MOCHIYA-P0-7731` を正確に回答（exit 0、3,291 ms）。**文脈保持を確認**。
2. **クロスプロバイダー切替**（アイドル状態: `claudeAgent` → `codex` `gpt-6-luna`, `reasoningEffort=low`）
   - `t3 thread configure` が exit 0 で `instanceId: "codex"` へ更新。
   - 後続 `t3 thread send --wait --json` で `MOCHIYA-P0-7731` を正確に回答（exit 0、3,209 ms）。**T3 の Portable Handoff（公式資料 `portable-handoffs.md`: 既定 16,000 token 上限で会話履歴を転送）による文脈引き継ぎを確認**。
   - 補足: CLI の `send --wait --json` 返却値自体には実行時プロバイダー確認フィールドが含まれないため、実際の切替反映は `configure --json` / `show --json` で確認した。
3. **実行中スレッドへの制約（公式資料 + モック確認）**
   - `outside-agents.md`: 実行中のターンは現行モデルを維持し、次ターンから新モデルが適用される。**実行中のプロバイダー変更はブロックされる**。また実行中スレッドへの `t3 thread send` は割り込みではなく次ターンとしてキューされる。
   - Mochiya の通常手順は「`thread show --json` で `status` がアイドル（`idle` / `completed` かつ `activeRunId == null` かつ `pendingRequestCount == 0`）であることを確認してから `configure` を呼ぶ」こととする。

### 3. 異常系・バリデーション挙動（実測）

| 異常入力 | 観測結果 | Mochiya 設計への影響 |
|---|---|---|
| 存在しない `--provider nonexist` | `The operation could not be completed.` (exit 1) | 即時検知可能 |
| **存在しない `--model no-such-model`** | **`configure` が exit 0 で受理**。次ターンの `send` で初めて exit 1 (`status:"failed"`, `error:"Claude gave up after repeated API errors."`) | **重要制約**: CLI 側がモデル slug を事前検証しないため、Mochiya 側カタログでの事前検証が必須 |
| `--option` 単体指定（`--provider`/`--model` なし） | `--option needs --provider and --model.` (exit 1) | 必ず 3 点セットで渡す |
| 不正な `--output-schema` パス | `... does not hold a JSON Schema object.` (exit 1) | 事前ファイル検証可能 |
| `exit 2`（入力待ち / needs-input） | 実機では未再現（`--help` 記載とモックテストで確認） | `T3ThreadAdapter` で `status: "needs_input"` として処理 |

## モックで確認した範囲・証跡・後片付け

- **PoC / テスト**: `poc/t3-thread-cli/t3-cli-adapter.ts`, `poc/t3-thread-cli/t3-cli-adapter.test.ts`
- **実行結果**: `node --test poc/t3-thread-cli/t3-cli-adapter.test.ts` → **13 / 13 PASS**（約 108 ms）
  - 引数構築、exit 0/1/2・不正 JSON、idle 判定（実行中/入力待ち拒否）、課金区分 `unknown` 拒否、`configure` 反映不一致検知、OS 別バイナリ解決（`MOCHIYA_T3_BIN` / PATH / WSL2 runtime / Windows `t3.exe`）。
- **後片付け**: `t3 project remove <temp-repo> --force` 実行済み、`<temp-repo>` 削除済み、削除後 `thread list` が未登録エラーを返すことを確認。

## 制約・推奨方式・後続Issue

- **制約**:
  1. `t3 thread configure` は未存在モデル slug を拒否しない。
  2. `t3 thread start/configure/send` に `--runtime-mode` 指定フラグがない（権限モードの動的指定には MCP `t3_thread_launch` が必要）。
  3. クロスプロバイダー切替時の文脈転送は T3 のトークン上限（既定 16k）に依存し、推論トレース・生ツール状態・添付ファイルは引き継がれない。重要制約は Mochiya のタスクパケット／チェックポイント要約で明示的に再提示する必要がある。
- **推奨方式**: `AgentRunner` インターフェース配下の `T3ThreadAdapter` 経由で `show`（アイドル確認）→ カタログ事前検証 → `configure` → 反映確認 → `send --wait --json` を実行する。
- **代替方式**: 権限モード指定や非同期完了通知が必要な経路では、外部 MCP（`t3_thread_launch` / `t3_thread_wait`）または T3 Workflows の `T3.agent` を併用する。
- **後続Issue**: AO-002, AO-009
