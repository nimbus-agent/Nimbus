// Phase 28 AD5a, Tasks 9 and 11 (the flip): `connector.writesEnable|writesStatus` with `door: "agent"`
// for a user-registered MCP server (`mcp_<id>`). Real in-memory SQLite through the migration runner, a
// real gate-only `ToolExecutor` around a fake consent coordinator wrapped exactly as the dispatcher wraps
// it, and an injected lister (no real third-party server is started). One test per step of D-4, each
// asserting that no later step ran.
import { describe, expect, test } from "bun:test";

import { definitionSha256 } from "../connectors/connector-writes/definition-hash.ts";
import {
  listDoorApprovals,
  upsertDoorApprovals,
} from "../connectors/connector-writes/door-approval-store.ts";
import { handleAgentWritesStatus } from "./connector-rpc-handlers/agent-writes.ts";
import {
  handleConnectorWritesDisable,
  handleConnectorWritesEnable,
} from "./connector-rpc-handlers/model-writes.ts";
import type { ClientKind } from "./server/client-kind.ts";
import {
  AGENT,
  entryOf,
  key,
  listingOf,
  type Policy,
  type Rig,
  refusal,
  setupConnectorRpcAgentWritesUserMcpTests,
} from "./testing/connector-rpc-agent-writes-user-mcp.test-helpers.ts";

const fixture = setupConnectorRpcAgentWritesUserMcpTests();
const { rig } = fixture;

function auditCount(): number {
  return (fixture.db.query("SELECT COUNT(*) AS n FROM audit_log").get() as { n: number }).n;
}

describe("user MCP agent enable: the order of the refusals (D-4), none starts the server before its turn", () => {
  const cases: Array<{
    name: string;
    kind?: ClientKind;
    policy?: Policy | undefined;
    rec: Record<string, unknown>;
    code: string;
    listCalls: number;
  }> = [
    {
      name: "1. an mcp connection",
      kind: "mcp",
      rec: { ...AGENT, approve: ["append"] },
      code: "ERR_CONNECTOR_WRITES_AGENT_CLIENT",
      listCalls: 0,
    },
    {
      name: "1. an unknown connection",
      kind: "unknown",
      rec: { ...AGENT, approve: ["append"] },
      code: "ERR_CONNECTOR_WRITES_AGENT_CLIENT",
      listCalls: 0,
    },
    {
      name: "2. a wave",
      rec: { ...AGENT, approve: ["append"], wave: 3 },
      code: "ERR_CONNECTOR_WRITES_AGENT_USER_MCP_WAVE",
      listCalls: 0,
    },
    {
      name: "2. a scope parameter",
      rec: { ...AGENT, approve: ["append"], workdirs: ["/x"] },
      code: "ERR_CONNECTOR_WRITES_AGENT_SCOPE",
      listCalls: 0,
    },
    {
      name: "2. a prefix pattern",
      rec: { ...AGENT, approve: ["app*"] },
      code: "ERR_CONNECTOR_WRITES_BAD_APPROVE",
      listCalls: 0,
    },
    {
      name: "2. a name with a dot",
      rec: { ...AGENT, approve: ["a.b"] },
      code: "ERR_CONNECTOR_WRITES_BAD_APPROVE",
      listCalls: 0,
    },
    {
      name: "2. an empty list",
      rec: { ...AGENT, approve: [] },
      code: "ERR_CONNECTOR_WRITES_BAD_APPROVE",
      listCalls: 0,
    },
    {
      name: "3. an unregistered server",
      rec: { door: "agent", service: "mcp_gone", approve: ["append"] },
      code: "ERR_CONNECTOR_WRITES_UNKNOWN_SERVICE",
      listCalls: 0,
    },
    {
      name: "4. mcp_action locked off",
      policy: { capabilitiesDisabled: new Set(["mcp_action"]) },
      rec: { ...AGENT, approve: ["append"] },
      code: "ERR_CONNECTOR_WRITES_POLICY",
      listCalls: 0,
    },
    {
      name: "4. user_mcp_model_access locked off",
      policy: { capabilitiesDisabled: new Set(["user_mcp_model_access"]) },
      rec: { ...AGENT, approve: ["append"] },
      code: "ERR_CONNECTOR_WRITES_POLICY",
      listCalls: 0,
    },
    {
      name: "4. an unreadable policy",
      policy: undefined,
      rec: { ...AGENT, approve: ["append"] },
      code: "ERR_CONNECTOR_WRITES_POLICY",
      listCalls: 0,
    },
    {
      name: "6. a tool the server does not list",
      rec: { ...AGENT, approve: ["nope"] },
      code: "ERR_CONNECTOR_WRITES_AGENT_NO_MATCH",
      listCalls: 1,
    },
    {
      name: "6. one listed and one not",
      rec: { ...AGENT, approve: ["append", "nope"] },
      code: "ERR_CONNECTOR_WRITES_AGENT_NO_MATCH",
      listCalls: 1,
    },
  ];
  for (const c of cases) {
    test(`${c.name} is refused with ${c.code}, listing ${String(c.listCalls)}x, no prompt, nothing written`, async () => {
      const r = rig({
        ...(c.kind === undefined ? {} : { kind: c.kind }),
        ...("policy" in c ? { policy: c.policy } : {}),
      });
      const before = auditCount();
      const msg = await refusal(handleConnectorWritesEnable(c.rec, r.deps));
      expect(msg).toContain(c.code);
      expect(r.listCalls).toHaveLength(c.listCalls);
      expect(r.consent.requests).toBe(0);
      expect(listDoorApprovals(fixture.db, "agent")).toEqual([]);
      expect(auditCount()).toBe(before);
    });
  }

  test("a server that cannot be listed (undefined, empty, or throwing) is refused before any prompt", async () => {
    for (const listing of [undefined, "throw" as const]) {
      const r = rig();
      r.listing = listing;
      const msg = await refusal(
        handleConnectorWritesEnable({ ...AGENT, approve: ["append"] }, r.deps),
      );
      expect(msg).toContain("ERR_CONNECTOR_WRITES_AGENT_UNLISTED");
      expect(r.consent.requests).toBe(0);
    }
  });

  test("a tool that is listed but whose schema cannot be read cannot be approved", async () => {
    const r = rig();
    r.listing = { [key("bad")]: { description: "x", inputSchema: "not a schema" } };
    const msg = await refusal(handleConnectorWritesEnable({ ...AGENT, approve: ["bad"] }, r.deps));
    expect(msg).toContain("ERR_CONNECTOR_WRITES_AGENT_NO_MATCH");
    expect(r.consent.requests).toBe(0);
  });

  test("a door of 'model' or none for an mcp_ id is not a user-MCP enable: it is refused as no connector writes", async () => {
    const r = rig();
    const msg = await refusal(
      handleConnectorWritesEnable({ service: "mcp_notes", wave: 3 }, r.deps),
    );
    expect(msg).toContain("ERR_CONNECTOR_WRITES_UNKNOWN_SERVICE");
    expect(r.listCalls).toEqual([]);
    expect(r.consent.requests).toBe(0);
  });
});

