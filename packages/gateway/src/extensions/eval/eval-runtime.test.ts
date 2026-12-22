import { describe, expect, test } from "bun:test";
import { SANDBOX_POLICY_ENV } from "../../platform/sandbox/sandbox-policy.ts";
import {
  EVAL_CASE_TIMEOUT_MS,
  EVAL_DISCONNECT_TIMEOUT_MS,
  EVAL_RUN_TIMEOUT_MS,
  runEvalSession,
} from "./eval-runtime.ts";
import {
  codeOf,
  echo,
  exactCase,
  fakeFactory,
  hanging,
  SERVICE_ID,
  setupEvalRuntimeTests,
  type ToolImpl,
  text,
} from "./testing/eval-runtime.test-helpers.ts";

const { source, deps, stageEntries } = setupEvalRuntimeTests();

describe("eval runtime constants", () => {
  test("deadlines are the spec's values", () => {
    expect(EVAL_CASE_TIMEOUT_MS).toBe(30_000);
    expect(EVAL_RUN_TIMEOUT_MS).toBe(600_000);
    expect(EVAL_DISCONNECT_TIMEOUT_MS).toBe(2_000);
  });
});

describe("runEvalSession", () => {
  test("every case passes ⇒ score 100; one client; stage gone; client disconnected", async () => {
    const { createClient, created } = fakeFactory([{ tools: { echo } }]);
    const report = await runEvalSession(
      source([exactCase("a", "echo", "hi"), exactCase("b", "echo", "there")]),
      deps(createClient),
    );
    expect(report.score).toBe(100);
    expect(report.cases).toBe(2);
    expect(report.results.map((r) => [r.suite, r.case, r.pass, r.reason])).toEqual([
      ["evals/basic.eval.json", "a", true, null],
      ["evals/basic.eval.json", "b", true, null],
    ]);
    expect(created).toHaveLength(1);
    expect(created[0]?.id.startsWith(`nimbus-eval-${SERVICE_ID}-`)).toBe(true);
    expect(created[0]?.disconnects).toBe(1);
    expect(stageEntries()).toEqual([]);
  });

  test("the spec handed to createClient is keyed by the server key and has no network", async () => {
    const { createClient, created } = fakeFactory([{ tools: { echo } }]);
    await runEvalSession(source([exactCase("a", "echo", "hi")]), deps(createClient));
    const servers = created[0]?.servers ?? {};
    expect(Object.keys(servers)).toEqual([SERVICE_ID]);
    const policy = JSON.parse(servers[SERVICE_ID]?.env[SANDBOX_POLICY_ENV] ?? "null") as {
      id: string;
      permissions: { network: unknown[]; filesystem: { write: unknown[] } };
    };
    expect(policy.id).toBe(`eval.${SERVICE_ID}`);
    expect(policy.permissions.network).toEqual([]);
    expect(policy.permissions.filesystem.write).toEqual([]);
  });

  test("an isError reply is judged against expect.error", async () => {
    const failing: ToolImpl = async () => text("boom", true);
    const { createClient } = fakeFactory([{ tools: { failing, echo } }]);
    const report = await runEvalSession(
      source([
        {
          name: "wants-error",
          tool: "failing",
          input: {},
          expect: { rubric: "exact", value: "boom", error: true },
        },
        exactCase("no-error-wanted", "failing", "boom"),
      ]),
      deps(createClient),
    );
    expect(report.results.map((r) => [r.case, r.pass, r.reason])).toEqual([
      ["wants-error", true, null],
      ["no-error-wanted", false, "tool returned an error"],
    ]);
    expect(report.score).toBe(50);
  });

  test("an unlisted tool or a tool without execute ⇒ unknown-tool, no respawn", async () => {
    const { createClient, created } = fakeFactory([{ tools: { echo, bare: "no-execute" } }]);
    const report = await runEvalSession(
      source([
        exactCase("missing", "nope", "x"),
        exactCase("bare", "bare", "x"),
        exactCase("inherited", "toString", "x"),
        exactCase("ok", "echo", "x"),
      ]),
      deps(createClient),
    );
    expect(report.results.map((r) => r.reason)).toEqual([
      "unknown-tool",
      "unknown-tool",
      "unknown-tool",
      null,
    ]);
    expect(created).toHaveLength(1);
  });

  test("a reply that is not an MCP result ⇒ bad-reply, no respawn", async () => {
    const weird: ToolImpl = async () => "just a string";
    const { createClient, created } = fakeFactory([{ tools: { weird, echo } }]);
    const report = await runEvalSession(
      source([exactCase("weird", "weird", "x"), exactCase("ok", "echo", "y")]),
      deps(createClient),
    );
    expect(report.results.map((r) => r.reason)).toEqual(["bad-reply", null]);
    expect(created).toHaveLength(1);
  });

  test("a hung tool ⇒ timeout, aborted signal, client disconnected, respawn, next case passes", async () => {
    const signals: AbortSignal[] = [];
    const { createClient, created } = fakeFactory([
      { tools: { slow: hanging(signals), echo } },
      { tools: { echo } },
    ]);
    const report = await runEvalSession(
      source([exactCase("slow", "slow", "x"), exactCase("after", "echo", "y")]),
      deps(createClient, { caseTimeoutMs: 20 }),
    );
    expect(report.results.map((r) => [r.case, r.pass, r.reason])).toEqual([
      ["slow", false, "timeout"],
      ["after", true, null],
    ]);
    expect(signals).toHaveLength(1);
    expect(signals[0]?.aborted).toBe(true);
    expect(created).toHaveLength(2);
    expect(created[0]?.disconnects).toBe(1);
    expect(created[1]?.disconnects).toBe(1);
    expect(stageEntries()).toEqual([]);
  });

  test("a hung tool on the LAST case is not followed by a respawn", async () => {
    const { createClient, created } = fakeFactory([{ tools: { slow: hanging([]) } }]);
    const report = await runEvalSession(
      source([exactCase("slow", "slow", "x")]),
      deps(createClient, { caseTimeoutMs: 10 }),
    );
    expect(report.results[0]?.reason).toBe("timeout");
    expect(created).toHaveLength(1);
    expect(stageEntries()).toEqual([]);
  });

  test("a disconnect that never resolves does not block the run", async () => {
    const { createClient, created } = fakeFactory([
      { tools: { slow: hanging([]) }, disconnect: () => new Promise(() => {}) },
      { tools: { echo }, disconnect: async () => Promise.reject(new Error("already gone")) },
    ]);
    const report = await runEvalSession(
      source([exactCase("slow", "slow", "x"), exactCase("after", "echo", "y")]),
      deps(createClient, { caseTimeoutMs: 10, disconnectTimeoutMs: 10 }),
    );
    expect(report.results.map((r) => r.reason)).toEqual(["timeout", null]);
    expect(created).toHaveLength(2);
  });

  test("a throwing tool ⇒ crash and respawn; a synchronous throw counts the same", async () => {
    const throwsAsync: ToolImpl = async () => {
      throw new Error("transport closed");
    };
    const throwsSync: ToolImpl = () => {
      throw new Error("sync");
    };
    const { createClient, created } = fakeFactory([
      { tools: { throwsAsync, echo } },
      { tools: { throwsSync, echo } },
      { tools: { echo } },
    ]);
    const report = await runEvalSession(
      source([
        exactCase("a", "throwsAsync", "x"),
        exactCase("b", "throwsSync", "x"),
        exactCase("c", "echo", "z"),
      ]),
      deps(createClient),
    );
    expect(report.results.map((r) => r.reason)).toEqual(["crash", "crash", null]);
    expect(created).toHaveLength(3);
    expect(created.every((c) => c.disconnects === 1)).toBe(true);
    expect(stageEntries()).toEqual([]);
  });

  test("a respawn whose listing errors ⇒ ERR_EVAL_START_FAILED; every stage removed", async () => {
    const { createClient, created } = fakeFactory([
      { tools: { slow: hanging([]) } },
      { errors: { [SERVICE_ID]: new Error("exited") } },
    ]);
    const code = await codeOf(
      runEvalSession(
        source([exactCase("slow", "slow", "x"), exactCase("after", "echo", "y")]),
        deps(createClient, { caseTimeoutMs: 10 }),
      ),
    );
    expect(code).toBe("ERR_EVAL_START_FAILED");
    expect(created).toHaveLength(2);
    expect(created[1]?.disconnects).toBe(1);
    expect(stageEntries()).toEqual([]);
  });

  test("the first listing errors or throws ⇒ ERR_EVAL_START_FAILED, no case executed", async () => {
    let called = 0;
    const counted: ToolImpl = async () => {
      called += 1;
      return text("x");
    };
    for (const script of [
      { tools: { counted }, errors: { [SERVICE_ID]: "boom" } },
      { tools: { counted }, listThrows: true },
    ]) {
      const { createClient, created } = fakeFactory([script]);
      const code = await codeOf(
        runEvalSession(source([exactCase("a", "counted", "x")]), deps(createClient)),
      );
      expect(code).toBe("ERR_EVAL_START_FAILED");
      expect(created[0]?.disconnects).toBe(1);
    }
    expect(called).toBe(0);
    expect(stageEntries()).toEqual([]);
  });

  test("createClient throwing ⇒ ERR_EVAL_START_FAILED and the stage is removed", async () => {
    const code = await codeOf(
      runEvalSession(
        source([exactCase("a", "echo", "x")]),
        deps(() => {
          throw new Error("bad server config");
        }),
      ),
    );
    expect(code).toBe("ERR_EVAL_START_FAILED");
    expect(stageEntries()).toEqual([]);
  });
});
