/** The shapes the trust store answers with. */

import type { StatementSignerRole } from "@nimbus-dev/registry-format";
export type RecordOutcome = {
  inserted: number;
  alreadyKnown: number;
  refused: number;
  capped: number;
  /**
   * The ids of the statements this call stored for the first time, or recorded from a NEW source
   * (both may newly block, I48).
   */
  insertedIds: string[];
};

/** A stored block that may concern a subject; `trust-blocks.ts` applies scope and versions. */
export type BlockCandidateRow = {
  statementId: string;
  kind: "key.revoke" | "extension.takedown";
  signerRole: StatementSignerRole;
  scopeRegistry: string | null;
  scopeRootFingerprint: string | null;
  statementJson: string;
  /** Every source it arrived from: `feed`, `snapshot` or `registry:<name>`. */
  sources: readonly string[];
};

/** The CURRENT Nimbus verification of a publisher (spec R7): handle, date and listed key fingerprints. */
export type CurrentVerification = {
  keyFingerprints: Set<string>;
  github: string;
  verifiedAt: string;
};

export type FeedFloor = {
  rootKey: string;
  lastSequence: number;
  lastDocumentSha256: string;
  lastGeneratedAt: string;
  lastFetchedAt: number | null;
  lastAttemptedAt: number | null;
};

export type TrustStoreCounts = {
  revocations: number;
  takedowns: number;
  rotations: number;
  verifiedPublishers: number;
  bySource: Record<string, number>;
};
