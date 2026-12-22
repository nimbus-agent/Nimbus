import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createDiscordSyncable } from "../../../src/connectors/discord-sync.ts";
import {
  type ConnectorSyncFixture,
  createConnectorSyncFixture,
} from "../../helpers/connector-sync-harness.ts";
import {
  CHANNELS_RE,
  CURSOR_PREFIX,
  ENSURE_MCP,
  GUILDS_URL,
  MESSAGES_RE,
} from "./discord-sync.test-helpers.ts";

function decodeCursor<T>(cursor: string): T {
  const body = cursor.slice(CURSOR_PREFIX.length);
  return JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as T;
}

let fixture: ConnectorSyncFixture;

beforeEach(async () => {
  fixture = createConnectorSyncFixture();
  fixture.fetchMock.install();
  await fixture.vault.set("discord.enabled", "1");
  await fixture.vault.set("discord.bot_token", "discord-stub-bot-token");
});

afterEach(() => {
  fixture.cleanup();
});

describe("discord-sync — indexing skip paths", () => {
  test("message with empty id is skipped", async () => {
    fixture.fetchMock.respond("GET", GUILDS_URL, [{ id: "g1" }]);
    fixture.fetchMock.respond("GET", CHANNELS_RE, [{ id: "c1", type: 0 }]);
    fixture.fetchMock.respond("GET", MESSAGES_RE, [
      { id: "", content: "no-id", author: { id: "u1", username: "alice" } },
      { id: "m1", content: "kept", author: { id: "u1", username: "alice" } },
    ]);
    await createDiscordSyncable(ENSURE_MCP).sync(fixture.createSyncContext("discord"), null);
    const rows = fixture.db
      .query<{ external_id: string }, []>("SELECT external_id FROM item WHERE service = 'discord'")
      .all();
    expect(rows).toHaveLength(1);
    expect(rows[0].external_id).toBe("c1:m1");
  });

  test("message with missing author is skipped", async () => {
    fixture.fetchMock.respond("GET", GUILDS_URL, [{ id: "g1" }]);
    fixture.fetchMock.respond("GET", CHANNELS_RE, [{ id: "c1", type: 0 }]);
    fixture.fetchMock.respond("GET", MESSAGES_RE, [
      { id: "m2", content: "no-author" }, // missing author → skipped
      { id: "m3", content: "kept", author: { id: "u1", username: "alice" } },
    ]);
    await createDiscordSyncable(ENSURE_MCP).sync(fixture.createSyncContext("discord"), null);
    const rows = fixture.db
      .query<{ external_id: string }, []>(
        "SELECT external_id FROM item WHERE service = 'discord' ORDER BY external_id",
      )
      .all();
    expect(rows).toHaveLength(1);
    expect(rows[0].external_id).toBe("c1:m3");
  });

  test("non-record entry in messages array is skipped", async () => {
    fixture.fetchMock.respond("GET", GUILDS_URL, [{ id: "g1" }]);
    fixture.fetchMock.respond("GET", CHANNELS_RE, [{ id: "c1", type: 0 }]);
    fixture.fetchMock.respond("GET", MESSAGES_RE, [
      "string-entry",
      null,
      42,
      { id: "m4", content: "kept", author: { id: "u1", username: "alice" } },
    ]);
    await createDiscordSyncable(ENSURE_MCP).sync(fixture.createSyncContext("discord"), null);
    const rows = fixture.db
      .query<{ external_id: string }, []>("SELECT external_id FROM item WHERE service = 'discord'")
      .all();
    expect(rows).toHaveLength(1);
    expect(rows[0].external_id).toBe("c1:m4");
  });

  test("non-text-channel types are filtered at channel-list parse", async () => {
    fixture.fetchMock.respond("GET", GUILDS_URL, [{ id: "g1" }]);
    fixture.fetchMock.respond("GET", CHANNELS_RE, [
      { id: "c1", type: 0 }, // text
      { id: "c2", type: 2 }, // voice → skipped
      { id: "c3", type: 5 }, // news → kept
    ]);
    fixture.fetchMock.respond("GET", MESSAGES_RE, []);
    await createDiscordSyncable(ENSURE_MCP).sync(fixture.createSyncContext("discord"), null);
    const msgCalls = fixture.fetchMock.calls.filter((c) => MESSAGES_RE.test(c.url));
    expect(msgCalls).toHaveLength(2);
    expect(msgCalls.some((c) => c.url.includes("/channels/c2/"))).toBe(false);
  });
});

