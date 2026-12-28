import type { NimbusVault } from "../vault/nimbus-vault.ts";

/** Vault key for the per-install fingerprint salt (base64, 32 bytes). Never leaves the Vault. */
export const GUARD_FINGERPRINT_SALT = "guard.fingerprint.salt";

const SALT_BYTES = 32;

function decodeSalt(b64: string | null): Uint8Array | null {
  if (b64 === null) return null;
  const bytes = Buffer.from(b64, "base64");
  return bytes.length === SALT_BYTES ? new Uint8Array(bytes) : null;
}

/**
 * Resolve the guard's fingerprint salt from the Vault, generating and storing it on first use (mirrors
 * `ensureChannelSalt`). An invalid stored value is replaced. A failed write throws: without a salt the
 * fingerprints would be unsalted and reversible by dictionary, so the gateway does not start.
 */
export async function ensureGuardSalt(vault: NimbusVault): Promise<Uint8Array> {
  const existing = decodeSalt(await vault.get(GUARD_FINGERPRINT_SALT));
  if (existing !== null) return existing;
  const salt = crypto.getRandomValues(new Uint8Array(SALT_BYTES));
  try {
    await vault.set(GUARD_FINGERPRINT_SALT, Buffer.from(salt).toString("base64"));
  } catch (err) {
    throw new Error(
      `guard: cannot persist the fingerprint salt ("${GUARD_FINGERPRINT_SALT}") to the Vault, so the ` +
        `GATEWAY will not start. Cause: ${err instanceof Error ? err.message : String(err)}`,
      { cause: err },
    );
  }
  return salt;
}
