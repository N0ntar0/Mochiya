# Mochiya（餅屋） — 要求仕様・基本設計

- 状態: OSS配布方針反映版 / Phase 0 検証前
- 作成日: 2026-12-18 (JST)
- 対象: ローカルで動く独立OSS。最初の統合先はT3 Code
- 仕様正本: リポジトリ作成後は GitHub Issues。本文書は初期Issueの投入元とし、確定後の仕様変更はIssueで管理する。

## 1. 目的

タスクに必要な品質を確保しながら、契約済みのコーディングエージェントの使用枠、リセット周期、実装負荷、実行時間を考慮して、モデル・推論強度・開発体制を動的に決定する。ユーザーはモデルの選択やサブエージェントの管理を原則意識せず、普段の開発指示に集中する。

単体実行と複数エージェント実行を対等な候補とし、委譲のための委譲、不要な設計・レビュー、コンテキストの重複を避ける。節約そのものではなく、利用可能な計算資源から得られる開発成果の最大化を目指す。ただし無意味な使用枠消化は行わない。

### 1.1 スコープ

- タスク分析、難易度・リスク・分割可能性の評価
- モデル、推論強度、プロバイダーの選定および安全な切替
- 使用枠の取得・正規化・予約・再評価
- 単体/委譲/並列/独立レビューの選択
- スレッド、worktree、コンテキスト、品質ゲートの管理
- 再試行、昇格、降格、利用制限時のフェイルオーバー
- 意思決定ログ、実績分析、手動上書き
- T3 Codeへの統合とプロジェクトごとの設定

対象外: T3 Codeの全面改造、独自チャットUI、独自LLM学習、独自の課金サービス、利用規約や認証・制限を回避する仕組み、自動本番デプロイ、複数端末をまたぐ分散制御（初期版）。

### 1.2 Mochiyaの設計思想と配布方針

「餅は餅屋」。適性と使用枠に応じて仕事を任せる。決定的な検査は通常のプログラムで行い、単体で十分なら委譲しない。固定の役割表だけで決めず、残量・リセット時刻・失敗原因に応じて再評価する。旧称はAdaptive Orchestrator。Tazunaは同分野の名称重複のため採用しない。

- ブランドとCLIは Mochiya / `mochiya`。T3 Codeとは独立した非公式ツールとして配布を想定する。初期開発は非公開でよい。
- npm配布名は取得可能なら `mochiya`、代案は `@mochiya-ai/cli`。どちらでもbin名は `mochiya`。既存の第三者スコープ `@mochiya` は使わない。初期公開対象はCLIのみを想定し、内部パッケージはprivateとする。
- 利用者本人の公式認証を各実行環境に任せる。公式CLIで動くことと第三者製品からの無人実行が許されることを別々に確認する。未確認の組合せは自動実行対象から外す。認証情報の抽出、利用枠の共有・転売、上限回避のためのアカウント切替は行わない。
- 外部テレメトリーは既定で無効。ローカルの実績記録とプロバイダーに必要な送信を区別し、公開用の設定例・テストデータには実在の秘密情報や私的ログを含めない。

## 2. 原則・要件強度

MUST は必須、SHOULD は推奨、MAY は後続拡張。数値設定は初期仮説であり実績で調整する。

- MUST: 品質下限・権限・課金許可・使用可能なモデルを満たさない候補は除外する。
- MUST: 使用量情報が不明な場合に残量100%と見なさない。追加課金経路は明示許可まで無効とする。
- MUST: 変更中の作業を破棄せず、停止・切替・再開の理由を記録する。
- MUST: ユーザーの明示したモデルやリスク方針を優先。ただし安全制約を緩める上書きは禁止。
- MUST: 利用者の許可なしに認証情報、秘密、環境変数の値、コードを外部へ転送しない。
- MUST: ネストした無制限の委譲、無限再試行、無制限並列を禁止する。
- SHOULD: ルールは設定ファイルに分離し、モデル名・最新性能・契約枠をハードコードしない。
- SHOULD: AIの判断と制御プログラムの強制ルールを分離する。
- SHOULD: 機能を提供する側と呼ぶ側の契約を型で明確にし、T3 Code固有仕様をアダプターに隔離する。

