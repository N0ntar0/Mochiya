# AO-004 | タスク分析・実行モード仕様

- **論理ID**: AO-004
- **ステータス**: **提案（Proposed）**（2026-12-18・Phase 1 仕様初版）。実機運用（AO-006 Skill MVP）での検証前のため、本書の判定基準・数値は初期仮説であり、実績で調整する（`REQUIREMENTS.md` §2）。
- **対象範囲**: `REQUIREMENTS.md` §4（タスク分析）、§5（実行モード）、§9（タスクパケット）、§10（品質ゲート・権限）
- **関連文書**: [AO-001 設計原則](./AO-001-design-principles.md), [AO-005 ルーティング・使用枠管理](./AO-005-routing-and-quota.md), [ADR-001](../adr/001-t3-integration.md), [入口と親モデル制御](../research/entrypoint.md), [委譲・並列・worktree](../research/delegation.md), [ISSUE_BACKLOG.md](../../ISSUE_BACKLOG.md)
- **利用者（下流）**: AO-005（ルーティング）, AO-006（Phase 1 Skill MVP）, AO-007（Phase 2 Controller core）。本書は Task Analysis・実行モード・Skill 修飾子・Task Packet スキーマの**単一の正本**である。`SKILL.md` や Controller 実装は本書を要約・実装してよいが、条件名・閾値・スキーマ名を変更してはならない。

---

## 1. 目的と位置づけ

本書は、ユーザーの開発指示を **どう分析し（§3）、どの実行モードで進め（§4–5）、どの修飾子で調整し（§6）、何を子に渡すか（§7）** を定義する。モデル・推論強度・使用量プールの選定は別軸であり、本書ではモードごとの**最低 Tier と能力要件**の提示までを扱い、具体的な候補選定は AO-005 に委ねる（`REQUIREMENTS.md` §5「モードとモデルは別に選ぶ」）。

設計上の不変条件:

1. 単体実行と複数エージェント実行を対等な候補として比較し、**明確な利益がなければ直接実行（Mode A/B）を選ぶ**。
2. 親（分析・パケット作成・レビュー・統合を行うモデル）の消費も計画コストに含める。
3. 品質下限・課金許可・権限・承認ゲートは、モード・修飾子・ユーザー指示のいずれによっても緩めない（AO-001 MUST-1/2/4）。
4. 助言のみで強制できない事項を「強制済み」と表現しない（AO-001 MUST-7、§8）。

---

## 2. 用語と強制レベル

| 用語 | 意味 |
|---|---|
| 親 | Skill を明示起動された、または Controller に管理されるオーケストレーション側のスレッド/モデル。分析・パケット作成・統合・最終検証を担う。 |
| 子 | 親が `TaskPacket` を渡して起動する実行スレッド。再委譲しない（`permissions.delegate: false`）。 |
| 実行単位（unit） | 1 つの `TaskPacket` に対応する作業の最小まとまり。 |
| 助言（advisory） | プロンプト・Skill 指示によるもの。モデルが従わなくてもプログラムは止めない。 |
| 強制（enforced） | Controller / MCP / 決定的コードが実行経路で保証するもの。**管理経路内に限る**（AO-001 §3.3、ADR-001 §2）。 |
| 抑止（suppression） | 条件成立時に特定モードを自動的に候補から外す仕組み。修飾子・ユーザー指示で免除できない（§4.4）。 |

検証ステータスは AO-001 §3.3 に従う（`verified / proposed / unsupported / blocked`）。本書の各仕様は `proposed`、通常チャット送信前の自動ルーティングは `unsupported`（§8）。

---

## 3. タスク分析

### 3.1 分析軸一覧

各軸は**独立に**評価する。特に `complexity` と `implementationLoad` を混同しない（§3.2）。AI 出力はスキーマ検証を通す（Phase 1 は Skill による自己検証、Phase 2 は Zod）。

| 軸 | 型・値 | 意味 | 主な用途 |
|---|---|---|---|
| `kind` | `research` / `documentation` / `ui` / `feature` / `bugfix` / `refactor` / `migration` / `review` / `ops` | 作業の種類 | リスク下限、必須検証、適性 |
| `complexity` | 1–5 | 必要な**推論・設計の深さ** | モデル Tier・推論強度の下限（§3.2、AO-005 HF-5）、Mode B 判定 |
| `implementationLoad` | 1–5 | **変更量・作業時間・テスト負荷** | 委譲・並列の利益判定、実行時間上限、消費見積り |
| `risk` | `low` / `normal` / `high` / `critical` | 失敗時の影響と不可逆性 | Mode E、品質ゲート、承認 |
| `scope` | `repo`, `allowedPaths`, `readOnlyPaths`, `excludedPaths`, `dependencies`, `outOfScope` | 作業の境界 | パケット、所有範囲、差分スコープ検証 |
| `separability` | `none` / `partial` / `independent` | 独立した実行単位へ分けられる度合い | Mode C/D 判定 |
| `ambiguity` | `low` / `medium` / `high` | 仕様の曖昧さ | ユーザー確認、`plan` 誘導 |
| `requiredCapabilities` | 文字列集合（例: `ui`, `db`, `security`, `long-context`, `browser`） | 必要な能力 | モデル適性（AO-005） |
| `acceptanceCriteria` | 検証可能な完了条件の列 | 完了判定 | パケット、品質ゲート |
| `estimatedDemand` | プール/モデル別の消費区間 + 不確実性（親の消費を含む） | 計画比較・予約 | モード比較、AO-005 予約 |

### 3.2 `complexity` と `implementationLoad` の分離

**なぜ直交軸として扱うか**

- `complexity` は「どれだけ難しく考える必要があるか」であり、**どの能力水準のモデルを割り当てるか**（Tier・推論強度）を決める。
- `implementationLoad` は「どれだけ作業量があるか」であり、**委譲・並列化で利益が出るか**、実行時間・消費がどれだけ膨らむか、テスト負荷をどう扱うかを決める。
- 下限は **Tier と抽象推論強度の両方** に課す。Tier は `complexity`（1〜4 に丸め、`quality` で +1）から、推論強度は設定 `modePolicy.minEffortByComplexity`（complexity 1〜5 → `low`〜`max`。初期仮説: 1–2 は `low`、3 は `medium`、4–5 は `high`）から決まり、実行単位の `executor.minTier` / `executor.minEffort` として AO-005 へ渡す。AO-005 §5 の HF-5 が下限未満のルートを除外するため、相対コスト係数（AO-005 §6.2.1）が安くても「複雑なタスクに最低強度で当たる」ことは起きない。表を省略した設定は下限なし（後方互換）で、`minEffort` は付かない。表は高い complexity ほど下限が下がらない（単調非減少）こと、キー・値が既知であることを設定検証で保証する。`quality` 修飾子は `minTier` と同様に 1 段階引き上げるが、表の最大値は超えない（表にない強度を新たに要求して候補を消さないため）。`economy` / `review` は下限を変えない。
- 両者は相関しがちだが代替できない。混同すると (a) 数行の難解な修正を無駄に分割して親のコンテキストと消費を浪費する、(b) 機械的な大量編集に高価な高性能モデルを長時間張り付ける、という誤判断を生む。

**乖離する例**

| 象限 | 例 | complexity | implementationLoad | 帰結 |
|---|---|---|---|---|
| 高 / 低 | 競合状態の原因究明と 5 行の修正 | 5 | 1 | 高性能モデル 1 体で完結（Mode B）。委譲しても利益がない。 |
| 低 / 高 | 120 ファイルにわたる機械的な API 名変更 | 2 | 5 | 親が仕様を固め、安価な適格モデルへ限定パケットで委譲（Mode C）。機械変換は決定的スクリプト（Tier 0）を優先。独立部分があれば Mode D 候補。 |
| 高 / 高 | 新規サブシステムの設計と実装 | 4 | 4 | 密結合なら高性能モデル 1 体（Mode B）。独立単位へ分割できれば Mode D、設計と実装を分離して各実装単位の complexity を 2 以下・差 2 以上に落とせる場合のみ Mode C。リスク次第で E。 |
| 低 / 低 | 文言の誤字修正 | 1 | 1 | 直接実行（Mode A）。 |

**採点の初期目安（初期仮説）**

| 値 | complexity（推論・設計の深さ） | implementationLoad（量・時間・テスト） |
|---|---|---|
| 1 | 定型・機械的（文言、設定値） | 1 ファイル・数行。テスト不要または自明。数分 |
| 2 | 局所ロジック。既知パターンの適用 | 〜3 ファイル・〜50 行。関連テストを実行。〜15 分 |
| 3 | 複数ファイルにまたがる標準的な設計判断 | 〜10 ファイル・〜300 行、または複数段階。〜30–60 分 |
| 4 | 非自明な設計、状態・並行性・複数モジュール整合 | 〜30 ファイル。広範なテスト実行。既定の実行時間上限（`maxRunMinutes: 60`）に近い |
| 5 | 難解な設計、原因不明の重大障害、未知領域、アーキテクチャ変更 | 30 ファイル超または複数モジュール。長時間テスト。上限超過があり得るため明示設定が必要 |

不確実な場合は区間（低い値と高い値）で見積り、**判定には高い値を使う**。`rationale` に根拠を 1 行で記録する。

### 3.3 その他の軸の定義

**`risk`**（影響と不可逆性で決める。変更量では決めない）

| 値 | 目安 |
|---|---|
| `low` | 文書・文言・テスト専用・内部ツール。容易に戻せる |
| `normal` | 通常の機能・バグ修正。関連テストで検証可能 |
| `high` | 認証・権限、公開 API/契約、データモデル互換、コア並行処理、CI/ビルド設定、依存の大幅更新 |
| `critical` | 秘密情報の扱い、本番データ移行、破壊的操作、デプロイ、課金・セキュリティ境界、不可逆な外部公開 |

- **リスク下限（risk floor）**: 認証・権限・秘密情報・DB スキーマ/移行・本番設定・CI/CD に触れる場合は少なくとも `high`。本番データ・不可逆操作は `critical`。AI 分析・ユーザー指示のいずれも下限を**下げられない**（AO-001 MUST-4）。上げることは常に可能。
- `excludedPaths` の境界を越える必要が判明したら、リスクを再評価し停止・承認へ進む（§5）。

**`scope`**

| フィールド | 意味 |
|---|---|
| `repo` | 対象リポジトリ（論理名または識別子。実機の絶対パスは記録しない） |
| `allowedPaths` | 書き込みを許可する範囲（実行単位間で重複しない所有範囲） |
| `readOnlyPaths` | 参照のみ可（契約・共有型など） |
| `excludedPaths` | 触れてはならない範囲 |
| `dependencies` | 既知の依存（他タスク、パッケージ、Issue） |
| `outOfScope` | 今回やらないことの明示 |

**`separability`**（判定は所有範囲で行う）

| 値 | 条件 |
|---|---|
| `none` | 変更が相互に依存し、単一の整合した判断が必要。所有範囲を分割できない |
| `partial` | 共有部分（契約・共有型・lockfile 等）があるが、先行単位または統合担当へ切り出せば残りは分割できる |
| `independent` | `allowedPaths` が互いに素で、実行順序の依存も共有ファイルの並行編集もない |

**`ambiguity` とユーザー確認**

- 「答えによって `mode`・`scope`・`risk`・`acceptanceCriteria` のいずれかが変わる」不明点のみユーザーへ確認する（まとめて最大 3 問、推奨既定値付き）。
- 判断に影響しない不明点は `assumptions` に記録して進める。
- `ambiguity: high` かつ計画を左右する場合は、**実行に入らず** `plan` 相当の出力（§6）と未解決質問を返す。

**`estimatedDemand`**

- 単位は使用枠ウィンドウに対する消費の割合ポイント（`window-percent`）の区間 `[low, high]` と不確実性。モデル固有枠と契約共有枠（`accountPoolId`）を別エントリとして持つ（AO-005）。
- **親の消費を必ず含める**: `parent-analysis`（分析）、`parent-packet`（パケット作成・監視）、`review`（レビュー）、`integration`（統合・統合テスト）、`retry-margin`（再試行余裕）。子の実行（`child-execution`）だけを比較してはならない。
- 使用量が不明（`unknown`）なら `unit: unknown`。残量 100% や無制限とみなさない（AO-001 MUST-2）。Phase 1 では定性的な相対見積り（小・中・大）でもよいが、「不明」を明記する。

### 3.4 段階的分析（Staged Analysis）

