# P0-05 | Workflow最小PoC

[計画](../../PHASE0.md) · [一覧](REPORT.md)

## 実施記録

- **判定**: `PARTIAL`（ライブサーバー無変更のまま隔離 `--base-dir` T3 サーバー上でコード step・外部 Controller 呼出し・並列 pool・永続 store・`ask`・`--key` 冪等性・失敗 pause/resume・`cancel`・再起動耐性を実測確認。ただしライブ既定は `workflowsEnabled: false`、かつ構造化 `agent` step の実モデル実行・webhook・`ask` タイムアウトは未検証、`p0-poc.ts` の `within` は入口ステップのみ・インメモリ DB であり完了までの実行スロット保持は未検証のため `PARTIAL`）
- **実施日・対象バージョン・前提**:
  - 実施日: 2026-12-18 (JST) / T3 Code `v0.1.16`
  - ライブ環境保護: 稼働中の T3（`~/.t3`, port `3774`, `workflowsEnabled: false`）および `settings.json` は無変更。使い捨ての `/tmp/mochiya-p0-wf-home`（port `13774`）で検証後、プロセス終了とディレクトリ削除を完了。
  - 検証担当: Claude Opus 5.5（`claudeAgent` / `claude-opus-5-5`, `effort: high`）が実施、親が後片付け・PoC ファイル・ライブサーバー健全性（`/api/health -> 200`）を確認。
- **公開資料のURL・確認日（2026-12-18）**:
  - https://t3.codes/docs/workflows （`docs/user/workflows.md`）
  - https://github.com/pingdotgg/t3code/blob/main/skills/t3-workflows/SKILL.md
  - 参考上流 Issue: https://github.com/pingdotgg/t3code/issues/48702 （ACP 失敗ターンが 30 分プロセスを保持し、Workflow ファンアウト失敗時にメモリリークする既知不具合、2026-12-18 時点で `open`）

## 実測結果（隔離サーバー `v0.1.16`）

### 1. 機能・状態遷移・耐障害性

| 検証項目 | 観測結果（実測） | 備考・注意点 |
|---|---|---|
| Labs 有効化 | ライブ既定は `workflowsEnabled: false`。隔離 `userdata/settings.json` に `{"workflowsEnabled": true}` を設定し有効化 | ライブ変更にはユーザー承認が必要 |
| 起動待機条件 | 初回 DB 初期化に約 12 秒、再起動は約 0.8 秒。ポート疎通だけでは不足で、`userdata/server-runtime.json` 生成後に `t3 workflow list` が exit 0 になるまで待機が必要 | ポートのみ待機すると `No running T3 Code server uses ...` (exit 1) |
| 環境変数分離 | T3 スレッド内から隔離起動する際、`T3CODE_THREAD_ID`, `T3CODE_DESKTOP_HOST_SCOPE`, `T3CODE_HOME`, `T3CODE_WORKFLOWS` を `env -u` で除去する必要あり | 親スレッド環境変数汚染を防止 |
| 冪等キー (`--key`) | 同一 `--key poc-run-1` の再 start で同一 `runId` を返却（入力変更後・完了後でも重複起動なし） | 強い冪等性あり |
| コード step → 外部 Controller 連携 | `step` 内から `child_process` で Node Controller CLI (`poc/quota-and-budget/controller-cli.ts`) を実行成功 | **1 回あたり 104〜114 ms（Node 起動込み）、Controller 内部判定自体は 2.7〜3.1 ms**（Ubuntu 24.04 WSL2 / Node v24.22.1） |
| 条件分岐 (`stop`) | Controller 拒否時に `stopped` (`insufficient:5h`)、承認で `reject` 選択時に `stopped` (`not approved`) | 正常動作 |
| 人間承認 (`ask` + `signal`) | `waiting` (`approve-step`) → `questions --json` に候補とデータ出力 → `signal` で `completed`。選択肢外は型検証エラー（exit 1）、同一 `--id` 再送は `Already delivered.` | 構造化された承認ゲートとして優秀 |
| キャンセル (`cancel`) | `cancelled` (`p0-test`)、未回答の `ask` は `failed` (`cancelled`) となり質問一覧から消去。再 cancel は冪等に exit 0 | **要注意**: キャンセル済み run への `signal` はエラーにならず exit 0 でバッファ保留（`Kept until a run waits for it.`）。Controller 側で状態事前照会が必須 |
| 失敗と再開 (`paused` / `resume`) | step 失敗で `paused` + `resumesAt` 設定。`t3 workflow resume` で失敗 step のみ再実行（試行 2 回目）。`paused` 状態からも `cancel` 可能 | コード step 自動再試行（5/20/80 分）と Controller 再試行の二重衝突に注意 |
| 並列プール (`within`) & 再起動耐性 | `limit: 2` プールへ 3 本同時投入 → 3 本目が `queue mochiya-pool` で待機。**途中でサーバー停止→再起動しても 3 本すべて完了**、空き次第 3 本目が開始 | 耐久性・並列制御ともに非常に堅牢 |
| 永続 KV (`store`) | `t3 workflow store list mochiya/` で保存した判定結果・カウンタを確認 | ワークフロー間の共有状態保持に利用可能 |

