import type { Database } from "bun:sqlite";
import {
  type ConnectorServiceId,
  GOOGLE_CONNECTOR_SERVICES,
  MICROSOFT_CONNECTOR_SERVICES,
  normalizeConnectorServiceId,
} from "../../connectors/connector-catalog.ts";
import {
  clearConnectorVaultSecretKeys,
  clearSnowflakeUsageVaultKeys,
} from "../../connectors/connector-secrets-manifest.ts";
import {
  ALL_GOOGLE_OAUTH_VAULT_KEYS,
  clearOAuthVaultIfProviderUnused,
  sharedOAuthKey,
} from "../../connectors/connector-vault.ts";
import { removeDoorApprovals } from "../../connectors/connector-writes/door-approval-store.ts";
import { extensionIdBackingServiceId } from "../../connectors/extension-sync/extension-identity.ts";
import {
  clearRemoveIntent,
  getPendingRemoveIntents,
  writeRemoveIntent,
} from "../../connectors/remove-intent.ts";
import {
  deleteUserMcpConnector,
  USER_MCP_SERVICE_ID_PATTERN,
} from "../../connectors/user-mcp-store.ts";
import type { LocalIndex } from "../../index/local-index.ts";
import type { SyncScheduler } from "../../sync/scheduler.ts";
import type { NimbusVault } from "../../vault/nimbus-vault.ts";
import {
  ConnectorRpcError,
  requireRegisteredSchedulerServiceId,
  sumItemsSiblingServices,
} from "../connector-rpc-shared.ts";
import type { ConnectorRpcHandlerContext, ConnectorRpcHit } from "./context.ts";

async function snapshotGoogleOAuthIfLastFamilyMember(
  vault: NimbusVault,
  db: Database,
  normalizedForFamily: ConnectorServiceId | null,
): Promise<Record<string, string> | null> {
  if (
    normalizedForFamily === null ||
    !GOOGLE_CONNECTOR_SERVICES.has(normalizedForFamily) ||
    sumItemsSiblingServices(db, normalizedForFamily, GOOGLE_CONNECTOR_SERVICES) !== 0
  ) {
    return null;
  }
  // Independent per-key lookups over a short fixed key list, so they run concurrently; `snap` is
  // still filled in key order.
  const entries = await Promise.all(
    ALL_GOOGLE_OAUTH_VAULT_KEYS.map(async (k) => [k, await vault.get(k)] as const),
  );
  const snap: Record<string, string> = {};
  for (const [k, v] of entries) {
    if (v !== null && v !== "") {
      snap[k] = v;
    }
  }
  return Object.keys(snap).length > 0 ? snap : null;
}

async function snapshotMicrosoftOAuthIfLastFamilyMember(
  vault: NimbusVault,
  db: Database,
  normalizedForFamily: ConnectorServiceId | null,
): Promise<string | null> {
  if (
    normalizedForFamily === null ||
    !MICROSOFT_CONNECTOR_SERVICES.has(normalizedForFamily) ||
    sumItemsSiblingServices(db, normalizedForFamily, MICROSOFT_CONNECTOR_SERVICES) !== 0
  ) {
    return null;
  }
  return await vault.get(sharedOAuthKey("microsoft"));
}

function unregisterConnectorFromSyncScheduler(
  syncScheduler: SyncScheduler | undefined,
  id: string,
): void {
  if (syncScheduler === undefined) {
    return;
  }
  if (id === "github") {
    syncScheduler.unregister("github_actions");
    syncScheduler.unregister("github_billing");
    syncScheduler.unregister("supply_chain");
  }
  if (id === "gitlab") syncScheduler.unregister("gitlab_billing");
  if (id === "bitbucket") syncScheduler.unregister("bitbucket_billing");
  if (id === "jenkins") syncScheduler.unregister("jenkins_billing");
  if (id === "aws") {
    syncScheduler.unregister("aws_billing");
    syncScheduler.unregister("aws_access");
  }
  if (id === "okta") syncScheduler.unregister("okta_access");
  if (id === "azure") syncScheduler.unregister("azure_billing");
  if (id === "gcp") {
    syncScheduler.unregister("gcp_billing");
    syncScheduler.unregister("bigquery_jobs");
  }
  if (id === "snowflake") syncScheduler.unregister("snowflake_usage");
  if (id === "databricks") syncScheduler.unregister("databricks_usage");
  syncScheduler.unregister(id);
}

