/**
 * Agent door AD5a (invariants I42 and I58, static D49(g) and (h)), end to end: an outside agent
 * proposes a call to a tool of a USER MCP server (`mcp_<id>`), the owner approves tools for agents by
 * exact name, and a person approves each call.
 *
 * Everything between the agent's `capture.submit` and the connector call is the PRODUCTION chain:
 * the real dispatch entries (`tryDispatchConnectorRpc` for `connector.writes*`, `tryDispatchPhase4Rpc`
 * for `capture.*` and `approvals.*`), the real capture gate and store over migrated SQLite, the real
 * agent door (`createAgentDoor`, injected as `platform/assemble/capture-door-boot.ts` injects it), a real
 * `ConsentCoordinatorImpl` whose "owner connection" answers `consent.request` notifications, a real
 * `ToolExecutor` (via `buildActDeps`), the real egress ledger and audit chain. Only the third-party
 * server is fake: a mesh lister that returns each registered server's listed definitions and counts
 * how often it was asked, and a dispatcher that records what the executor sends.
 */
import { beforeEach, describe, expect, test } from "bun:test";
import { definitionSha256 } from "../../../src/connectors/connector-writes/definition-hash.ts";
import {
  getDoorApproval,
  listDoorApprovals,
} from "../../../src/connectors/connector-writes/door-approval-store.ts";
import { getModelWriteEnablement } from "../../../src/connectors/connector-writes/enablement-store.ts";
import { mcpClientToolKey } from "../../../src/connectors/lazy-mesh/tool-map.ts";
import { listModelAccessibleUserMcpIds } from "../../../src/connectors/user-mcp-store.ts";
import { buildUserMcpAgentTools } from "../../../src/engine/user-mcp-agent-tools.ts";
import {
  AGENT,
  code,
  LEGACY,
  NOT_PROPOSABLE,
  NOTES,
  OWNER,
  setupAgentDoorUserMcpTests,
  UNDECLARED,
} from "./agent-door-user-mcp.test-helpers.ts";

const fixture = setupAgentDoorUserMcpTests();
const { listingOf, rpc, submit, approve, enable, writes } = fixture;

describe("AD3b: the window is over, an unapproved tool is refused", () => {
  test("a --model server with nothing approved is refused, with no listing and nothing queued", async () => {
    expect(await code(submit(`${LEGACY}.append`))).toBe(NOT_PROPOSABLE);
    expect(fixture.listCalls).toEqual([]);
    const n = fixture.db.query("SELECT COUNT(*) AS n FROM capture").get() as { n: number };
    expect(n.n).toBe(0);
  });

  test("a server without --model and nothing approved is refused as before, with no listing", async () => {
    expect(await code(submit(`${NOTES}.append`))).toBe(NOT_PROPOSABLE);
    expect(fixture.listCalls).toEqual([]);
  });

  test("an extension (ext_*) type is never proposable", async () => {
    expect(await code(submit("ext_notes.append"))).toBe(NOT_PROPOSABLE);
  });

  test("approving one tool of a --model server: that tool is approved, its sibling is still refused", async () => {
    await enable(OWNER, LEGACY, { approve: ["append"] });
    const approved = await submit(`${LEGACY}.append`);
    expect(approved.state).toBe("proposed");
    expect(approved).not.toHaveProperty("legacy");
    expect(await code(submit(`${LEGACY}.read`))).toBe(NOT_PROPOSABLE);
  });
});

