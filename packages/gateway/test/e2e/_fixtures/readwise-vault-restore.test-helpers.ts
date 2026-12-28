// The Vault keys the Readwise cutover tests touch, and how their earlier values are put back.

import type { NimbusVault } from "../../../src/vault/nimbus-vault.ts";

export const LEGACY = "readwise";
// audit-ignore-next-line D11-vault-key (the legacy key the binding maps to, asserted, not built)
export const LEGACY_KEY = "readwise.token";
export const EXTENSION_ID = "com.nimbus.readwise";
export const CODE_SERVER_ID = "ext_com_nimbus_readwise";
// audit-ignore-next-line D11-vault-key (the key a bound credential must NOT land at)
export const EXT_KEY = `ext.${CODE_SERVER_ID}.token`;

export type HeldVault = Pick<NimbusVault, "get" | "set" | "delete">;

/**
 * Puts back exactly the keys in `held` (recorded before they were cleared): a key recorded as
 * absent is deleted, a recorded value is written back. A key never recorded is not touched. Each
 * key is tried; a value that could not be restored is reported by key name (never the value) and
 * the first failure is rethrown afterwards.
 */
export async function restoreHeldKeys(
  vault: HeldVault,
  held: ReadonlyMap<string, string | null>,
): Promise<void> {
  let firstError: unknown;
  for (const [key, prior] of held) {
    try {
      await vault.delete(key);
      if (prior !== null) await vault.set(key, prior);
    } catch (e) {
      if (prior !== null) {
        console.error(
          `readwise-cutover e2e: could NOT restore the Vault key ${key}; its earlier value is lost`,
        );
      }
      firstError ??= e;
    }
  }
  if (firstError !== undefined) throw firstError;
}
