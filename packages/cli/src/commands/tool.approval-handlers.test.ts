import { describe, expect, test } from "bun:test";
import { harness } from "./testing/tool.test-helpers.ts";
import {
  formatToolApprovalPrompt,
  handleToolApprovalBroadcast,
  handleToolSaveApprovalBroadcast,
} from "./tool.ts";

describe("formatToolApprovalPrompt", () => {
  // Shared minimal values for the tests below that aren't exercising `inputSchema`/`grounding`
  // themselves -- an empty schema and an ungrounded draft, matching the CLI's own defaults for a
  // malformed broadcast.
  const NO_PARAMS = { type: "object" as const, properties: {} };
  const UNGROUNDED = { kind: "description_only" as const };

  test("shows the tool body VERBATIM, not a digest", () => {
    const text = formatToolApprovalPrompt({
      toolName: "generated_tg_a",
      description: "fetch weather",
      body: "export default async function main() { return 1; }",
      approvedHosts: ["api.example.com"],
      credentialHosts: [],
      inputSchema: NO_PARAMS,
      grounding: UNGROUNDED,
    });
    expect(text).toContain("export default async function main() { return 1; }");
  });

  test("lists the approved hosts and credential hosts", () => {
    const text = formatToolApprovalPrompt({
      toolName: "generated_tg_a",
      description: "d",
      body: "1",
      approvedHosts: ["a.example.com", "b.example.com"],
      credentialHosts: ["a.example.com"],
      inputSchema: NO_PARAMS,
      grounding: UNGROUNDED,
    });
    expect(text).toContain("a.example.com, b.example.com");
    expect(text.toLowerCase()).toContain("credential hosts:");
  });

  test("states an empty credential host list explicitly, not by omission", () => {
    const text = formatToolApprovalPrompt({
      toolName: "generated_tg_a",
      description: "d",
      body: "1",
      approvedHosts: ["a.example.com"],
      credentialHosts: [],
      inputSchema: NO_PARAMS,
      grounding: UNGROUNDED,
    });
    expect(text.toLowerCase()).toContain("credential hosts: none");
  });

  /**
   * I39's WHERE-not-WHAT residual, made real rather than merely documented in
   * docs/SECURITY-INVARIANTS.md. A real assertion on rendered output, not a snapshot -- a snapshot
   * would still pass if the line silently vanished from the template.
   */
  test("discloses that the host list bounds WHERE, never WHAT, a tool may send", () => {
    const text = formatToolApprovalPrompt({
      toolName: "generated_tg_a",
      description: "d",
      body: "1",
      approvedHosts: ["a.example.com"],
      credentialHosts: [],
      inputSchema: NO_PARAMS,
      grounding: UNGROUNDED,
    });
    expect(text).toContain(
      "note: an approved host may receive anything this tool can compute. The host list bounds",
    );
    expect(text).toContain("WHERE it may send, never WHAT.");
  });

  test("the approval prompt shows the parameters the owner is approving", () => {
    const out = formatToolApprovalPrompt({
      toolName: "generated_t1",
      description: "d",
      body: "return 1;",
      approvedHosts: ["api.github.com"],
      credentialHosts: [],
      inputSchema: {
        type: "object",
        properties: { owner: { type: "string" } },
        required: ["owner"],
      },
      grounding: { kind: "endpoints", count: 3, services: ["github-api"] },
    });
    expect(out).toContain("owner");
    expect(out).toContain("required");
    expect(out).toContain("3 indexed endpoint");
  });

  test("the prompt discloses when the draft was NOT grounded", () => {
    const out = formatToolApprovalPrompt({
      toolName: "generated_t1",
      description: "d",
      body: "return 1;",
      approvedHosts: ["api.github.com"],
      credentialHosts: [],
      inputSchema: NO_PARAMS,
      grounding: { kind: "description_only" },
    });
    expect(out).toContain("no indexed API specification");
  });
});

