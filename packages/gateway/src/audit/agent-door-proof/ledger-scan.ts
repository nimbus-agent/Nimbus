/** The read-only passes over the audit log and the egress ledger, and the window they read. */

import type { Database } from "bun:sqlite";
import { BOOT_MARKER_METHOD } from "../../egress/egress-boot-marker.ts";
import { AGENT_SOURCE_PREFIX } from "../../egress/egress-record.ts";
import type { AuditRow } from "./row-classification.ts";

// ---- the reads ----------------------------------------------------------------------------------

export interface EgressRow {
  readonly id: number;
  readonly timestamp: number;
  readonly sourceId: string;
  readonly method: string;
  readonly hitlStatus: string;
  readonly resultStatus: string;
}

export interface AuditPageRow {
  readonly id: number;
  readonly action_type: string;
  readonly hitl_status: string;
  readonly action_json: string;
  readonly timestamp: number;
}

/** Rows one page of a streaming pass holds: the ledgers are never copied into memory whole. */
const SCAN_PAGE = 2_000;

/**
 * Stream the audit rows of the agent door in `w`: every `capture.*` row and every row that names a
 * capture id, oldest first, in pages by id. Each page statement runs to completion (an early exit
 * from an iterator would leave the cached statement open); `visit` returning false ends the pass
 * after the current page's row.
 */
export function scanAudit(db: Database, w: Window, visit: (r: AuditRow) => boolean): void {
  const stmt = db.query<AuditPageRow, [number, number, number, number]>(
    String.raw`SELECT id, action_type, hitl_status, action_json, timestamp FROM audit_log
     WHERE id > ? AND timestamp >= ? AND timestamp <= ?
       AND (action_type LIKE 'capture.%' OR action_json LIKE '%"captureId":"cap\_%' ESCAPE '\')
     ORDER BY id ASC LIMIT ?`,
  );
  let after = 0;
  for (;;) {
    const page = stmt.all(after, w.since, w.until, SCAN_PAGE);
    for (const r of page) {
      after = r.id;
      const row: AuditRow = {
        id: r.id,
        actionType: r.action_type,
        hitlStatus: r.hitl_status,
        actionJson: r.action_json,
        timestamp: r.timestamp,
      };
      if (!visit(row)) return;
    }
    if (page.length < SCAN_PAGE) return;
  }
}

/** Stream every `task` row in the reserved `agent:` range of `w` (served by `idx_egress_ledger_source`). */
export function scanEgress(db: Database, w: Window, visit: (r: EgressRow) => boolean): void {
  const upper = `${AGENT_SOURCE_PREFIX.slice(0, -1)}${String.fromCodePoint(
    (AGENT_SOURCE_PREFIX.codePointAt(AGENT_SOURCE_PREFIX.length - 1) as number) + 1,
  )}`;
  const stmt = db.query<
    {
      id: number;
      timestamp: number;
      source_id: string;
      method: string;
      hitl_status: string;
      result_status: string;
    },
    [number, string, string, number, number, number]
  >(
    `SELECT id, timestamp, source_id, method, hitl_status, result_status FROM egress_ledger
     WHERE id > ? AND source_type = 'task' AND source_id >= ? AND source_id < ?
       AND timestamp >= ? AND timestamp <= ? ORDER BY id ASC LIMIT ?`,
  );
  let after = 0;
  for (;;) {
    const page = stmt.all(after, AGENT_SOURCE_PREFIX, upper, w.since, w.until, SCAN_PAGE);
    for (const r of page) {
      after = r.id;
      const row: EgressRow = {
        id: r.id,
        timestamp: r.timestamp,
        sourceId: r.source_id,
        method: r.method,
        hitlStatus: r.hitl_status,
        resultStatus: r.result_status,
      };
      if (!visit(row)) return;
    }
    if (page.length < SCAN_PAGE) return;
  }
}

/**
 * The newest prune's CUTOFF: the timestamp BELOW which a gate row may lack an egress row because a
 * prune deleted it. No tombstone means nothing is exempt. With one, the cutoff is the smallest of
 * three bounds, so no edit to an unhashed field can raise it:
 *  (a) the `before` the tombstone's summary records, when it parses to a finite number (the summary
 *      is NOT a hashed field, so this is only a claim, and an edit can only make it larger or junk);
 *  (b) the timestamp of the oldest surviving non-tombstone egress row. `timestamp` is part of the row
 *      hash, so it cannot change without breaking the chain; the prune deleted every row older than
 *      its cutoff, so every row that survived it is at or after it, and (b) is therefore an upper
 *      bound on the real cutoff. A gate row and its egress row carry the same timestamp (AD4), so a
 *      gate row older than (b) has no surviving egress row by design, and one at or after (b) must
 *      have one. Timestamps are caller-supplied and need not be non-decreasing in id order, and a row
 *      with an older timestamp can be appended after a prune (a clock step back); that only LOWERS
 *      (b), which exempts fewer rows, never more;
 *  (c) the tombstone's own timestamp (a prune cannot delete rows from its own future).
 * (b) is absent when no non-tombstone row survives. With several tombstones the largest per-tombstone
 * (a)/(c) bound is taken, then clamped by (b).
 */
export function pruneCutoff(db: Database): number | undefined {
  const rows = db
    .query<{ timestamp: number; payload_summary: string }, []>(
      `SELECT timestamp, payload_summary FROM egress_ledger WHERE source_type = 'prune' AND method = 'egress.prune'`,
    )
    .all();
  let claimed: number | undefined;
  for (const r of rows) {
    let before: unknown;
    try {
      before = (JSON.parse(r.payload_summary) as { before?: unknown }).before;
    } catch {
      before = undefined;
    }
    const effective =
      typeof before === "number" && Number.isFinite(before)
        ? Math.min(before, r.timestamp)
        : r.timestamp;
    claimed = claimed === undefined ? effective : Math.max(claimed, effective);
  }
  if (claimed === undefined) return undefined;
  const oldest = db
    .query<{ t: number | null }, []>(
      `SELECT MIN(timestamp) AS t FROM egress_ledger WHERE source_type != 'prune'`,
    )
    .get();
  return oldest?.t == null ? claimed : Math.min(claimed, oldest.t);
}

export function newestBootMarker(db: Database): number | undefined {
  const row = db
    .query<{ t: number | null }, [string]>(
      `SELECT MAX(timestamp) AS t FROM egress_ledger WHERE source_type = 'boot' AND method = ?`,
    )
    .get(BOOT_MARKER_METHOD);
  return row?.t ?? undefined;
}

export interface Window {
  readonly since: number;
  readonly until: number;
}

export const inWindow = (w: Window, t: number): boolean => t >= w.since && t <= w.until;

export const CAPTURE_ID_RE = /^cap_[0-9a-f]{32}$/;

/** The capture id of an `agent:<id>` source id, or `undefined` when it is not exactly the prefix and a well-formed id. */
export function captureIdOfSource(sourceId: string): string | undefined {
  const id = sourceId.slice(AGENT_SOURCE_PREFIX.length);
  return CAPTURE_ID_RE.test(id) ? id : undefined;
}
