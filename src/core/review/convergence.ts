/**
 * 独立レビューの収束規則（AO-031 / AO-004 §6.4）。
 *
 * レビューの指摘を「止める指摘」と「記録だけの指摘」に決定的に仕分け、再レビューの回数に上限を設ける。
 * 検査ツールや文書への指摘で再レビューが終わらなくなること、上限を超えて自動で繰り返すことを防ぐ。
 * 独立レビューの要否（I9）・承認ゲート・課金の規則は、ここでは一切変えない。
 */
import type { PolicyConfig, ReviewFinding } from '../contracts/schemas.ts';

/** `review.maxRounds` を省略したときの上限（初回レビュー + 修正差分の再レビュー 1 回）。 */
export const DEFAULT_MAX_REVIEW_ROUNDS = 2;

/**
 * - `accept`: 止める指摘なし。記録だけの指摘は Issue / PR に残して先へ進む。
 * - `fix-and-rereview`: 止める指摘だけを直し、修正差分だけを再レビューする。
 * - `escalate`: 上限に達しても止める指摘が残る。自動では続けず、範囲の縮小・中止・受容をユーザーに確認する。
 */
export type ReviewDecisionKind = 'accept' | 'fix-and-rereview' | 'escalate';

export interface ReviewDecision {
  decision: ReviewDecisionKind;
  round: number;
  maxRounds: number;
  /** 止める指摘の ID。 */
  blocking: string[];
  /** 記録だけの指摘の ID。 */
  deferred: string[];
  /** `HIGH` なのに製品への影響が `other` の指摘の ID。止めないが、分類を見直して報告する。 */
  reclassify: string[];
  /** 次に許されるレビュー。`fix-and-rereview` 以外では null。 */
  nextReview: { round: number; scope: 'fix-diff-only' } | null;
}

/** 有効なレビュー回数の上限。 */
export function maxReviewRounds(policy: Pick<PolicyConfig, 'review'>): number {
  return policy.review.maxRounds ?? DEFAULT_MAX_REVIEW_ROUNDS;
}

/** 指摘がマージ・完了を止めるか。CI 失敗は対象・重大度を問わず止める。 */
export function isBlockingFinding(finding: ReviewFinding): boolean {
  if (finding.impact === 'ci-failure') return true;
  if (finding.subject !== 'product' || finding.impact === 'other' || finding.severity === 'LOW') return false;
  // 変更前からある問題は別 Issue にする。ただし受入条件の未達は、変更前からあっても今回の変更で満たすべきもの
  return finding.preExisting !== true || finding.impact === 'acceptance-unmet';
}

/**
 * レビュー 1 回分の結果から次の行動を決める。
 * `round` は変更（PR）単位の通算回数（1 始まり）。レビュアーやスレッドを替えても戻さない。
 */
export function decideReview(input: { round: number; maxRounds: number; findings: readonly ReviewFinding[] }): ReviewDecision {
  const { round, maxRounds, findings } = input;
  const blocking = findings.filter(isBlockingFinding).map((f) => f.id);
  const decision: ReviewDecisionKind = blocking.length === 0 ? 'accept' : round < maxRounds ? 'fix-and-rereview' : 'escalate';
  return {
    decision,
    round,
    maxRounds,
    blocking,
    deferred: findings.filter((f) => !isBlockingFinding(f)).map((f) => f.id),
    reclassify: findings.filter((f) => f.severity === 'HIGH' && f.subject === 'product' && f.impact === 'other').map((f) => f.id),
    nextReview: decision === 'fix-and-rereview' ? { round: round + 1, scope: 'fix-diff-only' } : null,
  };
}
