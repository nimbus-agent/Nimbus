# IPC secrets S5 — socket folder hardening Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** On Linux without `XDG_RUNTIME_DIR` and on macOS without `TMPDIR`, the gateway's socket lives in a private `0700` folder `<tmp>/nimbus-<euid>/`. The gateway creates and checks that folder before it binds; every client checks it (never creates it) right before it dials. Exported-but-empty path variables count as unset everywhere.

**Architecture:** One derivation, copied four times (gateway `platform/socket-dir.ts`, CLI `lib/socket-dir.ts`, Rust bridge `gateway_endpoint.rs`, `@nimbus-dev/client` `src/socket-dir.ts`), held equal by a parity table that the TS parity test and the Rust tests both carry verbatim. The check applies to any socket path whose normalised folder IS the fallback folder, however that path was chosen (default, `gateway.json`, `NIMBUS_GATEWAY_SOCKET`, demo). Folders the user or OS chose (`XDG_RUNTIME_DIR`, a set `TMPDIR`, anything else) are left alone. The CLI dials through `@nimbus-dev/client`'s `IPCClient` (`proving-ipc-client-impl.ts` extends it), so the client library's dial-time check covers the CLI once it pins `^0.22.0`.

**Tech Stack:** Bun/TypeScript (gateway, CLI, client), Rust (Tauri bridge; `rustix` for the effective uid).

**Spec:** `docs/superpowers/specs/2026-12-02-ipc-secret-channel-design.md` §5.5.

## Global Constraints

- `fallbackDirPath(platform, euid, tmp)` — unconditional: Linux `<tmp>/nimbus-<euid>` where `tmp` is Node's `os.tmpdir()` (`TMPDIR || TMP || TEMP || "/tmp"`); macOS `/tmp/nimbus-<euid>`. `<euid>` is the EFFECTIVE uid in decimal (TS: `process.geteuid?.() ?? process.getuid?.() ?? 0`; Rust: `rustix::process::geteuid().as_raw()`).
- Default socket folder: Linux `XDG_RUNTIME_DIR` if non-empty, else `fallbackDirPath`; macOS `TMPDIR` if non-empty, else `fallbackDirPath`. Socket file name unchanged: `nimbus-gateway.sock`.
- `privateSocketDirFor(socketPath, platform, euid, tmp)`: `posix.normalize(dirname(posix.resolve(socketPath)))` (trailing slash stripped) compared with `fallbackDirPath(...)`; on macOS ALSO with `/private` + `fallbackDirPath(...)`. Returns the matched folder, else `undefined`; always `undefined` on win32.
- Private = `lstat` (Rust `symlink_metadata`) checked in THIS order, first failure wins: symbolic link → `a symbolic link`; not a directory → `not a directory`; `uid !== euid` → `owned by uid <n>`; `mode & 0o777 !== 0o700` → `mode <3-digit zero-padded octal>` (e.g. `mode 755`, `mode 000`). A missing folder: gateway creates it; client reason `missing` (the client then reports the normal "gateway not running" path — see Task 1).
- Refusal text: `Refusing to <listen on|connect to> <socketPath>: <dir> is not a private folder owned by you (<reason>). Another user may have created it. Set XDG_RUNTIME_DIR (Linux) or TMPDIR (macOS) to a private folder, or remove <dir>, and start Nimbus again.` Error class `SocketDirUnsafeError extends Error` (TS), `std::io::ErrorKind::PermissionDenied` with that message (Rust).
- The gateway never chmods, deletes or follows an existing fallback folder; it creates with `mkdirSync(dir, { mode: 0o700 })` (never `recursive`), tolerates `EEXIST`, then checks — so a umask that strips owner bits yields a refusal, not a repair.
- Empty = unset for `TMPDIR`, `XDG_RUNTIME_DIR`, `XDG_CONFIG_HOME`, `XDG_DATA_HOME`, `XDG_CACHE_HOME` in the gateway and the CLI (bridge and client already do).
- Windows: unchanged (named pipe; the S1 proof covers it).
- Compatibility (ruling, see ledger): `feat`, not `!`. A running gateway records its socket in `<dataDir>/gateway.json`, which the CLI, the bridge and `discoverSocketPath` read first, so an older client still finds a v12.x gateway that moved its socket. What does change, only on Linux without `XDG_RUNTIME_DIR` / macOS without `TMPDIR`: `getNimbusPaths().socketPath` from client < 0.22 names the old path, so a third-party app that dials it directly without `discoverSocketPath` misses the gateway. The CHANGELOG and client README say so.
- New files < 500 lines; baselined files never grow; no `any`; `bun run preflight:fast` before push.

