/**
 * P0-04 / P0-08 / P0-09 / dispatch.md mock scenarios for the quota engine.
 *
 *   node --test poc/quota-and-budget/quota-engine.test.ts
 */
import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import {
  CLAUDE_SUBSCRIPTION_POOL,
  QuotaEngine,
  SqliteStorage,
  StaticQuotaSource,
  claudeBillingFromInit,
  normalizeAgyUsage,
  normalizeClaudeRateLimitEvent,
  normalizeClaudeUsageReport,
  normalizeCodexRateLimits,
  redact,
  snapshotIssue,
  DEFAULT_POLICY,
} from "./quota-engine.ts";
import type { ModelRoute, Policy, PoolSnapshot, WindowKind } from "./quota-engine.ts";
import { POOLS, ROUTES } from "./sample-catalog.ts";

const NOW = "2026-12-18T00:00:00Z";
const TMP = new URL("./.tmp-test/", import.meta.url);

function fixture<T>(name: string): T {
  return JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8")) as T;
}

interface EdgeCases {
  cases: Record<string, { snapshot?: PoolSnapshot; before?: PoolSnapshot; after?: PoolSnapshot; staleOldPlan?: PoolSnapshot; expect?: Record<string, unknown>; settledTask?: { estimate: Record<WindowKind, number>; actual: Record<WindowKind, number>; settledAt: string } }>;
}
const edge = fixture<EdgeCases>("quota-edge-cases.json").cases;

function setup(options: { policy?: Partial<Policy>; routes?: ModelRoute[]; path?: string } = {}) {
  const clock = { now: new Date(NOW) };
  const storage = new SqliteStorage(options.path ?? ":memory:");
  const engine = new QuotaEngine(storage, {
    routes: options.routes ?? ROUTES,
    pools: POOLS,
    policy: options.policy,
    now: () => clock.now,
  });
  return { engine, storage, clock };
}

function snapshot(poolId: string, used5h: number | null, usedWeekly: number | null, extra: Partial<PoolSnapshot> = {}): PoolSnapshot {
  const provider = (ROUTES.find((r) => r.poolId === poolId)?.provider ?? "unknown") as PoolSnapshot["provider"];
  return {
    poolId,
    provider,
    plan: null,
    observedAt: "2026-12-17T23:59:30Z",
    source: "test",
    windows: [
      { windowId: "5h", kind: "5h", usedPercent: used5h, resetsAt: "2026-12-18T03:00:00Z" },
      { windowId: "weekly", kind: "weekly", usedPercent: usedWeekly, resetsAt: "2026-12-24T00:00:00Z" },
    ],
    ...extra,
  };
}

function remaining(engine: QuotaEngine, routeId: string, windowId: string): number {
  const route = ROUTES.find((r) => r.routeId === routeId) as ModelRoute;
  const pool = engine.storage.getPool(route.poolId as string);
  assert.ok(pool, `pool for ${routeId}`);
  const view = engine.windowViews(pool, route).find((w) => w.windowId === windowId);
  assert.ok(view, `window ${windowId} for ${routeId}`);
  return view.effectiveRemaining;
}

function startTask(engine: QuotaEngine, key: string, routeId: string, estimate: Partial<Record<WindowKind, number>>) {
  const r = engine.reserve({ idempotencyKey: key, taskId: key, routeId, estimate });
  assert.equal(r.ok, true, `reserve ${key}: ${r.ok ? "" : r.reason}`);
  assert.equal(engine.claimLaunch(key), true);
  engine.markStarted(key);
}

// ---------------------------------------------------------------------------------------------

