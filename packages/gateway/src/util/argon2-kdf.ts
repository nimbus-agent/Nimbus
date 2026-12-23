import { argon2id } from "@noble/hashes/argon2.js";

/** Argon2id's cost: passes, memory in KiB, lanes. */
export type KdfParams = { t: number; m: number; p: number };

export const DEFAULT_KDF: Readonly<KdfParams> = { t: 3, m: 64 * 1024, p: 1 };

const ACCEPTED_KDF_PROFILES_BACKING: KdfParams[] = [{ ...DEFAULT_KDF }];

/** Checked before any derivation, so a crafted file cannot ask for unbounded memory or a weak cost. */
export function isAcceptedKdf(p: KdfParams): boolean {
  return ACCEPTED_KDF_PROFILES_BACKING.some(
    (profile) => profile.t === p.t && profile.m === p.m && profile.p === p.p,
  );
}

export function _addTestKdfProfile(profile: KdfParams): () => void {
  ACCEPTED_KDF_PROFILES_BACKING.push(profile);
  return () => {
    const idx = ACCEPTED_KDF_PROFILES_BACKING.findIndex(
      (p) => p.t === profile.t && p.m === profile.m && p.p === profile.p,
    );
    if (idx > 0) ACCEPTED_KDF_PROFILES_BACKING.splice(idx, 1);
  };
}

/** A 32-byte key from a secret a person typed. Blocking CPU work, about a second at the default. */
export function deriveArgon2Key(secret: Uint8Array, salt: Uint8Array, p: KdfParams): Uint8Array {
  return argon2id(secret, salt, { t: p.t, m: p.m, p: p.p, dkLen: 32 });
}
