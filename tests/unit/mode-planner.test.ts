/**
 * AO-007 Wave 1: 決定的モードプランナー（AO-004 §4 / §6 / §9）の単体テスト
 *
 * AO-004 §9 の受入例 1–5、8 つの Mode D 抑止コード（個別）、5 つの修飾子、境界値、チェックポイント分割を検証する。
 * 実行: node --test tests/unit/mode-planner.test.ts
 */
import assert from 'node:assert/strict';
import { dirname, join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadPolicyConfig, mergePolicies } from '../../src/core/config/loader.ts';
import { ExecutionModeDecisionSchema, SuppressionCodeSchema } from '../../src/core/contracts/schemas.ts';
import type {
  ExecutionEnvironment,
  ExecutionMode,
  PolicyConfig,
  RiskLevel,
  SkillModifier,
  SuppressionCode,
  TaskAnalysis,
} from '../../src/core/contracts/schemas.ts';
import { applyRiskFloor, level5, planExecutionMode } from '../../src/core/mode-planner/planner.ts';
import type { ModePlannerInput, PlanMetrics, ProceedResult } from '../../src/core/mode-planner/planner.ts';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const NOW = '2026-12-18T00:00:00.000Z';
const policy: PolicyConfig = loadPolicyConfig(join(repoRoot, 'config', 'policies.yaml'));

// ---------------------------------------------------------------------------
// フィクスチャ
// ---------------------------------------------------------------------------

function env(over: Partial<ExecutionEnvironment> = {}): ExecutionEnvironment {
  return {
    isGitRepo: true,
    hasInitialCommit: true,
    baseCommit: 'abc1234',
    dirty: false,
    dirtyPaths: [],
    inProgressOperation: null,
    worktreeAvailable: true,
    freeChildSlots: 2,
    maxChildConcurrency: 2,
    observedAt: NOW,
    ...over,
  };
}

interface AnalysisOptions {
  kind?: TaskAnalysis['kind'];
  complexity?: number;
  load?: number;
  risk?: RiskLevel;
  floorReasons?: string[];
  separability?: 'none' | 'partial' | 'independent';
  allowedPaths?: string[];
  readOnlyPaths?: string[];
  ambiguity?: 'low' | 'medium' | 'high';
  openQuestions?: string[];
  minutes?: number;
  stage?: 'S0' | 'S1' | 'S2' | 'S2prime';
  complexityRange?: { low: number; high: number };
}

function analysis(o: AnalysisOptions = {}): TaskAnalysis {
  const complexity = o.complexity ?? 1;
  const load = o.load ?? 1;
  return {
    schemaVersion: 1,
    taskId: 'task-1',
    objective: 'sample objective',
    kind: o.kind ?? 'feature',
    complexity: {
      score: level5(complexity),
      rationale: 'r',
      confidence: 'high',
      ...(o.complexityRange ? { range: { low: level5(o.complexityRange.low), high: level5(o.complexityRange.high) } } : {}),
    },
    implementationLoad: { score: level5(load), rationale: 'r', confidence: 'high' },
    risk: { level: o.risk ?? 'normal', floorReasons: o.floorReasons ?? [] },
    scope: {
      repo: 'sample',
      allowedPaths: o.allowedPaths ?? ['src/a'],
      readOnlyPaths: o.readOnlyPaths ?? [],
      excludedPaths: [],
      dependencies: [],
      outOfScope: [],
    },
    separability: { level: o.separability ?? 'none' },
    ambiguity: { level: o.ambiguity ?? 'low', openQuestions: o.openQuestions ?? [] },
    requiredCapabilities: [],
    acceptanceCriteria: ['tests pass'],
    estimatedDemand: {
      entries: [
        { poolId: 'pool-a', role: 'parent-analysis', unit: 'window-percent', low: 0.1, high: 0.5, uncertainty: 'low', basis: 'heuristic' },
      ],
      totalUpperByPool: { 'pool-a': 1 },
      ...(o.minutes !== undefined ? { estimatedWallClockMinutes: { low: o.minutes / 2, high: o.minutes } } : {}),
    },
    assumptions: [],
    analysis: { method: 'parent-ai', stage: o.stage ?? 'S2', analyzedAt: NOW },
  };
}

/** 例 3（独立した 3 つのアダプター）: complexity 3 / load 5 / independent。 */
const ADAPTER_PATHS = ['adapters/a', 'adapters/b', 'adapters/c'];
const adapterAnalysis = (o: AnalysisOptions = {}): TaskAnalysis =>
  analysis({ complexity: 3, load: 5, separability: 'independent', allowedPaths: ADAPTER_PATHS, readOnlyPaths: ['contracts'], ...o });

/** AO-004 §9 例 3 の計画比較（直接 100/100/70点、委譲 80/100/80点、並列 85/55/85点）。 */
const EXAMPLE_METRICS: PlanMetrics = {
  direct: { demandUpper: 100, wallClockMinutes: 100, score: 70 },
  delegation: { demandUpper: 80, wallClockMinutes: 100, score: 80 },
  parallel: { demandUpper: 85, wallClockMinutes: 55, score: 85 },
};

function input(over: Partial<ModePlannerInput> & { analysis: TaskAnalysis }): ModePlannerInput {
  return { environment: env(), policy, modifier: 'default', quotaHeadroomOk: true, ...over };
}

/** 明確化ではなく計画を返したことを検証し、決定がスキーマを満たすことも確認する。 */
function plan(over: Partial<ModePlannerInput> & { analysis: TaskAnalysis }): ProceedResult {
  const result = planExecutionMode(input(over));
  assert.notEqual(result.action, 'clarify', JSON.stringify(result));
  if (result.action === 'clarify') throw new Error('unexpected clarify');
  assert.equal(ExecutionModeDecisionSchema.safeParse(result.decision).success, true);
  return result;
}

const candidate = (result: ProceedResult, mode: ExecutionMode) => {
  const found = result.decision.candidates.find((c) => c.mode === mode);
  assert.ok(found, `candidate ${mode}`);
  return found;
};

const implementUnits = (result: ProceedResult) => result.decision.units.filter((u) => u.role === 'implement');

function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

// ---------------------------------------------------------------------------
// AO-004 §9 受入例
// ---------------------------------------------------------------------------

describe('受入例 1: 低リスクの文言修正 → Mode A', () => {
  const result = plan({ analysis: analysis({ complexity: 1, load: 1, stage: 'S0' }) });

  it('Mode A・単一実装単位・委譲なし・レビュー不要', () => {
    const d = result.decision;
    assert.equal(d.mode, 'A');
    assert.equal(d.riskLevel, 'normal');
    assert.equal(d.units.length, 1);
    assert.equal(d.units[0]?.role, 'implement');
    assert.equal(d.units[0]?.isolation, 'none');
    assert.equal(d.units[0]?.packetRef, null);
    assert.equal(d.requiredReview, 'none');
    assert.deepEqual(d.approvalGates, []);
    assert.deepEqual(d.suppressions, []);
    assert.equal(d.concurrency.plannedPeak, 0);
    assert.equal(result.action, 'execute');
    assert.equal(result.dryRunOnly, false);
    assert.equal(result.readOnly, false);
  });

  it('助言のみの水準で、強制できない項目を列挙する', () => {
    assert.equal(result.decision.enforcement.level, 'advisory');
    assert.ok(result.decision.enforcement.unenforced.length > 0);
  });

  it('自明（S0）なので分析サブエージェントを起動しない', () => {
    assert.equal(result.analysisSubagentAllowed, false);
  });

  it('候補: C は load 不足、D は並列不適格、B は complexity 不足、E はリスク不足', () => {
    assert.ok(candidate(result, 'C').rejectedBy.includes('LOAD_BELOW_MIN'));
    assert.ok(candidate(result, 'D').rejectedBy.includes('SEPARABILITY_NONE'));
    assert.ok(candidate(result, 'B').rejectedBy.includes('COMPLEXITY_BELOW_MIN'));
    assert.ok(candidate(result, 'E').rejectedBy.includes('RISK_BELOW_HIGH'));
    assert.equal(candidate(result, 'A').eligible, true);
  });
});

describe('受入例 2: 密結合の難題 → Mode B（分割しない）', () => {
  const result = plan({
    analysis: analysis({ complexity: 5, load: 2, separability: 'none', ambiguity: 'medium', allowedPaths: ['src/state'] }),
    planMetrics: EXAMPLE_METRICS,
  });

  it('Mode B・実装単位 1・Tier 4・自己レビュー', () => {
    const d = result.decision;
    assert.equal(d.mode, 'B');
    assert.equal(implementUnits(result).length, 1);
    assert.equal(d.units[0]?.executor.minTier, 4);
    assert.equal(d.requiredReview, 'self');
    assert.deepEqual(d.approvalGates, []);
  });

  it('候補の除外理由: D は SEPARABILITY_NONE、C は LOAD_BELOW_MIN', () => {
    assert.ok(candidate(result, 'D').rejectedBy.includes('SEPARABILITY_NONE'));
    assert.ok(candidate(result, 'C').rejectedBy.includes('LOAD_BELOW_MIN'));
    assert.equal(candidate(result, 'B').eligible, true);
  });
});

