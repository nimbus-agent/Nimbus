import { describe, expect, test } from "bun:test";
import { DEFAULT_MCP_SINK_CONFIG } from "../config/mcp-sink-toml.ts";
import { agentDoorRow } from "../connectors/connector-writes/agent-door.ts";
import { CONNECTOR_WRITE_ROWS } from "../connectors/connector-writes/index.ts";
import {
  buildConnectorWritePreviewFrom,
  renderConnectorWritePreviewLines,
} from "../connectors/connector-writes/preview.ts";
import { appendAuditEntry } from "../db/audit-chain.ts";
import { makeEgressSink } from "../egress/egress-ledger.ts";
import { isBeforeReadActionType } from "../engine/before-state.ts";
import { NO_POLICY_OVERLAY } from "../engine/executor.ts";
import { formatProposerBlock } from "../engine/proposer-block.ts";
import type { ConnectorDispatcher, PlannedAction } from "../engine/types.ts";
import { resolveCaptureCapability } from "../mcp-sink/capture-capability.ts";
import type { CaptureGateDeps } from "../mcp-sink/capture-gate.ts";
import { dispatchApprovalsRpc } from "./approvals-rpc.ts";
import { classifyViaApprovedDoor, PERMISSIVE_DOOR } from "./approved-door.test-helpers.ts";
import { buildActDeps, type CaptureActWiring, type CaptureRpcCtx } from "./capture-rpc.ts";
import type { ConsentCoordinator } from "./consent.ts";
import {
  B1_PROPOSABLE,
  B2_PROPOSABLE,
  C2_PROPOSABLE,
  isProposable,
  proposerFrom,
  setupCaptureRpcTests,
} from "./testing/capture-rpc.test-helpers.ts";

const scene = setupCaptureRpcTests();

/** The act door's per-type dispatcher: a before-read FAILS (`Before: unavailable (failed)`), a write answers `reply`. */
function failingReads(dispatched: PlannedAction[], reply: unknown): ConnectorDispatcher {
  return {
    dispatch: (a) => {
      dispatched.push(a);
      return isBeforeReadActionType(a.type)
        ? Promise.reject(new Error("before-read unavailable in this fixture"))
        : Promise.resolve(reply);
    },
  };
}

/** The writes among the dispatched actions (a row's before-reads are separate, gated actions). */
function writesOf(dispatched: readonly PlannedAction[]): PlannedAction[] {
  return dispatched.filter((a) => !isBeforeReadActionType(a.type));
}

/** The action the act door hands the executor for an accepted proposal. */
function agentAction(
  type: string,
  toolId: string,
  input: Record<string, unknown>,
  prov: Parameters<typeof proposerFrom>[0],
): PlannedAction {
  return {
    type,
    origin: "agent",
    proposer: proposerFrom(prov),
    payload: { mcpToolId: toolId, input },
  };
}

/**
 * The prompt the owner sees for a proposal of `type`, built from the pieces the executor owns: its
 * header and origin line, the real row's typed preview WITH the before-state the failing reader
 * leaves, and the trailing UNVERIFIED proposer block.
 */
const toolOfType = (type: string): string | undefined => agentDoorRow(type)?.toolId;

function expectedAgentPrompt(
  type: string,
  input: Record<string, unknown>,
  prov: Parameters<typeof proposerFrom>[0],
): string {
  const toolId = toolOfType(type);
  if (toolId === undefined) throw new Error(type);
  const preview = buildConnectorWritePreviewFrom(
    { type, payload: { mcpToolId: toolId, input } },
    CONNECTOR_WRITE_ROWS,
  );
  if (preview === undefined) throw new Error(`no preview for ${type}`);
  const hasReader = CONNECTOR_WRITE_ROWS.some(
    (r) => r.actionType === type && r.before !== undefined,
  );
  const shown = hasReader
    ? { ...preview, before: { status: "unavailable" as const, reason: "failed" as const } }
    : preview;
  return [
    "Action requires your approval",
    "",
    `Type: ${type}`,
    "Requested by: an outside agent (unverified)",
    "",
    ...renderConnectorWritePreviewLines(shown),
    "",
    ...formatProposerBlock(proposerFrom(prov)),
  ].join(String.fromCharCode(10));
}

