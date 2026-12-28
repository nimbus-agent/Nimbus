/** The act-door tools: `propose_action`, `describe_actions` and `capture_status`. */

import { describe, expect, test } from "bun:test";
import { CAPTURE_TOOL_SPECS, captureToolsFor } from "./capture-tools.ts";
import type { IpcCallable } from "./client-surface.ts";
import { deps } from "./testing/capture-tools.test-helpers.ts";
import type { AdapterDeps } from "./tool-runtime.ts";

function depsWithStatus(status: Record<string, unknown>): AdapterDeps {
  return deps(async (m) => (m === "capture.status" ? status : undefined)).deps;
}

function depsRecording(
  calls: Array<[string, unknown]>,
  answers: Record<string, unknown>,
): AdapterDeps {
  const client: IpcCallable = {
    call: async <T>(m: string, p?: unknown) => {
      calls.push([m, p]);
      return answers[m] as T;
    },
    disconnect: async () => {},
  };
  return { getClient: async () => client };
}

describe("act door tools", () => {
  test("propose_action is absent unless actionEnabled; capture_status present with any kind", async () => {
    const off = await captureToolsFor(
      depsWithStatus({ enabled: true, kinds: ["note"], actionEnabled: false }),
    );
    expect(off.map((t) => t.name)).toEqual(["capture_note", "capture_status"]);
    const on = await captureToolsFor(
      depsWithStatus({
        enabled: true,
        kinds: ["note", "action"],
        actionEnabled: true,
        proposableActionTypes: ["jira.issue.create", "slack.message.post"],
      }),
    );
    expect(on.map((t) => t.name)).toEqual([
      "capture_note",
      "propose_action",
      "describe_actions",
      "capture_status",
    ]);
    // The type list moved to describe_actions: propose_action's text carries no list (AD3a-2b).
    const proposeText = on.find((t) => t.name === "propose_action")?.description ?? "";
    expect(proposeText).not.toContain("jira.issue.create");
    expect(proposeText).not.toContain("slack.message.post");
  });

  test("action in kinds but actionEnabled false (e.g. policy mcp_action) → no propose_action", async () => {
    const t = await captureToolsFor(
      depsWithStatus({ enabled: true, kinds: ["action"], actionEnabled: false }),
    );
    expect(t.map((x) => x.name)).toEqual(["capture_status"]);
  });

  test("actionEnabled registers propose_action and describe_actions whatever the status lists (AD3a-2b)", async () => {
    const t = await captureToolsFor(
      depsWithStatus({
        enabled: true,
        kinds: ["action"],
        actionEnabled: true,
        proposableActionTypes: [7],
      }),
    );
    expect(t.map((x) => x.name)).toEqual(["propose_action", "describe_actions", "capture_status"]);
    expect(t.find((x) => x.name === "propose_action")?.description).not.toContain(
      "(none configured)",
    );
  });

  test("sink off: no tools at all", async () => {
    expect(await captureToolsFor(depsWithStatus({ enabled: false, kinds: [] }))).toEqual([]);
  });

  test("propose_action submits {actionType, input, summary} and says it has NOT run", async () => {
    const calls: Array<[string, unknown]> = [];
    const d = depsRecording(calls, {
      "capture.submit": { id: "cap_1", state: "proposed", expiresAt: 0 },
    });
    const spec = CAPTURE_TOOL_SPECS.find((s) => s.name === "propose_action");
    const out = await spec?.run(
      d,
      { actionType: "slack.message.post", input: { text: "hi" }, summary: "why" },
      () => "agent",
    );
    expect(calls[0]).toEqual([
      "capture.submit",
      {
        kind: "action",
        payload: { actionType: "slack.message.post", input: { text: "hi" }, summary: "why" },
        clientLabel: "agent",
      },
    ]);
    expect(out?.content[0]?.text).toContain("has NOT run");
    expect(out?.content[0]?.text).toContain("1970-01-01T00:00:00.000Z");
    // The owner approves an action in one step with `nimbus approvals <id>` (agent door AD2).
    expect(out?.content[0]?.text).toContain("`nimbus approvals cap_1`");
    expect(out?.content[0]?.text).not.toContain("captures accept");
  });

  test("the propose_action description names nimbus approvals, not captures accept", () => {
    const spec = CAPTURE_TOOL_SPECS.find((s) => s.name === "propose_action");
    expect(spec?.description).toContain("`nimbus approvals <id>`");
    expect(spec?.description).not.toContain("captures accept");
  });

  test("the propose_action description points to describe_actions and appends no type list (AD3a-2b)", async () => {
    const t = await captureToolsFor(
      depsWithStatus({
        enabled: true,
        kinds: ["action"],
        actionEnabled: true,
        proposableActionTypes: ["github.pr.merge", "slack.message.post"],
      }),
    );
    const d = t.find((x) => x.name === "propose_action")?.description ?? "";
    expect(d).not.toContain("send an email");
    expect(d).toContain("describe_actions");
    expect(d).toContain("approved for outside agents");
    expect(d).not.toContain("Deprecated");
    expect(d).toContain("mail sends are never accepted");
    expect(d).toContain("only a fixed code");
    expect(d).not.toContain("github.pr.merge");
    expect(d).not.toContain("Accepted action types on this machine");
    expect(d).toEndWith(".");
  });

  test("capture_status says a rejected action may carry a code (AD3a-2a)", () => {
    const spec = CAPTURE_TOOL_SPECS.find((s) => s.name === "capture_status");
    expect(spec?.description).toContain("errorCode");
  });

  test("propose_action without an expiresAt names the TTL rather than inventing a time", async () => {
    const d = depsRecording([], { "capture.submit": { id: "cap_2", state: "proposed" } });
    const spec = CAPTURE_TOOL_SPECS.find((s) => s.name === "propose_action");
    const out = await spec?.run(
      d,
      { actionType: "slack.message.post", input: {}, summary: "s" },
      () => undefined,
    );
    expect(out?.content[0]?.text).toContain("expires its TTL");
  });

  test("capture_status returns the state JSON", async () => {
    const d = depsRecording([], {
      "capture.state": { kind: "action", state: "executed", outcomeRef: "https://x" },
    });
    const spec = CAPTURE_TOOL_SPECS.find((s) => s.name === "capture_status");
    const out = await spec?.run(d, { id: "cap_1" }, () => undefined);
    expect(JSON.parse(out?.content[0]?.text ?? "{}")).toEqual({
      kind: "action",
      state: "executed",
      outcomeRef: "https://x",
    });
  });
});