## 3. アーキテクチャ

```mermaid
flowchart TD
  U[ユーザー / T3 Code] --> E[Skill または明示的Workflow起動]
  E --> C[Controller: 状態・制約・予算]
  C --> A[Task Analyzer / AI]
  A --> C
  C --> R[Model Router / Execution Planner]
  R --> Q[Quota adapters / SQLite]
  R --> X[T3 Adapter: Workflow / CLI / MCP]
  X --> W[Agent threads / isolated worktrees]
  W --> G[Quality Gate]
  G -->|再計画・昇格| C
  G -->|完了| L[Decision log / Outcome / User]
```

### 3.1 責務

| コンポーネント | 責務 |
|---|---|
| Skill | 判断方針を伝える。直接実行と委譲の選択、Controller呼び出し、タスクパケットの作成。強制機構ではない。 |
| Controller | 状態機械、予算予約、モデル許可、並列数、停止、重複防止、承認。 |
| Task Analyzer | 要件を構造化し、影響範囲、リスク、難易度、独立性、必要な能力を出力。 |
| Router | ハード制約で絞り込み、適性・費用・残量・時間・引継ぎコストを比較。 |
| Execution Planner | 直接実行、分割、依存関係、担当範囲、統合順序、検証計画。 |
| T3 Adapter | 実際のスレッド起動、状態取得、モデル設定、停止、Workflow連携。 |
| Quota Adapter | 許可された取得手段から使用枠を読み取り、出所と鮮度を付与。 |
| Quality Gate | テスト、仕様適合性、差分、独立レビューの要否を判定。 |
| Storage | SQLiteに実行状態、予約、使用量スナップショット、意思決定、成果を永続化。 |
| MCP | Skill・親モデルからControllerを操作するための薄いインターフェース。 |

### 3.2 実行経路

1. 対話モード: T3 Codeの通常スレッドでSkillを明示的に使う。自動適用の可否はPhase 0で検証。モデルがControllerを経由しない操作には強制力がないと明示する。
2. 管理モード: 明示的に起動したWorkflow/Controllerが全タスクを管理し、実行を予算予約済みの経路に限定する。完全自律運用の主経路。
3. Dry run: 読み取りと計画のみ。エージェント起動・編集・課金を伴う処理は実行しない（AI分析の有無は区別して表示）。

通常チャットの送信前にモデルを選ぶには、送信前フックや独自入口が必要となる可能性がある。親が既に実行中のターンを途中で他モデルに変えることは前提にしない。スレッドをアイドル状態にし、チェックポイント保存後に次ターンを起動する。

## 4. タスク分析

各軸を独立に評価する。複雑さと変更規模を混同しない。AI出力はスキーマ検証を通す。

| 軸 | 値・意味 |
|---|---|
| kind | research / documentation / ui / feature / bugfix / refactor / migration / review / ops |
| complexity | 1–5: 必要な推論・設計能力 |
| implementationLoad | 1–5: 変更量、作業時間、テスト負荷 |
| risk | low / normal / high / critical |
| scope | 対象repo、パス、既知依存、対象外 |
| separability | none / partial / independent |
| ambiguity | low / medium / high |
| requiredCapabilities | UI、DB、セキュリティ、長文脈、ブラウザ等 |
| acceptanceCriteria | 検証可能な完了条件 |
| estimatedDemand | モデル・使用量プールごとの予想消費区間、不確実性 |

分析は段階的に行う。明らかな文言修正などは専用の分析エージェントを起動しない。追加調査は対象ファイルと関連Issueから始める。不明な仕様が重要な判断を左右する場合のみユーザー承認・確認に進む。

## 5. 実行モード

| モード | 適用 | 実行 |
|---|---|---|
| A Direct | 小規模・低リスク | 適格モデル1体で実装と検証 |
| B Specialist | 難解だが密結合 | 高性能モデル1体。分割しない |
| C Delegation | 設計と実装の負荷差が大きい | 設計役から実装役に必要情報のみ委譲 |
| D Parallel | 独立する複数タスクがあり並列利益がある | DAG、担当範囲、独立worktree、統合担当 |
| E Critical | 高リスク・重大変更 | 高性能モデルと独立レビュー、承認ゲート |