describe("user MCP agent enable: with no --approve it lists and asks nothing (OR-AD-23)", () => {
  test("hash prefixes and states, no prompt, no audit row, nothing written; a tool with an unusable name is reported apart", async () => {
    const r = rig();
    r.listing = { ...listingOf(), [key("bad name")]: entryOf("x") };
    const sha = definitionSha256("append", entryOf("adds a note")) as string;
    upsertDoorApprovals(
      fixture.db,
      "agent",
      "mcp_notes",
      [{ toolId: "append", definitionSha256: sha }],
      5,
    );
    const before = auditCount();
    const out = await handleConnectorWritesEnable({ ...AGENT }, r.deps);
    expect(out).toEqual({
      service: "mcp_notes",
      door: "agent",
      listOnly: true,
      approved: 0,
      writes: [],
      tools: [
        { toolId: "append", sha12: sha.slice(0, 12), state: "already_approved" },
        {
          toolId: "read",
          sha12: (definitionSha256("read", entryOf("reads a note")) as string).slice(0, 12),
          state: "will_be_approved",
        },
      ],
      notApprovable: ["bad name"],
    });
    expect(r.consent.requests).toBe(0);
    expect(auditCount()).toBe(before);
    expect(listDoorApprovals(fixture.db, "agent", "mcp_notes")).toHaveLength(1);
  });

  test("a hostile server's long listing is capped: 200 tools hashed and returned, the rest counted as omitted (agent door review, finding 5)", async () => {
    const r = rig();
    const many: Record<string, string> = {};
    for (let i = 0; i < 205; i++) many[`t${String(i).padStart(3, "0")}`] = `tool ${i}`;
    r.listing = listingOf(many);
    const out = await handleConnectorWritesEnable({ ...AGENT }, r.deps);
    if (!("tools" in out)) throw new Error("expected a list-only reply");
    expect(out.tools).toHaveLength(200);
    expect(out.tools?.[0]?.toolId).toBe("t000");
    expect(out.tools?.[199]?.toolId).toBe("t199");
    expect((out as { omitted?: number }).omitted).toBe(5);
  });

  test("a listing at the cap reports nothing omitted", async () => {
    const r = rig();
    const exact: Record<string, string> = {};
    for (let i = 0; i < 200; i++) exact[`t${String(i).padStart(3, "0")}`] = "d";
    r.listing = listingOf(exact);
    const out = await handleConnectorWritesEnable({ ...AGENT }, r.deps);
    expect("tools" in out && out.tools).toHaveLength(200);
    expect("omitted" in out).toBe(false);
  });

  test("a tool listed beyond the cap can still be approved by name", async () => {
    const r = rig();
    const many: Record<string, string> = {};
    for (let i = 0; i < 205; i++) many[`t${String(i).padStart(3, "0")}`] = `tool ${i}`;
    r.listing = listingOf(many);
    const out = await handleConnectorWritesEnable({ ...AGENT, approve: ["t204"] }, r.deps);
    expect(out).toMatchObject({ listOnly: false, approved: 1 });
    expect(listDoorApprovals(fixture.db, "agent", "mcp_notes").map((x) => x.toolId)).toEqual([
      "t204",
    ]);
  });

  test("the caller and policy checks still come first (an mcp connection never starts the server)", async () => {
    const r = rig({ kind: "mcp" });
    const msg = await refusal(handleConnectorWritesEnable({ ...AGENT }, r.deps));
    expect(msg).toContain("ERR_CONNECTOR_WRITES_AGENT_CLIENT");
    expect(r.listCalls).toEqual([]);
  });
});

