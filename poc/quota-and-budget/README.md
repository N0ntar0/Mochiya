# P0-04 使用枠エンジン PoC

依存なし（Node v24 の型除去 + `node:sqlite` + `node:test`）。

```bash
node --test poc/quota-and-budget/quota-engine.test.ts
node poc/quota-and-budget/controller-cli.ts admit --route codex/gpt --units 5
```

| ファイル | 内容 |
|---|---|
| `quota-engine.ts` | `QuotaSource` / `Storage` インターフェース、SQLite 実装、`QuotaEngine`、各プロバイダー出力の正規化、秘匿値の伏せ字化 |
| `sample-catalog.ts` | テスト用のモデル経路とプール（実カタログではない） |
| `race-worker.ts` | 同時予約テスト用のワーカー（別接続で同じ DB に書く） |
| `controller-cli.ts` | Workflow の step から呼ぶ Controller の代役。合成スナップショットで判定し JSON を1行返す |
| `fixtures/` | 実測した出力を匿名化したもの、境界ケース |

## 前提とする規則

- 単位は「各ウィンドウのパーセントポイント」。トークン数や API 価格から契約残量へは換算しない。
- `null`、期限切れ（`maxSnapshotAgeSeconds` 超過）、`resetsAt` を過ぎた値、0〜100 の範囲外の値は「要再取得」として扱う。100% 残りとはみなさない。
- 予約は `BEGIN IMMEDIATE` の中で、残量の読み取りと予約の挿入を一度に行う。
- 冪等キーごとに起動は1回だけ（`claimLaunch` で先に記録してから起動する）。応答が失われたら `unknown` とし、照合（`reconcile`）するまで再起動しない。
- 課金元が `paid-api` または `unknown` の経路は自動フェイルオーバーの対象にしない。
- 起動中の作業は保守的に予定量を全額差し引く（スナップショットに一部反映済みでも差し引く）。完了後は実績値で差し引き、完了後のスナップショットで反映済みとして外す。
- 判断ログは保存前に必ず伏せ字化する（`Storage.appendDecision`）。

## 実測の取得元（2026-12-18、WSL2）

| 取得元 | コマンド | トークン消費 | 所要時間（2回） |
|---|---|---|---|
| Antigravity | `agy usage --json` | 0 | 3.57秒 / 3.76秒 |
| Codex | `codex app-server` → `account/rateLimits/read` | 0 | 初期化 97ms / 101ms + 読み取り 625ms / 2135ms |
| Claude（ターン不要） | `claude -p --output-format stream-json --verbose "/usage"` | 0（`<synthetic>`） | 7.98秒 / 5.91秒（プロセス全体） |
| Claude（ターン付随） | `claude -p ... --output-format stream-json --verbose` の `rate_limit_event` | 1ターン分 | Haiku 1ターンで 3.69秒 |
