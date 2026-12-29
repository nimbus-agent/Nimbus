---
name: nimbus-tauri-allowlist
description: >
  The Tauri renderer-callable IPC method allowlist (invariant `I7`). Use when exposing
  a new Gateway IPC method to the desktop UI, removing/renaming a renderer-callable
  method, marking a method long-running (no-timeout), classifying a notification for
  cross-window rebroadcast, auditing whether the renderer can reach an RCE-class surface
  (`vault.*`, `extension.install`), or fixing a Rust allowlist test / count assertion.
  Consult before any change to `packages/ui/src-tauri/src/gateway_bridge.rs` — B1 chain
  C1 (renderer XSS → `extension.install` → credential exfiltration) was a single
  allowlist mistake.
---

# Nimbus Tauri Allowlist (I7)

## Why This Skill Exists

The Tauri renderer is a WebView with the same trust level as any browser frame. Anything in the `ALLOWED_METHODS` array is reachable from JavaScript — including JavaScript injected via prompt-injected indexed content if any soft barrier ever fails. The B1 audit's chain C1 was triggered by `extension.install` being on the allowlist with no compensating HITL, turning a renderer XSS into full credential exfiltration. The fix removed `extension.install`; the allowlist is now treated as **the single source of truth for the renderer-callable surface**, protected by a suite of Rust allowlist tests (size, alphabetization, no-duplicates, forbidden-namespace, plus per-surface read-only guards — e.g. `allowlist_egress_read_only` proves only the `egress.*` read verbs are renderer-callable and the HITL-gated `egress.prune` is blocked).

This skill is the rule a contributor consults **before** editing the allowlist.

## Where It Lives

| File | Role |
|---|---|
| [`packages/ui/src-tauri/src/gateway_bridge.rs`](../../packages/ui/src-tauri/src/gateway_bridge.rs) | `ALLOWED_METHODS: &[&str]` — the single sorted, asserted-size array |
| [`packages/ui/src-tauri/src/gateway_bridge.rs`](../../packages/ui/src-tauri/src/gateway_bridge.rs) | `NO_TIMEOUT_METHODS` — subset that bypasses the 30 s default RPC timeout |
| [`packages/ui/src-tauri/src/gateway_bridge.rs`](../../packages/ui/src-tauri/src/gateway_bridge.rs) | `GLOBAL_BROADCAST_METHODS` — notifications that fan out across all Tauri windows |
| [`packages/ui/src-tauri/src/gateway_bridge_tests.rs`](../../packages/ui/src-tauri/src/gateway_bridge_tests.rs), `gateway_bridge_allowlist_surface_tests.rs`, `gateway_bridge_allowlist_owner_tests.rs` | Allowlist enforcement tests: `allowlist_exact_size`, `allowlist_is_alphabetized`, `allowlist_has_no_duplicates`, `allowlist_oncall_reads_only`, `allowlist_captures_reads_only`, `allowlist_fleet_reads_only`, `allowlist_pack_list_and_install_only`, `allowlist_role_pack_desktop_reads`, `allowlist_preflight_and_premortem_removed`, `allowlist_rejects_vault_and_raw_db_writes`, plus per-surface read-only guards (e.g. `allowlist_egress_read_only` — egress reads exposed, `egress.prune` blocked) |

## The Three Lists

### `ALLOWED_METHODS`

Every JSON-RPC method the renderer is permitted to call via `rpc_call`. Currently 139 entries (the Approvals page added `approvals.list`, `approvals.get` and `approvals.decline`; `approvals.approve` stays off and is sent only by the shell's `approve_proposal`, after native dialogs; Phase 9 slice 5a removed `data.import`: the shell imports only a file the owner chose in the native dialog, through `data_import_pick` and `data_import_run`; Phase 9 slice 4a removed the four `updater.*` methods: the desktop app updates itself through its own `desktop_update_*` commands; the IaC drift desktop view added `iac.driftLatest`, the only `iac.` entry, pinned by `allowlist_incident_reads_only`'s iac assertion and the by-name test in `i05-lan-method-allowlist.test.ts`; the S4 marketplace tile added `registry.info`, `registry.list` and `registry.search`, the only `registry.` entries, pinned by `allowlist_registry_reads_only`; IC10a added `incident.get`, `incident.list` and `incident.timeline`; IC10b added `incident.proposals` and `incident.findings`; those five are the only `incident.` entries, and `incident.assemble`, `remediate`, `undo`, `advisory` and `advisorySet` stay off, pinned by `allowlist_incident_reads_only`) (the count grows with each renderer-exposed surface — verify the live `ALLOWED_METHODS.len()` constant in `gateway_bridge.rs` rather than trusting this number). The list is:

- **Alphabetized** — enforced by `allowlist_is_alphabetized`. Insert in order; do not append at the end.
- **Size-asserted** — `allowlist_exact_size` checks `ALLOWED_METHODS.len() == 139`. **Adding a method requires updating this constant.** Removing a method also requires updating it.
- **Deduplicated** — `allowlist_has_no_duplicates` covers copy-paste mistakes.
- **Free of forbidden namespaces** — `allowlist_rejects_vault_and_raw_db_writes` asserts that `vault.*`, `db.put` / `db.delete`, `config.set`, `index.rebuild`, and `index.querySql` are absent. Add to this test if you introduce a new forbidden namespace.

