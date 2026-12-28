// The write doors of the capture sink (I28) and the agent door behind them (I58), as the start wires them: what the
// door hashes comes from the mesh it is bound to, policy is read at each check, and an approved action runs through
// the write transport the start built.
import { describe, expect, test } from "bun:test";
import { DEFAULT_NIMBUS_TRIBAL_TOML } from "../../config/nimbus-toml.ts";
import { definitionSha256 } from "../../connectors/connector-writes/definition-hash.ts";
import { upsertDoorApprovals } from "../../connectors/connector-writes/door-approval-store.ts";
import { raiseWriteEnablementWave } from "../../connectors/connector-writes/enablement-store.ts";
import {
  KNOWLEDGE_BASE_REFUSAL,
  KNOWLEDGE_BASE_UNREADABLE_REFUSAL,
} from "../../connectors/connector-writes/model-write-refusals.ts";
import {
  entryFor,
  fullListing,
  ROW,
} from "../../connectors/connector-writes/testing/agent-door-runtime.test-helpers.ts";
import type { LazyConnectorMesh } from "../../connectors/lazy-mesh/index.ts";
import { insertUserMcpConnector } from "../../connectors/user-mcp-store.ts";
import { bootCaptureStore } from "./boot-misc.ts";
import { createCaptureDoor } from "./capture-door-boot.ts";
import { setupBootModuleTests } from "./testing/boot-modules.test-helpers.ts";

const fixture = setupBootModuleTests();

const MERGE = ROW("github_pr_merge");
const SYNC = ROW("argocd_app_sync");
const MERGE_CALL = { mcpToolId: "github_github_pr_merge", input: { number: 12 } };
const SINK_ON = '[mcp_sink]\nenabled = true\nkinds = ["note", "action"]\n';

type DoorArgs = Parameters<typeof createCaptureDoor>[0];

function build(over: Partial<DoorArgs> = {}) {
  const store = bootCaptureStore(fixture.db, fixture.paths.configDir, fixture.logger);
  const door = createCaptureDoor({
    db: fixture.db,
    policyGate: fixture.policyGate,
    sandboxRunner: fixture.sandboxRunner,
    tribalCfg: DEFAULT_NIMBUS_TRIBAL_TOML,
    tribalUnreadable: false,
    isServiceConfigured: async (service) => service === "github",
    notifications: fixture.notifications,
    captureStore: store.captureStore,
    mcpSinkLoad: store.mcpSinkLoad,
    scheduleItemEmbedding: undefined,
    connectorWriteDeps: {
      vault: fixture.vault,
      sandboxCwd: fixture.paths.sandboxDir,
      isConnectorAllowed: () => true,
      credentialFor: () => ({ credential: "personal" }),
      runTeamInvoke: () => Promise.reject(new Error("no team invoke in this test")),
    },
    ...over,
  });
  const asked: string[] = [];
  const merged: unknown[] = [];
  const mesh = {
    listFirstPartyServerTools: async (service: string) => {
      asked.push(service);
      return fullListing(service);
    },
    listUserMcpToolDefinitions: async (serviceId: string) => {
      asked.push(serviceId);
      return undefined;
    },
    listToolsForDispatcher: async () => ({
      [MERGE_CALL.mcpToolId]: { execute: async (input: unknown) => void merged.push(input) },
    }),
    getToolsEpoch: () => 1,
    listOwnerCodeServerToolsForDispatcher: async () => undefined,
    githubInstance: () => "github.example.com",
  } as unknown as LazyConnectorMesh;
  const ipcOpts: Parameters<typeof door.wireIpc>[0] = {};
  const policyHitl = { isHitlRequiredByPolicy: () => false };
  door.wireIpc(ipcOpts, { connectorMesh: mesh, policyHitl });
  const ctx = ipcOpts.captureRpcCtx;
  if (ctx?.act === undefined || ctx.describe === undefined) {
    throw new Error("the start left a part of the capture context out");
  }
  const { gate, act, describe: describer } = ctx;
  return { door, mesh, asked, merged, policyHitl, gate, act, describer };
}

