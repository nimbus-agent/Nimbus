/** What `extension.checkForUpdates`, `extension.update` and `migration.list` reply. */

export interface AvailableUpdateUi {
  readonly id: string;
  readonly displayName: string;
  readonly fromVersion: string;
  readonly toVersion: string;
  readonly channel: "stable" | "beta";
  /** Whether the signature verified — NOT a verified publisher; the row reads `verificationStatus`. */
  readonly publisherStatus: "verified" | "unverified";
  readonly verificationStatus: "verified" | "signature_failed" | "publisher_key_conflict";
  /** R6, computed by the gateway when it served the list. Absent from an older gateway. */
  readonly verifiedPublisher?: { readonly github: string; readonly verifiedAt: string } | null;
  /** How the offered version's signed score compares with the installed one's. Absent from an older gateway. */
  readonly qualityChange?: { readonly text?: unknown };
}

export interface UpdateApplyResultUi {
  readonly applied: boolean;
  readonly reason?: string;
  readonly hint?: string;
}

/**
 * One row of `migration.list` (gateway `MigrationRowView`, `ipc/migration-rpc.ts`). It carries no
 * filesystem path; the error text has already been redacted by the gateway.
 */
export interface MigrationRowUi {
  readonly id: string;
  readonly legacyServiceId: string;
  readonly extensionId: string;
  readonly version: string | null;
  readonly treeDigest: string | null;
  readonly state: "awaiting_approval" | "approved" | "declined" | "failed";
  readonly error: string | null;
}

export interface MigrationListUi {
  readonly migrations: readonly MigrationRowUi[];
}