describe("normalizers over observed provider output", () => {
  it("agy usage --json: one pool per group, untouched bucket keeps an explicit 0% with no reset", () => {
    const snaps = normalizeAgyUsage(fixture("agy-usage-sample.json"), "2026-12-17T19:40:00Z");
    assert.deepEqual(snaps.map((s) => s.poolId), ["antigravity:gemini", "antigravity:3p"]);
    const gemini = snaps[0];
    assert.deepEqual(gemini.windows.map((w) => [w.windowId, w.usedPercent]), [["weekly", 1.25], ["5h", 5]]);
    const thirdParty = snaps[1];
    assert.deepEqual(thirdParty.windows.map((w) => [w.windowId, w.usedPercent, w.resetsAt]), [["weekly", 0, null], ["5h", 0, null]]);
    assert.equal(snapshotIssue(thirdParty, new Date("2026-12-17T19:41:00Z"), DEFAULT_POLICY), null);
  });

  it("codex account/rateLimits/read: rateLimits and rateLimitsByLimitId collapse into one pool", () => {
    const raw = fixture<{ response: { result: Parameters<typeof normalizeCodexRateLimits>[0] } }>("codex-ratelimits-sample.json");
    const snaps = normalizeCodexRateLimits(raw.response.result, "2026-12-17T19:41:00Z");
    assert.equal(snaps.length, 1);
    assert.equal(snaps[0].poolId, "codex:codex");
    assert.equal(snaps[0].plan, "plus");
    assert.equal(snaps[0].providerBlocked, null);
    assert.deepEqual(snaps[0].windows.map((w) => [w.windowId, w.usedPercent]), [["5h", 32], ["weekly", 7]]);
    assert.equal(snaps[0].windows[0].resetsAt, "2026-12-17T23:43:48.000Z");
  });

  it("claude stream-json rate_limit_event and zero-token /usage describe the same pool", () => {
    const raw = fixture<{ turnEvents: Array<Record<string, unknown>>; usageCommandEvent: { usage_report: Parameters<typeof normalizeClaudeUsageReport>[0] } }>("claude-stream-sample.json");
    const event = raw.turnEvents.find((e) => e.type === "rate_limit_event") as Parameters<typeof normalizeClaudeRateLimitEvent>[0];
    const fromTurn = normalizeClaudeRateLimitEvent(event, "2026-12-17T19:40:57Z", "max");
    assert.equal(fromTurn.poolId, CLAUDE_SUBSCRIPTION_POOL);
    assert.deepEqual(fromTurn.windows.map((w) => [w.windowId, w.usedPercent, w.resetsAt]), [
      ["5h", 2, "2026-12-17T23:20:00.000Z"],
      ["weekly", 10, "2026-12-18T22:00:00.000Z"],
    ]);
    const fromUsage = normalizeClaudeUsageReport(raw.usageCommandEvent.usage_report, "2026-12-17T19:41:32Z", "max");
    assert.equal(fromUsage.poolId, CLAUDE_SUBSCRIPTION_POOL);
    assert.deepEqual(fromUsage.windows.map((w) => [w.windowId, w.usedPercent, w.appliesToModels ?? null]), [
      ["5h", 2, null],
      ["weekly", 11, null],
      ["weekly:fable", 0, ["fable"]],
    ]);
    const init = raw.turnEvents.find((e) => e.type === "system") as { apiKeySource: string };
    assert.equal(claudeBillingFromInit(init), "subscription");
    assert.equal(claudeBillingFromInit({ apiKeySource: "ANTHROPIC_API_KEY" }), "paid-api");
    assert.equal(claudeBillingFromInit({}), "unknown");
  });

  it("fixtures carry no emails, home paths, tokens or non-placeholder account ids", () => {
    for (const name of readdirSync(new URL("./fixtures/", import.meta.url))) {
      const text = readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");
      assert.doesNotMatch(text, /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/, `${name}: email`);
      assert.doesNotMatch(text, /\/home\/|\/Users\/|\\Users\\/, `${name}: home path`);
      assert.doesNotMatch(text, /sk-ant-|Bearer |eyJ[A-Za-z0-9_-]{10,}/, `${name}: token`);
      for (const uuid of text.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi) ?? []) {
        assert.match(uuid, /^00000000-0000-4000-8000-/, `${name}: real-looking uuid`);
      }
    }
  });
});

