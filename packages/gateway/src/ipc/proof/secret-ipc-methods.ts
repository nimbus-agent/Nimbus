/**
 * IPC methods that carry a secret in their params or their result (I62). A client proves the
 * gateway before calling one (`session.prove` / `session.proveClient`); the CLI keeps an equal copy,
 * held equal by `scripts/ci/ipc-proof-parity.test.ts`. `ipc/server/server.ts` refuses an unproven
 * call before any routing, and `scripts/structure-audit/secret-ipc-drift.ts` finds a handler whose
 * method is missing here.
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
