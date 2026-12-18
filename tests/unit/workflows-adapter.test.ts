/**
 * AO-011 単体テスト: `workflows/lib/` の純粋ヘルパー（設定検証・Controller 呼び出し・出力の解釈・lease・signal 事前確認・ファンアウト緩和）
 * と、コアが Workflows に依存しないことの import 境界検査。
 *
 * - 実 T3 サーバー・実 LLM・実プロバイダー・ネットワークは使わない（偽の `ExecFn` と、実 CLI（`runCli`）へ注入した偽サービスだけ）。
 * - 出力の解釈（`interpretRun` 等）は、実 CLI の `--json` 出力を実際に生成して検証する（キー名の取り違えを検出するため）。
 *
 * 実行: node --test tests/unit/workflows-adapter.test.ts
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { runCli } from '../../src/cli/index.ts';
import type { CliRuntime, CliWriter } from '../../src/cli/index.ts';
import type { MochiyaToolResult } from '../../src/mcp/service.ts';
import { MAX_TASKS_PER_RUN, isSafeArgValue, parseControllerConfig } from '../../workflows/lib/config.ts';
import type { ControllerConfig } from '../../workflows/lib/config.ts';
import { UnsafeArgumentError, buildControllerArgs, callController, sanitizeDiagnostic } from '../../workflows/lib/controller.ts';
import type { ControllerOutcome } from '../../workflows/lib/controller.ts';
import {
  attemptFromStatus,
  buildReportInput,
  deriveControllerRunId,
  deriveIdempotencyKey,
  identifiersOf,
  interpretPlan,
  interpretReport,
  interpretRun,
  leaseKey,
  leasePrefix,
  markLeaseEnded,
  newLease,
  parseEvidence,
  parseGeneratedInput,
  planInputFor,
  withDerivedIds,
} from '../../workflows/lib/dispatch.ts';
import type { Lease } from '../../workflows/lib/dispatch.ts';
import type { ExecFn, ExecResult } from '../../workflows/lib/exec.ts';
import { fanoutConcurrency, mergeRetries, selectSequentialRetries } from '../../workflows/lib/fanout.ts';
import { decideSignal, guardedSignal, parseRunStatus } from '../../workflows/lib/signal-guard.ts';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const tempRoot = mkdtempSync(join(tmpdir(), 'mochiya ao011 wf '));
after(() => rmSync(tempRoot, { recursive: true, force: true }));
let seq = 0;
function tempDir(label: string): string {
  seq += 1;
  const dir = join(tempRoot, `${label} ${seq}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

const abs = (...parts: string[]): string => resolve(tempRoot, ...parts);
const VALID_CONFIG = {
  nodePath: abs('node'),
  cliPath: abs('cli', 'index.ts'),
  workDir: abs('work'),
  dbPath: abs('mochiya.db'),
};

function config(overrides: Partial<ControllerConfig> = {}): ControllerConfig {
  const parsed = parseControllerConfig(VALID_CONFIG);
  assert.equal(parsed.ok, true);
  if (!parsed.ok) throw new Error('unreachable');
  return { ...parsed.config, ...overrides };
}

function exec(result: Partial<ExecResult>): { fn: ExecFn; calls: Array<{ file: string; args: readonly string[]; timeoutMs: number; cwd: string | undefined }> } {
  const calls: Array<{ file: string; args: readonly string[]; timeoutMs: number; cwd: string | undefined }> = [];
  const fn: ExecFn = (file, args, options) => {
    calls.push({ file, args, timeoutMs: options.timeoutMs, cwd: options.cwd });
    return Promise.resolve({ exitCode: 0, stdout: '', stderr: '', timedOut: false, ...result });
  };
  return { fn, calls };
}

const outcome = (kind: ControllerOutcome['kind'], json: unknown = null, exitCode: number | null = kind === 'ok' ? 0 : 3): ControllerOutcome => ({ kind, exitCode, json, diagnostic: '' });

// ---------------------------------------------------------------------------
// 設定
// ---------------------------------------------------------------------------

describe('AO-011 config: parseControllerConfig', () => {
  it('必須の絶対パスだけで受理し、既定値（live=false・同時 2・タイムアウト 120 秒）を入れる', () => {
    const parsed = parseControllerConfig(VALID_CONFIG);
    assert.equal(parsed.ok, true);
    if (!parsed.ok) return;
    assert.equal(parsed.config.live, false);
    assert.equal(parsed.config.maxParallelDispatch, 2);
    assert.equal(parsed.config.stepTimeoutMs, 120_000);
    assert.equal(parsed.config.repoDir, null);
  });

  it('相対パス・欠落・未知のキー・範囲外・不正な期間は固定コードで拒否し、値は含めない', () => {
    const parsed = parseControllerConfig({ nodePath: 'node', cliPath: abs('cli'), dbPath: abs('db'), workDir: 'rel/dir', extra: 'sk-ant-api03-SYNTHETICTOKEN', maxParallelDispatch: 9, approvalTimeout: 'soon' });
    assert.equal(parsed.ok, false);
    if (parsed.ok) return;
    assert.deepEqual([...parsed.errors].sort(), ['approvalTimeout:invalid-duration', 'extra:unknown-key', 'maxParallelDispatch:out-of-range', 'nodePath:not-absolute', 'workDir:not-absolute']);
    assert.ok(!JSON.stringify(parsed.errors).includes('sk-ant'));
  });

  it('dbPath は必須（呼び出しごとに別プロセスなので、永続スロットのファイルが要る）', () => {
    const { dbPath: _omitted, ...rest } = VALID_CONFIG;
    const parsed = parseControllerConfig(rest);
    assert.equal(parsed.ok, false);
    if (!parsed.ok) assert.ok(parsed.errors.includes('dbPath:missing-or-unsafe'));
  });

  it('catalogPath は live と併用でなければ拒否する（CLI の `--catalog requires --live` と同じ）', () => {
    const parsed = parseControllerConfig({ ...VALID_CONFIG, catalogPath: abs('cat.json') });
    assert.equal(parsed.ok, false);
    assert.equal(parseControllerConfig({ ...VALID_CONFIG, catalogPath: abs('cat.json'), live: true }).ok, true);
  });

  it('object 以外は拒否する', () => {
    for (const raw of [null, 'x', 1, [], undefined]) assert.equal(parseControllerConfig(raw).ok, false);
  });

  it('isSafeArgValue: 空・制御文字・`-` 始まり・非文字列を拒否する', () => {
    for (const v of ['', '--flag', '-x', 'a\nb', 'a\0b', 5, null, 'x'.repeat(1025)]) assert.equal(isSafeArgValue(v), false);
    assert.equal(isSafeArgValue(abs('a b', 'c.yaml')), true);
  });

  it('MAX_TASKS_PER_RUN は Mochiya の同時子数の絶対上限 3', () => {
    assert.equal(MAX_TASKS_PER_RUN, 3);
  });
});

// ---------------------------------------------------------------------------
// Controller 呼び出し
// ---------------------------------------------------------------------------

describe('AO-011 controller: 引数の組み立てと終了コードの分類', () => {
  it('コマンドごとに CLI が受け付けるフラグだけを付ける（task show は --db / --live を付けない）', () => {
    const c = config({ live: true, repoDir: abs('repo'), modelsPath: abs('m.yaml'), policyPath: abs('p.yaml'), catalogPath: abs('cat.json') });
    const show = buildControllerArgs(c, { kind: 'task-show', taskFile: abs('t.yaml') });
    assert.deepEqual(show, [c.cliPath, 'task', 'show', abs('t.yaml'), '--json', '--repo', abs('repo'), '--policy', abs('p.yaml'), '--models', abs('m.yaml')]);
    const run = buildControllerArgs(c, { kind: 'run', inputFile: abs('in.json') });
    assert.deepEqual(run.slice(0, 5), [c.cliPath, 'run', '--json', '--input', abs('in.json')]);
    assert.ok(run.includes('--live') && run.includes('--db') && run.includes('--catalog'));
    const plan = buildControllerArgs(c, { kind: 'plan', inputFile: abs('in.json') });
    assert.ok(plan.includes('--dry-run') && plan.includes('--json'));
    assert.deepEqual(buildControllerArgs(config(), { kind: 'status', runId: 'run-1' }).slice(0, 4), [config().cliPath, 'status', '--json', '--run']);
    assert.ok(buildControllerArgs(config(), { kind: 'report', inputFile: abs('r.json') }).includes('--input'));
  });

  it('live=false なら --live を付けない（既定は何も起動しない）', () => {
    assert.ok(!buildControllerArgs(config(), { kind: 'run', inputFile: abs('in.json') }).includes('--live'));
  });

  it('`-` 始まり・制御文字を含む値は組み立て時に拒否する（フラグ注入の防止）', () => {
    assert.throws(() => buildControllerArgs(config(), { kind: 'run', inputFile: '--db' }), UnsafeArgumentError);
    assert.throws(() => buildControllerArgs(config(), { kind: 'status', runId: 'a\nb' }), UnsafeArgumentError);
    assert.throws(() => buildControllerArgs(config({ repoDir: '-x' }), { kind: 'task-show', taskFile: abs('t') }), UnsafeArgumentError);
  });

  it('終了コード 0 → ok、3 → halted（JSON あり）、2 → usage-error、1 → error、起動失敗 → error', async () => {
    const c = config();
    const ok = await callController(exec({ exitCode: 0, stdout: '{"a":1}' }).fn, c, { kind: 'status', runId: 'r1' });
    assert.deepEqual([ok.kind, ok.json], ['ok', { a: 1 }]);
    const halted = await callController(exec({ exitCode: 3, stdout: '{"status":"rejected"}' }).fn, c, { kind: 'status', runId: 'r1' });
    assert.equal(halted.kind, 'halted');
    assert.equal((await callController(exec({ exitCode: 2, stderr: 'mochiya: bad' }).fn, c, { kind: 'status', runId: 'r1' })).kind, 'usage-error');
    assert.equal((await callController(exec({ exitCode: 1, stderr: 'mochiya: boom' }).fn, c, { kind: 'status', runId: 'r1' })).kind, 'error');
    const spawnFailure = await callController(() => Promise.reject(new Error('ENOENT /secret/path')), c, { kind: 'status', runId: 'r1' });
    assert.deepEqual([spawnFailure.kind, spawnFailure.diagnostic], ['error', 'spawn-failed']);
  });

  it('タイムアウトは timeout（JSON を返さない）。JSON でない出力は bad-output', async () => {
    const c = config({ stepTimeoutMs: 1234 });
    const e = exec({ exitCode: null, timedOut: true });
    const timeout = await callController(e.fn, c, { kind: 'status', runId: 'r1' });
    assert.deepEqual([timeout.kind, timeout.json], ['timeout', null]);
    assert.equal(e.calls[0]?.timeoutMs, 1234);
    assert.equal((await callController(exec({ stdout: 'not json' }).fn, c, { kind: 'status', runId: 'r1' })).kind, 'bad-output');
  });

  it('Node 実行ファイルは設定の絶対パス（PATH 解決に頼らない）、cwd は repoDir', async () => {
    const e = exec({ stdout: '{}' });
    await callController(e.fn, config({ repoDir: abs('repo') }), { kind: 'status', runId: 'r1' });
    assert.equal(e.calls[0]?.file, VALID_CONFIG.nodePath);
    assert.equal(e.calls[0]?.cwd, abs('repo'));
  });

  it('標準エラーは先頭 1 行・200 文字・長いトークン状の文字列を伏せる', () => {
    const text = `\n\nmochiya: failed with sk-ant-api03-SYNTHETICTOKEN0123456789abcdef and more ${'x'.repeat(400)}\nsecond line`;
    const safe = sanitizeDiagnostic(text);
    assert.ok(safe.length <= 200);
    assert.ok(!safe.includes('SYNTHETICTOKEN'));
    assert.ok(!safe.includes('second line'));
    assert.ok(safe.includes('[redacted]'));
  });

  it('安全でない引数は unsafe-argument として返し、プロセスを起動しない', async () => {
    const e = exec({});
    const r = await callController(e.fn, config(), { kind: 'run', inputFile: '--x' });
    assert.equal(r.kind, 'unsafe-argument');
    assert.equal(e.calls.length, 0);
  });
});

// ---------------------------------------------------------------------------
// 出力の解釈（実 CLI の --json 出力で検証する）
// ---------------------------------------------------------------------------

interface FakeCalls {
  name: string;
  args: unknown;
}

/** `runCli` に注入する偽サービス。ツールごとの結果を返し、呼び出しを記録する。 */
function fakeRuntime(results: Record<string, Record<string, unknown>>, calls: FakeCalls[] = []): () => CliRuntime {
  return () => ({
    service: {
      callTool: (name: string, args: unknown): Promise<MochiyaToolResult> => {
        calls.push({ name, args });
        const result = results[name];
        if (result === undefined) throw new Error(`unexpected tool ${name}`);
        return Promise.resolve({ tool: name, enforcementNotice: 'synthetic', ...result } as MochiyaToolResult);
      },
    },
    close: () => undefined,
  });
}

