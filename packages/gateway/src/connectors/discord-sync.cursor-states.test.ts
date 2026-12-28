import { expect, test } from "bun:test";
import {
  createMemoryIndexDb,
  createStubVault,
  describeWithFetchRestore,
  syncTestContext,
} from "./connector-sync-test-helpers.ts";
import { createDiscordSyncable } from "./discord-sync.ts";
import { ENABLED_VAULT, routedFetch } from "./testing/discord-sync.test-helpers.ts";

describeWithFetchRestore("discord-sync", () => {
  test("malformed cursor falls back to a fresh fetch", async () => {
    const db = createMemoryIndexDb();
    globalThis.fetch = routedFetch({ guilds: { body: [] } });
    const sync = createDiscordSyncable({ ensureDiscordMcpRunning: async () => {} });
    const r = await sync.sync(
      syncTestContext(db, createStubVault(ENABLED_VAULT), "discord"),
      "nimbus-dsc1:!!!not-base64-json",
    );
    expect(r.itemsUpserted).toBe(0);
    expect(r.cursor).toContain("nimbus-dsc1:");
  });

  // ─── decodeCursor: each invalid-shape arm falls back to a fresh fetch ────────
  const badCursorStates: Array<{ name: string; state: unknown }> = [
    {
      name: "guildIds not an array",
      state: {
        guildIds: "x",
        guildIndex: 0,
        channelIds: [],
        channelIndex: 0,
        lastMsgByChannel: {},
      },
    },
    {
      name: "guildIds has a non-string",
      state: {
        guildIds: [1],
        guildIndex: 0,
        channelIds: [],
        channelIndex: 0,
        lastMsgByChannel: {},
      },
    },
    {
      name: "guildIndex negative",
      state: {
        guildIds: [],
        guildIndex: -1,
        channelIds: [],
        channelIndex: 0,
        lastMsgByChannel: {},
      },
    },
    {
      name: "guildIndex not integer",
      state: {
        guildIds: [],
        guildIndex: 1.5,
        channelIds: [],
        channelIndex: 0,
        lastMsgByChannel: {},
      },
    },
    {
      name: "channelIds not an array",
      state: {
        guildIds: [],
        guildIndex: 0,
        channelIds: "x",
        channelIndex: 0,
        lastMsgByChannel: {},
      },
    },
    {
      name: "channelIds has a non-string",
      state: {
        guildIds: [],
        guildIndex: 0,
        channelIds: [2],
        channelIndex: 0,
        lastMsgByChannel: {},
      },
    },
    {
      name: "channelIndex negative",
      state: {
        guildIds: [],
        guildIndex: 0,
        channelIds: [],
        channelIndex: -2,
        lastMsgByChannel: {},
      },
    },
    {
      name: "lastMsgByChannel is an array (ignored)",
      state: { guildIds: [], guildIndex: 0, channelIds: [], channelIndex: 0, lastMsgByChannel: [] },
    },
    {
      name: "lastMsgByChannel has non-string value (skipped)",
      state: {
        guildIds: [],
        guildIndex: 0,
        channelIds: [],
        channelIndex: 0,
        lastMsgByChannel: { c: 5 },
      },
    },
    { name: "payload is an array (not an object)", state: ["not", "an", "object"] },
  ];

  for (const bc of badCursorStates) {
    test(`decodeCursor falls back to fresh fetch: ${bc.name}`, async () => {
      const db = createMemoryIndexDb();
      globalThis.fetch = routedFetch({ guilds: { body: [] } });
      const sync = createDiscordSyncable({ ensureDiscordMcpRunning: async () => {} });
      const encoded = `nimbus-dsc1:${Buffer.from(JSON.stringify(bc.state)).toString("base64")}`;
      const r = await sync.sync(
        syncTestContext(db, createStubVault(ENABLED_VAULT), "discord"),
        encoded,
      );
      expect(r.itemsUpserted).toBe(0);
      expect(r.cursor).toContain("nimbus-dsc1:");
    });
  }

  test("empty guildId in cursor is skipped (advances guildIndex)", async () => {
    const db = createMemoryIndexDb();
    globalThis.fetch = routedFetch({ channels: () => ({ body: [] }) });
    const sync = createDiscordSyncable({ ensureDiscordMcpRunning: async () => {} });
    const cursorState = {
      guildIds: ["", "g2"],
      guildIndex: 0,
      channelIds: [],
      channelIndex: 0,
      lastMsgByChannel: {},
    };
    const encoded = `nimbus-dsc1:${Buffer.from(JSON.stringify(cursorState)).toString("base64")}`;
    const r = await sync.sync(
      syncTestContext(db, createStubVault(ENABLED_VAULT), "discord"),
      encoded,
    );
    expect(r.itemsUpserted).toBe(0);
  });

  test("empty channelId in cursor is skipped (advances channelIndex)", async () => {
    const db = createMemoryIndexDb();
    globalThis.fetch = routedFetch({ messages: () => ({ body: [] }) });
    const sync = createDiscordSyncable({ ensureDiscordMcpRunning: async () => {} });
    const cursorState = {
      guildIds: ["g1"],
      guildIndex: 0,
      channelIds: ["", "c2"],
      channelIndex: 0,
      lastMsgByChannel: {},
    };
    const encoded = `nimbus-dsc1:${Buffer.from(JSON.stringify(cursorState)).toString("base64")}`;
    const r = await sync.sync(
      syncTestContext(db, createStubVault(ENABLED_VAULT), "discord"),
      encoded,
    );
    expect(r.itemsUpserted).toBe(0);
  });

  test("channelIndex past the end of channelIds advances the guild", async () => {
    const db = createMemoryIndexDb();
    globalThis.fetch = routedFetch({ channels: () => ({ body: [] }) });
    const sync = createDiscordSyncable({ ensureDiscordMcpRunning: async () => {} });
    const cursorState = {
      guildIds: ["g1"],
      guildIndex: 0,
      channelIds: ["c1"],
      channelIndex: 5, // past end
      lastMsgByChannel: {},
    };
    const encoded = `nimbus-dsc1:${Buffer.from(JSON.stringify(cursorState)).toString("base64")}`;
    const r = await sync.sync(
      syncTestContext(db, createStubVault(ENABLED_VAULT), "discord"),
      encoded,
    );
    expect(r.itemsUpserted).toBe(0);
  });
});
