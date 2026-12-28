import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { upsertIndexedItem } from "../index/item-store.ts";
import { createMemoryIndexDb } from "./connector-sync-test-helpers.ts";
import { correctDiscordMessageDates } from "./discord-message-dates.ts";

const SENT = Date.UTC(2025, 7, 30, 10, 28, 52);
const SYNCED = Date.UTC(2026, 11, 26, 14, 19, 3);
const ID = String(BigInt(SENT - 1_420_070_400_000) << 22n);

let db: Database;
beforeEach(() => {
  db = createMemoryIndexDb();
});
afterEach(() => {
  db.close();
});

function store(externalId: string, over: Record<string, unknown> = {}): void {
  upsertIndexedItem(db, {
    service: "discord",
    type: "message",
    externalId,
    title: "t",
    bodyPreview: "t",
    modifiedAt: SYNCED,
    metadata: {},
    syncedAt: SYNCED,
    ...over,
  });
}
const dates = (): number[] =>
  db
    .query<{ modified_at: number }, []>("SELECT modified_at FROM item ORDER BY id")
    .all()
    .map((r) => r.modified_at);

test("a message dated by its sync gets the time in its id, once", () => {
  store(`123456789012345678:${ID}`);
  expect(correctDiscordMessageDates(db)).toBe(1);
  expect(dates()).toEqual([SENT]);
  expect(correctDiscordMessageDates(db)).toBe(0);
});

test.each([
  ["another service", `c:${ID}`, { service: "slack" }],
  ["another type", `c:${ID}`, { type: "note" }],
  ["a row that has its own date", `c:${ID}`, { modifiedAt: SYNCED - 5 }],
  ["an id that is not a number", "c:m1", {}],
  ["an id with a letter", `c:${ID.slice(0, -1)}x`, {}],
  ["an id too short to hold a time", "c:12345", {}],
  ["an id too long for the column", `c:${ID}99`, {}],
  ["no channel", ID, {}],
])("%s is left alone", (_name, externalId, over) => {
  store(externalId, over);
  const before = dates();
  expect(correctDiscordMessageDates(db)).toBe(0);
  expect(dates()).toEqual(before);
});
