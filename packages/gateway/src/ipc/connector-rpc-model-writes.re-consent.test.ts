import { describe, expect, test } from "bun:test";
import { toStandardSchema } from "@mastra/core/schema";
import {
  isObsidianWriteGrantApproved,
  setModelWriteEnablement,
} from "../connectors/connector-writes/enablement-store.ts";
import { CONNECTOR_WRITE_ROWS } from "../connectors/connector-writes/index.ts";
import { createModelWriteToolSource } from "../connectors/connector-writes/model-write-source.ts";
import { previewTemplateKeys } from "../connectors/connector-writes/types.ts";
import { mcpClientToolKey } from "../connectors/lazy-mesh/tool-map.ts";
import { NULL_EGRESS_SINK } from "../egress/egress-ledger.ts";
import { buildConnectorWriteAgentTools } from "../engine/connector-write-agent-tools.ts";
import { NO_POLICY_OVERLAY, ToolExecutor } from "../engine/executor.ts";
import { serviceOf } from "../engine/service-of.ts";
import type { EnforcedPolicy } from "../policy/policy-gate.ts";
import {
  OPEN,
  refusal,
  setupConnectorRpcModelWritesTests,
} from "./testing/connector-rpc-model-writes.test-helpers.ts";

const fixture = setupConnectorRpcModelWritesTests();
const { executor, call } = fixture;

