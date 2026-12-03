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
- No `unwrap()`/`expect()` on data from the gateway, the environment or the filesystem in non-test code; the bridge's two existing `.expect("valid …")` calls in `connect_and_run` go too (a bad `socketPath` in `gateway.json` is a failed connect attempt, not a panic).
- `Cargo.toml` denies `clippy::unwrap_used` for every target, tests included: tests use `.expect("…")`.
- Demo mode (`NIMBUS_DEMO`, I41) is out of scope for the bridge: the desktop app has no demo mode and never runs a demo-rooted gateway. Stated in the module doc so the omission is a decision, not a gap.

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
- `socket_override`: `NIMBUS_GATEWAY_SOCKET`, else `NIMBUS_SOCKET` (kept as an alias). On Windows a bare name (the old `NIMBUS_SOCKET=nimbus-gateway` form) is normalized to `\\.\pipe\<name>` here, so the key-file hash is over the same string the gateway hashes.
- `home`: `Some("")` counts as `None`.
- `data_dir`: Windows `%LOCALAPPDATA%\Nimbus\data` (`None` if unset); macOS `<home>/Library/Application Support/Nimbus`; Linux `${XDG_DATA_HOME:-<home>/.local/share}/nimbus`. `None` without a home on POSIX.
- `default_socket_path`: Windows `\\.\pipe\nimbus-gateway`; macOS `join(TMPDIR or "/tmp", "nimbus-gateway.sock")`; Linux `join(XDG_RUNTIME_DIR or TMPDIR or "/tmp", "nimbus-gateway.sock")`. The directory is normalized as Node's `path.posix.join` does before the file name is appended: consecutive `/` collapse, `.` segments drop, a trailing `/` goes, and `/` stays `/` (so `"/"` → `/nimbus-gateway.sock`, `"/var/folders/x/T//"` → `/var/folders/x/T/nimbus-gateway.sock`). `..` segments are resolved the same way.
- `resolve_endpoint`: socket = override, else `state_file_socket(data_dir)`, else default. `key_path = data_dir.join(proof_key_file_name(socket, os))`, `None` when there is no data dir.
- `proof_key_file_name`: the two vectors above.
- Connect: `pub fn connect_name(socket_path: &str) -> std::io::Result<interprocess::local_socket::Name<'_>>`. Windows: strip a case-insensitive `\\.\pipe\` prefix and use `to_ns_name::<GenericNamespaced>()` (it adds the prefix back; passing it unstripped would double it). POSIX: `to_fs_name::<GenericFilePath>()`. An invalid name is an `Err`, which `connect_and_run` treats as a failed attempt (backoff, no panic). Resolve the endpoint once per connection attempt (a restarted gateway may rewrite `gateway.json`).

- [ ] **Step 1: Write the failing tests** — one per rule above, with an env map built from `&[(&str, &str)]`; both key-file vectors; `NIMBUS_GATEWAY_SOCKET` wins over `NIMBUS_SOCKET`, and an empty `NIMBUS_GATEWAY_SOCKET` falls through to it; Windows bare `NIMBUS_SOCKET=nimbus-gateway` resolves to `\\.\pipe\nimbus-gateway` and the `cc8c33c3b314ce21` key name; `data_dir` on all three OSes, Windows without `LOCALAPPDATA` → `None`, POSIX with no or empty home → `None`; `"/"` and `"//"` and `"/a/./b/"` directories; `connect_name` on a name containing NUL → `Err`; `TMPDIR="/var/folders/x/T/"` → `/var/folders/x/T/nimbus-gateway.sock`; `XDG_RUNTIME_DIR=""` falls through to `TMPDIR`; a temp-dir `gateway.json` with `{"pid":1,"socketPath":"/run/user/1000/nimbus-gateway.sock"}` wins over the default; malformed JSON, a missing field and an empty string fall back to the default.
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

- [ ] **Step 1: Write the failing tests** — both proof vectors; `proof_matches` rejects a one-bit flip and a 31-byte value; `parse_hex32` rejects upper case, 63 chars, non-string; `read_key_file` rejects a trailing newline; `SECRET_IPC_METHODS` is the ten names, sorted, no duplicates, none starting `session.`; `prove` against a scripted `request` closure: happy path (asserts the exact two method names and that `clientProof` is the vector-computed proof for the nonce it sent), key missing (closure never called), -32601, unavailable, impostor (server proof under another key), malformed `serverNonce`/`serverProof` (non-string, 63 chars, upper case) → `Impostor`, restarted (key file rewritten between reads), refused, `{ proven: false }` → `Refused`, timeout, closed; no-leak (design §7 item 7): no `ProofFailure::message()` contains a hex run of 16+ characters, a path separator or the key file name.
- [ ] **Step 2: Run** `cargo test --manifest-path packages/ui/src-tauri/Cargo.toml ipc_proof` — Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** it — Expected: PASS; clippy clean; `cargo deny check` (in `packages/ui/src-tauri`) passes, or record why it cannot run locally.
- [ ] **Step 5: Commit** `feat(ui): the S1 proof in Rust for the desktop bridge`.

### Task 3: The bridge holds secret methods until the connection is proven

**Files:**
- Modify: `packages/ui/src-tauri/src/gateway_bridge.rs` (it is 1,282 lines: net growth must be zero or negative)
- Create: `packages/ui/src-tauri/src/bridge_proof.rs` — `Conn`, the generation helpers, `send_request` and `ensure_proven` live here, not in `gateway_bridge.rs`
- Modify: `packages/ui/src-tauri/src/lib.rs` (`mod bridge_proof;`; it builds `BridgeState` field by field at lines 71-75 — derive `Clone` on `BridgeState` and pass `state.inner().clone()`)

**Interfaces:**
- Consumes: Task 1 `resolve_endpoint`/`Endpoint`; Task 2 `prove`, `is_secret_method`, `ProofFailure`, `RequestError`.
- Produces: `#[derive(Clone)] BridgeState` gains `conn: Arc<Mutex<Option<Conn>>>` where `struct Conn { generation: u64, tx: mpsc::Sender<Vec<u8>>, key_path: Option<PathBuf>, drop_conn: Arc<tokio::sync::Notify> }` (replacing the bare `write_tx`), `proven_generation: Arc<Mutex<Option<u64>>>`, `proof_lock: Arc<Mutex<()>>`; `async fn send_request(tx, pending, next_id, method, params, timeout: Option<Duration>) -> Result<Value, RequestError>` that `rpc_call` and the proof both use (ids `r<n>` as today; `None` for `NO_TIMEOUT_METHODS`). The read loop's offline marker `Value::String("ERR_GATEWAY_OFFLINE")` and a dropped oneshot map to `RequestError::Closed`; `rpc_call` keeps returning `Err(e.to_string())` of the gateway's JSON-RPC error value, so the renderer sees exactly what it sees today.

