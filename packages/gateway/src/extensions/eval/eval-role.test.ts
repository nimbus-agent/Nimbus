import { describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type EvalBaselineDocument,
  type EvalRecordDocument,
  type EvalReport,
  type EvalRoleDocument,
  parseEvalBaselineDocument,
} from "@nimbus-dev/registry-format";
import {
  adaptEvalClient,
  defaultEvalBaselineRun,
  defaultEvalRecordRun,
  defaultEvalRun,
  type EvalRoleDeps,
  evalServerDefs,
  exitAfterFlush,
  normaliseEvalReply,
  REAL_EVAL_LOADERS,
  REAL_ROLE_DEPS,
  runEvalRole,
} from "./eval-role.ts";
import { EvalRunError } from "./eval-source.ts";

const REPORT = { score: 1 } as unknown as EvalReport;

interface Harness {
  deps: EvalRoleDeps;
  out: string[];
  err: string[];
  exits: number[];
  calls: { packageDir: string; suiteFile?: string }[];
  baselineCalls: { packageDir: string }[];
  recordCalls: { packageDir: string; inputsFile: string }[];
}

function harness(
  run: EvalRoleDeps["run"],
  runBaseline: EvalRoleDeps["runBaseline"] = async () => BASELINE_OK,
  runRecord: EvalRoleDeps["runRecord"] = async () => RECORD_OK,
): Harness {
  const out: string[] = [];
  const err: string[] = [];
  const exits: number[] = [];
  const calls: { packageDir: string; suiteFile?: string }[] = [];
  const baselineCalls: { packageDir: string }[] = [];
  const recordCalls: { packageDir: string; inputsFile: string }[] = [];
  const deps: EvalRoleDeps = {
    writeStdout: (s) => out.push(s),
    writeStderr: (s) => err.push(s),
    exit: (c) => exits.push(c),
    run: (a) => {
      calls.push(a);
      return run(a);
    },
    runBaseline: (a) => {
      baselineCalls.push(a);
      return runBaseline(a);
    },
    runRecord: (a) => {
      recordCalls.push(a);
      return runRecord(a);
    },
  };
  return { deps, out, err, exits, calls, baselineCalls, recordCalls };
}

const BASELINE_OK: EvalBaselineDocument = {
  ok: true,
  extensionId: "a.b",
  version: "1.0.0",
  baseline: { scorer: 1, passed: true, tools: 3 },
};

const RECORD_OK: EvalRecordDocument = {
  ok: true,
  extensionId: "a.b",
  version: "1.0.0",
  suite: { format: 1, name: "rec", cases: [] },
  skipped: [],
};

const OK: EvalRoleDocument = { ok: true, extensionId: "a.b", version: "1.0.0", report: REPORT };

