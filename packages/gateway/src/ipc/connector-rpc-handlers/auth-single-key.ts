// `connector.auth` for a gateway-only connector whose whole credential is ONE API key: the key is probed before it
// is stored (one egress row first, I29), then written to `<service>.api_key`. Used by CloudHealth (Phase 8 S5a-4)
// and Climatiq (S5a-2).

import type { ConnectorServiceId } from "../../connectors/connector-catalog.ts";
import { writeConnectorSecret } from "../../connectors/connector-vault.ts";
import { ConnectorRpcError } from "../connector-rpc-shared.ts";
import { registerAndSucceed, verifyBeforeStore } from "./auth-verify.ts";
import type { ConnectorRpcHandlerContext, ConnectorRpcHit } from "./context.ts";

const KEY_FIELDS = ["personalAccessToken", "token", "apiKey"] as const;

/** The handler for `service`; `label` names the product in the "requires an API key" refusal. */
export function singleApiKeyAuth(
  service: ConnectorServiceId,
  label: string,
): (ctx: ConnectorRpcHandlerContext) => Promise<ConnectorRpcHit> {
  return async (ctx) => {
    let key = "";
    for (const f of KEY_FIELDS) {
      const v = ctx.rec?.[f];
      if (typeof v === "string" && v.trim() !== "") {
        key = v.trim();
        break;
      }
    }
    if (key === "") {
      throw new ConnectorRpcError(-32602, `${label} requires an API key (--token <api_key>)`);
    }
    const verified = await verifyBeforeStore(ctx, service, { api_key: key });
    await writeConnectorSecret(ctx.vault, service, "api_key", key);
    return registerAndSucceed(ctx.localIndex, service, verified);
  };
}
