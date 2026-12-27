/** How far back `[connectors.discord] history_days` reads, against a fake Discord. */
import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";

import { RateLimitError, type SyncResult } from "../sync/types.ts";
import {
  createMemoryIndexDb,
  createStubVault,
  syncTestContext,
} from "./connector-sync-test-helpers.ts";
import { discordIdAt } from "./discord-message-dates.ts";
import { createDiscordSyncable } from "./discord-sync.ts";
import { decodeNimbusJsonCursorPayload, encodeNimbusJsonCursor } from "./nimbus-json-cursor.ts";
import { ENABLED_VAULT } from "./testing/discord-sync.test-helpers.ts";
import {
  FakeDiscord,
  idAt,
  json,
  type Message,
  message,
  RecordingLimiter,
} from "./testing/fake-discord.ts";

type Days = number | "all";
type Older = { before?: string; start?: true };
type State = {
  lastMsgByChannel: Record<string, string>;
  olderByChannel?: Record<string, Older>;
  phase?: string;
  olderStored?: boolean;
  olderDue?: boolean;
};

const PREFIX = "nimbus-dsc1:";
const DAY = 86_400_000;
const NOW = Date.UTC(2026, 5, 1, 12);

let db: Database;
let discord: FakeDiscord;
const realFetch = globalThis.fetch;

beforeEach(() => {
  setSystemTime(new Date(NOW));
  db = createMemoryIndexDb();
  discord = new FakeDiscord();
  globalThis.fetch = discord.fetch as unknown as typeof fetch;
});
afterEach(() => {
  setSystemTime();
  globalThis.fetch = realFetch;
  db.close();
});

function run(cursor: string | null, historyDays?: Days): Promise<SyncResult> {
  return createDiscordSyncable({
    ensureDiscordMcpRunning: async () => {},
    ...(historyDays === undefined ? {} : { historyDays }),
  }).sync(
    {
      ...syncTestContext(db, createStubVault(ENABLED_VAULT), "discord"),
      rateLimiter: new RecordingLimiter({
        discord: { requestsPerMinute: 60_000, burstSize: 1000 },
      }),
    },
    cursor,
  );
}

type Settled = { cursor: string; upserted: number; runs: number };

/** Every run until there is no more work, holding each to the cap. */
async function settle(cursor: string | null, days?: Days): Promise<Settled> {
  let upserted = 0;
  let at = cursor;
  for (let runs = 1; runs <= 60; runs++) {
    const asked = discord.requests.length;
    const r = await run(at, days);
    expect(discord.requests.length - asked).toBeLessThanOrEqual(8);
    upserted += r.itemsUpserted;
    at = r.cursor;
    if (!r.hasMore) return { cursor: at ?? "", upserted, runs };
  }
  throw new Error("the reading never ended");
}

/** Runs until the round's cursor is cleared, whatever `hasMore` says about the next one. */
async function oneRound(cursor: string | null, days?: Days): Promise<SyncResult> {
  let r = await run(cursor, days);
  for (let i = 0; i < 40 && guildIds(r.cursor).length > 0; i++) r = await run(r.cursor, days);
  return r;
}

const state = (cursor: string | null): State =>
  decodeNimbusJsonCursorPayload(cursor ?? "", PREFIX) as State;
const guildIds = (cursor: string | null): string[] =>
  (state(cursor) as unknown as { guildIds: string[] }).guildIds;
const older = (cursor: string | null, channel = "c"): Older | undefined =>
  state(cursor).olderByChannel?.[channel];
const cursorWith = (extra: Record<string, unknown>): string =>
  encodeNimbusJsonCursor(PREFIX, {
    guildIds: [],
    guildIndex: 0,
    channelIds: [],
    channelIndex: 0,
    lastMsgByChannel: {},
    ...extra,
  });

const storedIds = (channel = "c"): string[] =>
  db
    .query<{ external_id: string }, [string]>(
      "SELECT external_id FROM item WHERE service = 'discord' AND external_id LIKE ? ORDER BY modified_at",
    )
    .all(`${channel}:%`)
    .map((r) => r.external_id.slice(channel.length + 1));
/** `n` messages, evenly spread over the `days` before `until`, oldest first. */
const spread = (n: number, days: number, until = NOW): Message[] =>
  Array.from({ length: n }, (_, i) => message(Math.floor(until - ((n - i) * days * DAY) / n)));
const within = (all: Message[], days: number, at = NOW): string[] =>
  all.filter((m) => BigInt(m.id) >= BigInt(discordIdAt(at - days * DAY))).map((m) => m.id);