describe("1. unknown remaining is never treated as 100%", () => {
  for (const name of ["null-remaining", "stale", "expired", "just-past-reset", "anomalous-value"]) {
    it(`${name}: requires refresh and reserves nothing`, () => {
      const { engine, storage } = setup();
      const c = edge[name];
      assert.equal(engine.ingestSnapshot(c.snapshot as PoolSnapshot), "applied");
      const a = engine.assess("codex/gpt", { "5h": 1 });
      assert.equal(a.ok, false);
      assert.equal(a.ok ? "" : a.reason, c.expect?.reason);
      assert.equal(a.ok ? "" : a.action, "refresh");
      const r = engine.reserve({ idempotencyKey: `k-${name}`, taskId: name, routeId: "codex/gpt", estimate: { "5h": 1 } });
      assert.deepEqual(r, { ok: false, reason: c.expect?.reason });
      assert.equal(storage.listReservations("codex:codex").length, 0);
    });
  }

  it("no snapshot at all requires refresh", () => {
    const { engine } = setup();
    assert.deepEqual(engine.assess("codex/gpt", { "5h": 1 }), { ok: false, reason: "no-snapshot", action: "refresh" });
  });

  it("a null window counts as fully used even if read without the validity gate", () => {
    const { engine } = setup();
    engine.ingestSnapshot(edge["null-remaining"].snapshot as PoolSnapshot);
    assert.equal(remaining(engine, "codex/gpt", "primary"), 0);
  });

  it("a fresh read after the reset makes the pool usable again", async () => {
    const { engine } = setup();
    engine.ingestSnapshot(edge["just-past-reset"].snapshot as PoolSnapshot);
    assert.equal(engine.assess("codex/gpt", { "5h": 1 }).ok, false);
    const fresh = snapshot("codex:codex", 0, 7, { plan: "plus", observedAt: "2026-12-17T23:59:59.500Z" });
    fresh.windows[0].resetsAt = "2026-12-18T05:00:00Z";
    assert.deepEqual(await engine.refresh(new StaticQuotaSource("codex-cli", [fresh])), ["applied"]);
    assert.equal(engine.assess("codex/gpt", { "5h": 1 }).ok, true);
  });
});

describe("2. concurrent reservations on one shared pool", () => {
  after(() => rmSync(TMP, { recursive: true, force: true }));

  async function race(round: number) {
    mkdirSync(TMP, { recursive: true });
    const dbPath = fileURLToPath(new URL(`race-${round}.sqlite`, TMP));
    const seed = setup({ path: dbPath });
    seed.engine.ingestSnapshot(snapshot("codex:codex", 90, 10, { plan: "plus" }));
    seed.storage.close();

    const barrier = new SharedArrayBuffer(4);
    const workers = ["a", "b"].map(
      (who) =>
        new Worker(new URL("./race-worker.ts", import.meta.url), {
          workerData: { dbPath, barrier, key: `race-${round}-${who}`, routeId: "codex/gpt", units: 7, nowIso: NOW },
        }),
    );
    const ready = workers.map((w) => new Promise<void>((resolve) => w.on("message", (m: { type: string }) => m.type === "ready" && resolve())));
    const done = workers.map(
      (w) =>
        new Promise<{ ok: boolean; reason: string | null }>((resolve, reject) => {
          w.on("message", (m: { type: string; ok: boolean; reason: string | null }) => m.type === "done" && resolve(m));
          w.on("error", reject);
        }),
    );
    await Promise.all(ready);
    const gate = new Int32Array(barrier);
    Atomics.store(gate, 0, 1);
    Atomics.notify(gate, 0);
    const results = await Promise.all(done);

    const check = setup({ path: dbPath });
    const rows = check.storage.listReservations("codex:codex");
    const left = remaining(check.engine, "codex/gpt", "5h");
    check.storage.close();
    return { results, rows, left };
  }

  it("10 left, two separate connections each ask for 7 at the same instant: exactly one wins (5 rounds)", async () => {
    for (let round = 0; round < 5; round++) {
      const { results, rows, left } = await race(round);
      assert.equal(results.filter((r) => r.ok).length, 1, `round ${round}: ${JSON.stringify(results)}`);
      assert.deepEqual(results.filter((r) => !r.ok).map((r) => r.reason), ["insufficient:5h"]);
      assert.equal(rows.length, 1);
      assert.equal(left, 3);
    }
  });
});

