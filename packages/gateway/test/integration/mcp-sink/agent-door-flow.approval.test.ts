import { describe, expect, test } from "bun:test";
import { agentDoorRow } from "../../../src/connectors/connector-writes/agent-door.ts";
import { getDoorApproval } from "../../../src/connectors/connector-writes/door-approval-store.ts";
import { setModelWriteEnablement } from "../../../src/connectors/connector-writes/enablement-store.ts";
import { FORMERLY_PROPOSABLE } from "../../../src/connectors/connector-writes/formerly-proposable.test-helpers.ts";
import { mcpClientToolKey } from "../../../src/connectors/lazy-mesh/tool-map.ts";
import {
  AGENT,
  code,
  HEAD,
  NOT_PROPOSABLE,
  OWNER,
  OWNER_UI,
  SUSPENDED,
  setupAgentDoorFlowTests,
  UNDECLARED,
} from "./agent-door-flow.test-helpers.ts";

const fixture = setupAgentDoorFlowTests();
const { door, rpc, submit, approve, writes, approveForAgents, suspendAuditCount } = fixture;

describe("policy: both capabilities for an approved type", () => {
  test("connector_write_model_access off refuses every approved type (no earlier window to fall back on)", async () => {
    approveForAgents("github", 4, ["github_pr_merge", "github_issue_create"]);
    fixture.disabledCaps = new Set(["connector_write_model_access"]);
    expect(await code(submit("github.pr.merge"))).toBe(NOT_PROPOSABLE);
    expect(await code(submit("github.issue.create"))).toBe(NOT_PROPOSABLE);
  });

  test("mcp_action off refuses everything", async () => {
    approveForAgents("github", 4, ["github_pr_merge"]);
    fixture.disabledCaps = new Set(["mcp_action"]);
    expect(await code(submit("github.pr.merge"))).toBeDefined();
    expect(await code(submit("github.issue.create"))).toBeDefined();
    expect(fixture.store.listBySession(AGENT, 10)).toEqual([]);
  });

  test("a lockoff that lands between submit and approval stops the approval", async () => {
    approveForAgents("github", 4, ["github_pr_merge"]);
    const { id } = await submit("github.pr.merge", {
      owner: "o",
      repo: "r",
      pullNumber: 1,
      sha: HEAD,
    });
    fixture.disabledCaps = new Set(["connector_write_model_access"]);
    expect(await code(approve(id))).toBe(NOT_PROPOSABLE);
    expect(fixture.store.get(id)?.state).toBe("proposed");
    expect(writes()).toEqual([]);
  });
});

describe("the owner's facts are re-read between submit and approval", () => {
  test("a wave lowered after submit refuses the approval", async () => {
    approveForAgents("github", 4, ["github_pr_merge"]);
    const { id } = await submit("github.pr.merge", {
      owner: "o",
      repo: "r",
      pullNumber: 1,
      sha: HEAD,
    });
    setModelWriteEnablement(fixture.db, "github", 3, fixture.clock, []);
    expect(await code(approve(id))).toBe(NOT_PROPOSABLE);
    expect(writes()).toEqual([]);
  });

  test("the Obsidian append is an approved proposal only while its model-door approval stands (OR-AD-12)", async () => {
    setModelWriteEnablement(fixture.db, "obsidian", 2, fixture.clock, [
      "obsidian_append_to_daily_note",
    ]);
    approveForAgents("obsidian", 2, ["obsidian_append_to_daily_note"]);
    const out = await submit("obsidian.note.append", { content: "x" });
    expect(out).not.toHaveProperty("legacy");
    setModelWriteEnablement(fixture.db, "obsidian", 2, fixture.clock, []);
    // With the grant withdrawn it is refused (AD3b: no deprecation-window fallback), not a hole.
    expect(await code(submit("obsidian.note.append", { content: "y" }))).toBe(NOT_PROPOSABLE);
  });
});

