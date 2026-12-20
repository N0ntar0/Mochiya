/**
 * タスク DAG・外部 Controller 主導の親モデル切替・途中モード遷移・再起動復旧（AO-010 / AO-004 §4.4・§5 / AO-005 §6–8）。
 *
 * - 実行基盤（T3）・worktree・品質ゲート・再委譲監査の具体型は知らず、すべて注入ポート経由で扱う。
 * - 親モデル切替は外部 Controller が行う: 厳格アイドル確認（非アイドルは自己待機せず即拒否）→ 切替前チェックポイント
 *   → `configure`（ルート一致を確認）→ Portable Handoff の再提示 `send`（実行後のルート一致を確認）。
 *   不一致は停止チェックポイントを残して Run を `PAUSED` にする。累積切替回数は永続化済みチェックポイントで数える。
 * - DAG は循環・未知依存・重複 stepId・識別子でない stepId（秘密値らしい形を含む）を事前拒否し、並列度は `Math.min(policy.maxChildConcurrency, 3)` を上限とする
 *   （Mode D 以外は 1）。Mode D は worktree 事前検査が不適格・検査不能なら抑止チェックポイントを残して Mode C（順次）へ降格する。
 * - 承認ゲート（G-PLAN / G-OPERATE / G-RESULT）が未承認なら承認要求を発行して停止する。G-RESULT の承認待ちは
 *   状態機械の契約どおり Run を `VERIFYING` に留める。
 * - 子ステップの終了ごとに再委譲の事後監査を行い、違反があれば後続の起動を止めて承認要求付きで `PAUSED` にする。
 * - ステップ失敗は使用制限フェイルオーバー（`handleQuotaFailover`）・同一ルート再試行・難易度昇格（A/C/D → B）で扱い、
 *   すべて永続化された合算リトライ予算に服する。品質ゲート不合格は `SUCCEEDED` へ進めない。
 * - 完遂ポリシー（AO-025）: `run-to-completion`（既定）では「保留可能な停止」（`INPUT_REQUIRED` のみ）を起こしたステップと
 *   その推移的依存先だけを保留し、依存しないステップは最後まで進めて、保留一覧つきで Run を `PAUSED` にする。
 *   保留の前提は (1) 外部実行の終了確認済み（`finalized`。未確認なら `AWAITING_TERMINATION` で全体停止）かつ
 *   (2) 入力待ちが単体のものと確認できること（`isDeferrableInputWait`。許可リスト方式で、定型の入力待ち以外は全体停止）。
 *   安全系の停止は従来どおり即座に全体を止める。`stepwise` は最初の停止で全体停止する従来の挙動。
 *   再開できる停止（保留・承認待ち・品質ゲート不合格・安全系停止）では完了済みステップの `completedHandoffs` を返す。
 *   再開時はそれを `priorHandoffs` として渡す（`stepwise` は返却形式を変えず付けない）。
 * - チェックポイント・返却値の自由文はすべて `redactText` を通す。生の stderr・例外本文は保存しない。
 */
import type { Storage } from '../contracts/ports.ts';
import type {
  ApprovalGateId,
  ApprovalRecord,
  CheckpointRecord,
  CompletionPolicy,
  ExecutionMode,
  Handoff,
  PolicyConfig,
  RouteKey,
  RunStatus,
  SuppressionCode,
} from '../contracts/schemas.ts';
import type { ControllerCore, FailureRecordResult, RecoveryReport } from '../controller.ts';
import { handleQuotaFailover } from '../failover/failover.ts';
import type { QuotaFailoverDependencies, QuotaFailoverResult, QuotaFailoverRouting } from '../failover/failover.ts';
import { selectLatestApproval } from '../quality-gate/gate.ts';
import { displayRouteId } from '../quota/cache.ts';
import { canonicalRouteId, evaluateRetryBudget, isDeferrableInputWait } from '../recovery/failure-classifier.ts';
import type { FailureSignal, RetryBudgetEvaluation } from '../recovery/failure-classifier.ts';
import { isSensitiveKey, redactAoPass, redactComposed, redactComposedPass, redactText, summarizeError, type ExtraRangeCollector } from '../redaction/redact.ts';
import { hasEmbeddedSecret as legacyHasEmbeddedSecret, isRegexSpaceCode, lastSuffixToScan, legacyRedactReturnedTracked } from '../redaction/legacy-returned.ts';
import { canTransitionRun, isTerminalRunStatus } from '../state-machine/state-machine.ts';

// ---------------------------------------------------------------------------
// バックエンド中立ポート
// ---------------------------------------------------------------------------

export type ProviderOptions = Record<string, string | boolean>;

/** 親スレッドの観測状態。 */
export interface ParentThreadState {
  status: string;
  activeRunId: string | null;
  pendingRequestCount: number;
  runtimeMode: string | null;
  providerInstanceId: string | null;
  model: string | null;
}

/** 親スレッドの操作（外部 Controller から呼ぶ）。 */
export interface ParentThreadControlPort {
  show(threadId: string): Promise<ParentThreadState>;
  configure(threadId: string, input: { route: RouteKey; providerOptions: ProviderOptions; runtimeMode?: string }): Promise<{ routeMatched: boolean }>;
  send(
    threadId: string,
    input: { message: string; route: RouteKey; providerOptions: ProviderOptions; runtimeMode?: string },
  ): Promise<{ status: string; routeMatched: boolean; observedRoute: RouteKey | null }>;
}

export interface WorktreeEligibility {
  eligible: boolean;
  suppressions: SuppressionCode[];
}

/** Mode D の隔離 worktree 事前検査。 */
export interface WorktreePrecheckPort {
  checkEligibility(): Promise<WorktreeEligibility>;
}

/** DAG の 1 ステップ（1 タスク）。 */
export interface DagStep {
  stepId: string;
  taskId: string;
  dependsOn: readonly string[];
  /** 既定の起動ルート（フェイルオーバー後は代替ルートで上書きして再実行する）。 */
  route?: RouteKey | null;
  /** 使用制限時の再ルーティング候補。省略したステップはフェイルオーバーしない（停止する）。 */
  failover?: QuotaFailoverRouting;
}

export interface StepExecutionContext {
  runId: string;
  mode: ExecutionMode;
  /** 起動ルート（フェイルオーバー後は代替ルート）。 */
  route: RouteKey | null;
  /** このステップの何回目の実行か（1 始まり）。 */
  attempt: number;
  concurrencyLimit: number;
}

export type StepExecutionOutcome =
  | { status: 'succeeded'; attemptId?: string | null; handoff?: Handoff }
  | {
      status: 'failed';
      attemptId: string;
      signal: FailureSignal;
      externalTerminationConfirmed: boolean;
      /** 実行基盤（T3）側の内部再試行回数。合算リトライ予算に含める。 */
      internalRetryCount?: number;
      /** レート制限を受けたプール。 */
      affectedPoolId?: string | null;
      handoff?: Handoff;
    };

/** ステップの実行（ディスパッチ・終了待ち・照合はポート側の責務）。例外は「結果不明」として扱う。 */
export interface StepExecutorPort {
  execute(step: DagStep, context: StepExecutionContext): Promise<StepExecutionOutcome>;
}

/** 完了済みステップに紐づく Handoff（再開時に品質ゲートへ引き継ぐため、ステップ ID と対にして持つ）。 */
export interface StepHandoff {
  stepId: string;
  handoff: Handoff;
}

export interface QualityGateContext {
  runId: string;
  mode: ExecutionMode;
  completedStepIds: readonly string[];
  handoffs: readonly Handoff[];
}

export interface QualityGateVerdict {
  passed: boolean;
  reasons: string[];
  requiresApproval?: boolean;
}

export interface QualityGateCheckPort {
  evaluate(context: QualityGateContext): Promise<QualityGateVerdict>;
}

export interface DelegationAuditContext {
  runId: string;
  step: DagStep;
  outcome: StepExecutionOutcome;
}

/** 子スレッド終了後の再委譲事後監査（`delegate_task` 等の呼出検知）。 */
export interface DelegationAuditCheckPort {
  audit(context: DelegationAuditContext): Promise<{ violated: boolean; violations: string[] }>;
}

// ---------------------------------------------------------------------------
// 共通補助
// ---------------------------------------------------------------------------

/** 親モデル切替の前に残すチェックポイントの理由（累積切替回数の数え上げにも使う）。 */
export const PARENT_MODEL_SWITCH_REASON = 'parent-model-switch';
/** 実行先の不一致で Run を停止したときの理由（MCP サービスの停止判定と同じ値）。 */
export const PARENT_SWITCH_ROUTE_MISMATCH_REASON = 'route-mismatch-halted';
export const DEFAULT_HANDOFF_PROMPT_MAX_CHARS = 12_000;
/** 並列上限の絶対値（AO-004 §4.6: 既定 2・最大 3）。 */
export const MAX_CHILD_CONCURRENCY = 3;

/** 1 行化・伏せ字化・切り詰め。 */
function clip(text: string, max: number): string {
  const line = redactText(text).replace(/\s+/g, ' ').trim();
  return line.length <= max ? line : `${line.slice(0, Math.max(0, max - 1))}…`;
}

const TEST_RESULTS: ReadonlySet<string> = new Set(['pass', 'fail', 'not-run']);
const REPORT_STATUSES: ReadonlySet<string> = new Set(['succeeded', 'failed', 'blocked', 'needs-input']);
type HandoffReport = NonNullable<Handoff['report']>;
/** 契約外の値（文字列でない自由文・オブジェクトでない要素）の置換値。値そのものは複製しない。 */
const INVALID_VALUE = '[INVALID]';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * executor や `priorHandoffs` から受け取った値を Handoff の契約どおりに組み立て直す（伏せ字化はしない。入力は変更しない）。
 * これらは実行時に契約検証されないため、既知のフィールドだけを複製し、未知フィールドは捨てる。
 * 自由文は文字列だけを受理し（任意オブジェクトを `String()` で変換しない）、契約外の要素・配列でない値は `[INVALID]`、
 * テスト結果はコマンドか列挙値が契約外なら `not-run`、報告は必須フィールドが契約外なら `failed` に置き換える。
 * Handoff 自体がオブジェクトでなければ `failed` の報告として扱い、品質ゲートを安全側に倒す。
 */
function normalizeHandoff(value: unknown): Handoff {
  const invalidReport: HandoffReport = { status: 'failed', scopeDeviation: [INVALID_VALUE], delegationAttempted: true };
  if (!isRecord(value)) return { decisions: [], changedFiles: [], testResults: [], unresolved: [], report: invalidReport };
  // 省略は空、配列でない値は契約外として `[INVALID]` を残す（未解決事項・範囲逸脱を黙って消さない）
  const texts = (values: unknown): string[] =>
    values === undefined ? [] : Array.isArray(values) ? values.map((v: unknown) => (typeof v === 'string' ? v : INVALID_VALUE)) : [INVALID_VALUE];
  const report = value.report;
  return {
    decisions: texts(value.decisions),
    changedFiles: texts(value.changedFiles),
    testResults: (Array.isArray(value.testResults) ? value.testResults : value.testResults === undefined ? [] : [null]).map(
      (t: unknown): Handoff['testResults'][number] => {
        // コマンドが契約外なら、何を実行した結果か確かめられないため `not-run` とする
        if (!isRecord(t) || typeof t.command !== 'string' || t.command === '') return { command: INVALID_VALUE, result: 'not-run' };
        return {
          command: t.command,
          result: typeof t.result === 'string' && TEST_RESULTS.has(t.result) ? (t.result as Handoff['testResults'][number]['result']) : 'not-run',
          ...(t.evidence === undefined ? {} : { evidence: typeof t.evidence === 'string' ? t.evidence : INVALID_VALUE }),
        };
      },
    ),
    unresolved: texts(value.unresolved),
    ...(report === undefined ? {} : { report: normalizeReport(report, invalidReport) }),
  };
}

