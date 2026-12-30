# I62 — a secret-carrying IPC method runs only on a local connection that completed the key-file proof

Part of [Nimbus Security Invariants](../SECURITY-INVARIANTS.md).

**Statement:** The gateway refuses every method in `SECRET_IPC_METHODS` (`packages/gateway/src/ipc/proof/secret-ipc-methods.ts`: `connector.auth`, `vault.set`, `vault.get`, `extension.credentialSet`, `toolgen.credentialSet`, `toolgen.create`, `scim.setToken`, `teamvault.put`, `clip.pair`, `lan.openPairingWindow`, `data.export`, `data.import`, `federation.pair`) on a connection that has not completed the S1 handshake (`session.prove`, then `session.proveClient`, against the per-start owner-only key file). The refusal is the fixed `ERR_CHANNEL_UNPROVEN` (JSON-RPC -32000, a fixed hint, never an echo of params), raised in `dispatchMethod` before any routing, so no dispatcher behind it is reachable unproven. A proof belongs to one connection (`clientId`); another connection from the same process is unproven. Every one of these methods is also on the LAN denylist for every peer, `connector.auth` included (owner ruling 2026-12-03): credentials enter only through a local client that proved the gateway. (The LAN server dispatches federation methods only, so none was reachable there; the denylist keeps it so if the LAN ever routes more.)

**Why:** Before IPC secrets S1–S4 a token crossed the local socket or pipe to whatever process answered on the gateway's name. On Windows the pipe name `\\.\pipe\nimbus-gateway` can be created by another user while the gateway is down, and on Linux without `XDG_RUNTIME_DIR` the socket fell back to the shared `/tmp` (since S5 it lives in a private `0700` folder, `<tmpdir>/nimbus-<uid>`, that the gateway creates and checks, `platform/socket-dir.ts`; the CLI, the desktop bridge and `@nimbus-dev/client` 0.22+ check it before they connect, while an app on client 0.21 relies on the gateway proof alone). The clients (CLI, desktop bridge, `@nimbus-dev/client` 0.21+) prove the gateway before they send; I62 makes the gateway refuse a client that did not, so "proven before any secret" is a property of the gateway, not a courtesy of each client.

**Wired at:**

- `packages/gateway/src/ipc/server/server.ts` `dispatchMethod`: the check right after `proof.tryHandle`, using the proof server's per-connection `isProven`.
- `packages/gateway/src/ipc/proof/channel-unproven.ts` (the refusal), `ipc/proof/ipc-proof-sessions.ts` (the per-connection state machine), `ipc/proof/ipc-proof-server.ts`.
- `packages/gateway/src/ipc/lan-rpc.ts`: every `SECRET_IPC_METHODS` entry is in `FORBIDDEN_OVER_LAN` (by namespace or by name).

**Anti-patterns:**

- Routing a secret-carrying method before the check (a new early branch in `dispatchMethod`, or a second IPC entry point that does not go through it).
- Adding a method that carries a secret in its params or its result without adding it to `SECRET_IPC_METHODS` (and to the CLI, desktop-bridge and `@nimbus-dev/client` copies the parity tests hold equal); the drift guard derives the set from the handlers and fails CI.
- Keying the proof on anything but the connection (a process id, a socket path, a client kind).
- Admitting one of these methods over LAN, or echoing a refused call's params in the error.

**Enforced by:** `packages/gateway/src/security-invariants/i62-proven-channel.test.ts` `describe("I62 ...")` — over a real server socket, every listed method is refused before the proof without echoing its params, a refused `vault.set` never reaches the Vault, the same connection is admitted after the proof while a second one is still refused, a non-secret method is unaffected, and LAN refuses every listed method for a write-capable peer; `ipc/server/server-proof.test.ts` (the handshake over a real socket); `scripts/ci/ipc-proof-parity.test.ts` and `packages/cli/src/lib/ipc-proof/client-proof-parity.test.ts` (the four copies of the list and the crypto agree).

**Stated bounds:** a process running as the same user, or as an administrator, can read the key file as it can the Vault: the proof defends against other users and impostors, not against your own account. The Windows pipe name can still be squatted for methods that carry no secret (an impostor feeding a client false data). The HTTP API routes none of these methods.
