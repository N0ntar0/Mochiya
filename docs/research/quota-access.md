# P0-04 | 使用枠の取得（最重要）

[計画](../../PHASE0.md) · [一覧](REPORT.md)

## 実施記録

- **判定**: `PARTIAL`（対象3プロバイダーすべてで認証情報を抽出せず 0 トークン事前取得を実測確認。ただし T3 UI との同時刻比較は未実施、Claude `/usage` JSON は未文書化形式であり、独立レビューで PoC に境界欠陥（`plan-change-pending` 中の `claimLaunch` 迂回、負値・不正予測値の受理、scoped のみ報告時の空ウィンドウ通過、無変化スナップショットでの反映誤認）が検出されたため Phase 2 必須修正対象とする）
- **実施日・対象バージョン・前提**:
  - 実施日: 2026-12-18 (JST) / WSL2 Ubuntu 24.04.2 LTS
  - 対象 CLI: `agy 1.6.0`, `codex-cli 0.178.0`, `claude 2.1.310`, `t3 v0.1.16`
  - 検証担当: 親（`agy`, `codex` 初動確認）＋ Claude Opus 5.5（`claudeAgent` / `claude-opus-5-5`, `effort: high` が Claude 深掘り・PoC・31 テストを実装、親が再実行・検証）。
  - 規約遵守: `.credentials.json` / `auth.json` の読取や非公開 OAuth エンドポイントへの直接呼出しは一切行っていない。
- **公開資料のURL・確認日（2026-12-18）**:
  - https://t3.codes/docs/usage （`docs/user/usage.md`）
  - https://github.com/pingdotgg/t3code/blob/main/docs/user/providers-antigravity.md
  - https://github.com/pingdotgg/t3code/blob/main/docs/user/providers-codex.md
  - https://github.com/pingdotgg/t3code/blob/main/docs/user/providers-claude.md

## 取得経路ごとの実測対応表（優先順位別）

| 優先度 | 対象 | 取得コマンド / 経路 | トークン消費 | 実測レイテンシ (2回) | 5時間枠 | 週次枠 | モデル別枠 | プラン取得 | 公式性・安定性 |
|---|---|---|---|---|---|---|---|---|---|
| ① 公式CLI | **Antigravity** (`antigravity`) | `agy usage --json` | **0** | 3.57s / 3.76s | ○ | ○ | グループ別（Gemini群 vs Claude/GPT 3P群） | × | 公式CLI機能（v1.5.22+）。安定度高 |
| ① 公式プロトコル | **Codex** (`codex`) | `codex app-server --stdio` → JSON-RPC `account/rateLimits/read` | **0** | init 97–101ms + read 625–2,135ms | ○ (`primary`: 300m) | ○ (`secondary`: 10080m) | ○ (`rateLimitsByLimitId`) | ○ (`planType`) | 公式 app-server スキーマ生成で確認。安定度中〜高（app-server は experimental 表記） |
| ② 公式CLI（未文書化JSON） | **Claude** (`claudeAgent`) | `claude -p --output-format stream-json --verbose "/usage"` | **0** (`<synthetic>`) | 7.98s / 5.91s | ○ (`session`) | ○ (`weekly_all`) | ○ (`weekly_scoped`, 例: Fable) | 別コマンド `claude auth status --json` | `/usage` は公式コマンドだが JSON スキーマは未文書化（v2.1.310 実測）。**アップデート変化に注意** |
| ② ターン付随 | **Claude** (`claudeAgent`) | 通常ターン `stream-json` 先頭の `rate_limit_event` | 1ターン分 | Haiku 1ターン 3.69s | ○ (`five_hour`) | ○ (`seven_day`) | × | `init.apiKeySource` のみ | 事前取得不可だが実行中の実測更新として有用 |
| ② セッション内 | **Claude** (`claudeAgent`) | `statusLine` stdin の `rate_limits`（公式資料確認） | セッション内初回応答後 | — | ○ | ○ | × | × | 事前取得不可。リセット経過後に項目が消える仕様 |
| 非対応（読取なし） | **T3 Code 本体** | CLI / MCP | — | — | × | × | × | × | T3 に使用枠の公開読取 API はない。`usageLimitSources` は **外部→T3 表示の入力専用** |

### 実測で判明した重要な細部とエッジケース

1. **共有プールの分離（二重計上・誤統合の防止）**:
   - `antigravity` の `agy usage --json` は `Gemini Models` と `Claude and GPT models`（3P 枠）を別グループで返す。後者は `claudeAgent` の Claude Max 枠とは完全に別プール。
   - `claudeAgent` では `session` (5h) と `weekly_all` (7d) を全モデルで共有しつつ、一部モデルには `weekly_scoped`（例: Fable）の追加ウィンドウが掛かる。複数ウィンドウがあるモデルは**すべてのウィンドウ制約を満たす必要**がある。
   - `antigravity` で未使用グループは `remaining_fraction: 1` のみで `reset_time` が省略される。
