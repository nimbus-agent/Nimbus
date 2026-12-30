import { describe, expect, test } from "bun:test";
import { DEFAULT_MONDAY_CONFIG } from "../config/monday-toml.ts";
import { lookUpMondayAccount, mondayStatusDetail } from "./monday-sync.ts";
import {
  board,
  DAY_START,
  FakeMonday,
  HOUR,
  item,
  mondayHarness,
  STATUS_COLUMN,
} from "./testing/monday-sync.test-helpers.ts";

const RECENT = DAY_START - HOUR;

describe("monday sync: what is indexed", () => {
  test("an item with status, owner, due date, comments and Hebrew text", async () => {
    const fake = new FakeMonday([
      board("1", [
        item("10", RECENT, {
          name: "לתקן את הדוח",
          updates: ["בדקתי, עובד"],
          values: [
            {
              id: "status",
              label: "Done",
              label_id: 1,
              is_done: true,
              value: null,
              updated_at: "2026-11-30T10:00:00Z",
            },
            {
              id: "person",
              persons_and_teams: [
                { id: "77", kind: "person" },
                { id: "5", kind: "team" },
              ],
            },
            { id: "date4", value: JSON.stringify({ date: "2026-12-03" }) },
            { id: "secret", text: "salary" },
          ],
        }),
      ]),
    ]);
    const h = mondayHarness(fake);
    await h.run(null);
    const row = h.db.query("SELECT title, body, type FROM item WHERE service = 'monday'").get() as {
      title: string;
      body: string;
      type: string;
    };
    expect(row).toEqual({ title: "לתקן את הדוח", body: "בדקתי, עובד", type: "issue" });
    expect(h.meta("10")).toMatchObject({
      board_id: "1",
      board_name: "Board 1",
      group: "Group",
      assignee_ids: ["77"],
      status: "Done",
      status_category: "done",
      status_category_raw: "1",
      resolved_at_ms: Date.parse("2026-11-30T10:00:00Z"),
      due_at_ms: Date.parse("2026-12-03"),
      due_kind: "date",
      status_column: "Status",
      due_column: "Due date",
    });
    const person = h.db.query("SELECT monday_user_id FROM person").get();
    expect(person).toEqual({ monday_user_id: "77" });
  });

  test("asks only for the chosen columns", async () => {
    const fake = new FakeMonday([
      board("1", [item("10", RECENT)], {
        columns: [STATUS_COLUMN, { id: "numbers", title: "Salary", type: "numbers" }],
      }),
    ]);
    await mondayHarness(fake).run(null);
    const items = fake.calls.find((c) => c.query.includes("items_page"));
    expect(items?.variables["columnIds"]).toEqual(["status"]);
  });

  test.each([
    ["Working on it", false, "in_progress"],
    ["Not Started", false, "todo"],
    ["", false, "todo"],
    ["Shipped", true, "done"],
  ])("status %j is %s / %s", async (label, isDone, category) => {
    const fake = new FakeMonday([
      board("1", [
        item("10", RECENT, { values: [{ id: "status", label, is_done: isDone, label_id: 3 }] }),
      ]),
    ]);
    const h = mondayHarness(fake);
    await h.run(null);
    expect(h.meta("10")?.["status_category"]).toBe(category);
    expect(h.meta("10")?.["resolved_at_ms"]).toBeUndefined();
  });

  // `date` and `time` are in the API user's time zone; the raw value is UTC.
  test.each(["Pacific/Auckland", "UTC", "America/Los_Angeles"])(
    "a due date with and without a time does not move with the user's zone (%s)",
    async (zone) => {
      const shown = new Intl.DateTimeFormat("sv-SE", { timeZone: zone, dateStyle: "short" }).format(
        Date.parse("2026-12-03T23:30:00Z"),
      );
      const fake = new FakeMonday([
        board("1", [
          item("timed", RECENT, {
            values: [
              {
                id: "date4",
                date: shown,
                value: JSON.stringify({ date: "2026-12-03", time: "23:30:00" }),
              },
            ],
          }),
          item("dated", RECENT, {
            values: [
              { id: "date4", date: "2026-12-03", value: JSON.stringify({ date: "2026-12-03" }) },
            ],
          }),
        ]),
      ]);
      const h = mondayHarness(fake);
      await h.run(null);
      expect(h.meta("timed")).toMatchObject({
        due_at_ms: Date.parse("2026-12-03T23:30:00Z"),
        due_kind: "instant",
      });
      expect(h.meta("dated")).toMatchObject({
        due_at_ms: Date.parse("2026-12-03"),
        due_kind: "date",
      });
    },
  );

  test("a multi-level rollup status and a multi-level query", async () => {
    const fake = new FakeMonday([
      board(
        "1",
        [
          item("10", RECENT, {
            values: [
              {
                id: "status",
                battery_value: [
                  { key: 1, count: 2 },
                  { key: 0, count: 1 },
                ],
              },
            ],
          }),
        ],
        { multiLevel: true },
      ),
    ]);
    const h = mondayHarness(fake);
    await h.run(null);
    expect(h.meta("10")?.["status_category"]).toBe("in_progress");
    expect(fake.calls.some((c) => c.query.includes('hierarchy_scope_config: "allItems"'))).toBe(
      true,
    );
  });

  test("a subitem on a board the list does not show, changed under an unchanged parent", async () => {
    const sub = item("20", RECENT, { parent: "10" });
    const fake = new FakeMonday([
      board("1", [item("10", RECENT, { subitems: [{ id: "20", board: "2" }] })]),
      board("2", [sub], { hidden: true }),
    ]);
    const h = mondayHarness(fake);
    const first = await h.run(null);
    expect(h.ids()).toEqual(["10", "20"]);
    expect(h.meta("20")?.["parent_key"]).toBe("10");

    h.clock.now += HOUR;
    sub.name = "Renamed subitem";
    sub.updatedAt = h.clock.now - 1000;
    await h.run(first.cursor);
    const row = h.db.query("SELECT title FROM item WHERE external_id = '20'").get();
    expect(row).toEqual({ title: "Renamed subitem" });
  });

  test("a board with no status column claims nothing and is named in the status", async () => {
    const fake = new FakeMonday([
      board("1", [item("10", RECENT)], {
        name: "Roadmap",
        columns: [
          { id: "p1", title: "Reviewer", type: "people" },
          { id: "p2", title: "Watcher", type: "people" },
          { id: "d", title: "Date added", type: "date" },
        ],
      }),
    ]);
    const h = mondayHarness(fake);
    const result = await h.run(null);
    expect(h.meta("10")).toMatchObject({ status_category: "unknown" });
    // Nothing says who has the item, which is not the same as nobody.
    expect(h.meta("10")).not.toHaveProperty("assignee_ids");
    expect(h.meta("10")?.["due_at_ms"]).toBeUndefined();
    const detail = mondayStatusDetail(result.cursor, h.context().callBudget().read("2026-12-01"));
    expect(detail["boardsWithoutColumns"]).toEqual([
      {
        id: "1",
        name: "Roadmap",
        missing: ["status", "owner", "due"],
        fix: '[monday.boards."1"] status = "<column id>" or "none", owner = "<column id>" or "none", due = "<column id>" or "none"',
      },
    ]);
  });

  test("a column override picks the named column, and 'none' stops asking", async () => {
    const fake = new FakeMonday([
      board(
        "1",
        [
          item("10", RECENT, {
            values: [{ id: "p2", persons_and_teams: [{ id: 9, kind: "person" }] }],
          }),
        ],
        {
          columns: [
            STATUS_COLUMN,
            { id: "p1", title: "Reviewer", type: "people" },
            { id: "p2", title: "Watcher", type: "people" },
          ],
        },
      ),
    ]);
    const config = {
      ...DEFAULT_MONDAY_CONFIG,
      boards: new Map([["1", { owner: "p2", due: "none" }]]),
    };
    const h = mondayHarness(fake, { config });
    const result = await h.run(null);
    expect(h.meta("10")?.["assignee_ids"]).toEqual(["9"]);
    const detail = mondayStatusDetail(result.cursor, h.context().callBudget().read("2026-12-01"));
    expect(detail["boardsWithoutColumns"]).toEqual([]);
  });

  test("documents and custom objects are not read", async () => {
    const fake = new FakeMonday([
      board("1", [item("10", RECENT)], { type: "document" }),
      board("2", [item("20", RECENT)], { type: "custom_object" }),
    ]);
    const h = mondayHarness(fake);
    await h.run(null);
    expect(h.ids()).toEqual([]);
    expect(fake.calls.some((c) => c.query.includes("items_page"))).toBe(false);
  });
});