describe("handleToolApprovalBroadcast", () => {
  const REQ = {
    requestId: "r1",
    toolName: "generated_tg_a",
    description: "d",
    body: "console.log(1)",
    approvedHosts: ["a.example.com"],
    credentialHosts: [],
  };

  test("approves only on an explicit true", async () => {
    const h = harness(true);
    await handleToolApprovalBroadcast(REQ, h.ask, h.respond);
    expect(h.answered).toEqual([{ requestId: "r1", approved: true }]);
    expect(h.shown[0]).toContain("console.log(1)");
  });

  test("a plain false is a denial", async () => {
    const h = harness(false);
    await handleToolApprovalBroadcast(REQ, h.ask, h.respond);
    expect(h.answered[0]?.approved).toBe(false);
  });

  // A review comment asked for `@clack/prompts`'s canonical `CANCEL_SYMBOL` here instead of the
  // registered symbol below, on the grounds that the real `isCancel(Symbol.for("clack:cancel"))` is
  // false, so this test never reaches the cancel arm. That holds for the real package: its cancel
  // value is an UNREGISTERED `Symbol("clack:cancel")`. It was not exported when this test was
  // written (v1.7); 1.8.x re-exports it from `@clack/core`, but this file still cannot rely on it.
  // In a whole-repo run `@clack/prompts` may already be `test/helpers/cli-mocks.ts`'s
  // process-global replacement, which exports no `CANCEL_SYMBOL` and whose `isCancel` matches
  // `Symbol.for("clack:cancel")` instead -- so which value is "the cancel" depends on which module
  // the run happened to load.
  //
  // What makes cancellation safe does not depend on that, because it is not `isCancel` at all: it
  // is the `answer === true` conjunct, which admits ONLY the boolean. A cancel is one member of the
  // set of non-`true` answers, so pinning the whole set holds under either module, and is a
  // stronger statement than pinning the one member would have been.
  test.each([
    ["a foreign symbol standing in for a cancel", Symbol.for("clack:cancel")],
    ["a bare symbol", Symbol("anything")],
    ["undefined, as an abandoned prompt yields", undefined],
    ["null", null],
    ["the STRING 'true', not the boolean", "true"],
    ["1, which is truthy but not true", 1],
    ["an object", {}],
  ])("%s is a denial, never an approval", async (_label, answer) => {
    const h = harness(answer);
    await handleToolApprovalBroadcast(REQ, h.ask, h.respond);
    expect(h.answered[0]?.approved).toBe(false);
  });

  test("a broadcast with no usable requestId is IGNORED, not answered", async () => {
    for (const bad of [{}, { requestId: "" }, { requestId: 7 }, undefined]) {
      const h = harness(true);
      await handleToolApprovalBroadcast(bad, h.ask, h.respond);
      expect(h.answered).toEqual([]);
      expect(h.shown).toEqual([]);
    }
  });

  test("survives non-string / non-array fields rather than throwing before responding", async () => {
    const h = harness(false);
    await handleToolApprovalBroadcast(
      { requestId: "r4", toolName: 7, body: {}, approvedHosts: "nope" },
      h.ask,
      h.respond,
    );
    expect(h.answered[0]?.requestId).toBe("r4");
    expect(h.shown[0]).toContain("none"); // malformed hosts render as "none", not a crash
  });

  test("a malformed inputSchema renders as 'none', never throws before responding", async () => {
    const h = harness(false);
    await handleToolApprovalBroadcast(
      { ...REQ, requestId: "r5", inputSchema: "not a schema" },
      h.ask,
      h.respond,
    );
    expect(h.answered[0]?.requestId).toBe("r5");
    expect(h.shown[0]).toContain("parameters:       none");
  });

  test("a malformed grounding renders as description_only, never throws before responding", async () => {
    const h = harness(false);
    await handleToolApprovalBroadcast(
      { ...REQ, requestId: "r6", grounding: { kind: "not-a-real-kind" } },
      h.ask,
      h.respond,
    );
    expect(h.answered[0]?.requestId).toBe("r6");
    expect(h.shown[0]).toContain("no indexed API specification");
  });

  test("an inputSchema/grounding entirely absent from the broadcast still renders safely", async () => {
    const h = harness(false);
    await handleToolApprovalBroadcast({ requestId: "r7" }, h.ask, h.respond);
    expect(h.answered[0]?.requestId).toBe("r7");
    expect(h.shown[0]).toContain("parameters:       none");
    expect(h.shown[0]).toContain("no indexed API specification");
  });
});

