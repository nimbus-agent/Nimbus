// Spawners for the issue trackers and the wiki: Linear, Jira, monday.com and Confluence.

import { extensionProcessEnv } from "../../../extensions/spawn-env.ts";
import { isAtlassianCloudId } from "../../atlassian-cloud-id.ts";
import { readConnectorSecret } from "../../connector-vault.ts";
import { readMondayToken } from "../../monday-credential.ts";
import { manifestForFirstParty, siteUrlWithScheme } from "../first-party-manifests.ts";
import { connectorSpawn, LAZY_MESH } from "../keys.ts";
import { type MeshSpawnContext, type ServerSpec, unlessSlotMoved } from "../slot.ts";
import { wrapServerSpec } from "../wrap-server-spec.ts";
import { manifestWithConfiguredHost } from "./configured-host-manifest.ts";
import { occupySlot, reuseLiveClient } from "./slot-occupy.ts";

function wrap(spec: ServerSpec, serviceId: string, ctx: MeshSpawnContext): ServerSpec {
  return wrapServerSpec(spec, manifestForFirstParty(serviceId), ctx.sandboxCwd);
}

/**
 * audit-ignore-next-line D11-vault-key (JSDoc reference, not vault-key construction)
 * Starts Linear MCP when `linear.api_key` is present in the Vault.
 */
export async function ensureLinearMcp(ctx: MeshSpawnContext): Promise<void> {
  const slotKey = LAZY_MESH.linear;
  if (reuseLiveClient(ctx, slotKey)) return;
  const apiKey = await readConnectorSecret(ctx.vault, "linear", "api_key");
  if (apiKey === null || apiKey === "") {
    return;
  }
  occupySlot(ctx, slotKey, "linear", {
    linear: wrap(
      {
        ...connectorSpawn("linear"),
        env: extensionProcessEnv({ LINEAR_API_KEY: apiKey }),
      },
      "linear",
      ctx,
    ),
  });
}

export async function ensureMondayMcp(ctx: MeshSpawnContext): Promise<void> {
  const slotKey = LAZY_MESH.monday;
  if (reuseLiveClient(ctx, slotKey)) return;
  const token = await unlessSlotMoved(ctx, slotKey, () => readMondayToken(ctx.vault));
  if (token === undefined || token === null) return;
  occupySlot(ctx, slotKey, "monday", {
    monday: wrap(
      { ...connectorSpawn("monday"), env: extensionProcessEnv({ MONDAY_API_TOKEN: token }) },
      "monday",
      ctx,
    ),
  });
}

/**
 * The optional `JIRA_CLOUD_ID` variable of the Jira child: the stored, trimmed Atlassian cloud id
 * when it is a well-formed one, else nothing (an absent key reads `null`). Leaving the variable out
 * lets the connector discover the id from `_edge/tenant_info` on an `*.atlassian.net` site; a
 * malformed stored value is dropped rather than handed to the child. The caller spreads this into
 * the `extensionProcessEnv` argument (I1), which adds the baseline and nothing else.
 */
export function jiraCloudIdEnv(stored: string | null): Record<string, string> {
  const cloudId = stored?.trim() ?? "";
  return cloudId !== "" && isAtlassianCloudId(cloudId) ? { JIRA_CLOUD_ID: cloudId } : {};
}

export async function ensureJiraMcp(ctx: MeshSpawnContext): Promise<void> {
  const slotKey = LAZY_MESH.jira;
  if (reuseLiveClient(ctx, slotKey)) return;
  const token = await readConnectorSecret(ctx.vault, "jira", "api_token");
  const email = await readConnectorSecret(ctx.vault, "jira", "email");
  const baseUrl = await readConnectorSecret(ctx.vault, "jira", "base_url");
  const cloudId = await readConnectorSecret(ctx.vault, "jira", "cloud_id");
  if (
    token === null ||
    token === "" ||
    email === null ||
    email === "" ||
    baseUrl === null ||
    baseUrl === ""
  ) {
    return;
  }
  occupySlot(ctx, slotKey, "jira", {
    jira: wrapServerSpec(
      {
        ...connectorSpawn("jira"),
        env: extensionProcessEnv({
          JIRA_API_TOKEN: token,
          JIRA_EMAIL: email,
          JIRA_BASE_URL: baseUrl,
          ...jiraCloudIdEnv(cloudId),
        }),
      },
      manifestWithConfiguredHost("jira", siteUrlWithScheme(baseUrl)),
      ctx.sandboxCwd,
    ),
  });
}

export async function ensureConfluenceMcp(ctx: MeshSpawnContext): Promise<void> {
  const slotKey = LAZY_MESH.confluence;
  if (reuseLiveClient(ctx, slotKey)) return;
  const token = await readConnectorSecret(ctx.vault, "confluence", "api_token");
  const em = await readConnectorSecret(ctx.vault, "confluence", "email");
  const baseUrl = await readConnectorSecret(ctx.vault, "confluence", "base_url");
  if (
    token === null ||
    token === "" ||
    em === null ||
    em === "" ||
    baseUrl === null ||
    baseUrl === ""
  ) {
    return;
  }
  occupySlot(ctx, slotKey, "confluence", {
    confluence: wrapServerSpec(
      {
        ...connectorSpawn("confluence"),
        env: extensionProcessEnv({
          CONFLUENCE_API_TOKEN: token,
          CONFLUENCE_EMAIL: em,
          CONFLUENCE_BASE_URL: baseUrl,
        }),
      },
      manifestWithConfiguredHost("confluence", siteUrlWithScheme(baseUrl)),
      ctx.sandboxCwd,
    ),
  });
}
