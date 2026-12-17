# Mochiya 公開前最終チェックリスト・監査記録（AO-015 / #15）

本ドキュメントは [Issue #15（AO-015: Public化準備・プライバシー保護・OSS配布整備）](https://github.com/N0ntar0/Mochiya/issues/15) に基づく監査結果と、リポジトリを Private から Public へ切り替える前の最終確認チェックリストです。

> 非公開のメールアドレス・実機絶対パス・認証トークン等の機密値は本ファイルに記載しません。

---

## 1. 監査結果サマリ（2026-12-18 実施）

| 項目 | 監査内容 | 結果 |
|---|---|---|
| **1. Author / Committer メール監査** | `origin/main` 全 19 コミットの `%ae` / `%ce` を監査。初期 8 コミットに旧メールアドレスを検出し、ローカル完全ミラーバックアップ後に GitHub 公式 noreply アドレスへ置換・`--force-with-lease` で反映済み | **PASS**（書き換え後 `origin/main` の残存メールは公式 noreply のみ、ルートツリー OID 完全一致） |
| **2. ブランチ・タグ・特殊 ref 監査** | `origin` の全 ref を監査。公開ブランチは `refs/heads/main` のみ、タグ 0 件、ローカル専用 T3 チェックポイント ref はリモート非存在を確認 | **PASS**（ただし下記「既知の残存項目」の PR #16 サーバー側 ref を要確認） |
| **3. 旧 SHA / 新 SHA 対応管理・Issue 整合** | 全 19 コミットの旧 SHA ↔ 新 SHA 対応表を検証し、Issue `#1`〜`#6` 完了コメント・PR `#16` 本文・`docs/research/dispatch.md` の SHA 参照を新履歴へ更新、対応記録を Issue `#15` へ追記済み | **PASS** |
| **4. GitHub Issues / PR / Actions ログ監査** | Issue `#1`〜`#15`・PR `#16` の本文および全コメント、全 GitHub Actions 実行メタデータ（9 件）と最新 `main` 3 OS 実行ログ（270 KB）を走査 | **PASS**（旧メール 0 件・個人パス 0 件・実秘密値 0 件） |
| **5. 全履歴 blob 秘密情報・個人情報再監査** | 全 19 コミットの全ユニーク blob に対し、旧メール・個人ホームパス・`LOCAL_RUN.md`・Zone.Identifier 付加ファイル・実秘密パターンを走査 | **PASS**（テスト/PoC の合成 fixture 以外に該当 0 件） |
| **6. ライセンス互換性・MIT 正式導入** | `package-lock.json` の全依存パッケージ（`zod`: MIT、`yaml`: ISC、`@types/node`: MIT、`undici-types`: MIT、`typescript`: Apache-2.0）の MIT 互換を確認し、`LICENSE`（MIT / Copyright (c) 2026 N0ntar0）と `package.json` の `"license": "MIT"` を正式追加 | **PASS** |
| **7. 公開向け README・個人設定除外** | [README.md](../../README.md) に実装済み機能（Phase 0/1/2A）・未実装機能（Phase 2B〜5）・非対応項目・個人環境設定の除外方針・クイックスタート・ライセンスを明記 | **PASS** |
| **8. 全 OS CI・自動テスト** | `main` にて Linux / Windows ネイティブ / macOS 全 3 OS の GitHub Actions CI が PASS。ローカルでも通常・空白入りパス・CRLF の全 3 環境で `npm test`（402/402）PASS | **PASS** |

---

## 2. 公開前の既知の残存項目（ユーザー最終判断）

- **マージ済み PR #16 の GitHub サーバー側読取専用 ref（`refs/pull/16/head`）**:
  - `origin/main` 自体の履歴および通常の `git clone` からは旧メールアドレスが完全に除去されています。
  - 一方、GitHub の仕様上、マージ済み PR #16 のサーバー側参照（`GET /repos/N0ntar0/Mochiya/pulls/16/commits`）には書き換え前の 1 コミット（旧 `cb307a9`）のメタデータが保持されます。
  - **Public 化前の選択**:
    - **選択肢 A（現行リポジトリをそのまま Public 化）**: PR #16 の旧コミット 1 件に旧メールが残ることを許容し、そのまま Visibility を Public へ変更する。
    - **選択肢 B（完全消去してから Public 化）**: GitHub Support へ旧 PR キャッシュの GC を依頼するか、書き換え済み `main` を新規クリーンリポジトリへ移行した上で Public 化する。

---

## 3. Public 化直前チェックリスト

- [x] `origin/main` 全コミットの Author / Committer が GitHub 公式 noreply アドレスのみである
- [x] `origin` に不要なブランチ・タグ・T3 内部 ref が存在しない
- [x] 全履歴 blob・Issue・PR・Actions ログに実秘密値・個人パス・旧メール（PR #16 サーバー側 ref を除く）が含まれない
- [x] `LICENSE`（MIT）および `package.json` の `"license": "MIT"` が追加され、全依存パッケージとライセンス互換がある
- [x] `README.md` に実装済み機能・未実装機能・個人環境設定除外方針が明記されている
- [x] `npm test`（型チェック・Skill 同期・設定検証・単体・統合・PoC ゲート）および Linux / Windows / macOS 全 3 OS の CI が PASS している
- [x] ローカル完全ミラーバックアップを取得済みである（リポジトリ外の退避先）
- [ ] **ユーザー最終確認**: 上記 §2（PR #16 サーバー側 ref の扱い）を確認したうえで Public 化（Visibility 変更）を承認する
