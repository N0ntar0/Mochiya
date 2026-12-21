# Mochiya インストール・診断・アンインストールガイド

Mochiya を **Linux / Windows ネイティブ / macOS** の新規環境へ導入し、診断し、元に戻すための手順です（AO-014 / [Issue #14](https://github.com/N0ntar0/Mochiya/issues/14)）。**WSL2 は必須ではありません。** 既存のエージェント設定（`~/.claude` / `~/.codex` / `~/.gemini` / `~/.t3` 等）は、既定では一切読み書きしません。

> 現状の Mochiya は npm 等のレジストリには**公開していません**（公開・パッケージ名・ライセンスの確定は別途の承認事項）。「ローカルパッケージ導入」とは、Mochiya のリポジトリを手元へ取得し、そこから対象プロジェクトへ Skill と個人設定を配置することです。

関連: [Phase 1 Skill 利用ガイド](phase1-skill-guide.md)（導入後の使い方）／ [実行時接続（`--live`）ガイド](live-runtime-guide.md) ／ [アダプターガイド](adapter-guide.md) ／ [公開前チェックリスト](../release/public-readiness-checklist.md)

---

## 1. 前提

| 項目 | 内容 |
|---|---|
| Node.js | 24 LTS（`>=24.0.0 <25.0.0`）。`node --version` で確認 |
| OS | Linux / Windows 10・11 ネイティブ（PowerShell） / macOS。WSL2 は不要 |
| 追加ソフト | 導入・診断・削除には不要（Git も不要）。エージェント CLI（`claude` / `codex` / `agy`）・T3 Code は利用時にだけ必要で、`doctor` が見つかるかを報告します |
| 依存 | Mochiya のリポジトリで一度だけ `npm ci`（Zod・YAML のみ。レジストリへのアクセスはこの 1 回だけ） |

以降のコマンドの `<mochiya>` は、取得した Mochiya リポジトリのディレクトリ、`<project>` は Skill を使いたいプロジェクトのディレクトリです。パスに空白を含んでいても動きます（引用符で囲んでください）。シェルは使わずに `node:path` でパスを組み立てているため、改行コードが CRLF のファイルもバイト単位で扱えます。

```bash
# Linux / macOS（bash / zsh）
cd <mochiya> && npm ci
```

```powershell
# Windows（PowerShell）
cd <mochiya>; npm ci
```

---

## 2. プロジェクト内導入（既定・推奨）

```bash
# Linux / macOS
node <mochiya>/scripts/install.ts install --project <project> --dry-run   # まず計画だけを確認（何も書かない）
node <mochiya>/scripts/install.ts install --project <project>
```

```powershell
# Windows（PowerShell）
node <mochiya>\scripts\install.ts install --project <project> --dry-run
node <mochiya>\scripts\install.ts install --project <project>
```

`--project` を省略するとカレントディレクトリが対象です。**配置先がホームディレクトリ自身（カレントディレクトリがホームのまま、`--project` にホームを指定、ホームへのリンク経由など）の場合は、`~/.claude` 等を作らずにエラー終了します。**ホームへ導入したいときは §8 の `--global --yes` を明示してください（ホームの下のプロジェクトのディレクトリへの導入は可能です）。

### 作られるもの

| 場所（`<project>` から） | 内容 |
|---|---|
| `.agents/skills/mochiya/` | Codex / Antigravity 向けの Skill（単一正本 `skills/mochiya/` のバイト一致の複製。シンボリックリンクは使いません） |
| `.claude/skills/mochiya/` | Claude Code 向けの Skill（同上） |
| `.mochiya/models.yaml` | 個人設定。`config/models.example.yaml` の複製（**存在しない場合だけ**作ります。既存なら `--yes` を付けても変更しません） |
| `.mochiya/install-manifest.json` | インストール台帳（§7） |

`.mochiya/` は個人の契約情報を書く場所です。**`.gitignore` へ追加することを推奨します**（このスクリプトは `.gitignore` を変更しません）。導入後は T3 Code で **Restart agent session**（コマンドパレット `Ctrl+K` / macOS は `Cmd+K` → `restart` で選択。[利用ガイド §2.3](phase1-skill-guide.md#23-t3-code-で読み込ませる)）を行い、`$mochiya`（Codex）/ `/mochiya`（Claude・Antigravity）で明示起動します。

### 冪等性と既存ファイルの扱い

- **再実行は安全**です。内容が同じファイルは `unchanged` で何もしません。Mochiya を更新した後の再実行は、インストーラーが以前書いた（かつ台帳の記録から編集されていない）ファイルを新版へ更新します（置き換える前に必ず退避します）。
- **別内容の既存ファイルは上書きしません。** 差分サマリ（`+追加行 -削除行`、バイト数、改行コードだけの差かどうか）を表示して `conflict` としてスキップし、終了コード **3** で終わります。内容を確認して上書きしてよければ `--yes` を付けて再実行してください。
- `--yes` で上書きするときは、**必ず先に** `<配置先>/.mochiya/backups/<UTC 時刻>/<元の相対パス>`（例: `.mochiya/backups/20261219T031500Z/.claude/skills/mochiya/SKILL.md`）へ元の内容を退避します。退避は Skill の配置先の**外**に置くので、`doctor` の `skills` 検査が「余分なファイル」と報告しません。同じ時刻の退避があれば `<UTC 時刻>-1`, `-2` … のディレクトリを使い、退避を上書きしません。`.mochiya/backups/` はアンインストールでも削除しません。
  - `--yes` 不要で新版へ更新するもの（台帳の SHA-256 と一致する旧版）も、台帳は信用できないデータなので、**退避してから**置き換えます。退避なしで内容を変えることはありません。
- 正本（今回の配布ファイル一覧）から無くなった旧ファイルは、既定では**削除せず残して報告**します（`keep`）。`--yes` を付けたときだけ、内容が台帳のとおりのものを**退避してから**削除します。台帳（共有・改ざんされうるデータ）の記録だけを根拠に自動削除はしません。
- 計画の確定後から書込み・削除の直前までの間に利用者がファイルを編集した（またはリンクへ差し替えた）場合は、上書き・削除せず、その場で `conflict` / `keep` として扱います（直前に内容ハッシュとリンクでないことを再確認します）。
- 導入先の経路にシンボリックリンクがある、台帳が壊れている、配置先が通常ファイルでない場合は、**何も書かずに**エラー終了します。
- `--dry-run` は何も書きません（ディレクトリも台帳も作りません）。

---

## 3. 診断（`doctor`）

```bash
# Linux / macOS: プロジェクトのディレクトリで
cd <project>
node <mochiya>/src/cli/index.ts doctor --repo . --models .mochiya/models.yaml
```

```powershell
# Windows（PowerShell）
cd <project>
node <mochiya>\src\cli\index.ts doctor --repo . --models .mochiya\models.yaml
```

`--json` で機械可読な出力になります。終了コードは、`FAIL` が 1 つでもあれば 1、そうでなければ 0 です（`WARN` だけなら 0）。出力には実機の絶対パス（ホームディレクトリ等）を含めず、ファイル名・リポジトリ相対パスだけを出します。`doctor` は何も書き込まず、エージェント CLI も起動しません（`PATH` を走査して**解決するだけ**）。

| チェック ID | 内容 | `WARN` / `FAIL` のとき |
|---|---|---|
| `system` | OS・アーキテクチャ・Node 版と `engines`（`>=24.0.0 <25.0.0`）の照合 | 範囲外は `WARN`。Node 24 LTS へ切り替えてください |
| `binary` | T3 CLI（`t3`）の解決 | 見つからないと `WARN`（T3 経由の管理実行にだけ必要） |
| `binaries` | `t3` / `claude` / `codex` / `agy` の解決（見つかったファイル名だけ） | `t3` かエージェント CLI が 1 つも無いと `WARN`。契約していない CLI が無いのは問題ではありません |
| `config` | `policies.yaml` / `models.yaml` / タスクパケットテンプレートのスキーマ検証 | `FAIL`。詳細の `path:code`（例: `policies: invalid (config/policies.yaml) schema: routing.weightPresets.<key>.suitability:too_small`）を見て直すか、§5 の移行を使います。項目名（`routing.weightPresets` など設定の固定フィールド）と配列の添字は表示し、利用者が決めるキー名（`weightPresets` のプリセット名など）は `<key>`、設定値とエラー文言は表示しません。`npm run check:config` と `plan` / `run` / `mcp` の起動時の設定エラーも同じ形式です |
| `configVersion` | `schemaVersion` / `policyVersion` の検出と移行の要否 | 移行が必要・未知のキーは `WARN`（キー名は出さず規則名と件数だけ。キーの特定は `config migrate` の dry-run で）、未対応の新しい版は `FAIL` |
| `skills` | Skill 配置が正本とバイト一致か | `FAIL`。再導入（`install`）で直ります |
| `install` | インストール台帳の記録と実ファイルの一致 | 変更・欠落は `WARN`、台帳の破損は `FAIL`。台帳が無ければ `SKIP` |
| `billing` / `catalog` / `duplicatePools` | 課金根拠・ライブカタログ・重複プールの確認 | [実行時接続ガイド](live-runtime-guide.md)を参照 |

導入したプロジェクトに `config/` や `skills/mochiya/` が無い場合、`doctor` は Mochiya 本体に同梱された `config/` と `skills/mochiya/` を基準に診断します（`skills` の詳細に `source: ... bundled with Mochiya` と出ます）。`--live` を付けた診断（使用量取得の確認）は、[実行時接続ガイド](live-runtime-guide.md)の手順で、**利用者自身の判断で**実行してください。

---

## 4. Mochiya を更新したとき

Mochiya のリポジトリを更新（`git pull` 等）して `npm ci` した後、導入済みの各プロジェクトで §2 の `install` を再実行します。インストーラーが書いた未編集のファイルは（退避してから）自動で更新され、正本から無くなったファイルは削除されます。編集済みのファイルは `conflict` として報告されるので、差分を確認して `--yes` で退避付きの上書きにするか、そのまま残してください。`status` で状態だけを確認できます。

```bash
node <mochiya>/scripts/install.ts status --project <project>
```

`status` は、台帳が正常で全ファイルが変更なし・最新なら終了コード 0、それ以外（未導入・変更あり・古い）は 1 です。

---

## 5. 設定の移行（`config migrate`）

設定ファイルには版があります（`models.yaml` は `schemaVersion`、`policies.yaml` は `policyVersion`）。互換性を壊す変更が入ったとき、**既知の改名だけ**を機械的に直します。

```bash
# 既定は dry-run（何も書かない）。何が変わるかを表示します
node <mochiya>/src/cli/index.ts config migrate --models .mochiya/models.yaml [--policy <policies.yaml>]
# 内容を確認して問題なければ --write（先に <file>.bak-<UTC 時刻> へ退避してから、原子的に書き換え）
node <mochiya>/src/cli/index.ts config migrate --models .mochiya/models.yaml --write
```

`--write` の対象がシンボリックリンクなどの通常ファイル以外のときは、バックアップも書込みも行わずエラー（終了コード 1）にします（リンクを 0644 の通常ファイルで置き換えて個人設定のパーミッションやリンク先を壊さないため）。リンク先の実ファイルを直接指定してください。dry-run（`--write` なし）は従来どおり読み取れます。

| 規則 | 内容 |
|---|---|
| `add-schema-version` / `add-policy-version` | 版が無いファイルに現行版（`schemaVersion: 1` / `policyVersion: 1`）を 1 行追加します。`models.yaml` は省略しても読めます |
| `rename-suitability-prior` | `suitabilityPriors` の旧キー `docs` → `documentation`、`chore` → `ops` |

- **未知のキー・衝突は推測せず報告するだけ**です（未知の `suitabilityPriors` キー、未知のトップレベルキー、旧キーと新キーが両方ある場合）。手で直してください。
- 新しすぎる版（Mochiya が対応していない `schemaVersion` / `policyVersion`）、不正な版、YAML 構文エラーは**書き込みません**（ブロック）。
- 書き換えは YAML の再出力ではなく最小限のテキスト置換なので、コメント・空行・インデント・CRLF はそのまま保たれます。出力に設定値は含まれません（ファイル名・規則名・設定内のパスだけ）。
- 終了コード: 0 = 未解決なしで移行後に読める／1 = 未解決が残る・ファイルが読めない／2 = 使い方の誤り。dry-run で「移行が必要」なだけなら 0 です（JSON の `needsMigration` / 出力の `migration pending` で判別）。

---

## 6. アンインストール

```bash
node <mochiya>/scripts/install.ts uninstall --project <project> --dry-run   # 計画だけ
node <mochiya>/scripts/install.ts uninstall --project <project>
```

- 台帳（`.mochiya/install-manifest.json`）に記録された、**インストーラーが作った・かつ内容が変わっていない**ファイルだけを削除します。
- 今回の配布内容（正本からインストーラーが書くバイト列）と一致しないファイル（編集した `SKILL.md`・個人設定を書き込んだ `.mochiya/models.yaml`・Mochiya 更新前に導入した旧版の配布ファイルなど。台帳のハッシュと一致していても同じ）、通常ファイルでないもの（リンク等）、退避ファイル（`.mochiya/backups/`）、利用者が追加したファイルは**残して報告**します。
- 削除するのは、台帳にあり、**現行の配布ファイル一覧に含まれ**、現在の内容が今回の配布内容と台帳の SHA-256 の両方に一致するファイルだけです。台帳に載っていても配布ファイルではないもの（旧版の残骸、または改ざん・共有された台帳が所有を主張する利用者のファイル）は `keep-unknown` として残します（不要なら手動で削除してください）。
- インストーラーが新規に作ったディレクトリは、空になったものだけ削除します（導入前から存在した `.claude` などは、空になっても残します）。
- 台帳は、記録されたパスを許可リスト（Skill の配置先 2 か所と `.mochiya/models.yaml`）で検証します。改ざんされた台帳（`..`・絶対パス・許可リスト外）は不正として扱い、**何も削除せず**エラー終了します。
- 再実行は無害です（台帳が無ければ「未導入」と表示して何もしません）。

---

## 7. インストール台帳の形式

`.mochiya/install-manifest.json`（UTF-8・LF の JSON。パスは `/` 区切りでプロジェクトからの相対）:

```json
{
  "manifestVersion": 1,
  "mochiyaVersion": "0.1.0-alpha.0",
  "scope": "project",
  "createdAt": "2026-12-19T03:15:00.000Z",
  "updatedAt": "2026-12-19T03:15:00.000Z",
  "entries": [
    { "path": ".claude/skills/mochiya/SKILL.md", "sha256": "<64 桁の 16 進>", "role": "skill" },
    { "path": ".mochiya/models.yaml", "sha256": "<64 桁の 16 進>", "role": "config" }
  ],
  "directories": [".agents", ".agents/skills", ".agents/skills/mochiya", ".mochiya"]
}
```

- `entries`: インストーラーが作った（または `--yes` で上書きした）ファイルと内容の SHA-256。元から同一内容で存在したファイル・個人設定を保持したファイルは載せません。
- `directories`: インストーラーが新規に作ったディレクトリ（導入前から存在したものは載せません）。
- 秘密値・絶対パス・個人情報は書きません。台帳は**信用できないデータとして扱います**（パスの許可リスト検査に加え、アンインストールで削除するのは、現行の配布ファイル一覧に含まれ、かつ現在の内容が**今回の正本から作る配布内容と SHA-256 まで一致する**ものだけ。台帳のハッシュは追加条件で、単独の根拠にしません。内容が違うものは台帳が何を主張しても削除せず報告し、再インストールの上書きは必ず退避します）。そのため、改ざんされた台帳でも、編集済みのファイルや個人設定が退避なしで失われることはありません。それでも台帳は共有せず、`.mochiya/` ごと `.gitignore` に入れる運用を推奨します（`doctor` は台帳の `mochiyaVersion` が版の形でなければ `invalid` と表示し、任意の文字列をそのまま出しません）。

---

## 8. グローバル導入（任意・明示同意が必要）

全プロジェクトで Skill を使いたい場合に限り、ホーム配下（`~/.agents/skills/mochiya/` と `~/.claude/skills/mochiya/`）へ導入できます。**`--global` は必ず `--yes` とセット**です（付けないと使い方の誤りとして何も書かずに終了します。`--dry-run` なら確認なしで計画を見られます）。

```bash
node <mochiya>/scripts/install.ts install --global --dry-run
node <mochiya>/scripts/install.ts install --global --yes
node <mochiya>/scripts/install.ts status --global
node <mochiya>/scripts/install.ts uninstall --global --yes
```

> ★ **AI エージェントは、利用者の代わりにこのコマンドを実行しません。** `~/.claude` 等へ書き込むのは、利用者自身がターミナルで実行したときだけです。

- 配置するのは Skill だけです（個人設定 `models.yaml` は作りません）。台帳は `~/.mochiya/install-manifest.json` に置きます。
- ホームの既存の設定（`settings.json`・`config.toml` など）は読みも書きもしません。Mochiya の Skill 配置先の中で別内容のファイルがあれば、プロジェクト導入と同じ規則（`conflict` → `--yes` で退避付き上書き）です。`--yes` はグローバル導入への同意と上書きへの同意を兼ねるので、不安なら先に `--dry-run` で差分を確認してください。
- ホームの場所は `HOME`（Windows は `USERPROFILE`）から決まります。`--home <dir>` で差し替えられます（検証用。テストは一時ディレクトリだけを使います）。

---

## 9. OS 別の注意

| OS | 注意 |
|---|---|
| Linux | 追加の注意はありません。`PATH` 上の実行権限のある `t3` / `claude` / `codex` / `agy` を解決します |
| Windows ネイティブ | PowerShell で実行します（WSL は不要）。`.cmd` / `.bat` の shim は `PATHEXT` を考慮して解決し、シェルを介さず直接起動します。`.js` / `.vbs` のスクリプトは起動対象にしません。パスの `\` と `/` の違いは `node:path` が吸収します |
| macOS | 追加の注意はありません。`/tmp` などのシンボリックリンクはルート自身であれば問題ありません（配置先の**配下**にシンボリックリンクがあると拒否します） |
| 共通 | 空白を含むパス・CRLF のファイルを扱えます。環境変数 `MOCHIYA_<NAME>_BIN`（例: `MOCHIYA_T3_BIN`）で実行ファイルを明示すると、そのパスだけを使います（無ければ `PATH` へフォールバックせず「見つからない」になります） |

---

## 10. 新規環境での再現・検証手順（3 OS）

新しいマシン（または空のユーザーアカウント）で、次を**使い捨てのディレクトリ**で行い、結果を記録します。いずれも実 LLM・認証・契約使用量は使いません。

```bash
# 1. 取得と依存解決
git clone <リポジトリ URL> mochiya && cd mochiya && npm ci
# 2. 全テスト（型・Skill 同期・設定・単体・統合・PoC ゲート）
npm test
# 3. 使い捨てプロジェクトへ導入 → 診断 → 削除
mkdir "../scratch project" && cd "../scratch project"
node ../mochiya/scripts/install.ts install
node ../mochiya/src/cli/index.ts doctor --repo . --models .mochiya/models.yaml
node ../mochiya/scripts/install.ts status
node ../mochiya/scripts/install.ts uninstall
node ../mochiya/scripts/install.ts status        # 未導入（終了コード 1）になること
```

| 確認項目 | 期待 |
|---|---|
| `install` | 終了コード 0。`.agents/skills/mochiya/`・`.claude/skills/mochiya/`・`.mochiya/` ができる |
| `doctor` | `FAIL` が 0 件（`WARN` は T3・エージェント CLI 未導入などで出てよい） |
| `uninstall` | 導入前と同じ状態に戻る（`ls -A` / `Get-ChildItem -Force` が導入前と一致） |
| 空白入りパス | 上記を空白を含むディレクトリ名（例: `scratch project`）で実施して同じ結果 |
| CRLF | リポジトリを `core.autocrlf=true` で取得した環境でも `npm test` が通る（`.gitattributes` が LF を強制します） |
| ホーム配下 | 手順の前後で `~/.claude` `~/.codex` `~/.gemini` `~/.t3` `~/.agents` に差分が無い |

自動化されている範囲: Linux / Windows / macOS の GitHub Actions（`npm test`）が、一時ディレクトリでのインストーラー・移行・`doctor` 拡張・「実ホームへ書かない」検証（子プロセスの `node:fs` 書込み記録）を実行します。**Windows 実機・macOS 実機での手動の新規環境検証と、Antigravity を含むエージェントの暗黙起動の陰性試験（通常のプロンプトで Skill が勝手に起動しないこと）は、手動実測の項目です**（実測するまで「未実施」として扱い、PASS と書きません）。

---

## 11. 終了コード

| コマンド | 0 | 1 | 2 | 3 |
|---|---|---|---|---|
| `install.ts install` | 成功（冪等の再実行を含む） | エラー（配置先なし・不正な台帳・リンク等） | 使い方の誤り（`--global` に `--yes` なし等） | 別内容の既存ファイルをスキップした（`--yes` で解消） |
| `install.ts uninstall` | 成功（未導入を含む） | エラー（不正な台帳等） | 使い方の誤り | — |
| `install.ts status` | 導入済み・変更なし・最新 | 未導入・変更あり・古い・台帳が不正 | 使い方の誤り | — |
| `doctor` | `FAIL` なし | `FAIL` あり | 使い方の誤り | — |
| `config migrate` | 未解決なしで移行後に読める | 未解決が残る・読めない | 使い方の誤り | — |
