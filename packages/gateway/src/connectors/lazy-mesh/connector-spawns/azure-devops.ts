// The Azure DevOps connector, for the changes of tickets. Its child may touch only the projects of the
// `[azure_devops]` section, and reads them at its start: another list replaces the child, and a section
// that cannot be read lets none run.
import type { AzureDevopsConfig } from "../../../config/azure-devops-toml.ts";
import type { StrictConfig } from "../../../config/strict-section.ts";
import { extensionProcessEnv } from "../../../extensions/spawn-env.ts";
import { readConnectorSecret } from "../../connector-vault.ts";
import { manifestForFirstParty } from "../first-party-manifests.ts";
import { connectorSpawn, LAZY_MESH } from "../keys.ts";
import type { AzureDevopsSlotContext, MeshSpawnContext } from "../slot.ts";
import { wrapServerSpec } from "../wrap-server-spec.ts";
import { claimSlot, occupySlot } from "./slot-occupy.ts";

const SLOT = LAZY_MESH.azureDevops;
/** How often a start is begun again because the list or the sign-in changed meanwhile. */
const ATTEMPTS = 3;

/** The project list as the child gets it (`null`: no list), or undefined for a section that is refused. */
function listOf(read: StrictConfig<AzureDevopsConfig>): string | undefined {
  return read.kind === "ok" ? JSON.stringify(read.config.projects) : undefined;
}

/** Says once why nothing runs, until the reason changes or the section is repaired. */
function warnOnce(ctx: MeshSpawnContext, slot: AzureDevopsSlotContext, reason: string): void {
  if (slot.state.warned === reason) return;
  slot.state.warned = reason;
  ctx.logger?.warn({ serviceId: "azure_devops" }, `the connector is not started: ${reason}`);
}

/** Resolves to false when the list or the sign-in changed while the Vault was read. */
async function startOnce(ctx: MeshSpawnContext, slot: AzureDevopsSlotContext): Promise<boolean> {
  const read = slot.config();
  const list = listOf(read);
  if (ctx.getLazyClient(SLOT) !== undefined && slot.state.projects !== list) slot.retire();
  if (read.kind === "error") {
    warnOnce(ctx, slot, read.message);
    return true;
  }
  slot.state.warned = undefined;
  const claim = claimSlot(ctx, SLOT);
  if (claim === undefined) return true;
  const org = await readConnectorSecret(ctx.vault, "azure_devops", "org");
  const token = await readConnectorSecret(ctx.vault, "azure_devops", "token");
  const userId = await readConnectorSecret(ctx.vault, "azure_devops", "user_id");
  if (!org || !token || !userId) return true;
  if (listOf(slot.config()) !== list) return false;
  const env = extensionProcessEnv({
    AZURE_DEVOPS_ORG: org,
    AZURE_DEVOPS_TOKEN: token,
    ...(read.config.projects === null ? {} : { AZURE_DEVOPS_PROJECTS: String(list) }),
  });
  const manifest = manifestForFirstParty("azure_devops");
  const azure_devops = wrapServerSpec(
    { ...connectorSpawn("azure-devops"), env },
    manifest,
    ctx.sandboxCwd,
  );
  if (!occupySlot(ctx, claim, "azure-devops", { azure_devops })) return false;
  slot.state.projects = list;
  return true;
}

export async function ensureAzureDevopsMcp(ctx: MeshSpawnContext): Promise<void> {
  const { azureDevops } = ctx;
  if (azureDevops === undefined) return;
  for (let attempt = 0; attempt < ATTEMPTS; attempt += 1) {
    if (await startOnce(ctx, azureDevops)) return;
  }
}