describe("3. models sharing a pool, and pools that must stay separate", () => {
  it("Claude Opus and Sonnet on claudeAgent share one remaining figure after a reservation", () => {
    const { engine } = setup();
    engine.ingestSnapshot(snapshot(CLAUDE_SUBSCRIPTION_POOL, 20, 30, { plan: "max" }));
    engine.ingestSnapshot(snapshot("antigravity:3p", 0, 0));
    assert.equal(engine.reserve({ idempotencyKey: "opus-1", taskId: "t1", routeId: "claudeAgent/opus", estimate: { "5h": 15, weekly: 4 } }).ok, true);
    assert.equal(remaining(engine, "claudeAgent/sonnet", "5h"), 65);
    assert.equal(remaining(engine, "claudeAgent/opus", "5h"), 65);
    assert.equal(remaining(engine, "claudeAgent/sonnet", "weekly"), 66);
    // Same Claude models through Antigravity draw on a different contract: untouched.
    assert.equal(remaining(engine, "antigravity/claude-opus", "5h"), 100);
    assert.equal(engine.reserve({ idempotencyKey: "agy-opus-1", taskId: "t2", routeId: "antigravity/claude-opus", estimate: { "5h": 30 } }).ok, true);
    assert.equal(remaining(engine, "claudeAgent/sonnet", "5h"), 65);
    assert.equal(remaining(engine, "antigravity/claude-sonnet", "5h"), 70);
  });

  it("Gemini Neon and Hydrogen share the Antigravity Gemini pool", () => {
    const { engine } = setup();
    engine.ingestSnapshot(snapshot("antigravity:gemini", 5, 1.25));
    assert.equal(engine.reserve({ idempotencyKey: "neon-1", taskId: "t1", routeId: "antigravity/gemini-neon", estimate: { "5h": 50 } }).ok, true);
    assert.equal(remaining(engine, "antigravity/gemini-hydrogen", "5h"), 45);
    const second = engine.reserve({ idempotencyKey: "hyd-1", taskId: "t2", routeId: "antigravity/gemini-hydrogen", estimate: { "5h": 50 } });
    assert.deepEqual(second, { ok: false, reason: "insufficient:5h" });
  });

  it("a model-scoped weekly window (Claude Fable) only counts that model's work", () => {
    const { engine } = setup();
    const raw = fixture<{ usageCommandEvent: { usage_report: Parameters<typeof normalizeClaudeUsageReport>[0] } }>("claude-stream-sample.json");
    const s = normalizeClaudeUsageReport(raw.usageCommandEvent.usage_report, "2026-12-17T23:59:00Z", "max");
    s.windows[0].resetsAt = "2026-12-18T03:00:00Z";
    engine.ingestSnapshot(s);
    engine.reserve({ idempotencyKey: "opus-w", taskId: "t1", routeId: "claudeAgent/opus", estimate: { "5h": 5, weekly: 3 } });
    engine.reserve({ idempotencyKey: "fable-w", taskId: "t2", routeId: "claudeAgent/fable", estimate: { "5h": 5, weekly: 2 } });
    assert.equal(remaining(engine, "claudeAgent/fable", "weekly:fable"), 98);
    assert.equal(remaining(engine, "claudeAgent/fable", "weekly"), 84);
    const opusRoute = ROUTES.find((r) => r.routeId === "claudeAgent/opus") as ModelRoute;
    const pool = engine.storage.getPool(CLAUDE_SUBSCRIPTION_POOL);
    assert.ok(pool);
    assert.deepEqual(engine.windowViews(pool, opusRoute).map((w) => w.windowId), ["5h", "weekly"]);
  });

  it("two sources reporting the same pool are de-duplicated by observation time", () => {
    const { engine, storage } = setup();
    assert.equal(engine.ingestSnapshot(snapshot(CLAUDE_SUBSCRIPTION_POOL, 20, 30, { plan: "max", observedAt: "2026-12-17T23:59:40Z", source: "claude-usage-command" })), "applied");
    assert.equal(engine.ingestSnapshot(snapshot(CLAUDE_SUBSCRIPTION_POOL, 18, 30, { plan: "max", observedAt: "2026-12-17T23:59:20Z", source: "claude-stream-rate_limit_event" })), "ignored-older");
    assert.equal(engine.ingestSnapshot(snapshot(CLAUDE_SUBSCRIPTION_POOL, 20, 30, { plan: "max", observedAt: "2026-12-17T23:59:40Z", source: "duplicate" })), "ignored-older");
    assert.equal(storage.getPool(CLAUDE_SUBSCRIPTION_POOL)?.snapshot?.source, "claude-usage-command");
    assert.equal(remaining(engine, "claudeAgent/opus", "5h"), 80);
  });
});

describe("4. short window has headroom, weekly window exhausted", () => {
  it("the candidate is excluded and failover goes elsewhere", () => {
    const { engine } = setup();
    engine.ingestSnapshot(edge["short-ok-weekly-exhausted"].snapshot as PoolSnapshot);
    engine.ingestSnapshot(snapshot("codex:codex", 30, 20, { plan: "plus" }));
    for (const routeId of ["claudeAgent/opus", "claudeAgent/sonnet"]) {
      const a = engine.assess(routeId, { "5h": 5, weekly: 1 });
      assert.equal(a.ok, false);
      assert.equal(a.ok ? "" : a.reason, "window-exhausted:weekly");
      assert.equal(a.ok ? "" : a.action, "exclude");
    }
    const f = engine.selectFailover({ taskId: "t1", fromRouteId: "claudeAgent/opus", estimate: { "5h": 5, weekly: 1 }, candidates: ["claudeAgent/sonnet", "codex/gpt"] });
    assert.equal(f.action, "failover");
    assert.equal(f.action === "failover" ? f.routeId : "", "codex/gpt");
    assert.deepEqual(f.rejected, [{ routeId: "claudeAgent/sonnet", reason: "window-exhausted:weekly" }]);
  });
});

