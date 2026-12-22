// Spawners for the chat services: Slack and Discord.

import { getValidSlackAccessToken } from "../../../auth/slack-access-token.ts";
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

/**
 * audit-ignore-next-line D11-vault-key (JSDoc reference, not vault-key construction)
 * Starts Slack MCP when `slack.oauth` is present in the Vault.
 */
export async function ensureSlackMcp(
  ctx: MeshSpawnContext,
  getToken: AccessTokenGetter = getValidSlackAccessToken,
): Promise<void> {
  const slotKey = LAZY_MESH.slack;
  if (reuseLiveClient(ctx, slotKey)) return;
  let token: string;
  try {
    token = await getToken(ctx.vault);
  } catch {
    return;
  }
  if (token === "") {
    return;
  }
  occupySlot(ctx, slotKey, "slack", {
    slack: wrap(
      {
        ...connectorSpawn("slack"),
        env: extensionProcessEnv({ SLACK_USER_ACCESS_TOKEN: token }),
      },
      "slack",
      ctx,
    ),
  });
}

export async function ensureDiscordMcp(ctx: MeshSpawnContext): Promise<void> {
  const slotKey = LAZY_MESH.discord;
  if (reuseLiveClient(ctx, slotKey)) return;
  const enabled = await readConnectorSecret(ctx.vault, "discord", "enabled");
  const token = await readConnectorSecret(ctx.vault, "discord", "bot_token");
  if (enabled !== "1" || token === null || token === "") {
    return;
  }
  occupySlot(ctx, slotKey, "discord", {
    discord: wrap(
      {
        ...connectorSpawn("discord"),
        env: extensionProcessEnv({ DISCORD_BOT_TOKEN: token }),
      },
      "discord",
      ctx,
    ),
  });
}