### `NO_TIMEOUT_METHODS`

Methods that legitimately take many minutes and are tracked for liveness via streamed progress notifications instead of the default 30 s RPC timeout. Currently 8: `connector.auth`, `data.delete`, `data.export`, `identity.login`, `llm.pullModel`, `migration.accept`, `pack.install`, `workflow.run`. `migration.accept` and `pack.install` resolve only once the owner answers their consent prompt (`extension.migrate`, `pack.install`), so a timeout would cut off the owner's read of that prompt. `connector.auth` waits for the owner's sign-in in the browser, which the gateway itself ends after five minutes. `workflow.run` earns its place for two reasons, not one: the handler resolves only when the run ends, AND a step can trip a HITL gate whose approval the user supplies mid-call, so the bound would double as the user's think time. The list is:

- **A subset of `ALLOWED_METHODS`** — enforced by `no_timeout_methods_are_subset_of_allowlist`.
- **Size-asserted** — `no_timeout_methods_exact_size` checks `NO_TIMEOUT_METHODS.len() == 8`.

A new no-timeout method must (a) emit periodic progress notifications the UI polls for liveness, (b) support cancellation via a partner method (e.g. `llm.cancelPull`), and (c) appear in both lists with both size constants updated.

### `GLOBAL_BROADCAST_METHODS`

Notifications whose shell event goes to every Tauri window, one by one through the window registry (`bridge_notifications.rs` `broadcast_global`, `emit_to` per window label; it drops any method not on this list). Currently 1: `profile.switched`, which the shell answers itself since Phase 9 slice 5b (B1 S4-F8, `profile_switch.rs`): it restarts its own gateway to apply the profile, never while an approval is pending, and sends every window one `profile://switched` `{ name, restart: "now" | "afterApprovals" | "manual" }`. Adding to this list means accepting that the notification may interrupt unrelated UI flows in non-focused windows; only do it for events that materially change app-wide state (active profile, gateway disconnection, …). Size-asserted at 1.

## Forbidden Categories

These namespaces must **never** be reachable from the renderer:

| Namespace | Reason |
|---|---|
| `vault.*` (any method) | Credentials are owner-only; renderer XSS must never reach the keystore. Vault access is gateway-internal only. |
| `db.put`, `db.delete`, raw DB writes | Renderer-controlled DB writes bypass the index integrity contracts in `db/write.ts` (SQLite full handling, audit). Domain operations like `data.delete` go through the Gateway and are gated separately. |
| `index.querySql` | The raw-SQL escape hatch behind `nimbus query --sql`; arbitrary SELECT from the renderer is an exfiltration channel. |
| `config.set` | Profile-scoped config changes go through `profile.*` methods, which are not HITL-gated; a switch is broadcast. |
| `index.rebuild` | High-cost destructive op; CLI-only. |
| `extension.install` | **Removed for security** — the renderer must never install extensions (B1 chain C1); installs run from the CLI behind the owner's HITL prompt. Do not re-add. |
| `data.import` | **Removed for security** (B1 S4-F6, Phase 9 slice 5a) — the renderer could name any file as the backup. The shell's `data_import_pick` / `data_import_run` (`data_import.rs`) import only a file the owner chose in the native dialog; the renderer holds a token, never a path. Do not re-add. |
| `lan.pair` and friends | LAN pairing requires out-of-band code transmission (see `docs/SECURITY.md` §"LAN remote access"); CLI-only. |
| `updater.*` | None is allowed since Phase 9 slice 4a. The desktop app updates itself (`desktop_update_run.rs`: signature- and version-checked, channel-guarded, gateway stopped first) and a desktop gateway defers every update to it. Renderer-driven gateway updates would let an XSS start an install; the shell's own commands take no URL, version or path from the renderer. Never grant an `updater:` capability either (`scripts/desktop/desktop-updater-config.test.ts`). |

When you add a new namespace, add a new line in `allowlist_rejects_vault_and_raw_db_writes` to lock the absence in.

## Adding a Renderer-Callable Method — Checklist

When the desktop UI needs a new IPC method:

- [ ] Confirm a Gateway handler already exists for the method id. The Rust bridge does not synthesize handlers; an allowlisted method with no handler fails every renderer call with -32601 (S4-F2 was exactly this, on `connector.startAuth`). The same rule bites on **removal**: when that alias was finally deleted on 2026-09-10 the entry had to be *swapped* for `connector.auth`, which had never been on the list — deleting alone would have left the renderer's only auth path unreachable. Check what the caller will actually invoke, not just what you are taking out.
- [ ] Confirm the method is **not** in any forbidden category above. If it is destructive, route through a HITL-gated wrapper at the Gateway, not directly.
- [ ] Insert the method id in `ALLOWED_METHODS` **alphabetically**.
- [ ] Bump the constant in `allowlist_exact_size` (`gateway_bridge_tests.rs`) to the new total.
- [ ] If the method can take longer than 30 s and emits progress notifications, also add it to `NO_TIMEOUT_METHODS` and bump `no_timeout_methods_exact_size`. Confirm a partner cancellation method exists.
- [ ] Run `cargo test` from `packages/ui/src-tauri/`. All allowlist tests must be green.
- [ ] If a CLI command calls the method too, describe the command on its page under `docs/cli/` ([the index](../../docs/cli-reference.md) names the page).
- [ ] Update [`docs/SECURITY-INVARIANTS.md`](../../docs/SECURITY-INVARIANTS.md) §I7 if the wiring shape changed (it usually does not for a routine add).
- [ ] Update the "Currently N entries" line in this skill so that AI assistants do not propose stale numbers.

## Removing or Renaming a Method

- [ ] Delete the entry from `ALLOWED_METHODS`.
- [ ] Decrement `allowlist_exact_size`.
- [ ] If it was in `NO_TIMEOUT_METHODS` or `GLOBAL_BROADCAST_METHODS`, remove from there too and update those size assertions.
- [ ] Remove all renderer call sites in `packages/ui/src/` — the bridge will reject the call but the UI call site is dead code that confuses future readers.
- [ ] Add a test line in `allowlist_rejects_vault_and_raw_db_writes` (or the relevant guard test) if the removal was security-driven, so the absence is locked in. The pattern is the comment + assert pair used for `extension.install` and `index.querySql`.

## Adding a Long-Running Method (`NO_TIMEOUT_METHODS`)

- [ ] Method already in `ALLOWED_METHODS` (subset rule).
- [ ] Method emits a progress notification at least every few seconds (`*.progress` style) so the UI has a liveness signal.
- [ ] A partner cancellation method exists (`llm.cancelPull` for `llm.pullModel`, etc.).
- [ ] Insert in `NO_TIMEOUT_METHODS` and bump `no_timeout_methods_exact_size`.
- [ ] Run `cargo test no_timeout_methods` from `packages/ui/src-tauri/`. Both subset and size assertions must pass.

## Anti-Patterns

| Anti-pattern | Why it's bad | What to do instead |
|---|---|---|
| Adding a method without updating the count assertion | The Rust test fails CI immediately, but if you `--no-verify` the commit, you have shipped an allowlist whose CI guarantees no longer hold | Always update both. The count is the integrity check. |
| Appending to the end of the array instead of inserting alphabetically | `allowlist_is_alphabetized` fails, but the diff also becomes unreviewable for security purposes — the order is the audit trail | Insert alphabetically; review tools then highlight only the new line |
| Adding `extension.install` "for the marketplace flow", or any method that takes a file path from the renderer | `extension.install` was the chain-C1 vector, and a renderer-named path (S4-F6, `data.import`) lets an XSS pick the file. There is no renderer-controlled install or import path by design | A Rust command that opens the native dialog itself and keeps the path, handing the renderer only a token (`data_import.rs`); HITL-gate the action at the Gateway |
| Synthesizing a "convenience" method that wraps a forbidden namespace (e.g. `vault.read_credentials_for_ui_display`) | Trivially defeats the whole point. The renderer never sees credential bytes. | If the UI needs to know whether a credential exists, expose a presence check (returns boolean) at the Gateway and add only that. |
| Marking a method `NO_TIMEOUT_METHODS` because it "sometimes" takes 35 seconds | The 30 s timeout is the renderer's protection against gateway hangs. Adding to no-timeout removes that protection in exchange for a slow-progress signal. | Fix the gateway-side latency, or split the method into a fast initiator + a follow-up status method |
| Adding a notification to `GLOBAL_BROADCAST_METHODS` because it "should also reach the popup window" | Most notifications target a specific window registry; global broadcast is a cross-cutting hammer that creates UI race conditions in unrelated panes | Use the per-window emission API and explicitly emit to each relevant window |

## How to Comply (Short Form)

1. Confirm the Gateway handler exists.
2. Confirm the method id is **not** in any forbidden category.
3. Insert alphabetically into `ALLOWED_METHODS` and bump the size assertion.
4. (If long-running) also update `NO_TIMEOUT_METHODS` and its size assertion.
5. `cargo test` from `packages/ui/src-tauri/` — all allowlist tests pass.
6. Update this skill's "Currently N entries" count.
7. All in the same commit.

## See Also

- [`docs/SECURITY-INVARIANTS.md`](../../docs/SECURITY-INVARIANTS.md) §I7 — full invariant statement and audit cross-references
- [`docs/SECURITY.md`](../../docs/SECURITY.md) §"IPC Surface" — Gateway IPC trust model
- [`packages/ui/src-tauri/src/gateway_bridge.rs`](../../packages/ui/src-tauri/src/gateway_bridge.rs) — production source of truth
- `nimbus-ipc` skill — Gateway-side IPC method conventions; pair with this skill when adding a method that is *both* CLI-callable and renderer-callable
- `nimbus-security-invariants` skill — the invariant triple rule (wiring + docs + test) that every live invariant follows
