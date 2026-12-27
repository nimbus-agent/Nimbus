import { describe, expect, test } from "bun:test";
import { DEFAULT_MONDAY_CONFIG } from "../config/monday-toml.ts";
import { RateLimitError, UnauthenticatedError } from "../sync/types.ts";
import { mondayStatusDetail } from "./monday-sync.ts";
import {
  board,
  DAY_START,
  FakeMonday,
  HOUR,
  item,
  mondayHarness,
  TOKEN,
} from "./testing/monday-sync.test-helpers.ts";

const RECENT = DAY_START - HOUR;
const MIDNIGHT = DAY_START + 24 * HOUR;

async function failure(run: Promise<unknown>): Promise<unknown> {
  return await run.then(
    () => undefined,
    (err: unknown) => err,
  );
}

describe("monday sync: the call budget", () => {
  const oneBoard = (total: number | null): FakeMonday => {
    const fake = new FakeMonday([board("1", [item("10", RECENT)])]);
    fake.total = total;
    return fake;
  };

  /** Follows `nextSyncAt` from just after midnight until the day ends. */
  async function simulateDay(fake: FakeMonday, forget = 0): Promise<number> {
    const h = mondayHarness(fake);
    let cursor: string | null = null;
    let runs = 0;
    while (h.clock.now < MIDNIGHT && runs < 1000) {
      const result = await h.run(cursor);
      runs += 1;
      // `sync --full` and `index rebody` clear the cursor.
      cursor = runs % Math.max(1, forget) === 0 && forget > 0 ? null : result.cursor;
      h.clock.now = result.nextSyncAt ?? MIDNIGHT;
    }
    return runs;
  }

  test.each([
    [200, 40],
    [1000, 200],
    [10_000, 2000],
    [25_000, 5000],
  ])("a day on a %i-call account stays within a fifth (%i)", async (total, allowance) => {
    const fake = oneBoard(total);
    const runs = await simulateDay(fake);
    expect(fake.calls.length).toBeLessThanOrEqual(allowance);
    expect(runs).toBeGreaterThan(Math.min(allowance, 100) / 2);
  });

  test("clearing the cursor in the middle of the day does not start a new budget", async () => {
    const fake = oneBoard(200);
    await simulateDay(fake, 3);
    expect(fake.calls.length).toBeLessThanOrEqual(40);
  });

  test("[monday] daily_calls replaces the fifth", async () => {
    const fake = oneBoard(1000);
    const h = mondayHarness(fake, { config: { ...DEFAULT_MONDAY_CONFIG, dailyCalls: 3 } });
    const first = await h.run(null);
    expect(fake.calls).toHaveLength(3);
    expect(first.nextSyncAt).toBe(MIDNIGHT);
  });

  test("a sync asked for past the budget makes one call and waits for midnight", async () => {
    const fake = oneBoard(1000);
    const h = mondayHarness(fake, { config: { ...DEFAULT_MONDAY_CONFIG, dailyCalls: 3 } });
    const first = await h.run(null);
    const before = fake.calls.length;
    const err = await failure(h.run(first.cursor));
    expect(err).toBeInstanceOf(RateLimitError);
    expect((err as RateLimitError).retryAfter.getTime()).toBe(MIDNIGHT);
    expect((err as RateLimitError).reason).toContain("call budget is used up (4 of 3)");
    expect(fake.calls.length - before).toBe(1);
    expect(fake.calls.at(-1)?.query).toContain("platform_api");
  });

  test("stops when the whole account has used 90 percent", async () => {
    const fake = oneBoard(1000);
    fake.consumption = 900;
    const h = mondayHarness(fake);
    const err = await failure(h.run(null));
    expect(err).toBeInstanceOf(RateLimitError);
    expect(String(err)).toContain("your whole account");
    expect(fake.calls).toHaveLength(1);
  });

  test("its own calls since the limit was read count towards the 90 percent", async () => {
    const fake = oneBoard(1000);
    fake.consumption = 897;
    const h = mondayHarness(fake);
    const first = await h.run(null);
    // monday says 898 with the first call; the board list and the items make it 900.
    expect(fake.calls).toHaveLength(3);
    expect(first.nextSyncAt).toBe(MIDNIGHT);
  });

  test("a new day starts a new budget", async () => {
    const fake = oneBoard(1000);
    const h = mondayHarness(fake, { config: { ...DEFAULT_MONDAY_CONFIG, dailyCalls: 3 } });
    const first = await h.run(null);
    h.clock.now = MIDNIGHT + 1000;
    const second = await h.run(first.cursor);
    expect(second.cursor).not.toBeNull();
    expect(h.context().callBudget().read("2026-12-02").calls).toBeLessThanOrEqual(3);
  });

  test("a refused limit query counts as 1000, and as 200 once the day's limit is hit", async () => {
    const fake = oneBoard(null);
    const h = mondayHarness(fake);
    const first = await h.run(null);
    const budget = () => h.context().callBudget().read("2026-12-01");
    expect(mondayStatusDetail(first.cursor, budget())["dailyCallBudget"]).toBe(200);

    h.clock.now += HOUR;
    fake.failures.push({
      status: 429,
      body: { errors: [{ message: "limit", extensions: { code: "DAILY_LIMIT_EXCEEDED" } }] },
    });
    const err = await failure(h.run(first.cursor));
    expect(err).toBeInstanceOf(RateLimitError);
    expect((err as RateLimitError).retryAfter.getTime()).toBe(MIDNIGHT);
    expect((err as RateLimitError).resumeCursor).toBeDefined();
    expect(mondayStatusDetail(first.cursor, budget())["dailyCallBudget"]).toBe(40);
  });

  test("another rate error waits as long as monday says", async () => {
    const fake = oneBoard(1000);
    const h = mondayHarness(fake);
    fake.failures.push({
      status: 429,
      body: { errors: [{ message: "Rate limit", extensions: { retry_in_seconds: 17 } }] },
    });
    const err = await failure(h.run(null));
    expect((err as RateLimitError).retryAfter.getTime()).toBe(h.clock.now + 17_000);
  });

  test("every run that is signed in makes a call; one that is not makes none", async () => {
    const fake = new FakeMonday([]);
    const h = mondayHarness(fake);
    let cursor = (await h.run(null)).cursor;
    for (let n = 0; n < 3; n += 1) {
      const before = fake.calls.length;
      h.clock.now += HOUR;
      cursor = (await h.run(cursor)).cursor;
      expect(fake.calls.length).toBeGreaterThan(before);
    }
    h.secrets["monday.user_id"] = null;
    const before = fake.calls.length;
    await h.run(cursor);
    expect(fake.calls).toHaveLength(before);
  });
});

