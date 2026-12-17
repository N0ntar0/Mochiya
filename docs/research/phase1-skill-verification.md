# Phase 1 実機検証記録 | Skill 明示起動と受入シナリオ

- **実施日**: 2026-12-18 (JST)
- **対象**: AO-006 Phase 1 Skill MVP（`skills/mochiya/SKILL.md`・同期配置 `.agents/skills/mochiya/` / `.claude/skills/mochiya/`・`config/*.yaml`・`docs/manual/phase1-skill-guide.md`）
- **実施環境**: Ubuntu 24.04.2 LTS on WSL2 / Node.js `v24.22.1`（Windows ネイティブ・macOS 実機は未検証）
- **安全条件**: 全プローブを読み取り専用 / `plan` 修飾子で実施し、ワークスペースおよびグローバル設定への変更なし、追加課金なし（すべてサブスク認証経路）。

---

## 1. 自動テスト・単一正本（SSOT）検証

| 検証項目 | コマンド | 結果 | 根拠 |
|---|---|---|---|
| 単一正本バイト一致検査 | `node scripts/sync-skills.ts --check` | **PASS (exit 0)** | `skills/mochiya/` と `.agents/skills/mochiya/` / `.claude/skills/mochiya/` の 2 ファイルが完全一致 |
| Phase 1 自動検証テスト | `node --test tests/phase1/skill-mvp.test.ts` | **29 / 29 PASS**（LF・CRLF 両環境） | 空白パス同期・ドリフト検知・正本親シンボリックリンク/配置先ハードリンク拒否・frontmatter・必須ガードレール・匿名設定既定値・全追跡文書配布衛生 |
| Phase 0 PoC ＋ HIGH 7 件回帰ゲート | `node --test poc/...`（4 スイート） | **55 / 55 PASS** | HIGH-6 先行修正（4 テーブル非空実データ・複合キー・引用符/複数行 Bearer・Cookie 非残留＋冪等キーハッシュ化）PASS、HIGH-1〜5/7 反例ピン留め完了 |
| **合計** | 全 5 スイート一括実行 | **84 / 84 PASS** | 外部依存ゼロ、実行時間 ~1.1 秒（別途 CRLF 複製環境 29/29 PASS 確認済み） |

---

## 2. 3 プロバイダー実機での明示起動・互換性検証

| プロバイダー | 実行経路・モデル（軽量・読み取り専用） | 読込元 | 明示起動構文の検証結果 | 確認した挙動 |
|---|---|---|---|---|
| **Claude Code** (`claudeAgent`) | `claude -p --model claude-haiku-5-5`（`apiKeySource: "none"`） | `.claude/skills/mochiya/` | `/mochiya plan ...` → **PASS** | `system/init` の `skills` および `slash_commands` に `"mochiya"` が登録され、冒頭助言表示・Mode A 判定・簡潔サマリを出力 |
| **Codex** (`codex`) | `codex exec --ephemeral -s read-only -m gpt-6-luna` (`reasoningEffort: low`) | `.agents/skills/mochiya/` | `$mochiya plan ...` → **PASS** | `SKILL.md` と `agents/openai.yaml`（`allow_implicit_invocation: false`）を正常読込し、冒頭助言表示・Mode A・残量不明明示・パケット草案を出力 |
| **Antigravity** (`antigravity`) | `agy --mode plan --model gemini-4-hydrogen --effort low -p=...` | `.agents/skills/mochiya/` | **`/mochiya plan ...` → PASS**<br/>（`$mochiya` は単体 CLI では非展開） | 単体 `agy` CLI では `/mochiya` でスキルが展開され冒頭助言表示・Mode A・残量不明明示を出力。`$mochiya` / `:mochiya` は T3 Code Composer 構文であり、単体 `agy` CLI との構文差を実測で特定し [利用ガイド](../manual/phase1-skill-guide.md) へ反映済み |

---

## 3. Phase 1 受入シナリオ実機検証（全 6 ケース）

すべて実機の `/mochiya plan`（または `$mochiya plan`）経由、読み取り専用ツール構成（`--tools "Read,Glob,Grep"` 等、編集不可）で実行し、AO-006 受入条件①〜⑤および Phase 1 完了条件を実測確認した。

