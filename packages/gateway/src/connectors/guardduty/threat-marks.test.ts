// What each stored threat is marked with: whether it was old when Nimbus first looked, and when it was written.
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { LocalIndex } from "../../index/local-index.ts";
import type { SyncContext } from "../../sync/types.ts";
import { EMPTY_NIMBUS_VAULT, syncTestContext } from "../connector-sync-test-helpers.ts";
import { guarddutyClient } from "./guardduty-client.ts";
import { readRegion } from "./read-region.ts";
import { type RegionMemory, unreadRegion } from "./region-state.ts";
import { FakeGuardduty } from "./testing/fake-guardduty.ts";
import { finding, findingId } from "./testing/findings.ts";

const START = Date.parse("2026-12-30T09:00:00Z");
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const REGION = "eu-west-1";

let db: Database;
let ctx: SyncContext;
let aws: FakeGuardduty;
let now: number;
/** What the clock says while a turn runs, when that differs from its start. */
let clock: number | null;
let memory: RegionMemory;

beforeEach(() => {
  db = new Database(":memory:");
  LocalIndex.ensureSchema(db);
  ctx = syncTestContext(db, EMPTY_NIMBUS_VAULT, "guardduty");
  aws = new FakeGuardduty();
  now = START;
  clock = null;
  memory = unreadRegion(REGION);
});
afterEach(() => db.close());

const at = (ms: number) => new Date(ms).toISOString();

/** One turn, five minutes after the last one. */
async function turn(): Promise<void> {
  now += 5 * MINUTE;
  aws.commands.length = 0;
  const run = { ctx, client: guarddutyClient(aws.run), nowMs: now, now: () => clock ?? now };
  memory = (await readRegion(run, memory)).after;
}

const threat = (n: number) => ctx.storedThreat(findingId(n));
const state = (n: number) => threat(n)?.state;
const count = (where = "1") =>
  (db.query(`SELECT COUNT(*) AS n FROM item WHERE ${where}`).get() as { n: number }).n;
const many = (n: number, from: number, over: Parameters<typeof finding>[0] = {}) =>
  Array.from({ length: n }, (_, i) => finding({ id: findingId(from + i), ...over }));
const wasWhole = () =>
  aws.asked("list-findings").some((c) => c.join(" ").includes('"SortCriteria"'));

describe("what was old when Nimbus first looked", () => {
  const baseline = (n: number) => threat(n)?.baseline;
  const seen = (n: number, lastSeen: string | null, updatedAt = at(now)) =>
    aws.put(REGION, finding({ id: findingId(n), lastSeen, updatedAt }));

  test("is marked in the first read alone: more than a day without activity, or no time", async () => {
    seen(1, at(START - DAY - MINUTE));
    seen(2, at(START - DAY + 10 * MINUTE));
    seen(3, null);
    await turn();
    expect([1, 2, 3].map(baseline)).toEqual([true, false, true]);
    seen(4, at(START - 5 * DAY));
    await turn();
    expect(wasWhole()).toBe(false);
    now += DAY;
    seen(5, at(START - 5 * DAY), at(START - 5 * DAY));
    await turn();
    expect(wasWhole()).toBe(true);
    expect([1, 2, 3, 4, 5].map(baseline)).toEqual([true, false, true, false, false]);
  });

  test("a first read that broke off is still the first", async () => {
    aws.put(REGION, ...many(60, 1, { lastSeen: at(START - 5 * DAY) }));
    let asked = 0;
    aws.instead = (args) => {
      if (args[1] !== "get-findings") return undefined;
      asked += 1;
      return asked === 2 ? { ok: false, text: "", stderr: "timed out" } : undefined;
    };
    await turn();
    expect(count()).toBe(50);
    await turn();
    expect(count("json_extract(metadata, '$.baseline') = 1")).toBe(60);
  });

  test("loses the mark once it is seen again, and never gets it back", async () => {
    const old = START - 5 * DAY;
    seen(1, at(old));
    await turn();
    seen(1, at(old)); // changed, but not seen again
    await turn();
    expect(baseline(1)).toBe(true);
    seen(1, at(now - 2 * DAY));
    await turn();
    expect(baseline(1)).toBe(false);
    now += 9 * DAY;
    await turn();
    expect(wasWhole()).toBe(true);
    expect(baseline(1)).toBe(false);
  });

  test("without a time of the last activity the mark stays until there is a recent one", async () => {
    seen(1, null);
    await turn();
    seen(1, at(now - 2 * DAY));
    await turn();
    expect(baseline(1)).toBe(true);
    seen(1, null);
    await turn();
    expect(baseline(1)).toBe(true);
    seen(1, at(now - MINUTE));
    await turn();
    expect(baseline(1)).toBe(false);
  });

  test("keeps the mark while archived and opened again", async () => {
    seen(1, at(START - 5 * DAY));
    await turn();
    aws.archive(REGION, findingId(1), at(now + MINUTE));
    await turn();
    expect([state(1), baseline(1)]).toEqual(["archived", true]);
    aws.archive(REGION, findingId(1), at(now + MINUTE), false);
    await turn();
    expect([state(1), baseline(1)]).toEqual(["open", true]);
  });

  test("stored before there was a mark: measured by now", async () => {
    seen(1, at(START - 2 * DAY));
    seen(2, at(START - 60 * MINUTE));
    await turn();
    db.run("UPDATE item SET metadata = json_remove(metadata, '$.baseline')");
    seen(1, at(START - 2 * DAY));
    seen(2, at(START - 60 * MINUTE));
    await turn();
    expect([1, 2].map(baseline)).toEqual([true, false]);
  });
});

test("what is written carries the time of writing, not the start of the run", async () => {
  aws.put(REGION, ...many(2, 1));
  clock = START + 7 * MINUTE;
  await turn();
  expect([1, 2].map((n) => threat(n)?.row.syncedAt)).toEqual([clock, clock]);
  aws.archive(REGION, findingId(1), null);
  aws.region(REGION).findings.delete(findingId(2));
  clock = START + 14 * MINUTE;
  await turn();
  expect([1, 2].map(state)).toEqual(["archived", "gone"]);
  expect([1, 2].map((n) => threat(n)?.row.syncedAt)).toEqual([clock, clock]);
});
