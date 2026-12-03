# IPC Secrets S2 — Desktop Bridge Proving Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The Tauri desktop bridge proves the gateway (the S1 handshake) before it forwards any secret-carrying method, and it connects to the socket the gateway actually listens on.

**Architecture:** Two new Rust modules beside `gateway_bridge.rs`: `gateway_endpoint.rs` resolves the gateway's socket path and its data directory, and from them the key-file path (pure functions over an injected environment), and `ipc_proof.rs` holds the crypto, the key-file read and the two-step proof over an abstract request function. `gateway_bridge.rs` gains a per-connection generation, a single-flight proof lock and the hold on `SECRET_IPC_METHODS` in `rpc_call`; the frame plumbing it already has carries the proof requests.

**Tech Stack:** Rust (Tauri 2, tokio, interprocess), crates `hmac 0.12` + `sha2 0.10` (already in the lock at 0.10.9) + `getrandom 0.3` (already in the lock) + `hex 0.4` (already in the lock); Bun for the cross-language parity test.

**Spec:** `docs/superpowers/specs/2026-12-02-ipc-secret-channel-design.md` (this branch), §5.2 (bridge bullet and socket-path bug), §5.3, §9 slice 2. S1 shipped the gateway side and the CLI client in PR #2291.

## Global Constraints

- The proof bytes are exactly S1's: HMAC-SHA256 over `UTF-8(label) ‖ 0x00 ‖ clientNonce(32) ‖ serverNonce(32)`, labels `nimbus-ipc-v1/server` and `nimbus-ipc-v1/client`, nonces and proofs as 64 lowercase hex characters.
- Test vectors (S1, Python-computed): key = bytes 0..31, client nonce = 32..63, server nonce = 64..95 → server proof `48f387e1034272dbbb6114055bd8b62515c11605760bb982a117c52bf9458eb8`, client proof `8411e0574e5107a07a3d61bd88a19d320b21ed1be58a6a10309dfadfcaa72a09`.
- Key-file name: `ipc-proof-<first 16 hex of SHA-256(socketPath)>.key`, the socket path lower-cased first on Windows. Vectors: `/run/user/1000/nimbus-gateway.sock` → `ipc-proof-0eb3b2fc3e3374dc.key`; `\\.\pipe\nimbus-gateway` → `ipc-proof-cc8c33c3b314ce21.key`.
- The key file holds exactly 64 lowercase hex characters and nothing else; anything else is "missing".
- Proof comparison is constant time (I10): `Mac::verify_slice`.
- No new renderer method, no new notification, `ALLOWED_METHODS` unchanged (I7; its count test stays 141). The renderer never calls `session.prove*`.
- Never log or return key bytes, nonces or proofs; error strings are fixed text.
- `cargo deny` and `cargo audit` must pass with the new direct dependencies; no new crate outside the four above.
- New files under 500 lines; `gateway_bridge.rs` must not grow past its file-size baseline if it has one (`bun run audit:file-size`).
- No `unwrap()`/`expect()` on data from the gateway or the filesystem in non-test code.

## Review Focus

1. **A reconnect between proof and send.** The secret must go out on the connection that was proven, never on a newer one. Pinned by Task 3's generation test.
2. **Two secret calls at once.** One handshake per connection, both calls wait for it. Task 3.
3. **A gateway that predates S1 (no key file, or `session.prove` → -32601).** A fixed message that names the restart, and the secret is not sent. Task 2/3.
4. **macOS `TMPDIR` with a trailing slash, Linux `XDG_RUNTIME_DIR` unset, empty variables.** The bridge's socket path must be the gateway's exact string, or the key-file name differs. Task 1 reads `gateway.json` first for that reason, and pins the fallback derivation.
5. **Windows `NIMBUS_GATEWAY_SOCKET` set to a full `\\.\pipe\name` path.** The gateway treats the variable as the full path; today's bridge treats `NIMBUS_SOCKET` as a bare pipe name. Task 1 accepts both.

---

### Task 1: Where the gateway is — `gateway_endpoint.rs`

**Files:**
- Create: `packages/ui/src-tauri/src/gateway_endpoint.rs` (with `#[cfg(test)] mod tests`)
- Modify: `packages/ui/src-tauri/src/lib.rs` (declare the module)
- Modify: `packages/ui/src-tauri/src/gateway_bridge.rs` (`connect_and_run` uses `resolve_endpoint`)

