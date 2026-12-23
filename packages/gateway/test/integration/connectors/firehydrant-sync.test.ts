/** The FireHydrant incident sync against a fake API: windows of time, pages, failures and what is indexed. */
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import pino from "pino";
import { mapFirehydrantIncident } from "../../../src/connectors/firehydrant-incident-mapping.ts";
import {
  createFirehydrantSyncable,
  FIREHYDRANT_MAX_PAGES,
  firehydrantIsBehind,
} from "../../../src/connectors/firehydrant-sync.ts";
import { LocalIndex } from "../../../src/index/local-index.ts";
import { ProviderRateLimiter } from "../../../src/sync/rate-limiter.ts";
import { buildSyncCapabilities } from "../../../src/sync/sync-capabilities.ts";
import { RateLimitError, type SyncContext, UnauthenticatedError } from "../../../src/sync/types.ts";
import { createMockVault } from "../../../src/vault/mock.ts";

const NOW = Date.parse("2026-12-23T12:00:00Z");
const DAY = 86_400_000;
const HOUR = 3_600_000;

class NoWait extends ProviderRateLimiter {
  override async acquire(): Promise<void> {}
}

const incident = (id: string, over: object = {}) => ({
  id,
  number: 42,
  name: "Checkout is down",
  summary: "Payments fail",
  description: "Seen from 198.51.100.4",
  severity: "SEV1",
  current_milestone: "resolved",
  active: false,
  started_at: "2026-12-22T10:00:00Z",
  incident_url: "https://app.firehydrant.io/incidents/42",
  created_by: { name: "Dana", email: "dana@acme.example" },
  tag_list: ["pci"],
  services: [{ id: "s", name: "checkout" }],
  lifecycle_phases: [
    { type: "started", milestones: [{ occurred_at: "2026-12-22T10:00:00Z" }] },
    {
      name: "Post-Incident",
      milestones: [
        {
          slug: "learned",
          occurred_at: "2026-12-22T15:00:00Z",
          updated_by: { email: "x@y.example" },
        },
        { slug: "fixed", occurred_at: "2026-12-22T12:00:00Z" },
      ],
    },
    { type: "closed", milestones: [{ slug: "done", occurred_at: null }] },
  ],
  ...over,
});

let db: Database;
let ctx: SyncContext;
let asked: URL[];
const vault = createMockVault();
const realFetch = globalThis.fetch;

beforeEach(async () => {
  db = new Database(":memory:");
  LocalIndex.ensureSchema(db);
  asked = [];
  await vault.set("firehydrant.token", "fhb-1");
  ctx = {
    ...buildSyncCapabilities({ vault, db, depth: "full" }, "firehydrant"),
    logger: pino({ level: "silent" }),
    rateLimiter: new NoWait(),
    depth: "full",
    sandboxCwd: "",
    credentialFor: () => ({ credential: "personal" }),
    runTeamList: async () => [],
  };
});
afterEach(() => {
  globalThis.fetch = realFetch;
  db.close();
});

/** One pass; `pages` is how many pages the window has. */
async function sync(cursor: string | null, answer: number | (() => Response), now = NOW) {
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    expect(init).toMatchObject({ redirect: "manual", headers: { Authorization: "Bearer fhb-1" } });
    asked.push(new URL(String(input)));
    if (typeof answer !== "number") return answer();
    const id = `i${String(asked.length)}`;
    return Response.json({ data: [incident(id)], pagination: { pages: answer } });
  }) as typeof fetch;
  const s = createFirehydrantSyncable({
    ensureFirehydrantMcpRunning: async () => {},
    now: () => now,
  });
  asked = [];
  return s.sync(ctx, cursor);
}
const window = (): number[] =>
  ["updated_after", "updated_before"].map((k) => Date.parse(asked[0]?.searchParams.get(k) ?? ""));

