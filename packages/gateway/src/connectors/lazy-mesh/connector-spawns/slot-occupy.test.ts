import { describe, expect, test } from "bun:test";
import type { MCPClient } from "@mastra/mcp";
import { createMockVault } from "../../../vault/mock.ts";
import type { MeshSpawnContext, ServerSpec } from "../slot.ts";
import { occupySlot, reuseLiveClient } from "./slot-occupy.ts";

const SERVERS: Record<string, ServerSpec> = { slack: { command: "bun", args: [], env: {} } };

/** A context that records what the slot helpers did to it, in order. */
function recording(live?: MCPClient) {
  const events: string[] = [];
  const built: Array<{ id: string; servers: Record<string, ServerSpec> }> = [];
  const client = {} as MCPClient;
  const ctx: MeshSpawnContext = {
    vault: createMockVault(),
    sandboxCwd: "unused",
    createMcpClient: (id, servers) => {
      built.push({ id, servers });
      return client;
    },
    clearLazyIdle: (key) => void events.push(`clear ${key}`),
    getLazyClient: () => live,
    setLazyClient: (key, set) => void events.push(`set ${key} ${String(set === client)}`),
    bumpToolsEpoch: () => void events.push("bump"),
    scheduleLazyDisconnect: (key) => void events.push(`schedule ${key}`),
  };
  return { ctx, events, built };
}

describe("reuseLiveClient", () => {
  test("an empty slot is only cleared of its idle disconnect", () => {
    const { ctx, events } = recording();
    expect(reuseLiveClient(ctx, "slack")).toBe(false);
    expect(events).toEqual(["clear slack"]);
  });

  test("a running client is kept and its idle disconnect re-armed", () => {
    const { ctx, events } = recording({} as MCPClient);
    expect(reuseLiveClient(ctx, "slack")).toBe(true);
    expect(events).toEqual(["clear slack", "schedule slack"]);
  });
});

describe("occupySlot", () => {
  test("installs the client, then bumps the tools epoch, then arms the idle disconnect", () => {
    const { ctx, events, built } = recording();
    occupySlot(ctx, "slack", "slack", SERVERS);
    expect(events).toEqual(["set slack true", "bump", "schedule slack"]);
    expect(built).toHaveLength(1);
    expect(built[0]?.servers).toBe(SERVERS);
  });

  test("gives every client its own readable id", () => {
    const { ctx, built } = recording();
    occupySlot(ctx, "slack", "slack", SERVERS);
    occupySlot(ctx, "slack", "slack", SERVERS);
    const ids = built.map((b) => b.id);
    expect(ids[0]).toMatch(/^nimbus-slack-[0-9a-f-]{36}$/);
    expect(new Set(ids).size).toBe(2);
  });
});