async function cli(argv: string[], runtime: () => CliRuntime, cwd: string): Promise<{ code: number; stdout: string }> {
  let stdout = '';
  const writer: CliWriter = { write: (chunk) => (stdout += chunk) };
  const code = await runCli(argv, { stdout: writer, stderr: { write: () => undefined }, cwd, createRuntime: runtime });
  return { code, stdout };
}

function asOutcome(code: number, stdout: string): ControllerOutcome {
  return { kind: code === 0 ? 'ok' : 'halted', exitCode: code, json: JSON.parse(stdout), diagnostic: '' };
}

describe('AO-011 dispatch: 実 CLI の出力形式との契約', () => {
  const cwd = tempDir('contract');
  const inputFile = join(cwd, 'run.json');
  const ids = { runId: 'run-1', taskId: 'task-1', planId: 'plan-1' };
  writeFileSync(inputFile, JSON.stringify({ plan: { analysis: { taskId: 'task-1' } }, packet: { taskId: 'task-1' }, idempotencyKey: 'key-1' }));
  const planArgs = join(cwd, 'plan.json');
  writeFileSync(planArgs, JSON.stringify({ analysis: { taskId: 'task-1' } }));

  it('run が launched: スロットを保持中として runId / taskId / attemptId を取り出す（exit 0）', async () => {
    const { code, stdout } = await cli(
      ['run', '--json', '--input', inputFile],
      fakeRuntime({ plan_task: { ok: true, outcome: 'selected', dispatchable: true, ...ids }, dispatch_task: { ok: true, launched: true, halted: false, attempt: { attemptId: 'attempt-1' } } }),
      cwd,
    );
    assert.equal(code, 0);
    const summary = interpretRun(asOutcome(code, stdout));
    assert.deepEqual(summary, { status: 'launched', slotMayBeHeld: true, runId: 'run-1', taskId: 'task-1', attemptId: 'attempt-1', reason: null });
    const lease = newLease(summary);
    assert.deepEqual(lease, { controllerRunId: 'run-1', taskId: 'task-1', attemptId: 'attempt-1', state: 'held', endedWith: null });
  });

  it('スロット不足（dispatch 拒否）は rejected でスロットを持たない（exit 3 → halted）', async () => {
    const { code, stdout } = await cli(
      ['run', '--json', '--input', inputFile],
      fakeRuntime({ plan_task: { ok: true, outcome: 'selected', dispatchable: true, ...ids }, dispatch_task: { ok: false, launched: false, reason: 'concurrency-exhausted' } }),
      cwd,
    );
    assert.equal(code, 3);
    const summary = interpretRun(asOutcome(code, stdout));
    assert.deepEqual([summary.status, summary.slotMayBeHeld, summary.reason], ['rejected', false, 'concurrency-exhausted']);
    assert.equal(newLease(summary), null);
  });

  it('plan が承認必須・保留のときは dispatch を呼ばず、スロットを持たない', async () => {
    const approval = await cli(['run', '--json', '--input', inputFile], fakeRuntime({ plan_task: { ok: true, outcome: 'needs-approval', dispatchable: false, ...ids } }), cwd);
    const summary = interpretRun(asOutcome(approval.code, approval.stdout));
    assert.deepEqual([summary.status, summary.slotMayBeHeld], ['approval-required', false]);
  });

  it('実行先不一致で停止・結果不明は、保持中の可能性ありとして扱う（解放済みとみなさない）', async () => {
    const mismatch = await cli(
      ['run', '--json', '--input', inputFile],
      fakeRuntime({ plan_task: { ok: true, outcome: 'selected', dispatchable: true, ...ids }, dispatch_task: { ok: false, launched: true, halted: true, reason: 'ROUTE_MISMATCH_HALTED', attempt: { attemptId: 'attempt-1' } } }),
      cwd,
    );
    assert.deepEqual([interpretRun(asOutcome(mismatch.code, mismatch.stdout)).status, interpretRun(asOutcome(mismatch.code, mismatch.stdout)).slotMayBeHeld], ['halted-route-mismatch', true]);
    const unknown = await cli(
      ['run', '--json', '--input', inputFile],
      fakeRuntime({ plan_task: { ok: true, outcome: 'selected', dispatchable: true, ...ids }, dispatch_task: { ok: false, launched: false, reason: 'LAUNCH_OUTCOME_UNKNOWN' } }),
      cwd,
    );
    const u = interpretRun(asOutcome(unknown.code, unknown.stdout));
    assert.deepEqual([u.status, u.slotMayBeHeld, u.runId], ['unknown-outcome', true, 'run-1']);
  });

  it('応答喪失（timeout / bad-output）は保持中の可能性あり。生成入力の runId / taskId を lease に使う', () => {
    const generated = withDerivedIds({ plan: { analysis: { taskId: 'task-9' } }, packet: {}, idempotencyKey: 'x' }, 'wf-run', 0);
    const fallback = identifiersOf(generated);
    assert.deepEqual(fallback, { runId: deriveControllerRunId('wf-run', 0), taskId: 'task-9' });
    for (const kind of ['timeout', 'bad-output'] as const) {
      const summary = interpretRun(outcome(kind, null, null), fallback);
      assert.deepEqual([summary.status, summary.slotMayBeHeld, summary.runId, summary.taskId, summary.attemptId], ['controller-error', true, fallback.runId, 'task-9', null]);
      assert.equal(newLease(summary)?.state, 'held');
    }
    // 起動前に確定した失敗（exit 1 / 2）は保持しない
    assert.equal(interpretRun(outcome('error', null, 1)).slotMayBeHeld, false);
    assert.equal(interpretRun(outcome('usage-error', null, 2)).slotMayBeHeld, false);
  });

  it('plan --dry-run: selected は dispatchable、needs-approval は dispatchable でない（exit 0 でも）', async () => {
    const selected = await cli(['plan', '--dry-run', '--json', '--input', planArgs], fakeRuntime({ plan_task: { ok: true, outcome: 'selected', dispatchable: true, planId: 'plan-1' } }), cwd);
    const s = interpretPlan(asOutcome(selected.code, selected.stdout));
    assert.deepEqual([s.accepted, s.dispatchable, s.needsApproval, s.planId], [true, true, false, 'plan-1']);
    const approval = await cli(['plan', '--dry-run', '--json', '--input', planArgs], fakeRuntime({ plan_task: { ok: true, outcome: 'needs-approval', dispatchable: false, planId: 'plan-2' } }), cwd);
    const a = interpretPlan(asOutcome(approval.code, approval.stdout));
    assert.deepEqual([a.accepted, a.dispatchable, a.needsApproval], [true, false, true]);
    const rejected = await cli(['plan', '--dry-run', '--json', '--input', planArgs], fakeRuntime({ plan_task: { ok: false, reason: 'RUN_TERMINAL' } }), cwd);
    const r = interpretPlan(asOutcome(rejected.code, rejected.stdout));
    assert.deepEqual([r.accepted, r.dispatchable, r.reason], [false, false, 'RUN_TERMINAL']);
  });

  it('report: finalized は精算済み、検証待ち・未確定は精算済みとみなさない', async () => {
    const reportFile = join(cwd, 'report.json');
    writeFileSync(reportFile, JSON.stringify({ runId: 'run-1', taskId: 'task-1', attemptId: 'attempt-1', outcome: 'completed', externalTerminationConfirmed: true }));
    const status = { ok: true, run: { runId: 'run-1', status: 'RUNNING', replanCount: 0 }, tasks: [{ taskId: 'task-1', status: 'RUNNING' }], attempts: [], dispatchIntents: [], awaitingVerification: [] };
    const done = await cli(['report', '--json', '--input', reportFile], fakeRuntime({ report_result: { ok: true, finalized: true }, get_run_status: status }), cwd);
    assert.deepEqual([done.code, interpretReport(asOutcome(done.code, done.stdout)).finalized], [0, true]);
    const waiting = await cli(
      ['report', '--json', '--input', reportFile],
      fakeRuntime({ report_result: { ok: true, finalized: false, awaitingVerification: true }, get_run_status: { ...status, awaitingVerification: [{ taskId: 'task-1', attemptId: 'attempt-1' }] } }),
      cwd,
    );
    const w = interpretReport(asOutcome(waiting.code, waiting.stdout));
    assert.deepEqual([waiting.code, w.finalized, w.awaitingVerification], [3, false, true]);
    const refused = await cli(['report', '--json', '--input', reportFile], fakeRuntime({ report_result: { ok: false, reason: 'ATTEMPT_NOT_FOUND' } }), cwd);
    assert.equal(interpretReport(asOutcome(refused.code, refused.stdout)).finalized, false);
  });

  it('status: attempts から対象 Task の最新 attempt を選ぶ', async () => {
    const attempts = [
      { attemptId: 'attempt-1', taskId: 'task-1', ordinal: 1, status: 'FAILED', routeId: null },
      { attemptId: 'attempt-2', taskId: 'task-1', ordinal: 2, status: 'RUNNING', routeId: null },
      { attemptId: 'attempt-x', taskId: 'task-other', ordinal: 9, status: 'RUNNING', routeId: null },
    ];
    const { code, stdout } = await cli(
      ['status', '--json', '--run', 'run-1'],
      fakeRuntime({ get_run_status: { ok: true, run: { runId: 'run-1', status: 'RUNNING', replanCount: 0 }, tasks: [], attempts, dispatchIntents: [], awaitingVerification: [] } }),
      cwd,
    );
    assert.equal(attemptFromStatus(asOutcome(code, stdout), 'task-1'), 'attempt-2');
    assert.equal(attemptFromStatus(asOutcome(code, stdout), 'task-none'), null);
    assert.equal(attemptFromStatus(outcome('error', null, 1), 'task-1'), null);
  });

  it('task show --json: 生成した { plan, packet, idempotencyKey } を読め、Workflow 由来の決定的な ID へ差し替えられる', async () => {
    const repo = tempDir('taskrepo');
    execFileSync('git', ['init', '-q'], { cwd: repo });
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '--allow-empty', '-q', '-m', 'init'], { cwd: repo });
    const taskFile = join(tempDir('taskfile'), 'task.yaml');
    writeFileSync(
      taskFile,
      ['objective: Add a helper', 'kind: feature', 'allowedPaths: [src/example]', 'acceptanceCriteria: [tests pass]', 'risk: normal', 'complexity: 1', 'implementationLoad: 1'].join('\n'),
    );
    let stdout = '';
    let stderr = '';
    const code = await runCli(['task', 'show', taskFile, '--json', '--repo', repo, '--policy', join(repoRoot, 'config', 'policies.yaml'), '--models', join(repoRoot, 'config', 'models.example.yaml')], { stdout: { write: (c) => (stdout += c) }, stderr: { write: (c) => (stderr += c) }, cwd: repoRoot });
    assert.equal(code, 0, stderr);
    const generated = parseGeneratedInput(JSON.parse(stdout));
    assert.notEqual(generated, null);
    if (generated === null) return;
    const derived = withDerivedIds(generated, 'wf-abc', 1);
    assert.equal(derived.idempotencyKey, deriveIdempotencyKey('wf-abc', 1));
    assert.equal(derived.plan.runId, deriveControllerRunId('wf-abc', 1));
    const ids2 = identifiersOf(derived);
    assert.equal(ids2.runId, derived.plan.runId);
    assert.equal(typeof ids2.taskId, 'string');
    // plan --dry-run には plan（plan_task の引数）だけを渡す
    assert.equal(planInputFor(derived), derived.plan);
  });
});

