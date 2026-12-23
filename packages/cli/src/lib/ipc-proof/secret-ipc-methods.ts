/**
 * The CLI's copy of the gateway's `ipc/proof/secret-ipc-methods.ts`, held equal by
 * `scripts/ci/ipc-proof-parity.test.ts`. `ProvingIpcClient` holds any of these until the
 * connection has proven the gateway.
 *
 * IPC methods that carry a secret in their params or their result (design
 * `2026-12-02-ipc-secret-channel-design.md` §4). A client proves the gateway before calling one
 * (`session.prove` / `session.proveClient`); the CLI keeps an equal copy, held equal by
 * `scripts/ci/ipc-proof-parity.test.ts`. The gateway-side refusal of unproven calls and the drift
 * guard over handler sources land in slice 4.
 */
export const SECRET_IPC_METHODS: ReadonlySet<string> = new Set([
  "connector.auth",
  "vault.set",
  "vault.get",
  "extension.credentialSet",
  "toolgen.credentialSet",
  "toolgen.create",
  "scim.setToken",
  "teamvault.put",
  "clip.pair",
  "lan.openPairingWindow",
  // The backup passphrase (export and import) and a one-time federation pairing code (S4 sweep).
  "data.export",
  "data.import",
  "federation.pair",
]);

/**
 * Whether `method` runs only on a proven connection: the secret-carrying ones, and all of `honeytoken.*`, which say
 * which local files hold planted decoys and can remove them, so they would disarm the detector (I69).
 */
export function needsProvenConnection(method: string): boolean {
  return SECRET_IPC_METHODS.has(method) || method.startsWith("honeytoken.");
}
