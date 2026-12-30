# I12 — DPAPI optional entropy on Windows vault entries

Part of [Nimbus Security Invariants](../SECURITY-INVARIANTS.md).

**Defense:** the Windows vault implementation (`packages/gateway/src/vault/win32.ts`) loads a per-install entropy blob from `<configDir>/vault/.entropy` (created on first use) and passes it as `pOptionalEntropy` to every `CryptProtectData` / `CryptUnprotectData` call. Other same-uid processes cannot decrypt Nimbus vault blobs without also reading the entropy file.

**Wired at:** `vault/win32.ts` `protect` / `unprotect` paths; legacy entries without entropy are migrated on first read.

**Anti-pattern:** dropping the entropy parameter "for compatibility", or storing the entropy alongside the ciphertext in a way that defeats it. S2-F4 was the original gap (no entropy, any same-uid process could decrypt).

**How to comply:** the entropy blob lives only at `<configDir>/vault/.entropy`; do not mirror it into config files, logs, or IPC responses.

## Migrated rationale (2026-05-28)

No inline comments were mapped to I12 specifically in the triage. No additional subsection needed.
