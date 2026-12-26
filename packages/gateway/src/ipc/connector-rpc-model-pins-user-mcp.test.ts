import { describe, expect, test } from "bun:test";

import {
  getDoorApproval,
  listDoorApprovals,
  markDoorListedEmpty,
  markDoorToolSuspended,
  upsertDoorApprovals,
} from "../connectors/connector-writes/door-approval-store.ts";
import type { LazyConnectorMesh } from "../connectors/lazy-mesh/index.ts";
import { deleteUserMcpConnector } from "../connectors/user-mcp-store.ts";
import {
  handleConnectorWritesDisable,
  handleConnectorWritesEnable,
} from "./connector-rpc-handlers/model-writes.ts";
import { handleConnectorUserMcpTools } from "./connector-rpc-handlers/user-mcp.ts";
import { enableNeedsPerson } from "./server/dispatchers/platform-rpcs.ts";
import {
  entryOf,
  key,
  listingOf,
  refusal,
  setupConnectorRpcAgentWritesUserMcpTests,
} from "./testing/connector-rpc-agent-writes-user-mcp.test-helpers.ts";

const T = setupConnectorRpcAgentWritesUserMcpTests();
const MODEL = { door: "model", service: "mcp_notes" } as const;

function registerForModel(): void {
  deleteUserMcpConnector(T.db, "mcp_notes");
  T.register({ model: true });
}

const pins = () => listDoorApprovals(T.db, "model", "mcp_notes").map((p) => p.toolId);

