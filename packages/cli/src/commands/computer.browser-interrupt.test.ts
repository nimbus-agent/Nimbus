import { describe, expect, test } from "bun:test";
import { CU_EXIT_CODES, runComputer } from "./computer.ts";
import { deps } from "./testing/computer.test-helpers.ts";

/**
 * The slice of the IPC client the interrupt tests build inline. Structural, and deliberately NOT
 * imported from `computer.ts` — these tests exercise the command through its injected deps, so a
 * shape wide enough to satisfy `runWithClient` is exactly the contract under test.
 */
interface FakeClient {
  onNotification(method: string, handler: (params: unknown) => unknown): void;
  call(method: string, params?: unknown): Promise<unknown>;
}

describe("runComputer orchestration — browser subcommand", () => {
  test("Ctrl-C asks the GATEWAY to close the session, and exits 130", async () => {
    // Before this, an interrupt exited THIS process and left the gateway holding a live headless
    // browser inside an approved envelope with nothing watching it — until its wall-clock ceiling
    // expired (five minutes on the shipped defaults). The session belongs to the gateway, not to
    // this process, so the fix is to ask the gateway to close it rather than to exit harder.
    let polls = 0;
    const seen: string[] = [];
    const h = deps({
      runWithClient: async <T>(fn: (c: FakeClient) => Promise<T>) =>
        fn({
          onNotification: () => {},
          call: async (method: string) => {
            seen.push(method);
            if (method === "computer.sessionOpen") {
              return { status: "open", sessionId: "sess-1" };
            }
            if (method === "computer.sessionStatus") {
              polls += 1;
              // Open on the first poll (so the watch loop is genuinely running when the signal
              // arrives), closed on the next — as it would be once the gateway honours the close.
              return {
                sessions: [
                  {
                    sessionId: "sess-1",
                    lane: "browser",
                    openedAt: 0,
                    closedAt: polls > 1 ? 1 : null,
                    closeReason: polls > 1 ? "owner" : null,
                    taintedAt: null,
                    actionsUsed: 0,
                    open: polls <= 1,
                  },
                ],
              };
            }
            return { status: "closed" };
          },
        }),
      // Fire the interrupt from inside the poll loop's own pause, which is where a real Ctrl-C
      // lands: the loop is idle between polls for all but a few microseconds of its life.
      sleep: async () => {
        h.signal.fire();
      },
    });
    await runComputer(["browser", "--origin", "https://example.com"], h.d);
    expect(seen.filter((m) => m === "computer.sessionClose")).toHaveLength(1);
    // A clean close driven by our own interrupt still exits 130: the SESSION ended tidily, but the
    // COMMAND was interrupted, and that is what a caller is asking about.
    expect(h.codes).toEqual([CU_EXIT_CODES.interrupted]);
    expect(h.err.join("")).toContain("closing the computer-use session");
  });

  test("a SECOND interrupt stops waiting and names the recovery command", async () => {
    // If the first close is not landing, blocking the user's terminal on it is the wrong trade —
    // but exiting silently would leave them with a session they cannot find. The message carries
    // the id and the exact command.
    const seen: string[] = [];
    const h = deps({
      runWithClient: async <T>(fn: (c: FakeClient) => Promise<T>) =>
        fn({
          onNotification: () => {},
          call: async (method: string) => {
            seen.push(method);
            if (method === "computer.sessionOpen") {
              return { status: "open", sessionId: "sess-1" };
            }
            if (method === "computer.sessionStatus") {
              // NEVER closes — a gateway that is not honouring the close.
              return {
                sessions: [
                  {
                    sessionId: "sess-1",
                    lane: "browser",
                    openedAt: 0,
                    closedAt: null,
                    closeReason: null,
                    taintedAt: null,
                    actionsUsed: 0,
                    open: true,
                  },
                ],
              };
            }
            return { status: "closed" };
          },
        }),
      sleep: async () => {
        h.signal.fire();
      },
    });
    await runComputer(["browser", "--origin", "https://example.com"], h.d);
    expect(h.codes).toEqual([CU_EXIT_CODES.interrupted]);
    expect(h.err.join("")).toContain("nimbus computer close sess-1");
    // Exactly one close attempt: the second interrupt gives up rather than retrying forever.
    expect(seen.filter((m) => m === "computer.sessionClose")).toHaveLength(1);
  });

  test("a failing sessionClose does not raise out of the signal handler", async () => {
    // Nothing can await a signal handler, so a rejected close must be swallowed there; the watch
    // loop reports what actually happened to the session.
    let polls = 0;
    const h = deps({
      runWithClient: async <T>(fn: (c: FakeClient) => Promise<T>) =>
        fn({
          onNotification: () => {},
          call: async (method: string) => {
            if (method === "computer.sessionOpen") {
              return { status: "open", sessionId: "sess-1" };
            }
            if (method === "computer.sessionClose") throw new Error("gateway went away");
            polls += 1;
            return {
              sessions: [
                {
                  sessionId: "sess-1",
                  lane: "browser",
                  openedAt: 0,
                  closedAt: polls > 1 ? 1 : null,
                  closeReason: polls > 1 ? "owner" : null,
                  taintedAt: null,
                  actionsUsed: 0,
                  open: polls <= 1,
                },
              ],
            };
          },
        }),
      sleep: async () => {
        h.signal.fire();
      },
    });
    await runComputer(["browser", "--origin", "https://example.com"], h.d);
    expect(h.codes).toEqual([CU_EXIT_CODES.interrupted]);
  });

  test("a second interrupt exits even while the status request is still pending", async () => {
    // The finding this closes: `forced` was a boolean read only at the top of the poll loop, so a
    // second Ctrl-C arriving while `computer.sessionStatus` was in flight printed its recovery
    // guidance and then WAITED for that request anyway. If the gateway is wedged — the very
    // situation a second interrupt is for — the request never settles and the command hangs
    // forever. The loop now RACES the request (and the sleep) against the abort.
    const seen: string[] = [];
    const h = deps({
      runWithClient: async <T>(fn: (c: FakeClient) => Promise<T>) =>
        fn({
          onNotification: () => {},
          call: async (method: string) => {
            seen.push(method);
            if (method === "computer.sessionOpen") {
              return { status: "open", sessionId: "sess-1" };
            }
            if (method === "computer.sessionStatus") {
              // NEVER settles — a wedged gateway, which is precisely when a second Ctrl-C matters.
              return new Promise(() => {});
            }
            return { status: "closed" };
          },
        }),
      // Both signals fire before the hung request can ever resolve.
      onSignal: (handler: () => void) => {
        queueMicrotask(() => {
          handler();
          handler();
        });
        return () => {};
      },
    });
    await runComputer(["browser", "--origin", "https://example.com"], h.d);
    expect(h.codes).toEqual([CU_EXIT_CODES.interrupted]);
    expect(h.err.join("")).toContain("nimbus computer close sess-1");
    expect(seen).toContain("computer.sessionClose");
    // The status request WAS issued, so the loop really was mid-request when the second signal
    // landed — otherwise this test would prove nothing about racing an in-flight call.
    expect(seen).toContain("computer.sessionStatus");
    // THE PROPERTY IS THAT THIS TEST COMPLETES AT ALL. The status promise above never settles, so
    // an implementation that awaits it — the one this test exists to catch — hangs here and fails
    // on bun's timeout rather than on an assertion.
    //
    // Stated rather than dressed up in a flag, because the flag version was WRONG and shipped:
    // `let statusSettled = false` set from inside the promise executor runs synchronously at
    // construction, assigns the value it already has, and is never touched again — so
    // `expect(statusSettled).toBe(false)` passed for every implementation including a hanging one.
    // That is the second cannot-fail assertion written in this file; caught in review both times.
    // If an assertion here cannot distinguish the broken build from the fixed one, do not write it.
  });

  test("the signal handler is UNREGISTERED once the command finishes", async () => {
    // A listener left attached would outlive the command and change how the process responds to a
    // later Ctrl-C — in the CLI's case, to one aimed at whatever runs next.
    const h = deps();
    await runComputer(["browser", "--origin", "https://example.com"], h.d);
    expect(h.signal.handlers).toEqual([]);
  });

  test("an uninterrupted session keeps its own exit code", async () => {
    // The interrupt path must not change the ordinary one: a clean close is still 0.
    const h = deps();
    await runComputer(["browser", "--origin", "https://example.com"], h.d);
    expect(h.codes).toEqual([0]);
  });
});
