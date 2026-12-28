import { describe, expect, test } from "bun:test";
import { fakeDeps } from "./testing/tool.test-helpers.ts";
import { runTool, TOOL_EXIT_CODES } from "./tool.ts";

describe("runTool save — calls toolgen.save and renders every outcome", () => {
  test("nimbus tool save <id> calls toolgen.save with the tool id", async () => {
    const h = fakeDeps({
      runWithClient: async (fn) =>
        fn({
          onNotification: () => {},
          call: async (method, params) => {
            h.calls.push({ method, params });
            if (method === "toolgen.save") return { status: "saved", toolId: "tg_a" };
            return { matched: true };
          },
        }),
    });
    await runTool(["save", "tg_a"], h.d);
    expect(h.calls).toEqual([{ method: "toolgen.save", params: { toolId: "tg_a" } }]);
    expect(h.out.join("")).toContain("Tool saved: tg_a");
    // `runSaveCmd` always calls `setExitCode`, mirroring `runCreateCmd` -- a success still sets 0
    // explicitly rather than leaving the process's ambient default to do it.
    expect(h.codes).toEqual([0]);
  });

  test("with no id exits non-zero with usage", async () => {
    const h = fakeDeps();
    await runTool(["save"], h.d);
    expect(h.calls).toEqual([]);
    expect(h.codes).toEqual([TOOL_EXIT_CODES.refused]);
    expect(h.err.join("")).toContain("a tool id is required");
    expect(h.err.join("")).toContain("Usage");
  });

  test("already_saved and repaired both exit 0 -- neither is an error", async () => {
    for (const status of ["already_saved", "repaired"] as const) {
      const h = fakeDeps({
        runWithClient: async (fn) =>
          fn({ onNotification: () => {}, call: async () => ({ status, toolId: "tg_a" }) }),
      });
      await runTool(["save", "tg_a"], h.d);
      expect(h.codes).toEqual([0]);
      expect(h.out.join("")).toContain("tg_a");
    }
  });

  test("a denial is reported on stderr with the DENIED exit code, not confused with a refusal", async () => {
    const h = fakeDeps({
      runWithClient: async (fn) =>
        fn({ onNotification: () => {}, call: async () => ({ status: "denied" }) }),
    });
    await runTool(["save", "tg_a"], h.d);
    expect(h.codes).toEqual([TOOL_EXIT_CODES.denied]);
    expect(h.err.join("")).toContain("denied");
  });

  test("a refusal reports the code and exits refused", async () => {
    const h = fakeDeps({
      runWithClient: async (fn) =>
        fn({
          onNotification: () => {},
          call: async () => ({ status: "refused", code: "ERR_TOOLGEN_SAVE_NOT_LIVE" }),
        }),
    });
    await runTool(["save", "tg_a"], h.d);
    expect(h.codes).toEqual([TOOL_EXIT_CODES.refused]);
    expect(h.err.join("")).toContain("ERR_TOOLGEN_SAVE_NOT_LIVE");
  });
});

describe("runTool run — calls toolgen.invoke and renders every outcome", () => {
  test("nimbus tool run <id> calls toolgen.invoke with the tool id and input, never a sessionId", async () => {
    const h = fakeDeps({
      runWithClient: async (fn) =>
        fn({
          onNotification: () => {},
          call: async (method, params) => {
            h.calls.push({ method, params });
            return { status: "executed", toolId: "t1", result: "hello", durationMs: 5 };
          },
        }),
    });
    await runTool(["run", "t1", "--input", '{"q":"x"}'], h.d);
    expect(h.calls).toEqual([
      { method: "toolgen.invoke", params: { toolId: "t1", input: { q: "x" } } },
    ]);
    expect(h.out.join("")).toBe("hello\n");
    expect(h.codes).toEqual([0]);
  });

  test("--json prints the result as JSON", async () => {
    const h = fakeDeps({
      runWithClient: async (fn) =>
        fn({
          onNotification: () => {},
          call: async () => ({ status: "executed", toolId: "t1", result: { a: 1 }, durationMs: 5 }),
        }),
    });
    await runTool(["run", "t1", "--json"], h.d);
    expect(h.out.join("")).toContain('"a": 1');
    expect(h.codes).toEqual([0]);
  });

  // Pins the exit code for a malformed `--input`. Nothing pinned it in either direction before,
  // which is how `docs/cli-reference.md` and `docs/CHANGELOG.md` came to claim exit 1 for it: the
  // parse error is thrown by `parseRunArgs` and caught by `runTool`'s own parse guard, which sets
  // `refused` (2) -- the same code every other usage error gets, and what the design spec's
  // exit-code table says. 1 is reserved for "the tool RAN and threw", which this never did.
  test("a malformed --input exits 2 (refused), not 1, and never reaches the gateway", async () => {
    const h = fakeDeps();
    await runTool(["run", "t1", "--input", "{not json"], h.d);
    expect(h.calls).toEqual([]);
    expect(h.codes).toEqual([TOOL_EXIT_CODES.refused]);
    expect(h.err.join("")).toContain("--input must be valid JSON");
  });

  test("an --input that parses but is not an object also exits 2", async () => {
    // The second client-side arm: valid JSON, wrong shape. Same code, same never-dialed gateway.
    const h = fakeDeps();
    await runTool(["run", "t1", "--input", "[1,2]"], h.d);
    expect(h.calls).toEqual([]);
    expect(h.codes).toEqual([TOOL_EXIT_CODES.refused]);
    expect(h.err.join("")).toContain("--input must be a JSON object");
  });

  test("with no id exits non-zero with usage, and never reaches the gateway", async () => {
    const h = fakeDeps();
    await runTool(["run"], h.d);
    expect(h.calls).toEqual([]);
    expect(h.codes).toEqual([TOOL_EXIT_CODES.refused]);
    expect(h.err.join("")).toContain("a tool id is required");
    expect(h.err.join("")).toContain("Usage");
  });

  test("a failed outcome is reported on stderr and exits 1", async () => {
    const h = fakeDeps({
      runWithClient: async (fn) =>
        fn({
          onNotification: () => {},
          call: async () => ({ status: "failed", toolId: "t1", error: "boom", durationMs: 5 }),
        }),
    });
    await runTool(["run", "t1"], h.d);
    expect(h.codes).toEqual([1]);
    expect(h.err.join("")).toContain("boom");
  });

  test("a refused outcome is reported on stderr and exits refused", async () => {
    const h = fakeDeps({
      runWithClient: async (fn) =>
        fn({
          onNotification: () => {},
          call: async () => ({ status: "refused", toolId: "t1", code: "ERR_TOOLGEN_NOT_SAVED" }),
        }),
    });
    await runTool(["run", "t1"], h.d);
    expect(h.codes).toEqual([TOOL_EXIT_CODES.refused]);
    expect(h.err.join("")).toContain("ERR_TOOLGEN_NOT_SAVED");
  });
});

