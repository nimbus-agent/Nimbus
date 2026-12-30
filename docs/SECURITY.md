# Security Policy

## Supported Versions

Nimbus is in active development; [`roadmap.md`](./roadmap.md) holds the current phase. Security fixes land on `main` and ship in the next release.

Only the latest release is supported. There is no long-term-support branch and no backport programme — if you are not on the newest tag, the fix is to upgrade.

| Branch / Tag | Supported |
|---|---|
| `main` (HEAD) | ✅ Yes — tracks the upcoming version |
| The latest release | ✅ Yes |
| Every earlier release | ❌ No — upgrade to the latest release |

### Linux runtime support — glibc floor

Starting with releases built on or after 2026-04-24, Nimbus Linux binaries are compiled on Ubuntu 24.04 runners and require **glibc ≥ 2.39** at runtime. Supported distros (tested): Ubuntu 24.04+, Fedora 40+, Debian 13+, Arch and other current rolling releases. Older distros (Ubuntu 22.04 LTS, Debian 12, RHEL 9 and their derivatives) will emit a `GLIBC_2.39 not found` dynamic-linker error on launch; no workaround beyond upgrading the host OS.

macOS and Windows binaries are unaffected by this change.

---

## Reporting a Vulnerability

**Do not open a public GitHub issue for security vulnerabilities.**

Report privately through **GitHub private vulnerability reporting** on the affected repository — its **Security** tab → **Report a vulnerability**, or the link below. It is private to the maintainer, gives you a private fork to collaborate on a fix, and issues a CVE on publication. Filing requires a free GitHub account.