| 段階 | 内容 | 条件・禁止事項 |
|---|---|---|
| S0 自明性判定 | 要求が完全に特定され、対象が既知の少数ファイル、リスク下限キーワードなし、曖昧さなし | 満たせば**分析サブエージェントを起動しない**。軸を直接埋めて S3 へ |
| S1 事前調査 | 対象ファイル、`specRef` の Issue/仕様、プロジェクトの `AGENTS.md` / `CLAUDE.md` 等の規約、関連テスト、Git 状態（読み取りのみ）を確認 | 決定的ツール（検索・一覧・`git status`）を優先。追加調査は対象ファイルと関連 Issue から始める |
| S2 親による構造化 | 親が `TaskAnalysis` を埋める | 通常はここまでで完了 |
| S2' 追加分析（任意） | S1–S2 後も `complexity`/`risk`/影響範囲が不確実で、**判断が変わる**場合のみ、読み取り専用の分析子を**最大 1 体**起動 | 自明なタスクでは起動禁止。子は `delegate: false`。親込みの分析コストが誤判断で失う見込み損失を下回る場合に限る。並列上限に算入 |
| S3 モード決定 | §4 の手順 | — |
| S4 ユーザー確認 | §3.3 の確認条件を満たす場合のみ | 非対話環境では保守的に停止し、`plan` 形式で未解決質問を返す |

---

## 4. 実行モード（Mode A–E）と選択規則

### 4.1 モード定義

| モード | 適用 | 実行体 | 分割・委譲 | 検証 |
|---|---|---|---|---|
| **A Direct** | 小規模・低リスク | 現スレッドの適格モデル 1 体 | **委譲なし** | リスクに応じた §10 の検証 |
| **B Specialist** | 難解（`complexity ≥ 4`）だが密結合 | 高性能モデル 1 体 | **分割しない** | 同上 + 自己レビュー |
| **C Delegation** | 設計と実装の負荷差が大きい | 親が設計・パケット作成、子が限定実装 | 子 1 体ずつ。必要情報のみ | 親が差分・テスト証拠を検証 |
| **D Parallel** | 真に独立した複数単位で並列の純利益あり | DAG で並列子 + 統合担当 | 独立 worktree、所有範囲が互いに素 | 単位ごと検証 + 統合テスト |
| **E Critical** | `risk: high` または `critical` | 高性能モデル + 独立レビュー | 実装は 1 体（本版では分割しない） | 独立レビュー + 承認ゲート |

補足:

- **Mode A**: 現スレッドのモデルが品質下限を満たす場合にのみ選ぶ。自明なタスクでは、より安価なモデルへ委譲しても親のパケット作成・監視コストが節約を上回りやすいため委譲しない。現スレッドのモデルが適格でない場合は、実行中ターンのモデル変更が不可のため、チェックポイントを出力して切替を案内するか、タスク全体を適格な 1 体へ渡す（Mode B と同じ扱い）。
- **Mode B**: 実行体が親自身でない場合は、タスク**全体**を 1 つのパケットとして単一の子へ渡す（分割ではない）。設計を親が行い実装だけを渡す Mode C とは、親が設計判断を持たない点で区別する。
- **Mode C の 2 方向**: ① 実装量重視（`complexity ≤ load − 2`）— 親が仕様を固め、安価な適格モデルが大量編集を担当（機械変換は Tier 0 を優先）。② 設計重視（`complexity ≥ load + 2` かつ `load ≥ 3`）— 高性能モデルが設計メモを作り、適格モデルが実装し、親が差分検証。`load ≤ 2` の高 complexity は B（委譲しても利益がない）。
- **Mode E**: 実装は 1 体で行い、独立レビューは別の子（親は関与者のため原則レビュアーにならない、§6.3）。E 内での並列分割は本版の対象外とする（再評価は Phase 3）。

### 4.2 選択手順（優先順位つき・最初に成立したものを採用）

```text
入力: TaskAnalysis, ExecutionEnvironment(Git 状態・並列余力), ModePolicy, 修飾子
前提: ハード制約（品質下限・権限・課金許可・使用可能モデル・枠）は AO-005 が先に適用する。
      該当候補がなければ PAUSED（モード選択以前に停止）。

0. ambiguity が high かつ計画を左右する → 実行せず plan 相当出力 + 確認（§3.3）
1. risk ∈ {high, critical}                         → Mode E        （他のモード判定より常に優先）
2. 並列適格(§4.3) ∧ 抑止条件なし(§4.4) ∧ 純利益あり(§4.5) → Mode D
3. 並列適格 ∧ 抑止条件あり ∧ 委譲適格(§4.3)       → Mode C        （D から降格）
4. 委譲適格 ∧ 純利益あり                           → Mode C
5. complexity ≥ 4（2〜4 を満たさず単体が最善）     → Mode B
6. それ以外                                         → Mode A
   ※ 見積り所要時間 > maxRunMinutes の場合は、単一の連続実行にせずチェックポイント分割
     （順次の Mode C）または明示的な長期設定を要求する。分割は**状態の保存と理由の記録だけ**で、
     ユーザー確認のための停止を伴わない（`completionPolicy: run-to-completion`、§4.7。Mode E の分割は承認付き）。
```

- `economy` / `quality` 修飾子は 5・6 の境界と 4 の純利益閾値のみを動かす（§6）。1 の Mode E と §4.4 の抑止は動かせない。
- 同順位・同利益の場合は、既存文脈の継続（現スレッド）、次いで安定した ID 順（AO-005 のタイブレークに従う）。

### 4.3 適格条件

**委譲適格（Mode C）** — すべて満たす:

1. `implementationLoad ≥ 3` かつ `|complexity − implementationLoad| ≥ 2`
2. 境界が明確なパケットを作れる: `allowedPaths` を限定でき、`acceptanceCriteria` が検証可能、`ambiguity ≤ medium`
3. 委譲部分を設計判断込みで渡した後の単位の complexity が 3 以下（子が下位 Tier でも成立する）
4. 委譲深さは 1。`permissions.delegate: false`
5. 純利益あり（§4.5）

**並列適格（Mode D）** — すべて満たす:

1. `separability` が `independent`、または共有部分を先行単位/統合担当へ切り出した後に 2 単位以上へ分けられる `partial`
2. 単位間で `allowedPaths` が互いに素（パス接頭辞を考慮）。一方の `readOnlyPaths` が他方の `allowedPaths` に含まれる場合は、その契約が固定（変更しない）と明示されない限り依存関係として順序づける
3. 共有型・契約・lockfile は先行単位または統合担当に割り当て済み（並列単位が同時に編集しない）
4. 単位数が 2 以上、各単位が単独でテスト可能、統合順序を決定的に定められる

### 4.4 Mode D の自動抑止条件（非免除）

次の**いずれか 1 つでも**成立したら Mode D を候補から外す。修飾子（`quality` 含む）、ユーザーの口頭指示、設定でも免除できない。解消できるのはユーザー自身の対応（コミット/stash、Git 初期化の承認等）後の**再分析**だけである。

| コード | 条件 | 判定方法（読み取りのみ・クロスプラットフォーム） | 備考 |
|---|---|---|---|
| `GIT_NOT_INITIALIZED` | 対象が Git リポジトリでない、または初回コミットがない | `git rev-parse --is-inside-work-tree`、`git rev-parse --verify HEAD` | T3 の worktree 作成も不可（`project-settings.md`）。`git init` と初回コミットはユーザー承認が必要で、Mochiya は自動で行わない |
| `DIRTY_BASE_REPO` | ベース repo に未コミット変更（未追跡を含む）がある、または merge/rebase/cherry-pick が進行中 | `git status --porcelain` が空でない、進行中操作の検出 | ユーザーの作業を上書きしないため。変更が 1 件でも抑止する。無視（ignore）済みファイルは対象外 |
| `SHARED_LOCKFILE_EDIT` | 2 つ以上の並列単位が同一の lockfile / 依存定義を編集する必要があり、先行単位・統合担当へ切り出せない | 各単位の予定変更パスの積集合 | 切り出せるなら再計画してから判定（§4.3-3） |
| `SHARED_CONTRACT_EDIT` | 2 つ以上の並列単位が同一の契約・共有型・生成物を編集する必要があり、切り出せない | 同上 | — |
| `OVERLAPPING_OWNERSHIP` | 並列単位の `allowedPaths` が重複する | パス接頭辞の積集合 | — |
| `INSUFFICIENT_HEADROOM` | 並列余力が不足: 空きスロット < 並列に必要な子数（レビュア枠を含む）、または並列計画の上側消費を全関連ウィンドウに予約できない（残量不明を含む） | 並列上限、枠スナップショット（AO-005） | 不明は不足として扱う |
| `INTEGRATION_RISK_HIGH` | 統合リスクが高い: 単位間の意味的依存が残る、統合テストを定義できない、大規模な競合が見込まれる | 分析結果と依存関係 | 判断根拠を決定ログに記録 |
| `WORKTREE_UNAVAILABLE` | 隔離 worktree を作成できない | 作成可否の確認 | — |

**抑止時の降格先**（§4.2 の 3→4→5→6 に従う）: 委譲適格なら Mode C（子は同時に 1 体）、そうでなければ complexity に応じて Mode B または A。単位は順次実行し、worktree は使わない。降格先でも次の保護を守る:

- `DIRTY_BASE_REPO` の場合: 子の `allowedPaths` が未コミット変更のあるパスと**重なるなら編集を始めず**、ユーザーへコミット/stash を依頼する。重ならなくても、変更前にその旨を報告する。
- `GIT_NOT_INITIALIZED` の場合: 差分ベースのスコープ検証ができないため、`scopeVerification: reported-only`（子の自己申告のみ）と明記し、`git init` の承認を提案する。
- 抑止の理由は `suppressions` と決定ログに必ず残し、ユーザーへ表示する。

### 4.5 計画比較と純利益

- 候補は個々のモデルではなく**実行計画**（単体・委譲・並列）として比較する。
- 計画の上側消費は、**親の消費を含めて**次で見積る。

```text
planDemandUpper(pool) =
    parentAnalysis + parentPacketAuthoring + parentMonitoring
  + Σ childExecutionUpper
  + reviewUpper          // 独立レビュー（必要な場合）
  + integrationUpper     // 統合・統合テスト（Mode D）
  + retryMargin
```

- 委譲・並列を採用する条件は、基準計画（A または B の直接実行）に対し、(i) 拘束力のあるプール（最も枯渇に近いウィンドウ）の上側消費の削減、または (ii) 壁時計時間の短縮が、最小改善幅を超え、かつ品質下限を満たすこと。
- 最小改善幅は初期仮説とし、設定で調整する（§7.5）。利益が明確でなければ**直接実行**を選ぶ。往復を避けるため、モード切替にも最小改善幅とクールダウンを設ける。

### 4.6 再委譲禁止・並列上限・コンテキスト

| 項目 | 規則 |
|---|---|
| 再委譲 | 子の `permissions.delegate` は常に `false`。子は `delegate_task` やプロバイダー固有のネイティブサブエージェントを使わない。委譲深さは 1。分析子も同様 |
| 子の同時実行数 | 既定 **2**、設定により最大 **3**（上限 3 を超える設定は無効）。AO-001 MUST-6 |
| 算入対象 | 実行中の子（実装・分析・**独立レビュア**）すべて。親は子の上限に含めないが全体予算には含める |
| 枠の優先 | スロット待ちが生じた場合、レビュアは新規の実装単位より優先して割り当てる（レビュー待ちで飢餓させない） |
| 並列を超える単位数 | 上限に収まるよう波（wave）に分けて順次起動する |
| パケットの内容 | 目的・仕様参照・決定事項・対象ファイル・禁止事項・完了条件のみ。**親の全履歴を渡さない**（§7.3） |

### 4.7 完遂ポリシー（`completionPolicy`、AO-025）

着手後に作業が細かく区切れ、そのたびにユーザー確認で止まって完遂率が下がることを避けるため、既定の進め方を「**最初に 1 回だけ範囲の承認を取り、その範囲内は最後までやり切る**」にする。値は `policies.yaml` の `completionPolicy`（`PolicyConfig`）と `ExecutionModeDecision.completionPolicy` に置く。

| 値 | 意味 |
|---|---|
| `run-to-completion`（**既定**） | 本節の規則で最後まで進める |
| `stepwise` | 従来の挙動。最初の停止（確認・保留可能な停止を含む）で全体を止める。チェックポイントごとの確認も従来どおり |

