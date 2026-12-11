// `connector.auth statsig` (Phase 8 S2b): a Statsig Console API key, probed against the Console API
// before it is stored (one egress row first, I29).

import { writeConnectorSecret } from "../../connectors/connector-vault.ts";
import { ConnectorRpcError } from "../connector-rpc-shared.ts";
import { registerAndSucceed, verifyBeforeStore } from "./auth-verify.ts";
import type { ConnectorRpcHandlerContext, ConnectorRpcHit } from "./context.ts";

const KEY_FIELDS = ["personalAccessToken", "token", "apiKey"] as const;

export async function connectorAuthStatsig(
  ctx: ConnectorRpcHandlerContext,
): Promise<ConnectorRpcHit> {
  let key = "";
  for (const f of KEY_FIELDS) {
    const v = ctx.rec?.[f];
    if (typeof v === "string" && v.trim() !== "") {
      key = v.trim();
      break;
    }
  }
  if (key === "") {
    throw new ConnectorRpcError(-32602, "Statsig requires a Console API key (--token <key>)");
  }
  const verified = await verifyBeforeStore(ctx, "statsig", { api_key: key });
  await writeConnectorSecret(ctx.vault, "statsig", "api_key", key);
  return registerAndSucceed(ctx.localIndex, "statsig", verified);
}
