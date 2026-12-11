export type ExtensionRunGrantErrorCode =
  | "ERR_EXTENSION_SERVICE_ID_INVALID"
  | "ERR_EXTENSION_SERVICE_ID_COLLISION"
  | "ERR_EXTENSION_GRANT_PATH_RELATIVE"
  | "ERR_EXTENSION_GRANT_PATH_MISSING"
  | "ERR_EXTENSION_GRANT_PROTECTED"
  | "ERR_EXTENSION_GRANT_SELF_WRITE"
  /** I52: `--network` named an entry the manifest does not declare; narrowing can only remove. */
  | "ERR_EXTENSION_GRANT_NETWORK_UNDECLARED"
  | "ERR_EXTENSION_NOT_FOUND"
  | "ERR_EXTENSION_RUN_DISABLED"
  | "ERR_EXTENSION_RUN_UNVERIFIED"
  | "ERR_EXTENSION_RUN_NO_DIGEST"
  | "ERR_EXTENSION_RUN_TREE_CHANGED"
  | "ERR_EXTENSION_RUN_NOT_APPROVED"
  | "ERR_EXTENSION_RUN_CHANGED"
  | "ERR_EXTENSION_RUN_NOT_MIGRATED"
  | "ERR_EXTENSION_RUN_POLICY"
  | "ERR_EXTENSION_RUN_START_FAILED"
  /** The `__nimbus-handshake` role refused the child's first exchange; the reason token follows. */
  | "ERR_EXTENSION_RUN_HANDSHAKE"
  | "ERR_EXTENSION_RUN_STOPPED"
  | "ERR_EXTENSION_RUNTIME_DISABLED"
  | "ERR_EXTENSION_ENTRY_OUTSIDE"
  | "ERR_EXTENSION_KEY_REVOKED"
  | "ERR_EXTENSION_TAKEN_DOWN"
  /** A starter pack has no code: it is never approved to run nor spawned. */
  | "ERR_EXTENSION_STARTER_PACK";

/** A refusal on the way to an extension run grant. The code leads the message, so a CLI shows it. */
export class ExtensionRunGrantError extends Error {
  readonly code: ExtensionRunGrantErrorCode;
  constructor(code: ExtensionRunGrantErrorCode, message: string) {
    super(`${code}: ${message}`);
    this.name = "ExtensionRunGrantError";
    this.code = code;
  }
}
