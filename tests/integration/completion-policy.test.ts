/**
 * AO-025 統合テスト: 完遂ポリシー（run-to-completion）の保留と継続 × 実ファイル SQLite の秘密値非残留。
 *
 * - 入力待ち（INPUT_REQUIRED）で保留したステップ・依存先を含む実行の後、全永続テーブル（schema の DOMAIN_TABLES すべて）と
 *   DB / WAL の生バイトに、失敗シグナル・ステップ ID・タスク目的へ混ぜた合成秘密値が残らない。
 * - 保留一覧（返却値）と、保留で書いた固定ラベルのチェックポイントにも残らない。
 *
 * 実 LLM 呼出し・プロバイダー認証・契約使用量は一切使用しない（モックと一時 DB のみ）。
 * 実行: node --test tests/integration/completion-policy.test.ts
 */
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadPolicyConfig } from '../../src/core/config/loader.ts';
import type { AgentLaunchRequest, AgentLaunchResult, AgentLookupResult, AgentRunner } from '../../src/core/contracts/ports.ts';
import type { PolicyConfig, RouteKey, TaskPacket } from '../../src/core/contracts/schemas.ts';
import { ControllerCore } from '../../src/core/controller.ts';
import { AutonomousDagRunner } from '../../src/core/orchestrator/index.ts';
import type { DagStep, StepExecutionContext, StepExecutionOutcome } from '../../src/core/orchestrator/index.ts';
import { DOMAIN_TABLES, SqliteStorage } from '../../src/storage/index.ts';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const policy: PolicyConfig = loadPolicyConfig(join(repoRoot, 'config', 'policies.yaml'));
const NOW = '2026-12-18T00:00:00.000Z';
const tempDir = mkdtempSync(join(tmpdir(), 'mochiya ao025 deferral '));
after(() => rmSync(tempDir, { recursive: true, force: true }));

// 合成秘密値（実在の値ではない）
const SECRET_SIGNAL = 'synthDeferSignalSecret0123456789';
const SECRET_STEP_VALUE = 'synthDeferStepIdSecret0123456789';
const SECRET_STEP_ID = `step-Authorization: Bearer ${SECRET_STEP_VALUE}`;
const SECRET_OBJECTIVE = 'synthDeferObjectiveSecret0123456789';
const ALL_SECRETS = [SECRET_SIGNAL, SECRET_STEP_VALUE, SECRET_OBJECTIVE];

const ROUTE: RouteKey = { providerInstanceId: 'prov-a', modelId: 'model-a', reasoningEffort: 'medium' };

class QuietRunner implements AgentRunner {
  launch(request: AgentLaunchRequest): Promise<AgentLaunchResult> {
    return Promise.resolve({ externalRunId: 'ext-1', observedRoute: request.route, startedAt: NOW });
  }
  lookup(): Promise<AgentLookupResult> {
    return Promise.resolve({ found: false, externalRunId: null, state: 'unknown', observedRoute: null });
  }
  cancel(): Promise<void> {
    return Promise.resolve();
  }
}

function packet(taskId: string): TaskPacket {
  return {
    schemaVersion: 1,
    taskId,
    objective: 'sample objective',
    baseCommit: 'abc1234',
    allowedPaths: ['src/a'],
    readOnlyPaths: [],
    excludedPaths: [],
    constraints: [],
    acceptanceCriteria: ['tests pass'],
    requiredChecks: [],
    dependencies: [],
    permissions: { delegate: false, deploy: false, push: false },
    handoff: { decisions: [], changedFiles: [], testResults: [], unresolved: [] },
  };
}

