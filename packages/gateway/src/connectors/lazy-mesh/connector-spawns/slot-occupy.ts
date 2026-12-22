// The two ends every mesh spawner shares: keep a slot that already runs a client, or put a new
// client into an empty one.
import { randomUUID } from "node:crypto";

import { MCPClient } from "@mastra/mcp";

import type { CreateMcpClient, MeshSpawnContext, ServerSpec } from "../slot.ts";

const newMcpClient: CreateMcpClient = (id, servers) => new MCPClient({ id, servers });

/**
 * True when the slot already runs a client, whose idle disconnect this re-arms. Either way the
 * slot's pending idle disconnect is cleared first, so it cannot fire while the caller is spawning.
 */
export function reuseLiveClient(ctx: MeshSpawnContext, slotKey: string): boolean {
  ctx.clearLazyIdle(slotKey);
  if (ctx.getLazyClient(slotKey) === undefined) return false;
  ctx.scheduleLazyDisconnect(slotKey);
  return true;
}

/**
 * Puts a client for `servers` into the slot, tells the mesh its tools changed and arms the idle
 * disconnect. `idName` is the readable part of the client's id, which is unique per call. Each spec
 * must already be sandbox-wrapped: the wrapping stays at the site that builds it (I15, D10).
 */
export function occupySlot(
  ctx: MeshSpawnContext,
  slotKey: string,
  idName: string,
  servers: Record<string, ServerSpec>,
): void {
  const create = ctx.createMcpClient ?? newMcpClient;
  ctx.setLazyClient(slotKey, create(`nimbus-${idName}-${randomUUID()}`, servers));
  ctx.bumpToolsEpoch();
  ctx.scheduleLazyDisconnect(slotKey);
}
