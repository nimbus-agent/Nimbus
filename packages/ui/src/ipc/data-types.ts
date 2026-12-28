// The Data panel's IPC shapes (export, import, delete), moved out of `types.ts`, which may not grow.

export interface ExportPreflightResult {
  readonly lastExportAt: number | null;
  readonly estimatedSizeBytes: number;
  readonly itemCount: number;
}

export interface DeletePreflightResult {
  readonly service: string;
  readonly itemCount: number;
  readonly embeddingCount: number;
  readonly vaultKeyCount: number;
  /** `git_blame_line` rows, for `blame` and `filesystem` only (absent from older gateways). */
  readonly blameLineCount?: number;
  /** The people known only through this service, who go with it (absent from older gateways). */
  readonly peopleCount?: number;
}

export interface DataExportResult {
  readonly outputPath: string;
  readonly recoverySeed: string;
  readonly recoverySeedGenerated: boolean;
  readonly itemsExported: number;
  /**
   * Vault key NAMES the gateway left out of the backup because this build cannot read them (macOS
   * Vault recovery). Always an array here: the client turns an older gateway's missing field, or a
   * malformed one, into `[]`.
   */
  readonly skippedUnreadable: readonly string[];
}

/** A backup the owner chose in the shell's native dialog: a token for it, and its file name. */
export interface ImportPick {
  readonly token: string;
  readonly name: string;
}

export interface DataImportResult {
  readonly credentialsRestored: number;
  readonly oauthEntriesFlagged: number;
  /** The backup's index is staged and replaces the current one when the gateway next starts. */
  readonly indexRestorePending?: boolean;
  /** Set by the shell with `indexRestorePending`: it restarted its own gateway, or the owner must. */
  readonly gatewayRestart?: "restarting" | "manual";
}

export interface DataDeletePreflight {
  readonly service: string;
  readonly itemsToDelete: number;
  readonly itemHistoryRowsToDelete?: number;
  readonly blameLinesToDelete?: number;
  readonly vecRowsToDelete: number;
  readonly syncTokensToDelete: number;
  readonly vaultEntriesToDelete: number;
  readonly vaultKeys: readonly string[];
  readonly peopleToDelete?: number;
}

export interface DataDeleteResult {
  readonly preflight: DataDeletePreflight;
  readonly deleted: boolean;
}

export interface DataExportProgressPayload {
  readonly stage: string;
  readonly bytesWritten: number;
  readonly totalBytes?: number;
}

export interface DataImportProgressPayload {
  readonly stage: string;
  readonly bytesRead: number;
  readonly totalBytes?: number;
}

export interface DataImportCompletedPayload {
  readonly credentialsRestored: number;
}

export interface DataImportVersionIncompatibleData {
  readonly kind: "version_incompatible";
  readonly archiveSchemaVersion: number;
  readonly currentSchemaVersion: number;
  readonly relation: "archive_newer" | "archive_older_unsupported";
}