モードとモデルは別に選ぶ。タスクの途中でもモード変更可能。並列化する条件は依存関係・衝突可能性・統合コスト・利用枠・実行時間の改善見込み。Dの同時実行は初期2子エージェント、最大3まで設定可能。親も別途全体予算に計上する。子からの再委譲は初期は禁止（プロバイダー固有のネイティブサブエージェントまで強制停止できるかは要検証）。

## 6. モデル・使用枠の登録

モデルのTierは運用上の相対分類とし、同Tier内でもタスク別適性を設定する。推論強度は独立属性。

- Tier 1: 定型、限定的な調査・修正
- Tier 2: 標準的な実装・デバッグ
- Tier 3: 複雑な設計・実装
- Tier 4: 難解な設計、重大障害
- Tier 0: 決定的なコード処理（AI呼び出し不要）

モデルカタログのキーは providerInstanceId + modelId + effort。accountPoolId とモデル固有poolの参照を持つ。同じ契約を複数端末・インスタンスで利用する場合は二重に残量を数えない。Codex・Claudeを初期候補、Antigravity等は実際に認証され利用可能であれば追加する。モデルID、使用可能なeffort、契約状況は実機から取得し、未確認のモデル名は設定しない。

### 6.1 使用枠の正規化

```ts
interface QuotaWindow {
  poolId: string;
  windowId: string;
  kind: 'session' | 'weekly' | 'monthly' | 'other';
  remainingPercent: number | null;
  resetsAt: string | null;
  observedAt: string;
  source: string;
  confidence: 'verified' | 'estimated' | 'unknown';
}
```

値は0〜100に検証し、時刻はUTC ISOで保存。残量がnullなら不明として扱う。取得手段ごとに鮮度上限を設定（初期目安5分、取得制限に従う）。リセット時刻を過ぎても自動的に100%へ戻さず、新しいスナップショットを取得する。複数のウィンドウがあるモデルはすべての制約を満たす必要がある。

### 6.2 予算予約と圧力

候補の予測消費量の上側推定を、共有使用枠の全関連ウィンドウに対して予約する。予約後残量は observedRemaining - 未反映予約 - safetyBuffer。予約・消費確定・解放をトランザクションで実行し、並列割当での二重使用を防ぐ。観測値に反映済みの消費は二重に差し引かない。複数実行の実消費が分離不能なら集計差分と誤差を記録し、個別の厳密な消費とは扱わない。予測値は保証ではなく、外部で同じ契約を使う場合は制御外の消費が起こりうる。

初期の目安: 残量50%超は通常、25–50%は節約、10–25%は温存、10%以下は原則新規割当停止。閾値は全ウィンドウ、リセットまでの時間、予定需要、予約、測定信頼度を考慮し補正。リセットが近いからといって物理的残量や安全バッファを超えて割り当てない。推定不能・取得失敗時は保守的な経路、手動入力、明示承認による限定実行または停止。

## 7. ルーティング

### 7.1 ハードフィルタ

認証済み・利用可能、権限適合、課金許可、最低Tier/能力、使用枠の予約可能性、リスクに応じた品質下限、並列上限、失敗済み候補の除外を順に確認。該当なしなら PAUSED。承認で外せる制約と外せない制約を区別する。

### 7.2 ソフトスコア（初期案）

```text
score = 0.35 * suitability
      + 0.30 * quotaOpportunity
      + 0.20 * consumptionEfficiency
      + 0.10 * latencyScore
      + 0.05 * contextContinuity
```

各項目0〜100で正規化。quotaOpportunityは残量とリセットまでの時間、将来需要、共有枠を評価する。消費効率は再試行込みの見込み消費で評価し、API相当価格はサブスク実消費と区別する。未知の実績は中立的な事前値と不確実性を付ける。品質要件は重み付けの前に適用する。タスク種別・運用方針ごとに重みを調整可能。

