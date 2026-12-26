/**
 * What a Discord sync remembers and what it dates: against a fake Discord that answers like the real
 * one (newest first; `after` gives the messages directly after that id). B90 and B91.
 */
import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { type Provider, ProviderRateLimiter } from "../sync/rate-limiter.ts";
import { RateLimitError, SyncRequestFailedError, type SyncResult } from "../sync/types.ts";
import {
  createMemoryIndexDb,
  createStubVault,
  syncTestContext,
} from "./connector-sync-test-helpers.ts";
import { createDiscordSyncable } from "./discord-sync.ts";
import { decodeNimbusJsonCursorPayload, encodeNimbusJsonCursor } from "./nimbus-json-cursor.ts";
import { ENABLED_VAULT } from "./testing/discord-sync.test-helpers.ts";

const EPOCH = 1_420_070_400_000;
const T0 = Date.UTC(2025, 7, 30, 10, 28, 52);

type Message = Record<string, unknown> & { id: string };
type Fault = () => Response;

function idAt(ms: number, seq = 0): string {
  return String((BigInt(ms - EPOCH) << 22n) + BigInt(seq));
}

function message(ms: number, extra: Record<string, unknown> = {}): Message {
  return {
    id: idAt(ms),
    content: "text",
    author: { id: "u1", username: "someone" },
    timestamp: new Date(ms).toISOString(),
    edited_timestamp: null,
    ...extra,
  };
}

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status });

class FakeDiscord {
  /** Server id to its channels; a channel's messages, oldest first. */
  readonly servers: Record<string, Record<string, Message[]>> = {};
  readonly faults = new Map<string, Fault[]>();
  requests: string[] = [];

  /** The next answers to `path` (`guilds`, `guild:<id>`, `channel:<id>`), before the real ones. */
  fault(path: string, ...answers: Fault[]): void {
    this.faults.set(path, answers);
  }

  private channel(id: string): Message[] {
    for (const s of Object.values(this.servers)) if (s[id] !== undefined) return s[id];
    return [];
  }

  readonly fetch = async (input: unknown): Promise<Response> => {
    const u = new URL(String(input));
    const guild = /\/guilds\/([^/]+)\/channels$/.exec(u.pathname)?.[1];
    const channel = /\/channels\/([^/]+)\/messages$/.exec(u.pathname)?.[1];
    let key = "guilds";
    if (guild !== undefined) key = `guild:${guild}`;
    else if (channel !== undefined) key = `channel:${channel}`;
    const after = u.searchParams.get("after");
    this.requests.push(after === null ? key : `${key}>`);
    const fault = this.faults.get(key)?.shift();
    if (fault !== undefined) return fault();
    if (guild !== undefined) {
      return json(Object.keys(this.servers[guild] ?? {}).map((id) => ({ id, type: 0 })));
    }
    if (channel === undefined) return json(Object.keys(this.servers).map((id) => ({ id })));
    const all = this.channel(channel);
    const limit = Number(u.searchParams.get("limit"));
    const page =
      after === null
        ? all.slice(-limit)
        : all.filter((m) => BigInt(m.id) > BigInt(after)).slice(0, limit);
    return json(page.toReversed());
  };
}

class RecordingLimiter extends ProviderRateLimiter {
  readonly penalties: Array<[Provider, number]> = [];
  override penalise(provider: Provider, retryAfterMs: number): void {
    this.penalties.push([provider, retryAfterMs]);
    super.penalise(provider, Math.min(retryAfterMs, 5));
  }
}

let db: Database;
let discord: FakeDiscord;
let limiter: RecordingLimiter;
let warnings: unknown[][];
const realFetch = globalThis.fetch;

beforeEach(() => {
  db = createMemoryIndexDb();
  discord = new FakeDiscord();
  limiter = new RecordingLimiter({ discord: { requestsPerMinute: 60_000, burstSize: 1000 } });
  warnings = [];
  globalThis.fetch = discord.fetch as unknown as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = realFetch;
  db.close();
});

function run(cursor: string | null): Promise<SyncResult> {
  const base = syncTestContext(db, createStubVault(ENABLED_VAULT), "discord");
  const logger = Object.assign(Object.create(base.logger) as typeof base.logger, {
    warn: (...args: unknown[]) => void warnings.push(args),
  });
  return createDiscordSyncable({ ensureDiscordMcpRunning: async () => {} }).sync(
    { ...base, logger, rateLimiter: limiter },
    cursor,
  );
}

