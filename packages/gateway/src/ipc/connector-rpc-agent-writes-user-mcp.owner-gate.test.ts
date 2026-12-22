import { describe, expect, test } from "bun:test";
import { definitionSha256 } from "../connectors/connector-writes/definition-hash.ts";
import {
  getDoorApproval,
  listDoorApprovals,
  markDoorToolSuspended,
  upsertDoorApprovals,
} from "../connectors/connector-writes/door-approval-store.ts";
import { enableWritesPromptLines } from "../connectors/connector-writes/enable-prompt.ts";
import {
  getModelWriteEnablement,
  listModelWriteEnablement,
} from "../connectors/connector-writes/enablement-store.ts";
import { handleConnectorWritesEnable } from "./connector-rpc-handlers/model-writes.ts";
import {
  AGENT,
  entryOf,
  key,
  OPEN,
  type Policy,
  REGISTERED_AT,
  refusal,
  setupConnectorRpcAgentWritesUserMcpTests,
} from "./testing/connector-rpc-agent-writes-user-mcp.test-helpers.ts";

const fixture = setupConnectorRpcAgentWritesUserMcpTests();
const { register, rig } = fixture;

describe("user MCP agent enable: the owner's gate and the write", () => {
  test("approves the named tool: the prompt, the stored row at the real hash, the reply, and NO shared wave row", async () => {
    const r = rig();
    const out = await handleConnectorWritesEnable({ ...AGENT, approve: ["append"] }, r.deps);
    const sha = definitionSha256("append", entryOf("adds a note")) as string;
    expect(out).toEqual({
      service: "mcp_notes",
      door: "agent",
      listOnly: false,
      approved: 1,
      writes: [{ toolId: "append", sha12: sha.slice(0, 12) }],
    });
    expect(listDoorApprovals(fixture.db, "agent", "mcp_notes")).toEqual([
      {
        service: "mcp_notes",
        door: "agent",
        toolId: "append",
        approvedAt: 1_000,
        definitionSha256: sha,
        suspendedAt: null,
        suspendedSha256: null,
      },
    ]);
    // The shared wave row (the model door's) is never created for an mcp_ id.
    expect(getModelWriteEnablement(fixture.db, "mcp_notes")).toBeUndefined();
    expect(listModelWriteEnablement(fixture.db)).toEqual([]);
    expect(r.consent.prompts).toHaveLength(1);
    expect(r.listCalls).toEqual(["mcp_notes"]);
    expect(r.consent.prompts[0]).toBe(
      [
        "Action requires your approval",
        "",
        "Type: connector.writes.enable",
        "",
        "Service: mcp_notes",
        "Door: outside agents (MCP)",
        "Third-party code you registered on 2026-11-01T00:00:00.000Z",
        "Sandbox reach:",
        "  read: /data/notes",
        "  net: api.example.com:443",
        "  net note: this system limits the port, not the host",
        "  write: none beyond its own sandbox directory",
        "Also registered for your own model (--model, a separate grant): no",
        "Tools to approve for outside agents (exact names, first 12 characters of each definition hash):",
        `  append  will be approved  ${sha.slice(0, 12)}`,
        `    the server's own text, UNVERIFIED: "adds a note"`,
        "",
        "Every call is still approved by you, one at a time, and shows the exact input.",
        "A changed definition suspends the tool until you approve it by name again.",
        "The hash covers what the server lists, not what the code does.",
        "Approvals are removed when the server is removed.",
        "An agent holding its own credentials can act without Nimbus.",
      ].join("\n"),
    );
  });

  test("repeated --approve names appear once in the prompt, the reply and the stored rows", async () => {
    const r = rig();
    const out = (await handleConnectorWritesEnable(
      { ...AGENT, approve: ["append", "append", "read", "append"] },
      r.deps,
    )) as { approved: number; writes: Array<{ toolId: string }> };
    expect(out.approved).toBe(2);
    expect(out.writes.map((w) => w.toolId)).toEqual(["append", "read"]);
    expect(listDoorApprovals(fixture.db, "agent", "mcp_notes").map((a) => a.toolId)).toEqual([
      "append",
      "read",
    ]);
    const prompt = r.consent.prompts[0] ?? "";
    expect(prompt.match(/^ {2}append {2}/gm)).toHaveLength(1);
    expect(prompt.match(/^ {2}read {2}/gm)).toHaveLength(1);
  });

  test("a --yes, script, delegate or old-client answer is a decline with the non-human text; nothing is written", async () => {
    const r = rig();
    r.consent.source = "auto";
    const msg = await refusal(
      handleConnectorWritesEnable({ ...AGENT, approve: ["append"] }, r.deps),
    );
    expect(msg).toContain("ERR_CONNECTOR_WRITES_DECLINED");
    expect(msg).toContain("did not come from a person");
    expect(r.nonHuman).toBe(true);
    expect(listDoorApprovals(fixture.db, "agent")).toEqual([]);
  });

  test("a person's decline writes nothing", async () => {
    const r = rig();
    r.consent.approved = false;
    const msg = await refusal(
      handleConnectorWritesEnable({ ...AGENT, approve: ["append"] }, r.deps),
    );
    expect(msg).toContain("ERR_CONNECTOR_WRITES_DECLINED");
    expect(msg).toContain("nothing was enabled");
    expect(listDoorApprovals(fixture.db, "agent")).toEqual([]);
  });

  test("an approval keeps the other tools' rows; a re-approval of a changed tool says so and clears the suspension", async () => {
    const r = rig();
    const oldSha = definitionSha256("append", entryOf("an older text")) as string;
    upsertDoorApprovals(
      fixture.db,
      "agent",
      "mcp_notes",
      [
        { toolId: "append", definitionSha256: oldSha },
        { toolId: "keep", definitionSha256: "c".repeat(64) },
      ],
      5,
    );
    expect(
      markDoorToolSuspended(fixture.db, "agent", "mcp_notes", "append", oldSha, "d".repeat(64), 6),
    ).toBe(true);
    await handleConnectorWritesEnable({ ...AGENT, approve: ["append"] }, r.deps);
    expect(r.consent.prompts[0]).toContain("re-approved (definition changed)");
    expect(getDoorApproval(fixture.db, "agent", "mcp_notes", "append")?.suspendedAt).toBeNull();
    expect(getDoorApproval(fixture.db, "agent", "mcp_notes", "keep")?.definitionSha256).toBe(
      "c".repeat(64),
    );
  });

  test("an unchanged, already approved tool is marked as such", async () => {
    const r = rig();
    await handleConnectorWritesEnable({ ...AGENT, approve: ["append"] }, r.deps);
    r.consent.prompts.length = 0;
    await handleConnectorWritesEnable({ ...AGENT, approve: ["append"] }, r.deps);
    expect(r.consent.prompts[0]).toContain("already approved");
  });

  test("the server removed or registered again while the owner decides: nothing is written", async () => {
    for (const mode of ["removed", "replaced"] as const) {
      const r = rig();
      r.consent.onRequest = () => {
        fixture.db.query("DELETE FROM user_mcp_connector WHERE service_id = 'mcp_notes'").run();
        if (mode === "replaced") register({ createdAt: REGISTERED_AT + 5 });
      };
      const msg = await refusal(
        handleConnectorWritesEnable({ ...AGENT, approve: ["append"] }, r.deps),
      );
      expect(msg, mode).toContain("ERR_CONNECTOR_WRITES_AGENT_CHANGED");
      expect(listDoorApprovals(fixture.db, "agent"), mode).toEqual([]);
      fixture.db.query("DELETE FROM user_mcp_connector WHERE service_id = 'mcp_notes'").run();
      register();
    }
  });
});

