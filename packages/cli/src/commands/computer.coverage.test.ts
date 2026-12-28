import { describe, expect, test } from "bun:test";
import {
  CU_EXIT_CODES,
  formatEnvelopePrompt,
  handleActionBroadcast,
  handleEnvelopeBroadcast,
  parseComputerBrowserArgs,
  REFUSAL_MESSAGES,
  runComputer,
} from "./computer.ts";
import { entry, harness, methods, openThen } from "./testing/computer.coverage.test-helpers.ts";

describe("parseComputerBrowserArgs — --timeout", () => {
  test("a zero, negative or non-numeric --timeout is refused with the BROWSER usage", () => {
    for (const bad of ["0", "-5", "soon"]) {
      let message = "";
      try {
        parseComputerBrowserArgs(["--origin", "https://example.com", "--timeout", bad]);
      } catch (e) {
        message = e instanceof Error ? e.message : String(e);
      }
      expect(message).toContain("--timeout must be a positive integer (seconds)");
      expect(message).toContain("nimbus computer browser");
      // The browser parser's own usage, never the terminal lane's.
      expect(message).not.toContain("nimbus computer terminal");
      expect(message).not.toContain("--max-actions must be");
    }
  });
});

describe("formatEnvelopePrompt — duration rendering", () => {
  const prompt = (maxWallClockMs: number): string =>
    formatEnvelopePrompt({
      lane: "browser",
      sessionId: "s",
      navigateOrigins: ["https://example.com"],
      scriptOrigins: [],
      maxActions: 1,
      maxWallClockMs,
    });

  // The time limit is the prompt's LAST line, so each expectation is anchored to the end.
  test("whole hours print no zero-minute or zero-second unit", () => {
    expect(prompt(7_200_000)).toMatch(/\n {2}time limit: {5}7200000 ms \(2h\)$/);
  });

  test("hours plus seconds skip the empty minute unit", () => {
    expect(prompt(3_630_000)).toMatch(/\n {2}time limit: {5}3630000 ms \(1h 30s\)$/);
  });

  test("a seconds-only duration prints just the seconds", () => {
    expect(prompt(5_000)).toMatch(/\n {2}time limit: {5}5000 ms \(5s\)$/);
  });
});

describe("broadcast handlers — malformed input", () => {
  function recorder(answer: unknown) {
    const shown: string[] = [];
    const answered: Array<{ requestId: string; approved: boolean }> = [];
    return {
      shown,
      answered,
      ask: async (m: string) => {
        shown.push(m);
        return answer;
      },
      respond: async (requestId: string, approved: boolean) => {
        answered.push({ requestId, approved });
      },
    };
  }

  test("a null or undefined envelope broadcast is ignored — nothing shown, nothing answered", async () => {
    const r = recorder(true);
    await handleEnvelopeBroadcast(null, r.ask, r.respond);
    await handleEnvelopeBroadcast(undefined, r.ask, r.respond);
    expect(r.shown).toEqual([]);
    expect(r.answered).toEqual([]);
  });

  test("a null or undefined action broadcast is ignored — nothing shown, nothing answered", async () => {
    const r = recorder(true);
    await handleActionBroadcast(null, r.ask, r.respond);
    await handleActionBroadcast(undefined, r.ask, r.respond);
    expect(r.shown).toEqual([]);
    expect(r.answered).toEqual([]);
  });

  test("a terminal envelope missing every field renders explicit fallbacks and is still answered", async () => {
    const r = recorder(false);
    await handleEnvelopeBroadcast(
      { requestId: "t1", lane: "terminal", shellId: 7, cwd: null, maxActions: "9" },
      r.ask,
      r.respond,
    );
    expect(r.shown).toHaveLength(1);
    const shown = r.shown[0] ?? "";
    expect(shown).toContain("  session:        unknown\n");
    expect(shown).toContain("  shell:          unknown\n");
    expect(shown).toContain("  directory:      unknown\n");
    // A non-number bound is shown as 0, never echoed from the wire.
    expect(shown).toContain("  max actions:    0\n");
    expect(shown).toContain("  time limit:     0 ms (0ms)");
    expect(r.answered).toEqual([{ requestId: "t1", approved: false }]);
  });

  test("an action broadcast carrying only a requestId renders every fallback, the model line as (none)", async () => {
    const r = recorder(true);
    await handleActionBroadcast({ requestId: "a9" }, r.ask, r.respond);
    expect(r.shown).toEqual([
      [
        "--- Approve this computer-use action? ---",
        "  action:            unknown  (#0, 0/0 actions used)",
        "  gateway observed:  unknown  [unknown: unknown]",
        "  model said (UNTRUSTED — a claim, not a fact): (none)",
      ].join("\n"),
    ]);
    expect(r.answered).toEqual([{ requestId: "a9", approved: true }]);
  });
});