describe('AO-011 dispatch: 冪等キー・lease・証跡・報告入力', () => {
  it('冪等キーと Controller Run ID は run id と添字で決まり、再実行しても同じ・添字で別・識別子に使える文字だけ', () => {
    assert.equal(deriveIdempotencyKey('r1', 0), deriveIdempotencyKey('r1', 0));
    assert.notEqual(deriveIdempotencyKey('r1', 0), deriveIdempotencyKey('r1', 1));
    assert.notEqual(deriveControllerRunId('r1', 0), deriveControllerRunId('r2', 0));
    const key = deriveIdempotencyKey('run id/with spaces & symbols', 2);
    assert.match(key, /^[A-Za-z0-9][A-Za-z0-9._:-]*$/);
    assert.ok(deriveControllerRunId('x'.repeat(500), 0).length <= 200);
  });

  it('lease: 起動した（可能性がある）ときだけ作り、Workflow が精算前に終わったら orphaned、精算済みは変えない', () => {
    const held: Lease = { controllerRunId: 'run-1', taskId: 'task-1', attemptId: 'attempt-1', state: 'held', endedWith: null };
    assert.deepEqual(markLeaseEnded(held, 'cancelled'), { ...held, state: 'orphaned', endedWith: 'cancelled' });
    assert.equal(markLeaseEnded({ ...held, state: 'settled' }, 'cancelled').state, 'settled');
    assert.equal(markLeaseEnded(held, 'weird outcome!!').endedWith, 'ended');
    assert.equal(leaseKey('wf-1', 2), 'mochiya/leases/wf-1/2');
    assert.ok(leaseKey('wf-1', 2).startsWith(leasePrefix('wf-1')));
    assert.equal(newLease({ status: 'paused', slotMayBeHeld: false, runId: 'r', taskId: 't', attemptId: null, reason: null }), null);
  });

  it('証跡はホワイトリストで写し、未知のキー・不正値は捨てる（Workflow は検証結果を作らない）', () => {
    const evidence = parseEvidence({
      checks: [{ name: 'unit', result: 'pass' }, { name: '', result: 'pass' }, { name: 'x', result: 'maybe' }, 'bad'],
      reviewed: true,
      reviewIndependence: 'independent',
      rework: 'no',
      apiListPriceUsd: -1,
      secret: 'sk-ant-api03-SYNTHETICTOKEN0123456789abcdef',
    });
    assert.deepEqual(evidence, { checks: [{ name: 'unit', result: 'pass' }], reviewed: true, reviewIndependence: 'independent' });
    assert.equal(parseEvidence({ unknown: 1 }), null);
    assert.equal(parseEvidence('x'), null);
  });

  it('report 入力: 終了確認 true のときだけ精算の対象。attempt 不明なら作らない', () => {
    const lease: Lease = { controllerRunId: 'run-1', taskId: 'task-1', attemptId: 'attempt-1', state: 'held', endedWith: null };
    assert.deepEqual(buildReportInput(lease, 'completed', true, { reviewed: true }), {
      runId: 'run-1',
      taskId: 'task-1',
      attemptId: 'attempt-1',
      outcome: 'completed',
      externalTerminationConfirmed: true,
      evidence: { reviewed: true },
    });
    assert.equal(buildReportInput({ ...lease, attemptId: null }, 'failed', true, null), null);
    assert.equal(buildReportInput(lease, 'cancelled', false, null)?.externalTerminationConfirmed, false);
  });
});

