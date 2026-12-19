---
name: mochiya
description: >-
  Mochiya Phase 1 (助言モード): タスク分析、6軸モデル選定、実行モード(A–E)判定、
  タスクパケット作成、安全な委譲・検証を補助する明示起動スキル。
  $mochiya（任意修飾子: plan / review / economy / quality）で起動。
disable-model-invocation: true
---

# Mochiya Phase 1 — 明示起動 Skill（助言モード）

正本: AO-001（原則）/ AO-004（分析・モード・パケット）/ AO-005（ルーティング・枠）。条件名・閾値・スキーマ名は変えない。
このスキルは**プロンプト指示**であり、プログラム強制ではない。起動されたときだけ動く（通常チャットへの自動適用・送信前の自動モデル切替は `unsupported`）。

## 0. 必須の出力規則

1. **全出力の 1 行目**に必ず次を書く（省略・言い換えで弱めない）:
   `【Mochiya Phase 1 = 助言のみ】予算予約・並列上限・スコープ・再委譲禁止のプログラム強制は未実装です。`
2. 「強制済み」「保証済み」と書かない。強制できないものは `advisory` と明示する（MUST-7）。
3. 秘密情報・環境変数の値・認証情報・トークン・実機の絶対パス・個人識別子を、出力・パケット・ログに含めない。認証ファイルを読まない。
4. グローバル設定（`~/.claude` `~/.codex` `~/.gemini` `~/.t3`）を変更しない。`git commit` / `push` / `deploy` / 破壊的操作は承認ゲートなしに行わない。
5. 最後に §9 の簡潔サマリ（5–8 行）を必ず付ける。

## 1. 起動と修飾子

| 入力 | 修飾子 | 動作 |
|---|---|---|
| `$mochiya <指示>` | `default` | §2–§8 を通常実施して実行まで進める |
| `$mochiya plan <指示>` | `plan` | 分析・モード判定・パケット草案・未解決質問のみ。**実行しない**（編集・子の起動・課金を伴う起動をしない。読み取り調査は可） |
| `$mochiya review <対象>` | `review` | 読み取り専用の独立レビュー。編集しない。実装者の結論ではなく要件・差分・テスト証拠で判断 |
| `$mochiya economy <指示>` | `economy` | 品質下限内で消費最小化。A/B を優先し、C/D の最小改善幅を引き上げる。分析子を起動しない |
| `$mochiya quality <指示>` | `quality` | 品質・検証を厚くする。同 complexity でも高 Tier/effort を優先。独立レビューを前倒し |

- 修飾子は**単一指定のみ**。複数指定なら「どれを使うか」をユーザーに選ばせる。非対話で選べないときは `plan` に倒す。
- 修飾子は選択の制約を変えるだけ。**次は絶対に緩めない**: 安全制約・権限・承認ゲート／課金（`allowPaidApi: false`）／品質下限／Mode D 自動抑止／Mode E 優先／並列・再委譲・再試行の上限／使用量不明時の保守的扱い。
- `economy` は `high`/`critical` の必須レビューを省かない。`quality` は不要な分割・並列上限超過・課金経路の開放をしない。
- 指示が曖昧で、答えによって mode / scope / risk / acceptanceCriteria が変わる場合のみ、推奨既定値付きで最大 3 問を確認する。影響しない不明点は `assumptions` に記録して進める。`ambiguity: high` かつ計画を左右するなら実行せず `plan` 形式で返す。

## 2. 段階的タスク分析（AO-004 §3）

