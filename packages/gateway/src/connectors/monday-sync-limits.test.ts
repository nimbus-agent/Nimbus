import { describe, expect, test } from "bun:test";
import { listWorkSnapshot } from "../index/work-snapshot-store.ts";
import {
  board,
  DAY_START,
  FakeMonday,
  HOUR,
  item,
  mondayHarness,
  owners,
} from "./testing/monday-sync.test-helpers.ts";

const RECENT = DAY_START - HOUR;
const BASE = "https://acme.monday.com";
const URL_10 = `${BASE}/boards/1/pulses/10`;
const TOO_COMPLEX = { errors: [{ message: "Query has a max complexity of 5000000" }] };

/** Answers `body` for the first `times` requests whose text holds `marker`. */
function refusing(fake: FakeMonday, marker: string, body: object, times = 1) {
  let left = times;
  return async (url: string, init?: RequestInit): Promise<Response> => {
    if (left > 0 && String(init?.body).includes(marker)) {
      left -= 1;
      return Response.json(body);
    }
    return fake.fetch(url, init);
  };
}

const many = (n: number) =>
  Array.from({ length: n }, (_, i) =>
    item(`5${String(i)}`, RECENT - i * 1000, { values: [owners("42")] }),
  );

describe("monday sync: asking for less", () => {
  test("a board list refused as too complex starts again with smaller pages", async () => {
    const fake = new FakeMonday([board("1", [item("10", RECENT)])]);
    const h = mondayHarness(fake);
    await h.runWith(refusing(fake, "page:", TOO_COMPLEX), null);
    expect(h.ids()).toEqual(["10"]);
  });

  test("one board too complex for one call asks for fewer items", async () => {
    const fake = new FakeMonday([board("1", many(3))]);
    const h = mondayHarness(fake);
    const first = await h.runWith(refusing(fake, "items_page", TOO_COMPLEX, 2), null);
    await h.run(first.cursor);
    expect(h.ids()).toHaveLength(3);
  });

  test("a next page refused as too complex is asked again for fewer items", async () => {
    const fake = new FakeMonday([board("1", many(150))]);
    const h = mondayHarness(fake);
    await h.runWith(refusing(fake, "next_items_page", TOO_COMPLEX), null);
    expect(h.ids()).toHaveLength(150);
  });

  test("a page position older than monday keeps it is read from the start", async () => {
    const fake = new FakeMonday([board("1", many(150))]);
    const config = { dailyCalls: 3, boards: new Map() };
    const h = mondayHarness(fake, { config });
    const first = await h.run(null);
    expect(h.ids().length).toBeLessThan(150);
    config.dailyCalls = 100;
    h.clock.now += 2 * HOUR;
    const before = fake.calls.length;
    await h.run(first.cursor);
    expect(h.ids()).toHaveLength(150);
    // The first page is asked for again before any next page.
    const asked = fake.calls.slice(before).map((c) => c.query);
    const firstPage = asked.findIndex((q) => q.includes("items_page("));
    expect(firstPage).toBeGreaterThanOrEqual(0);
    expect(firstPage).toBeLessThan(asked.findIndex((q) => q.includes("next_items_page")));
  });

  test("the daily question refused as too complex is asked again, for less", async () => {
    const fake = new FakeMonday([board("1", many(3))]);
    const h = mondayHarness(fake);
    const first = await h.runWith(refusing(fake, '"mine"', TOO_COMPLEX), null);
    const asked = (): number => fake.calls.filter((c) => c.variables["mine"] !== undefined).length;
    const before = asked();
    h.clock.now += HOUR;
    await h.run(first.cursor);
    expect(asked()).toBeGreaterThan(before);
  });

  test("a refused daily question is not asked again that day, and the list stands", async () => {
    const fake = new FakeMonday([board("1", many(3))]);
    const h = mondayHarness(fake);
    const refused = { errors: [{ message: "no such column" }] };
    const first = await h.runWith(refusing(fake, '"mine"', refused), null);
    expect(listWorkSnapshot(h.db, "monday", "assigned")).toHaveLength(3);
    h.clock.now += HOUR;
    await h.run(first.cursor);
    expect(fake.calls.filter((c) => c.variables["mine"] !== undefined)).toHaveLength(0);
  });
});

describe("monday: a fetch by address that cannot answer", () => {
  const fetchOne = async (h: ReturnType<typeof mondayHarness>, url = URL_10) =>
    h.syncable().fetchOne?.(h.context(), url);

  test.each([
    ["refused", { body: { errors: [{ message: "no" }] } }, "upstream_error"],
    ["too complex", { body: TOO_COMPLEX }, "upstream_error"],
    ["a lost cursor", { body: { errors: [{ message: "cursor expired" }] } }, "upstream_error"],
  ])("%s", async (_name, failure, reason) => {
    const fake = new FakeMonday([]);
    fake.failures.push(failure);
    expect(await fetchOne(mondayHarness(fake))).toEqual({ status: "not_found", reason } as never);
  });

  test("another rate error is rate_limited and does not mark a small account", async () => {
    const fake = new FakeMonday([]);
    fake.failures.push({ status: 429, body: {} });
    expect(await fetchOne(mondayHarness(fake))).toEqual({ status: "rate_limited" });
  });

  test("no network is unreachable", async () => {
    const fake = new FakeMonday([]);
    Object.assign(fake, {
      fetch: async () => {
        throw new TypeError("fetch failed");
      },
    });
    expect(await fetchOne(mondayHarness(fake))).toEqual({
      status: "not_found",
      reason: "unreachable",
    });
  });

  test("no stored token asks nothing", async () => {
    const fake = new FakeMonday([]);
    const h = mondayHarness(fake);
    h.secrets["monday.api_token"] = null;
    expect(await fetchOne(h)).toEqual({ status: "not_found", reason: "no_credential" });
    expect(fake.calls).toHaveLength(0);
  });

  test("an item on a document board is absent", async () => {
    const fake = new FakeMonday([board("1", [item("10", RECENT)], { type: "document" })]);
    expect(await fetchOne(mondayHarness(fake))).toEqual({ status: "not_found", reason: "absent" });
  });

  test("an address that is not an item's asks nothing", async () => {
    const fake = new FakeMonday([]);
    expect(await fetchOne(mondayHarness(fake), `${BASE}/boards/1`)).toEqual({
      status: "unsupported_url",
    });
    expect(fake.calls).toHaveLength(0);
  });

  test("a board's column override is used, as in the sync", async () => {
    const fake = new FakeMonday([
      board("1", [
        item("10", RECENT, {
          values: [{ id: "date4", type: "date", value: '{"date":"2026-12-12"}' }],
        }),
      ]),
    ]);
    const h = mondayHarness(fake, {
      config: { boards: new Map([["1", { due: "none" }]]) },
    });
    await fetchOne(h);
    expect(h.meta("10")?.["status_category"]).toBeDefined();
    expect(h.meta("10")?.["due_at_ms"]).toBeUndefined();
  });
});
