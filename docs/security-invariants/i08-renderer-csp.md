# I8 — Tauri renderer Content Security Policy is restrictive

Part of [Nimbus Security Invariants](../SECURITY-INVARIANTS.md).

**Defense:** `tauri.conf.json` sets `"csp": "default-src 'self'; script-src 'self'"` (or stricter). Inline scripts and remote origins are blocked.

**Wired at:** `packages/ui/src-tauri/tauri.conf.json`.

**Anti-pattern:** `"csp": null` (S4-F4 / chain C1 entry point — allowed prompt-injected content from any indexed connector to execute as renderer-trust-level script). Loosening to `'unsafe-inline'` for convenience is the same regression in disguise.

**How to comply:** new renderer features that need a wider CSP must add the *minimum* directive needed and document the rationale. `unsafe-inline` and `unsafe-eval` are forbidden.

## Migrated rationale (2026-05-28)

No inline comments were mapped to I8 specifically in the triage. No additional subsection needed.