const olderRequests = (): string[] => discord.requests.filter((r) => r.endsWith("<"));
const refusal = (status: number) => (): Response => json({ message: "no" }, status);

describe("history_days", () => {
  test("90 by default: exactly the messages of the last 90 days", async () => {
    const all = spread(230, 120);
    discord.servers["g"] = { c: all };
    const first = await settle(null);
    expect(storedIds()).toEqual(within(all, 90));
    expect(first.upserted).toBe(within(all, 90).length);
    discord.requests = [];
    const next = await settle(first.cursor);
    expect([next.upserted, next.runs]).toEqual([0, 1]);
    expect(olderRequests()).toEqual([]);
  });

  test("the newest 50 are read when they are all older than that", async () => {
    const all = spread(230, 120, NOW - 200 * DAY);
    discord.servers["g"] = { c: all };
    const r = await settle(null);
    expect(storedIds()).toEqual(all.slice(-50).map((m) => m.id));
    expect(r.runs).toBe(1);
    expect(olderRequests()).toEqual([]);
  });

  test("raising it reads the rest, each message once; lowering it deletes nothing", async () => {
    const all = spread(630, 300);
    discord.servers["g"] = { c: all };
    const at90 = await settle(null);
    const at200 = await settle(at90.cursor, 200);
    expect(storedIds()).toEqual(within(all, 200));
    expect(at90.upserted + at200.upserted).toBe(within(all, 200).length);
    const lowered = await settle(at200.cursor, 1);
    expect(lowered.upserted).toBe(0);
    expect(storedIds()).toEqual(within(all, 200));
    const rest = await settle(lowered.cursor, "all");
    expect(storedIds()).toEqual(all.map((m) => m.id));
    expect(at90.upserted + at200.upserted + rest.upserted).toBe(630);
    expect(older(rest.cursor)).toEqual({ start: true });
    discord.requests = [];
    await settle(rest.cursor, "all");
    expect(olderRequests()).toEqual([]);
  });

  test("a week later no older page is asked for", async () => {
    discord.servers["g"] = { c: spread(230, 120) };
    const first = await settle(null);
    setSystemTime(new Date(NOW + 7 * DAY));
    discord.requests = [];
    await settle(first.cursor);
    expect(olderRequests()).toEqual([]);
  });

  test("a page whose last message is exactly at the edge stores it and ends the reading", async () => {
    const edge = message(NOW - 30 * DAY);
    const all = [...spread(100, 20, NOW - 40 * DAY), edge, ...spread(149, 29)];
    discord.servers["g"] = { c: all };
    const r = await settle(null, 30);
    expect(edge.id).toBe(discordIdAt(NOW - 30 * DAY));
    expect(storedIds()).toEqual(all.slice(-150).map((m) => m.id));
    expect(older(r.cursor)).toEqual({ before: edge.id });
    expect(olderRequests()).toHaveLength(1);
  });

  test("the depth the connector reports follows it", () => {
    const depth = (historyDays?: Days): number =>
      createDiscordSyncable({
        ensureDiscordMcpRunning: async () => {},
        ...(historyDays === undefined ? {} : { historyDays }),
      }).initialSyncDepthDays;
    expect([depth(), depth(7), depth("all")]).toEqual([90, 7, 3650]);
  });
});

