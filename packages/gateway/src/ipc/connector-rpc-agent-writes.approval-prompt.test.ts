import { describe, expect, test } from "bun:test";
import { definitionSha256 } from "../connectors/connector-writes/definition-hash.ts";
import {
  listDoorApprovals,
  markDoorToolSuspended,
} from "../connectors/connector-writes/door-approval-store.ts";
import {
  getModelWriteEnablement,
  setModelWriteEnablement,
} from "../connectors/connector-writes/enablement-store.ts";
import { CONNECTOR_WRITE_ROWS } from "../connectors/connector-writes/index.ts";
import { mcpClientToolKey } from "../connectors/lazy-mesh/tool-map.ts";
import { serviceOf } from "../engine/service-of.ts";
import { handleConnectorWritesEnable } from "./connector-rpc-handlers/model-writes.ts";
import {
  AGENT,
  dropTool,
  listingOf,
  refusal,
  setupConnectorRpcAgentWritesTests,
} from "./testing/connector-rpc-agent-writes.test-helpers.ts";

const fixture = setupConnectorRpcAgentWritesTests();
const { rig, approvedShaOf } = fixture;

describe("agent enable: the prompt", () => {
  test("GitHub at wave 4 lists every approvable row with wave, typed confirmation, bound and the hash prefix", async () => {
    const r = rig();
    await handleConnectorWritesEnable({ ...AGENT, service: "github", wave: 4 }, r.deps);
    const p = r.consent.prompts[0] ?? "";
    expect(p).toContain("Type: connector.writes.enable");
    expect(p).toContain("Service: github");
    expect(p).toContain("Up to wave: 4");
    expect(p).toContain("Door: outside agents (MCP)");
    expect(p).not.toContain("takes effect in a later release");
    expect(p).toContain(
      "Each proposal still asks you, at `nimbus approvals` or in the desktop app.",
    );
    expect(p).toContain("An agent holding its own credentials can act without Nimbus.");
    const approved = listDoorApprovals(fixture.db, "agent", "github");
    expect(approved.length).toBeGreaterThan(5);
    const wave4 = CONNECTOR_WRITE_ROWS.filter(
      (row) => serviceOf(row.actionType) === "github" && row.wave === 4,
    );
    expect(wave4.length).toBeGreaterThan(0);
    for (const a of approved) {
      const line = p.split("\n").find((l) => l.trim().startsWith(`${a.toolId}  `));
      expect(line).toBeDefined();
      expect(line).toContain(a.definitionSha256.slice(0, 12));
      const row = CONNECTOR_WRITE_ROWS.find((x) => x.toolId === a.toolId);
      expect(line).toContain(`wave ${row?.wave}`);
      expect(line?.includes("typed confirmation")).toBe(row?.wave === 4);
      expect(line?.includes("bound")).toBe(row?.bound !== undefined);
    }
    expect(approved.some((a) => a.toolId === "github_file_commit")).toBe(true);
    expect(p).toContain("  github_file_commit");
  });

  test("a control character in a tool id or description is escaped in the prompt", async () => {
    const r = rig();
    const evil = `github_x${String.fromCodePoint(0x1b)}[2J${String.fromCodePoint(0x202e)}`;
    const rows = [
      {
        toolId: evil,
        actionType: "github.issue.create",
        wave: 3,
        typedConfirm: false,
        bound: false,
        state: "will_be_approved",
        sha12: "0123456789ab",
      },
    ];
    const { enableWritesPromptLines } = await import(
      "../connectors/connector-writes/enable-prompt.ts"
    );
    const lines = enableWritesPromptLines({
      door: "agent",
      service: "github",
      maxWave: 3,
      writes: rows,
    });
    expect(lines).toBeDefined();
    const text = (lines ?? []).join("\n");
    expect(text).not.toContain(String.fromCodePoint(0x1b));
    expect(text).not.toContain(String.fromCodePoint(0x202e));
    expect(r.consent.requests).toBe(0);
  });

  test("a payload with door agent and a missing field renders undefined", async () => {
    const { enableWritesPromptLines } = await import(
      "../connectors/connector-writes/enable-prompt.ts"
    );
    const good = {
      toolId: "github_issue_create",
      actionType: "github.issue.create",
      wave: 3,
      typedConfirm: false,
      bound: false,
      state: "will_be_approved",
      sha12: "0123456789ab",
    };
    const ok = { door: "agent", service: "github", maxWave: 3, writes: [good] };
    expect(enableWritesPromptLines(ok)).toBeDefined();
    for (const bad of [
      { ...ok, service: undefined },
      { ...ok, maxWave: "3" },
      { ...ok, writes: "x" },
      { ...ok, writes: [{ ...good, typedConfirm: undefined }] },
      { ...ok, writes: [{ ...good, bound: "no" }] },
      { ...ok, writes: [{ ...good, state: "weird" }] },
      { ...ok, writes: [{ ...good, sha12: "xyz" }] },
      { ...ok, writes: [{ ...good, sha12: undefined }] },
      { ...ok, writes: [{ ...good, state: "not_approvable", sha12: undefined }] },
      { ...ok, writes: [{ ...good, state: "not_approvable", sha12: undefined, reason: 3 }] },
      { ...ok, writes: [null] },
      { ...ok, raisesSharedWaveFrom: "2" },
    ]) {
      expect(enableWritesPromptLines(bad as never)).toBeUndefined();
    }
    expect(
      enableWritesPromptLines({
        ...ok,
        writes: [{ ...good, state: "not_approvable", sha12: undefined, reason: "no\u0007 way" }],
      })?.join("\n"),
    ).toContain("not approvable (no");
  });

  test("the raised shared wave is stated, and so is a newly enabled one", async () => {
    const r = rig();
    setModelWriteEnablement(fixture.db, "github", 2, 5, []);
    await handleConnectorWritesEnable({ ...AGENT, service: "github", wave: 4 }, r.deps);
    expect(r.consent.prompts[0]).toContain(
      "This raises the shared wave for github from 2 to 4; the model is offered nothing new until you approve it by name.",
    );
    const r2 = rig({ service: "gitlab" });
    await handleConnectorWritesEnable({ ...AGENT, service: "gitlab", wave: 3 }, r2.deps);
    expect(r2.consent.prompts[0]).toContain("This enables the shared wave for gitlab at 3");
    const r3 = rig();
    await handleConnectorWritesEnable({ ...AGENT, service: "github", wave: 3 }, r3.deps);
    expect(r3.consent.prompts[0]).not.toContain("raises the shared wave");
  });

  test("not approvable rows are shown with their reason, and already approved and re-approved states are told apart", async () => {
    const r = rig();
    await handleConnectorWritesEnable({ ...AGENT, service: "github", wave: 3 }, r.deps);
    // change one tool's description, and drop another from the listing
    const first = listDoorApprovals(fixture.db, "agent", "github");
    const changed = first[0]?.toolId ?? "";
    const dropped = first[1]?.toolId ?? "";
    r.listing = listingOf("github", (t) =>
      t === changed ? "a different description" : `desc ${t}`,
    );
    dropTool(r, dropped);
    r.consent.prompts.length = 0;
    await handleConnectorWritesEnable({ ...AGENT, service: "github", wave: 3 }, r.deps);
    const p = r.consent.prompts[0] ?? "";
    const lineOf = (id: string) => p.split("\n").find((l) => l.trim().startsWith(`${id}  `)) ?? "";
    expect(lineOf(changed)).toContain("re-approved (definition changed)");
    expect(lineOf(dropped)).toContain("not approvable (the connector does not list this tool)");
    const unchanged = first[2]?.toolId ?? "";
    expect(lineOf(unchanged)).toContain("already approved");
    // a wave 4 row at wave 3 is not part of the list at all
    expect(p).not.toContain("github_file_commit");
  });
});

