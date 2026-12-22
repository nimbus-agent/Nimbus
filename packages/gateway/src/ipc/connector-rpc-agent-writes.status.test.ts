import { describe, expect, test } from "bun:test";
import { definitionSha256 } from "../connectors/connector-writes/definition-hash.ts";
import {
  listDoorApprovals,
  markDoorToolSuspended,
  upsertDoorApprovals,
} from "../connectors/connector-writes/door-approval-store.ts";
import { mcpClientToolKey } from "../connectors/lazy-mesh/tool-map.ts";
import { dbRun } from "../db/write.ts";
import { handleAgentWritesStatus } from "./connector-rpc-handlers/agent-writes.ts";
import {
  handleConnectorWritesEnable,
  handleConnectorWritesStatus,
  type ModelWritesDeps,
} from "./connector-rpc-handlers/model-writes.ts";
import type { ClientKind } from "./server/client-kind.ts";
import {
  AGENT,
  dropTool,
  listingOf,
  OPEN,
  type Rig,
  setupConnectorRpcAgentWritesTests,
} from "./testing/connector-rpc-agent-writes.test-helpers.ts";

const fixture = setupConnectorRpcAgentWritesTests();
const { rig, approvedShaOf, auditCount } = fixture;

describe("agent status", () => {
  async function approved(): Promise<Rig> {
    const r = rig();
    await handleConnectorWritesEnable({ ...AGENT, service: "github", wave: 3 }, r.deps);
    r.listCalls.length = 0;
    return r;
  }

  test("no approvals: the exact command, no service, no listing", async () => {
    const r = rig();
    const s = await handleAgentWritesStatus(r.deps);
    expect(s.services).toEqual([]);
    expect(s).not.toHaveProperty("notice");
    expect(s.hint).toContain("nimbus connector writes enable <service> --door agent");
    expect(s.policyAllows).toBe(true);
    expect(r.listCalls).toEqual([]);
  });

  test("an unchanged tool is counted and not suspended; only services with approvals are listed", async () => {
    const r = await approved();
    const total = listDoorApprovals(fixture.db, "agent", "github").length;
    const base = auditCount();
    const s = await handleAgentWritesStatus(r.deps);
    expect(r.listCalls).toEqual(["github"]);
    expect(s.hint).toBeUndefined();
    expect(s.services).toEqual([{ service: "github", approved: total, suspended: [] }]);
    expect(auditCount()).toBe(base);
  });

  test("a changed description suspends the tool, with both prefixes, one audit row, sticky", async () => {
    const r = await approved();
    const id = "github_issue_create";
    const approvedSha = listDoorApprovals(fixture.db, "agent", "github").find(
      (x) => x.toolId === id,
    )?.definitionSha256 as string;
    const base = auditCount();
    r.listing = listingOf("github", (t) => (t === id ? "changed by one byte!" : `desc ${t}`));
    const s = await handleAgentWritesStatus(r.deps);
    const changedSha = definitionSha256(id, r.listing[mcpClientToolKey("github", id)]) as string;
    const svc = s.services[0];
    expect(svc?.suspended).toEqual([
      {
        toolId: id,
        approvedAt: 1_000,
        approvedSha12: approvedSha.slice(0, 12),
        nowSha12: changedSha.slice(0, 12),
      },
    ]);
    const row = listDoorApprovals(fixture.db, "agent", "github").find((x) => x.toolId === id);
    expect(row?.suspendedAt).not.toBeNull();
    expect(row?.suspendedSha256).toBe(changedSha);
    expect(auditCount()).toBe(base + 1);
    const audit = fixture.db
      .query("SELECT action_type, hitl_status, action_json FROM audit_log ORDER BY id DESC LIMIT 1")
      .get() as { action_type: string; hitl_status: string; action_json: string };
    expect(audit.action_type).toBe("connector.writes.agent.suspend");
    expect(audit.hitl_status).toBe("not_required");
    expect(JSON.parse(audit.action_json)).toEqual({
      service: "github",
      toolId: id,
      approvedSha12: approvedSha.slice(0, 12),
      nowSha12: changedSha.slice(0, 12),
    });
    // a second status writes no second audit row
    await handleAgentWritesStatus(r.deps);
    expect(auditCount()).toBe(base + 1);
    // restoring the description does not un-suspend (sticky)
    r.listing = listingOf("github");
    const again = await handleAgentWritesStatus(r.deps);
    expect(again.services[0]?.suspended.map((x) => x.toolId)).toEqual([id]);
    expect(again.services[0]?.suspended[0]?.nowSha12).toBe(changedSha.slice(0, 12));
    expect(auditCount()).toBe(base + 1);
  });

  test("a tool dropped from a listing that arrives is reported not listed now, NOT suspended, with no audit row (OR-AD-14)", async () => {
    const r = await approved();
    const id = "github_issue_create";
    const total = listDoorApprovals(fixture.db, "agent", "github").length;
    const base = auditCount();
    dropTool(r, id);
    const s = await handleAgentWritesStatus(r.deps);
    expect(s.services[0]?.suspended).toEqual([]);
    expect(s.services[0]?.notListed).toEqual([id]);
    expect(s.services[0]?.approved).toBe(total);
    const row = listDoorApprovals(fixture.db, "agent", "github").find((x) => x.toolId === id);
    expect(row?.suspendedAt).toBeNull();
    expect(auditCount()).toBe(base);
    // when it returns with the approved definition it is simply ok again
    r.listing = listingOf("github");
    const back = await handleAgentWritesStatus(r.deps);
    expect(back.services[0]?.notListed).toBeUndefined();
    expect(back.services[0]?.suspended).toEqual([]);
  });

  test("a tool whose schema becomes unreadable is suspended the same way", async () => {
    const r = await approved();
    const id = "github_issue_create";
    (r.listing ?? {})[mcpClientToolKey("github", id)] = { description: "d", inputSchema: 42 };
    const s = await handleAgentWritesStatus(r.deps);
    const sus = s.services[0]?.suspended.find((x) => x.toolId === id);
    expect(sus?.nowSha12).toBeNull();
    expect(sus?.reason).toBe("its input schema can no longer be read");
  });

  test("a service whose listing is undefined is unverified and nothing is marked", async () => {
    const r = await approved();
    r.listing = undefined;
    const base = auditCount();
    const s = await handleAgentWritesStatus(r.deps);
    expect(s.services[0]?.unverified).toBe("its tools could not be listed");
    expect(s.services[0]?.suspended).toEqual([]);
    expect(
      listDoorApprovals(fixture.db, "agent", "github").every((x) => x.suspendedAt === null),
    ).toBe(true);
    expect(auditCount()).toBe(base);
  });

  test("a tool re-approved while the listing is awaited is not marked suspended from the old snapshot", async () => {
    const r = await approved();
    const id = "github_issue_create";
    const base = auditCount();
    // The listing the old approval disagrees with; the owner re-approves against it during the await.
    const changed = listingOf("github", (t) => (t === id ? "changed by one byte!" : `desc ${t}`));
    const newSha = definitionSha256(id, changed[mcpClientToolKey("github", id)]) as string;
    r.deps = {
      ...r.deps,
      listServerTools: async () => {
        upsertDoorApprovals(
          fixture.db,
          "agent",
          "github",
          [{ toolId: id, definitionSha256: newSha }],
          2_000,
        );
        return changed;
      },
    };
    const s = await handleAgentWritesStatus(r.deps);
    const row = listDoorApprovals(fixture.db, "agent", "github").find((x) => x.toolId === id);
    expect(row?.definitionSha256).toBe(newSha);
    expect(row?.suspendedAt).toBeNull();
    expect(s.services[0]?.suspended.map((x) => x.toolId)).not.toContain(id);
    expect(auditCount()).toBe(base);
  });

  test("a failing audit append leaves the tool unsuspended, and a later status marks it and writes the row", async () => {
    const r = await approved();
    const id = "github_issue_create";
    r.listing = listingOf("github", (t) => (t === id ? "changed by one byte!" : `desc ${t}`));
    const base = auditCount();
    fixture.db.run(
      "CREATE TRIGGER audit_boom BEFORE INSERT ON audit_log WHEN NEW.action_type = 'connector.writes.agent.suspend' BEGIN SELECT RAISE(ABORT, 'boom'); END",
    );
    await expect(handleAgentWritesStatus(r.deps)).rejects.toThrow();
    const row = () => listDoorApprovals(fixture.db, "agent", "github").find((x) => x.toolId === id);
    expect(row()?.suspendedAt).toBeNull();
    expect(auditCount()).toBe(base);
    fixture.db.run("DROP TRIGGER audit_boom");
    const s = await handleAgentWritesStatus(r.deps);
    expect(row()?.suspendedAt).not.toBeNull();
    expect(s.services[0]?.suspended.map((x) => x.toolId)).toEqual([id]);
    expect(auditCount()).toBe(base + 1);
  });

  test("a listing that rejects makes that service unverified and the next service is still checked", async () => {
    const r = await approved();
    await handleConnectorWritesEnable(
      { ...AGENT, service: "slack", wave: 3 },
      {
        ...r.deps,
        listServerTools: async () => listingOf("slack"),
      },
    );
    const slackId = listDoorApprovals(fixture.db, "agent", "slack")[0]?.toolId as string;
    const base = auditCount();
    const listed: string[] = [];
    r.deps = {
      ...r.deps,
      listServerTools: async (service: string) => {
        listed.push(service);
        if (service === "github") throw new Error("connector down");
        return listingOf("slack", (t) => (t === slackId ? "changed by one byte!" : `desc ${t}`));
      },
    };
    const s = await handleAgentWritesStatus(r.deps);
    expect(listed).toEqual(["github", "slack"]);
    const gh = s.services.find((x) => x.service === "github");
    expect(gh?.unverified).toBe("its tools could not be listed");
    expect(gh?.suspended).toEqual([]);
    expect(
      listDoorApprovals(fixture.db, "agent", "github").every((x) => x.suspendedAt === null),
    ).toBe(true);
    const sl = s.services.find((x) => x.service === "slack");
    expect(sl?.suspended.map((x) => x.toolId)).toEqual([slackId]);
    expect(auditCount()).toBe(base + 1);
  });

  test("every reply carries the policy; services and policyAllows of the model part are untouched", async () => {
    const r = await approved();
    const s = await handleAgentWritesStatus(r.deps);
    expect(s).not.toHaveProperty("notice");
    const locked = rig({ policy: { capabilitiesDisabled: new Set(["mcp_action"]) } });
    expect((await handleAgentWritesStatus(locked.deps)).policyAllows).toBe(false);
    const model = handleConnectorWritesStatus(r.deps);
    expect(model.policyAllows).toBe(true);
    expect(Object.keys(model).sort()).toEqual(["policyAllows", "services"]);
  });

  test("a marked tool is reported from the stored columns without a second observation", async () => {
    const r = await approved();
    dbRun(fixture.db, "UPDATE connector_write_enablement SET max_wave = max_wave WHERE 0", []);
    markDoorToolSuspended(
      fixture.db,
      "agent",
      "github",
      "github_issue_create",
      approvedShaOf("github_issue_create"),
      "c".repeat(64),
      50,
    );
    const base = auditCount();
    const s = await handleAgentWritesStatus(r.deps);
    expect(s.services[0]?.suspended[0]?.nowSha12).toBe("c".repeat(12));
    expect(auditCount()).toBe(base);
  });
});

