# AO-005 | ルーティング・使用枠管理仕様

- **論理ID**: AO-005
- **Phase**: 1 / type:spec
- **ステータス**: `proposed`（Phase 1 仕様ドラフト・確定待ち。数値は初期仮説であり実績で調整する）
- **作成日**: 2026-12-18 (JST)
- **対象範囲**: `REQUIREMENTS.md` §6–7, §12, §16、`ISSUE_BACKLOG.md` AO-005（および AO-007 / AO-008 / AO-009 の受入条件のうち本仕様が定義する契約）
- **利用者**: Phase 1 Skill MVP（AO-006, 助言モード）、Phase 2 Controller（AO-007 Controller core / AO-008 Quota Manager・Router・予約 / AO-009 MCP・CLI・T3 Adapter, 強制モード）
- **依存**: AO-001（設計原則）, AO-003（使用量取得検証）, AO-004（タスク分析・実行モード）
- **関連文書**: [AO-001](AO-001-design-principles.md), [AO-004](AO-004-task-analysis-and-modes.md), [ADR-001](../adr/001-t3-integration.md), [quota-access.md](../research/quota-access.md), [model-catalog.md](../research/model-catalog.md), [providers.md](../research/providers.md), [dispatch.md](../research/dispatch.md), [Phase 2 回帰ゲート](../../poc/phase2-regression-gates/README.md)

> **本仕様の位置づけ**: AO-005 はモデル選定・使用枠管理に関する **単一の正本** である。AO-006（Skill）は本仕様を「助言チェックリスト」として参照し、AO-007〜009（Controller）は本仕様の型・アルゴリズム・回帰ゲートを **プログラムで強制** する。`poc/` のコードは参考実装ではなく既知欠陥を含むスナップショットであり、本仕様の実装根拠として流用しない（AO-001 SHOULD-4）。

---

## 目次