describe("monday sync: first sync, marks and pages", () => {
  test("the first sync goes back 30 days, and a later one only to each board's mark", async () => {
    const items = [item("new", RECENT), item("old", DAY_START - 40 * 24 * HOUR)];
    const fake = new FakeMonday([board("1", items)]);
    const h = mondayHarness(fake);
    const first = await h.run(null);
    expect(h.ids()).toEqual(["new"]);

    h.db.run("DELETE FROM item WHERE service = 'monday'");
    h.clock.now += HOUR;
    items.push(item("newest", h.clock.now - 1000));
    const second = await h.run(first.cursor);
    // "new" is inside the two-minute overlap of the mark, "old" is far behind it.
    expect(h.ids()).toEqual(["new", "newest"]);
    expect(second.itemsUpserted).toBe(2);
  });

  test("a board with more changes than one page is paged to the end", async () => {
    const items = Array.from({ length: 130 }, (_, n) => item(`i${String(n)}`, RECENT - n * 1000));
    const fake = new FakeMonday([board("1", items)]);
    const h = mondayHarness(fake);
    await h.run(null);
    expect(h.ids()).toHaveLength(130);
    expect(fake.calls.filter((c) => c.query.includes("next_items_page"))).toHaveLength(2);
  });

  test("a half-finished first sync waits for its next turn and then goes on", async () => {
    const boards = Array.from({ length: 1100 }, (_, n) =>
      board(String(n + 1), [item(`i${String(n + 1)}`, RECENT)]),
    );
    const fake = new FakeMonday(boards);
    fake.total = 25_000;
    const h = mondayHarness(fake);
    const first = await h.run(null);
    expect(first.hasMore).toBe(true);
    expect(fake.calls).toHaveLength(40);
    expect(first.nextSyncAt).toBeGreaterThanOrEqual(h.clock.now + 10 * 60_000);
    const done = h.ids().length;
    expect(done).toBeLessThan(1100);

    h.clock.now = first.nextSyncAt ?? 0;
    const second = await h.run(first.cursor);
    expect(second.hasMore).toBe(false);
    expect(h.ids()).toHaveLength(1100);
  });

  test("a query refused as too complex asks for fewer boards until it fits", async () => {
    const fake = new FakeMonday(
      Array.from({ length: 8 }, (_, n) =>
        board(String(n + 1), [item(`i${String(n + 1)}`, RECENT)]),
      ),
    );
    fake.maxBoards = 2;
    const h = mondayHarness(fake);
    const result = await h.run(null);
    expect(h.ids()).toHaveLength(8);
    expect(result.hasMore).toBe(false);
  });

  test("a page position monday no longer keeps starts that board again", async () => {
    const items = Array.from({ length: 30 }, (_, n) => item(`i${String(n)}`, RECENT - n * 1000));
    const fake = new FakeMonday([board("1", items)]);
    const h = mondayHarness(fake);
    const original = fake.fetch;
    let expired = false;
    Object.assign(fake, {
      fetch: async (url: string, init?: RequestInit) => {
        if (!expired && String(init?.body).includes("next_items_page")) {
          expired = true;
          fake.failures.push({
            body: { errors: [{ message: "CursorExpiredError: cursor expired" }] },
          });
        }
        return await original(url, init);
      },
    });
    await h.run(null);
    expect(expired).toBe(true);
    expect(h.ids()).toHaveLength(30);
  });
});