describe('受入例 3: 独立した大規模変更（クリーンな Git）→ Mode D', () => {
  const result = plan({ analysis: adapterAnalysis(), planMetrics: EXAMPLE_METRICS });

  it('Mode D・3 単位・独立 worktree・所有範囲は互いに素・抑止なし', () => {
    const d = result.decision;
    assert.equal(d.mode, 'D');
    assert.deepEqual(d.suppressions, []);
    const units = implementUnits(result);
    assert.equal(units.length, 3);
    assert.deepEqual(units.map((u) => u.unitId), ['u1', 'u2', 'u3']);
    assert.deepEqual(units.map((u) => u.ownedPaths), ADAPTER_PATHS.map((p) => [p]));
    for (const u of units) {
      assert.equal(u.isolation, 'worktree');
      assert.deepEqual(u.dependsOn, []);
      assert.deepEqual(u.readOnlyPaths, ['contracts']);
    }
    assert.deepEqual(d.integration, { owner: 'parent', order: ['u1', 'u2', 'u3'] });
  });

  it('同時実行は上限 2（3 体並列ではない）で、自己レビュー', () => {
    assert.deepEqual(result.decision.concurrency, { maxChildren: 2, plannedPeak: 2, reviewerCounted: true });
    assert.equal(result.decision.requiredReview, 'self');
  });

  it('計画比較の数値を候補に記録する', () => {
    assert.deepEqual(candidate(result, 'D').planDemandUpper, { binding: 85 });
    assert.equal(candidate(result, 'D').wallClockMinutes, 55);
    assert.equal(candidate(result, 'D').eligible, true);
  });

  it('最大並列 3 の環境では 3 体並列にできる', () => {
    const wide: PolicyConfig = { ...policy, maxChildConcurrency: 3, modePolicy: { ...policy.modePolicy, maxChildConcurrency: 3 } };
    const r = plan({
      analysis: adapterAnalysis(),
      policy: wide,
      environment: env({ maxChildConcurrency: 3, freeChildSlots: 3 }),
      planMetrics: EXAMPLE_METRICS,
    });
    assert.equal(r.decision.mode, 'D');
    assert.deepEqual(r.decision.concurrency, { maxChildren: 3, plannedPeak: 3, reviewerCounted: true });
  });

  it('空きスロットが 3 に満たなくても、実効上限 min(env, policy, modePolicy) を超えない', () => {
    const r = plan({
      analysis: adapterAnalysis(),
      environment: env({ maxChildConcurrency: 3, freeChildSlots: 3 }),
      planMetrics: EXAMPLE_METRICS,
    });
    assert.equal(r.decision.concurrency.maxChildren, 2);
    assert.equal(r.decision.concurrency.plannedPeak, 2);
  });
});

describe('受入例 4: Mode D の自動抑止（8 コードを個別に検証）', () => {
  interface SuppressionCase {
    code: SuppressionCode;
    over: Partial<ModePlannerInput>;
  }
  const cases: SuppressionCase[] = [
    { code: 'GIT_NOT_INITIALIZED', over: { environment: env({ isGitRepo: false, hasInitialCommit: false, baseCommit: null }) } },
    { code: 'DIRTY_BASE_REPO', over: { environment: env({ dirty: true, dirtyPaths: ['docs/unrelated.md'] }) } },
    { code: 'SHARED_LOCKFILE_EDIT', over: { sharedLockfileConflict: true } },
    { code: 'SHARED_CONTRACT_EDIT', over: { sharedContractConflict: true } },
    { code: 'OVERLAPPING_OWNERSHIP', over: { overlappingOwnership: true } },
    { code: 'INSUFFICIENT_HEADROOM', over: { quotaHeadroomOk: false } },
    { code: 'INTEGRATION_RISK_HIGH', over: { integrationRiskHigh: true } },
    { code: 'WORKTREE_UNAVAILABLE', over: { environment: env({ worktreeAvailable: false }) } },
  ];

  it('テーブルが SuppressionCode の全 8 値を網羅している', () => {
    assert.deepEqual(cases.map((c) => c.code).sort(), [...SuppressionCodeSchema.options].sort());
  });

  for (const modifier of ['default', 'quality', 'plan'] as SkillModifier[]) {
    for (const { code, over } of cases) {
      it(`${code}: modifier=${modifier} でも免除されず、Mode C へ順次降格する`, () => {
        const result = plan({ analysis: adapterAnalysis(), planMetrics: EXAMPLE_METRICS, modifier, ...over });
        const d = result.decision;
        assert.equal(d.mode, 'C');
        assert.deepEqual(d.suppressions.map((s) => s.code), [code], '単一の原因だけが記録される');
        assert.ok(d.suppressions[0]?.detail.length ? d.suppressions[0].detail.length > 0 : false);
        assert.ok(candidate(result, 'D').rejectedBy.includes(code));
        assert.equal(candidate(result, 'D').eligible, false);
        assert.ok(d.reasons.some((r) => r.includes(code)));

        const units = result.draftUnits;
        assert.equal(units.length, 3);
        assert.deepEqual(units.map((u) => u.dependsOn), [[], ['u1'], ['u2']], '順次実行');
        for (const u of units) assert.equal(u.isolation, 'none', 'worktree は使わない');
        assert.equal(d.concurrency.plannedPeak, modifier === 'plan' ? 0 : 1);
        assert.equal(d.integration, undefined);
      });
    }
  }

  it('2 つ以上の抑止が同時に成立したらすべて記録する', () => {
    const result = plan({
      analysis: adapterAnalysis(),
      planMetrics: EXAMPLE_METRICS,
      environment: env({ dirty: true, worktreeAvailable: false }),
      sharedLockfileConflict: true,
      quotaHeadroomOk: false,
    });
    assert.equal(result.decision.mode, 'C');
    assert.deepEqual(
      result.decision.suppressions.map((s) => s.code).sort(),
      ['DIRTY_BASE_REPO', 'INSUFFICIENT_HEADROOM', 'SHARED_LOCKFILE_EDIT', 'WORKTREE_UNAVAILABLE'],
    );
  });

  it('allowedPaths の接頭辞重複を検出して OVERLAPPING_OWNERSHIP にする（フラグ不要）', () => {
    const result = plan({
      analysis: adapterAnalysis({ allowedPaths: ['adapters', 'adapters/b', 'adapters/c'] }),
      planMetrics: EXAMPLE_METRICS,
    });
    assert.deepEqual(result.decision.suppressions.map((s) => s.code), ['OVERLAPPING_OWNERSHIP']);
    assert.equal(result.decision.mode, 'C');
  });

  it('空きスロット不足・並列上限 1 は INSUFFICIENT_HEADROOM', () => {
    const slots = plan({ analysis: adapterAnalysis(), planMetrics: EXAMPLE_METRICS, environment: env({ freeChildSlots: 1 }) });
    assert.deepEqual(slots.decision.suppressions.map((s) => s.code), ['INSUFFICIENT_HEADROOM']);

    const single = mergePolicies(policy, { maxChildConcurrency: 1 });
    const limited = plan({ analysis: adapterAnalysis(), planMetrics: EXAMPLE_METRICS, policy: single });
    assert.deepEqual(limited.decision.suppressions.map((s) => s.code), ['INSUFFICIENT_HEADROOM']);
    assert.equal(limited.decision.concurrency.maxChildren, 1);
  });

  it('進行中の merge / rebase / cherry-pick は DIRTY_BASE_REPO', () => {
    for (const operation of ['merge', 'rebase', 'cherry-pick'] as const) {
      const r = plan({ analysis: adapterAnalysis(), planMetrics: EXAMPLE_METRICS, environment: env({ inProgressOperation: operation }) });
      assert.deepEqual(r.decision.suppressions.map((s) => s.code), ['DIRTY_BASE_REPO']);
      assert.ok(r.decision.suppressions[0]?.detail.includes(operation));
    }
    const pathsOnly = plan({ analysis: adapterAnalysis(), planMetrics: EXAMPLE_METRICS, environment: env({ dirtyPaths: ['x'] }) });
    assert.deepEqual(pathsOnly.decision.suppressions.map((s) => s.code), ['DIRTY_BASE_REPO']);
  });

  it('初回コミットがない・baseCommit が取れないも GIT_NOT_INITIALIZED', () => {
    for (const e of [env({ hasInitialCommit: false }), env({ baseCommit: null })]) {
      const r = plan({ analysis: adapterAnalysis(), planMetrics: EXAMPLE_METRICS, environment: e });
      assert.deepEqual(r.decision.suppressions.map((s) => s.code), ['GIT_NOT_INITIALIZED']);
    }
  });

  it('DIRTY_BASE_REPO: 未コミット変更が allowedPaths と重なるときだけ requiresUserGitCleanup', () => {
    const overlapping = plan({
      analysis: adapterAnalysis(),
      planMetrics: EXAMPLE_METRICS,
      environment: env({ dirty: true, dirtyPaths: ['adapters/b/index.ts'] }),
    });
    assert.equal(overlapping.decision.mode, 'C');
    assert.equal(overlapping.requiresUserGitCleanup, true);

    const disjoint = plan({
      analysis: adapterAnalysis(),
      planMetrics: EXAMPLE_METRICS,
      environment: env({ dirty: true, dirtyPaths: ['docs/readme.md', 'contracts/types.ts'] }),
    });
    assert.equal(disjoint.requiresUserGitCleanup, false);
    assert.ok(disjoint.decision.reasons.some((r) => r.includes('report them before editing')));
  });

  it('DIRTY_BASE_REPO: 変更パスが特定できない（空）場合は重なりを否定できないため要クリーンアップ', () => {
    const unknown = plan({ analysis: adapterAnalysis(), planMetrics: EXAMPLE_METRICS, environment: env({ dirty: true }) });
    assert.equal(unknown.requiresUserGitCleanup, true);
    const rebase = plan({ analysis: adapterAnalysis(), planMetrics: EXAMPLE_METRICS, environment: env({ inProgressOperation: 'rebase' }) });
    assert.equal(rebase.requiresUserGitCleanup, true);
  });

  it('requiresUserGitCleanup は DIRTY_BASE_REPO 以外では立たない', () => {
    assert.equal(plan({ analysis: adapterAnalysis(), planMetrics: EXAMPLE_METRICS }).requiresUserGitCleanup, false);
    const lockfile = plan({ analysis: adapterAnalysis(), planMetrics: EXAMPLE_METRICS, sharedLockfileConflict: true });
    assert.equal(lockfile.requiresUserGitCleanup, false);
  });

  it('Git 未初期化: 差分ベースのスコープ検証ができないため reported-only', () => {
    const notGit = plan({
      analysis: adapterAnalysis(),
      planMetrics: EXAMPLE_METRICS,
      environment: env({ isGitRepo: false, hasInitialCommit: false, baseCommit: null }),
    });
    assert.equal(notGit.scopeVerification, 'reported-only');
    assert.ok(notGit.decision.reasons.some((r) => r.includes('git init')));
    assert.equal(plan({ analysis: adapterAnalysis(), planMetrics: EXAMPLE_METRICS }).scopeVerification, 'diff');
    // 並列適格でない単純なタスクでも、Git がなければ reported-only
    const simple = plan({ analysis: analysis(), environment: env({ isGitRepo: false, hasInitialCommit: false, baseCommit: null }) });
    assert.equal(simple.scopeVerification, 'reported-only');
  });

  it('降格先で委譲適格でなければ Mode B / A（抑止コードは保持）', () => {
    const lowLoad = plan({
      analysis: adapterAnalysis({ complexity: 4, load: 3 }),
      planMetrics: EXAMPLE_METRICS,
      sharedContractConflict: true,
    });
    assert.equal(lowLoad.decision.mode, 'B');
    assert.deepEqual(lowLoad.decision.suppressions.map((s) => s.code), ['SHARED_CONTRACT_EDIT']);

    const trivial = plan({ analysis: adapterAnalysis({ complexity: 2, load: 2 }), planMetrics: EXAMPLE_METRICS, integrationRiskHigh: true });
    assert.equal(trivial.decision.mode, 'A');
    assert.deepEqual(trivial.decision.suppressions.map((s) => s.code), ['INTEGRATION_RISK_HIGH']);
  });

  it('委譲側の計画比較が揃っていて利益なしなら降格 C にも進まない（直接実行へ）', () => {
    const noBenefit: PlanMetrics = { ...EXAMPLE_METRICS, delegation: { demandUpper: 95, wallClockMinutes: 100 } };
    const result = plan({ analysis: adapterAnalysis(), planMetrics: noBenefit, sharedLockfileConflict: true });
    assert.equal(result.decision.mode, 'A');
    assert.deepEqual(result.decision.suppressions.map((s) => s.code), ['SHARED_LOCKFILE_EDIT']);
  });

  it('計画比較がない場合、抑止で降格した C は純利益未証明のため直接実行（A/B）へ倒す（M2）', () => {
    const result = plan({ analysis: adapterAnalysis(), sharedLockfileConflict: true });
    assert.equal(result.decision.mode, 'A');
    assert.deepEqual(result.decision.suppressions.map((s) => s.code), ['SHARED_LOCKFILE_EDIT']);
  });

  it('M2 回帰: Direct 90 点に対して並列スコアが null や NaN のときは Mode D を採用しない', () => {
    const resNull = plan({
      analysis: adapterAnalysis(),
      planMetrics: {
        direct: { demandUpper: 100, wallClockMinutes: 100, score: 90 },
        parallel: { demandUpper: 80, wallClockMinutes: 50, score: null },
      },
    });
    assert.notEqual(resNull.decision.mode, 'D');

    const resNaN = plan({
      analysis: adapterAnalysis(),
      planMetrics: {
        direct: { demandUpper: 100, wallClockMinutes: 100, score: 90 },
        parallel: { demandUpper: 80, wallClockMinutes: 50, score: Number.NaN },
      },
    });
    assert.notEqual(resNaN.decision.mode, 'D');
  });

  it('H8 回帰: パス正規化後の重複（src/a と src/b/../a）、リポジトリ外逸脱、親範囲外、読取依存の並列化を抑止する', () => {
    const dotdot = plan({
      analysis: adapterAnalysis({ allowedPaths: ['src'] }),
      planMetrics: EXAMPLE_METRICS,
      units: [
        { unitId: 'u1', ownedPaths: ['src/a'] },
        { unitId: 'u2', ownedPaths: ['src/b/../a'] },
      ],
    });
    assert.notEqual(dotdot.decision.mode, 'D');
    assert.ok(dotdot.decision.suppressions.some((s) => s.code === 'OVERLAPPING_OWNERSHIP'));

    const escapeRepo = plan({
      analysis: adapterAnalysis({ allowedPaths: ['src'] }),
      planMetrics: EXAMPLE_METRICS,
      units: [
        { unitId: 'u1', ownedPaths: ['src/a'] },
        { unitId: 'u2', ownedPaths: ['../outside'] },
      ],
    });
    assert.notEqual(escapeRepo.decision.mode, 'D');
    assert.ok(escapeRepo.decision.suppressions.some((s) => s.code === 'OVERLAPPING_OWNERSHIP'));

    const outsideParent = plan({
      analysis: adapterAnalysis({ allowedPaths: ['src/a'] }),
      planMetrics: EXAMPLE_METRICS,
      units: [
        { unitId: 'u1', ownedPaths: ['src/a/one'] },
        { unitId: 'u2', ownedPaths: ['src/other'] },
      ],
    });
    assert.notEqual(outsideParent.decision.mode, 'D');
    assert.ok(outsideParent.decision.suppressions.some((s) => s.code === 'OVERLAPPING_OWNERSHIP'));

    const readWriteDep = plan({
      analysis: adapterAnalysis({ allowedPaths: ['src'] }),
      planMetrics: EXAMPLE_METRICS,
      units: [
        { unitId: 'u1', ownedPaths: ['src/contracts'], readOnlyPaths: [] },
        { unitId: 'u2', ownedPaths: ['src/app'], readOnlyPaths: ['src/contracts'] },
      ],
    });
    assert.notEqual(readWriteDep.decision.mode, 'D');
    assert.ok(readWriteDep.decision.suppressions.some((s) => s.code === 'OVERLAPPING_OWNERSHIP'));
  });

  it('M1 回帰: policy.review.independentFor に normal を追加した場合は Mode A でも independent レビューを要求する', () => {
    const strictPolicy = mergePolicies(policy, {
      review: { independentFor: ['normal', 'high', 'critical'] },
    });
    const result = plan({
      analysis: analysis({ complexity: 1, load: 1, risk: 'normal' }),
      policy: strictPolicy,
    });
    assert.equal(result.decision.mode, 'A');
    assert.equal(result.decision.requiredReview, 'independent');
  });

  it('economy は降格 C の純利益閾値（0.25）も引き上げる', () => {
    const result = plan({ analysis: adapterAnalysis(), planMetrics: EXAMPLE_METRICS, modifier: 'economy', sharedLockfileConflict: true });
    assert.equal(result.decision.mode, 'A', '消費削減 20% < 25%');
    assert.deepEqual(result.decision.suppressions.map((s) => s.code), ['SHARED_LOCKFILE_EDIT']);
  });
});

