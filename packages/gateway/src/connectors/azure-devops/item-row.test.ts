import { describe, expect, test } from "bun:test";
import type { PersonSyncHints } from "../../people/person-types.ts";
import type { SyncContext } from "../../sync/types.ts";
import { WORK_ITEM_EMITTED_KEYS } from "../../trackers/work-item.ts";
import { upsertTicket } from "./item-row.ts";
import type { TicketTypes } from "./types.ts";

const NOW = Date.parse("2026-12-30T12:00:00Z");
const CATEGORY: Readonly<Record<string, string>> = {
  New: "Proposed",
  Active: "InProgress",
  Resolved: "Resolved",
  Closed: "Completed",
  Removed: "Removed",
  Strange: "Fancy",
};
const types: TicketTypes = {
  hidden: new Set(["Test Case"]),
  category: (_type, state) => CATEGORY[state],
  closedStates: [],
};
const ADA = {
  id: "guid-ada",
  displayName: "Ada Lovelace",
  uniqueName: "ada@example.com",
};

type Row = Parameters<SyncContext["upsertItem"]>[0] & { metadata: Record<string, unknown> };

function written(fields: Record<string, unknown>, more: Record<string, unknown> = {}) {
  const rows: Row[] = [];
  const people: PersonSyncHints[] = [];
  const ctx = {
    upsertItem: (row: Row) => {
      rows.push(row);
    },
    resolvePerson: (hints: PersonSyncHints) => {
      people.push(hints);
      return `person-${String(people.length)}`;
    },
  } as unknown as SyncContext;
  const id = upsertTicket(
    ctx,
    {
      id: 12,
      fields: {
        "System.WorkItemType": "Bug",
        "System.Title": "Pay fails",
        "System.State": "Active",
        "System.ChangedDate": "2026-12-29T10:00:00.123Z",
        ...fields,
      },
      ...more,
    },
    { org: "acme", project: { id: "p-1", name: "Pay Team" }, types, now: NOW },
  );
  return { id, rows, people, meta: rows[0]?.metadata ?? {} };
}

describe("one ticket", () => {
  test("becomes a row with its number, address, text and times", () => {
    const { id, rows } = written({
      "System.Description": "<div>First&nbsp;line</div><div>a &lt; b</div>",
      "System.CreatedDate": "2026-12-01T08:00:00Z",
      "System.Parent": 7,
      "System.CreatedBy": ADA,
      "System.AssignedTo": ADA,
      "Microsoft.VSTS.Scheduling.DueDate": "2026-12-31T00:00:00Z",
    });
    expect(id).toBe("12");
    expect(rows).toEqual([
      {
        service: "azure_devops",
        type: "issue",
        externalId: "12",
        title: "#12 Pay fails",
        body: "First line\na < b",
        url: "https://dev.azure.com/acme/Pay%20Team/_workitems/edit/12",
        canonicalUrl: "https://dev.azure.com/acme/Pay%20Team/_workitems/edit/12",
        modifiedAt: Date.parse("2026-12-29T10:00:00.123Z"),
        authorId: "person-1",
        metadata: {
          ado_project_id: "p-1",
          ado_project: "Pay Team",
          meta_v: 2,
          issue_type: "Bug",
          status: "Active",
          status_category_raw: "InProgress",
          status_category: "in_progress",
          created_at_ms: Date.parse("2026-12-01T08:00:00Z"),
          due_at_ms: Date.parse("2026-12-31T00:00:00Z"),
          parent_key: "7",
          assignee_ids: ["guid-ada"],
        },
        pinned: false,
        syncedAt: NOW,
      } as unknown as Row,
    ]);
  });

  test.each([
    ["New", "todo"],
    ["Active", "in_progress"],
    ["Resolved", "in_progress"],
    ["Closed", "done"],
    ["Removed", "canceled"],
    ["Strange", "unknown"],
    ["Never heard of", "unknown"],
  ])("state %s is %s", (state, category) => {
    expect(written({ "System.State": state }).meta["status_category"]).toBe(category);
  });

  test("only a closed ticket has a time of being closed", () => {
    const times = {
      "Microsoft.VSTS.Common.ClosedDate": "2026-12-20T00:00:00Z",
      "Microsoft.VSTS.Common.StateChangeDate": "2026-12-21T00:00:00Z",
    };
    const at = (state: string, fields: Record<string, unknown> = times) =>
      written({ ...fields, "System.State": state }).meta["resolved_at_ms"];
    expect(at("Closed")).toBe(Date.parse("2026-12-20T00:00:00Z"));
    expect(at("Removed", { "Microsoft.VSTS.Common.StateChangeDate": "2026-12-21T00:00:00Z" })).toBe(
      Date.parse("2026-12-21T00:00:00Z"),
    );
    expect(at("Resolved")).toBeUndefined();
    expect(at("Active")).toBeUndefined();
  });

  test.each([
    ["midnight in Berlin", "2026-12-30T23:00:00Z", "2026-12-31"],
    ["midnight in New York", "2026-12-31T05:00:00Z", "2026-12-31"],
    ["midnight in Delhi", "2026-12-30T18:30:00Z", "2026-12-31"],
    ["midnight in Los Angeles", "2026-12-31T08:00:00Z", "2026-12-31"],
  ])("a due day that is %s stays that day", (_name, raw, day) => {
    const due = written({ "Microsoft.VSTS.Scheduling.TargetDate": raw }).meta["due_at_ms"];
    expect(due).toBe(Date.parse(day));
  });

  test("the due date goes before the target date", () => {
    const { meta } = written({
      "Microsoft.VSTS.Scheduling.TargetDate": "2027-02-01T00:00:00Z",
      "Microsoft.VSTS.Scheduling.DueDate": "2027-01-01T00:00:00Z",
    });
    expect(meta["due_at_ms"]).toBe(Date.parse("2027-01-01"));
  });

  test("a bug's text is its steps, and acceptance criteria follow", () => {
    const { rows } = written({
      "System.Description": "",
      "Microsoft.VSTS.TCM.ReproSteps": "<p>Open the page</p>",
      "Microsoft.VSTS.Common.AcceptanceCriteria": "<p>It opens</p>",
    });
    expect(rows[0]?.body).toBe("Open the page\n\nIt opens");
  });

  test("a Markdown text is stored as it was written", () => {
    const { rows } = written(
      { "System.Description": "- a < b\n- c > d" },
      { multilineFieldsFormat: { "System.Description": "markdown" } },
    );
    expect(rows[0]?.body).toBe("- a < b\n- c > d");
  });
});