describe("the not-enforced notice is gone (AD3a-2a, invariant I58)", () => {
  test("the enable prompt, the enable reply and status no longer say the list is not read", async () => {
    const r = rig();
    const reply = (await handleConnectorWritesEnable(
      { ...AGENT, service: "github", wave: 3 },
      r.deps,
    )) as Record<string, unknown>;
    const status = (await handleAgentWritesStatus(r.deps)) as unknown as Record<string, unknown>;
    expect(r.consent.prompts[0]).not.toContain("takes effect in a later release");
    expect(reply).not.toHaveProperty("notice");
    expect(status).not.toHaveProperty("notice");
  });
});

describe("connector.writesStatus through the RPC", () => {
  test("the model's two members are exactly what handleConnectorWritesStatus returns, plus an agent member", async () => {
    const r = rig();
    await handleConnectorWritesEnable({ ...AGENT, service: "github", wave: 3 }, r.deps);
    const { dispatchConnectorRpc } = await import("./connector-rpc.ts");
    const { createMockVault } = await import("../vault/mock.ts");
    const hit = await dispatchConnectorRpc({
      method: "connector.writesStatus",
      params: {},
      vault: createMockVault(),
      localIndex: fixture.localIndex,
      openUrl: async () => {},
      syncScheduler: undefined,
      getEnforcedPolicy: () => OPEN as never,
      clientKind: "cli",
    });
    expect(hit.kind).toBe("hit");
    const value = (hit as { value: Record<string, unknown> }).value;
    const model = handleConnectorWritesStatus(r.deps);
    // (the RPC also reads the Gmail credential's scopes, so compare a service that does not depend on them)
    const only = (v: unknown) =>
      (v as Array<{ service: string }>).find((x) => x.service === "github");
    expect(only(value["services"])).toEqual(only(model.services) as never);
    expect(value["policyAllows"]).toBe(model.policyAllows);
    const agent = value["agent"] as { services: Array<{ unverified?: string }> };
    // no mesh in this call, so the listing cannot be made: unverified, nothing marked
    expect(agent.services[0]?.unverified).toBe("its tools could not be listed");
  });
});