describe("describe_actions (AD3a-2b)", () => {
  const spec = () => CAPTURE_TOOL_SPECS.find((s) => s.name === "describe_actions");

  test("is registered only with the act door and is read-only", async () => {
    expect(spec()?.kind).toBe("describe");
    expect(spec()?.annotations).toEqual({
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    });
    const off = await captureToolsFor(
      depsWithStatus({ enabled: true, kinds: ["note", "action"], actionEnabled: false }),
    );
    expect(off.map((t) => t.name)).not.toContain("describe_actions");
  });

  test("with no arguments it sends an empty object, and actionTypes is passed through untouched", async () => {
    const calls: Array<[string, unknown]> = [];
    const d = depsRecording(calls, { "capture.describe": { actions: [], truncated: false } });
    await spec()?.run(d, {}, () => "agent");
    await spec()?.run(d, { actionTypes: ["github.pr.merge", "x".repeat(300)] }, () => "agent");
    expect(calls).toEqual([
      ["capture.describe", {}],
      ["capture.describe", { actionTypes: ["github.pr.merge", "x".repeat(300)] }],
    ]);
  });

  test("the result is one text block holding the reply's JSON, not wrapped in an I11 envelope", async () => {
    const reply = {
      actions: [{ actionType: "github.pr.merge", state: "approved", wave: 4 }],
      truncated: false,
    };
    const d = depsRecording([], { "capture.describe": reply });
    const out = await spec()?.run(d, {}, () => undefined);
    expect(out?.content).toHaveLength(1);
    expect(out?.content[0]?.type).toBe("text");
    expect(JSON.parse(out?.content[0]?.text ?? "null")).toEqual(reply);
    expect(out?.content[0]?.text).not.toContain("<tool_output");
    expect(out).not.toHaveProperty("structuredContent");
  });

  test("a gateway refusal is an isError result carrying the code", async () => {
    const { deps: d } = deps(async () => {
      throw new Error("ERR_CAPTURE_RATE_LIMITED: too many describe attempts this hour");
    });
    const out = await spec()?.run(d, {}, () => undefined);
    expect(out?.isError).toBe(true);
    expect(out?.content[0]?.text).toContain("ERR_CAPTURE_RATE_LIMITED");
  });

  test("its description says what the reply holds and what describing can do", () => {
    const d = spec()?.description ?? "";
    expect(d).toContain("actionTypes");
    expect(d).toContain("input schema");
    expect(d).toContain("start");
    expect(d).toContain("registered");
    // It must not claim to be free of effects: describing can start a connector and record a suspension.
    expect(d).not.toContain("Read only");
    expect(d).toContain("proposes and dispatches nothing");
    expect(d).toContain("suspended");
    // It says no reason for not_proposable, and claims nothing about registration status.
    expect(d).toContain("does not say why");
  });

  test("it describes an approved user MCP tool and no longer says such tools are never described (AD5a)", () => {
    const d = spec()?.description ?? "";
    expect(d).not.toContain("are not described");
    expect(d).toContain("mcp_<id>.<tool>");
    expect(d).toContain("approved that tool for outside agents by name");
    expect(d).toContain("third-party");
  });

  test("propose_action names the user MCP type form and that the owner approves it by name (AD5a)", async () => {
    const t = await captureToolsFor(
      depsWithStatus({ enabled: true, kinds: ["action"], actionEnabled: true }),
    );
    const d = t.find((x) => x.name === "propose_action")?.description ?? "";
    expect(d).toContain("mcp_<id>.<tool>");
    expect(d).toContain("by name");
  });

  test("readOnlyHint matches capture_status and means proposes-and-dispatches-nothing", () => {
    const status = CAPTURE_TOOL_SPECS.find((s) => s.name === "capture_status");
    expect(status?.annotations.readOnlyHint).toBe(true);
    expect(spec()?.annotations.readOnlyHint).toBe(true);
  });
});

describe("propose_action reply (AD3b)", () => {
  test("a reply from an older gateway that still carries a deprecation prints none", async () => {
    const esc = String.fromCodePoint(0x1b);
    const d = depsRecording([], {
      "capture.submit": {
        id: "cap_9",
        state: "proposed",
        expiresAt: 0,
        legacy: true,
        deprecation: `Deprecated: x${esc}[2J accepted for now`,
      },
    });
    const spec = CAPTURE_TOOL_SPECS.find((s) => s.name === "propose_action");
    const out = await spec?.run(d, { actionType: "a.b", input: {}, summary: "s" }, () => undefined);
    const text = out?.content[0]?.text ?? "";
    expect(text).toContain("has NOT run");
    expect(text).not.toContain("Deprecated");
  });
});
