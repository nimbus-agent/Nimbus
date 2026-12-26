/** Wording shared by `nimbus prove` and `nimbus egress`: times, row statuses, and why a window is unproven. */

/**
 * The ledger's own records, which the headline count leaves out: a mirror of the gateway's
 * `MARKER_SOURCE_TYPES` (`egress/egress-source-type.ts`; the CLI cannot import it). A type missing
 * here only loses its label in the listing; the count is the gateway's.
 */
const MARKER_SOURCE_TYPES: ReadonlySet<string> = new Set(["prune", "boot", "degraded", "outcome"]);

/** `2026-12-23 19:24:58`, in UTC, as the row listing prints it. */
export function utcSeconds(ms: number): string {
  return new Date(ms).toISOString().replace("T", " ").slice(0, 19);
}

/**
 * What the listing shows in a row's status column. A marker is the ledger's own record (a gateway
 * start, a prune), stored as `authorized`. The headline does not count it, so the listing must not
 * show it as something that left. A gateway too old to send `sourceType` keeps the stored status.
 */
export function shownRowStatus(row: { resultStatus: string; sourceType?: string }): string {
  const isMarker = row.sourceType !== undefined && MARKER_SOURCE_TYPES.has(row.sourceType);
  return isMarker ? "marker, not counted" : row.resultStatus;
}

/**
 * Why a window with an intact chain cannot be proven. `firstBootMarkerAt` is set by the gateway
 * only when the window was asked from an explicit start that no boot marker covers and the
 * ledger's first boot marker lies inside it (a new install asked for its last 7 days).
 */
export function uncoveredReason(completeness: { firstBootMarkerAt?: number }): string {
  const at = completeness.firstBootMarkerAt;
  if (at === undefined || !Number.isFinite(at)) {
    return "no readable boot marker at or before the start of this window covers it, so nothing recorded what was being observed";
  }
  return `this window starts before the ledger's first boot marker (${utcSeconds(at)} UTC), and nothing recorded what was being observed before it. Run nimbus egress with no --since for everything the ledger holds, or ask for a window that starts after that time`;
}
