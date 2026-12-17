import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { classifyFailure, RecoveryController, type RemoteLauncher } from "./recovery-controller.ts";
import {
  createIsolatedWorktree,
  integrateSequentially,
  removeWorktree,
  type WorktreeTaskSpec,
} from "./worktree-integrator.ts";

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function initTempRepo(): { root: string; repoDir: string; baseCommit: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mochiya-p0-wt-"));
  const repoDir = path.join(root, "repo");
  fs.mkdirSync(repoDir, { recursive: true });
  git(repoDir, ["init", "-b", "main"]);
  git(repoDir, ["config", "user.name", "Mochiya PoC"]);
  git(repoDir, ["config", "user.email", "poc@example.invalid"]);
  fs.mkdirSync(path.join(repoDir, "src/a"), { recursive: true });
  fs.mkdirSync(path.join(repoDir, "src/b"), { recursive: true });
  fs.mkdirSync(path.join(repoDir, "contracts"), { recursive: true });
  fs.writeFileSync(path.join(repoDir, "src/a/file-a.ts"), "export const a = 1;\n");
  fs.writeFileSync(path.join(repoDir, "src/b/file-b.ts"), "export const b = 1;\n");
  fs.writeFileSync(path.join(repoDir, "contracts/api.ts"), "export type ApiV1 = { ok: true };\n");
  fs.writeFileSync(path.join(repoDir, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
  git(repoDir, ["add", "."]);
  git(repoDir, ["commit", "-m", "initial commit"]);
  const baseCommit = git(repoDir, ["rev-parse", "HEAD"]);
  return { root, repoDir, baseCommit };
}

test("P0-06: two independent worktrees integrate cleanly in deterministic order", () => {
  const { root, repoDir, baseCommit } = initTempRepo();
  const wtA = path.join(root, "wt-a");
  const wtB = path.join(root, "wt-b");
  try {
    createIsolatedWorktree(repoDir, wtA, "mochiya/task-a", baseCommit);
    createIsolatedWorktree(repoDir, wtB, "mochiya/task-b", baseCommit);

    fs.writeFileSync(path.join(wtA, "src/a/file-a.ts"), "export const a = 2;\n");
    git(wtA, ["add", "."]);
    git(wtA, ["commit", "-m", "task a update"]);

    fs.writeFileSync(path.join(wtB, "src/b/file-b.ts"), "export const b = 2;\n");
    git(wtB, ["add", "."]);
    git(wtB, ["commit", "-m", "task b update"]);

    const tasks: Array<WorktreeTaskSpec & { status: "completed" | "failed" }> = [
      { taskId: "task-a", branch: "mochiya/task-a", allowedPaths: ["src/a"], readOnlyPaths: ["contracts"], status: "completed" },
      { taskId: "task-b", branch: "mochiya/task-b", allowedPaths: ["src/b"], readOnlyPaths: ["contracts"], status: "completed" },
    ];

    const res = integrateSequentially(repoDir, baseCommit, tasks);
    assert.equal(res.ok, true);
    assert.deepEqual(res.mergedTasks, ["task-a", "task-b"]);
    assert.match(fs.readFileSync(path.join(repoDir, "src/a/file-a.ts"), "utf8"), /a = 2/);
    assert.match(fs.readFileSync(path.join(repoDir, "src/b/file-b.ts"), "utf8"), /b = 2/);
  } finally {
    removeWorktree(repoDir, wtA, "mochiya/task-a");
    removeWorktree(repoDir, wtB, "mochiya/task-b");
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("P0-06: rejects same-file conflict, shared lockfile conflict, scope violation, uncommitted changes, and failed child", () => {
  const { root, repoDir, baseCommit } = initTempRepo();
  const wt1 = path.join(root, "wt-1");
  const wt2 = path.join(root, "wt-2");
  try {
    createIsolatedWorktree(repoDir, wt1, "mochiya/t1", baseCommit);
    createIsolatedWorktree(repoDir, wt2, "mochiya/t2", baseCommit);

    // Case 1: Shared lockfile conflict
    fs.writeFileSync(path.join(wt1, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n# t1\n");
    git(wt1, ["add", "."]);
    git(wt1, ["commit", "-m", "t1 lockfile"]);

    fs.writeFileSync(path.join(wt2, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n# t2\n");
    git(wt2, ["add", "."]);
    git(wt2, ["commit", "-m", "t2 lockfile"]);

    const lockRes = integrateSequentially(repoDir, baseCommit, [
      { taskId: "t1", branch: "mochiya/t1", allowedPaths: ["pnpm-lock.yaml"], status: "completed" },
      { taskId: "t2", branch: "mochiya/t2", allowedPaths: ["pnpm-lock.yaml"], status: "completed" },
    ]);
    assert.equal(lockRes.ok, false);
    assert.equal(lockRes.reason, "SHARED_LOCKFILE_CONFLICT");

    // Case 2: Read-only path scope violation
    fs.writeFileSync(path.join(wt1, "contracts/api.ts"), "export type ApiV1 = { ok: false };\n");
    git(wt1, ["add", "."]);
    git(wt1, ["commit", "-m", "violate readonly"]);
    const scopeRes = integrateSequentially(repoDir, baseCommit, [
      { taskId: "t1", branch: "mochiya/t1", allowedPaths: ["src/a", "pnpm-lock.yaml"], readOnlyPaths: ["contracts"], status: "completed" },
    ]);
    assert.equal(scopeRes.ok, false);
    assert.equal(scopeRes.reason, "SCOPE_VIOLATION");
    assert.equal(scopeRes.scopeViolations?.[0]?.reason, "MODIFIED_READ_ONLY_PATH");

    // Case 3: Failed child blocks integration
    const failedRes = integrateSequentially(repoDir, baseCommit, [
      { taskId: "t1", branch: "mochiya/t1", allowedPaths: ["src/a"], status: "failed" },
    ]);
    assert.equal(failedRes.ok, false);
    assert.match(failedRes.reason ?? "", /^CHILD_TASK_FAILED/);

    // Case 4: Uncommitted user edit in base repo blocks worktree creation & integration
    fs.writeFileSync(path.join(repoDir, "src/a/file-a.ts"), "// user dirty edit\n");
    assert.throws(
      () => createIsolatedWorktree(repoDir, path.join(root, "wt-dirty"), "mochiya/dirty", baseCommit),
      /UNCOMMITTED_CHANGES_IN_BASE_REPO/,
    );
    const dirtyInt = integrateSequentially(repoDir, baseCommit, []);
    assert.equal(dirtyInt.ok, false);
    assert.equal(dirtyInt.reason, "UNCOMMITTED_CHANGES_IN_INTEGRATION_REPO");
  } finally {
    removeWorktree(repoDir, wt1, "mochiya/t1");
    removeWorktree(repoDir, wt2, "mochiya/t2");
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("P0-08: failure classification distinguishes quota, infra, code, permission, cancel, and unknown", () => {
  assert.equal(classifyFailure({ errorCode: "rate_limit_exceeded" }).kind, "quota_rate_limit");
  assert.equal(classifyFailure({ message: "5-hour limit reached", rateLimitResetAt: "2026-12-18T05:00:00Z" }).assumeQuotaExhausted, true);

  // Generic error must NOT be treated as quota!
  const unknown = classifyFailure({ exitCode: 1, message: "unexpected provider crash segfault" });
  assert.equal(unknown.kind, "unknown");
  assert.equal(unknown.assumeQuotaExhausted, false);

  assert.equal(classifyFailure({ message: "Request timed out (ECONNRESET)" }).kind, "transient_infra");
  assert.equal(classifyFailure({ exitCode: 2, status: "waiting" }).kind, "permission_or_input_required");
  assert.equal(classifyFailure({ status: "cancelled" }).kind, "cancelled");
  assert.equal(classifyFailure({ errorCode: "test_failed", message: "AssertionError: expected 1 to equal 2" }).kind, "code_test_failure");
  assert.equal(classifyFailure({ errorCode: "quality_gate_failed" }).kind, "design_quality_failure");
});

test("P0-08: lost response after launch prevents double-launch and reconciles on restart", () => {
  const dbFile = path.join(os.tmpdir(), `mochiya-p0-recovery-${Date.now()}.sqlite`);
  const policy = { maxSameFailureRetries: 1, maxModelSwitches: 2, maxAttemptsPerTask: 4 };
  let launchCalls = 0;
  let remoteCreatedThread: string | null = null;

  const flakyLauncher: RemoteLauncher = {
    launch() {
      launchCalls++;
      remoteCreatedThread = "thread-remote-001";
      throw new Error("ECONNRESET after server accepted request");
    },
    lookupByIdempotencyKey() {
      return remoteCreatedThread ? { threadId: remoteCreatedThread, status: "running" } : null;
    },
  };

  try {
    const c1 = new RecoveryController(dbFile);
    const first = c1.dispatchIdempotent(
      {
        idempotencyKey: "run-1:task-1:attempt-1",
        taskId: "task-1",
        attemptNumber: 1,
        providerInstanceId: "claudeAgent",
        model: "claude-sonnet-5-5",
        policy,
      },
      flakyLauncher,
    );
    assert.equal(first.launched, false);
    assert.equal(first.status, "PAUSED_UNKNOWN_OUTCOME");
    assert.equal(launchCalls, 1);
    c1.close();

    // Simulate process restart with same SQLite DB
    const c2 = new RecoveryController(dbFile);
    const afterRestart = c2.dispatchIdempotent(
      {
        idempotencyKey: "run-1:task-1:attempt-1",
        taskId: "task-1",
        attemptNumber: 1,
        providerInstanceId: "claudeAgent",
        model: "claude-sonnet-5-5",
        policy,
      },
      flakyLauncher,
    );
    // Must reconcile existing remote run and NOT invoke launch() a second time!
    assert.equal(afterRestart.launched, false);
    assert.equal(afterRestart.status, "DISPATCHED");
    assert.equal(afterRestart.threadId, "thread-remote-001");
    assert.equal(launchCalls, 1);

    // Double-retry collision guard: account for T3 internal retries against total attempt budget
    const overBudget = c2.dispatchIdempotent(
      {
        idempotencyKey: "run-1:task-1:attempt-4",
        taskId: "task-1",
        attemptNumber: 4,
        internalRetryCount: 1, // T3 workflow agent auto-retried once -> effective 5 > 4
        providerInstanceId: "claudeAgent",
        model: "claude-sonnet-5-5",
        policy,
      },
      flakyLauncher,
    );
    assert.equal(overBudget.launched, false);
    assert.equal(overBudget.status, "FAILED_ATTEMPT_BUDGET_EXHAUSTED");
    c2.close();
  } finally {
    fs.rmSync(dbFile, { force: true });
  }
});
