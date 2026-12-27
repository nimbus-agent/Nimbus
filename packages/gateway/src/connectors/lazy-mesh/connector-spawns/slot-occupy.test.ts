import { describe, expect, test } from "bun:test";
import type { MCPClient } from "@mastra/mcp";
import { createMockVault } from "../../../vault/mock.ts";
import type { MeshSpawnContext, ServerSpec } from "../slot.ts";
import { claimOf, claimSlot, occupySlot } from "./slot-occupy.ts";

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

describe("claimSlot", () => {
  test("an empty slot is only cleared of its idle disconnect", () => {
    const { ctx, events } = recording();
    expect(claimSlot(ctx, "slack")).toEqual({ slotKey: "slack", generation: undefined });
    expect(events).toEqual(["clear slack"]);
  });

  test("a running client is kept and its idle disconnect re-armed", () => {
    const { ctx, events } = recording({} as MCPClient);
    expect(claimSlot(ctx, "slack")).toBeUndefined();
    expect(events).toEqual(["clear slack", "schedule slack"]);
  });
});

describe("occupySlot", () => {
  test("installs the client, then bumps the tools epoch, then arms the idle disconnect", () => {
    const { ctx, events, built } = recording();
    occupySlot(ctx, claimOf(ctx, "slack"), "slack", SERVERS);
    expect(events).toEqual(["set slack true", "bump", "schedule slack"]);
    expect(built).toHaveLength(1);
    expect(built[0]?.servers).toBe(SERVERS);
  });

  test("builds no client when the slot moved since the claim", () => {
    const { ctx, events, built } = recording();
    let generation = 1;
    const moving: MeshSpawnContext = { ...ctx, slotGeneration: () => generation };
    const claim = claimOf(moving, "slack");
    generation = 2;
    expect(occupySlot(moving, claim, "slack", SERVERS)).toBe(false);
    expect(built).toEqual([]);
    expect(events).toEqual([]);
    expect(occupySlot(moving, claimOf(moving, "slack"), "slack", SERVERS)).toBe(true);
  });

  test("gives every client its own readable id", () => {
    const { ctx, built } = recording();
    occupySlot(ctx, claimOf(ctx, "slack"), "slack", SERVERS);
    occupySlot(ctx, claimOf(ctx, "slack"), "slack", SERVERS);
    const ids = built.map((b) => b.id);
    expect(ids[0]).toMatch(/^nimbus-slack-[0-9a-f-]{36}$/);
    expect(new Set(ids).size).toBe(2);
  });
});
