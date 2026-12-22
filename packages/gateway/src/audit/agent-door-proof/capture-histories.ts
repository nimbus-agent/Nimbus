/**
 * Which captures a window selects, and each selected capture's whole history from both ledgers.
 */

import type { Database } from "bun:sqlite";
import { AGENT_SOURCE_PREFIX } from "../../egress/egress-record.ts";
import { type EgressRow, inWindow, scanAudit, scanEgress, type Window } from "./ledger-scan.ts";
import {
  type AuditRow,
  classifyAuditRow,
  type Lifecycle,
  parseLifecycle,
  redactLabel,
} from "./row-classification.ts";

const ALL_TIME: Window = { since: Number.MIN_SAFE_INTEGER, until: Number.MAX_SAFE_INTEGER };

// ---- the per-capture model ---------------------------------------------------------------------

export interface GateRec {
  readonly type: string;
  readonly hitl: string;
  readonly timestamp: number;
  readonly subStep: boolean;
  readonly label: string | null | undefined;
}

interface Recorded {
  readonly row: AuditRow;
  readonly life: Lifecycle;
}

export interface History {
  readonly id: string;
  submit?: Recorded;
  readonly accepts: Recorded[];
  readonly outcomes: Recorded[];
  readonly rejects: AuditRow[];
  readonly expires: AuditRow[];
  readonly gates: GateRec[];
  readonly egress: EgressRow[];
}

function newHistory(id: string): History {
  return { id, accepts: [], outcomes: [], rejects: [], expires: [], gates: [], egress: [] };
}

export interface Model {
  readonly captures: Map<string, History>;
  readonly refusedSubmits: Recorded[];
  unreadable: number;
}

function historyOf(m: Model, id: string): History {
  let h = m.captures.get(id);
  if (h === undefined) {
    h = newHistory(id);
    m.captures.set(id, h);
  }
  return h;
}

const CAPTURE_ID_RE = /^cap_[0-9a-f]{32}$/;

/** The lifecycle rows of an action capture; every other `capture.*` row is none of this reader's business. */
const LIFECYCLE_TYPES: ReadonlySet<string> = new Set([
  "capture.submit",
  "capture.action.accept",
  "capture.action.outcome",
  "capture.reject",
  "capture.action.expire",
]);

/** The capture id of an `agent:<id>` source id, or `undefined` when it is not exactly the prefix and a well-formed id. */
function captureIdOfSource(sourceId: string): string | undefined {
  const id = sourceId.slice(AGENT_SOURCE_PREFIX.length);
  return CAPTURE_ID_RE.test(id) ? id : undefined;
}

/** The capture a lifecycle row belongs to, when it is a row of an ACTION capture (a note's or a decision's rows are not). */
function actionLifecycleOf(r: AuditRow): Lifecycle | undefined {
  if (!LIFECYCLE_TYPES.has(r.actionType)) return undefined;
  const life = parseLifecycle(r.actionType, r.actionJson);
  if (life === undefined) return undefined;
  const kindMatters = r.actionType === "capture.submit" || r.actionType === "capture.reject";
  return kindMatters && life.kind !== "action" ? undefined : life;
}

/** Add a lifecycle row of a SELECTED capture (or an in-window refused submit); true when it was kept. */
function addLifecycle(m: Model, r: AuditRow, selected: ReadonlySet<string>, w: Window): boolean {
  const life = actionLifecycleOf(r);
  if (life === undefined) return false;
  if (!CAPTURE_ID_RE.test(life.captureId)) {
    // The one lifecycle row with no capture id is a submit the gate refused; it is this window's only.
    if (r.actionType === "capture.submit" && inWindow(w, r.timestamp)) {
      m.refusedSubmits.push({ row: r, life });
      return true;
    }
    return false;
  }
  if (!selected.has(life.captureId)) return false;
  const h = historyOf(m, life.captureId);
  switch (r.actionType) {
    case "capture.submit":
      h.submit = { row: r, life };
      break;
    case "capture.action.accept":
      h.accepts.push({ row: r, life });
      break;
    case "capture.action.outcome":
      h.outcomes.push({ row: r, life });
      break;
    case "capture.reject":
      h.rejects.push(r);
      break;
    default:
      h.expires.push(r);
      break;
  }
  return true;
}

/** What the window selects (pass 1): the captures it touches, and the rows it cannot attribute to any. */
interface Selection {
  readonly ids: Set<string>;
  /** Lifecycle rows IN the window that could not be read. */
  unreadable: number;
  /** `task` rows IN the window in the reserved range that are not exactly `agent:<well-formed capture id>`. */
  foreign: number;
}

/**
 * Pass 1: the captures the window selects, from the rows whose timestamp is in it: every lifecycle
 * row of an action capture and every gate row (a proposer or an `onBehalfOf` row) names one, and so
 * does every `agent:<id>` egress row. (D-7 checks the accept, gate and egress subset; the other
 * lifecycle rows are selected too so the counts of the window are right.)
 */