個々のモデルではなく候補実行計画（単体・委譲・並列）を比較する。親の分析・レビュー・切替・統合・再試行コストも予測に含める。明確な利益がなければ直接実行を優先。切替には最小改善幅・クールダウンを設けて往復を防ぐ。同スコアでは既存文脈の継続、次いで安定したID順を採用。判断ログに候補・除外理由・スコア・ポリシー版・スナップショットIDを保存する。

## 8. 実行・再計画・復旧

```mermaid
stateDiagram-v2
  [*] --> RECEIVED
  RECEIVED --> ANALYZED
  ANALYZED --> PLANNED
  PLANNED --> RESERVED
  RESERVED --> RUNNING
  RUNNING --> VERIFYING
  VERIFYING --> SUCCEEDED
  RUNNING --> REPLAN: failure / quota / scope
  VERIFYING --> REPLAN: failed quality gate
  REPLAN --> PLANNED
  PLANNED --> PAUSED: no safe candidate
  RUNNING --> PAUSED: approval / unknown state
  PAUSED --> PLANNED: resume / new evidence
  RUNNING --> CANCELLED: user cancel
  REPLAN --> FAILED: exhausted
  SUCCEEDED --> [*]
```

任意の非終端状態でユーザーキャンセル・重大な不整合に対応。状態遷移を永続化し、runId/taskId/attemptIdを冪等キーとして扱う。T3側起動後に応答が失われた場合は二重起動せず、既存スレッドを照合できるまで停止。再起動時は既存スレッド・worktree・予約を照合し、孤立タスクや期限切れ予約を整理。予約期限切れだけで稼働中タスクを解放しない。

失敗分類と対応:

| 分類 | 対応 |
|---|---|
| quota/rate limit | 実枠の再取得、該当poolを一時除外、別の許可済みpoolを選定 |
| transient infra | バックオフ付き再試行。モデル性能を上げない |
| code/test failure | 原因・失敗テストを引継ぎ、同モデルで限定修正後に必要なら昇格 |
| design/quality failure | 設計の見直し、上位モデル、実行モード再選定 |
| permission / unclear spec | 承認・仕様確認まで停止 |
| unknown | ログ調査、確証なしにquotaとみなさない |

初期上限: タスクあたり同一失敗の再試行1回、モデル変更2回、総attempt4回。全runの壁時計上限と消費予算も別途設定（初期は60分、長期案件は明示設定）。上限超過時は停止と作業保存。T3の内部再試行も可能な範囲で数え、Controllerと二重に再試行しない。降格は難所を解決した後の新しい作業単位で行う。

## 9. タスクパケットと並列作業

```yaml
taskId: issue-123-ui
objective: 管理画面にユーザー一覧を追加
specRef: owner/repo#123
specRevision: <取得時刻またはハッシュ>
baseCommit: <sha>
allowedPaths: [apps/admin, packages/ui]
readOnlyPaths: [packages/api-contracts]
excludedPaths: [apps/hp, apps/brainer]
constraints: [既存API契約を維持]
acceptanceCriteria: [関連テスト成功, Issue要件を満たす]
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
```

親の全履歴ではなく目的・仕様・決定事項・対象ファイル・禁止事項・完了条件を渡す。必要に応じて元資料を参照する。Issue更新時に仕様差異を検出し、重要変更は再計画する。

並列時は共通のbase commitから独立worktreeを作成し、ファイル所有範囲が衝突しないDAGを作る。共有型・lockfile等は先行タスクか統合担当に割り当てる。統合担当のみが順序を決めて変更を統合し、競合解決後に統合テストを行う。未コミット変更やユーザーの作業を上書きしない。scope指定は指示に過ぎない場合があるため、実行権限で強制できない範囲は差分検証と承認で保護する。読み取りの強制隔離は別途検証。

## 10. 品質ゲート・権限

| リスク/変更 | 必須検証 |
|---|---|
| low | 差分、関連するLint/型チェック等 |
| normal | 関連テスト、仕様適合性、自己レビュー |
| high | 上記 + 独立レビュー、統合テスト |
| critical | 上記 + ユーザー承認、必要に応じ移行/復旧手順 |
| UI | 実行可能な範囲のブラウザ確認・画面検証 |