function removeConnectorIndexEntries(localIndex: LocalIndex, id: string): number {
  let itemsDeleted = 0;
  if (id === "github") {
    itemsDeleted += localIndex.removeConnectorIndexData("github_actions");
    // Phase 7 slice 5: the GitHub billing cost lines (`deleteCostLinesBySource("github_billing")`).
    itemsDeleted += localIndex.removeConnectorIndexData("github_billing");
    // Phase 12: the supply-chain rows (`eraseSupplyChainForService`), read with the same token.
    itemsDeleted += localIndex.removeConnectorIndexData("supply_chain");
  }
  // Phase 7 slice 8: the GitLab compute-minute cost lines go with the GitLab connector.
  if (id === "gitlab") itemsDeleted += localIndex.removeConnectorIndexData("gitlab_billing");
  // Phase 7 slice 9: the Bitbucket Pipelines cost lines go with the Bitbucket connector.
  if (id === "bitbucket") itemsDeleted += localIndex.removeConnectorIndexData("bitbucket_billing");
  // Phase 7 slice 10: the Jenkins build-minute cost lines go with the Jenkins connector.
  if (id === "jenkins") itemsDeleted += localIndex.removeConnectorIndexData("jenkins_billing");
  // Phase 7 slice 11a: the AWS cost lines go with the AWS connector.
  if (id === "aws") {
    itemsDeleted += localIndex.removeConnectorIndexData("aws_billing");
    // Phase 12: what the access review stored (`eraseAccessReviewForService`).
    itemsDeleted += localIndex.removeConnectorIndexData("aws_access");
  }
  // Phase 12: the Okta half of the access review (`eraseOktaAccessForService`).
  if (id === "okta") itemsDeleted += localIndex.removeConnectorIndexData("okta_access");
  // Phase 7 slice 12a: the Azure cost lines go with the Azure connector.
  if (id === "azure") itemsDeleted += localIndex.removeConnectorIndexData("azure_billing");
  // Phase 7 slice 13: the GCP cost lines go with the GCP connector.
  if (id === "gcp") {
    itemsDeleted += localIndex.removeConnectorIndexData("gcp_billing");
    itemsDeleted += localIndex.removeConnectorIndexData("bigquery_jobs");
  }
  // Phase 8 S4b: the Snowflake usage lines go with the Snowflake connector (its keys are in snowflake's manifest).
  if (id === "snowflake") itemsDeleted += localIndex.removeConnectorIndexData("snowflake_usage");
  // Phase 8 S4c: the Databricks usage lines go with the Databricks connector.
  if (id === "databricks") itemsDeleted += localIndex.removeConnectorIndexData("databricks_usage");
  itemsDeleted += localIndex.removeConnectorIndexData(id);
  return itemsDeleted;
}

