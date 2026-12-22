// Spawners for the connectors whose credential is an OAuth access token.

import { getValidCanvaAccessToken } from "../../../auth/canva-access-token.ts";
import { getValidFigmaAccessToken } from "../../../auth/figma-access-token.ts";
import { getValidHubspotAccessToken } from "../../../auth/hubspot-access-token.ts";
import { getValidMendeleyAccessToken } from "../../../auth/mendeley-access-token.ts";
import { getValidMiroAccessToken } from "../../../auth/miro-access-token.ts";
import { getValidNotionAccessToken } from "../../../auth/notion-access-token.ts";
import { getValidZoomAccessToken } from "../../../auth/zoom-access-token.ts";
import { extensionProcessEnv } from "../../../extensions/spawn-env.ts";
import { readConnectorSecret } from "../../connector-vault.ts";
import { manifestForFirstParty } from "../first-party-manifests.ts";
import { connectorSpawn, LAZY_MESH } from "../keys.ts";
import type { MeshSpawnContext, ServerSpec } from "../slot.ts";
import { wrapServerSpec } from "../wrap-server-spec.ts";
import type { AccessTokenGetter } from "./access-token-types.ts";
import { occupySlot, reuseLiveClient } from "./slot-occupy.ts";

function wrap(spec: ServerSpec, serviceId: string, ctx: MeshSpawnContext): ServerSpec {
  return wrapServerSpec(spec, manifestForFirstParty(serviceId), ctx.sandboxCwd);
}

/** The connectors that need an OAuth access token, in one environment variable, and nothing else. */
type TokenOnlyConnector = "notion" | "mendeley" | "zoom" | "hubspot" | "miro" | "canva";

/** Starts one of them when its OAuth payload is stored and yields a token; otherwise does nothing. */
async function ensureTokenOnlyMcp(
  ctx: MeshSpawnContext,
  service: TokenOnlyConnector,
  tokenVariable: string,
  getToken: AccessTokenGetter,
): Promise<void> {
  const slotKey = LAZY_MESH[service];
  if (reuseLiveClient(ctx, slotKey)) return;
  const raw = await readConnectorSecret(ctx.vault, service, "oauth");
  if (raw === null || raw === "") {
    return;
  }
  let accessToken: string;
  try {
    accessToken = await getToken(ctx.vault);
  } catch {
    return;
  }
  if (accessToken === "") {
    return;
  }
  occupySlot(ctx, slotKey, service, {
    [service]: wrap(
      {
        ...connectorSpawn(service),
        env: extensionProcessEnv({ [tokenVariable]: accessToken }),
      },
      service,
      ctx,
    ),
  });
}

export function ensureNotionMcp(
  ctx: MeshSpawnContext,
  getToken: AccessTokenGetter = getValidNotionAccessToken,
): Promise<void> {
  return ensureTokenOnlyMcp(ctx, "notion", "NOTION_ACCESS_TOKEN", getToken);
}

export function ensureMendeleyMcp(
  ctx: MeshSpawnContext,
  getToken: AccessTokenGetter = getValidMendeleyAccessToken,
): Promise<void> {
  return ensureTokenOnlyMcp(ctx, "mendeley", "MENDELEY_ACCESS_TOKEN", getToken);
}

export function ensureZoomMcp(
  ctx: MeshSpawnContext,
  getToken: AccessTokenGetter = getValidZoomAccessToken,
): Promise<void> {
  return ensureTokenOnlyMcp(ctx, "zoom", "ZOOM_TOKEN", getToken);
}

export function ensureHubspotMcp(
  ctx: MeshSpawnContext,
  getToken: AccessTokenGetter = getValidHubspotAccessToken,
): Promise<void> {
  return ensureTokenOnlyMcp(ctx, "hubspot", "HUBSPOT_TOKEN", getToken);
}

export function ensureMiroMcp(
  ctx: MeshSpawnContext,
  getToken: AccessTokenGetter = getValidMiroAccessToken,
): Promise<void> {
  return ensureTokenOnlyMcp(ctx, "miro", "MIRO_TOKEN", getToken);
}

export function ensureCanvaMcp(
  ctx: MeshSpawnContext,
  getToken: AccessTokenGetter = getValidCanvaAccessToken,
): Promise<void> {
  return ensureTokenOnlyMcp(ctx, "canva", "CANVA_TOKEN", getToken);
}

/**
 * audit-ignore-next-line D11-vault-key (JSDoc reference, not vault-key construction)
 * Starts Figma MCP when BOTH `figma.oauth` (a resolvable access token) AND the
 * non-secret `figma.team_id` are present in the Vault.
 */
export async function ensureFigmaMcp(
  ctx: MeshSpawnContext,
  getToken: AccessTokenGetter = getValidFigmaAccessToken,
): Promise<void> {
  const slotKey = LAZY_MESH.figma;
  if (reuseLiveClient(ctx, slotKey)) return;
  const raw = await readConnectorSecret(ctx.vault, "figma", "oauth");
  const teamId = (await readConnectorSecret(ctx.vault, "figma", "team_id"))?.trim() ?? "";
  if (raw === null || raw === "" || teamId === "") {
    return;
  }
  let accessToken: string;
  try {
    accessToken = await getToken(ctx.vault);
  } catch {
    return;
  }
  if (accessToken === "") {
    return;
  }
  occupySlot(ctx, slotKey, "figma", {
    figma: wrap(
      {
        ...connectorSpawn("figma"),
        env: extensionProcessEnv({ FIGMA_TOKEN: accessToken, FIGMA_TEAM_ID: teamId }),
      },
      "figma",
      ctx,
    ),
  });
}
