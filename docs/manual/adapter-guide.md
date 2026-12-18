# 他基盤アダプター追加ガイド（T3 Code 以外のランナー・使用量取得経路）

Mochiya のコア（ルーター・使用量予約・状態機械・永続化）は、**ポート（インターフェース）にだけ依存**し、T3 Code・各社 CLI・SQLite の具体型を知りません。T3 Code 以外のエージェント実行基盤（別のオープンなランナー、社内ランナー等）や、新しい使用量の取得経路を追加するには、ポートを実装するアダプターを `src/adapters/<名前>/` に足します（AO-014 / [Issue #14](https://github.com/N0ntar0/Mochiya/issues/14)、[ADR-001](../adr/001-t3-integration.md)）。

> このガイドは設計と安全上の不変条件を示す**手引き**です。アダプターを実際に「実行時構成へ接続」するには、`--live` の組み立て（`src/cli/live-runtime.ts`）への追加が必要で、**新しい Issue として仕様・受入条件・独立レビューを経て**行ってください。無人実行が許されるかの確認がとれていない経路は、既定で無効のままにします（[§6](#6-利用規約認証無人実行の確認未確認は既定で無効)）。

---

## 1. 全体像

```
                      ┌───────────── core（バックエンド中立） ─────────────┐
 plan / run / MCP ──▶ │ router / quota reservation / state machine / storage │
                      └───────┬────────────────────┬─────────────────────┘
                              │ AgentRunner        │ QuotaSource   （src/core/contracts/ports.ts）
                  ┌───────────▼───────┐   ┌────────▼─────────────┐
                  │ adapters/<名前>/   │   │ adapters/<名前>/      │
                  │  あなたのランナー   │   │  あなたの使用量取得    │
                  └────────────────────┘   └──────────────────────┘
                     BinaryResolver / ProcessRunner（adapters/platform/。外部プロセスは必ずここ経由）
```

| ポート（`src/core/contracts/ports.ts`） | 役割 | 既存の実装例 |
|---|---|---|
| `AgentRunner` | 子（エージェント）を起動し、冪等キーで照合し、取消す | `src/adapters/t3/thread-adapter.ts`（`T3AgentRunner`） |
| `QuotaSource` | 0 トークンで使用量スナップショットを取得・正規化する | `src/adapters/{claude,codex,antigravity}/quota-source.ts` |
| `BinaryResolver` | 実行ファイル（`t3` 等）を OS ごとの規則で解決する | `src/adapters/platform/binary-resolver.ts` |
| `ProcessRunner` | シェルを介さずに外部プロセスを起動する（タイムアウト・出力上限付き） | `src/adapters/platform/process-runner.ts` |
| `Storage` / `QuotaStorage` | 永続化（SQLite アダプターが実装済み。通常は触らない） | `src/storage/` |

アダプターは**コアの内側へ依存してはいけません**（`src/core/**` から `src/adapters/**` を import しない。コアに契約名・モデル ID・特定ランナーの名前を埋め込まない）。

---

## 2. 守るべき安全上の不変条件

[AO-001（設計原則）](../specs/AO-001-design-principles.md)の MUST を、アダプターの実装義務に置き換えたものです。**これらを破るアダプターは受け入れません。**

| # | 不変条件（元 MUST） | アダプターで守ること |
|---|---|---|
| 1 | 不明は保守的に（MUST-1/2） | 使用量・課金・実行先が取れなければ「不明」を返す。**不明を残量 100%・契約内課金とみなさない**。失敗時は `schemaStatus: 'invalid'` / 空の窓のスナップショットを返し、既存の観測を消さない。値のクランプ・補間をしない。課金区分は `BillingEvidence`（`subscription-verified` / `paid-api` / `unknown`）で返し、確認できなければ `unknown`（自動委譲されない） |
| 2 | 実行先の照合（RG-HIGH-5） | `launch` の前に要求ルート（`providerInstanceId` / `modelId` / 推論強度）を自分のカタログと照合し、不一致なら**起動せずに**拒否する。起動後も実際の実行先を観測し、`observedRoute` / `routeCheck` で返す（観測できなければ `unobserved`。一致とみなさない） |
| 3 | 事前拒否と応答喪失（RG-HIGH） | 外部起動より前の確定拒否だけ、`preLaunchRejected: true` のエラーにする（既定は `false` ＝ fail-closed）。起動後に応答が失われたら例外で再起動せず、冪等キーのハッシュで `lookup` して結果を確定する（二重起動を避ける） |
| 4 | 権限モード（MUST-4） | 要求された `runtimeMode` を保証できない経路は起動前に拒否する。起動後に観測した権限モードが要求・上限を超えたら即停止できる値（`observedRuntimeMode`）を返す |
| 5 | 秘密情報（MUST-5） | 認証情報・トークン・環境変数の値を読まない・保存しない・ログに出さない。外部プロセスの `stderr` は生のまま保持せず、`redactText` を通した短い固定の抜粋だけにする。冪等キーは `hashIdempotencyKey` のハッシュだけを扱う。永続化する値はホワイトリスト保存 |
| 6 | 上限（MUST-6） | 子の再委譲を許さない（子の権限に `delegate: false`）。無限リトライ・無制限の並列を作らない。リトライ・フェイルオーバーはコアの予算（`maxAttemptsPerTask` 等）が決める |
| 7 | 暗黙起動の禁止・未確認経路の既定無効 | 明示 opt-in（`--live` 等）なしに何も起動しない。**自動起動する経路は、利用規約上の確認が取れたものだけ**（[§6](#6-利用規約認証無人実行の確認未確認は既定で無効)）。`config/models.example.yaml` の `routes.defaults.allowedInvocations` は `[interactive]` が既定 |
| 8 | グローバル設定の不変 | `~/.claude` / `~/.codex` / `~/.gemini` / `~/.t3` 等を読み書きしない（認証ファイルを直接読まない）。必要な情報は公式 CLI の 0 トークンの状態確認コマンドか、利用者が渡した入力から得る |
| 9 | 外部プロセスの安全 | 起動は必ず注入された `ProcessRunner`（シェルなし・引数配列）と `BinaryResolver` を使う。`child_process` を直接 import しない。ユーザー入力を引数へ連結せず、`-` 始まり・制御文字を拒否する。`MOCHIYA_<NAME>_BIN` が指定されたらそれだけを使う（無ければ `PATH` へ落とさない） |
| 10 | 3 OS・空白パス | Linux / Windows ネイティブ / macOS で動く。WSL2 を前提にしない。パスは `node:path`。Windows の `.cmd` shim・空白を含むパスを考慮する |

---

## 3. 実装手順

1. **目的と対象を Issue に書く**: どのランナー／使用量経路か、無人実行の規約確認の状況、受入条件、対象外。仕様の正本は Issue、詳細は `docs/specs/` と関連 ADR です。
2. **ディレクトリを作る**: `src/adapters/<名前>/`（例: `src/adapters/myrunner/`）。ファイルは `quota-source.ts` / `runner.ts` のように役割で分け、`src/adapters/index.ts` から再公開します。
3. **ポートを実装する**（§4・§5 の骨格）。外部プロセス・バイナリ解決・時計・ファイルシステムは**すべてコンストラクターで注入**し、テストはモックで行えるようにします。
4. **設定で結び付ける**: プール ID・モデル ID・プロバイダーインスタンス ID は `models.yaml` から受け取ります（コードに契約名・モデル ID を埋め込まない）。`models.yaml` のスキーマを変える場合は、`src/core/contracts/schemas.ts` を**加算的に**拡張し、`schemaVersion` と移行規則（`src/core/config/migrate.ts`）を更新します。
5. **テストを書く**（§7）。`npm test` が通ること。
6. **接続は別 Issue で**: `src/cli/live-runtime.ts` への組み込み（`--live` の対象プロバイダー・課金確認・診断の追加）は、規約確認・独立レビューを含めて別途行います。

---

## 4. `QuotaSource` の骨格（0 トークンの使用量取得）

```ts
import type { ProcessRunner, QuotaSource } from '../../core/contracts/ports.ts';
import { PoolSnapshotSchema } from '../../core/contracts/schemas.ts';
import type { PoolSnapshot } from '../../core/contracts/schemas.ts';
import { redactText } from '../../core/redaction/redact.ts';

export const MYRUNNER_SOURCE_ID = 'myrunner-usage-cmd';

export class MyRunnerQuotaSource implements QuotaSource {
  readonly sourceId = MYRUNNER_SOURCE_ID;
  readonly instanceKey: string; // 対象プール ID など（秘密値・個人識別子を含めない）

  constructor(
    private readonly deps: {
      runner: ProcessRunner;               // 注入（テストはモック）
      command: string;                     // BinaryResolver で解決済みの実行ファイル
      poolId: string;                      // models.yaml の accountPoolId（設定のみ）
      now: () => Date;
    },
  ) {
    this.instanceKey = deps.poolId;
  }

  async fetchSnapshots(): Promise<PoolSnapshot[]> {
    const result = await this.deps.runner.run(this.deps.command, ['usage', '--json'], { timeoutMs: 30_000, maxOutputBytes: 1_000_000 });
    // 失敗・形式不明は「invalid + 窓なし」。残量 100% 等の推測はしない
    if (result.exitCode !== 0 || result.timedOut || result.truncated) return [this.invalid('command-failed')];
    // ...厳格にパースして窓を正規化する（範囲外・必須窓の欠損は invalid）
    return [PoolSnapshotSchema.parse(/* 正規化結果 */)];
  }

  private invalid(reason: string): PoolSnapshot {
    // errors には固定文言を redactText 済みで入れる（生 stderr・出力の断片は含めない）
    return PoolSnapshotSchema.parse({ /* schemaStatus: 'invalid', windows: [], errors: [redactText(reason)], ... */ });
  }
}
```

実際のフィールドは [`PoolSnapshotSchema`](../../src/core/contracts/schemas.ts) と既存の 3 実装を参照してください（窓の識別子・`completeness`・`observedPlanIdentity`・課金根拠の付け方）。Claude / Codex / Antigravity の実装は、未文書化の出力を厳格に検証して `invalid` へ倒す方針の実例です。

## 5. `AgentRunner` の骨格（子の起動・照合・取消）

```ts
import type { AgentLaunchRequest, AgentLaunchResult, AgentLookupResult, AgentRunner } from '../../core/contracts/ports.ts';

/** 外部起動より前の確定拒否（`preLaunchRejected: true`）。起動後・不明な失敗では必ず false のままにする。 */
export class MyRunnerRejectedError extends Error {
  readonly preLaunchRejected: boolean;
  constructor(reason: string, preLaunchRejected = false) {
    super(reason);
    this.name = 'MyRunnerRejectedError';
    this.preLaunchRejected = preLaunchRejected;
  }
}

export class MyRunnerAgentRunner implements AgentRunner {
  async launch(request: AgentLaunchRequest): Promise<AgentLaunchResult> {
    // 1) 起動前: ルート（プロバイダー・モデル・推論強度）と runtimeMode を自分のカタログと照合。不一致は起動せず拒否
    //    throw new MyRunnerRejectedError('route-not-in-catalog', true);
    // 2) 起動（ProcessRunner 経由。引数は配列。request.idempotencyKeyHash 以外の識別子を外へ出さない）
    // 3) 起動後: 実際の実行先・権限モードを観測し、observedRoute / routeCheck / observedRuntimeMode で返す
    throw new Error('not implemented');
  }

  async lookup(idempotencyKeyHash: string): Promise<AgentLookupResult> {
    // 応答喪失時に、冪等キーのハッシュで既存の実行を探す。見つからないことと不明を区別する
    throw new Error('not implemented');
  }

  async cancel(externalRunId: string): Promise<void> {
    // 取消。外部側の終了確認ができない場合は成功扱いにしない
    throw new Error('not implemented');
  }
}
```

`T3AgentRunner`（`src/adapters/t3/thread-adapter.ts`）は、起動前の事前拒否・起動後の実行先照合・応答喪失時の `lookup` の完全な実例です。T3 固有の処理（`t3 thread start` 等）は `src/adapters/t3/` に隔離されており、他基盤のアダプターはそこを参考にしつつ、**コアのポート契約だけ**に従います。

---

## 6. 利用規約・認証・無人実行の確認（未確認は既定で無効）

公式 CLI で動くことと、第三者製品（Mochiya）からの**無人実行**が許されることは別です（要求仕様 §1.2）。新しい経路を追加するときは、次をアダプターの Issue に記録してください。

- 利用規約・公式ドキュメントのどこで、第三者ツールからの非対話実行・自動化が許されるか（出典・確認日）
- 認証は利用者本人の公式認証に任せていること（認証情報の抽出・共有・アカウント切替による上限回避をしない）
- 課金区分を 0 トークンで確認できる経路があるか（無ければ `unknown` ＝自動委譲しない）

確認が取れていない間は、その経路を**自動実行の対象にしません**（`models.yaml` の `routes.defaults.allowedInvocations` は `[interactive]` のまま、`--live` の既定対象へ入れない）。確認結果は [`docs/research/`](../research/) に証跡として残します。

---

## 7. テスト

実 LLM・実エージェント CLI・認証・ネットワーク・契約使用量の消費は**一切使いません**（モックと匿名 fixture のみ）。

- **単体**（`tests/unit/`）: 注入した `ProcessRunner` / `BinaryResolver` のモックで、正常系・形式破壊・必須窓の欠損・範囲外・タイムアウト・出力超過を検証する。失敗は `invalid`（残量を推測しない）。
- **安全不変条件**: 起動前拒否で外部プロセスが 0 回しか呼ばれない／応答喪失で二重起動しない／要求ルートと実行先が違えば `mismatched`／権限モードの昇格を検出する／`stderr` の秘密値が結果・ログへ残らない。
- **秘密値の非残留**: 永続化するレコードにダミーの秘密値（Bearer / Basic / Token / Cookie 等）を入れて、どのテーブル・出力にも残らないこと（`tests/integration/storage-secrets.test.ts` の方式）。
- **3 OS・空白パス**: `platform` を注入して Linux / Windows / macOS のパス・`PATHEXT`・`.cmd` shim を再現する（`tests/unit/platform-and-t3-adapter.test.ts` を参考に）。
- **匿名 fixture**: プール ID・モデル ID・プロバイダー ID は合成値。個人情報・実機の絶対パスを含めない（配布衛生テストが検査します）。
- **ホームへ書かない**: アダプターのテストで、ホーム配下の読み書きが無いこと。必要ならインストーラーのテストと同様に `tests/helpers/fs-write-spy.ts`（`node --import` で `node:fs` の書込み先を記録）を使う。

```bash
npm run typecheck && npm run test:unit && npm run test:integration   # まとめては npm test
node --test tests/unit/<あなたのテスト>.test.ts                      # 単独実行
```

---

## 8. チェックリスト（PR に貼る）

- [ ] ポート（`AgentRunner` / `QuotaSource`）だけに依存し、コアへ具体名を埋め込んでいない
- [ ] 不明・失敗は保守的（`invalid` / `unknown` / `unobserved`）で、残量 100%・契約内課金とみなさない
- [ ] 起動前にルート・権限モードを照合し、不一致は起動せず拒否（`preLaunchRejected: true` は外部起動前のみ）
- [ ] 応答喪失は冪等キーのハッシュで `lookup` し、二重起動しない
- [ ] 秘密値・生 stderr・絶対パスをログ・永続化・出力へ出さない（`redactText` / ホワイトリスト）
- [ ] 外部プロセスは `ProcessRunner`・`BinaryResolver` 経由（シェルなし）
- [ ] 無人実行の規約確認の証跡があり、未確認なら既定で無効
- [ ] 3 OS・空白パスのテストがあり、`npm test` が全て PASS
- [ ] 独立レビュー（実装・設計に関与していない別モデルの読み取り専用レビュー）の結果を PR に記録