**Interfaces:**
- Produces: `pub enum Os { Windows, MacOs, Linux }`; `pub fn current_os() -> Os`;
  `pub fn data_dir(os: Os, env: &dyn Fn(&str) -> Option<String>, home: Option<&str>) -> Option<PathBuf>`;
  `pub fn default_socket_path(os: Os, env: &dyn Fn(&str) -> Option<String>) -> String`;
  `pub fn socket_override(env: &dyn Fn(&str) -> Option<String>) -> Option<String>`;
  `pub fn state_file_socket(data_dir: &Path) -> Option<String>` (reads `<dataDir>/gateway.json`, field `socketPath`, a non-empty string, else `None`);
  `pub struct Endpoint { pub socket_path: String, pub key_path: Option<PathBuf> }`;
  `pub fn resolve_endpoint(os: Os, env: &dyn Fn(&str) -> Option<String>, home: Option<&str>) -> Endpoint`;
  `pub fn proof_key_file_name(socket_path: &str, os: Os) -> String`.

Rules (each one a test):
- An empty variable is unset, everywhere in this module (spec §5.5, ahead of S5).
- `socket_override`: `NIMBUS_GATEWAY_SOCKET`, else `NIMBUS_SOCKET` (kept as an alias).
- `data_dir`: Windows `%LOCALAPPDATA%\Nimbus\data` (`None` if unset); macOS `<home>/Library/Application Support/Nimbus`; Linux `${XDG_DATA_HOME:-<home>/.local/share}/nimbus`. `None` without a home on POSIX.
- `default_socket_path`: Windows `\\.\pipe\nimbus-gateway`; macOS `join(TMPDIR or "/tmp", "nimbus-gateway.sock")`; Linux `join(XDG_RUNTIME_DIR or TMPDIR or "/tmp", "nimbus-gateway.sock")`. A trailing `/` on the directory never yields `//` (Node's `path.join` normalizes; this must produce the same string).
- `resolve_endpoint`: socket = override, else `state_file_socket(data_dir)`, else default. `key_path = data_dir.join(proof_key_file_name(socket, os))`, `None` when there is no data dir.
- `proof_key_file_name`: the two vectors above.
- Windows connect: a socket path starting with `\\.\pipe\` connects by that full path; a bare name (the old `NIMBUS_SOCKET` form) connects as a namespaced pipe name. POSIX connects by file path. Write one `fn connect_name(socket_path: &str) -> …` used by `connect_and_run`, and resolve the endpoint once per connection attempt (a restarted gateway may rewrite `gateway.json`).

- [ ] **Step 1: Write the failing tests** — one per rule above, with an env map built from `&[(&str, &str)]`; both key-file vectors; `TMPDIR="/var/folders/x/T/"` → `/var/folders/x/T/nimbus-gateway.sock`; `XDG_RUNTIME_DIR=""` falls through to `TMPDIR`; a temp-dir `gateway.json` with `{"pid":1,"socketPath":"/run/user/1000/nimbus-gateway.sock"}` wins over the default; malformed JSON, a missing field and an empty string fall back to the default.
- [ ] **Step 2: Run** `cargo test --manifest-path packages/ui/src-tauri/Cargo.toml gateway_endpoint` — Expected: FAIL (module missing).
- [ ] **Step 3: Implement** the module (SHA-256 via `sha2`, hex via `hex`), wire `connect_and_run` to `resolve_endpoint(current_os(), &|k| std::env::var(k).ok(), home)`.
- [ ] **Step 4: Run** the same command — Expected: PASS; `cargo clippy --all-targets --all-features -- -D warnings` clean.
- [ ] **Step 5: Commit** `fix(ui): the desktop bridge connects to the socket the gateway listens on`.

### Task 2: The proof — `ipc_proof.rs`

**Files:**
- Create: `packages/ui/src-tauri/src/ipc_proof.rs` (with tests)
- Modify: `packages/ui/src-tauri/Cargo.toml` (`hmac = "0.12"`, `sha2 = "0.10"`, `getrandom = "0.3"`, `hex = "0.4"`), `Cargo.lock`
- Modify: `packages/ui/src-tauri/src/lib.rs`

**Interfaces:**
- Consumes: nothing from Task 1 (it takes a key path).
- Produces:
  `pub const SECRET_IPC_METHODS: &[&str]` — the same ten names as the gateway's set, alphabetized;
  `pub fn is_secret_method(m: &str) -> bool`;
  `pub const PROOF_LABEL_SERVER: &str = "nimbus-ipc-v1/server"`, `PROOF_LABEL_CLIENT`;
  `pub fn compute_proof(key: &[u8; 32], label: &str, cn: &[u8; 32], sn: &[u8; 32]) -> [u8; 32]`;
  `pub fn proof_matches(key, label, cn, sn, got: &[u8]) -> bool` (`verify_slice`);
  `pub fn parse_hex32(v: &serde_json::Value) -> Option<[u8; 32]>` (exactly 64 lowercase hex);
  `pub fn read_key_file(path: &Path) -> Option<[u8; 32]>`;
  `#[derive(Debug, PartialEq)] pub enum ProofFailure { KeyMissing, Impostor, Restarted, Refused, Unavailable, Outdated, NoAnswer, ConnectionLost }`;
  `impl ProofFailure { pub fn message(&self) -> &'static str }`;
  `pub async fn prove<F, Fut>(key_path: Option<&Path>, request: F) -> Result<(), ProofFailure> where F: FnMut(&'static str, serde_json::Value) -> Fut, Fut: Future<Output = Result<serde_json::Value, RequestError>>`;
  `pub enum RequestError { Rpc { code: i64, message: String }, Timeout, Closed }`.

Behaviour of `prove`, mirroring the CLI (`packages/cli/src/lib/ipc-proof/proving-ipc-client-impl.ts`):
- Read the key file fresh each call; unreadable/malformed → `KeyMissing`, and nothing is sent.
- `session.prove { clientNonce }` (32 bytes from `getrandom`). `-32601` → `Outdated`; `ERR_PROOF_UNAVAILABLE` → `Unavailable`; `Timeout` → `NoAnswer`; `Closed` → `ConnectionLost`.
- Server proof mismatch → re-read the key once: changed and now matches → continue; changed, still no match → `Restarted`; unchanged → `Impostor`. Malformed reply → `Impostor`.
- `session.proveClient { clientProof }`; `ERR_PROOF_REFUSED` → `Refused`; a reply other than `{ proven: true }` → `Refused`.
- Messages are fixed strings, each starting `ERR_GATEWAY_PROOF:`, then the CLI's wording for that kind (no path, no key material), e.g. `KeyMissing` → "Could not verify the Nimbus gateway: its proof key is missing, so the secret was not sent. If the gateway was started by an older Nimbus, restart it."

- [ ] **Step 1: Write the failing tests** — both proof vectors; `proof_matches` rejects a one-bit flip and a 31-byte value; `parse_hex32` rejects upper case, 63 chars, non-string; `read_key_file` rejects a trailing newline; `SECRET_IPC_METHODS` is the ten names, sorted, no duplicates, none starting `session.`; `prove` against a scripted `request` closure: happy path (asserts the exact two method names and that `clientProof` is the vector-computed proof for the nonce it sent), key missing (closure never called), -32601, unavailable, impostor (server proof under another key), restarted (key file rewritten between reads), refused, timeout, closed.
- [ ] **Step 2: Run** `cargo test --manifest-path packages/ui/src-tauri/Cargo.toml ipc_proof` — Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** it — Expected: PASS; clippy clean; `cargo deny check` (in `packages/ui/src-tauri`) passes, or record why it cannot run locally.
- [ ] **Step 5: Commit** `feat(ui): the S1 proof in Rust for the desktop bridge`.

### Task 3: The bridge holds secret methods until the connection is proven

**Files:**
- Modify: `packages/ui/src-tauri/src/gateway_bridge.rs`
- Create (if `gateway_bridge.rs` is at its size baseline): `packages/ui/src-tauri/src/bridge_proof.rs` for the new state and `ensure_proven`.

**Interfaces:**
- Consumes: Task 1 `resolve_endpoint`/`Endpoint`; Task 2 `prove`, `is_secret_method`, `ProofFailure`, `RequestError`.
- Produces: `BridgeState` gains `conn: Arc<Mutex<Option<Conn>>>` where `struct Conn { generation: u64, tx: mpsc::Sender<Vec<u8>>, key_path: Option<PathBuf> }` (replacing the bare `write_tx`), `proven_generation: Arc<Mutex<Option<u64>>>`, `proof_lock: Arc<Mutex<()>>`; an internal `async fn send_request(tx, pending, next_id, method, params, timeout) -> Result<Value, RequestError>` that `rpc_call` and the proof both use (ids `r<n>` as today).

Rules:
- `connect_and_run` bumps the generation for every new connection and clears `proven_generation`.
- `rpc_call` snapshots `Conn` once. For a secret method it takes `proof_lock`, returns at once if `proven_generation == conn.generation`, else runs `prove` over `send_request` on THAT `tx` with a 10 s timeout per proof step, and on success sets `proven_generation` only if the current generation still equals the snapshot. The secret frame is then sent on the snapshot's `tx`; if that connection is gone the send fails and the renderer gets `ERR_GATEWAY_OFFLINE` — never a send on a newer connection.
- A failed proof answers the renderer with `failure.message()` and forwards nothing. After `Impostor` the bridge drops the connection (clears `conn`), so the reconnect loop dials again, as the CLI disconnects.
- A non-secret method is unchanged (no proof, no extra frame).

- [ ] **Step 1: Write the failing tests** (in-module, with a fake gateway on a `tokio::io::duplex` driving the read and write loops, or `send_request` over a channel pair): a secret call sends `session.prove`, `session.proveClient`, then the secret frame, in that order; two concurrent secret calls produce one handshake; a non-secret call produces no proof frame; after a generation bump the next secret call proves again; a proof that completes after a generation bump does not mark the new generation proven and its secret frame never reaches the new connection's channel; key missing → no frame at all on the channel.
- [ ] **Step 2: Run** `cargo test --manifest-path packages/ui/src-tauri/Cargo.toml gateway_bridge` — Expected: FAIL.
- [ ] **Step 3: Implement.** Keep the `session.declareKind` frame first on every connection (`declare_frame_is_queued_before_the_writer_is_shared` must stay green).
- [ ] **Step 4: Run** the whole crate's tests — Expected: PASS; clippy clean.
- [ ] **Step 5: Commit** `feat(ui): the desktop bridge proves the gateway before forwarding a secret`.

### Task 4: Parity, CI and docs

**Files:**
- Modify: `scripts/ci/ipc-proof-parity.test.ts` — parse `packages/ui/src-tauri/src/ipc_proof.rs` and assert its `SECRET_IPC_METHODS` and both labels equal the gateway's; assert the Rust test module contains both proof vectors and both key-file vectors (the same hex strings as the TS tests), so a vector edited on one side fails.
- Modify: `.github/actions/setup-rust-tauri/action.yml` — a `cargo test --all-features` step after clippy, under the same `run-checks` input (today no CI job runs the crate's tests; clippy has already compiled them).
- Modify: `docs/architecture.md` (the S1 "Secrets over the local IPC" paragraph: the desktop app proves too; the bridge's socket resolution), `docs/CHANGELOG.md` (S2 entry: what a desktop user may see — the onboarding form shows the fixed message when the gateway predates S1), `docs/roadmap.md` (tick S2), `docs/SECURITY-INVARIANTS.md` only if I7's text names the bridge's interception (no new invariant in S2).

- [ ] **Step 1: Write the failing parity test** and run `bun test scripts/ci/ipc-proof-parity.test.ts` — Expected: FAIL before Task 2's file exists (if executed out of order) / PASS after; mutation check: change one label in `ipc_proof.rs` → the parity test fails.
- [ ] **Step 2: Add the CI step**; `bun run audit:workflow-lint` passes.
- [ ] **Step 3: Docs**; `bun run preflight:fast` passes.
- [ ] **Step 4: Commit** `test(ci): hold the desktop bridge's proof constants equal to the gateway's; run the Tauri crate's tests`.

## Out of scope

- The gateway refusing unproven calls (S4), `@nimbus-dev/client` (S3), the private socket folder (S5; this slice only treats empty variables as unset in the bridge).
- A real-gateway end-to-end test of the bridge: the bridge cannot run headless in CI; the Rust `prove` is tested against scripted replies and held to the gateway by shared vectors and the parity test.