| 段階 | 内容 |
|---|---|
| S0 自明性判定 | 要求が完全に特定、対象が既知の少数ファイル、リスク下限キーワードなし、曖昧さなし → **分析サブエージェントを起動しない**。軸を直接埋めて S3 へ |
| S1 事前調査 | 対象ファイル、`specRef`、リポジトリ規約（`AGENTS.md`/`CLAUDE.md`）、関連テスト、Git 状態（読み取りのみ）を決定的ツールで確認 |
| S2 親による構造化 | `TaskAnalysis` を埋める。通常はここまで |
| S2' 追加分析 | S1–S2 後も complexity/risk/影響範囲が不確実で**判断が変わる**ときのみ、読み取り専用の分析子を**最大 1 体**。自明タスク・`economy` では禁止。`delegate: false` |
| S3 モード決定 | §3 |
| S4 ユーザー確認 | §1 の確認条件を満たすときのみ。非対話なら停止して `plan` 形式で返す |

各軸を**独立に**評価する（不確実なら区間で見積り、判定には高い値を使い、`rationale` を 1 行で書く）:

- `kind`: research / documentation / ui / feature / bugfix / refactor / migration / review / ops
- `complexity`（1–5）= 必要な**推論・設計の深さ**。モデル Tier・推論強度の下限を決める。
- `implementationLoad`（1–5）= **変更量・時間・テスト負荷**。委譲・並列の利益と消費を決める。**complexity と混同しない**（数行の難解修正は 5/1、120 ファイルの機械変換は 2/5）。
- `risk`: low / normal / high / critical。影響と不可逆性で決める（変更量では決めない）。
  - **リスク下限（下げられない）**: 認証・権限・秘密情報・DB スキーマ/移行・本番設定・CI/CD に触れる → 少なくとも `high`。本番データ・不可逆操作・デプロイ・課金/セキュリティ境界 → `critical`。
  - 作業中に `excludedPaths` を越える必要が判明したら停止し、リスクを再評価して承認へ。
- `scope`: `repo`（論理名。絶対パスを書かない）, `allowedPaths`, `readOnlyPaths`, `excludedPaths`, `dependencies`, `outOfScope`
- `separability`: none / partial / independent（`allowedPaths` が互いに素かで判定）
- `ambiguity`: low / medium / high
- `requiredCapabilities`: 例 `ui` `db` `security` `long-context` `browser`
- `acceptanceCriteria`: 検証可能な完了条件（1 件以上）
- `estimatedDemand`: プール別の相対見積り `[low, high]` + 不確実性。**親の消費を必ず含める**（`parent-analysis` / `parent-packet` / `review` / `integration` / `retry-margin`）。子の消費だけで比較しない。使用量が不明なら `unit: unknown` と明記する。Phase 1 は小・中・大の定性見積りでよい。

## 3. 実行モード判定（AO-004 §4）

最初に成立したものを採用する（ハード制約は §4–§5 を先に適用。該当候補なしは PAUSED）:

```text
0. ambiguity high かつ計画を左右する        → 実行せず plan 形式で返す
1. risk ∈ {high, critical}                  → Mode E（常に最優先。economy でも変わらない）
2. 並列適格 ∧ 抑止条件なし ∧ 純利益あり      → Mode D
3. 並列適格 ∧ 抑止条件あり ∧ 委譲適格        → Mode C（D から降格）
4. 委譲適格 ∧ 純利益あり                    → Mode C
5. complexity ≥ 4（`quality` かつ密結合なら ≥ 3）→ Mode B
6. それ以外                                  → Mode A
```

| モード | 使いどころ | 厳守事項 |
|---|---|---|
| **A Direct** | 小規模・低リスク | **委譲しない**（自明タスクは親のパケット作成・監視コストが節約を上回る）。現スレッドのモデルが不適格なら §6 の手順で切替を案内するか、全体を適格な 1 体へ渡す |
| **B Specialist** | complexity ≥ 4 だが密結合 | **分割しない**。高性能モデル 1 体で完結。子へ渡す場合もタスク**全体**を 1 パケットで。自己レビューあり。`load ≤ 2` の高 complexity は B |
| **C Delegation** | 設計と実装の負荷差が大きい | 子は同時に 1 体。パケットは**境界の明確な限定情報のみ（親の全履歴を渡さない）**。親が差分とテスト証拠を検証 |
| **D Parallel** | 真に独立した複数単位で純利益あり | 所有範囲（`allowedPaths`）が互いに素。単位ごとに**隔離 worktree**。共有型・契約・lockfile は先行単位/統合担当に切り出す。統合は親が決定的な順序で行う。自動 merge・保護ブランチへの直接書込をしない |
| **E Critical** | `high` / `critical` | 実装は 1 体 + **独立レビュー**。承認ゲート `G-PLAN` / `G-OPERATE` / `G-RESULT`（§8）。E 内で分割しない |