async function restoreGoogleAndMicrosoftOAuthBackups(
  vault: NimbusVault,
  googleOAuthBackup: Record<string, string> | null,
  microsoftOAuthBackup: string | null,
): Promise<void> {
  if (googleOAuthBackup !== null) {
    for (const [k, v] of Object.entries(googleOAuthBackup)) {
      await vault.set(k, v); // NOSONAR S9382: sequential by design - the macOS vault's set() read-modify-writes one shared key index, so concurrent restores would drop entries
    }
  }
  if (microsoftOAuthBackup !== null) {
    await vault.set(sharedOAuthKey("microsoft"), microsoftOAuthBackup);
  }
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

  const normalizedForFamily = normalizeConnectorServiceId(id);
  const [googleOAuthBackup, microsoftOAuthBackup] = await Promise.all([
    snapshotGoogleOAuthIfLastFamilyMember(vault, db, normalizedForFamily),
    snapshotMicrosoftOAuthIfLastFamilyMember(vault, db, normalizedForFamily),
  ]);

  // A run in flight that writes at its end (Trivy) is stopped first, so it cannot write back the
  // items deleted below.
  await syncScheduler?.syncableFor(id)?.abortForRemoval?.();
  if (id === "github") await syncScheduler?.syncableFor("supply_chain")?.abortForRemoval?.();
  if (id === "aws") await syncScheduler?.syncableFor("aws_access")?.abortForRemoval?.();
  if (id === "okta") await syncScheduler?.syncableFor("okta_access")?.abortForRemoval?.();
  unregisterConnectorFromSyncScheduler(syncScheduler, id);
  // A user MCP server's agent approvals live and die with its registration (AD5a, D-5): the row and
  // its approvals go in ONE transaction, so a row that cannot be deleted leaves them. A first-party
  // connector's approvals are the owner's, not the registration's, and stay.
  db.transaction(() => {
    deleteUserMcpConnector(db, id);
    if (USER_MCP_SERVICE_ID_PATTERN.test(id)) removeDoorApprovals(db, id);
  })();
  if (ctx.connectorMesh !== undefined && USER_MCP_SERVICE_ID_PATTERN.test(id)) {
    // Stops the child and deletes its sandbox leaf; never throws (a locked leaf is logged).
    await ctx.connectorMesh.removeUserMcpSandbox(id);
  }
  const itemsDeleted = removeConnectorIndexEntries(localIndex, id);

  let vaultKeys: string[] = [];
  try {
    vaultKeys = await clearOAuthVaultIfProviderUnused(vault, db, id);
    const normalizedBuiltin = normalizeConnectorServiceId(id);
    if (normalizedBuiltin !== null) {
      vaultKeys.push(...(await clearConnectorVaultSecretKeys(vault, normalizedBuiltin)));
    }
    if (id === "snowflake_usage") vaultKeys.push(...(await clearSnowflakeUsageVaultKeys(vault)));
  } catch (removeErr) {
    await restoreGoogleAndMicrosoftOAuthBackups(vault, googleOAuthBackup, microsoftOAuthBackup);
    throw removeErr;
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
      localIndex.removeConnectorIndexData(serviceId);
      await clearOAuthVaultIfProviderUnused(vault, db, serviceId); // NOSONAR S9382: sequential by design - the provider-unused check counts index rows that the previous pending removal just deleted
      const normalizedBuiltin = normalizeConnectorServiceId(serviceId);
      if (normalizedBuiltin !== null) {
        await clearConnectorVaultSecretKeys(vault, normalizedBuiltin); // NOSONAR S9382: sequential by design - each pending removal completes (index, OAuth, secrets, intent) before the next one's provider-unused check
      }
      if (serviceId === "snowflake_usage") await clearSnowflakeUsageVaultKeys(vault); // NOSONAR S9382: sequential by design, as above
      if (serviceId === "github") localIndex.removeConnectorIndexData("supply_chain");
      if (serviceId === "aws") localIndex.removeConnectorIndexData("aws_access");
      if (serviceId === "okta") localIndex.removeConnectorIndexData("okta_access");
      if (serviceId === "snowflake") localIndex.removeConnectorIndexData("snowflake_usage");
      if (serviceId === "databricks") localIndex.removeConnectorIndexData("databricks_usage");
      clearRemoveIntent(db, serviceId);
      completed.push(serviceId);
    } catch {
      // Leave the intent intact — will retry on next startup.
    }
  }
  return completed;
}