`run-to-completion` の規則:

1. **最初の範囲承認は 1 回だけ**。Mode B / C / D は着手時に計画を 1 回だけ示す。計画には**作業範囲・PR（変更）の単位の分け方・自律的に進めること・停止条件（本節 5）**を含める。承認後、その範囲内では途中で確認を取らない。Mode A は承認なしで実行する。**Mode E は従来どおり `G-PLAN` / `G-OPERATE` / `G-RESULT` を維持**し、本ポリシーで増減しない（`approvalGates` は `completionPolicy` と独立。I9 はそのまま成立する）。
2. **チェックポイントは保存のみ**。`maxRunMinutes` 超過による分割（§4.2）・モード遷移（§5）で取るチェックポイントは、状態の保存と理由の記録だけを行い、ユーザー確認のための停止を伴わない。ただし §5 の「昇格（リスク）」「範囲拡大（`excludedPaths`）」は停止条件（本節 5）であり、Mode E のフェーズ分割は従来どおり承認付き。
3. **まとめて実行**。同一 Issue・受入条件にかかる関連作業は、1 回の実行・同じ承認範囲で扱い、細切れの単位ごとに停止しない。
4. **保留と継続**（Phase 2 の dag-runner。Phase 1 は助言）。保留可能な停止を起こしたステップは、**そのステップとその推移的な依存先だけ**を保留し、依存しないステップは最後まで進める。最後に、保留一覧（ステップ ID と固定の理由コード。伏せ字化済み）を付けて Run を `PAUSED` にする。
   - **保留可能な停止は `INPUT_REQUIRED`（そのステップだけの入力・権限待ち）のみ**。理由コードは `INPUT_REQUIRED`（原因のステップ）と `BLOCKED_BY_DEFERRED`（保留ステップの推移的依存先）。範囲は保守的に保ち、追加するときは本節と実装の JSDoc に理由を記録する。
   - **保留の前提条件（両方を満たすときだけ保留。満たさなければ従来どおり全体停止）**: (a) **外部実行の終了が確認済み**であること。未確認の入力待ちは保留せず `AWAITING_TERMINATION` で全体停止する（実行が生きたまま独立ステップを起動して同時実行数を超えない・予約やスロットを強制解放しない・再開時に `TASK_HAS_UNRESOLVED_ATTEMPT` にならない）。(b) 入力待ちが**そのステップ単体の定型の入力待ちと確認できる**こと（`isDeferrableInputWait`。**許可リスト方式**）。次をすべて満たすときだけ保留する: 分類が `permission_or_input_required`、状態が `needs-input` / `waiting-for-input` / `awaiting-input` または `errorCode` が `needs_input` / `input_required`（単なる `waiting`・`exitCode: 2` だけでは不可。指定された状態・`errorCode` は正規化前に ASCII 英字の語と `_` `-` 空白の区切りだけでできていること。日本語・全角・改行・空文字を含む値は正規化で消えて許可リストを素通りしないよう拒否する）、メッセージが空か、正規化（小文字化・`_` `-` の空白化・空白の圧縮・末尾の句読点除去）後の**全体**が `needs input` / `input required` / `waiting for input` / `awaiting input`（`user` 入りを含む）の定型句と一致すること（文中に含まれるだけの混在メッセージは不可）、`rateLimitResetAt` が無いこと（型によらず値があれば不可。メッセージは文字列に限り、正規化で空になる記号だけの値は空とみなさない）。加えて (c) **累積 attempt 上限を超えていない**こと（`failure.budget.allowed`。超過時は保留せず `RETRY_LIMIT_EXCEEDED` で全体停止する。再開しても次の attempt を起こせないため）。これ以外（承認要求・権限拒否・品質ゲート・使用量・課金の文言、日本語や不明な自由文、表記ゆれ、意味の確認できない `errorCode`）はすべて保留せず `INPUT_REQUIRED` で全体停止する。安全側の誤判定は許容する。失敗分類（`classifyFailure`）の出力は変えず、保留の可否だけを別に判定する。
   - 全体停止（安全系の停止）の後に終わった並列の子でも、上記の前提を満たす入力待ちは保留一覧に載せる（最初の停止理由は維持し、再試行・新規起動はしない。終了順で報告が変わらない）。
   - 保留ステップが 1 つでもあれば、**`G-RESULT` も品質ゲートも評価しない**（全ステップ完了時だけ従来どおり評価する）。再開は `PAUSED → REPLAN` を経由し、完了済みステップを `completedStepIds` として渡して保留ステップだけを再実行する。**再開時は、返却値の `completedHandoffs`（完了済みステップの Handoff。既知のフィールドだけを組み立て直して伏せ字化済み。未知のフィールドは複製せず、文字列でない自由文・オブジェクトでない要素・配列でない値は `[INVALID]`、テスト結果はコマンドか列挙値が契約外なら `not-run`、報告は必須フィールドのどれかが契約外なら `failed`（再委譲の申告は `false` と明示されたときだけ `false`）、Handoff 自体がオブジェクトでなければ `failed` の報告に置き換える。伏せ字化は `redactText`（既知トークン形式は前後の文字を問わず、全形式の一致範囲を統合してから一括で伏せる。AO-026）に加え、前後に英数字・区切りが直接付いた秘密値（16 進・UUID・ホームパス・緩い形の JWT 等）を含む語を語ごと伏せる。executor の Handoff も品質ゲートへ渡す前に同じく組み立て直す）を `priorHandoffs` としてあわせて渡す**。`completedHandoffs` は保留だけでなく**再開できる停止すべて**（承認待ち・品質ゲート不合格・安全系停止・保留）で返す（再開後にもう一度止まっても Handoff が欠落しない。`stepwise` は従来の返却形式を保ち、キーを付けない）。**ステップ ID（`stepId`・`dependsOn`・`completedStepIds`）は識別子に限る**（`^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$`（MCP 入力の上限 200 文字に揃える）、区切り `. _ : -` で分けた各区画が 20 文字以内、かつ既知のトークン形式を含まない（`redactText` で変化せず、`redactText` の形式のうち前後条件（直前の文字による除外・語境界）が残るもの（16 進・UUID・ホームパス等）と、ヘッダーのデコードを見ない緩い形の JWT を、前後条件を外して語のどこにも含まず、区切り `:` `=` の直前のキー名（共通処理と同じく、間の JSON エスケープ空白は長さによらず読み飛ばす）を正規化した各接尾辞が秘密キーでなく、記号を含む語ではすべての位置から始まる接尾辞も `redactText` で変化しない（規則の列挙や窓の長さに頼らない）。全接尾辞の検査は長さの 2 乗に比例するため、返却する自由文では 128 文字を超える記号入りの語を検査せず語ごと伏せる（ステップ ID は 200 文字まで検査する）。区画の上限だけでは内部区切りを持つ形式（AIza 等）を防げないため、検出はこちらが担う。過剰な拒否（`task-implementation` が `sk-…` に見える等）は許容する））。秘密値の残留防止のため `completionPolicy` によらず適用する（`stepwise` でも同じ。日本語や空白を含む ID は従来受理されていたが拒否に変わる）。違反は秘密値の可能性があるため、値を返さず位置だけを示して `INVALID_DAG` で事前拒否する（返却値の伏せ字化は ID の衝突・照合失敗を招くため行わない）。これにより初回に完了したステップの検証結果・未解決事項が最終の品質ゲートへ引き継がれる（`completedStepIds` に無いステップの Handoff は無視する。`priorHandoffs` を省略した呼び出しは従来どおり再開分だけを渡す）。
   - 保留一覧を永続化する記録（チェックポイントの reason / summary）には、固定ラベルと件数だけを入れ、`redactText` を通す。
5. **固定の停止条件**。次の場合**だけ**、`run-to-completion` でも即座に全体を停止して報告・確認する（保留ではない）。
   - 使用量・課金が不明または不足（`NO_SAFE_SUBSCRIPTION_POOL` / `FAILOVER_UNAVAILABLE`）
   - グローバル設定の変更
   - 秘密情報への接触
   - 承認範囲外・破壊的・外部への操作（`G-OPERATE`、`excludedPaths`、`push` / `deploy`）
   - ユーザーが判断すべき仕様の決定
   - 高リスク要素の判明（Mode E への昇格）
   - attempt 上限の超過（`RETRY_LIMIT_EXCEEDED` / `MODE_TRANSITION_REJECTED`）
   - 承認ゲート（`APPROVAL_REQUIRED` / `APPROVAL_REJECTED`）
   - 実装側の安全系の停止: `DELEGATION_AUDIT_VIOLATION` / `QUALITY_GATE_FAILED` / `STEP_OUTCOME_UNKNOWN` / `AWAITING_TERMINATION` / `STEP_CANCELLED` / `FAILURE_INSPECT` / `STEP_FAILED`
6. **最後にまとめて報告**。保留項目と停止理由は途中で都度尋ねず、最後に 1 回まとめて報告する（SKILL.md §9 の `次:` 行）。

**緩めないもの**: 承認ゲート、課金（`allowPaidApi: false`・`unknown` 除外）、品質下限・独立レビュー、Mode D 抑止（§4.4）、並列・再委譲・attempt の上限は、`completionPolicy` のどちらの値でも変わらない。`stepwise` へ戻す（より厳しくする）方向は常に許可され、`completionPolicy` を書き換えても他の制約は緩まない。


**`redactText` の判定と、許容する過剰な伏せ字化（AO-026）**:

