/**
 * 保守的な失敗分類と、永続化された累積リトライ予算の評価（AO-004 §5 / AO-005 §8）。
 *
 * 分類の原則:
 * - 明示的な証拠があるときだけ特定の種別にする。証拠が曖昧なら `unknown` に縮退する。
 * - `rateLimitResetAt` だけでは使用枠の枯渇とみなさない（Phase 0 MED-3）。リセット時刻は
 *   通常の応答にも付くため、明示的なエラーコードかメッセージが無ければ `unknown` にする。
 * - 状態文字列は正規化して比較する（`needs-input` / `needs_input` / `waiting` は同じ扱い）。
 * - 分類結果の `evidence` には固定ラベルだけを入れ、入力のメッセージ本文は持ち込まない
 *   （生の stderr を永続化境界へ通さないため）。
 */
import { createHash } from 'node:crypto';
import type { AttemptRecord, FailureKind, PolicyConfig, RouteKey } from '../contracts/schemas.ts';
import type { RetryLimitName } from '../state-machine/state-machine.ts';

// ---------------------------------------------------------------------------
// 分類
// ---------------------------------------------------------------------------

export interface FailureSignal {
  exitCode?: number | null;
  status?: string;
  errorCode?: string;
  /** 診断用の自由文。分類にのみ使い、結果にも永続化にも含めない。 */
  message?: string;
  rateLimitResetAt?: string | null;
}

export type RecoveryAction =
  | 'stop_cancelled'
  | 'pause_for_user'
  | 'reroute_other_pool'
  | 'backoff_retry_same_route'
  | 'fix_and_retry'
  | 'replan_or_escalate'
  | 'inspect_logs_no_quota_assumption';

export interface FailureClassification {
  kind: FailureKind;
  action: RecoveryAction;
  /** 何らかの再試行（同一ルート・別ルート・再計画）の対象になり得るか。予算の判定は別。 */
  retryable: boolean;
  /** より上位のモデルへ切り替える根拠があるか。インフラ起因では常に false。 */
  escalateModel: boolean;
  /** 使用枠の枯渇とみなすか。明示的な証拠があるときだけ true。 */
  assumeQuotaExhausted: boolean;
  /** 明示的な証拠に基づくリセット時刻。証拠が無ければ null。 */
  retryAfter: string | null;
  /** 判定根拠の固定ラベル（入力の自由文は含めない）。 */
  evidence: string[];
}

/** 英数字以外を除いた小文字。`needs-input` と `needs_input` を同一視する。 */
function normalizeToken(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]/g, '');
}

const CANCELLED_STATUSES: ReadonlySet<string> = new Set(['cancelled', 'canceled', 'interrupted', 'aborted']);
const CANCELLED_CODES: ReadonlySet<string> = new Set(['cancelled', 'canceled']);

const INPUT_STATUSES: ReadonlySet<string> = new Set([
  'needsinput',
  'waiting',
  'waitingforinput',
  'awaitinginput',
  'needsapproval',
  'approvalrequired',
  'awaitingapproval',
  'permissionrequired',
]);
const INPUT_CODES: ReadonlySet<string> = new Set(['permissiondenied', 'approvalrequired', 'needsinput', 'inputrequired']);
const INPUT_MESSAGE =
  /\b(?:permission denied|permission required|approval required|requires? (?:user )?approval|needs? (?:user )?input|input required|waiting for (?:user )?input|awaiting (?:user )?(?:input|approval))\b/i;

const QUOTA_CODES: ReadonlySet<string> = new Set(['ratelimitexceeded', 'usagelimitexceeded', 'http429', 'quotaexceeded']);
const QUOTA_MESSAGE =
  /\b(?:rate[ _-]?limit(?:ed| exceeded| reached)?|usage[ _-]?limit(?: exceeded| reached)?|quota[ _-]?exceeded|exceeded (?:your )?(?:current )?quota|too many requests|(?:http|status|code|error)[ :_-]*429)\b/i;

