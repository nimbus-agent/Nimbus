/** The reader behind `audit.listByDoor`: audit rows by the door they came through, newest first. */

import type { Database } from "bun:sqlite";
import { escapeUnverifiedLine } from "../../engine/proposer-block.ts";
import type { AuditPageRow } from "./ledger-scan.ts";
import type { DoorListing, DoorRow, ListByDoorOptions } from "./report-types.ts";
import { classifyAuditRow, wantedLabel } from "./row-classification.ts";

/** Audit rows one `listByDoor` call examines before the scan is cut. */
export const LIST_MAX_SCAN = 100_000;
const LIST_LIMIT_DEFAULT = 100;
const LIST_PAGE = 500;
const LIST_LIMIT_MAX = 1_000;

function reasonOf(actionJson: string): string | undefined {
  try {
    const v = (JSON.parse(actionJson) as { hitlRejectReason?: unknown }).hitlRejectReason;
    return typeof v === "string" ? escapeUnverifiedLine(v) : undefined;
  } catch {
    return undefined;
  }
}

/** `nimbus audit --door`: the newest audit rows that came through one door, newest first. */
export function listByDoor(db: Database, opts: ListByDoorOptions): DoorListing {
  const limit = Math.min(LIST_LIMIT_MAX, Math.max(1, Math.floor(opts.limit ?? LIST_LIMIT_DEFAULT)));
  const maxScan = opts.maxScan ?? LIST_MAX_SCAN;
  const stmt = db.query<AuditPageRow, [number, number, number, number]>(
    `SELECT id, action_type, hitl_status, action_json, timestamp FROM audit_log
     WHERE timestamp >= ? AND timestamp <= ? AND id < ? ORDER BY id DESC LIMIT ?`,
  );
  const since = opts.sinceMs ?? 0;
  const until = opts.untilMs ?? Number.MAX_SAFE_INTEGER;
  const rows: DoorRow[] = [];
  let scanned = 0;
  let before = Number.MAX_SAFE_INTEGER;
  // Pages of the log, newest first. Each statement runs to completion (no early exit from an iterator).
  for (;;) {
    const page = stmt.all(since, until, before, Math.min(LIST_PAGE, maxScan - scanned + 1));
    if (page.length === 0) return { labelsVerified: false, rows, scanCut: false };
    for (const r of page) {
      if (scanned >= maxScan) return { labelsVerified: false, rows, scanCut: true };
      scanned += 1;
      before = r.id;
      const row = doorRowOf(r, opts);
      if (row === undefined) continue;
      rows.push(row);
      if (rows.length >= limit) return { labelsVerified: false, rows, scanCut: false };
    }
  }
}

function doorRowOf(r: AuditPageRow, opts: ListByDoorOptions): DoorRow | undefined {
  const c = classifyAuditRow(r.action_type, r.action_json);
  if (c.door !== opts.door) return undefined;
  const base = {
    id: r.id,
    timestamp: r.timestamp,
    actionType: r.action_type,
    hitlStatus: r.hitl_status,
  };
  const reason = reasonOf(r.action_json);
  const extra = reason === undefined ? {} : { reason };
  if (c.door !== "agent") return { ...base, door: c.door, subStep: false, ...extra };
  if (c.subStep) {
    if (opts.byLabel !== undefined) return undefined;
    return { ...base, door: "agent", subStep: true, captureId: c.captureId, ...extra };
  }
  const escaped =
    c.label === undefined || c.label === null ? c.label : escapeUnverifiedLine(c.label);
  if (opts.byLabel !== undefined && escaped !== wantedLabel(opts.byLabel)) return undefined;
  return {
    ...base,
    door: "agent",
    subStep: false,
    captureId: c.captureId,
    ...(escaped === undefined ? {} : { label: escaped }),
    ...(c.labelSource === undefined ? {} : { labelSource: c.labelSource }),
    ...extra,
  };
}
