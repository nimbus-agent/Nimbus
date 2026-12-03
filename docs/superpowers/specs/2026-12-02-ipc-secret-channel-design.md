# Proven local channel for secrets over IPC — design

**Status:** draft for owner approval · **Date:** 2026-12-02 · **Branch:** `dev/asaf/ipc-secrets-design`
**Origin:** owner ruling 2026-12-01 (memory `connector-auth-plaintext-ipc-deferred`): after Phase 8, redesign how secrets cross the local IPC once, across every connector, not per PR.

## 1. Intent

Today `nimbus connector auth <service> --token …` (and six other methods, §4) sends the secret as a plain JSON-RPC field from the CLI or the desktop app to the gateway over the local socket (Unix) or named pipe (Windows). The gateway probes it and writes the Vault. Non-negotiable 3 says "never in logs/IPC/config", so the code and the rule disagree, and every connector PR gets flagged.

**Owner's threat (2026-12-02):** another program on the machine reading the token as it passes. Owner's bar: meet the best security standards, even if it is more than the risk strictly needs.

**What that threat really is here.** Passive sniffing of a same-machine socket or pipe needs debugger/admin rights, which also read the Vault; it is not the practical attack. Impersonation is:

- **Windows:** the gateway listens on the fixed, well-known name `\\.\pipe\nimbus-gateway`, created with Bun/libuv's default security descriptor. When the gateway is not running, any process — including one running as another user on the same PC — can create that pipe first. The CLI never checks who answers, so the next `nimbus connector auth` hands the token to the impostor.
- **Linux:** with no `XDG_RUNTIME_DIR`, the socket falls back to the shared `os.tmpdir()` (`/tmp/nimbus-gateway.sock`); another user can create it first. The 0600 `chmod` is best-effort and happens after `listen`.
- **macOS:** `$TMPDIR` is normally per-user (0700), so the socket location is usually private, but it falls back to the shared `/tmp` when `TMPDIR` is unset (`platform/paths.ts`); the client checks nothing either way.

## 2. Goals, non-goals, anti-goals

**Goals**
1. A client that is about to send or receive a secret first proves the other end is the real gateway of the same user, and refuses to send the secret if it cannot.
2. The gateway refuses every secret-carrying method on a connection that has not proven it belongs to the same user (mutual).
3. One mechanism on Windows, macOS and Linux, in TypeScript (gateway, CLI) and Rust (desktop bridge), with no native OS calls in the clients. The gateway alone makes one Windows native call, to protect the key file (§5.1).
4. Non-negotiable 3 is reworded so the rule states exactly what is allowed, and the rule is enforced by a new invariant (I62) under the triple rule.
5. Close the shared-`/tmp` socket fallback on Linux.

**Non-goals**
- Defending against a process running as the **same user** or as an administrator/root: it can read the key file, the Vault and process memory. Every comparable tool (ssh-agent, 1Password CLI, gh) draws the same line.
- Encrypting IPC traffic (owner chose approach A over B on 2026-12-02).
- Clients writing the Vault themselves (owner rejected approach C).
- Authenticating non-secret methods. Other clients (VS Code extension, MCP launcher, `@nimbus-dev/client` users) keep working unchanged.
- The LAN server (it has its own Noise sessions, I56, and its denylist already refuses these methods; §4 requires a test of that, nothing more).

**Anti-goals** (a failure even if it "works")
- A secret sent before the server is verified (the check must happen before the secret is written to the socket, not after).
- A proof that can be replayed onto another connection, or a proven state that survives the connection.
- A key, nonce, proof or secret appearing in a log line, error message, audit row, egress row or crash text.
- A silent fallback: if the key file is missing or unreadable, the secret is **not** sent and the user gets a clear message, never a downgrade to the old unproven path.
- A list of secret methods that drifts: a new method carrying a secret must be caught by a test, not by review.

## 3. Approaches (decided)

Considered on 2026-12-02; the owner picked **A** and, within it, mechanism **1**.