const TRANSIENT_CODES: ReadonlySet<string> = new Set([
  'timeout',
  'etimedout',
  'econnreset',
  'econnrefused',
  'enotfound',
  'eaiagain',
  'epipe',
  'networkerror',
  'http502',
  'http503',
  'http504',
]);
const TRANSIENT_MESSAGE =
  /\b(?:timed? ?out|etimedout|econnreset|econnrefused|enotfound|eai_again|socket hang up|network error|connection (?:reset|refused)|bad gateway|service unavailable|gateway timeout|(?:http|status|code|error)[ :_-]*50[234])\b/i;

const CODE_TEST_CODES: ReadonlySet<string> = new Set([
  'testfailed',
  'testfailure',
  'testsfailed',
  'typecheckfailure',
  'typecheckfailed',
  'lintfailure',
  'lintfailed',
  'buildfailure',
  'buildfailed',
]);
const CODE_TEST_MESSAGE =
  /\b(?:tests? failed|test failures?|failing tests?|typecheck(?:ing)? failed|type ?check error|type errors?|lint(?:ing)? (?:failed|errors?)|build failed|compilation failed)\b/i;

const DESIGN_CODES: ReadonlySet<string> = new Set([
  'qualitygaterejected',
  'qualitygatefailed',
  'architecturemismatch',
  'specviolation',
  'reviewrejected',
]);
const DESIGN_MESSAGE =
  /\b(?:quality gate (?:rejected|failed)|architecture mismatch|spec(?:ification)? violation|design rejected|review rejected)\b/i;

function result(kind: FailureKind, evidence: string[], retryAfter: string | null = null): FailureClassification {
  switch (kind) {
    case 'cancelled':
      return { kind, action: 'stop_cancelled', retryable: false, escalateModel: false, assumeQuotaExhausted: false, retryAfter, evidence };
    case 'permission_or_input_required':
      return { kind, action: 'pause_for_user', retryable: false, escalateModel: false, assumeQuotaExhausted: false, retryAfter, evidence };
    case 'quota_rate_limit':
      return { kind, action: 'reroute_other_pool', retryable: true, escalateModel: false, assumeQuotaExhausted: true, retryAfter, evidence };
    case 'transient_infra':
      return { kind, action: 'backoff_retry_same_route', retryable: true, escalateModel: false, assumeQuotaExhausted: false, retryAfter, evidence };
    case 'code_test_failure':
      return { kind, action: 'fix_and_retry', retryable: true, escalateModel: false, assumeQuotaExhausted: false, retryAfter, evidence };
    case 'design_quality_failure':
      return { kind, action: 'replan_or_escalate', retryable: true, escalateModel: true, assumeQuotaExhausted: false, retryAfter, evidence };
    case 'unknown':
      return {
        kind,
        action: 'inspect_logs_no_quota_assumption',
        retryable: false,
        escalateModel: false,
        assumeQuotaExhausted: false,
        retryAfter,
        evidence,
      };
  }
}

/** 構造化されたエラーコード → 種別。自由文より常に優先する（M3）。 */
function kindForCode(code: string): { kind: FailureKind; evidence: string } | null {
  if (CANCELLED_CODES.has(code)) return { kind: 'cancelled', evidence: 'errorCode:cancelled' };
  if (INPUT_CODES.has(code)) return { kind: 'permission_or_input_required', evidence: 'errorCode:permission' };
  if (QUOTA_CODES.has(code)) return { kind: 'quota_rate_limit', evidence: 'errorCode:quota' };
  if (TRANSIENT_CODES.has(code)) return { kind: 'transient_infra', evidence: 'errorCode:transient' };
  if (CODE_TEST_CODES.has(code)) return { kind: 'code_test_failure', evidence: 'errorCode:code-test' };
  if (DESIGN_CODES.has(code)) return { kind: 'design_quality_failure', evidence: 'errorCode:design-quality' };
  return null;
}

/**
 * 失敗シグナルを保守的に分類する。優先順位は
 * 1. 構造化シグナル: 取消状態 > 既知の `errorCode`（M3: 自由文より優先）> 入力待ち状態 > exitCode 2
 * 2. 自由文のヒューリスティック: permission_or_input_required > quota_rate_limit > transient_infra
 *    > code_test_failure > design_quality_failure
 * 3. どれにも当たらなければ unknown。
 *
 * 例: `{ errorCode: 'test_failure', message: 'rate limit tests failed' }` は code_test_failure になり、
 * 本文中の "rate limit" で使用枠の枯渇を仮定しない。
 */