describe("5. plan downgrade Max -> Pro", () => {
  it("pauses on the old figures, keeps launched work, and re-evaluates unstarted work after a fresh read", () => {
    const { engine, storage } = setup();
    const c = edge["plan-downgrade"];
    engine.ingestSnapshot(c.before as PoolSnapshot);
    engine.ingestSnapshot(snapshot("codex:codex", 30, 20, { plan: "plus" }));
    assert.equal(storage.getPool(CLAUDE_SUBSCRIPTION_POOL)?.priority, 30);

    startTask(engine, "task-A", "claudeAgent/opus", { "5h": 10, weekly: 2 });
    assert.equal(engine.reserve({ idempotencyKey: "task-B", taskId: "task-B", routeId: "claudeAgent/sonnet", estimate: { "5h": 10, weekly: 2 } }).ok, true);

    engine.markPlanChanged(CLAUDE_SUBSCRIPTION_POOL, "pro", "claude auth status reports subscriptionType pro");
    const paused = storage.getPool(CLAUDE_SUBSCRIPTION_POOL);
    assert.equal(paused?.status, "plan-change-pending");
    assert.equal(paused?.priority, null);
    assert.deepEqual(engine.assess("claudeAgent/opus", { "5h": 1 }), { ok: false, reason: "plan-change-pending", action: "pause" });
    assert.deepEqual(engine.reserve({ idempotencyKey: "task-C", taskId: "task-C", routeId: "claudeAgent/opus", estimate: { "5h": 1 } }), {
      ok: false,
      reason: "plan-change-pending",
    });

    const a = storage.getReservationByKey("task-A");
    assert.equal(a?.state, "started");
    assert.equal(a?.needsReconcile, true);
    assert.equal(storage.getReservationByKey("task-B")?.state, "reserved");

    // A cached read that still says "max" does not lift the pause.
    assert.equal(engine.ingestSnapshot(c.staleOldPlan as PoolSnapshot), "plan-change-pending");
    assert.equal(storage.getPool(CLAUDE_SUBSCRIPTION_POOL)?.status, "plan-change-pending");

    assert.equal(engine.ingestSnapshot(c.after as PoolSnapshot), "applied");
    const resumed = storage.getPool(CLAUDE_SUBSCRIPTION_POOL);
    assert.equal(resumed?.status, "active");
    assert.equal(resumed?.plan, "pro");
    assert.equal(resumed?.priority, 10);

    const [b] = engine.reevaluatePending(
      [{ taskId: "task-B", routeIds: ["claudeAgent/sonnet", "codex/gpt"], estimate: { "5h": 10, weekly: 2 } }],
      "plan changed max -> pro",
    );
    assert.equal(b.chosenRouteId, "codex/gpt");
    assert.match(b.reason, /plan changed max -> pro/);
    assert.equal(storage.getReservationByKey("task-B")?.state, "released");
    assert.equal(storage.getReservationByKey("task-A")?.state, "started");

    const logged = storage.listDecisions().filter((d) => d.kind === "reevaluate" && d.subject === "task-B");
    assert.deepEqual(logged.map((d) => d.outcome), ["released", "chosen"]);
    assert.match(logged[1].reason, /plan changed max -> pro; chose codex\/gpt/);

    assert.equal(engine.reconcile("task-A", "running"), "started");
    assert.equal(storage.getReservationByKey("task-A")?.needsReconcile, false);
  });

  it("a plan change reported by the snapshot itself bumps the epoch and flags in-flight work", () => {
    const { engine, storage } = setup();
    const c = edge["plan-downgrade"];
    engine.ingestSnapshot(c.before as PoolSnapshot);
    startTask(engine, "task-A", "claudeAgent/opus", { "5h": 10 });
    assert.equal(engine.ingestSnapshot(c.after as PoolSnapshot), "plan-changed");
    const pool = storage.getPool(CLAUDE_SUBSCRIPTION_POOL);
    assert.equal(pool?.plan, "pro");
    assert.equal(pool?.planEpoch, 1);
    assert.equal(pool?.priority, 10);
    assert.equal(storage.getReservationByKey("task-A")?.needsReconcile, true);
    // The in-flight hold still counts against the new plan's figures: 100 - 70 - 10.
    assert.equal(remaining(engine, "claudeAgent/opus", "5h"), 20);
  });
});

