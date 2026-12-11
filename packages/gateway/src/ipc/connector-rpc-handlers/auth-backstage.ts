// `connector.auth backstage` (Phase 8 S1c): the base URL of a self-hosted Backstage and an API token.
// The base must be https, or http to this machine (`safeBase`); the token is probed against the
// catalog before anything is stored, with the probe's egress row appended first (I29).

import {
  deleteConnectorSecret,
  readConnectorSecret,
  writeConnectorSecret,
} from "../../connectors/connector-vault.ts";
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
  await writePair(ctx, base.root, token);
  return registerAndSucceed(ctx.localIndex, "backstage", verified);
}

/**
 * The Vault has no two-key transaction, so the pair is kept paired by hand: on a failed write the
 * previous values are put back (or the new ones removed on a first auth). Otherwise a new base URL
 * could sit beside the OLD token, and every sync would send that token to the new host.
 */
async function writePair(
  ctx: ConnectorRpcHandlerContext,
  root: string,
  token: string,
): Promise<void> {
  const prevBase = await readConnectorSecret(ctx.vault, "backstage", "base_url");
  const prevToken = await readConnectorSecret(ctx.vault, "backstage", "token");
  try {
    await writeConnectorSecret(ctx.vault, "backstage", "base_url", root);
    await writeConnectorSecret(ctx.vault, "backstage", "token", token);
  } catch (err) {
    // One restore at a time: on macOS each Vault write rewrites one shared key index, and two
    // overlapping writes can drop each other's index entry. Neither can fail the rollback.
    const restore = async (key: "base_url" | "token", prev: string | null): Promise<void> => {
      try {
        if (prev === null) await deleteConnectorSecret(ctx.vault, "backstage", key);
        else await writeConnectorSecret(ctx.vault, "backstage", key, prev);
      } catch {
        // Best effort: the original error is the one the owner must see.
      }
    };
    await restore("base_url", prevBase);
    await restore("token", prevToken);
    throw err;
  }
}
