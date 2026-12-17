# Phase 2 必須回帰ゲート（Phase 0 独立レビュー HIGH 7 件）

このディレクトリは、Phase 0 の独立レビュー（GPT-6.3 Astra High）で検出された **HIGH 指摘 7 件**を、再現可能な反例テストとして固定・管理するためのものです。

> **重要原則（流用禁止）**: `poc/` 配下のコードは Phase 0 技術検証のスナップショットであり、以下の既知欠陥を含みます。**Phase 2 本番実装（`src/`）へ `poc/` コードをそのまま流用してはなりません。**

## 状態一覧

| ID | 概要 | 現在の状態 | 対象 Issue | Phase 2 必須受入条件（`src/` での期待挙動） |
|---|---|---|---|---|
| **HIGH-1** | `plan-change-pending` 中の `claimLaunch()` 迂回 | 反例固定済み（未修正 PoC） | AO-008 | 起動直前にプール状態・`planEpoch`・鮮度・課金・残量を原子再検証し、`plan-change-pending` 中の起動を確実に拒否すること |
| **HIGH-2** | 負値・非有限の消費予測値受理による残量増加 | 反例固定済み（未修正 PoC） | AO-008 | 有限非負値以外（負値・`NaN`・`Infinity`）を拒否し、全該当ウィンドウ網羅＋安全バッファを強制すること |
| **HIGH-3** | Claude 部分報告（scoped のみ）で空ウィンドウ通過・`weekly_scoped` 消失 | 反例固定済み（未修正 PoC） | AO-008 | 必須ウィンドウ（`5h` / `weekly` 等）の欠落を `unknown` 縮退し、ウィンドウ単位マージで既存 scoped 枠を消さないこと |
| **HIGH-4** | 精算済み予約の `not-started` 再開・未解決 attempt 存在下での別キー並行起動 | 反例固定済み（未修正 PoC） | AO-007 / AO-009 | 単調状態遷移（`settled`/`released` からの巻き戻し禁止）とタスク単位排他（未解決 attempt 存在下の二重起動拒否）を強制すること |
| **HIGH-5** | `T3ThreadAdapter` で `billing: "api"`・モデル未指定 `start`・未検証 `send` が通過 | 反例固定済み（未修正 PoC） | AO-009 | 全経路（`start`/`configure`/`send`）で明示許可ルート・課金種別・モデル slug 検証・スレッド直列化・厳格アイドル確認を強制すること |
| **HIGH-6** | `Authorization: Bearer` トークン本体の伏せ字漏れ | **先行修正済み（回帰テスト PASS）** | AO-007 | シリアライズ前の構造化フィールド伏せ字化＋全永続テーブルでの個別秘密値非存在を継続保証すること |
| **HIGH-7** | `worktree-integrator.ts` で `readOnlyPaths` からの rename がスコープ検査を迂回し `main` へ統合 | 反例固定済み（未修正 PoC） | AO-010 | `git diff --name-status -z` で rename/copy 両端パスを検査し、保護ブランチ（`main` 等）への直接統合を禁止すること |

## 実行方法

```bash
node --test poc/phase2-regression-gates/high-findings.test.ts
```

- **HIGH-6** は修正済み挙動（トークン本体非残留）をアサートします。
- **HIGH-1〜5, HIGH-7** は、凍結済み PoC 上で反例が確実に再現することをピン留めしています。Phase 2（`src/`）実装時には、同一の反例入力に対して「安全な拒否／縮退」を返すテストを `tests/` に配置し、すべて PASS することを Phase 2 完了の必須マージゲートとします。
