// The two ends every mesh spawner shares: keep a slot that already runs a client, or put a new
// client into an empty one.
import { randomUUID } from "node:crypto";

import { MCPClient } from "@mastra/mcp";

import type { CreateMcpClient, MeshSpawnContext, ServerSpec } from "../slot.ts";

const newMcpClient: CreateMcpClient = (id, servers) => new MCPClient({ id, servers });

/** The right to fill an empty slot: the slot, and its generation from before the Vault was read. */
export interface SlotClaim {
  readonly slotKey: string;
  readonly generation: number | undefined;
}

/** A claim on the slot as it is now. */
export function claimOf(ctx: MeshSpawnContext, slotKey: string): SlotClaim {
  return { slotKey, generation: ctx.slotGeneration?.(slotKey) };
}

/**
 * Undefined when the slot already runs a client, whose idle disconnect this re-arms; otherwise the
 * claim to pass to {@link occupySlot}. Call it before the first Vault read. Either way the slot's
 * pending idle disconnect is cleared first, so it cannot fire while the caller is spawning.
 */
export function claimSlot(ctx: MeshSpawnContext, slotKey: string): SlotClaim | undefined {
  ctx.clearLazyIdle(slotKey);
  if (ctx.getLazyClient(slotKey) === undefined) return claimOf(ctx, slotKey);
  ctx.scheduleLazyDisconnect(slotKey);
  return undefined;
}

/**
 * Puts a client for `servers` into the claimed slot, tells the mesh its tools changed and arms the
 * idle disconnect. Does nothing and returns false when the slot moved since the claim: a sign-in
 * retired it, so `servers` may hold the old credential, or another spawn filled it. `idName` is the readable part
 * of the client's id, which is unique per call. Each spec must already be sandbox-wrapped: the
 * wrapping stays at the site that builds it (I15, D10).
 */
export function occupySlot(
  ctx: MeshSpawnContext,
  claim: SlotClaim,
  idName: string,
  servers: Record<string, ServerSpec>,
): boolean {
  const { slotKey } = claim;
  if (ctx.slotGeneration?.(slotKey) !== claim.generation) return false;
  const create = ctx.createMcpClient ?? newMcpClient;
  ctx.setLazyClient(slotKey, create(`nimbus-${idName}-${randomUUID()}`, servers));
  ctx.bumpToolsEpoch();
  ctx.scheduleLazyDisconnect(slotKey);
  return true;
}
