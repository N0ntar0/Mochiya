# Mochiya 実績・統計ガイド（`mochiya stats` / `get_model_statistics`）

確定した試行（attempt）ごとの実績を記録し、タスク分類別・ルート別に**母数と不確実性つき**で集計します（AO-012 / [Issue #12](https://github.com/N0ntar0/Mochiya/issues/12)）。AO-004 / AO-005 の閾値・重み・事前見積りは初期仮説なので、調整の根拠にできる数字を、**過信しない形**で出すための機能です。

> **この機能はログ収集と表示だけです。** パラメータの自動更新はしません（AO-013）。外部へ何も送らず、テレメトリーは既定で無効です（送信処理そのものがありません）。値はすべて手元の SQLite（`--db`）にだけ残ります。

正本仕様: [REQUIREMENTS §12](../../REQUIREMENTS.md)、[AO-005](../specs/AO-005-routing-and-quota.md)（見積り・適性事前値）。

---

## 使い方

```bash
# 層別統計（テキスト / JSON）。読み取り専用接続で開き、DB を一切変更しない
node src/cli/index.ts stats --db .mochiya/state.sqlite
node src/cli/index.ts stats --db .mochiya/state.sqlite --json

# 絞り込み・しきい値
node src/cli/index.ts stats --db .mochiya/state.sqlite --kind bugfix
node src/cli/index.ts stats --db .mochiya/state.sqlite --route rt_0123…          # 正規ルート ID
node src/cli/index.ts stats --db .mochiya/state.sqlite --route provider::model::high   # 表示形
node src/cli/index.ts stats --db .mochiya/state.sqlite --min-sample 10

# ポリシー調整履歴
node src/cli/index.ts stats --db .mochiya/state.sqlite --policies
```

- `--db` を省略すると環境変数 `MOCHIYA_DB_PATH`、それも無ければ空の `:memory:`（何も出ません）。**DB ファイルが無ければ作らずに終了コード 1** で終わります。
- **読み取り専用接続（SQLite の `readOnly`）で開きます。** ジャーナルモードの変更（WAL への切替え）・スキーマ移行・書込みリースの取得・ポリシー履歴の追記は一切しません（DB ファイルはバイト単位で変わりません）。**スキーマが未作成（空の DB）または古い（移行が必要）DB は、DB を変更せず固定文言を stderr に出して終了コード 1** で終わります。その場合は、書込み可能な Mochiya のコマンド（`mochiya mcp` など）で一度開いて移行してから、もう一度 `stats` を実行してください。
- 終了コード: `0` 成功 / `1` 実行時エラー（DB が無い・スキーマが未作成か古い 等）/ `2` 使い方の誤り（不正な `--kind` / `--route` / `--min-sample`・未知のフラグ。`--live` は不要なので受け付けません）。
- `--route` は**正規ルート ID（`rt_` + 32 桁の 16 進）または `<provider>::<model>::<effort>`** だけを受け付けます。それ以外の文字列（人名などの自由入力）は使い方の誤り（終了コード 2）で、入力値はエラーにも出力にも出ません。結果の `filters.route`（JSON）には、入力値ではなく**一致した記録の正規ルート ID**（複数なら `,` 区切り）を出し、一致する記録が無ければ固定の `unmatched` を出します。`get_model_statistics` の `statisticsMethod.filters`（`routeId` / `runId`）も同じ規則です（存在しない `runId` も `unmatched`）。`kind` は列挙値なのでそのまま出ます。
- 同じ内容は MCP ツール `get_model_statistics`（`kind` / `routeId` / `minSampleSize` / `runId` / `includePolicyHistory`）でも取れます。従来の `statistics`（種別または計画 × ルートの試行数・成功率）は変わらず、新しい層別統計は `strata` に入ります。

---

## 何が記録されるか

確定した試行ごとに 1 件（`execution_records`、追記専用）。**起動クレームと同じトランザクション**で、計画時のプロファイル（種別・`complexity`・`implementationLoad`・危険度・モード・ルート）を `attempt_profiles` に固定しておき、再起動をまたいでも難易度の層別ができるようにしています。

| 項目 | 内容 |
|---|---|
| 種別・難易度 | `kind` / `complexity`（1–5）/ `implementationLoad`（1–5）/ `risk` / `mode` / 必須レビュー水準 |
| ルート | 正規ルート ID（`rt_…`）、許可リスト済みの provider / model / 推論強度 / tier（伏せ字化で変わる ID は `null`） |
| 予測消費 | 予約した窓ごとの期待値・上側（% ポイント）。観測差分の基準（起動直前の残量・観測時刻・窓期間・プラン世代） |
| 結果 | `completed` / `failed` / `cancelled`、失敗種別、所要時間、試行内部の再試行回数、先行試行数（`ordinal - 1`） |
| 検証 | 品質ゲート（`passed` / `failed` / `incomplete` / `unknown`）、検査件数（pass / fail / not-run。報告が無ければ `null`）、レビュー独立性、手直し（`yes` / `no` / `unknown`） |
| 観測消費 | 窓ごとの観測 % ポイント、帰属（`attribution`）、出所、並列数・外部消費の疑い（下記） |
| API 定価換算 | `apiListPriceUsd`（USD）。**明示されたときだけ**値を持ち、既定は `null`。サブスクの % ポイントから換算しません |

書込みの経路: `report_result`（完了・失敗）、`replan_task`（確定済みの失敗）、再起動時の照合（`recoverOnRestart`）、`cancel_run`（起動後の取消）。**一度も起動されなかった試行（起動前の拒否・未起動の取消）は記録しません。** 同じ確定の再報告・再照合では二重に書かれません。

`report_result` の `evidence` には任意で `reviewIndependence`（`independent` / `non-independent`）、`rework`（真偽）、`apiListPriceUsd`（USD）を渡せます。渡さなければ `unknown` / `null` のまま記録します（推測で埋めません）。

### 検証待ちの記録

再起動時の照合で完了が確定した試行は、証跡が無いので品質ゲートが未確定（`unknown`）のまま記録され、**成功率の母数には入りません**（`unverified` として件数だけ表示）。後から証跡つきの `report_result` / `mochiya report`（[AO-023](live-runtime-guide.md#完了の確定-mochiya-status--mochiya-reportao-023)）で確定すると、**一度だけ**検証結果が反映されます。確定済みの値は書き換えられません。

「一度だけ」はコードとトリガーの両方で強制されます。

- 反映後の品質ゲートは `passed` / `failed` だけです。検証待ちのまま（`incomplete` / `unknown`）の報告は、記録に触れません（ストレージも拒否し、直接 SQL での更新もトリガーが拒否します）。
- 観測消費の反映は `observed_at` が入る更新だけが通り、反映後の再更新・`observed_at` が `NULL` のままの更新はトリガーが拒否します。

**再報告で省略した任意の証跡（`reviewIndependence` / `rework` / `apiListPriceUsd`）は、既存の値を保ちます。** 併合の規則は「**既知の値は上書きしない**」です。

| 項目 | 規則 |
|---|---|
| `reviewIndependence` / `rework` | 既存が `unknown` のときだけ、再報告の明示値で埋める。既存が既知（`independent` / `yes` など）なら、省略しても別の明示値を渡しても既存を保つ |
| `apiListPriceUsd` | 既存が `null` のときだけ、再報告の明示値で埋める。既知の値は保つ |
| 検査件数（`tests`） | 再報告が検査を報告していればそれ（検証の証跡）に置き換え、無ければ既存を保つ |

検証待ちのまま終わる報告（検査が無い・未実行を含む）で渡した任意の証跡は、その時点では記録に反映されず、検証を確定する報告（`passed` / `failed`）のときに、上の規則で併合されます。Task の前進・チェックポイント・この記録の更新は 1 つのトランザクションで、途中で失敗すると全体が巻き戻って再報告できます。

---

## 読み方

### 層別: 難易度の異なる集団を混ぜない

集計は **タスク種別 × 複雑さの帯 × ルート** です。複雑さの帯は `low`（1–2）/ `medium`（3）/ `high`（4–5）/ `unknown`（不明）。**帯をまたぐ平均は作りません**（易しい仕事 5/5 と難しい仕事 1/5 を足して 60% にしない）。複雑さが不明な記録は `unknown` の層に分け、既知の層へ混ぜません。層の数字は、その層に属するルートの記録だけを合算したものです。

```
[feature × complexity low]  success 100.0% (95% CI 56.6%–100.0%, sampleSize 5) — succeeded 5 / failed 0 / unverified 0 / cancelled 0
[feature × complexity high] success  20.0% (95% CI 3.6%–62.4%, sampleSize 5) — succeeded 1 / failed 4 / ...
[bugfix × complexity medium] success 50.0% (95% CI 9.5%–90.5%, sampleSize 2)  [insufficient-sample]
```

### `sampleSize`（母数）

成功率の母数は **成功 + 失敗** の確定試行です。取消と検証待ちは母数に入れず、件数だけ別に出します。

- 成功: 完了かつ品質ゲートが `passed`
- 失敗: 失敗、または完了したが品質ゲートが `failed`
- 検証待ち（`unverified`）: 完了したが品質ゲート未確定
- 取消（`cancelled`）

### 成功率の信頼区間

点推定（成功 ÷ 母数）に、**Wilson スコア区間（95%）** を併記します。母数が小さいと区間は広くなります（2 件中 1 件成功なら 9%〜91%）。**点推定の大小ではなく、区間が重なっているかで見てください。** 区間が重なる層・ルート同士の優劣は、この母数では言えません。

### フラグ

| フラグ | 意味 | 対処 |
|---|---|---|
| `insufficient-sample` | `sampleSize` が `minSampleSize`（既定 5、`--min-sample` で変更）未満 | その層・ルートの数字は判断材料にしない |
| `inseparable-consumption` | 観測消費に**集計差分**（`aggregate-delta`）が含まれ、個別の消費として分離できない | 消費の数字は「この試行だけの消費」ではなく「この試行を含む期間の枠の減少」として読む |

### 消費と帰属（`attribution`）

予測と観測は**窓（`pool/window`）ごとに、同じ単位（% ポイント）で**並べます。観測は平均・中央値・標準偏差・最小〜最大で散らばりを示します。

```
pool-sub-a/session: predicted expected 2.0pp upper 4.0pp (n=5); observed n=5 mean 3.0pp median 3.0pp sd 1.6pp range 1.0pp–5.0pp
consumption attribution: exact 0 / aggregate-delta 5 (個別消費は分離不能な集計差分) / unknown 0; contaminated by concurrent/external use 1
```

| `attribution` | 意味 |
|---|---|
| `exact` | 試行単位で測定された値（呼び出し元が試行ごとの測定として渡した場合だけ）。**組み込みの収集では作られません** |
| `aggregate-delta` | 使用枠の観測差分（起動直前の残量 − 確定後の最新の検証済み観測）。他の試行・管理外の消費と分離できない集計の推定 |
| `unknown` | 観測できていない（まだ反映されていない / 基準が無い / 窓期間・プラン世代が変わった / 残量が増えた） |

観測消費は確定の**後から、一度だけ**反映されます（確定から反映遅延 `quota.reflectionLagSeconds` を過ぎた、検証済み・手動入力でない観測が取り込まれたとき。`get_quota_status` の再取得や起動直前の再取得のあとに自動で反映）。反映までは `unknown` です。観測が 7 日出なければ、未観測のまま確定します。反映待ちの記録は確定の古い順にカーソルで走査します。1 回の走査は最大 50 バッチ × 200 件で、上限まで走査した場合は続きの位置を次回へ引き継ぎ、末尾まで走査したら先頭へ戻ります。そのため、観測が止まったプールの古い保留が大量にあっても、他のプールの観測可能な記録は数回の走査のうちに必ず反映されます。

`aggregate-delta` には次を併記します。

- `concurrentAttempts`: 基準観測から最新観測までの区間に重なった、同じ窓を使う他の試行の数（並列実行・直後の試行を含む）
- `externalDrift`: その区間に、予約で説明できない減少（未帰属ドリフト = 管理外の消費の可能性）が記録されていたか
- 統計では `contaminated by concurrent/external use` として、これらのある観測の件数を出します

**どちらも 0 でも `exact` にはしません。** 観測差分には、見えていない外部消費が常に混ざり得るためです。

### サブスクの % ポイントと API 定価換算

**単位を混ぜません。** 観測消費は使用枠の % ポイント、API 定価換算は USD で、別の項目・別の行に出します。API 定価換算は `report_result` の `evidence.apiListPriceUsd` で明示された記録だけが対象で、無ければ表示もしません（サブスクの % から換算しません）。

---

## ポリシー調整履歴（`stats --policies`）

サービス（書込みリースを持つ起動可能ライター）が起動したとき、**有効ポリシーの指紋が直近の記録と異なる場合だけ**、新しい版を `policy_history` に追記します（同じポリシーでの再起動では増えません）。

- 指紋 = `policies.yaml` 全体のハッシュ（`policyHash`）、モデル設定の**調整入力**（見積り事前値 `estimatePriors`・適性事前値 `suitabilityPriors`・tier）のハッシュ（`tuningHash`）、トップレベルのセクション別の短いハッシュ。
- 保存するのは**ハッシュと版・時刻だけ**です。値（モデル ID・個人の優先順位・閾値そのもの）は残りません。表示は先頭 12 桁。
- 直前の版と比べて変わったセクション名（`changed: quota` 等）と、調整入力の変化（`+tuning`）を表示します。追記専用で、書き換え・削除はできません。

```
policy history: 2 version(s), newest first
  v2 2026-12-19T01:00:00.000Z policyVersion 1 policy 3f9a1c0b2d44 tuning 8e1177aa09cd changed: quota
  v1 2026-12-18T00:00:00.000Z policyVersion 1 policy 1a2b3c4d5e6f tuning 8e1177aa09cd changed: initial
```

調整を行った日時と、その前後の統計（`stats` の層別）を並べて、**調整の効果を同じ難易度の層で比較**してください。`stats` 自体は履歴を追記しません（読み取り専用）。

---

## 調整の判断に使うときの注意

- 判断の単位は**層**です。層の `sampleSize` が十分で、区間が狭く、`insufficient-sample` が付いていない数字だけを根拠にします。
- `inseparable-consumption` の消費は、見積り事前値の**絶対値の根拠にはしません**（上側の目安・傾向の確認まで）。並列実行を避けた期間の記録（`concurrentAttempts: 0`・`externalDrift: false`）の方が、事前値との比較に向きます。
- 古い DB（このバージョンより前に作られたもの）は、移行時に空のテーブルが追加されるだけで、過去の試行は記録されません。
