# I6 — LAN bind defaults to loopback

Part of [Nimbus Security Invariants](../SECURITY-INVARIANTS.md).

**Defense:** `DEFAULT_NIMBUS_LAN_TOML.bind = "127.0.0.1"`. Wide-area exposure is an explicit opt-in (`[lan] bind = "0.0.0.0"`), not the default.

**Wired at:** `packages/gateway/src/config/nimbus-toml/lan.ts` (default; re-exported by the `config/nimbus-toml.ts` facade), enforced by `security-invariants/i06-lan-bind-loopback.test.ts`.

**Anti-pattern:** changing the default to `"0.0.0.0"`, or auto-binding to all interfaces when an env var is set. S3-F7 / chain C3 was a `0.0.0.0` default that turned LAN access into unintended internet exposure on public Wi-Fi.

**How to comply:** new transports default to loopback. Public-interface binding requires both an explicit user config value *and* a startup log line announcing the binding.

## Migrated rationale (2026-05-28)

No inline comments were mapped to I6 in the triage. No additional subsection needed.