describe("discord-sync — phase machine transitions", () => {
  test("fresh start: fetches guilds → channels → messages → completes single-guild single-channel cycle", async () => {
    fixture.fetchMock.respond("GET", GUILDS_URL, [{ id: "g1" }]);
    fixture.fetchMock.respond("GET", CHANNELS_RE, [{ id: "c1", type: 0 }]);
    const MESSAGES_AFTER_RE =
      /^https:\/\/discord\.com\/api\/v10\/channels\/[^/]+\/messages\?limit=50&after=/;
    fixture.fetchMock.respond("GET", MESSAGES_AFTER_RE, []);
    fixture.fetchMock.respond("GET", MESSAGES_RE, [
      { id: "m1", content: "hi", author: { id: "u1", username: "alice", global_name: "Alice" } },
    ]);
    const res = await createDiscordSyncable(ENSURE_MCP).sync(
      fixture.createSyncContext("discord"),
      null,
    );
    expect(res.itemsUpserted).toBe(1);
    expect(res.hasMore).toBe(false);
    expect(res.cursor).not.toBeNull();
    expect((res.cursor ?? "").startsWith(CURSOR_PREFIX)).toBe(true);
    const rows = fixture.db
      .query<{ external_id: string }, []>("SELECT external_id FROM item WHERE service = 'discord'")
      .all();
    expect(rows).toHaveLength(1);
    expect(rows[0].external_id).toBe("c1:m1");
  });

  test("channel advance: after a channel returns empty, next channel is visited", async () => {
    fixture.fetchMock.respond("GET", GUILDS_URL, [{ id: "g1" }]);
    fixture.fetchMock.respond("GET", CHANNELS_RE, [
      { id: "c1", type: 0 },
      { id: "c2", type: 0 },
    ]);
    fixture.fetchMock.respond("GET", MESSAGES_RE, []);
    const res = await createDiscordSyncable(ENSURE_MCP).sync(
      fixture.createSyncContext("discord"),
      null,
    );
    expect(res.hasMore).toBe(false);
    const msgCalls = fixture.fetchMock.calls.filter((c) => MESSAGES_RE.test(c.url));
    expect(msgCalls).toHaveLength(2);
    expect(msgCalls.some((c) => c.url.includes("/channels/c1/"))).toBe(true);
    expect(msgCalls.some((c) => c.url.includes("/channels/c2/"))).toBe(true);
  });

  test("guild advance: empty channel list moves to next guild", async () => {
    fixture.fetchMock.respond("GET", GUILDS_URL, [{ id: "g1" }, { id: "g2" }]);
    fixture.fetchMock.respond("GET", CHANNELS_RE, []);
    const res = await createDiscordSyncable(ENSURE_MCP).sync(
      fixture.createSyncContext("discord"),
      null,
    );
    expect(res.hasMore).toBe(false);
    const chCalls = fixture.fetchMock.calls.filter((c) => CHANNELS_RE.test(c.url));
    expect(chCalls).toHaveLength(2);
    expect(chCalls.some((c) => c.url.includes("/guilds/g1/"))).toBe(true);
    expect(chCalls.some((c) => c.url.includes("/guilds/g2/"))).toBe(true);
  });

  test("API-call budget exhausted mid-cycle → hasMore=true with state preserved", async () => {
    fixture.fetchMock.respond("GET", GUILDS_URL, [{ id: "g1" }]);
    fixture.fetchMock.respond("GET", CHANNELS_RE, [
      { id: "c1", type: 0 },
      { id: "c2", type: 0 },
      { id: "c3", type: 0 },
      { id: "c4", type: 0 },
      { id: "c5", type: 0 },
      { id: "c6", type: 0 },
      { id: "c7", type: 0 },
      { id: "c8", type: 0 },
    ]);
    fixture.fetchMock.respond("GET", MESSAGES_RE, []);
    const res = await createDiscordSyncable(ENSURE_MCP).sync(
      fixture.createSyncContext("discord"),
      null,
    );
    expect(res.hasMore).toBe(true);
    expect(res.cursor).not.toBeNull();
    if (res.cursor === null) throw new Error("cursor must be non-null after budget exhaustion");
    const decoded = decodeCursor<{
      guildIds: string[];
      guildIndex: number;
      channelIds: string[];
      channelIndex: number;
    }>(res.cursor);
    expect(decoded.guildIds).toEqual(["g1"]);
    expect(decoded.guildIndex).toBe(0);
    expect(decoded.channelIds).toHaveLength(8);
    expect(decoded.channelIndex).toBe(6);
    expect(fixture.fetchMock.calls).toHaveLength(8);
  });
});

describe("discord-sync — cycle-completion and integration", () => {
  test("indexed message persists with expected fields (author_id, url, metadata)", async () => {
    fixture.fetchMock.respond("GET", GUILDS_URL, [{ id: "g1" }]);
    fixture.fetchMock.respond("GET", CHANNELS_RE, [{ id: "c1", type: 0 }]);
    const MESSAGES_AFTER_RE =
      /^https:\/\/discord\.com\/api\/v10\/channels\/[^/]+\/messages\?limit=50&after=/;
    fixture.fetchMock.respond("GET", MESSAGES_AFTER_RE, []);
    fixture.fetchMock.respond("GET", MESSAGES_RE, [
      {
        id: "m100",
        content: "hello world",
        author: { id: "u9001", username: "pat", global_name: "Pat" },
      },
    ]);
    const res = await createDiscordSyncable(ENSURE_MCP).sync(
      fixture.createSyncContext("discord"),
      null,
    );
    expect(res.itemsUpserted).toBe(1);
    const row = fixture.db
      .query<{ external_id: string; url: string; author_id: string | null; title: string }, []>(
        "SELECT external_id, url, author_id, title FROM item WHERE service = 'discord' AND external_id = 'c1:m100'",
      )
      .get();
    expect(row).not.toBeNull();
    expect(row?.external_id).toBe("c1:m100");
    expect(row?.url).toBe("https://discord.com/channels/g1/c1/m100");
    expect(row?.author_id).not.toBeNull();
  });

  test("notifications log records nothing — discord-sync emits no notifications", async () => {
    fixture.fetchMock.respond("GET", GUILDS_URL, []);
    await createDiscordSyncable(ENSURE_MCP).sync(fixture.createSyncContext("discord"), null);
    expect(fixture.notifications.emitted).toHaveLength(0);
  });
});
