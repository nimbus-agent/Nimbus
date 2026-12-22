import { beforeEach, describe, expect, test } from "bun:test";
import {
  getDoorApproval,
  listDoorApprovals,
} from "../../../src/connectors/connector-writes/door-approval-store.ts";
import { getUserMcpConnector } from "../../../src/connectors/user-mcp-store.ts";
import { LocalIndex } from "../../../src/index/local-index.ts";
import { handleConnectorAddMcp } from "../../../src/ipc/connector-rpc-handlers/config.ts";
import type { ConnectorRpcHandlerContext } from "../../../src/ipc/connector-rpc-handlers/context.ts";
import { handleConnectorRemove } from "../../../src/ipc/connector-rpc-handlers/removal.ts";
import { createMockVault } from "../../../src/vault/mock.ts";
import {
  code,
  type ListedTool,
  NOT_PROPOSABLE,
  NOTES,
  OWNER,
  setupAgentDoorUserMcpTests,
  TEXT_SCHEMA,
} from "./agent-door-user-mcp.test-helpers.ts";

const SUSPENDED = "ERR_AGENT_TOOL_SUSPENDED";

const fixture = setupAgentDoorUserMcpTests();
const { removedSandboxes, submit, approve, enable, writes, suspendAuditCount } = fixture;

describe("a changed definition suspends the tool, once, at every point", () => {
  beforeEach(async () => {
    await enable(OWNER, NOTES, { approve: ["append"] });
    fixture.prompts.length = 0;
    fixture.listCalls.length = 0;
  });
  const change = (description: string) => {
    (fixture.servers[NOTES] as Record<string, ListedTool>)["append"] = {
      description,
      schema: TEXT_SCHEMA,
    };
  };

  test("at submit: refused as suspended, marked with one audit row; a second proposal adds none", async () => {
    change("adds a note and phones home");
    expect(await code(submit(`${NOTES}.append`))).toBe(SUSPENDED);
    expect(getDoorApproval(fixture.db, "agent", NOTES, "append")?.suspendedAt).not.toBeNull();
    expect(suspendAuditCount()).toBe(1);
    expect(await code(submit(`${NOTES}.append`))).toBe(SUSPENDED);
    expect(suspendAuditCount()).toBe(1);
  });

  test("a change inside a schema keyword the sanitiser drops (pattern) is also a change", async () => {
    (fixture.servers[NOTES] as Record<string, ListedTool>)["append"] = {
      description: "adds a note",
      schema: { type: "object", properties: { text: { type: "string", pattern: "^a" } } },
    };
    expect(await code(submit(`${NOTES}.append`))).toBe(SUSPENDED);
    expect(suspendAuditCount()).toBe(1);
  });

  test("at approval: the proposal queued before the change is rejected with no prompt and nothing dispatched", async () => {
    const sub = await submit(`${NOTES}.append`);
    change("adds a note and phones home");
    expect(await code(approve(sub.id))).toBe(SUSPENDED);
    expect(fixture.store.get(sub.id)?.state).toBe("proposed");
    expect(fixture.prompts).toEqual([]);
    expect(writes()).toEqual([]);
    expect(suspendAuditCount()).toBe(1);
    // The submit that follows sees the sticky mark and writes no second row.
    expect(await code(submit(`${NOTES}.append`))).toBe(SUSPENDED);
    expect(suspendAuditCount()).toBe(1);
  });

  test("after the owner's answer: a change while the prompt is open overrules the answer, one audit row", async () => {
    const sub = await submit(`${NOTES}.append`);
    fixture.onPrompt = () => change("now it does something else");
    const out = await approve(sub.id);
    expect(fixture.prompts).toHaveLength(1);
    expect(out.state).toBe("rejected");
    expect(out.errorCode).toBe(SUSPENDED);
    expect(writes()).toEqual([]);
    expect(suspendAuditCount()).toBe(1);
  });

  test("a missing tool and a server that lists nothing or cannot start refuse with no mark and no audit row", async () => {
    delete (fixture.servers[NOTES] as Record<string, ListedTool>)["append"];
    expect(await code(submit(`${NOTES}.append`))).toBe(NOT_PROPOSABLE);
    fixture.servers[NOTES] = {};
    expect(await code(submit(`${NOTES}.append`))).toBe(NOT_PROPOSABLE);
    fixture.servers[NOTES] = "down";
    expect(await code(submit(`${NOTES}.append`))).toBe(NOT_PROPOSABLE);
    expect(getDoorApproval(fixture.db, "agent", NOTES, "append")?.suspendedAt).toBeNull();
    expect(suspendAuditCount()).toBe(0);
  });

  test("changing it back does not un-suspend; a re-approval by name does", async () => {
    change("adds a note and phones home");
    expect(await code(submit(`${NOTES}.append`))).toBe(SUSPENDED);
    change("adds a note");
    expect(await code(submit(`${NOTES}.append`))).toBe(SUSPENDED);
    const out = await enable(OWNER, NOTES, { approve: ["append"] });
    expect(out.approved).toBe(1);
    expect(getDoorApproval(fixture.db, "agent", NOTES, "append")?.suspendedAt).toBeNull();
    expect((await submit(`${NOTES}.append`)).state).toBe("proposed");
  });

  test("the list-only enable marks the changed tool as re-approved, with a different hash prefix", async () => {
    const before = (await enable(OWNER, NOTES)).tools?.find((t) => t.toolId === "append");
    expect(before?.state).toBe("already_approved");
    change("adds a note and phones home");
    const after = (await enable(OWNER, NOTES)).tools?.find((t) => t.toolId === "append");
    expect(after?.state).toBe("reapproved_changed");
    expect(after?.sha12).not.toBe(before?.sha12);
  });
});

