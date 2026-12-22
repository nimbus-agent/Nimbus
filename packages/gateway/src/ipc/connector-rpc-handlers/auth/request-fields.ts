/** How `connector.auth` reads the fields of a request and stores an optional setting. */

import type { ConnectorServiceId } from "../../../connectors/connector-catalog.ts";
import {
  type ConnectorSecretKeyOf,
  deleteConnectorSecret,
  writeConnectorSecret,
} from "../../../connectors/connector-vault.ts";
import type { NimbusVault } from "../../../vault/nimbus-vault.ts";

/** Returns the trimmed string value of `raw`, or `""` if it is not a non-empty string. */
export function extractStringField(raw: unknown): string {
  return typeof raw === "string" && raw.trim() !== "" ? raw.trim() : "";
}

/** The request fields a PAT handler reads its token from, in precedence order. */
export const PAT_TOKEN_FIELDS = ["personalAccessToken", "token"] as const;

/**
 * `rec[aliases[0]] ?? rec[aliases[1]] ?? …`, then `extractStringField`. Only a `null`/`undefined`
 * alias is skipped: the first one set to anything else wins even when it is blank or not a string,
 * so such a preferred field yields `""` (and the caller's refusal) rather than falling through to a
 * later alias.
 */
export function aliasedStringField(
  rec: Record<string, unknown> | undefined,
  aliases: readonly string[],
): string {
  let raw: unknown;
  for (const alias of aliases) {
    raw ??= rec?.[alias];
  }
  return extractStringField(raw);
}

/**
 * Store an OPTIONAL setting, or delete it when the caller's normalized `value` is `""` (left out,
 * blank, or normalized away), so a setting dropped on re-auth does not linger from an earlier one.
 */
export async function writeOrDeleteConnectorSecret<S extends ConnectorServiceId>(
  vault: NimbusVault,
  serviceId: S,
  keyName: ConnectorSecretKeyOf<S>,
  value: string,
): Promise<void> {
  if (value === "") {
    await deleteConnectorSecret(vault, serviceId, keyName);
  } else {
    await writeConnectorSecret(vault, serviceId, keyName, value);
  }
}
