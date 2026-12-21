/**
 * 独立レビューの収束規則（AO-031 / AO-004 §6.4）。
 */
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { loadPolicyConfig, mergePolicies } from '../../src/core/config/loader.ts';
import { PolicyConfigSchema, ReviewImpactSchema, ReviewSubjectSchema } from '../../src/core/contracts/schemas.ts';
import type { ReviewFinding } from '../../src/core/contracts/schemas.ts';
import { evaluateQualityGate } from '../../src/core/quality-gate/gate.ts';
import { decideReview, isBlockingFinding, maxReviewRounds } from '../../src/core/review/convergence.ts';

const root = join(import.meta.dirname, '..', '..');
const finding = (over: Partial<ReviewFinding> = {}): ReviewFinding => ({ id: 'F1', severity: 'HIGH', subject: 'product', impact: 'regression', ...over });

describe('レビューの収束規則（AO-031）', () => {
  it('全組み合わせ: 止めるのは CI 失敗と、製品の後退・安全性・データ破損・受入未達（LOW と既存の問題を除く）だけ', () => {
    const blocked = new Set<string>();
    for (const severity of ['HIGH', 'MEDIUM', 'LOW'] as const) {
      for (const subject of ReviewSubjectSchema.options) {
        for (const impact of ReviewImpactSchema.options) {
          for (const preExisting of [undefined, false, true]) {
            const f: ReviewFinding = { id: 'F', severity, subject, impact, ...(preExisting === undefined ? {} : { preExisting }) };
            if (isBlockingFinding(f)) blocked.add([severity, subject, impact, preExisting === true ? 'old' : 'new'].join(' '));
          }
        }
      }
    }
    const expected: string[] = [];
    for (const severity of ['HIGH', 'MEDIUM', 'LOW']) {
      for (const subject of ['product', 'verification', 'documentation']) {
        expected.push(`${severity} ${subject} ci-failure new`, `${severity} ${subject} ci-failure old`);
      }
    }
    for (const severity of ['HIGH', 'MEDIUM']) {
      for (const impact of ['regression', 'safety-violation', 'data-corruption', 'acceptance-unmet']) expected.push(`${severity} product ${impact} new`);
      expected.push(`${severity} product acceptance-unmet old`);
    }
    assert.deepEqual([...blocked].sort(), expected.sort());
  });

  it('止める指摘がある限り、上限未満は修正差分の再レビュー、上限以降は必ず escalate（自動で続けない）', () => {
    const findings = [finding(), finding({ id: 'F2', subject: 'verification', impact: 'other' })];
    assert.deepEqual(decideReview({ round: 1, maxRounds: 2, findings }), {
      decision: 'fix-and-rereview',
      round: 1,
      maxRounds: 2,
      blocking: ['F1'],
      deferred: ['F2'],
      reclassify: [],
      nextReview: { round: 2, scope: 'fix-diff-only' },
    });
    for (const round of [2, 3, 9]) {
      const d = decideReview({ round, maxRounds: 2, findings });
      assert.equal(d.decision, 'escalate');
      assert.equal(d.nextReview, null);
    }
  });

  it('止める指摘がなければ何回目でも accept。HIGH の other は分類の見直し対象として示す', () => {
    assert.equal(decideReview({ round: 1, maxRounds: 2, findings: [] }).decision, 'accept');
    const d = decideReview({ round: 5, maxRounds: 2, findings: [finding({ impact: 'other' })] });
    assert.equal(d.decision, 'accept');
    assert.deepEqual(d.reclassify, ['F1']);
  });

  it('PR #71 の実例: 本体の後退（R16）は止め、検査側だけの指摘（R21）は止めない', () => {
    const r16 = [
      finding({ id: 'R16-H1' }),
      finding({ id: 'R16-M1', severity: 'MEDIUM', subject: 'verification', impact: 'other' }),
      finding({ id: 'R16-M2', severity: 'MEDIUM', subject: 'verification', impact: 'other' }),
      finding({ id: 'R16-L1', severity: 'LOW', subject: 'documentation', impact: 'other' }),
    ];
    assert.deepEqual(decideReview({ round: 1, maxRounds: 2, findings: r16 }).blocking, ['R16-H1']);
    const r21 = [
      finding({ id: 'R21-M1', severity: 'MEDIUM', subject: 'verification', impact: 'other' }),
      finding({ id: 'R21-M2', severity: 'MEDIUM', subject: 'verification', impact: 'other' }),
      finding({ id: 'R21-L1', severity: 'LOW', subject: 'documentation', impact: 'other' }),
    ];
    assert.equal(decideReview({ round: 2, maxRounds: 2, findings: r21 }).decision, 'accept');
  });

  it('review.maxRounds: 省略時は 2。上書きは減らせるが、省略した既定からも増やせない', () => {
    const base = loadPolicyConfig(join(root, 'config', 'policies.yaml'));
    // maxRounds を持たない既存の policies.yaml
    const legacy = PolicyConfigSchema.parse({ ...base, review: { independentFor: base.review.independentFor } });
    assert.equal(maxReviewRounds(base), 2);
    assert.equal(legacy.review.maxRounds, undefined);
    assert.equal(maxReviewRounds(legacy), 2);
    assert.equal(maxReviewRounds(mergePolicies(base, { review: { maxRounds: 1 } })), 1);
    assert.throws(() => mergePolicies(legacy, { review: { maxRounds: 3 } }), /review\.maxRounds: 3 exceeds 2/);
  });

  it('品質ゲート: findings を渡すと止める指摘だけを数える。独立レビューの必須は緩まない', () => {
    const codes = (findings: ReviewFinding[], reviewer = 'reviewer-model'): string[] =>
      evaluateQualityGate({
        risk: 'high',
        checks: [],
        implementerModels: [{ modelId: 'impl-model' }],
        review: { reviewer: { modelId: reviewer }, completed: true, findings },
      }).failures.map((f) => f.code);
    assert.ok(codes([finding()]).includes('REVIEW_BLOCKING_FINDINGS'));
    const deferredOnly = [finding({ subject: 'verification', impact: 'other' })];
    assert.ok(!codes(deferredOnly).includes('REVIEW_BLOCKING_FINDINGS'));
    assert.ok(codes(deferredOnly, 'impl-model').includes('REVIEW_NOT_INDEPENDENT'));
  });
});