describe("6. consumption outside the Controller", () => {
  it("does not subtract already-observed work twice and records the unattributed drift", () => {
    const { engine, storage, clock } = setup();
    const c = edge["external-consumption-delta"];
    const task = c.settledTask as NonNullable<typeof c.settledTask>;
    engine.ingestSnapshot(c.before as PoolSnapshot);
    clock.now = new Date("2026-12-17T23:52:00Z");
    startTask(engine, "job-1", "codex/gpt", task.estimate);
    assert.equal(remaining(engine, "codex/gpt", "5h"), 74);

    clock.now = new Date(task.settledAt);
    engine.settle("job-1", task.actual);
    // Settled but not yet visible in a snapshot: counted once, at its actual size.
    assert.equal(remaining(engine, "codex/gpt", "5h"), 75);

    clock.now = new Date(NOW);
    assert.equal(engine.ingestSnapshot(c.after as PoolSnapshot), "applied");
    assert.equal(remaining(engine, "codex/gpt", "5h"), c.expect?.effectiveRemaining5h);
    assert.equal(storage.getReservationByKey("job-1")?.reflected, true);

    const drift = storage.listDrift("codex:codex");
    const fiveHour = drift.find((d) => d.windowId === "5h");
    assert.deepEqual(
      { delta: fiveHour?.observedDelta, attributed: fiveHour?.attributed, unattributed: fiveHour?.unattributed },
      { delta: 8, attributed: c.expect?.attributed5h, unattributed: c.expect?.unattributed5h },
    );
    assert.equal(drift.find((d) => d.windowId === "weekly")?.unattributed, 0);
    const flagged = storage.listDecisions().filter((d) => d.kind === "drift");
    assert.deepEqual(flagged.map((d) => [d.outcome, d.reason]), [["external-consumption", "window 5h"]]);
  });

  it("reporting lag keeps freshly settled work counted until a later snapshot can include it", () => {
    const { engine, storage, clock } = setup({ policy: { reportingLagSeconds: 120 } });
    const c = edge["external-consumption-delta"];
    const task = c.settledTask as NonNullable<typeof c.settledTask>;
    engine.ingestSnapshot(c.before as PoolSnapshot);
    clock.now = new Date("2026-12-17T23:52:00Z");
    startTask(engine, "job-1", "codex/gpt", task.estimate);
    clock.now = new Date("2026-12-17T23:58:30Z");
    engine.settle("job-1", task.actual);
    clock.now = new Date(NOW);
    engine.ingestSnapshot(c.after as PoolSnapshot);
    assert.equal(storage.getReservationByKey("job-1")?.reflected, false);
    assert.equal(remaining(engine, "codex/gpt", "5h"), 67);
  });

  it("a rolled-over window produces no delta", () => {
    const { engine, storage } = setup();
    engine.ingestSnapshot(snapshot("codex:codex", 80, 40, { plan: "plus", observedAt: "2026-12-17T23:50:00Z" }));
    const next = snapshot("codex:codex", 3, 41, { plan: "plus", observedAt: "2026-12-17T23:59:00Z" });
    next.windows[0].resetsAt = "2026-12-18T05:00:00Z";
    engine.ingestSnapshot(next);
    assert.deepEqual(storage.listDrift("codex:codex").map((d) => d.windowId), ["weekly"]);
  });
});

