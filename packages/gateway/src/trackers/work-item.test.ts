import { describe, expect, setSystemTime, test } from "bun:test";

import { jiraIndexIssueKey } from "../connectors/jira-sync/issue-row.ts";
import { linearUpsertIssueNodes } from "../connectors/linear-sync/issue-row.ts";
import { upsertMondayItem } from "../connectors/monday-sync/item-row.ts";
import { TICKET_META_VERSION } from "../connectors/ticket-depth.ts";
import type { SyncContext } from "../sync/types.ts";
import replies from "./__fixtures__/recorded-replies.json" with { type: "json" };
import before from "./__fixtures__/rows-before.json" with { type: "json" };
import { WORK_ITEM_EMITTED_KEYS, workItemMetadata } from "./work-item.ts";

const SYNC_TIME = Date.UTC(2026, 4, 1);

type CapturedRow = Record<string, unknown> & { readonly metadata: string };

/**
 * Runs the real Jira and Linear row mappers over recorded replies and returns what each hands to
 * the store. `metadata` is kept as its JSON text, so key order is compared too.
 */
function captureRows(): { jira: CapturedRow[]; linear: CapturedRow[] } {
  const rows: CapturedRow[] = [];
  const ctx = {
    upsertItem: (row: { metadata: unknown }) => {
      rows.push({ ...row, metadata: JSON.stringify(row.metadata) });
    },
    resolvePerson: (hints: unknown) => JSON.stringify(hints),
  } as unknown as SyncContext;

  // Linear reads the clock for its sync time.
  setSystemTime(new Date(SYNC_TIME));
  try {
    const maxUpdatedIso = { value: "" };
    for (const issue of replies.jira) {
      jiraIndexIssueKey({
        ctx,
        issue,
        syncTime: SYNC_TIME,
        baseUrl: "https://example.atlassian.net",
        maxUpdatedIso,
      });
    }
    const jira = rows.splice(0);
    linearUpsertIssueNodes(ctx, replies.linear, "");
    return { jira, linear: rows.splice(0) };
  } finally {
    setSystemTime();
  }
}

/**
 * `rows-before.json` was written by the mappers as they were before the shared writer, and changed by hand since for
 * version 2: the assignees, and no id in the place of a hidden name.
 */
describe("Jira and Linear rows are unchanged by the shared writer", () => {
  test("jira", () => {
    expect(captureRows().jira).toEqual(before.jira as never);
  });

  test("linear", () => {
    expect(captureRows().linear).toEqual(before.linear as never);
  });
});

describe("workItemMetadata", () => {
  test("writes only the version and the category when nothing else is known", () => {
    expect(workItemMetadata({ statusCategory: "unknown" })).toEqual({
      meta_v: TICKET_META_VERSION,
      status_category: "unknown",
    });
  });

  test("leaves out a blank string and keeps a zero", () => {
    const meta = workItemMetadata({
      statusCategory: "todo",
      status: "",
      parentKey: "",
      createdAtMs: 0,
    });
    expect(meta).toEqual({
      meta_v: TICKET_META_VERSION,
      status_category: "todo",
      created_at_ms: 0,
    });
  });

  test("writes a due kind for a tracker that has both", () => {
    const meta = workItemMetadata({ statusCategory: "todo", dueAtMs: 5, dueKind: "instant" });
    expect([meta.due_at_ms, meta.due_kind]).toEqual([5, "instant"]);
  });
});

/** The index-lane census trusts `WORK_ITEM_EMITTED_KEYS`; this is what makes that sound. */
describe("WORK_ITEM_EMITTED_KEYS matches what the real mappers write", () => {
  const ownKeys = { jira: ["jiraId", "key"], linear: ["linearId", "identifier"] } as const;

  test.each(["jira", "linear"] as const)("%s", (service) => {
    const written = new Set(
      captureRows()[service].flatMap((row) => Object.keys(JSON.parse(row.metadata) as object)),
    );
    for (const own of ownKeys[service]) written.delete(own);
    expect([...written].sort()).toEqual([...WORK_ITEM_EMITTED_KEYS[service]].sort());
  });
});

describe("monday.com rows", () => {
  test("carry only the keys the table lists, and all of them when the item has everything", () => {
    let metadata: Record<string, unknown> = {};
    const ctx = {
      upsertItem: (row: { metadata: Record<string, unknown> }) => {
        metadata = row.metadata;
      },
      resolvePerson: () => null,
    } as unknown as SyncContext;
    upsertMondayItem(
      ctx,
      {
        id: "1",
        name: "Item",
        created_at: "2026-11-01T00:00:00Z",
        parent_item: { id: "9" },
        column_values: [
          {
            id: "s",
            label: "Done",
            is_done: true,
            label_id: 1,
            updated_at: "2026-11-02T00:00:00Z",
          },
          { id: "d", value: JSON.stringify({ date: "2026-11-03" }) },
          { id: "o", persons_and_teams: [{ id: "7", kind: "person" }] },
        ],
      },
      {
        id: "2",
        name: "Board",
        choice: {
          status: { id: "s", title: "Status", type: "status" },
          due: { id: "d", title: "Due", type: "date" },
          owner: { id: "o", title: "Owner", type: "people" },
          longText: [],
          missing: [],
        },
      },
      SYNC_TIME,
    );
    const own = ["board_id", "board_name", "group", "status_column", "due_column"];
    const shared = Object.keys(metadata).filter((k) => !own.includes(k));
    expect(shared.sort()).toEqual([...WORK_ITEM_EMITTED_KEYS.monday].sort());
  });

  test("carry no other key when there is no due column and no parent", () => {
    let metadata: Record<string, unknown> = {};
    const ctx = {
      upsertItem: (row: { metadata: Record<string, unknown> }) => {
        metadata = row.metadata;
      },
      resolvePerson: () => null,
    } as unknown as SyncContext;
    upsertMondayItem(
      ctx,
      { id: "1", name: "Item", created_at: "2026-11-01T00:00:00Z", column_values: [] },
      { id: "2", name: "Board", choice: { longText: [], missing: ["status", "owner", "due"] } },
      SYNC_TIME,
    );
    const own = ["board_id", "board_name", "group", "status_column", "due_column"];
    const allowed: readonly string[] = [...WORK_ITEM_EMITTED_KEYS.monday, ...own];
    expect(metadata["board_id"]).toBe("2");
    expect(Object.keys(metadata).filter((k) => !allowed.includes(k))).toEqual([]);
  });
});