2. **観測値の差異と非厳密換算**:
   - Claude で同時帯に `/usage` が週次 11%、ターン付随 `rate_limit_event` が `0.1`（10%）を返す差異を実測（丸め・取得時刻差）。
   - `stream-json` の `result.total_cost_usd` は `costBasis: "list"`（API 定価換算）であり、サブスク実消費ではない。Mochiya は**各ウィンドウのパーセントポイント**を正規化単位とし、トークン数や API 価格から契約残量への厳密換算を行わない。
3. **取得コストとポーリング間隔**:
   - 各取得は 0.7〜8.0 秒を要する（特に `claude -p` は毎回ユーザー MCP/プラグインを読み込むため 6〜8 秒。なお `--bare` は OAuth を読まないためサブスク用途には不可）。
   - したがって **キャッシュ TTL（既定 300 秒、最小再取得間隔 60 秒）** を設け、毎ターン連続問い合わせを避ける設計が必須。
4. **T3 UI との比較について**:
   - T3 Code 公式 `usage.md` によれば、T3 UI の **Usage → Limits** は Antigravity については `agy usage` を実行して表示し、Codex/Claude についてはプロバイダーのログイン情報・セッション等から 5h/7d 枠を取得する。本検証では T3 デスクトップ UI の目視スクリーンショット比較は行っておらず（ヘッドレス検証制約）、実測値の差異要因は「取得時刻差・丸め・他アプリでの枠外消費」として設計上吸収する。
5. **T3 の HTTP Quota Source (`usageLimitSources`)**:
   - 公式 `usage.md` で確認した通り、GET エンドポイントから `usedPercent` / `resetsAt` を T3 UI 側へ読み込ませる**入力機能**であり、T3 から Controller への読取 API ではない。将来的に Mochiya Controller の予約後残量を T3 UI へ可視化する連携候補として分離する。

## モック・Fixture・PoC 検証結果

- **成果物**:
  - `poc/quota-and-budget/quota-engine.ts`（`QuotaSource` / `Storage` インターフェース分離、SQLite `BEGIN IMMEDIATE` 原子予約エンジン、正規化アダプター、秘匿値伏せ字化）
  - `poc/quota-and-budget/fixtures/`（匿名化済み 4 ファイル: `agy-usage-sample.json`, `codex-ratelimits-sample.json`, `claude-stream-sample.json`, `quota-edge-cases.json`）
  - `poc/quota-and-budget/quota-engine.test.ts` + `race-worker.ts`
- **テスト結果**: `node --test poc/quota-and-budget/quota-engine.test.ts` → **31 / 31 PASS**（約 0.65 秒）
  - `null`・鮮度切れ・期限切れ・リセット直後・異常値（範囲外）をすべて「要再取得」とし、100% 扱いしないことを確認。
  - 残量 10 単位の共有プールに対し別 SQLite 接続 2 ワーカーが同時に各 7 単位を要求する競合試験（5 ラウンド）で、必ず 1 件のみ承認・1 件拒否を確認（ロック除去版では両方承認となりテスト失敗することも検証済み）。
  - 短期枠余裕＋週次枠枯渇での候補除外を確認。
  - プラン縮小（Max → Pro）時に古い優先度・残量を無効化し、進行中予約を保持したまま新規割当を保留、再取得後に未着手分を再評価して理由をログ記録することを確認。
  - 外部消費の二重減算回避、未帰属ドリフト記録、課金 API / 不明課金への自動フェイルオーバー拒否を確認。

## 制約・推奨方式・代替方式・後続Issue

- **制約**: Claude `/usage` JSON 形式は未文書化で破壊的変更リスクがある。また実行中タスクの途中消費はスナップショット反映に遅延があるため、完了まで予定量を保守的に保持する設計が必要。
- **推奨方式**:
  - Primary: 各プロバイダー公式 CLI / プロトコルによるゼロトークン取得（`agy usage --json`, `codex app-server` `account/rateLimits/read`, `claude -p "/usage"` + `claude auth status --json`）を `QuotaSource` アダプターに隔離し、厳格なスキーマ検証とキャッシュ（TTL 300s / 最小間隔 60s）を適用。
  - Secondary: ターン実行結果の `rate_limit_event` で観測値を補助更新。
  - Fallback（取得失敗・スキーマ変更・不明時）: 残量 `null` (`unknown`) として扱い、100% とみなさず **手動入力または明示承認付き限定実行／一時停止（`PAUSED`）** へ縮退する。
- **後続Issue**: AO-003, AO-005, AO-008