describe("captures.accept on an action (act door wiring)", () => {
  function actionCtx(dispatched: PlannedAction[]): CaptureRpcCtx {
    const gate: CaptureGateDeps = {
      ...scene.ctx.gate,
      capability: () =>
        resolveCaptureCapability(
          {
            ok: true,
            config: { ...DEFAULT_MCP_SINK_CONFIG, enabled: true, kinds: ["note", "action"] },
          },
          { capabilitiesDisabled: new Set() },
        ),
      classifyAction: () => ({ kind: "proposable", basis: "approved" }),
      verifyActionDefinition: async () => ({ ok: true }),
      isServiceConfigured: () => Promise.resolve(true),
    };
    gate.store.insert({
      id: "cap_0a0c0a0c0a0c0a0c0a0c0a0c0a0c0a0c",
      kind: "action",
      state: "proposed",
      itemId: null,
      payloadJson: JSON.stringify({
        actionType: "slack.message.post",
        input: { text: "hi" },
        summary: "why",
      }),
      payloadBytes: 10,
      clientLabel: "agent",
      labelSource: "declared",
      sessionId: "s",
      createdAt: 500,
      expiresAt: 2_000,
    });
    return {
      gate,
      act: {
        dispatcher: {
          dispatch: (a) => {
            dispatched.push(a);
            return Promise.resolve({});
          },
        },
        egressSink: makeEgressSink(scene.db),
        audit: { recordAudit: (e) => appendAuditEntry(scene.db, e) },
        policyHitl: NO_POLICY_OVERLAY,
        getTribalKbConfig: () => undefined,
        agentDoor: PERMISSIVE_DOOR,
      },
    };
  }
  const OWNER = { clientId: "o", kind: "cli" as const };

  test("with wiring + consent: the ACCEPTING client is prompted and the action executes", async () => {
    const d: PlannedAction[] = [];
    const asked: string[] = [];
    const consent = {
      requestConsent: (clientId: string) => {
        asked.push(clientId);
        return Promise.resolve({ approved: true, answerSource: "human" as const });
      },
    } as unknown as ConsentCoordinator;
    const out = await dispatchApprovalsRpc(
      "approvals.approve",
      { id: "cap_0a0c0a0c0a0c0a0c0a0c0a0c0a0c0a0c" },
      actionCtx(d),
      OWNER,
      consent,
    );
    expect(out).toEqual({
      kind: "hit",
      value: { id: "cap_0a0c0a0c0a0c0a0c0a0c0a0c0a0c0a0c", state: "executed" },
    });
    expect(asked).toEqual(["o"]);
    expect(writesOf(d)).toEqual([
      {
        type: "slack.message.post",
        origin: "agent",
        proposer: proposerFrom({
          captureId: "cap_0a0c0a0c0a0c0a0c0a0c0a0c0a0c0a0c",
          clientLabel: "agent",
          createdAt: 500,
          expiresAt: 2_000,
          summary: "why",
        }),
        payload: { mcpToolId: "slack_message_post", input: { text: "hi" } },
      },
    ]);
    const hitl = scene.db
      .query("SELECT hitl_status FROM audit_log WHERE action_type = 'slack.message.post'")
      .all();
    expect(hitl).toEqual([{ hitl_status: "approved" }]);
  });

  test("without a consent coordinator there is no ActDeps: refused DISABLED, nothing dispatched", async () => {
    const d: PlannedAction[] = [];
    const c = actionCtx(d);
    await expect(
      dispatchApprovalsRpc(
        "approvals.approve",
        { id: "cap_0a0c0a0c0a0c0a0c0a0c0a0c0a0c0a0c" },
        c,
        OWNER,
      ),
    ).rejects.toMatchObject({ rpcData: { code: "ERR_CAPTURE_DISABLED" } });
    expect(d).toEqual([]);
    expect(c.gate.store.get("cap_0a0c0a0c0a0c0a0c0a0c0a0c0a0c0a0c")?.state).toBe("proposed");
  });
});