/** The owner turned GitHub writes on and approved the merge tool for agents, with its present definition. */
function approveMerge(): void {
  raiseWriteEnablementWave(fixture.db, "github", MERGE.wave, 1);
  const sha = definitionSha256(MERGE.toolId, entryFor(MERGE)) as string;
  upsertDoorApprovals(
    fixture.db,
    "agent",
    "github",
    [{ toolId: MERGE.toolId, definitionSha256: sha }],
    1,
  );
}

describe("the agent door's listing", () => {
  test("there is none until the mesh is bound, so an approved tool is refused; then its definition is checked", async () => {
    approveMerge();
    const { door, mesh, gate, asked } = build();
    expect(gate.classifyAction?.(MERGE.actionType)).toEqual({
      kind: "proposable",
      basis: "approved",
    });
    expect(await gate.verifyActionDefinition?.(MERGE.actionType)).toMatchObject({ ok: false });
    expect(asked).toEqual([]);
    door.bindMesh(mesh);
    expect(await gate.verifyActionDefinition?.(MERGE.actionType)).toEqual({ ok: true });
    expect(asked).toEqual(["github"]);
    expect(await gate.listProposableActionTypes?.()).toContain(MERGE.actionType);
  });

  test("a server the owner registered is asked for its own definitions", async () => {
    insertUserMcpConnector(fixture.db, {
      service_id: "mcp_x",
      command: "srv",
      args_json: "[]",
      read_paths_json: "[]",
      net_hosts_json: "[]",
      model_access: 1,
    });
    upsertDoorApprovals(
      fixture.db,
      "agent",
      "mcp_x",
      [{ toolId: "do_it", definitionSha256: "a".repeat(64) }],
      1,
    );
    const { door, mesh, gate, asked } = build();
    door.bindMesh(mesh);
    expect(gate.classifyAction?.("mcp_x.do_it")).toEqual({ kind: "proposable", basis: "approved" });
    expect(await gate.verifyActionDefinition?.("mcp_x.do_it")).toMatchObject({ ok: false });
    expect(asked).toEqual(["mcp_x"]);
    // The policy can turn those servers off while the gateway runs (I42).
    fixture.policy.disabled.add("user_mcp_model_access");
    expect(gate.classifyAction?.("mcp_x.do_it")).toEqual({ kind: "denied", class: "agent_policy" });
  });
});

describe("the gate", () => {
  test("the sink is what the file says, and the policy can close it at any time", () => {
    expect(build().gate.capability()).toMatchObject({ enabled: false, reason: "config" });
    fixture.writeToml(SINK_ON);
    const { gate } = build();
    expect(gate.capability()).toMatchObject({ enabled: true, actionEnabled: true });
    fixture.policy.disabled.add("mcp_action");
    expect(gate.capability()).toMatchObject({ enabled: true, actionEnabled: false });
    fixture.policy.disabled.add("mcp_capture");
    expect(gate.capability()).toMatchObject({ enabled: false, reason: "policy" });
  });

  test("a queued action is a toast with a number, and only the connections that may read the queue are told", () => {
    const { door, gate } = build();
    const told: string[] = [];
    gate.onActionProposed?.(2);
    expect(fixture.toasts).toHaveLength(1);
    expect(fixture.toasts[0]).toContain("2");
    gate.onActionQueueChanged?.({ pending: 1, nextExpiresAt: null });
    expect(told).toEqual([]);
    door.bindIpc({
      notifyKind: (kind, method, params) => {
        told.push(`${kind} ${method} ${JSON.stringify(params)}`);
        return 1;
      },
    });
    gate.onActionQueueChanged?.({ pending: 1, nextExpiresAt: 5 });
    expect(told.sort()).toEqual(
      ["cli", "editor", "ui"].map(
        (kind) => `${kind} approvals.changed {"pending":1,"nextExpiresAt":5}`,
      ),
    );
  });

  test("a proposal that would write into the owner's knowledge base is refused, and every one while it is unreadable", () => {
    const databaseId = "1a2b3c4d5e6f7a8b9c0d112233445566";
    const page = { parentPageId: databaseId, title: "t" };
    const refusal = (over: Partial<DoorArgs>) =>
      build(over).gate.actionDestinationRefusal("notion.page.create", page, "approved");
    const tribalCfg = { ...DEFAULT_NIMBUS_TRIBAL_TOML, notion: { databaseId } };
    expect(refusal({})).toBeUndefined();
    expect(refusal({ tribalCfg })).toBe(KNOWLEDGE_BASE_REFUSAL);
    expect(refusal({ tribalUnreadable: true })).toBe(KNOWLEDGE_BASE_UNREADABLE_REFUSAL);
  });

  test("an accepted capture is embedded when embeddings are on, and is no error when they are off", () => {
    expect(build().gate.scheduleEmbedding).toBeUndefined();
    const embedded: string[] = [];
    build({ scheduleItemEmbedding: (id) => void embedded.push(id) }).gate.scheduleEmbedding?.("n1");
    expect(embedded).toEqual(["n1"]);
  });

  test("each capture gets an id and a time of its own", () => {
    const { gate } = build();
    expect(gate.newId()).not.toBe(gate.newId());
    expect(Math.abs(gate.now() - Date.now())).toBeLessThan(5_000);
  });
});

