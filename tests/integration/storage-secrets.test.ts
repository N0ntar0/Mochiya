/**
 * AO-007 Wave 2: 全永続テーブルの秘密値非残留テスト（Phase 0 HIGH-6 / Phase 1 H1–H3）
 *
 * 7 つのドメインテーブル（runs / tasks / attempts / dispatch_intents / decisions / checkpoints / approvals）の
 * すべてに 1 行以上の実データを入れ、すべての書込み経路へ書込み経路ごとに異なる合成秘密値を注入する。
 * その後、全テーブルの全行と DB ファイル（WAL を含む）の生バイトに、合成秘密値が 1 つも残っていないことを検証する。
 *
 * 秘密値はすべて合成（実在の資格情報ではない）。実 LLM・プロバイダー認証は使わない。
 * 実行: node --test tests/integration/storage-secrets.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadPolicyConfig } from '../../src/core/config/loader.ts';
import type { AgentLaunchRequest, AgentLaunchResult, AgentLookupResult, AgentRunner } from '../../src/core/contracts/ports.ts';
import type {
  ApprovalRecord,
  AttemptRecord,
  CheckpointRecord,
  DecisionRecord,
  DispatchIntentRecord,
  PolicyConfig,
  RouteKey,
  RunRecord,
  TaskAnalysis,
  TaskPacket,
  TaskRecord,
} from '../../src/core/contracts/schemas.ts';
import { ControllerCore } from '../../src/core/controller.ts';
import { level5 } from '../../src/core/mode-planner/planner.ts';
import { hashIdempotencyKey } from '../../src/core/redaction/redact.ts';
import { DOMAIN_TABLES, SqliteStorage, StorageValidationError } from '../../src/storage/index.ts';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const policy: PolicyConfig = loadPolicyConfig(join(repoRoot, 'config', 'policies.yaml'));
const NOW = '2026-12-18T00:00:00.000Z';

const tempDir = mkdtempSync(join(tmpdir(), 'mochiya ao007 secrets '));
after(() => rmSync(tempDir, { recursive: true, force: true }));

// ---------------------------------------------------------------------------
// 合成秘密値
// ---------------------------------------------------------------------------

/** 書込み経路ごとに異なる合成秘密値。すべて非残留を検証する。 */
const ALL_SECRETS: string[] = [];

function secretsFor(tag: string) {
  const s = {
    bearerHeader: `synthBearerHdr${tag}`,
    bearerQuoted: `synthBearerQuoted${tag}`,
    bearerMultiA: `synthBearerMultiA${tag}`,
    bearerMultiB: `synthBearerMultiB${tag}`,
    basic: `c3ludGhCYXNpYz${tag}`,
    token: `synthTokenVal${tag}`,
    cookieA: `synthCookieA${tag}`,
    cookieB: `synthCookieB${tag}`,
    setCookie: `synthSetCookie${tag}`,
    clientSecret: `synthClientSecret${tag}`,
    proxyAuth: `synthProxyAuth${tag}`,
    xApiKey: `synthXApiKey${tag}`,
    password: `synthPassword${tag}`,
    jwt: `eyJhbGciOiJIUzI1NiJ9.eyJzdWIi${tag}.c3ludGhKd3Rz${tag}`,
    skAnt: `sk-ant-api03-synth${tag}abcdef012345`,
    ghp: `ghp_synth${tag}0123456789ABCDEFabcd`,
    pemBody: `MIIEsynthPemBody${tag}`,
    email: `synth.${tag}@example.com`,
    linuxUser: `synthlinux${tag}`,
    macUser: `synthmac${tag}`,
    winUser: `synthwin${tag}`,
    wslUser: `synthwsl${tag}`,
    uuid: randomUUID(),
  };
  ALL_SECRETS.push(...Object.values(s));
  return s;
}