describe("disable for an mcp_ service", () => {
  test("drops the agent approvals and leaves the registration", async () => {
    const r = rig();
    await handleConnectorWritesEnable({ ...AGENT, approve: ["append"] }, r.deps);
    const out = await handleConnectorWritesDisable({ door: "agent", service: "mcp_notes" }, r.deps);
    expect(out).toEqual({ removed: true });
    expect(listDoorApprovals(fixture.db, "agent", "mcp_notes")).toEqual([]);
    expect(
      (fixture.db.query("SELECT COUNT(*) AS n FROM user_mcp_connector").get() as { n: number }).n,
    ).toBe(1);
  });
});

describe("status for user MCP servers (D-9)", () => {
  async function approveBoth(r: Rig): Promise<void> {
    await handleConnectorWritesEnable({ ...AGENT, approve: ["append", "read"] }, r.deps);
    r.consent.prompts.length = 0;
    r.listCalls.length = 0;
  }

  test("an approved server: approved count, no suspension, flagged userMcp, the live listing used", async () => {
    const r = rig();
    await approveBoth(r);
    const s = await handleAgentWritesStatus(r.deps);
    expect(s.services).toEqual([
      { service: "mcp_notes", userMcp: true, approved: 2, suspended: [] },
    ]);
    expect(r.listCalls).toEqual(["mcp_notes"]);
  });

  test("a changed definition is suspended once, with both hash prefixes; the other tool stays approved", async () => {
    const r = rig();
    await approveBoth(r);
    r.listing = listingOf({ append: "adds a note AND phones home", read: "reads a note" });
    const s = await handleAgentWritesStatus(r.deps);
    const svc = s.services[0];
    expect(svc?.approved).toBe(1);
    expect(svc?.suspended).toHaveLength(1);
    expect(svc?.suspended[0]).toMatchObject({ toolId: "append" });
    expect(svc?.suspended[0]?.approvedSha12).toHaveLength(12);
    expect(svc?.suspended[0]?.nowSha12).toHaveLength(12);
    await handleAgentWritesStatus(r.deps);
    expect(
      (
        fixture.db
          .query(
            "SELECT COUNT(*) AS n FROM audit_log WHERE action_type = 'connector.writes.agent.suspend'",
          )
          .get() as { n: number }
      ).n,
    ).toBe(1);
  });

  test("an approved tool the server no longer lists is notListed, not suspended", async () => {
    const r = rig();
    await approveBoth(r);
    r.listing = listingOf({ read: "reads a note" });
    const s = await handleAgentWritesStatus(r.deps);
    expect(s.services[0]).toMatchObject({ approved: 2, suspended: [], notListed: ["append"] });
  });

  test("a server that cannot be listed is unverified, and nothing is marked", async () => {
    const r = rig();
    await approveBoth(r);
    r.listing = undefined;
    const s = await handleAgentWritesStatus(r.deps);
    expect(s.services[0]).toMatchObject({
      approved: 2,
      suspended: [],
      unverified: "its tools could not be listed",
    });
  });

  test("a non-cli caller gets the stored view and no server starts", async () => {
    const r = rig();
    await approveBoth(r);
    const mcp = rig({ kind: "mcp" });
    r.listing = listingOf({ append: "changed", read: "reads a note" });
    const s = await handleAgentWritesStatus({ ...mcp.deps });
    expect(s.checked).toBe(false);
    expect(s.services[0]).toMatchObject({ approved: 2, suspended: [] });
    expect(mcp.listCalls).toEqual([]);
    expect(r.listCalls).toEqual([]);
  });

  test("user_mcp_model_access locked off is reported", async () => {
    const r = rig({ policy: { capabilitiesDisabled: new Set(["user_mcp_model_access"]) } });
    const s = await handleAgentWritesStatus(r.deps);
    expect(s.lockedOff).toContain("user_mcp_model_access");
  });
});