describe("the windows", () => {
  test("the first is 90 days; the next starts ten minutes before the last end", async () => {
    const first = await sync(null, 2);
    expect(window()).toEqual([NOW - 90 * DAY, NOW]);
    expect(asked.map((u) => u.searchParams.get("page"))).toEqual(["1", "2"]);
    expect(first).toMatchObject({ itemsUpserted: 2, hasMore: false });
    expect(firehydrantIsBehind(first.cursor, NOW)).toBe(false);
    await sync(first.cursor, 1, NOW + HOUR);
    expect(window()).toEqual([NOW - HOUR / 6, NOW + HOUR]);
  });

  test("one with too many pages is asked for again at half the length, then catches up", async () => {
    const tooMany = await sync(null, FIREHYDRANT_MAX_PAGES + 1);
    expect(tooMany).toMatchObject({ hasMore: true, truncated: "firehydrant_page_cap" });
    expect(firehydrantIsBehind(tooMany.cursor, NOW)).toBe(true);
    let cursor = tooMany.cursor;
    await sync(cursor, 1).then((r) => (cursor = r.cursor));
    expect(window()).toEqual([NOW - 90 * DAY, NOW - 45 * DAY]);
    for (let i = 0; i < 3 && firehydrantIsBehind(cursor, NOW); i += 1) {
      cursor = (await sync(cursor, 1)).cursor;
    }
    expect(window()[1]).toBe(NOW);
    expect(firehydrantIsBehind(cursor, NOW)).toBe(false);
  });

  test("the smallest one moves on, and says for 90 days that something was left out", async () => {
    let cursor: string | null = null;
    let left: number[] = [];
    for (let i = 0; i < 40; i += 1) {
      cursor = (await sync(cursor, FIREHYDRANT_MAX_PAGES + 1)).cursor;
      const [from = 0, to = 0] = window();
      left = [from, to];
      if (to - from <= HOUR) break;
    }
    expect(left[0]).toBe(NOW - 90 * DAY);
    await sync(cursor, 1);
    expect(window()[0]).toBe((left[1] ?? 0) - HOUR / 6);
    let caughtUp = cursor;
    for (let i = 0; i < 40; i += 1) caughtUp = (await sync(caughtUp, 1)).cursor;
    expect(window()[1]).toBe(NOW);
    expect(firehydrantIsBehind(caughtUp, NOW)).toBe(true);
    expect(firehydrantIsBehind(caughtUp, NOW + 91 * DAY)).toBe(false);
  });

  test("one whose count changes between two pages is asked for again, shorter", async () => {
    const out = await sync(null, () =>
      Response.json({
        data: [incident(`i${String(asked.length)}`)],
        pagination: { pages: 3, count: 500 - asked.length },
      }),
    );
    expect(asked).toHaveLength(2);
    expect(out).toMatchObject({ hasMore: true, itemsUpserted: 2 });
    await sync(out.cursor, 1);
    expect(window()).toEqual([NOW - 90 * DAY, NOW - 45 * DAY]);
  });

  test("without a page count, a full page has another behind it", async () => {
    const full = Array.from({ length: 200 }, (_, i) => incident(`x${String(i)}`));
    await sync(null, () => Response.json({ data: asked.length === 1 ? full : [] }));
    expect(asked).toHaveLength(2);
  });
});

test.each([
  ["the server fails", () => new Response("", { status: 500 }), "HTTP 500"],
  ["not JSON", () => new Response("<html>"), "could not be read"],
  ["no list", () => Response.json({ data: null }), "no incident list"],
])("%s: a failed sync", async (_what, answer, says) => {
  await expect(sync(null, answer)).rejects.toThrow(says);
});

test("a refused key, a rate limit, and no key", async () => {
  await expect(sync(null, () => new Response("", { status: 401 }))).rejects.toBeInstanceOf(
    UnauthenticatedError,
  );
  await expect(sync(null, () => new Response("", { status: 429 }))).rejects.toBeInstanceOf(
    RateLimitError,
  );
  await vault.set("firehydrant.token", " ");
  expect(await sync("kept", 1)).toMatchObject({ cursor: "kept", itemsUpserted: 0 });
  expect(asked).toEqual([]);
  expect(firehydrantIsBehind("kept", NOW)).toBe(false);
});

describe("an incident in the index", () => {
  test("has its text, times, services and tags, and no person", async () => {
    await sync(null, 1);
    const row = db
      .query<{ type: string; body: string; metadata: string }, []>(
        "SELECT type, body, metadata FROM item",
      )
      .get();
    expect(row).toMatchObject({
      type: "response_incident",
      body: "Payments fail\n\nSeen from 198.51.100.4",
    });
    expect(JSON.parse(row?.metadata ?? "{}")).toMatchObject({
      number: 42,
      started_at: Date.parse("2026-12-22T10:00:00Z"),
      resolved_at: Date.parse("2026-12-22T12:00:00Z"),
      closed_at: null,
      services: ["checkout"],
      tags: ["pci"],
    });
    expect(JSON.stringify(row)).not.toContain("dana@acme.example");
  });

  test("sparse ones are kept, one without an id is not", () => {
    expect(mapFirehydrantIncident({ name: "x" }, NOW)).toBeNull();
    expect(mapFirehydrantIncident(null, NOW)).toBeNull();
    expect(
      mapFirehydrantIncident({ id: "a", incident_url: "javascript:alert(1)" }, NOW),
    ).toMatchObject({
      title: "Incident a",
      body: "",
      modifiedAt: NOW,
      metadata: { active: null, resolved_at: null, services: [], tags: [] },
    });
    expect(
      mapFirehydrantIncident({ id: "a", incident_url: "javascript:x" }, NOW),
    ).not.toHaveProperty("url");
    const closed = { type: "closed", milestones: [{ occurred_at: "2026-12-23T00:00:00Z" }] };
    expect(
      mapFirehydrantIncident({ id: "a", lifecycle_phases: [closed] }, 1)?.metadata,
    ).toMatchObject({
      resolved_at: Date.parse("2026-12-23T00:00:00Z"),
      closed_at: Date.parse("2026-12-23T00:00:00Z"),
    });
  });
});