describe("agent enable: what is written", () => {
  test("one row per approvable tool with the hash of the listing shown, and the reply", async () => {
    const r = rig();
    const out = (await handleConnectorWritesEnable(
      { ...AGENT, service: "github", wave: 4 },
      r.deps,
    )) as {
      service: string;
      door: string;
      maxWave: number;
      approved: number;
      writes: Array<{ toolId: string }>;
    };
    const rows = listDoorApprovals(fixture.db, "agent", "github");
    expect(out.door).toBe("agent");
    expect(out.service).toBe("github");
    expect(out.maxWave).toBe(4);
    expect(out.approved).toBe(rows.length);
    expect(out).not.toHaveProperty("notice");
    for (const a of rows) {
      const entry = r.listing?.[mcpClientToolKey("github", a.toolId)];
      expect(a.definitionSha256).toBe(definitionSha256(a.toolId, entry) as string);
      expect(a.approvedAt).toBe(1_000);
      expect(a.suspendedAt).toBeNull();
    }
  });

  test("the V83 row is created with an empty model set, the model's set is kept byte for byte, and the wave is never lowered", async () => {
    const r = rig();
    setModelWriteEnablement(fixture.db, "github", 2, 5, ["github_issue_create", "github_pr_close"]);
    const before = fixture.db
      .query("SELECT * FROM connector_write_enablement WHERE service = 'github'")
      .get();
    await handleConnectorWritesEnable({ ...AGENT, service: "github", wave: 4 }, r.deps);
    const after = fixture.db
      .query(
        "SELECT service, max_wave, enabled_at, approved_tool_ids FROM connector_write_enablement WHERE service = 'github'",
      )
      .get() as { max_wave: number; enabled_at: number; approved_tool_ids: string };
    expect(after.max_wave).toBe(4);
    expect(after.approved_tool_ids).toBe(
      (before as { approved_tool_ids: string }).approved_tool_ids,
    );
    expect(after.enabled_at).toBe((before as { enabled_at: number }).enabled_at);
    // lowering: a later agent enable at wave 2 keeps 4
    await handleConnectorWritesEnable({ ...AGENT, service: "github", wave: 2 }, r.deps);
    expect(getModelWriteEnablement(fixture.db, "github")?.maxWave).toBe(4);
    // a service with no row gets one with an empty set
    const r2 = rig({ service: "gitlab" });
    await handleConnectorWritesEnable({ ...AGENT, service: "gitlab", wave: 3 }, r2.deps);
    expect(getModelWriteEnablement(fixture.db, "gitlab")?.approvedToolIds.size).toBe(0);
    expect(getModelWriteEnablement(fixture.db, "gitlab")?.maxWave).toBe(3);
  });

  test("with approve patterns only the matching rows change and the others keep their approval time", async () => {
    const r = rig();
    await handleConnectorWritesEnable({ ...AGENT, service: "github", wave: 3 }, r.deps);
    const first = listDoorApprovals(fixture.db, "agent", "github");
    r.deps = { ...r.deps, now: () => 9_000 };
    await handleConnectorWritesEnable(
      { ...AGENT, service: "github", wave: 3, approve: ["github_pr_*"] },
      r.deps,
    );
    const second = listDoorApprovals(fixture.db, "agent", "github");
    expect(second.map((x) => x.toolId)).toEqual(first.map((x) => x.toolId));
    for (const a of second) {
      expect(a.approvedAt).toBe(a.toolId.startsWith("github_pr_") ? 9_000 : 1_000);
    }
    // an exact id also matches
    await handleConnectorWritesEnable(
      { ...AGENT, service: "github", wave: 3, approve: ["github_issue_create"] },
      { ...r.deps, now: () => 12_000 },
    );
    expect(
      listDoorApprovals(fixture.db, "agent", "github").find(
        (x) => x.toolId === "github_issue_create",
      )?.approvedAt,
    ).toBe(12_000);
  });

  test("without approve the list is replaced whole: a tool no longer approvable is dropped", async () => {
    const r = rig();
    await handleConnectorWritesEnable({ ...AGENT, service: "github", wave: 3 }, r.deps);
    const dropped = listDoorApprovals(fixture.db, "agent", "github")[0]?.toolId ?? "";
    dropTool(r, dropped);
    await handleConnectorWritesEnable({ ...AGENT, service: "github", wave: 3 }, r.deps);
    expect(listDoorApprovals(fixture.db, "agent", "github").some((x) => x.toolId === dropped)).toBe(
      false,
    );
  });

  test("re-approving a suspended tool by name clears the suspension", async () => {
    const r = rig();
    await handleConnectorWritesEnable({ ...AGENT, service: "github", wave: 3 }, r.deps);
    const id = "github_issue_create";
    expect(
      markDoorToolSuspended(
        fixture.db,
        "agent",
        "github",
        id,
        approvedShaOf(id),
        "a".repeat(64),
        5,
      ),
    ).toBe(true);
    r.listing = listingOf("github", (t) => (t === id ? "changed" : `desc ${t}`));
    await handleConnectorWritesEnable(
      { ...AGENT, service: "github", wave: 3, approve: [id] },
      r.deps,
    );
    const row = listDoorApprovals(fixture.db, "agent", "github").find((x) => x.toolId === id);
    expect(row?.suspendedAt).toBeNull();
    expect(row?.suspendedSha256).toBeNull();
    expect(row?.definitionSha256).toBe(
      definitionSha256(id, r.listing[mcpClientToolKey("github", id)]) as string,
    );
  });

  test("a failure between the two writes rolls both back (one transaction)", async () => {
    const r = rig();
    fixture.db.run(
      "CREATE TRIGGER boom BEFORE INSERT ON connector_write_door_approval BEGIN SELECT RAISE(ABORT, 'boom'); END",
    );
    await expect(
      handleConnectorWritesEnable({ ...AGENT, service: "github", wave: 4 }, r.deps),
    ).rejects.toThrow();
    expect(getModelWriteEnablement(fixture.db, "github")).toBeUndefined();
    expect(listDoorApprovals(fixture.db, "agent")).toEqual([]);
  });

  test("a decline writes nothing", async () => {
    const r = rig();
    r.consent.approved = false;
    await refusal(handleConnectorWritesEnable({ ...AGENT, service: "github", wave: 4 }, r.deps));
    expect(getModelWriteEnablement(fixture.db, "github")).toBeUndefined();
    expect(listDoorApprovals(fixture.db, "agent")).toEqual([]);
  });
});