describe("runEvalRole", () => {
  test.each([
    [[]],
    [["--suite", "x"]],
    [["--package"]],
    [["--package", "/p", "--bogus"]],
    [["--package", "/p", "--suite"]],
    [["--package", "/p", "--package", "/q"]],
    [["--package", "/p", "--suite", "a", "--suite", "b"]],
    [["stray"]],
    [["--package", "--json"]],
    [["--package", "/p", "--suite", "--json"]],
  ])("usage error %j exits 2 with empty stdout", async (argv) => {
    const h = harness(async () => OK);
    await runEvalRole(argv, h.deps);
    expect(h.out).toEqual([]);
    expect(h.exits).toEqual([2]);
    expect(h.err.join("")).toContain("usage");
    expect(h.calls).toEqual([]);
  });

  test("success writes exactly one parseable line and exits 0", async () => {
    const h = harness(async () => OK);
    await runEvalRole(["--package", "/p", "--suite", "s.eval.json", "--json"], h.deps);
    expect(h.out).toHaveLength(1);
    expect(h.out[0]?.endsWith("\n")).toBe(true);
    expect(JSON.parse(h.out[0] ?? "")).toEqual(OK);
    expect(h.exits).toEqual([0]);
    expect(h.calls).toEqual([{ packageDir: "/p", suiteFile: "s.eval.json" }]);
  });

  test("--baseline prints exactly one document the validator accepts, and never calls run", async () => {
    const h = harness(async () => OK);
    await runEvalRole(["--package", "/p", "--baseline", "--json"], h.deps);
    expect(h.out).toHaveLength(1);
    expect(parseEvalBaselineDocument(h.out[0] ?? "")).toEqual(BASELINE_OK);
    expect(h.baselineCalls).toEqual([{ packageDir: "/p" }]);
    expect(h.calls).toEqual([]);
    expect(h.exits).toEqual([0]);
  });

  test.each([
    [["--package", "/p", "--baseline", "--suite", "x"]],
    [["--package", "/p", "--suite", "x", "--baseline"]],
    [["--package", "/p", "--baseline", "--baseline"]],
    [["--baseline"]],
  ])("baseline usage error %j exits 2 with empty stdout", async (argv) => {
    const h = harness(async () => OK);
    await runEvalRole(argv, h.deps);
    expect(h.out).toEqual([]);
    expect(h.exits).toEqual([2]);
    expect(h.baselineCalls).toEqual([]);
    expect(h.calls).toEqual([]);
  });

  test("a baseline EvalRunError prints ok:false and still exits 0", async () => {
    const h = harness(
      async () => OK,
      async () => {
        throw new EvalRunError("ERR_EVAL_SANDBOX_UNAVAILABLE", "no sandbox");
      },
    );
    await runEvalRole(["--package", "/p", "--baseline"], h.deps);
    expect(parseEvalBaselineDocument(h.out[0] ?? "")).toEqual({
      ok: false,
      error: { code: "ERR_EVAL_SANDBOX_UNAVAILABLE", message: "no sandbox" },
    });
    expect(h.exits).toEqual([0]);
  });

  test("console output during a baseline run goes to stderr", async () => {
    const h = harness(
      async () => OK,
      async () => {
        console.log("baseline noise");
        return BASELINE_OK;
      },
    );
    await runEvalRole(["--package", "/p", "--baseline"], h.deps);
    expect(h.out).toHaveLength(1);
    expect(h.err.join("")).toContain("baseline noise");
  });

  test("--record prints one record document and never calls run or baseline", async () => {
    const abs = join(tmpdir(), "inputs.json");
    const h = harness(async () => OK);
    await runEvalRole(["--package", "/p", "--record", abs, "--json"], h.deps);
    expect(h.out).toHaveLength(1);
    expect(JSON.parse(h.out[0] ?? "")).toEqual(RECORD_OK);
    expect(h.recordCalls).toEqual([{ packageDir: "/p", inputsFile: abs }]);
    expect(h.calls).toEqual([]);
    expect(h.baselineCalls).toEqual([]);
    expect(h.exits).toEqual([0]);
  });

  test.each([
    [["--package", "/p", "--record", "ABS", "--suite", "x"]],
    [["--package", "/p", "--suite", "x", "--record", "ABS"]],
    [["--package", "/p", "--record", "ABS", "--baseline"]],
    [["--package", "/p", "--baseline", "--record", "ABS"]],
    [["--package", "/p", "--record", "ABS", "--record", "ABS"]],
    [["--package", "/p", "--record", "relative/inputs.json"]],
    [["--package", "/p", "--record"]],
    [["--record", "ABS"]],
  ])("record usage error %j exits 2 with empty stdout", async (argv) => {
    const abs = join(tmpdir(), "inputs.json");
    const h = harness(async () => OK);
    await runEvalRole(
      argv.map((a) => (a === "ABS" ? abs : a)),
      h.deps,
    );
    expect(h.out).toEqual([]);
    expect(h.exits).toEqual([2]);
    expect(h.recordCalls).toEqual([]);
  });

  test("a record EvalRunError prints ok:false and exits 0", async () => {
    const h = harness(
      async () => OK,
      async () => BASELINE_OK,
      async () => {
        throw new EvalRunError("ERR_EVAL_SANDBOX_UNAVAILABLE", "no sandbox");
      },
    );
    await runEvalRole(["--package", "/p", "--record", join(tmpdir(), "i.json")], h.deps);
    expect(JSON.parse(h.out[0] ?? "")).toEqual({
      ok: false,
      error: { code: "ERR_EVAL_SANDBOX_UNAVAILABLE", message: "no sandbox" },
    });
    expect(h.exits).toEqual([0]);
  });

  test("without --suite the suiteFile key is absent", async () => {
    const h = harness(async () => OK);
    await runEvalRole(["--package", "/p"], h.deps);
    expect(h.calls).toEqual([{ packageDir: "/p" }]);
  });

  test("an EvalRunError maps to ok:false with its code", async () => {
    const h = harness(async () => {
      throw new EvalRunError("ERR_EVAL_NO_SUITES", "none");
    });
    await runEvalRole(["--package", "/p"], h.deps);
    expect(JSON.parse(h.out[0] ?? "")).toEqual({
      ok: false,
      error: { code: "ERR_EVAL_NO_SUITES", message: "none" },
    });
    expect(h.exits).toEqual([0]);
  });

  test("an unknown throw maps to ERR_EVAL_INTERNAL", async () => {
    const h = harness(async () => {
      throw new Error("boom");
    });
    await runEvalRole(["--package", "/p"], h.deps);
    expect(JSON.parse(h.out[0] ?? "")).toEqual({
      ok: false,
      error: { code: "ERR_EVAL_INTERNAL", message: "boom" },
    });
  });

  test("a non-Error throw is stringified", async () => {
    const h = harness(async () => {
      throw "plain";
    });
    await runEvalRole(["--package", "/p"], h.deps);
    expect(JSON.parse(h.out[0] ?? "").error.message).toBe("plain");
  });

  test("console.log inside run lands on stderr and is restored afterwards", async () => {
    const before = { log: console.log, info: console.info, debug: console.debug };
    const h = harness(async () => {
      console.log("noise");
      console.info("info", 1);
      console.debug("dbg");
      return OK;
    });
    await runEvalRole(["--package", "/p"], h.deps);
    expect(h.out).toHaveLength(1);
    const err = h.err.join("");
    expect(err).toContain("noise");
    expect(err).toContain("info 1");
    expect(err).toContain("dbg");
    expect(console.log).toBe(before.log);
    expect(console.info).toBe(before.info);
    expect(console.debug).toBe(before.debug);
  });

  test("the document is written while console output still goes to stderr", async () => {
    const before = console.log;
    const h = harness(async () => OK);
    const write = h.deps.writeStdout;
    let redirectedAtWrite = false;
    h.deps.writeStdout = (s) => {
      redirectedAtWrite = console.log !== before;
      console.log("late library line");
      write(s);
    };
    await runEvalRole(["--package", "/p"], h.deps);
    expect(redirectedAtWrite).toBe(true);
    expect(h.out).toHaveLength(1);
    expect(h.err.join("")).toContain("late library line");
    expect(console.log).toBe(before);
  });

  test("console is restored even when run throws", async () => {
    const before = console.log;
    const h = harness(async () => {
      throw new Error("x");
    });
    await runEvalRole(["--package", "/p"], h.deps);
    expect(console.log).toBe(before);
  });
});

