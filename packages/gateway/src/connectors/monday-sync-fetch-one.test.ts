import { describe, expect, test } from "bun:test";
import { readCallBudget } from "../index/connector-call-budget-store.ts";
import { mondayFetchOneUrlIsSupported } from "./monday-sync.ts";
import {
  board,
  DAY_START,
  DUE_COLUMN,
  FakeMonday,
  HOUR,
  item,
  mondayHarness,
  owners,
  TOKEN,
} from "./testing/monday-sync.test-helpers.ts";

const RECENT = DAY_START - HOUR;
const BASE = "https://acme.monday.com";
const URL_10 = `${BASE}/boards/1/pulses/10`;
const DUE = { id: DUE_COLUMN.id, type: "date", value: '{"date":"2026-12-12","time":"15:00:00"}' };

function row(h: ReturnType<typeof mondayHarness>): Record<string, unknown> {
  return h.db
    .query(
      `SELECT id, type, title, body, url, canonical_url, resolve_key, modified_at, author_id, metadata
         FROM item WHERE service = 'monday' AND external_id = '10'`,
    )
    .get() as Record<string, unknown>;
}

const oneItem = (): FakeMonday =>
  new FakeMonday([
    board("1", [item("10", RECENT, { values: [owners("42"), DUE], updates: ["a comment"] })]),
  ]);

describe("monday: opening an item by its address", () => {
  test.each([
    [URL_10, true],
    [`${URL_10}/`, true],
    ["http://acme.monday.com/boards/1/pulses/10", false],
    ["https://other.monday.com/boards/1/pulses/10", false],
    ["https://acme.monday.com.evil.example/boards/1/pulses/10", false],
    ["https://acme.monday.com:8443/boards/1/pulses/10", false],
    ["https://acme.monday.com/boards/1", false],
    ["https://acme.monday.com/boards/1/pulses/10/files", false],
    ["not a url", false],
  ])("%s is supported: %p", (url, supported) => {
    expect(mondayFetchOneUrlIsSupported(url, BASE)).toBe(supported);
  });

  test("nothing is supported with no signed-in account", () => {
    expect(mondayFetchOneUrlIsSupported(URL_10, null)).toBe(false);
  });

  test("writes the row the sync writes, in one call", async () => {
    const synced = mondayHarness(oneItem());
    await synced.run(null);

    const fake = oneItem();
    const h = mondayHarness(fake);
    const result = await h.syncable().fetchOne?.(h.context(), URL_10);
    expect(result).toEqual({ status: "indexed", itemId: "monday:10" });
    expect(row(h)).toEqual(row(synced));
    expect(fake.calls).toHaveLength(1);
  });

  test("another account's address asks nothing", async () => {
    const fake = oneItem();
    const h = mondayHarness(fake);
    const result = await h
      .syncable()
      .fetchOne?.(h.context(), "https://other.monday.com/boards/1/pulses/10");
    expect(result).toEqual({ status: "unsupported_url" });
    expect(fake.calls).toHaveLength(0);
  });

  test("an archived item, and one that is not there, are absent", async () => {
    const archived = item("10", RECENT, { archived: true });
    const h = mondayHarness(new FakeMonday([board("1", [archived])]));
    const syncable = h.syncable();
    const absent = { status: "not_found", reason: "absent" } as const;
    expect(await syncable.fetchOne?.(h.context(), URL_10)).toEqual(absent);
    expect(await syncable.fetchOne?.(h.context(), `${BASE}/boards/1/pulses/11`)).toEqual(absent);
    expect(h.ids()).toEqual([]);
  });

  test("a refused token is unauthorized, and the reply's text goes nowhere", async () => {
    const fake = oneItem();
    fake.failures.push({ status: 401, body: { errors: [{ message: `bad ${TOKEN}` }] } });
    const h = mondayHarness(fake);
    expect(await h.syncable().fetchOne?.(h.context(), URL_10)).toEqual({
      status: "not_found",
      reason: "unauthorized",
    });
  });

  test("the account's daily limit is a rate limit, and marks a small account", async () => {
    const fake = oneItem();
    fake.failures.push({ body: { errors: [{ message: "DAILY_LIMIT_EXCEEDED" }] } });
    const h = mondayHarness(fake);
    expect(await h.syncable().fetchOne?.(h.context(), URL_10)).toEqual({ status: "rate_limited" });
    expect(readCallBudget(h.db, "monday", "2026-12-01").smallAccount).toBe(true);
  });

  test("the last call of the day is given to one fetch only", () => {
    const h = mondayHarness(oneItem(), { config: { dailyCalls: 1, boards: new Map() } });
    const syncable = h.syncable();
    expect(syncable.reserveFetchOneCall?.(h.context())).toBe(true);
    expect(syncable.reserveFetchOneCall?.(h.context())).toBe(false);
    expect(readCallBudget(h.db, "monday", "2026-12-01").calls).toBe(1);
  });

  test("an answer that comes after the connector was removed is not written", async () => {
    const fake = oneItem();
    const h = mondayHarness(fake);
    let remove = async (): Promise<void> => {};
    const syncable = h.syncableWith(async (url, init) => {
      const answer = await fake.fetch(url, init);
      await remove();
      return answer;
    });
    remove = async () => await syncable.abortForRemoval?.();
    const missed = { status: "not_found", reason: "no_credential" } as const;
    expect(await syncable.fetchOne?.(h.context(), URL_10)).toEqual(missed);
    await syncable.sync(h.context(), null);
    expect(h.ids()).toEqual([]);
    // Signed in again, with the same object registered.
    remove = async () => {};
    expect(await syncable.fetchOne?.(h.context(), URL_10)).toMatchObject({ status: "indexed" });
  });
});
