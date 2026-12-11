// `connector.auth cloud_carbon_footprint` (Phase 8 S5a-1): the base URL of the owner's self-hosted Cloud Carbon
// Footprint API. CCF has no auth, so the address is the whole credential. It must be https, or http to this machine
// (`safeBase`), and it is probed (a list of emissions factors) before it is stored, with the probe's egress row
// appended first (I29). No message echoes the address.

import { writeConnectorSecret } from "../../connectors/connector-vault.ts";
import { safeBase } from "../../connectors/safe-base-url.ts";
import { ConnectorRpcError } from "../connector-rpc-shared.ts";
import { registerAndSucceed, verifyBeforeStore } from "./auth-verify.ts";
import type { ConnectorRpcHandlerContext, ConnectorRpcHit } from "./context.ts";

const SERVICE = "cloud_carbon_footprint";

function text(rec: Record<string, unknown> | undefined, ...keys: string[]): string {
  for (const k of keys) {
    const v = rec?.[k];
    if (typeof v === "string" && v.trim() !== "") return v.trim();
  }
  return "";
}

export async function connectorAuthCcf(ctx: ConnectorRpcHandlerContext): Promise<ConnectorRpcHit> {
  const raw = text(ctx.rec, "apiBaseUrl", "baseUrl");
  if (raw === "") {
    throw new ConnectorRpcError(
      -32602,
      "Cloud Carbon Footprint requires --api-base <url> (the address of your CCF API, e.g. https://ccf.example/)",
    );
  }
  const base = safeBase(raw);
  if (base === null) {
    throw new ConnectorRpcError(
      -32602,
      "The Cloud Carbon Footprint address must be https (http only to this machine) and carry no user, query or fragment. Nothing was stored.",
    );
  }
  const verified = await verifyBeforeStore(ctx, SERVICE, { base_url: base.root });
  // One key, so there is no pair to keep in step: a failed write leaves the previous address as it was.
  await writeConnectorSecret(ctx.vault, SERVICE, "base_url", base.root);
  return registerAndSucceed(ctx.localIndex, SERVICE, verified);
}
