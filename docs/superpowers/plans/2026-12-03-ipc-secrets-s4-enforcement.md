# IPC Secrets S4 — Enforcement (v12, invariant I62) — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The gateway itself refuses every secret-carrying IPC method on a connection that has not completed the key-file proof (new invariant I62); a CI drift guard derives the secret methods from the handler sources so a new one cannot ship unlisted; `connector.auth` is refused over LAN; non-negotiable 3 is reworded to the approved text; released as the breaking v12.0.0.

**Architecture:** One check in `packages/gateway/src/ipc/server/server.ts` `dispatchMethod`, right after `proof.tryHandle` and before any routing: `if (SECRET_IPC_METHODS.has(method) && !proof.isProven(clientId)) throw ERR_CHANNEL_UNPROVEN`. The list grows by the three secret methods the S4 sweep found (`data.export`, `data.import` — a backup `passphrase`; `federation.pair` — a one-time pairing `code`) in all four copies (gateway, CLI, Rust bridge, `@nimbus-dev/client`), the client first in its own release. A structure test scans `packages/gateway/src/ipc/**` for secret-shaped param reads and for a `secretResult()` marker on secret-bearing results, and fails when a method that reads or returns one is not listed.

**Tech Stack:** TypeScript/Bun (gateway, CLI, scripts), Rust (bridge list only), `@nimbus-dev/client` release.