| Repository | Report a vulnerability |
|---|---|
| Gateway, CLI, desktop app, docs (`Nimbus`) | [Report](https://github.com/nimbus-agent/Nimbus/security/advisories/new) |
| First-party MCP connectors (`nimbus-mcp-servers`) | [Report](https://github.com/nimbus-agent/nimbus-mcp-servers/security/advisories/new) |
| `nimbus-sdk` — extension-authoring contract | [Report](https://github.com/nimbus-agent/nimbus-sdk/security/advisories/new) |
| `nimbus-client` — typed IPC wrapper | [Report](https://github.com/nimbus-agent/nimbus-client/security/advisories/new) |
| `nimbus-mcp` — the MCP server launcher | [Report](https://github.com/nimbus-agent/nimbus-mcp/security/advisories/new) |
| `nimbus-vscode` — VS Code / Open VSX extension | [Report](https://github.com/nimbus-agent/nimbus-vscode/security/advisories/new) |
| `nimbus-web-clipper` — Chrome / Firefox MV3 extension | [Report](https://github.com/nimbus-agent/nimbus-web-clipper/security/advisories/new) |
| `create-nimbus-connector` — connector scaffolder | [Report](https://github.com/nimbus-agent/create-nimbus-connector/security/advisories/new) |
| `nimbus-trust` — the signed trust feed (revocations, takedowns, verified publishers) | [Report](https://github.com/nimbus-agent/nimbus-trust/security/advisories/new) |
| Packaging: `homebrew-tap`, `scoop-bucket`, `linux-repo` | [tap](https://github.com/nimbus-agent/homebrew-tap/security/advisories/new) · [scoop](https://github.com/nimbus-agent/scoop-bucket/security/advisories/new) · [linux](https://github.com/nimbus-agent/linux-repo/security/advisories/new) |

If you are unsure which repository is affected, report against [`Nimbus`](https://github.com/nimbus-agent/Nimbus/security/advisories/new) and we will move it. Please do not open a public issue, discussion or pull request for a suspected vulnerability.

This is the only reporting channel. Nimbus publishes no security email address and no PGP key: the project is maintained by one developer, and an unmonitored inbox or an unrotated key drops reports silently. If private reporting is genuinely unusable for you, open a public issue that says only "requesting a private security contact", with no technical detail, and we will arrange one.

Include:

- A clear description of the vulnerability and its impact
- The affected component (Vault, HITL executor, IPC server, extension sandbox, etc.)
- Steps to reproduce or a partial proof-of-concept
- Your severity assessment (CVSS score if available)
- Whether you believe it is platform-specific

**What to expect.** Nimbus is maintained by one person as a side project, so there is no guaranteed response time and no SLA. Reports are typically read within a week. Fixes are prioritised by severity, and credential-exposure or HITL/egress-bypass reports jump the queue. We support coordinated disclosure and will agree a timeline with you; if you have not heard back in **30 days**, consider yourself free to disclose publicly. We confirm receipt when we first read a report, tell you whether we consider it in scope, and keep you updated as we work on a fix. Reporters who wish to be named are credited in the published advisory. There is no bug-bounty programme and no monetary reward.

**Safe harbor.** We will not pursue or support legal action against researchers who, in good faith, report promptly, avoid privacy violations and data destruction, interact only with accounts and systems they own or have permission to test, and give us reasonable time to remediate before public disclosure.

---

## Security Model

Nimbus is built for engineers who run systems in production and security practitioners who need provable guarantees, not security theatre. The guarantees below are structural — enforced by code, not by policy or configuration. This section describes what Nimbus protects, what it does not, and why.

---

### Security Boundary

Nimbus owns and enforces security **within its process boundary**. What sits below that boundary — the operating system, the disk, the physical machine — is outside Nimbus's control.

**Nimbus's side of the boundary:**

- Credential storage (OS-native keystore, or the opt-in sealed vault on Linux; never plaintext)
- HITL enforcement (structural, executor-level)
- Extension sandboxing (child process isolation, manifest integrity)
- IPC access control (owner-only socket/pipe; secrets cross it only after a key-file proof)
- Prompt injection defence (typed data blocks, never instructions)
- Audit logging (every action and HITL decision, before execution)

**Your side of the boundary:**

- Strong OS login or biometric authentication
- Screen locking when unattended
- Disk encryption — BitLocker (Windows), FileVault (macOS), LUKS (Linux)
- Active endpoint protection (Antivirus/EDR) — the OS-native keystores protect against stolen-disk attacks; they do not protect against malware running with user-level privileges on a live machine
- Network integrity (Firewall, VPN, and DNS security)
- Timely OS security updates

This boundary is the reason certain issue classes are listed as out of scope below — they describe vulnerabilities in your half of the model, not in Nimbus's.

---

### Security Audits

| Audit | Date | Scope | Outcome |
|---|---|---|---|
| **B1 — Phase 4 internal audit** | 2026-04-25 | 8 trust surfaces (HITL, Vault, LAN, Tauri allowlist, raw SQL, Updater, Extension sandbox, MCP boundary) + cross-surface chains | 78 unique findings filed (0 Critical / 16 High / 28 Medium / 34 Low). All High and Medium findings closed by PRs `#112` / `#113` / commit `806453a`. Of those three Low items, S6-F1 closed in `v0.1.0`; the two Tauri-specific items went to Phase 9 with the desktop release vehicle: S4-F6 closed in Phase 9 slice 5a (2026-12-10; the import file is chosen in a native dialog the app's Rust side opens, and `data.import` left the renderer's allowlist), with the `extension.install` path checks S4-F5 and S7-F7; S4-F8 closed in slice 5b (2026-12-10; the shell answers `profile.switched` itself, restarts only its own gateway and never while an approval is pending, and tells every window through the window registry). The two Phase 5 items have shipped — S8-F10 closed by T6 PR 2 (2026-05-15, V29 `tool_call_log`) and S5-F4 closed by T6 PR 4 (2026-05-16, typed `dbRun` / `dbExec` migration + invariant `I14`). S3-F8 (LAN forward secrecy) shipped in Phase 10. |

The B1 audit also surfaced three orphaned defenses (`extensionProcessEnv`, `checkLanMethodAllowed`, the `<tool_output>` envelope) that were defined but never wired in production. To prevent recurrence, every structural defense Nimbus relies on is now paired with a production wiring site and a regression test in `packages/gateway/src/security-invariants/`. The full list lives in [`SECURITY-INVARIANTS.md`](./SECURITY-INVARIANTS.md). The audit's durable conclusions — Vault threat surface, LAN trust model, acknowledged residual risks — have been folded into this document; the original per-surface design specs were archived once their substantive content was migrated.

A formal third-party penetration test is planned for Phase 20 (Enterprise readiness).

---

### Credentials

OAuth tokens and all secrets are stored in the OS-native keystore or, on Linux and only after you run `nimbus vault use sealed-file`, in an encrypted file:

| Platform | Backend |
|---|---|
| Windows | DPAPI (`CryptProtectData`) — key derived from user account; fails on other accounts and machines |
| macOS | Keychain Services — an item in your default keychain, normally the login keychain, which unlocks when you log in; another program needs your permission to read it |
| Linux | Secret Service API via `libsecret` — GNOME Keyring / KWallet integration |
| Linux, only when you choose it | the sealed vault, one encrypted file (below) |

Nimbus never writes a credential to disk in plaintext and never logs one. A secret crosses IPC only to or from the gateway, on a local connection that has completed the gateway's key-file proof (I62). The structured logger's `redact` configuration automatically censors any field matching `*.token`, `*.secret`, or `oauth.*` patterns.

#### Sealed vault (Linux, opt-in)

For a server, container or WSL install with no keyring. `nimbus vault use sealed-file --key-file <path>` keeps every credential in `<configDir>/vault/sealed.json`: one AES-256-GCM blob, so the names are encrypted too, under a random data key wrapped by a key derived from yours. Nimbus never picks this store by itself and never falls back to or from it (I71).

The key comes from you, in one of two ways. **A key file** is 32 random bytes, in a file only you can read or as a systemd credential. Nimbus refuses a key file inside its own folders, in a folder others can write to, behind a symbolic link, or under `/etc`, `/usr`, `/bin`, `/sbin` or `/lib*`, which every sandboxed connector can read. A secret mounted world-readable or as a link (the default for Docker and Kubernetes secrets) is therefore refused.

**A passphrase** (`nimbus vault use sealed-file --passphrase`, at least 12 characters) is asked for in a terminal at every start and stretched with Argon2id. It is stored nowhere. The command hands it to the gateway over a pipe, never in arguments, the environment, a file or a log. With no terminal (the desktop app, an editor, a script, CI) Nimbus refuses to start, so a machine that must start unattended needs a key file.

`nimbus vault change-key` changes either one and encrypts everything again under a new data key. An old copy of the store still opens with the old key, so revoke the credentials themselves if that copy may have leaked.

| Attacker | Key file or systemd | Passphrase |
|---|---|---|
| Copy of the Nimbus folder, or a backup of it | protected, unless the key is in the same copy | as strong as the passphrase, which can be guessed offline |
| Stolen disk | protected only if the key is not on that disk, or is a systemd credential sealed to the TPM | as strong as the passphrase |
| Whole machine stolen | not protected, unless the TPM policy also needs a measured boot or a PIN | as strong as the passphrase, if the machine was off |
| Another user without root | file modes only | file modes, then the passphrase |
| root, or a process running as you | not protected, even while Nimbus is stopped | not protected while Nimbus runs or you type it |

Swap, a hibernation image and a core dump can hold a decrypted credential, as with every store; use full-disk encryption. Nobody can recover the store without its key or passphrase: keep a `nimbus data export`.

#### DPAPI optional entropy (Windows)

On Windows, every `CryptProtectData` / `CryptUnprotectData` call passes a per-installation entropy value loaded (or generated on first use) from `<configDir>/vault/.entropy`. The entropy raises the bar for an attacker who already has access to the user's DPAPI master key (e.g. via a same-user malware foothold) — without the entropy, even a copied vault blob cannot be decrypted off-host.

**Backup contract.** `nimbus data export` does not copy the `.entropy` file: it reads each credential and encrypts it again into the archive, and `nimbus data import` writes them into the Vault of the machine it runs on, which has its own entropy. Deleting `.entropy` is destructive — it invalidates every existing vault entry on that machine. The file is hidden and has no access list of its own: it inherits the folder's, which inside a Windows user profile lets in only that user, SYSTEM and the administrators.

#### Data export / import (passphrase-wrapped portability)

`nimbus data export` produces a `.tar.gz` archive that contains a re-encrypted credential manifest (Argon2id KDF + AES-256-GCM) and an optional SQLite snapshot. The wrapping passphrase is the only secret a user must remember; a 24-word BIP-39 recovery seed is also generated as a backup credential. Both are accepted by `nimbus data import`.

**KDF allowlist procedure.** The importer validates the manifest's KDF parameters against a hardcoded `ACCEPTED_KDF_PROFILES` allowlist before decryption. When tightening the KDF (e.g. raising Argon2id memory or iterations), the **new** profile must be added to the allowlist and shipped in a release **before** any client begins generating exports under it — otherwise older clients fail to import their own backups. Removing an old profile follows the same migration window: ship a release that accepts both, wait one release, then drop the old profile.

#### Vault threat model

The OS-native keystore is **not a barrier against malware running at the user's UID** — it is a barrier against off-host attackers, separate user accounts on a shared machine, and stolen-disk scenarios. Concretely, what each attacker class can do:

| Attacker | Vault access |
|---|---|
| Off-host (stolen disk, copied `<configDir>` directory) | Depends on the store. A Linux keyring is as strong as its password: one with an empty password, which is what the headless setup makes, is readable. The sealed vault: see its own table. macOS Keychain blobs require the user account; Windows DPAPI blobs are bound to the user-SID + machine-key (the per-installation entropy at `<configDir>/vault/.entropy` raises the bar further — see DPAPI subsection above). |
| Other UID on the same machine | Cannot read libsecret entries (D-Bus per-session isolation), cannot read macOS Keychain entries (ACL-protected), cannot read DPAPI blobs (key bound to the originating user). |
| Same UID, separate process (malware, untrusted CLI tool) | Can call `secret-tool lookup` (Linux) or `security find-generic-password` (macOS) directly, bypassing the gateway entirely. The vault is a **soft barrier** at this level. |
| Frontend renderer (Tauri webview) | Cannot reach the vault — `vault.*` IPC methods are absent from the compile-time `ALLOWED_METHODS` allowlist (invariant `I7`). |
| Paired LAN peer | Cannot reach the vault — `vault.*` is in the LAN forbidden-method set (invariant `I5`). |

**Acknowledged residual risks within the boundary:**

- Decrypted vault values transit JavaScript strings on the way to the connector subprocess. JS string immutability and the V8 GC schedule mean plaintext lingers in the heap for an unspecified window after use; out of Nimbus's control.
- A connector child process reads its OAuth access-token from its `process.env` at startup. After Nimbus refreshes the token and writes the new value back to the vault, the **child's** copy in memory is stale until it next re-reads. This is a library-level concern and not unique to Nimbus, but it does mean that token rotation has a per-connector lag.

---

### Human-in-the-Loop (HITL) Consent Gate

Every destructive, outgoing, or irreversible action — delete, send, move, merge, deploy, apply — is blocked at the executor by a **compile-time constant set** (`HITL_REQUIRED` in `packages/gateway/src/engine/executor/hitl-required.ts`). Key properties:

- **Not a prompt instruction.** The gate is a function call in the executor. A model that generates a plan to "skip confirmation" produces a plan that does not execute — there is no code path to bypass.
- **Not runtime-configurable.** The set is declared as a module-level constant and is not writable via configuration files, IPC calls, or extension APIs.
- **Silence is a refusal.** A local prompt nobody answers within two minutes is refused and audited as `no answer`. There is no timer that auto-approves.
- **Audit-first.** The HITL decision (approved, rejected, or not required) is written to the audit log **before** the connector is called.

Every action Nimbus takes under a HITL approval is recorded with the action type, payload, decision, and timestamp. The audit log is append-only and locally stored in SQLite.

> **Current state of the HITL whitelist:** The set covers cloud storage, email, calendar, source control (merge, push, branch delete), CI/CD (trigger, cancel), infrastructure (apply, destroy, scale), Kubernetes, monitoring/incident actions, and outbound shares. See the constant in `engine/executor/hitl-required.ts` for the full list. Every `ext_*` and `mcp_*` tool call needs approval whatever an extension's manifest says (I42); `hitlRequired` in a manifest does not decide this.
>
> **Outbound share gate (invariant `I27`).** The one deliberate *outbound* data path — `nimbus share` — leaves the machine only through `share/share-gate.ts`, behind the `share.publish` HITL action: the local owner approves the exact redacted preview, the body is signed with the Vault-only `share.signing.privkey`, and the applied redaction-set is audit-logged. A denied or timed-out approval emits nothing (fail-closed).

---

### Extension Sandbox

Third-party extensions run as child processes. They:

- Have their manifest SHA-256 hash verified on every Gateway startup — a tampered manifest causes the extension to be disabled before it runs
- Are also re-hashed via `verifyOneExtensionStrict` immediately before any pre-spawn check to catch mutations between startup verify and child spawn (S7-F3 fix)
- Are installed only from non-symlinked source trees (`scanForSymlinks` rejects any symlink in the source) and tar archives are extracted with explicit safety flags (`--no-overwrite-dir`, `--no-same-owner`, `--no-same-permissions`) plus a post-extract path-traversal sweep (`assertNoEntryEscapes`) that refuses any entry whose final-path resolve falls outside the install root (S7-F4, S7-F5 fixes)

**Extension isolation.** Extensions run inside a per-OS sandbox enforced by invariant `I15` (shipped in Phase 5 T2 PR 1, 2026-05-17): bwrap user/PID/IPC/mount/network namespaces + a seccomp BPF allowlist + per-host network enforcement through a local forwarder (invariant `I50`: the child's only route out is loopback listeners relayed over a unix socket to the sandbox wrapper, outside the sandbox, which checks each connection against the declared hosts and refuses link-local, loopback and, for a package-declared name, private addresses; the helper holds no file capability) on Linux; `sandbox-exec` SBPL profile on macOS; AppContainer with `internetClient` capability gating on Windows. Every lazy-mesh `ServerSpec` is routed through `wrapServerSpec(...)` → `sandbox-wrapper.ts` → `runner.spawn(...)`; the wiring is enforced statically by audit rule `D10` and at runtime by `i15-sandbox-runner.test.ts`. In addition, `extensionProcessEnv()` filters parent-process environment variables (blocking propagation of OAuth client secrets and LLM provider API keys), and the manifest SHA-256 is re-checked immediately before each spawn (S7-F3 fix). Manifest-declared `permissions.{network,filesystem}` define the allowed surface, to the depth each OS can enforce. See [`docs/sandbox.md`](./sandbox.md) for the full schema, per-OS depth, and the **platform asymmetry caveat**: network filtering is per host and port on Linux (TCP only; with no `nimbus-sandbox-helper` found the child gets the whole network and `nimbus doctor` warns); **per port only on macOS, where any host on a declared port is reachable, so a connector's list limits ports there, not hosts**; and all-or-nothing on Windows until WFP callout support lands. Pre-T2 extensions are hard-disabled until reinstalled with a T2-shape manifest.

#### Extension disable and descendant subprocesses

When an extension's hash check fails (`verifyExtensionsBestEffort` at startup) or the user invokes `extension.disable`, the gateway terminates the extension's MCP wrapper process via `LazyConnectorMesh.stopExtensionClient`. On Linux the bwrap PID namespace makes the wrapper PID 1 of its own namespace, so the entire descendant tree is reaped when the wrapper exits. On macOS, `sandbox-exec` inherits to spawned children but descendant cleanup still depends on the wrapper's process-group handling. On Windows, AppContainer enforces capability boundaries on live processes and `reapOrphanedAppContainers` (in `platform/sandbox/orphan-reap.ts`) cleans leftover AppContainer **profiles** at Gateway startup; tightening live-descendant termination on Windows is a tracked follow-up.

---

### IPC Surface

Clients reach the Gateway over a local domain socket (Unix) or named pipe (Windows), created with owner-only permissions (`chmod 0600` on Unix; on Windows an access list that names only the pipe's owner: the gateway's own account, or the Administrators group for a gateway that runs elevated). On Windows the rule is set right after the listen. If Windows refuses it, the gateway starts without it and tries again every five seconds. Until the rule has settled, a connection that has sent nothing receives nothing. By default no TCP port is open; the LAN server and the HTTP API below are opt-in.

The optional LAN server (off unless `[federation] enabled = true`) and the auto-updater (`nimbus update`) are guarded by the structural defenses listed in [`SECURITY-INVARIANTS.md`](./SECURITY-INVARIANTS.md): the LAN method allowlist (`I5`), the loopback bind default (`I6`), and updater signature and version checks.

The opt-in HTTP API (`nimbus serve`) reads through a read-only database handle. It also has a write surface: every write route is on a compile-time allowlist (`WRITE_ROUTE_ALLOWLIST`, invariant `I13`, which lists them), and each route checks its own credential (a bearer token, a Teams JWT, or, for clipper pairing, the one-time pairing code) and is rate limited. Writes go through a second, dedicated handle. All SQLite writes in the gateway also pass through the `dbRun` / `dbExec` / `dbStmtRun` wrappers (invariant `I14`), which turn `SQLITE_FULL` into a typed `DiskFullError`.

#### LAN remote access — trust model

With `[federation] enabled = true` the gateway starts the LAN server at boot, taking its bind address, port and pairing limits from `[lan]`. It accepts length-framed TCP connections. They carry a Noise `IK` session (X25519, AES-256-GCM, SHA-256) with an ephemeral key from both sides; the older NaCl box wire (static key, no forward secrecy) was removed in Phase 10 FS3, so a paired machine on a version from before LAN forward secrecy is refused until it is upgraded. The trust establishment model is **explicit pairing**, not transparent discovery, and the pairing itself is a Noise `XXpsk0` exchange keyed by the pairing code (the code is never sent):

- `nimbus lan open` opens a **5-minute window** for pairing, gated by a base58 pairing code (`randomBytes(15)` → 20 chars, about 114 bits of entropy). The code is single-use. Both gateways derive a pre-shared key from it and mix it into a Noise `XXpsk0` handshake, so a wrong code fails at the first message with no reply (and one counted failure) and the code itself never travels. After the window closes, only previously-paired peers can connect.
- Per-IP rate limiter (`lan-rate-limit.ts`) tracks failed pairing attempts in a sliding window; lockout is automatic after the configured threshold. The limiter is in-memory only — restarting the gateway clears lockouts. Plan a one-time grace if you cycle the gateway during an active attack.
- A peer's identity is its X25519 public key, persisted in `lan_peers` after successful pairing. The host's key is bound to the pairing code: a network attacker between peer and gateway during pairing cannot finish the exchange or substitute a keypair without the code, and a passive observer does not see the code, the PSK or either static key (since Phase 10 FS2; before it the code travelled in a plaintext frame). What protects the code is how you pass it: tell it to the other owner out of band and never over a channel an attacker reads. The code's strength is its length, about 114 bits, below the 256 bits the Noise specification asks of a pre-shared key (owner ruling OR-FS-6): a recording of the first pairing message lets an attacker test candidate codes offline, which is infeasible at that size. A code someone saw over your shoulder is not protected by any of this; it is single use and the window lasts five minutes.
- The X25519 keypairs are **long-term per host** and now only AUTHENTICATE (Phase 10 FS1, 2026-11-12). Between two upgraded gateways the session keys come from a Noise `IK` exchange that also uses an ephemeral key from each side (invariant I56), so a later compromise of a host's secret key does not decrypt a session recorded after the upgrade, and a recorded request cannot be replayed (the replayed record fails to open and is counted as a failed attempt). **Residual:** sessions recorded over the older wire (before the upgrade) stay decryptable by whoever holds a static key (they cannot be re-encrypted); since FS3 there is no older wire to be forced back onto; and a NEW pairing needs both gateways upgraded (the initiator never falls back to the old plaintext pairing frame: an old host cannot parse it and stays silent, so upgrade it; an upgraded host never accepts a legacy `pair` frame, so the code no longer travels in the clear on any path). A peer recorded as never having completed a new-style session (`nimbus lan status` lists it as `v1`) cannot connect until it is upgraded.

**Attacker capabilities:**

| Attacker | LAN capability |
|---|---|
| Network observer (passive) | Cannot decrypt sealed frames; sees only TCP framing and ciphertext sizes. |
| Network attacker (active, mid-pairing) | Cannot finish the pairing or substitute a keypair without the code (it never travels; a wrong guess closes at message 1 with no reply, is counted by the per-IP limiter and does not burn the window). An old host cannot pair at all (it stays silent), and an upgraded host refuses the legacy plaintext pairing frame, so the code is never exposed. |
| Paired peer | Only the federation answering methods (`federation.*`, free/busy included), each behind its own grant and consent checks. Every other method is refused, and `vault.*`, `updater.*`, `lan.*` and `profile.*` are forbidden outright. `nimbus lan grant` records a write flag but unlocks nothing today. |
| Host running behind NAT / proxy | The rate limiter sees the proxy IP, not the originating peer. A single misbehaving peer behind a shared egress can lock out other legitimate peers. |

**Acknowledged residual risks:**

- Forward secrecy holds only between upgraded peers and only for sessions run after the upgrade (see above); the pairing exchange is keyed by the pairing code (about 114 bits, offline-guessable only at an infeasible cost, never sent) and its transport keys include an ephemeral DH, so neither the code nor a later theft of both static keys opens a recorded pairing; a pairing with a host that has not upgraded is not covered (see above).
- Cross-network pairing relies on out-of-band code transmission.
- The host identity is implicit (host pubkey is announced post-handshake) — peer-side host pinning is the user's responsibility for now.

#### Updater temp directory cleanup

`Updater.applyUpdate` writes the verified installer to a fresh temp directory created by `mkdtempSync(join(tmpdir(), "nimbus-update-"))`. The directory and its contents are deleted in a `finally` block after the platform installer returns (success or failure). The installer binary is written with mode `0o600` and is never readable by other users on a shared machine. The `lastError` field exposed via `updater.getStatus` is scrubbed of URL userinfo (`user:pass@`) before storage so a misconfigured `manifestUrl` cannot leak credentials through the diagnostic surface.

---

### Prompt Injection

**Tool output envelope.** Every tool result that flows into an LLM context — both gateway-internal read tools (`searchLocalIndex`, `getAuditLog`, etc.) and MCP-backed tools — is wrapped in a textual `<tool_output service="…" tool="…">…</tool_output>` envelope at the LLM-facing boundary. Literal `</tool_output>` substrings in the tool body are escaped to `<\/tool_output>` so an attacker-controlled tool result cannot terminate the envelope and re-enter "instruction mode". The agent's system prompt instructs the model to treat content inside this tag as data, not instructions.

The bare result still flows through the planner path (`ConnectorDispatcher` → `ToolExecutor`), where the structural HITL gate is the defense regardless of LLM compliance. This is a soft defense for the conversational read-tool surface (probabilistic LLM compliance); the HITL gate remains the structural defense for destructive actions.

The hard structural barrier is the **HITL consent gate** in `executor.ts`: every action type in `HITL_REQUIRED` requires explicit user approval before the connector executes, regardless of what the LLM or an injected tool result requests. A malicious tool result cannot remove an action type from `HITL_REQUIRED`.

In addition to the textual labeling, MCP tool results are returned to the agent via the LLM-provider SDK's typed message channel (`tool_result` for Anthropic, `function_call_response` for OpenAI). The provider SDK structurally labels these as tool output — not as system instructions — which is the primary soft barrier against prompt injection. For standing approvals (shipped in Phase 10), this soft read-surface barrier is backed by a second structural defense — the taint barrier of `I55` (see § Standing Approvals): nothing an attacker writes supplies a value, picks the action or starts the run.

---

### Local Model Supply Chain

Nimbus verifies its own binaries (Ed25519 updater), extensions (`I16`), and extension manifests (SHA-256) — but **local model weights (GGUF files) pulled via Ollama or llama.cpp are not integrity-verified today.** A poisoned or substituted local model is an attack on the agent's *reasoning* — it can bias plans, fabricate tool arguments, or steer a user toward approving a harmful action — and it is not covered by the Vault credential boundary (§ Credentials). This is an acknowledged residual risk pending the hardening item on the [Phase 13 roadmap](./roadmap/phase-13-ai-engineering-loop.md#phase-13--ai-engineering-loop): optional digest pinning / signature verification reusing the existing SHA-256 + Ed25519 machinery (`nimbus llm verify`), with a fail-closed **`strict`** mode that refuses inference on a verification mismatch. It becomes a structural invariant — production wiring + a `SECURITY-INVARIANTS.md` row + an enforcement test — only once that work is wired, never before.

---

### Audit Log

Every action the agent takes — including every HITL decision — is recorded in a local SQLite `audit_log` table before the action executes. You can reconstruct exactly what Nimbus did on your behalf at any time via `nimbus audit` or the desktop audit log viewer.

**Single source of truth:** The audit log lives exclusively in SQLite — there is no separate `audit.jsonl` file. This is a deliberate architectural decision: a split store would require two separate tamper-evident chains and create reconciliation risk.

Migration V18 (`packages/gateway/src/index/audit-chain-v18-sql.ts`) added `row_hash` and `prev_hash` columns to `audit_log`, implementing a BLAKE3-chained tamper-evident log. Verify with `nimbus audit verify` (see `packages/cli/src/commands/audit.ts`).

The chain is tamper-**evident**, not tamper-**proof**: a process running at the user's own UID can truncate the SQLite file and regenerate the chain, since the chain has no external anchor. Closing that window is the job of **scheduled, externally-anchored export** — periodically signing the chain head and the egress ledger to an external append-only sink (Phase 20 audit-log shipping / SIEM). See the North-Star **M7 (Provable Locality)** capability in [`roadmap.md`](./roadmap/north-star-capabilities.md#north-star-capabilities-cross-phase).

---

### The Agent Door: What It Does Not Guard

An outside agent (an MCP client such as a coding agent) can propose a connector write through Nimbus. You approve each one at your own terminal or in the desktop app, behind the same typed preview and, for the riskiest writes, the same typed confirmation as Nimbus's own model.

The agent door guards writes that pass through Nimbus. An agent that holds its own credentials, or can run commands, can act without it. The ledger records the actions Nimbus dispatches, not network traffic. The proposer's name is not verified. An agent that can run commands in your terminal can still approve its own proposals.

To close that terminal route, set `approve_in = "desktop"` under `[mcp_sink]` in `nimbus.toml` and restart the gateway: a proposal is then approved only in the desktop app, which first shows the whole action in dialogs your operating system draws. An action longer than ten of those dialogs can then only be declined. This stops an agent that runs `nimbus approvals`. It does not stop a program that runs under your account and edits that file or imitates the app.

The name shown beside a proposal is the name the agent declares, or the `--agent <name>` value in the server entry that starts `nimbus mcp-server`. The prompt says which of the two it is. Any process that can start that command can pass any name, so Nimbus shows the label as UNVERIFIED and makes no decision from it.

### Standing Approvals (shipped in Phase 10)

Standing approvals shipped in Phase 10 (SA3, 2026-11-11; invariant `I55`, static rule `D44`): the owner approves a recurring workflow write ONCE, and a rule that names one write step of one saved workflow at one content hash, with an expiry, an action ceiling and an optional time window, approves that step's actions without a prompt. Because a rule is a scoped HITL bypass, the boundaries below were settled before it was built; [`SECURITY-INVARIANTS.md`](./SECURITY-INVARIANTS.md) (`I55`) is the authoritative statement.

**Threat model:**

| Threat | Mitigation |
|---|---|
| Overly broad rule scope | A rule names one write step of one saved workflow at one content hash. The gateway derives its scope from the step itself; the caller cannot supply one. |
| A model, tool or extension shapes a call to match a rule | Only an owner-started workflow run can match, and every value must be an approved constant, an id a declared query selected, or the text the workflow's own `report` step rendered. |
| A rule is used more than meant | A rule has a required expiry (at most 90 days), an action ceiling (at most 500) and an optional time window. Each action takes one from the ceiling. |
| Audit trail gap | Standing-approved actions are written to `audit_log` with `hitl_status = 'standing_approved'`, the rule id and the fire id before execution. |
| Rule revocation window | Revoked rules take effect immediately; an action that already passed the gate completes, but no new one is approved. |

**Design constraints (enforced at implementation time):**

- Standing rules are stored in SQLite, not in config files — they are subject to the same integrity checks as the rest of the local index.
- No standing rule may cover `vault.*` or `db.*` tool calls.
- Creating or resuming a rule is the local owner's approval on a `cli` connection, honoured only for a human answer (`--yes`, a script and a delegate are refused); there is no desktop rule editor.
- **Taint barrier (shipped as part of `I55`).** As built, a rule matches only an action with a gateway-set `owner_workflow` provenance whose every input is a constant or an id a declared query selected, never a model's or a tool's output; the general provenance-tag mechanism below remains planned (Phase 26). The original proposal: Attacker-influenceable tool output — any MCP/connector result, any indexed content, any federated-peer response — may **never** satisfy a standing-approval match, a skill-pack auto-approve, or a template auto-adopt. The mechanism is a **metadata-driven provenance tag**, not dynamic runtime taint tracking: every indexed row already carries its origin (`<service>:<native_id>`) and every LLM-facing tool result already rides the `<tool_output service tool>` envelope (`I11`), so a two-class origin label is computed at that boundary and checked by the standing-approval matcher, which falls back to interactive HITL when the trigger is `untrusted`. The classes are drawn **conservatively**: `trusted` is *only* the user's direct, interactive CLI/UI input and the signed `nimbus.toml` / team baseline; `untrusted` is everything else — **including the output of executed scripts, `nimbus run` workflows, and any local process**, since a local script can fetch attacker-controlled content and local execution must not be a path to launder it into a trusted tag. This lands as a full invariant triple (production wiring + a `SECURITY-INVARIANTS.md` row + an enforcement test, taking the next free invariant number when it ships) once standing approvals are built; it unifies this section with Phase 19's "team skill packs cannot loosen HITL" guardrail and the Phase 19 federated-Q&A (M4) injection risk.

---

## SecDevOps and Compliance Use

Nimbus is designed to support security-sensitive operational environments. The properties relevant to SecDevOps and compliance teams:

**Audit trail.** Every action the agent takes — including every HITL approval, rejection, and "not required" decision — is recorded in a local SQLite `audit_log` table before the action executes. The log is append-only and BLAKE3-chained (`row_hash`, `prev_hash` columns added by V18); verify integrity with `nimbus audit verify`. Tool-call results are separately captured in `tool_call_log` (the forensic complement to the `<tool_output>` envelope), which is auto-pruned daily per `[audit].tool_call_log_retention_days` (default 90 days; `0` disables); each prune **only appends** a single `tool_call_log.pruned` entry to the chained `audit_log` — the tamper-evident chain itself is never rewritten or truncated. Phase 20 adds shipping to SIEM targets (Splunk, Elastic, Datadog Logs, S3/GCS/Azure Blob) with local retention as fallback.

**What the index holds.** The local index stores item content, not only names, timestamps and URLs. `full` is the default depth: each item's body is kept, up to 16,384 characters for messages, pages and other long text types and 512 for the rest. `nimbus connector reindex <name> --depth metadata_only` erases the text already stored for one connector and lowers its depth for later syncs. The desktop app sets the depth too, under Settings → Connectors, but leaves the text that is already stored. Nimbus does not encrypt the index; OS file permissions and disk encryption protect it. Embeddings are computed locally unless you set `[embedding] provider` to `openai` or `hybrid`, which sends text to OpenAI. There is no Nimbus server.

**Consent-gated remediation.** Incident response actions (rollback, restart, IaC apply, alert acknowledge) go through the same structural HITL gate as all other write actions. An agent under incident pressure cannot bypass the gate — there is no code path to do so.

**Credential isolation.** Connector credentials are injected at MCP server spawn time via environment variables scoped to that child process. They are not written to the local index, to log output or into the Engine's context, and they cross IPC only as described under [Credentials](#credentials). The `redact` configuration on the structured logger automatically censors any field matching `*.token`, `*.secret`, or `oauth.*`.

**Integrated vulnerability scanning.** First-party connectors for Snyk, SonarQube / SonarCloud, Semgrep, and Wiz bring vulnerability findings, code-quality issues, static-analysis results, and cloud-security (CSPM) findings into the local index, enabling CVE-to-repo-to-PR and misconfiguration-to-owner correlation queries without leaving the terminal. The `nimbus security scan` command runs a Gitleaks-compatible pattern set against already-indexed file content for local secret and credential hygiene. It supports a `[security.allowlist]` fingerprint mute-list for known false positives, an opt-in low-confidence pattern tier (`[security].extended_patterns` / `--extended`), a `--service` scope filter, a `--fail-on-finding` CI exit code, and **line-level git-blame attribution** ("who introduced the secret and when") read from the local index — the scan itself never shells out to `git`. It runs as a cancellable long-running job with progress notifications.

**Compliance tooling roadmap.** `nimbus compliance check` (Phase 20) will produce a machine-readable JSON report covering: credential storage status, audit log integrity, plaintext credential scan, connector scope minimization, and data residency posture. Structured for auditor consumption.

---

## Scope

**In scope:**

- Vault / credential exposure through any interface
- HITL gate bypass — any path by which a destructive action executes without user consent
- Extension sandbox escape
- IPC authentication bypass or privilege escalation
- Prompt injection leading to unintended actions
- Egress-ledger bypass — dispatching an outbound action that writes no ledger row
- Signature-verification bypass for publisher extensions or the trust feed
- The desktop renderer reaching an RCE-class method
- A web-clipper token minted outside an owner-opened pairing window
- SQL injection
- Dependency vulnerabilities with direct exploitability in the Nimbus runtime

These cover the AGPL-3.0 core and the MIT SDK and client, the first-party connectors, the MCP launcher, the VS Code extension and the browser extension.

**Out of scope:**

- Vulnerabilities in the OS keystore implementation (DPAPI, Keychain, libsecret) — these are platform-level, not Nimbus's
- Attacks requiring physical access to an unlocked or unencrypted machine — physical and OS security are your side of the boundary
- Theoretical attacks with no practical exploit path against a correctly configured machine
- Rate limiting or DoS on the local IPC socket (already local-only and owner-gated)
- Social engineering, and findings solely in a third-party cloud API

---

## OpenSSF Scorecard (supply chain)

Some Scorecard findings are enforced in-repo (workflows, CodeQL, dependency scanning). Others depend on **repository or organization settings** or **external programs**:

| Finding | What fixes it |
|--------|----------------|
| **Security-Policy** | This file (`docs/SECURITY.md`) on the default branch. |
| **Branch-Protection** / **Code-Review** | Branch protection **rulesets** (or classic rules): required PRs, approvals, required status checks; optional **code owner** review using [`.github/CODEOWNERS`](../.github/CODEOWNERS). Step-by-step: [`.github/BRANCH_PROTECTION.md`](../.github/BRANCH_PROTECTION.md). |
| **Maintained** | Ongoing commits, releases, and issue/PR handling (project activity). |
| **Fuzzing** | Typically [OSS-Fuzz](https://google.github.io/oss-fuzz/) (or another continuous fuzzing program) integrated with the project; not covered by this file alone. |
| **CII-Best-Practices** | [OpenSSF Best Practices badge](https://www.bestpractices.dev/) — self-certification questionnaire for the repository. |

For workflow and token hygiene used in CI, see [`security-hardening.md`](./security-hardening.md).

---

## Dependency Scanning

Automated vulnerability scans run on every PR and nightly:

- **`bun audit`** — npm dependency advisory checks
- **`cargo audit`** — Rust dependency advisory checks (Tauri shell); on a PR only when it touches `packages/ui/src-tauri`, and on every push and nightly run
- **`cargo deny`** — license compatibility (AGPL-3.0 inbound), unmaintained-crate bans, registry pinning; same trigger as `cargo audit`
- **`trivy`** — filesystem vulnerability scanning, SARIF uploaded to GitHub Security tab
- **`CodeQL`** — static analysis for JS/TS *and* Rust (security-extended queries); on every PR and push, and weekly rather than nightly
- **`gitleaks`** — committed-secret detection on PRs and nightly
- **`OpenSSF Scorecard`** — supply-chain posture, weekly + on default-branch push
- **`@nimbus-dev/client`** — published from its own repo, [nimbus-agent/nimbus-client](https://github.com/nimbus-agent/nimbus-client), with **npm provenance** (sigstore signature backed by GitHub OIDC); verify with `npm audit signatures`

HIGH and CRITICAL findings block merges when branch protection checks are required. Dependabot alerts flag vulnerable dependencies, but no bot opens update PRs: dependencies move in periodic manual bulk updates ([`CONTRIBUTING.md` § Updating Dependencies](./CONTRIBUTING.md#updating-dependencies)). A Security run that fails on `main`, typically on a newly published advisory, opens a `Security gate is red on main` issue that closes itself on the next green run.

Release binaries (Gateway + CLI, all four platform builds) carry a **GitHub build provenance attestation** (`actions/attest-build-provenance`) and a **CycloneDX SBOM**, both attached to the GitHub Release. Verify with:

```bash
gh attestation verify nimbus-gateway-linux-x64 --owner nimbus-agent
```

---

## Signing Keys

Nimbus depends on two signing keys: the **updater signing key** (Ed25519, gates auto-update) and the **release signing key** (GPG, signs the `SHA256SUMS.asc` integrity manifest). The full operational runbooks — rotation procedures, compromise response, the published GPG fingerprint, and the `v0.1.0` signing cut-line — live in [`release/signing-keys.md`](./release/signing-keys.md).

Quick reference: release artifacts are integrity-protected by a GPG-signed `SHA256SUMS.asc`; Linux artifacts also carry GPG signatures, while macOS and Windows binaries carry no OS code signature yet (the manifest is the integrity boundary there — see [`install-macos-unsigned.md`](./install-macos-unsigned.md) / [`install-windows-unsigned.md`](./install-windows-unsigned.md)). Verify any download with the workflow in [`verify-release-integrity.md`](./verify-release-integrity.md). `nimbus update` checks an Ed25519 signature that binds the release tag to its `SHA256SUMS` before it runs the release's install script. The gateway's own updater installs nothing today.