### 2. 公式 `t3-workflows` 仕様上の重要制約（公式資料確認）

- **グローバル注入と `import` 禁止**: `T3`, `Effect`, `Schema`, `Option`, `Duration`, `Schedule` はグローバル注入。`effect` の明示インポートは禁止（別ランタイムが読み込まれ失敗）。Node 組み込み（`node:child_process`, `node:fs` 等）はインポート可能。Node の型除去（erasable TS のみ: `enum` / `namespace` / parameter properties 不可）で実行される。
- **リプレイ決定性**: 待機や再起動のたびにボディ先頭からリプレイされるため、外部 I/O・時刻・乱数・Controller 呼出しは必ず `step` 内に閉じ込める必要がある。
- **ヘルパー変更のリロード**: サブフォルダに置いた共有ヘルパーの変更はサーバー再起動が必要（トップレベル `.ts` はホットリロード）。
- **環境変数引き継ぎ**: 常駐サービス (`t3 service`) 起動時はシェル環境変数が入らない可能性があるため、Controller CLI パスは設定ファイルまたは `store` で解決すべき。
- **`agent` step の失敗分類制約**: `agent.try` は失敗時に `{ outcome: "failed", reason, thread? }` を返すが、`reason` の機械可読分類（quota か一般エラーか）は T3 側で細分化されていない場合があるため、Mochiya Controller 側の分類器とクォータ再取得を組み合わせる必要がある。また ACP プロバイダーのファンアウト失敗時は上流 #48702（30 分プロセス残留）に注意。

## 再現手順・証跡・未検証範囲

- **PoC ファイル**: `poc/workflow-poc/p0-poc.ts`, `poc/workflow-poc/p0-extra.ts`, `poc/workflow-poc/README.md`, `poc/quota-and-budget/controller-cli.ts`
- **未検証**: `T3.agent` step の実モデル呼出し（枠消費抑制のため非実施）、webhook トリガー、`ask` タイムアウト。
- **後片付け**: 隔離サーバー停止・`/tmp/mochiya-p0-wf-home` 削除済み・ライブサーバー影響なしを確認済み。

## 推奨方式・代替方式・後続Issue

- **推奨方式**: Mochiya のコア制御ロジック（予算予約・ルーティング・失敗分類・永続 DB）は **T3 非依存の外部 Controller CLI / ライブラリ**として実装し、T3 Workflows（有効環境）からは `step` 内で薄いアダプターとして Controller CLI を呼び出す二層構成とする（Phase 3 選択機能）。
- **代替方式**: Labs Workflows が OFF の環境（既定状態）では、外部 Controller が `t3 thread` CLI / 外部 MCP を直接駆動する（Phase 2 主経路）。
- **後続Issue**: AO-002, AO-010, AO-011

## AO-011 実施記録（アダプター実装・隔離 E2E）

