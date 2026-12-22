// The one slot that runs every credentialed Phase 3 connector together.

import { LAZY_MESH } from "../keys.ts";
import { buildPhase3Servers } from "../phase3-config.ts";
import { type MeshSpawnContext, unlessSlotMoved } from "../slot.ts";
import { occupySlot, reuseLiveClient } from "./slot-occupy.ts";

export async function ensurePhase3BundleMcp(ctx: MeshSpawnContext): Promise<void> {
  const slotKey = LAZY_MESH.phase3Bundle;
  if (reuseLiveClient(ctx, slotKey)) return;
  const servers = await unlessSlotMoved(ctx, slotKey, () =>
    buildPhase3Servers(ctx.vault, ctx.sandboxCwd),
  );
  if (servers === undefined || Object.keys(servers).length === 0) return;
  occupySlot(ctx, slotKey, "phase3", servers);
}
