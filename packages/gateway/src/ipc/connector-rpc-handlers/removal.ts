import type { Database } from "bun:sqlite";
import { normalizeConnectorServiceId } from "../../connectors/connector-catalog.ts";
import {
  clearConnectorVaultSecretKeys,
  clearSnowflakeUsageVaultKeys,
} from "../../connectors/connector-secrets-manifest.ts";
import { removeDoorApprovals } from "../../connectors/connector-writes/door-approval-store.ts";
import { extensionIdBackingServiceId } from "../../connectors/extension-sync/extension-identity.ts";
import { COPYING } from "../../connectors/oauth-service-sign-in.ts";
import {
  clearOAuthVaultIfProviderUnused,
  deleteKeys,
  lookUpKey,
  oauthFamilyKeys,
  removalWrites,
} from "../../connectors/oauth-sign-out.ts";
import {
  clearRemoveIntent,
  getPendingRemoveIntents,
  writeRemoveIntent,
} from "../../connectors/remove-intent.ts";
import { isRetiredConnector } from "../../connectors/retired-connectors.ts";
import { noteSignInChanged } from "../../connectors/sign-in-generation.ts";
import {
  deleteUserMcpConnector,
  USER_MCP_SERVICE_ID_PATTERN,
} from "../../connectors/user-mcp-store.ts";
import { dbTransaction } from "../../db/write.ts";
import type { LocalIndex } from "../../index/local-index.ts";
import { pruneOrphanedMedia } from "../../multimodal/orphan-prune.ts";
import { errorText } from "../../util/error-text.ts";
import type { NimbusVault } from "../../vault/nimbus-vault.ts";
import { ConnectorRpcError, requireRegisteredSchedulerServiceId } from "../connector-rpc-shared.ts";
import { withCompanions } from "./companions.ts";
import type { ConnectorRpcHandlerContext, ConnectorRpcHit } from "./context.ts";
import { retireChildrenFor } from "./sign-in-restart.ts";

/**
 * The provider's OAuth keys before a Google or Microsoft removal, put back when a later step fails.
 * Always taken: which of them the removal deletes is decided after the items are gone. `null`: the
 * Vault holds none, so a copy the removal wrote there is deleted again. Another build's key is left
 * out. A failed lookup stops the removal here: the undo could not tell its own writes later.
 */
async function snapshotOAuthKeys(
  vault: NimbusVault,
  serviceId: string,
): Promise<readonly (readonly [string, string | null])[]> {
  // Independent per-key lookups over a short fixed key list, so they run concurrently.
  const entries = await Promise.all(
    oauthFamilyKeys(serviceId).map(async (k) => {
      const value = await lookUpKey(vault, k);
      return value === undefined ? undefined : ([k, value === "" ? null : value] as const);
    }),
  );
  return entries.filter((entry) => entry !== undefined);
}

/**
 * Deletes what the connector and its companions stored: items, cost lines, supply-chain rows, the access review.
 */
function removeConnectorIndexEntries(localIndex: LocalIndex, id: string): number {
  let itemsDeleted = 0;
  for (const service of withCompanions(id)) {
    itemsDeleted += localIndex.removeConnectorIndexData(service);
  }
  return itemsDeleted;
}

/**
 * A retired connector's items leave the media pass nothing to run for, so the captions and grants
 * of the removed items are swept here rather than at the next pass.
 */
function pruneRetiredMedia(db: Database, serviceId: string): void {
  if (isRetiredConnector(serviceId)) pruneOrphanedMedia(db, Date.now());
}

/**
 * Undoes what a failed removal did to the sign-ins. A key that holds anything the removal could not
 * have written has a sign-in made, or a token refreshed, since the snapshot: it is left alone. When a
 * lookup fails nothing is undone, and the next start finishes the removal from where it stopped.
 */
async function restoreOAuthKeys(
  vault: NimbusVault,
  snapshot: readonly (readonly [string, string | null])[],
): Promise<void> {
  const written = removalWrites(snapshot.map(([, v]) => v));
  const now = await Promise.all(snapshot.map(([k]) => lookUpKey(vault, k)));
  const undo = snapshot.filter(([, v], i) => {
    const held = now[i];
    if (held === undefined) return false;
    return held !== v && (held === null || written.has(held));
  });
  // Sign-ins back first, own keys before the shared one (which alone would serve every connector), then
  // the copies away, and last the mark that says others may still wait for theirs.
  for (const [k, v] of undo.toReversed()) {
    if (v !== null) await vault.set(k, v); // NOSONAR S9382: sequential by design - the macOS vault's set() read-modify-writes one shared key index, so concurrent restores would drop entries
  }
  const added = undo.filter(([, v]) => v === null).map(([k]) => k);
  const isMark = (key: string): boolean => now[snapshot.findIndex(([k]) => k === key)] === COPYING;
  await deleteKeys(vault, [...added.filter((k) => !isMark(k)), ...added.filter(isMark)]);
}

/**
 * Plan decision 7: an extension-backed id has ONE removal path, `extension remove`, which also stops
 * the mesh slot and drops the grant; clearing only the index here would leave both alive. Returns
 * the refusal for `id`, or `undefined` when no extension backs it.
 */
