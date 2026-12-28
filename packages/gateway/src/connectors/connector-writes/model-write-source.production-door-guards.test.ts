import { describe, expect, test } from "bun:test";
import { makeEgressSink } from "../../egress/egress-ledger.ts";
import { createBeforeStateRunner, isBeforeReadActionType } from "../../engine/before-state.ts";
import { NO_POLICY_OVERLAY, ToolExecutor } from "../../engine/executor.ts";
import { serviceOf } from "../../engine/service-of.ts";
import type {
  AuditSink,
  ConnectorDispatcher,
  ConsentChannel,
  PlannedAction,
} from "../../engine/types.ts";
import { mcpClientToolKey } from "../lazy-mesh/tool-map.ts";
import {
  REMOTE_CONTENT_ALLOWED_CASES,
  REMOTE_CONTENT_REFUSED_CASES,
} from "../testing/remote-content-fixtures.ts";
import { CONNECTOR_WRITE_ROWS } from "./index.ts";
import { isModelOfferableRow } from "./model-offerable.ts";
import {
  KNOWLEDGE_BASE_CHILD_REFUSAL,
  LINEAR_ASSIGNEE_REFUSAL,
  REMOTE_CONTENT_REFUSAL,
  type TribalKbConfig,
} from "./model-write-refusals.ts";
import { BOUND, setupModelWriteSourceTests } from "./testing/model-write-source.test-helpers.ts";

const fixture = setupModelWriteSourceTests();
const { realDoor } = fixture;

describe("B2: the Linear assignee guard through the production door executor (OR-B2-3)", () => {
  const LINEAR_ID = "8f2b0a1c-0000-4000-8000-000000000001";
  const reply = (assignee: unknown) => ({
    content: [
      {
        type: "text",
        text: JSON.stringify({ issue: { id: LINEAR_ID, title: "Flaky test", assignee } }),
      },
    ],
  });

  /** The door's real executor shape: a before-state runner over the production rows. */
  function doorExecutor(readReply: unknown, approve: boolean) {
    const prompts: string[] = [];
    const dispatched: PlannedAction[] = [];
    const consent: ConsentChannel = {
      requestApproval: async (prompt) => {
        prompts.push(prompt);
        return { approved: approve, answerSource: "human" as const };
      },
    };
    const audit: AuditSink = { recordAudit: () => {} };
    const connectors: ConnectorDispatcher = {
      dispatch: async (a) => {
        dispatched.push(a);
        return isBeforeReadActionType(a.type) ? readReply : { updated: true };
      },
    };
    const exec = new ToolExecutor(
      consent,
      audit,
      connectors,
      undefined,
      makeEgressSink(fixture.db),
      NO_POLICY_OVERLAY,
      undefined,
      { beforeState: createBeforeStateRunner() },
    );
    const egress = () =>
      (
        fixture.db
          .query("SELECT method, result_status FROM egress_ledger ORDER BY id")
          .all() as Array<{
          method: string;
          result_status: string;
        }>
      ).map((r) => [r.method, r.result_status]);
    return { exec, prompts, dispatched, egress };
  }

  const write = { issueId: LINEAR_ID, assigneeId: "user-1" };

  test("assigned: refused with the fixed text, no prompt, no write dispatched, the write's egress row blocked", async () => {
    const h = doorExecutor(reply({ id: "u", displayName: "Carol" }), true);
    const door = await realDoor(() => BOUND, undefined, h.exec);
    expect(await door.call("linear__linear_issue_update", write)).toEqual({
      refused: LINEAR_ASSIGNEE_REFUSAL,
    });
    expect(h.prompts).toEqual([]);
    expect(h.dispatched.map((a) => a.type)).toEqual(["linear.before.read"]);
    expect(h.egress()).toEqual([
      ["linear.before.read", "authorized"],
      ["linear.issue.update", "blocked"],
    ]);
  });

  test("unassigned (assignee: null): the prompt, and on approval one write dispatch", async () => {
    const h = doorExecutor(reply(null), true);
    const door = await realDoor(() => BOUND, undefined, h.exec);
    expect(await door.call("linear__linear_issue_update", write)).toEqual({ updated: true });
    expect(h.prompts).toHaveLength(1);
    expect(h.prompts[0]).toContain("Assignee: (none)");
    expect(h.dispatched.map((a) => a.type)).toEqual(["linear.before.read", "linear.issue.update"]);
    expect(h.egress()).toEqual([
      ["linear.before.read", "authorized"],
      ["linear.issue.update", "authorized"],
    ]);
  });

  test("an update without assigneeId is never refused by the guard, even on an assigned issue", async () => {
    const h = doorExecutor(reply({ id: "u", displayName: "Carol" }), true);
    const door = await realDoor(() => BOUND, undefined, h.exec);
    expect(
      await door.call("linear__linear_issue_update", { issueId: LINEAR_ID, title: "x" }),
    ).toEqual({ updated: true });
    expect(h.prompts).toHaveLength(1);
  });
});

