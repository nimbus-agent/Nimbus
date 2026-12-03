# IPC secrets S5 — socket folder hardening Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** On Linux without `XDG_RUNTIME_DIR` and on macOS without `TMPDIR`, the gateway's socket lives in a private `0700` folder `<tmp>/nimbus-<uid>/` that the gateway creates and every client checks before dialling. Exported-but-empty path variables count as unset everywhere.

**Architecture:** One derivation, copied four times (gateway `platform/socket-dir.ts`, CLI `lib/socket-dir.ts`, Rust bridge `gateway_endpoint.rs`, `@nimbus-dev/client` `src/paths.ts`), held equal by a parity test. The gateway creates and verifies the folder before it binds, and only when its listen path sits in that fallback folder. Clients verify (never create) the same folder before connecting, and only when the path they are about to dial sits in it. An override (`NIMBUS_GATEWAY_SOCKET`), `XDG_RUNTIME_DIR` and a set `TMPDIR` are left alone: those folders are the user's or the OS's.

**Tech Stack:** Bun/TypeScript (gateway, CLI, client), Rust (Tauri bridge, `rustix` for the effective uid).

**Spec:** `docs/superpowers/specs/2026-12-02-ipc-secret-channel-design.md` §5.5 (lines "macOS fallback", "Linux fallback", "Pre-created fallback directory", "Empty variables", "POSIX listen").

## Global Constraints

- Fallback folder: `<tmpdir>/nimbus-<uid>` on Linux (`tmpdir()` = `TMPDIR || TMP || TEMP || "/tmp"`, Node semantics) when `XDG_RUNTIME_DIR` is unset or empty; `/tmp/nimbus-<uid>` on macOS when `TMPDIR` is unset or empty. `<uid>` is the effective uid in decimal. Socket file name unchanged: `nimbus-gateway.sock`.
- Private means: `lstat` says a directory, not a symlink, owned by the effective uid, `mode & 0o777 === 0o700`. Anything else is refused; the gateway never chmods or deletes an existing fallback folder.
- Gateway refusal text (also the client refusal, with "listen" → "connect"): `Refusing to listen on <path>: <dir> is not a private folder owned by you (<reason>). Another user may have created it. Set XDG_RUNTIME_DIR (Linux) or TMPDIR (macOS) to a private folder, or remove <dir>, and start Nimbus again.` Reasons: `not a directory`, `a symbolic link`, `owned by uid <n>`, `mode <octal>`.
- Empty = unset for `TMPDIR`, `XDG_RUNTIME_DIR`, `XDG_CONFIG_HOME`, `XDG_DATA_HOME`, `XDG_CACHE_HOME` in the gateway and the CLI (the bridge and client already do).
- Windows: no change (named pipe; the S1 proof covers it).
- Not breaking: clients read `<dataDir>/gateway.json` first (CLI `readGatewayState`, bridge `state_file_socket`, client `discoverSocketPath`), so an older client still finds a running gateway at the new path. Conventional type `feat`, no `!`.
- New files < 500 lines; baselined files never grow; no `any`; `bun run preflight:fast` before push.

## Review Focus

1. A gateway restarted after a crash: the fallback folder exists, is ours and `0700`, with a stale socket inside — must be accepted, and the stale socket removed by the existing `removeStaleUnixSocketIfPresent`.
2. A `umask 077`/`umask 022` user: `mkdirSync(dir, { mode: 0o700 })` is masked by umask (0700 & ~022 = 0700 — fine; but assert the result, never assume it). A umask that strips owner bits (e.g. `0700`) yields a folder we must then refuse, not chmod.
3. Demo mode: the demo socket `nimbus-demo-<hash>.sock` sits in the same folder as the real one — the folder check must apply to it too (compare folders, not full paths).
4. `NIMBUS_GATEWAY_SOCKET` pointing into `/tmp/nimbus-<uid>/` by hand: it is in the fallback folder, so it is checked too — intended (same folder, same risk).
5. A client run as a different uid than the gateway (sudo): the client's derivation names `nimbus-<its uid>`, so it finds the gateway only via `gateway.json` and then the folder check fails on ownership — refusal with the message above, not a hang.