function extensionBackedRefusal(
  ctx: ConnectorRpcHandlerContext,
  id: string,
): ConnectorRpcError | undefined {
  const db = ctx.localIndex.getDatabase();
  const backing =
    ctx.extensionBackingId ??
    ((s: string) => extensionIdBackingServiceId(db, s, ctx.continuityTable));
  const extensionId = backing(id);
  if (extensionId === undefined) return undefined;
  return new ConnectorRpcError(
    -32602,
    `ERR_CONNECTOR_IS_EXTENSION: ${id} is synced by the extension ${extensionId}; remove it with \`nimbus extension remove ${extensionId}\` (connector pause, resume and sync still work)`,
  );
}

/**
 * Asked by the router BEFORE the owner HITL gate, so an extension-backed removal is refused with no
 * prompt and no "approved" audit row for a removal that never ran. An id that does not resolve is
 * left for the handler to refuse after the gate, exactly as before.
 */
export function refuseExtensionBackedRemoval(ctx: ConnectorRpcHandlerContext): void {
  let id: string;
  try {
    id = requireRegisteredSchedulerServiceId(ctx.rec, ctx.localIndex);
  } catch {
    return;
  }
  const refusal = extensionBackedRefusal(ctx, id);
  if (refusal !== undefined) throw refusal;
}

export async function handleConnectorRemove(
  ctx: ConnectorRpcHandlerContext,
): Promise<ConnectorRpcHit> {
  const { rec, vault, localIndex, syncScheduler } = ctx;
  const id = requireRegisteredSchedulerServiceId(rec, localIndex);
  const db = localIndex.getDatabase();

  // Backstop for a caller that reaches the handler without the router's pre-gate check.
  const refusal = extensionBackedRefusal(ctx, id);
  if (refusal !== undefined) throw refusal;

  writeRemoveIntent(db, id);

  const builtinId = normalizeConnectorServiceId(id);
  const oauthSnapshot = await snapshotOAuthKeys(vault, id);

  // Unregistered first, so the scheduler records nothing for a run that is stopped here. Then a run
  // in flight that writes at its end (Trivy) is stopped, so it cannot write back the items deleted
  // below.
  const services = withCompanions(id);
  const syncables = services.map((s) => syncScheduler?.syncableFor(s));
  for (const service of services) syncScheduler?.unregister(service);
  await Promise.all(syncables.map(async (s) => await s?.abortForRemoval?.()));
  // A user MCP server's agent approvals live and die with its registration (AD5a, D-5): the row and
  // its approvals go in ONE transaction, so a row that cannot be deleted leaves them. A first-party
  // connector's approvals are the owner's, not the registration's, and stay.
  dbTransaction(db, () => {
    deleteUserMcpConnector(db, id);
    if (USER_MCP_SERVICE_ID_PATTERN.test(id)) removeDoorApprovals(db, id);
  });
  if (ctx.connectorMesh !== undefined && USER_MCP_SERVICE_ID_PATTERN.test(id)) {
    // Stops the child and deletes its sandbox leaf; never throws (a locked leaf is logged).
    await ctx.connectorMesh.removeUserMcpSandbox(id);
  }
  const itemsDeleted = removeConnectorIndexEntries(localIndex, id);
  pruneRetiredMedia(db, id);

  let vaultKeys: string[] = [];
  try {
    vaultKeys = await clearOAuthVaultIfProviderUnused(vault, db, id);
    if (builtinId !== null) {
      vaultKeys.push(...(await clearConnectorVaultSecretKeys(vault, builtinId)));
    }
    if (id === "snowflake_usage") vaultKeys.push(...(await clearSnowflakeUsageVaultKeys(vault)));
  } catch (removeErr) {
    try {
      await restoreOAuthKeys(vault, oauthSnapshot);
    } catch (undoErr) {
      throw new Error(
        `${errorText(removeErr)} (undoing it failed too: ${errorText(undoErr)} The next gateway start finishes the removal.)`,
        { cause: removeErr },
      );
    }
    throw removeErr;
  } finally {
    // A built-in connector's child read the credential at spawn, and would go on using it.
    if (builtinId !== null) retireChildrenFor(ctx.connectorMesh, services);
    else noteSignInChanged([id]);
  }

  clearRemoveIntent(db, id);

  return { kind: "hit", value: { ok: true, itemsDeleted, vaultKeysRemoved: vaultKeys } };
}

export async function resumePendingRemovals(
  vault: NimbusVault,
  localIndex: LocalIndex,
): Promise<string[]> {
  const db = localIndex.getDatabase();
  const pending = getPendingRemoveIntents(db);
  const completed: string[] = [];
  for (const serviceId of pending) {
    try {
      removeConnectorIndexEntries(localIndex, serviceId);
      pruneRetiredMedia(db, serviceId);
      await clearOAuthVaultIfProviderUnused(vault, db, serviceId); // NOSONAR S9382: sequential by design - the provider-unused check counts index rows that the previous pending removal just deleted
      const normalizedBuiltin = normalizeConnectorServiceId(serviceId);
      if (normalizedBuiltin !== null) {
        await clearConnectorVaultSecretKeys(vault, normalizedBuiltin); // NOSONAR S9382: sequential by design - each pending removal completes (index, OAuth, secrets, intent) before the next one's provider-unused check
      }
      if (serviceId === "snowflake_usage") await clearSnowflakeUsageVaultKeys(vault); // NOSONAR S9382: sequential by design, as above
      clearRemoveIntent(db, serviceId);
      completed.push(serviceId);
    } catch {
      // Leave the intent intact — will retry on next startup.
    }
  }
  return completed;
}
