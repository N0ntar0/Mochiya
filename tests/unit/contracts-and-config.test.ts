/**
 * AO-007 Wave 1: 契約スキーマ・設定ローダー・階層マージ・設定検証スクリプトの単体テスト
 *
 * 実行: node --test tests/unit/contracts-and-config.test.ts
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { ZodError } from 'zod';
import {
  loadModelsConfig,
  loadPolicyConfig,
  loadTaskPacketTemplate,
  loadYamlFile,
  mergePolicies,
  PolicyViolationError,
} from '../../src/core/config/loader.ts';
import type { PartialPolicyOverride } from '../../src/core/config/loader.ts';
import {
  ApprovalGateIdSchema,
  ConsumptionEstimateSchema,
  DecisionRecordSchema,
  DispatchIntentRecordSchema,
  DispatchIntentStatusSchema,
  EstimatedDemandSchema,
  ExecutionModeDecisionSchema,
  FailureKindSchema,
  ModelProfileSchema,
  ModelsConfigSchema,
  PolicyConfigSchema,
  PoolSnapshotSchema,
  QuotaWindowSchema,
  ReservationStatusSchema,
  RunStatusSchema,
  SuppressionCodeSchema,
  TaskAnalysisSchema,
  TaskPacketSchema,
  TaskPacketTemplateSchema,
  WindowEstimateSchema,
} from '../../src/core/contracts/schemas.ts';
import type { ExecutionEnvironment, ExecutionUnit, TaskAnalysis, TaskPacket } from '../../src/core/contracts/schemas.ts';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const NOW = '2026-12-18T00:00:00.000Z';
const configPath = (name: string): string => join(repoRoot, 'config', name);

const clone = <T>(value: T): T => structuredClone(value);

/** YAML から読んだ設定を不正値へ書き換えるテスト用の緩い型（本番コードでは使わない）。 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type LooseObject = Record<string, any>;

// ---------------------------------------------------------------------------
// フィクスチャ
// ---------------------------------------------------------------------------

function environment(over: Partial<ExecutionEnvironment> = {}): ExecutionEnvironment {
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

function unit(unitId: string, over: Partial<ExecutionUnit> = {}): ExecutionUnit {
  return {
    unitId,
    role: 'implement',
    dependsOn: [],
    ownedPaths: [`src/${unitId}`],
    readOnlyPaths: [],
    isolation: 'none',
    executor: { minTier: 2, capabilities: [], modelKey: null },
    packetRef: null,
    ...over,
  };
}

function analysis(over: Partial<TaskAnalysis> = {}): TaskAnalysis {
  return {
    schemaVersion: 1,
    taskId: 'task-1',
    objective: 'fix a typo',
    kind: 'ui',
    complexity: { score: 1, rationale: 'trivial', confidence: 'high' },
    implementationLoad: { score: 1, rationale: 'one line', confidence: 'high' },
    risk: { level: 'low', floorReasons: [] },
    scope: { repo: 'sample', allowedPaths: ['src/a'], readOnlyPaths: [], excludedPaths: [], dependencies: [], outOfScope: [] },
    separability: { level: 'none' },
    ambiguity: { level: 'low', openQuestions: [] },
    requiredCapabilities: [],
    acceptanceCriteria: ['the typo is fixed'],
    estimatedDemand: {
      entries: [
        { poolId: 'pool-a', role: 'parent-analysis', unit: 'window-percent', low: 0.1, high: 0.5, uncertainty: 'low', basis: 'heuristic' },
        { poolId: 'pool-a', role: 'child-execution', unit: 'window-percent', low: 1, high: 2, uncertainty: 'low', basis: 'heuristic' },
      ],
      totalUpperByPool: { 'pool-a': 2.5 },
    },
    assumptions: [],
    analysis: { method: 'deterministic', stage: 'S0', analyzedAt: NOW },
    ...over,
  };
}

function decisionA(): Record<string, unknown> {
  return {
    schemaVersion: 1,
    decisionId: 'd1',
    taskId: 'task-1',
    mode: 'A',
    modifier: 'default',
    riskLevel: 'normal',
    candidates: [],
    suppressions: [],
    units: [unit('u1')],
    concurrency: { maxChildren: 2, plannedPeak: 0, reviewerCounted: true },
    requiredReview: 'none',
    approvalGates: [],
    completionPolicy: 'run-to-completion',
    environment: environment(),
    enforcement: { level: 'advisory', unenforced: [] },
    transitions: [],
    reasons: [],
    policyVersion: 1,
    decidedAt: NOW,
  };
}

function decisionD(): Record<string, unknown> {
  return {
    ...decisionA(),
    mode: 'D',
    units: [unit('u1', { isolation: 'worktree' }), unit('u2', { isolation: 'worktree' })],
    concurrency: { maxChildren: 2, plannedPeak: 2, reviewerCounted: true },
    requiredReview: 'self',
  };
}

function decisionE(riskLevel: 'high' | 'critical'): Record<string, unknown> {
  return {
    ...decisionA(),
    mode: 'E',
    riskLevel,
    units: [unit('u1'), unit('r1', { role: 'review', ownedPaths: [], dependsOn: ['u1'] })],
    requiredReview: 'independent',
    approvalGates: riskLevel === 'critical' ? ['G-PLAN', 'G-RESULT'] : ['G-RESULT'],
    concurrency: { maxChildren: 2, plannedPeak: 1, reviewerCounted: true },
  };
}

function packet(over: Record<string, unknown> = {}): TaskPacket {
  return {
    schemaVersion: 1,
    taskId: 't1',
    objective: 'do it',
    baseCommit: 'abc1234',
    allowedPaths: ['src/a'],
    readOnlyPaths: [],
    excludedPaths: [],
    constraints: [],
    acceptanceCriteria: ['tests pass'],
    requiredChecks: ['typecheck'],
    dependencies: [],
    permissions: { delegate: false, deploy: false, push: false },
    handoff: { decisions: [], changedFiles: [], testResults: [], unresolved: [] },
    ...over,
  } as TaskPacket;
}

// ---------------------------------------------------------------------------
// config/*.yaml
// ---------------------------------------------------------------------------

describe('config YAML files', () => {
  it('config/policies.yaml が PolicyConfigSchema を満たす', () => {
    const policy = loadPolicyConfig(configPath('policies.yaml'));
    assert.equal(policy.allowPaidApi, false);
    assert.equal(policy.allowNestedDelegation, false);
    assert.equal(policy.maxChildConcurrency, 2);
    assert.equal(policy.quota.safetyBufferPercent, 10);
    assert.deepEqual(policy.quota.pressureBands, { normal: 50, conserve: 25, preserve: 10 });
    assert.deepEqual(policy.review.independentFor, ['high', 'critical']);
    assert.equal(policy.routing.directPreferenceMargin, 5);
  });

  it('config/models.example.yaml が ModelsConfigSchema を満たす', () => {
    const models = loadModelsConfig(configPath('models.example.yaml'));
    assert.equal(models.pools.length, 4);
    assert.equal(models.bindings.length, 4);
    assert.equal(models.profiles.length, 4);
    assert.deepEqual(models.routes.defaults.allowedInvocations, ['interactive']);
    assert.deepEqual(models.estimatePriors.byImplementationLoad['3']?.session, [3, 5, 9]);
  });

  it('config/task-packet.template.yaml が TaskPacketTemplateSchema を満たし、権限が false 固定である', () => {
    const template = loadTaskPacketTemplate(configPath('task-packet.template.yaml'));
    assert.deepEqual(template.permissions, { delegate: false, deploy: false, push: false });
    assert.equal(template.meta.mode, '<A|B|C|D|E>');
  });

  it('loadYamlFile は存在しないファイルで例外を投げる', () => {
    assert.throws(() => loadYamlFile(configPath('does-not-exist.yaml')));
  });
});

describe('PolicyConfigSchema の拒否条件', () => {
  const base = () => clone(loadYamlFile(configPath('policies.yaml'))) as LooseObject;

  const rejects = (mutate: (p: LooseObject) => void, label: string): void => {
    const p = base();
    mutate(p);
    assert.equal(PolicyConfigSchema.safeParse(p).success, false, label);
  };

  it('緩和・不正値をすべて拒否する', () => {
    rejects((p) => (p.maxChildConcurrency = 4), 'maxChildConcurrency > 3');
    rejects((p) => (p.maxChildConcurrency = 0), 'maxChildConcurrency < 1');
    rejects((p) => (p.allowNestedDelegation = true), 'allowNestedDelegation true');
    rejects((p) => (p.quota.safetyBufferPercent = 9.99), 'safetyBufferPercent < 10');
    rejects((p) => (p.quota.pressureBands = { normal: 50, conserve: 50, preserve: 10 }), 'bands not strictly descending');
    rejects((p) => (p.quota.pressureBands = { normal: 50, conserve: 25, preserve: 9 }), 'preserve < 10');
    rejects((p) => (p.routing.weightPresets.default.suitability = 0.4), 'weights sum != 1');
    rejects((p) => (p.routing.weightPreset = 'missing'), 'unknown weightPreset');
    rejects((p) => (p.modePolicy.economy.minConsumptionSaving = 0.1), 'economy looser than base');
    rejects((p) => (p.modePolicy.quality.specialistMinComplexity = 5), 'quality stricter than base');
    rejects((p) => (p.modePolicy.maxDelegationDepth = 2), 'delegation depth > 1');
    rejects((p) => (p.unknownKey = 1), 'unknown key (strict)');
    rejects((p) => delete p.permissions, 'missing permissions');
  });

  it('AO-025: completionPolicy の既定は run-to-completion で、stepwise を受け入れ、不正値と空値を拒否する', () => {
    // policies.yaml に明示している値
    assert.equal(loadPolicyConfig(configPath('policies.yaml')).completionPolicy, 'run-to-completion');
    // 省略時は既定値（run-to-completion）が入る
    const omitted = base();
    delete omitted.completionPolicy;
    const parsed = PolicyConfigSchema.safeParse(omitted);
    assert.ok(parsed.success);
    if (parsed.success) assert.equal(parsed.data.completionPolicy, 'run-to-completion');
    // stepwise は有効
    const stepwise = base();
    stepwise.completionPolicy = 'stepwise';
    const okStepwise = PolicyConfigSchema.safeParse(stepwise);
    assert.ok(okStepwise.success);
    if (okStepwise.success) assert.equal(okStepwise.data.completionPolicy, 'stepwise');
    // 不正値
    for (const bad of ['', 'RUN-TO-COMPLETION', 'run_to_completion', 'always', null, true, 1]) {
      rejects((p) => (p.completionPolicy = bad), `completionPolicy=${String(bad)}`);
    }
  });

  it('AO-022: routing.costMultipliers は正の有限値・既知キー・単調非減少のみ受け入れる', () => {
    const p = base();
    assert.ok(PolicyConfigSchema.safeParse(p).success);
    const withTable = (table: unknown): boolean => {
      const q = base();
      q.routing.costMultipliers = table;
      return PolicyConfigSchema.safeParse(q).success;
    };
    assert.equal(withTable(undefined), true, '省略可（未設定は 1.0 扱い）');
    assert.equal(withTable({}), true);
    assert.equal(withTable({ tier: { 3: 1, 4: 2 } }), true, '一部のキーだけでもよい（未設定は 1.0 として単調なら可）');
    assert.equal(withTable({ effort: { high: 1.3, xhigh: 1.6, max: 2 } }), true, '未設定の low / medium が 1.0 で、設定済みより小さい');
    assert.equal(withTable({ effort: { low: 1, max: 1 } }), true, '同値は単調非減少として許可');
    assert.equal(withTable({ tier: { 0: 0 } }), false, '0 は不可');
    assert.equal(withTable({ tier: { 0: -1 } }), false, '負値は不可');
    assert.equal(withTable({ effort: { low: Number.POSITIVE_INFINITY } }), false, 'Infinity は不可');
    assert.equal(withTable({ effort: { low: Number.NaN } }), false, 'NaN は不可');
    assert.equal(withTable({ tier: { 5: 1 } }), false, '未知の tier キーは不可');
    assert.equal(withTable({ effort: { ultra: 1 } }), false, '未知の推論強度キーは不可');
    assert.equal(withTable({ model: { 'model-a': 1 } }), false, 'モデル ID 等の未知の表は不可');
    assert.equal(withTable({ tier: { 2: 1, 3: 0.9 } }), false, '高 tier ほど小さい係数は不可');
    assert.equal(withTable({ tier: { 0: 0.5, 4: 0.4 } }), false, '飛び飛びのキーでも逆転は不可');
    assert.equal(withTable({ effort: { low: 2, medium: 1 } }), false, '高い推論強度ほど小さい係数は不可');
  });

  it('AO-022 R1-2: 単調性は未設定キーを 1.0 とした実効値で検証する', () => {
    const withTable = (table: unknown): boolean => {
      const q = base();
      q.routing.costMultipliers = table;
      return PolicyConfigSchema.safeParse(q).success;
    };
    assert.equal(withTable({ effort: { low: 2 } }), false, '実効値 [2,1,1,1,1] は逆転');
    assert.equal(withTable({ tier: { 1: 0.5, 4: 2 } }), false, '実効値 [1,0.5,1,1,2]: tier 0→1 が逆転');
    assert.equal(withTable({ tier: { 0: 1.5 } }), false, 'tier 0 だけ大きいと 1 以降が逆転');
    assert.equal(withTable({ tier: { 4: 0.5 } }), false, '最上位だけ 1.0 未満だと逆転');
    assert.equal(withTable({ effort: { max: 2 } }), true, '最上位だけ大きいのは単調');
    assert.equal(withTable({ tier: { 0: 0.5, 1: 0.5, 2: 0.5 } }), true, '実効値 [0.5,0.5,0.5,1,1] は単調');
  });

  it('AO-022: 同梱の policies.yaml の既定係数は単調非減少で、tier 3 / medium を基準 1.0 とする', () => {
    const policy = loadPolicyConfig(configPath('policies.yaml'));
    const table = policy.routing.costMultipliers;
    assert.ok(table?.tier !== undefined && table.effort !== undefined);
    const tiers = ['0', '1', '2', '3', '4'] as const;
    const efforts = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
    for (let i = 1; i < tiers.length; i += 1) assert.ok((table.tier[tiers[i] as '0'] ?? 1) >= (table.tier[tiers[i - 1] as '0'] ?? 1));
    for (let i = 1; i < efforts.length; i += 1) assert.ok((table.effort[efforts[i] as 'low'] ?? 1) >= (table.effort[efforts[i - 1] as 'low'] ?? 1));
    assert.equal(table.tier['3'], 1);
    assert.equal(table.effort.medium, 1);
  });

  it('AO-022: 下位層の上書きでも係数は検証される（逆転は ZodError、緩和対象ではない）', () => {
    const basePolicy = loadPolicyConfig(configPath('policies.yaml'));
    const merged = mergePolicies(basePolicy, { routing: { costMultipliers: { effort: { low: 0.5 } } } });
    assert.equal(merged.routing.costMultipliers?.effort?.low, 0.5);
    assert.equal(merged.routing.costMultipliers?.effort?.max, 2, '指定しないキーは上位の値を保持');
    assert.throws(() => mergePolicies(basePolicy, { routing: { costMultipliers: { effort: { low: 3 } } } }), ZodError);
  });

  it('AO-022 R1-1: modePolicy.minEffortByComplexity は既知キー・既知の強度・単調非減少のみ受け入れる', () => {
    const withTable = (table: unknown): boolean => {
      const q = base();
      q.modePolicy.minEffortByComplexity = table;
      return PolicyConfigSchema.safeParse(q).success;
    };
    assert.equal(withTable(undefined), true, '省略可（下限なし）');
    assert.equal(withTable({ 1: 'low', 2: 'low', 3: 'medium', 4: 'high', 5: 'high' }), true);
    assert.equal(withTable({ 4: 'high', 5: 'high' }), true, '低い complexity の省略は下限なし（最低）で単調');
    assert.equal(withTable({ 1: 'high', 2: 'high', 3: 'high', 4: 'high', 5: 'high' }), true, '同値は可');
    assert.equal(withTable({ 3: 'high', 4: 'medium' }), false, '高い complexity ほど下限が低いのは不可');
    assert.equal(withTable({ 2: 'high', 5: 'high' }), false, '実効値: complexity 3–4 が下限なしで 2 より低い');
    assert.equal(withTable({ 1: 'medium', 2: 'low' }), false);
    assert.equal(withTable({ 6: 'high' }), false, '未知の complexity キーは不可');
    assert.equal(withTable({ 0: 'low' }), false);
    assert.equal(withTable({ 1: 'ultra' }), false, '未知の強度は不可');
    assert.equal(withTable({ 1: 'LOW' }), false);
    assert.equal(withTable({ 1: 3 }), false, '数値は不可');
    assert.equal(withTable({ model: { 'model-a': 'high' } }), false, 'モデル ID 等の未知の表は不可');
  });

  it('AO-022 R1-1: 同梱の policies.yaml の既定値は complexity 1–2: low / 3: medium / 4–5: high', () => {
    const table = loadPolicyConfig(configPath('policies.yaml')).modePolicy.minEffortByComplexity;
    assert.deepEqual(table, { '1': 'low', '2': 'low', '3': 'medium', '4': 'high', '5': 'high' });
  });

  it('AO-022 R1-1: 下位層は最低推論強度を引き上げる方向にしか変えられない（引下げは PolicyViolationError）', () => {
    const basePolicy = loadPolicyConfig(configPath('policies.yaml'));
    const raised = mergePolicies(basePolicy, { modePolicy: { minEffortByComplexity: { 3: 'high' } } });
    assert.equal(raised.modePolicy.minEffortByComplexity?.['3'], 'high');
    assert.equal(raised.modePolicy.minEffortByComplexity?.['4'], 'high', '指定しないキーは上位の値を保持');
    assert.throws(() => mergePolicies(basePolicy, { modePolicy: { minEffortByComplexity: { 4: 'medium' } } }), PolicyViolationError);
    assert.throws(() => mergePolicies(basePolicy, { modePolicy: { minEffortByComplexity: { 5: 'low' } } }), PolicyViolationError);
    assert.throws(() => mergePolicies(basePolicy, { modePolicy: { minEffortByComplexity: { 2: 'high' } } }), ZodError, '単調性違反は ZodError');
  });

  it('重みの合計は 1e-6 の許容内なら受け入れる', () => {
    const p = base();
    p.routing.weightPresets.default.suitability = 0.35 + 5e-7;
    assert.equal(PolicyConfigSchema.safeParse(p).success, true);
    p.routing.weightPresets.default.suitability = 0.35 + 5e-6;
    assert.equal(PolicyConfigSchema.safeParse(p).success, false);
  });
});

describe('ModelsConfigSchema / TaskPacketTemplateSchema の拒否条件', () => {
  const tempDirs: string[] = [];
  after(() => {
    for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
  });
  const models = () => clone(loadYamlFile(configPath('models.example.yaml'))) as LooseObject;
  const template = () => clone(loadYamlFile(configPath('task-packet.template.yaml'))) as LooseObject;

  it('models: 未定義プール参照・不正な見積り・重複プロファイルを拒否する', () => {
    const unknownPool = models();
    unknownPool.bindings[0].accountPoolId = 'nope';
    assert.equal(ModelsConfigSchema.safeParse(unknownPool).success, false);

    const badEstimate = models();
    badEstimate.estimatePriors.byImplementationLoad['3'].session = [5, 3, 9];
    assert.equal(ModelsConfigSchema.safeParse(badEstimate).success, false);

    const negative = models();
    negative.estimatePriors.byImplementationLoad['3'].weekly = [-7, 1, 2];
    assert.equal(ModelsConfigSchema.safeParse(negative).success, false);

    const duplicated = models();
    duplicated.profiles.push(clone(duplicated.profiles[0]));
    assert.equal(ModelsConfigSchema.safeParse(duplicated).success, false);

    const badKey = models();
    badKey.estimatePriors.byImplementationLoad['9'] = badKey.estimatePriors.byImplementationLoad['1'];
    assert.equal(ModelsConfigSchema.safeParse(badKey).success, false);
  });

  it('AO-022: suitabilityPriors のキーは TaskKind に限定する（未知キーは固定文言でキー名のみ報告）', () => {
    const valid = models();
    valid.profiles[0].suitabilityPriors = { documentation: 80, research: 60, feature: 70 };
    assert.equal(ModelsConfigSchema.safeParse(valid).success, true, 'TaskKind の全キーは受け入れる');

    for (const badKey of ['docs', 'chore', 'Feature', '']) {
      const bad = models();
      bad.profiles[1].suitabilityPriors = { feature: 61.5, [badKey]: 77 };
      const parsed = ModelsConfigSchema.safeParse(bad);
      assert.equal(parsed.success, false, `key '${badKey}'`);
      if (parsed.success) continue;
      const issue = parsed.error.issues.find((i) => i.path.join('.') === `profiles.1.suitabilityPriors.${badKey}`);
      assert.ok(issue, `issue path names the bad key '${badKey}'`);
      assert.match(issue.message, /^suitabilityPriors key must be a TaskKind \(research \| documentation \| ui \| feature \| bugfix \| refactor \| migration \| review \| ops\)$/);
      assert.ok(!JSON.stringify(parsed.error.issues).includes('77'), 'values are not echoed');
    }

    // ルート側のプロファイル契約（ModelProfileSchema）も同じ検証を共有する
    const profile = { tier: 3, capabilities: [], suitabilityPriors: { docs: 50 }, providerInstanceId: 'p' };
    assert.equal(ModelProfileSchema.safeParse(profile).success, false);
    assert.equal(ModelProfileSchema.safeParse({ ...profile, suitabilityPriors: { documentation: 50 } }).success, true);
  });

  it('AO-022: 未知の種別キーを含む models.yaml は loadModelsConfig が ZodError で拒否する', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mochiya-ao022-'));
    tempDirs.push(dir);
    const file = join(dir, 'models.yaml');
    writeFileSync(file, readFileSync(configPath('models.example.yaml'), 'utf8').replace('suitabilityPriors: { ui: 65 }', 'suitabilityPriors: { docs: 65 }'));
    assert.throws(
      () => loadModelsConfig(file),
      (error: unknown) => error instanceof ZodError && error.issues.some((i) => i.path.join('.') === 'profiles.3.suitabilityPriors.docs'),
    );
  });

  it('template: permissions を true にする・基準を空にする・構造を欠くと拒否する', () => {
    for (const key of ['delegate', 'deploy', 'push']) {
      const t = template();
      t.permissions[key] = true;
      assert.equal(TaskPacketTemplateSchema.safeParse(t).success, false, key);
    }
    const noCriteria = template();
    noCriteria.acceptanceCriteria = [];
    assert.equal(TaskPacketTemplateSchema.safeParse(noCriteria).success, false);

    const noPaths = template();
    noPaths.allowedPaths = [];
    assert.equal(TaskPacketTemplateSchema.safeParse(noPaths).success, false);

    const noHandoff = template();
    delete noHandoff.handoff;
    assert.equal(TaskPacketTemplateSchema.safeParse(noHandoff).success, false);

    const badMode = template();
    badMode.meta.mode = 'Z';
    assert.equal(TaskPacketTemplateSchema.safeParse(badMode).success, false);
  });
});

// ---------------------------------------------------------------------------
// 階層マージ
// ---------------------------------------------------------------------------

describe('mergePolicies（global → project → run）', () => {
  const base = loadPolicyConfig(configPath('policies.yaml'));
  const baseSnapshot = clone(base);

  it('より厳しい上書きは受け入れ、元の方針は変更しない', () => {
    const project: PartialPolicyOverride = {
      maxChildConcurrency: 1,
      quota: { safetyBufferPercent: 15, pressureBands: { normal: 60, conserve: 30, preserve: 15 }, maxAgeSeconds: 120 },
      review: { independentFor: ['normal', 'high', 'critical'] },
      routing: { directPreferenceMargin: 8 },
    };
    const run: PartialPolicyOverride = { quota: { safetyBufferPercent: 20 } };
    const merged = mergePolicies(base, project, run);
    assert.equal(merged.maxChildConcurrency, 1);
    assert.equal(merged.quota.safetyBufferPercent, 20);
    assert.deepEqual(merged.quota.pressureBands, { normal: 60, conserve: 30, preserve: 15 });
    assert.equal(merged.quota.maxAgeSeconds, 120);
    assert.deepEqual(merged.review.independentFor, ['normal', 'high', 'critical']);
    assert.equal(merged.routing.directPreferenceMargin, 8);
    assert.equal(merged.quota.minRefetchIntervalSeconds, base.quota.minRefetchIntervalSeconds, '未指定の値は継承する');
    assert.deepEqual(base, baseSnapshot);
  });

  it('同値の再指定や、すでに false の権限を false にする上書きは許可する', () => {
    const merged = mergePolicies(base, {
      allowPaidApi: false,
      allowNestedDelegation: false,
      maxChildConcurrency: 2,
      permissions: { allowPush: false },
    });
    assert.deepEqual(merged, base);
  });

  const relaxations: [string, PartialPolicyOverride][] = [
    ['allowPaidApi false -> true', { allowPaidApi: true }],
    ['maxChildConcurrency > base', { maxChildConcurrency: 3 }],
    ['maxChildConcurrency > 3', { maxChildConcurrency: 4 }],
    ['modePolicy.maxChildConcurrency > base', { modePolicy: { maxChildConcurrency: 3 } }],
    ['allowNestedDelegation true', { allowNestedDelegation: true }],
    ['safetyBufferPercent lowered', { quota: { safetyBufferPercent: 9 } }],
    ['pressureBands.normal lowered', { quota: { pressureBands: { normal: 49 } } }],
    ['pressureBands.conserve lowered', { quota: { pressureBands: { conserve: 24 } } }],
    ['pressureBands.preserve lowered', { quota: { pressureBands: { preserve: 9 } } }],
    ['quota.maxAgeSeconds raised', { quota: { maxAgeSeconds: 301 } }],
    ['allowPush true', { permissions: { allowPush: true } }],
    ['allowDeploy true', { permissions: { allowDeploy: true } }],
    ['allowDestructive true', { permissions: { allowDestructive: true } }],
    ['independentFor drops critical', { review: { independentFor: ['high'] } }],
    ['independentFor emptied', { review: { independentFor: [] } }],
    ['review.maxRounds raised', { review: { maxRounds: 3 } }],
  ];
  for (const [label, override] of relaxations) {
    it(`緩和を拒否する: ${label}`, () => {
      assert.throws(
        () => mergePolicies(base, override),
        (error: unknown) => error instanceof PolicyViolationError && error.violations.length >= 1,
      );
    });
  }

  it('複数の緩和は 1 つの PolicyViolationError にまとめて報告する', () => {
    assert.throws(
      () => mergePolicies(base, { allowPaidApi: true, allowNestedDelegation: true, quota: { safetyBufferPercent: 1 } }),
      (error: unknown) => error instanceof PolicyViolationError && error.violations.length === 3,
    );
  });

  it('下位層は直前の層の厳しさを引き継ぐ（run は project より緩められない）', () => {
    const project: PartialPolicyOverride = { maxChildConcurrency: 1, quota: { safetyBufferPercent: 25 } };
    assert.throws(() => mergePolicies(base, project, { maxChildConcurrency: 2 }), PolicyViolationError);
    assert.throws(() => mergePolicies(base, project, { quota: { safetyBufferPercent: 20 } }), PolicyViolationError);
    assert.throws(() => mergePolicies(base, { permissions: { allowPush: true } }, {}), PolicyViolationError);
  });

  it('未知キー・不正な型・合計が 1 でない重みは ZodError で拒否する', () => {
    assert.throws(() => mergePolicies(base, { unknown: 1 } as unknown as PartialPolicyOverride), ZodError);
    assert.throws(() => mergePolicies(base, { maxAttemptsPerTask: 'x' } as unknown as PartialPolicyOverride), ZodError);
    assert.throws(
      () => mergePolicies(base, { routing: { weightPresets: { default: { suitability: 0.9 } } } }),
      ZodError,
    );
  });

  it('配列は置換（independentFor は上位の要素を保持した上でのみ追加できる）', () => {
    const merged = mergePolicies(base, { quota: { refetchFailureBackoffSeconds: [30, 60] } });
    assert.deepEqual(merged.quota.refetchFailureBackoffSeconds, [30, 60]);
  });
});

// ---------------------------------------------------------------------------
// 不変条件 I1–I10
// ---------------------------------------------------------------------------

describe('ExecutionModeDecisionSchema の不変条件', () => {
  const fails = (value: unknown, fragment: string): void => {
    const result = ExecutionModeDecisionSchema.safeParse(value);
    assert.equal(result.success, false, fragment);
    if (!result.success) {
      assert.ok(result.error.issues.some((i) => i.message.includes(fragment)), `${fragment}: ${JSON.stringify(result.error.issues)}`);
    }
  };

  it('基準フィクスチャ（A / D / E）は有効', () => {
    assert.equal(ExecutionModeDecisionSchema.safeParse(decisionA()).success, true);
    assert.equal(ExecutionModeDecisionSchema.safeParse(decisionD()).success, true);
    assert.equal(ExecutionModeDecisionSchema.safeParse(decisionE('high')).success, true);
    assert.equal(ExecutionModeDecisionSchema.safeParse(decisionE('critical')).success, true);
  });

  it('AO-025: completionPolicy は必須で、run-to-completion / stepwise 以外を拒否する（Mode E のゲートは別）', () => {
    for (const completionPolicy of ['run-to-completion', 'stepwise']) {
      assert.equal(ExecutionModeDecisionSchema.safeParse({ ...decisionA(), completionPolicy }).success, true, completionPolicy);
      assert.equal(ExecutionModeDecisionSchema.safeParse({ ...decisionE('critical'), completionPolicy }).success, true, `E ${completionPolicy}`);
    }
    assert.equal(ExecutionModeDecisionSchema.safeParse({ ...decisionA(), completionPolicy: 'always' }).success, false);
    const { completionPolicy: _omitted, ...without } = decisionA();
    assert.equal(ExecutionModeDecisionSchema.safeParse(without).success, false);
    // stepwise / run-to-completion のどちらでも、Mode E は G-PLAN / G-RESULT を要求する（I9）
    fails({ ...decisionE('critical'), completionPolicy: 'run-to-completion', approvalGates: ['G-RESULT'] }, 'I9');
  });

  it('I1: high/critical は Mode E 以外を拒否する', () => {
    for (const riskLevel of ['high', 'critical']) {
      for (const mode of ['A', 'B', 'C', 'D']) {
        fails({ ...decisionA(), riskLevel, mode, requiredReview: 'independent', approvalGates: ['G-PLAN', 'G-RESULT'] }, 'I1');
      }
    }
  });

  it('I2: A/B/E は実装単位 1、D は 2 以上かつ ownedPaths が互いに素', () => {
    for (const mode of ['A', 'B']) {
      fails({ ...decisionA(), mode, units: [unit('u1'), unit('u2')] }, 'I2');
    }
    fails({ ...decisionE('high'), units: [unit('u1'), unit('u2')] }, 'I2');
    fails({ ...decisionD(), units: [unit('u1', { isolation: 'worktree' })] }, 'I2');
    fails(
      {
        ...decisionD(),
        units: [
          unit('u1', { isolation: 'worktree', ownedPaths: ['src/a'] }),
          unit('u2', { isolation: 'worktree', ownedPaths: ['src/a/b'] }),
        ],
      },
      'overlapping',
    );
  });

  it('I3: Mode D の前提（抑止なし・クリーンな Git・worktree・共通 baseCommit）を要求する', () => {
    fails({ ...decisionD(), suppressions: [{ code: 'DIRTY_BASE_REPO', detail: 'x' }] }, 'I3');
    fails({ ...decisionD(), environment: environment({ isGitRepo: false }) }, 'I3');
    fails({ ...decisionD(), environment: environment({ hasInitialCommit: false }) }, 'I3');
    fails({ ...decisionD(), environment: environment({ dirty: true }) }, 'I3');
    fails({ ...decisionD(), environment: environment({ dirtyPaths: ['x'] }) }, 'I3');
    fails({ ...decisionD(), environment: environment({ inProgressOperation: 'rebase' }) }, 'I3');
    fails({ ...decisionD(), environment: environment({ worktreeAvailable: false }) }, 'I3');
    fails({ ...decisionD(), environment: environment({ baseCommit: null }) }, 'I3');
    fails({ ...decisionD(), units: [unit('u1', { isolation: 'worktree' }), unit('u2', { isolation: 'none' })] }, 'I3');
  });

  it('I5: plannedPeak は maxChildren 以下で、maxChildren は 3 以下', () => {
    fails({ ...decisionA(), concurrency: { maxChildren: 2, plannedPeak: 3, reviewerCounted: true } }, 'I5');
    assert.equal(
      ExecutionModeDecisionSchema.safeParse({ ...decisionA(), concurrency: { maxChildren: 4, plannedPeak: 1, reviewerCounted: true } }).success,
      false,
    );
    assert.equal(
      ExecutionModeDecisionSchema.safeParse({ ...decisionA(), concurrency: { maxChildren: 2, plannedPeak: 1, reviewerCounted: false } }).success,
      false,
    );
  });

  it('I8: plan / review 修飾子は編集単位を含められない', () => {
    for (const modifier of ['plan', 'review']) {
      fails({ ...decisionA(), modifier }, 'I8');
      fails({ ...decisionA(), modifier, units: [unit('u1', { role: 'integrate' })] }, 'I8');
      assert.equal(
        ExecutionModeDecisionSchema.safeParse({ ...decisionA(), modifier, units: [unit('p1', { role: modifier === 'plan' ? 'design' : 'review', ownedPaths: [] })] }).success,
        true,
      );
    }
  });

  it('I9: high/critical は独立レビューと G-RESULT、critical は加えて G-PLAN を要求する', () => {
    fails({ ...decisionE('high'), requiredReview: 'self' }, 'I9');
    fails({ ...decisionE('high'), requiredReview: 'none' }, 'I9');
    fails({ ...decisionE('high'), approvalGates: [] }, 'I9');
    fails({ ...decisionE('high'), approvalGates: ['G-PLAN'] }, 'I9');
    fails({ ...decisionE('critical'), approvalGates: ['G-RESULT'] }, 'I9');
    fails({ ...decisionE('critical'), approvalGates: ['G-PLAN'] }, 'I9');
  });

  it('列挙値: 抑止コードは 8 種、承認ゲートは 3 種', () => {
    assert.equal(SuppressionCodeSchema.options.length, 8);
    assert.deepEqual([...ApprovalGateIdSchema.options], ['G-PLAN', 'G-OPERATE', 'G-RESULT']);
  });
});

describe('TaskAnalysisSchema / EstimatedDemandSchema（I6 / I7）', () => {
  it('有効な分析を受け入れる', () => {
    assert.equal(TaskAnalysisSchema.safeParse(analysis()).success, true);
  });

  it('I7: acceptanceCriteria が空なら拒否する', () => {
    assert.equal(TaskAnalysisSchema.safeParse(analysis({ acceptanceCriteria: [] })).success, false);
  });

  it('I6: 親の消費を含まない見積り（子のみ・再試行余裕のみ・空）を拒否する', () => {
    const childOnly = analysis().estimatedDemand;
    childOnly.entries = childOnly.entries.filter((e) => e.role === 'child-execution');
    assert.equal(EstimatedDemandSchema.safeParse(childOnly).success, false);
    assert.equal(TaskAnalysisSchema.safeParse(analysis({ estimatedDemand: childOnly })).success, false);

    const retryOnly = clone(childOnly);
    retryOnly.entries = [{ ...childOnly.entries[0]!, role: 'retry-margin' }];
    assert.equal(EstimatedDemandSchema.safeParse(retryOnly).success, false);

    assert.equal(EstimatedDemandSchema.safeParse({ entries: [], totalUpperByPool: {} }).success, false);
  });

  it('I6: review / integration / parent-packet の親消費だけでも有効', () => {
    for (const role of ['parent-packet', 'review', 'integration'] as const) {
      const demand = analysis().estimatedDemand;
      demand.entries = [{ ...demand.entries[0]!, role }];
      assert.equal(EstimatedDemandSchema.safeParse(demand).success, true, role);
    }
  });

  it('使用量が unknown のエントリは数値を持てない（100% とみなさない）', () => {
    const demand = analysis().estimatedDemand;
    demand.entries = [{ poolId: 'p', role: 'parent-analysis', unit: 'unknown', uncertainty: 'high', basis: 'unknown' }];
    assert.equal(EstimatedDemandSchema.safeParse(demand).success, true);
    demand.entries = [{ poolId: 'p', role: 'parent-analysis', unit: 'unknown', low: 0, high: 0, uncertainty: 'high', basis: 'unknown' }];
    assert.equal(EstimatedDemandSchema.safeParse(demand).success, false);
  });

  it('範囲外のスコア・未知キーを拒否する', () => {
    const bad = analysis() as unknown as LooseObject;
    bad.complexity.score = 6;
    assert.equal(TaskAnalysisSchema.safeParse(bad).success, false);
    assert.equal(TaskAnalysisSchema.safeParse({ ...analysis(), extra: true }).success, false);
  });
});

describe('TaskPacketSchema（I4 / I7）', () => {
  it('有効なパケットを受け入れる', () => {
    assert.equal(TaskPacketSchema.safeParse(packet()).success, true);
  });

  it('I4: delegate / deploy / push を true にできない', () => {
    for (const key of ['delegate', 'deploy', 'push']) {
      const permissions = { delegate: false, deploy: false, push: false, [key]: true };
      assert.equal(TaskPacketSchema.safeParse(packet({ permissions })).success, false, key);
    }
    assert.equal(TaskPacketSchema.safeParse(packet({ permissions: { delegate: false, deploy: false } })).success, false);
  });

  it('I7: 書込ロールは allowedPaths 1 件以上、acceptanceCriteria は 1 件以上', () => {
    assert.equal(TaskPacketSchema.safeParse(packet({ allowedPaths: [] })).success, false);
    const meta = { mode: 'C', unitId: 'u1', modifier: 'default' };
    assert.equal(TaskPacketSchema.safeParse(packet({ allowedPaths: [], meta: { ...meta, role: 'implement' } })).success, false);
    assert.equal(TaskPacketSchema.safeParse(packet({ allowedPaths: [], meta: { ...meta, role: 'integrate' } })).success, false);
    assert.equal(TaskPacketSchema.safeParse(packet({ allowedPaths: [], meta: { ...meta, role: 'review' } })).success, true);
    assert.equal(TaskPacketSchema.safeParse(packet({ acceptanceCriteria: [] })).success, false);
  });

  it('Mode D のパケットは baseCommit を必須とする', () => {
    const meta = { mode: 'D', unitId: 'u1', role: 'implement', modifier: 'default' };
    assert.equal(TaskPacketSchema.safeParse(packet({ baseCommit: null, meta })).success, false);
    assert.equal(TaskPacketSchema.safeParse(packet({ baseCommit: null })).success, true);
  });
});

// ---------------------------------------------------------------------------
// AO-005 契約
// ---------------------------------------------------------------------------

describe('消費見積り・使用枠スキーマ', () => {
  const estimate = (over: Record<string, unknown> = {}) => ({
    poolId: 'p',
    windowId: 'session',
    lowerPercent: 1,
    expectedPercent: 2,
    upperPercent: 3,
    ...over,
  });

  it('0 <= lower <= expected <= upper <= 100 の有限値だけを受け入れる', () => {
    assert.equal(WindowEstimateSchema.safeParse(estimate()).success, true);
    assert.equal(WindowEstimateSchema.safeParse(estimate({ lowerPercent: 0, expectedPercent: 0, upperPercent: 0 })).success, true);
    assert.equal(WindowEstimateSchema.safeParse(estimate({ upperPercent: 100 })).success, true);
  });

  it('負値・NaN・Infinity・順序違反・範囲超過・文字列を拒否する', () => {
    const bad: Record<string, unknown>[] = [
      { lowerPercent: -7 },
      { lowerPercent: -0.0001 },
      { upperPercent: Number.NaN },
      { expectedPercent: Number.NaN },
      { upperPercent: Number.POSITIVE_INFINITY },
      { lowerPercent: Number.NEGATIVE_INFINITY },
      { upperPercent: 1.5 },
      { expectedPercent: 5 },
      { lowerPercent: 2.5 },
      { upperPercent: 100.01 },
      { upperPercent: '3' },
    ];
    for (const over of bad) {
      assert.equal(WindowEstimateSchema.safeParse(estimate(over)).success, false, JSON.stringify(over));
    }
  });

  it('ConsumptionEstimate は perWindow の各要素を検証する', () => {
    const base = { routeId: 'a::b::high', basis: 'prior', sampleSize: 0 };
    assert.equal(ConsumptionEstimateSchema.safeParse({ ...base, perWindow: [estimate()] }).success, true);
    assert.equal(ConsumptionEstimateSchema.safeParse({ ...base, perWindow: [estimate({ lowerPercent: -7 })] }).success, false);
    assert.equal(ConsumptionEstimateSchema.safeParse({ ...base, perWindow: [], basis: 'guess' }).success, false);
  });

  const windowFixture = (over: Record<string, unknown> = {}) => ({
    poolId: 'p',
    windowId: 'session',
    kind: 'session',
    scope: 'account',
    remainingPercent: 50,
    resetsAt: null,
    observedAt: NOW,
    source: 'test',
    confidence: 'verified',
    required: true,
    planEpoch: 0,
    ...over,
  });

  it('QuotaWindow: remainingPercent は null か 0–100 の有限値（0 は枯渇として有効）', () => {
    for (const ok of [null, 0, 100, 42.5]) {
      assert.equal(QuotaWindowSchema.safeParse(windowFixture({ remainingPercent: ok })).success, true, String(ok));
    }
    for (const ng of [-1, 100.1, Number.NaN, Number.POSITIVE_INFINITY, '50']) {
      assert.equal(QuotaWindowSchema.safeParse(windowFixture({ remainingPercent: ng })).success, false, String(ng));
    }
  });

  it('PoolSnapshot: invalid なスナップショットは窓を持てない', () => {
    const snapshot = {
      snapshotId: 's1',
      poolId: 'p',
      planEpoch: 0,
      observedPlanIdentity: null,
      observedAt: NOW,
      source: 'test',
      completeness: 'full',
      schemaStatus: 'ok',
      windows: [windowFixture()],
      errors: [],
    };
    assert.equal(PoolSnapshotSchema.safeParse(snapshot).success, true);
    assert.equal(PoolSnapshotSchema.safeParse({ ...snapshot, schemaStatus: 'invalid' }).success, false);
    assert.equal(PoolSnapshotSchema.safeParse({ ...snapshot, schemaStatus: 'invalid', windows: [] }).success, true);
  });

  it('DecisionRecord: requested / selected / executed / billingPath を区別し、unknown 課金を verified にできない', () => {
    const record = {
      decisionId: 'd1',
      runId: 'r1',
      taskId: 't1',
      attemptId: null,
      decidedAt: NOW,
      policyVersion: 1,
      catalogVersion: 'c1',
      weightPreset: 'default',
      snapshotIds: ['s1'],
      planEpochs: { p: 0 },
      requested: { routeId: 'a::b::high', source: 'user' },
      selected: { planId: 'plan-1', routeIds: ['c::d::low'], score: 71.5 },
      executed: 'pending',
      billingPath: { class: 'subscription-verified', verification: 'verified', evidence: ['auth-status:subscription'] },
      candidates: [{ planId: 'plan-1', score: 71.5 }],
      exclusions: [{ routeId: 'x::y::low', filter: 'HF-2', reason: 'billing unknown' }],
      outcome: 'selected',
      summary: 'ok',
    };
    assert.equal(DecisionRecordSchema.safeParse(record).success, true);
    assert.equal(DecisionRecordSchema.safeParse({ ...record, executed: { routeId: 'c::d::low', observedVia: 'thread-show' } }).success, true);
    assert.equal(DecisionRecordSchema.safeParse({ ...record, executed: 'whatever' }).success, false);
    assert.equal(
      DecisionRecordSchema.safeParse({ ...record, billingPath: { class: 'unknown', verification: 'verified', evidence: [] } }).success,
      false,
    );
    assert.equal(DecisionRecordSchema.safeParse({ ...record, exclusions: [{ routeId: 'x', filter: 'HF-9', reason: '' }] }).success, false);
  });
});

describe('状態機械・復旧の型', () => {
  it('列挙値が仕様どおり', () => {
    assert.deepEqual(
      [...RunStatusSchema.options],
      ['RECEIVED', 'ANALYZED', 'PLANNED', 'RESERVED', 'RUNNING', 'VERIFYING', 'SUCCEEDED', 'REPLAN', 'PAUSED', 'CANCELLED', 'FAILED'],
    );
    assert.deepEqual([...ReservationStatusSchema.options], ['held', 'claimed', 'active', 'unknown_outcome', 'settled', 'released']);
    assert.deepEqual(
      [...DispatchIntentStatusSchema.options],
      ['INTENT_RECORDED', 'DISPATCHED', 'UNKNOWN_OUTCOME', 'RECONCILED_COMPLETED', 'RECONCILED_FAILED', 'CANCELLED'],
    );
    assert.deepEqual(
      [...FailureKindSchema.options],
      ['quota_rate_limit', 'transient_infra', 'code_test_failure', 'design_quality_failure', 'permission_or_input_required', 'cancelled', 'unknown'],
    );
  });

  it('DispatchIntentRecord は生の冪等キーを保持できない（idk_<32 hex> のみ）', () => {
    const record = {
      intentId: 'i1',
      idempotencyKeyHash: `idk_${'a'.repeat(32)}`,
      runId: 'r1',
      taskId: 't1',
      attemptId: 'a1',
      routeId: 'p::m::high',
      status: 'INTENT_RECORDED',
      externalRunId: null,
      createdAt: NOW,
      updatedAt: NOW,
    };
    assert.equal(DispatchIntentRecordSchema.safeParse(record).success, true);
    assert.equal(DispatchIntentRecordSchema.safeParse({ ...record, idempotencyKeyHash: 'run-1/task-1/attempt-1' }).success, false);
    assert.equal(DispatchIntentRecordSchema.safeParse({ ...record, idempotencyKeyHash: `idk_${'A'.repeat(32)}` }).success, false);
  });
});

// ---------------------------------------------------------------------------
// scripts/validate-config.ts
// ---------------------------------------------------------------------------

describe('scripts/validate-config.ts', () => {
  const tempRoots: string[] = [];
  after(() => {
    for (const dir of tempRoots) rmSync(dir, { recursive: true, force: true });
  });

  const run = (root: string) =>
    spawnSync(process.execPath, [join(root, 'scripts', 'validate-config.ts')], { cwd: root, encoding: 'utf8' });

  /** 空白を含むパスに最小のリポジトリ複製を作る（node_modules は実体へのシンボリックリンク）。 */
  function makeSandbox(): string {
    const parent = mkdtempSync(join(tmpdir(), 'mochiya validate '));
    tempRoots.push(parent);
    const root = join(parent, 'repo with spaces');
    mkdirSync(root);
    cpSync(join(repoRoot, 'scripts', 'validate-config.ts'), join(root, 'scripts', 'validate-config.ts'));
    cpSync(join(repoRoot, 'src'), join(root, 'src'), { recursive: true });
    cpSync(join(repoRoot, 'config'), join(root, 'config'), { recursive: true });
    writeFileSync(join(root, 'package.json'), readFileSync(join(repoRoot, 'package.json')));
    symlinkSync(join(repoRoot, 'node_modules'), join(root, 'node_modules'), 'dir');
    return root;
  }

  it('リポジトリの config/ に対して exit 0 で PASS を報告する', () => {
    const result = run(repoRoot);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /PASS config\/policies\.yaml/);
    assert.match(result.stdout, /PASS config\/models\.example\.yaml/);
    assert.match(result.stdout, /PASS config\/task-packet\.template\.yaml/);
    assert.match(result.stdout, /3\/3/);
  });

  it('空白を含むパスでも動作し、不正な設定では exit 1 で Zod の issue を出す', () => {
    const root = makeSandbox();
    assert.equal(run(root).status, 0);

    const policyPath = join(root, 'config', 'policies.yaml');
    assert.ok(existsSync(policyPath));
    writeFileSync(policyPath, readFileSync(policyPath, 'utf8').replace(/maxChildConcurrency: 2(\r?\n)/, 'maxChildConcurrency: 4$1'));
    const result = run(root);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /FAIL config\/policies\.yaml/);
    assert.match(result.stderr, /maxChildConcurrency/);
    assert.match(result.stdout, /PASS config\/models\.example\.yaml/, '他のファイルの検証は続行する');
  });

  it('テンプレートの permissions を true にすると exit 1', () => {
    const root = makeSandbox();
    const templatePath = join(root, 'config', 'task-packet.template.yaml');
    writeFileSync(templatePath, readFileSync(templatePath, 'utf8').replace('delegate: false', 'delegate: true'));
    const result = run(root);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /FAIL config\/task-packet\.template\.yaml/);
    assert.match(result.stderr, /permissions\.delegate/);
  });

  it('AO-022: models の suitabilityPriors に未知の種別キーがあると exit 1（check:config 経路）', () => {
    const root = makeSandbox();
    const modelsPath = join(root, 'config', 'models.example.yaml');
    writeFileSync(modelsPath, readFileSync(modelsPath, 'utf8').replace('suitabilityPriors: { ui: 65 }', 'suitabilityPriors: { chore: 65 }'));
    const result = run(root);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /FAIL config\/models\.example\.yaml/);
    // Issue #47: record のキー（`chore`）と Zod の message（設定値を含みうる）は出さず、パスとコードだけにする
    assert.match(result.stderr, /profiles\.3\.suitabilityPriors\.<key>: custom/);
    assert.ok(!result.stderr.includes('chore'), result.stderr);
  });

  it('YAML 構文エラーでも exit 1 で FAIL を報告する', () => {
    const root = makeSandbox();
    writeFileSync(join(root, 'config', 'models.example.yaml'), 'pools: [unclosed\n');
    const result = run(root);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /FAIL config\/models\.example\.yaml/);
  });
});