describe('受入例 5: 高/重大リスク → Mode E', () => {
  const critical = analysis({
    complexity: 4,
    load: 3,
    risk: 'critical',
    floorReasons: ['secrets', 'production-data', 'irreversible'],
    kind: 'migration',
    ambiguity: 'medium',
    allowedPaths: ['src/auth', 'migrations'],
  });

  it('critical: Mode E・独立レビュー・G-PLAN / G-OPERATE / G-RESULT・実装 1 + レビュア 1', () => {
    const result = plan({ analysis: critical });
    const d = result.decision;
    assert.equal(d.mode, 'E');
    assert.equal(d.riskLevel, 'critical');
    assert.equal(d.requiredReview, 'independent');
    assert.deepEqual(d.approvalGates, ['G-PLAN', 'G-OPERATE', 'G-RESULT']);
    assert.equal(implementUnits(result).length, 1);
    assert.equal(d.units.length, 2);
    const reviewer = d.units[1];
    assert.equal(reviewer?.role, 'review');
    assert.deepEqual(reviewer?.dependsOn, ['u1']);
    assert.deepEqual(reviewer?.ownedPaths, []);
    assert.equal(d.units[0]?.executor.minTier, 4);
    assert.ok(d.concurrency.plannedPeak <= d.concurrency.maxChildren);
    assert.deepEqual(d.suppressions, []);
  });

  it('economy でも Mode E は変わらず、独立レビューもゲートも省かない', () => {
    const result = plan({ analysis: critical, modifier: 'economy' });
    assert.equal(result.decision.mode, 'E');
    assert.equal(result.decision.requiredReview, 'independent');
    assert.ok(result.decision.approvalGates.includes('G-RESULT'));
    assert.ok(result.decision.approvalGates.includes('G-PLAN'));
    assert.ok(result.decision.reasons.some((r) => r.includes('even under economy')));
  });

  it('high: G-RESULT のみ（G-PLAN は critical または長期フェーズのみ）', () => {
    const result = plan({ analysis: analysis({ complexity: 2, load: 2, risk: 'high' }) });
    assert.equal(result.decision.mode, 'E');
    assert.deepEqual(result.decision.approvalGates, ['G-RESULT']);
    assert.equal(result.decision.requiredReview, 'independent');
  });

  it('並列適格で計画比較が有利でも、E では分割せず D 候補は RISK_GATE', () => {
    const result = plan({ analysis: adapterAnalysis({ risk: 'high' }), planMetrics: EXAMPLE_METRICS });
    assert.equal(result.decision.mode, 'E');
    assert.equal(implementUnits(result).length, 1);
    assert.deepEqual(implementUnits(result)[0]?.ownedPaths, ADAPTER_PATHS);
    assert.ok(result.decision.units.every((u) => u.isolation === 'none'));
    assert.deepEqual(result.decision.suppressions, []);
    for (const mode of ['A', 'B', 'C', 'D'] as const) {
      assert.deepEqual(candidate(result, mode).rejectedBy, ['RISK_GATE']);
      assert.equal(candidate(result, mode).eligible, false);
    }
    assert.equal(candidate(result, 'E').eligible, true);
  });

  it('全修飾子で Mode E が優先される', () => {
    for (const modifier of ['default', 'plan', 'review', 'economy', 'quality'] as SkillModifier[]) {
      const result = plan({ analysis: critical, modifier });
      assert.equal(result.decision.mode, 'E', modifier);
      assert.equal(result.decision.requiredReview, 'independent', modifier);
      assert.ok(result.decision.approvalGates.includes('G-RESULT'), modifier);
      assert.ok(result.decision.approvalGates.includes('G-PLAN'), modifier);
    }
  });

  it('リスク下限: floorReasons により宣言リスクを引き上げ、下げることはない', () => {
    const raisedHigh = plan({ analysis: analysis({ risk: 'low', floorReasons: ['Auth'] }) });
    assert.equal(raisedHigh.decision.mode, 'E');
    assert.equal(raisedHigh.decision.riskLevel, 'high');
    assert.equal(raisedHigh.riskFloorRaised, true);
    assert.ok(raisedHigh.decision.reasons.some((r) => r.includes('risk floor applied')));

    for (const reason of ['secrets', 'db-schema', 'DB_Schema', 'ci-cd', 'production-config', 'permissions', 'migration']) {
      assert.equal(applyRiskFloor({ level: 'normal', floorReasons: [reason] }).level, 'high', reason);
    }
    for (const reason of ['production-data', 'irreversible', 'destructive', 'deploy', 'billing', 'security-boundary']) {
      assert.equal(applyRiskFloor({ level: 'normal', floorReasons: [reason] }).level, 'critical', reason);
    }
    assert.equal(applyRiskFloor({ level: 'critical', floorReasons: ['auth'] }).level, 'critical', '下げない');
    assert.equal(applyRiskFloor({ level: 'normal', floorReasons: ['docs-only'] }).level, 'normal', '未知の理由では上げない');
    assert.deepEqual(applyRiskFloor({ level: 'high', floorReasons: ['auth'] }), { level: 'high', raised: false });
  });

  it('リスク下限は economy / quality でも適用される', () => {
    for (const modifier of ['economy', 'quality'] as SkillModifier[]) {
      const result = plan({ analysis: analysis({ risk: 'low', floorReasons: ['production-data'] }), modifier });
      assert.equal(result.decision.mode, 'E', modifier);
      assert.equal(result.decision.riskLevel, 'critical', modifier);
    }
  });
});