describe("the enable: by exact name, as a person, with the listing shown", () => {
  test("without --approve it lists the tools with hash prefixes and asks nothing and writes nothing", async () => {
    const out = await enable(OWNER, NOTES);
    expect(out.listOnly).toBe(true);
    expect(out.tools?.map((t) => t.toolId)).toEqual(["append", "read"]);
    for (const t of out.tools ?? []) {
      expect(t.sha12).toMatch(/^[0-9a-f]{12}$/);
      expect(t.state).toBe("will_be_approved");
    }
    expect(fixture.prompts).toEqual([]);
    expect(listDoorApprovals(fixture.db, "agent", NOTES)).toEqual([]);
  });

  test("enable by name as a cli connection answering as a person stores the rows at the listed hash, and no wave row", async () => {
    const out = await enable(OWNER, NOTES, { approve: ["append"] });
    expect(out).toMatchObject({ listOnly: false, approved: 1 });
    expect(out.writes.map((w) => w.toolId)).toEqual(["append"]);
    expect(fixture.prompts).toHaveLength(1);
    expect(fixture.prompts[0]).toContain("Door: outside agents (MCP)");
    expect(fixture.prompts[0]).toContain(NOTES);
    expect(fixture.prompts[0]).toContain(out.writes[0]?.sha12 as string);
    const stored = getDoorApproval(fixture.db, "agent", NOTES, "append");
    const expected = definitionSha256(
      "append",
      listingOf(NOTES)?.[mcpClientToolKey(NOTES, "append")],
    );
    expect(stored?.definitionSha256).toBe(expected as string);
    expect(stored?.suspendedAt).toBeNull();
    expect(getDoorApproval(fixture.db, "agent", NOTES, "read")).toBeUndefined();
    expect(getModelWriteEnablement(fixture.db, NOTES)).toBeUndefined();
  });

  test.each(["auto", "script", "unknown"] as const)(
    "a %s-style answer is a decline and writes nothing",
    async (source) => {
      fixture.answerSource = source;
      expect(await code(enable(OWNER, NOTES, { approve: ["append"] }))).toContain(
        "ERR_CONNECTOR_WRITES_DECLINED",
      );
      expect(listDoorApprovals(fixture.db, "agent", NOTES)).toEqual([]);
    },
  );

  test("an mcp connection and an undeclared one cannot enable, and nothing is listed", async () => {
    for (const client of [AGENT, UNDECLARED]) {
      expect(await code(enable(client, NOTES, { approve: ["append"] }))).toContain(
        "ERR_CONNECTOR_WRITES_AGENT_CLIENT",
      );
    }
    expect(fixture.prompts).toEqual([]);
    expect(fixture.listCalls).toEqual([]);
    expect(listDoorApprovals(fixture.db, "agent", NOTES)).toEqual([]);
  });

  test("a wave, a wildcard and a tool the server does not list are refused", async () => {
    expect(await code(enable(OWNER, NOTES, { approve: ["append"], wave: 3 }))).toContain(
      "ERR_CONNECTOR_WRITES_AGENT_USER_MCP_WAVE",
    );
    expect(await code(enable(OWNER, NOTES, { approve: ["app*"] }))).toContain(
      "ERR_CONNECTOR_WRITES_BAD_APPROVE",
    );
    expect(await code(enable(OWNER, NOTES, { approve: ["nope"] }))).toContain(
      "ERR_CONNECTOR_WRITES_AGENT_NO_MATCH",
    );
    expect(fixture.prompts).toEqual([]);
    expect(listDoorApprovals(fixture.db, "agent", NOTES)).toEqual([]);
  });

  test("the organisation's user_mcp_model_access lockoff refuses the enable", async () => {
    fixture.disabledCaps.add("user_mcp_model_access");
    expect(await code(enable(OWNER, NOTES, { approve: ["append"] }))).toContain(
      "ERR_CONNECTOR_WRITES_POLICY",
    );
  });
});

describe("propose, approve, call", () => {
  beforeEach(async () => {
    await enable(OWNER, NOTES, { approve: ["append"] });
    fixture.prompts.length = 0;
    fixture.listCalls.length = 0;
  });

  test("an approved tool is proposed, cannot be accepted raw, is approved through approvals.approve with the server block, and dispatches to its own tool", async () => {
    const sub = await submit(`${NOTES}.append`, { text: "from the agent" });
    expect(sub.state).toBe("proposed");
    expect(sub).not.toHaveProperty("legacy");
    // Submit checks the definition: the one listing of the approved server.
    expect(fixture.listCalls).toEqual([NOTES]);

    // A raw accept from a connection that did not declare itself is refused (rule 4d).
    expect(await code(rpc(UNDECLARED, "captures.accept", { id: sub.id }))).toBe(
      "ERR_CAPTURE_FORBIDDEN_CLIENT",
    );
    expect(fixture.store.get(sub.id)?.state).toBe("proposed");
    expect(writes()).toEqual([]);

    const out = await approve(sub.id);
    expect(out.state).toBe("executed");
    expect(fixture.prompts).toHaveLength(1);
    const prompt = fixture.prompts[0] as string;
    expect(prompt).toContain("User MCP server: mcp_notes (third-party code you registered on");
    expect(prompt).toContain("  read: /data/notes");
    expect(prompt).toContain(
      'Tool description (the server\'s own text, UNVERIFIED): "adds a note"',
    );
    expect(prompt).toContain("Requested by: an outside agent (unverified)");
    expect(prompt).toContain('"text": "from the agent"');
    // The dispatch carries the gateway's own key and the agent's input, nothing else.
    expect(writes()).toHaveLength(1);
    expect(writes()[0]?.type).toBe(`${NOTES}.append`);
    expect(writes()[0]?.payload).toEqual({
      mcpToolId: `${NOTES}_append`,
      input: { text: "from the agent" },
    });
    const audit = fixture.db
      .query("SELECT hitl_status FROM audit_log WHERE action_type = ?")
      .all(`${NOTES}.append`) as Array<{ hitl_status: string }>;
    expect(audit.map((r) => r.hitl_status)).toEqual(["approved"]);
  });

  test("an answer that did not come from a person dispatches nothing", async () => {
    const sub = await submit(`${NOTES}.append`);
    fixture.answerSource = "script";
    const out = await approve(sub.id);
    expect(out.state).toBe("rejected");
    expect(writes()).toEqual([]);
  });

  test("the model is offered nothing by an agent approval: a server without --model is never listed for it", async () => {
    const listed: string[] = [];
    const tools = await buildUserMcpAgentTools(
      {
        listModelAccessibleIds: () => listModelAccessibleUserMcpIds(fixture.db),
        listTools: async (serviceId) => {
          listed.push(serviceId);
          return listingOf(serviceId) as never;
        },
        warn: () => {},
      },
      () => undefined,
      (_s, _t, def) => def,
    );
    expect(listed).toEqual([LEGACY]);
    expect(Object.keys(tools).every((n) => !n.includes("notes"))).toBe(true);
  });
});
