/** The shapes the agent-door proof and the by-door listing report. Types only. */

import type { ScanSide } from "./capture-histories.ts";
import type { Door, IndeterminateCause, MismatchCode } from "./vocabulary.ts";

// ---- the proof ---------------------------------------------------------------------------------

export interface ChainStatus {
  readonly ok: boolean;
  readonly reason?: string | undefined;
  /** Audit rows without a checksum (`db/audit-verify.ts`), when they are all that is wrong. */
  readonly gaps?: readonly number[] | undefined;
}

export interface ProposerGroup {
  /** The client's own label, ESCAPED for display; `null` when the client sent none. */
  readonly label: string | null;
  readonly labelSource: "declared" | "kit";
  readonly proposed: number;
  readonly refusedAtSubmit: number;
  readonly approved: number;
  readonly declined: number;
  readonly executed: number;
  readonly failed: number;
  readonly expired: number;
  readonly waiting: number;
  readonly dispatches: number;
  /** How many distinct connections sent this label (an id lasts one process start). */
  readonly connections: number;
}

export interface Mismatch {
  readonly code: MismatchCode;
  readonly captureId: string;
}

export interface ProposerProof {
  /** Always false: every label is the client's own claim. */
  readonly labelsVerified: false;
  readonly sinceMs: number | null;
  readonly untilMs: number | null;
  readonly groups: readonly ProposerGroup[];
  readonly scanCut: boolean;
  /** Which ledger hit the row cap (empty unless `scanCut`). */
  readonly scanCutSides: readonly ScanSide[];
  /** How many groups the window holds before `byLabel` filtered them (so a filter that hides all can say so). */
  readonly totalGroups: number;
  readonly completeness: {
    readonly status: "ok" | "indeterminate";
    readonly causes: readonly IndeterminateCause[];
    readonly mismatches: readonly Mismatch[];
    readonly checkedCaptures: number;
    readonly unreadableRows: number;
    /**
     * `task` rows of this window in the reserved `agent:` range that are not exactly the prefix and a
     * well-formed capture id: the gateway never writes one. Reported, and not a cause of
     * `indeterminate`: they name no capture, and a real problem cannot hide behind them, because each
     * capture is compared on its own audit and egress rows.
     */
    readonly foreignRows: number;
    /** With the cause `audit_chain_broken`: the rows without a checksum, when they are all that is wrong. */
    readonly auditGaps?: readonly number[];
    readonly notChecked: {
      /** Proposals accepted before this version recorded the label source. */
      readonly preVersionCaptures: number;
      /** Gate rows older than the newest egress prune's cutoff. */
      readonly prunedGateRows: number;
    };
  };
}

export interface ProofOptions {
  readonly sinceMs?: number | undefined;
  readonly untilMs?: number | undefined;
  /** Keep only the groups whose label is this, as the client declared it (compared redacted and escaped). */
  readonly byLabel?: string | undefined;
  /** Result of the audit chain verify, run by the caller. */
  readonly audit: ChainStatus;
  /** Result of the egress chain verify, run by the caller. */
  readonly egress: ChainStatus;
  /**
   * The most rows one proof KEEPS per ledger, for the captures its window selects (default
   * {@link PROOF_MAX_ROWS}). Rows of captures the window does not select consume none of it.
   */
  readonly maxRows?: number | undefined;
}

// ---- the door view -----------------------------------------------------------------------------

export interface DoorRow {
  readonly id: number;
  readonly timestamp: number;
  readonly actionType: string;
  readonly hitlStatus: string;
  readonly door: Door;
  /** True for a before-state read, prepare read or discard run on behalf of an agent's action. */
  readonly subStep: boolean;
  readonly captureId?: string;
  /** The client's own label, ESCAPED; absent on a row written before AD4. */
  readonly label?: string | null;
  readonly labelSource?: "declared" | "kit";
  /** The gateway's reason for a rejection, escaped. */
  readonly reason?: string;
}

export interface DoorListing {
  readonly labelsVerified: false;
  readonly rows: readonly DoorRow[];
  /** True when the scan stopped at its cap before reaching the end of the log. */
  readonly scanCut: boolean;
}

export interface ListByDoorOptions {
  readonly door: Door;
  readonly byLabel?: string | undefined;
  readonly sinceMs?: number | undefined;
  readonly untilMs?: number | undefined;
  readonly limit?: number | undefined;
  readonly maxScan?: number | undefined;
}