// ---------------------------------------------------------------------------
// ステップ 0: 明確化
// ---------------------------------------------------------------------------

describe('ステップ 0: ambiguity high + 未解決質問 → clarify', () => {
  it('実行せず質問（最大 3 問）を返し、決定を持たない', () => {
    const result = planExecutionMode(
      input({ analysis: analysis({ ambiguity: 'high', openQuestions: ['q1', 'q2', 'q3', 'q4'] }) }),
    );
    assert.equal(result.action, 'clarify');
    if (result.action !== 'clarify') return;
    assert.deepEqual(result.questions, ['q1', 'q2', 'q3']);
    assert.equal(result.dryRunOnly, true);
    assert.ok(!('decision' in result));
  });

  it('Mode E より優先される（critical でも計画前に確認する）', () => {
    const result = planExecutionMode(input({ analysis: analysis({ ambiguity: 'high', openQuestions: ['rollback?'], risk: 'critical' }) }));
    assert.equal(result.action, 'clarify');
    if (result.action === 'clarify') assert.equal(result.riskLevel, 'critical');
  });

  it('すべての修飾子で clarify になる', () => {
    for (const modifier of ['default', 'plan', 'review', 'economy', 'quality'] as SkillModifier[]) {
      const result = planExecutionMode(input({ analysis: analysis({ ambiguity: 'high', openQuestions: ['q'] }), modifier }));
      assert.equal(result.action, 'clarify', modifier);
    }
  });

  it('質問が空の high は clarify にならず、委譲だけが AMBIGUITY_HIGH で除外される', () => {
    const result = plan({
      analysis: analysis({ complexity: 2, load: 5, ambiguity: 'high', openQuestions: [] }),
      planMetrics: EXAMPLE_METRICS,
    });
    assert.equal(result.decision.mode, 'A');
    assert.ok(candidate(result, 'C').rejectedBy.includes('AMBIGUITY_HIGH'));
  });

  it('medium の曖昧さは clarify にならない', () => {
    const result = planExecutionMode(input({ analysis: analysis({ ambiguity: 'medium', openQuestions: ['q'] }) }));
    assert.notEqual(result.action, 'clarify');
  });
});

// ---------------------------------------------------------------------------
// 修飾子
// ---------------------------------------------------------------------------

describe('修飾子', () => {
  it('default: 手順をそのまま適用（例 3 は Mode D）', () => {
    const result = plan({ analysis: adapterAnalysis(), planMetrics: EXAMPLE_METRICS, modifier: 'default' });
    assert.equal(result.decision.mode, 'D');
    assert.equal(result.action, 'execute');
  });

  it('plan: 実行しない（dryRunOnly）・編集単位を含まない・計画上の実行単位は draftUnits に出す', () => {
    const result = plan({ analysis: adapterAnalysis(), planMetrics: EXAMPLE_METRICS, modifier: 'plan' });
    assert.equal(result.action, 'plan-only');
    assert.equal(result.dryRunOnly, true);
    assert.equal(result.readOnly, true);
    assert.equal(result.decision.mode, 'D', '実行するなら選ぶはずのモードを示す');
    assert.equal(result.decision.modifier, 'plan');
    assert.ok(result.decision.units.every((u) => u.role !== 'implement' && u.role !== 'integrate'));
    assert.equal(result.decision.concurrency.plannedPeak, 0);
    assert.equal(result.draftUnits.filter((u) => u.role === 'implement').length, 3);
    assert.ok(result.draftUnits.every((u) => u.isolation === 'worktree'));
  });

  it('plan: Mode E でも編集単位を含まず、ゲートは維持する', () => {
    const result = plan({ analysis: analysis({ risk: 'critical' }), modifier: 'plan' });
    assert.equal(result.decision.mode, 'E');
    assert.ok(result.decision.units.every((u) => u.role === 'design'));
    assert.deepEqual(result.decision.approvalGates, ['G-PLAN', 'G-OPERATE', 'G-RESULT']);
    assert.equal(result.draftUnits.length, 2);
  });

  it('review: 読み取り専用の単一レビュア（Mode A、リスク高なら E）で、独立レビューを要求する', () => {
    const result = plan({ analysis: adapterAnalysis(), planMetrics: EXAMPLE_METRICS, modifier: 'review' });
    assert.equal(result.action, 'review-only');
    assert.equal(result.readOnly, true);
    assert.equal(result.dryRunOnly, false);
    assert.equal(result.decision.mode, 'A');
    assert.equal(result.decision.units.length, 1);
    assert.equal(result.decision.units[0]?.role, 'review');
    assert.deepEqual(result.decision.units[0]?.ownedPaths, []);
    assert.equal(result.decision.requiredReview, 'independent');
    assert.equal(result.decision.integration, undefined);
    assert.deepEqual(result.decision.suppressions, []);
    assert.ok(candidate(result, 'D').rejectedBy.includes('MODIFIER_REVIEW'));

    const high = plan({ analysis: analysis({ risk: 'high' }), modifier: 'review' });
    assert.equal(high.decision.mode, 'E');
    assert.deepEqual(high.decision.units.map((u) => u.role), ['review']);
    assert.ok(high.decision.approvalGates.includes('G-RESULT'));
  });

  it('review: 汚れた Git でも編集しないため cleanup を要求しない', () => {
    const result = plan({
      analysis: adapterAnalysis(),
      planMetrics: EXAMPLE_METRICS,
      modifier: 'review',
      environment: env({ dirty: true, dirtyPaths: ['adapters/a/x.ts'] }),
    });
    assert.equal(result.requiresUserGitCleanup, false);
  });

  it('economy: 委譲・並列の閾値を 0.25 へ引き上げ、満たさなければ直接実行へ倒す', () => {
    const insufficient = plan({ analysis: adapterAnalysis(), planMetrics: EXAMPLE_METRICS, modifier: 'economy' });
    assert.equal(insufficient.decision.mode, 'A', 'D は消費削減 15% < 25%、C は 20% < 25%');
    assert.ok(candidate(insufficient, 'D').rejectedBy.includes('NO_NET_BENEFIT'));
    assert.ok(candidate(insufficient, 'C').rejectedBy.includes('NO_NET_BENEFIT'));

    const strong: PlanMetrics = {
      direct: { demandUpper: 100, wallClockMinutes: 100, score: 70 },
      delegation: { demandUpper: 75, wallClockMinutes: 100, score: 80 },
      parallel: { demandUpper: 75, wallClockMinutes: 55, score: 85 },
    };
    const adopted = plan({ analysis: adapterAnalysis(), planMetrics: strong, modifier: 'economy' });
    assert.equal(adopted.decision.mode, 'D');
  });

  it('economy: 壁時計の短縮だけでは並列を採用しない（消費の最小化が目的）', () => {
    const wallOnly: PlanMetrics = {
      direct: { demandUpper: 100, wallClockMinutes: 100, score: 70 },
      parallel: { demandUpper: 100, wallClockMinutes: 40, score: 85 },
    };
    assert.equal(plan({ analysis: adapterAnalysis(), planMetrics: wallOnly, modifier: 'default' }).decision.mode, 'D');
    assert.equal(plan({ analysis: adapterAnalysis(), planMetrics: wallOnly, modifier: 'economy' }).decision.mode, 'A');
  });

  it('economy: 分析サブエージェントを起動しない。リスク由来の必須レビューは省かない', () => {
    assert.equal(plan({ analysis: analysis({ stage: 'S2' }), modifier: 'default' }).analysisSubagentAllowed, true);
    assert.equal(plan({ analysis: analysis({ stage: 'S2' }), modifier: 'economy' }).analysisSubagentAllowed, false);
    assert.equal(plan({ analysis: analysis({ stage: 'S2' }), modifier: 'quality' }).analysisSubagentAllowed, true);
    const high = plan({ analysis: analysis({ risk: 'high' }), modifier: 'economy' });
    assert.equal(high.decision.requiredReview, 'independent');
  });

  it('quality: 同じ complexity でもより高い Tier を要求し、独立レビューを前倒しする', () => {
    const base = plan({ analysis: analysis({ complexity: 2, load: 2 }) });
    const quality = plan({ analysis: analysis({ complexity: 2, load: 2 }), modifier: 'quality' });
    assert.equal(base.decision.units[0]?.executor.minTier, 2);
    assert.equal(quality.decision.units[0]?.executor.minTier, 3);
    assert.equal(base.decision.requiredReview, 'none');
    assert.equal(quality.decision.requiredReview, 'self');

    const parallelQuality = plan({ analysis: adapterAnalysis(), planMetrics: EXAMPLE_METRICS, modifier: 'quality' });
    assert.equal(parallelQuality.decision.mode, 'D');
    assert.equal(parallelQuality.decision.requiredReview, 'independent');
  });

  it('quality: complexity 3 かつ密結合なら Mode B（specialistMinComplexity 3）。それ以外は通常の 4', () => {
    const coupled = analysis({ complexity: 3, load: 2, separability: 'none' });
    assert.equal(plan({ analysis: coupled, modifier: 'default' }).decision.mode, 'A');
    assert.equal(plan({ analysis: coupled, modifier: 'quality' }).decision.mode, 'B');
    assert.equal(plan({ analysis: coupled, modifier: 'economy' }).decision.mode, 'A');

    const partial = analysis({ complexity: 3, load: 2, separability: 'partial' });
    assert.equal(plan({ analysis: partial, modifier: 'quality' }).decision.mode, 'A', '密結合でなければ下限は下がらない');
  });

  it('quality: 不要な分割を作らない（利益がなければ D / C を採用しない）', () => {
    const noBenefit: PlanMetrics = {
      direct: { demandUpper: 100, wallClockMinutes: 100 },
      delegation: { demandUpper: 99, wallClockMinutes: 100 },
      parallel: { demandUpper: 99, wallClockMinutes: 99 },
    };
    const result = plan({ analysis: adapterAnalysis(), planMetrics: noBenefit, modifier: 'quality' });
    assert.equal(result.decision.mode, 'A');
    assert.equal(implementUnits(result).length, 1);
  });

  it('全修飾子: 結果のモードは Mode D 抑止を免除しない', () => {
    for (const modifier of ['default', 'plan', 'economy', 'quality'] as SkillModifier[]) {
      const result = plan({ analysis: adapterAnalysis(), planMetrics: { ...EXAMPLE_METRICS, parallel: { demandUpper: 10, wallClockMinutes: 10 } }, modifier, environment: env({ dirty: true }) });
      assert.notEqual(result.decision.mode, 'D', modifier);
    }
  });
});

