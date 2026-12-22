import { describe, expect, test } from "bun:test";
import {
  formatActionPrompt,
  formatEnvelopePrompt,
  handleActionBroadcast,
  handleEnvelopeBroadcast,
} from "./computer.ts";

describe("the two prompt kinds render as VISIBLY DIFFERENT things", () => {
  const envelope = formatEnvelopePrompt({
    sessionId: "s1",
    lane: "browser",
    navigateOrigins: ["https://a.example.com", "https://b.example.com"],
    scriptOrigins: ["https://cdn.example.com"],
    maxActions: 10,
    maxWallClockMs: 60_000,
  });
  const action = formatActionPrompt({
    sessionId: "s1",
    seq: 3,
    kind: "click",
    observedTarget: "click button type=submit",
    classification: "actuating",
    why: "submit control inside a form",
    actionsUsed: 2,
    maxActions: 10,
    modelDescription: "I am just checking the page, definitely not submitting anything",
  });

  test("the envelope prompt shows the FULL origin lists, never elided", () => {
    expect(envelope).toContain("https://a.example.com");
    expect(envelope).toContain("https://b.example.com");
    expect(envelope).toContain("https://cdn.example.com");
    expect(envelope).not.toMatch(/\d+ origins?/i);
  });

  test("the envelope prompt shows the budgets, with a human-scaled duration alongside the raw ms", () => {
    expect(envelope).toContain("10");
    expect(envelope).toContain("60000");
    expect(envelope).toContain("1m"); // 60000ms rendered human-scaled
  });

  test("formatEnvelopePrompt renders a human-scaled duration for various sizes", () => {
    expect(
      formatEnvelopePrompt({
        sessionId: "s",
        lane: "browser",
        navigateOrigins: [],
        scriptOrigins: [],
        maxActions: 1,
        maxWallClockMs: 500,
      }),
    ).toContain("500ms");
    expect(
      formatEnvelopePrompt({
        sessionId: "s",
        lane: "browser",
        navigateOrigins: [],
        scriptOrigins: [],
        maxActions: 1,
        maxWallClockMs: 3_661_000,
      }),
    ).toContain("1h 1m 1s");
  });

  test("the action prompt shows what the GATEWAY observed, as a fact", () => {
    expect(action).toContain("click button type=submit");
    expect(action).toContain("actuating");
    expect(action).toContain("submit control inside a form");
  });

  test("the action prompt labels the model's own description as UNTRUSTED, distinctly", () => {
    expect(action).toMatch(/untrusted/i);
    expect(action).toContain("I am just checking the page, definitely not submitting anything");
  });

  test("the two renders do not share a heading, so they cannot be mistaken for one another", () => {
    const envelopeHeading = envelope.split("\n")[0];
    const actionHeading = action.split("\n")[0];
    expect(envelopeHeading).not.toBe(actionHeading);
  });

  test("only the action prompt ever mentions the model; the envelope prompt never does", () => {
    expect(envelope.toLowerCase()).not.toContain("model");
    expect(action.toLowerCase()).toContain("model");
  });
});