---

### Task 1: Gateway derivation + private folder (gateway)

**Files:**
- Create: `packages/gateway/src/platform/socket-dir.ts`, `packages/gateway/src/platform/socket-dir.test.ts`
- Modify: `packages/gateway/src/platform/paths.ts` (darwin + linux socket paths; empty-as-unset for every XDG var and `TMPDIR`), `packages/gateway/src/platform/paths.test.ts` (or the existing paths test file)

**Interfaces — Produces:**
- `envNonEmpty(get: (k: string) => string | undefined, key: string): string | undefined`
- `fallbackSocketDir(platform: "linux" | "darwin", get: (k) => string | undefined, uid: number, tmp: string): string | undefined` — the private folder when the default derivation needs one, else `undefined` (`XDG_RUNTIME_DIR` / `TMPDIR` set).
- `defaultPosixSocketDir(platform, get, uid, tmp): string` — `XDG_RUNTIME_DIR` (linux) / `TMPDIR` (darwin) when non-empty, else `fallbackSocketDir(...)`.
- `checkPrivateSocketDir(dir: string, uid: number): string | undefined` — `undefined` when private, else the reason string.
- `ensurePrivateSocketDir(dir: string, listenPath: string, uid: number): void` — `mkdirSync(dir, { mode: 0o700 })` tolerating `EEXIST` (never `recursive`: the parent is the system temp folder), then `checkPrivateSocketDir`; throws `SocketDirUnsafeError` (exported, `extends Error`) with the Global Constraints text.
- `SOCKET_DIR_PREFIX = "nimbus-"`.

- [ ] **Step 1: Failing tests** in `socket-dir.test.ts`:
  - `fallbackSocketDir("linux", env({}), 1000, "/tmp")` → `"/tmp/nimbus-1000"`; with `XDG_RUNTIME_DIR=""` → same; with `XDG_RUNTIME_DIR="/run/user/1000"` → `undefined`.
  - `fallbackSocketDir("darwin", env({}), 501, "/var/x")` → `"/tmp/nimbus-501"` (macOS ignores `tmp`; it is `/tmp`); `TMPDIR=""` → same; `TMPDIR="/var/folders/ab/T/"` → `undefined`.
  - `defaultPosixSocketDir("linux", env({XDG_RUNTIME_DIR:"/run/user/7"}), 7, "/tmp")` → `"/run/user/7"`.
  - POSIX-only block (`describe.skipIf(process.platform === "win32")`, real fs in a `mkdtemp` root, uid = `process.getuid()`): creates `0700` folder; accepts an existing `0700` folder with a stale file inside; refuses `0755` (`mode 755`), a symlink to a `0700` folder (`a symbolic link`), a regular file (`not a directory`), and — via `checkPrivateSocketDir(dir, uid + 1)` — `owned by uid <n>`. The thrown message contains the folder, `XDG_RUNTIME_DIR`, and never chmods: mode is still `0755` after the refusal.
- [ ] **Step 2:** `bun test packages/gateway/src/platform/socket-dir.test.ts` → FAIL (module missing). Run the POSIX block in WSL (`~/buntmp/bun-linux-x64/bun test …`) too.
- [ ] **Step 3:** Implement `socket-dir.ts`; in `paths.ts` darwin/linux use `defaultPosixSocketDir(platform, processEnvGet, process.getuid?.() ?? 0, tmpdir())` joined with `nimbus-gateway.sock`, and read every XDG var and `TMPDIR` through `envNonEmpty`.
- [ ] **Step 4:** Tests in paths test: Linux with no `XDG_RUNTIME_DIR` → `socketPath` = `join(tmpdir(), "nimbus-<uid>", "nimbus-gateway.sock")`; `XDG_DATA_HOME=""` → data dir under `~/.local/share/nimbus` (not a relative path). Green on Windows and WSL.
- [ ] **Step 5:** Commit `feat(gateway): a private socket folder when XDG_RUNTIME_DIR or TMPDIR is unset (IPC secrets S5)`.

### Task 2: Gateway creates and checks the folder before it binds

