import { describe, expect, test } from "bun:test";
import {
  CU_EXIT_CODES,
  cuOutcomeExitCode,
  parseComputerBrowserArgs,
  resolveOrigin,
  runComputer,
} from "./computer.ts";

describe("resolveOrigin", () => {
  test("accepts a bare https origin unchanged", () => {
    expect(resolveOrigin("--origin", "https://example.com")).toBe("https://example.com");
  });

  test("lowercases/normalises the same way the gateway would", () => {
    expect(resolveOrigin("--origin", "https://Example.com")).toBe("https://example.com");
  });

  test("REFUSES an origin carrying a path, CLIENT-side, with an explanation", () => {
    // Must never widen `https://example.com/safe/subdir` to the bare origin -- that grants more
    // than the caller typed. Refuse and explain, so the mistake is visible at the point it is made.
    expect(() => resolveOrigin("--origin", "https://example.com/safe/subdir")).toThrow(/path/i);
  });

  test("refuses a querystring-bearing origin", () => {
    expect(() => resolveOrigin("--origin", "https://example.com/?x=1")).toThrow();
  });

  test("refuses a fragment-bearing origin", () => {
    expect(() => resolveOrigin("--origin", "https://example.com/#frag")).toThrow();
  });

  test("refuses embedded userinfo", () => {
    expect(() => resolveOrigin("--origin", "https://user:pass@example.com")).toThrow(/userinfo/i);
  });

  test("refuses a trailing dot on the hostname", () => {
    expect(() => resolveOrigin("--origin", "https://example.com.")).toThrow();
  });

  test("refuses a non-http(s) scheme", () => {
    expect(() => resolveOrigin("--origin", "ftp://example.com")).toThrow(/http/i);
  });

  test("refuses an unparseable value", () => {
    expect(() => resolveOrigin("--origin", "not a url")).toThrow();
  });

  test("names the offending flag in the message", () => {
    expect(() => resolveOrigin("--script-origin", "not a url")).toThrow(/--script-origin/);
  });
});

describe("parseComputerBrowserArgs", () => {
  test("a MISSING --origin refuses rather than defaulting to an empty allowlist", () => {
    // An empty navigate list would open a session in which every navigation is later refused
    // with a confusing message -- fail early instead, naming the flag.
    expect(() => parseComputerBrowserArgs([])).toThrow(/--origin/);
  });

  test("collects a single --origin into navigateOrigins", () => {
    const p = parseComputerBrowserArgs(["--origin", "https://example.com"]);
    expect(p.navigateOrigins).toEqual(["https://example.com"]);
    expect(p.scriptOrigins).toEqual([]);
  });

  test("collects repeated --origin and --script-origin flags", () => {
    const p = parseComputerBrowserArgs([
      "--origin",
      "https://a.example.com",
      "--origin",
      "https://b.example.com",
      "--script-origin",
      "https://cdn.example.com",
    ]);
    expect(p.navigateOrigins).toEqual(["https://a.example.com", "https://b.example.com"]);
    expect(p.scriptOrigins).toEqual(["https://cdn.example.com"]);
  });

  test("a path-bearing --origin throws before any origin is collected", () => {
    expect(() => parseComputerBrowserArgs(["--origin", "https://example.com/sub/path"])).toThrow(
      /path/i,
    );
  });

  test("parses --max-actions and --timeout (seconds -> ms)", () => {
    const p = parseComputerBrowserArgs([
      "--origin",
      "https://example.com",
      "--max-actions",
      "5",
      "--timeout",
      "30",
    ]);
    expect(p.maxActions).toBe(5);
    expect(p.maxWallClockMs).toBe(30_000);
  });

  test("rejects a non-numeric --max-actions", () => {
    expect(() =>
      parseComputerBrowserArgs(["--origin", "https://example.com", "--max-actions", "soon"]),
    ).toThrow();
  });

  test("rejects an unknown flag rather than ignoring it", () => {
    expect(() =>
      parseComputerBrowserArgs(["--origin", "https://example.com", "--allow-everything"]),
    ).toThrow(/Unknown flag/);
  });

  test("rejects a flag whose value is missing", () => {
    expect(() => parseComputerBrowserArgs(["--origin"])).toThrow();
  });
});