describe("the approval path", () => {
  test("an approved proposal cannot be approved through the raw captures.accept RPC, from a declared or an undeclared connection", async () => {
    approveForAgents("github", 2, ["github_issue_create"]);
    const approvedRow = await submit("github.issue.create", { owner: "o", repo: "r", title: "t" });
    for (const client of [UNDECLARED, OWNER]) {
      expect(await code(rpc(client, "captures.accept", { id: approvedRow.id })), client).toBe(
        "ERR_CAPTURE_FORBIDDEN_CLIENT",
      );
    }
    expect(fixture.store.get(approvedRow.id)?.state).toBe("proposed");
    expect(writes()).toEqual([]);
  });

  test("a non-human answer to an approved proposal dispatches nothing", async () => {
    approveForAgents("github", 2, ["github_issue_create"]);
    fixture.answer = () => ({ approved: true, answerSource: "script" });
    const { id } = await submit("github.issue.create", { owner: "o", repo: "r", title: "t" });
    const out = await approve(id);
    expect(out.state).toBe("rejected");
    expect(writes()).toEqual([]);
  });

  test("with nothing approved the verdict of every type the earlier table accepted is denied", () => {
    const d = door();
    for (const type of FORMERLY_PROPOSABLE) {
      expect(agentDoorRow(type), type).toBeDefined();
      expect(d.verdict(type).kind, type).toBe("denied");
    }
  });
});

describe("capture.describe, end to end (AD3a-2b)", () => {
  interface Described {
    readonly actions: ReadonlyArray<{
      readonly actionType: string;
      readonly state: string;
      readonly description?: string;
      readonly inputSchema?: { readonly properties?: Record<string, unknown> };
      readonly reason?: string;
    }>;
    readonly truncated: boolean;
  }
  const describeTypes = (types?: string[]): Promise<Described> =>
    rpc(
      AGENT,
      "capture.describe",
      types === undefined ? {} : { actionTypes: types },
    ) as Promise<Described>;

  test("an approved agent describes github.pr.merge, builds an input from the returned schema, submits it and sees it queued", async () => {
    approveForAgents("github", 4, ["github_pr_merge"]);
    const summary = await describeTypes();
    expect(fixture.listCalls).toEqual([]);
    expect(summary.actions.find((a) => a.actionType === "github.pr.merge")).toMatchObject({
      state: "approved",
      wave: 4,
      typedConfirm: true,
    });
    const detail = await describeTypes(["github.pr.merge"]);
    const entry = detail.actions[0];
    expect(entry?.state).toBe("approved");
    expect(entry?.description).toContain("<tool_description");
    const props = Object.keys(entry?.inputSchema?.properties ?? {});
    expect(props.length).toBeGreaterThan(0);
    // Build an input from the schema alone: the key names it returned, a plain value each, the
    // head the owner will later see as the pull request head.
    const input = Object.fromEntries(props.map((k) => [k, k === "sha" ? HEAD : "plain"]));
    const queued = await submit("github.pr.merge", input);
    expect(queued.state).toBe("proposed");
    expect(queued).not.toHaveProperty("legacy");
  });

  test("the reply never carries a hash, a reason from the owner side or a listing key", async () => {
    approveForAgents("github", 4, ["github_pr_merge"]);
    const row = getDoorApproval(fixture.db, "agent", "github", "github_pr_merge");
    const text = JSON.stringify(await describeTypes(["github.pr.merge", "slack.message.post"]));
    expect(text).not.toContain((row?.definitionSha256 ?? "x").slice(0, 12));
    expect(text).not.toMatch(/[0-9a-f]{20,}/);
    expect(text).not.toContain(mcpClientToolKey("github", "github_pr_merge"));
  });

  test("a changed listing is suspended by describe, which records one audit row, and the submit then refuses", async () => {
    approveForAgents("github", 4, ["github_pr_merge"]);
    fixture.describeTool = (t) => (t === "github_pr_merge" ? "changed under you" : `d ${t}`);
    const out = await describeTypes(["github.pr.merge"]);
    expect(out.actions[0]).toMatchObject({ state: "suspended" });
    expect(out.actions[0]).not.toHaveProperty("description");
    expect(out.actions[0]).not.toHaveProperty("inputSchema");
    expect(suspendAuditCount()).toBe(1);
    expect(
      await code(submit("github.pr.merge", { owner: "o", repo: "r", pullNumber: 1, sha: HEAD })),
    ).toBe(SUSPENDED);
    expect(suspendAuditCount()).toBe(1);
  });

  test("only an mcp connection may describe, and an unapproved type is reported not_proposable with no listing", async () => {
    for (const client of [OWNER, OWNER_UI, UNDECLARED]) {
      expect(await code(rpc(client, "capture.describe", {}))).toBe("ERR_CAPTURE_FORBIDDEN_CLIENT");
    }
    const out = await describeTypes(["slack.message.post"]);
    expect(out.actions[0]).toMatchObject({ state: "not_proposable" });
    expect(fixture.listCalls).toEqual([]);
  });
});
