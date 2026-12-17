/**
 * Minimal Controller stand-in for the P0-05 workflow PoC: a workflow `step` runs this as a child
 * process and reads one JSON line back. It feeds a synthetic, fresh snapshot into the real engine,
 * so it shows the integration path and the engine's own decision time, not live quota.
 *
 *   node controller-cli.ts admit --route codex/gpt --units 5 [--used5h 32] [--usedWeekly 7]
 */
import { parseArgs } from "node:util";
import { QuotaEngine, SqliteStorage } from "./quota-engine.ts";
import type { PoolSnapshot } from "./quota-engine.ts";
import { POOLS, ROUTES } from "./sample-catalog.ts";

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    route: { type: "string", default: "codex/gpt" },
    units: { type: "string", default: "5" },
    used5h: { type: "string", default: "32" },
    usedWeekly: { type: "string", default: "7" },
  },
});

if (positionals[0] !== "admit") {
  process.stderr.write("usage: controller-cli.ts admit --route <routeId> --units <n>\n");
  process.exit(2);
}

const started = performance.now();
const route = ROUTES.find((r) => r.routeId === values.route);
const now = new Date();
const storage = new SqliteStorage(":memory:");
const engine = new QuotaEngine(storage, { routes: ROUTES, pools: POOLS, now: () => now });

if (route?.poolId) {
  const snapshot: PoolSnapshot = {
    poolId: route.poolId,
    provider: route.provider,
    plan: null,
    observedAt: now.toISOString(),
    source: "controller-cli-synthetic",
    windows: [
      { windowId: "5h", kind: "5h", usedPercent: Number(values.used5h), resetsAt: new Date(now.getTime() + 3 * 3600_000).toISOString() },
      { windowId: "weekly", kind: "weekly", usedPercent: Number(values.usedWeekly), resetsAt: new Date(now.getTime() + 5 * 86400_000).toISOString() },
    ],
  };
  engine.ingestSnapshot(snapshot);
}

const units = Number(values.units);
const result = engine.reserve({ idempotencyKey: `cli-${values.route}`, taskId: "workflow-step", routeId: values.route, estimate: { "5h": units } });
const assessment = route?.poolId ? engine.assess(values.route, { "5h": 0 }) : null;
const fiveHour = assessment && "windows" in assessment ? assessment.windows?.find((w) => w.windowId === "5h") : undefined;
storage.close();

process.stdout.write(
  JSON.stringify({
    ok: result.ok,
    reason: result.ok ? "reserved" : result.reason,
    routeId: values.route,
    effective5h: fiveHour ? fiveHour.effectiveRemaining : null,
    latencyMs: Math.round((performance.now() - started) * 100) / 100,
  }) + "\n",
);