// ---------------------------------------------------------------------------
// 境界値
// ---------------------------------------------------------------------------

describe('委譲適格（Mode C）の境界値', () => {
  const delegation = (c: number, l: number, extra: Partial<AnalysisOptions> = {}) =>
    plan({
      analysis: analysis({ complexity: c, load: l, separability: 'none', ...extra }),
      planMetrics: {
        direct: { demandUpper: 100, wallClockMinutes: 100, score: 70 },
        delegation: { demandUpper: 80, wallClockMinutes: 100, score: 80 },
      },
    }).decision.mode;

  it('complexity 4 / load 4: 差が 0 で委譲しない → Mode B', () => {
    const result = plan({
      analysis: analysis({ complexity: 4, load: 4, separability: 'none' }),
      planMetrics: EXAMPLE_METRICS,
    });
    assert.equal(result.decision.mode, 'B');
    assert.ok(candidate(result, 'C').rejectedBy.includes('GAP_BELOW_MIN'));
    assert.ok(!candidate(result, 'C').rejectedBy.includes('LOAD_BELOW_MIN'));
  });

  it('|complexity − load| の境界: 差 1 は非委譲、差 2 は委譲（load >= 3）', () => {
    assert.equal(delegation(3, 4), 'A', '差 1');
    assert.equal(delegation(3, 5), 'C', '差 2: 実装量重視');
    assert.equal(delegation(2, 4), 'C', '差 2: 実装量重視');
    assert.equal(delegation(5, 3), 'C', '差 2: 設計重視（load >= 3）');
    assert.equal(delegation(4, 3), 'B', '差 1 → complexity 4 で B');
  });

  it('load の境界: load 2 は委譲しない、load 3 は委譲できる', () => {
    assert.equal(delegation(5, 2), 'B', 'load 2 の高 complexity は B');
    assert.equal(delegation(1, 3), 'C', 'load 3、差 2');
    assert.equal(delegation(1, 2), 'A', 'load 2 は下限未満');
  });

  it('不確実性の区間は高い値で判定する', () => {
    const result = plan({
      analysis: analysis({ complexity: 3, load: 1, complexityRange: { low: 3, high: 4 } }),
    });
    assert.equal(result.decision.mode, 'B', 'complexity 3（範囲上限 4）→ B');
  });

  it('Mode B の境界: complexity 3 は A、4 は B', () => {
    assert.equal(plan({ analysis: analysis({ complexity: 3, load: 2 }) }).decision.mode, 'A');
    assert.equal(plan({ analysis: analysis({ complexity: 4, load: 2 }) }).decision.mode, 'B');
    assert.equal(plan({ analysis: analysis({ complexity: 5, load: 1 }) }).decision.mode, 'B');
  });

  it('allowedPaths が空なら境界が明確でなく委譲しない', () => {
    const result = plan({
      analysis: analysis({ complexity: 3, load: 5, allowedPaths: [] }),
      planMetrics: EXAMPLE_METRICS,
    });
    assert.ok(candidate(result, 'C').rejectedBy.includes('SCOPE_UNBOUNDED'));
    assert.equal(result.decision.mode, 'A');
  });
});

describe('純利益の境界値（minConsumptionSaving 0.15 / minWallClock 0.30 / directPreferenceMargin 5）', () => {
  const modeFor = (planMetrics: PlanMetrics | undefined, a: TaskAnalysis = analysis({ complexity: 3, load: 5, separability: 'none' })) =>
    plan({ analysis: a, planMetrics }).decision.mode;
  const withDelegation = (demandUpper: number | null, score = 80): PlanMetrics => ({
    direct: { demandUpper: 100, wallClockMinutes: 100, score: 70 },
    delegation: { demandUpper, wallClockMinutes: 100, score },
  });

  it('消費削減: 14.9% は不採用、15.0% は採用', () => {
    assert.equal(modeFor(withDelegation(85.1)), 'A');
    assert.equal(modeFor(withDelegation(85)), 'C');
    assert.equal(modeFor(withDelegation(84.9)), 'C');
  });

  it('消費が基準以上・不明（null）・基準が 0 以下は利益として数えない', () => {
    assert.equal(modeFor(withDelegation(100)), 'A');
    assert.equal(modeFor(withDelegation(120)), 'A');
    assert.equal(modeFor(withDelegation(null)), 'A');
    assert.equal(
      modeFor({ direct: { demandUpper: null, wallClockMinutes: 100 }, delegation: { demandUpper: 10, wallClockMinutes: 100 } }),
      'A',
    );
    assert.equal(
      modeFor({ direct: { demandUpper: 0, wallClockMinutes: 100 }, delegation: { demandUpper: 0, wallClockMinutes: 100 } }),
      'A',
    );
  });

  it('directPreferenceMargin: 直接実行を 5 点以上上回らなければ採用しない（4.99 は不採用、5 は採用）', () => {
    assert.equal(modeFor(withDelegation(80, 74.99)), 'A');
    assert.equal(modeFor(withDelegation(80, 75)), 'C');
    assert.equal(modeFor(withDelegation(80, 90)), 'C');
    assert.equal(modeFor(withDelegation(80, 70)), 'A', '差 0');
    assert.equal(modeFor(withDelegation(80, 60)), 'A', '負の差');
  });

  it('計画側のスコアがあるのに直接実行側のスコアがなければ比較できず不採用', () => {
    const metrics: PlanMetrics = {
      direct: { demandUpper: 100, wallClockMinutes: 100 },
      delegation: { demandUpper: 80, wallClockMinutes: 100, score: 90 },
    };
    assert.equal(modeFor(metrics), 'A');
  });

  it('計画比較がない・基準がない・該当計画がない場合は利益を証明できず直接実行', () => {
    assert.equal(modeFor(undefined), 'A');
    assert.equal(modeFor({ direct: { demandUpper: 100, wallClockMinutes: 100 } }), 'A');
    assert.equal(modeFor({ direct: { demandUpper: 100, wallClockMinutes: 100 }, parallel: { demandUpper: 10, wallClockMinutes: 10 } }), 'A');
    const result = plan({ analysis: adapterAnalysis() });
    assert.equal(result.decision.mode, 'A');
    assert.ok(candidate(result, 'D').rejectedBy.includes('PLAN_METRICS_MISSING'));
    assert.ok(candidate(result, 'C').rejectedBy.includes('PLAN_METRICS_MISSING'));
  });

  const parallel = (demandUpper: number, wallClockMinutes: number, score = 85): PlanMetrics => ({
    direct: { demandUpper: 100, wallClockMinutes: 100, score: 70 },
    parallel: { demandUpper, wallClockMinutes, score },
  });

  it('Mode D の壁時計短縮: 29% は不採用、30% は採用（消費削減なしでも）', () => {
    assert.equal(plan({ analysis: adapterAnalysis(), planMetrics: parallel(100, 71) }).decision.mode, 'A');
    assert.equal(plan({ analysis: adapterAnalysis(), planMetrics: parallel(100, 70) }).decision.mode, 'D');
  });

  it('Mode D の消費削減: 14.9% は不採用（壁時計が閾値未満のとき）、15% は採用', () => {
    assert.equal(plan({ analysis: adapterAnalysis(), planMetrics: parallel(85.1, 90) }).decision.mode, 'A');
    assert.equal(plan({ analysis: adapterAnalysis(), planMetrics: parallel(85, 90) }).decision.mode, 'D');
  });

  it('Mode D の directPreferenceMargin: 4.99 は不採用、5 は採用', () => {
    assert.equal(plan({ analysis: adapterAnalysis(), planMetrics: parallel(70, 50, 74.99) }).decision.mode, 'A');
    assert.equal(plan({ analysis: adapterAnalysis(), planMetrics: parallel(70, 50, 75) }).decision.mode, 'D');
  });

  it('D が不採用で C に利益があれば Mode C を選ぶ（手順 4）', () => {
    const metrics: PlanMetrics = {
      direct: { demandUpper: 100, wallClockMinutes: 100, score: 70 },
      delegation: { demandUpper: 80, wallClockMinutes: 100, score: 80 },
      parallel: { demandUpper: 100, wallClockMinutes: 90, score: 80 },
    };
    const result = plan({ analysis: adapterAnalysis(), planMetrics: metrics });
    assert.equal(result.decision.mode, 'C');
    assert.deepEqual(result.decision.suppressions, []);
    assert.equal(implementUnits(result).length, 1);
    assert.equal(result.decision.units[0]?.packetRef, 'packet:u1');
    assert.equal(result.decision.concurrency.plannedPeak, 1);
  });

  it('ポリシーの閾値を変えると境界が追従する（ハードコードではない）', () => {
    const strict = mergePolicies(policy, { modePolicy: { minConsumptionSaving: 0.2, economy: { minConsumptionSaving: 0.3 } } });
    assert.equal(plan({ analysis: analysis({ complexity: 3, load: 5 }), policy: strict, planMetrics: withDelegation(80.1) }).decision.mode, 'A');
    assert.equal(plan({ analysis: analysis({ complexity: 3, load: 5 }), policy: strict, planMetrics: withDelegation(80) }).decision.mode, 'C');
    const margin = mergePolicies(policy, { routing: { directPreferenceMargin: 8 } });
    assert.equal(plan({ analysis: analysis({ complexity: 3, load: 5 }), policy: margin, planMetrics: withDelegation(80, 77.99) }).decision.mode, 'A');
    assert.equal(plan({ analysis: analysis({ complexity: 3, load: 5 }), policy: margin, planMetrics: withDelegation(80, 78) }).decision.mode, 'C');
  });
});

