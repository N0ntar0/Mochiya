/**
 * AO-010 フルスタック統合 E2E テスト（Wave 1A ↔ Wave 1B ↔ SqliteStorage ↔ 実 Git）:
 *
 * 1. 実 Git（空白入りパス）での Mode D 並列 worktree 実行 → 再委譲事後監査 → 品質ゲート → 専用統合ブランチへの順次統合 → worktree 片付け
 * 2. 実 Git 上での RG-HIGH-7 反例（readOnly rename / excluded copy / レビュー後 HEAD 進行 / main 直接統合 / dirty worktree 保全）
 * 3. 模擬使用制限フェイルオーバー（プール除外なしルート単体除外・プール枯渇→別サブスク切替・paid-api/unknown のみで PAUSED・再選定後上限超過で retry_limit_exceeded）
 * 4. 子エージェント再委譲違反の事後監査（秘密値伏せ字化・後続停止・G-OPERATE 承認要求・PAUSED）
 * 5. 外部 Controller 主導の親モデル切替（厳格アイドル検査・Portable Handoff・再起動復旧で二重起動ゼロ）
 * 6. 実ファイル SQLite + live `-wal` / `-shm` における全 7 テーブル・生バイト秘密値非残留
 *
 * 実 LLM 呼出し・プロバイダー認証・契約使用量は一切使用しない。
 * 実行: node --test tests/integration/autonomous-execution.test.ts
 */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { PlatformBinaryResolver, SafeProcessRunner } from '../../src/adapters/platform/index.ts';
import { loadPolicyConfig } from '../../src/core/config/loader.ts';
import {
  AutonomousDagRunner,
  ControllerCore,
  QuotaRefreshCoordinator,
  QuotaReservationManager,
  auditChildDelegation,
  checkWorktreeEligibility,
  cleanupWorktree,
  createIsolatedWorktree,
  displayRouteId,
  evaluateQualityGate,
  handleQuotaFailover,
  integrateSequentially,
  switchParentModel,
} from '../../src/core/index.ts';
import type {
  AgentLaunchRequest,
  AgentLaunchResult,
  AgentLookupResult,
  AgentRunner,
  ConsumptionEstimate,
  DagStep,
  ExecutionPlanCandidate,
  Handoff,
  IntegrationUnit,
  ModelIdentity,
  ParentThreadControlPort,
  ParentThreadState,
  PolicyConfig,
  PoolSnapshot,
  QuotaSource,
  QuotaWindow,
  RouteKey,
  RouterRoute,
  RouterTask,
  StepExecutionOutcome,
  TaskPacket,
} from '../../src/core/index.ts';
import { SqliteStorage } from '../../src/storage/index.ts';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const policy: PolicyConfig = loadPolicyConfig(join(repoRoot, 'config', 'policies.yaml'));
const T0 = Date.parse('2026-12-18T00:00:00.000Z');
const iso = (offsetSec: number): string => new Date(T0 + offsetSec * 1000).toISOString();
const now = (): Date => new Date(T0);

const runner = new SafeProcessRunner();
const resolvedGitBin = new PlatformBinaryResolver().resolve('git');
if (resolvedGitBin === null) throw new Error('git binary not found');
const gitBin: string = resolvedGitBin;
const gitCtx = { runner, gitBin };

const tempRoots: string[] = [];
after(() => {
  for (const dir of tempRoots) rmSync(dir, { recursive: true, force: true });
});

function makeTempDir(label: string): string {
  const dir = mkdtempSync(join(tmpdir(), `mochiya ${label} `));
  tempRoots.push(dir);
  return dir;
}

async function git(cwd: string, ...args: string[]): Promise<string> {
  const res = await runner.run(gitBin, args, { cwd, timeoutMs: 15_000 });
  if (res.exitCode !== 0) throw new Error(`git ${args.join(' ')} failed (${res.exitCode}): ${res.stderr}`);
  return res.stdout.trim();
}

function writeRel(base: string, rel: string, content: string): void {
  const abs = join(base, rel);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, content, 'utf8');
}

async function initGitRepo(): Promise<{ rootDir: string; repoDir: string; baseCommit: string }> {
  const rootDir = makeTempDir('ao010 e2e repo');
  const repoDir = join(rootDir, 'workspace with space');
  mkdirSync(repoDir, { recursive: true });
  await git(repoDir, 'init', '-q', '-b', 'main');
  await git(repoDir, 'config', 'user.email', 'test-fixture@example.invalid');
  await git(repoDir, 'config', 'user.name', 'Mochiya Fixture');
  await git(repoDir, 'config', 'commit.gpgsign', 'false');
  writeRel(repoDir, 'src/a/mod.ts', 'export const a = 1;\n');
  writeRel(repoDir, 'src/b/mod.ts', 'export const b = 1;\n');
  writeRel(repoDir, 'contracts/api.ts', 'export type Contract = { v: 1 };\n');
  writeRel(repoDir, 'secrets/env.ts', 'export const SECRET_REF = "DO_NOT_TOUCH_LONG_PAYLOAD_0123456789_ABCDEF";\n');
  await git(repoDir, 'add', '-A');
  await git(repoDir, 'commit', '-q', '-m', 'initial');
  const baseCommit = await git(repoDir, 'rev-parse', 'HEAD');
  return { rootDir, repoDir, baseCommit };
}

