# I10 — Constant-time comparison for security-sensitive byte strings

Part of [Nimbus Security Invariants](../SECURITY-INVARIANTS.md).

**Defense:** every comparison of a hash, signature, MAC, pairing code, or bearer token uses the canonical helpers exported from `packages/gateway/src/util/timing-safe-compare.ts` — never `===` or `!==`, and never a locally-defined `timingSafeEqual` / `constantTimeStringEqual` outside that module.

**Wired at:** `packages/gateway/src/util/timing-safe-compare.ts` (canonical module — single source of truth). Call sites: `extensions/verify-extensions.ts` + `updater/updater.ts` consume `sha256HexEqualConstantTime`; `ipc/http-auth.ts` consumes `constantTimeStringEqual` (the LAN pairing code is compared nowhere since FS3 deleted the plaintext `pair` frame's `consume(code)`: the Noise AEAD tag is the check, and `ipc/lan-pairing.ts` must still not define a local comparator).

**Anti-pattern:** `if (computed === expected)` for any value that an attacker can probe by timing. S6-F10 / S7-F8 were short-circuit equality on hashes. Redefining a local `timingSafeEqual` or `constantTimeStringEqual` outside `util/timing-safe-compare.ts` is the same anti-pattern — it creates a parallel, untested code path that future changes may regress silently.

**How to comply:** import `sha256HexEqualConstantTime` (for SHA-256 hex strings) or `constantTimeStringEqual` (for arbitrary same-length strings including bearer tokens and pairing codes) from `util/timing-safe-compare.ts`. Never roll a local timing-safe helper; the module's length-mismatch burn cycle and Buffer coercion cover the edge cases.

## Migrated rationale (2026-05-28)

The comments at `util/timing-safe-compare.ts:4–11` and `30–33` document two non-obvious implementation details: (a) `sha256HexEqualConstantTime` returns `false` on invalid hex rather than throwing, because `Buffer.from(hex)` silently drops invalid characters and produces a shorter buffer — the length check catches malformed inputs before reaching `timingSafeEqual`; (b) `constantTimeStringEqual` performs a burn cycle (`timingSafeEqual(aBuf, aBuf)`) on length mismatch so timing observers cannot infer which input was longer or where the inputs diverged. The comment at `util/timing-safe-compare.ts:32` (also triage row for `i10-constant-time-compare.test.ts:78`) confirms the module is the single canonical source. The comment at `ipc/http-auth.ts:8` notes that `http_api.deployment_token` is a system-level vault key outside `CONNECTOR_VAULT_SECRET_KEYS` by design (§4 of the design doc), and that `constantTimeStringEqual` is used specifically to prevent prefix-difference latency leakage on bearer token comparison. The comment at `extensions/auto-update-apply.ts:4` is an explicit carve-out: `hexEqualIgnoreCase` in that file uses `===` because the hashes compared are public bytes from a manifest — the constant-time requirement only applies to secret-bearing values that an attacker can probe through timing.
