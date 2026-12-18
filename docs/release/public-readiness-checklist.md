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

---

## 4. 配布物衛生・OSS 公開前確認項目と証跡コマンド（AO-014 / AO-015 連携）

[Issue #14（AO-014）](https://github.com/N0ntar0/Mochiya/issues/14) の受入条件「OSS 公開前確認（AO-015 項目）のチェックリストと判定材料が整備され、配布物衛生検査が 0 件であること」に対応します。判定は、下表の**証跡コマンドをリポジトリのルートで実行し、期待どおりであること**で行います（出力は件数のみを記録し、秘密値・個人情報は記録しません）。公開（Public 化）・npm 登録・ライセンス変更・商標／ドメイン取得は**本チェックリストの対象外で、別途ユーザーの明示承認が必要**です。

### 4.1 配布物衛生（自動・0 件であること）

| # | 項目 | 証跡コマンド（Linux / macOS / Git Bash。PowerShell では `\| Measure-Object -Line` へ置換） | 期待 |
|---|---|---|---|
| H-1 | `LOCAL_RUN.md` / `:Zone.Identifier` を追跡していない | `git ls-files \| grep -E '(^\|/)LOCAL_RUN\.md$\|:Zone\.Identifier$' \| wc -l` | `0` |
| H-2 | 実機の絶対パス（ユーザーホーム・Windows ユーザー・WSL マウント）が無い（合成 fixture の `poc/` と `tests/` を除く。`/mnt/c/...` の省略表記は許容） | `git grep -nP '/(home\|Users)/[A-Za-z0-9._-]+\|[A-Za-z]:\\Users\\\|/mnt/[a-z]/(?!\.\.\.)' -- . ':(exclude)poc' ':(exclude)tests' \| wc -l` | `0` |
| H-3 | 秘密情報の形式（Bearer / API キー / 秘密鍵）が無い | `git grep -nEi 'Bearer +[A-Za-z0-9._-]{8,}\|\b(sk\|ghp\|gho)_[A-Za-z0-9_-]{16,}\|BEGIN [A-Z ]*PRIVATE KEY' -- . ':(exclude)poc' ':(exclude)tests' \| wc -l` | `0` |
| H-4 | メールアドレスが無い（仕様例の `local@domain.tld` を除く） | `git grep -nP '[A-Za-z0-9._%+-]+@(?!domain\.tld)[A-Za-z0-9.-]+\.[A-Za-z]{2,}' -- . ':(exclude)poc' ':(exclude)tests' ':(exclude)package-lock.json' \| wc -l` | `0` |
| H-5 | 全コミットの Author / Committer が公式 noreply のみ | `git log --format='%ae%n%ce' \| sort -u` | GitHub 公式の noreply アドレス（`users.noreply.github.com` ドメイン、および Web 操作用の noreply）のみ |
| H-6 | 上記を回帰テストとして常時検査（配布・仕様文書・Skill・設定・スクリプト・マニュアル・README） | `node --test tests/phase1/skill-mvp.test.ts tests/unit/distribution-hygiene.test.ts` | 全 PASS |
| H-7 | 全体回帰（型・Skill 同期・設定検証・単体・統合・PoC ゲート） | `npm test` | 全 PASS（`not-run` を PASS 扱いしない） |

> 2026-12-19 時点の実測（AO-014 実装ブランチ `t3/ao014-install`）: H-1 〜 H-4 はいずれも 0 件、H-5 は noreply のみ、H-6・H-7 は PASS。以降の変更後は再実行してください。

### 4.2 導入・非破壊性（AO-014 の受入条件）

| # | 項目 | 証跡 | 状態 |
|---|---|---|---|
| I-1 | プロジェクト内導入・再実行（冪等）・別内容の既存ファイルを `--yes` なしで上書きしない・上書き前に必ず退避・`--dry-run` は何も書かない | `node --test tests/unit/installer.test.ts` | 自動 |
| I-2 | アンインストールは台帳記載かつ未変更のファイルだけを削除（変更済み・利用者追加・退避は残す）。改ざんされた台帳（`..`・絶対パス・許可リスト外）では何も削除しない | `node --test tests/unit/installer.test.ts` | 自動 |
| I-3 | グローバル導入は `--global --yes` の明示時だけ。テストは一時ホームのみを配置先にし、**実ホームへ書かない**ことを子プロセスの `node:fs` 書込み記録で検証 | `node --test tests/integration/install-cli.test.ts` | 自動 |
| I-4 | 設定の版検出・既知の改名の移行・未知キーは推測せず報告・dry-run 既定・`--write` はバックアップ後に原子的書込み・旧形式フィクスチャが移行後に読める | `node --test tests/unit/config-migrate.test.ts` | 自動 |
| I-5 | `doctor` の OS・Node 版・バイナリ解決・設定版・Skill 同期・台帳の診断（既存の出力は互換） | `node --test tests/integration/doctor-ao014.test.ts tests/integration/mcp-and-cli.test.ts` | 自動 |
| I-6 | Linux / Windows / macOS の GitHub Actions で `npm test`（上記を含む）が PASS | CI の 3 OS ジョブ | 自動（CI） |
| I-7 | Windows 実機・macOS 実機での新規環境の手動検証（[インストールガイド §10](../manual/install-guide.md#10-新規環境での再現検証手順3-os)） | 手動の実測記録 | **未実施（not-run）** |
| I-8 | Antigravity を含む暗黙起動の陰性試験（通常のプロンプトで Skill が起動しない） | 手動の実測記録 | **未実施（not-run）** |

### 4.3 未確認の無人経路の既定無効（自動実行の安全側既定）

| # | 項目 | 証跡コマンド | 期待 |
|---|---|---|---|
| D-1 | 起動形態の既定は対話のみ | `grep -n 'allowedInvocations' config/models.example.yaml` | `routes.defaults.allowedInvocations: [interactive]` |
| D-2 | 追加課金経路は既定で無効 | `grep -n '^allowPaidApi' config/policies.yaml` | `allowPaidApi: false` |
| D-3 | Skill は明示起動のみ | `grep -n 'disable-model-invocation' skills/mochiya/SKILL.md` / `grep -n 'allow_implicit_invocation' skills/mochiya/agents/openai.yaml` | `true` / `false` |
| D-4 | 既定の Controller は何も起動しない（`--live` を付けない限り全ルート `catalog-missing`） | `node src/cli/index.ts doctor` の `catalog` チェック、`tests/integration/live-runtime.test.ts` | 外部プロセス 0 回 |
| D-5 | Antigravity の課金は、利用者本人の `billingAttestation` 申告が無い限り `unknown`（自動委譲しない） | `node --test tests/unit/antigravity-auth-bindings.test.ts` | PASS |

### 4.4 公開前に整備・決定が必要な項目（判定材料。**公開・登録・変更は別途承認**）

| # | 項目 | 現状 | 判定材料・次の一手 |
|---|---|---|---|
| P-1 | パッケージ名（`mochiya` / 代案 `@mochiya-ai/cli`。既存の第三者スコープ `@mochiya` は使わない） | **未確認**（レジストリを照会していません） | 利用者自身が `npm view mochiya name` / `npm view @mochiya-ai/cli name` で空き状況を確認する（エージェントは実行しません）。`package.json` は `private: true` のまま |
| P-2 | ライセンス | MIT を正式採用済み（`LICENSE`・`package.json`）。要求仕様の第一候補は Apache-2.0 | 全依存は MIT 互換を確認済み（§1 項目 6）。Apache-2.0 へ変更するかはユーザー判断（変更は別途承認。特許条項・NOTICE の要否が主な差） |
| P-3 | `NOTICE` / `SECURITY.md` / `CONTRIBUTING.md` | **未作成** | 公開前に整備する。`SECURITY.md` は脆弱性の報告窓口（公開用メールではなく GitHub Security Advisories の利用を推奨）、`CONTRIBUTING.md` は [AGENTS.md](../../AGENTS.md) の PR 運用・テスト方針を一般向けに要約 |
| P-4 | 商標・ドメイン・GitHub 組織 | **未確認・未取得** | ユーザー判断。取得は対象外 |
| P-5 | PR #16 サーバー側 ref の扱い | 上記 §2 | ユーザー最終判断 |
| P-6 | 3 OS 実機の手動検証・暗黙起動の陰性試験 | I-7 / I-8（**未実施**） | 実測して記録するまで公開判断の材料にしない |

### 4.5 判定

§4.1 〜 §4.3 は自動で再現可能で、AO-014 時点で**配布物衛生検査は 0 件**です。§4.2 の I-7 / I-8 と §4.4 は未完了（手動実測・ユーザー判断・別途承認待ち）のため、**Public 化の最終承認（§3 の最後の項目）は引き続き保留**です。