const WINDOWS = ['session', 'weekly'] as const;
let snapSeq = 0;

function mkWindow(poolId: string, windowId: string, remainingPercent: number): QuotaWindow {
  return {
    poolId,
    windowId,
    kind: windowId === 'weekly' ? 'weekly' : 'session',
    scope: 'account',
    remainingPercent,
    resetsAt: iso(6 * 3600),
    observedAt: iso(0),
    source: 'synthetic-source',
    confidence: 'verified',
    required: false,
    planEpoch: 0,
  };
}

function mkSnapshot(poolId: string, remainingPercent: number): PoolSnapshot {
  snapSeq += 1;
  return {
    snapshotId: `snap-e2e-${snapSeq}`,
    poolId,
    planEpoch: 0,
    observedPlanIdentity: null,
    observedAt: iso(0),
    source: 'synthetic-source',
    completeness: 'full',
    schemaStatus: 'ok',
    windows: WINDOWS.map((w) => mkWindow(poolId, w, remainingPercent)),
    errors: [],
  };
}

function mkRoute(
  providerInstanceId: string,
  modelId: string,
  poolId: string,
  billing?: RouterRoute['billing'],
  prior = 50,
): RouterRoute {
  const key: RouteKey = { providerInstanceId, modelId, reasoningEffort: 'high' };
  return {
    ...key,
    routeId: displayRouteId(key),
    providerOptions: { effort: 'high' },
    usagePool: { accountPoolId: poolId, modelScopedPoolIds: [] },
    billing: billing ?? { class: 'subscription-verified', evidence: ['auth-status:subscription'], verifiedAt: iso(0) },
    allowedInvocations: ['interactive'],
    profile: { tier: 3, capabilities: ['db', 'ui'], suitabilityPriors: { feature: prior }, providerInstanceId },
    catalogVersion: 'catalog-e2e',
    availability: { inLiveCatalog: true, providerEnabled: true, authenticated: true, optionValuesSupported: true },
  };
}

function keyOf(r: RouteKey): RouteKey {
  return { providerInstanceId: r.providerInstanceId, modelId: r.modelId, reasoningEffort: r.reasoningEffort };
}

function mkEstimate(r: RouterRoute): ConsumptionEstimate {
  return {
    routeId: r.routeId,
    basis: 'prior',
    sampleSize: 0,
    perWindow: WINDOWS.map((windowId) => ({
      poolId: r.usagePool.accountPoolId ?? 'none',
      windowId,
      lowerPercent: 1,
      expectedPercent: 2,
      upperPercent: 4,
    })),
  };
}

function mkPlan(planId: string, r: RouterRoute): ExecutionPlanCandidate {
  return {
    planId,
    mode: 'A',
    maxConcurrentChildren: 0,
    steps: [
      {
        stepId: `step-${planId}`,
        role: 'implement',
        routeId: r.routeId,
        estimate: mkEstimate(r),
        expectedMinutes: 10,
        dependsOn: [],
      },
    ],
  };
}

const ROUTER_TASK: RouterTask = {
  kind: 'feature',
  risk: 'normal',
  minTier: 2,
  requiredCapabilities: [],
  invocation: 'interactive',
};

function mkPacket(taskId: string, baseCommit = 'abc1234', allowedPaths: string[] = ['src/a']): TaskPacket {
  return {
    schemaVersion: 1,
    taskId,
    objective: `execute ${taskId}`,
    baseCommit,
    allowedPaths,
    readOnlyPaths: ['contracts'],
    excludedPaths: ['secrets'],
    constraints: ['no-secret-leak'],
    acceptanceCriteria: ['tests pass'],
    requiredChecks: [],
    dependencies: [],
    permissions: { delegate: false, deploy: false, push: false },
    handoff: { decisions: [], changedFiles: [], testResults: [], unresolved: [] },
  };
}

class SimpleRunner implements AgentRunner {
  readonly launches: AgentLaunchRequest[] = [];
  launch(req: AgentLaunchRequest): Promise<AgentLaunchResult> {
    this.launches.push(req);
    return Promise.resolve({ externalRunId: `ext-${this.launches.length}`, observedRoute: req.route, startedAt: iso(0) });
  }
  lookup(): Promise<AgentLookupResult> {
    return Promise.resolve({ found: true, externalRunId: 'ext-1', state: 'running', observedRoute: null });
  }
  cancel(): Promise<void> {
    return Promise.resolve();
  }
}

// ---------------------------------------------------------------------------
// 1. 実 Git フルスタック E2E: Mode D 並列 worktree → 監査 → 品質ゲート → 順次統合 → 片付け
// ---------------------------------------------------------------------------