describe("B3: the KB-child guard through the production door executor (OR-B3-3)", () => {
  const KB_CFG: TribalKbConfig = {
    notion: { databaseId: "0123abcd0123abcd0123abcd0123abcd" },
    confluence: { spaceKey: "KB", parentPageId: "4242" },
  };
  const pageReply = (parent: unknown) => ({
    content: [
      {
        type: "text",
        text: JSON.stringify({
          page: { parent, properties: { Name: { type: "title", title: [{ plain_text: "Doc" }] } } },
          blockChildren: { results: [], has_more: false },
        }),
      },
    ],
  });

  /** The door's real executor: the production rows, the runner fed the KB config. */
  function doorExecutor(readReply: unknown, kb: TribalKbConfig | undefined) {
    const prompts: string[] = [];
    const dispatched: PlannedAction[] = [];
    const consent: ConsentChannel = {
      requestApproval: async (prompt) => {
        prompts.push(prompt);
        return { approved: true, answerSource: "human" as const };
      },
    };
    const audit: AuditSink = { recordAudit: () => {} };
    const connectors: ConnectorDispatcher = {
      dispatch: async (a) => {
        dispatched.push(a);
        return isBeforeReadActionType(a.type) ? readReply : { updated: true };
      },
    };
    const exec = new ToolExecutor(
      consent,
      audit,
      connectors,
      undefined,
      makeEgressSink(fixture.db),
      NO_POLICY_OVERLAY,
      undefined,
      { beforeState: createBeforeStateRunner({ guardContext: () => ({ kb }) }) },
    );
    const egress = () =>
      (
        fixture.db
          .query("SELECT method, result_status FROM egress_ledger ORDER BY id")
          .all() as Array<{
          method: string;
          result_status: string;
        }>
      ).map((r) => [r.method, r.result_status]);
    return { exec, prompts, dispatched, egress };
  }

  const write = { pageId: "ffffffffffffffffffffffffffffffff", propertiesJson: "{}" };

  test("a page in the KB database: refused with the fixed text, no prompt, no write, the write's egress row blocked", async () => {
    const h = doorExecutor(
      pageReply({ type: "database_id", database_id: "0123ABCD-0123-abcd-0123-abcd0123abcd" }),
      KB_CFG,
    );
    const door = await realDoor(() => BOUND, KB_CFG, h.exec);
    expect(await door.call("notion__notion_page_update", write)).toEqual({
      refused: KNOWLEDGE_BASE_CHILD_REFUSAL,
    });
    expect(h.prompts).toEqual([]);
    expect(h.dispatched.map((a) => a.type)).toEqual(["notion.before.read"]);
    expect(h.egress()).toEqual([
      ["notion.before.read", "authorized"],
      ["notion.page.update", "blocked"],
    ]);
  });

  test("a page outside the KB: the prompt, and on approval one write dispatch", async () => {
    const h = doorExecutor(pageReply({ type: "page_id", page_id: "p" }), KB_CFG);
    const door = await realDoor(() => BOUND, KB_CFG, h.exec);
    expect(await door.call("notion__notion_page_update", write)).toEqual({ updated: true });
    expect(h.prompts).toHaveLength(1);
    expect(h.prompts[0]).toContain("Title: Doc");
    expect(h.dispatched.map((a) => a.type)).toEqual(["notion.before.read", "notion.page.update"]);
  });

  test("no Notion KB: never refused by the guard, even for a page in a database", async () => {
    const h = doorExecutor(
      pageReply({ type: "database_id", database_id: "0123abcd0123abcd0123abcd0123abcd" }),
      undefined,
    );
    const door = await realDoor(() => BOUND, undefined, h.exec);
    expect(await door.call("notion__notion_page_update", write)).toEqual({ updated: true });
    expect(h.prompts).toHaveLength(1);
  });
});

// ---- B3r: remote content on the real rows through the real door (plan Task 5) ---------------

