/**
 * Phase 0 Independent Review HIGH 7 Regression & Counterexample Suite.
 *
 * - HIGH-6 (Authorization: Bearer redaction) is FIXED now and asserts safe behavior.
 * - HIGH-1..5 and HIGH-7 pin the exact counterexamples on the frozen Phase 0 PoCs so that:
 *     1) The known PoC defects are documented and never silently forgotten or reused in src/.
 *     2) Phase 2 (AO-007..010) inherits these exact counterexample vectors as mandatory
 *        safe-rejection acceptance gates on production src/ modules.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import {
  QuotaEngine,
  SqliteStorage,
  normalizeClaudeRateLimitEvent,
  normalizeClaudeUsageReport,
  redact,
  redactValue,
  type PoolSnapshot,
} from "../quota-and-budget/quota-engine.ts";
import { POOLS, ROUTES } from "../quota-and-budget/sample-catalog.ts";
import { T3ThreadAdapter, type AgentRunner, type RunResult } from "../t3-thread-cli/t3-cli-adapter.ts";
import { RecoveryController } from "../worktree-and-recovery/recovery-controller.ts";
import { createIsolatedWorktree, integrateSequentially, removeWorktree } from "../worktree-and-recovery/worktree-integrator.ts";

const NOW = "2026-12-18T00:00:00.000Z";
const RESETS_5H = "2026-12-18T05:00:00.000Z";
const RESETS_7D = "2026-12-25T00:00:00.000Z";

function setupQuotaEngine() {
  const storage = new SqliteStorage(":memory:");
  const engine = new QuotaEngine(storage, {
    pools: POOLS,
    routes: ROUTES,
    now: () => new Date(NOW),
  });
  return { storage, engine };
}

function makeSnapshot(poolId: string, used5h: number, used7d: number, plan = "max"): PoolSnapshot {
  return {
    poolId,
    provider: poolId.startsWith("claude") ? "claudeAgent" : "codex",
    plan,
    observedAt: NOW,
    source: "gate-fixture",
    windows: [
      { windowId: "5h", kind: "5h", usedPercent: used5h, resetsAt: RESETS_5H },
      { windowId: "weekly", kind: "weekly", usedPercent: used7d, resetsAt: RESETS_7D },
    ],
  };
}

describe("HIGH-6 [FIXED]: Authorization: Bearer, compound keys, and 4-table SQLite persistence redaction", () => {
  it("strips secret bodies from free text, structured objects, and all 4 non-empty SQLite tables", () => {
    const secretBodies = [
      "abc.def.ghi",
      "secret_live_token_99999",
      "KEY999",
      "SECRET999",
      "PROXY999",
      "API999",
      "probe999",
      "cookie_tail_secret",
      "multiline_token_tail",
      "dXNlcjpwYXNzMTIzNA==",
      "hunter2",
      "sk-ant-api03-BBBBBBBBBBBBBBBBBBBBBBBB",
      "alice@example.com",
      "/home/alice",
    ];

    const freeText = redact(
      'HTTP 401 Authorization: Bearer abc.def.ghi; Authorization=Bearer secret_live_token_99999; ' +
        'Authorization: Bearer "probe999"; Authorization: Basic "probe999"; Authorization: Token "probe999"; ' +
        "Authorization: Bearer line1\nmultiline_token_tail; " +
        "Proxy-Authorization: Basic dXNlcjpwYXNzMTIzNA==; Proxy-Authorization: Token PROXY999; " +
        "client_secret=SECRET999; X-ApiKey: API999; password='probe999'; password=hunter2; " +
        "key=sk-ant-api03-BBBBBBBBBBBBBBBBBBBBBBBB\nCookie: sid=one; tok=cookie_tail_secret",
    );
    for (const s of secretBodies) {
      assert.ok(!freeText.includes(s), `redact() leaked secret body "${s}" in: ${freeText}`);
    }

    const structured = redactValue({
      Authorization: "Bearer abc.def.ghi",
      client_secret: "SECRET999",
      "Proxy-Authorization": "Token PROXY999",
      "X-ApiKey": "API999",
      nested: {
        authorization: "Bearer secret_live_token_99999",
        header: 'Authorization: Bearer "probe999"',
        api_key: "sk-ant-api03-BBBBBBBBBBBBBBBBBBBBBBBB",
        cookie: "a=1; b=cookie_tail_secret",
      },
    });
    const structuredJson = JSON.stringify(structured);
    for (const s of secretBodies) {
      assert.ok(!structuredJson.includes(s), `redactValue() leaked secret body "${s}" in: ${structuredJson}`);
    }

    const { storage, engine } = setupQuotaEngine();
    // Populate pools, reservations, drift, and decisions with real rows carrying synthetic secrets.
    engine.ingestSnapshot({ ...makeSnapshot("claudeAgent:subscription", 10, 10, "max"), source: "Bearer KEY999" });
    const res = engine.reserve({
      idempotencyKey: "Authorization: Bearer KEY999",
      taskId: "alice@example.com:/home/alice/proj",
      routeId: "claudeAgent/sonnet",
      estimate: { "5h": 5, weekly: 2 },
    });
    assert.equal(res.ok, true);
    assert.equal(engine.claimLaunch("Authorization: Bearer KEY999"), true);
    engine.settle("Authorization: Bearer KEY999", { "5h": 4, weekly: 1 });
    engine.ingestSnapshot({
      ...makeSnapshot("claudeAgent:subscription", 22, 12, "max"),
      observedAt: "2026-12-18T00:05:00.000Z",
      source: "client_secret=SECRET999",
    });
    engine.markPlanChanged("claudeAgent:subscription", "pro", "Authorization: Bearer abc.def.ghi");
    storage.appendDecision({
      at: NOW,
      kind: "adapter-error",
      subject: "claude",
      outcome: "failed",
      reason: 'Authorization: Bearer "probe999" Proxy-Authorization: Token PROXY999',
      detail: {
        authorization: "Bearer secret_live_token_99999",
        client_secret: "SECRET999",
        "X-ApiKey": "API999",
        password: "hunter2",
      },
    });

    const tables = ["decisions", "pools", "reservations", "drift"];
    const rowsDump: string[] = [];
    for (const t of tables) {
      const rows = storage.db.prepare(`SELECT * FROM ${t}`).all() as Array<Record<string, unknown>>;
      assert.ok(rows.length >= 1, `expected non-empty table ${t} in HIGH-6 persistence test`);
      rowsDump.push(...rows.map((r) => JSON.stringify(r)));
    }
    const dump = rowsDump.join("\n");
    for (const s of secretBodies) {
      assert.ok(!dump.includes(s), `SQLite persisted secret body "${s}"`);
    }
    storage.close();
  });
});

describe("Phase 2 Mandatory Gates (Pinned Counterexamples on Frozen Phase 0 PoCs)", () => {
  it("HIGH-1 [PHASE2_GATE / AO-008]: frozen PoC allows claimLaunch() while pool is plan-change-pending", () => {
    const { storage, engine } = setupQuotaEngine();
    engine.ingestSnapshot(makeSnapshot("claudeAgent:subscription", 10, 10, "max"));
    const res = engine.reserve({
      idempotencyKey: "high1-key",
      taskId: "task-high1",
      routeId: "claudeAgent/sonnet",
      estimate: { "5h": 5, weekly: 2 },
    });
    assert.equal(res.ok, true);

    // Plan shrinks after reserve() but before claimLaunch().
    engine.markPlanChanged("claudeAgent:subscription", "pro", "plan downgrade detected");
    assert.equal(storage.getPool("claudeAgent:subscription")?.status, "plan-change-pending");

    // Counterexample pinned on PoC: PoC erroneously returns true because claimLaunch()
    // does not re-verify pool status/planEpoch/freshness.
    // Phase 2 src/ MUST return false here.
    const pocClaimed = engine.claimLaunch("high1-key");
    assert.equal(pocClaimed, true, "counterexample: frozen PoC fails to block claimLaunch during plan-change-pending");
    storage.close();
  });

  it("HIGH-2 [PHASE2_GATE / AO-008]: frozen PoC accepts negative, NaN, and Infinity estimates, inflating effective remaining", () => {
    const { storage, engine } = setupQuotaEngine();
    engine.ingestSnapshot(makeSnapshot("claudeAgent:subscription", 85, 85, "max"));

    // Counterexample pinned on PoC: negative estimate (-7) passes assess() & reserve(),
    // turning 15% remaining into 22% effective remaining.
    // Phase 2 src/ MUST reject negative, NaN, and non-finite estimates.
    const negRes = engine.reserve({
      idempotencyKey: "high2-neg",
      taskId: "task-high2-neg",
      routeId: "claudeAgent/sonnet",
      estimate: { "5h": -7, weekly: -7 },
    });
    assert.equal(negRes.ok, true, "counterexample: frozen PoC accepts negative estimate");
    const afterNeg = engine.assess("claudeAgent/sonnet", { "5h": 0, weekly: 0 });
    assert.equal(afterNeg.ok, true);
    if (afterNeg.ok) {
      assert.equal(afterNeg.windows[0]?.effectiveRemaining, 22, "counterexample: negative reserve inflated effective remaining from 15 to 22");
    }

    const nanAssess = engine.assess("claudeAgent/sonnet", { "5h": Number.NaN, weekly: Number.NaN });
    assert.equal(nanAssess.ok, true, "counterexample: frozen PoC accepts NaN estimate");
    const negInfAssess = engine.assess("claudeAgent/sonnet", { "5h": Number.NEGATIVE_INFINITY, weekly: 0 });
    assert.equal(negInfAssess.ok, true, "counterexample: frozen PoC accepts -Infinity estimate");
    storage.close();
  });

  it("HIGH-3 [PHASE2_GATE / AO-008]: frozen PoC passes Opus on scoped-only snapshot (windows=[]) and drops scoped window on rate_limit_event", () => {
    const { storage, engine } = setupQuotaEngine();
    const scopedOnly = normalizeClaudeUsageReport(
      {
        rate_limits: {
          limits: [
            { kind: "weekly_scoped", percent: 20, resets_at: RESETS_7D, scope: { model: { display_name: "Sonnet" } } },
          ],
        },
      },
      NOW,
      "max",
    );
    engine.ingestSnapshot(scopedOnly);
    const beforeWindows = storage.getPool("claudeAgent:subscription")?.snapshot?.windows.map((w) => w.windowId) ?? [];
    assert.equal(beforeWindows.includes("weekly:sonnet"), true, "pre-condition: weekly:sonnet present before rate_limit_event");

    // Counterexample 3a: Opus matches zero windows in scoped-only report, yet PoC returns ok: true, windows: [].
    // Phase 2 src/ MUST degrade to unknown when required windows are missing.
    const opusAssess = engine.assess("claudeAgent/opus", { "5h": 5, weekly: 2 });
    assert.equal(opusAssess.ok, true, "counterexample: frozen PoC approves Opus with empty matching windows");
    if (opusAssess.ok) assert.deepEqual(opusAssess.windows, []);

    // Counterexample 3b: A newer rate_limit_event overwrites the snapshot and drops weekly:sonnet.
    // Phase 2 src/ MUST merge windows per-windowId rather than dropping scoped limits.
    const rateEvent = normalizeClaudeRateLimitEvent(
      {
        rate_limit_info: {
          status: "allowed",
          unifiedWindows: {
            five_hour: { utilization: 0.1, resetsAt: Math.floor(Date.parse(RESETS_5H) / 1000) },
            seven_day: { utilization: 0.1, resetsAt: Math.floor(Date.parse(RESETS_7D) / 1000) },
          },
        },
      },
      "2026-12-18T00:01:00.000Z",
      "max",
    );
    engine.ingestSnapshot(rateEvent);
    const mergedWindows = storage.getPool("claudeAgent:subscription")?.snapshot?.windows.map((w) => w.windowId) ?? [];
    assert.equal(mergedWindows.includes("weekly:sonnet"), false, "counterexample: frozen PoC drops scoped window on stream update");
    storage.close();
  });

  it("HIGH-4 [PHASE2_GATE / AO-007 & AO-009]: frozen PoC reopens settled reservation on not-started and allows concurrent attempt for same taskId", () => {
    const { storage, engine } = setupQuotaEngine();
    engine.ingestSnapshot(makeSnapshot("codex:codex", 10, 10, "plus"));
    engine.reserve({ idempotencyKey: "high4-k1", taskId: "task-high4", routeId: "codex/gpt", estimate: { "5h": 5, weekly: 2 } });
    assert.equal(engine.claimLaunch("high4-k1"), true);
    engine.settle("high4-k1", { "5h": 4, weekly: 1 });
    assert.equal(storage.getReservationByKey("high4-k1")?.state, "settled");

    // Counterexample 4a: settled reservation transitions back to reserved on reconcile("not-started")
    // and can be launched a second time. Phase 2 src/ MUST enforce monotonic terminal states.
    assert.equal(engine.reconcile("high4-k1", "not-started"), "reserved");
    assert.equal(engine.claimLaunch("high4-k1"), true, "counterexample: frozen PoC relaunches settled reservation");
    storage.close();

    // Counterexample 4b: RecoveryController allows a second attempt with a different idempotencyKey
    // for the same taskId while attempt 1 is still UNKNOWN_OUTCOME.
    // Phase 2 src/ MUST enforce per-task exclusivity while any attempt is unresolved.
    const rc = new RecoveryController(":memory:");
    const failingLauncher = {
      launch: () => {
        throw new Error("socket hang up");
      },
      lookupByIdempotencyKey: () => null,
    };
    const r1 = rc.dispatchIdempotent(
      {
        idempotencyKey: "task-high4:att-1",
        taskId: "task-high4",
        attemptNumber: 1,
        providerInstanceId: "claudeAgent",
        model: "claude-sonnet-5-5",
        policy: { maxSameFailureRetries: 1, maxModelSwitches: 2, maxAttemptsPerTask: 4 },
      },
      failingLauncher,
    );
    assert.equal(r1.status, "PAUSED_UNKNOWN_OUTCOME");

    const okLauncher = {
      launch: () => ({ threadId: "thread-second" }),
      lookupByIdempotencyKey: () => null,
    };
    const r2 = rc.dispatchIdempotent(
      {
        idempotencyKey: "task-high4:att-2",
        taskId: "task-high4",
        attemptNumber: 2,
        providerInstanceId: "claudeAgent",
        model: "claude-sonnet-5-5",
        policy: { maxSameFailureRetries: 1, maxModelSwitches: 2, maxAttemptsPerTask: 4 },
      },
      okLauncher,
    );
    assert.equal(r2.launched, true, "counterexample: frozen PoC launches second attempt while attempt 1 is UNKNOWN_OUTCOME");
    rc.close();
  });

  it("HIGH-5 [PHASE2_GATE / AO-009]: frozen T3ThreadAdapter allows billing=api, model-less start, and unvalidated send", async () => {
    const calls: string[][] = [];
    const mockRunner: AgentRunner = {
      async run(args: string[]): Promise<RunResult> {
        calls.push(args);
        return {
          exitCode: 0,
          stdout: JSON.stringify({ threadId: "t1", runId: "r1", status: "completed", reply: "ok", error: null }),
          stderr: "",
        };
      },
    };
    const adapter = new T3ThreadAdapter(mockRunner, { paidProvider: "api" });

    // Counterexample 5a: paid "api" billing is not rejected by assertKnownBilling().
    const apiRes = await adapter.start("proj", "hello", { model: { provider: "paidProvider", model: "some-model" } });
    assert.equal(apiRes.status, "completed", "counterexample: frozen PoC allows paid api billing");

    // Counterexample 5b: model-less start() skips billing check completely.
    const noModelRes = await adapter.start("proj", "hello");
    assert.equal(noModelRes.status, "completed", "counterexample: frozen PoC allows model-less start");

    // Counterexample 5c: send() does not verify billing/model/idle/thread lock.
    const sendRes = await adapter.send("t1", "continue");
    assert.equal(sendRes.status, "completed", "counterexample: frozen PoC allows unvalidated send");
    assert.equal(calls.length, 3);
  });

  it("HIGH-7 [PHASE2_GATE / AO-010]: frozen worktree-integrator allows rename from readOnlyPaths into allowedPaths and merges into main", () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mochiya-high7-"));
    const repoDir = path.join(tmpRoot, "repo");
    const wtDir = path.join(tmpRoot, "wt-rename");
    fs.mkdirSync(repoDir, { recursive: true });
    const git = (cwd: string, args: string[]) =>
      execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

    try {
      git(repoDir, ["init", "-b", "main"]);
      git(repoDir, ["config", "user.name", "Mochiya Test"]);
      git(repoDir, ["config", "user.email", "test@example.invalid"]);
      fs.mkdirSync(path.join(repoDir, "contracts"), { recursive: true });
      fs.mkdirSync(path.join(repoDir, "app"), { recursive: true });
      fs.writeFileSync(path.join(repoDir, "contracts", "api.ts"), "export const v = 1;\n");
      fs.writeFileSync(path.join(repoDir, "app", "index.ts"), "export const app = 1;\n");
      git(repoDir, ["add", "-A"]);
      git(repoDir, ["commit", "-m", "base"]);
      const baseCommit = git(repoDir, ["rev-parse", "HEAD"]);

      createIsolatedWorktree(repoDir, wtDir, "task/rename-bypass", baseCommit);
      // Rename a file OUT of readOnlyPaths ("contracts/api.ts") INTO allowedPaths ("app/api.ts").
      git(wtDir, ["mv", "contracts/api.ts", "app/api.ts"]);
      git(wtDir, ["commit", "-m", "rename from read-only into allowed"]);

      // Counterexample pinned on PoC: `git diff --name-only` only reports destination "app/api.ts"
      // for a pure rename, so frozen PoC misses the deletion of "contracts/api.ts" and merges directly into main!
      // Phase 2 src/ MUST use `git diff --name-status -z`, check BOTH endpoints of R/C entries,
      // and refuse merging directly into protected branches like main.
      const res = integrateSequentially(repoDir, baseCommit, [
        {
          taskId: "t-rename",
          branch: "task/rename-bypass",
          allowedPaths: ["app"],
          readOnlyPaths: ["contracts"],
          status: "completed",
        },
      ]);
      assert.equal(res.ok, true, "counterexample: frozen PoC misses readOnlyPaths rename and merges into main");
      assert.equal(fs.existsSync(path.join(repoDir, "contracts", "api.ts")), false);
    } finally {
      removeWorktree(repoDir, wtDir, "task/rename-bypass");
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