// ---------------------------------------------------------------------------
// チェックポイント（> maxRunMinutes）
// ---------------------------------------------------------------------------

describe('見積り所要時間 > maxRunMinutes（60 分）のチェックポイント分割', () => {
  it('ちょうど 60 分は分割しない、61 分は 2 区間に分割する', () => {
    const exact = plan({ analysis: analysis({ complexity: 2, load: 2, minutes: 60 }) });
    assert.equal(exact.checkpoint.required, false);
    assert.equal(exact.decision.mode, 'A');

    const over = plan({ analysis: analysis({ complexity: 2, load: 2, minutes: 61 }) });
    assert.equal(over.checkpoint.required, true);
    assert.equal(over.checkpoint.segments, 2);
    assert.equal(over.decision.mode, 'C');
  });

  it('非 E: 順次の Mode C チェックポイントへ分割する（並列でも worktree でもない）', () => {
    const result = plan({ analysis: analysis({ complexity: 2, load: 2, minutes: 150, allowedPaths: ['src/x'] }) });
    assert.equal(result.decision.mode, 'C');
    assert.deepEqual(result.checkpoint, {
      required: true,
      estimatedMinutes: 150,
      maxRunMinutes: 60,
      segments: 3,
      strategy: 'sequential-delegation',
    });
    const units = result.decision.units;
    assert.deepEqual(units.map((u) => u.unitId), ['c1', 'c2', 'c3']);
    assert.deepEqual(units.map((u) => u.dependsOn), [[], ['c1'], ['c2']]);
    assert.ok(units.every((u) => u.isolation === 'none' && u.role === 'implement'));
    assert.equal(result.decision.concurrency.plannedPeak, 1);
    assert.deepEqual(result.decision.suppressions, []);
  });

  it('Mode B（難解・密結合）も順次 Mode C のチェックポイントへ分割する', () => {
    const result = plan({ analysis: analysis({ complexity: 5, load: 2, minutes: 130 }) });
    assert.equal(result.decision.mode, 'C');
    assert.equal(result.checkpoint.segments, 3);
    assert.equal(result.decision.units.length, 3);
  });

  it('Mode E: 分割せず承認済みのチェックポイント付きフェーズとして進め、G-PLAN を要求する', () => {
    const result = plan({ analysis: analysis({ complexity: 4, load: 4, risk: 'high', minutes: 150 }) });
    assert.equal(result.decision.mode, 'E');
    assert.equal(result.checkpoint.strategy, 'approved-phases');
    assert.equal(result.checkpoint.segments, 3);
    assert.equal(implementUnits(result).length, 1, '並列分割・単位分割をしない');
    assert.ok(result.decision.units.every((u) => u.isolation === 'none'));
    assert.deepEqual(result.decision.approvalGates, ['G-PLAN', 'G-RESULT']);
    assert.equal(result.decision.requiredReview, 'independent');
    assert.ok(result.decision.reasons.some((r) => r.includes('G-PLAN')));
  });

  it('Mode E: 並列適格でも分割されず、critical のゲートは重複しない', () => {
    const result = plan({ analysis: adapterAnalysis({ risk: 'critical', minutes: 200 }), planMetrics: EXAMPLE_METRICS });
    assert.equal(result.decision.mode, 'E');
    assert.equal(implementUnits(result).length, 1);
    assert.deepEqual(result.decision.approvalGates, ['G-PLAN', 'G-OPERATE', 'G-RESULT']);
    assert.equal(result.checkpoint.segments, 4);
  });

  it('Mode D: 並列単位のまま、各単位をチェックポイント対象にする', () => {
    const metrics: PlanMetrics = { ...EXAMPLE_METRICS, parallel: { demandUpper: 85, wallClockMinutes: 130, score: 85 } };
    const result = plan({
      analysis: adapterAnalysis({ minutes: 300 }),
      planMetrics: { ...metrics, direct: { demandUpper: 100, wallClockMinutes: 300, score: 70 } },
    });
    assert.equal(result.decision.mode, 'D');
    assert.equal(result.checkpoint.strategy, 'per-unit');
    assert.equal(result.checkpoint.estimatedMinutes, 130);
    assert.equal(result.checkpoint.segments, 3);
    assert.equal(implementUnits(result).length, 3);
  });

  it('抑止で降格した C は、単位数がチェックポイント数以上ならその単位を順次の区間として使う', () => {
    const result = plan({
      analysis: adapterAnalysis({ minutes: 150 }),
      planMetrics: EXAMPLE_METRICS,
      sharedLockfileConflict: true,
    });
    assert.equal(result.decision.mode, 'C');
    assert.deepEqual(result.decision.units.map((u) => u.unitId), ['u1', 'u2', 'u3']);
    assert.equal(result.checkpoint.segments, 3);
    assert.deepEqual(result.decision.suppressions.map((s) => s.code), ['SHARED_LOCKFILE_EDIT']);
  });

  it('plan: 分割後の計画を draftUnits に示し、decision に編集単位を含めない', () => {
    const result = plan({ analysis: analysis({ complexity: 2, load: 2, minutes: 150 }), modifier: 'plan' });
    assert.equal(result.decision.mode, 'C');
    assert.equal(result.draftUnits.length, 3);
    assert.ok(result.decision.units.every((u) => u.role === 'design'));
  });

  it('review: レビューは分割しない', () => {
    const result = plan({ analysis: analysis({ complexity: 2, load: 2, minutes: 150 }), modifier: 'review' });
    assert.equal(result.decision.mode, 'A');
    assert.equal(result.checkpoint.required, false);
    assert.equal(result.checkpoint.strategy, 'none');
  });

  it('見積りがなければチェックポイントは要求しない', () => {
    const result = plan({ analysis: analysis({ complexity: 2, load: 2 }) });
    assert.deepEqual(result.checkpoint, { required: false, estimatedMinutes: null, maxRunMinutes: 60, segments: 1, strategy: 'none' });
  });

  it('上限はポリシー（policy / modePolicy の小さい方）に従う', () => {
    const short = mergePolicies(policy, { maxRunMinutes: 30, modePolicy: { maxRunMinutes: 45 } });
    const result = plan({ analysis: analysis({ complexity: 2, load: 2, minutes: 100 }), policy: short });
    assert.equal(result.checkpoint.maxRunMinutes, 30);
    assert.equal(result.checkpoint.segments, 4);
  });
});

// ---------------------------------------------------------------------------
// 横断的な性質
// ---------------------------------------------------------------------------

