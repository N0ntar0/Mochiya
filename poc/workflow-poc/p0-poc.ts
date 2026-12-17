/**
 * Mochiya P0-05 workflow PoC (T3 Code v0.1.16).
 *
 * code step -> external Controller CLI -> pool-limited parallel admission -> store -> branch
 * (stop) -> human approval (ask) -> mock dispatch step -> completed.
 *
 * The Controller CLI path comes from the server's environment (MOCHIYA_CONTROLLER_CLI), so this
 * file holds no machine-specific paths. No `agent` step: the PoC spends no provider quota.
 */
import { execFile } from "node:child_process";

const { workflow, step, ask, within, store, stop, title } = T3;

const Input = Schema.Struct({ mode: Schema.Literals(["approve", "reject", "controller-denies"]) });

const Admission = Schema.Struct({
  ok: Schema.Boolean,
  reason: Schema.String,
  routeId: Schema.String,
  effective5h: Schema.NullOr(Schema.Number),
  latencyMs: Schema.Number,
  wallMs: Schema.Number,
});

const runCount = store.entry("mochiya/p0/run-count", Schema.Number);

/** Runs the Controller CLI once and parses its single JSON line. Fails the step on any error. */
const controller = (args: ReadonlyArray<string>) =>
  Effect.tryPromise({
    try: () =>
      new Promise<unknown>((resolve, reject) => {
        const cli = process.env.MOCHIYA_CONTROLLER_CLI;
        if (!cli) return reject(new Error("MOCHIYA_CONTROLLER_CLI is not set"));
        const started = Date.now();
        execFile(process.env.MOCHIYA_NODE ?? "node", [cli, ...args], { timeout: 20_000 }, (error, stdout) => {
          if (error) return reject(error);
          try {
            resolve({ ...JSON.parse(stdout.trim()), wallMs: Date.now() - started });
          } catch (parseError) {
            reject(parseError);
          }
        });
      }),
    catch: (cause) => new Error(`controller call failed: ${String(cause)}`),
  });

workflow(
  "p0-poc",
  { version: 1, payload: Input, asks: { approval: "Mochiya dispatch approval" } },
  Effect.fn(function* (input, run) {
    yield* title(`Mochiya P0 PoC (${input.mode})`);
    const units = input.mode === "controller-denies" ? "99" : "5";

    // Two admissions side by side, each holding one of two places in a server-wide pool.
    const [codex, claude] = yield* Effect.all(
      [
        within("mochiya-pool", { limit: 2 }, step("admit-codex", { returns: Admission }, controller(["admit", "--route", "codex/gpt", "--units", units]))),
        within("mochiya-pool", { limit: 2 }, step("admit-claude", { returns: Admission }, controller(["admit", "--route", "claudeAgent/opus", "--units", units]))),
      ],
      { concurrency: 2 },
    );

    const count = yield* step(
      "record",
      { returns: Schema.Number },
      Effect.gen(function* () {
        yield* store.entry(`mochiya/p0/admission/${run.id}`, Schema.Struct({ codex: Admission, claude: Admission })).set({ codex, claude });
        const next = yield* runCount.update((current) => (Option.isSome(current) ? current.value + 1 : 1));
        return Option.getOrElse(next, () => 0);
      }),
    );

    if (!codex.ok) return yield* stop(`controller refused codex/gpt: ${codex.reason}`);

    const answer = yield* ask("approve-step", {
      title: "Approve Mochiya P0 mock dispatch?",
      choices: ["approve", "reject"],
      kind: "approval",
      data: { codex, claude },
      timeout: "1 hour",
    });
    if (Option.isNone(answer) || answer.value.choice !== "approve") return yield* stop("not approved");

    const dispatched = yield* step(
      "dispatch-mock",
      { returns: Schema.Struct({ dispatched: Schema.Boolean, idempotencyKey: Schema.String }) },
      Effect.sync(() => ({ dispatched: true, idempotencyKey: `mochiya/${run.id}/codex` })),
    );
    return { approved: true, runCount: count, idempotencyKey: dispatched.idempotencyKey };
  }),
);
