import { describe, expect, test } from "bun:test";
import { NULL_EGRESS_SINK } from "../egress/egress-ledger.ts";
import { ToolExecutor } from "./index.ts";
import { createMocks } from "./testing/engine.test-helpers.ts";

function hitlNotionRejectPayload(
  notionAction:
    | "notion.page.create"
    | "notion.page.update"
    | "notion.block.append"
    | "notion.comment.create",
): Record<string, unknown> {
  if (notionAction === "notion.page.create") {
    return {
      mcpToolId: "notion_notion_page_create",
      input: { parentPageId: "p1", title: "t" },
    };
  }
  if (notionAction === "notion.page.update") {
    return {
      mcpToolId: "notion_notion_page_update",
      input: { pageId: "p1", propertiesJson: "{}" },
    };
  }
  if (notionAction === "notion.block.append") {
    return {
      mcpToolId: "notion_notion_block_append",
      input: { parentBlockId: "b1", childrenJson: "[]" },
    };
  }
  return {
    mcpToolId: "notion_notion_comment_create",
    input: { pageId: "p1", text: "c" },
  };
}

function hitlEmailRejectPayload(
  emailAction: "email.send" | "email.draft.send" | "email.draft.create",
): Record<string, unknown> {
  if (emailAction === "email.send") {
    return {
      mcpToolId: "gmail_gmail_message_send",
      input: { to: "a@b.com", subject: "s", body: "x" },
    };
  }
  if (emailAction === "email.draft.send") {
    return { mcpToolId: "gmail_gmail_draft_send", input: { draftId: "d1" } };
  }
  return {
    mcpToolId: "gmail_gmail_draft_create",
    input: { to: "a@b.com", subject: "s", body: "x" },
  };
}

function hitlJiraRejectPayload(
  jiraAction: "jira.issue.create" | "jira.issue.update" | "jira.comment.add",
): Record<string, unknown> {
  if (jiraAction === "jira.issue.create") {
    return {
      mcpToolId: "jira_jira_issue_create",
      input: { projectKey: "NIM", summary: "x" },
    };
  }
  if (jiraAction === "jira.issue.update") {
    return {
      mcpToolId: "jira_jira_issue_update",
      input: { issueKey: "NIM-1", summary: "y" },
    };
  }
  return {
    mcpToolId: "jira_jira_comment_add",
    input: { issueKey: "NIM-1", body: "c" },
  };
}

function hitlTeamsRejectPayload(
  teamsAction: "teams.message.post" | "teams.message.postChat",
): Record<string, unknown> {
  if (teamsAction === "teams.message.post") {
    return {
      mcpToolId: "teams_teams_message_post",
      input: { teamId: "t1", channelId: "c1", body: "hi" },
    };
  }
  return {
    mcpToolId: "teams_teams_message_post_chat",
    input: { chatId: "ch1", body: "hi" },
  };
}

function hitlLinearRejectPayload(
  linearAction: "linear.issue.create" | "linear.issue.update" | "linear.comment.create",
): Record<string, unknown> {
  if (linearAction === "linear.issue.create") {
    return {
      mcpToolId: "linear_linear_issue_create",
      input: { teamId: "t1", title: "x" },
    };
  }
  if (linearAction === "linear.issue.update") {
    return {
      mcpToolId: "linear_linear_issue_update",
      input: { issueId: "i1", title: "y" },
    };
  }
  return {
    mcpToolId: "linear_linear_comment_create",
    input: { issueId: "i1", body: "c" },
  };
}

type ConfluenceHitlRejectAction =
  | "confluence.page.create"
  | "confluence.page.update"
  | "confluence.comment.add";

function hitlConfluenceRejectPayload(
  confluenceAction: ConfluenceHitlRejectAction,
): Record<string, unknown> {
  if (confluenceAction === "confluence.page.create") {
    return {
      mcpToolId: "confluence_confluence_page_create",
      input: { spaceKey: "S", title: "t", storageHtml: "<p>x</p>" },
    };
  }
  if (confluenceAction === "confluence.page.update") {
    return {
      mcpToolId: "confluence_confluence_page_update",
      input: {
        pageId: "1",
        versionNumber: 1,
        title: "t",
        storageHtml: "<p>y</p>",
      },
    };
  }
  return {
    mcpToolId: "confluence_confluence_comment_add",
    input: { pageId: "1", storageHtml: "<p>c</p>" },
  };
}

describe("ToolExecutor — rejected consent (email)", () => {
  for (const emailAction of ["email.send", "email.draft.send", "email.draft.create"] as const) {
    test(`rejected consent for ${emailAction} does not call the connector; audit rejected`, async () => {
      const m = createMocks(true);
      m.approveNext = false;
      const exec = new ToolExecutor(m.consent, m.audit, m.connectors, undefined, NULL_EGRESS_SINK);
      const payload = hitlEmailRejectPayload(emailAction);
      const out = await exec.execute({ type: emailAction, payload });
      expect(out.status).toBe("rejected");
      expect(m.dispatchCalls).toHaveLength(0);
      expect(m.auditCalls).toHaveLength(1);
      expect(m.auditCalls[0]?.hitlStatus).toBe("rejected");
      expect(m.auditCalls[0]?.actionType).toBe(emailAction);
    });
  }
});