describe("7. failover never moves work onto paid or unknown billing", () => {
  it("blocks paid API and unknown billing targets and leaves the task as it was", () => {
    const { engine, storage } = setup();
    engine.ingestSnapshot(snapshot(CLAUDE_SUBSCRIPTION_POOL, 5, 95, { plan: "max", observedAt: "2026-12-17T23:59:00Z" }));
    startTask(engine, "task-1", "claudeAgent/opus", { "5h": 5 });
    // The running task (plus other use) exhausts the weekly window; it now needs to move.
    engine.ingestSnapshot(edge["short-ok-weekly-exhausted"].snapshot as PoolSnapshot);
    const f = engine.selectFailover({
      taskId: "task-1",
      fromRouteId: "claudeAgent/opus",
      estimate: { "5h": 5, weekly: 1 },
      candidates: ["claudeAgent/sonnet", "anthropicApi/opus", "unknown/mystery"],
    });
    assert.deepEqual(f, {
      action: "blocked",
      workStatePreserved: true,
      rejected: [
        { routeId: "claudeAgent/sonnet", reason: "window-exhausted:weekly" },
        { routeId: "anthropicApi/opus", reason: "billing-paid-api-not-allowed" },
        { routeId: "unknown/mystery", reason: "billing-unknown" },
      ],
    });
    assert.equal(storage.getReservationByKey("task-1")?.state, "started");
    assert.equal(storage.listDecisions().at(-1)?.outcome, "blocked");
  });

  it("a Claude route whose init line shows an API key is treated as paid API", () => {
    const keyed: ModelRoute = {
      routeId: "claudeAgent/opus-keyed",
      provider: "claudeAgent",
      model: "claude-opus-5-5",
      modelFamily: "opus",
      poolId: CLAUDE_SUBSCRIPTION_POOL,
      billing: claudeBillingFromInit({ apiKeySource: "ANTHROPIC_API_KEY" }),
    };
    const { engine } = setup({ routes: [...ROUTES, keyed] });
    engine.ingestSnapshot(snapshot(CLAUDE_SUBSCRIPTION_POOL, 10, 10, { plan: "max" }));
    assert.deepEqual(engine.assess(keyed.routeId, { "5h": 1 }), { ok: false, reason: "billing-paid-api-not-allowed", action: "block" });
  });

  it("even when paid API is allowed by policy, unknown billing stays blocked", () => {
    const { engine } = setup({ policy: { allowPaidApi: true } });
    assert.deepEqual(engine.assess("unknown/mystery", { "5h": 1 }), { ok: false, reason: "billing-unknown", action: "block" });
  });
});

describe("8. unknown dispatch state and duplicate idempotency keys", () => {
  it("a repeated key never holds or launches twice", () => {
    const { engine, storage } = setup();
    engine.ingestSnapshot(snapshot("codex:codex", 10, 10, { plan: "plus" }));
    assert.equal(engine.reserve({ idempotencyKey: "k1", taskId: "t1", routeId: "codex/gpt", estimate: { "5h": 5 } }).ok, true);
    const again = engine.reserve({ idempotencyKey: "k1", taskId: "t1", routeId: "codex/gpt", estimate: { "5h": 5 } });
    assert.equal(again.ok, false);
    assert.equal(again.ok ? "" : again.reason, "duplicate");
    assert.equal(storage.listReservations("codex:codex").length, 1);
    assert.equal(engine.claimLaunch("k1"), true);
    assert.equal(engine.claimLaunch("k1"), false);
  });

  it("a lost launch response requires reconciliation and keeps the budget held", () => {
    const { engine, storage } = setup();
    engine.ingestSnapshot(snapshot("codex:codex", 10, 10, { plan: "plus" }));
    engine.reserve({ idempotencyKey: "k1", taskId: "t1", routeId: "codex/gpt", estimate: { "5h": 20 } });
    assert.equal(engine.claimLaunch("k1"), true);
    engine.markUnknown("k1");

    const retry = engine.reserve({ idempotencyKey: "k1", taskId: "t1", routeId: "codex/gpt", estimate: { "5h": 20 } });
    assert.equal(retry.ok ? "" : retry.reason, "reconcile-required");
    assert.equal(engine.claimLaunch("k1"), false);
    assert.equal(remaining(engine, "codex/gpt", "5h"), 70);

    // T3 shows no thread for it: the key may launch exactly once more.
    assert.equal(engine.reconcile("k1", "not-started"), "reserved");
    assert.equal(engine.claimLaunch("k1"), true);
    assert.equal(engine.claimLaunch("k1"), false);
    engine.markStarted("k1");
    assert.equal(storage.getReservationByKey("k1")?.state, "started");
  });

  it("after a restart, anything mid-launch becomes unknown instead of being relaunched", () => {
    const { engine, storage } = setup();
    engine.ingestSnapshot(snapshot("codex:codex", 10, 10, { plan: "plus" }));
    engine.reserve({ idempotencyKey: "k2", taskId: "t2", routeId: "codex/gpt", estimate: { "5h": 5 } });
    engine.claimLaunch("k2");
    assert.equal(engine.recoverAfterRestart(), 1);
    assert.equal(storage.getReservationByKey("k2")?.state, "unknown");
    assert.equal(engine.claimLaunch("k2"), false);
    assert.equal(engine.reconcile("k2", "completed", { "5h": 4 }), "settled");
    assert.equal(remaining(engine, "codex/gpt", "5h"), 86);
  });
});