Rules:
- `connect_and_run` bumps the generation for every new connection and clears `proven_generation`.
- `rpc_call` snapshots `Conn` once. For a secret method it takes `proof_lock`, then re-reads the current generation: if the connection has moved on since the snapshot it answers `ERR_GATEWAY_OFFLINE` without proving on the dead `tx`. It returns at once if `proven_generation == conn.generation`, else runs `prove` over `send_request` on THAT `tx` with a 10 s timeout per proof step, and on success sets `proven_generation` only if the current generation still equals the snapshot. The secret frame is then sent on the snapshot's `tx`; if that connection is gone the send fails and the renderer gets `ERR_GATEWAY_OFFLINE` — never a send on a newer connection.
- A failed proof answers the renderer with `failure.message()` and forwards nothing. After `Impostor`, `Restarted`, `Refused` or `NoAnswer` (the gateway marks that connection failed for good, or it is not ours) the bridge drops the connection: `drop_conn.notify_one()`, which `connect_and_run` selects on beside `run_read_loop` (`tokio::select!`), so the stream halves are dropped, pending calls fail offline and the loop dials again. Clearing `conn` alone would leave the read loop parked on a live socket. `KeyMissing`, `Unavailable` and `Outdated` keep the connection (non-secret calls still work, as in the CLI).
- A non-secret method is unchanged (no proof, no extra frame).

