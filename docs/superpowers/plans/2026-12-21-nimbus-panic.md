# `nimbus panic` Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** One owner-only gateway operation that closes every door Nimbus controls after a suspected data theft, plus the panic card (`--plan`), the peer-side revoke and the policy freeze.

**Architecture:** A new `packages/gateway/src/panic/` module holds an ordered list of steps (a seam for tests), runs them in the gateway, audits each, and returns per-step outcomes with a rotation list. Two IPC methods (`panic.plan`, `panic.run`) reach it; the CLI renders them. Small hardening changes land in the stores and adapters the steps call.

**Tech Stack:** Bun 1.4, TypeScript strict, bun:sqlite, tweetnacl, Biome.

**Spec:** `docs/superpowers/specs/2026-12-21-nimbus-panic-design.md` (Antigravity-approved 2026-12-21). Read it before any task; where this plan and the spec disagree, the spec wins.

## Global Constraints

- Never print, log or audit a secret value; audit rows carry `{runId, step, outcome, count}` only.
- `panic.run` / `panic.plan`: owner kinds only (`isOwnerWriteKind` / `isOwnerReadKind`), plus `panic.plan` refused to `editor` (it names peers), refused on LAN (namespace `"panic"` in the LAN denylist in `ipc/lan-rpc.ts`), absent from `ui/src-tauri/src/gateway_bridge.rs` `ALLOWED_METHODS`, from HTTP routes, and from every model/agent tool list.
- Step order is fixed: `lan_stop`, `chatops_stop`, `http_bearers`, `delegations`, `federation_grants`, `lan_pairings`, `identity_key`, `signing_keys`.
- Step outcome enum: `"done" | "nothing_to_do" | "failed"`. A door closes before its audit append; a failed append marks the step `failed`. Every step writes its row, `nothing_to_do` included. Summary row `panic.run`. If the summary append fails, the result is still returned. Exit code non-zero if any step failed.
- SQLite writes via `dbRun`/`dbExec` (I14); SQL bound parameters (I9).
- New files under 500 lines; baselined files never grow (`bun run audit:file-size`); `path.join`/`os.tmpdir()`; no `any`.
- Schema moves to V118 (one migration: `policy_anchor_pin.frozen`).
- No new invariant row (spec § Left to the builder): the owner-only refusals are held by tests.
- Branch `dev/asaf/nimbus-panic`; never stage `bun.lock`; commit trailers per session.

## Review Focus

1. Panic run while the gateway has no LAN server / no ChatOps configured: those steps are `nothing_to_do`, never `failed`.
2. Panic run twice: the second run is all `nothing_to_do` except key rotations, and does not throw on absent Vault keys.
3. A non-TTY `nimbus panic` without `--yes` refuses with a non-zero exit and never hangs on stdin.
4. Seeded secret values (a known token string) appear in no output: `--plan`, run result, `--json`, audit rows.
5. A grant row whose peer is no longer paired is still revoked.

Each line has its test in the owning task (Tasks 4, 7, 9).

---

### Task 1: Anchor keypair derivation check + policy freeze (V118)

**Files:**
- Modify: `packages/gateway/src/policy/anchor-keypair.ts` (check pubkey derives from privkey; reuse `util/ed25519.ts` helpers)
- Create: `packages/gateway/src/index/policy-freeze-v118-sql.ts`; Modify: `packages/gateway/src/index/migrations/steps-v114-plus.ts`, `packages/gateway/src/index/local-index.ts` (`CURRENT_SCHEMA_VERSION = 118`)
- Modify: `packages/gateway/src/policy/policy-store.ts`, `packages/gateway/src/policy/policy-gate.ts`
- Create: `packages/gateway/src/ipc/policy-freeze-rpc.ts` (or extend the existing policy IPC file if under size); Modify: `packages/cli/src/commands/policy.ts`, `packages/gateway/src/ipc/lan-rpc.ts` (add `"policy.freeze"` to `FORBIDDEN_OVER_LAN` with a comment)
- Test: `packages/gateway/src/policy/anchor-keypair.test.ts`, `packages/gateway/src/policy/policy-freeze.test.ts`, `packages/cli/src/commands/policy.test.ts`