// ---------------------------------------------------------------------------
// ファンアウト緩和
// ---------------------------------------------------------------------------

describe('AO-011 fanout: ACP ファンアウト失敗（上流 #48702）の緩和', () => {
  it('並列度は min(件数, 上限)。1 件以下は並列にしない', () => {
    assert.equal(fanoutConcurrency(0, 3), 1);
    assert.equal(fanoutConcurrency(1, 3), 1);
    assert.equal(fanoutConcurrency(3, 2), 2);
    assert.equal(fanoutConcurrency(3, 3), 3);
  });

  it('基盤側の失敗だけを順次でやり直し、Controller の判断（拒否・承認待ち）はやり直さない', () => {
    const results = [{ status: 'launched' }, { status: 'controller-error' }, { status: 'rejected' }, { status: 'controller-error' }];
    const retry = selectSequentialRetries(results, (r) => r.status === 'controller-error');
    assert.deepEqual(retry, [1, 3]);
    const merged = mergeRetries(results, retry, [{ status: 'launched' }, { status: 'controller-error' }]);
    assert.deepEqual(
      merged.map((r) => r.status),
      ['launched', 'launched', 'rejected', 'controller-error'],
    );
    // 元の配列は変えない
    assert.equal(results[1]?.status, 'controller-error');
  });
});