describe("B1 act door: every proposable B1 type shows its typed preview (Task 4)", () => {
  const PROV = {
    basis: "approved" as const,
    captureId: "cap_b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1",
    clientLabel: "agent",
    labelSource: "declared" as const,
    createdAt: 0,
    expiresAt: 1,
    summary: "why",
  };

  function wiring(dispatched: PlannedAction[]) {
    const prompts: Array<{ prompt: string; details: Record<string, unknown> }> = [];
    const coord = {
      requestConsent: (_c: string, req: { prompt: string; details?: Record<string, unknown> }) => {
        prompts.push({ prompt: req.prompt, details: req.details ?? {} });
        return Promise.resolve({ approved: true, answerSource: "human" as const });
      },
    } as unknown as ConsentCoordinator;
    const w: CaptureActWiring = {
      dispatcher: failingReads(dispatched, {}),
      egressSink: makeEgressSink(scene.db),
      audit: { recordAudit: (e) => appendAuditEntry(scene.db, e) },
      policyHitl: NO_POLICY_OVERLAY,
      getTribalKbConfig: () => undefined,
      agentDoor: PERMISSIVE_DOOR,
    };
    return { act: buildActDeps(w, coord, "c-cli"), prompts };
  }

  test("the B1 list is exactly the proposable B1 types", () => {
    expect(B1_PROPOSABLE).toHaveLength(11);
    for (const [t] of B1_PROPOSABLE) {
      expect(isProposable(t), t).toBe(true);
    }
  });

  for (const [type, input] of B1_PROPOSABLE) {
    test(`${type}: the executor's prompt, the real row's typed preview with its before-state, then the proposer block`, async () => {
      const d: PlannedAction[] = [];
      const { act, prompts } = wiring(d);
      await act.execute(type, input, PROV);
      const toolId = toolOfType(type);
      if (toolId === undefined) throw new Error(type);
      expect(prompts).toHaveLength(1);
      expect(prompts[0]?.prompt).toBe(expectedAgentPrompt(type, input, PROV));
      expect(prompts[0]?.details["kind"]).toBe("connector-write");
      expect(prompts[0]?.details["proposedBy"]).toBeDefined();
      expect(writesOf(d)).toEqual([agentAction(type, toolId, input, PROV)]);
    });
  }
});

describe("B2 act door: every proposable issue write shows its typed preview, with the before-state the executor reads", () => {
  const PROV = {
    basis: "approved" as const,
    captureId: "cap_b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2",
    clientLabel: "agent",
    labelSource: "declared" as const,
    createdAt: 0,
    expiresAt: 1,
    summary: "why",
  };

  function wiring(dispatched: PlannedAction[]) {
    const prompts: Array<{ prompt: string; details: Record<string, unknown> }> = [];
    const coord = {
      requestConsent: (_c: string, req: { prompt: string; details?: Record<string, unknown> }) => {
        prompts.push({ prompt: req.prompt, details: req.details ?? {} });
        return Promise.resolve({ approved: true, answerSource: "human" as const });
      },
    } as unknown as ConsentCoordinator;
    const w: CaptureActWiring = {
      dispatcher: failingReads(dispatched, {}),
      egressSink: makeEgressSink(scene.db),
      audit: { recordAudit: (e) => appendAuditEntry(scene.db, e) },
      policyHitl: NO_POLICY_OVERLAY,
      getTribalKbConfig: () => undefined,
      agentDoor: PERMISSIVE_DOOR,
    };
    return { act: buildActDeps(w, coord, "c-cli"), prompts };
  }

  test("the B2 list is exactly the 12 proposable issue writes; the transition is withheld", () => {
    expect(B2_PROPOSABLE).toHaveLength(12);
    expect(C2_PROPOSABLE).toHaveLength(4);
    for (const [t] of [...B2_PROPOSABLE, ...C2_PROPOSABLE]) {
      expect(isProposable(t), t).toBe(true);
    }
    expect(isProposable("jira.issue.transition")).toBe(true);
  });

  for (const [type, input] of [...B2_PROPOSABLE, ...C2_PROPOSABLE]) {
    test(`${type}: the executor's prompt, the real row's typed preview with its before-state, then the proposer block`, async () => {
      const d: PlannedAction[] = [];
      const { act, prompts } = wiring(d);
      await act.execute(type, input, PROV);
      const toolId = toolOfType(type);
      if (toolId === undefined) throw new Error(type);
      expect(prompts).toHaveLength(1);
      expect(prompts[0]?.prompt).toBe(expectedAgentPrompt(type, input, PROV));
      expect(prompts[0]?.details["kind"]).toBe("connector-write");
      expect(writesOf(d)).toEqual([agentAction(type, toolId, input, PROV)]);
    });
  }
});

