import { describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isolatePlatformEnv } from "../../test/helpers/isolate-platform-env.ts";
import { createStreamCapture } from "../../test/helpers/stream-capture.ts";
import { CU_EXIT_CODES, onProcessInterrupt, runComputer } from "./computer.ts";
import { entry, harness, methods, openThen } from "./testing/computer.coverage.test-helpers.ts";

describe("runComputer — watching a session", () => {
  test("a close with no reason prints a bare 'Session closed.' and exits 0", async () => {
    const h = harness(openThen(() => entry({ closeReason: null, actionsUsed: 3 })));
    await runComputer(["browser", "--origin", "https://example.com"], h.deps);
    expect(h.out).toEqual(["Session opened: sess-c\n", "actions used: 3\n", "Session closed.\n"]);
    expect(h.codes).toEqual([0]);
  });

  test("both prompt kinds are answered over computer.approvalRespond with the owner's own decision", async () => {
    const asked: string[] = [];
    let polls = 0;
    const h = harness(
      async (method, _params, notify) => {
        if (method === "computer.sessionOpen") {
          // The envelope prompt fires DURING the open call, as it does on a real gateway.
          await notify("computer.envelopeRequest", {
            requestId: "env-1",
            sessionId: "sess-c",
            lane: "browser",
            navigateOrigins: ["https://example.com"],
            scriptOrigins: [],
            maxActions: 3,
            maxWallClockMs: 60_000,
          });
          return { status: "open", sessionId: "sess-c" };
        }
        if (method === "computer.sessionStatus") {
          polls += 1;
          if (polls === 1) {
            // Something else actuating the session raises a per-action prompt mid-watch.
            await notify("computer.actionRequest", {
              requestId: "act-1",
              sessionId: "sess-c",
              seq: 1,
              kind: "click",
              observedTarget: "button#buy",
              classification: "actuating",
              why: "submit control",
              actionsUsed: 0,
              maxActions: 3,
              modelDescription: "just looking",
            });
            return { sessions: [entry({ open: true, closedAt: null })] };
          }
          return { sessions: [entry({ actionsUsed: 1, closeReason: "owner" })] };
        }
        return { ok: true };
      },
      () => ({
        // Approve the envelope, deny the action — so a response that ignored the answer, or
        // swapped the two request ids, cannot pass.
        ask: async (message: string) => {
          asked.push(message);
          return message.startsWith("=== Open a computer-use session? ===");
        },
      }),
    );
    await runComputer(["browser", "--origin", "https://example.com"], h.deps);
    const responses = h.calls.filter((c) => c.method === "computer.approvalRespond");
    expect(responses.map((c) => c.params)).toEqual([
      { requestId: "env-1", approved: true, answerSource: "human" },
      { requestId: "act-1", approved: false, answerSource: "human" },
    ]);
    expect(asked).toHaveLength(2);
    expect(asked[1]).toContain("gateway observed:  button#buy");
    expect(h.codes).toEqual([0]);
  });

  test("a second interrupt that lands in the poll SLEEP stops waiting at once", async () => {
    // The sleep below never resolves, so the only way this command can finish is the abort
    // winning the race against the sleep — the loop never gets back to its own top-of-loop check.
    const h = harness(
      openThen(() => entry({ open: true, closedAt: null })),
      (c) => ({
        sleep: () => {
          c.fireSignal();
          c.fireSignal();
          return new Promise<void>(() => {});
        },
      }),
    );
    // The deadline is this test's own, not the runner's. A regression leaves `runComputer` waiting
    // on a promise nothing settles, and with nothing else scheduled Bun 1.3.14 on Windows never
    // fires its per-test timeout: the process hung until killed (Linux fails the same test at its
    // timeout). A timer of our own turns that hang into a failure within two seconds.
    let deadline: ReturnType<typeof setTimeout> | undefined;
    const outcome = await Promise.race([
      runComputer(["browser", "--origin", "https://example.com"], h.deps).then(
        () => "finished" as const,
      ),
      new Promise<"still waiting">((resolve) => {
        deadline = setTimeout(() => resolve("still waiting"), 2_000);
      }),
    ]);
    clearTimeout(deadline);
    expect(outcome).toBe("finished");
    expect(h.codes).toEqual([CU_EXIT_CODES.interrupted]);
    expect(h.err.join("")).toContain("nimbus computer close sess-c");
    // One status poll (the one before the sleep) and one close request — no retry loop.
    expect(methods(h).filter((m) => m === "computer.sessionStatus")).toHaveLength(1);
    expect(methods(h).filter((m) => m === "computer.sessionClose")).toHaveLength(1);
  });

  test("a non-Error transport failure is printed as-is and refuses", async () => {
    const h = harness(
      () => ({}),
      () => ({
        runWithClient: async () => {
          throw "pipe closed";
        },
      }),
    );
    await runComputer(["browser", "--origin", "https://example.com"], h.deps);
    expect(h.err).toEqual(["pipe closed\n"]);
    expect(h.codes).toEqual([CU_EXIT_CODES.refused]);
  });
});

describe("production defaults", () => {
  test("with no deps, a bad subcommand writes the usage to stderr and sets process.exitCode", async () => {
    // The default branch refuses before any client is built; were that to regress, the gateway
    // lookup would land in this never-created root rather than a real profile.
    const restoreEnv = isolatePlatformEnv(join(tmpdir(), "nimbus-computer-cov-env-never-created"));
    const cap = createStreamCapture();
    const priorExitCode = process.exitCode;
    cap.install();
    try {
      await runComputer(["nonsense"]);
      expect(process.exitCode).toBe(CU_EXIT_CODES.refused);
    } finally {
      cap.restore();
      restoreEnv();
      // `?? 0`, not the bare prior value: Bun ignores `process.exitCode = undefined`, so restoring an
      // unset code that way would leave 127 behind and fail the whole test process.
      process.exitCode = priorExitCode ?? 0;
    }
    expect(cap.stderrChunks.join("")).toBe(
      "Usage: nimbus computer <browser|terminal|sessions|close> ...\n",
    );
    expect(cap.stdoutChunks).toEqual([]);
  });

  test("onProcessInterrupt registers on SIGINT and SIGTERM and its unregister removes both", () => {
    const before = {
      sigint: process.listenerCount("SIGINT"),
      sigterm: process.listenerCount("SIGTERM"),
    };
    const handler = (): void => {};
    const off = onProcessInterrupt(handler);
    try {
      expect(process.listeners("SIGINT")).toContain(handler);
      expect(process.listeners("SIGTERM")).toContain(handler);
    } finally {
      off();
    }
    expect(process.listeners("SIGINT")).not.toContain(handler);
    expect(process.listeners("SIGTERM")).not.toContain(handler);
    expect(process.listenerCount("SIGINT")).toBe(before.sigint);
    expect(process.listenerCount("SIGTERM")).toBe(before.sigterm);
  });
});