// ---------------------------------------------------------------------------
// signal 事前確認
// ---------------------------------------------------------------------------

describe('AO-011 signal-guard: キャンセル済み run への signal は送らない', () => {
  const t3 = { binPath: abs('t3'), baseDir: abs('isolated-home'), timeoutMs: 5000 };

  it('状態の取り出し: 最上位または run.status。想定外の形式は null', () => {
    assert.equal(parseRunStatus('{"status":"waiting"}'), 'waiting');
    assert.equal(parseRunStatus('{"run":{"status":"cancelled"}}'), 'cancelled');
    assert.equal(parseRunStatus('not json'), null);
    assert.equal(parseRunStatus('{"status":"Weird Status"}'), null);
    assert.equal(parseRunStatus('[]'), null);
  });

  it('waiting のときだけ許可（fail-closed）', () => {
    assert.equal(decideSignal('waiting').allow, true);
    for (const status of ['cancelled', 'completed', 'stopped', 'skipped', 'paused', 'running', null]) assert.equal(decideSignal(status).allow, false);
  });

  it('waiting なら show → signal の順に呼ぶ（--base-dir を引き継ぐ）', async () => {
    const calls: Array<readonly string[]> = [];
    const fn: ExecFn = (_file, args) => {
      calls.push(args);
      return Promise.resolve({ exitCode: 0, stdout: args[1] === 'show' ? '{"status":"waiting"}' : '', stderr: '', timedOut: false });
    };
    const result = await guardedSignal(fn, t3, { runId: 'run-1', waitName: 'approve-dispatch', valueJson: '{"choice":"approve"}' });
    assert.deepEqual(result, { sent: true, reason: 'ok', status: 'waiting', exitCode: 0 });
    assert.deepEqual(calls[0], ['workflow', 'show', 'run-1', '--json', '--base-dir', t3.baseDir]);
    assert.deepEqual(calls[1], ['workflow', 'signal', '{"choice":"approve"}', '--run', 'run-1', '--wait', 'approve-dispatch', '--base-dir', t3.baseDir]);
  });

  it('cancelled の run には signal を送らない（バッファ保留を作らない）', async () => {
    const calls: Array<readonly string[]> = [];
    const fn: ExecFn = (_file, args) => {
      calls.push(args);
      return Promise.resolve({ exitCode: 0, stdout: '{"status":"cancelled"}', stderr: '', timedOut: false });
    };
    const result = await guardedSignal(fn, t3, { runId: 'run-1', waitName: 'approve-dispatch', valueJson: '{"choice":"approve"}' });
    assert.deepEqual([result.sent, result.reason, result.status], [false, 'run-not-waiting', 'cancelled']);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.[1], 'show');
  });

  it('状態が読めない・show が失敗・タイムアウトのときも送らない', async () => {
    for (const r of [{ exitCode: 1, stdout: '', stderr: '', timedOut: false }, { exitCode: 0, stdout: 'garbage', stderr: '', timedOut: false }, { exitCode: null, stdout: '{"status":"waiting"}', stderr: '', timedOut: true }] satisfies ExecResult[]) {
      let calls = 0;
      const fn: ExecFn = () => {
        calls += 1;
        return Promise.resolve(r);
      };
      const result = await guardedSignal(fn, t3, { runId: 'run-1', waitName: 'w', valueJson: '{}' });
      assert.equal(result.sent, false);
      assert.equal(result.reason, 'run-status-unreadable');
      assert.equal(calls, 1);
    }
  });

  it('不正な run id / wait 名 / JSON は実行前に拒否する', async () => {
    let calls = 0;
    const fn: ExecFn = () => {
      calls += 1;
      return Promise.resolve({ exitCode: 0, stdout: '{"status":"waiting"}', stderr: '', timedOut: false });
    };
    for (const request of [
      { runId: '--run', waitName: 'w', valueJson: '{}' },
      { runId: 'run-1', waitName: 'a b', valueJson: '{}' },
      { runId: 'run-1', waitName: 'w', valueJson: '{not json' },
    ]) {
      assert.equal((await guardedSignal(fn, t3, request)).reason, 'invalid-request');
    }
    assert.equal(calls, 0);
  });

  it('signal 自体が失敗したら sent:false（signal-failed）', async () => {
    const fn: ExecFn = (_file, args) => Promise.resolve(args[1] === 'show' ? { exitCode: 0, stdout: '{"status":"waiting"}', stderr: '', timedOut: false } : { exitCode: 1, stdout: '', stderr: 'x', timedOut: false });
    const result = await guardedSignal(fn, t3, { runId: 'run-1', waitName: 'w', valueJson: '{}' });
    assert.deepEqual([result.sent, result.reason], [false, 'signal-failed']);
  });
});