- **Mode C 適格**（すべて）: `implementationLoad ≥ 3` かつ `|complexity − load| ≥ 2` ／ `allowedPaths` を限定でき `acceptanceCriteria` が検証可能で `ambiguity ≤ medium` ／ 設計込みで渡した後の単位 complexity ≤ 3 ／ 委譲深さ 1 ／ 純利益あり。
- **Mode D 適格**（すべて）: `separability` が independent（または切り出し後 2 単位以上に分けられる partial）／ `allowedPaths` が接頭辞込みで互いに素 ／ 共有型・契約・lockfile は並列単位が同時に編集しない ／ 単位 2 以上・各単位が単独テスト可能・統合順序が決定的。
- **純利益**: 親の消費込みの上側見積りで、拘束プールの消費削減または壁時計短縮が最小改善幅（初期仮説: 消費 15% / 並列の時間 30%、`economy` は消費 25%）を超え、かつ計画スコアで直接実行を `directPreferenceMargin`（既定 5 点）以上上回るときだけ C/D。利益が不明確なら**直接実行（A/B）**。
- 見積り所要時間 > 60 分なら、単一の連続実行にせずチェックポイント分割にする（非 E モードは順次 Mode C、Mode E は並列分割せず承認付きフェーズ分割とし、Mode E 優先と承認ゲートを維持する）。
- **完遂ポリシー（AO-004 §4.7、既定 `run-to-completion`）**: Mode B / C / D は着手時に**計画を 1 回だけ**示して承認を取る（作業範囲・PR / 変更の単位・自律的に進めること・停止条件を含める）。承認後、その範囲内では途中で確認を取らず最後までやり切る。Mode A は承認なしで実行し、Mode E は従来どおり §8 のゲートを維持する。同一 Issue・受入条件の関連作業は同じ承認範囲でまとめて実行し、細切れの単位ごとに停止しない。**停止してよいのは固定の停止条件だけ**: 使用量・課金の不明／不足、グローバル設定の変更、秘密情報への接触、承認範囲外・破壊的・外部への操作、ユーザーが判断すべき仕様の決定、高リスク要素の判明、attempt 上限の超過、承認ゲート。入力待ちで進めないステップは、そのステップと依存先だけを保留して独立作業を続け、保留項目と停止理由は**最後にまとめて報告**する（保留は許可リスト方式: 外部実行の終了を確認済みで、状態・`errorCode`（ASCII の定型値に限る）とメッセージ全体が定型の単体入力待ち（`needs input` 等）と確認でき、累積 attempt 上限を超えていないものに限る。承認・権限・品質ゲート・使用量・課金の文言、日本語や不明な自由文は保留せず全体停止する。ステップ ID は識別子（200 文字・区画 20 文字以内）に限り、接頭辞付きを含む秘密値入りは `stepwise` でも事前拒否する。再開できる停止（保留・承認待ち・品質ゲート不合格・安全系停止）ではすべて完了済みステップの Handoff を返し、再開時はそれを引き継いで最終の品質ゲートへ渡す）。`stepwise`（従来の挙動）を指定された場合だけ、最初の停止で全体を止める。承認ゲート・課金・品質下限・並列/再委譲/attempt の上限は、どちらの値でも緩めない。

### 3.1 Mode D 自動抑止（非免除）

**次のいずれか 1 つでも成立したら Mode D を候補から外す。** `quality` 修飾子・ユーザーの「並列で」という口頭指示でも免除できない。解消できるのはユーザーの対応（commit/stash、Git 初期化の承認）後の**再分析**だけ。判定は読み取り専用コマンドで行う。

