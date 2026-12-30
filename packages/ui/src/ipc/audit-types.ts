/** Wire shapes of the audit reads and export. */

export interface AuditEntry {
  readonly id: number;
  readonly actionType: string;
  readonly hitlStatus: "approved" | "rejected" | "not_required" | "standing_approved";
  readonly actionJson: string;
  readonly timestamp: number;
}

export interface AuditSummary {
  readonly byOutcome: Readonly<Record<string, number>>;
  readonly byService: Readonly<Record<string, number>>;
  readonly total: number;
}

/** The gateway's `audit.verify` reply (`db/audit-verify.ts`); `firstBreakAtId`/`reason` only when broken. */
export interface AuditVerifyResult {
  readonly ok: boolean;
  readonly verifiedRows: number;
  readonly lastVerifiedId: number;
  readonly firstBreakAtId?: number;
  /** Rows an old `nimbus db repair` wrote without their checksum; the check fails and goes on behind them. */
  readonly gaps?: readonly number[];
  readonly reason?: string;
}

export interface AuditExportRow {
  readonly id: number;
  readonly actionType: string;
  readonly hitlStatus: "approved" | "rejected" | "not_required" | "standing_approved";
  readonly actionJson: string;
  readonly timestamp: number;
  readonly rowHash: string;
  readonly prevHash: string;
}