- [ ] **Step 1: Write the failing tests** (in-module, with a fake gateway on a `tokio::io::duplex` driving the read and write loops, or `send_request` over a channel pair): a secret call sends `session.prove`, `session.proveClient`, then the secret frame, in that order; two concurrent secret calls produce one handshake; a non-secret call produces no proof frame; after a generation bump the next secret call proves again; a proof that completes after a generation bump does not mark the new generation proven and its secret frame never reaches the new connection's channel; a reconnect while a secret call waits for `proof_lock` → `ERR_GATEWAY_OFFLINE`, no proof frame on the dead channel; key missing → no frame at all on the channel; each of `Impostor`/`Restarted`/`Refused`/`NoAnswer` fires `drop_conn` and the other three kinds do not; a `NO_TIMEOUT_METHODS` call through `send_request` is not cut at 30 s (paused tokio clock); a gateway JSON-RPC error reaches the renderer as the same `to_string()` text as before.
- [ ] **Step 2: Run** `cargo test --manifest-path packages/ui/src-tauri/Cargo.toml gateway_bridge` — Expected: FAIL.
- [ ] **Step 3: Implement.** Keep the `session.declareKind` frame first on every connection (`declare_frame_is_queued_before_the_writer_is_shared` must stay green).
- [ ] **Step 4: Run** the whole crate's tests — Expected: PASS; clippy clean.
- [ ] **Step 5: Commit** `feat(ui): the desktop bridge proves the gateway before forwarding a secret`.

### Task 4: Parity, CI and docs

**Files:**
- Modify: `scripts/ci/ipc-proof-parity.test.ts` — parse `packages/ui/src-tauri/src/ipc_proof.rs` and assert its `SECRET_IPC_METHODS` and both labels equal the gateway's; add the fixed vectors to the parity test itself (asserted against the gateway's and the CLI's crypto, which today it only checks with random inputs) and assert the Rust test module contains the same proof and key-file hex strings, so a vector edited on one side fails.
- Modify: `.github/actions/setup-rust-tauri/action.yml` — a `cargo test --all-features` step after clippy, under the same `run-checks` input (today no CI job runs the crate's tests; clippy has already compiled them).
- Modify: `docs/architecture.md` (the S1 "Secrets over the local IPC" paragraph: the desktop app proves too; the bridge's socket resolution), `docs/CHANGELOG.md` (S2 entry: what a desktop user may see — the onboarding form shows the fixed message when the gateway predates S1), `docs/roadmap.md` (tick S2), `docs/SECURITY-INVARIANTS.md` only if I7's text names the bridge's interception (no new invariant in S2).

- [ ] **Step 1: Write the failing parity test** and run `bun test scripts/ci/ipc-proof-parity.test.ts` — Expected: FAIL before Task 2's file exists (if executed out of order) / PASS after; mutation check: change one label in `ipc_proof.rs` → the parity test fails.
- [ ] **Step 2: Add the CI step**; `bun run audit:workflow-lint` passes.
- [ ] **Step 3: Docs**; `bun run preflight:fast` passes.
- [ ] **Step 4: Commit** `test(ci): hold the desktop bridge's proof constants equal to the gateway's; run the Tauri crate's tests`.

## Out of scope

- The gateway refusing unproven calls (S4), `@nimbus-dev/client` (S3), the private socket folder (S5; this slice only treats empty variables as unset in the bridge).
- A real-gateway end-to-end test of the bridge: the bridge cannot run headless in CI; the Rust `prove` is tested against scripted replies and held to the gateway by shared vectors and the parity test.
