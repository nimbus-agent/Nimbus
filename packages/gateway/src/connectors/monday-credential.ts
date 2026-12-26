/** The one check of whether monday.com is signed in, for the sync door, the listing and the spawn. */

import type { NimbusVault } from "../vault/nimbus-vault.ts";
import { readConnectorSecret } from "./connector-vault.ts";

/**
 * The stored token, or `null` unless the user id and the account address are stored with it: a
 * sign-in writes the three together, and one that was cut off is not a sign-in.
 */
export async function readMondayToken(vault: NimbusVault): Promise<string | null> {
  const token = await readConnectorSecret(vault, "monday", "api_token");
  const userId = await readConnectorSecret(vault, "monday", "user_id");
  const baseUrl = await readConnectorSecret(vault, "monday", "base_url");
  return token && userId && baseUrl ? token : null;
}
