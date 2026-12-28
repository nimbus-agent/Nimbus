/** The completeness check: where the two ledgers disagree about one capture. */

import { type GateRec, type History, writeTypeOf } from "./capture-histories.ts";
import type { EgressRow } from "./ledger-scan.ts";
import type { Mismatch } from "./report-types.ts";
import { redactLabel } from "./row-classification.ts";
import type { MismatchCode } from "./vocabulary.ts";

// ---- the completeness check (D-7) ---------------------------------------------------------------

export interface CheckCtx {
  readonly cutoff: number | undefined;
  readonly newestBoot: number | undefined;
}

interface CheckResult {
  readonly mismatches: Mismatch[];
  readonly checked: boolean;
  readonly preVersion: boolean;
  readonly prunedGateRows: number;
}

const keyOf = (type: string, status: string): string => `${type}\u0000${status}`;

/** E1: the audit gate rows against the egress rows, as multisets of (type, status). */
function pairLedgers(h: History, gates: readonly GateRec[], found: Set<MismatchCode>): void {
  const unmatchedEgress = new Map<string, EgressRow[]>();
  for (const e of h.egress) {
    const k = keyOf(e.method, e.hitlStatus);
    unmatchedEgress.set(k, [...(unmatchedEgress.get(k) ?? []), e]);
    const blocked = e.resultStatus === "blocked";
    if (blocked !== (e.hitlStatus === "rejected")) found.add("result_status_differs");
  }
  const unmatchedAudit: GateRec[] = [];
  for (const g of gates) {
    const k = keyOf(g.type, g.hitl);
    const list = unmatchedEgress.get(k);
    if (list === undefined || list.length === 0) unmatchedAudit.push(g);
    else list.pop();
  }
  for (const g of unmatchedAudit) {
    const sameType = [...unmatchedEgress.entries()].find(
      ([k, list]) => list.length > 0 && k.startsWith(`${g.type}\u0000`),
    );
    if (sameType === undefined) {
      found.add("audit_row_without_egress_row");
    } else {
      found.add("status_differs");
      sameType[1].pop();
    }
  }
  for (const list of unmatchedEgress.values()) {
    if (list.length > 0) found.add("egress_row_without_audit_row");
  }
}

/** E2 and L2: one approval and one dispatch at most, and the outcome agrees with the gate. */
function checkApprovals(h: History, gates: readonly GateRec[], found: Set<MismatchCode>): void {
  const writeType = writeTypeOf(h);
  const approved = gates.filter(
    (g) => !g.subStep && g.type === writeType && g.hitl === "approved",
  ).length;
  const dispatched = h.egress.filter(
    (e) => e.method === writeType && e.resultStatus === "authorized",
  ).length;
  if (approved > 1 || dispatched > 1) found.add("duplicate_dispatch");
  const last = h.outcomes.at(-1)?.life.outcome;
  if (last === "executed" && approved !== 1) found.add("executed_without_approval");
  if (last === "rejected" && approved !== 0) found.add("rejected_with_approval");
}

/** L1: one accept, then exactly one outcome (an accept older than the newest boot marker has had its reconcile). */
function checkLifecycle(h: History, ctx: CheckCtx, found: Set<MismatchCode>): void {
  if (h.accepts.length > 1) found.add("duplicate_accept");
  if (h.outcomes.length > 1) found.add("duplicate_outcome");
  const accept = h.accepts[0];
  if (
    accept !== undefined &&
    h.outcomes.length === 0 &&
    ctx.newestBoot !== undefined &&
    accept.row.timestamp < ctx.newestBoot
  ) {
    found.add("missing_outcome");
  }
}

/** L3: the submit row, the accept row and every gate row carry one label, after the same redaction. */
function checkLabels(h: History, found: Set<MismatchCode>): void {
  const seen = new Set<string | null>();
  if (h.submit?.life.clientLabel !== undefined) {
    seen.add(redactLabel(h.submit.life.clientLabel));
  }
  for (const a of h.accepts) {
    if (a.life.clientLabel !== undefined) seen.add(redactLabel(a.life.clientLabel));
  }
  for (const g of h.gates) {
    if (!g.subStep && g.label !== undefined) seen.add(g.label);
  }
  if (seen.size > 1) found.add("label_changed");
}

export function checkCapture(h: History, ctx: CheckCtx): CheckResult {
  const found = new Set<MismatchCode>();
  const hasRows = h.gates.length > 0 || h.egress.length > 0;
  if (h.accepts.length === 0) {
    // Rows of an agent action with no accept row at all: the accept row is missing.
    if (hasRows) found.add("accept_missing");
    pairLedgers(h, h.gates, found);
    return result(h, found, true, false, 0);
  }
  if (!h.accepts.some((a) => a.life.hasLabelSource)) {
    return { mismatches: [], checked: false, preVersion: true, prunedGateRows: 0 };
  }
  const cutoff = ctx.cutoff;
  const exempt = cutoff === undefined ? [] : h.gates.filter((g) => g.timestamp < cutoff);
  const gates = h.gates.filter((g) => !exempt.includes(g));
  pairLedgers(h, gates, found);
  // A capture with a gate row the prune made unverifiable cannot say whether its approval is single.
  if (exempt.length === 0) checkApprovals(h, gates, found);
  checkLifecycle(h, ctx, found);
  checkLabels(h, found);
  // A capture whose every gate row the prune made unverifiable was not checked against the ledger.
  const wholly = h.gates.length > 0 && exempt.length === h.gates.length;
  return result(h, found, !wholly, false, exempt.length);
}

function result(
  h: History,
  found: ReadonlySet<MismatchCode>,
  checked: boolean,
  preVersion: boolean,
  prunedGateRows: number,
): CheckResult {
  return {
    mismatches: [...found].map((code) => ({ code, captureId: h.id })),
    checked,
    preVersion,
    prunedGateRows,
  };
}
