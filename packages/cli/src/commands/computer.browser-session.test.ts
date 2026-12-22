import { describe, expect, test } from "bun:test";
import { CU_EXIT_CODES, runComputer } from "./computer.ts";
import { deps } from "./testing/computer.test-helpers.ts";

describe("runComputer orchestration — browser subcommand", () => {
  test("sends computer.sessionOpen with the resolved origin list", async () => {
    const h = deps();
    await runComputer(["browser", "--origin", "https://example.com"], h.d);
    const open = h.calls.find((c) => c.method === "computer.sessionOpen");
    if (open === undefined) throw new Error("expected a computer.sessionOpen call");
    expect(open.params).toMatchObject({
      lane: "browser",
      navigateOrigins: ["https://example.com"],
      scriptOrigins: [],
    });
    expect(h.out.join("")).toContain("sess-1");
    expect(h.codes).toEqual([0]);
  });

  test("a missing --origin never opens an IPC connection and refuses", async () => {
    const h = deps();
    await runComputer(["browser"], h.d);
    expect(h.calls).toEqual([]);
    expect(h.err.join("")).toContain("--origin");
    expect(h.codes).toEqual([CU_EXIT_CODES.refused]);
  });

  test("a path-bearing --origin never opens an IPC connection and refuses client-side", async () => {
    const h = deps();
    await runComputer(["browser", "--origin", "https://example.com/sub"], h.d);
    expect(h.calls).toEqual([]);
    expect(h.err.join("")).toMatch(/path/i);
    expect(h.codes).toEqual([CU_EXIT_CODES.refused]);
  });

  test("ERR_CU_NO_BROWSER — the only outcome a real user can reach today — is an ACTIONABLE message", async () => {
    const h = deps({
      runWithClient: (async (fn: (c: unknown) => Promise<unknown>) =>
        fn({
          onNotification: () => {},
          call: async (method: string) =>
            method === "computer.sessionOpen"
              ? { status: "refused", code: "ERR_CU_NO_BROWSER" }
              : { matched: true },
        })) as never,
    });
    await runComputer(["browser", "--origin", "https://example.com"], h.d);
    expect(h.codes).toEqual([CU_EXIT_CODES.refused]);
    const message = h.err.join("");
    // Must be actionable / explanatory, not a bare error code and not a stack trace.
    expect(message).not.toContain("at ");
    expect(message.toLowerCase()).toContain("browser");
    expect(message.length).toBeGreaterThan("ERR_CU_NO_BROWSER".length + 10);
  });

  test("session denied by the owner sets the denied_by_owner exit code", async () => {
    const h = deps({
      runWithClient: (async (fn: (c: unknown) => Promise<unknown>) =>
        fn({
          onNotification: () => {},
          call: async (method: string) =>
            method === "computer.sessionOpen" ? { status: "denied" } : { matched: true },
        })) as never,
    });
    await runComputer(["browser", "--origin", "https://example.com"], h.d);
    expect(h.codes).toEqual([CU_EXIT_CODES.deniedByOwner]);
  });

  test("registers BOTH prompt-kind handlers before calling sessionOpen", async () => {
    const h = deps();
    await runComputer(["browser", "--origin", "https://example.com"], h.d);
    expect(h.notifs.has("computer.envelopeRequest")).toBe(true);
    expect(h.notifs.has("computer.actionRequest")).toBe(true);
  });

  test("never calls computer.act — this command is a passive listener, not a driver", async () => {
    const h = deps();
    await runComputer(["browser", "--origin", "https://example.com"], h.d);
    expect(h.calls.some((c) => c.method === "computer.act")).toBe(false);
  });

  test("a clean owner-initiated close (closeReason 'owner') exits 0", async () => {
    const h = deps(); // default harness already returns closeReason "owner"
    await runComputer(["browser", "--origin", "https://example.com"], h.d);
    expect(h.codes).toEqual([0]);
    expect(h.out.join("")).toContain("Session closed");
  });

  test("a session that terminates on its ACTION BUDGET surfaces the matching exit code", async () => {
    let statusCalls = 0;
    const h = deps({
      runWithClient: (async (fn: (c: unknown) => Promise<unknown>) =>
        fn({
          onNotification: () => {},
          call: async (method: string) => {
            if (method === "computer.sessionOpen") return { status: "open", sessionId: "s1" };
            if (method === "computer.sessionStatus") {
              statusCalls += 1;
              const open = statusCalls < 2;
              return {
                sessions: [
                  {
                    sessionId: "s1",
                    lane: "browser",
                    openedAt: 0,
                    closedAt: open ? null : 1,
                    closeReason: open ? null : "terminated_budget",
                    taintedAt: null,
                    actionsUsed: statusCalls,
                    open,
                  },
                ],
              };
            }
            return { matched: true };
          },
        })) as never,
    });
    await runComputer(["browser", "--origin", "https://example.com"], h.d);
    expect(h.codes).toEqual([CU_EXIT_CODES.terminatedBudget]);
    // The poll loop must have actually paced itself between an open and a closed observation.
    expect(statusCalls).toBeGreaterThanOrEqual(2);
  });

  test("a session that terminates on WALL CLOCK surfaces the matching exit code", async () => {
    let statusCalls = 0;
    const h = deps({
      runWithClient: (async (fn: (c: unknown) => Promise<unknown>) =>
        fn({
          onNotification: () => {},
          call: async (method: string) => {
            if (method === "computer.sessionOpen") return { status: "open", sessionId: "s1" };
            if (method === "computer.sessionStatus") {
              statusCalls += 1;
              const open = statusCalls < 2;
              return {
                sessions: [
                  {
                    sessionId: "s1",
                    lane: "browser",
                    openedAt: 0,
                    closedAt: open ? null : 1,
                    closeReason: open ? null : "terminated_wall_clock",
                    taintedAt: null,
                    actionsUsed: 0,
                    open,
                  },
                ],
              };
            }
            return { matched: true };
          },
        })) as never,
    });
    await runComputer(["browser", "--origin", "https://example.com"], h.d);
    expect(h.codes).toEqual([CU_EXIT_CODES.terminatedWallClock]);
  });

  test("a session that disappears mid-watch (not found) refuses rather than exiting 0", async () => {
    const h = deps({
      runWithClient: (async (fn: (c: unknown) => Promise<unknown>) =>
        fn({
          onNotification: () => {},
          call: async (method: string) => {
            if (method === "computer.sessionOpen") return { status: "open", sessionId: "s1" };
            if (method === "computer.sessionStatus") return { sessions: [] };
            return { matched: true };
          },
        })) as never,
    });
    await runComputer(["browser", "--origin", "https://example.com"], h.d);
    expect(h.codes).toEqual([CU_EXIT_CODES.refused]);
  });
});
