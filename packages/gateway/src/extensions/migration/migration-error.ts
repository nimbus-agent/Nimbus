/** The refusal the migration engine throws, and its closed set of codes. */

export type MigrationErrorCode =
  | "ERR_EXTENSION_MIGRATION_NOT_FOUND"
  | "ERR_EXTENSION_MIGRATION_NOT_PENDING"
  | "ERR_EXTENSION_MIGRATION_BUSY"
  | "ERR_EXTENSION_MIGRATION_NOT_APPROVED"
  | "ERR_EXTENSION_MIGRATION_FAILED"
  | "ERR_EXTENSION_MIGRATION_RUNTIME_DISABLED"
  | "ERR_EXTENSION_MIGRATION_NO_REGISTRY"
  | "ERR_EXTENSION_MIGRATION_BUNDLED";

/** A refusal from the migration engine. The code leads the message, so a CLI shows it. */
export class MigrationError extends Error {
  readonly code: MigrationErrorCode;
  constructor(code: MigrationErrorCode, message: string) {
    super(`${code}: ${message}`);
    this.name = "MigrationError";
    this.code = code;
  }
}