**Interfaces:**
- Produces: `PolicyStore.setFrozen(frozen: boolean): boolean` (returns false when no pin row exists; the IPC then answers `{ frozen: false, reason: "no_anchor_pinned" }`), `PolicyStore.isFrozen(): boolean`; `pinAnchorPubkey` sets `frozen = 0` on insert AND on conflict (a re-pin clears the freeze). IPC `policy.freeze` → `{ frozen: boolean; reason?: "no_anchor_pinned" }` (`isOwnerWriteKind` only, LAN-refused, audited `policy.freeze`); `nimbus policy freeze [--yes]`.
- Freeze is enforced at EVERY policy ingestion path before anything is persisted: find each caller of `PolicyStore.persist` and of `PolicyGate.applyVerified` and refuse when `isFrozen()` (so a frozen peer never writes a new `org_policy_state` that `rehydrate()` would load). `rehydrate()` itself is unchanged (it verifies the persisted copy against the still-pinned key).
- Produces: `rotateAnchorKeypair(deps: { vault: NimbusVault; store: PolicyStore; gate: PolicyGate; nowMs: number }): Promise<{ outcome: "done" | "nothing_to_do" | "failed"; error?: string }>` in `anchor-keypair.ts`. `nothing_to_do` when no anchor keypair exists in the Vault. Otherwise: generate a new pair, re-sign the currently persisted policy TOML with it (reusing the anchor's existing signing function), write privkey then pubkey, read both back and check derivation, then `store.persist(...)` the re-signed copy (same metadata, new sig) and re-pin to the new pubkey; any failure restores the old Vault values, pin and persisted copy and returns `failed`. No persisted policy → rotate the pair and re-pin only.
- `ensureAnchorKeypair` on a mismatched stored pair REGENERATES (as `ensureVaultEd25519Keypair` does), and the anchor keypair moves onto `ensureVaultEd25519Keypair` if its key format allows; if not, it gets the same derivation check inline.

- [ ] **Step 1: Failing tests**
  - `ensureAnchorKeypair` given a stored pair whose pubkey does not derive from the privkey regenerates instead of returning it.
  - `setFrozen(true)` with no pin row → returns false; IPC answers `no_anchor_pinned`; `policy.freeze` refused for `editor`/`mcp`/`http` and by `checkLanMethodAllowed`.
  - `rotateAnchorKeypair`: new pair stored, pin updated, persisted policy re-verifies under the new pin; when `resign` returns null, the old pair and pin are unchanged and outcome is `failed`.
  - Freeze: after `setFrozen(true)`, `PolicyGate` refuses an update signed by the pinned key, keeps enforcing the last valid policy, and still does after constructing a new gate over the same DB (restart); a re-pin clears `frozen`.
  - Migration: V117 DB migrates to V118 with `frozen` defaulting to 0.
- [ ] **Step 2: Run** `bun test packages/gateway/src/policy` — expect FAIL.
- [ ] **Step 3: Implement** per the Interfaces block.
- [ ] **Step 4: Run** `bun test packages/gateway/src/policy packages/gateway/src/index packages/cli/src/commands/policy.test.ts` — PASS; `bun run audit:status-drift` (schema ceiling) — PASS after updating the schema mentions it reports.
- [ ] **Step 5: Commit** `feat(policy): freeze a pinned anchor; the anchor keypair must derive (V118)`

### Task 2: ChatOps transports cannot reconnect after stop

**Files:**
- Modify: `packages/gateway/src/chatops/transport/slack-socket-adapter.ts`; check every other adapter under `chatops/transport/` for the same pattern and fix it there too.
- Test: the adapter's existing test file.

**Interfaces:**
- Produces: `stop()` cancels a pending reconnect timer; `start()` and the timer callback re-check `stopped` after each await; a socket opened after `stop()` is closed at once.

- [ ] **Step 1: Failing tests** (inject `scheduleReconnect` and `openSocket`): (a) close → reconnect scheduled → `stop()` → fire the timer → no new socket; (b) `start()` awaiting `openSocket` → `stop()` → resolve → the socket is closed and `connected()` is false.
- [ ] **Step 2: Run** — FAIL. **Step 3: Implement** (keep the scheduler's cancel handle; `scheduleReconnect` type gains a cancel return). **Step 4: Run** `bun test packages/gateway/src/chatops` — PASS.
- [ ] **Step 5: Commit** `fix(chatops): a stopped transport never reconnects`

### Task 3: Panic latch for LAN and ChatOps

**Files:**
- Create: `packages/gateway/src/panic/panic-latch.ts`
- Modify: the LAN server start path (`ipc/lan-server.ts` and every caller of its `start()`), `ChatopsService.start()` (`chatops/chatops-service.ts`), and `ipc/lan-client.ts` — the single outbound chokepoint every holder of the identity keypair (`selfIdentity` in `federation/peer-fanout.ts`, `engine/delegated-request-remote.ts`, `ipc/federation-rpc.ts`, the agents fan-out via `agents/_lib/fanout-deps.ts`) goes through to open a session with `selfKp`. Latching there covers every in-memory holder; the test greps for other `createInitiatorHandshake` callers and fails if one appears outside `lan-client.ts`.
- Test: `packages/gateway/src/panic/panic-latch.test.ts` plus cases in the LAN and ChatOps service tests.

**Interfaces:**
- Produces: `class PanicLatch { trip(): void; get tripped(): boolean }`, one instance created at assembly and passed to the LAN server, ChatOps service and agents sidecar.

- [ ] **Step 1: Failing tests:** tripped latch → `LanServer.start()` throws `panic_latched`; `ChatopsService.start()` throws `panic_latched`; the outbound LAN client refuses to open a session; `createInitiatorHandshake` has no caller outside `lan-client.ts`.
- [ ] **Step 2–4:** run (FAIL), implement, run `bun test packages/gateway/src/panic packages/gateway/src/chatops packages/gateway/src/ipc/lan-server*` (PASS).
- [ ] **Step 5: Commit** `feat(panic): a latch that keeps LAN and ChatOps down after panic`

### Task 4: Store-level revoke-all helpers

**Files:**
- Modify: `federation/namespace-store.ts` (`revokeAll(nowMs): { peers: string[]; count: number }`, reading `DISTINCT peer_id` from `federation_grants WHERE revoked_at IS NULL`), `engine/delegation-store.ts` (`revokeAll(nowMs): number`), `index/local-index.ts` or its LAN-peer module (`removeAllLanPeers(): number`), `clips/clip-token-store.ts` (`revokeClipToken(vault, "*")` returns 0 without calling `vault.delete` when the store is empty or absent).
- Test: each store's test file.

- [ ] **Step 1: Failing tests:** a grant for a peer with no LAN pairing is revoked by `revokeAll` (Review Focus 5); `revokeAll` on empty tables returns 0; empty clip store → 0 and no `vault.delete` call; delegations all revoked.
- [ ] **Step 2–4:** run (FAIL), implement, run the four test files (PASS).
- [ ] **Step 5: Commit** `feat(panic): revoke-all helpers for grants, delegations, LAN peers and clip tokens`

### Task 5: Key rotations

**Files:**
- Create: `packages/gateway/src/panic/panic-keys.ts` (orchestrates only; names no Vault key literal)
- Modify: `share/share-keypair.ts` (`rotateShareKeypair(vault): Promise<{ oldFingerprint: string | null }>` — D21 confines `share.signing.privkey` to this file), `toolgen/toolgen-keypair.ts` (`rotateToolgenKeypair(vault): Promise<boolean>`), `federation/federation-identity.ts` (`rotateFederationIdentity(vault): Promise<void>`), `chatops/channel-salt.ts` (`rotateChannelSalt(vault): Promise<boolean>`, false when no salt existed). Each writes a fresh key unconditionally (the `ensure*` helpers keep a valid key, so they are not used for rotation); ed25519 pairs are checked for derivation after the write.
- Test: `packages/gateway/src/panic/panic-keys.test.ts` plus a case in each modified module's test

**Interfaces:**
- Consumes: `rotateAnchorKeypair` (Task 1) and the four rotate functions above.
- Produces: `rotateIdentityKey(vault): Promise<StepResult>`, `rotateSigningKeys(vault, deps): Promise<StepResult & { shareOldFingerprint?: string }>`, `rotateChatopsSalt(vault): Promise<StepResult>` where `StepResult = { outcome: "done" | "nothing_to_do" | "failed"; count: number; error?: string }` (exported from `panic/panic-types.ts`, created here).

- [ ] **Step 1: Failing tests** (Vault fake from `vault/` test helpers): identity secret differs after rotation; a saved generated tool signed before rotation is refused (`pubkey_rotated`) until re-signed; share key differs and the old fingerprint is returned; no anchor → anchor part `nothing_to_do`; `rotateSigningKeys` with the toolgen rotation throwing still rotates share and anchor, returns `failed` with the error, and keeps `shareOldFingerprint`; `bun run audit:invariants` (D21) passes.
- [ ] **Step 2–4:** run (FAIL), implement, run (PASS).
- [ ] **Step 5: Commit** `feat(panic): rotate the identity, signing and ChatOps salt keys`

### Task 6: Inventory and rotation list

**Files:**
- Create: `packages/gateway/src/panic/panic-inventory.ts`, `packages/gateway/src/panic/panic-rotation-table.ts`
- Test: `packages/gateway/src/panic/panic-inventory.test.ts`, `packages/gateway/src/panic/panic-rotation-table.test.ts`

**Interfaces:**
- Produces: `buildPanicInventory(deps): Promise<PanicInventory>` with `PanicInventory = { counts: Record<PanicStepName, number>; peers: { peerId: string; name: string; fingerprint: string }[]; policyAnchor: boolean; rotation: RotationEntry[] }`. `counts` uses the SAME per-step count definitions the runner reports (so `--plan` and the run compare key-for-key): `lan_stop` 1 if listening else 0; `chatops_stop` 1 if running; `http_bearers` = number of present bearer Vault keys plus number of clip tokens; `delegations`, `federation_grants` (grant rows), `lan_pairings` = row counts; `identity_key` 1; `signing_keys` = number of signing pairs present (share, toolgen, anchor). `peers` = union of grant peers and paired peers. `RotationEntry = { source: "connector" | "oauth" | "toolgen" | "teamvault"; service: string; credential: string; rotateAt: string }`; toolgen entries are listed by tool id and host, and keys under `toolgen.signing.` are excluded (they are rotated, not listed). `PanicStepName` and `StepResult` come from `panic/panic-types.ts` (Task 5).
- `ROTATION_TABLE: Record<string, { credential: string; rotateAt: string }>` keyed by connector service id; generic text `"the provider's token or app settings"` where no provider-documented page is known. Links only from the provider's own documentation.

- [ ] **Step 1: Failing tests:** every id in `CONNECTOR_VAULT_SECRET_KEYS` has a `ROTATION_TABLE` entry; only services with a key present in the Vault appear; the OAuth keys used under `packages/gateway/src/auth/` (e.g. `google.oauth`, `microsoft.oauth`, `notion.oauth`) appear as `source: "oauth"` when present (the test derives the OAuth key list from `auth/` so a new one fails it); `toolgen.signing.*` never appears; `toolgen.<id>.*` and `teamvault.<entry>.*` keys appear by tool/entry; the HTTP bearer list equals the set of HTTP bearer Vault keys found in code (`http_api.deployment_token`, `http_api.web_clipper_tokens`, `identity.scim.bearer` — the test greps `packages/gateway/src` for `http_api.` / bearer keys so a new one fails it); a seeded secret value appears nowhere in `JSON.stringify(inventory)` (Review Focus 4).
- [ ] **Step 2–4:** run (FAIL), implement, run (PASS).
- [ ] **Step 5: Commit** `feat(panic): inventory and credential rotation list`

### Task 7: The panic runner

**Files:**
- Create: `packages/gateway/src/panic/panic-run.ts`, `packages/gateway/src/panic/panic-steps.ts`
- Test: `packages/gateway/src/panic/panic-run.test.ts`

**Interfaces:**
- Consumes: Tasks 3–6.
- Produces: `PANIC_STEP_ORDER` (the eight names in Global Constraints); `buildPanicSteps(deps): PanicStep[]` where `PanicStep = { name: PanicStepName; run(prior: ReadonlyMap<PanicStepName, StepResult>): Promise<StepResult> }`; `runPanic(steps: PanicStep[], audit: PanicAudit, now: () => number, inventory: PanicInventory): Promise<PanicResult>`, `PanicResult = { runId: string; steps: (StepResult & { step: PanicStepName })[]; counts: Record<PanicStepName, number>; peers: PanicInventory["peers"]; summaryAudited: boolean; restore: string[]; rotation: RotationEntry[]; shareOldFingerprint?: string; notes: string[] }`. The inventory is taken before the first step (it supplies `peers`, `rotation`, `counts` of what was found). `identity_key`: when `prior.get("lan_stop")?.outcome === "failed"`, it still rotates the Vault key but reports `failed` with the note "the old key is still live in memory: stop the gateway".
- `http_bearers` checks each key exists before `vault.delete` (absent → not counted, never a failed delete).

- [ ] **Step 1: Failing tests:** steps run in `PANIC_STEP_ORDER`; an injected throwing step → `failed`, later steps still run, any-failed flag set; a step that succeeds but whose audit append throws → `failed`; summary append throwing → result still returned with `summaryAudited: false`; one audit row per step plus `panic.run`, all with the same run id, rows contain no Vault values; second run on empty state → `nothing_to_do` for non-key steps (Review Focus 1, 2); with `lan_stop` injected failing, `identity_key` is `failed` with the note and the Vault key still changed.
- [ ] **Step 2–4:** run (FAIL), implement, run `bun test packages/gateway/src/panic` (PASS).
- [ ] **Step 5: Commit** `feat(panic): the ordered, audited panic run`

### Task 8: IPC `panic.plan` / `panic.run`

**Files:**
- Create: `packages/gateway/src/ipc/panic-rpc.ts`; Modify: the dispatcher that routes namespaces (see `nimbus-ipc` skill: a handler needs routing, not just a map), `ipc/lan-rpc.ts` (add `"panic"` to the LAN denylist with a comment), `ipc/server/options.ts` (deps)
- Test: `packages/gateway/src/ipc/panic-rpc.test.ts`

- [ ] **Step 1: Failing tests:** `panic.run` refused for `editor`, `mcp`, `http`, `chatops`, `unknown`, allowed for `cli`; `panic.plan` refused for `editor`; `checkLanMethodAllowed("panic.run", peer)` and `"panic.plan"` throw; `ALLOWED_METHODS` in `gateway_bridge.rs` contains neither (read the file in the test, as existing allowlist tests do).
- [ ] **Step 2–4:** run (FAIL), implement, run (PASS); `bun run audit:status-drift` PASS.
- [ ] **Step 5: Commit** `feat(panic): owner-only panic.plan and panic.run`

### Task 9: CLI `nimbus panic` and `nimbus team revoke-peer`

**Files:**
- Create: `packages/cli/src/commands/panic.ts`; Modify: CLI command registry, `packages/cli/src/commands/team.ts`, and a gateway IPC `team.revokePeer` (in the existing team IPC file): params `{ peer: string }` (fingerprint, or a name that matches exactly one peer), result `{ peerId: string; name: string; grantsRevoked: number; pairingRemoved: boolean; policyAnchorPinned: boolean }` or error `ambiguous_peer` / `unknown_peer`; `isOwnerWriteKind` only; LAN-refused by the existing `"team"` denylist entry; not in `ALLOWED_METHODS`; audited `team.revokePeer`.
- Test: `packages/cli/src/commands/panic.test.ts`, `packages/cli/src/commands/team.test.ts`

**Interfaces:**
- `nimbus panic [--plan] [--json] [--out <file>] [--yes]`. Declares kind `cli` (owner-only CLI commands must declare it). Typed confirm: the word `panic`. Non-TTY without `--yes` → exit 2 with a message, no stdin read (Review Focus 3). Gateway not running → in a TTY, asks "Start the gateway now? [y/N]" and on yes starts it with the CLI's existing start path, then continues; in a non-TTY or on no, prints how to start it and exits 1. `--out <file>` (with `--plan` only) writes the card to the file (refuses to overwrite an existing file unless `--force`) and prints its path. Output: step table, then rotation list, then restore steps, then notes (share old fingerprint; peers to run `nimbus team revoke-peer` on; `nimbus policy freeze` reminder when an anchor exists).
- `nimbus team revoke-peer <fingerprint|name> [--yes]`: a name must match exactly one peer; y/n confirm; prints the `nimbus policy freeze` reminder when this machine has an anchor pinned.

- [ ] **Step 1: Failing tests:** parse of each flag; non-TTY refusal; `--json` output is the `PanicResult`; rendered output contains no seeded secret; ambiguous name refused; `--out` writes the file and refuses an existing one; gateway-down non-TTY exits 1 without prompting; `team.revokePeer` refused for `editor` and over LAN; `policyAnchorPinned: true` prints the freeze reminder.
- [ ] **Step 2–4:** run (FAIL), implement, run (PASS).
- [ ] **Step 5: Commit** `feat(cli): nimbus panic and nimbus team revoke-peer`

### Task 10: End-to-end test and docs

**Files:**
- Create: `packages/gateway/test/e2e/panic.e2e.test.ts` (real gateway subprocess; gateway-spawning tests belong in the e2e tree)
- Modify: `docs/cli-reference.md`, `docs/architecture.md`, `docs/roadmap.md` (tick Wave 5 row 4 and its acceptance line), `docs/CHANGELOG.md`, `docs/SECURITY-INVARIANTS.md` (I13/I20/I30 entries mention panic as a revoke path), `.claude/commands/nimbus-file-map.md`, `CLAUDE.md`/`GEMINI.md` schema line (V118)

- [ ] **Step 1: E2E:** seed an HTTP write token, a clip token, a SCIM bearer, a grant for a peer; `nimbus panic --plan --json` counts equal the run's; `nimbus panic --yes` → HTTP write 503 `write_surface_disabled`, clip token refused, SCIM refused, a federated query from the peer refused, a LAN connection attempt to the gateway is refused (listener down); audit has `panic.run` and eight `panic.*` rows with one run id; no seeded value in any output.
- [ ] **Step 2: Run** the e2e file — PASS. **Step 3:** docs; `bun run preflight:fast` — PASS.
- [ ] **Step 4: Commit** `docs: nimbus panic`
