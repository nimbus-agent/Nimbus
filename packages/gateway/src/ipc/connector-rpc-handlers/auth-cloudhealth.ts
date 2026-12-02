// `connector.auth cloudhealth` (Phase 8 S5a-4): a CloudHealth API key, probed against `/olap_reports` before it is
// stored (one egress row first, I29).

import { writeConnectorSecret } from "../../connectors/connector-vault.ts";
import { ConnectorRpcError } from "../connector-rpc-shared.ts";
import { registerAndSucceed, verifyBeforeStore } from "./auth-verify.ts";
import type { ConnectorRpcHandlerContext, ConnectorRpcHit } from "./context.ts";

const KEY_FIELDS = ["personalAccessToken", "token", "apiKey"] as const;

export async function connectorAuthCloudhealth(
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
    throw new ConnectorRpcError(-32602, "CloudHealth requires an API key (--token <api_key>)");
  }
  const verified = await verifyBeforeStore(ctx, "cloudhealth", { api_key: key });
  await writeConnectorSecret(ctx.vault, "cloudhealth", "api_key", key);
  return registerAndSucceed(ctx.localIndex, "cloudhealth", verified);
}
