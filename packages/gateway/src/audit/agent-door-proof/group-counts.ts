/** The per-proposer counts of a proof, from the captures' histories. */

import { escapeUnverifiedLine } from "../../engine/proposer-block.ts";
import { type History, labelOf, type Model, writeTypeOf } from "./capture-histories.ts";
import { inWindow, type Window } from "./ledger-scan.ts";
import type { ProposerGroup } from "./report-types.ts";
import { type AuditRow, parseLifecycle, redactLabel } from "./row-classification.ts";

interface Counters {
  proposed: number;
  refusedAtSubmit: number;
  approved: number;
  declined: number;
  executed: number;
  failed: number;
  expired: number;
  waiting: number;
  dispatches: number;
  readonly connections: Set<string>;
}

function counters(): Counters {
  return {
    proposed: 0,
    refusedAtSubmit: 0,
    approved: 0,
    declined: 0,
    executed: 0,
    failed: 0,
    expired: 0,
    waiting: 0,
    dispatches: 0,
    connections: new Set(),
  };
}

/** The counts of one window, grouped by (label, label source). */
export function countGroups(m: Model, w: Window): ProposerGroup[] {
  const byKey = new Map<
    string,
    { label: string | null; source: "declared" | "kit"; c: Counters }
  >();
  const groupFor = (label: string | null, source: "declared" | "kit"): Counters => {
    const tag = label === null ? "n" : `s${label}`;
    const key = `${source}\u0000${tag}`;
    let g = byKey.get(key);
    if (g === undefined) {
      g = { label, source, c: counters() };
      byKey.set(key, g);
    }
    return g.c;
  };
  for (const h of m.captures.values()) {
    const { label, source } = labelOf(h);
    const writeType = writeTypeOf(h);
    const c = groupFor(label, source);
    countCaptureEvents(h, w, writeType, c);
  }
  for (const r of m.refusedSubmits) {
    if (!inWindow(w, r.row.timestamp) || r.row.hitlStatus !== "rejected") continue;
    const c = groupFor(redactLabel(r.life.clientLabel ?? null), "declared");
    c.refusedAtSubmit += 1;
    if (r.life.connection !== undefined) c.connections.add(r.life.connection);
  }
  const groups: ProposerGroup[] = [];
  for (const g of byKey.values()) {
    const { connections, ...counts } = g.c;
    if (Object.values(counts).every((n) => n === 0)) continue;
    const label = g.label === null ? null : escapeUnverifiedLine(g.label);
    groups.push({ label, labelSource: g.source, ...counts, connections: connections.size });
  }
  return groups.sort(compareGroups);
}

function compareGroups(a: ProposerGroup, b: ProposerGroup): number {
  const la = a.label ?? "";
  const lb = b.label ?? "";
  if (a.label === null && b.label !== null) return -1;
  if (a.label !== null && b.label === null) return 1;
  if (la !== lb) return la < lb ? -1 : 1;
  if (a.labelSource === b.labelSource) return 0;
  return a.labelSource < b.labelSource ? -1 : 1;
}

function countCaptureEvents(
  h: History,
  w: Window,
  writeType: string | undefined,
  c: Counters,
): void {
  countSubmitAndAccepts(h, w, c);
  countDecisions(h, w, c);
  countExpiriesAndDispatches(h, w, writeType, c);
}

function countSubmitAndAccepts(h: History, w: Window, c: Counters): void {
  if (h.submit !== undefined && inWindow(w, h.submit.row.timestamp)) {
    const isAction = h.submit.life.kind === "action";
    if (isAction && h.submit.life.outcome === "proposed") {
      c.proposed += 1;
      const terminal = h.accepts.length + h.rejects.length + h.expires.length > 0;
      if (!terminal) c.waiting += 1;
    }
    if (isAction && h.submit.life.connection !== undefined)
      c.connections.add(h.submit.life.connection);
  }
  for (const a of h.accepts) {
    if (inWindow(w, a.row.timestamp) && a.life.connection !== undefined)
      c.connections.add(a.life.connection);
  }
}

function countDecisions(h: History, w: Window, c: Counters): void {
  for (const g of h.gates) {
    if (!g.subStep && g.hitl === "approved" && inWindow(w, g.timestamp)) c.approved += 1;
  }
  for (const r of h.rejects) {
    if (inWindow(w, r.timestamp) && actionRejectKind(r) === "action") c.declined += 1;
  }
  for (const o of h.outcomes) {
    if (!inWindow(w, o.row.timestamp)) continue;
    if (o.life.outcome === "rejected") c.declined += 1;
    else if (o.life.outcome === "executed") c.executed += 1;
    else if (o.life.outcome === "failed") c.failed += 1;
  }
}

function countExpiriesAndDispatches(
  h: History,
  w: Window,
  writeType: string | undefined,
  c: Counters,
): void {
  for (const e of h.expires) if (inWindow(w, e.timestamp)) c.expired += 1;
  for (const e of h.egress) {
    if (inWindow(w, e.timestamp) && e.resultStatus === "authorized" && e.method === writeType) {
      c.dispatches += 1;
    }
  }
}

/** `capture.reject` names the kind of the capture it rejected. */
function actionRejectKind(r: AuditRow): string | undefined {
  return parseLifecycle(r.actionType, r.actionJson)?.kind;
}