- JWT は、`{"` の base64url の接頭辞（`ey` + `I` / `J` / `K` / `L`。3 文字目は次の 1 バイトの上位 2 ビットで決まり、ASCII のキーは `eyJ`、非 ASCII 文字で始まるキーは `eyL`）で始まる区画をデコードし、ヘッダーが JSON オブジェクトの最初の文字列キー + `:` で始まるものだけを JWT とみなす。ペイロードは 3 文字（`e30` = `{}`）から受け入れる（ヘッダーを検証済みのため誤検出は増えない）。dag-runner の返却境界は、ヘッダーのデコードを見ない緩い形（`ey[IJKL]` + 区画 2 つ）で語ごと伏せる。
- **許容する過剰な伏せ字化（安全側に倒した誤検出）**: 自由文では、`token` / `bearer` / `pwd` で終わる語をキー・スキームとみなして後続の語を伏せる（取りこぼしを許容しないため）。代表例は `const maxToken = 123;` → `const maxToken = [REDACTED];` と `Use buildToken for parsing` → `Use buildToken [REDACTED] parsing`。構造化データの `isSensitiveKey` / `redactValue`（数値項目 `maxToken: 5` を伏せない）は変えない。現状は `redaction-embedded-tokens.test.ts` の「R3-8」で固定している。
- **範囲の統合と固定点（R4）**: URL 認証情報・認証スキーム・秘密キー・コマンドライン引数・ヘッダー・Cookie の値・既知のトークン・メールアドレスは、すべて同じ未置換の原文から範囲だけを集め、重なる・隣り合う範囲を統合して 1 回で置換する（`alice` + `ghp_…` + `@host` はメールアドレス全体を 1 つ。順に置換すると、トークンの置換後にメールアドレスが分断されて `alice` と `@host` が残る）。統合後の結果が、引用符が消えて直後のコロンが新たに値の一部になる形などで再適用すると変わるときは、結果が変わらなくなる固定点まで繰り返す（`redactText`。1 回分は `redactTextPass`）。エスケープの深さが違う引用付きキー（`\"key"`）は、安全側でキーとして扱う。先に置換される規則が引用符を消費して、あとの規則の範囲が延びる形（Cookie の閉じ引用符を内側の `Authorization:` の引用値が覆う等）は、範囲の最終調整（`settleRanges`）で原文の上に再現する。
- **ホームパス・メールアドレス・マーカーの扱い（R5）**: ホームパス（Windows・POSIX・WSL）も同じ未置換の原文から範囲として集めて統合する（`<HOME>`。ユーザー名にトークンが入る形は全体が `<HOME>`。順に置換すると、トークンの置換後に `<HOME>` がマーカー内の `:` で止まり、マーカーが分断される）。Windows のユーザー名は空白を含みうるため、次のドライブのパスの先頭を飲み込む形も、先読みで全開始位置を列挙して統合する。メールアドレスは `@` ごとに独立した候補として左右を検査し、重なる範囲を統合する（`@` が続く形の後続のドメインを残さない）。範囲の境界が原文にすでにある伏せ字（先に置換した PEM のマーカー・前の適用の出力）の内側に入るときは、伏せ字の全体へ広げる（`absorbExistingMarkers`）。PEM は先頭で 1 度だけ原文から置換する（R6 の項を参照。UUID・16 進は R5 の時点では別処理だったが、R6 で範囲へ移した）。固定点までの繰り返し（`redactTextWithPassLimit`。既定の上限は変更ありの 8 回）が上限に達しても収束しない入力は、未収束の結果を返さず全文を `[REDACTED]` にする。前に英数字・`_`・`-` が付く `sk-proj-` / `sk-svcacct-` / `sk-admin-` は、実在する形式の構造（本体 40 文字以上で数字と大文字を含む）を要求する（`task-proj-<日付>-integration-test.ts` を伏せない）。単独の語は従来どおり本体 20 文字以上で数字を含めば伏せる。
- **UUID・16 進値・可変長引数・長いファイル名（R6）**: UUID と 32 文字以上の 16 進値も、ホームパスと同じく未置換の原文から範囲（`uuid` / `hex`）として集めて統合する。**「UUID・16 進は値の範囲と交差しない」という R5 までの前提は誤りだった**: メールアドレスのドメイン（`@` が 2 つ続く形の 2 つ目のドメインに UUID が続く入力は、ドメインの末尾の英字までが範囲になり UUID の残りが露出していた）・JWT の署名・既知トークンの末尾は UUID・16 進値と交差でき、置換の後に別に処理すると、先に置換された範囲が値の途中で止まって残りが露出する。統合した範囲の種別は、値の規則・ホームパス・トークン・メールアドレスのいずれかと交差すればそちらを優先し、UUID・16 進値だけなら `[REDACTED:UUID]` / `[REDACTED:HEX]`。語境界は、原文の語境界（直前・直後が語の文字でない）に加えて、ほかの範囲の端（直前がほかの範囲の終端・直後が始端）も境界とみなす。順に置換する方式では、先に置換された範囲の前後（`]` / `>`）が語境界になって UUID・16 進値が伏せられていた（トークンの直後の 16 進値、UUID の直後のドライブ文字を消費するホームパス等）ため、それを 1 回の走査で再現する。前後に英数字・`_` が付くだけの UUID・16 進値（`x<UUID>`・32 文字未満・33 文字目が `g`）は、従来どおり伏せない。**未移行の規則は PEM だけ**で、移さない理由は次のとおり: PEM の本体は任意の文字（引用符・区切り）を含みうるため、範囲として集めると、本体の引用符が値の文法（引用符の対応づけ・継続行）を狂わせて、ほかの規則の範囲が本体の外へ伸びる。先頭で 1 度だけ原文から置換して本体を消し、置換後のマーカーは「原文にすでにある伏せ字」として扱う。範囲の境界がマーカーの途中に入るときはマーカー全体へ広げる（`absorbExistingMarkers`）ので、マーカーは分断されない（PEM と UUID・JWT・トークン・ホームパスの交差は差分ファジングと組み合わせのテストで固定）。ほかの規則（PEM を除く、ホームパス・メール・URL 認証情報・認証スキーム・秘密キー・コマンドライン引数・ヘッダー・Cookie・既知トークン・JWT・UUID・16 進）はすべて原文から範囲を集める。あわせて、`redact.ts` と dag-runner から、可変長引数の展開（`push(...大きな配列)`）をなくした（約 12 万個以上の JWT を含む入力で `RangeError: Maximum call stack size exceeded` になっていた）。数 MB の入力でも、例外にならず末尾まで伏せる。
- **許容する過剰な伏せ字化 2（R6-3）**: 前に英数字・`_`・`-` が付く `sk-proj-` / `sk-svcacct-` / `sk-admin-` の条件（本体 40 文字以上で数字と大文字を含む）を満たす通常のファイル名は、安全側の誤検出として伏せる。例: `task-proj-20261219-Integration-Tests-Windows-Release.ts` → `ta[REDACTED:API_KEY].ts`（本体 `20261219-Integration-Tests-Windows-Release` が 42 文字で数字と大文字を含む）。許容する範囲は「`sk-proj-` 等の直前に英数字・`_`・`-` が付き、そのあとの `-` と英数字の連続が 40 文字以上で、数字と大文字をともに含む名前」。小文字だけ・数字なし・大文字なし・40 文字未満（`task-proj-20261219-integration-test.ts` 等）は伏せない。ファイル名と実在形式（ランダムな base64url）を、構造（単語の並び・区切りの位置）で区別すると、区切りが偶然単語のように見える実在形式の `sk-proj-` を見逃す危険が出るため、区別しない。現状は `redaction-embedded-tokens.test.ts` の「R6-3」で固定している。
- **返却境界は、語の判定を原文の上で行い、範囲へ統合する（R7-1）**: dag-runner の `redactReturnedText` は、`redactText` の置換後の文字列を語ごとに検査しない。`redactText` で先に置換すると、埋め込まれたトークンがマーカーになって、交差していた UUID・16 進値・外側の `sk-` が失われ、語全体を伏せる判定が成立しない（`buildghp_…<UUID>` が `build[REDACTED:API_KEY]-3456-…` のように断片を残す）。そのため、語（空白を含まない連続。共通の規則が伏せる範囲の内側の空白は区切りとみなさずにつなぐ）のうち `hasEmbeddedSecret` が真になるものを**原文上の範囲**として集め、共通の規則の範囲と統合してから一括で置換する（`redactTextWithExtraRanges`。固定点の繰り返しと上限での全文伏せは `redactText` と同じ。各回で語を判定するため、結果に語として伏せるべき語は残らない）。種別の表示は統合した範囲に従い、語の範囲だけなら `[REDACTED]`。語を先に `[REDACTED]` に置換してから共通の規則を適用してはいけない（`token:` だけが先に伏せられて、後続の値の文法が変わる）。なお、`ghp_<16 文字以上の英数字><UUID>`（`redactText` 単体では UUID の後半が残る。#61）も、返却境界では語全体を伏せる。
- **許容する性能差（R7-2）**: 範囲を原文から集めて統合し、結果が固定点になるまで繰り返す構造のため、`redactText` は main の逐次置換より、数 MB の入力で時間が増える。R7 で、キー名の判定の使い回し（同じキーの正規化を 1 回に）、値を読まなかった走査の省略、先頭が先読み・後読みの正規表現を、一致に必ず含まれる語（`sk-`・`ghp_`・`/home/` 等）が入力にあるときだけ走らせる、16 進の連続の 1 回の走査、UUID の `-` 起点の検出、範囲の端の集合・引用符の表の遅延作成を入れ、R6 時点の約 4.3 倍から下表まで下げた（出力は変えない。R6 の版との出力の一致を 220 万件の差分ファジングで確認）。手元（Linux、中央値）の `redactText`:

  | 入力 | main | R6（`1dea02f`） | R7 | R7 / main |
  |---|---|---|---|---|
  | JWT 13 万個（4.55 MB） | 約 123 ms | 約 534 ms | 約 180〜210 ms | 約 1.4〜1.7 倍 |
  | 秘密値の混在（3.3 MB） | 約 130 ms | 約 584 ms | 約 240 ms | 約 1.9 倍 |
  | 通常の文章（4.2 MB） | 約 170 ms | 約 390 ms | 約 100〜130 ms | 約 0.6〜0.8 倍 |
  | `key: value` の密な行（3.45 MB） | 約 165 ms | 約 800 ms | 約 410 ms | 約 2.5 倍 |

  許容する範囲は、**数 MB の正常な入力で main の 2.5 倍以内、4.5 MB で 1 秒未満**（手元の実測は上のとおり。テストの上限は CI の揺れを考えて 4 秒）。残る構造上の上乗せは、固定点の確認の 2 回目の走査（JWT・混在の入力で全体の約 3 割〜4 割）。出力が変わりうる場合に限って省く判定は、置換が作る新しい文脈（引用符・マーカーとキーの隣接）を安く判定できる根拠がなく、取りこぼしを許容しない方針に反するため入れていない。内訳（`redactText` の 1 回あたり。JWT 4.55 MB。ms）: 範囲の収集 約 160（キーと値 47〜68、トークン 61、16 進・UUID 21、ヘッダー・スキーム・Cookie 18、引用符の事実 12）、整列と統合 6、マーカーの吸収 12、置換 3〜5。1 回目の走査 約 120〜140、固定点の確認（2 回目）約 65。64 KiB の敵対的入力の上限（1000 ms）は変えていない。 例外（R8-1。#62 で扱う）: 秘密キーの代入が密に並ぶ入力（全行に `token=<値>` がある 4.5 MB の入力など）は、main の約 3.4 倍（約 530 ms）になる。この種の入力では伏せる処理そのものが仕事の大半を占めるため、絶対時間の条件（4.5 MB で 1 秒未満）だけを満たせばよいとする。返却境界で、互いに異なる語が大量に並ぶ入力の処理時間（main にもある問題）も #62 で扱う。