describe('横断的な性質', () => {
  it('純関数: 入力を変更せず（凍結しても動く）、同じ入力から同じ結果を返す', () => {
    const frozen = deepFreeze(
      structuredClone(input({ analysis: adapterAnalysis(), planMetrics: EXAMPLE_METRICS, environment: env({ dirty: true }) })),
    );
    const first = planExecutionMode(frozen);
    const second = planExecutionMode(frozen);
    assert.deepEqual(first, second);
  });

  it('decidedAt は指定がなければ environment.observedAt（現在時刻を読まない）', () => {
    const result = plan({ analysis: analysis() });
    assert.equal(result.decision.decidedAt, NOW);
    assert.equal(plan({ analysis: analysis(), decidedAt: '2027-01-01T00:00:00.000Z', decisionId: 'dec-x' }).decision.decisionId, 'dec-x');
    assert.equal(result.decision.policyVersion, policy.policyVersion);
  });

  it('enforcement: 既定は advisory。enforced 指定でも強制できない項目は列挙する', () => {
    const advisory = plan({ analysis: analysis() });
    assert.equal(advisory.decision.enforcement.level, 'advisory');
    const enforced = plan({ analysis: analysis(), enforcementLevel: 'enforced' });
    assert.equal(enforced.decision.enforcement.level, 'enforced');
    assert.ok(enforced.decision.enforcement.unenforced.includes('scope-at-write-time'));
  });

  it('全モード・全修飾子の組合せで、出力が ExecutionModeDecisionSchema を満たす（I1–I9）', () => {
    const analyses: TaskAnalysis[] = [
      analysis({ complexity: 1, load: 1 }),
      analysis({ complexity: 5, load: 2 }),
      analysis({ complexity: 3, load: 5 }),
      adapterAnalysis(),
      adapterAnalysis({ risk: 'high' }),
      analysis({ risk: 'critical', minutes: 200 }),
      adapterAnalysis({ minutes: 200 }),
    ];
    const environments = [env(), env({ dirty: true }), env({ isGitRepo: false, hasInitialCommit: false, baseCommit: null }), env({ worktreeAvailable: false })];
    let checked = 0;
    for (const a of analyses) {
      for (const environment of environments) {
        for (const modifier of ['default', 'plan', 'review', 'economy', 'quality'] as SkillModifier[]) {
          const result = planExecutionMode(input({ analysis: a, environment, modifier, planMetrics: EXAMPLE_METRICS }));
          if (result.action === 'clarify') continue;
          assert.equal(ExecutionModeDecisionSchema.safeParse(result.decision).success, true);
          const risk = result.decision.riskLevel;
          if (risk === 'high' || risk === 'critical') assert.equal(result.decision.mode, 'E');
          if (result.decision.mode === 'D') assert.deepEqual(result.decision.suppressions, []);
          checked += 1;
        }
      }
    }
    assert.equal(checked, analyses.length * environments.length * 5);
  });

  it('安全でない結果を作らない: D 以外では worktree を使わず、D の単位は互いに素', () => {
    const result = plan({ analysis: adapterAnalysis(), planMetrics: EXAMPLE_METRICS });
    const paths = implementUnits(result).flatMap((u) => u.ownedPaths);
    assert.equal(new Set(paths).size, paths.length);
    const degraded = plan({ analysis: adapterAnalysis(), planMetrics: EXAMPLE_METRICS, sharedLockfileConflict: true });
    assert.ok(degraded.decision.units.every((u) => u.isolation === 'none'));
  });

  it('入力で与えた並列単位（units）の所有範囲を使う', () => {
    const result = plan({
      analysis: adapterAnalysis({ allowedPaths: ['adapters'] }),
      planMetrics: EXAMPLE_METRICS,
      units: [
        { unitId: 'adapter-a', ownedPaths: ['adapters/a'] },
        { unitId: 'adapter-b', ownedPaths: ['adapters/b'], readOnlyPaths: ['contracts'] },
      ],
    });
    assert.equal(result.decision.mode, 'D');
    assert.deepEqual(implementUnits(result).map((u) => u.unitId), ['adapter-a', 'adapter-b']);
    assert.deepEqual(result.decision.integration?.order, ['adapter-a', 'adapter-b']);
  });

  it('分析の separability.units を単位名に使う（allowedPaths と同数のとき）', () => {
    const a = adapterAnalysis();
    a.separability.units = ['alpha', 'beta', 'gamma'];
    const result = plan({ analysis: a, planMetrics: EXAMPLE_METRICS });
    assert.deepEqual(implementUnits(result).map((u) => u.unitId), ['alpha', 'beta', 'gamma']);
  });

  it('並列適格でない場合（単位 1・密結合）は D を候補から外し、抑止コードは記録しない', () => {
    const single = plan({ analysis: analysis({ complexity: 3, load: 5, separability: 'independent', allowedPaths: ['src/a'] }), planMetrics: EXAMPLE_METRICS, environment: env({ dirty: true }) });
    assert.deepEqual(single.decision.suppressions, []);
    assert.ok(candidate(single, 'D').rejectedBy.includes('UNITS_BELOW_MIN'));
    const coupled = plan({ analysis: adapterAnalysis({ separability: 'none' }), planMetrics: EXAMPLE_METRICS, environment: env({ dirty: true }) });
    assert.deepEqual(coupled.decision.suppressions, []);
    assert.ok(candidate(coupled, 'D').rejectedBy.includes('SEPARABILITY_NONE'));
  });

  it('partial な分割可能性でも 2 単位以上あれば並列適格', () => {
    const a = adapterAnalysis({ separability: 'partial' });
    a.separability.sharedParts = ['contracts'];
    assert.equal(plan({ analysis: a, planMetrics: EXAMPLE_METRICS }).decision.mode, 'D');
  });

  it('M-3 回帰: Direct と候補の双方で score を省略しても 5 点差未証明として直接実行（A/B）へ倒す', () => {
    const noScores: PlanMetrics = {
      direct: { demandUpper: 100, wallClockMinutes: 100 },
      delegation: { demandUpper: 80, wallClockMinutes: 100 },
      parallel: { demandUpper: 80, wallClockMinutes: 50 },
    };
    const resD = plan({ analysis: adapterAnalysis(), planMetrics: noScores });
    assert.equal(resD.decision.mode, 'A');
    assert.ok(candidate(resD, 'D').rejectedBy.includes('BELOW_DIRECT_PREFERENCE_MARGIN'));
    assert.ok(candidate(resD, 'C').rejectedBy.includes('BELOW_DIRECT_PREFERENCE_MARGIN'));

    const resNoWt = plan({ analysis: adapterAnalysis(), planMetrics: noScores, environment: env({ worktreeAvailable: false }) });
    assert.equal(resNoWt.decision.mode, 'A');
  });

  it('M-5 回帰: TaskAnalysisSchema に違反する入力（estimatedDemand.entries=[]）を直接渡しても拒否する', () => {
    const bad = adapterAnalysis();
    bad.estimatedDemand.entries = [];
    assert.throws(() => planExecutionMode(input({ analysis: bad, planMetrics: EXAMPLE_METRICS })));
  });

  it('HIGH-6 回帰: 親 allowedPaths=[]・excludedPaths・readOnlyPaths 継承・降格先での逸脱パス保持をすべて防ぐ', () => {
    // 1. 親 allowedPaths=[] で子が src/a, src/b を主張しても Mode D にしない
    const emptyParent = plan({
      analysis: adapterAnalysis({ allowedPaths: [] }),
      planMetrics: EXAMPLE_METRICS,
      units: [
        { unitId: 'u1', ownedPaths: ['src/a'] },
        { unitId: 'u2', ownedPaths: ['src/b'] },
      ],
    });
    assert.notEqual(emptyParent.decision.mode, 'D');
    assert.ok(emptyParent.decision.units.every((u) => u.ownedPaths.length === 0));

    // 2. 親 excludedPaths=['src/a'] に対して子が src/a を所有する計画は D を抑止し、降格先にも src/a を残さない
    const excludedAnalysis = adapterAnalysis({ allowedPaths: ['src/a', 'src/b'] });
    excludedAnalysis.scope.excludedPaths = ['src/a'];
    const excluded = plan({
      analysis: excludedAnalysis,
      planMetrics: EXAMPLE_METRICS,
      units: [
        { unitId: 'u1', ownedPaths: ['src/a'] },
        { unitId: 'u2', ownedPaths: ['src/b'] },
      ],
    });
    assert.notEqual(excluded.decision.mode, 'D');
    assert.ok(excluded.decision.suppressions.some((s) => s.code === 'OVERLAPPING_OWNERSHIP'));
    assert.ok(excluded.decision.units.every((u) => !u.ownedPaths.includes('src/a')));

    // 3. 親 readOnlyPaths=['src/a'] が子へ継承される場合も D を抑止し、降格先にも src/a を残さない
    const inheritedRo = plan({
      analysis: adapterAnalysis({ allowedPaths: ['src/a', 'src/b'], readOnlyPaths: ['src/a'] }),
      planMetrics: EXAMPLE_METRICS,
      units: [
        { unitId: 'u1', ownedPaths: ['src/a'] },
        { unitId: 'u2', ownedPaths: ['src/b'] },
      ],
    });
    assert.notEqual(inheritedRo.decision.mode, 'D');
    assert.ok(inheritedRo.decision.suppressions.some((s) => s.code === 'OVERLAPPING_OWNERSHIP'));
    assert.ok(inheritedRo.decision.units.every((u) => !u.ownedPaths.includes('src/a')));

    // 4. 親 allowedPaths=['src']、子に ../escape / /escape / src2/x が含まれても Mode D を抑止し、降格 C に逸脱パスを残さない
    for (const badPath of ['../escape', '/escape', 'src2/x']) {
      const res = plan({
        analysis: adapterAnalysis({ allowedPaths: ['src'] }),
        planMetrics: EXAMPLE_METRICS,
        units: [
          { unitId: 'u1', ownedPaths: ['src/a'] },
          { unitId: 'u2', ownedPaths: [badPath] },
        ],
      });
      assert.notEqual(res.decision.mode, 'D', badPath);
      assert.ok(res.decision.suppressions.some((s) => s.code === 'OVERLAPPING_OWNERSHIP'), badPath);
      assert.ok(
        res.decision.units.every((u) => u.ownedPaths.every((p) => p !== badPath)),
        `降格先でも ${badPath} を保持しない`,
      );
      assert.deepEqual(res.decision.units[0]?.ownedPaths, ['src'], badPath);
    }

    // 5. 親 excludedPaths=['private'] に対して子が readOnlyPaths=['private'] を要求しても D 抑止かつ降格 C に残さない
    const exRoAnalysis = adapterAnalysis({ allowedPaths: ['src'] });
    exRoAnalysis.scope.excludedPaths = ['private'];
    for (const environment of [env(), env({ dirty: true })]) {
      const res = plan({
        analysis: exRoAnalysis,
        environment,
        planMetrics: EXAMPLE_METRICS,
        units: [
          { unitId: 'u1', ownedPaths: ['src/a'], readOnlyPaths: ['private'] },
          { unitId: 'u2', ownedPaths: ['src/b'] },
        ],
      });
      assert.notEqual(res.decision.mode, 'D');
      assert.ok(res.decision.suppressions.some((s) => s.code === 'OVERLAPPING_OWNERSHIP'));
      assert.ok(res.decision.units.every((u) => !u.readOnlyPaths.includes('private')));
    }

    // 6. 親 readOnlyPaths=['../outside'] は TaskAnalysisSchema で即拒否され、降格先にも継承されない
    const badParentRo = adapterAnalysis({ allowedPaths: ['src'], readOnlyPaths: ['../outside'] });
    assert.throws(() => planExecutionMode(input({ analysis: badParentRo, environment: env({ dirty: true }), planMetrics: EXAMPLE_METRICS })));
  });

  it('MEDIUM-1 回帰: 型迂回した抑止入力（quotaHeadroomOk="false"/"unknown", sharedLockfileConflict="true"）を実行時に拒否する', () => {
    for (const badOverride of [
      { quotaHeadroomOk: 'false' },
      { quotaHeadroomOk: 'unknown' },
      { sharedLockfileConflict: 'true' },
    ]) {
      assert.throws(() =>
        planExecutionMode({
          ...input({ analysis: adapterAnalysis(), planMetrics: EXAMPLE_METRICS }),
          ...(badOverride as object),
        } as ModePlannerInput),
      );
    }
  });

  it('MEDIUM-2 回帰: directPreferenceMargin=0 でも劣後スコア（Direct 90 vs Parallel 10）は不採用、同点以上は採用', () => {
    const zeroMarginPolicy = mergePolicies(policy, { routing: { directPreferenceMargin: 0 } });
    const inferior = plan({
      analysis: adapterAnalysis(),
      policy: zeroMarginPolicy,
      planMetrics: {
        direct: { demandUpper: 100, wallClockMinutes: 100, score: 90 },
        parallel: { demandUpper: 50, wallClockMinutes: 50, score: 10 },
      },
    });
    assert.notEqual(inferior.decision.mode, 'D');
    assert.ok(candidate(inferior, 'D').rejectedBy.includes('BELOW_DIRECT_PREFERENCE_MARGIN'));

    const equal = plan({
      analysis: adapterAnalysis(),
      policy: zeroMarginPolicy,
      planMetrics: {
        direct: { demandUpper: 100, wallClockMinutes: 100, score: 70 },
        parallel: { demandUpper: 50, wallClockMinutes: 50, score: 70 },
      },
    });
    assert.equal(equal.decision.mode, 'D');
  });

  it('R4-MED-1 / R4-MED-2 回帰: 大文字小文字差での excludedPaths 迂回を抑止し、カーブアウト付きの Mode E review 単位と TaskPacket が整合する', () => {
    // 大文字小文字差: 親 excludedPaths=['private']、子 readOnlyPaths=['Private'] は Mode D 抑止
    const caseEx = adapterAnalysis({ allowedPaths: ['src'] });
    caseEx.scope.excludedPaths = ['private'];
    const resCase = plan({
      analysis: caseEx,
      planMetrics: EXAMPLE_METRICS,
      units: [
        { unitId: 'u1', ownedPaths: ['src/a'], readOnlyPaths: ['Private'] },
        { unitId: 'u2', ownedPaths: ['src/b'] },
      ],
    });
    assert.notEqual(resCase.decision.mode, 'D');
    assert.ok(resCase.decision.suppressions.some((s) => s.code === 'OVERLAPPING_OWNERSHIP'));

    // カーブアウト: allowedPaths=['src'], excludedPaths=['src/secret'] の Mode E review 単位は readOnlyPaths=['src'] を保持し、
    // 親 readOnlyPaths=['contracts'] + excludedPaths=['contracts/private'] も維持される
    const carveOut = analysis({ complexity: 2, load: 2, risk: 'high', allowedPaths: ['src'], readOnlyPaths: ['contracts'] });
    carveOut.scope.excludedPaths = ['src/secret', 'contracts/private'];
    const modeE = plan({ analysis: carveOut });
    assert.equal(modeE.decision.mode, 'E');
    const reviewUnit = modeE.decision.units.find((u) => u.role === 'review');
    assert.ok(reviewUnit);
    assert.ok(reviewUnit.readOnlyPaths.includes('src'));
    assert.ok(reviewUnit.readOnlyPaths.includes('contracts'));

    // R5-MED-1: 許可方向の判定（親 allowedPaths=['src'] に対して子 ownedPaths=['SRC/x']）は大文字小文字を厳密区別して拒否する
    const strictAllow = plan({
      analysis: adapterAnalysis({ allowedPaths: ['src'] }),
      planMetrics: EXAMPLE_METRICS,
      units: [
        { unitId: 'u1', ownedPaths: ['SRC/a'] },
        { unitId: 'u2', ownedPaths: ['src/b'] },
      ],
    });
    assert.notEqual(strictAllow.decision.mode, 'D');
    assert.ok(strictAllow.decision.suppressions.some((s) => s.code === 'OVERLAPPING_OWNERSHIP'));
    assert.ok(strictAllow.decision.units.every((u) => !u.ownedPaths.includes('SRC/a')));
  });
});

