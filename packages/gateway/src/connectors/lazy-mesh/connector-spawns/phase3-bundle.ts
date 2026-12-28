// The one slot that runs every credentialed Phase 3 connector together.

import { LAZY_MESH } from "../keys.ts";
import { buildPhase3Servers } from "../phase3-config.ts";
import type { MeshSpawnContext } from "../slot.ts";
import { claimSlot, occupySlot } from "./slot-occupy.ts";

export async function ensurePhase3BundleMcp(ctx: MeshSpawnContext): Promise<void> {
  const claim = claimSlot(ctx, LAZY_MESH.phase3Bundle);
  if (claim === undefined) return;
  const servers = await buildPhase3Servers(ctx.vault, ctx.sandboxCwd);
  if (Object.keys(servers).length === 0) return;
  occupySlot(ctx, claim, "phase3", servers);
}