describe("runComputer browser — open parameters and refusals", () => {
  test("--max-actions and --timeout reach computer.sessionOpen as maxActions / maxWallClockMs", async () => {
    const h = harness(openThen(() => entry({ closeReason: "owner" })));
    await runComputer(
      ["browser", "--origin", "https://example.com", "--max-actions", "4", "--timeout", "15"],
      h.deps,
    );
    const open = h.calls.find((c) => c.method === "computer.sessionOpen");
    expect(open?.params).toEqual({
      lane: "browser",
      navigateOrigins: ["https://example.com"],
      scriptOrigins: [],
      maxActions: 4,
      maxWallClockMs: 15_000,
    });
    expect(h.codes).toEqual([0]);
  });

  test("a refusal code this build has no message for is named verbatim, not hidden", async () => {
    const h = harness((method) =>
      method === "computer.sessionOpen" ? { status: "refused", code: "ERR_CU_FUTURE" } : {},
    );
    await runComputer(["browser", "--origin", "https://example.com"], h.deps);
    expect(h.err).toEqual(["nimbus: refused (ERR_CU_FUTURE)\n"]);
    expect(h.codes).toEqual([CU_EXIT_CODES.refused]);
    // Refused before anything opened: the watch loop never ran.
    expect(methods(h)).toEqual(["computer.sessionOpen"]);
  });

  test("a refusal that carries no code at all reports it as unknown", async () => {
    const h = harness((method) => (method === "computer.sessionOpen" ? { status: "refused" } : {}));
    await runComputer(["browser", "--origin", "https://example.com"], h.deps);
    expect(h.err).toEqual(["nimbus: refused (unknown)\n"]);
    expect(h.codes).toEqual([CU_EXIT_CODES.refused]);
  });

  test("every refusal code in the table gets its own message, never the generic fallback", async () => {
    // Iterated from the table itself, not a hand-copied list of its keys: a code added later is
    // held to the same rule without anyone remembering to extend this test.
    const codes = Object.keys(REFUSAL_MESSAGES);
    // The codes the gateway's gate sends today are all still in it (a deleted message fails here).
    expect(codes).toEqual(
      expect.arrayContaining([
        "ERR_CU_NO_BROWSER",
        "ERR_CU_UNSAFE_LAUNCH",
        "ERR_CU_DISABLED",
        "ERR_CU_POLICY_DISABLED",
        "ERR_CU_LANE_NOT_ALLOWED",
        "ERR_CU_BAD_ORIGIN",
        "ERR_CU_BAD_BOUNDS",
        "ERR_CU_LAUNCH_FAILED",
        "ERR_CU_NO_SHELL",
        "ERR_CU_UNKNOWN_SHELL",
        "ERR_CU_SANDBOX_DEGRADED",
        "ERR_CU_TERMINAL_NETWORK_UNSUPPORTED",
        "ERR_CU_TERMINAL_RELATIVE_CWD",
      ]),
    );
    const messages: string[] = [];
    for (const code of codes) {
      const h = harness((method) =>
        method === "computer.sessionOpen" ? { status: "refused", code } : {},
      );
      await runComputer(["terminal", "--cwd", "."], h.deps);
      const message = h.err.join("");
      expect(message).toBe(`${REFUSAL_MESSAGES[code]}\n`);
      expect(message.startsWith("nimbus: ")).toBe(true);
      expect(message).not.toContain("refused (");
      messages.push(message);
    }
    expect(new Set(messages).size).toBe(codes.length);
  });
});

describe("runComputer sessions / close", () => {
  test("sessions renders open and closed rows, with the close reason only when there is one", async () => {
    const h = harness(() => ({
      sessions: [
        entry({ sessionId: "s-open", open: true, closedAt: null, actionsUsed: 2 }),
        entry({
          sessionId: "s-done",
          lane: "terminal",
          open: false,
          closeReason: "terminated_budget",
          actionsUsed: 5,
        }),
      ],
    }));
    await runComputer(["sessions"], h.deps);
    expect(h.out.join("")).toBe(
      "s-open  browser  open  actions=2\ns-done  terminal  closed  actions=5  (terminated_budget)\n",
    );
    expect(h.calls).toEqual([{ method: "computer.sessionStatus", params: {} }]);
    expect(h.codes).toEqual([]);
  });

  test("a sessions failure — Error or not — is printed and refuses", async () => {
    for (const thrown of [new Error("gateway not running"), "socket reset"]) {
      const h = harness(
        () => ({}),
        () => ({
          runWithClient: async () => {
            throw thrown;
          },
        }),
      );
      await runComputer(["sessions"], h.deps);
      expect(h.err).toEqual([`${thrown instanceof Error ? thrown.message : thrown}\n`]);
      expect(h.out).toEqual([]);
      expect(h.codes).toEqual([CU_EXIT_CODES.refused]);
    }
  });

  test("close prints a non-closed status and refuses rather than exiting 0", async () => {
    const h = harness(() => ({ status: "not_found" }));
    await runComputer(["close", "sess-x"], h.deps);
    expect(h.out).toEqual(["not_found\n"]);
    expect(h.codes).toEqual([CU_EXIT_CODES.refused]);
    expect(h.calls).toEqual([{ method: "computer.sessionClose", params: { sessionId: "sess-x" } }]);
  });

  test("a clean close sets no exit code at all", async () => {
    const h = harness(() => ({ status: "closed" }));
    await runComputer(["close", "sess-x"], h.deps);
    expect(h.out).toEqual(["closed\n"]);
    expect(h.codes).toEqual([]);
  });

  test("a close transport failure — Error or not — is printed and refuses", async () => {
    for (const thrown of [new Error("gateway went away"), "pipe reset"]) {
      const h = harness(
        () => ({}),
        () => ({
          runWithClient: async () => {
            throw thrown;
          },
        }),
      );
      await runComputer(["close", "sess-x"], h.deps);
      expect(h.err).toEqual([`${thrown instanceof Error ? thrown.message : thrown}\n`]);
      expect(h.out).toEqual([]);
      expect(h.codes).toEqual([CU_EXIT_CODES.refused]);
    }
  });
});
