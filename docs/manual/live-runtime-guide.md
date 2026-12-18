# Mochiya 実行時接続（`--live`）ガイド

`--live` は、Mochiya のコントローラー（`plan` / `run` / MCP `dispatch_task`）に**実際のモデルカタログ・課金確認・使用量取得・T3 起動**を接続する、明示 opt-in のフラグです（AO-016 / [Issue #22](https://github.com/N0ntar0/Mochiya/issues/22)）。

> **既定（`--live` なし）は従来どおり何も起動しません。** 全ルートが `catalog-missing` となり、`run` / `dispatch_task` は安全側に停止します。`--live` を付けたときだけ、このガイドの動作になります。

正本仕様: [AO-005](../specs/AO-005-routing-and-quota.md)（ルーティング・使用枠・課金区分）、[ADR-001](../adr/001-t3-integration.md)。

---

## 1. 何が接続されるか

| 部品 | `--live` での動作 |
|---|---|
| ライブカタログ | エージェントが渡した T3 `orchestrator_capabilities` の出力（スナップショット）と `models.yaml` のプロファイルの積から、`validateRouteAgainstCatalog` を通るルートだけを作る |
| 課金確認 | 各プロバイダーの 0 トークンの状態確認コマンドの結果を `classify*Billing` で判定する。`subscription-verified` のルートだけが自動委譲の対象 |
| 使用量（QuotaSource） | `models.yaml` の `bindings`（プール ID は設定のみ）に従い、0 トークンで取得する。課金確認と**同じ 1 回の実行**を共有する |
| 起動（AgentRunner） | `T3AgentRunner`（`t3 thread start`）。起動後に実際のプロバイダー・モデルを照合し、不一致なら以降の委譲を停止する。T3 プロジェクトはリポジトリルート |

### ライブカタログの取得経路

ホストの `t3` CLI には**モデル一覧コマンドがありません**。カタログは T3 内部ツール `orchestrator_capabilities` の出力で、これを T3 スレッド内のエージェントが Mochiya へ渡します。

- **MCP**: `mochiya mcp --live` を起動すると `submit_catalog_snapshot` ツールが公開される（`--live` なしでは構造化された拒否 `live-mode-required`）。
- **CLI**: `--catalog <file>` で出力ファイルを渡す（`plan` / `run` / `mcp` / `doctor`）。`--catalog` は `--live` なしでは使い方の誤り（終了コード 2）。

```jsonc
// submit_catalog_snapshot の引数（MCP）
{ "capabilities": { "providers": [ ... ] }, "capturedAt": "2026-12-18T00:00:00Z" /* 省略時は受信時刻 */ }
```

`--catalog` のファイルは、`orchestrator_capabilities` の出力そのもの（取得時刻はファイルの更新時刻）か、`{ "capabilities": {...}, "capturedAt": "..." }` の包み形式です。

スナップショットは**メモリ上にだけ**保持し、永続化しません（生の JSON も保存しません）。未知のフィールド（表示名など）は取り込み時に捨てます。

---

## 2. 起動するもの（外部プロセス）

`--live` では、次の**0 トークン**の状態確認コマンドを `BinaryResolver` で解決して実行します（認証ファイルは読まず、トークンの抽出もしません）。同一プローブの再実行は**最小 60 秒間隔**です。

| プロバイダー種別 | コマンド | 用途 |
|---|---|---|
| Claude | `claude -p … /usage`、`claude auth status --json` | 使用量・課金区分 |
| Codex | `codex login status`、`codex app-server`（`account/rateLimits/read`） | ログイン方式・使用量・課金区分 |
| Antigravity | `agy usage --json` | 使用量・課金区分 |

- プロバイダーインスタンス ID とアダプターの対応は、既定で T3 の `driverKind` と同名（`claudeAgent` / `codex` / `antigravity`）です。別名のインスタンスは `createLiveRuntime` の `providerKinds` で指定します。
- 起動するのは、`plan_task` / `get_capabilities` / `dispatch_task` / `doctor --live` がルートを導出・検証する時点と、`refreshQuota` / `get_quota_status refresh:true` で使用量を更新する時点です。**有効なスナップショットが無いときは、ルート導出のためのプローブは起動しません**（`refreshQuota` を明示した場合を除く）。
- コマンドの出力は、課金区分・固定の根拠ラベル・正規化した使用量だけを使い、**生の出力・メールアドレス等は保持・表示・永続化しません**。

---

## 3. 自動委譲の条件（すべて満たしたルートだけ）

1. **鮮度内のスナップショットに存在する**: プロバイダーが有効（無効化制約なし かつ `canRunChildTask`）、モデル ID が完全一致、推論強度のオプション値がカタログに存在する。
2. **課金が `subscription-verified`**: `unknown`・`paid-api` は常に除外。課金コマンドが失敗・未インストール・API キー環境の場合も `unknown` / `paid-api`。
3. **使用量が確認できる**: 取得できない・古い（`policies.yaml` の `quota.maxAgeSeconds`、既定 300 秒超）窓は不明として除外し、100% とはみなさない。
4. 起動の直前に、ゲート（カタログ再検証・課金証拠の鮮度）を `t3` 起動前に再実行する。
5. 起動後に実際のプロバイダー・モデルを照合し、不一致なら以降の委譲を停止する。

スナップショットの鮮度は `quota.maxAgeSeconds`（既定 300 秒）です。超過・未提出・不正なスナップショットは**エラーではなく** `catalog-missing`（安全停止）で、`plan_task` / `dispatch_task` の直前に渡し直します。

### 取り込み拒否の理由コード（固定・入力値を含まない）

`arguments-invalid` / `capabilities-invalid` / `captured-at-invalid` / `captured-at-in-future` / `snapshot-stale` / `snapshot-older-than-current`。`--catalog` では加えて `catalog-file-unreadable` / `catalog-file-invalid`（stderr に 1 行だけ出し、`catalog-missing` で続行します）。

---

## 4. 診断: `mochiya doctor --live`

```bash
node src/cli/index.ts doctor --live [--catalog caps.json] [--json]
```

- `liveCatalog`: 鮮度内のスナップショットが検証できれば OK、なければ WARN（理由コード付き）。
- `billing`: プロバイダーごとの課金区分（区分のみ。生の出力は出さない）。
- `liveQuota`: プールごとの使用量が `fresh` か `unknown` か（理由コード付き）。
- `catalog`: `models.yaml` のプロファイルがカタログに存在するか。

`doctor --live` は上記の状態確認コマンドを実行します（SQLite は使わず `:memory:` で動作します）。

---

## 5. 現時点の制限

- **Antigravity の認証方式**は 0 トークンで確認できるコマンドが未確認のため、既定では `subscription-verified` になりません（`unknown`）。観測した認証方式を `createLiveRuntime` の `authTypes` で渡した場合のみ判定します。
- **同一プロバイダーに複数の使用量プール**（`quotaGroup` ごと）が結び付いている場合、モデルとグループの対応が設定に無いため、そのプロバイダーのルートは `pool-unbound` として自動委譲しません。
- **権限モード（runtimeMode）**は CLI（`t3 thread start`）経路では指定・事前検証できないため、ルートの `runtimeModes` は公開しません（runtimeMode を要するタスクは HF-4 で除外されます）。
- Mochiya MCP を T3 に登録する操作と、実機での初回 `--live` 実行は、別途の承認（G-OPERATE）の対象です。