describe("error-reply adapter", () => {
  const hidden = (content: unknown) => (o: unknown) =>
    (o as { __c?: unknown }).__c === undefined ? undefined : content;

  test("server definitions carry onToolError: return", () => {
    const defs = evalServerDefs({ s: { command: "c", args: ["a"], env: {} } });
    expect(Object.values(defs)[0]).toEqual({
      command: "c",
      args: ["a"],
      env: {},
      onToolError: "return",
    });
  });

  test("a raw envelope with isError passes through unchanged", () => {
    const raw = { content: [{ type: "text", text: "no" }], isError: true };
    expect(normaliseEvalReply(raw, () => undefined)).toBe(raw);
  });

  test("structuredContent with hidden content normalises to {content}", () => {
    const content = [{ type: "text", text: "hi" }];
    expect(normaliseEvalReply({ __c: 1, x: 2 }, hidden(content))).toEqual({ content });
  });

  test("scalars and objects without hidden content pass through", () => {
    expect(normaliseEvalReply(5, hidden([]))).toBe(5);
    expect(normaliseEvalReply(null, hidden([]))).toBeNull();
    const o = { y: 1 };
    expect(normaliseEvalReply(o, () => undefined)).toBe(o);
  });

  test("adaptEvalClient normalises execute results and forwards disconnect", async () => {
    let disconnected = 0;
    const content = [{ type: "text", text: "hi" }];
    const client = adaptEvalClient(
      {
        disconnect: async () => {
          disconnected++;
        },
        listToolsWithErrors: async () => ({
          tools: {
            a: { execute: async () => ({ __c: 1 }) },
            b: { description: "no execute" },
          },
          errors: { e: 1 },
        }),
      },
      hidden(content),
    );
    const { tools, errors } = await client.listToolsWithErrors();
    const [toolA, toolB] = Object.values(tools);
    expect(errors).toEqual({ e: 1 });
    expect(await toolA?.execute?.({})).toEqual({ content });
    expect(toolB?.execute).toBeUndefined();
    await client.disconnect();
    expect(disconnected).toBe(1);
  });
});