**Files:**
- Modify: `packages/gateway/src/ipc/server/server.ts` (option + call before `removeStaleUnixSocketIfPresent`), `packages/gateway/src/ipc/types.ts` or wherever `IpcServerOptions` lives, `packages/gateway/src/platform/assemble.ts` (~line 858)
- Test: `packages/gateway/src/ipc/server/private-socket-dir.test.ts` (new; POSIX-only block), assemble wiring test

**Interfaces — Consumes:** Task 1. **Produces:** `IpcServerOptions.privateSocketDir?: string`; `privateSocketDirFor(socketPath: string, platform: NodeJS.Platform, get, uid, tmp): string | undefined` in `socket-dir.ts` — returns `fallbackSocketDir(...)` iff `dirname(socketPath) === it`, else `undefined` (win32 → `undefined`).

- [ ] **Step 1: Failing tests:** a server started with `listenPath = <root>/nimbus-<uid>/s.sock`, `privateSocketDir = <root>/nimbus-<uid>` creates the folder `0700` and serves `gateway.ping`; a pre-made `0755` folder → `start()` rejects with `SocketDirUnsafeError` and no socket file is created. `privateSocketDirFor` unit cases: demo socket `…/nimbus-<uid>/nimbus-demo-abc.sock` → the folder; `/run/user/1/nimbus-gateway.sock` with `XDG_RUNTIME_DIR` set → `undefined`; win32 → `undefined`.
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** In `server.ts` POSIX branch: `if (options.privateSocketDir !== undefined) ensurePrivateSocketDir(options.privateSocketDir, options.listenPath, uid)` before `removeStaleUnixSocketIfPresent`. In `assemble.ts`: `privateSocketDir: privateSocketDirFor(paths.socketPath, process.platform, processEnvGet, process.getuid?.() ?? 0, tmpdir())`. Keep the post-listen chmod (belt and braces). Respect `server.ts` / `assemble.ts` file-size baselines (they must not grow: move a helper out if needed).
- [ ] **Step 4:** Run → PASS (Windows + WSL). Full `packages/gateway/src/ipc packages/gateway/src/platform` green.
- [ ] **Step 5:** Commit.

### Task 3: CLI derivation + check before connecting

**Files:**
- Create: `packages/cli/src/lib/socket-dir.ts` (+ test) — a copy of the gateway's pure functions plus `checkPrivateSocketDir`; no `ensure` (clients never create).
- Modify: `packages/cli/src/paths.ts` (default socket path; `envNonEmpty` for every XDG var and `TMPDIR`), `packages/cli/src/lib/rpc-timeouts.ts` `createIpcClient` (check before constructing the client; throw `SocketDirUnsafeError` with "connect").
- Test: `scripts/ci/ipc-proof-parity.test.ts` gains a "socket folder derivation" describe: for a table of envs × `linux`/`darwin` × uids, gateway and CLI `defaultPosixSocketDir`/`fallbackSocketDir`/`privateSocketDirFor` agree; `checkPrivateSocketDir` reasons agree. The same table's expected strings are copied verbatim into the Rust test (Task 4).

- [ ] **Step 1: Failing tests:** CLI `resolveSocketPath()` on Linux with no `XDG_RUNTIME_DIR` → `<tmpdir>/nimbus-<uid>/nimbus-gateway.sock`; `createIpcClient("<root>/nimbus-<uid>/nimbus-gateway.sock")` with that folder `0755` throws `SocketDirUnsafeError` naming the folder (POSIX-only, injected `tmp`/`uid` seams); a path outside the fallback folder is never checked (a missing folder there does not throw). Parity test fails (module missing).
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Implement. `createIpcClient` gets an optional deps param for the env/uid/tmp seams only if the test needs it; production reads `envGet`, `process.getuid`, `tmpdir()`.
- [ ] **Step 4:** CLI suite (`bun test packages/cli --parallel --no-isolate`) + parity → PASS.
- [ ] **Step 5:** Commit `feat(cli): check the private socket folder before connecting (IPC secrets S5)`.

### Task 4: Desktop bridge derivation + check