/** One round: every run until there is no more work. */
async function round(cursor: string | null): Promise<{ cursor: string | null; upserted: number }> {
  let upserted = 0;
  let at = cursor;
  for (let i = 0; i < 40; i++) {
    const r = await run(at);
    upserted += r.itemsUpserted;
    at = r.cursor;
    if (!r.hasMore) return { cursor: at, upserted };
  }
  throw new Error("the round never ended");
}

const stored = (): Array<{ external_id: string; modified_at: number }> =>
  db
    .query<{ external_id: string; modified_at: number }, []>(
      "SELECT external_id, modified_at FROM item WHERE service = 'discord' ORDER BY external_id",
    )
    .all();
const positions = (cursor: string | null): Record<string, string> =>
  (
    decodeNimbusJsonCursorPayload(cursor ?? "", "nimbus-dsc1:") as {
      lastMsgByChannel: Record<string, string>;
    }
  ).lastMsgByChannel;
const many = (n: number, from = T0): Message[] =>
  Array.from({ length: n }, (_, i) => message(from + i * 60_000));

describe("a message's date", () => {
  test.each([
    ["when it was sent", {}, T0],
    ["when it was edited", { edited_timestamp: new Date(T0 + 5000).toISOString() }, T0 + 5000],
    ["the time in its id without a timestamp", { timestamp: undefined }, T0],
    ["the time in its id with a broken timestamp", { timestamp: "soon" }, T0],
    ["when it was sent with a broken edit time", { edited_timestamp: "later" }, T0],
  ])("is %s", async (_name, extra, expected) => {
    discord.servers["g"] = { c: [message(T0, extra)] };
    await round(null);
    expect(stored().map((r) => r.modified_at)).toEqual([expected]);
  });
});

describe("a channel's saved position", () => {
  test("is kept when nothing is new: the next round stores nothing again", async () => {
    discord.servers["g"] = { a: many(3), b: many(50) };
    const first = await round(null);
    expect(first.upserted).toBe(53);
    const before = stored();
    const second = await round(first.cursor);
    expect(second.upserted).toBe(0);
    expect((await round(second.cursor)).upserted).toBe(0);
    expect(stored()).toEqual(before);
    expect(positions(second.cursor)).toEqual(positions(first.cursor));
  });

  test("a first read takes the newest 50 and asks once", async () => {
    discord.servers["g"] = { c: many(120) };
    expect((await round(null)).upserted).toBe(50);
    expect(discord.requests).toEqual(["guilds", "guild:g", "channel:c"]);
    expect(stored()[0]?.external_id).toBe(`c:${idAt(T0 + 70 * 60_000)}`);
  });

  test("130 waiting messages are all stored", async () => {
    discord.servers["g"] = { c: many(1) };
    const first = await round(null);
    discord.servers["g"]["c"]?.push(...many(130, T0 + 3_600_000));
    expect((await round(first.cursor)).upserted).toBe(130);
    expect(stored()).toHaveLength(131);
  });

  test("a long backlog in one channel is finished over several runs", async () => {
    discord.servers["g"] = { c: many(1) };
    const first = await round(null);
    discord.servers["g"]["c"]?.push(...many(601, T0 + 3_600_000));
    expect((await run(first.cursor)).hasMore).toBe(true);
    expect((await round(first.cursor)).upserted).toBeGreaterThan(0);
    expect(stored()).toHaveLength(602);
  });

  test("60 messages in a channel that was empty are all stored", async () => {
    discord.servers["g"] = { c: [] };
    const first = await round(null);
    discord.servers["g"]["c"]?.push(...many(60, Date.now()));
    await round(first.cursor);
    expect(stored()).toHaveLength(60);
  });

  test("a full page that does not move the position ends the channel", async () => {
    discord.servers["g"] = { c: many(1) };
    const first = await round(null);
    const stuck = Array.from({ length: 50 }, () => message(T0));
    discord.fault("channel:c", ...Array.from({ length: 200 }, () => () => json(stuck)));
    await round(first.cursor);
    expect(discord.requests.filter((r) => r === "channel:c>")).toHaveLength(1);
  });

  test("a round that ends on the last allowed call needs no further run", async () => {
    discord.servers["g"] = Object.fromEntries("abcdef".split("").map((c) => [c, many(1)]));
    const r = await run(null);
    expect(discord.requests).toHaveLength(8);
    expect(r.hasMore).toBe(false);
  });

  test("a server and a channel added later are found on the next round", async () => {
    discord.servers["g"] = { c: many(1) };
    const first = await round(null);
    discord.servers["g"]["d"] = many(2);
    discord.servers["h"] = { e: many(3) };
    expect((await round(first.cursor)).upserted).toBe(5);
  });
});