- **値の文法（AO-027、Issue #61）**: 秘密キー・認証スキーム・コマンドライン引数の「値」がどこで終わるかを、次の 1 つの文法で決める。PR #60（AO-026）までは、値の読み方が規則ごとに違った（キーは引用符で止まる・コマンドライン引数だけがシェルの語として読む・スキームは 3 文字以上の未引用の語）ため、同じ入力でも規則によって残る部分が違った。以下は、すべての規則が同じ読み方をする（範囲を未置換の原文から集めて統合し、固定点まで繰り返す構造は R4 のまま）。**原則は「曖昧なときは、値が長くなる側へ倒す」（取りこぼしを許容しない）**。伏せる範囲は増える方向にしか変わらない。

  | 要素 | 扱い | 理由 | 許容する過剰な伏せ字化 |
  |---|---|---|---|
  | 引用（`"…"` / `'…'`） | 値の先頭が引用符のとき、同じ種類の閉じ引用符までを 1 つの引用区画とする。内側の `\` は次の 1 文字をエスケープする（個数の偶奇で数える。`\\"` は閉じ引用符）。閉じる引用符がない引用符は引用区画にせず、規則ごとの扱い（下の「連結」）に従う | シェル・JSON の引用の規則に合わせる | なし |
  | エスケープした引用（`\"…\"`、`\\\"…\\\"`） | 開きのバックスラッシュが r 個（r ≥ 1）なら、**同じ種類の引用符で、直前のバックスラッシュが `r + k × (2r + 2)` 個（k ≥ 0）**の最初のものを閉じとする。k は閉じの直前にある内容のバックスラッシュの個数: 内容のバックスラッシュは `2r + 2` 個で書かれ、内容の引用符は `2r + 1 + k × (2r + 2)` 個で書かれるので、両者は重ならない（開きが `\"` なら閉じは 1・5・9 個、内容の引用符は 3・7 個。値がバックスラッシュで終わる多重 JSON 文字列の閉じを、内容の引用符と区別する）。それ以外の連なりの引用符は内容として読む。この形の閉じが見つからないときだけ、「バックスラッシュが r 個以上付く最初の同じ引用符」→「バックスラッシュが直前に付く最初の引用符」の順に探す | 多重 JSON 文字列化では、内側の引用符のエスケープが段ごとに倍になる（`"` → `\"` → `\\\"`）。開始の区切りの深さを閉じと対応させないと、内容の引用符（`\\\"`）の末尾の `\"` で値が途中で閉じ、後ろが残る（`JSON.stringify(JSON.stringify({ password: 'one" two CANARY' }))`） | 深さの違う引用符を含む内容では、従来より値が長く読まれる |
  | 連結 | 値は区画の連続で、区画の間に値の終端（下記）がなければ 1 つの値とする: `abc"def"`、`"one"CANARY`、`abc"one CANARY"`、`'a'"b"c`、`\"a b\"c`。引用符が開いても閉じなければ、コマンドライン引数ではただの文字として続け、キー・スキームの値では、そこで値を終える（JSON の文字列の閉じ引用符を飲み込まないため）。キー・スキームの値で、引用符の直前に未引用の文字があり、同じ行にすでに同じ引用符の開きが奇数個あって、直後が行末または ASCII の英数字・`_` 以外の文字（区切り・空白・記号・全角の句読点・日本語）のとき（行の中の文字列を閉じる引用符とみなす）は、連結せずに値を終える。閉じない引用符も、直後が英数字・`_` 以外ならそこで値を終える（`'init.apiKeySource=none'）。` の `'` 以降の説明文を値にしない）。伏せるときの引用符の保持は従来どおり（値全体が同じ引用符で始まり終わるときだけ保つ）。**引用区画を読む費用に上限（入力長の 8 倍 + 4096）を置く。同じ語の中の読みは、引用区画の外から始まるものに限り使い回し（終端が同じ）、エスケープ引用を含む語でも同じ。上限を超えたら、値を短く切らず、値の途中の引用符から入力の終わりまでを値とする（安全側。引用符は行をまたいで対になるので、行末では切らない）** | 未引用部分と引用部分が空白なしで続けば、シェルは 1 つの語として読む | 連結した後ろの語が値に含まれる。JSON の文字列の中で閉じ引用符の直後に英数字が続く形（`"abc"def`）では、続く文字を値として伏せる。コード中の `x = foo('a')` のように、引用付きの文字列を含む式の全体（`foo('a')`）が値になる（旧実装は引用符で止まって `foo(` を伏せ、`'a')` を残していた） |
  | 値の終端 | 未引用の区画は、**ASCII の空白（空白・タブ・CR・LF）**で終わる。キー・スキームの値は、さらに構造の記号（キー: `,` `;` `&` `}` と引用符・バッククォート。スキーム: `,` `;` `(` `)` `<` `>` と引用符・バッククォート）で終わる。コマンドライン引数の値は、空白だけで終わる（シェルの語）。Unicode 空白（U+00A0・U+1680・U+2000〜U+200A・U+2028・U+2029・U+202F・U+205F・U+3000・U+FEFF）・垂直タブ・フォームフィードは**終端にしない**（値の中の文字として読む） | シェルの語の区切りは IFS（空白・タブ・改行）で、Unicode 空白で語は切れない（`--password abc　CANARY` は 1 つの語）。終端を広く取ると、空白の後ろの値が残る | 値の直後に全角空白で続く文章（`password=abc　を設定`）も値に含まれて伏せられる |
  | 空白の読み飛ばし（キー・スキーム・コマンドライン引数と値の間） | 空白・タブ・垂直タブ・フォームフィード・U+0085・Unicode 空白（上の一覧に U+180E・U+200B〜U+200D・U+2060 を加える）を何個でも読み飛ばして、値を探す。キーは従来どおり、さらに JSON エスケープ空白（`\n` `\t` `\u0020` 等）と改行も読み飛ばす | 区切りの種類で値の検出を外さない | ゼロ幅文字だけで隔てられた語も値とみなす |
  | シェルのエスケープ | 未引用の区画で、バックスラッシュの連なりに続く文字が空白・タブ・CR・LF・Unicode 空白・垂直タブ・フォームフィードなら、その空白は**エスケープされた空白として値に含める**（`abc\ CANARY`、`abc\<LF>twoCANARY`）。連なりの長さの偶奇は区別しない。連なりに続く文字が `n` `r` `t`・`u0020`・`u0009` 等の JSON エスケープ空白のときは、従来どおり値の終端とする | 多重 JSON 文字列化では、`\ ` は 1 段で `\\ `、2 段で `\\\\ ` になり、偶数個でも空白をエスケープしている。偶奇で分けると、JSON に包まれたシェルのエスケープ空白で値が残る | 偶数個のバックスラッシュ + 空白（`abc\\ next`）の `next` も値に含まれて伏せられる |
  | 改行による継続 | 未引用の区画の直後（空白なし）にバックスラッシュ + 改行（LF・CRLF）が続くときは、行をまたいで 1 つの値とし、継続した行の先頭の空白・タブは読み飛ばして続きを読む（`--password one\<LF>twoCANARY`）。空白のあとに置いたバックスラッシュ + 改行は、値の終端であり、値には含めない。**折り返された継続行**（行頭が空白で、4 文字以上の語だけの行）は、値の範囲ごとの終端ではなく、**統合した値の範囲が行末で終わるとき**に判定する（キーの値・スキームの値・隣り合う別の規則の範囲が 1 つに統合されたあとの終端で判定するので、`secret":bearer token:""` + 継続行も 1 回目から伏せる）。空でない引用値で終わる範囲（`password="abc"`）は継続行を伴わない | シェルの行継続は語の途中でも効く。継続行の先頭の空白をシェルは語の区切りとするが、取りこぼしを避けて値に含める | 継続した行のインデントの後ろの語（別の引数）も値として伏せる |
  | コマンドライン引数 | 名前は `-` / `--` に続く英字で始まる英数字・`_`・`.`・`-`（`--api_key`）。直前は、行頭・空白・引用符・括弧・区切り記号など、英数字・`_`・`-` 以外とする（`"--password CANARY` を拾う）。名前と値の間の空白は上の読み飛ばし。**値が `-` で始まるものも値として伏せる**（`--password -CANARY`）。ほかの規則が集める範囲との統合は従来どおり。**`--key=value` 形式（名前の直前が `-` / `--` で、その前が語の文字でない。JSON エスケープ空白 `\n` `\r` `\t` の直後も含む）の値も、`--key value` と同じシェルの語として読む**: 空白だけで終わり、`,` `;` `&` `}` では終わらない。引用の連結・エスケープ空白・行継続も同じ。閉じない先頭の引用符だけは、`--key=value` では入力の終わりまで（キーの値と同じ。`--key value` ではただの文字） | `-` で始まるパスワードはありうる。getopt の必須引数は、次の語が `-` で始まっていても値として取る | `--password --verbose` の `--verbose`（値を取らない秘密の名前のフラグ `--no-password` の次の語）も伏せる |
  | 多重 JSON（キー） | キーの引用符は、閉じ側のバックスラッシュの個数が開きと違っても、安全側でキーの閉じとみなす（AO-026 R4 のまま）。値は上のエスケープした引用の規則で読む | R4 のまま | なし |
  | JWT ヘッダーの JSON 空白 | JWT のヘッダーは、`{` のあと、JSON の空白（空白・タブ・LF・CR）を挟んで `"` で始まるものも JWT とする（`{ "alg":"HS256"}` → `eyA…`）。先頭 3 文字は、`{` `"` の組が `eyI` `eyJ` `eyK` `eyL`、`{` + 空白（0x20・0x09・0x0A・0x0D）+ `"` の組が `eyA`（空白）・`ewk`（タブ）・`ewo`（LF）・`ew0`（CR）。候補は先頭 3 文字でこの 8 通りに絞り、デコードして判定する（誤検出を増やさない。`keyJsonParser.test.ts` は伏せない）。dag-runner の返却境界の緩い検査も同じ 8 通りに揃える | R3-1 と同じ。接頭辞は文字列ではなくビット列から導く | なし（デコードで JSON の最初のキーを確かめるため） |
  | 短い未引用の Bearer 値 | `Bearer` / `Basic` / `Token` のスキーム（従来の大文字小文字の条件のまま）の直後の未引用の値は、**1 文字から**伏せる（`buildBearer ab`、`Bearer x`）。以前の最低 3 文字の条件は、1〜2 文字の値に英数字または ASCII 以外の文字が含まれることへ置き換える（`const maxToken = 123;` の `=` のような、記号だけの短い値は伏せない。3 文字以上は従来どおり記号だけでも伏せる） | 短い認証値（テスト用の `pw` 等）も秘密値。値の長さで秘密かどうかは決められない | `Basic 2 tests` の `2`、`Token A` の `A`、`Basic is easy to learn.` の `is`、`Token is required.` の `is` のような、英文の短い語も伏せる（回帰テストで現状を固定）（`Basic` / `Token` は従来も英文の 3 文字以上の語を伏せていた） |
  | 引用値の内側にあるヘッダー名・スキームの語 | 引用値・ヘッダー値・Cookie の値の内側から別の範囲（`Authorization:` / `Cookie:` のヘッダー、`Bearer` 等のスキーム、秘密キー）が始まり、その範囲が外側の**閉じ引用符のどの部分にでも重なる**（閉じ引用符を含んで伸びる・同じ閉じ引用符で終わる・閉じ引用符の直前のバックスラッシュだけを覆う）とき、外側の引用は閉じていないものとして扱い、**同じ形の閉じ引用符（`\"` 等、バックスラッシュ付き）が次に現れる位置まで。なければ同じ種類の引用符（バックスラッシュの個数を問わない）が次に現れる位置まで**値を伸ばす（ヘッダー値はさらにその行末と、続く折り返し継続行まで）。探索は、内側の範囲のうち連結する前の終端（先頭の引用区画の終端）と外側の閉じ引用符の終端の、後ろのほうから始める。ヘッダー値の内側に別のヘッダー名がある形は、外側の値を読み飛ばすため別の範囲として集まらないので、内側のヘッダーの値の範囲（語の後ろから外側の終端まで）を 1 つ足す。次の引用符がなければ、引用符の値は入力の終わり・ヘッダー値は行末まで。伸ばした範囲の閉じ引用符が、さらに別の範囲に重なるときは、同じ規則を最大 8 回まで繰り返す。伸ばしたあとに、`"` / `'` のどちらかが（バックスラッシュの個数を問わず）奇数個残るときは、対のない引用符が閉じるはずだった引用符とみなして、その種類の最後の引用符まで（ヘッダー値はその行末まで）を値に含める。PR #60 の R4 / R5 で「#61 で扱う」とした 9 件（`Cookie:"Proxy-Authorization:\""` + 改行 + `fZQ"` 等）は、この扱いで残さない。内側の範囲が、同じ閉じ引用符を共有する**対になった範囲**（開きと閉じが同じ形の引用。`Authorization: token="abc"` の `"abc"`）なら、同じ引用の組として覆わない（R4 のまま）。開きと閉じの形が違う範囲（`\"…"`）は、同じ閉じ引用符で終わっても覆うものとして扱う（R4 の例外を、この種類についてはなくす）。コマンドライン引数の引用値は、閉じ引用符を共有しても対になった範囲とみなさない | 内側の語の範囲が閉じ引用符を覆うと、閉じの位置が決まらない。決まらないときは長い側へ倒す。旧 main（順に置換）は、先に置換される規則が引用符を消費した結果として値を次の行まで伸ばしていたが、それは偶然であり、意図した検出ではなかった。引用符の対応づけを規則として決める | ヘッダー・スキームの語を含む引用値の後ろの、次の引用符までの文章（最大で次の行の引用符の位置まで。ヘッダー値はその行の末尾）も伏せる |
  | Windows の空白入りユーザー名 | ドライブ文字 + `Users` ディレクトリ直下の名前（Windows のホーム）は空白を含みうる。名前の区切り文字（`\` `/` `:` 引用符・`< > | ? *`・改行）までを「並び」とし、並びの直後がパス区切り（`\` / `/`）ならその並びの全体を名前とする（`Jane Doe` のあとに `\Documents` が続く形）。そうでなければ（`Jane Doe completed tests` のように文章が続く形）、**最初の 2 語まで**を名前とする（名・姓）。語は空白・タブで区切る | 区切りのない並びのどこまでが名前かは決められない。普通の文章まで行末まで伏せるより、名・姓の 2 語に絞る | 1 語のユーザー名の直後の語（`jane is here` の `is`）も伏せる。区切りがなく 3 語以上ある名前の 3 語目以降は残る |
  | 不完全な WSL の UNC | `\\wsl$\<ディストリ>\home\<名前>` の名前が空、または `/` `\` だけのとき（POSIX のホームと WSL の UNC が連結した `…\home\/\<語>`）は、名前を欠いた不完全なパスとして、続く空白・引用符までの語を伏せる | 名前を含むはずの続きが残る | 名前を欠く UNC の後ろの語も伏せる |

  固定点・統合・性能の方針（R4〜R7）は変えない。入力長に対して線形時間で読む（引用符の閉じを探す走査は、引用符の種類・バックスラッシュの個数ごとの最後の位置の表で、閉じがないときに 1 回も走査せず失敗させる）。
---

## 5. モード遷移（途中変更）

遷移は常に**チェックポイント**（変更中の作業の保存・理由の記録）を伴い、作業を破棄しない（AO-001 MUST-3）。`completionPolicy: run-to-completion`（§4.7）では、チェックポイントは**保存と理由の記録のみ**で、ユーザー確認のための停止を伴わない（停止するのは下表で承認が「必須」の遷移と §4.7 の固定停止条件だけ。Mode E のフェーズ分割は従来どおり承認付き）。親の実行中ターンのモデル変更は前提にせず、遷移は「次の作業単位の開始」または「アイドル化後の再開」で行う（[entrypoint.md](../research/entrypoint.md)）。遷移も 1 回の再計画（attempt）として数え、初期上限（総 attempt 4、モデル変更 2、同一失敗の再試行 1）に服する（`REQUIREMENTS.md` §8）。

| 種別 | トリガー | 遷移 | 承認 |
|---|---|---|---|
| **昇格（リスク）** | 作業中に `high`/`critical` 要素（認証・秘密・スキーマ・本番・不可逆操作）が判明 | 任意 → **E**。直ちに停止し、再分析と承認ゲートへ | 必須 |
| **昇格（難易度）** | 設計/品質上の失敗、`complexity` の上方修正 | A → B、C → B、必要なら B → E（リスク次第） | 不要（リスクが上がらない限り） |
| **範囲拡大** | `allowedPaths` 外の編集が必要、`excludedPaths` に触れる | 停止 → 再計画。`excludedPaths` は承認必須 | `excludedPaths` は必須 |
| **D → C/B/A（降格）** | Mode D 中に抑止条件が新たに成立（衝突、余力喪失、統合リスク上昇、worktree 失敗） | 新規の子の起動を止め、完了済み・実行中の単位は保全。残りを順次（C）へ。未コミット変更の検出時は子の起動もしない | 不要（通知する） |
| **C → B** | 同一パケットで 2 回失敗、設計見直しが必要 | 子の成果を保全し、高性能モデル 1 体が継続 | 不要 |
| **降格（新作業単位）** | 難所を解決した後の**新しい作業単位**が低 complexity/低 risk | B/E → A/C へ（新単位のみ） | 不要。ただし**リスクは下げない**（下げるのは新たな分析結果がリスク下限を下回るときのみで、既に変更済みの単位には元のレビュー要件が残る） |
| **スコープ縮小** | ユーザーによる要件削減 | 再分析 | 不要 |

- 実行中の単位を途中で別モードへ書き換えない。必ず保存してから次単位で適用する。
- 不明な状態（応答喪失、重複起動の疑い）では二重起動せず停止し、既存スレッドを照合する（`REQUIREMENTS.md` §8）。

---

## 6. Skill 運用修飾子

Skill は `$mochiya`（またはプロバイダー固有の同等の明示起動）で呼ばれたときのみ動作する。修飾子は**任意**で、単一指定とする（複数指定は曖昧なためユーザーへ選択を求め、非対話環境では `plan` に倒す）。

### 6.1 共通不変条件（全修飾子）

修飾子は**モード選択の制約を変えるだけ**で、次を緩めない。

1. 安全制約・権限（`push` / `deploy` / 破壊的操作 / 秘密情報）と承認ゲート
2. 課金: 追加課金経路（`paid-api`）は `allowPaidApi: true` まで無効。課金区分が不明な経路も同様
3. 品質下限（リスクに応じた必須検証、最低 Tier・能力）
4. 並列・再委譲・再試行の上限、Mode D の抑止条件、Mode E の優先
5. 使用量不明時の保守的扱い（残量 100% と見なさない）

### 6.2 修飾子別の規定

| 修飾子 | 目的 | モード選択への影響 | 禁止事項 |
|---|---|---|---|
| `default` | **明示 `$mochiya` 起動のみ**で適用される標準動作。バランスの取れた分析と実行 | §4.2 の手順をそのまま適用。§3.4 の段階的分析を実施 | 通常チャットへの自動適用は行わない（§8） |
| `plan` | 分析と計画のみ | 手順は実施するが**実行しない**。`TaskAnalysis`・`ExecutionModeDecision`・`TaskPacket` 草案と未解決質問を出力。読み取り専用調査のみ可 | ファイル編集、実装用の子の起動、検証の改変、課金を伴う起動。Dry run に相当（AI 分析の有無を表示） |
| `review` | 読み取り専用の独立レビュー（§6.3） | 実行モードは「単一レビュア」（Mode A/E のレビュー部分）。編集は行わない | ファイル編集、レビュー対象の修正、実装者の結論のみを根拠にすること |
| `economy` | 品質下限内での消費最小化 | 直接実行（A/B）を優先。C/D の純利益の最小改善幅を**引き上げる**。任意レビュー・過剰な分割を省く。分析子を起動しない | 品質下限の引下げ、必須レビュー（`high`/`critical`）の省略、検証の省略、より低い Tier への降格（下限未満） |
| `quality` | 能力・検証を厚くする | 同一 complexity でもより高い Tier/推論強度を優先（最低 Tier +1、最低推論強度は 1 段階引上げ・表の最大値まで）。`complexity = 3` かつ密結合なら B を選び得る。独立レビューを早い段階（計画後・実装後）へ前倒し | 不要な分割、並列上限の超過、課金経路の開放、枠不足時の強行（候補なしは PAUSED） |

### 6.3 `review` 修飾子と独立性の確認

「独立レビュー」とは、**実装・設計に関与していない（uninvolved）モデル**が、実装者の結論ではなく**要件・差分・テスト証拠**を受け取って行うレビューである（`REQUIREMENTS.md` §10）。

- **関与者**: 変更を書いたスレッド/モデル、およびその変更が従う設計・パケットを作成したスレッド/モデル（通常は親）。
- **確認手順**: レビュアーのスレッド ID・モデル識別（`providerInstanceId + modelId`）が関与者の集合に含まれないことを確認する。確認に使う情報（実装スレッド、使用モデル）は決定ログ/実行記録から取得する。
- **独立性の判定（`reviewIndependence`）**:

| 値 | 条件 | ゲート扱い |
|---|---|---|
| `independent` | 別スレッド、かつ関与者と異なる `modelId`（または別プロバイダー） | `high`/`critical` の独立レビュー要件を満たす |
| `non-independent` | 同一モデルの新規スレッド、または関与したモデル自身（自己レビュー） | **要件を満たさない**。理由と共に「非独立レビュー」と表示 |
| `unreviewed` | 適格なレビュア不在（枠・権限・課金・並列上限） | **未レビュー**と明示。完了扱いにしない |

- 独立レビュアーを用意できない場合は `PASS` とせず、`reviewStatus: unreviewed`（または `non-independent`）を理由付きで報告し、`high`/`critical` では結果採用（承認ゲート G-RESULT）へ進めない。ユーザーが人手で判断する場合も、Mochiya の記録上は「独立レビュー済み」にならない。
- レビュー結果は重大度順の指摘（根拠となる差分・テスト証拠付き）と `reviewIndependence` を含める。レビュアーはファイルを編集しない（権限と指示で制限。強制範囲は §8）。

---

## 7. Task Analysis・実行モード決定・Task Packet スキーマ

`REQUIREMENTS.md` §9 の YAML と整合させる。Phase 2 の Zod 契約はここから導出する。バージョンは `schemaVersion` で管理する。モデル名・契約名・実機パス・個人情報は含めない。

### 7.1 TypeScript 定義

```ts
type TaskKind =
  | 'research' | 'documentation' | 'ui' | 'feature' | 'bugfix'
  | 'refactor' | 'migration' | 'review' | 'ops';