## Review Focus

1. A gateway restarted after a crash: the folder exists (ours, `0700`) holding a stale socket — accepted; `removeStaleUnixSocketIfPresent` removes the stale socket.
2. A umask that strips owner bits: the new folder is `000`/`0600`-ish — refused, mode untouched.
3. Demo mode: `nimbus-gateway-demo-<hash>.sock` in the same folder is checked (folder comparison, not full path).
4. `NIMBUS_GATEWAY_SOCKET=/tmp/nimbus-<euid>/x.sock` while `XDG_RUNTIME_DIR` is set — still checked (`fallbackDirPath` is unconditional).
5. A client under `sudo` (different euid): its `fallbackDirPath` names a different folder, so a path from `gateway.json` inside the gateway user's `nimbus-<uid>` is not "the fallback folder" for it and is not checked — ledger as a stated bound (root can read the key file anyway).

---

### Task 1: `@nimbus-dev/client` 0.22 (satellite PR, nimbus-agent/nimbus-client) — first, the CLI depends on it

**Files:** create `src/socket-dir.ts` (+ `src/socket-dir.test.ts`): `envNonEmpty`, `fallbackDirPath`, `defaultPosixSocketDir`, `privateSocketDirFor`, `checkPrivateSocketDir(dir, euid): string | undefined`, `SocketDirUnsafeError`; modify `src/paths.ts` (socket path via `defaultPosixSocketDir`), `src/ipc-transport.ts` `connectUnix()` — at its top, BEFORE the `HAS_BUN` branch, so both `Bun.connect` and `net.createConnection` and every reconnect pass through it: when `privateSocketDirFor(this.socketPath, …)` is a folder and `checkPrivateSocketDir` gives a reason other than `missing`, reject with `SocketDirUnsafeError` (connect wording); `missing` falls through to the dial, which fails `ENOENT` as today. Export the error and helpers from `src/index.ts`. README "Socket location" + the compatibility note.

- [ ] Failing tests: the parity table (below); `connectUnix` refuses a `0755` fallback folder under Bun (`Bun.connect` path) and under the node path (force `HAS_BUN` false through the existing seam, or test `connectUnixNode` via a subclass), with the "connect to" text; dangling symlink → `a symbolic link`; `mode 000`; a path outside the fallback folder is never checked; `missing` → normal `ENOENT`.
- [ ] Implement → `bun test`, lint, typecheck → PR **without** auto-merge → wait for CodeRabbit's review, handle threads → merge → release-please 0.22.0 → confirm on npm.

**Parity table** (TS and Rust carry these verbatim; `tmp` is the injected `os.tmpdir()`):

| platform | env | euid | tmp | default socket path | `privateSocketDirFor(path)` |
| --- | --- | --- | --- | --- | --- |
| linux | `{}` | 1000 | `/tmp` | `/tmp/nimbus-1000/nimbus-gateway.sock` | `/tmp/nimbus-1000` |
| linux | `XDG_RUNTIME_DIR=""` | 1000 | `/var/tmp` | `/var/tmp/nimbus-1000/nimbus-gateway.sock` | `/var/tmp/nimbus-1000` |
| linux | `XDG_RUNTIME_DIR=/run/user/1000` | 1000 | `/tmp` | `/run/user/1000/nimbus-gateway.sock` | `undefined` |
| linux | (path `/tmp/nimbus-1000/./x.sock`) | 1000 | `/tmp` | — | `/tmp/nimbus-1000` |
| linux | (path `/tmp/nimbus-1000/../nimbus-1000/x.sock`) | 1000 | `/tmp` | — | `/tmp/nimbus-1000` |
| darwin | `{}` | 501 | `/var/x` | `/tmp/nimbus-501/nimbus-gateway.sock` | `/tmp/nimbus-501` |
| darwin | `TMPDIR=""` | 501 | `/var/x` | `/tmp/nimbus-501/nimbus-gateway.sock` | `/tmp/nimbus-501` |
| darwin | `TMPDIR=/var/folders/ab/T/` | 501 | `/var/x` | `/var/folders/ab/T/nimbus-gateway.sock` | `undefined` |
| darwin | (path `/private/tmp/nimbus-501/x.sock`) | 501 | `/var/x` | — | `/private/tmp/nimbus-501` |
| darwin | (path `/tmp/nimbus-501/x.sock`, `TMPDIR` set) | 501 | `/var/x` | — | `/tmp/nimbus-501` |

