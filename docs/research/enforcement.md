# P0-09 | セキュリティ・予算強制範囲

[計画](../../PHASE0.md) · [一覧](REPORT.md)

## 実施記録

- **判定**: `PARTIAL`（プログラム強制可能領域・助言領域・制御外経路の境界を実測に基づき整理済み。ただし独立レビューで ① `quota-engine.ts` の `redact()` が `Authorization: Bearer ...` のトークン本体を SQLite に残す欠陥（テストが文字列全体一致のみ検証していた）、② `t3-cli-adapter.ts` が API 課金・モデル未指定 `start`・未検証 `send` を通過させる欠陥が検出されたため `PARTIAL` とし、Phase 2 実装前の必須修正ゲートとする）
- **実施日・対象バージョン・前提**:
  - 実施日: 2026-12-18 (JST) / T3 Code `v0.1.16`
- **公開資料のURL・確認日（2026-12-18）**:
  - https://t3.codes/docs/permission-modes （`docs/user/permission-modes.md`）
  - https://t3.codes/docs/outside-agents （`docs/user/outside-agents.md`）
  - https://t3.codes/docs/tools （`docs/user/tools.md`）
  - https://github.com/pingdotgg/t3code/blob/main/docs/user/managed-policy.md

## 強制境界マトリクス（プログラム強制 vs 運用・助言 vs 制御外）

| 統制項目 | 管理モード（Controller / MCP / Workflow 経由） | 対話モード（Skill のみ） | 根拠 |
|---|---|---|---|
| **予算予約なしでの起動拒否** | **プログラム強制可**（`dispatch_task` 相当の単一入口で `BEGIN IMMEDIATE` 原子予約を強制） | 強制不可（助言のみ） | 実測 PoC (`quota-engine.test.ts`) |
| **共有プールの同時予約競合防止** | **プログラム強制可**（SQLite トランザクション排他） | 強制不可 | 実測 PoC（別接続 2 ワーカー試験 5/5 PASS） |
| **追加課金（Paid API）・不明課金経路の拒否** | **プログラム強制可**（`allowPaidApi: false` および `billing === "unknown"` をハードフィルタで遮断） | 助言のみ | 実測 PoC (`quota-engine.test.ts`, `t3-cli-adapter.test.ts`) |
| **同時子スレッド数上限（既定 2 / 最大 3）** | **Controller 起動分のみプログラム強制可**（SQLite 予約＋Workflow `within(pool)`） | 助言のみ | 実測 PoC (`p0-extra.ts` `within` 検証済み) |
| **重複起動防止・応答喪失時停止** | **プログラム強制可**（`dispatch_intents` 冪等キー＋Workflow `--key`） | 強制不可 | 実測 PoC |
| **並列編集のスコープ・lockfile・未コミット変更保護** | **マージ前ゲートでプログラム強制可**（隔離 worktree＋差分検証＋統合拒否）※実行中のファイル書込自体は OS サンドボックス外では未遮断 | 助言のみ | 実測 PoC (`worktree-and-recovery.test.ts`) |
| **ログ・DB への秘密情報非保存** | **プログラム強制可**（`redact()` を永続化層境界で強制） | 助言のみ | 実測 PoC（トークン・メール・ホームパス・アカウントID 除去確認） |
| **子スレッドからの再委譲禁止** | **強制不可（指示＋事後監査のみ）** — P0-06 実測で子スレッドにも `mcp__t3-code__delegate_task` が露出することを確認 | 強制不可 | **実測**（最小委譲プローブ） |
| **プロバイダーネイティブサブエージェント制御** | **制御外**（Claude `Agent` / Codex `spawn_agent` / Antigravity `invoke_subagent` は T3/Mochiya から遮断不可） | 制御外 | 公式資料 (`subagents.md`) |
| **T3 UI からの直接チャット・直接 `delegate_task` 起動** | **制御外**（Controller を迂回する） | 制御外 | 実測 + 公式資料 |
| **ユーザーの他アプリ・別端末での同契約利用（枠外消費）** | **制御外**（次スナップショットで未帰属ドリフトとして観測・補正するのみ） | 制御外 | 実測 PoC（シナリオ 6 検証済み） |
| **CLI 経由での `runtimeMode` 引下げ指定** | **CLI では不可**（`t3 thread start` にフラグなし。制限するには T3 MCP `t3_thread_launch` の `runtimeMode` または T3 `managed-policy` の `maxRuntimeMode` が必要） | 親スレッド権限以下を委譲時に指定可 | 実測 (`t3 thread start --help`) + 公式資料 |

## セキュリティ・プライバシー検証ポイント

1. **MCP のローカル限定・最小権限**:
   - Mochiya が提供する MCP サーバーは stdio（ローカルプロセス間通信）を既定とし、ネットワーク待受を行わない。
   - 外部ネットワーク・リモートリポジトリ操作（`push`, PR 作成, 公開, 依存追加, 破壊的操作, 課金経路変更）は既定で要承認（`allowPush: false`, `allowDeploy: false`, `allowDestructive: false`, `allowPaidApi: false`）。
   - T3 Code 側の既存権限モード（`defaultRuntimeMode` 等）を Mochiya が勝手に緩和しない。
2. **認証情報の非抽出・非転載**:
   - Mochiya は `~/.claude/.credentials.json`, `~/.codex/auth.json`, `~/.t3/userdata/secrets/` を一切読まない。
   - 公開用設定・テスト fixture・判断ログには秘密値、トークン、メールアドレス、アカウントID、実機の絶対ホームパスを含めない（`poc/quota-and-budget/quota-engine.ts` の `redact()` テストおよびリポジトリ全件 grep で検証済み）。
   - 外部テレメトリーは既定無効。
3. **プロバイダー利用規約との境界**:
   - 詳細は [providers.md](providers.md) に整理。サブスクリプション OAuth のサードパーティ流用・プロキシ・上限回避アカウント切替は一切実装しない。未確認の無人実行経路は公開版で既定無効とする。

## 制約・推奨方式・後続Issue

- **制約**: T3 本体を改造しない限り、Controller 迂回経路（UI 直接操作・ネイティブサブエージェント・子の `delegate_task`）を完全封鎖することはできない。
- **推奨方式**: 「管理モード（Controller 経由）では強制可能」「対話モード（Skill 経由）は助言のみ」「制御外消費は観測ドリフトで吸収」というセキュリティモデルを UI・ドキュメント・実行ログに明示する。
- **後続Issue**: AO-008, AO-009, AO-015