/** 1 つの書込み経路に入れる自由文（引用符・複数行・複数 Cookie・複合キー・既知形式・個人パスを含む）。 */
function blob(tag: string): string {
  const s = secretsFor(tag);
  return [
    `Authorization: Bearer ${s.bearerHeader}`,
    `quoted value is Bearer "${s.bearerQuoted}" end`,
    `Authorization: Bearer ${s.bearerMultiA}`,
    `  ${s.bearerMultiB}`,
    `Proxy-Authorization: Basic ${s.basic}`,
    `then Token ${s.token} was used`,
    `Cookie: sid=${s.cookieA}; pref=${s.cookieB}`,
    `Set-Cookie: session=${s.setCookie}; Path=/; HttpOnly`,
    `request failed: client_secret=${s.clientSecret}&grant_type=x`,
    `{"Proxy-Authorization": "${s.proxyAuth}"}`,
    `X-ApiKey: ${s.xApiKey}`,
    `config password='${s.password}'`,
    `jwt ${s.jwt}`,
    `keys ${s.skAnt} and ${s.ghp}`,
    '-----BEGIN PRIVATE KEY-----',
    s.pemBody,
    '-----END PRIVATE KEY-----',
    `contact ${s.email}`,
    `paths /home/${s.linuxUser}/repo /Users/${s.macUser}/repo C:\\Users\\${s.winUser}\\repo /mnt/c/Users/${s.wslUser}/repo`,
    `id ${s.uuid}`,
  ].join('\n');
}

/** 許可リスト外のプロパティ（生 stderr・エラーオブジェクト）として渡し、列に到達しないことを確認する値。 */
function stderrSecret(tag: string): string {
  const value = `synthRawStderrOnly${tag}`;
  ALL_SECRETS.push(value);
  return value;
}

function withUnlisted<T extends object>(record: T, tag: string): T {
  const extra = stderrSecret(tag);
  return Object.assign({}, record, { stderr: `fatal: ${extra}`, error: new Error(extra), rawOutput: { stderr: extra } });
}

// ---------------------------------------------------------------------------
// モック
// ---------------------------------------------------------------------------

class SecretEchoRunner implements AgentRunner {
  readonly launches: AgentLaunchRequest[] = [];
  throwNext = false;
  externalRunId = '';