type Level5 = 1 | 2 | 3 | 4 | 5;
type RiskLevel = 'low' | 'normal' | 'high' | 'critical';
type Separability = 'none' | 'partial' | 'independent';
type Ambiguity = 'low' | 'medium' | 'high';
type ExecutionMode = 'A' | 'B' | 'C' | 'D' | 'E';
type SkillModifier = 'default' | 'plan' | 'review' | 'economy' | 'quality';

interface ScoredAxis {
  score: Level5;
  /** 判定根拠（1 行） */
  rationale: string;
  confidence: 'low' | 'medium' | 'high';
  /** 不確実な場合の区間。判定には high 側を使う */
  range?: { low: Level5; high: Level5 };
}

interface TaskScope {
  /** 論理名または識別子。実機の絶対パスは記録しない */
  repo: string;
  allowedPaths: string[];
  readOnlyPaths: string[];
  excludedPaths: string[];
  dependencies: string[];
  outOfScope: string[];
}

type DemandRole =
  | 'parent-analysis' | 'parent-packet' | 'child-execution'
  | 'review' | 'integration' | 'retry-margin';

interface DemandEntry {
  /** 契約共有枠（accountPoolId）またはモデル固有枠の識別子（AO-005） */
  poolId: string;
  windowId?: string;
  /** AO-005 の RouteKey / routeId (`providerInstanceId::modelId::reasoningEffort`) に対応する参照キー。ルーティング前は省略 */
  modelKey?: string;
  role: DemandRole;
  unit: 'window-percent' | 'unknown';
  /** 区間（上側見積りを予約に使う）。unit が unknown のとき省略 */
  low?: number;
  high?: number;
  uncertainty: 'low' | 'medium' | 'high';
  basis: 'measured' | 'heuristic' | 'unknown';
}

interface EstimatedDemand {
  entries: DemandEntry[];
  /** 親の分析・レビュー・統合を含めた合計の上側見積り（プール別、不明は null） */
  totalUpperByPool: Record<string, number | null>;
  estimatedWallClockMinutes?: { low: number; high: number };
}

interface TaskAnalysis {
  schemaVersion: 1;
  taskId: string;
  objective: string;
  specRef?: string;          // 例: owner/repo#123
  specRevision?: string;     // 取得時刻またはハッシュ
  kind: TaskKind;
  complexity: ScoredAxis;           // 推論・設計の深さ
  implementationLoad: ScoredAxis;   // 変更量・時間・テスト負荷
  risk: { level: RiskLevel; floorReasons: string[] };
  scope: TaskScope;
  separability: { level: Separability; units?: string[]; sharedParts?: string[] };
  ambiguity: { level: Ambiguity; openQuestions: string[] };
  requiredCapabilities: string[];
  acceptanceCriteria: string[];
  estimatedDemand: EstimatedDemand;
  assumptions: string[];
  analysis: {
    method: 'deterministic' | 'parent-ai' | 'analysis-subagent';
    stage: 'S0' | 'S1' | 'S2' | 'S2prime';
    analyzedAt: string; // UTC ISO 8601
  };
}

interface ExecutionEnvironment {
  isGitRepo: boolean;
  hasInitialCommit: boolean;
  baseCommit: string | null;
  dirty: boolean;
  dirtyPaths: string[];
  inProgressOperation: 'merge' | 'rebase' | 'cherry-pick' | null;
  worktreeAvailable: boolean;
  freeChildSlots: number;
  maxChildConcurrency: 2 | 3;
  observedAt: string;
}

type SuppressionCode =
  | 'GIT_NOT_INITIALIZED' | 'DIRTY_BASE_REPO' | 'SHARED_LOCKFILE_EDIT'
  | 'SHARED_CONTRACT_EDIT' | 'OVERLAPPING_OWNERSHIP' | 'INSUFFICIENT_HEADROOM'
  | 'INTEGRATION_RISK_HIGH' | 'WORKTREE_UNAVAILABLE';

type ApprovalGateId = 'G-PLAN' | 'G-OPERATE' | 'G-RESULT';

interface ExecutionUnit {
  unitId: string;
  role: 'analyze' | 'design' | 'implement' | 'review' | 'integrate';
  dependsOn: string[];
  ownedPaths: string[];
  readOnlyPaths: string[];
  isolation: 'worktree' | 'none';
  /** モデルは AO-005 が決める。ここでは下限と能力のみ指定する */
  executor: { minTier: 0 | 1 | 2 | 3 | 4; capabilities: string[]; modelKey: string | null };
  packetRef: string | null;   // 直接実行（Mode A）では null 可
}

interface ModeCandidate {
  mode: ExecutionMode;
  eligible: boolean;
  rejectedBy: string[];       // 理由コード（例: RISK_GATE, NO_NET_BENEFIT, 抑止コード）
  planDemandUpper?: Record<string, number | null>;
  wallClockMinutes?: number;
}

interface ExecutionModeDecision {
  schemaVersion: 1;
  decisionId: string;
  taskId: string;
  mode: ExecutionMode;
  modifier: SkillModifier;
  candidates: ModeCandidate[];
  suppressions: { code: SuppressionCode; detail: string }[];
  units: ExecutionUnit[];                 // Mode A/B/E は 1 実装単位、C/D は複数可
  integration?: { owner: 'parent'; order: string[] };
  concurrency: { maxChildren: 2 | 3; plannedPeak: number; reviewerCounted: true };
  requiredReview: 'none' | 'self' | 'independent';
  approvalGates: ApprovalGateId[];
  completionPolicy: 'run-to-completion' | 'stepwise';   // §4.7。approvalGates を増減しない
  environment: ExecutionEnvironment;
  enforcement: { level: 'advisory' | 'enforced'; unenforced: string[] };
  transitions: { from: ExecutionMode; to: ExecutionMode; reason: string; at: string }[];
  reasons: string[];
  policyVersion: number;
  decidedAt: string;
}