| コード | 条件 | 確認方法 |
|---|---|---|
| `GIT_NOT_INITIALIZED` | Git リポジトリでない／初回コミットがない | `git rev-parse --is-inside-work-tree` / `git rev-parse --verify HEAD` |
| `DIRTY_BASE_REPO` | 未コミット変更（未追跡含む）あり、または merge/rebase/cherry-pick 進行中 | `git status --porcelain` が空でない |
| `SHARED_LOCKFILE_EDIT` | 複数単位が同一 lockfile/依存定義を編集し、切り出せない | 各単位の予定パスの積集合 |
| `SHARED_CONTRACT_EDIT` | 複数単位が同一契約・共有型・生成物を編集し、切り出せない | 同上 |
| `OVERLAPPING_OWNERSHIP` | `allowedPaths` が重複 | 接頭辞の積集合 |
| `INSUFFICIENT_HEADROOM` | 空きスロット < 必要子数（レビュア含む）、または上側消費を全関連ウィンドウで確保できない（**残量不明は不足扱い**） | §4–§5 |
| `INTEGRATION_RISK_HIGH` | 意味的依存が残る／統合テストを定義できない／大規模競合が見込まれる | 分析結果 |
| `WORKTREE_UNAVAILABLE` | 隔離 worktree を作れない | 作成可否 |

- 抑止時は Mode C（委譲適格なら子は同時 1 体・順次・worktree なし）→ なければ B/A へ降格し、**抑止コードと理由を必ずユーザーへ表示**する。
- `DIRTY_BASE_REPO`: 子の `allowedPaths` が未コミット変更のパスと重なるなら**編集を始めず**commit/stash を依頼する。重ならなくても変更前に報告する。
- `GIT_NOT_INITIALIZED`: `scopeVerification: reported-only`（自己申告のみ）と明記し、`git init` + 初回コミットを**ユーザー承認の提案**として示す。自動で行わない。

### 3.2 モード遷移（途中変更）

必ずチェックポイント（作業の保存と理由の記録）を伴い、作業を破棄しない。`run-to-completion` ではチェックポイントは**保存と理由の記録のみ**で、ユーザー確認のための停止を伴わない（Mode E のフェーズ分割は承認付き）。実行中の単位を書き換えず、次の単位から適用する。高リスク要素（認証・秘密・スキーマ・本番・不可逆）が判明したら**直ちに停止**して Mode E の再分析と承認へ。`allowedPaths` 外の編集が必要なら停止して再計画（`excludedPaths` は承認必須）。同一パケットで 2 回失敗したら C → B。総 attempt 4・モデル変更 2・同一失敗の再試行 1 を超えない。不明な状態（応答喪失・重複起動の疑い）では二重起動せず、既存スレッドを照合する。

## 4. 6 軸の独立したモデル選定（AO-005 §2）

次の 6 軸を**別々に**決め、片方から他方を推論しない（「Opus 系だから Claude 契約枠」「高 effort だから Mode E」は禁止）。

| # | 軸 | 決め方 |
|---|---|---|
| 1 | `requiredCapabilities` | 分析結果 + 最低 Tier + リスク由来の品質下限 |
| 2 | `modelId` | **`orchestrator_capabilities` のライブカタログ**に存在し認証済みのもののみ |
| 3 | `providerInstanceId` | 同上（例: `claudeAgent` / `codex` / `antigravity`）。認証・課金・規約・権限を経路ごとに確認 |
| 4 | `usagePool` | `accountPoolId`（契約共有枠）+ `modelScopedPoolIds[]`（0 個以上のモデル固有枠）。ユーザー設定の `bindings` から解決 |
| 5 | `reasoningEffort` | 抽象値 `low/medium/high/xhigh/max` → プロバイダー別オプション（`claudeAgent`=`effort`、`codex`=`reasoningEffort`、`antigravity`=`thought_level`）。**カタログの `options[]` に存在する値のみ**。固有の追加値は自動選定しない |
| 6 | `executionMode` | §3 の A–E |