export function classifyFailure(signal: FailureSignal): FailureClassification {
  const status = typeof signal.status === 'string' ? normalizeToken(signal.status) : '';
  const code = typeof signal.errorCode === 'string' ? normalizeToken(signal.errorCode) : '';
  const message = typeof signal.message === 'string' ? signal.message : '';
  const hasResetAt = typeof signal.rateLimitResetAt === 'string' && signal.rateLimitResetAt !== '';
  const resetAt = hasResetAt ? (signal.rateLimitResetAt ?? null) : null;

  if (CANCELLED_STATUSES.has(status)) return result('cancelled', ['status:cancelled']);

  const byCode = kindForCode(code);
  if (byCode !== null) {
    if (byCode.kind === 'quota_rate_limit') {
      return result('quota_rate_limit', hasResetAt ? [byCode.evidence, 'rateLimitResetAt'] : [byCode.evidence], resetAt);
    }
    return result(byCode.kind, [byCode.evidence]);
  }

  if (INPUT_STATUSES.has(status)) return result('permission_or_input_required', ['status:needs-input']);
  if (signal.exitCode === 2) return result('permission_or_input_required', ['exitCode:2']);

  if (INPUT_MESSAGE.test(message)) return result('permission_or_input_required', ['message:permission-or-input']);
  if (QUOTA_MESSAGE.test(message)) {
    return result('quota_rate_limit', hasResetAt ? ['message:quota', 'rateLimitResetAt'] : ['message:quota'], resetAt);
  }
  if (TRANSIENT_MESSAGE.test(message)) return result('transient_infra', ['message:transient']);
  if (CODE_TEST_MESSAGE.test(message)) return result('code_test_failure', ['message:code-test']);
  if (DESIGN_MESSAGE.test(message)) return result('design_quality_failure', ['message:design-quality']);

  // リセット時刻だけでは枯渇とみなさない（MED-3）
  return result('unknown', hasResetAt ? ['rateLimitResetAt-without-quota-evidence'] : []);
}

/** ステップ単体の入力待ちだけを表す状態（承認・権限の待ちや、単なる `waiting` は含めない）。 */
const PURE_INPUT_STATUSES: ReadonlySet<string> = new Set(['needsinput', 'waitingforinput', 'awaitinginput']);
const PURE_INPUT_CODES: ReadonlySet<string> = new Set(['needsinput', 'inputrequired']);
/** 正規化済みメッセージ全体が一致すべき、純粋な入力待ちの定型句（文中に含まれるだけでは不可）。 */
const PURE_INPUT_PHRASE =
  /^(?:needs (?:user )?input|(?:user )?input required|waiting for (?:user )?input|awaiting (?:user )?input)$/;

/**
 * 保留判定に使う構造化シグナル（状態・`errorCode`）の生の形。ASCII 英字の語を `_` / `-` / 空白 1 つで区切ったものだけを許す。
 * `normalizeToken` は ASCII 英数字以外を捨てるため、日本語・全角・改行を含む値が「未指定」に化けて許可リストを通るのを防ぐ。
 */
const STRUCTURED_TOKEN = /^[A-Za-z]+(?:[ _-][A-Za-z]+)*$/;