describe("the create and save approval handlers -- one normaliser, never one prompt", () => {
  // Both handlers validate through the same `toToolApprovalPrompt` and differ ONLY in the prompt
  // they render, which makes rendering the OTHER handler's prompt the one regression that sharing
  // invites -- and a body-only assertion cannot see it, since both prompts show the body verbatim.
  // A save rendered with the create copy would under-disclose a STANDING grant as the one-off the
  // owner already approved once.
  const REQ = {
    requestId: "s1",
    toolName: "generated_tg_a",
    description: "d",
    body: "return 1;",
    approvedHosts: ["a.example.com"],
    credentialHosts: [],
  };

  test("the create handler renders the one-off prompt, never the standing-approval one", async () => {
    const h = harness(true);
    await handleToolApprovalBroadcast(REQ, h.ask, h.respond);
    expect(h.shown[0]).toContain('Register the generated tool "generated_tg_a"?');
    expect(h.shown[0]).not.toContain("Persist the generated tool");
    expect(h.shown[0]).not.toContain("STANDING APPROVAL");
  });

  test("the save handler renders the standing-approval prompt, never the one-off one", async () => {
    const h = harness(true);
    await handleToolSaveApprovalBroadcast({ ...REQ, persistence: true }, h.ask, h.respond);
    expect(h.shown[0]).toContain('Persist the generated tool "generated_tg_a"');
    expect(h.shown[0]).toContain("STANDING APPROVAL");
    expect(h.shown[0]).not.toContain("Register the generated tool");
    expect(h.answered).toEqual([{ requestId: "s1", approved: true }]);
  });

  test("the save handler IGNORES a broadcast with no usable requestId, rather than answering", async () => {
    for (const bad of [{}, { requestId: "" }, { requestId: 7 }, undefined]) {
      const h = harness(true);
      await handleToolSaveApprovalBroadcast(bad, h.ask, h.respond);
      expect(h.answered).toEqual([]);
      expect(h.shown).toEqual([]);
    }
  });

  test.each([
    ["false", false],
    ["a bare symbol", Symbol("anything")],
    ["undefined, as an abandoned prompt yields", undefined],
    ["the STRING 'true', not the boolean", "true"],
    ["1, which is truthy but not true", 1],
  ])("the save handler treats %s as a denial", async (_label, answer) => {
    const h = harness(answer);
    await handleToolSaveApprovalBroadcast(REQ, h.ask, h.respond);
    expect(h.answered).toEqual([{ requestId: "s1", approved: false }]);
  });

  test("the save handler renders a malformed broadcast safely, and still answers", async () => {
    const h = harness(false);
    await handleToolSaveApprovalBroadcast(
      {
        requestId: "s5",
        toolName: 7,
        body: {},
        approvedHosts: "nope",
        credentialHosts: ["a.example.com", 7],
        inputSchema: "not a schema",
        grounding: { kind: "not-a-real-kind" },
      },
      h.ask,
      h.respond,
    );
    expect(h.answered).toEqual([{ requestId: "s5", approved: false }]);
    expect(h.shown[0]).toContain('Persist the generated tool "unknown"');
    expect(h.shown[0]).toContain("  hosts:            none");
    // All-or-nothing: one non-string host hides the whole list rather than showing the rest.
    expect(h.shown[0]).toContain("  credential hosts: none");
    expect(h.shown[0]).toContain("  parameters:       none");
    expect(h.shown[0]).toContain("no indexed API specification");
  });

  test("both prompts show each host list under its OWN label", async () => {
    // Both lists go through one validator, so the mistake left to make is handing it the wrong
    // field. Every other test here would pass that, while the owner approved a credential going
    // to a host they had been shown as credential-free.
    const req = {
      ...REQ,
      approvedHosts: ["a.example.com", "b.example.com"],
      credentialHosts: ["b.example.com"],
    };
    for (const handle of [handleToolApprovalBroadcast, handleToolSaveApprovalBroadcast]) {
      const h = harness(false);
      await handle(req, h.ask, h.respond);
      expect(h.shown[0]).toMatch(/^ *hosts: +a\.example\.com, b\.example\.com$/m);
      expect(h.shown[0]).toMatch(/^ *credential hosts: +b\.example\.com$/m);
    }
  });
});
