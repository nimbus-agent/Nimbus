import { bytesEqualConstantTime } from "../util/timing-safe-compare.ts";
import type { NimbusVault } from "../vault/nimbus-vault.ts";
import { honeytokenHash } from "./match.ts";

/** Vault key of the salt the decoys' hashes are keyed with (base64, 32 bytes). */
export const HONEYTOKEN_SALT = "honeytoken.salt";
const SALT_BYTES = 32;
const CHECK_TEXT = "nimbus honeytoken salt";

export async function readHoneytokenSalt(vault: NimbusVault): Promise<Uint8Array | undefined> {
  const stored = await vault.get(HONEYTOKEN_SALT);
  if (stored === null) return undefined;
  const bytes = Buffer.from(stored, "base64");
  return bytes.length === SALT_BYTES ? new Uint8Array(bytes) : undefined;
}

export async function createHoneytokenSalt(vault: NimbusVault): Promise<Uint8Array> {
  const salt = crypto.getRandomValues(new Uint8Array(SALT_BYTES));
  await vault.set(HONEYTOKEN_SALT, Buffer.from(salt).toString("base64"));
  return salt;
}

export function saltCheckOf(salt: Uint8Array): Uint8Array {
  return honeytokenHash(salt, CHECK_TEXT);
}

/** Whether `salt` is the one every one of these checks was made with. */
export function saltMatches(salt: Uint8Array, checks: readonly Uint8Array[]): boolean {
  const own = saltCheckOf(salt);
  return checks.every((c) => bytesEqualConstantTime(c, own));
}