describe("rounds", () => {
  test("every channel has its newest messages first, then one older page a round", async () => {
    const long = spread(400, 60);
    const short = spread(10, 5);
    discord.servers["g"] = { a: long, b: short };
    const first = await oneRound(null);
    expect(first.hasMore).toBe(true);
    expect(storedIds("a")).toHaveLength(50);
    expect(storedIds("b")).toHaveLength(10);
    expect(olderRequests()).toEqual([]);
    const second = await oneRound(first.cursor);
    expect(storedIds("a")).toHaveLength(150);
    expect(olderRequests()).toEqual(["channel:a<"]);
    expect(state(second.cursor).olderStored).toBeUndefined();
    expect(state(second.cursor).olderDue).toBeUndefined();
    await settle(second.cursor);
    expect(storedIds("a")).toEqual(long.map((m) => m.id));
  });

  test("more than 50 new messages give one older page in that visit, also over two runs", async () => {
    discord.servers["g"] = { a: spread(120, 30), b: spread(120, 30) };
    const start = await oneRound(null);
    discord.servers["g"]["a"]?.push(...spread(200, 0.5, NOW + DAY));
    discord.requests = [];
    const cut = await run(start.cursor);
    expect(discord.requests).toEqual([
      "guilds",
      "guild:g",
      ...Array.from({ length: 5 }, () => "channel:a>"),
      "channel:a<",
    ]);
    expect(cut.hasMore).toBe(true);
    discord.requests = [];
    await settle(cut.cursor);
    expect(discord.requests.slice(0, 2)).toEqual(["channel:b>", "channel:b<"]);
    expect([storedIds("a").length, storedIds("b").length]).toEqual([320, 120]);
  });

  test("the cap can fall right before the older page", async () => {
    discord.servers["g"] = { a: spread(1, 1), c: spread(200, 30) };
    const first = await oneRound(null);
    discord.servers["g"]["c"]?.push(...spread(200, 0.5, NOW + DAY));
    const cut = await run(first.cursor);
    expect(discord.requests.at(-1)).toBe("channel:c>");
    expect(state(cut.cursor).phase).toBe("older");
    discord.requests = [];
    await settle(cut.cursor);
    expect(discord.requests[0]).toBe("channel:c<");
    expect(storedIds()).toHaveLength(400);
  });

  test("an older page that is no longer due is not asked for", async () => {
    const cut = cursorWith({
      guildIds: ["g"],
      channelIds: ["c"],
      lastMsgByChannel: { c: idAt(NOW) },
      olderByChannel: { c: { before: idAt(NOW - 60 * DAY) } },
      phase: "older",
    });
    discord.servers["g"] = { c: spread(200, 100) };
    const r = await run(cut, 30);
    expect(discord.requests).toEqual([]);
    expect(r.hasMore).toBe(false);
    expect(state(r.cursor).phase).toBeUndefined();
    expect((await run(cut, 90)).itemsUpserted).toBeGreaterThan(0);
  });

  test("a rate limit on an older page: the next run asks for that page again", async () => {
    const all = spread(300, 60);
    discord.servers["g"] = { c: all };
    const first = await oneRound(null);
    discord.fault(
      "channel:c",
      () => json([]),
      () => json({ retry_after: 30 }, 429),
    );
    const err = await run(first.cursor).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RateLimitError);
    const resume = (err as RateLimitError).resumeCursor ?? "";
    expect(state(resume).phase).toBe("older");
    discord.requests = [];
    await settle(resume);
    expect(discord.requests[0]).toBe("channel:c<");
    expect(discord.bounds[0]).toBe(discord.bounds[1] ?? "");
    expect(storedIds()).toEqual(all.map((m) => m.id));
  });

  test.each([403, 500])(
    "a channel whose older page answers HTTP %d does not keep it busy",
    async (code) => {
      discord.servers["g"] = { c: spread(300, 60), d: spread(3, 1) };
      const first = await oneRound(null);
      discord.fault("channel:c", () => json([]), refusal(code));
      const r = await run(first.cursor);
      expect(r.hasMore).toBe(false);
      expect(older(r.cursor)).toEqual(older(first.cursor) ?? {});
      await settle(r.cursor);
      expect(storedIds()).toHaveLength(300);
    },
  );

  test("a channel whose new messages fail gets no older page", async () => {
    discord.servers["g"] = { c: spread(300, 60), d: spread(3, 1) };
    const first = await oneRound(null);
    discord.fault("channel:c", refusal(500));
    const r = await run(first.cursor);
    expect(olderRequests()).toEqual([]);
    expect(r.hasMore).toBe(false);
  });
});