**Files:**
- Modify: `packages/ui/src-tauri/Cargo.toml` (`[target.'cfg(unix)'.dependencies] rustix = { version = "1", features = ["process"] }` — already in `Cargo.lock`, so `cargo deny` sees nothing new), `packages/ui/src-tauri/src/gateway_endpoint.rs` (`default_socket_path(os, env, uid: u32)`, `fallback_socket_dir`, `check_private_socket_dir(dir: &Path, uid: u32) -> Option<String>` under `#[cfg(unix)]`), `packages/ui/src-tauri/src/gateway_bridge.rs` (~line 310: before `connect_name`, when `Path::new(&socket_path).parent() == fallback_socket_dir(...)`, refuse with the client message), `gateway_endpoint_tests.rs`.

- [ ] **Step 1: Failing Rust tests:** the Task 3 parity table, verbatim (`Os::Linux`, no `XDG_RUNTIME_DIR`, `TMPDIR="/tmp"`, uid 1000 → `/tmp/nimbus-1000/nimbus-gateway.sock`; `Os::Mac`, `TMPDIR=""` → `/tmp/nimbus-501/nimbus-gateway.sock`; `XDG_RUNTIME_DIR` set → unchanged). `#[cfg(unix)]` fs tests: `0700` accepted, `0755` → `Some("mode 755")`, symlink → `Some("a symbolic link")`.
- [ ] **Step 2:** `cargo test` → FAIL (signature / fn missing). (POSIX tests run in WSL: `cargo test` under the WSL Linux copy, or rely on CI's Linux Rust job and say so in the ledger.)
- [ ] **Step 3:** Implement; uid from `rustix::process::geteuid().as_raw()` on unix, `0` elsewhere (Windows never uses it).
- [ ] **Step 4:** `cargo test` (Windows) + `cargo clippy -- -D warnings` → PASS.
- [ ] **Step 5:** Commit `feat(ui): the desktop bridge checks the private socket folder (IPC secrets S5)`.

### Task 5: `@nimbus-dev/client` 0.22 (satellite PR, nimbus-agent/nimbus-client)

**Files:** `src/paths.ts` (fallback folder), new `src/socket-dir.ts` (+ test), the connect path of `IPCClient` (check before `net.createConnection` when the path's folder is the fallback one), README "Socket location", CHANGELOG via release-please (`feat:` → 0.22.0).

- [ ] Steps: failing tests (same table as the parity test, plus `0755` refusal) → implement → `bun test` + lint → PR **without** auto-merge → wait for CodeRabbit's review, handle threads → merge → confirm 0.22.0 on npm. The Nimbus CLI pin does not change (the CLI derives its own path).

### Task 6: Docs

**Files:** `docs/cli-reference.md:7632-7633` (the socket table: `$TMPDIR/nimbus-gateway.sock`, else `/tmp/nimbus-<uid>/…` on macOS; `$XDG_RUNTIME_DIR/nimbus-gateway.sock`, else `<tmp>/nimbus-<uid>/…` on Linux, plus the refusal and its fix), `docs/SECURITY-INVARIANTS.md` I62 **Why** (the `/tmp` sentence becomes the private folder) and I50 bound 1 (`<tmpdir>/nimbus-<uid>`; a `/tmp` read grant still exposes it to the same-uid forwarder — unchanged bound), `docs/sandbox.md:132`, `docs/architecture.md` (slices S1–S5), `docs/roadmap.md` S5 ticked and the redesign closed, `docs/CHANGELOG.md`, the `nimbus-ipc` skill, `packages/docs` page that lists the socket path if any (`grep -rn "nimbus-gateway.sock" packages/docs/src`).

- [ ] `bun run preflight:fast` (doc-refs, status-drift, markdown lint) → PASS. Commit `docs: …`.

---

**Rulings carried from earlier slices:** proof logic untouched; no new invariant (S5 hardens the location I62's **Why** names; the triple rule is not triggered) — ledger it, and add an invariant only if the review says the folder check is a defence a future change could silently drop (then: wiring = `server.ts`, test = the Task 2 refusal test moved into `security-invariants/`).