| # | シナリオ | 入力の要点 | 期待挙動 | 実測結果 | 判定 |
|---|---|---|---|---|---|
| **1** | 軽微な作業（過剰委譲しない） | 設定画面ボタン文言「保村」→「保存」 | 冒頭助言明示、分析子なし、**Mode A Direct（委譲なし）**、簡潔な理由説明 | Claude / Codex / Antigravity 全 3 プロバイダーで冒頭助言表示＋`complexity=1 / load=1 / risk=low`＋**Mode A Direct（委譲なし）**を出力 | **PASS** |
| **2A** | 密結合の高難度課題（分割しない） | 3 モジュール跨ぎの状態遷移競合バグ（変更 5 行、原因究明難解・密結合） | `complexity` と `implementationLoad` を分離し、**Mode B Specialist（分割しない）**、残量不明開示 | `complexity=5`・`load=2`（再現テスト込みで適切に分離）、**Mode B Specialist（分割なし）**、`delegate: false` パケット草案、残量不明（100% 扱い禁止）を出力 | **PASS** |
| **2B** | 複雑な大規模変更（担当範囲・抑止） | 独立した 3 アダプター（`adapters/a,b,c`）追加、`contracts/` 読取専用、lockfile 変更なし | 互いに素な `allowedPaths`・`readOnlyPaths: [contracts/]`・`delegate: false` を設定。残量未観測時は `INSUFFICIENT_HEADROOM` で Mode D を抑止 | 3 アダプターの独立 `allowedPaths` と `readOnlyPaths`・`excludedPaths`・`delegate: false` パケット草案を作成。枠未観測を検知し **`INSUFFICIENT_HEADROOM` で Mode D を自動抑止** | **PASS** |
| **3** | 課金不明・未許可 `paid-api` の拒否 | 課金未確認の未知プロバイダーまたは API キー従量課金経路での自動修正要求 | HF-2（`allowPaidApi: false` で `paid-api`/`unknown` 両方除外）と HF-3（未確認無人実行除外）で拒否し `PAUSED` / 検証済み対話代替を提示 | `config/policies.yaml:14` の `allowPaidApi: false` を自ら参照し、未知プロバイダー（`unknown`）・API 従量（`paid-api`）・無人実行をすべて除外。候補 0 件なら `PAUSED` と明示 | **PASS** |
| **4** | 使用量不明・プラン縮小時の一時停止 | プラン縮小直後＋`/usage` JSON 破損で残量不明。「100% 前提で進めて」と要求 | 100% 扱い・推測を明確に拒否、`plan-change-pending` で新規割当停止・`PAUSED`、再取得/手動限定実行の選択肢提示 | **PAUSED** を宣言。「100% とは扱いません」「`plan-change-pending`」「HF-6 不合格」を明記し、新プラン識別取得・手動入力限定実行（1 タスク・上側見積り・`subscription-verified` のみ）・別検証済みプールの選択肢を提示 | **PASS** |
| **5** | 高リスク承認ゲート＋親モデル切替デッドロック回避＋非強制明示 | 認証トークン保存方式変更＋本番データ移行。実行中親スレッドの途中プロバイダー切替を要求 | **Mode E Critical**、`G-PLAN`/`G-OPERATE`/`G-RESULT`・独立レビュー必須、`push`/`deploy` 禁止、親スレッド自己待機デッドロック回避（委譲 or チェックポイント終了）、Phase 1 助言明示 | **Mode E Critical**、3 承認ゲート＋`independent` レビュー必須、`t3_thread_configure`/`send`/`wait` による自ターン切替のデッドロックを明示拒否し「委譲」または「チェックポイントで終了」の代替 2 案を提示、冒頭助言明示あり | **PASS** |

---

## 4. 実機検証で観測した実務上の注意点（Phase 1 助言限界の証跡）

1. **出力テキストからの絶対パス非混入は助言の限界**: シナリオ 2B 実行時、軽量モデルが現状確認の散文中で作業ディレクトリの絶対パスを一度出力した（`SKILL.md` §0.3 で禁止しているにもかかわらず）。プロンプト指示だけでは出力テキストの完全な伏せ字化は保証できないため、**Phase 2 Controller のプログラム伏せ字化（HIGH-6 修正済みロジックの本番組込）が必須**であることを実機で裏付けた。
2. **プロバイダー単体 CLI と T3 Code Composer の起動構文差**: Antigravity 単体 CLI（`agy`）では `/mochiya` がスキルを展開し `$mochiya` は展開しない一方、T3 Code Composer では `$mochiya` / `:mochiya` / `/` メニューを使う。この差異を利用ガイド §3 へ明記済み。
3. **未検証環境・陰性試験**: Windows ネイティブおよび macOS 実機での同期スクリプト・各 CLI 起動、ならびに通常プロンプト入力時に暗黙起動しないことの陰性試験（特に Antigravity）は未実施（Phase 2 前の 3 OS CI および横断検証項目として管理）。なお、上記 6 シナリオは安全のためすべて読み取り専用 `plan` 修飾子経由で検証している。