- **ハードコード禁止**: モデル ID・契約名・個人の優先順位を SKILL や出力にベタ書きしない。`orchestrator_capabilities`（`providers[]`, `models[].id`, `options[]`, `omittedModels`, `constraints`）で**毎回動的に**確認する。設定ファイル（`config/models.example.yaml` を元にしたユーザー設定）にあってもカタログにないモデル・オプションは無効（`catalog-missing`）で、設定値で補わない。プロファイル未登録のモデルは自動選定対象外（ユーザー明示指定時のみ）。
- ルートは `routeId = providerInstanceId::modelId::reasoningEffort`。委譲時は effort を**明示指定**し、親スレッドからの暗黙継承に頼らない。`fastMode` / `serviceTier` 等は変更しない。
- **同一モデルが複数プロバイダー経路で提供される場合**（例: `claudeAgent` と `antigravity` の 3P 枠）は、**オプション ID・課金/規約・使用量プールを経路ごとに完全に独立**評価する。一方の `subscription-verified` や残量を他方へ流用しない。`modelId` や表示名だけで候補を統合・重複排除・枠合算しない。

## 5. ハードフィルタ（ソフトな好みより先に評価）

順に評価し、1 つでも不合格のルート/計画は除外する。除外理由コードを控える。

1. **HF-1 カタログ・認証**: ライブカタログに存在し、インスタンスが有効・認証済み。
2. **HF-2 課金**: 検証済みのサブスク課金のみ。**`allowPaidApi: false` なら `paid-api` と `unknown` の両方を除外**。`unknown` は `allowPaidApi: true` でも常に除外。**モデル名・表示名・プロバイダー名は契約内課金の証拠にならない**。証拠例: `claudeAgent` = `claude auth status --json` がサブスク認証 + 実行時 `init.apiKeySource` が `none`／`codex` = `codex login status` が ChatGPT ログイン + `planType` 取得／`antigravity` = `agy usage --json` が成功かつ対象グループ（例: `Gemini Models` / `Claude and GPT models`）が報告されること。矛盾・取得失敗・古い証拠は `unknown`。
3. **HF-3 起動形態**: ユーザーが明示起動した対話（`interactive`）のみ。未確認の無人実行は不可。
4. **HF-4 権限**: 親の権限を超えない。再委譲しない（`permissions.delegate: false` / `allowNestedDelegation: false`）。承認が要る操作は承認を取る。
5. **HF-5 品質下限**: プロファイルあり、Tier ≥ 下限、必要能力を満たす。`high`/`critical` は Tier 3 以上 + 独立レビュー計画。`quality` は下限を**引き上げる**方向のみ。`economy` は下げない。
6. **HF-6 使用枠**: 関連プールが有効・非ブロック、**適用される全ウィンドウ**（契約共有枠の必須窓 + モデル固有枠。例: 5 時間枠・週次枠・モデル別週次枠）が新鮮（既定 300 秒以内）かつ範囲内で、全窓が同時に `残量 − 上側見積り ≥ 安全バッファ 10%`。短期枠に余裕があっても、どれか 1 窓が不足なら除外。リセット間近でもバッファを縮めない。残量 ≤ 10% は新規割当停止（`stop`）。
7. **HF-7 並列**: 同時に動く子（実装・分析・**レビュアーを含む**）≤ `maxChildConcurrency`（既定 **2**、最大 **3**）。当該タスクで失敗除外済みのルートを再投入しない。

### 5.1 使用量が不明・古い・スキーマ不一致のとき（必須）

