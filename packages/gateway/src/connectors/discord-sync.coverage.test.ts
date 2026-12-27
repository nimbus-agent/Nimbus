/**
 * What a run reports when its call budget runs out on the very listing that finishes the last guild,
 * and which entries of a channel list are read. Failures, rate limits and positions are in
 * `discord-sync.positions.test.ts`.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { StubFetch } from "../../test/helpers/stub-fetch.ts";
import {
  createMemoryIndexDb,
  createStubVault,
  syncTestContext,
} from "./connector-sync-test-helpers.ts";
import { createDiscordSyncable } from "./discord-sync.ts";
import { decodeNimbusJsonCursorPayload } from "./nimbus-json-cursor.ts";

const GUILDS_URL = "https://discord.com/api/v10/users/@me/guilds";
const CHANNELS_URL_RE = /^https:\/\/discord\.com\/api\/v10\/guilds\/[^/]+\/channels$/;

let mock: StubFetch;

beforeEach(() => {
  mock = new StubFetch();
  mock.install();
});

afterEach(() => {
  mock.restore();
});

describe("a call budget that runs out on the listing that finishes the last guild", () => {
  type CursorState = {
    guildIds: string[];
    guildIndex: number;
    channelIds: string[];
    channelIndex: number;
    lastMsgByChannel: Record<string, string>;
    olderByChannel: Record<string, unknown>;
    roundRead?: boolean;
    roundFailure?: string | null;
  };

  function cursorState(cursor: string | null): CursorState {
    return decodeNimbusJsonCursorPayload(cursor ?? "", "nimbus-dsc1:") as CursorState;
  }

  test("closes the pass in the same run", async () => {
    // Seven guilds whose only channel is a voice channel (type 2, not indexed): the guild list
    // plus seven channel listings is exactly the eight-call budget, and the last listing moves
    // the guild index past the final guild with no channel left to read.
    const guilds = Array.from({ length: 7 }, (_, i) => ({ id: `g${String(i + 1)}` }));
    mock.respond("GET", GUILDS_URL, guilds);
    mock.respond("GET", CHANNELS_URL_RE, [{ id: "voice-1", type: 2 }]);
    const db = createMemoryIndexDb();
    const ctx = syncTestContext(
      db,
      createStubVault({ "discord.enabled": "1", "discord.bot_token": "bot" }),
      "discord",
    );
    const syncable = createDiscordSyncable({ ensureDiscordMcpRunning: async () => {} });

    const first = await syncable.sync(ctx, null);

    expect(mock.calls.map((c) => c.url)).toEqual([
      GUILDS_URL,
      ...guilds.map((g) => `https://discord.com/api/v10/guilds/${g.id}/channels`),
    ]);
    expect(first.itemsUpserted).toBe(0);
    expect(first.hasMore).toBe(false);
    expect(cursorState(first.cursor)).toEqual({
      guildIds: [],
      guildIndex: 0,
      channelIds: [],
      channelIndex: 0,
      lastMsgByChannel: {},
      olderByChannel: {},
      roundRead: false,
      roundFailure: null,
    });
    db.close();
  });
});

describe("malformed entries in lists", () => {
  function discordCtx(db: ReturnType<typeof createMemoryIndexDb>) {
    return syncTestContext(
      db,
      createStubVault({ "discord.enabled": "1", "discord.bot_token": "bot" }),
      "discord",
    );
  }

  test("channels of a text type are kept, others and malformed ones dropped", async () => {
    mock.respond("GET", GUILDS_URL, [{ id: "g1" }]);
    mock.respond("GET", CHANNELS_URL_RE, [
      "junk",
      { id: "", type: 0 },
      { id: "c-bad-type", type: "0" },
      { id: "voice", type: 2 },
      { id: "text-1", type: 0 },
    ]);
    mock.respond("GET", /\/channels\/text-1\/messages/, []);
    const db = createMemoryIndexDb();
    const result = await createDiscordSyncable({ ensureDiscordMcpRunning: async () => {} }).sync(
      discordCtx(db),
      null,
    );
    expect(result.itemsUpserted).toBe(0);
    const urls = mock.calls.map((c) => c.url);
    expect(urls.some((u) => u.includes("/channels/text-1/messages"))).toBe(true);
    expect(urls.some((u) => u.includes("/channels/voice/"))).toBe(false);
    expect(urls.some((u) => u.includes("c-bad-type"))).toBe(false);
    db.close();
  });
});