describe("runTool -- a transport failure is reported and sets the refused exit code", () => {
  function throwing(thrown: unknown) {
    return fakeDeps({
      runWithClient: async () => {
        throw thrown;
      },
    });
  }

  test.each([
    ["list", ["list"]],
    ["revoke", ["revoke", "tg_a"]],
    ["create", ["create", "--description", "d", "--host", "api.example.com"]],
    ["save", ["save", "tg_a"]],
    ["run", ["run", "tg_a"]],
    ["credential set", ["credential", "set", "tg_a", "api.example.com", "--bearer", "t"]],
  ])("%s surfaces an Error's message", async (_label, argv) => {
    const h = throwing(new Error("gateway is not running"));
    await runTool(argv, h.d);
    expect(h.err.join("")).toContain("gateway is not running");
    expect(h.codes).toContain(TOOL_EXIT_CODES.refused);
  });

  test.each([
    ["list", ["list"]],
    ["revoke", ["revoke", "tg_a"]],
    ["create", ["create", "--description", "d", "--host", "api.example.com"]],
    ["save", ["save", "tg_a"]],
    ["run", ["run", "tg_a"]],
    ["credential set", ["credential", "set", "tg_a", "api.example.com", "--bearer", "t"]],
  ])("%s surfaces a NON-Error throw rather than printing nothing", async (_label, argv) => {
    // A rejected promise carrying a bare string is the shape that would otherwise render as
    // "undefined" and leave the operator with no idea what failed.
    const h = throwing("socket closed");
    await runTool(argv, h.d);
    expect(h.err.join("")).toContain("socket closed");
    expect(h.codes).toContain(TOOL_EXIT_CODES.refused);
  });

  test("an argv parse failure is reported before any gateway connection is attempted", async () => {
    const h = fakeDeps();
    await runTool(["nonsense"], h.d);
    expect(h.err.join("")).toContain('Unknown "nimbus tool" subcommand');
    expect(h.codes).toEqual([TOOL_EXIT_CODES.refused]);
    expect(h.calls).toHaveLength(0);
  });
});

describe("runTool revoke -- the success path reports the id it dropped", () => {
  test("prints the revoked tool id on stdout and leaves the exit code at 0", async () => {
    const h = fakeDeps();
    await runTool(["revoke", "tg_a"], h.d);
    expect(h.out.join("")).toContain("Revoked tg_a.");
    expect(h.codes).toHaveLength(0);
  });

  // This command is the WITHDRAWAL PATH the save prompt names by name ("...until you
  // `nimbus tool revoke` it"). An owner withdrawing a STANDING approval is told that a durable
  // copy was actually found and dropped -- not merely that a call returned.
  test("discloses that a SAVED copy was dropped, when the gateway says one was", async () => {
    const h = fakeDeps({
      runWithClient: async (fn) =>
        fn({
          onNotification: () => {},
          call: async () => ({ revoked: true, savedRemoved: true }),
        }),
    });
    await runTool(["revoke", "tg_a"], h.d);
    expect(h.out.join("")).toContain("Revoked tg_a.");
    expect(h.out.join("")).toContain("saved copy is gone");
    expect(h.codes).toHaveLength(0);
  });

  test("does NOT claim a saved copy was dropped when the gateway did not say so", async () => {
    // Fail-quiet on the disclosure specifically: an ephemeral-only revoke, and any gateway whose
    // response shape this CLI does not recognise, must not assert something durable was removed.
    const h = fakeDeps({
      runWithClient: async (fn) =>
        fn({ onNotification: () => {}, call: async () => ({ revoked: true }) }),
    });
    await runTool(["revoke", "tg_a"], h.d);
    expect(h.out.join("")).toContain("Revoked tg_a.");
    expect(h.out.join("")).not.toContain("saved copy");
  });
});