describe("cuOutcomeExitCode", () => {
  test("distinguishes denied_by_owner, terminated_budget and terminated_wall_clock", () => {
    expect(cuOutcomeExitCode("denied_by_owner")).toBe(CU_EXIT_CODES.deniedByOwner);
    expect(cuOutcomeExitCode("terminated_budget")).toBe(CU_EXIT_CODES.terminatedBudget);
    expect(cuOutcomeExitCode("terminated_wall_clock")).toBe(CU_EXIT_CODES.terminatedWallClock);

    const codes = new Set([
      cuOutcomeExitCode("denied_by_owner"),
      cuOutcomeExitCode("terminated_budget"),
      cuOutcomeExitCode("terminated_wall_clock"),
    ]);
    expect(codes.size).toBe(3);
  });

  test("a clean actuation is a success", () => {
    expect(cuOutcomeExitCode("actuated")).toBe(0);
  });

  test("an unrecognised or otherwise-failed outcome is a refusal, never 0", () => {
    expect(cuOutcomeExitCode("failed_after_approval")).toBe(CU_EXIT_CODES.refused);
    expect(cuOutcomeExitCode("refused_before_consent")).toBe(CU_EXIT_CODES.refused);
    expect(cuOutcomeExitCode("refused_out_of_envelope")).toBe(CU_EXIT_CODES.refused);
    expect(cuOutcomeExitCode("terminated_target_lost")).toBe(CU_EXIT_CODES.refused);
    expect(cuOutcomeExitCode("terminated_policy")).toBe(CU_EXIT_CODES.refused);
    expect(cuOutcomeExitCode("something-new")).toBe(CU_EXIT_CODES.refused);
  });

  test("CU_EXIT_CODES: refused is 2 and a denial or no answer is 1, like every owner-approval command", () => {
    expect(CU_EXIT_CODES.refused).toBe(2);
    expect(CU_EXIT_CODES.deniedByOwner).toBe(1);
    expect(CU_EXIT_CODES.noAnswer).toBe(1);
    expect(cuOutcomeExitCode("no_answer")).toBe(CU_EXIT_CODES.noAnswer);
  });
});

describe("runComputer — sessions / close subcommands", () => {
  test("sessions lists every session from computer.sessionStatus", async () => {
    const out: string[] = [];
    const codes: number[] = [];
    await runComputer(["sessions"], {
      runWithClient: async (fn: (c: unknown) => Promise<unknown>) =>
        fn({
          onNotification: () => {},
          call: async () => ({
            sessions: [
              {
                sessionId: "s1",
                lane: "browser",
                openedAt: 0,
                closedAt: null,
                closeReason: null,
                taintedAt: null,
                actionsUsed: 2,
                open: true,
              },
            ],
          }),
        }),
      ask: async () => true,
      sink: { out: (s: string) => out.push(s), err: () => {} },
      setExitCode: (c: number) => codes.push(c),
      sleep: async () => {},
    } as never);
    expect(out.join("")).toContain("s1");
  });

  test("close requires a session id", async () => {
    const err: string[] = [];
    const codes: number[] = [];
    await runComputer(["close"], {
      runWithClient: async () => {
        throw new Error("must not connect without an id");
      },
      ask: async () => true,
      sink: { out: () => {}, err: (s: string) => err.push(s) },
      setExitCode: (c: number) => codes.push(c),
      sleep: async () => {},
    } as never);
    expect(codes).toEqual([CU_EXIT_CODES.refused]);
    expect(err.join("")).toContain("session-id");
  });

  test("close calls computer.sessionClose with the given id", async () => {
    const out: string[] = [];
    const calls: Array<{ method: string; params: unknown }> = [];
    await runComputer(["close", "s1"], {
      runWithClient: async (fn: (c: unknown) => Promise<unknown>) =>
        fn({
          onNotification: () => {},
          call: async (method: string, params: unknown) => {
            calls.push({ method, params });
            return { status: "closed" };
          },
        }),
      ask: async () => true,
      sink: { out: (s: string) => out.push(s), err: () => {} },
      setExitCode: () => {},
      sleep: async () => {},
    } as never);
    expect(calls).toEqual([{ method: "computer.sessionClose", params: { sessionId: "s1" } }]);
    expect(out.join("")).toContain("closed");
  });
});

describe("an unknown subcommand refuses with a usage message", () => {
  test("no subcommand", async () => {
    const err: string[] = [];
    const codes: number[] = [];
    await runComputer([], {
      runWithClient: async () => {
        throw new Error("must not connect");
      },
      ask: async () => true,
      sink: { out: () => {}, err: (s: string) => err.push(s) },
      setExitCode: (c: number) => codes.push(c),
      sleep: async () => {},
    } as never);
    expect(codes).toEqual([CU_EXIT_CODES.refused]);
    expect(err.join("")).toContain("Usage");
  });
});
