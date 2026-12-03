# IPC Secrets S3 — `@nimbus-dev/client` Proves the Gateway — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `@nimbus-dev/client` proves the gateway (S1's handshake) before it sends any secret-carrying method, so `NimbusClient.connectorAuth()` never hands a token to an impostor; the release reaches Nimbus (and nimbus-vscode) through pin bumps.

**Architecture:** In the client repo (`C:\gitrep\nimbus-client`, MIT, published to npm by release-please + OIDC), a pure `src/ipc-proof.ts` (crypto, key-file name, method list, the proof flow over an abstract call) and a `ProvingIPCClient extends IPCClient` (`src/proving-ipc-client.ts`) that holds secret methods until its connection is proven, mirroring the CLI's `ProvingIpcClient` (`Nimbus/packages/cli/src/lib/ipc-proof/proving-ipc-client-impl.ts`). `NimbusClient.open` builds a `ProvingIPCClient`. In Nimbus, the CLI pin moves to the new minor, the parity test also holds the client's copy equal, and the reconnect-race test waits that #98 made unnecessary go.

**Tech Stack:** TypeScript strict, `node:crypto` (`createHmac`, `createHash`, `timingSafeEqual`, `randomBytes`) — Node-compatible, no new dependency; Bun test; release-please.

**Spec:** `docs/superpowers/specs/2026-12-02-ipc-secret-channel-design.md` (this branch), §5.2–5.4, §9 slice 3 and the compatibility note in §8 (`connectorAuth()` is the only secret method on `NimbusClient`).

## Global Constraints

