# IPC secrets S1 — gateway handshake, key file, CLI proving — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The gateway publishes a per-start proof key and answers a two-step HMAC handshake; the CLI proves the gateway before it sends or receives any secret, and refuses otherwise. The gateway does **not** yet refuse unproven secret calls (that is slice 4).

**Architecture:** A gateway `ipc/proof/` folder holds the crypto, the key file and the per-connection state machine; `ipc/server/server.ts` publishes the key before listening, retires it after closing, and routes `session.prove` / `session.proveClient` beside `session.declareKind`. Windows protects the key file with an owner-only SDDL through `bun:ffi` (`advapi32`). The CLI gets a `ProvingIpcClient` (a subclass of `@nimbus-dev/client`'s `IPCClient`) that every CLI connection uses, which holds any secret method until the connection is proven.

**Tech Stack:** Bun 1.4+, TypeScript strict, `node:crypto` (`createHmac`, `randomBytes`), `bun:ffi` (Windows), `bun test`.

**Spec:** `docs/superpowers/specs/2026-12-02-ipc-secret-channel-design.md` (approved by the owner 2026-12-02). Read §4, §5.1, §5.2, §5.4 (CLI bullet), §7 before starting.

## Global Constraints

- No plaintext secret, key, nonce or proof in any log, error message, audit or egress text.
- Encodings exactly as spec §5.2: key file = exactly 64 lowercase hex chars, no newline; HMAC key = the 32 decoded bytes; nonces = 32 bytes, wire form exactly 64 lowercase hex; HMAC-SHA256 input = `UTF-8(label) ‖ 0x00 ‖ clientNonce(32) ‖ serverNonce(32)`; labels `nimbus-ipc-v1/server`, `nimbus-ipc-v1/client`; proofs on the wire as 64 lowercase hex, compared constant-time on raw bytes.
- Key file name `ipc-proof-<id>.key` in the gateway `dataDir`; `<id>` = first 16 hex chars of SHA-256 of the socket path (lower-cased first on Windows).
- Gateway constant-time compares use `util/timing-safe-compare.ts` (I10).
- `gateway` imports nothing from `cli`, and `cli` nothing from `gateway`; shared values are duplicated and held equal by a parity test under `scripts/`.
- New files < 500 lines; `platform/assemble.ts` (1953) and `sync/scheduler.ts` (1057) must not grow — this slice needs no change to either.
- No `any`; `unknown` for wire data. PAL rule: Windows-only code lives under `packages/gateway/src/platform/`.
- Never commit on `main`; check `git rev-parse --abbrev-ref HEAD` before each commit. Branch: `dev/asaf/ipc-secrets-s1` from `origin/main` in a fresh worktree (`bun install`, `bun run build:sandbox-helper:win32`).

## Plan rulings (deviations from the spec, decided here)

- **Rotation retry (spec §5.2 "retries on a new connection"):** the key is written before the gateway listens, and the CLI reads it **after** connecting, so a rotated key means the connection it proved on is already dead. The CLI therefore, on a server-proof mismatch, first disconnects (spec §5.2: close and send nothing further), then re-reads the key once; if the file changed, it reports "the gateway restarted; run the command again" (no automatic reconnect); if unchanged, it reports an impostor. Cost if wrong: a user re-runs one command.
- **Secret list in slice 1:** `SECRET_IPC_METHODS` (spec §4, ten methods) ships now because the CLI needs it; the gateway gate and the drift guard are slice 4.

## Review Focus

1. A gateway from the previous release (no key file) is still running after the user upgrades the CLI → secret commands refuse with "restart the gateway" and exit 1; non-secret commands work. Test in Task 6.
2. Linux distro with `umask 002`, so `dataDir` is `0775` → the gateway tightens it to `0700` and proof works. Test in Task 2.
3. Windows: a CLI is reading the old key file while a restarting gateway renames the new one over it → the rename retry succeeds. Test in Task 3.
4. One CLI process makes two secret calls at once on one connection (for example `init` applying several connectors) → one handshake, both calls proceed. Test in Task 5.
5. Demo mode: a demo-rooted CLI finds the demo gateway's key (both use the demo `dataDir`). Test in Task 5.

---

### Task 1: Gateway proof crypto

**Files:**
- Create: `packages/gateway/src/ipc/proof/ipc-proof-crypto.ts`
- Test: `packages/gateway/src/ipc/proof/ipc-proof-crypto.test.ts`

**Interfaces:**
- Produces:
  - `PROOF_LABEL_SERVER = "nimbus-ipc-v1/server"`, `PROOF_LABEL_CLIENT = "nimbus-ipc-v1/client"`
  - `parseHex32(value: unknown): Uint8Array | undefined` (exactly 64 lowercase hex → 32 bytes, else `undefined`)
  - `toHex(bytes: Uint8Array): string` (lowercase)
  - `newNonce(): Uint8Array` (32 random bytes)
  - `computeProof(key: Uint8Array, label: string, clientNonce: Uint8Array, serverNonce: Uint8Array): Uint8Array`
  - `proofMatches(expected: Uint8Array, received: Uint8Array): boolean` through a new `bytesEqualConstantTime(a: Uint8Array, b: Uint8Array): boolean` added to `util/timing-safe-compare.ts` (false on length mismatch, else `node:crypto` `timingSafeEqual`; that file exports only string compares today) with its own test in `util/timing-safe-compare.test.ts`
  - `proofKeyFileName(socketPath: string, platform: NodeJS.Platform): string`

- [ ] **Step 1: Write the failing tests**

```ts
const K = Uint8Array.from({ length: 32 }, (_, i) => i);
const C = Uint8Array.from({ length: 32 }, (_, i) => 32 + i);
const S = Uint8Array.from({ length: 32 }, (_, i) => 64 + i);
test("server and client proofs match the fixed vectors", () => {
  expect(toHex(computeProof(K, PROOF_LABEL_SERVER, C, S))).toBe(
    "48f387e1034272dbbb6114055bd8b62515c11605760bb982a117c52bf9458eb8");
  expect(toHex(computeProof(K, PROOF_LABEL_CLIENT, C, S))).toBe(
    "8411e0574e5107a07a3d61bd88a19d320b21ed1be58a6a10309dfadfcaa72a09");
});
test("parseHex32 accepts only 64 lowercase hex chars", () => {
  expect(parseHex32("ab".repeat(32))).toHaveLength(32);
  for (const bad of ["", "ab".repeat(31), "AB".repeat(32), "zz".repeat(32), `${"ab".repeat(32)}\n`, 42, null])
    expect(parseHex32(bad)).toBeUndefined();
});
test("key file name is keyed by socket path, case-folded on Windows", () => {
  expect(proofKeyFileName("/run/user/1000/nimbus-gateway.sock", "linux")).toBe("ipc-proof-0eb3b2fc3e3374dc.key");
  expect(proofKeyFileName(String.raw`\\.\pipe\nimbus-gateway`, "win32")).toBe("ipc-proof-b5654b512507edb8.key");
  expect(proofKeyFileName(String.raw`\\.\PIPE\Nimbus-Gateway`, "win32")).toBe("ipc-proof-b5654b512507edb8.key");
});
test("proofMatches is false on any differing byte and on length mismatch", () => { /* … */ });
```

(The vectors were computed independently with Python `hmac`/`hashlib`; do not recompute them from the implementation.)

- [ ] **Step 2: Run, expect FAIL** — `bun test packages/gateway/src/ipc/proof/ipc-proof-crypto.test.ts` → module not found.
- [ ] **Step 3: Implement** with `node:crypto` `createHmac("sha256", key)` and `randomBytes(32)`.
- [ ] **Step 4: Run, expect PASS.**
- [ ] **Step 5: Commit** `feat(gateway): IPC proof crypto with fixed test vectors`.

### Task 2: Gateway key file (POSIX path and the publish/retire lifecycle)

**Files:**
- Create: `packages/gateway/src/ipc/proof/ipc-proof-key-file.ts`
- Test: `packages/gateway/src/ipc/proof/ipc-proof-key-file.test.ts`

**Interfaces:**
- Consumes: Task 1 `proofKeyFileName`, `toHex`; Task 3 `writeOwnerOnlyFileWin32` / `verifyOwnerOnlyFileWin32` (Task 3 lands after this one; until then the win32 branch returns `{ status: "unavailable", reason: "windows-acl-not-built" }` and Task 3 replaces it).
- Produces:
  - `type ProofKeyStatus = { status: "ready"; key: Uint8Array; path: string } | { status: "unavailable"; reason: string }`
  - `publishProofKey(opts: { dataDir: string; socketPath: string; platform: NodeJS.Platform; log?: (msg: string) => void }): ProofKeyStatus`
  - `retireProofKey(path: string): void` (best-effort unlink)

Behaviour (spec §5.1): new 32-byte key; temp file `<name>.<random hex>.tmp` in `dataDir`, opened `"wx"` with mode `0o600`; key written as 64 lowercase hex chars with no newline; `renameSync` over the final name; then the check. POSIX check: `lstat` of the file → `isFile()`, not a symlink, `uid === process.getuid()`, `(mode & 0o777) === 0o600`; `lstat` of `dataDir` → owned by the uid; if it is group- or other-writable, `chmodSync(dataDir, 0o700)` and log `ipc proof: tightened <dataDir> to 0700`; owned by someone else → unavailable. On any failure after the write: unlink the key file and return `unavailable`. `reason` is a short fixed phrase with the path (never the key).

- [ ] **Step 1: Failing tests** (POSIX-only tests skip on `win32` with `test.skipIf(process.platform === "win32")`; every other test runs everywhere):
  - `publishes a 64-hex key file named for the socket, mode 0600` — reads the file back: matches `/^[0-9a-f]{64}$/`, decoded equals `status.key`.
  - `a new key on every publish` — two publishes give different keys, same path.
  - `group-writable dataDir is tightened to 0700, then ready` (Review Focus 2) — `chmodSync(dir, 0o775)` first.
  - `a pre-existing symlink at the key path is replaced, never followed` — the symlink target's contents are unchanged after publish.
  - `unavailable leaves no key file behind` — inject a failing check (pass a `dataDir` owned check that fails via a test seam `opts.uid`), assert `existsSync(path) === false`.
  - `retireProofKey removes the file and tolerates a missing one`.
  - `no key bytes in any log line` — capture `log`, assert no line contains `toHex(status.key)`.
- [ ] **Step 2: Run, expect FAIL.**
- [ ] **Step 3: Implement** `publishProofKey` / `retireProofKey` in `ipc-proof-key-file.ts`. Add an optional `uid?: number` to the options for the test seam only.
- [ ] **Step 4: Run, expect PASS** (POSIX cases verified on the Linux and macOS CI legs; run `bun run verify:docker --changed` locally for Linux).
- [ ] **Step 5: Commit** `feat(gateway): per-start IPC proof key file`.

### Task 3: Windows owner-only key file (FFI)

**Files:**
- Create: `packages/gateway/src/platform/win32-owner-only-file.ts`
- Test: `packages/gateway/src/platform/win32-owner-only-file.test.ts`
- Modify: `packages/gateway/src/ipc/proof/ipc-proof-key-file.ts` (win32 branch)

**Interfaces:**
- Produces:
  - `currentUserSidString(): string` (`OpenProcessToken` + `GetTokenInformation(TokenUser)` + `ConvertSidToStringSidW`)
  - `ownerOnlySddl(sid: string): string` → `` `O:${sid}D:P(A;;FA;;;${sid})` ``
  - `writeOwnerOnlyFileWin32(path: string, contents: string): void` — `ConvertStringSecurityDescriptorToSecurityDescriptorW(ownerOnlySddl(sid))` → `CreateFileW(path, GENERIC_WRITE, 0, &SECURITY_ATTRIBUTES, CREATE_NEW, FILE_ATTRIBUTE_NORMAL)` → `WriteFile` → `CloseHandle` → `LocalFree`. The file is born with the DACL; nothing is set by path afterwards.
  - `verifyOwnerOnlyFileWin32(path: string): boolean` — `GetNamedSecurityInfoW(OWNER|DACL)` → `ConvertSecurityDescriptorToStringSecurityDescriptorW`, then a pure `isOwnerOnlySddl(sddl: string, sid: string): boolean` that accepts exactly `O:<sid>D:P` or `O:<sid>D:PAI`, followed by exactly one ACE `(A;;FA;;;<sid>)` or `(A;;0x1f01ff;;;<sid>)` with empty ACE flags (so no `ID`-inherited ACE), and nothing else. This covers spec §5.1: owner is self, DACL protected, exactly one allow ACE for self, no deny ACEs, and an ACL-less volume fails. `isOwnerOnlySddl` gets table tests on every platform (accepted forms; a deny ACE; a second ACE; an `ID` flag; another owner; `D:` without `P`).
- Follow `vault/win32.ts` for the `bun:ffi` pattern (`dlopen`, `ptr`, UTF-16LE buffers, `LocalFree`). Load `advapi32.dll` lazily inside the functions, so non-Windows imports never `dlopen`.

Key-file win32 branch: temp file via `writeOwnerOnlyFileWin32`; rename through an injectable `rename?: (from: string, to: string) => void` option (default `renameSync`) with up to 5 attempts, sleeping 50 ms between them synchronously (`Atomics.wait` on a scratch `Int32Array`), retried only on `EBUSY`/`EACCES`/`EPERM`; then `verifyOwnerOnlyFileWin32` on the final path; on any failure unlink the temp and final files and return `unavailable`.

- [ ] **Step 1: Failing tests** (`describe.skipIf(process.platform !== "win32")`):
  - `the SID string looks like S-1-5-…` — `/^S-1-5-\d+(-\d+)+$/`.
  - `a written file verifies as owner-only`.
  - `a file with an inherited ACL does not verify` — `writeFileSync` a plain file in the temp dir → `false`.
  - `the key file in a temp dataDir is ready on Windows` — `publishProofKey` on `win32` → `status === "ready"` and `verifyOwnerOnlyFileWin32(path) === true`.
  - `a rename that fails twice with EBUSY then succeeds is ready` (Review Focus 3) — inject `rename` that throws an `EBUSY` error twice, then calls `renameSync`.
  - `a rename that always fails is unavailable and leaves no temp or key file` — inject a `rename` that always throws `EBUSY`.
  - `a real reader holding the old key file does not hang or leak` — publish, `openSync(path, "r")`, publish again, `closeSync`; expect `ready` or `unavailable`, and no `*.tmp` left in the directory. This test records what Bun's read open shares; the injected tests prove the retry.
- [ ] **Step 2: Run, expect FAIL** (on this Windows machine).
- [ ] **Step 3: Implement**, then replace Task 2's placeholder win32 branch.
- [ ] **Step 4: Run** Task 2 and Task 3 tests, expect PASS; `bun run audit:cross-platform` clean.
- [ ] **Step 5: Commit** `feat(gateway): owner-only key file on Windows through advapi32`.

### Task 4: Gateway handshake state machine, server wiring, secret list, LAN denial

**Files:**
- Create: `packages/gateway/src/ipc/proof/ipc-proof-sessions.ts`
- Create: `packages/gateway/src/ipc/proof/secret-ipc-methods.ts`
- Modify: `packages/gateway/src/ipc/server/server.ts` (start/stop/dispatch/disconnect; stays < 500 lines)
- Modify: `packages/gateway/src/ipc/server/options.ts` (`proofKey?: ProofKeyPublisher` test seam)
- Modify: `packages/gateway/src/ipc/server/context.ts` (`isProven(clientId): boolean` on `ServerCtx`, for slice 4)
- Modify: `packages/gateway/src/ipc/lan-rpc.ts` (deny `session.prove`, `session.proveClient`)
- Test: `packages/gateway/src/ipc/proof/ipc-proof-sessions.test.ts`, `packages/gateway/src/ipc/server/server-proof.test.ts`, the LAN test in `ipc/lan-rpc.test.ts`

**Interfaces:**
- Consumes: Tasks 1–3.
- Produces:
  - `SECRET_IPC_METHODS: ReadonlySet<string>` = `connector.auth`, `vault.set`, `vault.get`, `extension.credentialSet`, `toolgen.credentialSet`, `toolgen.create`, `scim.setToken`, `teamvault.put`, `clip.pair`, `lan.openPairingWindow`.
  - `class IpcProofSessions { prove(clientId: string, clientNonceHex: unknown, key: Uint8Array | undefined): { serverNonce: string; serverProof: string }; proveClient(clientId: string, clientProofHex: unknown, key: Uint8Array | undefined): { proven: true }; isProven(clientId: string): boolean; forget(clientId: string): void }`
  - Errors: `RpcMethodError(-32000, "ERR_PROOF_UNAVAILABLE")` when the key is undefined; `RpcMethodError(-32000, "ERR_PROOF_REFUSED")` for every refusal. Never include params in either message.
  - `type ProofKeyPublisher = { publish(): ProofKeyStatus; retire(): void }`; the default is built in `createIpcServer` from `options.dataDir` + `options.listenPath`. With no `dataDir`, the key is undefined, so proof is unavailable.

State machine exactly as spec §5.2 (`none → challenged → proven | failed`; one attempt per challenge; any out-of-order call → `failed`; `failed` is final; transitions are synchronous). `server.ts`: `start()` calls `publish()` before binding and logs one line `ipc proof: ready` or `ipc proof: unavailable (<reason>)`; `stop()` calls `retire()` after the listener and sockets are closed **on both branches** (the win32 `netServer` branch returns early today, so `retire()` goes before that `return` and at the end of the Unix branch, or `stop()` is restructured with a `finally`); a server-proof test asserts the key file is gone after `stop()` on every CI leg; `dispatchMethod` handles the two methods right after `session.declareKind`; the disconnect callback calls `forget`.

- [ ] **Step 1: Failing tests**
  - Sessions: `happy path proves the connection`; `proveClient before prove → REFUSED and failed`; `wrong client proof → REFUSED, then a correct one is still refused` (single use); `second prove → REFUSED`; `malformed nonce (empty, short, uppercase, non-hex, number) → REFUSED`; `no key → UNAVAILABLE`; `forget clears state`; `proof on connection A does not prove connection B`; `server proof verifies with the client's own computeProof` (Task 1 vectors path).
  - Server (`server-proof.test.ts`, a real `createIpcServer` on a temp socket with a temp `dataDir`, raw socket client): `key file exists after start and is gone after stop`; `a raw client completes the handshake reading the key file`; `two connections are independent`; `pipelined prove + proveClient-with-a-guessed-proof is refused` (written in one chunk); `no secret or key bytes in the server log capture`.
  - LAN: `session.prove and session.proveClient are refused over LAN`.
- [ ] **Step 2: Run, expect FAIL.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `bun test packages/gateway/src/ipc` → PASS; `bun run audit:file-size` clean.
- [ ] **Step 5: Commit** `feat(gateway): session.prove handshake on the local IPC socket`.

### Task 5: CLI `ProvingIpcClient`

**Files:**
- Create: `packages/cli/src/lib/ipc-proof/proof-crypto.ts` (the CLI copy of Task 1's crypto API, same names and the same vectors in its test)
- Create: `packages/cli/src/lib/ipc-proof/secret-ipc-methods.ts` (the same ten names)
- Create: `packages/cli/src/lib/ipc-proof/proving-ipc-client.ts`
- Create: `packages/cli/src/lib/ipc-proof/fake-proof-gateway.test-support.ts` (test-only: a fake socket server that answers `session.prove*` with a given key and records every byte it receives)
- Modify: `packages/cli/src/lib/rpc-timeouts.ts` (`createIpcClient` returns `ProvingIpcClient`)
- Modify: every non-test `new IPCClient(` in `packages/cli/src` (18 files on 2026-12-02: `admin.ts`, `deploy*.ts`, `doctor.ts`, `expert.ts`, `metrics.ts`, `preflight.ts`, `scim.ts`, `search.ts`, `session.ts`, …) → `createIpcClient(...)` or `new ProvingIpcClient(...)`
- Test: `packages/cli/src/lib/ipc-proof/*.test.ts`, `packages/cli/src/lib/ipc-proof/no-raw-ipc-client.test.ts`

**Interfaces:**
- Produces:
  - `class ProvingIpcClient extends IPCClient { constructor(socketPath: string, opts?: IPCClientOptions & { keyPath?: string; platform?: NodeJS.Platform }); override call<T>(method: string, params?: unknown): Promise<T>; override disconnect(): Promise<void> }` — keep the base class's generic signature exactly (callers use `client.call<{ sessionId: string }>(...)`).
    - `IPCClient.socketPath` and `connected` are `private`; the subclass keeps its own `socketPath` copy from the constructor.
    - The proven flag and the in-flight proof promise are cleared in the `disconnect()` override and in an `onClose(...)` listener registered in the constructor, **not** in `connect()` (the base `connect()` returns early when already connected, so clearing there would trigger a second `session.prove` on a live connection, which the gateway refuses). The base class never calls `this.call()` internally, so `super.call` inside `ensureProven()` cannot recurse.
    - `call()`: when `method` is in the CLI's `SECRET_IPC_METHODS`, it first awaits a single-flight `ensureProven()`; otherwise it passes straight through.
    - `ensureProven()`: reads the key file fresh (default path `join(getCliPlatformPaths().dataDir, proofKeyFileName(socketPath, process.platform))`), then `super.call("session.prove")`, verifies the server proof, and `super.call("session.proveClient")`. On a server-proof mismatch it re-reads the key once (plan ruling).
  - `class GatewayProofError extends Error` with `kind: "key-missing" | "impostor" | "restarted" | "refused"` and exact messages:
    - key-missing: `Could not verify the Nimbus gateway: its proof key (<keyPath>) is missing or unreadable, so the secret was not sent. If the gateway was started by an older Nimbus, restart it: nimbus stop && nimbus start`
    - impostor: `Something other than your Nimbus gateway is answering on <socketPath>. The secret was not sent.`
    - restarted: `The Nimbus gateway restarted while connecting. The secret was not sent; run the command again.`
    - refused: `The Nimbus gateway refused the proof. The secret was not sent.`
  - CLI commands surface `GatewayProofError.message` on stderr with exit 1 through their existing error paths; check one (`vault set`) end to end in Task 6.

- [ ] **Step 1: Failing tests** (using the fake gateway support)
  - `a secret method is sent only after the proof completes` — the fake records the order of methods: `session.prove`, `session.proveClient`, `vault.set`.
  - `a non-secret method sends no handshake`.
  - `wrong key at the fake → impostor error, and the recorded bytes do not contain the secret` — `vault.set` with value `"tok-NEVER-SENT"`; assert `!received.includes("tok-NEVER-SENT")`.
  - `missing key file → key-missing error, nothing sent beyond connect`.
  - `key file changed between the two reads → restarted error`.
  - `two concurrent secret calls share one handshake` (Review Focus 4) — the fake counts `session.prove` = 1.
  - `reconnect clears the proof` — connect, prove, disconnect, connect, call a secret method → a second handshake is recorded.
  - `connect() on a live proven client does not re-prove` — prove, call `connect()` again, call a secret method → exactly one `session.prove` recorded.
  - `a server close clears the proof` — the fake closes the socket after proving; reconnecting and calling a secret method records a second handshake.
  - `the impostor path disconnects` — after the wrong-key failure, the fake sees the socket closed.
  - `the key file is read fresh for each proof` — change the file between two connections; the second proof uses the new key.
  - `demo paths resolve the demo gateway's key` (Review Focus 5) — with the demo env (`demoModeRequested`), the default key path is under `deriveDemoPaths(...).dataDir`.
  - `no-raw-ipc-client.test.ts`: scans `packages/cli/src/**/*.ts` (excluding `*.test.ts` and `*.test-support.ts`) and fails on `new IPCClient(` outside `proving-ipc-client.ts` (`packages/cli/src/ipc-client/index.ts` is a pure re-export today; if it ever constructs one, it counts), and on `new NimbusClient(` / `NimbusClient.open(` anywhere (they would build an unproven connection).
- [ ] **Step 2: Run, expect FAIL.**
- [ ] **Step 3: Implement**, then replace the raw constructions.
- [ ] **Step 4: Run** `bun test packages/cli` → PASS. Any existing CLI test whose fake gateway answers a secret method now fails on `session.prove`: give it the fake-proof support (a key file in its temp `dataDir`, or pass `keyPath`), never a bypass flag in production code.
- [ ] **Step 5: Commit** `feat(cli): prove the gateway before sending or receiving a secret`.

### Task 6: Parity, end to end, docs

**Files:**
- Create: `scripts/ci/ipc-proof-parity.test.ts`
- Create: `packages/cli/test/e2e/ipc-proof.e2e.test.ts` (follow the existing CLI e2e layout and helpers: a real gateway subprocess in a temp root)
- Modify: `docs/architecture.md` (IPC catalogue: `session.prove`, `session.proveClient`; a short "Proven local channel (S1)" note linking the spec's rule), `docs/CHANGELOG.md`, `docs/roadmap.md` (a post-Phase-8 hardening row: "Proven local channel for secrets over IPC", S1 ticked, S2–S5 open), `docs/cli-reference.md` (the new error messages under `vault`/`connector auth` troubleshooting), plus `README`/`CLAUDE.md`/`GEMINI.md` only if a status line there becomes false.

- [ ] **Step 1: Failing tests**
  - Parity: the gateway's and the CLI's `SECRET_IPC_METHODS` are equal sets; both crypto modules give the same `computeProof` and `proofKeyFileName` outputs on the fixed vectors.
  - E2E: `vault set` then `vault get` against a real gateway succeed and the value round-trips; with the gateway's key file deleted while it runs, `vault get` exits 1 with the key-missing message and the value is not printed (Review Focus 1); `nimbus status` still works in that state.
- [ ] **Step 2: Run, expect FAIL**, then implement any missing wiring.
- [ ] **Step 3: Docs.** `bun run audit:doc-refs` and `bun run audit:status-drift` clean.
- [ ] **Step 4: Verify** `bun run preflight:fast`, then the full suite (`bun run test:ci` or the full `preflight`); record known local-only failures in the ledger by name.
- [ ] **Step 5: Commit** `docs: proven local channel S1`. PR titled `feat: prove the gateway before secrets cross the local IPC (IPC secrets S1)`, not breaking: nothing an existing user does changes, except the one-time "restart the gateway" after an upgrade, which the message names.