  launch(request: AgentLaunchRequest): Promise<AgentLaunchResult> {
    this.launches.push(request);
    if (this.throwNext) {
      this.throwNext = false;
      const err = Object.assign(new Error(blob('launcherr')), { stderr: stderrSecret('launchstderr') });
      return Promise.reject(err);
    }
    return Promise.resolve({ externalRunId: this.externalRunId, observedRoute: request.route, startedAt: NOW });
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

function analysis(taskId: string): TaskAnalysis {
  return {
    schemaVersion: 1,
    taskId,
    objective: 'sample objective',
    kind: 'feature',
    complexity: { score: level5(1), rationale: 'r', confidence: 'high' },
    implementationLoad: { score: level5(1), rationale: 'r', confidence: 'high' },
    risk: { level: 'normal', floorReasons: [] },
    scope: { repo: 'sample', allowedPaths: ['src/a'], readOnlyPaths: [], excludedPaths: [], dependencies: [], outOfScope: [] },
    separability: { level: 'none' },
    ambiguity: { level: 'low', openQuestions: [] },
    requiredCapabilities: [],
    acceptanceCriteria: ['tests pass'],
    estimatedDemand: {
      entries: [
        { poolId: 'pool-a', role: 'parent-analysis', unit: 'window-percent', low: 0.1, high: 0.5, uncertainty: 'low', basis: 'heuristic' },
      ],
      totalUpperByPool: { 'pool-a': 1 },
    },
    assumptions: [],
    analysis: { method: 'parent-ai', stage: 'S0', analyzedAt: NOW },
  };
}

const ROUTE: RouteKey = { providerInstanceId: 'provider-a', modelId: 'model-a', reasoningEffort: 'high' };

// ---------------------------------------------------------------------------
// テスト
// ---------------------------------------------------------------------------

describe('全永続テーブルの秘密値非残留（ホワイトリスト保存 + 伏せ字化 + 冪等キーのハッシュ化）', async () => {
  const dbPath = join(tempDir, 'secrets state.sqlite');
  const storage = new SqliteStorage({ dbPath });
  const runner = new SecretEchoRunner();
  const controller = new ControllerCore({ storage, policy, runner, now: () => new Date(NOW) });
  const rawIdempotencyKeys: string[] = [];

  // --- runs ---------------------------------------------------------------
  const run = controller.createRun({ modifier: 'default', summary: blob('runsummary'), catalogVersion: blob('runcatalog') });
  const directRun: RunRecord = {
    runId: 'run-direct',
    status: 'RECEIVED',
    modifier: 'review',
    mode: null,
    policyVersion: 1,
    catalogVersion: blob('runcatalog2'),
    replanCount: 0,
    summary: blob('runsummary2'),
    createdAt: NOW,
    updatedAt: NOW,
  };
  storage.runs.insert(withUnlisted(directRun, 'run'));

  // --- tasks --------------------------------------------------------------
  const task = controller.createTask({ runId: run.runId, objective: blob('taskobjective') });
  storage.tasks.update(task.taskId, withUnlisted({ objective: blob('taskupdate'), updatedAt: NOW }, 'taskpatch'));
  const directTask: TaskRecord = {
    taskId: 'task-direct',
    runId: run.runId,
    unitId: 'u1',
    objective: blob('taskobjective2'),
    status: 'PENDING',
    createdAt: NOW,
    updatedAt: NOW,
  };
  storage.tasks.insert(withUnlisted(directTask, 'task'));

  // --- attempts / dispatch_intents（Controller 経由）------------------------
  const idemKey1 = `idem-1 Authorization: Bearer synthIdemSecretOne ${randomUUID()}`;
  rawIdempotencyKeys.push(idemKey1, 'synthIdemSecretOne');
  runner.externalRunId = blob('externalrun');
  const first = await controller.dispatchTaskAttempt({
    runId: run.runId,
    taskId: task.taskId,
    idempotencyKey: idemKey1,
    route: ROUTE,
    routeId: blob('routeid'),
    packet: packet(task.taskId),
  });
  assert.equal(first.launched, true);
  if (!first.launched) throw new Error('not launched');
  const failure = controller.classifyAndRecordFailure(task.taskId, first.attempt.attemptId, {
    errorCode: 'test_failure',
    message: blob('failuremessage'),
    rateLimitResetAt: blob('resetat'),
  });

  // 応答喪失: 例外メッセージ・stderr は永続化しない
  const idemKey2 = `idem-2 password='synthIdemSecretTwo'`;
  rawIdempotencyKeys.push(idemKey2, 'synthIdemSecretTwo');
  runner.throwNext = true;
  const lost = await controller.dispatchTaskAttempt({
    runId: run.runId,
    taskId: task.taskId,
    idempotencyKey: idemKey2,
    route: ROUTE,
    routeId: blob('routeid2'),
    packet: packet(task.taskId),
  });

  // 直接書込み（許可リスト外プロパティ付き・生の冪等キー）
  const directAttempt: AttemptRecord = {
    attemptId: 'attempt-direct',
    runId: run.runId,
    taskId: 'task-direct',
    ordinal: 1,
    routeId: blob('attemptroute'),
    status: 'FAILED',
    reservationStatus: 'released',
    failureKind: 'unknown',
    internalRetryCount: 1,
    startedAt: NOW,
    endedAt: NOW,
  };
  storage.attempts.insert(withUnlisted(directAttempt, 'attempt'));
  storage.attempts.update('attempt-direct', withUnlisted({ routeId: blob('attemptroute2') }, 'attemptpatch'));
  const idemKey3 = `client_secret=synthIdemSecretThree`;
  rawIdempotencyKeys.push(idemKey3, 'synthIdemSecretThree');
  const directIntent: DispatchIntentRecord = {
    intentId: 'intent-direct',
    // 型の上ではハッシュだが、生の秘密キーを渡してもハッシュしか保存されないことを確認する
    idempotencyKeyHash: idemKey3,
    runId: run.runId,
    taskId: 'task-direct',
    attemptId: 'attempt-direct',
    routeId: blob('intentroute'),
    status: 'RECONCILED_FAILED',
    externalRunId: blob('intentexternal'),
    createdAt: NOW,
    updatedAt: NOW,
  };
  storage.dispatchIntents.insert(withUnlisted(directIntent, 'intent'));

  // --- decisions ------------------------------------------------------------
  const dry = controller.planDryRun({
    runId: run.runId,
    plannerInput: { analysis: analysis('task-dry'), environment: {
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
    }, modifier: 'default', quotaHeadroomOk: true },
    summary: blob('drysummary'),
    catalogVersion: blob('drycatalog'),
    recordCheckpoint: true,
  });
  const directDecision: DecisionRecord = {
    decisionId: 'decision-direct',
    runId: run.runId,
    taskId: task.taskId,
    attemptId: null,
    decidedAt: NOW,
    policyVersion: 1,
    catalogVersion: blob('deccatalog'),
    weightPreset: 'balanced',
    snapshotIds: [blob('decsnapshot')],
    planEpochs: { [`pool ${secretsFor('decepochkey').email}`]: 1 },
    requested: withUnlisted({ routeId: blob('decrequested'), source: 'user' as const }, 'decrequested'),
    selected: { planId: blob('decplan'), routeIds: [blob('decroutes')], score: 50 },
    executed: withUnlisted({ routeId: blob('decexecuted'), observedVia: blob('decobserved') }, 'decexecuted'),
    billingPath: withUnlisted(
      { class: 'subscription-verified' as const, verification: 'verified' as const, evidence: [blob('decevidence')] },
      'decbilling',
    ),
    candidates: [withUnlisted({ planId: blob('deccandidate'), score: 10, components: { suitability: 1, password: 2 } }, 'deccand')],
    exclusions: [withUnlisted({ routeId: blob('decexclroute'), filter: 'HF-1' as const, reason: blob('decexclreason') }, 'decexcl')],
    outcome: 'selected',
    summary: blob('decsummary'),
  };
  storage.decisions.insert(withUnlisted(directDecision, 'decision'));

  // --- checkpoints --------------------------------------------------------
  controller.recordCheckpoint({ runId: run.runId, taskId: task.taskId, reason: blob('cpreason'), summary: blob('cpsummary') });
  const directCheckpoint: CheckpointRecord = {
    checkpointId: 'checkpoint-direct',
    runId: run.runId,
    taskId: null,
    reason: blob('cpreason2'),
    fromMode: 'A',
    toMode: 'B',
    summary: blob('cpsummary2'),
    createdAt: NOW,
  };
  storage.checkpoints.insert(withUnlisted(directCheckpoint, 'checkpoint'));

  // --- approvals ----------------------------------------------------------
  const approval = controller.requestApproval({ runId: run.runId, gate: 'G-OPERATE', note: blob('approvalnote') });
  controller.decideApproval(approval.approvalId, 'approved', blob('approvaldecide'));
  const directApproval: ApprovalRecord = {
    approvalId: 'approval-direct',
    runId: run.runId,
    gate: 'G-RESULT',
    status: 'pending',
    requestedAt: NOW,
    decidedAt: null,
    note: blob('approvalnote2'),
  };
  storage.approvals.insert(withUnlisted(directApproval, 'approval'));
  storage.approvals.decide('approval-direct', 'rejected', NOW, blob('approvaldecide2'));

  it('Controller の応答喪失は UNKNOWN_OUTCOME だけを記録し、呼び出し元へ返すエラーも伏せ字化済み', () => {
    assert.equal(lost.launched, false);
    if (lost.launched) throw new Error('unexpected');
    assert.equal(lost.reason, 'LAUNCH_OUTCOME_UNKNOWN');
    if (lost.reason !== 'LAUNCH_OUTCOME_UNKNOWN') throw new Error('unexpected');
    const shown = JSON.stringify(lost.error);
    for (const secret of ALL_SECRETS) assert.ok(!shown.includes(secret), `error leaks ${secret}`);
    assert.equal(failure.classification.kind, 'code_test_failure');
    assert.ok(!JSON.stringify(failure).includes('synthBearerHdrfailuremessage'));
  });

  it('秘密値を含む識別子は保存せずに拒否し、例外メッセージにも値を含めない', () => {
    const secretId = 'run:sk-ant-api03-synthIdRejected0123456789';
    ALL_SECRETS.push('synthIdRejected0123456789');
    const bad = { ...directRun, runId: secretId };
    assert.throws(
      () => storage.runs.insert(bad),
      (error: unknown) => error instanceof StorageValidationError && !error.message.includes('synthIdRejected'),
    );
    const uuidId = randomUUID();
    ALL_SECRETS.push(uuidId);
    assert.throws(() => storage.checkpoints.insert({ ...directCheckpoint, checkpointId: uuidId }), StorageValidationError);
    assert.equal(storage.runs.get(secretId), null);
  });

  it('冪等キーはハッシュで保存され、生キーでも完全一致で照合できる', async () => {
    for (const key of [idemKey1, idemKey2, idemKey3]) {
      const intent = storage.dispatchIntents.getByIdempotencyKeyHash(key);
      assert.ok(intent, 'raw key lookup');
      assert.equal(intent.idempotencyKeyHash, hashIdempotencyKey(key));
      assert.match(intent.idempotencyKeyHash, /^idk_[0-9a-f]{32}$/);
      assert.deepEqual(storage.dispatchIntents.getByIdempotencyKeyHash(hashIdempotencyKey(key)), intent);
    }
    assert.equal(storage.dispatchIntents.getByIdempotencyKeyHash(`${idemKey1}x`), null, '1 文字違いは一致しない');
    const replay = await controller.dispatchTaskAttempt({
      runId: run.runId,
      taskId: task.taskId,
      idempotencyKey: idemKey1,
      route: ROUTE,
      packet: packet(task.taskId),
    });
    assert.equal(replay.launched, false);
    if (replay.launched) throw new Error('unexpected');
    assert.equal(replay.reason, 'IDEMPOTENCY_KEY_EXISTS');
    // launch へも生キーではなくハッシュだけを渡す
    for (const req of runner.launches) assert.match(req.idempotencyKeyHash, /^idk_[0-9a-f]{32}$/);
  });

  it('7 つのドメインテーブルすべてに 1 行以上の実データがあり、合成秘密値が 1 つも残らない', () => {
    const tables = storage.inspectPersistedTablesForTest();
    assert.deepEqual(Object.keys(tables).sort(), [...DOMAIN_TABLES].sort());
    for (const table of DOMAIN_TABLES) {
      const rows = tables[table];
      assert.ok(rows.length >= 1, `${table} must have at least one row (got ${rows.length})`);
      for (const row of rows) {
        assert.ok(!('stderr' in row), `${table} must not have a stderr column`);
        const dumped = JSON.stringify(row);
        for (const secret of [...ALL_SECRETS, ...rawIdempotencyKeys]) {
          assert.ok(!dumped.includes(secret), `${table} leaks ${JSON.stringify(secret)}: ${dumped}`);
        }
      }
    }
    // 伏せ字化しても文脈は残る（過剰な削除で記録が空にならない）
    const runRow = tables.runs.find((r) => r['run_id'] === run.runId);
    assert.match(String(runRow?.['summary']), /\[REDACTED/);
    assert.match(String(runRow?.['summary']), /quoted value is Bearer/);
    assert.equal(tables.approvals.find((r) => r['approval_id'] === 'approval-direct')?.['status'], 'rejected');
    assert.ok(dry.checkpoint !== null);
  });

  it('読み出したレコード（決定ログの JSON 列を含む）にも許可リスト外のプロパティが無い', () => {
    const decision = storage.decisions.get('decision-direct');
    assert.ok(decision);
    const json = JSON.stringify(decision);
    assert.ok(!json.includes('stderr') && !json.includes('rawOutput'), json);
    assert.deepEqual(Object.keys(decision.requested).sort(), ['routeId', 'source']);
    assert.deepEqual(Object.keys(decision.billingPath).sort(), ['class', 'evidence', 'verification']);
    assert.deepEqual(Object.keys(storage.runs.get('run-direct') ?? {}).sort(), Object.keys(directRun).sort());
  });

  it('DB ファイル（WAL を含む）の生バイトにも合成秘密値が無い', () => {
    storage.close();
    const files = [dbPath, `${dbPath}-wal`, `${dbPath}-shm`].filter((f) => existsSync(f));
    assert.ok(files.length >= 1);
    for (const file of files) {
      const bytes = readFileSync(file).toString('latin1');
      for (const secret of [...ALL_SECRETS, ...rawIdempotencyKeys]) {
        assert.ok(!bytes.includes(secret), `${file.endsWith('-wal') ? 'WAL' : 'DB'} file leaks ${JSON.stringify(secret)}`);
      }
    }
  });
});