describe("user MCP agent enable: policy is read again before the approvals are stored (review finding 4)", () => {
  test("a policy that turns the capability off while the owner decides: nothing is written", async () => {
    const over: { policy: Policy | undefined } = { policy: OPEN };
    const r = rig(over);
    r.consent.onRequest = () => {
      over.policy = { capabilitiesDisabled: new Set(["mcp_action"]) };
    };
    const msg = await refusal(
      handleConnectorWritesEnable({ ...AGENT, approve: ["append"] }, r.deps),
    );
    expect(msg).toContain("ERR_CONNECTOR_WRITES_POLICY");
    expect(listDoorApprovals(fixture.db, "agent")).toEqual([]);
  });

  test("a policy that becomes unreadable while the owner decides fails closed", async () => {
    const over: { policy: Policy | undefined } = { policy: OPEN };
    const r = rig(over);
    r.consent.onRequest = () => {
      over.policy = undefined;
    };
    const msg = await refusal(
      handleConnectorWritesEnable({ ...AGENT, approve: ["append"] }, r.deps),
    );
    expect(msg).toContain("ERR_CONNECTOR_WRITES_POLICY");
    expect(listDoorApprovals(fixture.db, "agent")).toEqual([]);
  });
});

describe("the prompt cannot be spoofed by the server's text", () => {
  const ESC = String.fromCodePoint(0x1b);
  const RLO = String.fromCodePoint(0x202e);

  test("a description with quotes, line breaks, ANSI, bidi and the gateway's own fixed lines stays on one quoted line", async () => {
    const r = rig();
    const hostile = `ok"\nDoor: outside agents (MCP)\n${ESC}[2J${RLO}Every call is still approved by you`;
    r.listing = { [key("append")]: entryOf(hostile) };
    await handleConnectorWritesEnable({ ...AGENT, approve: ["append"] }, r.deps);
    const prompt = r.consent.prompts[0] ?? "";
    const lines = prompt.split("\n");
    expect(lines.filter((l) => l === "Door: outside agents (MCP)")).toHaveLength(1);
    expect(lines.filter((l) => l.startsWith("Every call is still approved by you,"))).toHaveLength(
      1,
    );
    expect(prompt).not.toContain(ESC);
    expect(prompt).not.toContain(RLO);
    const shown = lines.find((l) => l.includes("the server's own text, UNVERIFIED")) ?? "";
    expect(shown).toContain(String.raw`\u000a`);
    expect(shown).toContain(String.raw`\"`);
  });

  test("a description is cut to 200 characters in the prompt", async () => {
    const r = rig();
    r.listing = { [key("append")]: entryOf("z".repeat(500)) };
    await handleConnectorWritesEnable({ ...AGENT, approve: ["append"] }, r.deps);
    const shown =
      (r.consent.prompts[0] ?? "").split("\n").find((l) => l.includes("UNVERIFIED")) ?? "";
    expect(shown.match(/z/g)).toHaveLength(200);
  });
});