describe("where the older reading starts", () => {
  test("a cursor from before this setting, with 130 new messages waiting", async () => {
    const all = spread(200, 60);
    const saved = all.at(-1)?.id ?? "";
    const fresh = spread(130, 0.5, NOW + DAY);
    discord.servers["g"] = { c: [...all, ...fresh] };
    const r = await settle(cursorWith({ lastMsgByChannel: { c: saved } }));
    expect(storedIds()).toEqual([...all, ...fresh].map((m) => m.id));
    expect(discord.bounds[0]).toBe(String(BigInt(saved) + 1n));
    expect(r.upserted).toBe(330);
  });

  test("a Discord connected before this setting has its stored messages read once more, not twice", async () => {
    const all = spread(20, 5);
    const saved = cursorWith({ lastMsgByChannel: { c: all.at(-1)?.id ?? "" } });
    discord.servers["g"] = { c: all };
    await settle(null);
    const last = all.at(-1);
    const stored = (): unknown =>
      db.query("SELECT body FROM item WHERE external_id = ?").get(`c:${last?.id ?? ""}`);
    if (last !== undefined) last["content"] = "edited since";
    const upgraded = await settle(saved);
    expect(stored()).toEqual({ body: "edited since" });
    expect(storedIds()).toHaveLength(20);
    if (last !== undefined) last["content"] = "edited again";
    expect((await settle(upgraded.cursor)).upserted).toBe(0);
    expect(stored()).toEqual({ body: "edited since" });
  });

  test("an empty channel has nothing older", async () => {
    discord.servers["g"] = { c: [] };
    const first = await settle(null);
    expect(older(first.cursor)).toEqual({ start: true });
    discord.servers["g"]["c"]?.push(...spread(60, 0.01, NOW + DAY));
    setSystemTime(new Date(NOW + DAY));
    const next = await settle(first.cursor, "all");
    expect(next.upserted).toBe(60);
    expect(olderRequests()).toEqual([]);
  });

  test("a channel that ends exactly with a full page asks once more", async () => {
    discord.servers["g"] = { c: spread(150, 30) };
    const r = await settle(null, "all");
    expect(olderRequests()).toHaveLength(2);
    expect(r.upserted).toBe(150);
    expect(older(r.cursor)).toEqual({ start: true });
  });

  test("a short last page with an entry that cannot be stored ends the reading", async () => {
    const all = spread(80, 30);
    delete all[0]?.["author"];
    discord.servers["g"] = { c: all };
    const r = await settle(null, "all");
    expect(olderRequests()).toHaveLength(1);
    expect(older(r.cursor)).toEqual({ start: true });
    expect(storedIds()).toHaveLength(79);
  });

  test("bad ids in the cursor are dropped, not used", async () => {
    const all = spread(120, 30);
    discord.servers["g"] = { c: all, d: all.slice(0, 3) };
    const last = all.at(-1)?.id ?? "";
    const r = await settle(
      cursorWith({
        lastMsgByChannel: { c: last, d: "12x" },
        olderByChannel: { c: { before: "-7" }, d: 5, e: { start: true }, f: {} },
        phase: "sideways",
        olderDue: "yes",
      }),
    );
    expect(discord.bounds[0]).toBe(String(BigInt(last) + 1n));
    expect(discord.requests).toContain("channel:d");
    expect(storedIds()).toHaveLength(120);
    expect(storedIds("d")).toHaveLength(3);
    expect(older(r.cursor, "e")).toEqual({ start: true });
    expect(older(r.cursor, "f")).toBeUndefined();
    expect(older(cursorWith({ olderByChannel: 5 }))).toBeUndefined();
    await settle(cursorWith({ lastMsgByChannel: { c: last }, olderByChannel: ["x"] }));
  });

  test("a bad id in an older page is passed over; a page of only bad ids is a failed read", async () => {
    const all = spread(300, 60);
    discord.servers["g"] = { c: all };
    const first = await oneRound(null);
    const page = all.slice(150, 250).toReversed();
    const bad = { ...message(NOW), id: "not-an-id" };
    discord.fault(
      "channel:c",
      () => json([]),
      () => json([...page.slice(0, 99), bad, "text"]),
    );
    const second = await oneRound(first.cursor);
    expect(older(second.cursor)).toEqual({ before: page[98]?.id ?? "" });
    expect(storedIds()).not.toContain("not-an-id");
    discord.fault(
      "channel:c",
      () => json([]),
      () => json([bad]),
    );
    const third = await oneRound(second.cursor);
    expect(third.hasMore).toBe(false);
    expect(older(third.cursor)).toEqual(older(second.cursor) ?? {});
    await settle(third.cursor);
    expect(storedIds()).toHaveLength(300);
  });

  test("a first page of only bad ids does not say where older messages start", async () => {
    discord.servers["g"] = { c: spread(20, 5) };
    discord.fault("channel:c", () => json([{ ...message(NOW), id: "x1" }]));
    const first = await oneRound(null);
    expect(older(first.cursor)).toBeUndefined();
    await settle(first.cursor);
    expect(storedIds()).toHaveLength(21);
  });

  test("an answer that ignores `before` does not keep the connector busy", async () => {
    const all = spread(300, 60);
    discord.servers["g"] = { c: all };
    const first = await oneRound(null);
    const newest = all.slice(-100).toReversed();
    const same = [...newest.slice(0, 50), ...newest.slice(0, 50)];
    discord.fault(
      "channel:c",
      () => json([]),
      () => json(same),
    );
    const r = await run(first.cursor);
    expect(r.hasMore).toBe(false);
    expect(older(r.cursor)).toEqual(older(first.cursor) ?? {});
  });
});