/** 小文字化し、`_` / `-` を空白にして空白を圧縮し、末尾の句読点を除く（`Needs_Input.` → `needs input`）。 */
function normalizePhrase(value: string): string {
  return value
    .toLowerCase()
    .replace(/[_-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[\s.!?,;:。！？、]+$/u, '');
}

/**
 * 失敗が「そのステップ単体の入力待ち」と明確に確認でき、独立したステップを止めずに保留してよいかを判定する（AO-025）。
 * `classifyFailure` の分類結果は変えず、完遂ポリシーの保留可否だけを許可リスト方式で判断する別関数。
 * 許可リストに載らないものは、承認・権限・使用量・課金・品質ゲートの証拠が併存するかを問わず false（従来どおり全体停止）。
 * 安全側の誤判定（例: `no approval required` が false になる）は許容する。
 *
 * true にする条件（すべて満たすこと）:
 * - 分類が `permission_or_input_required` である。
 * - 入力待ちの積極的な証拠がある: 状態が `needs-input` / `waiting-for-input` / `awaiting-input`、または
 *   `errorCode` が `needs_input` / `input_required`。単なる `waiting` や `exitCode: 2` だけでは足りない。
 *   状態・`errorCode` のどちらかが指定されているなら、指定された側がこの許可リストに含まれること。
 *   指定された値は正規化前に ASCII 英字の語と `_` / `-` / 空白の区切りだけでできていること（日本語・全角・改行・空文字は false）。
 * - メッセージが空、または正規化後（小文字化・`_` / `-` の空白化・空白の圧縮・末尾の句読点除去）の全体が
 *   `needs input` / `input required` / `waiting for input` / `awaiting input`（`user` 入りを含む）の定型句と一致する。
 *   文中に定型句を含むだけの混在メッセージ・日本語・不明な自由文は false。
 * - `rateLimitResetAt` がない。
 */
export function isDeferrableInputWait(signal: FailureSignal): boolean {
  if (classifyFailure(signal).kind !== 'permission_or_input_required') return false;
  // 指定された状態・errorCode は、正規化の前に生の形を検証する（正規化で空・別値になる値は安全側で拒否）
  for (const raw of [signal.status, signal.errorCode]) {
    if (raw !== undefined && raw !== null && (typeof raw !== 'string' || !STRUCTURED_TOKEN.test(raw))) return false;
  }
  const status = typeof signal.status === 'string' ? normalizeToken(signal.status) : '';
  const code = typeof signal.errorCode === 'string' ? normalizeToken(signal.errorCode) : '';
  // 指定済みのメッセージは文字列に限り、正規化で空になる値（`???` 等）を「空」とみなさない
  if (signal.message !== undefined && signal.message !== null && typeof signal.message !== 'string') return false;
  const rawMessage = typeof signal.message === 'string' ? signal.message.trim() : '';
  const message = normalizePhrase(rawMessage);
  if (rawMessage !== '' && message === '') return false;

  // 型によらず、何らかのリセット時刻が指定されていれば使用量制限の証拠として保留しない（数値の Unix 時刻なども含む）
  if (signal.rateLimitResetAt !== undefined && signal.rateLimitResetAt !== null && signal.rateLimitResetAt !== '') return false;
  if (status !== '' && !PURE_INPUT_STATUSES.has(status)) return false;
  if (code !== '' && !PURE_INPUT_CODES.has(code)) return false;
  if (status === '' && code === '') return false;
  return message === '' || PURE_INPUT_PHRASE.test(message);
}

// ---------------------------------------------------------------------------
// 累積リトライ予算
// ---------------------------------------------------------------------------

export type RetryBudgetPolicy = Pick<PolicyConfig, 'maxAttemptsPerTask' | 'maxModelSwitches' | 'maxSameFailureRetries'>;

export interface RetryBudgetCounts {
  /** 次の attempt を含めた累積の実効試行回数（各 attempt の内部リトライを含む）。 */
  effectiveAttempts: number;
  /** 次の attempt を含めた累積のルート切替回数。 */
  modelSwitches: number;
  /** 次の attempt を含めた、直近の失敗種別に対する累積リトライ回数。 */
  sameFailureRetries: number;
}

export interface RetryBudgetEvaluation {
  allowed: boolean;
  exceededLimit: RetryLimitName | null;
  counts: RetryBudgetCounts;
  reason: string;
}

/**
 * ルートの衝突不能かつ伏せ字化で崩れない正規識別子（`rt_<32 hex>`）。
 * `[providerInstanceId, modelId, reasoningEffort]` の JSON タプルを SHA-256 で不可逆ハッシュ化するため、
 * - 区切り文字 `::` を含む ID 同士が衝突しない
 * - 40 桁 hex 等のモデル ID が保存時の伏せ字化で同一 `[REDACTED:HEX]` に潰れて切替上限を迂回できない（HIGH-4）
 * - `_` が単語文字のため `redactText` の `LONG_HEX` 境界に掛からず永続化前後で同一性を保つ
 */
export function canonicalRouteId(route: RouteKey): string {
  const payload = JSON.stringify([route.providerInstanceId, route.modelId, route.reasoningEffort]);
  const digest = createHash('sha256').update(payload, 'utf8').digest('hex').slice(0, 32);
  return `rt_${digest}`;
}

/**
 * 次の attempt を起動してよいかを、永続化済みの attempt 履歴と再計画回数から累積で評価する。
 *
 * - effectiveAttempts = Σ(1 + 各 attempt の internalRetryCount) + replanCount + 1 + next.internalRetryCount
 *   （AO-004 §5: 昇格・降格による再計画回数も `maxAttemptsPerTask` 累積上限に加算する: M-2）
 * - modelSwitches = attempt 順（ordinal 昇順）に並べたルート列 + 次のルートの隣接差分の数。次のルートは
 *   `RouteKey` から `canonicalRouteId` で導出する（`null` は直近の attempt と同じルートで続行する意味）
 * - sameFailureRetries = 直近に失敗した種別と同じ failureKind を持つ過去 attempt の数（連続でなくても累積）
 *
 * 各値が上限以下なら許可する。判定順は maxAttemptsPerTask → maxModelSwitches → maxSameFailureRetries。
 */
export function evaluateRetryBudget(
  attempts: readonly AttemptRecord[],
  next: { route: RouteKey | null; internalRetryCount?: number; replanCount?: number },
  policy: RetryBudgetPolicy,
): RetryBudgetEvaluation {
  const ordered = [...attempts].sort((a, b) => a.ordinal - b.ordinal);
  const history = ordered.map((a) => a.routeId).filter((r): r is string => r !== null);
  const nextRouteId = next.route === null ? (history.at(-1) ?? null) : canonicalRouteId(next.route);

  const nextInternal = Math.max(0, Math.trunc(next.internalRetryCount ?? 0));
  const replans = Math.max(0, Math.trunc(next.replanCount ?? 0));
  const effectiveAttempts =
    ordered.reduce((sum, a) => sum + 1 + Math.max(0, a.internalRetryCount ?? 0), 0) + replans + 1 + nextInternal;

  const routes = nextRouteId === null ? history : [...history, nextRouteId];
  let modelSwitches = 0;
  for (let i = 1; i < routes.length; i += 1) {
    if (routes[i] !== routes[i - 1]) modelSwitches += 1;
  }

  const lastFailure = [...ordered].reverse().find((a) => a.failureKind !== null)?.failureKind ?? null;
  const sameFailureRetries = lastFailure === null ? 0 : ordered.filter((a) => a.failureKind === lastFailure).length;

  const counts: RetryBudgetCounts = { effectiveAttempts, modelSwitches, sameFailureRetries };

  if (effectiveAttempts > policy.maxAttemptsPerTask) {
    return {
      allowed: false,
      exceededLimit: 'maxAttemptsPerTask',
      counts,
      reason: `effective attempts ${effectiveAttempts} would exceed maxAttemptsPerTask ${policy.maxAttemptsPerTask}`,
    };
  }
  if (modelSwitches > policy.maxModelSwitches) {
    return {
      allowed: false,
      exceededLimit: 'maxModelSwitches',
      counts,
      reason: `route switches ${modelSwitches} would exceed maxModelSwitches ${policy.maxModelSwitches}`,
    };
  }
  if (sameFailureRetries > policy.maxSameFailureRetries) {
    return {
      allowed: false,
      exceededLimit: 'maxSameFailureRetries',
      counts,
      reason: `retries after ${lastFailure ?? 'failure'} ${sameFailureRetries} would exceed maxSameFailureRetries ${policy.maxSameFailureRetries}`,
    };
  }
  return { allowed: true, exceededLimit: null, counts, reason: 'within retry budget' };
}