describe("monday sync: whose token it is", () => {
  const who = (id: unknown) =>
    lookUpMondayAccount("token", async () =>
      Response.json({ data: { me: { id, account: { slug: "acme" } } } }),
    );

  test.each([42, "42"])("a numeric user id is taken as text or number (%p)", async (id) => {
    expect(await who(id)).toEqual({ userId: "42", baseUrl: "https://acme.monday.com" });
  });

  test.each([undefined, null, true, "x", {}])("anything else names nobody (%p)", async (id) => {
    expect(await who(id)).toBeNull();
  });
});

describe("monday sync: statuses and values that are not the usual shape", () => {
  const sync = async (values: Record<string, unknown>[], multiLevel = false) => {
    const fake = new FakeMonday([
      board("1", [item("10", RECENT, { values })], multiLevel ? { multiLevel } : {}),
    ]);
    const h = mondayHarness(fake);
    await h.run(null);
    return h.meta("10");
  };

  test.each([
    [
      "every child done",
      [
        { key: 1, count: 2 },
        { key: 0, count: 0 },
      ],
      "done",
      "Done",
    ],
    ["no child started", [{ key: 5, count: 3 }], "todo", "Not Started"],
    ["no child counted", [{ key: 1, count: 0 }], "todo", undefined],
    ["a label the board does not have", [{ key: 99, count: 1 }], "in_progress", undefined],
  ])("a rollup with %s", async (_name, battery, category, status) => {
    const meta = await sync([{ id: "status", battery_value: battery }], true);
    expect(meta?.["status_category"]).toBe(category);
    expect(meta?.["status"]).toBe(status);
  });

  test("a raw value that is not JSON: the status stands, dated by the column, and no due date", async () => {
    const meta = await sync([
      {
        id: "status",
        label: "Done",
        is_done: true,
        value: "{broken",
        updated_at: "2026-11-30T10:00:00Z",
      },
      { id: "date4", value: "{broken" },
    ]);
    expect(meta?.["resolved_at_ms"]).toBe(Date.parse("2026-11-30T10:00:00Z"));
    expect(meta?.["due_at_ms"]).toBeUndefined();
  });
});
