/** Mochiya P0-05 extra checks: a failing code step (paused state) and pool queueing. */
import { execFile } from "node:child_process";

const { workflow, step, within, sleep } = T3;

workflow(
  "p0-fail",
  { version: 1, payload: Schema.Struct({}), resumeAfter: ["1 hour"] },
  Effect.fn(function* () {
    // Bad arguments: the Controller CLI exits 2, so the step fails and the run pauses.
    return yield* step(
      "bad-controller-call",
      { returns: Schema.String },
      Effect.tryPromise({
        try: () =>
          new Promise<string>((resolve, reject) =>
            execFile(process.env.MOCHIYA_NODE ?? "node", [process.env.MOCHIYA_CONTROLLER_CLI ?? "", "no-such-command"], (error, stdout) =>
              error ? reject(new Error(`exit ${error.code}`)) : resolve(stdout),
            ),
          ),
        catch: (cause) => new Error(`controller call failed: ${String(cause)}`),
      }),
    );
  }),
);

workflow(
  "p0-pool",
  { version: 1, payload: Schema.Struct({ n: Schema.Number }) },
  Effect.fn(function* (input) {
    yield* within("mochiya-pool", { limit: 2 }, sleep(`hold-${input.n}`, "20 seconds"));
    return input.n;
  }),
);