describe("a rate limit", () => {
  const limited =
    (body: unknown, headers: Record<string, string> = {}): Fault =>
    () =>
      new Response(JSON.stringify(body), { status: 429, headers });

  test.each(["guilds", "guild:g", "channel:c"])(
    "a short one on %s is waited for and the run succeeds",
    async (path) => {
      discord.servers["g"] = { c: many(2) };
      discord.fault(path, limited({ message: "You are being rate limited.", retry_after: 0.353 }));
      expect((await round(null)).upserted).toBe(2);
      expect(limiter.penalties).toEqual([["discord", 353]]);
    },
  );

  test.each([
    ["a number", { retry_after: 30 }, {}, 30_000],
    ["text", { retry_after: "30.5" }, {}, 30_500],
    ["only the header", {}, { "retry-after": "20" }, 20_000],
    ["a fraction in the header", "edge", { "retry-after": "5.5" }, 5500],
    ["zero, so a minute", { retry_after: 0 }, { "retry-after": "0" }, 60_000],
    ["nothing, so a minute", "plain", {}, 60_000],
    ["words, so a minute", { retry_after: "soon" }, {}, 60_000],
    ["another type, so a minute", { retry_after: true }, {}, 60_000],
  ])("a long one ends the run as rate limited: %s", async (_name, body, headers, wait) => {
    discord.fault("guilds", limited(body, headers));
    const at = Date.now();
    const err = await run(null).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RateLimitError);
    expect((err as RateLimitError).message).toBe("Discord sync: rate limited");
    const named = (err as RateLimitError).retryAfter.getTime() - at;
    expect(named).toBeGreaterThanOrEqual(wait);
    expect(named).toBeLessThan(wait + 5000);
    expect(discord.requests).toHaveLength(1);
  });

  test("one in the middle of a round keeps what was read before it", async () => {
    discord.servers["g"] = { a: many(2), b: many(3) };
    discord.fault("channel:b", limited({ retry_after: 30 }));
    const err = await run(null).catch((e: unknown) => e);
    const resume = (err as RateLimitError).resumeCursor ?? "";
    expect(stored()).toHaveLength(2);
    discord.requests = [];
    expect((await round(resume)).upserted).toBe(3);
    expect(discord.requests).toEqual(["channel:b"]);
  });

  test("a short one twice in a row ends the run as rate limited", async () => {
    discord.fault("guilds", limited({ retry_after: 0.1 }), limited({ retry_after: 0.1 }));
    await expect(run(null)).rejects.toBeInstanceOf(RateLimitError);
    expect(discord.requests).toHaveLength(2);
  });
});