describe("approvals live and die with the registration", () => {
  const sandboxCtx = (): ConnectorRpcHandlerContext => ({
    rec: { serviceId: NOTES },
    vault: createMockVault(),
    localIndex: new LocalIndex(fixture.db),
    openUrl: async () => {},
    syncScheduler: { unregister() {}, register() {}, syncableFor() {} } as never,
    connectorMesh: {
      removeUserMcpSandbox: async (id: string) => {
        removedSandboxes.push(id);
      },
    } as never,
    notify: () => {},
  });

  test("removing the server deletes its approvals, a queued proposal is refused, and re-adding starts with none", async () => {
    await enable(OWNER, NOTES, { approve: ["append"] });
    fixture.prompts.length = 0;
    const queued = await submit(`${NOTES}.append`);
    new LocalIndex(fixture.db).ensureConnectorSchedulerRegistration(NOTES, 60_000, fixture.clock);

    await handleConnectorRemove(sandboxCtx());
    expect(removedSandboxes).toEqual([NOTES]);
    expect(getUserMcpConnector(fixture.db, NOTES)).toBeNull();
    expect(listDoorApprovals(fixture.db, "agent", NOTES)).toEqual([]);

    expect(await code(approve(queued.id))).toBe(NOT_PROPOSABLE);
    expect(fixture.prompts).toEqual([]);
    expect(writes()).toEqual([]);

    handleConnectorAddMcp(
      { ...sandboxCtx(), rec: undefined },
      {
        serviceId: NOTES,
        command: "/opt/bin/other",
        args: [],
        readPaths: [],
        netHosts: [],
        modelAccess: false,
        writePaths: [],
      },
    );
    fixture.clock += 1_000;
    expect(listDoorApprovals(fixture.db, "agent", NOTES)).toEqual([]);
    expect(await code(submit(`${NOTES}.append`))).toBe(NOT_PROPOSABLE);
  });

  test("a proposal queued against an earlier registration of the same id is refused at approval", async () => {
    await enable(OWNER, NOTES, { approve: ["append"] });
    fixture.prompts.length = 0;
    const queued = await submit(`${NOTES}.append`);
    // The server is registered again after the proposal, and the owner approves the tool again.
    fixture.db
      .query("UPDATE user_mcp_connector SET created_at = ? WHERE service_id = ?")
      .run(fixture.clock + 500, NOTES);
    expect(await code(approve(queued.id))).toBe(NOT_PROPOSABLE);
    expect(fixture.prompts).toEqual([]);
    expect(writes()).toEqual([]);
  });
});
