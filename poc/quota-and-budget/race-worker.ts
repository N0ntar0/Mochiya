/**
 * One contender in the concurrent-reservation test. Each worker opens its own SQLite connection to
 * the same file (as two Controller processes would), waits on a shared barrier, then reserves.
 */
import { parentPort, workerData } from "node:worker_threads";
import { QuotaEngine, SqliteStorage } from "./quota-engine.ts";
import { POOLS, ROUTES } from "./sample-catalog.ts";

interface RaceInput {
  dbPath: string;
  barrier: SharedArrayBuffer;
  key: string;
  routeId: string;
  units: number;
  nowIso: string;
}

const input = workerData as RaceInput;
const storage = new SqliteStorage(input.dbPath);
const engine = new QuotaEngine(storage, { routes: ROUTES, pools: POOLS, now: () => new Date(input.nowIso) });
const gate = new Int32Array(input.barrier);

parentPort?.postMessage({ type: "ready" });
Atomics.wait(gate, 0, 0);
const result = engine.reserve({ idempotencyKey: input.key, taskId: input.key, routeId: input.routeId, estimate: { "5h": input.units } });
storage.close();
parentPort?.postMessage({ type: "done", ok: result.ok, reason: result.ok ? null : result.reason });
