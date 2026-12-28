/** The closed word lists a proof reports in: the doors, the mismatch codes and the indeterminate causes. */

/** The doors a row can be shown under; `other` is everything the gateway does not mark (never claimed as the owner's). */
export const DOORS = ["agent", "model", "workflow", "other"] as const;
export type Door = (typeof DOORS)[number];

/** Every way the two ledgers can disagree about a capture. */
export const MISMATCH_CODES = [
  "audit_row_without_egress_row",
  "egress_row_without_audit_row",
  "status_differs",
  "result_status_differs",
  "duplicate_dispatch",
  "duplicate_accept",
  "duplicate_outcome",
  "missing_outcome",
  "executed_without_approval",
  "rejected_with_approval",
  "label_changed",
  "accept_missing",
] as const;
export type MismatchCode = (typeof MISMATCH_CODES)[number];

/** Why a proof is `indeterminate` (any one is enough). */
export type IndeterminateCause =
  | "mismatch"
  | "unreadable_row"
  | "scan_cut"
  | "audit_chain_broken"
  | "egress_chain_broken"
  | "coverage_none";