describe('AO-025: 保留（deferred）の永続化と秘密値非残留', async () => {
  const dbPath = join(tempDir, 'deferral state.sqlite');
  const storage = new SqliteStorage({ dbPath, writerLease: {} });
  const controller = new ControllerCore({ storage, policy, runner: new QuietRunner(), now: () => new Date(NOW) });
  const run = controller.createRun({ modifier: 'default' });
  controller.transitionRun(run.runId, 'ANALYZED');
  controller.transitionRun(run.runId, 'PLANNED');

  const task = (objective: string): string => controller.createTask({ runId: run.runId, objective }).taskId;
  const steps: DagStep[] = [
    { stepId: 'ok-1', taskId: task('independent work'), dependsOn: [] },
    { stepId: SECRET_STEP_ID, taskId: task(`needs input Authorization: Bearer ${SECRET_OBJECTIVE}`), dependsOn: ['ok-1'] },
    { stepId: 'blocked-1', taskId: task('depends on the deferred step'), dependsOn: [SECRET_STEP_ID] },
    { stepId: 'ok-2', taskId: task('another independent work'), dependsOn: [] },
  ];

  let keySeq = 0;
  const executor = {
    async execute(step: DagStep, _context: StepExecutionContext): Promise<StepExecutionOutcome> {
      if (step.stepId !== SECRET_STEP_ID) return { status: 'succeeded' };
      keySeq += 1;
      const dispatched = await controller.dispatchTaskAttempt({ runId: run.runId, taskId: step.taskId, idempotencyKey: `defer-key-${keySeq}`, route: ROUTE, packet: packet(step.taskId) });
      assert.equal(dispatched.launched, true);
      if (!dispatched.launched) throw new Error('not launched');
      return {
        status: 'failed',
        attemptId: dispatched.attempt.attemptId,
        signal: { status: 'needs-input', message: `permission needed Authorization: Bearer ${SECRET_SIGNAL}` },
        externalTerminationConfirmed: true,
      };
    },
  };
  const dag = new AutonomousDagRunner({
    controller,
    storage,
    policy,
    executor,
    qualityGate: { evaluate: () => Promise.reject(new Error('quality gate must not run while steps are deferred')) },
    delegationAudit: { audit: () => Promise.resolve({ violated: false, violations: [] }) },
    now: () => new Date(NOW),
  });
  const result = await dag.run({ runId: run.runId, mode: 'C', steps });

  it('保留つきで PAUSED になり、独立ステップは完了、保留ステップのステップ ID は伏せ字化される', () => {
    assert.equal(result.status, 'paused');
    assert.equal(result.reason, 'STEPS_DEFERRED', JSON.stringify(result));
    assert.equal(storage.runs.get(run.runId)?.status, 'PAUSED');
    assert.deepEqual([...result.completedStepIds].sort(), ['ok-1', 'ok-2']);
    assert.deepEqual(
      result.deferred?.map((d) => d.reason),
      ['INPUT_REQUIRED', 'BLOCKED_BY_DEFERRED'],
    );
    assert.equal(result.deferred?.[1]?.stepId, 'blocked-1');
    assert.match(result.deferred?.[0]?.stepId ?? '', /REDACTED/);
    assert.ok(storage.checkpoints.listByRun(run.runId).some((c) => c.reason === 'dag-paused:STEPS_DEFERRED'));
  });

  it('返却値と全ドメインテーブルのどの行にも合成秘密値が残らない', () => {
    // ステップ ID の値は返却値で伏せ字化される（タスク目的・失敗シグナルは永続化境界で伏せ字化される）
    const returned = JSON.stringify(result);
    for (const secret of [SECRET_SIGNAL, SECRET_STEP_VALUE]) assert.ok(!returned.includes(secret), `result leaks ${secret}`);

    const tables = storage.inspectPersistedTablesForTest();
    assert.deepEqual(Object.keys(tables).sort(), [...DOMAIN_TABLES].sort());
    for (const table of DOMAIN_TABLES) {
      for (const row of tables[table]) {
        const dumped = JSON.stringify(row);
        for (const secret of ALL_SECRETS) assert.ok(!dumped.includes(secret), `${table} leaks ${secret}: ${dumped}`);
      }
    }
    // 保留で書いた記録は存在し（過剰な削除で空になっていない）、固定ラベルと件数だけを持つ
    const deferralCheckpoint = tables.checkpoints.find((r) => r['reason'] === 'dag-paused:STEPS_DEFERRED');
    assert.match(String(deferralCheckpoint?.['summary']), /^STEPS_DEFERRED: deferred=2 \(INPUT_REQUIRED=1, BLOCKED_BY_DEFERRED=1\); completed=2; work preserved$/);
    assert.ok(tables.attempts.length >= 1);
  });

  it('close 前後の DB と WAL の生バイトにも合成秘密値が無い', () => {
    const scan = (file: string): void => {
      const raw = readFileSync(file);
      for (const bytes of [raw.toString('latin1'), raw.toString('utf8')]) {
        for (const secret of ALL_SECRETS) assert.ok(!bytes.includes(secret), `${file} leaks ${secret}`);
      }
    };
    scan(dbPath);
    if (existsSync(`${dbPath}-wal`)) scan(`${dbPath}-wal`);
    storage.close();
    scan(dbPath);
    for (const file of [`${dbPath}-wal`, `${dbPath}-shm`].filter((f) => existsSync(f))) scan(file);
  });
});