// ---- B3: the draft and page writes on the act door (plan Task 4, R8) --------------------------

/** The nine B3 types, with clean input (no KB configured, so R12 refuses none of them). */
const B3_PROPOSABLE: ReadonlyArray<[string, Record<string, unknown>]> = [
  ["gmail.draft.create", { to: "a@x.com", subject: "S", body: "B" }],
  ["apple.mail.draft.create", { to: "a@x.com", subject: "S", body: "B" }],
  ["outlook.draft.create", { to: "a@x.com", subject: "S", body: "B", contentType: "html" }],
  ["notion.page.create", { parentPageId: "ffff", title: "T" }],
  ["notion.page.update", { pageId: "ffff", propertiesJson: "{}" }],
  ["notion.block.append", { parentBlockId: "ffff", childrenJson: "[]" }],
  ["confluence.page.create", { spaceKey: "ENG", title: "T", storageHtml: "<p>x</p>" }],
  ["confluence.page.update", { pageId: "123", versionNumber: 7, title: "T", storageHtml: "x" }],
  ["confluence.page.append", { pageId: "123", storageHtml: "<p>x</p>" }],
];

describe("B3 act door: every draft and page write shows its typed preview, with the before-state the executor reads", () => {
  const PROV = {
    basis: "approved" as const,
    captureId: "cap_b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3",
    clientLabel: "agent",
    labelSource: "declared" as const,
    createdAt: 0,
    expiresAt: 1,
    summary: "why",
  };

  function wiring(dispatched: PlannedAction[]) {
    const prompts: Array<{ prompt: string; details: Record<string, unknown> }> = [];
    const coord = {
      requestConsent: (_c: string, req: { prompt: string; details?: Record<string, unknown> }) => {
        prompts.push({ prompt: req.prompt, details: req.details ?? {} });
        return Promise.resolve({ approved: true, answerSource: "human" as const });
      },
    } as unknown as ConsentCoordinator;
    const w: CaptureActWiring = {
      dispatcher: failingReads(dispatched, {}),
      egressSink: makeEgressSink(scene.db),
      audit: { recordAudit: (e) => appendAuditEntry(scene.db, e) },
      policyHitl: NO_POLICY_OVERLAY,
      getTribalKbConfig: () => undefined,
      agentDoor: PERMISSIVE_DOOR,
    };
    return { act: buildActDeps(w, coord, "c-cli"), prompts };
  }

  test("the nine are proposable; email.draft.create stays unroutable", () => {
    expect(B3_PROPOSABLE).toHaveLength(9);
    for (const [t] of B3_PROPOSABLE) {
      expect(isProposable(t), t).toBe(true);
    }
    expect(classifyViaApprovedDoor("email.draft.create")).toEqual({ kind: "unknown" });
  });

  for (const [type, input] of B3_PROPOSABLE) {
    test(`${type}: the executor's prompt, the real row's typed preview with its before-state, then the proposer block`, async () => {
      const d: PlannedAction[] = [];
      const { act, prompts } = wiring(d);
      await act.execute(type, input, PROV);
      const toolId = toolOfType(type);
      if (toolId === undefined) throw new Error(type);
      expect(prompts).toHaveLength(1);
      expect(prompts[0]?.prompt).toBe(expectedAgentPrompt(type, input, PROV));
      expect(prompts[0]?.details["kind"]).toBe("connector-write");
      expect(writesOf(d)).toEqual([agentAction(type, toolId, input, PROV)]);
    });
  }
});