describe('AO-022: complexity 由来の最低推論強度（AO-004 §3 / minEffortByComplexity）', () => {
  const effortOf = (complexity: 1 | 2 | 3 | 4 | 5, modifier: SkillModifier = 'default', p: PolicyConfig = policy) =>
    plan({ analysis: analysis({ complexity, load: 1 }), modifier, policy: p }).decision.units[0]?.executor.minEffort;

  it('同梱の既定値: complexity 1–2 は low / 3 は medium / 4–5 は high（実行単位の executor.minEffort）', () => {
    assert.deepEqual([1, 2, 3, 4, 5].map((c) => effortOf(c as 1 | 2 | 3 | 4 | 5)), ['low', 'low', 'medium', 'high', 'high']);
  });

  it('quality 修飾子は 1 段階引き上げるが、表の最大値（high）は超えない', () => {
    assert.deepEqual([1, 2, 3, 4, 5].map((c) => effortOf(c as 1 | 2 | 3 | 4 | 5, 'quality')), ['medium', 'medium', 'high', 'high', 'high']);
    const wide = mergePolicies(policy, { modePolicy: { minEffortByComplexity: { 5: 'xhigh' } } });
    assert.equal(effortOf(5, 'quality', wide), 'xhigh', '表の最大値が xhigh なら xhigh まで（max は要求しない）');
    assert.equal(effortOf(4, 'quality', wide), 'xhigh', 'high の 1 段上は表の最大値 xhigh');
  });

  it('economy / review は下限を変えない', () => {
    assert.equal(effortOf(4, 'economy'), 'high');
    assert.equal(effortOf(2, 'review'), 'low');
  });

  it('表が未設定なら minEffort は付かず（下限なし）、その complexity のキーがなくても付かない', () => {
    const none: PolicyConfig = { ...policy, modePolicy: { ...policy.modePolicy, minEffortByComplexity: undefined } };
    assert.equal(effortOf(5, 'default', none), undefined);
    assert.ok(plan({ analysis: analysis({ complexity: 5, load: 1 }), policy: none }).decision.units.every((u) => !('minEffort' in u.executor)));
    const partial: PolicyConfig = { ...policy, modePolicy: { ...policy.modePolicy, minEffortByComplexity: { '4': 'high', '5': 'high' } } };
    assert.equal(effortOf(3, 'default', partial), undefined);
    assert.equal(effortOf(4, 'default', partial), 'high');
  });

  it('子（Mode C/D）の実行単位・レビュー単位にも同じ下限が付く', () => {
    const d = plan({ analysis: adapterAnalysis({ complexity: 4 }), planMetrics: EXAMPLE_METRICS }).decision;
    assert.ok(d.units.length > 1);
    assert.ok(d.units.every((u) => u.executor.minEffort === 'high'), JSON.stringify(d.units.map((u) => u.executor)));
  });
});

describe('AO-025: 完遂ポリシー（completionPolicy）', () => {
  const stepwise = (): PolicyConfig => mergePolicies(policy, { completionPolicy: 'stepwise' });

  it('既定は run-to-completion で、判定結果にも出る', () => {
    assert.equal(policy.completionPolicy, 'run-to-completion');
    assert.equal(plan({ analysis: analysis() }).decision.completionPolicy, 'run-to-completion');
    assert.equal(plan({ analysis: analysis(), policy: stepwise() }).decision.completionPolicy, 'stepwise');
  });

  it('階層上書きで stepwise に変えられ、ほかの層で省略しても下位層の値を保つ', () => {
    assert.equal(mergePolicies(stepwise(), { maxChildConcurrency: 1 }).completionPolicy, 'stepwise');
    assert.equal(mergePolicies(policy, { maxChildConcurrency: 1 }).completionPolicy, 'run-to-completion');
  });

  it('Mode A は承認ゲートなし、Mode E は従来の承認ゲートを完遂ポリシーにかかわらず維持する', () => {
    for (const p of [policy, stepwise()]) {
      assert.deepEqual(plan({ analysis: analysis({ complexity: 1, load: 1 }), policy: p }).decision.approvalGates, []);
      const e = plan({ analysis: analysis({ risk: 'critical' }), policy: p }).decision;
      assert.equal(e.mode, 'E');
      assert.deepEqual(e.approvalGates, ['G-PLAN', 'G-OPERATE', 'G-RESULT']);
      assert.equal(e.requiredReview, 'independent');
    }
  });

  it('チェックポイント分割はどちらのポリシーでも同じ計画（保存のみで、承認ゲートを増やさない）', () => {
    const long = analysis({ complexity: 2, load: 2, minutes: 150 });
    const a = plan({ analysis: long });
    const b = plan({ analysis: long, policy: stepwise() });
    assert.deepEqual(a.checkpoint, b.checkpoint);
    assert.deepEqual(a.decision.approvalGates, b.decision.approvalGates);
    assert.ok(a.decision.reasons.some((r) => r.includes('run-to-completion') && r.includes('no stop for user confirmation')));
    assert.ok(!b.decision.reasons.some((r) => r.includes('run-to-completion')));
  });
});
