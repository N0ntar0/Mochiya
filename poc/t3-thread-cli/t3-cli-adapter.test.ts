import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type AgentRunner,
  type RunResult,
  T3CliError,
  T3ThreadAdapter,
  buildConfigureArgs,
  buildSendArgs,
  buildStartArgs,
  resolveT3Binary,
} from "./t3-cli-adapter.ts";

/** 呼び出しを記録し、キューした応答を順に返す mock runner。 */
function mockRunner(responses: RunResult[]): AgentRunner & { calls: string[][] } {
  const calls: string[][] = [];
  return {
    calls,
    async run(args) {
      calls.push(args);
      const r = responses.shift();
      assert.ok(r, "unexpected extra call");
      return r;
    },
  };
}
const ok = (o: unknown, exitCode = 0): RunResult => ({ exitCode, stdout: JSON.stringify(o), stderr: "" });
const idleThread = { thread: { threadId: "t1", projectId: "p", status: "completed", activeRunId: null, providerInstanceId: "claudeAgent", model: "m", runtimeMode: "full-access", pendingRequestCount: 0 } };
const billing = { claudeAgent: "subscription", codex: "subscription", mystery: "unknown" } as const;

test("start/send/configure の引数構築", () => {
  const m = { provider: "claudeAgent", model: "claude-haiku-5-5", options: { effort: "low" } };
  assert.deepEqual(buildStartArgs("/p", "hi", { model: m, wait: true }), [
    "thread", "start", "--provider", "claudeAgent", "--model", "claude-haiku-5-5", "--option", "effort=low", "--wait", "--json", "/p", "hi",
  ]);
  assert.deepEqual(buildSendArgs("t1", "q", { wait: true, outputSchemaPath: "/s.json" }), [
    "thread", "send", "--output-schema", "/s.json", "--wait", "--json", "t1", "q",
  ]);
  assert.deepEqual(buildConfigureArgs("t1"), ["thread", "configure", "--json", "t1"]);
});

test("exit 0 は completed として JSON を解釈する", async () => {
  const r = mockRunner([ok({ threadId: "t1", runId: "r1", status: "completed", reply: "POC_OK", error: null })]);
  const res = await new T3ThreadAdapter(r, billing).send("t1", "x");
  assert.equal(res.status, "completed");
  assert.equal(res.reply, "POC_OK");
});

test("exit 1 は failed（stdout の JSON から error を保持）", async () => {
  const r = mockRunner([ok({ threadId: "t1", runId: "r", status: "failed", reply: null, error: "boom" }, 1)]);
  const res = await new T3ThreadAdapter(r, billing).send("t1", "x");
  assert.equal(res.status, "failed");
  assert.equal(res.error, "boom");
});

test("exit 2 は needs-input", async () => {
  const r = mockRunner([ok({ threadId: "t1", runId: "r", status: "waiting", reply: null, error: null }, 2)]);
  assert.equal((await new T3ThreadAdapter(r, billing).send("t1", "x")).status, "needs-input");
});

test("想定外の exit code と不正 JSON は T3CliError", async () => {
  await assert.rejects(
    new T3ThreadAdapter(mockRunner([{ exitCode: 137, stdout: "", stderr: "killed" }]), billing).send("t1", "x"),
    T3CliError,
  );
  await assert.rejects(
    new T3ThreadAdapter(mockRunner([{ exitCode: 0, stdout: "not json", stderr: "" }]), billing).send("t1", "x"),
    T3CliError,
  );
});

test("switchModel: idle なら configure を呼び反映を検証する", async () => {
  const spec = { provider: "codex", model: "gpt-6-luna", options: { reasoningEffort: "low" } };
  const r = mockRunner([ok(idleThread), ok({ instanceId: "codex", model: "gpt-6-luna", options: [{ id: "reasoningEffort", value: "low" }] })]);
  const cfg = await new T3ThreadAdapter(r, billing).switchModel("t1", spec);
  assert.equal(cfg.instanceId, "codex");
  assert.deepEqual(r.calls[0], ["thread", "show", "--json", "t1"]);
  assert.equal(r.calls[1]?.[1], "configure");
});

test("switchModel: 実行中スレッドは configure を呼ばず拒否", async () => {
  const busy = { thread: { ...idleThread.thread, status: "running", activeRunId: "r9" } };
  const r = mockRunner([ok(busy)]);
  await assert.rejects(new T3ThreadAdapter(r, billing).switchModel("t1", { provider: "codex", model: "x" }), /not idle/);
  assert.equal(r.calls.length, 1);
});

test("switchModel: 入力待ち(pendingRequestCount>0)も拒否", async () => {
  const waiting = { thread: { ...idleThread.thread, pendingRequestCount: 1 } };
  await assert.rejects(new T3ThreadAdapter(mockRunner([ok(waiting)]), billing).switchModel("t1", { provider: "codex", model: "x" }), /not idle/);
});

test("課金区分 unknown の provider は show すら呼ばず拒否", async () => {
  const r = mockRunner([]);
  const a = new T3ThreadAdapter(r, billing);
  await assert.rejects(a.switchModel("t1", { provider: "mystery", model: "m" }), /billing unknown/);
  await assert.rejects(a.start("/p", "hi", { model: { provider: "not-listed", model: "m" } }), /billing unknown/);
  assert.equal(r.calls.length, 0);
});

test("configure が要求と異なる値を返したら検出する（slug 未検証対策）", async () => {
  const r = mockRunner([ok(idleThread), ok({ instanceId: "claudeAgent", model: "other", options: [] })]);
  await assert.rejects(new T3ThreadAdapter(r, billing).switchModel("t1", { provider: "claudeAgent", model: "claude-sonnet-5-5" }), /did not apply/);
});

const base = { platform: "linux" as const, home: "/home/u", readdir: () => ["sha256-bbb", "sha256-aaa", "other"] };

test("バイナリ解決: MOCHIYA_T3_BIN が最優先", () => {
  const p = resolveT3Binary({ ...base, env: { MOCHIYA_T3_BIN: "/x/t3", PATH: "/usr/bin" }, exists: () => true });
  assert.equal(p, "/x/t3");
  assert.equal(resolveT3Binary({ ...base, env: { MOCHIYA_T3_BIN: "/x/t3" }, exists: () => false }), null);
});

test("バイナリ解決: PATH → WSL2 runtime の順", () => {
  const onPath = resolveT3Binary({ ...base, env: { PATH: "/a:/usr/local/bin" }, exists: (p) => p === "/usr/local/bin/t3" });
  assert.equal(onPath, "/usr/local/bin/t3");
  const wsl = resolveT3Binary({
    ...base, env: { PATH: "/a" },
    exists: (p) => p === "/home/u/.t3/wsl-runtime" || p === "/home/u/.t3/wsl-runtime/sha256-aaa/t3",
  });
  assert.equal(wsl, "/home/u/.t3/wsl-runtime/sha256-aaa/t3");
});

test("バイナリ解決: Windows は t3.exe を PATH から探す / 見つからなければ null", () => {
  const w = resolveT3Binary({ ...base, platform: "win32", env: { PATH: "C:\\bin;C:\\t3" }, exists: (p) => p.endsWith("t3.exe") && p.includes("C:\\t3") });
  assert.ok(w?.endsWith("t3.exe"));
  assert.equal(resolveT3Binary({ ...base, env: { PATH: "" }, exists: () => false }), null);
});