1. [用語と要件強度](#1-用語と要件強度)
2. [6 軸の独立したモデル選定](#2-6-軸の独立したモデル選定)
3. [使用量プールとハードコード禁止設計](#3-使用量プールとハードコード禁止設計)
4. [使用枠の正規化・鮮度・キャッシュ・unknown 縮退](#4-使用枠の正規化鮮度キャッシュunknown-縮退)
5. [ハードフィルタ](#5-ハードフィルタ)
6. [ソフトスコアと実行計画比較](#6-ソフトスコアと実行計画比較)
7. [原子予約・起動クレーム（Phase 2）](#7-原子予約起動クレームphase-2)
8. [プラン縮小時の再評価](#8-プラン縮小時の再評価)
9. [観測ドリフトと反映判定](#9-観測ドリフトと反映判定)
10. [Phase 1 助言 / Phase 2 強制の境界](#10-phase-1-助言--phase-2-強制の境界)
11. [Phase 2 回帰ゲート契約](#11-phase-2-回帰ゲート契約)
12. [設定スキーマ（匿名サンプル）](#12-設定スキーマ匿名サンプル)
13. [受入シナリオ（モック）](#13-受入シナリオモック)
14. [受入基準チェックリスト](#14-受入基準チェックリスト)
15. [未決定事項・再評価条件](#15-未決定事項再評価条件)

---

## 1. 用語と要件強度

### 1.1 用語

| 用語 | 定義 |
|---|---|
| **ルート (route)** | `(providerInstanceId, modelId, reasoningEffort)` の組。選定・予約・統計の最小単位。安定 ID は `routeId = "<providerInstanceId>::<modelId>::<reasoningEffort>"`。 |
| **使用量プール (usage pool)** | 消費が共有される単位。契約共有枠 `accountPoolId` と、モデル固有枠 `modelScopedPoolId` の 2 層を持つ。 |
| **ウィンドウ (window)** | プール内の一つの制限期間（例: 5 時間枠、週次全体枠、週次モデル固有枠）。残量はウィンドウごとに独立に評価する。 |
| **スナップショット (snapshot)** | ある取得経路が、ある時刻に観測した 1 プール分のウィンドウ集合。 |
| **実効残量 (effectiveRemaining)** | 観測残量から未反映の予約量を差し引いた値（§4.6）。 |
| **実行計画 (execution plan)** | 実行モード（A–E）とステップごとのルート・予測消費の組。ルーター比較の単位。 |
| **planEpoch** | プール単位で単調増加する契約世代番号。プラン変更検出時に +1 し、旧世代の観測・優先度・予約前提を無効化する。 |
| **助言 (advisory)** | Phase 1 Skill によるチェックリスト・説明。プログラム強制力を持たない（AO-001 MUST-7）。 |
| **強制 (enforced)** | Phase 2 Controller が SQLite トランザクション等で迂回不能にする制約。 |

### 1.2 要件強度

AO-001 §3 に従い MUST / SHOULD / MAY を用いる。本仕様の MUST は設定・実行時指示・ユーザー上書きのいずれでも **緩和不可**（ただし §5.3 で「明示承認で緩和可」と明記したものを除く）。

### 1.3 本仕様の基本原則（要約）

| ID | 原則 |
|---|---|
| R-1 (MUST) | ルートは `(providerInstanceId, modelId, reasoningEffort)` で識別し、**`modelId` だけで候補・枠・課金を統合しない**。 |
| R-2 (MUST) | 使用量不明・鮮度切れ・必須ウィンドウ欠落・範囲外値は `unknown` とし、**残量 100% とみなさず、補間・推測もしない**。 |
| R-3 (MUST) | 適用される **全ウィンドウ** が同時に閾値（安全バッファ込み）を満たす場合のみ割当可能。 |
| R-4 (MUST) | ハードフィルタは常にソフトスコアより先に評価し、重みプリセットで迂回できない。 |
| R-5 (MUST) | `paid-api` は `allowPaidApi: true` まで、`unknown` 課金は **常に** 自動選定・自動フェイルオーバー対象外。モデル名は契約内課金の証拠にならない。 |
| R-6 (MUST) | 候補ゼロ時は `PAUSED`。作業を保全し、課金経路・不明経路へ自動退避しない。 |
| R-7 (SHOULD) | 契約名・モデル ID・個人優先順位をコアにハードコードせず、ユーザー設定と動的カタログから構成する。 |
| R-8 (MUST, Phase 2) | 予約・起動クレームは原子的に再検証し、HIGH-1〜4 の反例を拒否する（§11）。 |

---

## 2. 6 軸の独立したモデル選定

### 2.1 6 つの決定軸

各軸は **独立に** 決定・検証する。ある軸の値から別の軸の値を暗黙に推論しない（例: 「Opus 系だから Claude 契約枠」「高 effort だから Mode E」は禁止）。

| # | 軸 | フィールド | 決定主体 | 値の出所 | 主な検証 |
|---|---|---|---|---|---|
| 1 | 必要な能力 | `requiredCapabilities` | Task Analyzer (AO-004) | タスク分析結果（UI, DB, セキュリティ, 長文脈, ブラウザ等）+ 最低 Tier + リスク由来の品質下限 | ルートのモデルプロファイルが全能力を満たすか（HF-5） |
| 2 | モデル | `modelId` | Router | **実機ライブカタログ**（`orchestrator_capabilities` の `providers[].models[].id` / プロバイダー CLI プローブ） | ライブカタログに存在し認証済みか（HF-1）。未確認のモデル名は設定しない |
| 3 | プロバイダーインスタンス | `providerInstanceId` | Router | ライブカタログ（例: `claudeAgent`, `codex`, `antigravity`） | 認証状態・課金種別・規約適格性・権限モード（HF-1〜4） |
| 4 | 使用量プール | `usagePool` = `{ accountPoolId, modelScopedPoolIds[] }` | Quota Manager | ユーザー設定のプールバインディング + Quota Source の観測 | 全適用ウィンドウの鮮度・残量・予約可能性（HF-6） |
| 5 | 推論強度 | `reasoningEffort` | Router | 抽象レベル → プロバイダー別オプション ID へ写像（§2.4） | ライブカタログの `options[]` にその値が存在するか |
| 6 | 実行モード | `executionMode` (A–E) | Execution Planner (AO-004 の判定 + 本仕様の計画比較) | タスク分析・分割可能性・計画比較（§6） | 並列上限・再委譲禁止・承認ゲート（HF-4, HF-7） |

> **モードとモデルは別に選ぶ**（REQUIREMENTS §5）。同じ Mode C でも設計役と実装役は別ルートになり得る。また Mode はタスク途中で変更し得る。

### 2.2 ルートキーと候補ルートの型

```ts
/** 抽象推論強度。プロバイダー固有値への写像は §2.4。 */
type ReasoningEffort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';

/** 課金経路の判定結果。モデル名からは決して推論しない。 */
type BillingClass = 'subscription-verified' | 'paid-api' | 'unknown';

/** 起動形態。規約上の適格性は形態ごとに別判定する。 */
type InvocationKind = 'interactive' | 'unattended';

interface RouteKey {
  providerInstanceId: string;
  modelId: string;
  reasoningEffort: ReasoningEffort;
}

interface RouteCandidate extends RouteKey {
  /** `${providerInstanceId}::${modelId}::${reasoningEffort}`。タイブレークの安定 ID。 */
  routeId: string;
  /** プロバイダー別のオプション ID と値（例: { effort: 'high' }）。ライブカタログで検証済みのもののみ。 */
  providerOptions: Record<string, string | boolean>;
  usagePool: {
    accountPoolId: string;
    /** このモデルに掛かるモデル固有枠（0 個以上）。 */
    modelScopedPoolIds: string[];
  };
  billing: {
    class: BillingClass;
    /** 判定根拠（例: 'auth-status:subscription', 'init.apiKeySource=none'）。秘密値は含めない。 */
    evidence: string[];
    verifiedAt: string | null; // UTC ISO
  };
  /** 規約上許可された起動形態。既定は ['interactive'] のみ（providers.md）。 */
  allowedInvocations: InvocationKind[];
  /** ユーザー設定のモデルプロファイル。未登録なら null（自動選定対象外, HF-5）。 */
  profile: ModelProfile | null;
  /** 統計の事前値共有にのみ使う任意の系列キー。プール・課金・能力判定には使わない。 */
  modelFamilyKey?: string;
  catalogVersion: string;
}

interface ModelProfile {
  tier: 0 | 1 | 2 | 3 | 4;
  capabilities: string[];
  /**
   * タスク種別ごとの適性事前値 (0–100)。未記載の種別は中立 50 + 不確実性。
   * キーは `TaskKind`（research / documentation / ui / feature / bugfix / refactor / migration / review / ops）のみ。
   * 未知のキーは設定検証（`check:config` / `doctor` / 設定読込）でエラーにする（AO-022: 誤字で全経路が既定 50 になるのを防ぐ）。
   */
  suitabilityPriors: Partial<Record<string, number>>;
  /** このプロファイルが適用される providerInstanceId（同名モデルでも経路ごとに別プロファイル可）。 */
  providerInstanceId: string;
}
```

### 2.3 クロスプロバイダー同一モデル規則（MUST）

同じモデル（例: Claude Sonnet / Opus 系）が **2 つの異なるプロバイダー経路**（例: `claudeAgent` と `antigravity` の 3P 枠）から提供される場合、以下を **完全に独立** に評価する。

| 評価項目 | 独立評価の内容 | 根拠 |
|---|---|---|
| 能力・オプション | `antigravity` は `thought_level`、`claudeAgent` は `effort` など、オプション ID・値域が異なる。ルートは各経路のライブカタログから個別生成する。 | model-catalog.md（オプション ID のプロバイダー差異） |
| 課金・規約 | 認証方式・課金確認経路・利用規約が別。一方が `subscription-verified` でも他方の判定に流用しない。 | providers.md |
| 使用量プール | `agy usage --json` の `Claude and GPT models` 群は `claudeAgent` の契約枠とは **別プール**。一方の枯渇・残量を他方に反映しない。 | quota-access.md（共有プールの分離） |
| 失敗除外 | 一方のルートでの quota/rate-limit 失敗は、そのルート（とそのプール）のみを除外する。 | REQUIREMENTS §8 |
| 統計 | `modelFamilyKey` が同じなら **適性の事前値** を低信頼度で共有してよい（MAY）。消費効率・レイテンシ・成功率の実績は経路別に保持する。 | REQUIREMENTS §12 |

**禁止事項**: `modelId`（または表示名）だけをキーにした候補の重複排除・枠の合算・課金判定の流用。

### 2.4 推論強度の写像

抽象レベルを、プロバイダー別のオプション ID へ写像する。下表は T3 Code `v0.1.16` の `orchestrator_capabilities` 実測値（`verified`, 2026-12-18）であり、**コアには埋め込まず** アダプター既定値 + ライブカタログ照合で生成する。ライブカタログに存在しない値のルートは生成しない。

| 抽象 `reasoningEffort` | `claudeAgent` → `effort` | `codex` → `reasoningEffort` | `antigravity` → `thought_level` |
|---|---|---|---|
| `low` | `low` | `low` | `low` |
| `medium` | `medium` | `medium` | `medium` |
| `high` | `high` | `high` | `high` |
| `xhigh` | `xhigh` | `xhigh` | `xhigh` |
| `max` | `max` | `max` | （値なし → ルート生成しない） |
| プロバイダー固有の追加値 | `ultrathink` | `ultra`, `persistent` | — |

- プロバイダー固有の追加値（`ultrathink`, `ultra`, `persistent`）は抽象スケールに含めず、**自動選定の対象外**。ユーザーが明示指定した場合のみ使用し、消費推定は `basis: 'manual'` かつ不確実性大とする。
- 推論強度以外のオプション（`fastMode`, `ultracode`, `serviceTier`, `cyberAccessProgram` 等）は消費・課金特性が未検証のため、自動選定では **変更しない**（設定の `pinnedOptions` で明示した値、なければプロバイダー既定値）。
- 委譲時は `reasoningEffort` に対応するオプションを **明示指定** し、親スレッドからの暗黙継承（`inheritedOptions`）に依存しない。

### 2.5 実行モード軸と本仕様の関係

実行モード A–E の選択条件そのものは AO-004 が定義する。本仕様は、AO-004 が提示する候補モード（複数可）について **実行計画全体のコスト・残量・品質を比較** し（§6）、ハードフィルタ（並列上限・承認ゲート・再委譲禁止）を適用する。

---

## 3. 使用量プールとハードコード禁止設計

### 3.1 2 層のプール

| 層 | ID | 意味 | 観測例（実測経路） |
|---|---|---|---|
| 契約共有枠 | `accountPoolId` | 同一契約・同一アカウントの全モデルで共有される枠 | Claude `/usage` の `session`（5h）+ `weekly_all`（7d）、Codex `primary`（300 分）+ `secondary`（10080 分）、Antigravity のグループ別 5h/weekly |
| モデル固有枠 | `modelScopedPoolId` | 特定モデル（群）にのみ追加で掛かる枠 | Claude `/usage` の `weekly_scoped`（`scope.model`）、Codex `rateLimitsByLimitId` の `limitId` 別枠 |

- ルートに適用されるウィンドウ集合 = `accountPoolId` の全必須ウィンドウ ∪ そのモデルに掛かる全 `modelScopedPoolId` のウィンドウ。
- 同じ契約を複数端末・複数プロバイダーインスタンスで使う場合、**同じ `accountPoolId` にバインド** し二重に残量を数えない（REQUIREMENTS §6）。別環境の同一アカウントは T3 側で自動重複排除されないため（providers.md）、バインディングはユーザー設定で明示する。`mochiya doctor` は、別インスタンスで同一値・同一 `resetsAt` のウィンドウを検出した場合に「同一プールの可能性」を警告する（自動統合はしない）。

```ts
type PoolLifecycle = 'active' | 'plan-change-pending' | 'disabled';

interface UsagePool {
  poolId: string;                 // accountPoolId または modelScopedPoolId
  layer: 'account' | 'model-scoped';
  parentAccountPoolId?: string;   // model-scoped の場合のみ
  lifecycle: PoolLifecycle;
  /** プロバイダーが利用制限・ブロックを返した状態。blockedUntil + 新鮮な観測で解除。 */
  providerBlocked: boolean;
  blockedUntil: string | null;
  planEpoch: number;              // 単調増加
  /** 観測されたプラン識別子（例: planType / subscriptionType の値）。個人識別子は含めない。 */
  observedPlanIdentity: string | null;
  /** このプールで必ず観測されるべきウィンドウ ID（§4.3）。 */
  requiredWindowIds: string[];
}
```

### 3.2 観測済み 4 プール（**設定例の既定値。コアには埋め込まない**）

以下は Phase 0 で観測された構成を **匿名の設定例**（`config/models.example.yaml` 相当）として示したものである。プール ID 名・契約名・ウィンドウ構成はすべて **ユーザー設定で置換可能なサンプル** であり、コア・公開既定値・テストのロジックに文字列として埋め込んではならない（R-7, AO-001 SHOULD-1）。

| 例のプール ID | 例の契約 | バインドされるプロバイダーインスタンス | 取得経路（Quota Source） | 必須ウィンドウ（例） | モデル固有枠（例） |
|---|---|---|---|---|---|
| `claude_max`（例） | Claude Max サブスク | `claudeAgent` | `claude -p ... "/usage"`（0 トークン, 未文書化 JSON）+ `claude auth status --json` + ターン付随 `rate_limit_event`（補助） | `session`, `weekly_all` | `weekly_scoped`（`scope.model` 単位） |
| `chatgpt_plus`（例） | ChatGPT Plus サブスク | `codex` | `codex app-server` JSON-RPC `account/rateLimits/read`（0 トークン） | `primary`(5h), `secondary`(weekly) | `rateLimitsByLimitId` の追加 `limitId` |
| `antigravity_gemini`（例） | Antigravity Google アカウント枠（Gemini 群） | `antigravity`（Gemini 系モデル） | `agy usage --json`（0 トークン）の `Gemini Models` グループ | `five_hour`, `weekly` | なし（グループ単位） |
| `antigravity_3p`（例） | Antigravity Google アカウント枠（Claude/GPT 3P 群） | `antigravity`（Claude/GPT 系 3P モデル） | `agy usage --json` の `Claude and GPT models` グループ | `five_hour`, `weekly` | なし（グループ単位） |

> `antigravity_3p` と `claude_max` は同名モデルを含み得るが **別プール**（§2.3）。

### 3.3 ルート・プールの構成手順（ハードコードなし）

ルートとプールは「ユーザー設定（何を許すか・どう束ねるか）」と「動的ディスカバリ（何が実在するか）」の **積** で構成する。

```mermaid
flowchart LR
  CFG[ユーザー設定<br/>pools / bindings / profiles / policy] --> M[Route Builder]
  CAT[ライブカタログ<br/>orchestrator_capabilities / 外部 MCP / doctor 照合] --> M
  AUTH[プロバイダー CLI プローブ<br/>auth status / login status / usage] --> M
  M --> RC[RouteCandidate 集合<br/>catalogVersion 付き]
  QS[Quota Sources<br/>agy / codex app-server / claude /usage] --> QM[Quota Manager<br/>PoolSnapshot]
  RC --> R[Router]
  QM --> R
```

1. **ディスカバリ**: 実行経路ごとに正本を使い分ける（model-catalog.md）。
   - T3 内部（Phase 1 Skill）: `orchestrator_capabilities` を正本とする（`providers[]`, `models[].id`, `options[]`, `omittedModels`, `constraints`）。
   - 外部 Controller（Phase 2）: ユーザー設定のカタログ + `mochiya doctor` による各プロバイダー CLI 照合 + （有効時）外部 MCP の `orchestrator_capabilities`。
   - 非文書化ローカルキャッシュは必須依存にしない（明示オプトインの診断用途のみ）。
2. **バインディング**: ユーザー設定の `bindings` が `providerInstanceId`（+ 任意のモデル一致条件）を `accountPoolId` へ結び付ける。バインドされないルートは `usagePool` 不明として HF-6 で除外。
3. **モデル固有枠の解決**: Quota Source が返すスコープ情報（Claude `scope.model.display_name`、Codex `limitId`）を、ユーザー設定の `scopeAliases` またはカタログ表示名との一致で `modelId` に対応付ける。**対応付けできないスコープ付きウィンドウは、同一 `accountPoolId` の全モデルに保守的に適用** し、`doctor` で警告する（取りこぼしによる過剰割当を防ぐ）。
4. **プロファイル**: Tier・能力・適性事前値はユーザー設定の `profiles`（`providerInstanceId` + `modelId` 単位）から読む。ライブカタログに存在するがプロファイル未登録のモデルは `profile: null` → 自動選定対象外（ユーザー明示指定時のみ可）。
5. **整合性**: 設定にあってライブカタログにないモデル・オプションは無効化（`catalog-missing`）し、設定値で補わない（`t3 thread configure` は不正 slug でも exit 0 になるため、事前検証が必須: model-catalog.md）。
6. **個人優先順位**: ユーザーの好み（例: 特定契約を優先）は `preferences` として分離し、**ハードフィルタ通過後の候補間** でのみ小さなバイアスとして使う（REQUIREMENTS §16, §6.6）。

---

## 4. 使用枠の正規化・鮮度・キャッシュ・unknown 縮退

### 4.1 正規化契約

正規化単位は **各ウィンドウの残量パーセントポイント（0–100）**。トークン数や API 定価換算（`total_cost_usd` の `costBasis: "list"` 等）から契約残量への厳密換算は行わない（quota-access.md）。`REQUIREMENTS §6.1` の `QuotaWindow` を以下のとおり拡張する（後方互換: 追加フィールドのみ）。

```ts
type WindowKind = 'session' | 'weekly' | 'monthly' | 'other';
type Confidence = 'verified' | 'estimated' | 'unknown';

interface QuotaWindow {
  poolId: string;                 // accountPoolId または modelScopedPoolId
  windowId: string;               // 例: 'session', 'weekly_all', 'primary', 'secondary', 'five_hour'
  kind: WindowKind;
  scope: 'account' | 'model';     // model = weekly_scoped / limitId 等のモデル固有枠
  /** 残量 % (0–100)。null は不明。0 は「枯渇を観測した」であり不明ではない。 */
  remainingPercent: number | null;
  /** 次回リセット時刻 (UTC ISO)。不明なら null。 */
  resetsAt: string | null;
  /** 窓の長さ（分）。わかる場合のみ（例: 300, 10080）。 */
  durationMinutes?: number;
  /** このウィンドウを観測した時刻 (UTC ISO)。ウィンドウ単位で保持する。 */
  observedAt: string;
  /** 取得経路（例: 'claude-usage-cmd', 'claude-rate-limit-event', 'codex-app-server', 'agy-usage', 'manual'）。 */
  source: string;
  confidence: Confidence;
  /** scope = 'model' のとき、適用される modelId。解決不能時は undefined（= 全モデルへ保守適用）。 */
  appliesToModels?: string[];
  /** このプール（またはモデル）で必須のウィンドウか。必須の欠落は unknown（§4.3）。 */
  required: boolean;
  /** 観測時点の planEpoch。旧 epoch の窓は判定に使わない。 */
  planEpoch: number;
}

interface PoolSnapshot {
  snapshotId: string;
  poolId: string;                 // accountPoolId
  planEpoch: number;
  observedPlanIdentity: string | null;
  observedAt: string;
  source: string;
  /** full = 経路が返すべき全ウィンドウを含む応答, partial = 一部のみ（rate_limit_event 等）。 */
  completeness: 'full' | 'partial';
  /** スキーマ検証結果。invalid の場合 windows は空で、既存窓は鮮度に従って失効する。 */
  schemaStatus: 'ok' | 'invalid';
  windows: QuotaWindow[];
  errors: string[];               // 秘密値・個人識別子を含めない
}
```

### 4.2 取得経路別の正規化規則（アダプター責務）

| 経路 | 生値 | 正規化 | 備考 |
|---|---|---|---|
| Antigravity `agy usage --json` | `groups[].buckets[].remaining_fraction`, `reset_time`, `window` | `remainingPercent = remaining_fraction × 100`。グループ単位で別 `accountPoolId` | 未使用グループは `remaining_fraction: 1` かつ `reset_time` 省略。**観測された 100%** として `resetsAt: null` を許容（推定ではない） |
| Codex `account/rateLimits/read` | `primary` / `secondary` の `usedPercent`, `windowDurationMins`, `resetsAt`(epoch 秒), `planType` | `remainingPercent = 100 − usedPercent`。`rateLimitsByLimitId` の追加 `limitId` は `scope: 'model'` | `primary: null` は **不明**（0% 使用ではない）。`planType` は `observedPlanIdentity` に使う |
| Claude `/usage`（未文書化 JSON） | `limits[].kind`(`session`/`weekly_all`/`weekly_scoped`), `percent`(使用率), `resets_at`, `scope.model` | `remainingPercent = 100 − percent`。`weekly_scoped` は `scope: 'model'` | JSON 形式は未文書化のため **厳格なスキーマ検証** 必須。失敗時は `schemaStatus: 'invalid'` |
| Claude ターン付随 `rate_limit_event` | `unifiedWindows.five_hour` / `seven_day` の `utilization`(0–1), `resetsAt` | `remainingPercent = 100 − utilization × 100`。`completeness: 'partial'` | scoped 窓を含まない。**既存の `weekly_scoped` を消さない**（§4.5） |
| Claude `auth status --json` | `authMethod`, `subscriptionType` | 残量なし。課金判定（§5.4）と `observedPlanIdentity` のみ | — |
| 手動入力 | ユーザー入力値 | `source: 'manual'`, `confidence: 'estimated'` | 明示承認付き限定実行（§5.3）でのみ判定に使用 |

- 異なる経路の同時帯の値差（例: `/usage` 11% と `rate_limit_event` 10%）は丸め・取得時刻差として許容し、**新しい `observedAt` の値を採用**、同時刻なら残量の小さい方を採用する（保守側）。
- 時刻はすべて UTC ISO 8601 で保存する。epoch 秒・タイムゾーン付き文字列はアダプター内で変換する。

### 4.3 ウィンドウ判定と unknown 縮退（MUST）

ルート判定時、適用される各ウィンドウを以下の順に検査し、**最初に該当した理由で `unknown`** とする。`unknown` を残量 100% とみなすこと、前回値や傾向から補間・推測することは禁止。

| 順 | 条件 | 理由コード | 既定動作 |
|---|---|---|---|
| U-1 | プールの最新スナップショットが `schemaStatus: 'invalid'` で、かつ有効な既存窓がない | `schema-invalid` | 再取得（最小間隔遵守）→ 失敗なら `unknownAction` |
| U-2 | 必須ウィンドウ（`required: true`）が存在しない（scoped のみ報告・部分更新で欠落を含む） | `required-window-missing:<windowId>` | 同上 |
| U-3 | `remainingPercent === null` | `null-remaining:<windowId>` | 同上 |
| U-4 | `remainingPercent` が有限数でない、または `< 0`・`> 100` | `out-of-range:<windowId>` | 同上（値は破棄し記録） |
| U-5 | `now − observedAt > maxAgeSeconds`（既定 300 秒） | `stale:<windowId>` | 同上 |
| U-6 | `resetsAt !== null && now ≥ resetsAt` で、`resetsAt` 以降に観測した新しい窓がない | `reset-passed-unobserved:<windowId>` | 同上。**リセット後に自動で 100% に戻さない** |
| U-7 | 窓の `planEpoch` がプールの現在 `planEpoch` と異なる | `epoch-mismatch:<windowId>` | 同上 |
| U-8 | 窓の `confidence === 'unknown'` | `confidence-unknown:<windowId>` | 同上 |

**必須ウィンドウの決定**: (a) アダプターが経路ごとに宣言する既定の必須集合（例: Claude `/usage` の `session` と `weekly_all`、Codex の `primary` と `secondary`、Antigravity の各グループの 5h と weekly）、(b) ユーザー設定の `requiredWindowIds` 追加分、(c) **一度でも観測されたモデル固有窓は、そのモデルについて以後必須**（消えたら U-2）。(c) により、scoped 窓の黙示的消失による過剰割当（HIGH-3）を防ぐ。

### 4.4 鮮度とキャッシュ

| 設定 | 既定 | 意味 |
|---|---|---|
| `quota.maxAgeSeconds` | `300` | 判定に使える観測の最大経過時間（ウィンドウ単位） |
| `quota.minRefetchIntervalSeconds` | `60` | 同一 Quota Source への最小再取得間隔（取得に 0.7〜8 秒かかるため） |
| `quota.refetchFailureBackoffSeconds` | `60, 120, 300`（上限 300） | 取得失敗時の指数バックオフ |
| `quota.reflectionLagSeconds` | `600` | 精算後、観測への反映を確認するまでの最小待機（§9） |

- **単一飛行 (single-flight)**: 同一 Quota Source への同時取得要求は 1 本にまとめる。
- **判定直前の再取得**: ハードフィルタ・起動クレームの時点で窓が `stale` なら、最小間隔を満たす場合のみ再取得する。満たさない場合は再取得せず `unknown` として扱う（古い値で通さない）。
- **SQLite トランザクション外で取得**: 取得（数秒）はロック外で行い、結果を保存してから予約・クレームのトランザクションに入る（§7.3）。
- **イベント駆動の更新**: プロバイダーの rate-limit 応答・quota 系エラー受信時は該当プールに `providerBlocked = true` を設定し、最小間隔を満たし次第再取得する。エラー文言や reset 時刻 **単独** で quota 枯渇と断定しない（AO-007 の失敗分類受入条件）。

### 4.5 ウィンドウ単位マージ（MUST）

新しいスナップショットは **ウィンドウ単位** で既存の観測へマージする。

```text
for each window w in incoming.windows:
    key = (w.poolId, w.windowId, w.appliesToModels)
    if existing[key] is absent or w.observedAt >= existing[key].observedAt:
        existing[key] = w                       # 新しい観測で置換
for each existing window e not in incoming:
    keep e unchanged                            # 自身の observedAt で独立に失効（U-5）
if incoming.completeness == 'full' and a required window is absent:
    do NOT delete existing; record 'required-window-missing' (U-2 は失効後に発火)
if incoming.schemaStatus == 'invalid':
    do NOT overwrite or delete anything; record error
```

- `rate_limit_event`（partial）は `five_hour` / `seven_day` のみ更新し、**`weekly_scoped` を消さない**。
- 窓の削除は、(a) `planEpoch` の更新（§8）、(b) ユーザー設定によるプール構成変更、のいずれかでのみ行う。経路の応答に窓が含まれないことを削除根拠にしない。

### 4.6 複数ウィンドウ規則・実効残量・安全バッファ

ルート `r`、候補タスクの予測消費上側推定 `estimate_w` に対し、**適用される全ウィンドウ `w` について同時に** 以下を満たす場合のみ割当可能（R-3）。

```text
effectiveRemaining_w = observedRemaining_w − Σ unreflectedReserved_w     # §7, §9
admissible_w        ⇔ effectiveRemaining_w − estimate_w ≥ safetyBufferPercent   (既定 10)
admissible(r)       ⇔ ∀ w ∈ applicableWindows(r): window_ok(w) ∧ admissible_w
```

- 短期枠（5h）に余裕があっても週次枠・モデル固有枠のどれか 1 つが不足すれば除外する。
- `safetyBufferPercent` はリセット直前でも縮小しない（§13 シナリオ B）。

### 4.7 圧力バンド（初期既定値）

各ルートの **ボトルネック実効残量** `b = min_w effectiveRemaining_w` でバンドを決める。

| バンド | 条件（初期値） | 新規割当 | quotaOpportunity への係数 |
|---|---|---|---|
| `normal` | `b > 50` | 許可 | ×1.0 |
| `conserve` | `25 < b ≤ 50` | 許可（より軽いルート・直接実行を優先） | ×0.7 |
| `preserve` | `10 < b ≤ 25` | 許可。ただし代替候補がない場合・高リスクの必要時に限定 | ×0.3 |
| `stop` | `b ≤ 10` | **新規割当停止**（実行中タスクは継続し、作業を保全） | — (ハードフィルタで除外) |

- バンド境界は全ウィンドウ・リセットまでの時間・予定需要・予約・測定信頼度で **より保守側にのみ** 補正してよい（例: `confidence: 'estimated'` は 1 段階下げる）。リセットが近いことを理由に物理残量や安全バッファを超えて割り当ててはならない。
- `stop` バンドは「`b − estimate ≥ safetyBuffer`」の判定とは独立に適用される（`b ≤ 10` なら推定が 0 でも新規不可）。

---

## 5. ハードフィルタ

### 5.1 順序付きパイプライン（ソフトスコアの前に必ず実行）

```mermaid
flowchart TD
  IN[全 RouteCandidate × 候補実行計画] --> H1[HF-1 ライブカタログ・認証]
  H1 --> H2[HF-2 課金確認・許可]
  H2 --> H3[HF-3 規約・起動形態適格性]
  H3 --> H4[HF-4 権限 / runtimeMode 適合]
  H4 --> H5[HF-5 最低 Tier / 必要能力 / 品質下限]
  H5 --> H6[HF-6 プール有効・鮮度・推定値・全窓余裕]
  H6 --> H7[HF-7 並列スロット・失敗除外]
  H7 -->|1 件以上| S[ソフトスコア §6]
  H7 -->|0 件| P[PAUSED: 作業保全・理由提示]
```

| 順 | フィルタ | 通過条件 | 主な除外理由コード |
|---|---|---|---|
| HF-1 | ライブカタログ・認証 | ルートの `providerInstanceId` / `modelId` / オプション値が現在のライブカタログに存在し、インスタンスが有効かつ認証済み | `catalog-missing`, `provider-disabled`, `not-authenticated`, `option-unsupported` |
| HF-2 | 課金確認・許可 | `billing.class === 'subscription-verified'`、または `billing.class === 'paid-api' && allowPaidApi === true && 予算上限設定済み`。**`unknown` は `allowPaidApi` に関係なく常に除外** | `billing-paid-api-not-allowed`, `billing-unknown`, `billing-evidence-stale` |
| HF-3 | 規約・起動形態 | 要求された起動形態（`interactive` / `unattended`）が `allowedInvocations` に含まれる。未確認の無人実行は既定で不可 | `invocation-not-permitted:unattended` |
| HF-4 | 権限・`runtimeMode` | タスクが要する権限（編集・ネットワーク・承認ゲート対象操作）が、起動経路で指定可能かつ親の権限を超えない。子からの再委譲は不可（`allowNestedDelegation: false`） | `runtime-mode-incompatible`, `exceeds-parent-permission`, `nested-delegation-forbidden`, `approval-required` |
| HF-5 | Tier・推論強度・能力・品質下限 | `profile !== null`、`profile.tier ≥ minTier`、`minEffort` が指定されていれば **ルートの抽象推論強度 ≥ `minEffort`**（`low` < `medium` < `high` < `xhigh` < `max`。`requestedRouteId` の要求ルートにも適用）、`requiredCapabilities ⊆ profile.capabilities`、リスク別品質下限（例: `high`/`critical` は Tier 3 以上かつ独立レビュー計画を含む）を満たす | `profile-missing`, `below-min-tier`, `effort-below-floor`, `capability-missing:<cap>`, `below-quality-floor` |
| HF-6 | プール・残量 | 全関連プールが `lifecycle === 'active'` かつ `providerBlocked === false`、全適用窓が §4.3 を通過（新鮮・必須窓あり・範囲内）、消費推定が **有限非負かつ全適用窓を網羅**（§7.2）、全窓で `effectiveRemaining − estimate ≥ safetyBufferPercent`、バンドが `stop` でない | `pool-plan-change-pending`, `pool-provider-blocked`, `pool-unbound`, U-1〜U-8 の各コード, `estimate-invalid`, `estimate-window-uncovered`, `insufficient:<windowId>`, `band-stop:<windowId>` |
| HF-7 | 並列・失敗除外 | 実行計画の同時子数 ≤ `maxChildConcurrency`（既定 2、上限 3）で永続スロットに空きがある。当該タスクで除外済みのルート（同一失敗の再試行上限到達・quota 失敗中のプール）でない。`maxAttemptsPerTask` / `maxModelSwitches` 未超過 | `concurrency-exhausted`, `route-failure-excluded`, `attempts-exhausted`, `switches-exhausted` |

- ハードフィルタはルート単位ではなく **計画単位** にも適用する: 計画中の 1 ステップでも除外されれば、その計画全体が除外される（親の分析・レビュー・統合ステップを含む）。
- 除外理由はすべて決定ログに保存する（§6.8）。

### 5.2 課金判定（HF-2 の詳細）

モデル名・表示名・プロバイダー名だけでは **契約内課金を証明しない**（REQUIREMENTS §16）。以下の証拠がすべて新鮮（`maxAgeSeconds` 内、または当該セッション起動時の観測）な場合のみ `subscription-verified` とする。

| プロバイダー | `subscription-verified` の証拠（いずれも 0 トークン / 認証情報非抽出） | `paid-api` の判定 | それ以外 |
|---|---|---|---|
| `claudeAgent` | `claude auth status --json` がサブスク認証方式を示し、かつ実行時 `init.apiKeySource === "none"` | API キーが認証源として使われている | `unknown` |
| `codex` | `codex login status` が ChatGPT ログインを示し、`account/rateLimits/read` が `planType` を返す | API キーログイン | `unknown` |
| `antigravity` | `agy usage --json` が成功し、当該グループが報告される（API キー利用時は `agy usage` 非対応） | Gemini API キー / Vertex AI 構成 | `unknown` |

- 証拠が矛盾する、取得に失敗した、または前回の証拠が古い場合は `unknown`。
- `allowPaidApi: true` は **ユーザー設定でのみ** 有効化でき、run 単位・プロジェクト単位で上位設定を緩和できない（REQUIREMENTS §12）。有効化時も予算上限の設定を必須とし、`unknown` は引き続き除外する。

### 5.3 緩和可能な制約と緩和不可能な制約

| 区分 | 制約 | 緩和方法 |
|---|---|---|
| **緩和不可**（安全・課金） | `unknown` 課金の自動選定 | なし |
| 緩和不可 | `paid-api` の自動フェイルオーバー（`allowPaidApi: false` 時） | なし（ユーザー設定の変更は別手続き。実行時承認では有効化しない） |
| 緩和不可 | 安全バッファ（`safetyBufferPercent`）・`stop` バンド・全窓同時充足 | なし（上位設定より緩める上書き禁止） |
| 緩和不可 | `plan-change-pending` / `providerBlocked` 中の新規割当 | 新しい観測で解除（§8） |
| 緩和不可 | 未確認経路の無人実行（HF-3） | なし。ユーザーが対話モードで明示起動する場合は別判定 |
| 緩和不可 | 再委譲禁止・並列上限 3・無限再試行禁止 | なし |
| 緩和不可 | 品質下限（HF-5） | 自動緩和なし。ユーザーがタスクのリスク区分・受入条件自体を明示変更した場合は **再分析** として扱う（`high`/`critical` の引下げは承認と記録が必須） |
| **明示承認で緩和可** | 使用枠 `unknown` 時の限定実行 | ユーザーによる **全必須窓の有効な手動残量入力**（`source: 'manual'`, `confidence: 'estimated'`、0–100 範囲内かつ全窓で安全バッファ充足）**および明示承認の両方**により、**1 タスク・上側推定・`subscription-verified` 課金のみ** の限定実行。手動値なしの承認単独および 100% 仮定は依然禁止 |
| 明示承認で緩和可 | 失敗除外済みルートの再投入 | 承認・理由記録 |
| 明示承認で緩和可 | 承認ゲート対象操作（push / 依存追加 / 外部公開等, REQUIREMENTS §10） | 操作単位の承認。`runtimeMode` の自動昇格はしない |
| 設定で調整可 | `maxChildConcurrency`（2 → 最大 3）、プロファイル未登録モデルの明示指定 | ユーザー設定・明示指定（上限は緩和不可） |

### 5.4 候補ゼロ時の `PAUSED`

ハードフィルタ通過候補が 0 件の場合、タスクを `PAUSED` に遷移し、以下を提示する。

1. 作業の保全状態（未コミット変更・worktree・チェックポイント）。
2. 除外理由の要約（ルート別・フィルタ別。例: 「`claude_max`: weekly_all 不足 / `chatgpt_plus`: 鮮度切れ再取得待ち / API 経路: 課金未許可」）。
3. 再開条件（例: 「`chatgpt_plus` の再取得成功」「`claude_max` の `weekly_all` リセット後の新しい観測」「手動入力による限定実行承認」）。
4. **行わないこと**: `paid-api`・`unknown` 課金経路への自動退避、残量の推測、作業の破棄。

---

## 6. ソフトスコアと実行計画比較

### 6.1 比較単位は実行計画

個々のモデルではなく **候補実行計画**（Direct / Specialist / Delegation / Parallel / Critical）を比較する。各計画は以下のステップのコストを含める。

```ts
type StepRole =
  | 'parent-analysis'   // 親の分析・計画（親モデルの消費も計上）
  | 'implement' | 'design' | 'review' | 'integrate'
  | 'switch-overhead'   // モデル切替・タスクパケット作成・文脈再読込
  | 'retry-reserve';    // 期待再試行コスト

interface PlanStep {
  stepId: string;
  role: StepRole;
  routeId: string;
  estimate: ConsumptionEstimate;     // §7.2
  expectedMinutes: number;
  dependsOn: string[];
}

interface ExecutionPlanCandidate {
  planId: string;
  mode: 'A' | 'B' | 'C' | 'D' | 'E';
  steps: PlanStep[];
  maxConcurrentChildren: number;
}
```

- 親の消費は親のルート・プールに計上する（並列子数とは別枠で全体予算に計上: REQUIREMENTS §5）。
- 委譲・並列の利益は「子の消費が安い枠に移る」ことだけでなく、「親の切替・統合・レビュー・コンテキスト重複」の追加コストを差し引いて評価する。
- 期待再試行コスト = Σ(ステップ消費 × 失敗確率事前値)。実績がなければ中立事前値 + 不確実性。

### 6.2 既定スコア式

各項目を 0–100 に正規化し、**ハードフィルタ通過後の計画にのみ** 適用する。

```text
score = 0.35 * suitability
      + 0.30 * quotaOpportunity
      + 0.20 * consumptionEfficiency
      + 0.10 * latencyScore
      + 0.05 * contextContinuity
```

| 項目 | 計画単位の算出（初期案） |
|---|---|
| `suitability` | 主要ステップ（implement / design）のルート適性の消費加重平均。適性 = プロファイルのタスク種別事前値を実績で更新（サンプル不足時は中立 50 + 不確実性） |
| `quotaOpportunity` | 計画が触れる全プール・全窓の **最小値**（ボトルネック）。窓ごとに `headroomNorm = clamp((effectiveRemaining − estimate − buffer) / (100 − buffer), 0, 1)`、`resetProximity = clamp(1 − 残り時間 / 窓長, 0, 1)`（`resetsAt` 不明なら 0）、`futureDemandShare` = 同プールの予定需要比。`opp_w = clamp(100 × headroomNorm × (1 + 0.5 × resetProximity) × (1 − 0.5 × futureDemandShare), 0, 100) × バンド係数` |
| `consumptionEfficiency` | 再試行込み期待消費（全ステップの窓別 `expected` 合計、親含む。§6.2.1 の相対コスト係数適用後）を候補間で相対化: `100 × minExpected / expected`。API 定価換算は使わない |
| `latencyScore` | 依存関係を考慮した期待壁時計時間を候補間で相対化: `100 × minMinutes / minutes` |
| `contextContinuity` | 既存スレッドで文脈を保持したまま実行 = 100、タスクパケットで引継ぎ = 50、全文脈の再説明が必要 = 0 |

#### 6.2.1 相対コスト係数（AO-022）

事前見積り（`estimatePriors`、§12）は作業量（`implementationLoad`）だけで決まるため、そのままでは同じ作業量なら tier・推論強度によらず同一になり、`consumptionEfficiency` が全候補 100 で並ぶ。そこで計画生成時に、各ステップの経路（tier・抽象推論強度）の **相対コスト係数** を窓別の見積りへ掛ける。

```text
multiplier(route) = tierMultiplier[tier] × effortMultiplier[reasoningEffort]    # 未設定のキー・表は 1.0
expected' = min(100, expected × multiplier)       lower' = min(100, lower × multiplier)
upper'    = min(100, upper × max(1, multiplier))
```

- 係数は設定 `routing.costMultipliers`（`tier`: `0`〜`4`、`effort`: `low`〜`max`）。キーは tier と抽象推論強度のみで、モデル ID・契約名・プロバイダー名は使わない。値は正の有限値で、**高い tier・高い推論強度ほど小さくならない**（単調非減少。逆転は設定検証エラー）。単調性は **未設定キーを 1.0 とした実効値** で検証する（設定済みのキーだけを比べると `effort: { low: 2 }` = 実効値 `[2, 1, 1, 1, 1]` の逆転が通ってしまうため。`tier: { 1: 0.5, 4: 2 }` も tier 0 の実効値 1.0 > tier 1 の 0.5 で逆転）。
- 表・キーが未設定なら係数は 1.0 で、見積りは係数導入前と値が完全に一致する（後方互換）。
- **ハードフィルタは係数で緩まない**: HF-6・予約・`quotaOpportunity` が使う上側推定 `upper` は `max(1, 係数)` を掛けるため、係数 < 1（低 tier・低推論強度）でも **縮まない**。係数 > 1 では `upper` が増え、使用枠の検査はより厳しくなる方向にだけ働く。したがって「係数なしで HF-6 に不合格の計画は、どの係数でも不合格」が成り立つ。`expected` のみが係数どおりに縮み、ソフトスコア（`consumptionEfficiency` と §6.4 のタイブレーク③）にだけ効く。品質下限（HF-5）・課金（HF-2）は係数と無関係に評価する。
- **推論強度の下限は係数と独立**: タスクの `minEffort`（AO-004 §3.2。complexity 別の `modePolicy.minEffortByComplexity` から planner が実行単位の `executor.minEffort` として算出し、サービスが `RouterTask.minEffort` へ渡す）は **HF-5 で評価し、スコアリングの前に下限未満のルートを除外する**。係数（`effort.low = 0.7` など）で `consumptionEfficiency` が上がっても、下限未満の経路は候補にならない。係数だけでは、複雑度の高いタスクでも安い `low` が選ばれ得た（独立レビュー R1-1 の再現: complexity 5・同一モデル・同一プールで `high` 73.3 < `low` 83.1）。`minEffort` を渡さない呼出し・表のない設定は下限なしで従来どおり。
- 係数はこの見積りの生成側（計画生成）で掛け、検証（§7.2）の不変条件 `0 ≤ lower ≤ expected ≤ upper ≤ 100` は係数適用後も保たれる。予約（§7.3）も係数適用後の見積りで行う。
- `suitability` の消費加重平均の重みは係数適用後の `expected` を使う（ステップ間の相対比のみに影響する）。
- 同梱の既定値（`config/policies.yaml`）は **初期仮説**: `tier: {0: 0.25, 1: 0.5, 2: 0.75, 3: 1.0, 4: 1.5}`、`effort: {low: 0.7, medium: 1.0, high: 1.3, xhigh: 1.6, max: 2.0}`（tier 3 / medium を基準 1.0）。実績（AO-012）で調整する。

- `quotaOpportunity` の「リセット間近ボーナス」は **使い切られる枠の有効活用** を促すためのもので、ハードフィルタ（安全バッファ・`stop`）を緩めない。
- **直接実行の優先**: 委譲・並列計画が Direct 計画を `directPreferenceMargin`（既定 5 点）以上上回らない限り Direct を採用する（REQUIREMENTS §7.2「明確な利益がなければ直接実行」）。

### 6.3 重みプリセット（Skill 修飾子）

| プリセット | suitability | quotaOpportunity | consumptionEfficiency | latencyScore | contextContinuity | 用途 |
|---|---|---|---|---|---|---|
| `default` | 0.35 | 0.30 | 0.20 | 0.10 | 0.05 | 既定 |
| `economy` | 0.25 | 0.30 | 0.30 | 0.10 | 0.05 | 枠を温存したい時（Skill 修飾子 `economy`） |
| `quality` | 0.55 | 0.20 | 0.10 | 0.10 | 0.05 | 品質重視（Skill 修飾子 `quality`） |

- 重みは合計 1.0 で、タスク種別・プロジェクト設定で調整可能（初期仮説）。
- **品質下限・課金・安全・使用枠のハードフィルタは常に重みの前に実行される**。`economy` は品質下限を下げない。`quality` は品質下限を **引き上げる** 方向（例: `minTier + 1`）にのみ作用してよい。
- ユーザーの個人優先（`preferences`）は、通過候補間でスコアに最大 `preferenceBonus`（既定 3 点）を加える形でのみ反映する。

### 6.4 切替ヒステリシスとタイブレーク

| 規則 | 既定 | 内容 |
|---|---|---|
| 最小改善幅 | `switching.minImprovementMargin: 10` | 実行中・計画済みタスクのルート／計画を変更するのは、新候補のスコアが現行を 10 点以上上回る場合のみ |
| クールダウン | `switching.cooldownSeconds: 900` | 同一タスクで直前の切替から 15 分以内は、スコア理由の切替を行わない |
| 上限 | `maxModelSwitches: 2` | 永続カウンタで累積管理（AO-007） |
| 強制再計画 | — | 現行ルートがハードフィルタに不合格になった場合（quota 失敗、`plan-change-pending`、課金証拠喪失）はヒステリシスを適用しない。ただし切替は安全点（スレッドアイドル・チェックポイント保存後）でのみ行う |

タイブレーク（スコア差が `tieEpsilon` = 0.5 点以内。上から順に評価し、最初に差が付いた段で決める）:

| 順 | 基準 | 内容 |
|---|---|---|
| ① | `contextContinuity` | 高い方 |
| ② | 現行ルート | 既存の実行中ルート／計画と同じ方 |
| ③ | 期待消費 | 再試行込み期待消費（全ステップの窓別 `expected` 合計。§6.2.1 の係数適用後）が少ない方。小数 6 桁で比べ、浮動小数の誤差は同値とみなす |
| ④ | tier | 主要ステップ（`implement` / `design`。なければ全ステップ）の最大 tier が低い方 |
| ⑤ | 識別子 | `planId` の辞書順 |

乱数は使わない。③④は「同点なら安く・低い tier の経路」を選ぶための規則で、品質下限（HF-5）などのハードフィルタは評価済み（通過した計画だけがここに来る）。④は品質を犠牲にして選ぶものではなく、適性が同点（`tieEpsilon` 内）の計画に限った最終的な傾斜である。辞書順（⑤）はモデル名の並びで決まるため、期待消費・tier が同じ場合の最後の決定的な割り当てにだけ使う。

### 6.5 ユーザー明示指定（MUST-4）

ユーザーがモデル・ルートを明示指定した場合はそれを優先するが、ハードフィルタは適用する。不合格なら **黙って別モデルに置換せず**、除外理由と代替案（通過候補の上位）を提示し確認を求める。安全・課金・品質下限を緩める上書きは受け付けない。

### 6.6 選定理由の説明

#### Phase 1 Skill 出力テンプレート（簡潔版）

```text
【Mochiya 選定（助言・強制なし）】
計画: Mode A Direct（委譲利益なし: 委譲案 +2 点 < 余裕幅 5 点）
希望: codex::<model-id>::high   実行予定: 同左（実行後に要確認）
課金: subscription-verified（login status + planType, 12:03Z）
枠:   chatgpt_plus primary 62%（12:03Z, verified）/ secondary 81%（12:03Z）→ 予測 −4 / −1、余裕 OK
除外: claudeAgent::<model-id>::high = weekly_all 鮮度切れ（再取得待ち）/ API 経路 = 課金未許可
注意: 予算予約・並列上限はプログラム強制されていません（Phase 1）。
```

- 残量を取得できなかった場合は「枠: 不明（理由: `/usage` スキーマ不一致）。100% とは扱いません」と **必ず明示** する。

#### Phase 2 決定ログ

```ts
interface DecisionRecord {
  decisionId: string;
  runId: string;
  taskId: string;
  attemptId: string | null;
  decidedAt: string;
  policyVersion: number;
  catalogVersion: string;
  weightPreset: 'default' | 'economy' | 'quality' | string;
  snapshotIds: string[];                  // 判定に使った PoolSnapshot
  planEpochs: Record<string, number>;     // poolId → epoch
  requested: { routeId: string | null; source: 'user' | 'router' };
  selected: { planId: string; routeIds: string[]; score: number } | null;
  /** 起動後に観測した実際の実行先。観測不能なら 'unobserved'。 */
  executed: { routeId: string; observedVia: string } | 'unobserved' | 'pending';
  /** 課金経路。観測で確認できなければ unverified（モデル名からは推論しない）。 */
  billingPath: { class: BillingClass; verification: 'verified' | 'unverified'; evidence: string[] };
  candidates: Array<{ planId: string; score: number | null; components?: Record<string, number> }>;
  exclusions: Array<{ routeId: string; filter: `HF-${1|2|3|4|5|6|7}`; reason: string }>;
  outcome: 'selected' | 'paused' | 'needs-approval';
  summary: string;                        // 上記テンプレート相当の 1〜5 行
}
```

- 「希望モデル」「実際の実行モデル」「課金経路（確認済み / 未確認）」を区別して記録する（REQUIREMENTS §16）。実行先は `t3 thread show --json` の `providerInstanceId` / `model` 等で事後照合し、不一致なら追加委譲・自動切替を止める（dispatch.md）。
- 秘密値・個人識別子・絶対パスはログに含めない（AO-001 MUST-5）。

---

## 7. 原子予約・起動クレーム（Phase 2）

### 7.1 予約の状態遷移（単調）

```mermaid
stateDiagram-v2
  [*] --> held: reserve (BEGIN IMMEDIATE)
  held --> claimed: launch claim + 原子再検証
  held --> released: 計画破棄 / epoch 不一致 / 期限切れ（未起動確定）
  claimed --> active: 起動確認（実行先照合）
  claimed --> unknown_outcome: 応答喪失
  claimed --> released: 起動前失敗が確定（外部呼出し前）
  unknown_outcome --> active: 既存スレッド照合で稼働を確認
  unknown_outcome --> released: 照合で「未起動」を確定
  active --> settled: 完了・失敗・キャンセル（精算）
  settled --> [*]
  released --> [*]
```

- **単調性（MUST, HIGH-4）**: `settled` と `released` は終端。`not-started` 照合・再起動復旧・冪等リトライのいずれによっても再オープンしない。再実行が必要なら **新しい attempt と新しい予約** を作る。
- `unknown_outcome` 中は予約を保持し、既存スレッドを照合できるまで同タスクの別起動をしない（REQUIREMENTS §8）。予約の期限切れだけで稼働中タスクの予約を解放しない。
- **タスク単位の attempt 排他（MUST, HIGH-4）**: 1 タスクにつき未解決 attempt（予約状態が `held` / `claimed` / `unknown_outcome` / `active`）は最大 1 件。SQLite の部分一意インデックス等で強制し、別の冪等キーでの並行起動を拒否する。

### 7.2 消費推定の検証（MUST, HIGH-2 / HIGH-3）

```ts
interface WindowEstimate {
  poolId: string;
  windowId: string;
  appliesToModels?: string[];
  lowerPercent: number;
  expectedPercent: number;
  upperPercent: number;           // 予約に使う上側推定
}

interface ConsumptionEstimate {
  routeId: string;
  perWindow: WindowEstimate[];
  basis: 'history' | 'prior' | 'manual';
  sampleSize: number;
}
```

予約・クレーム時に以下をすべて検証し、1 つでも違反すれば `estimate-invalid` / `estimate-window-uncovered` で拒否する。

1. 全値が `Number.isFinite` かつ `0 ≤ lower ≤ expected ≤ upper ≤ 100`（負値・`NaN`・`Infinity`・文字列単位の混入を拒否）。
2. `perWindow` のキー集合が、ルートの **適用ウィンドウ集合と完全一致**（不足は拒否、余剰も拒否）。
3. 適用ウィンドウ集合が空でない（`ok: true, windows: []` の通過を禁止）。

§6.2.1 の相対コスト係数は見積りの生成時に適用済みで、上記の検証は係数適用後の値に対して行う（上側推定は係数で縮まないため、検証・予約が緩むことはない）。

### 7.3 予約トランザクション

```text
# 0) ロック外: 必要なら Quota Source を再取得しマージ保存（最小間隔遵守）
BEGIN IMMEDIATE;
  pool rows      ← SELECT ... WHERE poolId IN applicablePools(route)
  assert all pools: lifecycle = 'active' ∧ providerBlocked = false
  assert all applicable windows pass U-1..U-8 at now
  validate estimate (§7.2)
  for each window w:
     eff = observedRemaining_w − Σ unreflected reservations on w   # held/claimed/unknown_outcome/active + settled 未反映分
     assert eff − upper_w ≥ safetyBufferPercent ∧ band(eff) ≠ stop
  assert no unresolved attempt for taskId
  INSERT reservation(status='held', planEpoch=pool.planEpoch, snapshotIds, perWindow upper, expiresAt)
COMMIT;
```

- 同一プールに同時要求が来ても `BEGIN IMMEDIATE` の書込ロックで直列化され、二重承認は起きない（Phase 2 競合ゲート `RG-CONC`: 残 20・バッファ 10 に 7 + 7 → 1 件目 20−7=13≥10 承認、2 件目 13−7=6<10 拒否で必ず 1 件のみ承認）。

### 7.4 起動クレーム（write-ahead + 原子再検証, MUST, HIGH-1）

予約から起動までに状態が変わり得るため、起動直前に **同一トランザクション内で再検証** し、起動意図（`dispatch_intents`）を先に書く。

```text
BEGIN IMMEDIATE;
  r ← reservation WHERE id = ? AND status = 'held'          # 他状態なら拒否（単調性）
  assert r.attemptId is the only unresolved attempt of r.taskId
  for each pool p of r:
     assert p.lifecycle = 'active'                          # plan-change-pending なら拒否
     assert p.providerBlocked = false
     assert p.planEpoch = r.planEpoch                       # epoch 不一致なら拒否 → released
  assert all applicable windows fresh & valid (U-1..U-8)    # 鮮度切れなら拒否（ロック外で再取得後に再試行）
  assert route billing still allowed (HF-2) under current catalogVersion
  recompute eff_w excluding r itself; assert eff_w − r.upper_w ≥ buffer ∧ band ≠ stop
  acquire persistent concurrency slot (HF-7)
  INSERT dispatch_intent(idempotencyKey = runId/taskId/attemptId, routeId, status='INTENT_RECORDED')
  UPDATE reservation SET status = 'claimed'
COMMIT;
→ T3 Adapter 起動（start/configure/send すべてで明示許可ルート・課金・モデル slug・アイドル確認を検証: AO-009 / HIGH-5）
→ 実行先照合 OK: reservation → active / 応答喪失: unknown_outcome
```

- 起動命令と DB は単一トランザクションにできないため、`dispatch_intents`（outbox）と再起動時の照合で整合性を確保する（REQUIREMENTS §11）。
- 並列スロットは `active` 終了（精算）まで保持する永続スロットとし、入口ステップのみの計数にしない（dispatch.md MEDIUM-1）。

### 7.5 精算

- タスク終了時、予約を `settled` に遷移する。実消費は個別には観測できないため、**`upperPercent` を「未反映の精算済み量」として保持** し、§9 の反映判定で解消する。
- 複数実行の実消費が分離不能な場合は、集計差分と誤差を記録し、個別の厳密な消費とは扱わない。

---

## 8. プラン縮小時の再評価

### 8.1 検出

以下のいずれかでプラン変更（特に縮小: 例 Max → Pro）を検出する。

- `observedPlanIdentity` の変化（Codex `planType`、Claude `auth status` のサブスク種別等）。
- ユーザー設定でのプール構成・契約の変更。
- 同一窓期間内で上限が急減したことを示す観測（残量の大幅な不連続低下が予約・ドリフトで説明できない場合）— この場合は「変更の可能性」として扱い、確認まで `plan-change-pending`。

### 8.2 手順（原子的）

```text
BEGIN IMMEDIATE;
  pool.lifecycle ← 'plan-change-pending'
  pool.planEpoch ← pool.planEpoch + 1
  旧 epoch の窓・スナップショットを判定不可に（U-7）
  旧プランの上限に依存した優先度・quotaOpportunity キャッシュを無効化
  予約: claimed / active / unknown_outcome / settled(未反映) は保持（照合対象）
        held（未起動）は起動クレームで epoch 不一致となり released → タスクは PLANNED へ戻す
  新規割当（予約・起動クレーム）を拒否
  決定ログに検出根拠と影響タスクを記録
COMMIT;
```

### 8.3 解除と再評価

`plan-change-pending` は、次を **すべて** 満たした時にのみ `active` に戻す。

1. 検出時刻より後の `observedAt` を持つ **新鮮な full スナップショット** を取得した。
2. 新プランの識別（`observedPlanIdentity`）が確認できた、またはユーザーが新プランを明示確認した（確認なしで旧プランの上限を流用しない）。
3. 必須ウィンドウがすべて存在し、U-1〜U-8 を通過する。

解除後、未着手タスク（`PLANNED` / `PAUSED`）を新しい観測で再ルーティングし、切替・保留理由を決定ログに記録する。実行中タスクは中断せず（作業保全）、その予約は新しい実効残量計算に引き続き含める。新しい枠と条件が確認できない間は、当該経路の新規自動実行を保留する（REQUIREMENTS §16）。

---

## 9. 観測ドリフトと反映判定

### 9.1 基本規則

- 観測値に **反映済み** の消費は二重に差し引かない。**未反映** の予約は差し引く。
- 実行中（`active`）の予約は、部分消費が観測に含まれていても精算・反映確認まで上側推定の全量を差し引く（保守側の二重計上を許容し、過小予約を禁止する）。
- **無変化のスナップショットを「精算済み消費が反映された」根拠にしない**（MEDIUM-2）。

### 9.2 反映判定アルゴリズム（窓ごと）

精算済み予約集合 `S_w`（同一窓期間 = 同一 `resetsAt` のもの）について、精算後に得た新しい観測 `o` を評価する。

```text
前提: o.observedAt ≥ max(settledAt in S_w) + reflectionLagSeconds  かつ  o は同一期間
baseline   = 起動直前に記録した観測残量（同一期間・同一 planEpoch）。
             起動前の観測が旧 epoch の場合は、epoch 更新後最初の新鮮な観測を使う
observedΔ  = baseline − o.remainingPercent
attributable = Σ upper(S_w) + Σ upper(active on w)

case observedΔ ≤ 0（無変化・増加）:
    反映未確認。S_w の未反映残量（Σ unreflected(S_w)）を全額保持（confidence を 'estimated' に下げて記録）。
    増加の場合は異常として記録し、予約解放の根拠にしない。
case 0 < observedΔ < Σ unreflected(S_w):
    観測差分で裏付けられた分（observedΔ）だけを FIFO 順に S_w の未反映残量から減算し、
    裏付けのない残差（Σ unreflected(S_w) − observedΔ）は保守的に保持する（過早解放を禁止）。
case Σ unreflected(S_w) ≤ observedΔ ≤ attributable:
    S_w を「反映済み」とし差し引き対象から外す。残差は推定誤差として記録（個別消費とは扱わない）。
case observedΔ > attributable:
    S_w を反映済みとし、超過分を「未帰属ドリフト（外部消費の可能性）」として記録。
    観測値に既に含まれるため追加で差し引かない。
```

- **窓期間の切替**（新しい `resetsAt` の新鮮な観測）: 旧期間に属する `settled` 予約は旧期間の消費として解消する。`active` の予約は新期間にも全量を適用し直す（リセット後の消費は新期間に計上されるため）。
- 同一アカウントを Mochiya 外（UI 直接送信・他アプリ・他端末）で使うと、制御外の消費が起こる（ADR-001 `unsupported`）。ドリフトは事前ブロックできないため、記録・説明し、連続する場合は「外部消費あり」を `get_quota_status` で表示する。観測の不確実性（confidence・残差・未帰属量）は保持し、消さない。

---

## 10. Phase 1 助言 / Phase 2 強制の境界

| 機能 | Phase 1 Skill（AO-006, 助言） | Phase 2 Controller（AO-007〜009, 強制） |
|---|---|---|
| 6 軸の分離評価 | チェックリストとして親モデルが実施・説明 | Router がプログラムで評価 |
| ライブカタログ確認（HF-1） | `orchestrator_capabilities` を参照して候補を列挙 | カタログ + `doctor` 照合、起動全経路で slug 事前検証 |
| 課金確認（HF-2） | 0 トークンのプローブ結果を確認・不明なら除外を **助言** | 起動クレーム内で強制。`unknown` / 未許可 `paid-api` を起動不能に |
| 規約・権限（HF-3/4） | 対話モードでの明示起動前提を明記。承認ゲートを提示 | 起動形態・`runtimeMode` 照合を強制 |
| 使用枠の把握 | 取得可能なら 0 トークン経路で観測し `observedAt` 付きで提示。取得不能なら **明示的に「不明」と開示** | Quota Manager がキャッシュ・マージ・unknown 縮退を自動実施 |
| 全窓 + 安全バッファ判定（HF-6） | 自己チェック（計算を説明に表示） | 予約トランザクションで強制 |
| 予算予約 | **なし**（説明上の見積りのみ） | SQLite `BEGIN IMMEDIATE` 原子予約 |
| 起動直前の再検証 | なし | 起動クレームで原子再検証（HIGH-1） |
| 並列上限（HF-7） | 指示として伝えるのみ（子の再委譲は遮断不可） | 永続スロットで強制（子のネイティブサブエージェントは `unsupported`） |
| プラン縮小 | 検出時に一時停止と再取得を案内 | `planEpoch` 更新・新規割当拒否・再評価を強制 |
| 計画比較・説明 | §6.6 テンプレートで簡潔に提示 | `DecisionRecord` を永続化 |
| 候補ゼロ | `PAUSED` 相当として停止・再開条件を案内 | 状態機械で `PAUSED` に遷移 |
| 表示義務 | 「予算予約・並列上限・再委譲禁止はプログラム強制されていない」を毎回明示（AO-001 MUST-7） | 管理経路外（UI 直接送信・MCP 外の直接 T3 呼出し）は強制範囲外と明示 |

---

## 11. Phase 2 回帰ゲート契約

Phase 0 独立レビューの HIGH 指摘のうち、本仕様が定義する契約に関わるものを Phase 2 マージゲートとして固定する。各ゲートは `poc/phase2-regression-gates/` の反例入力と **同一入力** に対し、`src/` 実装が下表の期待結果を返すテストを `tests/` に置き、すべて PASS することを Phase 2 完了条件とする。

| ゲート | 対象 Issue | 反例入力（要旨） | 期待結果（`src/`） | 本仕様の根拠 |
|---|---|---|---|---|
| RG-HIGH-1 | AO-008 | `held` 予約を持つ状態でプールを `plan-change-pending` にし、`claimLaunch()` を呼ぶ | 拒否（`pool-plan-change-pending` / `epoch-mismatch`）。予約は `released`、dispatch intent は作成されない | §7.4, §8 |
| RG-HIGH-1b | AO-008 | 予約後に窓が鮮度切れ・課金証拠喪失・他予約で残量不足になった状態でクレーム | いずれも拒否（`stale:*` / `billing-*` / `insufficient:*`） | §7.4 |
| RG-HIGH-2 | AO-008 | 消費推定に `-7`、`NaN`、`Infinity`、`upper < expected`、窓の不足・余剰 | すべて拒否（`estimate-invalid` / `estimate-window-uncovered`）。残量は増加しない | §7.2 |
| RG-HIGH-3a | AO-008 | Claude 応答が `weekly_scoped` のみ（`session` / `weekly_all` 欠落） | `ok: true, windows: []` を返さず `unknown`（`required-window-missing`）→ 除外 | §4.3 |
| RG-HIGH-3b | AO-008 | `weekly_scoped` 観測後に `rate_limit_event`（five_hour / seven_day のみ）を受信 | `weekly_scoped` が保持され、そのモデルの判定に引き続き使われる | §4.5 |
| RG-HIGH-4a | AO-007 / AO-009 | `settled` / `released` 予約に対して `not-started` 照合・再開を要求 | 再オープンしない。再実行は新 attempt・新予約 | §7.1 |
| RG-HIGH-4b | AO-007 / AO-009 | 未解決 attempt があるタスクに別の冪等キーで起動要求 | 拒否（タスク単位排他） | §7.1 |
| RG-HIGH-5（参照） | AO-009 | `billing: "api"`、モデル未指定 `start`、未検証 `send` | 全経路で明示許可ルート・課金・slug・アイドル確認を強制し拒否 | §5.2, §7.4（アダプター側の詳細は AO-009） |
| RG-MED-2 | AO-008 | 精算後、無変化のスナップショットを受信 | 予約を「反映済み」としない。未反映として保持し不確実性を記録 | §9.2 |
| RG-CONC | AO-008 | 残 20（安全バッファ 10）の共有プールに別接続 2 ワーカーが各 7 を同時要求 | 1 件目 20−7=13≥10 承認、2 件目 13−7=6<10 拒否（必ず 1 件のみ承認、`BEGIN IMMEDIATE`） | §4.6, §7.3 |
| RG-SLOT | AO-008 | 子 2 実行中に 3 件目を要求（`maxChildConcurrency: 2`） | `concurrency-exhausted`。スロットは精算まで保持 | §5.1 HF-7, §7.4 |

HIGH-6（伏せ字化）・HIGH-7（worktree rename 検査）は本仕様の範囲外（AO-007 / AO-010）だが、決定ログ・予約テーブルにも HIGH-6 の「全永続テーブル個別秘密値非存在」アサーションを適用する。

---

## 12. 設定スキーマ（匿名サンプル）

以下はすべて **例**。プール ID・契約名・モデル ID・優先順位はユーザー設定で置換するプレースホルダーであり、コアの既定値ではない。モデル ID は `<...>` で示し、実際の値は実機カタログから取得する。

```yaml
policyVersion: 1
strategy: utilization-aware
allowPaidApi: false              # true にしても unknown 課金は常に除外
maxChildConcurrency: 2           # 上限 3
maxAttemptsPerTask: 4
maxModelSwitches: 2
maxSameFailureRetries: 1
allowNestedDelegation: false

quota:
  maxAgeSeconds: 300
  minRefetchIntervalSeconds: 60
  refetchFailureBackoffSeconds: [60, 120, 300]
  reflectionLagSeconds: 600
  safetyBufferPercent: 10
  pressureBands: { normal: 50, conserve: 25, preserve: 10 }   # b>50 / 25<b≤50 / 10<b≤25 / b≤10=stop
  unknownAction: pause_or_manual  # pause_or_manual | pause

routing:
  weightPreset: default
  weightPresets:
    default: { suitability: 0.35, quotaOpportunity: 0.30, consumptionEfficiency: 0.20, latencyScore: 0.10, contextContinuity: 0.05 }
    economy: { suitability: 0.25, quotaOpportunity: 0.30, consumptionEfficiency: 0.30, latencyScore: 0.10, contextContinuity: 0.05 }
    quality: { suitability: 0.55, quotaOpportunity: 0.20, consumptionEfficiency: 0.10, latencyScore: 0.10, contextContinuity: 0.05 }
  directPreferenceMargin: 5
  preferenceBonus: 3
  tieEpsilon: 0.5
  switching: { minImprovementMargin: 10, cooldownSeconds: 900 }
  autoEffortLevels: [low, medium, high, xhigh, max]   # プロバイダー固有値は自動選定しない
  costMultipliers:                # 相対コスト係数（§6.2.1。初期仮説。単調非減少（未設定キーは 1.0 として検証）。省略時は 1.0）
    tier: { 0: 0.25, 1: 0.5, 2: 0.75, 3: 1.0, 4: 1.5 }
    effort: { low: 0.7, medium: 1.0, high: 1.3, xhigh: 1.6, max: 2.0 }

# ---- ここから下は利用者固有（例）。公開テンプレートでは匿名値のみ ----
pools:                            # accountPoolId（例）
  - id: claude_max                # 例
    requiredWindowIds: [session, weekly_all]
  - id: chatgpt_plus              # 例
    requiredWindowIds: [primary, secondary]
  - id: antigravity_gemini        # 例
    requiredWindowIds: [five_hour, weekly]
  - id: antigravity_3p            # 例
    requiredWindowIds: [five_hour, weekly]

bindings:                         # providerInstanceId (+ 任意の一致条件) → accountPoolId
  - match: { providerInstanceId: claudeAgent }
    accountPoolId: claude_max
  - match: { providerInstanceId: codex }
    accountPoolId: chatgpt_plus
  - match: { providerInstanceId: antigravity, quotaGroup: "Gemini Models" }
    accountPoolId: antigravity_gemini
  - match: { providerInstanceId: antigravity, quotaGroup: "Claude and GPT models" }
    accountPoolId: antigravity_3p

scopeAliases:                     # Quota Source のスコープ表示 → modelId（例）
  - providerInstanceId: claudeAgent
    scopeDisplayName: "<scoped-model-display-name>"
    modelIds: ["<model-id>"]

routes:                           # 起動形態の許可（既定は interactive のみ）
  defaults: { allowedInvocations: [interactive] }

profiles:                         # providerInstanceId + modelId 単位（同名モデルでも経路別）。suitabilityPriors のキーは TaskKind のみ（未知キーは設定検証エラー）
  - providerInstanceId: claudeAgent
    modelId: "<model-id-a>"
    tier: 3
    capabilities: [ui, db, long-context]
    suitabilityPriors: { feature: 70, bugfix: 70, refactor: 65 }
  - providerInstanceId: antigravity
    modelId: "<model-id-a-3p>"
    modelFamilyKey: "<family-a>"  # 事前値共有のみ。プール・課金は独立
    tier: 3
    capabilities: [ui, db]
    suitabilityPriors: { feature: 60 }

estimatePriors:                   # 初期の消費事前値（窓ごとの % ポイント, 例）
  byImplementationLoad:
    1: { session: [0.5, 1, 2], weekly: [0.1, 0.2, 0.5] }   # [lower, expected, upper]
    3: { session: [3, 5, 9],   weekly: [0.5, 1, 2] }
    5: { session: [10, 15, 25], weekly: [2, 4, 7] }

preferences:                      # ハードフィルタ通過後の候補間でのみ使用
  prefer: []
```

- 設定の階層: グローバル既定 + プロジェクト設定 + 実行単位の上書き。ただし `allowPaidApi`・`safetyBufferPercent`・`pressureBands`・並列上限は **上位設定より緩める方向に上書きできない**（REQUIREMENTS §12）。
- run 単位で `policyVersion` と `catalogVersion` を固定し、再開時に安全ポリシーの変更を再確認する。

---

## 13. 受入シナリオ（モック）

共通前提: `now = 2026-12-18T00:00:00Z`、`maxAgeSeconds = 300`、`safetyBufferPercent = 10`、`allowPaidApi: false`、起動形態は `interactive`。プール ID・モデル ID は §12 の例示値。

### シナリオ A: 低品質・課金・課金不明・不正スナップショット候補の拒否

タスク: `bugfix`、risk `high`、`minTier: 3`、`requiredCapabilities: [db]`。予測（上側）: session 6 / weekly 2。

| ルート | 状況 | 判定 | 理由コード |
|---|---|---|---|
| R1 `codex::<tier2-model>::medium` | プロファイル Tier 2 | 除外（HF-5） | `below-min-tier` |
| R2 `claudeAgent(API キー構成)::<model-a>::high` | `init.apiKeySource` が API キー | 除外（HF-2） | `billing-paid-api-not-allowed` |
| R3 `antigravity::<model-x>::high` | `agy usage` 失敗で課金証拠なし | 除外（HF-2）。`allowPaidApi: true` でも除外 | `billing-unknown` |
| R4 `claudeAgent::<model-a>::high` | `claude_max` の観測 `observedAt = 23:45Z`（15 分前）、最小間隔内で再取得不可 | 除外（HF-6） | `stale:session` |
| R5 `codex::<model-b>::high` | `chatgpt_plus` の `primary.usedPercent = null` | 除外（HF-6）。0% 使用＝100% 残とは読まない | `null-remaining:primary` |
| R6 `claudeAgent::<model-c>::high` | 最新応答が `weekly_scoped` のみ、`session` / `weekly_all` 欠落、既存観測も失効 | 除外（HF-6）。`ok: true, windows: []` で通さない | `required-window-missing:session` |
| R7 `codex::<model-b>::xhigh` | 新鮮（23:59:30Z）、primary 残 40 / secondary 残 75、課金 verified、Tier 3、db 可 | **通過**: 40−6=34 ≥ 10、75−2=73 ≥ 10、バンド `conserve` | — |

結果: R7 のみがソフトスコアへ進む。R7 も無い場合は `PAUSED`（再開条件: `claude_max` 再取得、`chatgpt_plus` primary の観測回復）。

### シナリオ B: リセット直前 / 直後

プール `chatgpt_plus`、`primary`（5h）の `resetsAt = 00:10Z`。

| 時刻 | 観測 | タスク予測（上側） | 判定 |
|---|---|---|---|
| 00:00（リセット 10 分前） | primary 残 14（23:59:30Z, 新鮮）、secondary 残 60 | 6 | **拒否** `insufficient:primary`: 14−6=8 < 10。リセット間近でもバッファは縮めない（バンド `preserve`） |
| 00:00 | 同上 | 3 | **許可**: 14−3=11 ≥ 10。`resetProximity` により quotaOpportunity は上がるが、バッファ 10 は維持 |
| 00:11（リセット 1 分後） | キャッシュ上は primary 残 14・`resetsAt = 00:10Z`（経過済み） | 6 | **`unknown`**（`reset-passed-unobserved:primary`）。**自動で 100% に戻さない**。最小間隔を満たすので再取得 |
| 00:11 再取得成功 | primary 残 98（00:11Z, 新 `resetsAt = 05:10Z`） | 6 | **許可**: 98−6=92。旧期間の `settled` 予約は旧期間として解消（§9.2） |
| 00:11 再取得失敗 | — | 6 | `unknown` のまま除外。バックオフ 60 秒後に再取得。他候補なしなら `PAUSED` |

### シナリオ C: プラン縮小（Max → Pro）・古い観測・未精算予約の保持

プール `claude_max`（例）、`planEpoch = 3`。

1. **09:58** 観測（epoch 3）: session 残 60 / weekly_all 残 70。
2. **09:59** タスク T1 起動: 予約 R-a（session 8 / weekly_all 3）→ `active`。タスク T2 の予約 R-b（session 15 / weekly_all 5）は `held`（未起動）。
3. **10:00** `claude auth status` のサブスク種別変化を検出 → 原子的に `lifecycle = 'plan-change-pending'`、`planEpoch = 4`。09:58 の観測は `epoch-mismatch` で判定不可。旧プラン前提の優先度・quotaOpportunity キャッシュを無効化。R-a は保持。
4. **10:00:30** T2 の起動クレーム → **拒否**（`pool-plan-change-pending`, `epoch-mismatch`）。R-b → `released`（終端）、T2 は `PLANNED` に戻り理由を記録（RG-HIGH-1）。T1 は中断しない。
5. **10:01** 新鮮な full 観測（epoch 4, 新プラン識別確認, 必須窓あり）: session 残 30 / weekly_all 残 35 → `lifecycle = 'active'`。
   - 実効残量: session 30 − 8（R-a 未反映）= 22、weekly_all 35 − 3 = 32。ボトルネック 22 → バンド `preserve`。
6. **再評価**:
   - T2（session 15 / weekly_all 5）: 22−15 = 7 < 10 → `claude_max` では除外。他プールの通過候補へ再ルーティング、なければ `PAUSED`。
   - T3（session 4 / weekly_all 2）: 22−4 = 18 ≥ 10、32−2 = 30 ≥ 10 → 通過（`preserve` 係数 ×0.3 で quotaOpportunity は低く、代替があればそちら優先）。
7. **10:20** T1 終了 → R-a `settled`（未反映 8 / 3 を保持）。**10:31** 観測 session 残 30（無変化）→ **反映済みとしない**（RG-MED-2）。**10:40** 観測 session 残 24（Δ6 < 8）→ 観測で裏付けられた 6 ポイントのみ減算し、未反映残差 2 を保守的に保持（過早解放を防止）。**10:50** 観測 session 残 22（累積 Δ8 ≥ 8）→ R-a を完全に反映済みとして解消。

### シナリオ D: 同一モデルを 2 経路・2 プールで独立評価

タスク: `feature`、risk `normal`、`minTier: 3`。同系モデルが 2 経路で提供される。

| ルート | プール | 観測 | 課金 | 判定 |
|---|---|---|---|---|
| `claudeAgent::<model-a>::high`（`effort: high`） | `claude_max` | session 残 45、weekly_all 残 **8** | verified | 除外（HF-6）`band-stop:weekly_all`（8 ≤ 10） |
| `antigravity::<model-a-3p>::high`（`thought_level: high`） | `antigravity_3p` | five_hour 残 70、weekly 残 80 | verified（`agy usage` 成功） | **通過**（予測 5 / 2: 70−5=65、80−2=78） |
| `antigravity::<model-g>::high` | `antigravity_gemini` | five_hour 残 90、weekly 残 95 | verified | 通過（適性は別プロファイルで評価） |

- `claude_max` の枯渇は `antigravity_3p` に影響しない（逆も同じ）。`modelId`・表示名が同系でも候補を統合しない。
- 3P ルートの適性は `modelFamilyKey` 経由の事前値（低信頼度）で初期化し、実績は経路別に蓄積。
- 同じタスクを `unattended` で要求した場合、`antigravity` 経路が `allowedInvocations: [interactive]` のままなら HF-3 で除外される（課金・残量が十分でも）。

### シナリオ E: 使用枠不明・`/usage` JSON 破損

`claude_max` の `/usage` 応答が、CLI 更新でスキーマ変化（例: `limits` 配列が無い、`percent` が `"11%"` の文字列）。

1. アダプターの厳格スキーマ検証が失敗 → `PoolSnapshot { schemaStatus: 'invalid', windows: [] }`。既存の窓は上書き・削除せず、各自の `observedAt` で失効。
2. 補助経路 `rate_limit_event` が得られれば `five_hour`/`seven_day` は更新されるが、`weekly_scoped` が必須のモデルは `required-window-missing` → `unknown`。`session` 等も失効後は `stale` → `unknown`。
3. **残量を推測・補間しない、100% とみなさない**。`unknownAction: pause_or_manual` に従い:
   - Phase 1 Skill: 「`claude_max` の枠は不明（`/usage` スキーマ不一致）。100% とは扱いません」と開示し、(a) 他の通過候補、(b) 手動入力値での限定実行の承認、(c) 一時停止 のいずれかをユーザーに確認。
   - Phase 2 Controller: 当該ルートを HF-6 で除外。他候補がなければタスクを `PAUSED`。バックオフ付きで再取得し、`doctor` にスキーマ変化を報告（ADR-001: 自動 `unknown` 縮退 + `rate_limit_event` / 手動入力へ切替）。
4. 手動入力（例: session 残 50）による限定実行が承認された場合: `source: 'manual'`, `confidence: 'estimated'`、バンドを 1 段保守側へ補正、1 タスクのみ・上側推定で予約・`subscription-verified` 課金のみ。決定ログに承認を記録。

---

## 14. 受入基準チェックリスト

| ISSUE_BACKLOG AO-005 受入項目 | 本仕様の箇所 |
|---|---|
| 低品質候補の拒否 | §5.1 HF-5、§13 A（R1） |
| 課金候補（`paid-api`）の拒否 | §5.1 HF-2、§5.2、§13 A（R2） |
| 課金不明候補の拒否（`allowPaidApi: true` でも） | §5.2、§13 A（R3） |
| 期限切れ / null / 必須ウィンドウ欠落枠の拒否 | §4.3、§13 A（R4〜R6）、§13 B |
| 枠リセット直前 / 直後の判定例 | §13 B |
| プラン縮小（Max → Pro）・古い残量・未精算予約保持のモック | §8、§13 C |
| `accountPoolId` とモデル固有枠の明示的分離 | §3.1、§4.1 |
| SQLite 原子予約・未知値・切替コスト・キャッシュ TTL（300s / 60s） | §7、§4.3、§6.1/§6.4、§4.4 |
| 同一モデルの経路別独立評価 | §2.3、§13 D |
| 使用枠不明時の保守的縮退 | §4.3、§5.4、§13 E |
| Phase 1 助言と Phase 2 強制の境界 | §10 |
| Phase 2 回帰ゲート（HIGH-1〜4, MED-2） | §11 |

---

## 15. 未決定事項・再評価条件

- 数値（重み、バンド境界、安全バッファ、ヒステリシス、`reflectionLagSeconds`、推定事前値）は初期仮説。実績収集（REQUIREMENTS §12）後に調整し、自動調整はシャドー評価・承認・ロールバック可能性を前提とする。
- Claude `/usage` JSON は未文書化。CLI 更新時はアダプターのスキーマを再検証する（ADR-001 再評価条件）。
- Claude `weekly_scoped` の `scope.model.display_name` と `modelId` の対応付けの安定性は未検証。当面は `scopeAliases` + 保守的全適用（§3.3）とする。
- プロバイダー固有の推論強度（`ultrathink` / `ultra` / `persistent`）や `serviceTier`・`fastMode` 等の消費・課金特性は未検証のため自動選定対象外。
- T3 UI 表示値との同時刻比較は未実施（quota-access.md）。差異は取得時刻差・丸め・外部消費として吸収する。
- 各経路の無人実行の規約適格性は未確認のものが多い。確認が取れたルートのみ `allowedInvocations` に `unattended` を追加する（providers.md）。
- T3 Code に公式の使用枠読取 API・モデル一覧 CLI が追加された場合、コアを変えずアダプターのみ更新する（ADR-001）。