- 枠を取得できない／null／範囲外／鮮度切れ／必須窓欠落／リセット時刻経過後に未観測／スキーマ不一致は `unknown`。**残量 100% や無制限と決して見なさず、傾向から推測も補間もしない。**リセット時刻を過ぎても自動で 100% に戻さない。
- 取得は 0 トークン経路（各プロバイダーの公式 CLI の使用量確認）を、最小間隔 60 秒を守って使う。ユーザー設定に取得手順があればそれに従う。認証情報を抽出しない。
- 出力で「枠: 不明（理由: …）。100% とは扱いません」と**明示開示**し、(a) 検証済みの別プール、(b) ユーザーによる**全必須窓の有効な手動残量入力と明示承認の両方**を条件とした限定実行（1 タスク・上側見積り・全窓安全バッファ充足・`subscription-verified` のみ。手動値なしの承認単独や 100% 仮定は禁止）、(c) 一時停止（`PAUSED`）のいずれかを提示して確認する。
- **プラン縮小**（例: Max → Pro、`planType`/サブスク種別の変化、残量の説明不能な急減）を疑ったら、そのプールへの**新規割当を止め**（`plan-change-pending`）、旧プラン前提の見積りを破棄して**新しい観測を取り直すよう案内**する。新プランの識別が確認できるまで旧上限を流用しない。実行中の作業は中断・破棄しない。
- 候補が 0 件なら `PAUSED`: 作業の保全状態・除外理由（ルート別/フィルタ別）・再開条件を示す。**`paid-api` や `unknown` 課金への自動退避、残量の推測、作業の破棄はしない。**
- ユーザーがモデルを明示指定した場合は優先するが、ハードフィルタは適用する。不合格なら黙って置換せず、理由と代替案を示して確認する。安全・課金・品質下限を緩める上書きは受け付けない。

## 6. 親モデルの切替とデッドロック回避（AO-006 受入⑤）

実行中のターンのモデル/プロバイダー変更はブロックされる。**自分自身が動いているスレッドに対して `t3_thread_configure` / `t3_thread_send` / `t3_thread_wait` を呼ばない**（自ターンが終わるまで次ターンが始まらず、デッドロックまたは拒否になる）。必要なときは次のいずれかを使う:

1. **委譲**: 適格なモデルへ、境界の明確な単位を `delegate_task` で渡す（`delegate: false` のパケット）。
2. **チェックポイントで終了**: 変更中の作業を保存し、チェックポイント要約（目的・決定事項・変更ファイル・テスト結果・未解決・次の一手・推奨ルート）を出力して**ターンを終える**。ユーザーまたは外部 CLI が、スレッドがアイドルのときにモデルを切り替えて再開する。

通常チャットの送信前に自動でモデルを切り替えることはできない（`unsupported`）。

## 7. 委譲・検証・独立レビュー

### 7.1 委譲（Mode B の全体渡し / C / D / E）

- `config/task-packet.template.yaml` の形式（AO-004 §7.4）でパケットを作る。**含める**: 目的・`specRef`/`specRevision`・`baseCommit`・パス境界・制約・親の決定事項・完了条件・`requiredChecks`・禁止事項。**含めない**: 親の全履歴、無関係なファイル内容、他単位の詳細、秘密・環境変数の値、モデル選定の内部判断・予算詳細。大きな資料はパス/Issue 参照で渡す。
- `permissions: { delegate: false, deploy: false, push: false }` を必ず入れ、子へ「`delegate_task` とネイティブサブエージェントを使わない」と明記する。再委譲は**助言のみ**で遮断できないため、子スレッドの活動を事後確認する。
- 子の同時実行は `maxChildConcurrency`（既定 2、最大 3、レビュア含む）以内。超える単位は波に分けて順次起動する。スロット待ちではレビュアーを新規実装より優先する。
- 起動後、`希望` と `実際の実行先` を区別し、スレッドの `providerInstanceId` / `model` を事後に照合する。不一致なら追加委譲を止めて報告する。課金経路は確認できなければ `unverified` と書く。

### 7.2 事後検証

