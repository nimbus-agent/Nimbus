// `connector.auth snowflake` (Phase 8 S4b; owner ruling 2026-12-01: key-pair signing): the account, the user and the
// user's RSA private key. Everything is checked before any egress row or request: the account must yield a safe
// `<host>.snowflakecomputing.com` (the JWT travels in a header), and the key must parse as an unencrypted RSA key.
// Then the I29 egress row, the probe (`SELECT CURRENT_USER()` with a fresh JWT) and, only on success, the three
// Vault keys, written as one unit: a failed write puts the earlier values back. The key is never echoed.
//
// Only `snowflake_usage` is registered: the MCP `snowflake` connector needs its own token (`oauth_token` or
// `key_pair_jwt`), which this flow does not store.
import {
  mintSnowflakeJwt,
  SnowflakeKeyError,
  snowflakeHost,
} from "../../connectors/_lib/snowflake-keypair-jwt.ts";
import { defaultSyncIntervalMsForService } from "../../connectors/connector-catalog.ts";
import {
  deleteConnectorSecret,
  readConnectorSecret,
  writeConnectorSecret,
} from "../../connectors/connector-vault.ts";
import { ConnectorRpcError } from "../connector-rpc-shared.ts";
import { authSuccess, verifyBeforeStore } from "./auth-verify.ts";
import type { ConnectorRpcHandlerContext, ConnectorRpcHit } from "./context.ts";

function text(rec: Record<string, unknown> | undefined, ...keys: string[]): string {
  for (const k of keys) {
    const v = rec?.[k];
    if (typeof v === "string" && v.trim() !== "") return v.trim();
  }
  return "";
}

const KEYS = ["account", "user", "private_key"] as const;

/** The three keys as one unit: on a failed write the earlier values are restored (or the new ones removed). */
async function writeKeys(
  ctx: ConnectorRpcHandlerContext,
  values: Readonly<Record<(typeof KEYS)[number], string>>,
): Promise<void> {
  // The snapshot reads are independent and read-only (three fixed keys), so they run together; the
  // writes and the rollback below stay serial (one shared key index on macOS).
  const before = new Map<(typeof KEYS)[number], string | null>(
    await Promise.all(
      KEYS.map(
        async (k): Promise<[(typeof KEYS)[number], string | null]> => [
          k,
          await readConnectorSecret(ctx.vault, "snowflake", k),
        ],
      ),
    ),
  );
  try {
    for (const k of KEYS) await writeConnectorSecret(ctx.vault, "snowflake", k, values[k]); // NOSONAR S9382: three Vault writes, in order
  } catch (err) {
    for (const k of KEYS) {
      const prev = before.get(k) ?? null;
      try {
        if (prev === null)
          await deleteConnectorSecret(ctx.vault, "snowflake", k); // NOSONAR S9382: rollback in order
        else await writeConnectorSecret(ctx.vault, "snowflake", k, prev); // NOSONAR S9382: rollback in order
      } catch {
        // Best effort: the original error is the one the owner must see.
      }
    }
    throw err;
  }
}

export async function connectorAuthSnowflake(
  ctx: ConnectorRpcHandlerContext,
): Promise<ConnectorRpcHit> {
  const account = text(ctx.rec, "snowflakeAccount", "account");
  const user = text(ctx.rec, "username", "user");
  const privateKey = text(ctx.rec, "snowflakePrivateKey", "privateKey");
  if (account === "" || snowflakeHost(account) === null) {
    throw new ConnectorRpcError(
      -32602,
      "Snowflake requires --account <account identifier> (letters, digits, '.', '_' and '-'). Nothing was stored.",
    );
  }
  if (user === "")
    throw new ConnectorRpcError(-32602, "Snowflake requires --user <name>. Nothing was stored.");
  try {
    mintSnowflakeJwt({ account, user, privateKeyPem: privateKey, nowMs: Date.now() });
  } catch (e) {
    const why =
      e instanceof SnowflakeKeyError ? e.message : "the Snowflake private key could not be read";
    throw new ConnectorRpcError(-32602, `${why} (--private-key-file <path>). Nothing was stored.`);
  }
  const verified = await verifyBeforeStore(ctx, "snowflake", {
    account,
    user,
    private_key: privateKey,
  });
  await writeKeys(ctx, { account, user, private_key: privateKey });
  ctx.localIndex.ensureConnectorSchedulerRegistration(
    "snowflake_usage",
    defaultSyncIntervalMsForService("snowflake_usage"),
    Date.now(),
  );
  return authSuccess("snowflake", verified);
}