### Task 2: Gateway derivation + private folder

**Files:** create `packages/gateway/src/platform/socket-dir.ts` (+ test) with the same pure functions plus `ensurePrivateSocketDir(dir, listenPath, euid): void` (listen wording); modify `packages/gateway/src/platform/paths.ts` (darwin + linux socket via `defaultPosixSocketDir`; every XDG var and `TMPDIR` via `envNonEmpty`) and its test.

- [ ] Failing tests: the parity table; POSIX-only real-fs block (`describe.skipIf(win32)`, run in WSL too): creates `0700`; accepts existing `0700` with a stale socket inside; refuses `0755` (mode still `0755` after), a symlink to a `0700` folder, a dangling symlink, a regular file, `mode 000` (made with `chmodSync` after creation, simulating a hostile umask), and `owned by uid <euid+1>` via `checkPrivateSocketDir(dir, euid + 1)`. Paths test: Linux without `XDG_RUNTIME_DIR` → `join(tmpdir(), "nimbus-<euid>", "nimbus-gateway.sock")`; `XDG_DATA_HOME=""` → `~/.local/share/nimbus`.
- [ ] Implement → green on Windows + WSL → commit `feat(gateway): a private socket folder when XDG_RUNTIME_DIR or TMPDIR is unset (IPC secrets S5)`.

### Task 3: Gateway creates and checks the folder before it binds

**Files:** `packages/gateway/src/ipc/server/options.ts` (`CreateIpcServerOptions.privateSocketDir?: string`), `packages/gateway/src/ipc/server/server.ts` (POSIX branch, before `removeStaleUnixSocketIfPresent`: `ensurePrivateSocketDir(...)` when set), `packages/gateway/src/platform/assemble.ts:858` (`privateSocketDir: privateSocketDirFor(paths.socketPath, process.platform, euid, tmpdir())`); new test `packages/gateway/src/ipc/server/private-socket-dir.test.ts`. `server.ts`/`assemble.ts` must not grow past their baselines (move a helper out if needed).

- [ ] Failing tests (POSIX block): a server whose `listenPath` is `<root>/nimbus-<euid>/s.sock` with `privateSocketDir` set creates the folder `0700` and answers `gateway.ping`; restart after a simulated crash (folder `0700` + stale socket file) starts; a pre-made `0755` folder → `start()` rejects `SocketDirUnsafeError` and creates no socket. Unit: `privateSocketDirFor` on the demo name `…/nimbus-<euid>/nimbus-gateway-demo-abc123.sock` → the folder.
- [ ] Implement → `bun test packages/gateway/src/ipc packages/gateway/src/platform` green → commit.

### Task 4: CLI derivation + pin

**Files:** create `packages/cli/src/lib/socket-dir.ts` (pure functions only — the dial-time check lives in the client library), modify `packages/cli/src/paths.ts` (`defaultSocketPath` via it; `envNonEmpty` for every XDG var and `TMPDIR`), `packages/cli/package.json` `@nimbus-dev/client` `^0.22.0` + `bun.lock`; `scripts/ci/ipc-proof-parity.test.ts` gains "socket folder derivation": gateway, CLI and `@nimbus-dev/client` (imported from `node_modules`) agree on every parity-table row and on each `checkPrivateSocketDir` reason.