describe("re-consent on the real B1 and B2 rows (V84; B1 and B2 Task 5)", () => {
  type Status = {
    services: Array<{ service: string; offerable: number; awaitingApproval: number }>;
  };
  /** The GitHub door tools once every wave-2 write is approved (B1, B2 and connectors 0.19.0). */
  const GITHUB_WAVE2_DOOR = [
    "github__github_issue_assignees_add",
    "github__github_issue_assignees_remove",
    "github__github_issue_comment_create",
    "github__github_issue_create",
    "github__github_issue_labels_add",
    "github__github_issue_labels_remove",
    "github__github_issue_state_set",
    "github__github_issue_update",
    "github__github_pr_review_create",
  ];
  const statusOf = async (service: string) => {
    const s = (await call("connector.writesStatus", {})) as Status;
    return s.services.find((x) => x.service === service);
  };

  /** The model door over the production source, with each real row listed by its template keys. */
  async function doorTools(): Promise<string[]> {
    const listing = (service: string): Record<string, unknown> => {
      const out: Record<string, unknown> = {};
      for (const r of CONNECTOR_WRITE_ROWS) {
        if (serviceOf(r.actionType) !== service || r.preview === undefined) continue;
        const properties: Record<string, Record<string, never>> = {};
        for (const k of previewTemplateKeys(r.preview)) properties[k] = {};
        out[mcpClientToolKey(service, r.toolId)] = {
          description: r.toolId,
          inputSchema: toStandardSchema({ type: "object", properties }),
        };
      }
      return out;
    };
    const src = createModelWriteToolSource({
      db: fixture.db,
      enforcedPolicy: () => OPEN as unknown as EnforcedPolicy,
      listServerTools: async (service) => listing(service),
      toolsEpoch: () => 0,
      warn: () => {},
    });
    const tools = await buildConnectorWriteAgentTools(
      src,
      () => ({ execute: async () => ({ status: "ok", result: {} }) }),
      (_s, _t, d) => d,
      new Set(),
    );
    return Object.keys(tools).sort((a, b) => a.localeCompare(b));
  }

  /** An executor that records the enable prompt's details (the payload it was shown). */
  function recordingExecutor(seen: Array<Record<string, unknown> | undefined>): ToolExecutor {
    return new ToolExecutor(
      {
        requestApproval: async (_p: string, details?: Record<string, unknown>) => {
          seen.push(details);
          return { approved: true, answerSource: "human" as const };
        },
      },
      fixture.localIndex,
      { dispatch: async () => ({}) },
      undefined,
      NULL_EGRESS_SINK,
      NO_POLICY_OVERLAY,
    );
  }

  const statesOf = (d: Record<string, unknown> | undefined): Record<string, string> => {
    const writes = (d?.["writes"] ?? []) as Array<{ toolId: string; state: string }>;
    return Object.fromEntries(writes.map((w) => [w.toolId, w.state]));
  };

  test("Slack: an opt-in from before B1 offers nothing until the owner re-approves the two posts", async () => {
    // Before B1 no Slack write was offerable, so the opt-in approved none (V84 approved set []).
    setModelWriteEnablement(fixture.db, "slack", 2, 1, []);
    expect(await statusOf("slack")).toMatchObject({ offerable: 0, awaitingApproval: 2 });
    expect((await doorTools()).filter((n) => n.startsWith("slack__"))).toEqual([]);
    const seen: Array<Record<string, unknown> | undefined> = [];
    await call(
      "connector.writesEnable",
      { service: "slack", wave: 2 },
      { exec: recordingExecutor(seen) },
    );
    expect(seen).toHaveLength(1);
    expect(statesOf(seen[0])).toEqual({
      slack_message_post: "newly_offerable",
      slack_message_post_dm: "newly_offerable",
    });
    expect(await statusOf("slack")).toMatchObject({ offerable: 2, awaitingApproval: 0 });
    expect((await doorTools()).filter((n) => n.startsWith("slack__"))).toEqual([
      "slack__slack_message_post",
      "slack__slack_message_post_dm",
    ]);
  });

  test("GitHub: an opt-in from before B1 offers nothing until the owner re-approves all nine wave-2 writes", async () => {
    setModelWriteEnablement(fixture.db, "github", 2, 1, []);
    expect(await statusOf("github")).toMatchObject({ offerable: 0, awaitingApproval: 9 });
    expect((await doorTools()).filter((n) => n.startsWith("github__"))).toEqual([]);
    const seen: Array<Record<string, unknown> | undefined> = [];
    await call(
      "connector.writesEnable",
      { service: "github", wave: 2 },
      { exec: recordingExecutor(seen) },
    );
    expect(statesOf(seen[0])).toEqual({
      github_issue_create: "newly_offerable",
      github_issue_comment_create: "newly_offerable",
      github_issue_labels_add: "newly_offerable",
      github_issue_assignees_add: "newly_offerable",
      github_issue_state_set: "newly_offerable",
      github_issue_labels_remove: "newly_offerable",
      github_issue_assignees_remove: "newly_offerable",
      github_issue_update: "newly_offerable",
      github_pr_review_create: "newly_offerable",
    });
    expect(await statusOf("github")).toMatchObject({ offerable: 9, awaitingApproval: 0 });
    expect((await doorTools()).filter((n) => n.startsWith("github__"))).toEqual(GITHUB_WAVE2_DOOR);
  });

  test("GitHub: a B1 opt-in (the comment approved) keeps the comment and offers none of the four issue writes until re-approved (B2)", async () => {
    setModelWriteEnablement(fixture.db, "github", 2, 1, ["github_issue_comment_create"]);
    expect(await statusOf("github")).toMatchObject({ offerable: 1, awaitingApproval: 8 });
    expect((await doorTools()).filter((n) => n.startsWith("github__"))).toEqual([
      "github__github_issue_comment_create",
    ]);
    const seen: Array<Record<string, unknown> | undefined> = [];
    await call(
      "connector.writesEnable",
      { service: "github", wave: 2 },
      { exec: recordingExecutor(seen) },
    );
    expect(seen).toHaveLength(1);
    expect(statesOf(seen[0])).toEqual({
      github_issue_create: "newly_offerable",
      github_issue_comment_create: "already_approved",
      github_issue_labels_add: "newly_offerable",
      github_issue_assignees_add: "newly_offerable",
      github_issue_state_set: "newly_offerable",
      github_issue_labels_remove: "newly_offerable",
      github_issue_assignees_remove: "newly_offerable",
      github_issue_update: "newly_offerable",
      github_pr_review_create: "newly_offerable",
    });
    expect(await statusOf("github")).toMatchObject({ offerable: 9, awaitingApproval: 0 });
    expect((await doorTools()).filter((n) => n.startsWith("github__"))).toEqual(GITHUB_WAVE2_DOOR);
  });

  test("Jira: a B1 opt-in (the comment approved) has three issue writes awaiting approval (B2)", async () => {
    setModelWriteEnablement(fixture.db, "jira", 2, 1, ["jira_comment_add"]);
    expect(await statusOf("jira")).toMatchObject({ offerable: 1, awaitingApproval: 4 });
    expect((await doorTools()).filter((n) => n.startsWith("jira__"))).toEqual([
      "jira__jira_comment_add",
    ]);
    const seen: Array<Record<string, unknown> | undefined> = [];
    await call(
      "connector.writesEnable",
      { service: "jira", wave: 2 },
      { exec: recordingExecutor(seen) },
    );
    expect(statesOf(seen[0])).toEqual({
      jira_issue_create: "newly_offerable",
      jira_issue_update: "newly_offerable",
      jira_comment_add: "already_approved",
      jira_issue_transition: "newly_offerable",
      jira_issue_assign: "newly_offerable",
    });
    expect(await statusOf("jira")).toMatchObject({ offerable: 5, awaitingApproval: 0 });
    expect((await doorTools()).filter((n) => n.startsWith("jira__"))).toEqual([
      "jira__jira_comment_add",
      "jira__jira_issue_assign",
      "jira__jira_issue_create",
      "jira__jira_issue_transition",
      "jira__jira_issue_update",
    ]);
  });

  test("Notion: a B1 opt-in (the comment approved) has the three page writes awaiting approval (B3)", async () => {
    setModelWriteEnablement(fixture.db, "notion", 2, 1, ["notion_comment_create"]);
    expect(await statusOf("notion")).toMatchObject({ offerable: 1, awaitingApproval: 3 });
    expect((await doorTools()).filter((n) => n.startsWith("notion__"))).toEqual([
      "notion__notion_comment_create",
    ]);
    const seen: Array<Record<string, unknown> | undefined> = [];
    await call(
      "connector.writesEnable",
      { service: "notion", wave: 2 },
      { exec: recordingExecutor(seen) },
    );
    expect(seen).toHaveLength(1);
    expect(statesOf(seen[0])).toEqual({
      notion_page_create: "newly_offerable",
      notion_page_update: "newly_offerable",
      notion_block_append: "newly_offerable",
      notion_comment_create: "already_approved",
    });
    expect(await statusOf("notion")).toMatchObject({ offerable: 4, awaitingApproval: 0 });
    expect((await doorTools()).filter((n) => n.startsWith("notion__"))).toEqual([
      "notion__notion_block_append",
      "notion__notion_comment_create",
      "notion__notion_page_create",
      "notion__notion_page_update",
    ]);
  });

  test("Confluence: a B1 opt-in (the comment approved) has the three page writes awaiting approval (B3)", async () => {
    setModelWriteEnablement(fixture.db, "confluence", 2, 1, ["confluence_comment_add"]);
    expect(await statusOf("confluence")).toMatchObject({ offerable: 1, awaitingApproval: 3 });
    const seen: Array<Record<string, unknown> | undefined> = [];
    await call(
      "connector.writesEnable",
      { service: "confluence", wave: 2 },
      { exec: recordingExecutor(seen) },
    );
    expect(statesOf(seen[0])).toEqual({
      confluence_page_create: "newly_offerable",
      confluence_page_update: "newly_offerable",
      confluence_comment_add: "already_approved",
      confluence_page_append: "newly_offerable",
    });
    expect(await statusOf("confluence")).toMatchObject({ offerable: 4, awaitingApproval: 0 });
    expect((await doorTools()).filter((n) => n.startsWith("confluence__"))).toEqual([
      "confluence__confluence_comment_add",
      "confluence__confluence_page_append",
      "confluence__confluence_page_create",
      "confluence__confluence_page_update",
    ]);
  });

  test("Gmail, Outlook and Apple enabled before B3: the draft (and, since B4a, the calendar create) await approval, nothing is offered", async () => {
    for (const [service, awaiting] of [
      ["gmail", 1],
      ["outlook", 2],
      ["apple", 2],
    ] as const) {
      setModelWriteEnablement(fixture.db, service, 2, 1, []);
      expect(await statusOf(service), service).toMatchObject({
        offerable: 0,
        awaitingApproval: awaiting,
      });
      expect(
        (await doorTools()).filter((n) => n.startsWith(`${service}__`)),
        service,
      ).toEqual([]);
    }
  });

  for (const [service, draft, calendar] of [
    ["outlook", "outlook_draft_create", "outlook_calendar_create"],
    ["apple", "apple_mail_draft_create", "apple_calendar_event_create"],
  ] as const) {
    test(`B4a: a ${service} opt-in approved at B3 (the draft) has the calendar create awaiting approval`, async () => {
      setModelWriteEnablement(fixture.db, service, 2, 1, [draft]);
      expect(await statusOf(service)).toMatchObject({ offerable: 1, awaitingApproval: 1 });
      expect((await doorTools()).filter((n) => n.startsWith(`${service}__`))).toEqual([
        `${service}__${draft}`,
      ]);
      const seen: Array<Record<string, unknown> | undefined> = [];
      await call("connector.writesEnable", { service, wave: 2 }, { exec: recordingExecutor(seen) });
      expect(seen).toHaveLength(1);
      expect(statesOf(seen[0])).toEqual({
        [draft]: "already_approved",
        [calendar]: "newly_offerable",
      });
      expect(await statusOf(service)).toMatchObject({ offerable: 2, awaitingApproval: 0 });
      expect((await doorTools()).filter((n) => n.startsWith(`${service}__`))).toEqual(
        [`${service}__${calendar}`, `${service}__${draft}`].sort((a, b) => a.localeCompare(b)),
      );
    });
  }

  test("B4a: a google_drive opt-in made earlier approved nothing offerable; the file create awaits approval", async () => {
    setModelWriteEnablement(fixture.db, "google_drive", 2, 1, []);
    expect(await statusOf("google_drive")).toMatchObject({ offerable: 0, awaitingApproval: 1 });
    expect((await doorTools()).filter((n) => n.startsWith("google_drive__"))).toEqual([]);
    const seen: Array<Record<string, unknown> | undefined> = [];
    await call(
      "connector.writesEnable",
      { service: "google_drive", wave: 2 },
      { exec: recordingExecutor(seen) },
    );
    expect(statesOf(seen[0])).toEqual({ gdrive_file_create: "newly_offerable" });
    expect(await statusOf("google_drive")).toMatchObject({ offerable: 1, awaitingApproval: 0 });
    expect((await doorTools()).filter((n) => n.startsWith("google_drive__"))).toEqual([
      "google_drive__gdrive_file_create",
    ]);
  });

  test("B4b: an obsidian opt-in from before B4b offers nothing and grants no write; a REAL approved enable turns both on", async () => {
    setModelWriteEnablement(fixture.db, "obsidian", 2, 1, []);
    expect(await statusOf("obsidian")).toMatchObject({ offerable: 0, awaitingApproval: 1 });
    expect((await doorTools()).filter((n) => n.startsWith("obsidian__"))).toEqual([]);
    expect(isObsidianWriteGrantApproved(fixture.db)).toBe(false);
    const seen: Array<Record<string, unknown> | undefined> = [];
    // The real handler over the real rows (no `rows` seam): the approval the owner gives.
    await call(
      "connector.writesEnable",
      { service: "obsidian", wave: 2 },
      { exec: recordingExecutor(seen) },
    );
    expect(statesOf(seen[0])).toEqual({ obsidian_append_to_daily_note: "newly_offerable" });
    expect(await statusOf("obsidian")).toMatchObject({ offerable: 1, awaitingApproval: 0 });
    expect((await doorTools()).filter((n) => n.startsWith("obsidian__"))).toEqual([
      "obsidian__obsidian_append_to_daily_note",
    ]);
    // Review finding 7: the Obsidian spawn's accessor is now true; a declined re-enable keeps it, a disable clears it.
    expect(isObsidianWriteGrantApproved(fixture.db)).toBe(true);
    await refusal(
      call("connector.writesEnable", { service: "obsidian", wave: 2 }, { exec: executor(false) }),
    );
    expect(isObsidianWriteGrantApproved(fixture.db)).toBe(true);
    await call("connector.writesDisable", { service: "obsidian" });
    expect(isObsidianWriteGrantApproved(fixture.db)).toBe(false);
  });
});