プロジェクトのAGENTS.md、既存スクリプト・CIに従う。テストが未実行・環境不備の場合は PASS としない。基準コミットでの既存失敗と新規失敗を可能な範囲で切り分ける。レビュー担当には実装側の結論だけでなく要件・差分・テスト証拠を与える。

自動許可: 許可済みプロジェクト内の読み取り、隔離作業領域での編集、ローカルテスト。要承認: 依存追加やネットワーク操作（プロジェクト方針による）、外部公開、push/PR、破壊的操作、秘密情報アクセス、本番DB・デプロイ、権限変更、課金経路変更。デフォルトではmainへの直接書込・自動merge・強制pushは禁止。MCPはローカル限定、最小権限、秘密をログに残さない。T3の権限を勝手に緩和しない。

## 11. API・永続化（初期契約案）

公開MCPツールは小さく保つ。下記は独自APIの仮名であり、T3公式ツール名ではない。

| Tool | 用途 |
|---|---|
| get_capabilities | 実機の利用可能モデル、effort、実行制約 |
| get_quota_status | 正規化された使用枠・鮮度・信頼度 |
| plan_task | 分析済みタスクから候補・決定・理由を返す（dry run可） |
| dispatch_task | planIdと冪等キーを受け、再検証・予約・起動を原子的な手順で管理 |
| get_run_status | 状態、子タスク、承認、ログ |
| report_result | 検証証拠を保存し品質ゲートへ渡す |
| replan_task | エラー分類・昇格・フェイルオーバー |
| cancel_run | 停止、状態照合、予約整理 |
| get_model_statistics | 実績、サンプル数、信頼度 |
| assess_review | 独立レビューの指摘の仕分けと、次の行動（受入・再レビュー・ユーザー確認）の判定（読み取り専用） |

dispatch_taskが予約を強制し、AIがreserveを呼び忘れても予算を迂回できない設計にする。実行側への起動命令とDBは単一トランザクションにできないため、intent/outboxと照合で整合性を確保する。MCPの外で直接T3機能を呼ぶ場合は強制範囲外と明示する。

SQLiteテーブル候補: runs, tasks, attempts, quota_snapshots, quota_windows, reservations, model_profiles, decisions, checkpoints, quality_results, outcomes, approvals, dispatch_intents。run単位でポリシー版・カタログ版を固定し、再開時に安全ポリシーの変更を再確認。機密を含む履歴は必要最小限とし、初期保持期間90日（設定可）。

## 12. 設定・実績

グローバル既定値 + プロジェクト設定 + 実行単位の上書き。ただしセキュリティ・課金・予算上限は上位制約を緩和できない。設定ファイル例:

```yaml
policyVersion: 1
strategy: utilization-aware
allowPaidApi: false
maxChildConcurrency: 2
maxAttemptsPerTask: 4
maxModelSwitches: 2
maxSameFailureRetries: 1
maxRunMinutes: 60
allowNestedDelegation: false
quota:
  maxAgeSeconds: 300
  safetyBufferPercent: 10
  unknownAction: pause_or_manual
review:
  independentFor: [high, critical]
permissions:
  allowPush: false
  allowDeploy: false
  allowDestructive: false
```

実行ごとにタスク種別・複雑さ・リスク・実行計画・モデル/effort・予測消費・観測消費/出所・時間・再試行・テスト・レビュー・手直しの有無を記録する。手直しが不明ならunknown。成功率はタスク分類別・モデル別に母数を表示し、難易度の異なる集団を単純比較しない。

初期はログ収集と人間による調整に留める。十分なサンプルが集まったら、同種タスクの成功率、消費、時間から適性を調整する。自動調整はシャドー評価、承認、ロールバック可能性を必須とし、重要タスクで無断探索しない。

## 13. 技術・構成

TypeScript / Node.js / pnpm / SQLite / Zod / Vitest / YAML / MCP TypeScript SDK。Nodeと依存の対応版、Workflowランタイムでの利用可否はPhase 0で確認。独立リポジトリ、ローカル優先。T3の実行エンジンは既存機能を再利用し、T3固有処理をadapters/t3に隔離する。