/**
 * 子の自己申告を契約どおりに組み立て直す。必須フィールドのどれかが契約外なら `failed` とし、
 * 再委譲の申告は `false` と明示されたときだけ `false`（それ以外は申告ありとして安全側に倒す）。
 */
function normalizeReport(report: unknown, invalidReport: HandoffReport): HandoffReport {
  if (!isRecord(report)) return invalidReport;
  const valid =
    typeof report.status === 'string' &&
    REPORT_STATUSES.has(report.status) &&
    Array.isArray(report.scopeDeviation) &&
    report.scopeDeviation.every((v: unknown) => typeof v === 'string') &&
    typeof report.delegationAttempted === 'boolean';
  const scopeDeviation = Array.isArray(report.scopeDeviation)
    ? report.scopeDeviation.map((v: unknown) => (typeof v === 'string' ? v : INVALID_VALUE))
    : [INVALID_VALUE];
  return {
    status: valid ? (report.status as HandoffReport['status']) : 'failed',
    scopeDeviation,
    delegationAttempted: report.delegationAttempted !== false,
  };
}

/**
 * `redactText` の形式のうち、前後条件（直前の文字による除外・語境界）が残っているものを、条件を外して並べたもの。
 * 前後に英数字・区切りが直接付くと共通の検出から外れる形（16 進・UUID・ホームパス等）を、語のどこにあっても検出する。
 * 既知のトークン形式（GitHub・AKIA・Slack・AIza・`sk-`）は共通の `redactText` が前後を問わず検出する（Issue #59）ため、ここには持たない。
 * JWT だけは、共通の `redactText` が厳密なヘッダー判定で誤検出を避ける（`keyJsonParser.test.ts` を伏せない）一方、返却する自由文では
 * 取りこぼしを避けるため、**ヘッダーをデコードしない**緩い形（`ey[IJKL]`（`{"` の base64url の接頭辞）+ 区画 2 つ。ペイロードは `e30` の 3 文字から）で検査する。`{` + JSON の空白 + `"` の形（`eyA` / `ew[ko0]`）も、デコードしない緩い形だが、普通のファイル名を伏せないよう、下の `hasWhitespaceJwtForm` で別に判定する（区画 3 つが続く語のうち、既知の拡張子で終わる語を除く）。
 * 正規表現は開始位置の重なりも含めて試すため、目印の重なりによる取りこぼしが起きず、検査量は語の長さにほぼ比例する。
 */
