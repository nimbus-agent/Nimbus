import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { listWorkSnapshot, WORK_SNAPSHOT_MAX_IDS } from "../index/work-snapshot-store.ts";
import { RateLimitError } from "../sync/types.ts";
import {
  board,
  DAY_START,
  FakeMonday,
  HOUR,
  item,
  MY_TEAM,
  mondayHarness,
  OWNER_COLUMN,
  owners,
  STATUS_COLUMN,
} from "./testing/monday-sync.test-helpers.ts";

const RECENT = DAY_START - HOUR;
const OLD = DAY_START - 200 * 24 * HOUR;
const DONE = { id: "status", type: "status", label: "Done", is_done: true, label_id: 1 };

function mine(db: Database): string[] {
  return listWorkSnapshot(db, "monday", "assigned").map((m) => m.itemId);
}

const ids = (...n: string[]): string[] => n.map((i) => `monday:${i}`);

function asked(fake: FakeMonday): number {
  return fake.calls.filter((c) => c.variables["mine"] !== undefined).length;
}

describe("monday sync: my open work", () => {
  test("is the signed-in user's open items: no team's, nobody else's, nothing done", async () => {
    const fake = new FakeMonday([
      board("1", [
        item("10", RECENT, { values: [owners("42")] }),
        item("11", RECENT, { values: [owners({ team: MY_TEAM })] }),
        item("12", RECENT, { values: [owners("43")] }),
        item("13", RECENT, { values: [owners("42"), DONE] }),
        item("14", RECENT),
      ]),
    ]);
    const h = mondayHarness(fake);
    await h.run(null);
    expect(mine(h.db)).toEqual(ids("10"));
  });

  test("another account's row is not mine, even with the same user id", async () => {
    const fake = new FakeMonday([board("1", [item("10", RECENT, { values: [owners("42")] })])]);
    const h = mondayHarness(fake);
    const first = await h.run(null);
    h.db.run("UPDATE item SET url = 'https://other.monday.com/boards/1/pulses/10'");
    fake.boards = [board("1", [])];
    h.clock.now += HOUR;
    await h.run(first.cursor);
    expect(mine(h.db)).toEqual([]);
  });

  test("the daily question brings in an item older than the sync reads", async () => {
    const fake = new FakeMonday([
      board("1", [
        item("10", RECENT, { values: [owners("42")] }),
        item("9", OLD, { values: [owners("42")] }),
      ]),
    ]);
    const h = mondayHarness(fake);
    await h.run(null);
    expect(mine(h.db).sort()).toEqual(ids("10", "9"));
    expect(h.ids()).toContain("9");
  });

  test("an archived item leaves the list at the next day's answer and stays out", async () => {
    const archived = item("10", RECENT, { values: [owners("42")] });
    const fake = new FakeMonday([
      board("1", [archived, item("11", RECENT, { values: [owners("42")] })]),
    ]);
    const h = mondayHarness(fake);
    let cursor = (await h.run(null)).cursor;
    expect(mine(h.db).sort()).toEqual(ids("10", "11"));

    archived.archived = true;
    h.clock.now += 24 * HOUR;
    cursor = (await h.run(cursor)).cursor;
    expect(mine(h.db)).toEqual(ids("11"));

    // Its row still looks open: only the kept answer keeps it out.
    expect(h.ids()).toContain("10");
    h.clock.now += HOUR;
    await h.run(cursor);
    expect(mine(h.db)).toEqual(ids("11"));
  });

  test("the list is empty once no board with an owner column is left", async () => {
    const only = board("1", [item("10", RECENT, { values: [owners("42")] })]);
    const fake = new FakeMonday([only]);
    const h = mondayHarness(fake);
    const first = await h.run(null);
    expect(mine(h.db)).toEqual(ids("10"));
    fake.boards = [];
    h.clock.now += 24 * HOUR;
    await h.run(first.cursor);
    expect(mine(h.db)).toEqual([]);
  });

  test("an item assigned after the answer joins the list without another question", async () => {
    const later = item("11", RECENT);
    const fake = new FakeMonday([
      board("1", [item("10", RECENT, { values: [owners("42")] }), later]),
    ]);
    const h = mondayHarness(fake);
    const first = await h.run(null);
    const before = asked(fake);

    h.clock.now += HOUR;
    later.values = [owners("42")];
    later.updatedAt = h.clock.now - 1000;
    await h.run(first.cursor);
    expect(mine(h.db).sort()).toEqual(ids("10", "11"));
    expect(asked(fake)).toBe(before);
  });

  test("monday is asked once a UTC day, and each call is paid for", async () => {
    const fake = new FakeMonday([board("1", [item("10", RECENT, { values: [owners("42")] })])]);
    const h = mondayHarness(fake);
    let cursor = (await h.run(null)).cursor;
    for (let i = 0; i < 3; i += 1) {
      h.clock.now += HOUR;
      cursor = (await h.run(cursor)).cursor;
    }
    expect(asked(fake)).toBe(1);
    const counted = h.db
      .query("SELECT SUM(calls) AS n FROM connector_call_budget WHERE service = 'monday'")
      .get() as { n: number };
    expect(counted.n).toBe(fake.calls.length);
    h.clock.now = DAY_START + 25 * HOUR;
    await h.run(cursor);
    expect(asked(fake)).toBe(2);
  });

  test("boards are grouped by their owner column, 25 to a call", async () => {
    const other = { id: "people_1", title: "Assignee", type: "people" };
    const fake = new FakeMonday([
      ...Array.from({ length: 30 }, (_, n) => board(String(n + 1), [])),
      board("900", [], { columns: [STATUS_COLUMN, other] }),
      board("901", [], { columns: [STATUS_COLUMN] }),
    ]);
    const h = mondayHarness(fake);
    await h.run(null);
    const questions = fake.calls
      .filter((c) => c.variables["mine"] !== undefined)
      .map((c) => [
        (c.variables["ids"] as string[]).length,
        (c.variables["mine"] as { rules: { column_id: string }[] }).rules[0]?.column_id,
      ]);
    expect(questions).toEqual([
      [25, OWNER_COLUMN.id],
      [5, OWNER_COLUMN.id],
      [1, "people_1"],
    ]);
  });

  test("an answer cut short replaces nothing", async () => {
    const many = Array.from({ length: 60 }, (_, n) =>
      item(`5${String(n)}`, RECENT - n * 1000, { values: [owners("42")] }),
    );
    const gone = item("10", RECENT, { values: [owners("42")] });
    const fake = new FakeMonday([board("1", [gone])]);
    const h = mondayHarness(fake);
    const first = await h.run(null);

    // The next day's answer needs a second page, and monday refuses it.
    gone.archived = true;
    fake.boards = [board("1", [gone, ...many])];
    h.clock.now += 24 * HOUR;
    const refuse = fake.fetch;
    const fetch: typeof fake.fetch = async (url, init) => {
      const body = String(init?.body);
      if (body.includes("next_items_page")) {
        return Response.json({ errors: [{ message: "invalid cursor" }] });
      }
      return refuse(url, init);
    };
    const run = await h.runWith(fetch, first.cursor);
    expect(mine(h.db)).toContain("monday:10");
    // Not asked again today.
    const before = asked(fake);
    h.clock.now += HOUR;
    await h.run(run.cursor);
    expect(asked(fake)).toBe(before);
  });

  test("a later page monday finds too complex is asked again for fewer items", async () => {
    const all = Array.from({ length: 40 }, (_, n) =>
      item(`5${String(n)}`, OLD - n * 1000, { values: [owners("42")] }),
    );
    const fake = new FakeMonday([board("1", all)]);
    const h = mondayHarness(fake);
    const limits: number[] = [];
    const fetch: typeof fake.fetch = async (url, init) => {
      const { variables } = JSON.parse(String(init?.body)) as { variables: { limit: number } };
      if ("cursor" in variables) {
        limits.push(variables.limit);
        if (variables.limit > 25) {
          return Response.json({ errors: [{ message: "Query has a max complexity of 5000000" }] });
        }
      }
      return fake.fetch(url, init);
    };
    await h.runWith(fetch, null);
    expect(limits).toEqual([100, 50, 25]);
    expect(mine(h.db)).toHaveLength(40);
  });

  test("a question the run cannot afford is not started", async () => {
    const fake = new FakeMonday([board("1", [item("10", RECENT, { values: [owners("42")] })])]);
    const h = mondayHarness(fake, { config: { dailyCalls: 3, boards: new Map() } });
    const err = await h.run(null).then(
      (r) => r,
      (e: unknown) => e,
    );
    // Usage, board list and one items call use up the three.
    expect(err).not.toBeInstanceOf(RateLimitError);
    expect(fake.calls).toHaveLength(3);
    expect(asked(fake)).toBe(0);
    expect(mine(h.db)).toEqual(ids("10"));
  });

  test("holds at most 1,000, the soonest due first", async () => {
    // Three calls leave none for the daily question, so the list comes from the index alone.
    const config = { dailyCalls: 3, boards: new Map() };
    const h = mondayHarness(new FakeMonday([board("1", [])]), { config });
    const ctx = h.context();
    ctx.writeBatch(() => {
      for (let n = 0; n <= WORK_SNAPSHOT_MAX_IDS; n += 1) {
        ctx.upsertItem({
          service: "monday",
          type: "issue",
          externalId: String(n),
          title: "t",
          body: "",
          url: `https://acme.monday.com/boards/1/pulses/${String(n)}`,
          modifiedAt: n + 1,
          syncedAt: n + 1,
          metadata: {
            assignee_ids: ["42"],
            status_category: "todo",
            ...(n === 0 ? { due_at_ms: DAY_START } : {}),
          },
        });
      }
    });
    await h.run(null);
    const listed = mine(h.db);
    expect(listed).toHaveLength(WORK_SNAPSHOT_MAX_IDS);
    // The only dated one is kept though it is the oldest; the next oldest undated one is not.
    expect(listed).toContain("monday:0");
    expect(listed).not.toContain("monday:1");
  });
});
