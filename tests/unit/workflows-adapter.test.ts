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
import { UnsafeArgumentError, buildControllerArgs, callController } from '../../workflows/lib/controller.ts';
import type { ControllerOutcome } from '../../workflows/lib/controller.ts';
import {
  SLOT_RELEASED_CODE,
  bindAttemptFromStatus,
  buildReportInput,
  checkBoundAttempt,
  deriveControllerRunId,
  deriveIdempotencyKey,
  deriveTaskId,
  digestOf,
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
  settleReleasedLease,
  withDerivedIds,
} from '../../workflows/lib/dispatch.ts';
import type { AttemptBinding, Lease } from '../../workflows/lib/dispatch.ts';
import type { ExecFn, ExecResult } from '../../workflows/lib/exec.ts';
import { MAX_CLASSIFIABLE_REASON_LENGTH, classifyAgentFailure, fanoutConcurrency, isRetryableAgentFailure, mergeRetries, selectSequentialRetries } from '../../workflows/lib/fanout.ts';
import { ioFailureCode } from '../../workflows/lib/ops.ts';
import { decideSignal, guardedSignal, parseRunState, parseRunStatus } from '../../workflows/lib/signal-guard.ts';
import type { T3Cli } from '../../workflows/lib/signal-guard.ts';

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

  it('標準エラー・例外本文は結果に一切含めず、診断は固定コードだけ（短い資格情報・引用符付き秘密値・絶対パスも残さない: R1-5）', async () => {
    const leaky = 'mochiya: failed password=hunter2 token "sk-abc" Authorization: Bearer abc.def at /home/someone/secret-project/file.ts\nsecond line';
    const c = config();
    for (const r of [{ exitCode: 1, stderr: leaky }, { exitCode: 2, stderr: leaky }, { exitCode: 0, stdout: leaky, stderr: leaky }, { exitCode: 3, stdout: leaky, stderr: leaky }, { exitCode: null, stderr: leaky, timedOut: true }]) {
      const out = await callController(exec(r).fn, c, { kind: 'status', runId: 'r1' });
      assert.match(out.diagnostic, /^[a-z0-9:-]{1,40}$/, `diagnostic は固定コードの形 (${out.diagnostic})`);
      assert.ok(!JSON.stringify(out).includes('hunter2') && !out.diagnostic.includes('sk-abc') && !out.diagnostic.includes('/home/'), JSON.stringify(out));
    }
    const thrown = await callController(() => Promise.reject(new Error('ENOENT /home/someone/secret path password=hunter2')), c, { kind: 'status', runId: 'r1' });
    assert.equal(thrown.diagnostic, 'spawn-failed');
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
    assert.deepEqual(summary, { status: 'launched', slotMayBeHeld: true, runId: 'run-1', taskId: 'task-1', attemptId: 'attempt-1', reason: null, retryable: false });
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

  it('応答喪失（timeout / bad-output）は保持中の可能性あり。決定的な runId / taskId を lease に使う。やり直してよいのは timeout だけ（R1-7）', () => {
    const generated = withDerivedIds({ plan: { analysis: { taskId: 'task-9' } }, packet: { taskId: 'task-9' }, idempotencyKey: 'x' }, 'wf-run', 0);
    const fallback = { runId: deriveControllerRunId('wf-run', 0), taskId: deriveTaskId('wf-run', 0) };
    assert.equal(generated.plan.runId, fallback.runId);
    assert.deepEqual([(generated.plan.analysis as { taskId: string }).taskId, generated.packet.taskId], [fallback.taskId, fallback.taskId], 'taskId は plan.analysis と packet の両方で差し替える');
    for (const kind of ['timeout', 'bad-output'] as const) {
      const summary = interpretRun(outcome(kind, null, null), fallback);
      assert.deepEqual([summary.status, summary.slotMayBeHeld, summary.runId, summary.taskId, summary.attemptId], ['controller-error', true, fallback.runId, fallback.taskId, null]);
      assert.equal(summary.retryable, kind === 'timeout');
      assert.equal(newLease(summary)?.state, 'held');
    }
    // 起動前に確定した失敗: 保持しない。やり直してよいのは終了コード 1（実行時エラー）・起動失敗だけ。使い方の誤り（2）・その他は fail-closed
    assert.deepEqual([interpretRun(outcome('error', null, 1)).slotMayBeHeld, interpretRun(outcome('error', null, 1)).retryable], [false, true]);
    assert.equal(interpretRun(outcome('error', null, null)).retryable, true, '起動失敗（終了コードなし）');
    assert.equal(interpretRun(outcome('usage-error', null, 2)).slotMayBeHeld, false);
    for (const r of [outcome('usage-error', null, 2), outcome('unsafe-argument', null, null), outcome('error', null, 127), outcome('error', null, 137)]) assert.equal(interpretRun(r).retryable, false, `${r.kind}/${r.exitCode} はやり直さない`);
  });

  it('同じ冪等キーの再送（実サービスの形）: 同一要求の duplicate + attempt は launched、attempt 無しは結果不明、CONFLICT は起動済みとして扱う（R1-2）', () => {
    const plan = { ok: true, outcome: 'selected', dispatchable: true, planId: 'plan-2', runId: 'run-1', taskId: 'task-1' };
    const duplicate = interpretRun(
      outcome('halted', { status: 'rejected', plan, dispatch: { ok: true, launched: false, duplicate: true, reason: 'IDEMPOTENCY_KEY_EXISTS', attempt: { attemptId: 'attempt-1', status: 'RUNNING' } } }, 3),
    );
    assert.deepEqual(duplicate, { status: 'launched', slotMayBeHeld: true, runId: 'run-1', taskId: 'task-1', attemptId: 'attempt-1', reason: null, retryable: false });
    assert.equal(newLease(duplicate)?.attemptId, 'attempt-1');
    // R2-1: 再送で返った attempt が RUNNING でなければ（起動前の確定拒否で CANCELLED・計画段階・不明）、起動済みと読まない
    for (const status of ['CANCELLED', 'PLANNED', 'UNKNOWN_OUTCOME', 'FAILED', undefined]) {
      const notRunning = interpretRun(outcome('halted', { status: 'rejected', plan, dispatch: { ok: true, launched: false, duplicate: true, reason: 'IDEMPOTENCY_KEY_EXISTS', attempt: { attemptId: 'attempt-1', status } } }, 3));
      assert.deepEqual([notRunning.status, notRunning.slotMayBeHeld, notRunning.attemptId], ['unknown-outcome', true, null], String(status));
    }
    const noAttempt = interpretRun(outcome('halted', { status: 'rejected', plan, dispatch: { ok: true, launched: false, duplicate: true, reason: 'IDEMPOTENCY_KEY_EXISTS' } }, 3));
    assert.deepEqual([noAttempt.status, noAttempt.slotMayBeHeld, noAttempt.attemptId, noAttempt.retryable], ['unknown-outcome', true, null, false]);
    const conflict = interpretRun(outcome('halted', { status: 'rejected', plan, dispatch: { ok: false, launched: false, reason: 'IDEMPOTENCY_KEY_CONFLICT', existingRunId: 'run-1' } }, 3));
    assert.deepEqual([conflict.status, conflict.slotMayBeHeld, conflict.reason, conflict.retryable], ['unknown-outcome', true, 'IDEMPOTENCY_KEY_CONFLICT', false]);
    assert.equal(newLease(conflict)?.state, 'held', 'CONFLICT でも保持中の lease を残す（スロットなしと読まない）');
  });

  it('理由コードは固定語彙の形だけを通す（パス・資格情報になり得る文字列は通さない）', () => {
    const run = (reason: unknown) => interpretRun(outcome('halted', { status: 'rejected', plan: { runId: 'run-1', taskId: 'task-1' }, dispatch: { ok: false, launched: false, reason } }, 3)).reason;
    assert.equal(run('concurrency-exhausted'), 'concurrency-exhausted');
    assert.equal(run('PLAN_NOT_FOUND'), 'PLAN_NOT_FOUND');
    for (const bad of ['sk-live-abc123def', 'sk-abcdef', '/home/user/secret', 'password=hunter2', 'A'.repeat(80), 'Mixed_case-Value', 'has space', 'hunter2']) assert.equal(run(bad), null, `${bad} は通さない`);
    // 実サービスのスロット不足は CLAIM_REJECTED（予約の不足は RESERVATION_REJECTED）+ reasons: [concurrency-exhausted]。詳細理由が既知ならそれを返す
    const rejected = (code: string, reasons: unknown) => interpretRun(outcome('halted', { status: 'rejected', plan: { runId: 'run-1', taskId: 'task-1' }, dispatch: { ok: false, launched: false, reason: code, reasons } }, 3)).reason;
    for (const code of ['CLAIM_REJECTED', 'RESERVATION_REJECTED']) {
      assert.equal(rejected(code, ['concurrency-exhausted']), 'concurrency-exhausted');
      assert.equal(rejected(code, ['sk-secret-0123']), code);
    }
  });

  it('plan --dry-run（実サービスの形）: 受理された selected は dryRun の dispatchable:false でも実行へ進める。needs-approval・dry-run-only・不受理は進めない（R1-1）', async () => {
    const dry = { ok: true, dryRun: true, outcome: 'selected', dispatchable: false, planId: 'plan-1', notes: [] };
    const selected = await cli(['plan', '--dry-run', '--json', '--input', planArgs], fakeRuntime({ plan_task: dry }), cwd);
    const s = interpretPlan(asOutcome(selected.code, selected.stdout));
    assert.deepEqual([s.accepted, s.dispatchable, s.needsApproval, s.planId], [true, true, false, 'plan-1']);
    const approval = await cli(['plan', '--dry-run', '--json', '--input', planArgs], fakeRuntime({ plan_task: { ...dry, outcome: 'needs-approval', planId: 'plan-2' } }), cwd);
    const a = interpretPlan(asOutcome(approval.code, approval.stdout));
    assert.deepEqual([a.accepted, a.dispatchable, a.needsApproval], [true, false, true]);
    const paused = await cli(['plan', '--dry-run', '--json', '--input', planArgs], fakeRuntime({ plan_task: { ...dry, outcome: 'paused' } }), cwd);
    assert.equal(interpretPlan(asOutcome(paused.code, paused.stdout)).dispatchable, false);
    const dryRunOnly = await cli(['plan', '--dry-run', '--json', '--input', planArgs], fakeRuntime({ plan_task: { ...dry, notes: ['plan-modifier:dry-run-only'] } }), cwd);
    assert.equal(interpretPlan(asOutcome(dryRunOnly.code, dryRunOnly.stdout)).dispatchable, false, 'dry-run-only モディファイアの計画は起動されない');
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

  it('status（実 CLI の出力）: 対象 Task の attempt が 1 件に特定でき、RUNNING + DISPATCHED のときだけ束縛する。複数・意図だけ・読めないときは推測しない（R1-6 / R2-1）', async () => {
    const status = async (attempts: unknown[], dispatchIntents: unknown[] = [], activeSlots: unknown[] = []) => {
      const { code, stdout } = await cli(
        ['status', '--json', '--run', 'run-1'],
        fakeRuntime({ get_run_status: { ok: true, run: { runId: 'run-1', status: 'RUNNING', replanCount: 0 }, tasks: [], attempts, dispatchIntents, activeSlots, awaitingVerification: [] } }),
        cwd,
      );
      return asOutcome(code, stdout);
    };
    const intent = (attemptId: string, taskId: string, state: string) => ({ intentId: `i-${attemptId}`, runId: 'run-1', taskId, attemptId, status: state });
    const one = { attemptId: 'attempt-1', taskId: 'task-1', ordinal: 1, status: 'RUNNING', routeId: null };
    const other = { attemptId: 'attempt-x', taskId: 'task-other', ordinal: 9, status: 'RUNNING', routeId: null };
    const dispatched = [intent('attempt-1', 'task-1', 'DISPATCHED'), intent('attempt-x', 'task-other', 'DISPATCHED')];
    assert.deepEqual(bindAttemptFromStatus(await status([one, other], dispatched), 'task-1'), { kind: 'bound', attemptId: 'attempt-1' });
    assert.deepEqual(bindAttemptFromStatus(await status([one, other], dispatched), 'task-none'), { kind: 'none' });
    // 複数の attempt: 最新の ordinal を選ばない
    const second = { ...one, attemptId: 'attempt-2', ordinal: 2 };
    assert.deepEqual(bindAttemptFromStatus(await status([one, second], [...dispatched, intent('attempt-2', 'task-1', 'DISPATCHED')]), 'task-1'), { kind: 'ambiguous' });
    // attempt 無しの未解決の意図
    assert.deepEqual(bindAttemptFromStatus(await status([], [intent('attempt-9', 'task-1', 'INTENT_RECORDED')]), 'task-1'), { kind: 'ambiguous' });
    // R2-1: RUNNING でも対応する DISPATCHED の意図が無い・別の状態・別の attempt の意図なら、起動済みと読まない
    for (const intents of [[], [intent('attempt-1', 'task-1', 'INTENT_RECORDED')], [intent('attempt-1', 'task-1', 'UNKNOWN_OUTCOME')], [intent('attempt-9', 'task-1', 'DISPATCHED')]]) {
      assert.deepEqual(bindAttemptFromStatus(await status([one], intents), 'task-1'), { kind: 'ambiguous' }, JSON.stringify(intents));
    }
    // R2-1: 起動前の確定拒否 = CANCELLED の attempt + CANCELLED の意図 + スロットなし。unique でも launched ではない
    const cancelled = { ...one, status: 'CANCELLED' };
    assert.deepEqual(bindAttemptFromStatus(await status([cancelled], [intent('attempt-1', 'task-1', 'CANCELLED')], []), 'task-1'), { kind: 'terminal', attemptId: 'attempt-1', attemptStatus: 'CANCELLED', slotHeld: false });
    // 終端でもスロットが残っていれば slotHeld（別の Task のスロットは数えない）。activeSlots が読めないときは保持とみなす
    const slot = { slotId: 's-1', taskId: 'task-1', status: 'held' };
    assert.equal((await bindOf(status, 'FAILED', 'RECONCILED_FAILED', [slot])).slotHeld, true);
    assert.equal((await bindOf(status, 'SUCCEEDED', 'RECONCILED_COMPLETED', [{ ...slot, taskId: 'task-other' }])).slotHeld, false);
    // activeSlots が読めない（欠落・配列でない）ときは、終端でも保持とみなす（fail-closed）
    for (const activeSlots of [undefined, null, 'none', {}]) {
      const unreadable = outcome('ok', { status: 'found', attempts: [{ ...one, status: 'CANCELLED' }], result: { dispatchIntents: [intent('attempt-1', 'task-1', 'CANCELLED')], activeSlots } }, 0);
      assert.deepEqual(bindAttemptFromStatus(unreadable, 'task-1'), { kind: 'terminal', attemptId: 'attempt-1', attemptStatus: 'CANCELLED', slotHeld: true }, String(activeSlots));
    }
    // 独立レビュー R1-1: 配列でも、形の読めない要素（null・taskId なし・識別子でない taskId）があれば保持とみなす
    for (const bad of [null, {}, { taskId: 3 }, { taskId: '' }, 'task-other']) {
      const unreadable = outcome('ok', { status: 'found', attempts: [{ ...one, status: 'CANCELLED' }], result: { dispatchIntents: [intent('attempt-1', 'task-1', 'CANCELLED')], activeSlots: [{ ...slot, taskId: 'task-other' }, bad] } }, 0);
      assert.equal((bindAttemptFromStatus(unreadable, 'task-1') as { slotHeld?: boolean }).slotHeld, true, JSON.stringify(bad));
    }
    // 終端の attempt に未解決の意図が残るなら読み切れない
    assert.deepEqual(bindAttemptFromStatus(await status([cancelled], [intent('attempt-1', 'task-1', 'INTENT_RECORDED')]), 'task-1'), { kind: 'ambiguous' });
    // 計画段階・結果不明・未知の状態
    assert.deepEqual(bindAttemptFromStatus(await status([{ ...one, status: 'PLANNED' }], [intent('attempt-1', 'task-1', 'INTENT_RECORDED')]), 'task-1'), { kind: 'planned', attemptId: 'attempt-1' });
    assert.deepEqual(bindAttemptFromStatus(await status([{ ...one, status: 'UNKNOWN_OUTCOME' }], [intent('attempt-1', 'task-1', 'UNKNOWN_OUTCOME')]), 'task-1'), { kind: 'unknown-outcome', attemptId: 'attempt-1' });
    assert.deepEqual(bindAttemptFromStatus(await status([{ ...one, status: 'running' }], [intent('attempt-1', 'task-1', 'DISPATCHED')]), 'task-1'), { kind: 'ambiguous' }, '語彙外の状態は起動済みと読まない');
    // 読めない・Run 不明
    assert.deepEqual(bindAttemptFromStatus(outcome('error', null, 1), 'task-1'), { kind: 'unreadable', retryable: true });
    assert.deepEqual(bindAttemptFromStatus(outcome('usage-error', null, 2), 'task-1'), { kind: 'unreadable', retryable: false });
    assert.deepEqual(bindAttemptFromStatus(outcome('halted', { status: 'not-found', reason: 'RUN_NOT_FOUND' }, 3), 'task-1'), { kind: 'none' });
    // 報告直前の再検証: 確認した attempt が最新でなくなっていたら止める
    assert.equal(checkBoundAttempt(await status([one]), 'task-1', 'attempt-1'), 'ok');
    assert.equal(checkBoundAttempt(await status([one, second]), 'task-1', 'attempt-1'), 'attempt-changed');
    assert.equal(checkBoundAttempt(await status([one, second]), 'task-1', 'attempt-2'), 'ok');
    assert.equal(checkBoundAttempt(await status([one]), 'task-1', 'attempt-zzz'), 'attempt-missing');
    assert.equal(checkBoundAttempt(outcome('error', null, 1), 'task-1', 'attempt-1'), 'status-unavailable');

    /** 終端の attempt 1 件（`attemptStatus` / 意図 `intentStatus` / `slots`）の束縛結果。 */
    async function bindOf(statusFn: typeof status, attemptStatus: string, intentStatus: string, slots: unknown[]) {
      const binding = bindAttemptFromStatus(await statusFn([{ ...one, status: attemptStatus }], [intent('attempt-1', 'task-1', intentStatus)], slots), 'task-1');
      assert.equal(binding.kind, 'terminal');
      if (binding.kind !== 'terminal') throw new Error('unreachable');
      return binding;
    }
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
    const show = async (): Promise<string> => {
      let out = '';
      let err = '';
      const code = await runCli(['task', 'show', taskFile, '--json', '--repo', repo, '--policy', join(repoRoot, 'config', 'policies.yaml'), '--models', join(repoRoot, 'config', 'models.example.yaml')], { stdout: { write: (c) => (out += c) }, stderr: { write: (c) => (err += c) }, cwd: repoRoot });
      assert.equal(code, 0, err);
      return out;
    };
    const stdout = await show();
    const generated = parseGeneratedInput(JSON.parse(stdout));
    assert.notEqual(generated, null);
    if (generated === null) return;
    const derived = withDerivedIds(generated, 'wf-abc', 1);
    assert.equal(derived.idempotencyKey, deriveIdempotencyKey('wf-abc', 1));
    assert.equal(derived.plan.runId, deriveControllerRunId('wf-abc', 1));
    assert.equal((derived.plan.analysis as { taskId: string }).taskId, deriveTaskId('wf-abc', 1));
    assert.equal(derived.packet.taskId, deriveTaskId('wf-abc', 1));
    // ダイジェストは呼ぶたびに採番される taskId・冪等キー・観測時刻に左右されず、内容（目的・パス境界・基準コミット）が変わると変わる
    const again = withDerivedIds(parseGeneratedInput(JSON.parse(await show())) as never, 'wf-abc', 1);
    assert.equal(digestOf(derived), digestOf(again), '2 回目の task show（別の taskId・冪等キー・観測時刻）でも同じダイジェスト');
    const changed = { ...derived, packet: { ...derived.packet, objective: 'changed' } };
    assert.notEqual(digestOf(changed), digestOf(derived));
    assert.match(digestOf(derived), /^[0-9a-f]{32}$/);
    // R2-2: 実行に影響する入力（modifier / refreshQuota / 実行環境 / 見積り / 受入条件 …）は、変わるとダイジェストも変わる
    const mutate = (path: string[], value: unknown): string => {
      const clone = structuredClone(derived) as unknown as Record<string, unknown>;
      let node = clone;
      for (const key of path.slice(0, -1)) node = node[key] as Record<string, unknown>;
      node[path[path.length - 1] as string] = value;
      return digestOf(clone as unknown as typeof derived);
    };
    const base = digestOf(derived);
    assert.notEqual(mutate(['plan', 'modifier'], 'quality'), base, 'modifier');
    assert.notEqual(mutate(['plan', 'refreshQuota'], !(derived.plan.refreshQuota as boolean)), base, 'refreshQuota');
    assert.notEqual(mutate(['plan', 'environment', 'dirty'], true), base, 'environment.dirty');
    assert.notEqual(mutate(['plan', 'environment', 'baseCommit'], 'deadbeef'), base, 'environment.baseCommit');
    assert.notEqual(mutate(['plan', 'analysis', 'risk'], 'critical'), base, 'analysis.risk');
    assert.notEqual(mutate(['plan', 'analysis', 'estimatedDemand'], []), base, 'analysis.estimatedDemand');
    assert.notEqual(mutate(['plan', 'analysis', 'analysis', 'stage'], 'S9'), base, 'analysis.analysis.stage');
    assert.notEqual(mutate(['plan', 'someFutureField'], 1), base, '未知の新しい入力も既定でダイジェストに入る（許可リスト以外は除外しない）');
    assert.notEqual(mutate(['packet', 'permissions', 'push'], true), base, 'packet.permissions');
    // 除外するのは許可リストの揮発値だけ
    assert.equal(mutate(['plan', 'analysis', 'analysis', 'analyzedAt'], '2001-01-01T00:00:00.000Z'), base, 'analyzedAt');
    assert.equal(mutate(['plan', 'environment', 'observedAt'], '2001-01-01T00:00:00.000Z'), base, 'environment.observedAt');
    assert.equal(mutate(['plan', 'environment', 'freeChildSlots'], 0), base, 'environment.freeChildSlots');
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
    assert.equal(newLease({ status: 'paused', slotMayBeHeld: false, runId: 'r', taskId: 't', attemptId: null, reason: null, retryable: false }), null);
  });

  it('settleReleasedLease: 終端の attempt かつスロット解放済みを確認できたときだけ settled（固定理由コード）。それ以外はすべて null（held のまま）', () => {
    const held: Lease = { controllerRunId: 'run-1', taskId: 'task-1', attemptId: 'attempt-1', state: 'held', endedWith: null };
    const terminal = (attemptStatus: string, slotHeld: boolean, attemptId = 'attempt-1'): AttemptBinding => ({ kind: 'terminal', attemptId, attemptStatus, slotHeld });
    for (const attemptStatus of ['SUCCEEDED', 'FAILED', 'CANCELLED']) {
      assert.deepEqual(settleReleasedLease(held, terminal(attemptStatus, false)), { ...held, state: 'settled', endedWith: SLOT_RELEASED_CODE }, attemptStatus);
    }
    assert.equal(SLOT_RELEASED_CODE, 'slot-released');
    // attempt が未束縛の lease（応答喪失後に attempt が分からないまま作った lease）でも、解放が確認できた終端の attempt に束縛して settled にする
    assert.deepEqual(settleReleasedLease({ ...held, attemptId: null }, terminal('FAILED', false)), { ...held, state: 'settled', endedWith: SLOT_RELEASED_CODE });
    // スロットが残っている・読めない（slotHeld）なら変えない
    assert.equal(settleReleasedLease(held, terminal('SUCCEEDED', true)), null);
    // lease に束縛済みの attempt と別の attempt の解放は、この lease の解放と読まない
    assert.equal(settleReleasedLease(held, terminal('SUCCEEDED', false, 'attempt-2')), null);
    // 終端以外・読めない・不明は、いずれも held のまま
    const others: AttemptBinding[] = [
      { kind: 'bound', attemptId: 'attempt-1' },
      { kind: 'none' },
      { kind: 'ambiguous' },
      { kind: 'planned', attemptId: 'attempt-1' },
      { kind: 'unknown-outcome', attemptId: 'attempt-1' },
      { kind: 'unreadable', retryable: true },
      { kind: 'unreadable', retryable: false },
    ];
    for (const binding of others) assert.equal(settleReleasedLease(held, binding), null, binding.kind);
    // すでに settled / orphaned の lease は触らない（精算済みの記録・Workflow 終了の記録を上書きしない）
    for (const state of ['settled', 'orphaned'] as const) assert.equal(settleReleasedLease({ ...held, state }, terminal('SUCCEEDED', false)), null, state);
    // 元の lease は変えない
    assert.equal(held.state, 'held');
    // settled にした lease は、Workflow 終了時にも orphaned へ戻らない
    const settled = settleReleasedLease(held, terminal('SUCCEEDED', false));
    assert.ok(settled !== null);
    assert.equal(markLeaseEnded(settled, 'cancelled').state, 'settled');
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

  it('agent の失敗は許可リスト方式: 時間切れ・基盤の失敗だけやり直す。拒否（使用量・ポリシー・権限・認証・課金）と不明はやり直さない（R1-7）', () => {
    for (const reason of ['agent timed out after 10 minutes', 'Timeout exceeded', 'deadline exceeded', 'ETIMEDOUT', 'spawn failed: ENOENT', 'ECONNRESET', 'process exited unexpectedly', 'transport closed']) {
      assert.equal(isRetryableAgentFailure(reason), true, reason);
    }
    // 拒否が優先（許可リストの語を含んでいても、拒否の語があればやり直さない）
    for (const reason of ['usage quota exhausted', 'rate limit exceeded (timeout in 30s)', 'HTTP 429', 'blocked by policy', 'permission denied', 'Unauthorized', 'authentication failed', 'paid API not allowed', 'insufficient credit', 'budget exceeded']) {
      assert.equal(isRetryableAgentFailure(reason), false, reason);
      assert.equal(classifyAgentFailure(reason), 'rejected', reason);
    }
    // 不明・空・文字列でない
    for (const reason of ['something odd happened', '', '   ', undefined, null, 42, { message: 'timeout' }]) assert.equal(isRetryableAgentFailure(reason), false, String(reason));
    assert.equal(classifyAgentFailure('timed out'), 'timeout');
    assert.equal(classifyAgentFailure('ECONNRESET'), 'infrastructure');
    assert.equal(classifyAgentFailure('???'), 'unknown');
  });

  it('R2-4: 理由は全文から拒否の語を探す。先頭 500 文字より後ろの quota / policy / auth / rate limit は rejected、長すぎて読み切れない理由は unknown（やり直さない）', () => {
    const filler = 'x'.repeat(600);
    for (const tail of ['quota exceeded', 'blocked by policy', 'authentication failed', 'rate limit reached', 'HTTP 429', 'billing disabled']) {
      const reason = `process exited with code 1: ${filler} ${tail}`;
      assert.equal(classifyAgentFailure(reason), 'rejected', tail);
      assert.equal(isRetryableAgentFailure(reason), false, tail);
    }
    // 拒否の語が無くても、読み切れない長さの理由は基盤の失敗・時間切れと決めつけない
    for (const reason of [`process exited unexpectedly ${filler}`, `timed out ${filler}`, `ECONNRESET ${filler}`]) {
      assert.equal(classifyAgentFailure(reason), 'unknown');
      assert.equal(isRetryableAgentFailure(reason), false);
    }
    // 上限ちょうどまでは従来どおり分類する
    assert.equal(classifyAgentFailure(`process exited ${'y'.repeat(MAX_CLASSIFIABLE_REASON_LENGTH - 15)}`), 'infrastructure');
  });
});

// ---------------------------------------------------------------------------
// signal 事前確認
// ---------------------------------------------------------------------------

describe('AO-011 signal-guard: 質問名の一致確認・キャンセル競合・事後確認・隔離環境', () => {
  const t3: T3Cli = { binPath: abs('t3'), baseDir: abs('isolated-home'), timeoutMs: 5000, confirmTimeoutMs: 50, pollIntervalMs: 0, sleep: () => Promise.resolve() };
  const ok = (stdout = ''): ExecResult => ({ exitCode: 0, stdout, stderr: '', timedOut: false });
  const shown = (status: string, detail: string | null): string => JSON.stringify({ run: { runId: 'run-1', status, detail } });
  const req = { runId: 'run-1', waitName: 'confirm-0', valueJson: '{"choice":"completed"}' };

  /** `show` を台本どおりに返し（尽きたら最後を繰り返す）、`signal` の出力を指定する実行器。 */
  function script(shows: string[], signal: ExecResult = ok('Delivered.')): { fn: ExecFn; calls: Array<{ args: readonly string[]; env: NodeJS.ProcessEnv | undefined }> } {
    const calls: Array<{ args: readonly string[]; env: NodeJS.ProcessEnv | undefined }> = [];
    let showIndex = 0;
    const fn: ExecFn = (_file, args, options) => {
      calls.push({ args, env: options.env });
      if (args.includes('show')) return Promise.resolve(ok(shows[Math.min(showIndex++, shows.length - 1)] as string));
      return Promise.resolve(signal);
    };
    return { fn, calls };
  }
  const verbs = (calls: Array<{ args: readonly string[] }>): string[] => calls.map((c) => c.args.find((a) => a === 'show' || a === 'signal') ?? '?');

  it('状態の取り出し: run.status と待機中の質問名（run.detail）。想定外の形式は null', () => {
    assert.deepEqual(parseRunState(shown('waiting', 'confirm-0')), { status: 'waiting', detail: 'confirm-0' });
    assert.deepEqual(parseRunState('{"status":"waiting"}'), { status: 'waiting', detail: null });
    assert.equal(parseRunStatus('{"run":{"status":"cancelled"}}'), 'cancelled');
    for (const bad of ['not json', '{"status":"Weird Status"}', '[]', '{}']) assert.equal(parseRunState(bad), null, bad);
  });

  it('許可は「waiting かつ待っている質問名が一致」だけ（fail-closed）', () => {
    assert.equal(decideSignal({ status: 'waiting', detail: 'confirm-0' }, 'confirm-0').allow, true);
    assert.deepEqual(decideSignal({ status: 'waiting', detail: 'approve-dispatch' }, 'confirm-0'), { allow: false, status: 'waiting', reason: 'run-waiting-elsewhere' });
    assert.equal(decideSignal({ status: 'waiting', detail: null }, 'confirm-0').allow, false);
    for (const status of ['cancelled', 'completed', 'stopped', 'skipped', 'paused', 'running']) assert.equal(decideSignal({ status, detail: 'confirm-0' }, 'confirm-0').allow, false, status);
    assert.equal(decideSignal(null, 'confirm-0').reason, 'run-status-unreadable');
  });

  it('R1-3: 別の質問（承認待ち）で待っている間は、完了確認の signal を送らない（バッファして後で別の attempt の精算に使われるのを防ぐ）', async () => {
    const s = script([shown('waiting', 'approve-dispatch')]);
    const result = await guardedSignal(s.fn, t3, req);
    assert.deepEqual([result.sent, result.reason], [false, 'run-waiting-elsewhere']);
    assert.deepEqual(verbs(s.calls), ['show'], 'signal を 1 回も呼ばない');
  });

  it('R1-3: show のあと signal までの間に cancel された（signal はバッファされる）なら、送れていない（false success にしない）', async () => {
    const s = script([shown('waiting', 'confirm-0'), shown('cancelled', null)], ok('Kept until a run waits for it.'));
    const result = await guardedSignal(s.fn, t3, req);
    assert.deepEqual([result.sent, result.reason], [false, 'signal-buffered']);
    assert.deepEqual(verbs(s.calls), ['show', 'signal'], 'バッファと分かれば事後確認の待機はしない');
  });

  it('R1-3: 出力が配送に見えても、直後に cancelled なら送れたと報告しない。同じ質問で待ち続けるなら未確認', async () => {
    const cancelled = script([shown('waiting', 'confirm-0'), shown('cancelled', null)]);
    const r1 = await guardedSignal(cancelled.fn, t3, req);
    assert.deepEqual([r1.sent, r1.reason], [false, 'run-cancelled-after-signal']);
    const stuck = script([shown('waiting', 'confirm-0')]);
    const r2 = await guardedSignal(stuck.fn, t3, req);
    assert.deepEqual([r2.sent, r2.reason], [false, 'signal-unconfirmed']);
    const unreadable = script([shown('waiting', 'confirm-0'), 'garbage']);
    assert.equal((await guardedSignal(unreadable.fn, t3, req)).reason, 'signal-unconfirmed');
  });

  it('回答が消費されたと確認できたら sent:true（次の質問で待つ・完了・stopped でもよい）。show → signal → show の順で --base-dir を引き継ぐ', async () => {
    for (const after of [shown('waiting', 'confirm-1'), shown('running', null), shown('completed', null), shown('stopped', null)]) {
      const s = script([shown('waiting', 'confirm-0'), after]);
      const result = await guardedSignal(s.fn, t3, req);
      assert.deepEqual([result.sent, result.reason], [true, 'ok']);
      assert.deepEqual(verbs(s.calls), ['show', 'signal', 'show']);
    }
    const s = script([shown('waiting', 'confirm-0'), shown('running', null)]);
    await guardedSignal(s.fn, t3, req);
    assert.deepEqual(s.calls[0]?.args, ['workflow', 'show', 'run-1', '--json', '--base-dir', t3.baseDir]);
    assert.deepEqual(s.calls[1]?.args, ['workflow', 'signal', '{"choice":"completed"}', '--run', 'run-1', '--wait', 'confirm-0', '--base-dir', t3.baseDir]);
  });

  it('cancelled の run には signal を送らない（バッファ保留を作らない）', async () => {
    const s = script([shown('cancelled', null)]);
    const result = await guardedSignal(s.fn, t3, req);
    assert.deepEqual([result.sent, result.reason, result.status], [false, 'run-not-waiting', 'cancelled']);
    assert.deepEqual(verbs(s.calls), ['show']);
  });

  it('状態が読めない・show が失敗・タイムアウトのときも送らない', async () => {
    for (const r of [{ exitCode: 1, stdout: '', stderr: '', timedOut: false }, { exitCode: 0, stdout: 'garbage', stderr: '', timedOut: false }, { exitCode: null, stdout: shown('waiting', 'confirm-0'), stderr: '', timedOut: true }] satisfies ExecResult[]) {
      let calls = 0;
      const fn: ExecFn = () => {
        calls += 1;
        return Promise.resolve(r);
      };
      const result = await guardedSignal(fn, t3, req);
      assert.equal(result.sent, false);
      assert.equal(result.reason, 'run-status-unreadable');
      assert.equal(calls, 1);
    }
  });

  it('不正な run id / wait 名 / JSON は実行前に拒否する', async () => {
    const s = script([shown('waiting', 'w')]);
    for (const request of [
      { runId: '--run', waitName: 'w', valueJson: '{}' },
      { runId: 'run-1', waitName: 'a b', valueJson: '{}' },
      { runId: 'run-1', waitName: 'w', valueJson: '{not json' },
    ]) {
      assert.equal((await guardedSignal(s.fn, t3, request)).reason, 'invalid-request');
    }
    assert.equal(s.calls.length, 0);
  });

  it('signal 自体が失敗したら sent:false（signal-failed）', async () => {
    const s = script([shown('waiting', 'confirm-0')], { exitCode: 1, stdout: '', stderr: 'x', timedOut: false });
    const result = await guardedSignal(s.fn, t3, req);
    assert.deepEqual([result.sent, result.reason], [false, 'signal-failed']);
  });

  it('R1-4: すべての T3 呼び出し（show・signal・事後 show）に、指定した環境変数と prefixArgs を渡す', async () => {
    const env = { PATH: '/usr/bin' };
    const s = script([shown('waiting', 'confirm-0'), shown('running', null)]);
    const files: string[] = [];
    const wrapped: ExecFn = (file, args, options) => {
      files.push(file);
      return s.fn(file, args, options);
    };
    const result = await guardedSignal(wrapped, { ...t3, env, prefixArgs: ['/abs/t3-entry.mjs'] }, req);
    assert.equal(result.sent, true);
    assert.equal(s.calls.length, 3);
    for (const call of s.calls) {
      assert.equal(call.env, env, 'env を省略・上書きしない');
      assert.equal(call.args[0], '/abs/t3-entry.mjs', 'prefixArgs が先頭に付く');
    }
    assert.ok(files.every((f) => f === t3.binPath));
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