export function selectWindowCaptures(db: Database, w: Window): Selection {
  const sel: Selection = { ids: new Set(), unreadable: 0, foreign: 0 };
  scanAudit(db, w, (r) => {
    if (r.actionType.startsWith("capture.")) {
      if (!LIFECYCLE_TYPES.has(r.actionType)) return true;
      const life = parseLifecycle(r.actionType, r.actionJson);
      if (life === undefined) {
        sel.unreadable += 1;
        return true;
      }
      const kept = actionLifecycleOf(r);
      if (kept !== undefined && CAPTURE_ID_RE.test(kept.captureId)) sel.ids.add(kept.captureId);
      return true;
    }
    const c = classifyAuditRow(r.actionType, r.actionJson);
    if (c.door === "agent") sel.ids.add(c.captureId);
    return true;
  });
  scanEgress(db, w, (e) => {
    const id = captureIdOfSource(e.sourceId);
    if (id === undefined) sel.foreign += 1;
    else sel.ids.add(id);
    return true;
  });
  return sel;
}

/** Which side of the proof hit the row cap. */
export type ScanSide = "audit" | "egress";

/**
 * Pass 2: every row of every selected capture, whatever its timestamp, streamed from both ledgers
 * and KEPT only when it belongs to a selected capture (or is a refused submit of the window), so
 * history outside the selected captures consumes no budget. The cap bounds the rows kept per side;
 * the first row past it ends that side's pass and names the side.
 */
export function loadSelectedHistories(
  db: Database,
  sel: Selection,
  w: Window,
  maxRows: number,
): { model: Model; cutSides: ScanSide[] } {
  const model: Model = { captures: new Map(), refusedSubmits: [], unreadable: sel.unreadable };
  const cutSides: ScanSide[] = [];
  let auditKept = 0;
  scanAudit(db, ALL_TIME, (r) => {
    let kept: boolean;
    if (r.actionType.startsWith("capture.")) {
      kept = addLifecycle(model, r, sel.ids, w);
    } else {
      const c = classifyAuditRow(r.actionType, r.actionJson);
      kept = c.door === "agent" && sel.ids.has(c.captureId);
      if (c.door === "agent" && kept) {
        historyOf(model, c.captureId).gates.push({
          type: c.type,
          hitl: r.hitlStatus,
          timestamp: r.timestamp,
          subStep: c.subStep,
          label: c.subStep ? undefined : c.label,
        });
      }
    }
    if (!kept) return true;
    auditKept += 1;
    if (auditKept <= maxRows) return true;
    cutSides.push("audit");
    return false;
  });
  let egressKept = 0;
  scanEgress(db, ALL_TIME, (e) => {
    const id = captureIdOfSource(e.sourceId);
    if (id === undefined || !sel.ids.has(id)) return true;
    historyOf(model, id).egress.push(e);
    egressKept += 1;
    if (egressKept <= maxRows) return true;
    cutSides.push("egress");
    return false;
  });
  return { model, cutSides };
}

/** The type of the write itself: the first gate row that is not a sub-step, else what the lifecycle rows name. */
export function writeTypeOf(h: History): string | undefined {
  return (
    h.gates.find((g) => !g.subStep)?.type ??
    h.accepts[0]?.life.actionType ??
    h.submit?.life.actionType
  );
}

/** The client's label for grouping: the submit row's, else the accept row's, else a gate row's. */
export function labelOf(h: History): { label: string | null; source: "declared" | "kit" } {
  const accept = h.accepts.find((a) => a.life.clientLabel !== undefined);
  const gate = h.gates.find((g) => !g.subStep && g.label !== undefined);
  const raw = h.submit?.life.clientLabel ?? accept?.life.clientLabel ?? gate?.label ?? null;
  const source = accept?.life.labelSource ?? "declared";
  // The submit and accept rows hold the label unredacted, the gate row redacted: group by one value.
  return { label: redactLabel(raw), source };
}

/** The captures to check: those with ANY row (accept, gate, sub-step, egress, outcome, reject, expiry) inside the window; each is checked over its whole history (D-7). */
export function selectCaptures(m: Model, w: Window): History[] {
  const picked: History[] = [];
  for (const h of m.captures.values()) {
    const touched =
      h.accepts.some((a) => inWindow(w, a.row.timestamp)) ||
      h.gates.some((g) => inWindow(w, g.timestamp)) ||
      h.egress.some((e) => inWindow(w, e.timestamp)) ||
      h.outcomes.some((o) => inWindow(w, o.row.timestamp)) ||
      h.rejects.some((r) => inWindow(w, r.timestamp)) ||
      h.expires.some((x) => inWindow(w, x.timestamp));
    if (touched) picked.push(h);
  }
  return picked;
}