interface TaskPacket {
  schemaVersion: 1;
  taskId: string;
  objective: string;
  specRef?: string;
  specRevision?: string;
  baseCommit: string | null;   // Git 未初期化など取得不能なら null（Mode D では不可）
  allowedPaths: string[];
  readOnlyPaths: string[];
  excludedPaths: string[];
  constraints: string[];
  assumptions?: string[];
  acceptanceCriteria: string[];
  requiredChecks: string[];
  dependencies: string[];
  permissions: {
    delegate: false;  // 常に false（再委譲禁止）
    deploy: false;
    push: false;
  };
  handoff: Handoff;
  meta?: {
    mode: ExecutionMode;
    unitId: string;
    role: ExecutionUnit['role'];
    modifier: SkillModifier;
    references?: string[];            // 元資料へのパス・Issue 参照（全文を貼らない）
    maxRunMinutes?: number;
  };
}

interface Handoff {
  decisions: string[];
  changedFiles: string[];
  testResults: { command: string; result: 'pass' | 'fail' | 'not-run'; evidence?: string }[];
  unresolved: string[];
  /** 子の自己申告（事後監査と照合する） */
  report?: {
    status: 'succeeded' | 'failed' | 'blocked' | 'needs-input';
    scopeDeviation: string[];
    delegationAttempted: boolean;
  };
}
```

### 7.2 検証規則（スキーマ不変条件）

| # | 規則 |
|---|---|
| I1 | `risk.level ∈ {high, critical}` ならば `mode === 'E'` |
| I2 | `mode ∈ {A, B, E}` ならば実装単位は 1。`mode === 'D'` ならば実装単位は 2 以上で、各単位の `ownedPaths` が互いに素 |
| I3 | `mode === 'D'` ならば `suppressions` が空、`environment.isGitRepo && hasInitialCommit && !dirty && inProgressOperation === null && worktreeAvailable`、各単位の `isolation === 'worktree'`、`baseCommit` が共通 |
| I4 | `TaskPacket.permissions.delegate === false`（型でリテラル固定）。`deploy` / `push` も本版では常に `false` |
| I5 | `concurrency.plannedPeak ≤ maxChildren`（独立レビュアー・分析子を算入）。`maxChildren ≤ 3` |
| I6 | `estimatedDemand` は親の消費（`parent-analysis` 等）を含む。子の消費のみの見積りは無効 |
| I7 | `acceptanceCriteria` は 1 件以上。書込タスクの `allowedPaths` は空でない |
| I8 | `modifier === 'plan'` または `'review'` ならば編集を伴う単位を含まない |
| I9 | `risk.level ∈ {high, critical}` ならば `requiredReview === 'independent'` かつ `approvalGates` に `G-RESULT` を含む。`critical` は加えて `G-PLAN` を含む |
| I10 | 秘密情報・環境変数の値・認証情報を、いずれのフィールドにも含めない（AO-001 MUST-5） |
| I11 | `completionPolicy` は `run-to-completion` / `stepwise` のみ。値によって `approvalGates`・`requiredReview` を変えない（I9 を緩めない。Mode A は承認なし・Mode E は従来ゲートを維持する。値の検証はスキーマ、ゲート不変は Mode Planner の回帰テストで担保） |

### 7.3 ハンドオフ契約

**親 → 子（派遣時）**: 次のみを含める。大きな資料は全文を貼らず、パス・Issue 参照（`meta.references`）で渡す。

| 含める | 含めない |
|---|---|
| 目的、`specRef` / `specRevision`、`baseCommit` | 親スレッドの全履歴 |
| `allowedPaths` / `readOnlyPaths` / `excludedPaths`、制約 | 無関係なファイル内容、他単位の作業詳細 |
| 親が下した決定事項（`handoff.decisions`）、確定済みの前提 | 秘密・環境変数の値・認証情報 |
| 完了条件、必須チェック、禁止事項（`delegate: false`、push/deploy 禁止） | モデル選定の内部判断、予算・使用枠の詳細 |
| 先行単位の結果（依存する場合のみ。`handoff` に要約） | 実装者の結論を根拠として強調する文言（レビュー時） |

**子 → 親（完了時）**: `handoff` を更新して返す。

- `changedFiles`: 実際の変更ファイル。親は `allowedPaths` と**差分で照合**する（強制範囲は §8）。
- `testResults`: 実行コマンドと結果。**未実行・環境不備は `not-run` とし、PASS にしない**（`REQUIREMENTS.md` §10）。基準コミットでの既存失敗と新規失敗は可能な範囲で区別する。
- `decisions` / `unresolved`: 下流単位と親の再計画に使う。
- `report.delegationAttempted`: 再委譲を試みたか（自己申告）。親は子スレッドの活動も事後確認する（[delegation.md](../research/delegation.md)）。
- 親は成果を受領しても、自己判断で子の結論を採用せず、差分とテスト証拠で検証する。

### 7.4 YAML 例（TaskPacket）

```yaml
schemaVersion: 1
taskId: issue-123-admin-user-list
objective: 管理画面にユーザー一覧を追加する
specRef: owner/repo#123
specRevision: 2026-12-18T00:00:00Z
baseCommit: <sha>
allowedPaths: [apps/admin, packages/ui]
readOnlyPaths: [packages/api-contracts]
excludedPaths: [apps/hp, apps/brainer]
constraints:
  - 既存 API 契約を維持する
  - 依存パッケージを追加しない
acceptanceCriteria:
  - 関連テストが成功する
  - Issue の要件を満たす
requiredChecks: [typecheck, targeted-tests]
dependencies: []
permissions:
  delegate: false
  deploy: false
  push: false
handoff:
  decisions: []
  changedFiles: []
  testResults: []
  unresolved: []
meta:
  mode: C
  unitId: u1
  role: implement
  modifier: default
  references: [docs/design/admin-user-list.md]
  maxRunMinutes: 60
```

### 7.5 モードポリシー設定（初期仮説）

数値は初期仮説で、実績により調整する。**安全に関わる値（抑止条件・並列上限の最大 3・`delegate: false`・Mode E の優先）は設定で緩和できない**。プロジェクト設定・実行時上書きは上位制約を緩和できない（`REQUIREMENTS.md` §12）。

```yaml
modePolicy:
  version: 1
  specialistMinComplexity: 4          # Mode B の下限
  delegationMinLoad: 3                # Mode C の実装負荷下限
  delegationMinGap: 2                 # |complexity − implementationLoad|
  maxChildConcurrency: 2              # 既定 2、最大 3（超過は無効）
  maxAnalysisSubagents: 1
  maxDelegationDepth: 1
  minConsumptionSaving: 0.15          # 拘束プールの上側消費の削減率（C/D 採用の最小改善幅）
  minWallClockSavingForParallel: 0.30 # Mode D 採用の最小時間短縮率
  modeSwitchCooldownTurns: 1
  maxRunMinutes: 60
  economy:
    minConsumptionSaving: 0.25        # 委譲・並列採用の閾値を引き上げる
  quality:
    specialistMinComplexity: 3        # 密結合なら complexity 3 から B
  # complexity → 最低抽象推論強度（§3.2。HF-5 で強制）。初期仮説。単調非減少。省略時は下限なし。
  # 下位層の上書きは引き上げる方向のみ（引下げは緩和として拒否）。
  minEffortByComplexity: { 1: low, 2: low, 3: medium, 4: high, 5: high }
```

完遂ポリシーは `modePolicy` ではなく `policies.yaml` の最上位に置く: `completionPolicy: run-to-completion  # run-to-completion | stepwise（既定 run-to-completion。§4.7）`。不正値は設定検証で拒否する。`stepwise` は従来の挙動に戻す（より厳しい）方向なので、上書きは常に許可する。

---

## 8. 非目標と強制境界（Phase 1 と Phase 2）

### 8.1 非目標

- **通常チャット送信前の透過的自動ルーティング（モデル自動切替・Skill 自動適用）は `unsupported`**。T3 Code `v0.1.16` に送信前フックの公開 API がない（[entrypoint.md](../research/entrypoint.md)、AO-001 §3.3）。標準入口は**明示起動**（Skill: `$mochiya` 等、Phase 2〜は `mochiya` CLI または明示 Workflow）に限る。通常チャットで修飾子なしの依頼が来ても、本仕様の判定は自動では走らない。
- 実行中のターンの途中でのモデル切替（親の自己待機デッドロックを避けるため、チェックポイント保存・アイドル化後に次ターンで切替）。
- 子スレッドの再委譲・プロバイダー固有ネイティブサブエージェントのプログラム遮断（`unsupported`）。
- UI 直接送信や他アプリによる枠外消費の事前ブロック（`unsupported`）。
- 規約・認証・制限の回避、追加課金経路の自動開放（`blocked`）。
- Mode E 内での並列分割、4 体以上の並列、複数端末をまたぐ分散制御（本版の対象外）。

### 8.2 強制境界マトリクス

**Phase 1 の Skill はすべて助言であり、プログラムによる自動強制は未実装**である。Skill は出力の冒頭に「助言のみ・予算、並列、スコープ、再委譲禁止の自動強制は未実装」と表示しなければならない（AO-001 MUST-7、AO-006 受入⑤）。

| 項目 | Phase 1（Skill MVP） | Phase 2（Controller / MCP）管理経路 | 備考 |
|---|---|---|---|
| モード判定（§4.2） | **助言**: 親が手順に従い判定。従わなくても止まらない | **強制**: Controller の決定的コードが判定し、`dispatch_task` が結果以外の起動を拒否 | 判断（AI）と強制（コード）を分離（SHOULD-2） |
| Mode D 抑止（§4.4） | **助言**: 親が読み取りの Git コマンドで確認し従う。非免除と明記 | **強制**: 決定的チェックが worktree 作成・並列起動を拒否 | 未コミット変更やユーザー作業を上書きしない |
| 使用枠・予算予約 | **助言**: 手動確認と定性的な見積り。不明は不明と表示 | **強制**: SQLite 原子予約、課金/unknown の遮断 | 管理経路外の消費は制御外 |
| 並列・同時実行上限 | **助言**: 親が自制（算入規則は §4.6） | **強制**: 永続スロット管理 | 管理経路外の起動は止められない |
| スコープ（`allowedPaths` 等） | **助言**: パケットで指示、親が差分を目視確認 | **統合前に強制**: 差分ベース検証（read-only への書込・lockfile 衝突・rename 迂回等を拒否）。**書込時点の強制は不可** | 実行中の書込禁止は強制できない（[delegation.md](../research/delegation.md)） |
| 再委譲禁止 | **助言**: パケット指示のみ | **強制は不可（`unsupported`）**: 事後監査（子スレッド活動・自己申告）で検知し、違反時は停止・承認へ | 子には T3 MCP の `delegate_task` とネイティブサブエージェントが見える |
| 独立レビュー | **助言/手動確認**: 関与者との照合は親が実施。不可なら `unreviewed` | **強制**: 品質ゲートが `reviewIndependence` を検査 | 非独立では通過させない |
| 承認ゲート | **助言**: 親が停止してユーザーへ確認（従わなければ止まらない） | **強制**: 状態機械が承認記録まで `PAUSED`（管理経路内） | 破壊的操作・push・本番は常に承認必須 |
| スキーマ検証 | **助言**: Skill の自己検証（§7.2 の I1–I10） | **強制**: Zod 検証、不正入力の拒否 | — |
| モード遷移（§5） | **手動**: チェックポイントと再分析 | **強制**: `REPLAN` 状態、attempt 上限の永続カウント | 初期上限は §5 |
| 決定ログ | 会話内の要約（候補・除外理由・抑止コード・根拠） | SQLite の決定ログ（秘密値の非保存を検証） | — |
| 完遂ポリシー（§4.7） | **助言**: 親が最初の範囲承認 1 回の後は固定停止条件まで確認を取らず、保留項目を最後にまとめて報告する | **強制**: dag-runner が保留可能な停止（`INPUT_REQUIRED`）のステップと依存先だけを保留し、安全系の停止は即座に全体停止。保留があれば品質ゲート・`G-RESULT` へ進まず `PAUSED` | 安全制約・承認ゲートは緩めない |
| 親モデルの切替 | 自ターン内で行わない。委譲またはチェックポイントで終了 | アイドル確認 → `configure` → `send` | デッドロック回避手順は AO-006 |

