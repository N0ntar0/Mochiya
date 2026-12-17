# Phase 2 必須回帰ゲート（Phase 0 独立レビュー HIGH 7 件）

このディレクトリは、Phase 0 の独立レビュー（GPT-6.3 Astra High）で検出された **HIGH 指摘 7 件**を、再現可能な反例テストとして固定・管理するためのものです。

> **重要原則（流用禁止）**: `poc/` 配下のコードは Phase 0 技術検証のスナップショットであり、以下の既知欠陥を含みます。**Phase 2 本番実装（`src/`）へ `poc/` コードをそのまま流用してはなりません。**

## 状態一覧

| ID | 概要 | 現在の状態 | 対象 Issue | PoC 側反例でピン留め済み | Phase 2 本番 `src/` で追加検証する必須項目（AO-007〜010 受入条件） |
|---|---|---|---|---|---|
| **HIGH-1** | `plan-change-pending` 中の `claimLaunch()` 迂回 | 反例固定済み（未修正 PoC） | AO-008 | `plan-change-pending` 中の `claimLaunch()` 通過 | 起動直前の鮮度切れ・課金証拠喪失・他予約による残量不足・`planEpoch` 不一致の原子再検証拒否 |
| **HIGH-2** | 負値・非有限の消費予測値受理による残量増加 | 反例固定済み（未修正 PoC） | AO-008 | 負値（`-7` による残量 15→22 増加）・`NaN`・`-Infinity` 通過 | `+Infinity`・単位異常・全適用ウィンドウ未網羅・安全バッファ超過の拒否 |
| **HIGH-3** | Claude 部分報告（scoped のみ）で空ウィンドウ通過・`weekly_scoped` 消失 | 反例固定済み（未修正 PoC） | AO-008 | 更新前 `weekly:sonnet` 存在確認→Opus 空窓通過＋`rate_limit_event` で消失 | 必須ウィンドウ欠落時の `unknown` 縮退、ウィンドウ単位マージ、スキーマ変化耐性 |
| **HIGH-4** | 精算済み予約の `not-started` 再開・未解決 attempt 存在下での別キー並行起動 | 反例固定済み（未修正 PoC） | AO-007 / AO-009 | `settled` 予約の再開＋`UNKNOWN_OUTCOME` 存在下の別キー並行起動 | `released` 終端からの巻き戻し拒否、中断された `INTENT_RECORDED` 状態の復旧 |
| **HIGH-5** | `T3ThreadAdapter` で `billing: "api"`・モデル未指定 `start`・未検証 `send` が通過 | 反例固定済み（未修正 PoC） | AO-009 | `billing: "api"`・モデル未指定 `start`・未検証 `send` 通過 | `configure` 検証、UI 並行操作に対するスレッド直列化・厳格アイドル確認、`runtimeMode` 権限照合、切替後反映検証 |
| **HIGH-6** | `Authorization: Bearer` 等秘密値の伏せ字漏れ・永続テーブル残留 | **先行修正済み（4 テーブル実データ回帰 PASS）** | AO-007 | 自由文（引用符・複数行・Cookie・複合キー）・構造化オブジェクト・非空 4 テーブル（`decisions`/`pools`/`reservations`/`drift`）全件非残留＋冪等キー不可逆ハッシュ化 | 本番 `src/` 永続化境界でのホワイトリスト保存（生 stderr / 未許可エラーオブジェクト非保存）＋全永続テーブル実データ個別非残留 |
| **HIGH-7** | `worktree-integrator.ts` で `readOnlyPaths` からの rename がスコープ検査を迂回し `main` へ統合 | 反例固定済み（未修正 PoC） | AO-010 | `readOnlyPaths` → `allowedPaths` への rename 迂回と `main` 直接マージ | `git diff --name-status -z` での rename / **copy** 両端検査、レビュー済みコミット SHA 固定、保護ブランチ直接統合禁止、dirty worktree 非破壊保全 |

## 実行方法

```bash
node --test poc/phase2-regression-gates/high-findings.test.ts
```

- **HIGH-6** は修正済み挙動（トークン本体非残留）をアサートします。
- **HIGH-1〜5, HIGH-7** は、凍結済み PoC 上で反例が確実に再現することをピン留めしています。Phase 2（`src/`）実装時には、同一の反例入力に対して「安全な拒否／縮退」を返すテストを `tests/` に配置し、すべて PASS することを Phase 2 完了の必須マージゲートとします。