describe("the real role dependencies", () => {
  test("the stdout and stderr writers accept a write; run is defaultEvalRun", () => {
    expect(() => REAL_ROLE_DEPS.writeStdout("")).not.toThrow();
    expect(() => REAL_ROLE_DEPS.writeStderr("")).not.toThrow();
    expect(REAL_ROLE_DEPS.run).toBe(defaultEvalRun);
    expect(REAL_ROLE_DEPS.runBaseline).toBe(defaultEvalBaselineRun);
    expect(REAL_ROLE_DEPS.runRecord).toBe(defaultEvalRecordRun);
  });

  test("exitAfterFlush exits only once the stdout flush callback runs", () => {
    const exits: number[] = [];
    let flush: (() => void) | undefined;
    exitAfterFlush(
      7,
      {
        write: (_s, cb) => {
          flush = cb;
          return true;
        },
      },
      (c) => {
        exits.push(c);
      },
    );
    expect(exits).toEqual([]);
    flush?.();
    expect(exits).toEqual([7]);
  });

  test("the real loaders resolve without spawning anything", async () => {
    const mcp = await REAL_EVAL_LOADERS.mcp();
    const client = mcp.createClient(`nimbus-eval-role-test-${crypto.randomUUID()}`, {});
    await client.disconnect();
    expect(mcp.readContent({})).toBeUndefined();
    const canConfine = await REAL_EVAL_LOADERS.canConfine();
    const verdict = canConfine({
      id: "eval.role-test",
      permissions: { network: [], filesystem: { read: [], write: [] } },
    });
    expect(verdict === null || typeof verdict === "string").toBe(true);
    expect(typeof (await REAL_EVAL_LOADERS.sandboxDir())).toBe("string");
    expect((await REAL_EVAL_LOADERS.runtimeReadPaths()).length).toBeGreaterThan(0);
  });

  test("the real listing client factory builds a client that disconnects without spawning", async () => {
    const create = await REAL_EVAL_LOADERS.listingClient();
    const client = create(`nimbus-eval-listing-test-${crypto.randomUUID()}`, {});
    expect(typeof client.disconnect).toBe("function");
    await client.disconnect();
  });
});