const UNBOUNDED_FORMS: readonly RegExp[] = [
  /ey[IJKL][A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{3,}\./,
  /[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}/,
  /[0-9a-fA-F]{32}/,
  /[a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:[^\s/@]+@/i,
  /(?:authorization|cookie)[ \t]*:/i,
  /\/home\/[^/\s"'`]+/,
  /\/Users\/[^/\s"'`]+/,
  /\/mnt\/[A-Za-z]\/Users\/[^/\s"'`]+/i,
  /\/root(?=\/|$|["'`])/,
];

/**
 * JSON の空白を挟むヘッダー（`{ "alg":…}` の base64url。`eyA` / `ewk` / `ewo` / `ew0`）の緩い検査（AO-027。base main の `ey[IJKL]` の検査は上の `UNBOUNDED_FORMS` のまま）。
 * 先頭の 3 文字（`ew` + `k` など）は、英単語の途中にも現れる（`renewkeyring.config.json` の `ewk`）ので、`ey[IJKL]` と違って、
 * 区画 3 つ（ヘッダー・ペイロード・署名）が続く語のうち、**既知のファイルの拡張子（`.json`・`.ts` 等。語の末尾の句読点・引用符・`:行番号` を除いて判定）で終わる語は伏せない**（ヘッダーはデコードしない。前に文字が付く形・ヘッダーが JSON でなくても伏せる緩さは、`ey[IJKL]` と同じ。R9 の M3）。
 */
const WHITESPACE_JWT_FORM = /(?:eyA|ew[ko0])[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{3,}\.[A-Za-z0-9_-]/;
const FILE_EXTENSION_END = /\.(?:json|jsonc|ts|tsx|mts|cts|js|jsx|mjs|cjs|md|mdx|ya?ml|toml|txt|log|py|rb|go|rs|java|kt|sh|bash|ps1|css|scss|html?|xml|csv|lock|conf|cfg|ini|env|sql|svg|png|jpe?g|gif|pdf|zip|gz|tgz|local|example|sample|template|tpl|bak|tmp|orig|dist|map|properties|gradle)$/i;
/** 語の末尾の句読点・引用符・括弧（`"a.json",` の `",`）と、ファイルの位置（`:42` / `:42:7`）。拡張子の判定の前に除く（独立レビュー R10 の L1）。 */
const TRAILING_DECORATION = /(?:[\s"'`,;:.!?)\]}>]+|:\d+(?::\d+)?(?![A-Za-z0-9_-]))+$/;
function hasWhitespaceJwtForm(word: string): boolean {
  if (!WHITESPACE_JWT_FORM.test(word)) return false;
  return !FILE_EXTENSION_END.test(word.replace(TRAILING_DECORATION, ''));
}
/**
 * `redactText` の `key=value` / `key: value` 検出と同じく、キー名に使える文字の並び（区切り `:` `=` の直前）。
 * 共通処理と同じく、キーと区切りの間の JSON エスケープ空白（`\n` `\r` `\t` `\u0009` `\u000a` `\u000d` `\u0020`、多重 `\` 含む）は
 * 長さによらず読み飛ばす（窓の長さに依存しない）。
 */
const KEY_BEFORE_SEPARATOR = /[A-Za-z0-9_.-]+(?=(?:\\+(?:[nrt]|[uU](?:0009|000[aAdD]|0020)))*[:=])/g;
/** `redactText` の規則のうち、前後条件を持つ形式が検出に必要とする記号（区切り・キーと値の区切り・パス・メール・引用符）。 */
const SCAN_RELEVANT_CHAR = /[-_.:=@/\\"'`]/;
/** これより長い空白なしの語は検査せず秘密値とみなす（不透明な長い値は安全側に倒す）。 */
const MAX_SCANNED_WORD = 256;
/**
 * 記号を含む語で、各位置からの接尾辞をすべて `redactText` で検査する長さの既定上限。検査量は長さの 2 乗に比例するため、
 * 返却する自由文ではこれを超える記号入りの語を検査せず語ごと伏せる（過剰な伏せ字化は許容する）。ステップ ID は数が少ないため 200 文字まで検査する。
 */
const DEFAULT_MAX_SUFFIX_SCAN = 128;

/**
 * 区切りの直前のキー名が、前に文字が付いた形も含めて秘密キーか。`redactText` はキー名を正規化（小文字化・記号除去）して判定するため
 * （`T_O_K_E_N=…` → `token`）、正規化後の各接尾辞を `isSensitiveKey` で検査する（`buildp-w-d:…` → `pwd`）。
 */
function hasSensitiveKeyBeforeSeparator(word: string): boolean {
  for (const match of word.matchAll(KEY_BEFORE_SEPARATOR)) {
    const normalized = match[0].toLowerCase().replace(/[^a-z0-9]/g, '');
    for (let i = 0; i < normalized.length; i += 1) {
      if (isSensitiveKey(normalized.slice(i))) return true;
    }
  }
  return false;
}

/**
 * 空白を含まない語に、既知のトークン形式・秘密キーの値が埋め込まれているか。`redactText` の既知形式のうち前後条件が残るもの
 * （単独の `sk-`・`"build"token"…` 等）は直前の文字で除外されることがあるため、記号を含む語ではすべての位置から始まる接尾辞を
 * `redactText` で検査する（規則の列挙や窓の長さに頼らない）。末尾条件を持つ形式（UUID・16 進）は前後条件を外した形式で検査し、
 * 前後条件を外した形式・正規化したキー名の検査は、全体の検査より先に安く判定するために行う。
 * `maxSuffixScan` を超える記号入りの語は秘密値とみなす。過剰な検出（`task-implementation` が単独の `sk-…` に見える等）は許容し、取りこぼしを許容しない。
 */
export function hasEmbeddedSecret(word: string, maxSuffixScan: number = DEFAULT_MAX_SUFFIX_SCAN, pruneInert: boolean = true): boolean {
  if (word.length > MAX_SCANNED_WORD) return true;
  if (redactText(word) !== word) return true;
  if (UNBOUNDED_FORMS.some((form) => form.test(word)) || hasWhitespaceJwtForm(word)) return true;
  if (hasSensitiveKeyBeforeSeparator(word)) return true;
  // 記号を含まない英数字だけの語で `redactText` が変える形式（AKIA・AIza は前後を問わず検出し、16 進は前後条件を外した形式で検査済み）
  if (!SCAN_RELEVANT_CHAR.test(word)) return false;
  if (word.length > maxSuffixScan) return true;
  // `redactText` が変えない接尾辞（`lastSuffixToScan` より後ろから始まるもの）は検査しない（`pruneInert` を偽にすると、すべての接尾辞を検査する。検査用）
  const lastSuffix = pruneInert ? Math.min(lastSuffixToScan(word), word.length - 1) : word.length - 1;
  for (let i = 1; i <= lastSuffix; i += 1) {
    const suffix = word.slice(i);
    if (redactText(suffix) !== suffix) return true;
  }
  return false;
}

/**
 * `hasEmbeddedSecret` のうち、base の判定（`legacyHasEmbeddedSecret`）が false の語に対して、AO-027 の規則が語を変えるかだけを調べる。
 * `hasEmbeddedSecret(word) === legacyHasEmbeddedSecret(word) || hasEmbeddedSecretBeyondBase(word)`（`redactText` の変化は、base の変化または AO-027 の規則だけの変化と同じ。`redactAoPass`）。
 * base が false のとき、base の長さの判定は通っているので、残るのは、語全体・既知の形式・キー名（この実装の規則）と、各接尾辞を AO-027 の規則が変えるか。
 */
export function hasEmbeddedSecretBeyondBase(word: string, pruneInert: boolean = true): boolean {
  if (redactAoPass(word) !== word) return true;
  // 既知の形式・キー名の判定は、この実装の規則（JWT のヘッダーの JSON 空白の形式・`isSensitiveKey`）が base より広い（安い判定なので、base の判定を使い回さない）
  if (UNBOUNDED_FORMS.some((form) => form.test(word)) || hasWhitespaceJwtForm(word)) return true;
  if (hasSensitiveKeyBeforeSeparator(word)) return true;
  if (!SCAN_RELEVANT_CHAR.test(word)) return false;
  // `redactText` が変えない接尾辞（`lastSuffixToScan` より後ろから始まるもの）は検査しない（`pruneInert` を偽にすると、すべての接尾辞を検査する。検査用）
  const lastSuffix = pruneInert ? Math.min(lastSuffixToScan(word), word.length - 1) : word.length - 1;
  for (let i = 1; i <= lastSuffix; i += 1) {
    const suffix = word.slice(i);
    if (redactAoPass(suffix) !== suffix) return true;
  }
  return false;
}

/**
 * 自由文の伏せ字化（返却境界用。共通の `redactText` は変えない）。既知形式が埋め込まれた語（`hasEmbeddedSecret`）は、語ごと伏せる。
 * 語の判定は**共通の規則の置換より前の原文**に対して行い、共通の規則の範囲と統合してから一括で置換する（`redactComposed` の `collectExtra`。AO-026 R7-1。名前は、base main の `redactTextWithExtraRanges` から変わった）。
 * 共通の規則で先に置換すると、埋め込まれたトークンがマーカーになって交差していた UUID・16 進値・外側の `sk-` が失われ、語全体を伏せる判定が成立しない
 * （`buildghp_…<UUID>` が `build[REDACTED:API_KEY]-…` のように断片を残す）。固定点の繰り返しと上限での全文伏せも共通の処理のままで、
 * 最後の回でも判定を行うため、結果に語として伏せるべき語は残らない。
 * 語は、共通の規則が伏せる範囲の内側の空白を区切りとみなさずにつなぐ（置換で空白が消えると前後が 1 つの語になるため。`key=' 'tail` の `tail`）。
 * 同じ語の判定は 1 回の呼出しの中（各回の入力をまたいで）で使い回す。判定結果は呼出しの外に残さない。
 */
export function redactReturnedText(text: string): string {
  const legacyVerdicts = new Map<string, boolean>();
  return redactComposed(text, (current, facts) => legacyRedactReturnedTracked(current, legacyVerdicts, facts), createReturnedWordCollector(legacyVerdicts));
}

/** 返却境界の 1 回分の処理（固定点まで反復しない）。次の行の保護の検査が、境界自身の 1 回目の出力を基準にするために公開している。通常は `redactReturnedText` を使う。 */
export function redactReturnedTextPass(text: string): string {
  const legacyVerdicts = new Map<string, boolean>();
  return redactComposedPass(text, (current, facts) => legacyRedactReturnedTracked(current, legacyVerdicts, facts), createReturnedWordCollector(legacyVerdicts));
}

/**
 * 語として伏せるべき語（`hasEmbeddedSecret`）の範囲を集める関数。判定結果は、この関数の寿命（1 回の呼出し）の中だけで使い回す。
 * `legacyVerdicts` は、base の返却境界の処理（`legacyRedactReturnedTracked`）が同じ呼出しで求めた語の判定（語 → base の `hasEmbeddedSecret`）。
 * 語の判定は、base の判定 ∪ AO-027 の規則だけの判定（`hasEmbeddedSecretBeyondBase`）として求め、base が検査済みの語（接尾辞ごとの `redactText`）を重ねて検査しない（R8 の M1）。
 */
function createReturnedWordCollector(legacyVerdicts: Map<string, boolean>): ExtraRangeCollector {
  const verdicts = new Map<string, boolean>();
  return (current, covered) => {
    const ranges: number[] = [];
    let wordStart = -1;
    let wordEnd = -1;
    let wordShortAlnum = false;
    let cover = 0;
    // 直前に判定した語と同じ語（`[REDACTED]` が並ぶ入力など）は、語を切り出さず、判定の表も引かない
    let lastWord = '';
    let lastSecret = false;
    const flush = (): void => {
      if (wordStart === -1) return;
      // 短い英数字だけの語は、秘密値にならない（`isShortAlnumWord`。R12 の M2）
      if (wordShortAlnum) return;
      let secret: boolean | undefined;
      if (wordEnd - wordStart === lastWord.length && current.startsWith(lastWord, wordStart)) {
        secret = lastSecret;
      } else {
        const word = current.slice(wordStart, wordEnd);
        secret = verdicts.get(word);
        if (secret === undefined) {
          let legacy = legacyVerdicts.get(word);
          if (legacy === undefined) {
            legacy = legacyHasEmbeddedSecret(word);
            legacyVerdicts.set(word, legacy);
          }
          secret = legacy || hasEmbeddedSecretBeyondBase(word);
          verdicts.set(word, secret);
        }
        lastWord = word;
        lastSecret = secret;
      }
      if (secret) ranges.push(wordStart, wordEnd);
    };
    // 語（空白でない文字の連続。`/\S+/g` と同じ）を、一致オブジェクトを作らずに切り出す
    const length = current.length;
    for (let at = 0; at < length; ) {
      while (at < length && isRegexSpaceCode(current.charCodeAt(at))) at += 1;
      if (at >= length) break;
      const start = at;
      // ASCII の印字文字（33〜126）は空白でないので、関数を呼ばずに進む
      // 切り出しと同時に、短い英数字だけの語（`isShortAlnumWord`）かを調べる（語を 2 回走査しない）
      let alnum = true;
      let code = current.charCodeAt(at);
      while (at < length && ((code > 32 && code < 127) || !isRegexSpaceCode(code))) {
        if (!((code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122))) alnum = false;
        code = current.charCodeAt(++at);
      }
      const shortAlnum = alnum && at - start <= 15;
      if (wordStart !== -1) {
        // 直前の語との間の空白が、共通の規則の 1 つの範囲に収まるなら、同じ語につなぐ
        while (cover < covered.length && covered[cover + 1]! <= wordEnd) cover += 2;
        if (cover < covered.length && covered[cover]! <= wordEnd && covered[cover + 1]! >= start) {
          wordEnd = at;
          // つないだ語は、共通の規則の範囲の内側の空白を含むので、英数字だけの語ではない
          wordShortAlnum = false;
          continue;
        }
        flush();
      }
      wordStart = start;
      wordEnd = at;
      wordShortAlnum = shortAlnum;
    }
    flush();
    return ranges;
  };
}

/**
 * Handoff の自由文をすべて伏せ字化した複製を返す（返却値・再開時の引き継ぎに使う。入力は変更しない）。
 * 契約どおりに組み立て直した値（`normalizeHandoff`）を受け取る。停止結果の再生成（並列終了後の集約等）で同じ Handoff を
 * 何度も検査しないよう、組み立て直した値ごとに結果を覚えておく。
 */
function redactHandoff(handoff: Handoff): Handoff {
  const cached = redactedHandoffs.get(handoff);
  if (cached !== undefined) return cached;
  const redacted = redactHandoffUncached(handoff);
  redactedHandoffs.set(handoff, redacted);
  return redacted;
}
const redactedHandoffs = new WeakMap<Handoff, Handoff>();

function redactHandoffUncached(handoff: Handoff): Handoff {
  const texts = (values: readonly string[]): string[] => values.map(redactReturnedText);
  return {
    decisions: texts(handoff.decisions),
    changedFiles: texts(handoff.changedFiles),
    testResults: handoff.testResults.map((t) => ({
      command: redactReturnedText(t.command),
      result: t.result,
      ...(t.evidence === undefined ? {} : { evidence: redactReturnedText(t.evidence) }),
    })),
    unresolved: texts(handoff.unresolved),
    ...(handoff.report === undefined ? {} : { report: { ...handoff.report, scopeDeviation: texts(handoff.report.scopeDeviation) } }),
  };
}

function sameRoute(a: RouteKey, b: RouteKey): boolean {
  return canonicalRouteId(a) === canonicalRouteId(b);
}

/** 遷移可能なときだけ Run を `PAUSED` にする。 */
function pauseRunIfPossible(controller: ControllerCore, storage: Storage, runId: string): RunStatus | null {
  const run = storage.runs.get(runId);
  if (run === null) return null;
  if (run.status !== 'PAUSED' && canTransitionRun(run.status, 'PAUSED')) return controller.transitionRun(runId, 'PAUSED').status;
  return run.status;
}

// ---------------------------------------------------------------------------
// Portable Handoff の再提示プロンプト
// ---------------------------------------------------------------------------

export interface PortableHandoffPromptOptions {
  /**
   * プロンプト全体の上限文字数（既定 12,000。Portable Handoff 16k 制約の内側に収める）。
   * 12,000 はハード上限で、それより大きい値は 12,000 に丸める。有限の正数以外は `RangeError`。
   */
  maxChars?: number;
  /** 1 項目の上限文字数（既定 600。有限の正数以外は `RangeError`）。 */
  maxItemChars?: number;
  objective?: string;
}

export interface PortableHandoffPrompt {
  prompt: string;
  truncated: boolean;
  omitted: { decisions: number; unresolved: number; testResults: number; changedFiles: number };
}

/** 文字数オプションを検証する（未指定は既定値。NaN・Infinity・0 以下は拒否）。 */
function positiveCharLimit(name: string, value: number | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  if (!Number.isFinite(value) || value <= 0) throw new RangeError(`${name} must be a finite positive number`);
  return Math.trunc(value);
}

const TEST_RESULT_PRIORITY: Readonly<Record<Handoff['testResults'][number]['result'], number>> = { fail: 0, 'not-run': 1, pass: 2 };

/**
 * 切替先モデルへ再提示する構造化ハンドオフを作る。重要決定 → 未解決事項 → テスト結果（失敗・未実行を優先）→
 * 変更ファイルの優先順に上限内へ詰め、収まらない項目は件数だけを示す。全項目を伏せ字化し、未実行テストは
 * `NOT-RUN` と明示して PASS と混同させない。出力は呼出し側の指定にかかわらず 12,000 文字を超えない。
 */
export function buildPortableHandoffPrompt(handoff: Handoff, options: PortableHandoffPromptOptions = {}): PortableHandoffPrompt {
  const requestedMax = positiveCharLimit('maxChars', options.maxChars, DEFAULT_HANDOFF_PROMPT_MAX_CHARS);
  const maxChars = Math.min(DEFAULT_HANDOFF_PROMPT_MAX_CHARS, Math.max(500, requestedMax));
  const maxItem = Math.max(40, positiveCharLimit('maxItemChars', options.maxItemChars, 600));

  const header: string[] = ['# Portable Handoff（親モデル切替後の再提示）'];
  if (options.objective !== undefined) header.push(`目的: ${clip(options.objective, 1000)}`);
  header.push('以下は切替前チェックポイントの要約です。未実行（NOT-RUN）のテストは PASS ではありません。');
  if (handoff.report !== undefined) {
    header.push(
      `子の自己申告: status=${handoff.report.status} delegationAttempted=${handoff.report.delegationAttempted} scopeDeviation=${handoff.report.scopeDeviation.length}`,
    );
  }

  const tests = [...handoff.testResults].sort((a, b) => TEST_RESULT_PRIORITY[a.result] - TEST_RESULT_PRIORITY[b.result]);
  const sections = [
    { key: 'decisions', title: '## 重要な決定', items: handoff.decisions.map((d) => `- ${clip(d, maxItem)}`) },
    { key: 'unresolved', title: '## 未解決事項', items: handoff.unresolved.map((u) => `- ${clip(u, maxItem)}`) },
    {
      key: 'testResults',
      title: '## テスト結果',
      items: tests.map((t) => {
        const label = t.result === 'pass' ? 'PASS' : t.result === 'fail' ? 'FAIL' : 'NOT-RUN';
        const evidence = t.evidence === undefined || t.evidence === '' ? '' : ` — ${clip(t.evidence, Math.floor(maxItem / 2))}`;
        return `- [${label}] ${clip(t.command, Math.floor(maxItem / 2))}${evidence}`;
      }),
    },
    { key: 'changedFiles', title: '## 変更ファイル', items: handoff.changedFiles.map((f) => `- ${clip(f, maxItem)}`) },
  ] as const;

  const fixed = header.join('\n').length + sections.reduce((n, s) => n + s.title.length + 4, 0);
  // 省略件数の表示行（各セクション最大 1 行）の分を先に確保する
  const reserve = sections.length * 32;
  let budget = maxChars - fixed - reserve;
  const kept = new Map<string, string[]>();
  const omitted = { decisions: 0, unresolved: 0, testResults: 0, changedFiles: 0 };
  for (const section of sections) {
    const lines: string[] = [];
    for (const item of section.items) {
      if (budget - (item.length + 1) >= 0) {
        lines.push(item);
        budget -= item.length + 1;
      } else {
        omitted[section.key] += 1;
      }
    }
    kept.set(section.key, lines);
  }

  const out: string[] = [...header];
  for (const section of sections) {
    out.push('', section.title);
    const lines = kept.get(section.key) ?? [];
    if (lines.length === 0 && omitted[section.key] === 0) out.push('- （なし）');
    for (const line of lines) out.push(line);
    if (omitted[section.key] > 0) out.push(`- …（残り ${omitted[section.key]} 件は上限のため省略）`);
  }
  let prompt = out.join('\n');
  if (prompt.length > maxChars) prompt = `${prompt.slice(0, maxChars - 1)}…`;
  const truncated = Object.values(omitted).some((n) => n > 0) || prompt.length < out.join('\n').length;
  return { prompt, truncated, omitted };
}

// ---------------------------------------------------------------------------
// 外部 Controller 主導の親モデル切替
// ---------------------------------------------------------------------------

export interface SwitchParentModelInput {
  runId: string;
  threadId: string;
  targetRoute: RouteKey;
  providerOptions: ProviderOptions;
  runtimeMode?: string;
  handoff: Handoff;
  objective?: string;
  maxPromptChars?: number;
  controller: ControllerCore;
  storage: Storage;
  policy: PolicyConfig;
  threadControl: ParentThreadControlPort;
}

export type SwitchParentModelRejectReason =
  | 'SWITCH_IN_PROGRESS'
  | 'RUN_NOT_SWITCHABLE'
  | 'MODEL_SWITCH_LIMIT_EXCEEDED'
  | 'THREAD_STATE_UNAVAILABLE'
  | 'THREAD_NOT_IDLE'
  | 'CONFIGURE_FAILED'
  | 'SEND_OUTCOME_UNKNOWN'
  | 'ROUTE_MISMATCH';

export type SwitchParentModelResult =
  | {
      ok: true;
      checkpoint: CheckpointRecord;
      handoffPrompt: PortableHandoffPrompt;
      observedRoute: RouteKey | null;
      /** この切替を含む累積切替回数。 */
      switchCount: number;
    }
  | {
      ok: false;
      reason: SwitchParentModelRejectReason;
      stage: 'precheck' | 'configure' | 'send';
      /** 切替前チェックポイント（記録前に拒否した場合は null）。 */
      checkpoint: CheckpointRecord | null;
      /** 停止時に記録したチェックポイント。 */
      haltCheckpoint: CheckpointRecord | null;
      runStatus: RunStatus | null;
      switchCount: number;
      error?: { name: string; message: string };
    };

/**
 * 進行中の親モデル切替（プロセス内排他）。同一 `runId` / 同一 `threadId` の切替は同時に 1 件だけ進め、
 * 2 件目は `show` を呼ぶ前に `SWITCH_IN_PROGRESS` で即拒否する。件数取得と切替前チェックポイント記録の間に
 * 非同期の `show()` を挟むため、排他なしでは並行呼出しが同じ件数を読んで上限超過・二重送信になる。
 */
const switchingRunIds = new Set<string>();
const switchingThreadIds = new Set<string>();

/** 厳格アイドル: 実行中ターンなし・保留中リクエストなし・`running` でない。 */
export function isParentThreadIdle(state: ParentThreadState): boolean {
  return state.activeRunId === null && state.pendingRequestCount === 0 && state.status !== 'running';
}

/**
 * 親スレッドのモデルを外部 Controller から切り替える。非アイドルなら待たずに即拒否する（自己待機デッドロック防止）。
 * 累積切替回数は `parent-model-switch` チェックポイントの件数（永続化済み）で数え、`maxModelSwitches` 以上なら事前拒否する。
 * 同一 `runId` / `threadId` で切替が進行中なら、ポートを一切呼ばずに `SWITCH_IN_PROGRESS` で即拒否する。
 */
export async function switchParentModel(input: SwitchParentModelInput): Promise<SwitchParentModelResult> {
  const { runId, threadId } = input;
  // 排他の確認と取得は await より前に同期で行う（並行呼出しの割り込みを許さない）
  if (switchingRunIds.has(runId) || switchingThreadIds.has(threadId)) {
    const switchCount = input.storage.checkpoints.listByRun(runId).filter((c) => c.reason === PARENT_MODEL_SWITCH_REASON).length;
    return {
      ok: false,
      reason: 'SWITCH_IN_PROGRESS',
      stage: 'precheck',
      checkpoint: null,
      haltCheckpoint: null,
      runStatus: input.storage.runs.get(runId)?.status ?? null,
      switchCount,
    };
  }
  switchingRunIds.add(runId);
  switchingThreadIds.add(threadId);
  try {
    return await switchParentModelExclusive(input);
  } finally {
    switchingRunIds.delete(runId);
    switchingThreadIds.delete(threadId);
  }
}

/** 排他取得済みの切替本体。 */
async function switchParentModelExclusive(input: SwitchParentModelInput): Promise<SwitchParentModelResult> {
  const { controller, storage, runId, threadId } = input;
  const priorSwitches = storage.checkpoints.listByRun(runId).filter((c) => c.reason === PARENT_MODEL_SWITCH_REASON).length;
  const reject = (
    reason: SwitchParentModelRejectReason,
    stage: 'precheck' | 'configure' | 'send',
    extra: { checkpoint?: CheckpointRecord | null; haltCheckpoint?: CheckpointRecord | null; runStatus?: RunStatus | null; error?: { name: string; message: string } } = {},
  ): SwitchParentModelResult => ({
    ok: false,
    reason,
    stage,
    checkpoint: extra.checkpoint ?? null,
    haltCheckpoint: extra.haltCheckpoint ?? null,
    runStatus: extra.runStatus ?? storage.runs.get(runId)?.status ?? null,
    switchCount: priorSwitches + (extra.checkpoint === undefined || extra.checkpoint === null ? 0 : 1),
    ...(extra.error === undefined ? {} : { error: extra.error }),
  });

  // 0. 事前検査（副作用なし）
  const run = storage.runs.get(runId);
  if (run === null) throw new Error('run not found');
  if (isTerminalRunStatus(run.status)) return reject('RUN_NOT_SWITCHABLE', 'precheck');
  if (priorSwitches >= input.policy.maxModelSwitches) return reject('MODEL_SWITCH_LIMIT_EXCEEDED', 'precheck');
  // 再提示プロンプトは純粋計算なので先に作る（不正な上限指定はポートを呼ぶ前に RangeError）
  const handoffPrompt = buildPortableHandoffPrompt(input.handoff, {
    ...(input.maxPromptChars === undefined ? {} : { maxChars: input.maxPromptChars }),
    ...(input.objective === undefined ? {} : { objective: input.objective }),
  });

  // 1. 厳格アイドル確認（待機しない）
  let state: ParentThreadState;
  try {
    state = await input.threadControl.show(threadId);
  } catch (error) {
    return reject('THREAD_STATE_UNAVAILABLE', 'precheck', { error: summarizeError(error) });
  }
  if (!isParentThreadIdle(state)) return reject('THREAD_NOT_IDLE', 'precheck');

  // 2. 切替前チェックポイント（伏せ字化済みハンドオフ要約）
  const target = displayRouteId(input.targetRoute);
  const tests = input.handoff.testResults;
  const checkpoint = controller.recordCheckpoint({
    runId,
    reason: PARENT_MODEL_SWITCH_REASON,
    summary: clip(
      `parent switch #${priorSwitches + 1} to ${target}; decisions=${input.handoff.decisions.length} changedFiles=${input.handoff.changedFiles.length} ` +
        `tests(pass/fail/not-run)=${tests.filter((t) => t.result === 'pass').length}/${tests.filter((t) => t.result === 'fail').length}/${tests.filter((t) => t.result === 'not-run').length} ` +
        `unresolved=${input.handoff.unresolved.length}; promptChars=${handoffPrompt.prompt.length} truncated=${handoffPrompt.truncated}` +
        (input.handoff.decisions[0] === undefined ? '' : `; firstDecision=${input.handoff.decisions[0]}`),
      1500,
    ),
  });

  const halt = (stage: 'configure' | 'send', reason: SwitchParentModelRejectReason, detail: string, error?: { name: string; message: string }): SwitchParentModelResult => {
    const haltCheckpoint = controller.recordCheckpoint({
      runId,
      reason: reason === 'ROUTE_MISMATCH' ? PARENT_SWITCH_ROUTE_MISMATCH_REASON : 'parent-model-switch-failed',
      summary: clip(`parent switch to ${target} halted at ${stage}: ${detail}; further delegation halted`, 1000),
    });
    const runStatus = pauseRunIfPossible(controller, storage, runId);
    return reject(reason, stage, { checkpoint, haltCheckpoint, runStatus, ...(error === undefined ? {} : { error }) });
  };

  const routeInput = {
    route: input.targetRoute,
    providerOptions: input.providerOptions,
    ...(input.runtimeMode === undefined ? {} : { runtimeMode: input.runtimeMode }),
  };

  // 3. configure（ルート一致を確認）
  try {
    const configured = await input.threadControl.configure(threadId, routeInput);
    if (!configured.routeMatched) return halt('configure', 'ROUTE_MISMATCH', 'configured route does not match target');
  } catch (error) {
    return halt('configure', 'CONFIGURE_FAILED', 'configure failed', summarizeError(error));
  }

  // 4. send（Portable Handoff の再提示。実行後のルート一致を確認。再送はしない）
  let sent: { status: string; routeMatched: boolean; observedRoute: RouteKey | null };
  try {
    sent = await input.threadControl.send(threadId, { message: handoffPrompt.prompt, ...routeInput });
  } catch (error) {
    return halt('send', 'SEND_OUTCOME_UNKNOWN', 'send outcome unknown (not resent)', summarizeError(error));
  }
  const observedMismatch = sent.observedRoute !== null && !sameRoute(sent.observedRoute, input.targetRoute);
  if (!sent.routeMatched || observedMismatch) {
    const observed = sent.observedRoute === null ? 'unobserved' : displayRouteId(sent.observedRoute);
    return halt('send', 'ROUTE_MISMATCH', `requested=${target} executed=${observed}`);
  }
  return { ok: true, checkpoint, handoffPrompt, observedRoute: sent.observedRoute, switchCount: priorSwitches + 1 };
}

// ---------------------------------------------------------------------------
// DAG 検証
// ---------------------------------------------------------------------------

export type DagValidation = { ok: true; order: string[] } | { ok: false; reason: 'INVALID_DAG'; errors: string[] };

/** ステップ ID の許可パターン（英数字で始まり、英数字と `. _ : -` のみ・200 文字以内。MCP 入力の上限に揃える）。 */
const STEP_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;
const STEP_ID_MAX_LENGTH = 200;
/** 区切り（`. _ : -`）で分けた 1 区画の上限（識別子らしさの目安。秘密値の検出は `hasEmbeddedSecret` が担う）。 */
const STEP_ID_MAX_SEGMENT = 20;

/**
 * ステップ ID が識別子として妥当か。パターンに合い、区画が 20 文字以内で、既知のトークン形式を含まない
 * （前後に英数字や区切りが直接付いた形も含め `hasEmbeddedSecret` で検査する）こと。秘密値の残留防止のため
 * `completionPolicy` によらず適用する（`stepwise` でも同じ）。ステップ ID は `completedStepIds` / `completedHandoffs` / 保留一覧へ
 * 生のまま返すため、返却値の伏せ字化（ID の衝突・照合失敗を起こす）ではなく、入力の境界で拒否する。
 */
export function isValidStepId(id: string): boolean {
  if (typeof id !== 'string' || !STEP_ID_PATTERN.test(id)) return false;
  if (id.split(/[._:-]/).some((segment) => segment.length > STEP_ID_MAX_SEGMENT)) return false;
  return !hasEmbeddedSecret(id, STEP_ID_MAX_LENGTH);
}

/**
 * ステップ ID・依存先 ID を識別子として検証する。不正な値は秘密値の可能性があるため、エラーには値を含めず位置だけを示す。
 */
function invalidIdentifierErrors(steps: readonly DagStep[]): string[] {
  const errors: string[] = [];
  steps.forEach((step, i) => {
    if (!isValidStepId(step.stepId)) errors.push(`invalid-step-id:step[${i}]`);
    step.dependsOn.forEach((dep, j) => {
      if (!isValidStepId(dep)) errors.push(`invalid-dependency-id:step[${i}].dependsOn[${j}]`);
    });
  });
  return errors;
}

/** 識別子の不正・重複 stepId・未知依存・自己依存・循環を検出し、妥当ならトポロジカル順（入力順で安定）を返す。 */
export function validateDag(steps: readonly DagStep[]): DagValidation {
  const invalidIds = invalidIdentifierErrors(steps);
  if (invalidIds.length > 0) return { ok: false, reason: 'INVALID_DAG', errors: invalidIds.map((e) => clip(e, 200)) };
  const errors: string[] = [];
  const ids = new Set<string>();
  for (const step of steps) {
    if (step.stepId === '') errors.push('empty-step-id');
    if (ids.has(step.stepId)) errors.push(`duplicate-step:${step.stepId}`);
    ids.add(step.stepId);
  }
  for (const step of steps) {
    for (const dep of step.dependsOn) {
      if (dep === step.stepId) errors.push(`self-dependency:${step.stepId}`);
      else if (!ids.has(dep)) errors.push(`unknown-dependency:${step.stepId}->${dep}`);
    }
  }
  if (errors.length > 0) return { ok: false, reason: 'INVALID_DAG', errors: errors.map((e) => clip(e, 200)) };

  const indegree = new Map<string, number>(steps.map((s) => [s.stepId, new Set(s.dependsOn).size]));
  const order: string[] = [];
  const done = new Set<string>();
  let progressed = true;
  while (progressed) {
    progressed = false;
    for (const step of steps) {
      if (done.has(step.stepId) || (indegree.get(step.stepId) ?? 0) > 0) continue;
      done.add(step.stepId);
      order.push(step.stepId);
      progressed = true;
      for (const other of steps) {
        if (new Set(other.dependsOn).has(step.stepId)) indegree.set(other.stepId, (indegree.get(other.stepId) ?? 0) - 1);
      }
    }
  }
  if (order.length !== steps.length) {
    const cyclic = steps.filter((s) => !done.has(s.stepId)).map((s) => s.stepId);
    return { ok: false, reason: 'INVALID_DAG', errors: [clip(`cycle:${cyclic.join(',')}`, 500)] };
  }
  return { ok: true, order };
}

// ---------------------------------------------------------------------------
// AutonomousDagRunner
// ---------------------------------------------------------------------------

export interface AutonomousDagRunnerOptions {
  controller: ControllerCore;
  storage: Storage;
  policy: PolicyConfig;
  executor: StepExecutorPort;
  qualityGate: QualityGateCheckPort;
  delegationAudit: DelegationAuditCheckPort;
  /** Mode D の事前検査。省略時は検査不能として Mode D を抑止する。 */
  worktreePrecheck?: WorktreePrecheckPort;
  threadControl?: ParentThreadControlPort;
  /** 使用制限フェイルオーバーの依存。省略時は使用制限で停止する（代替ルートへ自動退避しない）。 */
  failover?: Omit<QuotaFailoverDependencies, 'controller' | 'policy' | 'now'>;
  now?: () => Date;
}

export interface DagRunInput {
  runId: string;
  mode: ExecutionMode;
  steps: readonly DagStep[];
  /** 必須の承認ゲート。Mode E では G-PLAN と G-RESULT を常に加える。 */
  approvalGates?: readonly ApprovalGateId[];
  /** 再開時に完了済みとして扱うステップ。 */
  completedStepIds?: readonly string[];
  /**
   * 再開時に引き継ぐ、完了済みステップの Handoff。保留（`STEPS_DEFERRED`）などで `PAUSED` になった Run を再開するときは、
   * 直前の結果の `completedHandoffs` をそのまま渡す（渡さないと初回に完了したステップの検証結果・未解決事項が
   * 最終品質ゲートへ届かない）。`completedStepIds` に含まれないステップの Handoff は無視する。
   * 省略時は従来どおり空から始める（互換）。
   */
  priorHandoffs?: readonly StepHandoff[];
}

export type DagHaltReason =
  | 'INVALID_DAG'
  | 'RUN_NOT_RUNNABLE'
  | 'APPROVAL_REQUIRED'
  | 'APPROVAL_REJECTED'
  | 'DELEGATION_AUDIT_VIOLATION'
  | 'QUALITY_GATE_FAILED'
  | 'STEP_FAILED'
  | 'STEP_CANCELLED'
  | 'INPUT_REQUIRED'
  | 'STEPS_DEFERRED'
  | 'FAILURE_INSPECT'
  | 'STEP_OUTCOME_UNKNOWN'
  | 'AWAITING_TERMINATION'
  | 'NO_SAFE_SUBSCRIPTION_POOL'
  | 'FAILOVER_UNAVAILABLE'
  | 'RETRY_LIMIT_EXCEEDED'
  | 'MODE_TRANSITION_REJECTED';

/**
 * 保留可能な停止の理由コード（`run-to-completion` でのみ保留に回す）。
 *
 * `INPUT_REQUIRED`（`permission_or_input_required` の失敗）だけを対象にする。理由: 停止の原因がそのステップ単体の
 * 入力・権限待ちで、使用量・課金・承認ゲート・品質・結果不明といった「全体の安全」に関わる状態を変えないため。
 * 独立ステップは各自の権限と承認範囲の内側で動き続けるので、継続しても安全制約は緩まない。
 * 保留するのは、外部実行の終了が確認済み（`finalized`）で、使用量・承認・権限・課金の証拠が併存しない単体の入力待ち
 * （`isDeferrableInputWait`）に限る。終了未確認は `AWAITING_TERMINATION`、証拠が併存するものは `INPUT_REQUIRED` で全体停止する。
 * それ以外（NO_SAFE_SUBSCRIPTION_POOL / FAILOVER_UNAVAILABLE / DELEGATION_AUDIT_VIOLATION / QUALITY_GATE_FAILED /
 * APPROVAL_* / RETRY_LIMIT_EXCEEDED / STEP_OUTCOME_UNKNOWN / AWAITING_TERMINATION / MODE_TRANSITION_REJECTED /
 * STEP_CANCELLED / FAILURE_INSPECT / STEP_FAILED）は保留せず従来どおり全体停止する。
 */
export const DEFERRABLE_HALT_REASONS = ['INPUT_REQUIRED'] as const;
export type DeferrableHaltReason = (typeof DEFERRABLE_HALT_REASONS)[number];

/** 保留の理由コード（固定ラベル）。`BLOCKED_BY_DEFERRED` は保留ステップの推移的な依存先。 */
export type DeferredReason = DeferrableHaltReason | 'BLOCKED_BY_DEFERRED';

/** 保留一覧の 1 件（ステップ ID は伏せ字化済み。自由文は持たない）。 */
export interface DeferredStep {
  stepId: string;
  reason: DeferredReason;
}

export interface DagRunResult {
  status: 'succeeded' | 'paused' | 'awaiting_termination' | 'rejected';
  reason: DagHaltReason | null;
  runStatus: RunStatus | null;
  /** 実行時の実効モード（Mode D 抑止・難易度昇格を反映）。 */
  effectiveMode: ExecutionMode;
  concurrencyLimit: number;
  completedStepIds: string[];
  /** 伏せ字化済みの固定ラベル・要約。 */
  details: string[];
  stepId?: string;
  approval?: ApprovalRecord;
  checkpoint?: CheckpointRecord;
  failover?: QuotaFailoverResult;
  /** 保留されたステップの一覧（`run-to-completion` で保留が生じたときだけ付く。`stepwise` では付かない）。 */
  deferred?: DeferredStep[];
  /**
   * 完了済みステップの Handoff（伏せ字化済み）。`run-to-completion` で再開できる停止（保留・承認待ち・品質ゲート不合格・
   * 安全系停止・結果不明など）の `PAUSED` / `awaiting_termination` で付く。再開時は `DagRunInput.priorHandoffs` へ渡す。
   * 完了済みステップの Handoff が無いとき、および `stepwise` では付かない（従来の返却形式を保つ）。
   */
  completedHandoffs?: StepHandoff[];
}

export interface ModeTransitionInput {
  runId: string;
  /** 累積上限を評価するタスク。省略時は Run の全タスク。 */
  taskId?: string | null;
  from: ExecutionMode;
  to: ExecutionMode;
  reason: string;
}

export type ModeTransitionResult =
  | { ok: true; checkpoint: CheckpointRecord; replanCount: number; budgets: RetryBudgetEvaluation[] }
  | {
      ok: false;
      reason: 'RUN_NOT_REPLANNABLE' | 'RETRY_LIMIT_EXCEEDED' | 'APPROVAL_REQUIRED';
      checkpoint: CheckpointRecord | null;
      budgets: RetryBudgetEvaluation[];
      approval?: ApprovalRecord;
    };

/** 難易度昇格（AO-004 §5: 設計/品質失敗で A → B、C → B。D の子の設計失敗も B へ）。B / E は自動昇格しない。 */
const DIFFICULTY_ESCALATION: Partial<Record<ExecutionMode, ExecutionMode>> = { A: 'B', C: 'B', D: 'B' };

/** 正常系の前進（`REPLAN` は `PLANNED` から再開する）。 */
const RUN_FORWARD: Partial<Record<RunStatus, RunStatus>> = {
  RECEIVED: 'ANALYZED',
  ANALYZED: 'PLANNED',
  REPLAN: 'PLANNED',
  PLANNED: 'RESERVED',
  RESERVED: 'RUNNING',
  RUNNING: 'VERIFYING',
};

type Settled = { stepId: string; ok: true; outcome: StepExecutionOutcome } | { stepId: string; ok: false; error: { name: string; message: string } };

type StepDisposition =
  | { kind: 'completed' }
  | { kind: 'retry' }
  | { kind: 'defer'; reason: DeferrableHaltReason }
  | { kind: 'halt'; result: DagRunResult };

interface RunState {
  runId: string;
  mode: ExecutionMode;
  completed: Set<string>;
  handoffs: StepHandoff[];
  routeOverride: Map<string, RouteKey>;
  executions: Map<string, number>;
  /** 保留可能な停止を起こしたステップ（依存先は含まない。完了時に `#deferredList` で展開する）。 */
  deferred: Map<string, DeferrableHaltReason>;
}

export class AutonomousDagRunner {
  readonly #controller: ControllerCore;
  readonly #storage: Storage;
  readonly #policy: PolicyConfig;
  readonly #executor: StepExecutorPort;
  readonly #qualityGate: QualityGateCheckPort;
  readonly #audit: DelegationAuditCheckPort;
  readonly #worktree: WorktreePrecheckPort | null;
  readonly #threadControl: ParentThreadControlPort | null;
  readonly #failover: NonNullable<AutonomousDagRunnerOptions['failover']> | null;
  readonly #now: () => Date;
  readonly #completionPolicy: CompletionPolicy;

  constructor(options: AutonomousDagRunnerOptions) {
    this.#controller = options.controller;
    this.#storage = options.storage;
    this.#policy = options.policy;
    this.#executor = options.executor;
    this.#qualityGate = options.qualityGate;
    this.#audit = options.delegationAudit;
    this.#worktree = options.worktreePrecheck ?? null;
    this.#threadControl = options.threadControl ?? null;
    this.#failover = options.failover ?? null;
    this.#now = options.now ?? (() => new Date());
    this.#completionPolicy = options.policy.completionPolicy;
  }

  /** モード別の並列上限。Mode D のみ並列（`min(policy, 3)`）、それ以外は 1。 */
  concurrencyFor(mode: ExecutionMode): number {
    if (mode !== 'D') return 1;
    return Math.max(1, Math.min(this.#policy.maxChildConcurrency, MAX_CHILD_CONCURRENCY));
  }

  // -------------------------------------------------------------------------
  // 実行
  // -------------------------------------------------------------------------

  async run(input: DagRunInput): Promise<DagRunResult> {
    const { runId } = input;
    const base = (mode: ExecutionMode, completed: Iterable<string>) => ({
      effectiveMode: mode,
      concurrencyLimit: this.concurrencyFor(mode),
      completedStepIds: [...completed],
    });

    // 1. 事前拒否（副作用なし）
    const run = this.#storage.runs.get(runId);
    if (run === null) throw new Error('run not found');
    const validation = validateDag(input.steps);
    if (!validation.ok) {
      return { status: 'rejected', reason: 'INVALID_DAG', runStatus: run.status, details: validation.errors, ...base(input.mode, []) };
    }
    const stepIds = new Set(validation.order);
    const invalidCompleted = (input.completedStepIds ?? []).flatMap((id, i) => (isValidStepId(id) ? [] : [`invalid-completed-step-id:completedStepIds[${i}]`]));
    if (invalidCompleted.length > 0) {
      return { status: 'rejected', reason: 'INVALID_DAG', runStatus: run.status, details: invalidCompleted, ...base(input.mode, []) };
    }
    const unknownCompleted = (input.completedStepIds ?? []).filter((id) => !stepIds.has(id));
    if (unknownCompleted.length > 0) {
      return { status: 'rejected', reason: 'INVALID_DAG', runStatus: run.status, details: unknownCompleted.map((id) => clip(`unknown-completed-step:${id}`, 200)), ...base(input.mode, []) };
    }
    if (isTerminalRunStatus(run.status) || run.status === 'PAUSED') {
      return { status: 'rejected', reason: 'RUN_NOT_RUNNABLE', runStatus: run.status, details: [`run-status:${run.status}`], ...base(input.mode, []) };
    }

    const completed = new Set(input.completedStepIds ?? []);
    const state: RunState = {
      runId,
      mode: input.mode,
      completed,
      // 再開時の引き継ぎ。完了済みでないステップの Handoff は取り込まず、呼出元の値は契約検証されないため要素の形を確かめて組み立て直す
      handoffs: (Array.isArray(input.priorHandoffs) ? (input.priorHandoffs as readonly unknown[]) : [])
        .filter((h): h is StepHandoff => isRecord(h) && typeof h.stepId === 'string' && completed.has(h.stepId))
        .map((h) => ({ stepId: h.stepId, handoff: normalizeHandoff(h.handoff) })),
      routeOverride: new Map(),
      executions: new Map(),
      deferred: new Map(),
    };

    // 2. 実行前の承認ゲート
    const gates = new Set<ApprovalGateId>(input.approvalGates ?? []);
    if (input.mode === 'E') {
      gates.add('G-PLAN');
      gates.add('G-RESULT');
    }
    for (const gate of ['G-PLAN', 'G-OPERATE'] as const) {
      if (!gates.has(gate)) continue;
      const blocked = this.#approvalBlock(state, gate, true);
      if (blocked !== null) return blocked;
    }

    // 3. Mode D の自動抑止（不適格・検査不能なら Mode C 相当の順次実行へ降格）
    if (state.mode === 'D') {
      let eligibility: WorktreeEligibility;
      if (this.#worktree === null) eligibility = { eligible: false, suppressions: ['WORKTREE_UNAVAILABLE'] };
      else {
        try {
          eligibility = await this.#worktree.checkEligibility();
        } catch {
          eligibility = { eligible: false, suppressions: ['WORKTREE_UNAVAILABLE'] };
        }
      }
      if (!eligibility.eligible) {
        const codes = eligibility.suppressions.length === 0 ? ['WORKTREE_UNAVAILABLE'] : eligibility.suppressions;
        this.#controller.recordCheckpoint({
          runId,
          reason: 'mode-d-suppressed',
          fromMode: 'D',
          toMode: 'C',
          summary: clip(`Mode D suppressed (${codes.join(',')}); falling back to sequential Mode C (concurrency 1)`, 500),
        });
        state.mode = 'C';
      }
    }

    // 4. DAG 実行
    const halted = await this.#executeDag(state, validation.order, input.steps);
    if (halted !== null) return halted;

    // 5. 品質ゲート（VERIFYING で評価。不合格は SUCCEEDED へ進めない）
    if (!this.#advanceRunTo(runId, 'VERIFYING')) {
      return this.#halt(state, 'RUN_NOT_RUNNABLE', ['cannot-advance-to-verifying']);
    }
    let verdict: QualityGateVerdict;
    try {
      verdict = await this.#qualityGate.evaluate({ runId, mode: state.mode, completedStepIds: [...state.completed], handoffs: state.handoffs.map((h) => h.handoff) });
    } catch {
      verdict = { passed: false, reasons: ['quality-gate-unavailable'] };
    }
    if (!verdict.passed) {
      return this.#halt(state, 'QUALITY_GATE_FAILED', verdict.reasons.length === 0 ? ['quality-gate-failed'] : verdict.reasons);
    }

    // 6. G-RESULT（承認待ちは VERIFYING に留まる）
    if (gates.has('G-RESULT') || verdict.requiresApproval === true) {
      const blocked = this.#approvalBlock(state, 'G-RESULT', false);
      if (blocked !== null) return blocked;
    }

    const final = this.#controller.transitionRun(runId, 'SUCCEEDED');
    return { status: 'succeeded', reason: null, runStatus: final.status, details: [], ...base(state.mode, state.completed) };
  }

  async #executeDag(state: RunState, order: readonly string[], steps: readonly DagStep[]): Promise<DagRunResult | null> {
    const byId = new Map(steps.map((s) => [s.stepId, s]));
    const running = new Map<string, Promise<Settled>>();
    let halt: DagRunResult | null = null;

    const ready = (): DagStep[] =>
      order
        .filter((id) => !state.completed.has(id) && !running.has(id) && !state.deferred.has(id))
        .map((id) => byId.get(id))
        .filter((s): s is DagStep => s !== undefined && s.dependsOn.every((d) => state.completed.has(d)));

    for (;;) {
      if (halt === null) {
        for (const step of ready()) {
          if (running.size >= this.concurrencyFor(state.mode)) break;
          const executions = (state.executions.get(step.stepId) ?? 0) + 1;
          // 合算予算とは別の防御的上限（ステップ単位の実行回数）
          if (executions > this.#policy.maxAttemptsPerTask) {
            halt = this.#halt(state, 'RETRY_LIMIT_EXCEEDED', [`step-executions-exceeded:${step.stepId}`], { stepId: step.stepId });
            break;
          }
          if (!this.#advanceRunTo(state.runId, 'RUNNING')) {
            halt = this.#halt(state, 'RUN_NOT_RUNNABLE', ['cannot-advance-to-running'], { stepId: step.stepId });
            break;
          }
          state.executions.set(step.stepId, executions);
          const context: StepExecutionContext = {
            runId: state.runId,
            mode: state.mode,
            route: state.routeOverride.get(step.stepId) ?? step.route ?? null,
            attempt: executions,
            concurrencyLimit: this.concurrencyFor(state.mode),
          };
          running.set(
            step.stepId,
            this.#invokeExecutor(step, context).then(
              (outcome): Settled => ({ stepId: step.stepId, ok: true, outcome }),
              (error: unknown): Settled => ({ stepId: step.stepId, ok: false, error: summarizeError(error) }),
            ),
          );
        }
      }
      if (running.size === 0) break;
      const settled = await Promise.race(running.values());
      running.delete(settled.stepId);
      const step = byId.get(settled.stepId);
      if (step === undefined) continue;
      const disposition = await this.#settle(state, step, settled, halt !== null);
      if (disposition.kind === 'completed') state.completed.add(step.stepId);
      else if (disposition.kind === 'defer') state.deferred.set(step.stepId, disposition.reason);
      else if (disposition.kind === 'halt' && halt === null) halt = disposition.result;
    }

    // 停止後も実行中だったステップの終了・監査を待ってから、完了済み一覧を最新値で確定する
    // （安全系の停止が保留より優先。保留が既にあれば一覧は添える）
    if (halt !== null) {
      const deferred = this.#deferredList(state, order, steps);
      // 停止の後に終わったステップの Handoff も含めるため、停止時点の値ではなく最新の完了済み一覧から作り直す
      const latest: DagRunResult = { ...halt, completedStepIds: [...state.completed], ...(deferred.length === 0 ? {} : { deferred }) };
      delete latest.completedHandoffs;
      return { ...latest, ...this.#handoffsFor(state) };
    }
    if (state.deferred.size > 0) {
      const deferred = this.#deferredList(state, order, steps);
      // 保留ステップとその推移的依存先以外が残っているなら DAG が進めなくなった異常（保留では説明できない）
      if (state.completed.size + deferred.length < order.length) return this.#halt(state, 'STEP_FAILED', ['dag-stalled']);
      return this.#pauseDeferred(state, deferred);
    }
    if (state.completed.size < order.length) return this.#halt(state, 'STEP_FAILED', ['dag-stalled']);
    return null;
  }

  /** 保留一覧: 保留可能な停止を起こしたステップ + 未完了のままその推移的依存先になったステップ（入力順で安定）。 */
  #deferredList(state: RunState, order: readonly string[], steps: readonly DagStep[]): DeferredStep[] {
    if (state.deferred.size === 0) return [];
    const byId = new Map(steps.map((s) => [s.stepId, s]));
    const blocked = new Set<string>(state.deferred.keys());
    // `order` はトポロジカル順なので 1 回の走査で推移閉包が求まる
    for (const id of order) {
      if (state.completed.has(id) || blocked.has(id)) continue;
      if ((byId.get(id)?.dependsOn ?? []).some((dep) => blocked.has(dep))) blocked.add(id);
    }
    return order
      .filter((id) => blocked.has(id))
      .map((id): DeferredStep => ({ stepId: clip(id, 200), reason: state.deferred.get(id) ?? 'BLOCKED_BY_DEFERRED' }));
  }

  /**
   * 保留つきで終えるときの停止。全ステップを評価できないため G-RESULT・品質ゲートへは進まず、Run を `PAUSED` にする。
   * チェックポイントには固定ラベルと件数だけを残す（ステップ ID・自由文は入れない）。
   */
  #pauseDeferred(state: RunState, deferred: readonly DeferredStep[]): DagRunResult {
    const roots = deferred.filter((d) => d.reason !== 'BLOCKED_BY_DEFERRED').length;
    const checkpoint = this.#controller.recordCheckpoint({
      runId: state.runId,
      reason: 'dag-paused:STEPS_DEFERRED',
      summary: clip(
        `STEPS_DEFERRED: deferred=${deferred.length} (INPUT_REQUIRED=${roots}, BLOCKED_BY_DEFERRED=${deferred.length - roots}); completed=${state.completed.size}; work preserved`,
        500,
      ),
    });
    pauseRunIfPossible(this.#controller, this.#storage, state.runId);
    return {
      ...this.#result(state, 'paused', 'STEPS_DEFERRED', [`deferred=${deferred.length}`, 'quality-gate-skipped:deferred-steps'], undefined, { checkpoint }),
      deferred: [...deferred],
    };
  }

  /**
   * 完了済みステップの Handoff を伏せ字化して返す（再開時に `priorHandoffs` へ渡す）。ステップ ID は入力の境界で識別子に限っているため生の値。
   * `stepwise` と、完了済みステップの Handoff が無いときは空（返却値にキーを足さない）。
   */
  #handoffsFor(state: RunState): { completedHandoffs?: StepHandoff[] } {
    if (this.#completionPolicy !== 'run-to-completion') return {};
    const completedHandoffs = state.handoffs
      .filter((h) => state.completed.has(h.stepId))
      .map((h): StepHandoff => ({ stepId: h.stepId, handoff: redactHandoff(h.handoff) }));
    return completedHandoffs.length === 0 ? {} : { completedHandoffs };
  }

  /**
   * エグゼキューターを呼ぶ。Promise を返す前の同期例外も rejection に揃え、結果不明（`STEP_OUTCOME_UNKNOWN`）の
   * 停止経路へ流す（未処理例外で Run が `RUNNING` のまま残らないようにする）。
   */
  #invokeExecutor(step: DagStep, context: StepExecutionContext): Promise<StepExecutionOutcome> {
    try {
      return Promise.resolve(this.#executor.execute(step, context));
    } catch (error) {
      return Promise.reject(error);
    }
  }

  /** 終了したステップを処理する。`alreadyHalted` なら記録だけを行い、Run の状態は変えない。 */
  async #settle(state: RunState, step: DagStep, settled: Settled, alreadyHalted: boolean): Promise<StepDisposition> {
    if (!settled.ok) {
      // 例外 = 結果不明。再起動・再送をせず停止して照合を待つ
      if (alreadyHalted) return { kind: 'halt', result: this.#result(state, 'paused', 'STEP_OUTCOME_UNKNOWN', [], step.stepId) };
      return { kind: 'halt', result: this.#halt(state, 'STEP_OUTCOME_UNKNOWN', [`step=${step.stepId}`, `error=${settled.error.name}`], { stepId: step.stepId }) };
    }
    const outcome = settled.outcome;
    // executor の値も契約外になり得るため、品質ゲートへ渡す前に組み立て直す
    if (outcome.handoff !== undefined) state.handoffs.push({ stepId: step.stepId, handoff: normalizeHandoff(outcome.handoff) });

    // 子の終了ごとの再委譲事後監査（検査不能は違反扱い）
    let audit: { violated: boolean; violations: string[] };
    try {
      audit = await this.#audit.audit({ runId: state.runId, step, outcome });
    } catch {
      audit = { violated: true, violations: ['delegation-audit-unavailable'] };
    }
    if (audit.violated) {
      if (outcome.status === 'failed') this.#recordFailureOnly(step, outcome);
      if (outcome.status === 'succeeded') state.completed.add(step.stepId);
      if (alreadyHalted) return { kind: 'halt', result: this.#result(state, 'paused', 'DELEGATION_AUDIT_VIOLATION', [], step.stepId) };
      const violations = audit.violations.length === 0 ? ['delegation-violation'] : audit.violations;
      const approval = this.#requestApprovalIfNeeded(state.runId, 'G-OPERATE', `delegation audit violation at ${step.stepId}`);
      return { kind: 'halt', result: this.#halt(state, 'DELEGATION_AUDIT_VIOLATION', violations, { stepId: step.stepId, approval }) };
    }

    if (outcome.status === 'succeeded') return { kind: 'completed' };
    if (alreadyHalted) {
      // 停止後に終わった子でも、終了確認済みの単体入力待ちだけは保留一覧へ載せる（最初の停止理由は維持し、再試行・新規起動はしない）
      const failure = this.#recordFailureOnly(step, outcome);
      if (failure !== null && this.#isDeferrableFailure(failure, outcome.signal)) return { kind: 'defer', reason: 'INPUT_REQUIRED' };
      return { kind: 'halt', result: this.#result(state, 'paused', 'STEP_FAILED', [], step.stepId) };
    }
    return this.#handleFailure(state, step, outcome);
  }

  async #handleFailure(state: RunState, step: DagStep, outcome: Extract<StepExecutionOutcome, { status: 'failed' }>): Promise<StepDisposition> {
    const halt = (reason: DagHaltReason, details: string[], extra: { failover?: QuotaFailoverResult; checkpoint?: CheckpointRecord } = {}): StepDisposition => ({
      kind: 'halt',
      result: this.#halt(state, reason, details, { stepId: step.stepId, ...extra }),
    });

    let failure: FailureRecordResult;
    if (this.#failover !== null && step.failover !== undefined) {
      const result = await handleQuotaFailover({
        ...this.#failover,
        ...step.failover,
        controller: this.#controller,
        policy: this.#policy,
        now: this.#now,
        runId: state.runId,
        taskId: step.taskId,
        attemptId: outcome.attemptId,
        signal: outcome.signal,
        externalTerminationConfirmed: outcome.externalTerminationConfirmed,
        ...(outcome.internalRetryCount === undefined ? {} : { internalRetryCount: outcome.internalRetryCount }),
        affectedPoolId: outcome.affectedPoolId ?? null,
      });
      switch (result.action) {
        case 'reroute':
          state.routeOverride.set(step.stepId, result.nextRoute);
          return { kind: 'retry' };
        case 'await_termination':
          return { kind: 'halt', result: this.#result(state, 'awaiting_termination', 'AWAITING_TERMINATION', [`step=${step.stepId}`], step.stepId, { failover: result }) };
        case 'inspect':
          return halt('FAILURE_INSPECT', [`step=${step.stepId}`], { failover: result, checkpoint: result.preservedCheckpoint });
        case 'retry_limit_exceeded':
          return halt('RETRY_LIMIT_EXCEEDED', [result.budget.reason], { failover: result, checkpoint: result.preservedCheckpoint });
        case 'paused':
          return halt('NO_SAFE_SUBSCRIPTION_POOL', result.details, { failover: result, checkpoint: result.preservedCheckpoint });
        case 'not_quota_failure':
          failure = result.failure;
          break;
      }
    } else {
      failure = this.#controller.classifyAndRecordFailure(step.taskId, outcome.attemptId, outcome.signal, {
        externalTerminationConfirmed: outcome.externalTerminationConfirmed,
        ...(outcome.internalRetryCount === undefined ? {} : { internalRetryCount: outcome.internalRetryCount }),
      });
    }

    const kind = failure.classification.kind;
    switch (failure.nextAction) {
      case 'await_termination':
        return this.#awaitTermination(state, step);
      case 'retry_same_route':
        return failure.retryAllowed ? { kind: 'retry' } : halt('RETRY_LIMIT_EXCEEDED', [failure.budget.reason]);
      case 'pause_for_user':
        if (this.#completionPolicy === 'run-to-completion') {
          // 外部実行の終了が未確認なら保留せず全体停止する（実行が生きたまま独立ステップを起動しない・予約を強制解放しない）
          if (!failure.finalized) return this.#awaitTermination(state, step);
          // 累積 attempt 上限を超えていれば保留せず全体停止する（固定停止条件。保留しても再開で次の attempt を起こせない）
          if (!failure.budget.allowed) return halt('RETRY_LIMIT_EXCEEDED', [failure.budget.reason]);
          // 保留可能な停止: このステップと依存先だけ止め、独立ステップは進める
          if (this.#isDeferrableFailure(failure, outcome.signal)) return { kind: 'defer', reason: 'INPUT_REQUIRED' };
        }
        return halt('INPUT_REQUIRED', [`failure=${kind}`]);
      case 'stop':
        return halt('STEP_CANCELLED', [`failure=${kind}`]);
      case 'inspect':
        return halt('FAILURE_INSPECT', [`failure=${kind}`]);
      case 'reroute':
        // 再ルーティング候補が無いステップは課金・不明経路へ自動退避させず停止する
        return halt('FAILOVER_UNAVAILABLE', [`failure=${kind}`]);
      case 'replan': {
        const to = kind === 'design_quality_failure' ? DIFFICULTY_ESCALATION[state.mode] : undefined;
        if (to === undefined) return halt(kind === 'quota_rate_limit' ? 'FAILOVER_UNAVAILABLE' : 'STEP_FAILED', [`failure=${kind}`, failure.budget.reason]);
        const transition = this.transitionMode({ runId: state.runId, taskId: step.taskId, from: state.mode, to, reason: `difficulty escalation after ${kind}` });
        if (!transition.ok) {
          return halt('MODE_TRANSITION_REJECTED', [`transition=${transition.reason}`, ...transition.budgets.map((b) => b.reason)]);
        }
        state.mode = to;
        return { kind: 'retry' };
      }
    }
  }

  /** 終了未確認の失敗による全体停止（フェイルオーバー経路の `await_termination` と同じ結果。予約・スロットは照合まで保持する）。 */
  #awaitTermination(state: RunState, step: DagStep): StepDisposition {
    return { kind: 'halt', result: this.#result(state, 'awaiting_termination', 'AWAITING_TERMINATION', [`step=${step.stepId}`], step.stepId) };
  }

  /**
   * 失敗を保留（`INPUT_REQUIRED`）に回してよいか。`run-to-completion` で、外部実行の終了が確認済み（`finalized`）、次の行動が
   * 入力待ちで、かつ定型の単体入力待ちと確認できる（`isDeferrableInputWait`。許可リスト方式）ときだけ true。
   */
  #isDeferrableFailure(failure: FailureRecordResult, signal: FailureSignal): boolean {
    return (
      this.#completionPolicy === 'run-to-completion' &&
      failure.finalized &&
      failure.nextAction === 'pause_for_user' &&
      failure.budget.allowed &&
      isDeferrableInputWait(signal)
    );
  }

  /** 停止済みの DAG で後から終了したステップの失敗を記録だけする（フェイルオーバー・状態遷移はしない）。記録できなければ null。 */
  #recordFailureOnly(step: DagStep, outcome: Extract<StepExecutionOutcome, { status: 'failed' }>): FailureRecordResult | null {
    try {
      return this.#controller.classifyAndRecordFailure(step.taskId, outcome.attemptId, outcome.signal, {
        externalTerminationConfirmed: outcome.externalTerminationConfirmed,
        ...(outcome.internalRetryCount === undefined ? {} : { internalRetryCount: outcome.internalRetryCount }),
      });
    } catch {
      // 既に終端の attempt など。記録できなくても停止状態は維持する
      return null;
    }
  }

  // -------------------------------------------------------------------------
  // モード遷移
  // -------------------------------------------------------------------------

  /**
   * 途中モード遷移（AO-004 §5）。チェックポイントを残し、`REPLAN` 遷移で `replanCount` を加算する。
   * 遷移後の `replanCount` を含めた合算リトライ予算（`maxAttemptsPerTask` 等）を超えるなら拒否する。
   * Mode E への昇格は G-PLAN の承認を要し、未承認なら承認要求を発行して Run を `PAUSED` にする。
   */
  transitionMode(input: ModeTransitionInput): ModeTransitionResult {
    const run = this.#storage.runs.get(input.runId);
    if (run === null) throw new Error('run not found');
    if (!canTransitionRun(run.status, 'REPLAN')) return { ok: false, reason: 'RUN_NOT_REPLANNABLE', checkpoint: null, budgets: [] };

    const taskIds =
      input.taskId === undefined || input.taskId === null
        ? this.#storage.tasks.listByRun(input.runId).map((t) => t.taskId)
        : [input.taskId];
    const budgets = (taskIds.length === 0 ? [null] : taskIds).map((taskId) =>
      evaluateRetryBudget(taskId === null ? [] : this.#storage.attempts.listByTask(taskId), { route: null, replanCount: run.replanCount + 1 }, this.#policy),
    );
    const summary = clip(`mode ${input.from} -> ${input.to}: ${input.reason}`, 500);
    const exceeded = budgets.find((b) => !b.allowed);
    if (exceeded !== undefined) {
      const checkpoint = this.#controller.recordCheckpoint({
        runId: input.runId,
        taskId: input.taskId ?? null,
        reason: 'mode-transition-rejected',
        fromMode: input.from,
        toMode: input.to,
        summary: clip(`${summary}; ${exceeded.reason}`, 800),
      });
      return { ok: false, reason: 'RETRY_LIMIT_EXCEEDED', checkpoint, budgets };
    }

    if (input.to === 'E' && !this.#isApproved(input.runId, 'G-PLAN')) {
      const checkpoint = this.#controller.recordCheckpoint({
        runId: input.runId,
        taskId: input.taskId ?? null,
        reason: 'mode-transition-approval-required',
        fromMode: input.from,
        toMode: input.to,
        summary,
      });
      const approval = this.#requestApprovalIfNeeded(input.runId, 'G-PLAN', 'escalation to Mode E');
      pauseRunIfPossible(this.#controller, this.#storage, input.runId);
      return { ok: false, reason: 'APPROVAL_REQUIRED', checkpoint, budgets, approval };
    }

    const checkpoint = this.#controller.recordCheckpoint({
      runId: input.runId,
      taskId: input.taskId ?? null,
      reason: 'mode-transition',
      fromMode: input.from,
      toMode: input.to,
      summary,
    });
    const replanned = this.#controller.transitionRun(input.runId, 'REPLAN');
    return { ok: true, checkpoint, replanCount: replanned.replanCount, budgets };
  }

  // -------------------------------------------------------------------------
  // 親モデル切替・再起動復旧
  // -------------------------------------------------------------------------

  /** 注入済みの `threadControl` で親モデルを切り替える（`switchParentModel` の薄い委譲）。 */
  switchParentModel(input: Omit<SwitchParentModelInput, 'controller' | 'storage' | 'policy' | 'threadControl'>): Promise<SwitchParentModelResult> {
    if (this.#threadControl === null) throw new Error('threadControl port is not configured');
    return switchParentModel({ ...input, controller: this.#controller, storage: this.#storage, policy: this.#policy, threadControl: this.#threadControl });
  }

  /** 再起動復旧。ControllerCore の照合だけを行い、起動は一切しない（二重起動ゼロ）。 */
  async recoverOnRestart(): Promise<RecoveryReport> {
    const report = await this.#controller.recoverOnRestart();
    if (report.relaunched !== 0) throw new Error('recovery must never relaunch');
    return report;
  }

  // -------------------------------------------------------------------------
  // 内部ヘルパー
  // -------------------------------------------------------------------------

  /** 正常系の前進で Run を `target` まで進める（既に到達済みなら何もしない）。進められなければ false。 */
  #advanceRunTo(runId: string, target: 'RUNNING' | 'VERIFYING'): boolean {
    for (let i = 0; i < 8; i += 1) {
      const run = this.#storage.runs.get(runId);
      if (run === null) return false;
      if (run.status === target) return true;
      const next = RUN_FORWARD[run.status];
      if (next === undefined) return false;
      this.#controller.transitionRun(runId, next);
    }
    return false;
  }

  /** 最新の承認記録（品質ゲートと共通の `selectLatestApproval` で判定。approved のみ通過）。 */
  #latestApproval(runId: string, gate: ApprovalGateId): ApprovalRecord | null {
    return selectLatestApproval(this.#storage.approvals.listByRun(runId), gate);
  }

  #isApproved(runId: string, gate: ApprovalGateId): boolean {
    return this.#latestApproval(runId, gate)?.status === 'approved';
  }

  #requestApprovalIfNeeded(runId: string, gate: ApprovalGateId, note: string): ApprovalRecord {
    const latest = this.#latestApproval(runId, gate);
    if (latest !== null && latest.status === 'pending') return latest;
    return this.#controller.requestApproval({ runId, gate, note: clip(note, 300) });
  }

  /**
   * 承認ゲートを検査する。未承認なら承認要求（既存の pending は再利用）とチェックポイントを残して停止結果を返す。
   * 却下済みは再要求せず `APPROVAL_REJECTED`。`pauseRun: false`（G-RESULT）は Run を VERIFYING に留める。
   */
  #approvalBlock(state: RunState, gate: ApprovalGateId, pauseRun: boolean): DagRunResult | null {
    const latest = this.#latestApproval(state.runId, gate);
    if (latest?.status === 'approved') return null;
    const rejected = latest?.status === 'rejected';
    const approval = rejected && latest !== null ? latest : this.#requestApprovalIfNeeded(state.runId, gate, `approval required: ${gate}`);
    const reason: DagHaltReason = rejected ? 'APPROVAL_REJECTED' : 'APPROVAL_REQUIRED';
    const checkpoint = this.#controller.recordCheckpoint({
      runId: state.runId,
      reason: `approval-required:${gate}`,
      summary: clip(`${gate} ${rejected ? 'rejected' : 'pending'}; execution halted until approved`, 300),
    });
    const runStatus = pauseRun ? pauseRunIfPossible(this.#controller, this.#storage, state.runId) : (this.#storage.runs.get(state.runId)?.status ?? null);
    return { ...this.#result(state, 'paused', reason, [`gate=${gate}`]), runStatus, approval, checkpoint };
  }

  #result(
    state: RunState,
    status: DagRunResult['status'],
    reason: DagHaltReason,
    details: readonly string[],
    stepId?: string,
    extra: { failover?: QuotaFailoverResult; checkpoint?: CheckpointRecord; approval?: ApprovalRecord } = {},
  ): DagRunResult {
    return {
      status,
      reason,
      runStatus: this.#storage.runs.get(state.runId)?.status ?? null,
      effectiveMode: state.mode,
      concurrencyLimit: this.concurrencyFor(state.mode),
      completedStepIds: [...state.completed],
      details: details.map((d) => clip(d, 300)),
      ...(stepId === undefined ? {} : { stepId }),
      ...this.#handoffsFor(state),
      ...extra,
    };
  }

  /** 停止チェックポイントを残し、Run を `PAUSED` にして停止結果を返す（既存のチェックポイントがあれば重ねて記録しない）。 */
  #halt(
    state: RunState,
    reason: DagHaltReason,
    details: readonly string[],
    extra: { stepId?: string; failover?: QuotaFailoverResult; checkpoint?: CheckpointRecord; approval?: ApprovalRecord } = {},
  ): DagRunResult {
    const { stepId, ...rest } = extra;
    const checkpoint =
      extra.checkpoint ??
      this.#controller.recordCheckpoint({
        runId: state.runId,
        reason: `dag-paused:${reason}`,
        summary: clip(`${reason}${stepId === undefined ? '' : ` at ${stepId}`}: ${details.join('; ')}; completed=${state.completed.size}; work preserved`, 1000),
      });
    pauseRunIfPossible(this.#controller, this.#storage, state.runId);
    return this.#result(state, 'paused', reason, details, stepId, { ...rest, checkpoint });
  }
}