describe("AD3a-2a: the removal lines of a replacing enable", () => {
  test("a no-approve enable at a lower wave lists every approval it drops, in the prompt and in the reply", async () => {
    const r = rig();
    await handleConnectorWritesEnable({ ...AGENT, service: "github", wave: 4 }, r.deps);
    const before = listDoorApprovals(fixture.db, "agent", "github").map((a) => a.toolId);
    const high = before.filter(
      (id) => (CONNECTOR_WRITE_ROWS.find((x) => x.toolId === id)?.wave ?? 0) > 2,
    );
    expect(high.length).toBeGreaterThan(0);
    r.consent.prompts.length = 0;
    const out = (await handleConnectorWritesEnable(
      { ...AGENT, service: "github", wave: 2 },
      r.deps,
    )) as unknown as { removed: string[] };
    const p = r.consent.prompts[0] ?? "";
    const after = listDoorApprovals(fixture.db, "agent", "github").map((a) => a.toolId);
    const dropped = before.filter((id) => !after.includes(id));
    expect(dropped.length).toBeGreaterThan(0);
    expect([...out.removed].sort((a, b) => a.localeCompare(b))).toEqual(
      [...dropped].sort((a, b) => a.localeCompare(b)),
    );
    for (const id of dropped) {
      const line = p.split("\n").find((l) => l.includes("will be removed") && l.includes(id));
      expect(line, id).toBeDefined();
      expect(line).toContain("above this wave");
    }
  });

  test("with --approve nothing is listed as removed", async () => {
    const r = rig();
    await handleConnectorWritesEnable({ ...AGENT, service: "github", wave: 4 }, r.deps);
    r.consent.prompts.length = 0;
    const out = (await handleConnectorWritesEnable(
      { ...AGENT, service: "github", wave: 2, approve: ["github_issue_create"] },
      r.deps,
    )) as unknown as { removed: string[] };
    expect(r.consent.prompts[0]).not.toContain("will be removed");
    expect(out.removed).toEqual([]);
  });

  test("a malformed removes entry makes the renderer refuse the prompt", async () => {
    const { enableWritesPromptLines } = await import(
      "../connectors/connector-writes/enable-prompt.ts"
    );
    const base = {
      door: "agent",
      service: "github",
      maxWave: 2,
      writes: [],
    };
    const ok = enableWritesPromptLines({
      ...base,
      removes: [{ toolId: "github_pr_merge", wave: 4, why: "above_wave" }],
    });
    expect(ok?.join(String.fromCodePoint(10))).toContain("will be removed");
    for (const bad of [
      [{ toolId: 1, wave: 4, why: "above_wave" }],
      [{ toolId: "x", wave: "4", why: "above_wave" }],
      [{ toolId: "x", wave: 4, why: "nope" }],
      [{ toolId: "x", wave: 4, why: "not_approvable" }],
      "text",
    ]) {
      expect(enableWritesPromptLines({ ...base, removes: bad })).toBeUndefined();
    }
  });
});