describe("ToolExecutor — rejected consent (slack)", () => {
  test("rejected consent for slack.message.post does not call the connector; audit rejected", async () => {
    const m = createMocks(true);
    m.approveNext = false;
    const exec = new ToolExecutor(m.consent, m.audit, m.connectors, undefined, NULL_EGRESS_SINK);
    const out = await exec.execute({
      type: "slack.message.post",
      payload: {
        mcpToolId: "slack_slack_message_post",
        input: { channel: "C0123", text: "hi" },
      },
    });
    expect(out.status).toBe("rejected");
    expect(m.dispatchCalls).toHaveLength(0);
    expect(m.auditCalls).toHaveLength(1);
    expect(m.auditCalls[0]?.hitlStatus).toBe("rejected");
    expect(m.auditCalls[0]?.actionType).toBe("slack.message.post");
  });
});

describe("ToolExecutor — rejected consent (teams)", () => {
  for (const teamsAction of ["teams.message.post", "teams.message.postChat"] as const) {
    test(`rejected consent for ${teamsAction} does not call the connector; audit rejected`, async () => {
      const m = createMocks(true);
      m.approveNext = false;
      const exec = new ToolExecutor(m.consent, m.audit, m.connectors, undefined, NULL_EGRESS_SINK);
      const payload = hitlTeamsRejectPayload(teamsAction);
      const out = await exec.execute({ type: teamsAction, payload });
      expect(out.status).toBe("rejected");
      expect(m.dispatchCalls).toHaveLength(0);
      expect(m.auditCalls).toHaveLength(1);
      expect(m.auditCalls[0]?.hitlStatus).toBe("rejected");
      expect(m.auditCalls[0]?.actionType).toBe(teamsAction);
    });
  }
});

describe("ToolExecutor — rejected consent (linear)", () => {
  for (const linearAction of [
    "linear.issue.create",
    "linear.issue.update",
    "linear.comment.create",
  ] as const) {
    test(`rejected consent for ${linearAction} does not call the connector; audit rejected`, async () => {
      const m = createMocks(true);
      m.approveNext = false;
      const exec = new ToolExecutor(m.consent, m.audit, m.connectors, undefined, NULL_EGRESS_SINK);
      const payload = hitlLinearRejectPayload(linearAction);
      const out = await exec.execute({ type: linearAction, payload });
      expect(out.status).toBe("rejected");
      expect(m.dispatchCalls).toHaveLength(0);
      expect(m.auditCalls).toHaveLength(1);
      expect(m.auditCalls[0]?.hitlStatus).toBe("rejected");
      expect(m.auditCalls[0]?.actionType).toBe(linearAction);
    });
  }
});

describe("ToolExecutor — rejected consent (jira)", () => {
  for (const jiraAction of [
    "jira.issue.create",
    "jira.issue.update",
    "jira.comment.add",
  ] as const) {
    test(`rejected consent for ${jiraAction} does not call the connector; audit rejected`, async () => {
      const m = createMocks(true);
      m.approveNext = false;
      const exec = new ToolExecutor(m.consent, m.audit, m.connectors, undefined, NULL_EGRESS_SINK);
      const payload = hitlJiraRejectPayload(jiraAction);
      const out = await exec.execute({ type: jiraAction, payload });
      expect(out.status).toBe("rejected");
      expect(m.dispatchCalls).toHaveLength(0);
      expect(m.auditCalls).toHaveLength(1);
      expect(m.auditCalls[0]?.hitlStatus).toBe("rejected");
      expect(m.auditCalls[0]?.actionType).toBe(jiraAction);
    });
  }
});

describe("ToolExecutor — rejected consent (notion)", () => {
  for (const notionAction of [
    "notion.page.create",
    "notion.page.update",
    "notion.block.append",
    "notion.comment.create",
  ] as const) {
    test(`rejected consent for ${notionAction} does not call the connector; audit rejected`, async () => {
      const m = createMocks(true);
      m.approveNext = false;
      const exec = new ToolExecutor(m.consent, m.audit, m.connectors, undefined, NULL_EGRESS_SINK);
      const payload = hitlNotionRejectPayload(notionAction);
      const out = await exec.execute({ type: notionAction, payload });
      expect(out.status).toBe("rejected");
      expect(m.dispatchCalls).toHaveLength(0);
      expect(m.auditCalls).toHaveLength(1);
      expect(m.auditCalls[0]?.hitlStatus).toBe("rejected");
      expect(m.auditCalls[0]?.actionType).toBe(notionAction);
    });
  }
});

describe("ToolExecutor — rejected consent (confluence)", () => {
  for (const confluenceAction of [
    "confluence.page.create",
    "confluence.page.update",
    "confluence.comment.add",
  ] as const) {
    test(`rejected consent for ${confluenceAction} does not call the connector; audit rejected`, async () => {
      const m = createMocks(true);
      m.approveNext = false;
      const exec = new ToolExecutor(m.consent, m.audit, m.connectors, undefined, NULL_EGRESS_SINK);
      const payload = hitlConfluenceRejectPayload(confluenceAction);
      const out = await exec.execute({ type: confluenceAction, payload });
      expect(out.status).toBe("rejected");
      expect(m.dispatchCalls).toHaveLength(0);
      expect(m.auditCalls).toHaveLength(1);
      expect(m.auditCalls[0]?.hitlStatus).toBe("rejected");
      expect(m.auditCalls[0]?.actionType).toBe(confluenceAction);
    });
  }
});