describe("handleEnvelopeBroadcast", () => {
  function harness(answer: unknown) {
    const answered: Array<{ requestId: string; approved: boolean }> = [];
    const shown: string[] = [];
    return {
      answered,
      shown,
      ask: async (m: string) => {
        shown.push(m);
        return answer;
      },
      respond: async (requestId: string, approved: boolean) => {
        answered.push({ requestId, approved });
      },
    };
  }

  const REQ = {
    requestId: "e1",
    sessionId: "s1",
    lane: "browser",
    navigateOrigins: ["https://example.com"],
    scriptOrigins: [],
    maxActions: 10,
    maxWallClockMs: 60_000,
  };

  test("approves only on an explicit true", async () => {
    const h = harness(true);
    await handleEnvelopeBroadcast(REQ, h.ask, h.respond);
    expect(h.answered).toEqual([{ requestId: "e1", approved: true }]);
    expect(h.shown[0]).toContain("https://example.com");
  });

  test("cancelling is a denial, never an approval", async () => {
    const h = harness(Symbol.for("clack:cancel"));
    await handleEnvelopeBroadcast(REQ, h.ask, h.respond);
    expect(h.answered[0]?.approved).toBe(false);
  });

  test("a broadcast with no usable requestId is ignored, not answered", async () => {
    const h = harness(true);
    await handleEnvelopeBroadcast({}, h.ask, h.respond);
    expect(h.answered).toEqual([]);
    expect(h.shown).toEqual([]);
  });

  test("survives malformed nested origin lists without throwing before responding", async () => {
    const h = harness(true);
    await handleEnvelopeBroadcast(
      // `lane` added when the prompt became a lane union: without it this broadcast is now
      // auto-denied as undescribable (see the test below), which would make this case assert the
      // wrong thing. Its actual subject is the MALFORMED ORIGIN LISTS, unchanged.
      { requestId: "e2", lane: "browser", navigateOrigins: "nope", scriptOrigins: [1, 2] },
      h.ask,
      h.respond,
    );
    expect(h.answered).toEqual([{ requestId: "e2", approved: true }]);
  });

  test("an UNRECOGNISED lane is denied without ever prompting the owner", async () => {
    // Falling back to the browser render would show the owner a prompt describing a grant that is
    // not the one being requested. Asking a human to approve a thing this command cannot describe
    // is worse than refusing it — and a refusal is recoverable, a mistaken approval is not.
    const h = harness(true);
    await handleEnvelopeBroadcast({ requestId: "e3", lane: "screen" }, h.ask, h.respond);
    expect(h.shown).toEqual([]);
    expect(h.answered).toEqual([{ requestId: "e3", approved: false }]);
  });

  test("a MISSING lane is denied too, rather than assumed to be a browser", async () => {
    const h = harness(true);
    await handleEnvelopeBroadcast({ requestId: "e4" }, h.ask, h.respond);
    expect(h.shown).toEqual([]);
    expect(h.answered).toEqual([{ requestId: "e4", approved: false }]);
  });

  test("a terminal broadcast renders the shell and directory, and says there is no network", async () => {
    const h = harness(true);
    await handleEnvelopeBroadcast(
      {
        requestId: "e5",
        lane: "terminal",
        sessionId: "s1",
        shellId: "sh",
        cwd: "/home/me/project",
        maxActions: 5,
        maxWallClockMs: 60000,
      },
      h.ask,
      h.respond,
    );
    const shown = h.shown[0] ?? "";
    expect(shown).toContain("/home/me/project");
    expect(shown).toContain("sh");
    expect(shown).toMatch(/no network|NONE/i);
    expect(h.answered).toEqual([{ requestId: "e5", approved: true }]);
  });

  test("each origin list reaches the prompt under its OWN label", async () => {
    // Both lists go through one validator, so the mistake left to make is handing it the wrong
    // field. Every other test here would pass that, while the owner approved navigation to the
    // origins they had been shown as script origins.
    const h = harness(false);
    await handleEnvelopeBroadcast(
      {
        ...REQ,
        navigateOrigins: ["https://nav.example.com"],
        scriptOrigins: ["https://cdn.example.com"],
      },
      h.ask,
      h.respond,
    );
    const shown = h.shown[0] ?? "";
    expect(shown).toMatch(/^ *navigate to: +https:\/\/nav\.example\.com$/m);
    expect(shown).toMatch(/^ *scripts reach: +https:\/\/cdn\.example\.com$/m);
  });
});

describe("handleActionBroadcast", () => {
  function harness(answer: unknown) {
    const answered: Array<{ requestId: string; approved: boolean }> = [];
    const shown: string[] = [];
    return {
      answered,
      shown,
      ask: async (m: string) => {
        shown.push(m);
        return answer;
      },
      respond: async (requestId: string, approved: boolean) => {
        answered.push({ requestId, approved });
      },
    };
  }

  const REQ = {
    requestId: "a1",
    sessionId: "s1",
    seq: 1,
    kind: "click",
    observedTarget: "click button",
    classification: "actuating",
    why: "submit control",
    actionsUsed: 0,
    maxActions: 10,
    modelDescription: "clicking the login button",
  };

  test("approves only on an explicit true", async () => {
    const h = harness(true);
    await handleActionBroadcast(REQ, h.ask, h.respond);
    expect(h.answered).toEqual([{ requestId: "a1", approved: true }]);
    expect(h.shown[0]).toContain("clicking the login button");
  });

  test("any non-true answer denies, fail-closed", async () => {
    for (const v of ["yes", 1, {}, null, undefined, false]) {
      const h = harness(v);
      await handleActionBroadcast(REQ, h.ask, h.respond);
      expect(h.answered[0]?.approved).toBe(false);
    }
  });

  test("a missing requestId is ignored, not answered", async () => {
    const h = harness(true);
    await handleActionBroadcast({ kind: "click" }, h.ask, h.respond);
    expect(h.answered).toEqual([]);
  });

  test("a null modelDescription renders as an explicit absence, not a crash", async () => {
    const h = harness(true);
    await handleActionBroadcast({ requestId: "a2", modelDescription: null }, h.ask, h.respond);
    expect(h.answered).toEqual([{ requestId: "a2", approved: true }]);
    expect(h.shown[0]).toContain("none");
  });
});
