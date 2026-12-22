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

const DISCORD_USER_AGENT = "NimbusGateway (https://github.com/nimbus-dev/nimbus)";

function encodeCursor(payload: unknown): string {
  return CURSOR_PREFIX + Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

async function withIsolatedFixture(
  fn: (fixture: ConnectorSyncFixture) => Promise<void>,
): Promise<void> {
  const isolated = createConnectorSyncFixture();
  isolated.fetchMock.install();
  try {
    await fn(isolated);
  } finally {
    isolated.cleanup();
  }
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

describe("discord-sync — credential short-circuits", () => {
  test("returns noop when neither vault key is set", async () => {
    await withIsolatedFixture(async (iso) => {
      const syncable = createDiscordSyncable(ENSURE_MCP);
      const res = await syncable.sync(iso.createSyncContext("discord"), null);
      expect(res.hasMore).toBe(false);
      expect(res.itemsUpserted).toBe(0);
      expect(res.itemsDeleted).toBe(0);
      expect(iso.fetchMock.calls).toHaveLength(0);
    });
  });

  test("returns noop when discord.enabled is set but bot_token is missing", async () => {
    await withIsolatedFixture(async (iso) => {
      await iso.vault.set("discord.enabled", "1");
      const syncable = createDiscordSyncable(ENSURE_MCP);
      const res = await syncable.sync(iso.createSyncContext("discord"), null);
      expect(res.hasMore).toBe(false);
      expect(iso.fetchMock.calls).toHaveLength(0);
    });
  });

  test("returns noop when bot_token is the empty string", async () => {
    await withIsolatedFixture(async (iso) => {
      await iso.vault.set("discord.enabled", "1");
      await iso.vault.set("discord.bot_token", "");
      const syncable = createDiscordSyncable(ENSURE_MCP);
      const res = await syncable.sync(iso.createSyncContext("discord"), null);
      expect(res.hasMore).toBe(false);
      expect(iso.fetchMock.calls).toHaveLength(0);
    });
  });

  test("returns noop when enabled is set to a value other than '1'", async () => {
    await withIsolatedFixture(async (iso) => {
      await iso.vault.set("discord.enabled", "true");
      await iso.vault.set("discord.bot_token", "discord-stub-bot-token");
      const syncable = createDiscordSyncable(ENSURE_MCP);
      const res = await syncable.sync(iso.createSyncContext("discord"), null);
      expect(res.hasMore).toBe(false);
      expect(iso.fetchMock.calls).toHaveLength(0);
    });
  });

  test("syncNoopResult preserves the incoming cursor", async () => {
    await withIsolatedFixture(async (iso) => {
      const incomingCursor = "nimbus-dsc1:opaque-cursor-value";
      const syncable = createDiscordSyncable(ENSURE_MCP);
      const res = await syncable.sync(iso.createSyncContext("discord"), incomingCursor);
      expect(res.cursor).toBe(incomingCursor);
    });
  });
});

function stageEmptyGuilds(): void {
  fixture.fetchMock.respond("GET", GUILDS_URL, []);
}

describe("discord-sync — cursor decode failures", () => {
  test("null cursor falls back to default state and fetches guild list", async () => {
    stageEmptyGuilds();
    const res = await createDiscordSyncable(ENSURE_MCP).sync(
      fixture.createSyncContext("discord"),
      null,
    );
    expect(res.hasMore).toBe(false);
    expect(fixture.fetchMock.calls).toHaveLength(1);
    expect(fixture.fetchMock.calls[0].url).toBe(GUILDS_URL);
  });

  test("empty string cursor falls back to default", async () => {
    stageEmptyGuilds();
    const res = await createDiscordSyncable(ENSURE_MCP).sync(
      fixture.createSyncContext("discord"),
      "",
    );
    expect(res.hasMore).toBe(false);
    expect(fixture.fetchMock.calls).toHaveLength(1);
  });

  test("wrong-prefix cursor falls back to default", async () => {
    stageEmptyGuilds();
    const res = await createDiscordSyncable(ENSURE_MCP).sync(
      fixture.createSyncContext("discord"),
      "nimbus-other:abc",
    );
    expect(res.hasMore).toBe(false);
    expect(fixture.fetchMock.calls).toHaveLength(1);
  });

  test("non-base64 / garbage cursor body falls back to default", async () => {
    stageEmptyGuilds();
    const res = await createDiscordSyncable(ENSURE_MCP).sync(
      fixture.createSyncContext("discord"),
      `${CURSOR_PREFIX}!!!not-base64!!!`,
    );
    expect(res.hasMore).toBe(false);
    expect(fixture.fetchMock.calls).toHaveLength(1);
  });

  test("cursor JSON parses to array → falls back", async () => {
    stageEmptyGuilds();
    const res = await createDiscordSyncable(ENSURE_MCP).sync(
      fixture.createSyncContext("discord"),
      encodeCursor([1, 2, 3]),
    );
    expect(res.hasMore).toBe(false);
    expect(fixture.fetchMock.calls).toHaveLength(1);
  });

  test("cursor JSON parses to null → falls back", async () => {
    stageEmptyGuilds();
    const res = await createDiscordSyncable(ENSURE_MCP).sync(
      fixture.createSyncContext("discord"),
      encodeCursor(null),
    );
    expect(res.hasMore).toBe(false);
  });

  test("cursor missing guildIds (object without it) → falls back", async () => {
    stageEmptyGuilds();
    const res = await createDiscordSyncable(ENSURE_MCP).sync(
      fixture.createSyncContext("discord"),
      encodeCursor({ guildIndex: 0, channelIds: [], channelIndex: 0 }),
    );
    expect(res.hasMore).toBe(false);
    expect(fixture.fetchMock.calls).toHaveLength(1);
  });

  test("cursor with non-string entry in guildIds → falls back", async () => {
    stageEmptyGuilds();
    const res = await createDiscordSyncable(ENSURE_MCP).sync(
      fixture.createSyncContext("discord"),
      encodeCursor({
        guildIds: ["g1", 42],
        guildIndex: 0,
        channelIds: [],
        channelIndex: 0,
      }),
    );
    expect(res.hasMore).toBe(false);
  });

  test("cursor with negative guildIndex → falls back", async () => {
    stageEmptyGuilds();
    const res = await createDiscordSyncable(ENSURE_MCP).sync(
      fixture.createSyncContext("discord"),
      encodeCursor({
        guildIds: ["g1"],
        guildIndex: -1,
        channelIds: [],
        channelIndex: 0,
      }),
    );
    expect(res.hasMore).toBe(false);
  });

  test("cursor with non-integer guildIndex → falls back", async () => {
    stageEmptyGuilds();
    const res = await createDiscordSyncable(ENSURE_MCP).sync(
      fixture.createSyncContext("discord"),
      encodeCursor({
        guildIds: ["g1"],
        guildIndex: 0.5,
        channelIds: [],
        channelIndex: 0,
      }),
    );
    expect(res.hasMore).toBe(false);
  });

  test("cursor with non-array channelIds → falls back", async () => {
    stageEmptyGuilds();
    const res = await createDiscordSyncable(ENSURE_MCP).sync(
      fixture.createSyncContext("discord"),
      encodeCursor({
        guildIds: ["g1"],
        guildIndex: 0,
        channelIds: "not-an-array",
        channelIndex: 0,
      }),
    );
    expect(res.hasMore).toBe(false);
  });

  test("cursor with negative channelIndex → falls back", async () => {
    stageEmptyGuilds();
    const res = await createDiscordSyncable(ENSURE_MCP).sync(
      fixture.createSyncContext("discord"),
      encodeCursor({
        guildIds: ["g1"],
        guildIndex: 0,
        channelIds: ["c1"],
        channelIndex: -1,
      }),
    );
    expect(res.hasMore).toBe(false);
  });

  test("cursor with lastMsgByChannel as array → silently defaults to empty map (decodes ok)", async () => {
    fixture.fetchMock.respond("GET", CHANNELS_RE, []);
    const res = await createDiscordSyncable(ENSURE_MCP).sync(
      fixture.createSyncContext("discord"),
      encodeCursor({
        guildIds: ["g1"],
        guildIndex: 0,
        channelIds: [],
        channelIndex: 0,
        lastMsgByChannel: [42, "not-a-record"],
      }),
    );
    expect(res.hasMore).toBe(false);
    const ch = fixture.fetchMock.calls.filter((c) => CHANNELS_RE.test(c.url));
    expect(ch).toHaveLength(1);
  });
});

describe("discord-sync — HTTP request paths", () => {
  test("sends `Bot <token>` Authorization header on guild list", async () => {
    fixture.fetchMock.respond("GET", GUILDS_URL, []);
    await createDiscordSyncable(ENSURE_MCP).sync(fixture.createSyncContext("discord"), null);

    expect(fixture.fetchMock.calls).toHaveLength(1);
    expect(fixture.fetchMock.calls[0].headers["authorization"]).toBe("Bot discord-stub-bot-token");
  });

  test("sends the documented User-Agent header on every request", async () => {
    fixture.fetchMock.respond("GET", GUILDS_URL, [{ id: "g1" }]);
    fixture.fetchMock.respond("GET", CHANNELS_RE, [{ id: "c1", type: 0 }]);
    fixture.fetchMock.respond("GET", MESSAGES_RE, []);
    await createDiscordSyncable(ENSURE_MCP).sync(fixture.createSyncContext("discord"), null);

    expect(fixture.fetchMock.calls.length).toBeGreaterThan(0);
    for (const call of fixture.fetchMock.calls) {
      expect(call.headers["user-agent"]).toBe(DISCORD_USER_AGENT);
    }
  });

  test("429 with JSON body `{ retry_after }` → throws Discord guilds 429", async () => {
    fixture.fetchMock.respond("GET", GUILDS_URL, { retry_after: 0.5 }, { status: 429 });
    await expect(
      createDiscordSyncable(ENSURE_MCP).sync(fixture.createSyncContext("discord"), null),
    ).rejects.toThrow(/Discord guilds 429/);
  });

  test("429 with non-numeric retry_after still throws", async () => {
    fixture.fetchMock.respond("GET", GUILDS_URL, { retry_after: "later" }, { status: 429 });
    await expect(
      createDiscordSyncable(ENSURE_MCP).sync(fixture.createSyncContext("discord"), null),
    ).rejects.toThrow(/Discord guilds 429/);
  });

  test("non-200 non-429 on guild list throws", async () => {
    fixture.fetchMock.respond("GET", GUILDS_URL, { error: "server" }, { status: 500 });
    await expect(
      createDiscordSyncable(ENSURE_MCP).sync(fixture.createSyncContext("discord"), null),
    ).rejects.toThrow(/Discord guilds 500/);
  });

  test("non-array body on guild list (200 OK but JSON object) throws", async () => {
    fixture.fetchMock.respond("GET", GUILDS_URL, { not: "an-array" });
    await expect(
      createDiscordSyncable(ENSURE_MCP).sync(fixture.createSyncContext("discord"), null),
    ).rejects.toThrow(/Discord guilds/);
  });

  test("429 on channel list throws Discord channels 429", async () => {
    fixture.fetchMock.respond("GET", GUILDS_URL, [{ id: "g1" }]);
    fixture.fetchMock.respond("GET", CHANNELS_RE, { retry_after: 1 }, { status: 429 });
    await expect(
      createDiscordSyncable(ENSURE_MCP).sync(fixture.createSyncContext("discord"), null),
    ).rejects.toThrow(/Discord channels 429/);
  });

  test("non-200 on channel list throws", async () => {
    fixture.fetchMock.respond("GET", GUILDS_URL, [{ id: "g1" }]);
    fixture.fetchMock.respond("GET", CHANNELS_RE, { error: "forbidden" }, { status: 403 });
    await expect(
      createDiscordSyncable(ENSURE_MCP).sync(fixture.createSyncContext("discord"), null),
    ).rejects.toThrow(/Discord channels 403/);
  });

  test("429 on messages fetch throws Discord messages 429", async () => {
    fixture.fetchMock.respond("GET", GUILDS_URL, [{ id: "g1" }]);
    fixture.fetchMock.respond("GET", CHANNELS_RE, [{ id: "c1", type: 0 }]);
    fixture.fetchMock.respond("GET", MESSAGES_RE, { retry_after: 2 }, { status: 429 });
    await expect(
      createDiscordSyncable(ENSURE_MCP).sync(fixture.createSyncContext("discord"), null),
    ).rejects.toThrow(/Discord messages 429/);
  });

  test("non-200 non-429 on messages silently advances the channel (no throw)", async () => {
    fixture.fetchMock.respond("GET", GUILDS_URL, [{ id: "g1" }]);
    fixture.fetchMock.respond("GET", CHANNELS_RE, [{ id: "c1", type: 0 }]);
    fixture.fetchMock.respond("GET", MESSAGES_RE, { error: "forbidden" }, { status: 403 });
    const res = await createDiscordSyncable(ENSURE_MCP).sync(
      fixture.createSyncContext("discord"),
      null,
    );
    expect(res.hasMore).toBe(false);
    expect(res.itemsUpserted).toBe(0);
  });
});