| | Approach | Trade-off | Outcome |
|---|---|---|---|
| A | Authenticate the channel; reword the rule | Closes impersonation for all secret paths at once; matches established tools | **Picked** |
| B | A + encrypt the secret field to a gateway public key | Literal compliance with "never in IPC", but needs the same authentication to be safe; more code in two languages | Rejected |
| C | Client writes the Vault itself | Breaks the single Vault writer; CLI cannot import gateway Vault code; Rust keychain code needed | Rejected |

Mechanism within A:

| | Mechanism | Trade-off | Outcome |
|---|---|---|---|
| 1 | Key-file handshake: per-start random key in an owner-only file; challenge–response both ways | Same code on every OS; rests on file permissions, which the gateway checks | **Picked** |
| 2 | OS identity checks (Windows pipe server PID → token SID via FFI; POSIX dir ownership) | No shared file, but two native implementations per OS, hard to test on CI, and proves only "same user", not "the gateway" | Rejected |

## 4. Scope: the secret-carrying methods

A method is secret-carrying if a secret travels in its params **or** its result. Found by a sweep of `packages/gateway/src/ipc/` on 2026-12-02:

| Method | Secret | Today's callers |
|---|---|---|
| `connector.auth` | params: PAT / API key / client secret / private key / refresh token | CLI `connector auth`, desktop onboarding (renderer-allowed, I7) |
| `vault.set` | params: `value` | CLI |
| `vault.get` | **result**: the value | CLI |
| `extension.credentialSet` | params: `value` | CLI |
| `toolgen.credentialSet` | params: `binding.token` / `value` / `password` | CLI |
| `toolgen.create` | params: `credentials[].token` | CLI |
| `scim.setToken` | params: `token` | CLI |
| `teamvault.put` | params: the team secret | CLI |
| `clip.pair` | **result**: the one-time pairing code that mints a clipper token | CLI |
| `lan.openPairingWindow` | **result**: the one-time LAN pairing code (`ipc/server/dispatchers/local-surface-rpcs.ts`) | CLI |

*Builder check 2026-12-02 (my call):* the sweep above read params; the builder also sweeps **results** for bearer-like values (HTTP token minting, `llm.*` keys, OAuth flows inside `connector.auth`) and adds every one found; the dispatchers that receive the Vault (`dispatchDataRpc`, `dispatchWorkflowImportRpc`, `dispatchRegistryRpc`, `dispatchCostRpc`, `dispatchIndexReembedRpc`) are swept explicitly. Of `teamvault.*`, only `put` carries a secret. Each entry's LAN refusal is confirmed, `connector.auth` included, before §5.3 relies on it.

