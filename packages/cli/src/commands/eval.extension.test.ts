import { describe, expect, test } from "bun:test";
import { type EvalCliDeps, runEval } from "./eval.ts";
import { harness, report } from "./testing/eval.test-helpers.ts";

describe("runEval --installed", () => {
  test.each([
    [["--installed", "--threshold", "abc"]],
    [["--installed", "--package", "x"]],
    [["--installed", "--suite", "s"]],
    [["--installed", "--extension", "x"]],
    [["--threshold", "5"]],
    [["--extension", "a/b", "--threshold", "5"]],
    [["--installed", "--threshold", "101"]],
    [["--installed", "--threshold", "-1"]],
    [["--installed", "--threshold", "1.5"]],
    [["--installed", "--threshold", " 5"]],
    [["--installed", "--threshold"]],
  ])("usage error %p exits 2 before any client is opened", async (args) => {
    const h = extHarness({});
    expect(await runEval([...args], h.deps)).toBe(2);
    expect(h.connects()).toBe(0);
    expect(h.errs.join("\n")).toContain("usage:");
  });

  const NO_YES =
    "nimbus eval --installed has no --yes: the approval must be answered by a person at a terminal.";
  const NON_TTY =
    "Refusing to evaluate installed extensions in non-TTY mode: the approval must be answered at a terminal.";
  test.each([
    [["--installed", "--yes"], true, NO_YES],
    [["--installed", "-y"], true, NO_YES],
    [["--installed"], false, NON_TTY],
  ] as const)("%p (tty %p) is refused before connecting", async (args, tty, message) => {
    const h = extHarness({ tty });
    expect(await runEval([...args], h.deps)).toBe(2);
    expect(h.connects()).toBe(0);
    expect(h.errs).toEqual([message]);
  });

  function listHarness(threshold: string[], evalRaw: unknown) {
    const h = extHarness({});
    const rpc: { method: string; params: unknown }[] = [];
    let connects = 0;
    const deps: EvalCliDeps = {
      ...h.deps,
      withClient: async (fn) => {
        connects += 1;
        return await fn(async <T>(method: string, params: unknown) => {
          rpc.push({ method, params });
          if (method === "extension.list") {
            return {
              extensions: [{ id: "acme/tool", version: "1.0.0", enabled: 1 }],
              runtimeEnabled: true,
            } as T;
          }
          return evalRaw as T;
        });
      },
    };
    return {
      args: ["--installed", ...threshold],
      deps,
      logs: h.logs,
      rpc,
      connects: () => connects,
    };
  }

  test("runs list and eval inside ONE client session with the default threshold 5", async () => {
    const h = listHarness([], { results: [ipcEntry()] });
    expect(await runEval([...h.args, "--json"], h.deps)).toBe(0);
    expect(h.connects()).toBe(1);
    expect(h.rpc.map((r) => r.method)).toEqual(["extension.list", "extension.eval"]);
    const doc = JSON.parse(h.logs[0] ?? "");
    expect(doc.threshold).toBe(5);
    expect(doc.results[0]).toMatchObject({ id: "acme/tool", local: 50 });
  });

  test.each([["0"], ["100"], ["007"]])("--threshold %s is accepted", async (n) => {
    const h = listHarness(["--threshold", n], { results: [ipcEntry()] });
    expect(await runEval([...h.args, "--json"], h.deps)).toBe(0);
    expect(JSON.parse(h.logs[0] ?? "").threshold).toBe(Number(n));
  });

  test("a client that fails to connect is ERR_EVAL_IPC", async () => {
    const h = extHarness({});
    const deps: EvalCliDeps = {
      ...h.deps,
      withClient: async () => {
        throw new Error("gateway not running");
      },
    };
    expect(await runEval(["--installed", "--json"], deps)).toBe(2);
    expect(JSON.parse(h.logs[0] ?? "")).toEqual({
      ok: false,
      error: { code: "ERR_EVAL_IPC", message: "gateway not running" },
    });
    // Text: the same `eval failed: <CODE>: <message>` as an extension.list / extension.eval failure.
    const t = extHarness({});
    const textDeps: EvalCliDeps = {
      ...t.deps,
      withClient: async () => {
        throw new Error("gateway not running");
      },
    };
    expect(await runEval(["--installed"], textDeps)).toBe(2);
    expect(t.errs).toEqual(["eval failed: ERR_EVAL_IPC: gateway not running"]);
  });

  test("a client failure AFTER the run returned keeps its exit code and prints no second document", async () => {
    for (const [evalRaw, want] of [
      [{ results: [ipcEntry()] }, 0],
      [{ results: "bad" }, 2],
    ] as const) {
      const h = listHarness([], evalRaw);
      const inner = h.deps.withClient;
      if (inner === undefined) throw new Error("listHarness supplies withClient");
      const deps: EvalCliDeps = {
        ...h.deps,
        withClient: async (fn) => {
          await inner(fn);
          throw new Error("disconnect failed");
        },
      };
      expect(await runEval([...h.args, "--json"], deps)).toBe(want);
      expect(h.logs).toHaveLength(1);
      expect(h.logs[0]).not.toContain("disconnect failed");
    }
  });
});