describe("a request that failed", () => {
  const status =
    (code: number): Fault =>
    () =>
      json({ message: "secret-body" }, code);
  const noAnswer: Fault = () => {
    throw new TypeError("fetch failed for secret-body");
  };
  const failure = async (cursor: string | null = null): Promise<string> => {
    const err = await run(cursor).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SyncRequestFailedError);
    return (err as Error).message;
  };

  test.each([
    ["HTTP 500", status(500), "discord servers: HTTP 500"],
    ["HTTP 404", status(404), "discord servers: HTTP 404"],
    ["HTTP 401", status(401), "discord servers: HTTP 401, sign in again"],
    ["no answer", noAnswer, "discord servers: the service could not be reached"],
    [
      "a redirect elsewhere",
      () => new Response("", { status: 302, headers: { location: "https://evil.example/" } }),
      "discord servers: the service answered with a redirect, which is not followed",
    ],
    ["not JSON", () => new Response("<html>"), "discord servers: the answer was not JSON"],
    ["another shape", () => json({}), "discord servers: the answer had an unexpected shape"],
  ])("the server list with %s fails the run", async (_name, fault, message) => {
    discord.fault("guilds", fault);
    expect(await failure()).toBe(message);
  });

  test.each(["guild:g", "channel:c"])("a refused token on %s fails the run", async (path) => {
    discord.servers["g"] = { c: many(1), d: many(1) };
    discord.fault(path, status(401));
    expect(await failure()).toContain("HTTP 401, sign in again");
  });

  test("channels and servers the bot may not read are skipped, with one warning", async () => {
    discord.servers["g"] = { a: many(1), b: many(1), c: many(2) };
    discord.servers["h"] = { d: many(1) };
    discord.fault("channel:a", status(403));
    discord.fault("channel:b", status(404));
    discord.fault("guild:h", status(403));
    expect((await round(null)).upserted).toBe(2);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.[0]).toEqual({ serviceId: "discord", skipped: 3 });
  });

  test("a bot that may read no channel is not a failed sync", async () => {
    discord.servers["g"] = { a: many(1) };
    discord.fault("channel:a", status(403));
    expect((await round(null)).upserted).toBe(0);
  });

  test("another failed channel is logged, and reads on from its position next round", async () => {
    discord.servers["g"] = { a: many(1), b: many(1) };
    const first = await round(null);
    discord.servers["g"]["a"]?.push(message(T0 + 1000));
    discord.fault("channel:a", status(500));
    const second = await round(first.cursor);
    expect(second.upserted).toBe(0);
    expect(JSON.stringify(warnings)).toContain("discord messages: HTTP 500");
    expect(JSON.stringify(warnings)).not.toContain("secret-body");
    expect((await round(second.cursor)).upserted).toBe(1);
  });

  test.each([
    ["every channel", "channel:c", "discord messages: HTTP 500"],
    ["every server", "guild:g", "discord channels: HTTP 500"],
  ])("a new round in which %s failed has failed", async (_name, path, message) => {
    discord.servers["g"] = { c: many(1) };
    discord.fault(path, status(500));
    expect(await failure()).toBe(message);
  });

  test("a resumed round moves past a failing last channel", async () => {
    const channels: Record<string, Message[]> = {};
    for (let i = 0; i < 7; i++) channels[`c${String(i)}`] = many(1);
    discord.servers["g"] = channels;
    const first = await run(null);
    expect(first.hasMore).toBe(true);
    discord.fault("channel:c6", status(500));
    const second = await run(first.cursor);
    expect(second.hasMore).toBe(false);
    expect(warnings).toHaveLength(1);
  });

  const seven = (): Record<string, Message[]> =>
    Object.fromEntries("abcdefg".split("").map((c) => [c, many(1)]));

  test("failing channels that use up a run do not hide the healthy one behind them", async () => {
    discord.servers["g"] = seven();
    for (const c of "abcdef") discord.fault(`channel:${c}`, status(500));
    const first = await run(null);
    expect(first.hasMore).toBe(true);
    const second = await run(first.cursor);
    expect([second.itemsUpserted, second.hasMore]).toEqual([1, false]);
  });

  test("a round over two runs in which every channel failed has failed, and starts again", async () => {
    discord.servers["g"] = seven();
    for (const c of "abcdefg") discord.fault(`channel:${c}`, status(500));
    const first = await run(null);
    const err = await run(first.cursor).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SyncRequestFailedError);
    expect((err as Error).message).toBe("discord messages: HTTP 500");
    const next = (err as SyncRequestFailedError).resumeCursor ?? null;
    discord.requests = [];
    expect((await round(next)).upserted).toBe(7);
    expect(discord.requests[0]).toBe("guilds");
  });

  test("a rate limit between the two runs does not lose the round's failure", async () => {
    discord.servers["g"] = { a: many(1), b: many(1) };
    discord.fault("channel:a", status(500));
    const limited: Fault = () => json({ retry_after: 30 }, 429);
    discord.fault("channel:b", limited, status(500));
    const stop = await run(null).catch((e: unknown) => e);
    expect(stop).toBeInstanceOf(RateLimitError);
    expect(await failure((stop as RateLimitError).resumeCursor)).toBe("discord messages: HTTP 500");
  });

  test("a round an older version began is finished without a verdict", async () => {
    const old = { guildIds: ["g"], guildIndex: 0, channelIds: ["a"], channelIndex: 0 };
    discord.fault("channel:a", status(500));
    const cursor = encodeNimbusJsonCursor("nimbus-dsc1:", { ...old, lastMsgByChannel: {} });
    expect((await run(cursor)).hasMore).toBe(false);
  });
});