```text
mochiya/
  AGENTS.md
  README.md
  config/{models.example.yaml,policies.yaml,projects/}
  skills/mochiya/SKILL.md
  src/core/{task-analyzer,model-router,execution-planner,quota-manager,quality-gate,state-machine}.ts
  src/adapters/{t3,codex,claude,antigravity}/
  src/mcp/
  src/storage/
  src/cli/
  workflows/
  tests/{unit,integration,fixtures}/
  scripts/{install,doctor}.ts
  docs/research/
```

実行エンジンの選択はPhase 0後にADRで確定する。Workflowが安定してControllerを呼び出せるなら採用。難しい場合はローカルControllerから公開CLI/MCPを使い、T3 Workflowの内部APIへ無理に依存しない。独自HTTPやMCPを追加する場合も最小限のローカル通信とする。

### 13.1 実装境界と性能

初期版はNode.js LTSとTypeScriptで完結させる。pnpm workspacesを使う場合も公開単位を増やさない。コアはプロセス起動、使用量取得、永続化をそれぞれAgentRunner、QuotaSource、Storage相当の境界から呼ぶ。T3固有型をコアに持ち込まない。予約の整合性はトランザクションと冪等性で保証する。

Rust、常駐デーモン、独自IPCは初期要件に含めない。待ち時間をAI応答、外部プロセス、内部処理に分ける。実測でCLI起動、常駐メモリ、大量ログ処理などに課題が残れば、該当部分だけのRust化と配布・保守コストをADRで比較する。

## 14. ロードマップ・受入基準

| Phase | 内容 | 完了条件 |
|---|---|---|
| 0 | 技術検証 | 実機版、公開仕様、PoC、取得可否と代替経路、ADRを記録 |
| 1 | Skill MVP | 直接/委譲の選択、タスクパケット、簡易予算方針、手動モデル選定補助で実利用。自動強制は未実装と表示 |
| 2 | Controller/MCP | ルーティング、予算予約、永続ログ、Dry run、制約の単体/統合テスト |
| 3 | 自律実行 | モデル変更、フェイルオーバー、並列worktree、品質ゲート、復旧・承認 |
| 4 | 実績分析 | ダッシュボードまたはCLI統計、分類別比較、設定改善 |
| 5 | 汎用化 | インストーラー、診断、設定移行、他基盤アダプター |

最終受入シナリオ: 軽微な変更を単体で完了、密結合な難題を不用意に分割しない、独立タスクを安全に並列化、使用枠不足を予防、使用制限発生時に作業を保持して別モデルへ移行、追加課金を拒否、重大変更を承認まで停止、再起動後も二重実行しない、選定理由と使用量の根拠を確認できる。

## 15. 未決定事項

- OSSライセンスはApache-2.0が第一候補、MITが次点。商標、npm名・組織、GitHub組織、ドメイン、配布経路は未確定。公開前にAO-015で確認する。

- ユーザーの実機OS/WSL構成、T3のバージョンと起動方法、認証済みモデル・契約の正確な一覧
- 使用枠の安定した読み取り経路、更新間隔、消費推定の粒度
- 通常チャットの送信前ルーティングやSkill自動適用の可否
- ネイティブサブエージェント・直接delegate呼び出しを制御できる範囲
- Workflowへの外部Controller接続方法、エラー分類、再試行の重複防止
- 最終的な閾値・重み・並列数・保持期間（現値は提案）

参照資料・検証手順は PHASE0.md を参照。実機未検証の事項を確定仕様として実装しない。

 
## 16. 契約変更と実行経路の受入条件

- 個人の契約、表示モデル名、優先順位をコアと公開設定から分離する。利用者の意向は、品質、対応能力、権限、予算を満たす候補の間でのみ使用する。
- プラン変更時に古い上限や優先度を使わない。未精算の予約を照合し、新しい利用条件と枠が不明なら対象経路の新規自動実行を保留する。
- 希望モデル・実行モデル・課金経路を区別して記録し、観測不能な値は不明とする。モデル名だけで契約内消費を判定しない。