// ---- B4a: the calendar and Drive creates on the act door (plan Task A4) ----------------------

/** The three B4a types, with clean input (times in the stated forms, R6). */
const B4A_PROPOSABLE: ReadonlyArray<[string, Record<string, unknown>]> = [
  [
    "outlook.calendar.create",
    {
      subject: "Review",
      startDateTime: "2026-11-05T10:00:00",
      endDateTime: "2026-11-05T11:00:00",
      timeZone: "Europe/Paris",
      attendees: "a@x.com, b@y.com",
    },
  ],
  [
    "apple.calendar.event.create",
    {
      summary: "Review",
      start: "20261105T100000Z",
      end: "20261105T110000Z",
      attendees: ["a@x.com", "b@y.com"],
    },
  ],
  ["google_drive.file.create", { name: "notes.md", parentId: "F1", content: "# Notes" }],
  // B4b (Task B6): the Obsidian daily-note append. Accepted, it still writes only while the
  // owner's Obsidian opt-in approved the append, because that approval is its sandbox grant.
  ["obsidian.note.append", { vault_id: "Work", date_iso: "2026-11-05", content: "- standup done" }],
];

describe("B4a act door: the calendar and Drive creates show their typed preview, with no before", () => {
  const PROV = {
    basis: "approved" as const,
    captureId: "cap_b4ab4ab4ab4ab4ab4ab4ab4ab4ab4a00",
    clientLabel: "agent",
    labelSource: "declared" as const,
    createdAt: 0,
    expiresAt: 1,
    summary: "why",
  };

  function wiring(dispatched: PlannedAction[]) {
    const prompts: Array<{ prompt: string; details: Record<string, unknown> }> = [];
    const coord = {
      requestConsent: (_c: string, req: { prompt: string; details?: Record<string, unknown> }) => {
        prompts.push({ prompt: req.prompt, details: req.details ?? {} });
        return Promise.resolve({ approved: true, answerSource: "human" as const });
      },
    } as unknown as ConsentCoordinator;
    const w: CaptureActWiring = {
      dispatcher: failingReads(dispatched, {}),
      egressSink: makeEgressSink(scene.db),
      audit: { recordAudit: (e) => appendAuditEntry(scene.db, e) },
      policyHitl: NO_POLICY_OVERLAY,
      getTribalKbConfig: () => undefined,
      agentDoor: PERMISSIVE_DOOR,
    };
    return { act: buildActDeps(w, coord, "c-cli"), prompts };
  }

  test("the three B4a creates and the B4b append are proposable", () => {
    expect(B4A_PROPOSABLE).toHaveLength(4);
    for (const [t] of B4A_PROPOSABLE) {
      expect(isProposable(t), t).toBe(true);
    }
  });

  for (const [type, input] of B4A_PROPOSABLE) {
    test(`${type}: the executor's prompt, the real row's typed preview with its before-state, then the proposer block`, async () => {
      const d: PlannedAction[] = [];
      const { act, prompts } = wiring(d);
      await act.execute(type, input, PROV);
      const toolId = toolOfType(type);
      if (toolId === undefined) throw new Error(type);
      expect(prompts).toHaveLength(1);
      expect(prompts[0]?.prompt).toBe(expectedAgentPrompt(type, input, PROV));
      const marker: Record<string, string> = {
        "google_drive.file.create": "Folder id",
        "obsidian.note.append": "Text appended (Markdown, sent as is)",
      };
      expect(prompts[0]?.prompt).toContain(marker[type] ?? "Attendees");
      expect(prompts[0]?.details["kind"]).toBe("connector-write");
      expect(writesOf(d)).toEqual([agentAction(type, toolId, input, PROV)]);
    });
  }
});
