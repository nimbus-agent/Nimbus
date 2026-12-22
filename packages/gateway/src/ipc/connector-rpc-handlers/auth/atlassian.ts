/** `connector.auth` for Jira and Confluence, which sign in with a site URL, an email and an API token. */

import { isAtlassianCloudId } from "../../../connectors/atlassian-cloud-id.ts";
import {
  deleteConnectorSecret,
  readConnectorSecret,
  writeConnectorSecret,
} from "../../../connectors/connector-vault.ts";
import {
  ConnectorRpcError,
  parseAtlassianSiteCredentials,
  registerAtlassianApiConnectorAuth,
} from "../../connector-rpc-shared.ts";
import { verifyBeforeStore } from "../auth-verify.ts";
import type { ConnectorRpcHandlerContext, ConnectorRpcHit } from "../context.ts";

/**
 * Jira's optional `cloudId` (`nimbus connector auth jira --cloud-id`): the Atlassian site UUID the
 * Operations alert tools need. Absent or blank is `""` (nothing stored, a stored id is left alone);
 * anything else must be a well-formed cloud id, else `-32602` BEFORE the credential is probed or
 * anything is stored.
 */
function jiraCloudIdField(rec: Record<string, unknown> | undefined): string {
  const raw = rec?.["cloudId"];
  if (raw === undefined || raw === null) return "";
  const value = typeof raw === "string" ? raw.trim() : undefined;
  if (value === "") return "";
  if (value === undefined || !isAtlassianCloudId(value)) {
    throw new ConnectorRpcError(-32602, "jira cloudId must be an Atlassian cloud id (a UUID)");
  }
  return value;
}

export async function connectorAuthJira(c: ConnectorRpcHandlerContext): Promise<ConnectorRpcHit> {
  const creds = parseAtlassianSiteCredentials(c.rec, {
    missingEmail: "Missing Atlassian account email for jira (atlassianEmail)",
    missingToken: "Missing API token for jira",
    missingBase:
      "Missing Jira site base URL for jira (apiBaseUrl), e.g. https://your-domain.atlassian.net",
  });
  const cloudId = jiraCloudIdField(c.rec);
  const verified = await verifyBeforeStore(c, "jira", {
    base_url: creds.baseNormalized,
    email: creds.email,
    api_token: creds.apiToken,
  });
  // Everything below mutates the Vault, so the child restart is in a `finally`: it reads all four
  // values at spawn only, and a write that throws midway must still retire a running one. A
  // refused or invalid auth threw above, before any write, and never reaches this.
  let value: Awaited<ReturnType<typeof registerAtlassianApiConnectorAuth>>;
  try {
    // A stored cloud id belongs to the site it was stored for. With no new id supplied, keep it
    // only when the site is unchanged; otherwise the child would hand the OLD tenant's id to the
    // Operations alert tools of the new site. Cleared BEFORE the new site is written, so a failure
    // later leaves no stale id (an absent id is the safe state).
    if (cloudId === "") {
      const storedBase = await readConnectorSecret(c.vault, "jira", "base_url");
      if (storedBase !== creds.baseNormalized) {
        await deleteConnectorSecret(c.vault, "jira", "cloud_id");
      }
    }
    value = await registerAtlassianApiConnectorAuth({
      vault: c.vault,
      localIndex: c.localIndex,
      serviceId: "jira",
      creds,
    });
    if (cloudId !== "") await writeConnectorSecret(c.vault, "jira", "cloud_id", cloudId);
  } finally {
    c.connectorMesh?.restartJira();
  }
  return { kind: "hit", value: { ...value, verified } };
}

export async function connectorAuthConfluence(
  c: ConnectorRpcHandlerContext,
): Promise<ConnectorRpcHit> {
  const creds = parseAtlassianSiteCredentials(c.rec, {
    missingEmail: "Missing Atlassian account email for confluence (atlassianEmail)",
    missingToken: "Missing API token for confluence",
    missingBase:
      "Missing Confluence site base URL (apiBaseUrl), e.g. https://your-domain.atlassian.net",
  });
  const value = await registerAtlassianApiConnectorAuth({
    vault: c.vault,
    localIndex: c.localIndex,
    serviceId: "confluence",
    creds,
  });
  return { kind: "hit", value: { ...value, verified: null } };
}