- **実施日・対象**: 2026-12-18 (JST) / T3 Code `v0.1.16` / Node.js v24 / Ubuntu（WSL2）。実装は `workflows/`（`mochiya-dispatch.ts` + `lib/`）、運用は [workflows-guide.md](../manual/workflows-guide.md)。
- **隔離の証跡**: `scripts/e2e-workflows.ts --i-understand-isolated` が一時 `--base-dir`・ポート 13874・隔離 `settings.json` だけに `workflowsEnabled: true`・`T3CODE_*` 除去で起動し、終了後にサーバー停止・一時ディレクトリ削除を確認。ライブ（`:3774`）の `/api/health` は実行前後とも 200。
- **結果（実サーバー、コード step のみ・実 LLM なし。Controller は `scripts/lib/fake-controller.ts`）: 6/6 PASS** — `controller-call`（Controller 連携・`ask`・精算）/ `persistent-slots`（2 件保持中に 3 件目が Controller に拒否され、精算で空く）/ `ask-and-cancel-precheck`（選択肢外は型検証で拒否・cancel 済み run への signal をガードが拒否・`onEnd` が lease を `orphaned` で保全）/ `key-idempotency` / `restart-recovery`（待機中に再起動しても継続・二重起動なし）/ `timeout-fallback`（応答喪失 → kill → 同一冪等キーの順次やり直しで単一起動）。
- **新たに確認した実測事項**: `t3 workflow start|show --json` は `{ run: { runId, status, detail, … }, steps: [...] }`（`status` は `run.status`、待機中の質問名は `run.detail`）。`t3 workflow store set <key> '<json>'` / `store list <prefix>` が使える。`within` は run に `@pool:<pool>`（2 回目は `#2`）という queue step を足す。キャンセル済み run への raw `signal` が exit 0 で `Kept until a run waits for it.` とバッファされる挙動を再確認（ガードの根拠）。`onEnd` は cancel でも実行され `store` を更新できる。
- **未検証（`not-run`）**: `T3.agent` 構造化 step・timeout の実モデル実行（`workflows/optional/mochiya-agent-probe.ts`。契約使用量を消費するためユーザー承認待ち）、webhook トリガー、`ask` の実タイムアウト経過。実 Controller（`--live`）経由の永続スロットは `tests/integration/` の既存テストが担い、E2E の Controller は形式を再現した代替。

### AO-011 独立レビュー（GPT-6.3 Astra）の No-Go 対応（2026-12-19）

HIGH 5 件・MEDIUM 4 件の指摘（R1-1〜R1-9）をすべて修正し、各項目に回帰テストを追加した（実装を指摘前の挙動へ戻すと失敗することを確認済み）。実 CLI・実サービスで確かめた契約（偽 Controller もこの契約に合わせた）:

- `plan --dry-run` の応答は `selected` でも常に `dispatchable: false`（`dryRun: true`）。実サービスが起動可とするのは `selected && !dryRun` だけ。
- `run` は呼ぶたびに計画 ID を採番し直し、冪等キーの要求指紋は計画 ID を含む。起動済みの Run に同じ冪等キーで `run` を呼び直すと `dispatch: { reason: IDEMPOTENCY_KEY_CONFLICT }`（`status: rejected`・終了コード 3）。同一要求の再送は `launched: false, duplicate: true, reason: IDEMPOTENCY_KEY_EXISTS`。いずれも「起動済み」の意味で、スロットなしの拒否ではない。
- スロット不足は `dispatch.reason: CLAIM_REJECTED`（予約の不足は `RESERVATION_REJECTED`）に `reasons: ['concurrency-exhausted']` が付く。
- `status --json` は `{ status: 'found', run, halted, tasks, attempts, unresolvedIntents, awaitingVerification }`。Run 不明は `{ status: 'not-found' }` で終了コード 3。
- `t3 workflow show --json` は `run.status` に加えて `run.detail` に待機中の質問名を持ち、完了した run の戻り値は `run.result` から読める（隔離 E2E で確認）。`t3 workflow signal` の出力が `Kept until` を含むときはバッファされた（受け手がいない）。
- 実行環境の注意: 閉じたポートへの TCP 接続が `ECONNREFUSED` にならず無応答になる環境（サンドボックス等）がある。ポート使用中の確認は接続ではなくバインドで行う。

結果（隔離 T3 `v0.1.16`、コード step のみ・実 LLM なし）: 6/6 PASS（`controller-call` は戻り値の読み取りも検証）。`agent-structured-step`（成功と timeout を別々に検証）は引き続き `not-run`（契約使用量を消費するためユーザー承認待ち）。