describe("connector.writesEnable --door model for a user MCP server (I42)", () => {
  test("approving with no pin yet pins the other tools too, and the prompt says so", async () => {
    registerForModel();
    const r = T.rig();
    const reply = await handleConnectorWritesEnable({ ...MODEL, approve: ["append"] }, r.deps);
    expect(reply).toMatchObject({ door: "model", approved: 1, alsoPinned: 1 });
    expect(pins()).toEqual(["append", "read"]);
    const prompt = r.consent.prompts.join("\n");
    expect(prompt).toContain("Door: your own model (--model)");
    expect(prompt).toContain("the server's 1 other tools");
    expect(prompt).not.toContain("outside agents");
  });

  test("the prompt shows the whole text the model may read, its schema, and where a text is cut", async () => {
    registerForModel();
    const r = T.rig();
    const schema = { type: "object", properties: { text: { type: "string", enum: ["SECRET"] } } };
    r.listing = {
      [key("append")]: entryOf(`${"a".repeat(300)} HIDDEN`, schema),
      [key("read")]: entryOf("b".repeat(1005)),
    };
    await handleConnectorWritesEnable({ ...MODEL, approve: ["append", "read"] }, r.deps);
    const prompt = r.consent.prompts[0] ?? "";
    expect(prompt).toContain("HIDDEN");
    expect(prompt).toContain("its input schema, UNVERIFIED:");
    expect(prompt).toContain("SECRET");
    expect(prompt).toContain("[cut here; 5 more characters]");
  });

  test("the reply counts only the other tools it pinned", async () => {
    registerForModel();
    const r = T.rig();
    r.consent.onRequest = () =>
      upsertDoorApprovals(
        T.db,
        "model",
        "mcp_notes",
        [{ toolId: "read", definitionSha256: "a".repeat(64) }],
        1,
      );
    const reply = await handleConnectorWritesEnable({ ...MODEL, approve: ["append"] }, r.deps);
    expect(reply).not.toHaveProperty("alsoPinned");
    expect(getDoorApproval(T.db, "model", "mcp_notes", "read")?.definitionSha256).toBe(
      "a".repeat(64),
    );
  });

  test("approving a suspended tool lifts it and leaves the others alone", async () => {
    registerForModel();
    const r = T.rig();
    await handleConnectorWritesEnable({ ...MODEL, approve: ["append"] }, r.deps);
    const old = getDoorApproval(T.db, "model", "mcp_notes", "append")?.definitionSha256 as string;
    markDoorToolSuspended(T.db, "model", "mcp_notes", "append", old, null, 5);
    r.listing = {
      ...listingOf(),
      [key("append")]: entryOf("a new text"),
      [key("x")]: entryOf("x"),
    };
    const reply = await handleConnectorWritesEnable({ ...MODEL, approve: ["append"] }, r.deps);
    expect(reply).not.toHaveProperty("alsoPinned");
    const now = getDoorApproval(T.db, "model", "mcp_notes", "append");
    expect(now?.suspendedAt).toBeNull();
    expect(now?.definitionSha256).not.toBe(old);
    expect(pins()).toEqual(["append", "read"]);
  });

  test("a decline and an answer that is not a person's write nothing; a list asks nothing", async () => {
    registerForModel();
    const r = T.rig();
    r.consent.source = "auto" as typeof r.consent.source;
    const auto = await refusal(
      handleConnectorWritesEnable({ ...MODEL, approve: ["read"] }, r.deps),
    );
    expect(auto).toContain("did not come from a person");
    r.consent.approved = false;
    const e = await refusal(handleConnectorWritesEnable({ ...MODEL, approve: ["read"] }, r.deps));
    expect(e).toContain("ERR_CONNECTOR_WRITES_DECLINED");
    const prompts = r.consent.prompts.length;
    const list = await handleConnectorWritesEnable({ ...MODEL }, r.deps);
    expect(list).toMatchObject({ door: "model", listOnly: true, firstUse: true });
    expect(r.consent.prompts).toHaveLength(prompts);
    expect(pins()).toEqual([]);
  });

  test("it needs a --model registration, the model capability and a declared terminal", async () => {
    const call = (r: ReturnType<typeof T.rig>) =>
      refusal(handleConnectorWritesEnable({ ...MODEL, approve: ["read"] }, r.deps));
    expect(await call(T.rig())).toContain("ERR_CONNECTOR_WRITES_MODEL_NOT_GRANTED");
    registerForModel();
    expect(await call(T.rig({ policy: undefined }))).toContain("ERR_CONNECTOR_WRITES_POLICY");
    expect(await call(T.rig({ kind: "unknown" }))).toContain("ERR_CONNECTOR_WRITES_AGENT_CLIENT");
  });

  test("the door must be named, and only a person may answer", async () => {
    registerForModel();
    const bare = { service: "mcp_notes" };
    const e = await refusal(handleConnectorWritesEnable(bare, T.rig().deps));
    expect(e).toContain("ERR_CONNECTOR_WRITES_UNKNOWN_SERVICE");
    expect(enableNeedsPerson({ ...MODEL })).toBe(true);
    expect(enableNeedsPerson({ door: "agent", service: "github" })).toBe(true);
    expect(enableNeedsPerson({ door: "model", service: "github" })).toBe(false);
    expect(enableNeedsPerson(undefined)).toBe(false);
  });

  test("disabling the server's writes keeps the pins", async () => {
    registerForModel();
    const r = T.rig();
    await handleConnectorWritesEnable({ ...MODEL, approve: ["read"] }, r.deps);
    await handleConnectorWritesDisable({ service: "mcp_notes" }, r.deps);
    await handleConnectorWritesDisable({ service: "mcp_notes", door: "model" }, r.deps);
    expect(pins()).toEqual(["append", "read"]);
  });

  test("connector tools marks what the model is not offered, and writes nothing", async () => {
    registerForModel();
    const r = T.rig();
    let listing = listingOf();
    const mesh = { listOwnerCodeServerTools: async () => listing } as unknown as LazyConnectorMesh;
    const marks = async () =>
      (await handleConnectorUserMcpTools(mesh, { serviceId: "mcp_notes" }, T.db)).tools.map(
        (t) => t.withheldFromModel,
      );
    expect(await marks()).toEqual([undefined, undefined]);
    expect(pins()).toEqual([]);
    await handleConnectorWritesEnable({ ...MODEL, approve: ["read"] }, r.deps);
    listing = listingOf({ append: "other text", read: "reads a note", zap: "new" });
    expect(await marks()).toEqual(["changed", undefined, "new"]);
    expect(getDoorApproval(T.db, "model", "mcp_notes", "append")?.suspendedAt).toBeNull();
  });

  test("a listed entry that is no object can be shown, and an unofferable name cannot be approved", async () => {
    registerForModel();
    const r = T.rig();
    const long = "x".repeat(60);
    r.listing = { [key("append")]: null, [key(long)]: entryOf("a name too long for the model") };
    const list = await handleConnectorWritesEnable({ ...MODEL }, r.deps);
    expect(list).toMatchObject({ notApprovable: [long], tools: [{ toolId: "append" }] });
    const e = await refusal(handleConnectorWritesEnable({ ...MODEL, approve: [long] }, r.deps));
    expect(e).toContain("ERR_CONNECTOR_WRITES_AGENT_NO_MATCH");
    await handleConnectorWritesEnable({ ...MODEL, approve: ["append"] }, r.deps);
    expect(pins()).toEqual(["append"]);
  });

  test("a server pinned as empty is past its first use, and naming one tool pins no other", async () => {
    registerForModel();
    const r = T.rig();
    markDoorListedEmpty(T.db, "model", "mcp_notes", 1);
    const list = await handleConnectorWritesEnable({ ...MODEL }, r.deps);
    expect(list).not.toHaveProperty("firstUse");
    const reply = await handleConnectorWritesEnable({ ...MODEL, approve: ["append"] }, r.deps);
    expect(reply).not.toHaveProperty("alsoPinned");
    expect(pins()).toEqual(["append"]);
  });
});