function ipcEntry(): Record<string, unknown> {
  return { id: "acme/tool", version: "1.0.0", ok: true, report: report() };
}

function extHarness(opts: {
  raw?: unknown;
  entry?: Record<string, unknown>;
  rpcError?: Error;
  tty?: boolean;
}) {
  const h = harness({});
  const rpc: { method: string; params: unknown }[] = [];
  let connects = 0;
  const deps: EvalCliDeps = {
    ...h.deps,
    isTTY: () => opts.tty ?? true,
    withClient: async (fn) => {
      connects += 1;
      return await fn(async <T>(method: string, params: unknown) => {
        rpc.push({ method, params });
        if (opts.rpcError) throw opts.rpcError;
        if ("raw" in opts) return opts.raw as T;
        return { results: [opts.entry ?? ipcEntry()] } as T;
      });
    },
  };
  return { deps, logs: h.logs, errs: h.errs, rpc, connects: () => connects };
}

describe("runEval --extension", () => {
  test("renders the report through the shared renderer and exits 0", async () => {
    const h = extHarness({});
    expect(await runEval(["--extension", "acme/tool"], h.deps)).toBe(0);
    expect(h.rpc).toEqual([{ method: "extension.eval", params: { ids: ["acme/tool"] } }]);
    const out = h.logs.join("\n");
    expect(out).toContain("acme/tool 1.0.0");
    expect(out).toContain("evals/a.eval.json: 1/2");
    expect(out).toContain("FAIL evals/a.eval.json two: wrong text");
    expect(out).toContain("score 50/100 (1 of 2 cases)");
  });

  test("--json prints the result entry", async () => {
    const h = extHarness({});
    expect(await runEval(["--extension", "acme/tool", "--json"], h.deps)).toBe(0);
    expect(JSON.parse(h.logs[0] ?? "")).toEqual(ipcEntry());
  });

  test("a per-id error exits 2 as `eval failed: CODE: message`", async () => {
    const entry = {
      id: "acme/tool",
      version: null,
      ok: false,
      error: { code: "ERR_X", message: "nope" },
    };
    const h = extHarness({ entry });
    expect(await runEval(["--extension", "acme/tool"], h.deps)).toBe(2);
    expect(h.errs.join("\n")).toContain("eval failed: ERR_X: nope");
    const j = extHarness({ entry });
    expect(await runEval(["--extension", "acme/tool", "--json"], j.deps)).toBe(2);
    expect(JSON.parse(j.logs[0] ?? "")).toEqual(entry);
  });

  test("prose output carries no raw control characters from the extension or the gateway", async () => {
    const evil = "\u001b[2K\u009b2J\nX";
    const hostile = (s: string): string => `${s}${evil}`;
    const r = report();
    const results = (r["results"] as Record<string, unknown>[]).map((x) => ({
      ...x,
      suite: hostile("evals/a.eval.json"),
      case: hostile(String(x["case"])),
      reason: x["reason"] === null ? null : hostile(String(x["reason"])),
    }));
    const okEntry = {
      id: "acme/tool",
      version: hostile("1.0.0"),
      ok: true,
      report: { ...r, results },
    };
    const failEntry = {
      id: "acme/tool",
      version: hostile("1.0.0"),
      ok: false,
      error: { code: hostile("ERR_X"), message: hostile("takedown reason") },
    };
    const outputs: string[] = [];
    for (const opts of [
      { entry: okEntry },
      { entry: failEntry },
      { rpcError: new Error(hostile("gateway said no")) },
    ]) {
      const h = extHarness(opts);
      await runEval(["--extension", "acme/tool"], h.deps);
      outputs.push(...h.logs, ...h.errs);
    }
    const all = outputs.join("");
    expect(all).toContain("two");
    expect(all).toContain("takedown reason");
    expect(all).toContain("gateway said no");
    expect(all).not.toContain("\u001b");
    expect(all).not.toContain("\u009b");
    expect(all).not.toContain("\n");
  });

  test("--json keeps the gateway's strings verbatim (JSON escaping is line-safe)", async () => {
    const entry = {
      id: "acme/tool",
      version: null,
      ok: false,
      error: { code: "ERR_X", message: "a\u001b[2K\nb" },
    };
    const h = extHarness({ entry });
    expect(await runEval(["--extension", "acme/tool", "--json"], h.deps)).toBe(2);
    expect(h.logs[0]).not.toContain("\n");
    expect(JSON.parse(h.logs[0] ?? "")).toEqual(entry);
  });

  test("the id is trimmed before it is sent and compared", async () => {
    const h = extHarness({});
    expect(await runEval(["--extension", "  acme/tool "], h.deps)).toBe(0);
    expect(h.rpc).toEqual([{ method: "extension.eval", params: { ids: ["acme/tool"] } }]);
  });

  test("a denied approval exits 2", async () => {
    const h = extHarness({ rpcError: new Error("ERR_EXTENSION_EVAL_NOT_APPROVED: denied") });
    expect(await runEval(["--extension", "acme/tool"], h.deps)).toBe(2);
    expect(h.errs.join("\n")).toContain("ERR_EXTENSION_EVAL_NOT_APPROVED");
  });

  test("--yes / -y and non-TTY are refused before connecting", async () => {
    for (const [args, tty] of [
      [["--extension", "a/b", "--yes"], true],
      [["--extension", "a/b", "-y"], true],
      [["--extension", "a/b"], false],
    ] as const) {
      const h = extHarness({ tty });
      expect(await runEval([...args], h.deps)).toBe(2);
      expect(h.connects()).toBe(0);
      expect(h.errs.length).toBeGreaterThan(0);
    }
  });

  test.each([
    ["null results", { results: null }],
    ["empty results", { results: [] }],
    ["not an object", "nope"],
    ["wrong id", { results: [{ ...ipcEntry(), id: "other/ext" }] }],
    ["ok without report", { results: [{ id: "acme/tool", version: "1.0.0", ok: true }] }],
    [
      "report whose score disagrees with its counts",
      { results: [{ ...ipcEntry(), report: { ...report(), score: 99 } }] },
    ],
    ["not ok without error", { results: [{ id: "acme/tool", version: null, ok: false }] }],
    ["a string entry", { results: ["acme/tool"] }],
  ])("malformed answer (%s) exits 2 as ERR_EVAL_BAD_RESPONSE", async (_n, raw) => {
    const h = extHarness({ raw });
    expect(await runEval(["--extension", "acme/tool"], h.deps)).toBe(2);
    expect(h.errs.join("\n")).toContain("eval failed");
    const j = extHarness({ raw });
    expect(await runEval(["--extension", "acme/tool", "--json"], j.deps)).toBe(2);
    expect(JSON.parse(j.logs[0] ?? "").error.code).toBe("ERR_EVAL_BAD_RESPONSE");
  });

  test.each([
    [["--extension", "-y"]],
    [["--extension"]],
    [["--extension", "--json"]],
    [["--extension", "a/b", "--package", "p"]],
    [["--extension", "a/b", "--suite", "s"]],
  ])("usage error %p", async (args) => {
    const h = extHarness({});
    expect(await runEval([...args], h.deps)).toBe(2);
    expect(h.connects()).toBe(0);
    expect(h.errs.join("\n")).toContain("usage:");
  });
});