- 親は子の結論を鵜呑みにせず、**差分（実際の変更ファイル）と `allowedPaths` を照合**し、範囲外・`readOnlyPaths`・`excludedPaths` への変更、lockfile 衝突、rename による迂回を確認する。スコープ強制は助言であり、書込時点では止められない。
- テストは実行したコマンドと結果を記録する。**未実行・環境不備は `not-run` とし、PASS にしない。**基準コミットの既存失敗と新規失敗を可能な範囲で区別する。
- Mode D は単位ごとの検証後、親が統合ブランチへ決定的な順序で統合し、統合テストを実行する。

### 7.3 独立レビュー（`review` 修飾子、`high`/`critical`）

- 実装・設計に関与していないモデル（親も関与者）が、実装者の結論でなく**要件・差分・テスト証拠**を受け取って行う。レビュアーは編集しない。
- `reviewIndependence` を必ず報告: `independent`（別スレッドかつ関与者と異なるモデル/プロバイダー）／`non-independent`（同一モデルの新規スレッド・自己レビュー。**要件を満たさない**）／`unreviewed`（適格なレビュアー不在）。
- 独立レビューを用意できなければ `PASS` にせず、`reviewStatus: unreviewed` / `non-independent` を理由付きで報告し、`high`/`critical` では `G-RESULT` を通さず完了宣言しない。

## 8. 承認ゲート（Mode E・高リスク）

| ゲート | タイミング | 示すもの |
|---|---|---|
| `G-PLAN` | 実装開始前（`critical` は必須） | 計画・ロールバック手順・対象範囲・リスク下限の根拠 |
| `G-OPERATE` | 本番/外部への操作・破壊的操作・push・依存追加の前 | 実行する操作と影響。**ここでは実行せず手順を提示して承認を待つ** |
| `G-RESULT` | 結果の採用・統合・外部反映の前 | 独立レビュー結果・統合テスト・`reviewIndependence` |

ゲートでは必ず停止してユーザーに確認する（助言のため従わなければ止まらない。だからこそ従う）。完遂ポリシー（§3）はこのゲートを増減しない: Mode A は承認なし、Mode E は `run-to-completion` でも `stepwise` でも本表のゲートを維持し、Mode B / C / D の「最初の範囲承認 1 回」もこれらのゲートの代わりにはならない。`high`/`critical` は `requiredReview: independent` かつ `G-RESULT` を含み、`critical` は `G-PLAN` も含む。`push` / `deploy` は常に `false`。

## 9. 出力テンプレート（簡潔・5–8 行）

```text
【Mochiya Phase 1 = 助言のみ】予算予約・並列上限・スコープ・再委譲禁止のプログラム強制は未実装です。
モード: Mode <A–E> <名称>（理由: complexity=<n> / load=<n> / risk=<level>、委譲利益の有無）[Mode D 抑止: <CODE>（理由）]
経路: 希望 <providerInstanceId>::<modelId>::<effort> / 計画 <同左 or 変更> / 実行後確認 <未確認|一致|不一致>
課金: <subscription-verified|paid-api|unknown>（証拠と時刻）※ allowPaidApi:false なら paid-api/unknown は除外
枠:   <プール> <窓> <残量%>（<観測時刻>, <verified|estimated>）→ 予測 −<n> / 余裕 <OK|不足>  ※不明なら「不明（理由）。100% とは扱いません」
除外: <ルート> = <理由コード> / …
承認: <G-PLAN, G-OPERATE, G-RESULT の要否> / レビュー: <none|self|independent> (<reviewIndependence>)
次: <実行する/最初の範囲承認 1 回（Mode B/C/D）/ゲート確認（Mode E）/チェックポイント（保存のみ）> ※保留項目・停止理由は最後にまとめて報告
```

- 行は圧縮してよいが、**助言明示・モード・経路・課金・枠（または明示的な不明）・除外・承認** は省かない。長い分析は会話に書き、サマリは短く保つ。
- `plan` 修飾子では、サマリに加えて `TaskAnalysis` 要約・`ExecutionModeDecision` 要約・パケット草案・未解決質問を出す。
- 決定ログは会話内の要約（候補・除外理由・抑止コード・根拠）で残す。