describe("B3r: remote content is refused on the real rows through the real door", () => {
  /** The production executor with a recording consent channel and dispatcher. */
  function doorExecutor() {
    const prompts: string[] = [];
    const dispatched: PlannedAction[] = [];
    const consent: ConsentChannel = {
      requestApproval: async (prompt) => {
        prompts.push(prompt);
        return { approved: true, answerSource: "human" as const };
      },
    };
    const audit: AuditSink = { recordAudit: () => {} };
    const connectors: ConnectorDispatcher = {
      dispatch: async (a) => {
        dispatched.push(a);
        return { ok: true };
      },
    };
    const exec = new ToolExecutor(
      consent,
      audit,
      connectors,
      undefined,
      makeEgressSink(fixture.db),
      NO_POLICY_OVERLAY,
      undefined,
      { beforeState: createBeforeStateRunner({ guardContext: () => ({ kb: undefined }) }) },
    );
    const egress = () => fixture.db.query("SELECT method FROM egress_ledger").values(); // asserted empty
    return { exec, prompts, dispatched, egress };
  }

  /** The door's fixtures for rows the model is offered (`outlook_mail_send` never is, OR-B3w-1). */
  const offeredToModel = (c: { readonly toolId: string }): boolean =>
    CONNECTOR_WRITE_ROWS.some((r) => r.toolId === c.toolId && isModelOfferableRow(r));

  const nameOf = (toolId: string): string => {
    const r = CONNECTOR_WRITE_ROWS.find((x) => x.toolId === toolId);
    if (r === undefined) throw new Error(toolId);
    return `${serviceOf(r.actionType)}__${toolId}`;
  };

  const REPRESENTATIVE: ReadonlyArray<readonly [string, Record<string, unknown>]> = [
    [
      "outlook_draft_create",
      {
        to: "a@x.com",
        subject: "S",
        body: "<p>hi<img src=https://h/p.gif></p>",
        contentType: "html",
      },
    ],
    [
      "notion_block_append",
      {
        parentBlockId: "ffff",
        childrenJson:
          '[{"toggle":{"rich_text":[],"children":[{"bulleted_list_item":{"rich_text":[],"children":[{"type":"embed","embed":{"url":"https://h"}}]}}]}}]',
      },
    ],
    [
      "gdrive_file_create",
      {
        name: "x.svg",
        mimeType: "image/svg+xml",
        content: '<svg><image href="https://h/x.png"/></svg>',
      },
    ],
    [
      "gdrive_file_create",
      { name: "report.html", mimeType: "text/plain", content: "<img src=//h>" },
    ],
    ["obsidian_append_to_daily_note", { vault_id: "Work", content: "![](https://h/p.gif)" }],
    // B3w: the comment row HAS a before reader, which must not run.
    [
      "github_issue_comment_create",
      { owner: "o", repo: "r", issueNumber: 1, body: "![](https://h/p.gif)" },
    ],
    [
      "teams_message_post",
      {
        teamId: "t",
        channelId: "19:other@thread.tacv2",
        contentType: "html",
        body: `<img src="https://h/p.gif">`,
      },
    ],
    ["gitlab_mr_note_create", { projectPath: "g/r", mergeRequestIid: 9, body: "<img src=//h>" }],
    ["linear_comment_create", { issueId: "i", body: "![x](https://h)" }],
    [
      "confluence_page_append",
      { pageId: "123", storageHtml: '<ac:image><ri:url ri:value="https://h/x.png"/></ac:image>' },
    ],
  ];

  test.each(REPRESENTATIVE.map(([id, input]) => [id, input] as const))(
    "%s: refused with the fixed text; no before-read, no prompt, no dispatch, no egress row",
    async (toolId, input) => {
      const h = doorExecutor();
      const door = await realDoor(() => BOUND, undefined, h.exec);
      expect(await door.call(nameOf(toolId), input)).toEqual({ refused: REMOTE_CONTENT_REFUSAL });
      expect(h.prompts).toEqual([]);
      expect(h.dispatched).toEqual([]);
      expect(h.egress()).toEqual([]);
    },
  );

  test("every bypass form of both reviews is refused at the model door; nothing is executed", async () => {
    // Wave 3: the C2 pull request and merge request rows are wave 3.
    const door = await realDoor(() => BOUND, undefined, undefined, 3);
    for (const c of REMOTE_CONTENT_REFUSED_CASES.filter(offeredToModel)) {
      expect(await door.call(nameOf(c.toolId), { ...c.input }), c.label).toEqual({
        refused: REMOTE_CONTENT_REFUSAL,
      });
    }
    expect(door.executed).toEqual([]);
  });

  test("every allowed form reaches the executor unchanged", async () => {
    const door = await realDoor(() => BOUND, undefined, undefined, 3);
    for (const c of REMOTE_CONTENT_ALLOWED_CASES.filter(offeredToModel)) {
      const before = door.executed.length;
      expect(await door.call(nameOf(c.toolId), { ...c.input }), c.label).toEqual({ sent: true });
      expect(door.executed.length, c.label).toBe(before + 1);
      expect(door.executed.at(-1)?.payload, c.label).toEqual({
        mcpToolId: mcpClientToolKey(serviceOf(door.executed.at(-1)?.type ?? ""), c.toolId),
        input: c.input,
      });
    }
  });
});
