import { describe, expect, test } from "bun:test";
import { stripComments } from "../../../../scripts/structure-audit/lib.ts";
import { read } from "../../test/helpers/security-invariants.ts";

describe("I42 — every user-MCP tool call needs the local owner's approval", () => {
  describe("agent door (Phase 28 AD5a): an outside agent reaches an mcp_ tool only for a tool the owner approved for agents by name, with an unchanged definition", () => {
    async function rig() {
      const { toStandardSchema } = await import("@mastra/core/schema");
      const { createAgentDoor } = await import(
        "../connectors/connector-writes/agent-door-runtime.ts"
      );
      const { definitionSha256 } = await import(
        "../connectors/connector-writes/definition-hash.ts"
      );
      const { upsertDoorApprovals } = await import(
        "../connectors/connector-writes/door-approval-store.ts"
      );
      const { insertUserMcpConnector, listModelAccessibleUserMcpIds } = await import(
        "../connectors/user-mcp-store.ts"
      );
      const { mcpClientToolKey } = await import("../connectors/lazy-mesh/tool-map.ts");
      const { openMigratedMemoryDb } = await import("../index/migrated-db-template.ts");
      const db = openMigratedMemoryDb();
      const entry = (description: string, extra: Record<string, unknown> = {}) => ({
        description,
        inputSchema: toStandardSchema({
          type: "object",
          properties: { text: { type: "string", ...extra } },
        } as Parameters<typeof toStandardSchema>[0]),
      });
      let listed: Record<string, unknown> = {};
      let policyOff = new Set<string>();
      let userMcpAllowed = true;
      const door = createAgentDoor({
        db,
        enforcedPolicy: () => ({ capabilitiesDisabled: policyOff }) as never,
        listServerTools: async () => undefined,
        listUserMcpDefinitions: async () => listed,
        tribalKbConfig: () => undefined,
        userMcpPolicy: { userMcpModelAccessAllowed: () => userMcpAllowed },
        isServiceConfigured: async () => true,
        now: () => 10,
      });
      const register = (id: string, model: boolean) =>
        insertUserMcpConnector(db, {
          service_id: id,
          command: "srv",
          args_json: "[]",
          read_paths_json: "[]",
          net_hosts_json: "[]",
          model_access: model ? 1 : 0,
          created_at: 1,
        });
      const approve = (id: string, tool: string, e: unknown) =>
        upsertDoorApprovals(
          db,
          "agent",
          id,
          [{ toolId: tool, definitionSha256: definitionSha256(tool, e) as string }],
          2,
        );
      return {
        db,
        door,
        entry,
        register,
        approve,
        key: mcpClientToolKey,
        setListed: (l: Record<string, unknown>) => {
          listed = l;
        },
        setPolicyOff: (s: Set<string>) => {
          policyOff = s;
        },
        setUserMcpAllowed: (b: boolean) => {
          userMcpAllowed = b;
        },
        modelIds: () => listModelAccessibleUserMcpIds(db),
      };
    }

    test("the two grants are independent: an agent approval is not a --model grant, and a --model grant is not an agent approval", async () => {
      const r = await rig();
      r.register("mcp_a", false);
      r.approve("mcp_a", "append", r.entry("adds"));
      // approved for agents without --model, and the model is offered nothing
      expect(r.door.verdict("mcp_a.append")).toEqual({ kind: "proposable", basis: "approved" });
      expect(r.modelIds()).toEqual([]);
      // a --model server's unapproved tool is refused (AD3b), never `approved`
      r.register("mcp_b", true);
      expect(r.door.verdict("mcp_b.append")).toEqual({
        kind: "denied",
        class: "agent_not_approved",
      });
      r.db.close();
    });

    test("policy: an approved tool needs mcp_action AND user_mcp_model_access (fail closed); neither leaves it proposable", async () => {
      const r = await rig();
      r.register("mcp_a", true);
      r.approve("mcp_a", "append", r.entry("adds"));
      r.setPolicyOff(new Set(["mcp_action"]));
      expect(r.door.verdict("mcp_a.append").kind).toBe("denied");
      r.setPolicyOff(new Set());
      r.setUserMcpAllowed(false);
      expect(r.door.verdict("mcp_a.append").kind).toBe("denied");
      r.db.close();
    });

    test("an extension is never proposable on this door, even with an approval row filed under its id", async () => {
      const r = await rig();
      const { upsertDoorApprovals } = await import(
        "../connectors/connector-writes/door-approval-store.ts"
      );
      upsertDoorApprovals(
        r.db,
        "agent",
        "ext_x",
        [{ toolId: "tool", definitionSha256: "a".repeat(64) }],
        1,
      );
      expect(r.door.verdict("ext_x.tool")).toEqual({ kind: "unknown" });
      expect((await r.door.verifyDefinition("ext_x.tool")).ok).toBe(false);
      expect((await r.door.describe(["ext_x.tool"]))[0]?.state).toBe("not_proposable");
      r.db.close();
    });

    test("a changed definition (a description byte, or a schema keyword the sanitiser drops) suspends the tool at all three checks, with ONE audit row", async () => {
      for (const changed of [
        (r: Awaited<ReturnType<typeof rig>>) => r.entry("addz"),
        (r: Awaited<ReturnType<typeof rig>>) => r.entry("adds", { pattern: "^x$" }),
      ]) {
        const r = await rig();
        r.register("mcp_a", false);
        r.approve("mcp_a", "append", r.entry("adds"));
        r.setListed({ [r.key("mcp_a", "append")]: changed(r) });
        const submit = await r.door.verifyDefinition("mcp_a.append");
        expect(submit).toMatchObject({ ok: false, code: "ERR_AGENT_TOOL_SUSPENDED" });
        // the approval and the post-answer veto ask the same function, and find it already suspended
        expect(await r.door.verifyDefinition("mcp_a.append", 5)).toMatchObject({ ok: false });
        expect(await r.door.userMcpCallFacts("mcp_a.append", "approved", 5)).toMatchObject({
          ok: false,
          code: "ERR_AGENT_TOOL_SUSPENDED",
        });
        expect(r.door.verdict("mcp_a.append")).toEqual({ kind: "suspended" });
        const n = r.db
          .query(
            "SELECT COUNT(*) AS n FROM audit_log WHERE action_type = 'connector.writes.agent.suspend'",
          )
          .get() as { n: number };
        expect(n.n).toBe(1);
        r.db.close();
      }
    });

    test("a missing tool or an unlistable server refuses and marks nothing; a proposal older than the registration is refused", async () => {
      const r = await rig();
      r.register("mcp_a", false);
      r.approve("mcp_a", "append", r.entry("adds"));
      r.setListed({});
      expect((await r.door.verifyDefinition("mcp_a.append")).ok).toBe(false);
      expect(r.door.verdict("mcp_a.append")).toEqual({ kind: "proposable", basis: "approved" });
      r.setListed({ [r.key("mcp_a", "append")]: r.entry("adds") });
      expect((await r.door.verifyDefinition("mcp_a.append", 5)).ok).toBe(true);
      // registered at 1; a proposal made at 0 predates it
      expect((await r.door.verifyDefinition("mcp_a.append", 0)).ok).toBe(false);
      r.db.close();
    });

    test("source pin: the enable runs its steps in the fixed order and never writes the shared wave row", async () => {
      const src = await read(
        "packages/gateway/src/ipc/connector-rpc-handlers/agent-writes-user-mcp.ts",
      );
      const body = src.slice(src.indexOf("export async function handleUserMcpAgentWritesEnable("));
      const order = [
        "requireAgentEnableCaller(deps, door)",
        "refuseScopeParams(rec)",
        "getUserMcpConnector(deps.db, service)",
        "requireUserMcpDoorPolicy(deps, door)",
        "deps.listUserMcpDefinitions?.(service)",
        "requireOwnerApproval(executor, payload, deps)",
        "upsertDoorApprovals(deps.db",
      ].map((s) => body.indexOf(s));
      for (const at of order) expect(at).toBeGreaterThan(-1);
      expect([...order].sort((a, b) => a - b)).toEqual(order);
      expect(stripComments(src)).not.toContain("raiseWriteEnablementWave");
      expect(stripComments(src)).not.toContain("setModelWriteEnablement");
    });

    test("source pin: the act wiring reads the call facts (one listing and the definition check) before it builds the executor", async () => {
      const src = await read("packages/gateway/src/ipc/capture-rpc.ts");
      const body = src.slice(src.indexOf("export function buildActDeps("));
      expect(body).toMatch(/userMcpCallFor\(door, actionType[\s\S]*buildAgentWriteExecutor\(/);
      expect(body).toContain("userMcpCallFacts(actionType, provenance.basis");
      // the gateway's own key is the only one dispatched (the routing step, `actRoute`)
      const steps = await read("packages/gateway/src/ipc/capture-act-steps.ts");
      expect(steps).toContain("userMcpToolKeyForActionType(actionType)");
    });
  });
});