---

## 9. 受入例（Worked Acceptance Examples）

数値は説明用の例示値（相対）で、実績ではない。各例で `ExecutionModeDecision` の主要部のみを示す。

### 例 1: 低リスクの文言・誤字修正 → Mode A

- **依頼**: 設定画面のボタン文言「保村」を「保存」に直す。
- **分析（S0）**: 対象文字列を検索して 1 ファイルと特定。分析子は起動しない。
- **軸**: `kind: ui`、`complexity 1`、`implementationLoad 1`、`risk low`、`separability none`、`ambiguity low`、`allowedPaths: [該当ファイル]`、`acceptanceCriteria: [文言が置換される, 表示崩れがない]`。
- **判定**: 手順 6 で **Mode A**（現スレッドの適格モデル 1 体、委譲なし）。
- **候補の除外**: C は `implementationLoad < 3`（`NO_NET_BENEFIT`）。D は並列適格でない。B は `complexity < 4`。
- **検証**: 差分確認と関連 Lint/型チェック。`TaskPacket` は不要（委譲しない）。

```yaml
mode: A
modifier: default
units: [{unitId: u1, role: implement, isolation: none, packetRef: null}]
requiredReview: none
approvalGates: []
enforcement: {level: advisory, unenforced: [budget, concurrency, scope]}
```

### 例 2: 密結合の難題 → Mode B（分割しない）

- **依頼**: 3 つのモジュールにまたがる状態遷移で、まれに二重処理が起きる原因を特定して直す。
- **分析（S1→S2）**: 関連コードとログを確認。共有状態を介して相互依存。
- **軸**: `kind: bugfix`、`complexity 5`、`implementationLoad 2`、`risk normal`、`separability none`、`ambiguity medium`（再現条件は調査で確定可能なため確認不要）、`acceptanceCriteria: [再現テストが追加され成功する, 既存テストが成功する]`。
- **判定**: 手順 5 で **Mode B**。`separability: none` かつ `load ≤ 2` のため、委譲しても親のパケット作成・監視コストが利益を上回らない。
- **実行体**: 高性能モデル 1 体。現スレッドが不適格なら、タスク全体を 1 パケットで単一の子へ渡す（分割ではない）。
- **検証**: 再現テストを先に書く。自己レビュー。リスクが上がる場面（認証・データ移行に及ぶ等）が見つかれば Mode E へ昇格（§5）。

```yaml
mode: B
candidates:
  - {mode: D, eligible: false, rejectedBy: [SEPARABILITY_NONE]}
  - {mode: C, eligible: false, rejectedBy: [LOAD_BELOW_MIN, NO_NET_BENEFIT]}
units: [{unitId: u1, role: implement, executor: {minTier: 4}}]
requiredReview: self
```

### 例 3: 独立した大規模変更（クリーンな Git リポジトリ）→ Mode D

- **依頼**: 3 つの独立したアダプター（`adapters/a`, `adapters/b`, `adapters/c`）に同じ新インターフェース対応を追加する。共通の契約型は変更しない。
- **環境**: Git 初期化済み、初回コミット済み、未コミット変更なし、`baseCommit` を固定、worktree 作成可、空きスロット 2。
- **軸**: `kind: feature`、`complexity 3`、`implementationLoad 5`、`risk normal`、`separability independent`、`readOnlyPaths: [contracts]`、lockfile の変更なし。
- **判定**: 手順 2 で **Mode D**。並列適格（所有範囲が互いに素）、抑止条件なし。
- **計画比較（例示・相対）**: 直接実行（A）は上側消費 100・壁時計 100、Mode C（順次委譲）は消費 80（親 15 + 安価な適格モデル子 65、消費削減 20% ≥ 閾値 15%）・壁時計 100、Mode D は消費 85（親 20: 分析・パケット 3 本・統合 + 子 65）・壁時計 55。D は壁時計の短縮 45% が閾値 30% を超えるため採用。
- **DAG と所有**: u1/u2/u3 は `dependsOn: []`、それぞれ独立 worktree と `ownedPaths` を持つ。同時実行の上限が 2 なので、(u1, u2) を並列実行し、完了後に u3 を起動する（3 に設定された環境なら 3 体並列）。
- **統合**: 統合担当（親）のみが順序を決め（u1 → u2 → u3）、統合ブランチへ統合して統合テストを実行。保護ブランチへの直接書込・自動 merge は行わない。差分スコープ検証（`allowedPaths` 外の変更がないこと）を統合前に実施。

```yaml
mode: D
suppressions: []
concurrency: {maxChildren: 2, plannedPeak: 2, reviewerCounted: true}
units:
  - {unitId: u1, role: implement, dependsOn: [], ownedPaths: [adapters/a], isolation: worktree}
  - {unitId: u2, role: implement, dependsOn: [], ownedPaths: [adapters/b], isolation: worktree}
  - {unitId: u3, role: implement, dependsOn: [], ownedPaths: [adapters/c], isolation: worktree}
integration: {owner: parent, order: [u1, u2, u3]}
requiredReview: self
```

**修飾子による差（同一依頼）**

| 修飾子 | 結果 |
|---|---|
| `plan` | 上記の分析・DAG・パケット草案のみを出力し、実行しない |
| `economy` | 委譲・並列の最小改善幅が引き上がる（§7.5）。D の利益がその閾値を満たす場合のみ D。満たさなければ直接実行（A）へ倒す。品質下限と検証は変えない |
| `quality` | D のまま分割を増やさず、より高い Tier を優先し、u1 完了時点で早期にレビューを入れる |
| `review` | 実行しない。統合後の差分に対する独立レビューのみ（§6.3） |

### 例 4: 同じ変更を、ダーティまたは Git 未初期化のリポジトリで行う → Mode D 自動抑止

- **依頼**: 例 3 と同じ。ただし次のいずれか。
  - (a) ベース repo に未コミット変更がある（`DIRTY_BASE_REPO`）。
  - (b) ワークスペースが Git リポジトリでない（`GIT_NOT_INITIALIZED`）。
- **判定**: 例 3 の軸は同じで並列適格だが、§4.4 により **Mode D は自動抑止**される。ユーザーが「並列で」と指示しても、`quality` を付けても免除されない（理由を表示する）。
- **降格**: 手順 3 で、委譲適格（`load 5`、gap 2、境界の明確なパケット）なので **Mode C**。子は同時に 1 体、各アダプターを順次実行し、worktree は使わない。
- **保護**:
  - (a) 未コミット変更のパスと `allowedPaths` が重なる場合は編集を開始せず、コミット/stash を依頼する。重ならない場合も、変更前に未コミット変更があることを報告する。
  - (b) `scopeVerification: reported-only` と明記し、`git init` ＋初回コミットを**ユーザー承認の提案**として示す（Mochiya は自動で行わない）。
- **再開**: ユーザーがコミット/stash した後に再分析すれば、例 3 の判定へ戻り得る。

```yaml
mode: C
suppressions:
  - {code: DIRTY_BASE_REPO, detail: "git status --porcelain が空でない"}   # (b) は GIT_NOT_INITIALIZED
candidates:
  - {mode: D, eligible: false, rejectedBy: [DIRTY_BASE_REPO]}
concurrency: {maxChildren: 2, plannedPeak: 1, reviewerCounted: true}
units:
  - {unitId: u1, role: implement, ownedPaths: [adapters/a], isolation: none}
  - {unitId: u2, role: implement, dependsOn: [u1], ownedPaths: [adapters/b], isolation: none}
  - {unitId: u3, role: implement, dependsOn: [u2], ownedPaths: [adapters/c], isolation: none}
reasons: ["Mode D は抑止。順次委譲（Mode C）へ降格"]
```

### 例 5: 高/重大リスクのセキュリティ・移行タスク → Mode E

- **依頼**: 認証トークンの保存方式を変更し、既存利用者データを新方式へ移行する（本番データを含み得る）。
- **分析（S1→S2→必要なら S4）**: `kind: migration`、`complexity 4`、`implementationLoad 3`、`risk critical`（秘密情報・本番データ・不可逆）。`ambiguity medium`: 「ロールバック要件」と「移行の実施主体」は計画を左右するためユーザーへ確認（推奨既定値付き）。
- **判定**: 手順 1 で **Mode E**（他の条件より優先）。`economy` を指定されても `E` は変わらない。
- **実行体**: 高性能モデル 1 体が実装。**独立レビュー**は、実装者・設計者（親）に関与していない別モデルの子が、要件・差分・テスト証拠を受けて行う（§6.3）。実装とレビューは時間的に重ならず、同時に算入されるのは通常 1〜2 体。
- **承認ゲート**:
  - `G-PLAN`: 実装開始前。移行計画、ロールバック手順、対象範囲をユーザーが承認。
  - `G-OPERATE`: 本番・外部への操作や破壊的操作を行う前（本仕様では実行しない。手順を提示して承認を待つ）。
  - `G-RESULT`: 独立レビューと統合テストの結果を示してから、採用・統合・外部への反映へ進む前。
- **必須検証**: 関連テスト、仕様適合、統合テスト、ローカルでの移行リハーサル、復旧手順の確認。`permissions.push` / `deploy` は `false`。
- **独立レビューを用意できない場合**: `reviewStatus: unreviewed`（または `non-independent`）と報告し、`G-RESULT` を通過させない。完了を宣言しない。

```yaml
mode: E
risk: {level: critical, floorReasons: [secrets, production-data, irreversible]}
requiredReview: independent
approvalGates: [G-PLAN, G-OPERATE, G-RESULT]
concurrency: {maxChildren: 2, plannedPeak: 2, reviewerCounted: true}
units:
  - {unitId: u1, role: implement, executor: {minTier: 4}}
  - {unitId: r1, role: review, dependsOn: [u1], executor: {minTier: 3}}   # u1 の関与者と別モデル
enforcement:
  level: advisory
  unenforced: [approval-gates-program-block, reviewer-independence-check, scope-at-write-time]
```

---

## 10. 受入チェックリスト（AO-004）

- [ ] `complexity` と `implementationLoad` を分離して定義し、乖離例を示している（§3.2）
- [ ] 分析軸 10 項目（`kind` … `estimatedDemand`）が定義され、親の消費を含む（§3.1, §3.3）
- [ ] 段階的分析（自明なら分析子を起動しない、事前調査、確認は判断を変える場合のみ）を規定（§3.4）
- [ ] Mode A–E の選択手順・適格条件・Mode D の自動抑止条件（未初期化、未コミット変更、共有 lockfile/契約、余力不足、統合リスク）と降格先を規定（§4）
- [ ] 再委譲禁止（`delegate: false`）、並列上限（既定 2・最大 3・レビュアー算入）、親の消費を含む計画比較を規定（§4.5–4.6）
- [ ] 途中のモード遷移（昇格・降格・Mode D 抑止時のフォールバック）を規定（§5）
- [ ] 修飾子 5 種が安全・課金・品質下限・承認ゲートを緩めないこと、`review` の独立性確認と非独立の報告を規定（§6）
- [ ] `TaskAnalysis` / `ExecutionModeDecision` / `TaskPacket` を YAML と TypeScript で定義し、ハンドオフ契約を規定（§7）
- [ ] 通常チャット送信前の自動切替が非対象（明示起動前提）であること、Phase 1 助言と Phase 2 強制の境界を明記（§8）
- [ ] 5 件以上の受入例（A / B / D / D 抑止 / E）で判定できる（§9）

## 11. 後続・未決事項

- **AO-005**: 拘束プールの決定、最小改善幅・Tier 閾値のスコア化、`modelKey` の選定、使用枠の予約（本書は分析とモード判定までを担当）。
- **AO-006**: `SKILL.md` に本書の手順・修飾子・出力形式（助言のみの注意書き、決定ログ要約、`$mochiya` 起動）を反映し、5 つの手動受入シナリオで検証。
- **AO-007**: §7 の Zod 契約化、Mode D 抑止の決定的チェック、決定ログ永続化。
- 未決: 初期閾値（§7.5）、`complexity`/`implementationLoad` の採点キャリブレーション、Mode E 内の並列分割（Phase 3 で再評価）、独立レビュアーの「別モデル」判定の粒度（同一モデル別 effort の扱い）。いずれも実績で調整する。