- [ ] Failing tests: CLI `resolveSocketPath()` cases from the table; parity test. A CLI test that `createIpcClient("<root>/nimbus-<euid>/nimbus-gateway.sock").connect()` against a `0755` folder rejects with `SocketDirUnsafeError` (proves the inherited check reaches the CLI; POSIX block).
- [ ] Implement → CLI suite (`--parallel --no-isolate`) + parity green → commit `feat(cli): the private socket folder; take @nimbus-dev/client 0.22 (IPC secrets S5)`.
- Ruling to ledger: `lib/socket-probe.ts` `rawSocketClient` (liveness only, sends nothing) is not checked; a hostile listener there can only make `nimbus start` think a gateway is up, and the next real connect refuses with the message.

### Task 5: Desktop bridge derivation + check

**Files:** `packages/ui/src-tauri/Cargo.toml` (`[target.'cfg(unix)'.dependencies] rustix = { version = "1", features = ["process"] }`, already in `Cargo.lock`), `src/gateway_endpoint.rs` (`fallback_dir_path(os, euid, tmp)`, `default_socket_path(os, env, euid)`, `private_socket_dir_for(socket_path, os, euid, tmp) -> Option<String>` with `.`/`..` normalisation, `check_private_socket_dir(dir, euid) -> Option<String>` via `symlink_metadata` + `MetadataExt` under `#[cfg(unix)]`, `format!("mode {:03o}", m & 0o777)`), `src/gateway_bridge.rs:310` (before `connect_name`: when the folder is the fallback one and the check gives a reason other than `missing`, treat as a failed attempt and `log::error!` the refusal text — once per distinct message, not every backoff tick), `gateway_endpoint_tests.rs`.

- [ ] Failing Rust tests: the parity table verbatim; `#[cfg(unix)]` fs tests: `0700` ok, `0755` → `mode 755`, `000` → `mode 000`, symlink and dangling symlink → `a symbolic link`, file → `not a directory`, `owned by uid` via `euid + 1`.
- [ ] Implement → `cargo test` + `cargo clippy -- -D warnings` (Windows) and the unix tests in WSL or CI's Linux Rust job (say which in the ledger) → commit `feat(ui): the desktop bridge checks the private socket folder (IPC secrets S5)`.
- Ruling to ledger: the refusal is logged, not shown in the window. The gateway derives the same folder and refuses to START in the same state, so the user meets the message at gateway start; the bridge's refusal only fires if the folder changes after start.

### Task 6: Docs

**Files:** `docs/cli-reference.md:7632-7633` (socket table: fallbacks, the refusal and its fix), `docs/SECURITY-INVARIANTS.md` I62 **Why** (the `/tmp` sentence) and I50 bound 1 (`<tmpdir>/nimbus-<euid>`; a `/tmp` read grant still exposes the socket to the same-uid forwarder — unchanged bound), `docs/sandbox.md:132`, `docs/architecture.md` (slices S1–S5), `docs/roadmap.md` S5 ticked and the redesign closed, `docs/CHANGELOG.md` (with the compatibility note), the `nimbus-ipc` skill, any `packages/docs` page naming the socket path (`grep -rn "nimbus-gateway.sock" packages/docs/src`).

- [ ] `bun run preflight:fast` green → commit `docs: …`.

---

**Rulings carried:** proof logic untouched; no new invariant (S5 hardens the location I62's **Why** names) — revisit only if the whole-branch review argues the check is a defence a future change could silently drop.

**Antigravity review (2026-12-03), folded in:** check at dial time in `connectUnix` before the Bun/node branch (C1, C2); `fallbackDirPath` unconditional so a hand-set path in the folder is checked (C3); normalised folder comparison incl. macOS `/private/tmp` (C4); effective uid everywhere (C5); bridge logs the refusal (I6); `symlink_metadata` + fixed check order (I7); 3-digit octal (I8); `CreateIpcServerOptions` in `options.ts` (I9); compatibility note qualified (I10); demo socket name (M11); added tests (M12). One correction to the review: the CLI needs no check of its own — `ProvingIpcClient` extends the client library's `IPCClient`, so the library's dial-time check covers it.
