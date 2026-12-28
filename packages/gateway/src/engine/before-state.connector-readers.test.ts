import { describe, expect, test } from "bun:test";
import { CONNECTOR_WRITE_ROWS } from "../connectors/connector-writes/index.ts";
import { createBeforeStateRunner } from "./before-state.ts";
import { deferred, fakeClock, mcpReply, opsByTool } from "./testing/before-state.test-helpers.ts";
import type { PlannedAction } from "./types.ts";

describe("the real jira_issue_transition reader (OR-B2-1)", () => {
  test("two jira.before.read actions gated in order: the transitions list, then the issue", async () => {
    const gated: PlannedAction[] = [];
    const out = await createBeforeStateRunner({ rows: CONNECTOR_WRITE_ROWS }).read(
      {
        type: "jira.issue.transition",
        origin: "model",
        payload: {
          mcpToolId: "jira_jira_issue_transition",
          input: { issueKey: "NIM-1", transitionId: "31" },
        },
      },
      opsByTool(
        {
          jira_jira_issue_transitions_list: mcpReply({
            transitions: [{ id: "31", name: "Done", to: { name: "Done" } }],
          }),
          jira_jira_issue_get: mcpReply({ fields: { status: { name: "In Progress" } } }),
        },
        gated,
      ),
    );
    expect(gated.map((a) => [a.type, a.payload?.["mcpToolId"]])).toEqual([
      ["jira.before.read", "jira_jira_issue_transitions_list"],
      ["jira.before.read", "jira_jira_issue_get"],
    ]);
    expect(out).toEqual({
      status: "ok",
      fields: [
        { label: "From", value: "In Progress" },
        { label: "Transition", value: "Done" },
        { label: "To", value: "Done" },
      ],
    });
  });
});

// ---- B3: the real confluence_page_append reader (plan R3, Task 2) -------------------------------

function confluenceAppend(): PlannedAction {
  return {
    type: "confluence.page.append",
    origin: "model",
    payload: {
      mcpToolId: "confluence_confluence_page_append",
      input: { pageId: "123", storageHtml: "<p>new</p>" },
    },
  };
}

const CONFLUENCE_PAGE = {
  title: "Runbook",
  space: { key: "ENG" },
  version: { number: 7 },
  body: { storage: { value: "<p>old</p>" } },
};

describe("the real confluence_page_append reader (B3)", () => {
  // No KB configured, so the KB-child guard does not apply here (its own block is below).
  const NO_KB = () => ({ kb: undefined });
  const runner = () => createBeforeStateRunner({ rows: CONNECTOR_WRITE_ROWS, guardContext: NO_KB });

  test("one confluence.before.read gated, keyed confluence_confluence_page_get, with the page id only", async () => {
    const gated: PlannedAction[] = [];
    const out = await runner().read(
      confluenceAppend(),
      opsByTool({ confluence_confluence_page_get: mcpReply(CONFLUENCE_PAGE) }, gated),
    );
    expect(gated).toEqual([
      {
        type: "confluence.before.read",
        payload: { mcpToolId: "confluence_confluence_page_get", input: { pageId: "123" } },
      },
    ]);
    expect(out).toEqual({
      status: "ok",
      fields: [
        { label: "Title", value: "Runbook" },
        { label: "Space", value: "ENG" },
        { label: "Version", value: "7" },
        { label: "Current length", value: "10 characters (kept)" },
        { label: "Current body (end)", value: "<p>old</p>" },
      ],
    });
  });

  test("a read slower than the budget is unavailable (timeout)", async () => {
    const clock = fakeClock();
    const slow = deferred<unknown>();
    const timed = createBeforeStateRunner({
      rows: CONNECTOR_WRITE_ROWS,
      timers: clock.timers,
      guardContext: NO_KB,
    });
    const pending = timed.read(confluenceAppend(), {
      gate: async () => "proceed",
      dispatch: () => slow.promise,
    });
    await Bun.sleep(0);
    clock.advance(6000);
    expect(await pending).toEqual({ status: "unavailable", reason: "timeout" });
    slow.resolve(mcpReply(CONFLUENCE_PAGE));
  });

  test("a 5 MB reply (over the 4 MiB cap) is unavailable (failed)", async () => {
    const huge = mcpReply({
      ...CONFLUENCE_PAGE,
      body: { storage: { value: "a".repeat(5 * 1024 * 1024) } },
    });
    const out = await runner().read(
      confluenceAppend(),
      opsByTool({ confluence_confluence_page_get: huge }),
    );
    expect(out).toEqual({ status: "unavailable", reason: "failed" });
  });
});

// ---- B4a: the real gdrive_file_create reader (plan R3, Task A2) ---------------------------------

function driveCreate(input: Record<string, unknown>): PlannedAction {
  return {
    type: "google_drive.file.create",
    origin: "model",
    payload: { mcpToolId: "google_drive_gdrive_file_create", input },
  };
}

const DRIVE_PARENT = {
  name: "Team notes",
  mimeType: "application/vnd.google-apps.folder",
  shared: true,
  owners: [{ emailAddress: "alice@example.com" }],
};

describe("the real gdrive_file_create reader (B4a)", () => {
  const runner = () => createBeforeStateRunner({ rows: CONNECTOR_WRITE_ROWS });

  test("parentId unset: one google_drive.before.read gated, keyed google_drive_gdrive_file_metadata, { fileId: root }", async () => {
    const gated: PlannedAction[] = [];
    const out = await runner().read(
      driveCreate({ name: "n.txt", content: "x" }),
      opsByTool({ google_drive_gdrive_file_metadata: mcpReply(DRIVE_PARENT) }, gated),
    );
    expect(gated).toEqual([
      {
        type: "google_drive.before.read",
        payload: { mcpToolId: "google_drive_gdrive_file_metadata", input: { fileId: "root" } },
      },
    ]);
    expect(out).toEqual({
      status: "ok",
      fields: [
        { label: "Folder", value: "Team notes" },
        { label: "Folder type", value: "folder" },
        {
          label: "Shared",
          value: "yes: the new file is visible to everyone this folder is shared with",
        },
        { label: "Owner", value: "alice@example.com" },
      ],
    });
  });

  test("parentId F1: the read names F1 only", async () => {
    const gated: PlannedAction[] = [];
    await runner().read(
      driveCreate({ name: "n.txt", parentId: "F1", content: "CONTENT-NOT-READ" }),
      opsByTool({ google_drive_gdrive_file_metadata: mcpReply(DRIVE_PARENT) }, gated),
    );
    expect(gated.map((a) => a.payload?.["input"])).toEqual([{ fileId: "F1" }]);
  });

  test("a read slower than the budget is unavailable (timeout)", async () => {
    const clock = fakeClock();
    const slow = deferred<unknown>();
    const timed = createBeforeStateRunner({ rows: CONNECTOR_WRITE_ROWS, timers: clock.timers });
    const pending = timed.read(driveCreate({ name: "n.txt", parentId: "F1" }), {
      gate: async () => "proceed",
      dispatch: () => slow.promise,
    });
    await Bun.sleep(0);
    clock.advance(6000);
    expect(await pending).toEqual({ status: "unavailable", reason: "timeout" });
    slow.resolve(mcpReply(DRIVE_PARENT));
  });
});