**Spec:** `docs/superpowers/specs/2026-12-02-ipc-secret-channel-design.md` (this branch) §4 (the list, the drift guard, the builder's sweep), §5.3 (the gate, I62), §5.6 (the rule text), §9 slice 4.

## Global Constraints

- **Owner rulings:** enforcement is breaking and cuts v12.0.0 (2026-12-02); `connector.auth` is **blocked over LAN** (2026-12-03) — credentials enter only through a local, proven client.
- **I62 (one line):** a secret-carrying IPC method runs only on a local connection that completed the key-file proof. Triple rule: wiring + `docs/SECURITY-INVARIANTS.md` entry + `packages/gateway/src/security-invariants/i62-*.test.ts`, in the same commit. The ceiling moves I61 → I62 on every surface `audit:status-drift` checks (CLAUDE.md, GEMINI.md, docs/architecture.md, docs/README.md, docs/SECURITY-INVARIANTS.md heading + "Current ceiling" line, .github/SECURITY.md, .coderabbit.yaml, .claude/commands/{nimbus-file-map,nimbus-tool-output-envelope,nimbus-security-invariants}.md) plus the CLAUDE.md/GEMINI.md invariant tables.
- **The refusal:** JSON-RPC error `-32000`, message exactly `ERR_CHANNEL_UNPROVEN`, `data: { hint }` with fixed text naming the fix ("prove the gateway first (session.prove); upgrade @nimbus-dev/client to 0.21 or later, or the Nimbus CLI/desktop app to v12"). Never echo params.
- **Rule text (§5.6, approved):** "3. **No plaintext credentials** — Vault only (Windows DPAPI / macOS Keychain / Linux libsecret); never in logs or config. A secret crosses IPC only on a local connection that has completed the gateway's key-file proof (I62), and only to or from the gateway, the only Vault writer." — in CLAUDE.md, GEMINI.md and the roadmap's non-negotiables (wherever the old text "never in logs/IPC/config" appears; grep it).
- New files < 500 lines; baselined files never grow; no `any`; `bun run preflight:fast` before every push.
- The PR title is `feat(gateway)!: …` (the release-please major); its description carries the upgrade note. The `!` is justified: an app on `@nimbus-dev/client` < 0.21, or a desktop/CLI build older than v12, must upgrade to keep calling secret methods.

## Review Focus

1. **A first-party client that sends a secret method without proving** after this change: the CLI (every command), the MCP server, the desktop bridge (`data.export`/`data.import` are renderer-allowed), `@nimbus-dev/client`. Each must prove; the parity tests must hold all four lists equal.
2. **Tests that drive a real server socket** with a secret method (server.test.ts, server-connections.test.ts, composed-continuity-table.test.ts, platform/assemble.test.ts, and the e2e files using `real-gateway-client.ts` or a raw socket): each must prove first through one shared helper, or assert the refusal.
3. **A proof on one connection used from another**: the gate keys on the connection's `clientId`; a second socket from the same process is unproven.
4. **The drift guard failing open**: a scan that matches nothing must fail (anti-vacuity floors), and a helper file that reads a secret but dispatches nothing must be mapped to its method or the guard fails.
5. **LAN**: every `SECRET_IPC_METHODS` entry is refused by `checkLanMethodAllowed` for every peer, including a write-capable one; `connector.auth` is the new refusal.

---

### Task 1 (nimbus-client): the three new secret methods → 0.21.0

**Files:** `C:\gitrep\nimbus-client\src\ipc-proof.ts` (`SECRET_IPC_METHODS` + `data.export`, `data.import`, `federation.pair`), `src/ipc-proof.test.ts` (the list assertion).

- [ ] **Step 1:** test first (the exact 13 names), RED, implement, GREEN; `bun run build && bun run typecheck && bun run lint && bun test`.
- [ ] **Step 2:** commit `feat: hold data.export, data.import and federation.pair until the gateway is proven`; PR (no auto-merge at creation); merge after CodeRabbit's review has landed and its threads are handled; merge the release PR (0.21.0); confirm npm `latest` = 0.21.0 and `npm audit signatures`.

### Task 2 (Nimbus): the list grows everywhere, the pin moves

**Files:** `packages/gateway/src/ipc/proof/secret-ipc-methods.ts` (+3) and its test; `packages/cli/src/lib/ipc-proof/secret-ipc-methods.ts` (+3); `packages/ui/src-tauri/src/ipc_proof.rs` `SECRET_IPC_METHODS` (+3, alphabetized) and its Rust test; `packages/cli/package.json` + `bun.lock` (`@nimbus-dev/client` `^0.21.0`).

- [ ] **Step 1:** the gateway list test names 13 methods (RED); then all four copies; `scripts/ci/ipc-proof-parity.test.ts`, `packages/cli/src/lib/ipc-proof/client-proof-parity.test.ts` and `cargo test ipc_proof` GREEN.
- [ ] **Step 2:** commit `feat: data.export, data.import and federation.pair carry secrets (the S4 sweep)`.

### Task 3 (Nimbus): the I62 gate, LAN, the invariant

**Files:**
- Modify `packages/gateway/src/ipc/server/server.ts` (the check, after `proof.tryHandle`).
- Create `packages/gateway/src/ipc/proof/channel-unproven.ts` (the error factory: code, message, hint) or put it in `ipc-proof-server.ts` if it stays small.
- Modify `packages/gateway/src/ipc/lan-rpc.ts` (`connector.auth` in `FORBIDDEN_OVER_LAN`, with the ruling's date as its comment).
- Create `packages/gateway/src/security-invariants/i62-proven-channel.test.ts`: over a real `createIpcServer` socket, every `SECRET_IPC_METHODS` entry is refused with `ERR_CHANNEL_UNPROVEN` before proof and its handler is never reached (inject a recording vault/handler where possible, else assert no side effect); after the handshake the same connection is admitted; a second connection from the same process is still refused; every entry is refused by `checkLanMethodAllowed` for a write-capable peer; non-secret methods are unaffected before proof.
- Create `packages/gateway/src/ipc/proof/prove-connection.test-support.ts`: `proveConnection(call: (method, params) => Promise<unknown>, keyPath: string): Promise<void>` (the S1 handshake; one copy for every test that needs it).
- Modify the real-socket tests (Review Focus 2) to prove through it, and `packages/gateway/test/e2e/_fixtures/real-gateway-client.ts` to offer it.
- Docs in the SAME commit (triple rule): `docs/SECURITY-INVARIANTS.md` (## I62, rationale, stated bounds: same-user readers; LAN refusal; HTTP routes none of these methods), every ceiling surface (Global Constraints), CLAUDE.md + GEMINI.md table row `| I62 | secret-carrying IPC method only on a proven local connection | ipc/server/server.ts |`.

- [ ] **Step 1:** write the i62 test and a LAN assertion for `connector.auth` (RED: no gate; LAN admits it).
- [ ] **Step 2:** implement the gate and the LAN refusal (GREEN); run `bun test packages/gateway/src/ipc packages/gateway/src/security-invariants packages/gateway/src/platform/assemble.test.ts` and fix every real-socket test through `proveConnection` (each re-run GREEN).
- [ ] **Step 3:** docs + ceilings; `bun run audit:status-drift` and `bun run preflight:fast` pass.
- [ ] **Step 4:** commit `feat(gateway)!: refuse secret-carrying IPC on an unproven connection (I62)`.

### Task 4 (Nimbus): the drift guard

**Files:**
- Create `packages/gateway/src/ipc/proof/secret-result.ts`: `export function secretResult<T>(value: T): T` (identity; the marker the guard finds). Wrap the returns of `vault.get` (`server/vault-dispatch.ts`), `clip.pair` (`clip-rpc.ts`) and `lan.openPairingWindow` (`server/dispatchers/local-surface-rpcs.ts`).
- Create `scripts/structure-audit/check-secret-ipc-methods.test.ts` (or `packages/gateway/src/ipc/proof/secret-ipc-drift.test.ts` if it must import the gateway constant — pick the one the boundary audit allows; a test may cross).

Derivation (the property: adding a secret method without listing it fails CI):
- **Secret-shaped reads:** in non-test `.ts` under `packages/gateway/src/ipc/**`, a string literal naming a secret param in a read position — `["<name>"]`, `"<name>"` as a helper argument (`requireString(p, "<name>")`, `extractStringField(…, "<name>")`, an entry of a `*_FIELDS` array), or a destructured key — for names `token`, `apiKey`, `apiToken`, `appKey`, `personalAccessToken`, `clientSecret`, `privateKey`, `refreshToken`, `password`, `passphrase`, `secret`, `secrets`, `credentials`, `secretAccessKey`, plus `value` and `code` only where the file is mapped as credential-bearing (they are too generic otherwise; see exemptions).
- **Method attribution:** methods a file dispatches are read from the patterns the codebase uses (`"x.y":` map keys, `case "x.y":`, `method === "x.y"`). A secret-reading file that dispatches nothing (a handler helper such as `connector-rpc-handlers/auth-*.ts`) must appear in `HANDLER_FILE_METHODS` (path glob → methods), else the guard fails naming the file.
- **Results:** every file calling `secretResult(` attributes its methods the same way; those methods must be listed. Each listed result-borne method (`vault.get`, `clip.pair`, `lan.openPairingWindow`) must be attributable to a `secretResult(` call (so removing the marker fails).
- **Exemptions:** `SECRET_SHAPED_BUT_NOT_SECRET` (method → reason): `db.setMeta` (`value` is index metadata), `federation.namespace.publish` (`value` is a filter), `exec.run` (`code` is program text), `session.prove` / `session.proveClient` (nonces and proofs, not bearer secrets).
- **Anti-vacuity:** the scan must find ≥ N secret-reading files and attribute every one of the 13 listed methods to at least one dispatch site; a listed method that no longer dispatches anywhere fails (stale entry).
- Mutation checks: delete one method from the gateway list → RED naming it; rename `"token"` read in a scratch fixture file under a temp copy → caught; remove `secretResult(` from `clip.pair` → RED.

- [ ] **Step 1:** the guard test against the real tree (RED until `secretResult` exists and the map is complete); then the marker and the map; GREEN; the three mutation checks.
- [ ] **Step 2:** commit `test: a drift guard derives the secret-carrying IPC methods from the handlers`.

### Task 5 (Nimbus): the rule, the release, the docs

**Files:** CLAUDE.md, GEMINI.md (non-negotiable 3 → §5.6 text), `docs/roadmap.md` (the same rule where restated; S4 ticked), `docs/architecture.md` (the "Secrets over the local IPC" paragraph: the gateway now refuses; the IPC catalogue notes I62), `docs/CHANGELOG.md` (a v12 entry with **Upgrade** notes: `@nimbus-dev/client` ≥ 0.21; desktop/CLI v12; `connector auth` over LAN now refused — run it on the gateway host), `docs/cli-reference.md` (if it documents LAN connector auth), `.coderabbit.yaml` (the NN3 wording, if quoted).

- [ ] **Step 1:** grep every restatement of the old rule ("never in logs/IPC/config", "plaintext credentials") and update each (corrections land at every restatement).
- [ ] **Step 2:** `bun run preflight:fast`; the full affected suites; whole-branch review (fresh reviewer, strongest model); the fix pass (every finding, minors included); PR `feat(gateway)!: refuse secret-carrying IPC on an unproven connection (IPC secrets S4)` with auto-merge; CodeRabbit threads answered and resolved.

## Out of scope

S5 (socket folder hardening). The HTTP API (routes none of these methods). Same-user readers of the key file (stated bound, §2).