describe("what an approved action runs with", () => {
  test("a write goes to the write transport, which asks the policy's allowlist first (I22)", async () => {
    const asked: string[] = [];
    const { act } = build({
      connectorWriteDeps: {
        vault: fixture.vault,
        sandboxCwd: fixture.paths.sandboxDir,
        isConnectorAllowed: (service) => {
          asked.push(service);
          return false;
        },
        credentialFor: () => ({ credential: "team", teamEntry: "gh" }),
        runTeamInvoke: () => Promise.reject(new Error("a blocked write reached the team door")),
      },
    });
    await expect(
      act.dispatcher.dispatch({ type: SYNC.actionType, payload: { input: { name: "pay-app" } } }),
    ).rejects.toThrow("blocked by the org policy's connector allowlist (I22)");
    expect(asked).toEqual(["argocd"]);
    // The preview names the same credential the write would use.
    expect(act.previewCredentialFor?.("argocd")).toBe("team");
  });

  test("a write of a running connector goes to the mesh's own tool", async () => {
    const { act, merged } = build();
    await act.dispatcher.dispatch({ type: MERGE.actionType, payload: MERGE_CALL });
    expect(merged).toEqual([MERGE_CALL.input]);
  });

  test("the outbound ledger, the audit log and the policy overlay are the gateway's own", () => {
    const { act, policyHitl } = build();
    expect(act.policyHitl).toBe(policyHitl);
    act.egressSink.append({
      timestamp: 1,
      sourceType: "mcp",
      sourceId: null,
      destination: "github",
      method: MERGE.actionType,
      payloadSummary: "",
      hitlStatus: "approved",
      resultStatus: "authorized",
    });
    act.audit.recordAudit({
      actionType: MERGE.actionType,
      hitlStatus: "approved",
      actionJson: "{}",
      timestamp: 1,
    });
    expect(fixture.db.query("SELECT destination FROM egress_ledger").all()).toEqual([
      { destination: "github" },
    ]);
    expect(fixture.db.query("SELECT action_type FROM audit_log").all()).toEqual([
      { action_type: MERGE.actionType },
    ]);
  });

  test("the preview reads the tool from the mesh, and the knowledge base from the start's own configuration", async () => {
    const { act, asked } = build();
    expect(Object.keys((await act.agentDoor?.listServerTools("github")) ?? {})).toContain(
      "github_github_pr_merge",
    );
    expect(asked).toEqual(["github"]);
    expect(act.getTribalKbConfig()).toBeUndefined();
    expect(build({ tribalUnreadable: true }).act.getTribalKbConfig()).toEqual({ unreadable: true });
  });

  test("describing a tool counts against a limit of its own, not against the one for proposals", () => {
    const { gate, describer } = build();
    expect(describer.limiter).not.toBe(gate.limiter);
  });
});
