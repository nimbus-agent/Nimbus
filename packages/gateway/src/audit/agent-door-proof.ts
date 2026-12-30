/**
 * Phase 28 AD4: the reader behind `audit.proveByProposer` and `audit.listByDoor`. It READS the two
 * tamper-evident ledgers (the audit log and the egress ledger) and writes nothing.
 *
 * What it may conclude: these proposals were recorded, the owner's gate decided this many, and the
 * two ledgers agree capture by capture. What it may not: which program sent them. Every label is
 * the client's own claim (`labelsVerified: false`), and is returned only in the escaped form the
 * approval prompt uses (`escapeUnverifiedLine`).
 *
 * Rows are classified by an ANCHORED match of the prefix the executor writes (`classifyAuditRow`),
 * never by a substring or a parse of the whole row: a row cut by the audit cap is not JSON, and an
 * unanchored match could be forged by an input object that carries the same text. Parsing is in
 * TypeScript, never `json_extract`.
 *
 * The completeness check (design D-7 of the AD4 plan) compares the ledgers per CAPTURE and loads
 * each checked capture's whole history, so a window never truncates a capture's own rows. The read
 * is bounded by what the window selects: pass 1 streams the rows IN the window to find its
 * captures, pass 2 streams both ledgers and KEEPS only those captures' rows, so history outside
 * them consumes none of the row cap (the cap bounds the rows kept per ledger).
 */
import type { Database } from "bun:sqlite";
import { coverageForWindow } from "../egress/egress-verify.ts";
import { type CheckCtx, checkCapture } from "./agent-door-proof/capture-checks.ts";
import {
  loadSelectedHistories,
  selectCaptures,
  selectWindowCaptures,
} from "./agent-door-proof/capture-histories.ts";
import { countGroups } from "./agent-door-proof/group-counts.ts";
import { newestBootMarker, pruneCutoff, type Window } from "./agent-door-proof/ledger-scan.ts";
import type { Mismatch, ProofOptions, ProposerProof } from "./agent-door-proof/report-types.ts";
import { wantedLabel } from "./agent-door-proof/row-classification.ts";
import type { IndeterminateCause } from "./agent-door-proof/vocabulary.ts";

export type { ScanSide } from "./agent-door-proof/capture-histories.ts";
export { LIST_MAX_SCAN, listByDoor } from "./agent-door-proof/list-by-door.ts";
export type {
  ChainStatus,
  DoorListing,
  DoorRow,
  ListByDoorOptions,
  Mismatch,
  ProofOptions,
  ProposerGroup,
  ProposerProof,
} from "./agent-door-proof/report-types.ts";
export { classifyAuditRow, type RowClass } from "./agent-door-proof/row-classification.ts";
export {
  DOORS,
  type Door,
  type IndeterminateCause,
  MISMATCH_CODES,
  type MismatchCode,
} from "./agent-door-proof/vocabulary.ts";

// ---- constants ---------------------------------------------------------------------------------

/** Matched audit rows (or egress rows) one proof reads before the scan is cut. A guess, stated as one. */
export const PROOF_MAX_ROWS = 50_000;

/**
 * `nimbus prove --by-proposer`: the agent door's actions grouped by the client's own label, with
 * the completeness check of both ledgers. Reads only. See the file header for what it may conclude.
 */
export function proveByProposer(db: Database, opts: ProofOptions): ProposerProof {
  const maxRows = opts.maxRows ?? PROOF_MAX_ROWS;
  const w: Window = { since: opts.sinceMs ?? 0, until: opts.untilMs ?? Number.MAX_SAFE_INTEGER };
  const selection = selectWindowCaptures(db, w);
  const { model, cutSides } = loadSelectedHistories(db, selection, w, maxRows);
  const ctx: CheckCtx = { cutoff: pruneCutoff(db), newestBoot: newestBootMarker(db) };

  const mismatches: Mismatch[] = [];
  let checked = 0;
  let preVersion = 0;
  let pruned = 0;
  for (const h of selectCaptures(model, w)) {
    const r = checkCapture(h, ctx);
    mismatches.push(...r.mismatches);
    if (r.checked) checked += 1;
    if (r.preVersion) preVersion += 1;
    pruned += r.prunedGateRows;
  }

  const scanCut = cutSides.length > 0;
  const coverage = coverageForWindow(db, { since: opts.sinceMs, until: opts.untilMs });
  const causes: IndeterminateCause[] = [];
  if (mismatches.length > 0) causes.push("mismatch");
  if (model.unreadable > 0) causes.push("unreadable_row");
  if (scanCut) causes.push("scan_cut");
  if (!opts.audit.ok) causes.push("audit_chain_broken");
  if (!opts.egress.ok) causes.push("egress_chain_broken");
  if (coverage.task === "none") causes.push("coverage_none");

  const wanted = opts.byLabel;
  const wantedEscaped = wanted === undefined ? undefined : wantedLabel(wanted);
  const allGroups = countGroups(model, w);
  const groups = allGroups.filter((g) => wantedEscaped === undefined || g.label === wantedEscaped);
  return {
    labelsVerified: false,
    sinceMs: opts.sinceMs ?? null,
    untilMs: opts.untilMs ?? null,
    groups,
    scanCut,
    scanCutSides: cutSides,
    totalGroups: allGroups.length,
    completeness: {
      status: causes.length === 0 ? "ok" : "indeterminate",
      causes,
      mismatches,
      checkedCaptures: checked,
      unreadableRows: model.unreadable,
      foreignRows: selection.foreign,
      ...(opts.audit.gaps === undefined ? {} : { auditGaps: opts.audit.gaps }),
      notChecked: { preVersionCaptures: preVersion, prunedGateRows: pruned },
    },
  };
}
