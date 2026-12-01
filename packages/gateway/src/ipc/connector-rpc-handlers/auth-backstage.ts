// `connector.auth backstage` (Phase 8 S1c): the base URL of a self-hosted Backstage and an API token.
// The base must be https, or http to this machine (`safeBase`); the token is probed against the
// catalog before anything is stored, with the probe's egress row appended first (I29).

import { writeConnectorSecret } from "../../connectors/connector-vault.ts";
import { safeBase } from "../../connectors/safe-base-url.ts";
import { ConnectorRpcError } from "../connector-rpc-shared.ts";
import { registerAndSucceed, verifyBeforeStore } from "./auth-verify.ts";
import type { ConnectorRpcHandlerContext, ConnectorRpcHit } from "./context.ts";

function text(rec: Record<string, unknown> | undefined, ...keys: string[]): string {
  for (const k of keys) {
    const v = rec?.[k];
    if (typeof v === "string" && v.trim() !== "") return v.trim();
  }
  return "";
}

export async function connectorAuthBackstage(
  ctx: ConnectorRpcHandlerContext,
): Promise<ConnectorRpcHit> {
  const baseRaw = text(ctx.rec, "apiBaseUrl", "baseUrl");
  const token = text(ctx.rec, "personalAccessToken", "token");
  if (baseRaw === "") {
    throw new ConnectorRpcError(
      -32602,
      "Backstage requires --api-base <url> (e.g. https://backstage.example/)",
    );
  }
  if (token === "") throw new ConnectorRpcError(-32602, "Backstage requires --token <token>");
  const base = safeBase(baseRaw);
  if (base === null) {
    throw new ConnectorRpcError(
      -32602,
      "Backstage base URL must be https (http only to this machine). Nothing was stored.",
    );
  }
  const verified = await verifyBeforeStore(ctx, "backstage", { base_url: base.root, token });
  await writeConnectorSecret(ctx.vault, "backstage", "base_url", base.root);
  await writeConnectorSecret(ctx.vault, "backstage", "token", token);
  return registerAndSucceed(ctx.localIndex, "backstage", verified);
}