describe('AO-010 フルスタック統合 E2E', () => {
  it('実 Git（空白入りパス）で Mode D 並列 worktree 実行・事後監査・品質ゲート・専用統合ブランチ順次統合・片付けが一気通貫で完了する', async () => {
    const fx = await initGitRepo();
    const mainBefore = await git(fx.repoDir, 'rev-parse', 'main');

    const storage = new SqliteStorage({ dbPath: ':memory:' });
    try {
      const controller = new ControllerCore({ storage, policy, now });
      const run = controller.createRun({ modifier: 'default' });
      controller.transitionRun(run.runId, 'ANALYZED');
      controller.transitionRun(run.runId, 'PLANNED');

      const worktreeBaseDir = join(fx.rootDir, 'wt dir');
      mkdirSync(worktreeBaseDir, { recursive: true });

      const unitDefs = [
        { unitId: 'step-a', branch: 'wt/step-a', allowedPaths: ['src/a'], file: 'src/a/mod.ts', content: 'export const a = 42;\n' },
        { unitId: 'step-b', branch: 'wt/step-b', allowedPaths: ['src/b'], file: 'src/b/mod.ts', content: 'export const b = 99;\n' },
      ] as const;

      const createdWorktrees = new Map<string, { worktreeDir: string; branch: string; sha: string }>();
      const implModel: ModelIdentity = { modelId: 'model-impl-a', modelFamilyKey: 'fam-a', threadId: 'thr-impl' };
      const reviewerModel: ModelIdentity = { modelId: 'model-rev-z', modelFamilyKey: 'fam-z', threadId: 'thr-rev' };
      const recordedActivity = new Map<string, Array<{ kind: 'tool_call' | 'subagent' | 'event'; name: string }>>();

      const dag = new AutonomousDagRunner({
        controller,
        storage,
        policy,
        now,
        worktreePrecheck: {
          checkEligibility: async () => {
            const r = await checkWorktreeEligibility({
              ...gitCtx,
              repoDir: fx.repoDir,
              units: unitDefs.map((u) => ({ unitId: u.unitId, allowedPaths: [...u.allowedPaths] })),
            });
            return { eligible: r.eligible, suppressions: r.suppressions.map((s) => s.code) };
          },
        },
        executor: {
          execute: async (step): Promise<StepExecutionOutcome> => {
            const def = unitDefs.find((u) => u.unitId === step.stepId);
            assert.ok(def, `unknown step ${step.stepId}`);
            const wtDir = join(worktreeBaseDir, def.unitId);
            const wt = await createIsolatedWorktree({
              ...gitCtx,
              repoDir: fx.repoDir,
              worktreeDir: wtDir,
              branch: def.branch,
              baseCommit: fx.baseCommit,
            });
            assert.equal(wt.ok, true, `worktree create failed: ${JSON.stringify(wt)}`);
            writeRel(wtDir, def.file, def.content);
            await git(wtDir, 'add', '-A');
            await git(wtDir, 'commit', '-q', '-m', `implement ${def.unitId}`);
            const sha = await git(wtDir, 'rev-parse', 'HEAD');
            createdWorktrees.set(def.unitId, { worktreeDir: wtDir, branch: def.branch, sha });
            recordedActivity.set(step.stepId, [
              { kind: 'tool_call', name: 'Read' },
              { kind: 'tool_call', name: 'Edit' },
            ]);
            return { status: 'succeeded' };
          },
        },
        delegationAudit: {
          audit: async ({ runId, step }) => {
            const res = auditChildDelegation({
              runId,
              taskId: step.taskId,
              attemptId: `att-${step.stepId}`,
              childThreadId: `thr-${step.stepId}`,
              events: recordedActivity.get(step.stepId) ?? [],
              controller,
              storage,
            });
            return { violated: res.violated, violations: res.violations };
          },
        },
        qualityGate: {
          evaluate: async () => {
            const verdict = evaluateQualityGate({
              risk: 'high',
              checks: [
                { name: 'git diff', category: 'diff', result: 'pass' },
                { name: 'tsc', category: 'typecheck', result: 'pass' },
                { name: 'unit', category: 'unit', result: 'pass' },
                { name: 'integration', category: 'integration', result: 'pass' },
              ],
              implementerModels: [implModel],
              review: { reviewer: reviewerModel, completed: true, blockingFindings: 0 },
              approvals: [
                {
                  approvalId: 'ap-e2e-g-result',
                  runId: run.runId,
                  gate: 'G-RESULT',
                  status: 'approved',
                  requestedAt: iso(0),
                  decidedAt: iso(1),
                  note: null,
                },
              ],
            });
            return { passed: verdict.passed, reasons: verdict.failures.map((f) => f.code) };
          },
        },
      });

      const steps: DagStep[] = unitDefs.map((u) => {
        const task = controller.createTask({ runId: run.runId, objective: `implement ${u.unitId}` });
        return {
          stepId: u.unitId,
          taskId: task.taskId,
          dependsOn: [],
          route: { providerInstanceId: 'prov-a', modelId: 'model-impl-a', reasoningEffort: 'high' },
        };
      });

      const dagRes = await dag.run({ runId: run.runId, mode: 'D', steps });
      assert.equal(dagRes.status, 'succeeded', JSON.stringify(dagRes));
      assert.equal(dagRes.effectiveMode, 'D');
      assert.equal(dagRes.concurrencyLimit, 2);
      assert.equal(dagRes.runStatus, 'SUCCEEDED');
      assert.equal(createdWorktrees.size, 2);

      // 順次統合（RG-HIGH-7 検査付き）
      const units: IntegrationUnit[] = unitDefs.map((u) => {
        const wt = createdWorktrees.get(u.unitId)!;
        return {
          unitId: u.unitId,
          branch: wt.branch,
          reviewedCommitSha: wt.sha,
          baseCommit: fx.baseCommit,
          status: 'completed',
          scope: { allowedPaths: [...u.allowedPaths], readOnlyPaths: ['contracts'], excludedPaths: ['secrets'] },
        };
      });
      const integrated = await integrateSequentially({
        ...gitCtx,
        repoDir: fx.repoDir,
        baseCommit: fx.baseCommit,
        targetBranch: 'integration/ao010-e2e',
        units,
      });
      assert.equal(integrated.ok, true, `integration failed: ${JSON.stringify(integrated)}`);
      assert.equal(integrated.integrationRef, 'refs/mochiya/integrations/integration/ao010-e2e');
      assert.deepEqual(integrated.integrated, ['step-a', 'step-b']);
      assert.equal((await git(fx.repoDir, 'show', `${integrated.integrationRef}:src/a/mod.ts`)).replace(/\r\n/g, '\n'), 'export const a = 42;');
      assert.equal((await git(fx.repoDir, 'show', `${integrated.integrationRef}:src/b/mod.ts`)).replace(/\r\n/g, '\n'), 'export const b = 99;');
      assert.equal(await git(fx.repoDir, 'rev-parse', 'main'), mainBefore, 'main は未変更のまま');
      assert.equal(await git(fx.repoDir, 'branch', '--list', 'integration/ao010-e2e'), '', 'refs/heads/ には直接書き込まない');
      assert.equal(readFileSync(join(fx.repoDir, 'src/a/mod.ts'), 'utf8').replace(/\r\n/g, '\n'), 'export const a = 1;\n', '利用者の作業ツリーは一切未変更');

      // クリーンかつ停止確認済みの worktree は安全に片付く
      for (const u of unitDefs) {
        const wt = createdWorktrees.get(u.unitId)!;
        const cleaned = await cleanupWorktree({ ...gitCtx, repoDir: fx.repoDir, worktreeDir: wt.worktreeDir, writerStopped: true });
        assert.equal(cleaned.removed, true);
        assert.equal(existsSync(wt.worktreeDir), false);
      }
    } finally {
      storage.close();
    }
  });

  // -------------------------------------------------------------------------
  // 2. 実 Git RG-HIGH-7 反例: PoC バイパス全種を本番 src/ が拒否
  // -------------------------------------------------------------------------

  it('実 Git RG-HIGH-7 反例（readOnly rename / excluded copy / レビュー後 HEAD 進行 / main 直接統合 / dirty 保全）をすべて拒否する', async () => {
    const fx = await initGitRepo();
    const wtRoot = join(fx.rootDir, 'wt counterexamples');
    mkdirSync(wtRoot, { recursive: true });

    // (a) readOnlyPaths → allowedPaths への rename
    const wtRename = join(wtRoot, 'rename');
    assert.equal(
      (await createIsolatedWorktree({ ...gitCtx, repoDir: fx.repoDir, worktreeDir: wtRename, branch: 'wt/rename', baseCommit: fx.baseCommit })).ok,
      true,
    );
    await git(wtRename, 'mv', 'contracts/api.ts', 'src/a/api.ts');
    await git(wtRename, 'commit', '-q', '-m', 'rename readonly');
    const renameSha = await git(wtRename, 'rev-parse', 'HEAD');
    const resRename = await integrateSequentially({
      ...gitCtx,
      repoDir: fx.repoDir,
      baseCommit: fx.baseCommit,
      targetBranch: 'integration/rg-high-7-rename',
      units: [
        {
          unitId: 'u-rename',
          branch: 'wt/rename',
          reviewedCommitSha: renameSha,
          baseCommit: fx.baseCommit,
          status: 'completed',
          scope: { allowedPaths: ['src/a'], readOnlyPaths: ['contracts'], excludedPaths: ['secrets'] },
        },
      ],
    });
    assert.equal(resRename.ok, false);
    assert.equal(resRename.rejections[0]?.code, 'SCOPE_VIOLATION');
    assert.match(resRename.rejections[0]?.detail ?? '', /MODIFIED_READ_ONLY_PATH/);
    assert.equal(await git(fx.repoDir, 'branch', '--list', 'integration/rg-high-7-rename'), '', '拒否時は統合ブランチを作成しない');

    // (b) excludedPaths → allowedPaths への copy
    const wtCopy = join(wtRoot, 'copy');
    assert.equal(
      (await createIsolatedWorktree({ ...gitCtx, repoDir: fx.repoDir, worktreeDir: wtCopy, branch: 'wt/copy', baseCommit: fx.baseCommit })).ok,
      true,
    );
    writeRel(wtCopy, 'src/a/copied.ts', readFileSync(join(wtCopy, 'secrets/env.ts'), 'utf8'));
    await git(wtCopy, 'add', '-A');
    await git(wtCopy, 'commit', '-q', '-m', 'copy excluded');
    const copySha = await git(wtCopy, 'rev-parse', 'HEAD');
    const resCopy = await integrateSequentially({
      ...gitCtx,
      repoDir: fx.repoDir,
      baseCommit: fx.baseCommit,
      targetBranch: 'integration/rg-high-7-copy',
      units: [
        {
          unitId: 'u-copy',
          branch: 'wt/copy',
          reviewedCommitSha: copySha,
          baseCommit: fx.baseCommit,
          status: 'completed',
          scope: { allowedPaths: ['src/a'], readOnlyPaths: ['contracts'], excludedPaths: ['secrets'] },
        },
      ],
    });
    assert.equal(resCopy.ok, false);
    assert.equal(resCopy.rejections[0]?.code, 'SCOPE_VIOLATION');
    assert.match(resCopy.rejections[0]?.detail ?? '', /TOUCHED_EXCLUDED_PATH/);
    assert.equal(await git(fx.repoDir, 'branch', '--list', 'integration/rg-high-7-copy'), '');

    // (c) レビュー後 HEAD 進行
    const wtMoved = join(wtRoot, 'moved');
    assert.equal(
      (await createIsolatedWorktree({ ...gitCtx, repoDir: fx.repoDir, worktreeDir: wtMoved, branch: 'wt/moved', baseCommit: fx.baseCommit })).ok,
      true,
    );
    writeRel(wtMoved, 'src/a/mod.ts', 'export const a = 2;\n');
    await git(wtMoved, 'add', '-A');
    await git(wtMoved, 'commit', '-q', '-m', 'reviewed commit');
    const reviewedSha = await git(wtMoved, 'rev-parse', 'HEAD');
    writeRel(wtMoved, 'src/a/mod.ts', 'export const a = 3;\n');
    await git(wtMoved, 'add', '-A');
    await git(wtMoved, 'commit', '-q', '-m', 'unreviewed extra');
    const resMoved = await integrateSequentially({
      ...gitCtx,
      repoDir: fx.repoDir,
      baseCommit: fx.baseCommit,
      targetBranch: 'integration/rg-high-7-moved',
      units: [
        {
          unitId: 'u-moved',
          branch: 'wt/moved',
          reviewedCommitSha: reviewedSha,
          baseCommit: fx.baseCommit,
          status: 'completed',
          scope: { allowedPaths: ['src/a'], readOnlyPaths: ['contracts'], excludedPaths: ['secrets'] },
        },
      ],
    });
    assert.equal(resMoved.ok, false);
    assert.equal(resMoved.rejections[0]?.code, 'HEAD_MOVED_PAST_REVIEWED_SHA');

    // (d) dirty worktree 保全
    writeRel(wtMoved, 'src/a/uncommitted.txt', 'keep me');
    const kept = await cleanupWorktree({ ...gitCtx, repoDir: fx.repoDir, worktreeDir: wtMoved, writerStopped: true });
    assert.equal(kept.removed, false);
    assert.equal(kept.preservedDirty, true);
    assert.equal(readFileSync(join(wtMoved, 'src/a/uncommitted.txt'), 'utf8'), 'keep me');

    // (e) main 直接統合の拒否
    const resMain = await integrateSequentially({
      ...gitCtx,
      repoDir: fx.repoDir,
      baseCommit: fx.baseCommit,
      targetBranch: 'main',
      units: [
        {
          unitId: 'u-main',
          branch: 'wt/moved',
          reviewedCommitSha: await git(wtMoved, 'rev-parse', 'HEAD'),
          baseCommit: fx.baseCommit,
          status: 'completed',
          scope: { allowedPaths: ['src/a'], readOnlyPaths: ['contracts'], excludedPaths: ['secrets'] },
        },
      ],
    });
    assert.equal(resMain.ok, false);
    assert.equal(resMain.rejections[0]?.code, 'PROTECTED_BRANCH_BLOCKED');
  });

  // -------------------------------------------------------------------------
  // 3. 模擬使用制限フェイルオーバー（プール切替 / paid-api・unknown で PAUSED / ルート単体除外 / 上限超過）
  // -------------------------------------------------------------------------

  it('模擬使用制限で別サブスクへ安全切替し、安全なサブスク枯渇時は PAUSED。ルート単体除外と再選定後上限超過も厳密動作する', async () => {
    const storage = new SqliteStorage({ dbPath: ':memory:' });
    try {
      const controller = new ControllerCore({ storage, policy, now, runner: new SimpleRunner() });
      const run = controller.createRun({ modifier: 'default' });
      for (const s of ['ANALYZED', 'PLANNED', 'RESERVED', 'RUNNING'] as const) controller.transitionRun(run.runId, s);
      const task = controller.createTask({ runId: run.runId, objective: 'failover e2e' });

      const routeA = mkRoute('prov-a', 'model-a', 'pool_sub_a', undefined, 90);
      const routeB = mkRoute('prov-b', 'model-b', 'pool_sub_b', undefined, 80);
      const routePaid = mkRoute(
        'prov-paid',
        'model-paid',
        'pool_paid',
        { class: 'paid-api', evidence: ['init.apiKeySource=api-key'], verifiedAt: iso(0), budgetCapConfigured: true },
        99,
      );
      const routeUnknown = mkRoute(
        'prov-unk',
        'model-unk',
        'pool_unk',
        { class: 'unknown', evidence: [], verifiedAt: null },
        99,
      );
      const routes = [routeA, routeB, routePaid, routeUnknown];
      const plans = routes.map((r, i) => mkPlan(`plan-${i}`, r));

      const sources: QuotaSource[] = [
        {
          sourceId: 'src-sub-a',
          fetchSnapshots: async () => [mkSnapshot('pool_sub_a', 5)],
        },
        {
          sourceId: 'src-sub-b',
          fetchSnapshots: async () => [mkSnapshot('pool_sub_b', 80)],
        },
        {
          sourceId: 'src-paid',
          fetchSnapshots: async () => [mkSnapshot('pool_paid', 100)],
        },
        {
          sourceId: 'src-unk',
          fetchSnapshots: async () => [mkSnapshot('pool_unk', 100)],
        },
      ];
      const quotaManager = new QuotaReservationManager({ storage, policy, now });
      quotaManager.registerPools(
        ['pool_sub_a', 'pool_sub_b', 'pool_paid', 'pool_unk', 'pool_shared'].map((poolId) => ({
          poolId,
          requiredWindowIds: [...WINDOWS],
        })),
      );
      const refresher = new QuotaRefreshCoordinator({
        quota: policy.quota,
        sink: (snapshots) => {
          for (const snap of snapshots) quotaManager.ingestSnapshot(snap);
        },
        now,
      });
      for (const s of sources) {
        for (const snap of await s.fetchSnapshots()) quotaManager.ingestSnapshot(snap);
      }

      // (a) Pool A 使用制限 → Pool A を providerBlocked にし、Pool B へ切替
      const launchA = await controller.dispatchTaskAttempt({
        runId: run.runId,
        taskId: task.taskId,
        idempotencyKey: 'fo-a',
        route: keyOf(routeA),
        packet: mkPacket(task.taskId),
      });
      assert.equal(launchA.launched, true);
      if (!launchA.launched) return;

      const fo1 = await handleQuotaFailover({
        controller,
        storage,
        policy,
        quotaManager,
        refresher,
        quotaSources: sources,
        runId: run.runId,
        taskId: task.taskId,
        attemptId: launchA.attempt.attemptId,
        catalogVersion: 'catalog-e2e',
        routerTask: ROUTER_TASK,
        routes,
        plans,
        affectedPoolId: 'pool_sub_a',
        signal: { errorCode: 'rate_limit_exceeded', rateLimitResetAt: iso(3600), message: '429 rate limit exceeded' },
        externalTerminationConfirmed: true,
        now,
      });
      assert.equal(fo1.action, 'reroute', JSON.stringify(fo1));
      if (fo1.action !== 'reroute') return;
      assert.equal(fo1.nextRoute.providerInstanceId, 'prov-b');
      assert.equal(fo1.blockedPoolId, 'pool_sub_a');
      assert.equal(fo1.runStatus, 'REPLAN');
      assert.equal(fo1.preservedCheckpoint.reason, 'quota-failover-reroute');

      // REPLAN → PLANNED → RESERVED → RUNNING に進めて、別タスクで Pool B も枯渇させる（同一失敗リトライ上限と切り分けて枯渇 PAUSED を検証）
      for (const s of ['PLANNED', 'RESERVED', 'RUNNING'] as const) controller.transitionRun(run.runId, s);
      const taskB = controller.createTask({ runId: run.runId, objective: 'failover e2e pool B' });
      const launchB = await controller.dispatchTaskAttempt({
        runId: run.runId,
        taskId: taskB.taskId,
        idempotencyKey: 'fo-b',
        route: fo1.nextRoute,
        packet: mkPacket(taskB.taskId),
      });
      assert.equal(launchB.launched, true);
      if (!launchB.launched) return;

      const fo2 = await handleQuotaFailover({
        controller,
        storage,
        policy,
        quotaManager,
        refresher,
        quotaSources: sources,
        runId: run.runId,
        taskId: taskB.taskId,
        attemptId: launchB.attempt.attemptId,
        catalogVersion: 'catalog-e2e',
        routerTask: ROUTER_TASK,
        routes,
        plans,
        affectedPoolId: 'pool_sub_b',
        signal: { errorCode: 'rate_limit_exceeded', rateLimitResetAt: iso(3600), message: 'usage limit reached' },
        externalTerminationConfirmed: true,
        now,
      });
      assert.equal(fo2.action, 'paused');
      if (fo2.action !== 'paused') return;
      assert.equal(fo2.reason, 'NO_SAFE_SUBSCRIPTION_POOL');
      assert.equal(fo2.runStatus, 'PAUSED');

      // (b) affectedPoolId === null（ルート単体除外）でも表示用 routeId 展開で同一ルートを除外し別ルートへ切替
      const run2 = controller.createRun({ modifier: 'default' });
      for (const s of ['ANALYZED', 'PLANNED', 'RESERVED', 'RUNNING'] as const) controller.transitionRun(run2.runId, s);
      const task2 = controller.createTask({ runId: run2.runId, objective: 'route-only exclusion' });
      const routeShared1 = mkRoute('prov-s', 'model-s1', 'pool_shared', undefined, 95);
      const routeShared2 = mkRoute('prov-s', 'model-s2', 'pool_shared', undefined, 80);
      quotaManager.ingestSnapshot(mkSnapshot('pool_shared', 85));
      const launchS1 = await controller.dispatchTaskAttempt({
        runId: run2.runId,
        taskId: task2.taskId,
        idempotencyKey: 'fo-s1',
        route: keyOf(routeShared1),
        packet: mkPacket(task2.taskId),
      });
      assert.equal(launchS1.launched, true);
      if (!launchS1.launched) return;

      const foRouteOnly = await handleQuotaFailover({
        controller,
        storage,
        policy,
        quotaManager,
        runId: run2.runId,
        taskId: task2.taskId,
        attemptId: launchS1.attempt.attemptId,
        catalogVersion: 'catalog-e2e',
        routerTask: ROUTER_TASK,
        routes: [routeShared1, routeShared2],
        plans: [mkPlan('p-s1', routeShared1), mkPlan('p-s2', routeShared2)],
        affectedPoolId: null,
        signal: { errorCode: 'rate_limit_exceeded', rateLimitResetAt: iso(3600), message: 'model scoped quota limit' },
        externalTerminationConfirmed: true,
        now,
      });
      assert.equal(foRouteOnly.action, 'reroute', JSON.stringify(foRouteOnly));
      if (foRouteOnly.action !== 'reroute') return;
      assert.equal(foRouteOnly.nextRoute.modelId, 'model-s2');

      // (c) 再選定後の予算超過（run.replanCount が既に 2 で次回の REPLAN が上限 2 を超える）は retry_limit_exceeded を返す
      const run3 = controller.createRun({ modifier: 'default' });
      for (const s of ['ANALYZED', 'PLANNED', 'RESERVED', 'RUNNING', 'REPLAN', 'PLANNED', 'RESERVED', 'RUNNING', 'REPLAN', 'PLANNED', 'RESERVED', 'RUNNING'] as const) {
        controller.transitionRun(run3.runId, s);
      }
      assert.equal(storage.runs.get(run3.runId)?.replanCount, 2);
      const task3 = controller.createTask({ runId: run3.runId, objective: 'tight replan' });
      const launch3 = await controller.dispatchTaskAttempt({
        runId: run3.runId,
        taskId: task3.taskId,
        idempotencyKey: 'fo-tight',
        route: keyOf(routeShared1),
        packet: mkPacket(task3.taskId),
      });
      assert.equal(launch3.launched, true);
      if (!launch3.launched) return;

      const foLimit = await handleQuotaFailover({
        controller,
        storage,
        policy,
        quotaManager,
        runId: run3.runId,
        taskId: task3.taskId,
        attemptId: launch3.attempt.attemptId,
        catalogVersion: 'catalog-e2e',
        routerTask: ROUTER_TASK,
        routes: [routeShared1, routeShared2],
        plans: [mkPlan('p-s1', routeShared1), mkPlan('p-s2', routeShared2)],
        affectedPoolId: null,
        signal: { errorCode: 'rate_limit_exceeded', rateLimitResetAt: iso(3600), message: 'rate limit' },
        externalTerminationConfirmed: true,
        now,
      });
      assert.equal(foLimit.action, 'retry_limit_exceeded');
      assert.equal(foLimit.runStatus, 'PAUSED');
      assert.equal(foLimit.preservedCheckpoint.reason, 'failover-retry-limit-exceeded');
    } finally {
      storage.close();
    }
  });

  // -------------------------------------------------------------------------
  // 4. 再委譲違反の事後監査 + 親モデル切替 + 再起動復旧 + 実ファイル SQLite/WAL 秘密値非残留
  // -------------------------------------------------------------------------

  it('再委譲違反停止・親モデル切替・再起動二重起動ゼロを通し、実ファイル SQLite と live -wal に生秘密値が残留しない', async () => {
    const dbDir = makeTempDir('ao010 wal db');
    const dbPath = join(dbDir, 'mochiya-ao010.sqlite');
    const secrets = [
      'SYNTH_BEARER_AO010_SECRET_001',
      'SYNTH_BASIC_AO010_SECRET_002',
      'SYNTH_TOKEN_AO010_SECRET_003',
    ];

    const storage = new SqliteStorage({ dbPath });
    try {
      const controller = new ControllerCore({ storage, policy, now, runner: new SimpleRunner() });

      // (a) DAG 内で子エージェントが再委譲違反 + 秘密値を含むイベントを出したら即停止
      const runAudit = controller.createRun({ modifier: 'default' });
      controller.transitionRun(runAudit.runId, 'ANALYZED');
      controller.transitionRun(runAudit.runId, 'PLANNED');
      const task1 = controller.createTask({ runId: runAudit.runId, objective: 'step 1' });
      const task2 = controller.createTask({ runId: runAudit.runId, objective: 'step 2' });
      let step2Ran = false;

      const dag = new AutonomousDagRunner({
        controller,
        storage,
        policy,
        now,
        executor: {
          execute: async (step) => {
            if (step.stepId === 's2') step2Ran = true;
            return { status: 'succeeded' };
          },
        },
        delegationAudit: {
          audit: async ({ runId, step }) => {
            const res = auditChildDelegation({
              runId,
              taskId: step.taskId,
              attemptId: 'att-bad-child',
              childThreadId: 'thr-bad-child',
              events: [
                { kind: 'tool_call', name: 'mcp__t3-code__delegate_task' },
                { kind: 'subagent', name: `sub token=${secrets[2]} Authorization: Bearer ${secrets[0]}` },
              ],
              controller,
              storage,
            });
            return { violated: res.violated, violations: res.violations };
          },
        },
        qualityGate: {
          evaluate: async () => ({ passed: true, reasons: [] }),
        },
      });
      const dagRes = await dag.run({
        runId: runAudit.runId,
        mode: 'C',
        steps: [
          {
            stepId: 's1',
            taskId: task1.taskId,
            dependsOn: [],
            route: { providerInstanceId: 'prov-a', modelId: 'model-a', reasoningEffort: 'high' },
          },
          {
            stepId: 's2',
            taskId: task2.taskId,
            dependsOn: ['s1'],
            route: { providerInstanceId: 'prov-a', modelId: 'model-a', reasoningEffort: 'high' },
          },
        ],
      });
      assert.equal(dagRes.status, 'paused');
      assert.equal(dagRes.reason, 'DELEGATION_AUDIT_VIOLATION');
      assert.equal(dagRes.runStatus, 'PAUSED');
      assert.equal(step2Ran, false);
      assert.ok(storage.approvals.listByRun(runAudit.runId).some((a) => a.gate === 'G-OPERATE' && a.status === 'pending'));

      // (b) 外部 Controller 主導の親モデル切替（非アイドル拒否 → アイドル成功）
      const runParent = controller.createRun({ modifier: 'default' });
      for (const s of ['ANALYZED', 'PLANNED', 'RESERVED', 'RUNNING'] as const) controller.transitionRun(runParent.runId, s);
      let state: ParentThreadState = {
        status: 'running',
        activeRunId: 'active-run-1',
        pendingRequestCount: 0,
        runtimeMode: 'approval-required',
        providerInstanceId: 'prov-a',
        model: 'model-a',
      };
      const calls: string[] = [];
      const targetRoute: RouteKey = { providerInstanceId: 'prov-b', modelId: 'model-b', reasoningEffort: 'high' };
      const threadControl: ParentThreadControlPort = {
        show: async () => {
          calls.push('show');
          return { ...state };
        },
        configure: async (_tid, input) => {
          calls.push('configure');
          state = { ...state, providerInstanceId: input.route.providerInstanceId, model: input.route.modelId };
          return { routeMatched: true };
        },
        send: async (_tid, input) => {
          calls.push('send');
          return { status: 'completed', routeMatched: true, observedRoute: input.route };
        },
      };
      const handoff: Handoff = {
        decisions: [`decided Basic ${secrets[1]}`],
        changedFiles: ['src/core/orchestrator/dag-runner.ts'],
        testResults: [{ command: 'npm test', result: 'pass' }],
        unresolved: ['none'],
      };

      const rejectedBusy = await switchParentModel({
        controller,
        storage,
        policy,
        threadControl,
        runId: runParent.runId,
        threadId: 'thr-parent',
        targetRoute,
        providerOptions: { effort: 'high' },
        handoff,
        objective: 'continue safely',
      });
      assert.equal(rejectedBusy.ok, false);
      if (!rejectedBusy.ok) assert.equal(rejectedBusy.reason, 'THREAD_NOT_IDLE');
      assert.deepEqual(calls, ['show']);

      state = { ...state, status: 'idle', activeRunId: null };
      const switched = await switchParentModel({
        controller,
        storage,
        policy,
        threadControl,
        runId: runParent.runId,
        threadId: 'thr-parent',
        targetRoute,
        providerOptions: { effort: 'high' },
        handoff,
        objective: `continue safely Authorization: Bearer ${secrets[0]}`,
      });
      assert.equal(switched.ok, true, JSON.stringify(switched));
      assert.deepEqual(calls, ['show', 'show', 'configure', 'send']);

      // (c) 再起動復旧: dispatch 済み未完了 attempt を持つ状態で再起動し、二重起動ゼロ（relaunched === 0）
      const taskRec = controller.createTask({ runId: runParent.runId, objective: 'recover me' });
      const launched = await controller.dispatchTaskAttempt({
        runId: runParent.runId,
        taskId: taskRec.taskId,
        idempotencyKey: `idem-${secrets[0]}`,
        route: targetRoute,
        packet: mkPacket(taskRec.taskId),
      });
      assert.equal(launched.launched, true);
      if (launched.launched) assert.equal(launched.attempt.status, 'RUNNING');

      // live -wal / -shm と全テーブルのスキャン（close 前＝WAL がアクティブな状態でも秘密値ゼロ）
      for (const file of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
        if (!existsSync(file)) continue;
        const raw = readFileSync(file).toString('latin1');
        for (const sec of secrets) {
          assert.equal(raw.includes(sec), false, `raw secret leaked into ${file}`);
        }
      }
    } finally {
      storage.close();
    }

    // 再起動シミュレーション（新しい SqliteStorage + AutonomousDagRunner）
    const reopened = new SqliteStorage({ dbPath });
    try {
      const restartRunner = new SimpleRunner();
      const controller2 = new ControllerCore({ storage: reopened, policy, now, runner: restartRunner });
      const dag2 = new AutonomousDagRunner({
        controller: controller2,
        storage: reopened,
        policy,
        now,
        executor: { execute: async () => ({ status: 'succeeded' }) },
        delegationAudit: { audit: async () => ({ violated: false, violations: [] }) },
        qualityGate: { evaluate: async () => ({ passed: true, reasons: [] }) },
      });
      const report = await dag2.recoverOnRestart();
      assert.equal(report.relaunched, 0);
      assert.equal(restartRunner.launches.length, 0);

      // 終了後も DB/WAL に生秘密値が一切無いこと
      for (const file of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
        if (!existsSync(file)) continue;
        const raw = readFileSync(file).toString('latin1');
        for (const sec of secrets) {
          assert.equal(raw.includes(sec), false, `raw secret leaked after restart into ${file}`);
        }
      }
    } finally {
      reopened.close();
    }
  });
});
