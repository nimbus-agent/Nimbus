// `connector.auth flexera` (Phase 8 S5a-4b): a Flexera One refresh token, the org id and the region (us, eu, au;
// default us). The org id and region are checked before any egress row or request; then the I29 egress row, the probe
// (token exchange, then the org's currency) and, only on success, the Vault keys as one unit: a failed write puts the
// earlier values back. Re-authenticating without --region removes a stored region. The token is never echoed.
import { FLEXERA_ORG_ID_RE, parseFlexeraRegion } from "../../connectors/_lib/flexera-token.ts";
import {
  deleteConnectorSecret,
  readConnectorSecret,
  writeConnectorSecret,
} from "../../connectors/connector-vault.ts";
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

const KEYS = ["refresh_token", "org_id", "region"] as const;
type Key = (typeof KEYS)[number];

/** The keys as one unit (`null` deletes); on a failed write the earlier values are restored. */
async function writeKeys(
  ctx: ConnectorRpcHandlerContext,
  values: Readonly<Record<Key, string | null>>,
): Promise<void> {
  // The snapshot reads are independent and read-only (three fixed keys), so they run together; the
  // writes and the rollback below stay serial (one shared key index on macOS).
  const before = new Map<Key, string | null>(
    await Promise.all(
      KEYS.map(
        async (k): Promise<[Key, string | null]> => [
          k,
          await readConnectorSecret(ctx.vault, "flexera", k),
        ],
      ),
    ),
  );
  const put = async (k: Key, v: string | null): Promise<void> => {
    if (v === null) await deleteConnectorSecret(ctx.vault, "flexera", k);
    else await writeConnectorSecret(ctx.vault, "flexera", k, v);
  };
  try {
    for (const k of KEYS) await put(k, values[k]); // NOSONAR S9382: Vault writes, in order
  } catch (err) {
    const unrestored: Key[] = [];
    for (const k of KEYS) {
      try {
        await put(k, before.get(k) ?? null); // NOSONAR S9382: rollback in order
      } catch {
        unrestored.push(k);
      }
    }
    if (unrestored.length > 0) {
      const keys = unrestored.map((k) => "flexera." + k).join(", ");
      throw new ConnectorRpcError(
        -32603,
        `Flexera credentials may be partly updated (could not restore ${keys}); run nimbus connector auth flexera again with the full set before the next sync.`,
      );
    }
    throw err;
  }
}

export async function connectorAuthFlexera(
  ctx: ConnectorRpcHandlerContext,
): Promise<ConnectorRpcHit> {
  const token = text(ctx.rec, "personalAccessToken", "token");
  const orgId = text(ctx.rec, "flexeraOrgId", "orgId");
  const regionRaw = text(ctx.rec, "flexeraRegion", "region");
  if (token === "") {
    throw new ConnectorRpcError(
      -32602,
      "Flexera requires a refresh token (--token <refresh_token>). Nothing was stored.",
    );
  }
  if (!FLEXERA_ORG_ID_RE.test(orgId)) {
    throw new ConnectorRpcError(
      -32602,
      "Flexera requires --org-id <id> (letters, digits, '_' and '-'). Nothing was stored.",
    );
  }
  const region = parseFlexeraRegion(regionRaw);
  if (region === null) {
    throw new ConnectorRpcError(
      -32602,
      "Flexera --region must be us, eu or au. Nothing was stored.",
    );
  }
  const verified = await verifyBeforeStore(ctx, "flexera", {
    refresh_token: token,
    org_id: orgId,
    region,
  });
  await writeKeys(ctx, {
    refresh_token: token,
    org_id: orgId,
    region: regionRaw === "" ? null : region,
  });
  return registerAndSucceed(ctx.localIndex, "flexera", verified);
}