// ---------------------------------------------------------------------------
// import 境界（コアは Workflows に依存しない / Workflows は自己完結）
// ---------------------------------------------------------------------------

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === '.git') continue;
    const full = join(dir, name);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (name.endsWith('.ts')) out.push(full);
  }
  return out;
}

/** `import ... from '<x>'` / `export ... from '<x>'` / `import('<x>')` の指定子を集める。 */
function importSpecifiers(source: string): string[] {
  const out: string[] = [];
  for (const m of source.matchAll(/(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)['"]([^'"]+)['"]/g)) out.push(m[1] as string);
  return out;
}

describe('AO-011 境界: コアは Workflows に依存しない', () => {
  it('src/ のどのファイルも workflows/ を import しない（コアは T3 Workflows API を知らない）', () => {
    const offenders: string[] = [];
    for (const file of walk(join(repoRoot, 'src'))) {
      for (const spec of importSpecifiers(readFileSync(file, 'utf8'))) {
        const target = spec.startsWith('.') ? resolve(dirname(file), spec) : spec;
        if (/(^|[\\/])workflows([\\/]|$)/.test(spec) || target.startsWith(join(repoRoot, 'workflows') + sep) || target === join(repoRoot, 'workflows')) offenders.push(`${relative(repoRoot, file)} -> ${spec}`);
      }
    }
    assert.deepEqual(offenders, []);
  });

  it('src/ は T3 Workflows のグローバル API（T3.workflow / T3.step / T3.ask / T3.within / T3.store）を参照しない', () => {
    const offenders = walk(join(repoRoot, 'src')).filter((file) => /\bT3\.(workflow|step|ask|within|store|agent|signal)\b/.test(readFileSync(file, 'utf8')));
    assert.deepEqual(offenders.map((f) => relative(repoRoot, f)), []);
  });

  it('workflows/ は自己完結: src/・scripts/・poc/・effect・workflows/ の外への相対 import をしない', () => {
    const offenders: string[] = [];
    const root = join(repoRoot, 'workflows');
    for (const file of walk(root)) {
      for (const spec of importSpecifiers(readFileSync(file, 'utf8'))) {
        if (spec.startsWith('node:')) continue;
        if (spec === 'effect' || spec.startsWith('effect/')) {
          offenders.push(`${relative(repoRoot, file)} -> ${spec} (effect は import しない)`);
          continue;
        }
        if (!spec.startsWith('.')) {
          offenders.push(`${relative(repoRoot, file)} -> ${spec} (npm パッケージ不可)`);
          continue;
        }
        const target = resolve(dirname(file), spec);
        if (!target.startsWith(root + sep)) offenders.push(`${relative(repoRoot, file)} -> ${spec} (workflows/ の外)`);
      }
    }
    assert.deepEqual(offenders, []);
  });

  it('workflows/ は環境変数に依存しない（Controller の場所は store の設定から）・絶対パスを埋め込まない', () => {
    const offenders: string[] = [];
    for (const file of walk(join(repoRoot, 'workflows'))) {
      const code = readFileSync(file, 'utf8')
        .split('\n')
        .filter((line) => !/^\s*(\*|\/\/|\/\*)/.test(line))
        .join('\n');
      if (/process\.env|import\.meta\.env/.test(code)) offenders.push(`${relative(repoRoot, file)}: process.env`);
      if (/['"`](\/home\/|\/Users\/|[A-Za-z]:\\)/.test(code)) offenders.push(`${relative(repoRoot, file)}: absolute path`);
    }
    assert.deepEqual(offenders, []);
  });

  it('T3 が直下の .ts を定義ファイルとして読むため、workflows/ 直下には定義ファイルだけを置く（ヘルパーは lib/）', () => {
    const top = readdirSync(join(repoRoot, 'workflows')).filter((n) => n.endsWith('.ts'));
    assert.deepEqual(top.sort(), ['mochiya-dispatch.ts']);
    for (const name of top) assert.match(name, /^[A-Za-z0-9._-]+$/);
    for (const file of walk(join(repoRoot, 'workflows', 'lib'))) assert.ok(!/\bT3\b/.test(readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '')), `${file} は T3 グローバルを使わない`);
  });
});