describe("monday sync: sign-in changes and refusals", () => {
  test("another account's cursor is thrown away", async () => {
    const fake = new FakeMonday([board("1", [item("10", RECENT)])]);
    const h = mondayHarness(fake);
    const first = await h.run(null);
    h.db.run("DELETE FROM item WHERE service = 'monday'");
    h.secrets["monday.user_id"] = "43";
    h.clock.now += HOUR;
    await h.run(first.cursor);
    expect(h.ids()).toEqual(["10"]);
  });

  test("a run overtaken by another sign-in keeps nothing", async () => {
    const fake = new FakeMonday([board("1", [item("10", RECENT)])]);
    const h = mondayHarness(fake);
    const original = fake.fetch;
    Object.assign(fake, {
      fetch: async (url: string, init?: RequestInit) => {
        h.secrets["monday.user_id"] = "43";
        return await original(url, init);
      },
    });
    const result = await h.run(null);
    expect(result.cursor).toBeNull();
    expect(result.nextSyncAt).toBe(h.clock.now);
  });

  test("a refused token keeps the place and never quotes the token", async () => {
    const fake = new FakeMonday([board("1", [item("10", RECENT)])]);
    const h = mondayHarness(fake);
    fake.failures.push({ status: 401, body: { errors: [{ message: `bad token ${TOKEN}` }] } });
    const err = await failure(h.run(null));
    expect(err).toBeInstanceOf(UnauthenticatedError);
    expect((err as UnauthenticatedError).resumeCursor).toBeDefined();
    // A rate limit is the one reply monday is quoted from.
    fake.failures.push({ status: 429, body: { errors: [{ message: `slow down, ${TOKEN}` }] } });
    const limited = await failure(h.run(null));
    expect(limited).toBeInstanceOf(RateLimitError);
    expect(String(limited)).toContain("[redacted]");
    expect(String(limited)).not.toContain(TOKEN);
  });
});