describe("whom a ticket names", () => {
  test("nobody: an empty list, so that the ticket counts as not assigned", () => {
    const { meta, people, rows } = written({});
    expect(meta["assignee_ids"]).toEqual([]);
    expect(people).toEqual([]);
    expect(rows[0]?.authorId).toBeNull();
    expect(written({ "System.AssignedTo": null }).meta["assignee_ids"]).toEqual([]);
  });

  test("a group keeps its id, and becomes no person", () => {
    const { meta, people } = written({
      "System.AssignedTo": { id: "guid-team", displayName: "[Pay]\\Team", isContainer: true },
    });
    expect(meta["assignee_ids"]).toEqual(["guid-team"]);
    expect(people).toEqual([]);
  });

  test("a name of a Windows domain is no e-mail address", () => {
    const { people } = written({
      "System.AssignedTo": { id: "g", displayName: "Bo", uniqueName: "CORP\\bo" },
    });
    expect(people).toEqual([{ azureDevopsId: "g", displayName: "Bo" }]);
    expect(written({ "System.CreatedBy": ADA }).people).toEqual([
      { azureDevopsId: "guid-ada", canonicalEmail: "ada@example.com", displayName: "Ada Lovelace" },
    ]);
  });

  test("an assignee without an id says nothing about who has it", () => {
    const { meta, people } = written({ "System.AssignedTo": "Ada <ada@example.com>" });
    expect(meta).not.toHaveProperty("assignee_ids");
    expect(people).toEqual([]);
  });
});

describe("what makes no row", () => {
  test("a hidden type, and a ticket without a number", () => {
    expect(written({ "System.WorkItemType": "Test Case" })).toMatchObject({ id: null, rows: [] });
    for (const id of [undefined, 0, -1, 1.5, "12"]) {
      expect(written({}, { id })).toMatchObject({ id: null, rows: [] });
    }
    expect(written({}, { fields: null })).toMatchObject({ id: null, rows: [] });
  });

  test("a ticket without a title or a time still makes one", () => {
    const { rows } = written({ "System.Title": undefined, "System.ChangedDate": "never" });
    expect(rows[0]).toMatchObject({ title: "#12", modifiedAt: NOW });
  });
});

test("the shared keys are the ones the table of trackers lists", () => {
  const { meta } = written({
    "System.State": "Closed",
    "System.CreatedDate": "2026-12-01T08:00:00Z",
    "System.Parent": 7,
    "Microsoft.VSTS.Common.ClosedDate": "2026-12-20T00:00:00Z",
    "Microsoft.VSTS.Scheduling.DueDate": "2026-12-31T00:00:00Z",
  });
  const shared = Object.keys(meta).filter((k) => !k.startsWith("ado_"));
  expect(shared.sort()).toEqual([...WORK_ITEM_EMITTED_KEYS.azure_devops].sort());
});