describe("AD3a-2a: the live status check is for a connection that declared cli or ui", () => {
  async function drifted(kind: ClientKind): Promise<{ r: Rig; id: string }> {
    const r = rig();
    await handleConnectorWritesEnable({ ...AGENT, service: "github", wave: 3 }, r.deps);
    r.listCalls.length = 0;
    const id = "github_issue_create";
    r.listing = listingOf("github", (t) => (t === id ? "changed by one byte!" : `desc ${t}`));
    r.deps = { ...r.deps, clientKind: kind } as ModelWritesDeps;
    return { r, id };
  }

  test.each(["mcp", "unknown", "http", "chatops", "fleet", "push"] as const)(
    "%s: no listing, nothing marked, no audit row, checked is false and the stored view is returned",
    async (kind) => {
      const { r, id } = await drifted(kind);
      const base = auditCount();
      const s = await handleAgentWritesStatus(r.deps);
      expect(r.listCalls).toEqual([]);
      expect(s.checked).toBe(false);
      expect(auditCount()).toBe(base);
      expect(
        listDoorApprovals(fixture.db, "agent", "github").find((x) => x.toolId === id)?.suspendedAt,
      ).toBeNull();
      expect(s.services[0]?.suspended).toEqual([]);
      expect(s.services[0]?.approved).toBe(listDoorApprovals(fixture.db, "agent", "github").length);
    },
  );

  test("a client kind that is absent is treated as unknown", async () => {
    const { r } = await drifted("cli");
    r.deps = { ...r.deps, clientKind: undefined } as unknown as ModelWritesDeps;
    const s = await handleAgentWritesStatus(r.deps);
    expect(s.checked).toBe(false);
    expect(r.listCalls).toEqual([]);
  });

  test.each(["cli", "ui"] as const)("%s: lists, marks and reports checked", async (kind) => {
    const { r, id } = await drifted(kind);
    const s = await handleAgentWritesStatus(r.deps);
    expect(r.listCalls).toEqual(["github"]);
    expect(s.checked).toBe(true);
    expect(s.services[0]?.suspended.map((t) => t.toolId)).toEqual([id]);
  });

  test("a stored suspension is still reported without a check", async () => {
    const { r, id } = await drifted("cli");
    await handleAgentWritesStatus(r.deps);
    r.deps = { ...r.deps, clientKind: "mcp" } as ModelWritesDeps;
    r.listCalls.length = 0;
    const s = await handleAgentWritesStatus(r.deps);
    expect(r.listCalls).toEqual([]);
    expect(s.services[0]?.suspended.map((t) => t.toolId)).toEqual([id]);
  });
});

describe("AD3a-2a (OR-AD-15): status names the lockoff", () => {
  test("lockedOff lists exactly the disabled capabilities of the two the door needs", async () => {
    for (const [disabled, expected] of [
      [[], []],
      [["mcp_action"], ["mcp_action"]],
      [["connector_write_model_access"], ["connector_write_model_access"]],
      [
        ["mcp_action", "connector_write_model_access", "other"],
        ["connector_write_model_access", "mcp_action"],
      ],
    ] as const) {
      const r = rig({ policy: { capabilitiesDisabled: new Set(disabled) } });
      const s = await handleAgentWritesStatus(r.deps);
      expect(s.lockedOff, disabled.join()).toEqual([...expected]);
      expect(s.policyAllows).toBe(expected.length === 0);
    }
  });

  test("an unreadable policy lists nothing and does not allow", async () => {
    const r = rig({ policy: undefined });
    const s = await handleAgentWritesStatus(r.deps);
    expect(s.lockedOff).toEqual([]);
    expect(s.policyAllows).toBe(false);
  });
});
