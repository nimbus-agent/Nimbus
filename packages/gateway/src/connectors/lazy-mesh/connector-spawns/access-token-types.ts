// How a spawner is handed the token of an OAuth connector.

import type { NimbusVault } from "../../../vault/nimbus-vault.ts";

/**
 * Resolves a provider's access token from the Vault, refreshing one that is about to expire. The
 * spawners below take it as a parameter so that a test passes a fake; `mock.module` on a token
 * module replaces it for every other test file in the same process.
 */
export type AccessTokenGetter = (vault: NimbusVault) => Promise<string>;