describe("9. secrets never reach any persisted SQLite table", () => {
  const secrets = [
    "alice@example.com",
    "/home/alice",
    "/Users/alice",
    "C:\\Users\\alice",
    "/mnt/c/Users/alice",
    "sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAA",
    "ghp_AAAAAAAAAAAAAAAAAAAAAAAAAAAA",
    "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl",
    "Bearer abc.def.ghi",
    "abc.def.ghi",
    "tok-body-987654",
    "KEY999",
    "SECRET999",
    "PROXY999",
    "API999",
    "probe999",
    "cookie_val_two",
    "split_second_half",
    "dXNlcjpwYXNzMTIzNA==",
    "123e4567-e89b-12d3-a456-426614174000",
    "hunter2",
  ];

  it("redact() strips Bearer/Basic/Token (quoted, unquoted, multiline), Cookie, compound keys, emails, paths and ids", () => {
    const text = redact(
      `user alice@example.com at /home/alice/.claude and /Users/alice/x and C:\\Users\\alice\\AppData and /mnt/c/Users/alice/x ` +
        `key sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAA gh ghp_AAAAAAAAAAAAAAAAAAAAAAAAAAAA jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl ` +
        `Authorization: Bearer abc.def.ghi Authorization: Bearer "probe999" Authorization: Basic "probe999" Authorization: Token "probe999" ` +
        `Authorization: Bearer first_half\nsplit_second_half Proxy-Authorization: Basic dXNlcjpwYXNzMTIzNA== ` +
        `Authorization=Bearer tok-body-987654 client_secret=SECRET999 Proxy-Authorization: Token PROXY999 X-ApiKey: API999 ` +
        `password='probe999' password=hunter2 org 123e4567-e89b-12d3-a456-426614174000\n` +
        `Cookie: sid=first; other=cookie_val_two`,
    );
    for (const s of secrets) assert.ok(!text.includes(s), `left ${s} in: ${text}`);
    assert.match(text, /~\/\.claude/);
  });

  it("all four persisted SQLite tables (populated with real rows) never store raw secret values", () => {
    const { engine, storage } = setup();
    // Populate pools + drift via two snapshots at different timestamps
    engine.ingestSnapshot(snapshot("claudeAgent:subscription", 10, 10, { plan: "max", observedAt: NOW, source: "Bearer KEY999" }));
    const reserved = engine.reserve({
      idempotencyKey: "Authorization: Bearer KEY999",
      taskId: "alice@example.com:/home/alice/proj",
      routeId: "claudeAgent/sonnet",
      estimate: { "5h": 5, weekly: 2 },
    });
    assert.equal(reserved.ok, true);
    assert.equal(engine.claimLaunch("Authorization: Bearer KEY999"), true);
    engine.settle("Authorization: Bearer KEY999", { "5h": 4, weekly: 1 });
    engine.ingestSnapshot(snapshot("claudeAgent:subscription", 22, 12, { plan: "max", observedAt: "2026-12-18T00:05:00.000Z", source: "client_secret=SECRET999" }));

    storage.appendDecision({
      at: NOW,
      kind: "adapter-error",
      subject: "codex app-server",
      outcome: "failed",
      reason: "stderr: Authorization: Bearer abc.def.ghi for alice@example.com",
      detail: {
        authorization: "Bearer tok-body-987654",
        client_secret: "SECRET999",
        "Proxy-Authorization": "Token PROXY999",
        "X-ApiKey": "API999",
        nested: { access_token: "hunter2", basic: 'Basic "probe999"', cookie: "a=1; b=cookie_val_two" },
        cwd: "C:\\Users\\alice\\proj",
        wsl: "/mnt/c/Users/alice/proj",
        mac: "/Users/alice/proj",
        apiKey: "sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAA",
        gh: "ghp_AAAAAAAAAAAAAAAAAAAAAAAAAAAA",
        jwt: "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl",
        orgId: "123e4567-e89b-12d3-a456-426614174000",
      },
    });

    const tables = ["decisions", "pools", "reservations", "drift"];
    const allRows: string[] = [];
    for (const t of tables) {
      const rows = storage.db.prepare(`SELECT * FROM ${t}`).all() as Array<Record<string, unknown>>;
      assert.ok(rows.length >= 1, `table ${t} must be non-empty during redaction test`);
      allRows.push(...rows.map((r) => JSON.stringify(r)));
    }
    const raw = allRows.join("\n");
    for (const s of secrets) assert.ok(!raw.includes(s.replace(/\\/g, "\\\\")) && !raw.includes(s), `persisted tables leaked ${s}`);
  });
});