- Proof bytes exactly S1's: HMAC-SHA256 over `UTF-8(label) ‖ 0x00 ‖ clientNonce(32) ‖ serverNonce(32)`, labels `nimbus-ipc-v1/server` / `nimbus-ipc-v1/client`, 64 lowercase hex on the wire; vectors: key = 0..31, cn = 32..63, sn = 64..95 → server `48f387e1034272dbbb6114055bd8b62515c11605760bb982a117c52bf9458eb8`, client `8411e0574e5107a07a3d61bd88a19d320b21ed1be58a6a10309dfadfcaa72a09`; key file `ipc-proof-<16 hex sha256(socketPath, lower-cased on win32)>.key` (`/run/user/1000/nimbus-gateway.sock` → `ipc-proof-0eb3b2fc3e3374dc.key`, `\\.\pipe\nimbus-gateway` → `ipc-proof-cc8c33c3b314ce21.key`).
- The client repo's rules (`nimbus-client/CLAUDE.md`, `.claude/commands/nimbus-client-boundaries.md`): one runtime dependency (`@nimbus-dev/sdk`) — add none; Node-compatible (`node:*` only, no Bun API in `src/`); no `any`; `NimbusClient` and `MockClient` both `implements NimbusClientLike`; socket tests through `test/_socket-harness.ts` with every wait bounded; build before typecheck.
- Error messages are fixed text with no path, key, nonce or proof (a library's errors get logged by its users).
- Release: client commits are Conventional Commits and the commit message survives the squash (inverse of Nimbus); this is a `feat` → 0.20.0 under `bump-minor-pre-major`. Never publish from a laptop; never add an npm token.
- The gateway still accepts unproven calls (S4). **Behaviour change, not a break** (the same ruling as the CLI in S1): against a gateway older than S1, `connectorAuth()` now throws `GatewayProofError` (`key-missing` / `outdated`) naming the restart, and the next gateway start fixes it; against a demo gateway (`NIMBUS_DEMO=1`, whose data dir the client's `paths.ts` does not derive) the caller passes `NimbusClientOptions.keyPath`. `NIMBUS_CONFIG_DIR` moves only the config dir, never the data dir, so it does not affect the key path. README and the release notes say both.
- Ruling carried from S1/S2: a server-proof mismatch with a changed key file is `restarted` (fail, the caller retries) rather than §5.2's "re-read and retry on a new connection" — the CLI and the desktop bridge already behave so; one client must not differ.

## Review Focus

1. **A gateway older than S1** (no key file; `session.prove` → -32601): `connectorAuth()` throws `GatewayProofError` (`key-missing` / `outdated`) and sends nothing; every non-secret method keeps working.
2. **Reconnect on one `NimbusClient`** (the #98 race): a proof is per connection; `disconnect()`/`connect()` and a server close clear it; a failed older proof never clears a newer one.
3. **Two concurrent `connectorAuth()` calls**: one handshake.
4. **No data dir derivable** (`getNimbusPaths()` throws on Windows without `APPDATA`/`LOCALAPPDATA`): the client still opens; only a secret call fails, with `key-missing`.
5. **A demo gateway / relocated data dir**: `NimbusClientOptions.keyPath` overrides the derived path (the client's `paths.ts` ignores `NIMBUS_DEMO`, boundaries skill §1).

---

### Task 1 (nimbus-client): the proof — `src/ipc-proof.ts`

**Files:** Create `src/ipc-proof.ts`, `src/ipc-proof.test.ts`.

**Interfaces — Produces:**
`export const SECRET_IPC_METHODS: ReadonlySet<string>` (the gateway's ten);
`export const PROOF_LABEL_SERVER`, `PROOF_LABEL_CLIENT`;
`export function computeProof(key: Uint8Array, label: string, cn: Uint8Array, sn: Uint8Array): Uint8Array`;
`export function proofMatches(expected: Uint8Array, got: Uint8Array): boolean` (constant time, `timingSafeEqual`, length checked first; also used for the key re-read comparison);
`export function parseHex32(v: unknown): Uint8Array | undefined` (exactly 64 lowercase hex);
`export function proofKeyFileName(socketPath: string, platform: NodeJS.Platform): string`;
`export type GatewayProofErrorKind = "key-missing" | "impostor" | "restarted" | "refused" | "unavailable" | "outdated" | "no-answer" | "connection-lost"`;
`export class GatewayProofError extends Error { readonly kind: GatewayProofErrorKind }` with one fixed message per kind (CLI wording, minus the path);
`export async function proveGateway(io: { call: (method: string, params: unknown) => Promise<unknown>; readKey: () => Uint8Array | undefined; disconnect: () => Promise<void>; isTimeout: (e: unknown) => boolean }, opts: { timeoutMs: number }): Promise<void>` — the CLI's `runProof` + `proofCall` + `proofFailure` logic, with the disconnect inside (§5.2 step 3): read key (absent → `key-missing`, nothing sent); `session.prove`; mismatch → `disconnect()`, re-read, changed (compared with `timingSafeEqual`, not hex strings) → `restarted`, else `impostor`; a per-step timeout, or a transport error `isTimeout` recognises (the caller's own `requestTimeoutMs` firing first) → `disconnect()` and `no-answer`; `session.proveClient`; `{proven:true}` else `refused`; JSON-RPC -32601 → `outdated`, message `ERR_PROOF_UNAVAILABLE` → `unavailable`, other JSON-RPC error → `refused`, non-JSON-RPC error → `connection-lost`, per-step timeout → `no-answer`.

- [ ] **Step 1: failing tests** — both proof vectors; both key-file vectors (win32 case-insensitive); `parseHex32` rejects upper case / 63 chars / non-string; `proofMatches` rejects a flipped bit and a short value; `SECRET_IPC_METHODS` has exactly the ten names; `proveGateway` against a scripted `call`: happy path (exact two methods; `clientProof` is the vector-computed proof for the nonce sent), key missing (call never invoked), -32601, unavailable, impostor, malformed reply, restarted, refused, `{proven:false}`, no-answer (a never-settling call with `timeoutMs: 20`, and a call rejecting with an error `isTimeout` accepts), connection-lost; `disconnect` is called for impostor / restarted / no-answer and not for the others; no-leak: no message contains `/`, `\`, `ipc-proof-` or a 16+ hex run.
- [ ] **Step 2: Run** `bun test src/ipc-proof.test.ts` — Expected: FAIL (module missing).
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** it — Expected: PASS; `bun run typecheck && bun run lint` clean.
- [ ] **Step 5: Commit** `feat: the gateway proof (IPC secrets S1 handshake) as a pure module`.

### Task 2 (nimbus-client): `ProvingIPCClient`, and `NimbusClient` uses it

**Files:** Create `src/proving-ipc-client.ts`, `src/proving-ipc-client.test.ts`; Modify `src/ipc-transport.ts` (two `protected` read accessors on `IPCClient`: `protected get isConnected(): boolean` and `protected get connectionGeneration(): number` over the existing private `connected` / `generation`; no behaviour change), `src/nimbus-client.ts` (`NimbusClientOptions.keyPath?: string`; `open` builds a `ProvingIPCClient`), `src/index.ts` (export `ProvingIPCClient`, `type ProvingIPCClientOptions`, `GatewayProofError`, `type GatewayProofErrorKind`, `SECRET_IPC_METHODS`, `PROOF_LABEL_SERVER`, `PROOF_LABEL_CLIENT`, `computeProof`, `parseHex32`, `proofKeyFileName` — the last five so Nimbus's parity test can import them; the package exposes only `.`), `README.md`.

**Interfaces — Consumes:** Task 1. **Produces:** `export type ProvingIPCClientOptions = IPCClientOptions & { keyPath?: string; proofTimeoutMs?: number; resolveDataDir?: () => string }` (`resolveDataDir` defaults to `() => getNimbusPaths().dataDir`; tests inject a throwing one); `export class ProvingIPCClient extends IPCClient` — `constructor(socketPath: string, opts?: ProvingIPCClientOptions)`; `call()` first checks `this.isConnected` (disconnected → the transport's own "IPC client is not connected", no key read), then holds a `SECRET_IPC_METHODS` method until this connection is proven (single-flight `proof` promise); the proof is cleared on `disconnect()` and on the transport's close, never in `connect()`; a failed proof clears it only if it is still the current one (identity guard); the `disconnect` it hands `proveGateway` disconnects only if `this.connectionGeneration` still equals the generation captured when the proof began (an older proof never tears down a newer connection). The effective proof timeout is `min(proofTimeoutMs, requestTimeoutMs)` when `requestTimeoutMs > 0`, and `isTimeout` recognises the transport's "IPC request timed out" error. Default `keyPath`: `join(getNimbusPaths().dataDir, proofKeyFileName(socketPath, process.platform))`, computed lazily per proof; if `getNimbusPaths()` throws, the proof fails `key-missing`. `proofTimeoutMs` default 10 000.

- [ ] **Step 1: failing tests** (fake gateway via `test/_socket-harness.ts` `serveNdjson` that implements S1's handshake against a temp key file; every wait bounded): a secret call sends `session.prove`, `session.proveClient`, then the call; a non-secret call sends no proof; two concurrent secret calls → one handshake; reconnect clears the proof (second secret call proves again); a server close clears it; an impostor (another key) gets no secret and the client disconnects; key missing → nothing sent and `GatewayProofError` `key-missing`; old gateway (-32601) → `outdated`, and `gateway.ping`-style plain calls still succeed; `NimbusClient.open({ socketPath, keyPath })` + `connectorAuth()` proves first (mock-free, real socket); `connect()` on a live proven client does not re-prove; the key file is read fresh after a reconnect (rewrite it between connections → the next proof uses the new key); a failed older proof never clears a newer one (white box, as the CLI's test); `no-answer` through the client (a gateway that never answers `session.prove`, `proofTimeoutMs: 50`) disconnects; a secret call while disconnected rejects with "IPC client is not connected" and reads no key; an older proof's disconnect after a reconnect leaves the new connection up; `resolveDataDir` throwing → the client still connects and a plain call works, a secret call fails `key-missing`; the `node:net` dial path is covered by the client repo's required Windows CI leg, where `connect()` always takes `connectWindows` (no test hook; the Unix `connectUnixNode` path needs Node, which `test/node-compat.test.ts` gates).
- [ ] **Step 2: Run** `bun test src/proving-ipc-client.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement**; update `README.md` (a "Proving the gateway" section naming `ProvingIPCClient`, `GatewayProofError`, `keyPath`, and that `NimbusClient` proves before `connectorAuth`), keeping `scripts/check-readme-surface.test.ts` green.
- [ ] **Step 4: Run** `bun run build && bun run typecheck && bun run lint && bun test` — Expected: PASS.
- [ ] **Step 5: Commit** `feat: NimbusClient proves the gateway before connectorAuth sends a secret`.

### Task 3 (nimbus-client): docs, PR, release

**Files:** `ROADMAP.md` (if it lists the proven channel), `.claude/commands/nimbus-client-boundaries.md` (§1 pins table re-derived; the proof constants as a fourth copy held by Nimbus's parity test), `CHANGELOG.md` is release-please's.

- [ ] **Step 1:** docs as above; the whole-branch review (fresh reviewer) and its fix pass.
- [ ] **Step 2:** open the PR with a Conventional `feat:` title (several commits squash under the PR title, and release-please parses it) and `gh pr merge --squash --auto`; wait for CodeRabbit; resolve its threads; on merge, merge the release-please PR (0.20.0, which also carries #98's fix) and confirm `npm view @nimbus-dev/client version` shows 0.20.0 and `npm view @nimbus-dev/client@0.20.0 dist.attestations` shows the provenance attestation.

### Task 4 (Nimbus): take the release

**Files:** `packages/cli/package.json` (`@nimbus-dev/client` → `^0.20.0`), `bun.lock`; `scripts/ci/ipc-proof-parity.test.ts` (import the client's exported `SECRET_IPC_METHODS`, labels via `computeProof` vectors and `proofKeyFileName`; assert equal to the gateway's on the fixed vectors); `packages/cli/src/lib/ipc-proof/proving-ipc-client-impl.test.ts` (drop the `disconnectFully` wait that worked around the reconnect race, so the test reconnects immediately — RED on 0.19.0, GREEN on 0.20.0); docs (`docs/roadmap.md` S3 ticked, `docs/CHANGELOG.md`, `docs/architecture.md` paragraph names the client).

- [ ] **Step 1:** bump the pin (`bun add` per the `nimbus-commands` dependency pre-flight), run the parity test and the CLI suite.
- [ ] **Step 2:** remove the wait; confirm the reconnect tests pass repeatedly (`--rerun-each 20`).
- [ ] **Step 3:** docs; `bun run preflight:fast`; PR with auto-merge.

### Task 5 (nimbus-vscode): the pin

`nimbus-vscode` calls no secret method, but a caret on 0.x never crosses a minor, so it would stay on 0.18/0.19 for good. Bump its `@nimbus-dev/client` pin to `^0.20.0` in its own PR (its tests run under vitest — `nimbus-vscode-runs-vitest-not-bun-test`).

## Out of scope

The gateway refusing unproven calls (S4); the client's `paths.ts` drift beyond the key path (`NIMBUS_DEMO`, `NIMBUS_CONFIG_DIR` — boundaries skill §1; `keyPath` is the override for those cases).