The list lives in one exported constant in the gateway (`SECRET_IPC_METHODS`). **Drift guard (required):** a test that derives, rather than is told — it scans the IPC handler sources for reads of secret-shaped param names (`token`, `apiKey`, `apiToken`, `personalAccessToken`, `clientSecret`, `privateKey`, `refreshToken`, `password`, `value` in a credential context, …) and fails when a method that reads one is neither in `SECRET_IPC_METHODS` nor in a short, commented exemption list (e.g. `db.setMeta`'s `value` is not a secret). It must cover results too (a params scan cannot see `vault.get`'s or `clip.pair`'s secret): result-borne secrets are returned through a typed marker (e.g. a `SecretResult` wrapper) that the guard can find. The builder settles the exact derivation; the property is that adding a secret method without listing it fails CI.

## 5. Design

### 5.1 The key file

- At every gateway start, before the IPC listener accepts connections, the gateway generates 32 random bytes (`crypto.getRandomValues`) and writes them, hex-encoded, to `<dataDir>/ipc-proof-<id>.key`, where `<id>` is the first 16 hex characters of SHA-256 of the socket path the gateway listens on. Keying by socket (my call, builder check) means two gateways on one data dir (tests, CI, a socket override) never rotate each other's key, and a client reads the key for the socket it actually dials. Demo mode's derived paths (I41) apply to both sides. A new key per start: a key from a dead gateway is worthless.
- **Write:** to a temp file in the same directory with a random suffix, created exclusively (`O_EXCL` / `"wx"`, `CREATE_NEW` on Windows), with mode `0o600` on POSIX (passed at creation, not chmod-ed after), then renamed over the old file. On Windows a rename that fails with a sharing violation (a client reading the old file) is retried a few times with a short backoff; if it still fails, proof is unavailable for this run. The key file is written **before** the IPC listener starts. On Windows (owner decision 2026-12-02) the gateway sets an explicit, protected DACL on the file that grants access to the gateway's own user SID only (inheritance removed), through new `advapi32`/`kernel32` bindings via `bun:ffi` in the gateway's Windows PAL (the Vault already uses `bun:ffi` for `crypt32`/`kernel32` in `vault/win32.ts`; `advapi32` is new). The temp file is **born protected**: it is created with `CreateFileW` and a `SECURITY_ATTRIBUTES` carrying the owner-only DACL, with `CREATE_NEW`, so there is no window with inherited ACLs and no by-path ACL change. SYSTEM and Administrators are not granted, but they can take ownership; they are out of scope (§2).
- **Check:** after writing, on POSIX the gateway `lstat`s the file and its directory: the file is a regular file owned by the gateway's uid with mode `0600`, and the directory is owned by that uid and not group- or other-writable. POSIX checks mask the type bits (`mode & 0o777 === 0o600`) and require `isFile()` and not a symlink. If the gateway's own `dataDir` is owned by its uid but group- or other-writable (a `umask 002` distro), the gateway tightens it to `0700` and logs that it did; owned by anyone else, it is a failure. Ancestors of `dataDir` are not checked (stated bound). On Windows it reads the file's security descriptor back and checks: owner SID is its own; the DACL is protected; it has exactly one ACE, an allow ACE for its own SID; there are no deny ACEs. A volume without ACL support fails the check. If the check fails, the gateway deletes the key file it just wrote and still starts, but **proof is unavailable**: every secret method is refused with a message naming the path and the fix. It never falls back to unproven.
- **On stop:** the gateway closes the listener and its connections first, then deletes the file (best effort); a stale file is harmless because the next start replaces it.
- **Key id on Windows:** pipe names are case-insensitive, so the socket path is lower-cased before hashing on Windows.
- The key is held in gateway memory only for proof checks; it is never logged, never returned over IPC, never put in an error.

### 5.2 The handshake (per connection)

Two round trips on the connection that will carry the secret, using HMAC-SHA256 with domain-separated labels:

1. Client → `session.prove { clientNonce }` (32 random bytes, hex).
2. Gateway → `{ serverNonce, serverProof }` where `serverProof = HMAC(key, "nimbus-ipc-v1/server" ‖ 0x00 ‖ clientNonce ‖ serverNonce)`.
3. Client verifies `serverProof` (constant-time). **On mismatch it closes the connection and sends nothing further** — this is the anti-impersonation check, and it happens before any secret is written.
4. Client → `session.proveClient { clientProof }` where `clientProof = HMAC(key, "nimbus-ipc-v1/client" ‖ 0x00 ‖ clientNonce ‖ serverNonce)` — the same byte order as the server proof (see Encodings below; the shared test vectors pin it).
5. Gateway verifies (constant-time, I10) and marks **this connection id** proven. Returns `{ proven: true }`.

**Encodings (exact, so TypeScript and Rust agree):**
- The key file holds exactly 64 lowercase hex characters and nothing else (no newline); anything else is an unreadable key. `key` in the HMAC is the **32 decoded bytes**.
- Each nonce is 32 random bytes, sent on the wire as exactly 64 lowercase hex characters; the gateway rejects any other shape before computing anything.
- HMAC input is raw bytes: `UTF-8(label) ‖ 0x00 ‖ clientNonce (32 bytes) ‖ serverNonce (32 bytes)`, with label `nimbus-ipc-v1/server` or `nimbus-ipc-v1/client`. All parts after the label are fixed length, so the concatenation is unambiguous. Proofs travel as 64 lowercase hex characters and are compared constant-time on raw bytes.

**Per-connection state (gateway):** `none → challenged → proven`, or `→ failed`.
- `session.prove` is accepted only in `none`; it stores both nonces and moves to `challenged`.
- `session.proveClient` is accepted only in `challenged`. A correct proof moves to `proven`; a wrong one moves to `failed`. The challenge is single-use: one attempt per `serverNonce`.
- In any other state either call is refused and the connection moves to `failed`. `failed` is final for that connection; a client must open a new connection to try again.
- Each transition reads and writes the state synchronously (no `await` between them), so concurrent requests on one connection cannot interleave a transition. The gate (§5.3) reads the state at dispatch time.
- The handlers sit in `dispatchMethod` beside `session.declareKind` (`ipc/server/server.ts`), after the demo refusal, as `declareKind` does.

**Client rules (CLI and bridge alike):**
- The secret method is written to the socket only after `session.proveClient` has **resolved**. No pipelining: the client awaits both steps.
- Proving is single-flight per connection: concurrent secret calls await the same proof promise, never start a second `session.prove`.
- A reconnect clears the proven flag. The key file is re-read from disk for every proof; it is never cached across connections. An in-flight secret call is never replayed automatically onto a new connection.
- **Enforcement point, not opt-in:** in the CLI, the guard lives in a wrapper around `IPCClient.call` that every command uses. Any method in the CLI's copy of `SECRET_IPC_METHODS` is held until the connection is proven, so a command that forgets the helper cannot leak. A parity test holds the CLI's list equal to the gateway's constant. The bridge already intercepts by method name and applies the same list.
- **Rotation vs impostor:** if `serverProof` fails, the client closes the connection and re-reads the key file once. A changed key means the gateway restarted under the proof: the client reports a restart ("try again") and sends nothing. An unchanged key reports an impostor. (Amended 2026-12-03 to what the CLI, the desktop bridge and `@nimbus-dev/client` all ship: an automatic retry would prove against a key the gateway may already have rotated again, and the caller's retry costs one step.)

Properties: the server answers before the client reveals anything; nonces from both sides prevent replay; distinct labels stop reflecting one side's proof as the other's; the proven state is keyed by the gateway's own connection id (like `ClientKindStore`, `ipc/server/client-kind.ts`) and forgotten on disconnect; a second `session.prove` on a proven connection is refused. `session.prove`/`session.proveClient` are handled in `server.ts` beside `session.declareKind`, before normal dispatch.

### 5.3 The gate (gateway, new invariant I62)

In the IPC dispatch path, before routing: if `method ∈ SECRET_IPC_METHODS` and the connection is not proven, refuse with a fixed error (`ERR_CHANNEL_UNPROVEN`, no echo of params). This is the production wiring site for **I62: a secret-carrying IPC method runs only on a connection that completed the key-file proof**. Triple rule: wiring, `docs/SECURITY-INVARIANTS.md` entry, enforcement test in `security-invariants/`, same commit. LAN and HTTP are untouched (they never route these methods; the test asserts the LAN refusal of every `SECRET_IPC_METHODS` entry).

### 5.4 Clients

- **CLI:** a helper (`withProvenGateway`) used by every command that calls a secret method (`connector/auth.ts`, the `auth-appliers-*` files, `init.ts`, `init-role.ts`, `start.ts`, `extension-post-install.ts`, `vault.ts`, `admin.ts` and the rest the sweep finds). `IPCClient` keeps one connection and exposes `call()`, so the helper proves on that same client instance, lazily before its first secret call, and again after any reconnect. It reads the key file from the CLI's own `dataDir` (`packages/cli/src/paths.ts`, demo-aware), and only then sends the secret method. Missing key file → "the gateway is not running, or it could not prove itself; start it with `nimbus start`" (exact copy is the builder's). Server proof mismatch → "something other than your Nimbus gateway is answering on <socket path>; the token was not sent". The handshake lives in the CLI, so no `@nimbus-dev/client` release is needed (builder may later upstream it).
- **Desktop bridge (Rust, `ui/src-tauri/src/gateway_bridge.rs`):** proves lazily, on the first secret method the renderer sends on a connection, and again on every reconnect (`connect_and_run` already loops; a gateway restart rotates the key). This avoids a race with a gateway that has not yet written its key. If the proof fails, the bridge does not forward the call and answers the renderer with a JSON-RPC error with a fixed code and message, which the existing onboarding forms (`Connect.tsx`, `AtlassianForm.tsx`) already display. No new notification and no new renderer method (I7) (my call, builder check). The Rust side needs the dataDir path (same derivation as the gateway) and HMAC-SHA256 (`hmac` + `sha2` crates; must pass `cargo deny`).
- **Desktop socket path bug (fixed in the same slice):** on Linux/macOS the bridge connects to `~/.local/share/nimbus/nimbus.sock` unless its own `NIMBUS_SOCKET` variable is set (the gateway and CLI honour `NIMBUS_GATEWAY_SOCKET`; the bridge will honour that too and keep `NIMBUS_SOCKET` as an alias), but the gateway listens on `$XDG_RUNTIME_DIR` / `$TMPDIR` `nimbus-gateway.sock`. The bridge must use the gateway's derivation (including the new private dir, §5.5).

### 5.5 Socket-location hardening

- **macOS fallback:** when `TMPDIR` is unset the socket falls back to `/tmp`; it gets the same private-directory treatment as Linux below.
- **Linux fallback:** when `XDG_RUNTIME_DIR` is unset, use `<tmpdir>/nimbus-<uid>/nimbus-gateway.sock`, creating the directory with mode `0700` and refusing to listen (gateway) or connect (clients) if it exists but is not a directory owned by the uid with mode `0700` or is a symlink. Gateway, CLI and bridge share the derivation (gateway `platform/paths.ts`, CLI `paths.ts`, Rust bridge).
- **Pre-created fallback directory:** another local user can create `<tmpdir>/nimbus-<uid>` first. The gateway then refuses to start the IPC listener with a message telling the user to set `XDG_RUNTIME_DIR` (or `TMPDIR`). That is a denial of service, not a leak, and is accepted as a stated bound.
- **Empty variables:** an exported but empty `TMPDIR` or `XDG_RUNTIME_DIR` is treated as unset (today `??` keeps the empty string and yields a relative socket path), in the gateway, the CLI and the bridge.
- **POSIX listen:** the socket file is created inside a private directory in every default case (`XDG_RUNTIME_DIR` 0700, macOS per-user `TMPDIR`, the new fallback), so the post-listen `chmod` race no longer matters; the `chmod` stays as belt and braces.
- **Windows pipe:** the name stays; the handshake is what protects secrets. Squatting of **non-secret** methods (an impostor feeding the CLI false data) remains a stated bound; recorded in the roadmap.

### 5.6 The rule

Proposed wording of non-negotiable 3 (CLAUDE.md, GEMINI.md, and wherever it is restated):

> 3. **No plaintext credentials** — Vault only (Windows DPAPI / macOS Keychain / Linux libsecret); never in logs or config. A secret crosses IPC only on a local connection that has completed the gateway's key-file proof (I62), and only to or from the gateway, the only Vault writer.

**The owner approves this wording** when approving this doc.

## 6. Constraints

- Non-negotiables 1–7 (this design amends 3's wording only as above); Bun 1.4+; TypeScript strict, no `any`; new files < 500 lines; baselined files never grow (`platform/assemble.ts`, `sync/scheduler.ts`).
- Platform equality: the handshake, gate and key file are tested on all three CI legs.
- I10 constant-time compares for both proofs; I7 renderer allowlist unchanged (no new renderer method: the bridge calls `session.prove*` itself, the renderer never does).
- No secret, key, nonce or proof in any log, error, audit or egress text (the existing Vault tests' "no secret escapes" pattern extends to the handshake).
- Compatibility: CLI, desktop and gateway ship in one release, so they move together. **Checked 2026-12-02:** `@nimbus-dev/client` 0.19.0 exposes a public `connectorAuth()` (`nimbus-client.js`, `ipc.call("connector.auth")`); nimbus-vscode, nimbus-mcp and nimbus-web-clipper call none of the secret methods. So nimbus-client needs a release that proves inside `connectorAuth()` before the gate is enforced, and an SDK user on an older client will be refused once it is (owner decision, §10).

## 7. Testing (what must be proven)

1. **Impostor test (the headline):** a fake server on the socket path with the wrong key (and one with no key file). `nimbus connector auth … --token X` exits non-zero, and the bytes the fake server received **do not contain X**.
2. Gate: each `SECRET_IPC_METHODS` entry on an unproven connection is refused; on a proven connection it reaches its handler; proof does not carry over to a new connection; a replayed `clientProof` from another connection fails.
3. Key file: mode/ownership checks on POSIX (wrong mode → proof unavailable, secret methods refused, other methods fine); new key per start; deleted on stop.
4. Drift guard (§4).
5. LAN refuses every `SECRET_IPC_METHODS` entry.
6. Bridge (Rust unit tests): handshake against a test server; a failed proof blocks `connector.auth` forwarding; socket path derivation matches the gateway's.
7. No-leak: the key, nonces and proofs never appear in captured logs during the tests above.
8. Handshake state machine: `proveClient` without `prove`, a second `proveClient` after a wrong proof, malformed nonces (empty, short, uppercase, non-hex), and concurrent `prove` calls on one connection are each refused and leave the connection `failed`; a pipelined `prove` + secret call from a test client is refused by the gate.
9. Rotation: a client holding the old key against a restarted gateway succeeds after one re-read; a wrong key on both attempts reports an impostor.
10. Windows: the key file's owner, protected DACL and single allow ACE are asserted on the Windows CI leg; a pre-existing key file being read during the rename does not stop the gateway.
11. Test vectors: one fixed key/nonce/proof vector shared by the TypeScript and Rust tests, so both implementations compute the same bytes.

## 8. Suggested slicing (builder may adjust)

1. **Gateway handshake + key file + CLI proving** (not yet enforced; `session.prove*`, `withProvenGateway`, impostor test).
2. **Desktop bridge proving + socket path fix.**
3. **`@nimbus-dev/client` release** (nimbus-client repo): `connectorAuth()` proves on its connection before sending, with the same handshake. The gateway PR that bumps the pin carries it to the CLI.
4. **Enforcement, breaking:** the I62 gate, the drift guard, the rule rewording, SECURITY-INVARIANTS / architecture / CLAUDE.md / GEMINI.md / CHANGELOG. Titled `feat(gateway)!` so it cuts v12.0.0 (owner decision 2026-12-02). The refusal message for an unproven connection says to upgrade `@nimbus-dev/client`, and the CHANGELOG has an upgrade note.
5. **Socket fallback hardening** (Linux and macOS).

Enforcement lands only after both our clients and the nimbus-client release prove, so no release has a gateway that refuses its own clients.

## 9. Left to the builder

Exact error codes and message copy; file/module placement (respecting split-privacy and file-size rules); the drift guard's derivation; whether the bridge proves lazily or at connect (at connect is the default above); test file locations; whether `session.prove*` gets IPC catalogue entries in `docs/architecture.md` (it must, per `audit:status-drift`, if the catalogue lists session methods).

## 10. Owner decisions (2026-12-02)

1. **Windows key-file protection:** an explicit owner-only DACL, set and verified by the gateway (§5.1), not the inherited profile ACL.
2. **Old SDK clients:** release nimbus-client with the handshake first, then enforce in a breaking gateway release (v12.0.0) with a clear upgrade error (§8).
3. **Rule wording (§5.6):** approved with this document.