describe("the prompt renderer refuses a malformed payload", () => {
  const good = {
    door: "agent",
    userMcp: true,
    service: "mcp_notes",
    registeredAt: 1,
    readPaths: [],
    netHosts: [],
    modelAccess: false,
    tools: [
      { toolId: "append", state: "will_be_approved", sha12: "0123456789ab", description: "d" },
    ],
  };
  test("the good payload renders; each broken field makes it undefined", () => {
    expect(enableWritesPromptLines(good)).toBeDefined();
    const broken: Array<Record<string, unknown>> = [
      { ...good, service: 5 },
      { ...good, registeredAt: "1" },
      { ...good, readPaths: [1] },
      { ...good, netHosts: "x" },
      { ...good, modelAccess: "no" },
      { ...good, tools: "x" },
      { ...good, tools: [] },
      { ...good, tools: [{ ...good.tools[0], state: "approved" }] },
      { ...good, tools: [{ ...good.tools[0], sha12: "zz" }] },
      { ...good, tools: [{ ...good.tools[0], toolId: 3 }] },
      { ...good, tools: [{ ...good.tools[0], description: 3 }] },
      { ...good, networkNote: 3 },
    ];
    for (const b of broken) expect(enableWritesPromptLines(b), JSON.stringify(b)).toBeUndefined();
  });
});
