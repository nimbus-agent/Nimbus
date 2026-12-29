/** What happened in the window, and which items are still worth watching. */

import { codeUnitCompare } from "../../util/code-unit-compare.ts";
import { utcMinute } from "../../util/utc-text.ts";
import { CREATED_KEY, DELETED_KEY } from "../item-history.ts";
import { FLAP_MIN_STATUS_CHANGES } from "./limits.ts";
import { type HistoryRow, inScope, type Scope, sourceOf, type Tracked } from "./tracked-items.ts";
import type { HandoffEvent, HandoffSource, HandoffWatchItem, HandoffWindow } from "./types.ts";

const NOISE_KEYS: ReadonlySet<string> = new Set([
  "resolved_by_email",
  "status_category",
  "resolved_at_ms",
]);
const ENDED_VALUES: ReadonlySet<string> = new Set(["resolved", "closed"]);

/** What `buildEvents` accumulates: the events, every history row by item, and which items it saw open or end. */
type EventScan = {
  readonly events: HandoffEvent[];
  readonly byItem: Map<string, HistoryRow[]>;
  readonly openedSeen: Set<string>;
  readonly resolvedSeen: Set<string>;
};

/** An event with no state key (an open, a removal or a provider-time resolution). */
function itemEvent(
  tracked: ReadonlyMap<string, Tracked>,
  itemId: string,
  source: HandoffSource,
  at: Pick<HandoffEvent, "kind" | "atMs" | "atBasis"> & Partial<Pick<HandoffEvent, "key" | "to">>,
): HandoffEvent {
  const t = tracked.get(itemId);
  return {
    source,
    itemId,
    title: t?.title ?? itemId,
    url: t?.url ?? null,
    kind: at.kind,
    atMs: at.atMs,
    atBasis: at.atBasis,
    key: at.key ?? null,
    from: null,
    to: at.to ?? null,
  };
}

/** One `item_history` row: kept by item for the watch-list, and an event when it falls in the window. */
function historyRowEvent(
  tracked: ReadonlyMap<string, Tracked>,
  h: HistoryRow,
  inWin: (ms: number) => boolean,
  scan: EventScan,
): void {
  const t = tracked.get(h.item_id);
  const source = sourceOf(h.service);
  const list = scan.byItem.get(h.item_id) ?? [];
  list.push(h);
  scan.byItem.set(h.item_id, list);
  const atMs = h.source_at_ms ?? h.observed_at_ms;
  const atBasis = h.source_at_ms === null ? "observed" : "provider";
  if (!inWin(atMs)) return;
  if (h.key === CREATED_KEY) {
    // A `__created` row for an item whose provider open time is known and outside the window is a
    // backfill of an old item, not an open during the shift.
    if ((t?.openedAtMs === null || t === undefined) && !scan.openedSeen.has(h.item_id)) {
      scan.openedSeen.add(h.item_id);
      scan.events.push(itemEvent(tracked, h.item_id, source, { kind: "opened", atMs, atBasis }));
    }
    return;
  }
  if (h.key === DELETED_KEY) {
    scan.events.push(itemEvent(tracked, h.item_id, source, { kind: "removed", atMs, atBasis }));
    return;
  }
  if (NOISE_KEYS.has(h.key)) return;
  const ended =
    h.key === "status" && h.new_value !== null && ENDED_VALUES.has(h.new_value.toLowerCase());
  if (ended) scan.resolvedSeen.add(h.item_id);
  scan.events.push({
    source,
    itemId: h.item_id,
    title: t?.title ?? h.item_id,
    url: t?.url ?? null,
    kind: ended ? "resolved" : "state_changed",
    atMs,
    atBasis,
    key: h.key,
    from: h.old_value,
    to: h.new_value,
  });
}

export function buildEvents(
  tracked: ReadonlyMap<string, Tracked>,
  history: readonly HistoryRow[],
  win: HandoffWindow,
  scope: Scope,
): { events: HandoffEvent[]; byItem: Map<string, HistoryRow[]> } {
  const inWin = (ms: number): boolean => ms >= win.fromMs && ms <= win.toMs;
  const scan: EventScan = {
    events: [],
    byItem: new Map(),
    openedSeen: new Set(),
    resolvedSeen: new Set(),
  };
  const { events } = scan;

  // Opens read from the provider's own time first.
  for (const t of tracked.values()) {
    if (!inScope(t, scope) || t.openedAtMs === null || !inWin(t.openedAtMs)) continue;
    scan.openedSeen.add(t.itemId);
    events.push(
      itemEvent(tracked, t.itemId, t.source, {
        kind: "opened",
        atMs: t.openedAtMs,
        atBasis: "provider",
      }),
    );
  }

  for (const h of history) {
    const t = tracked.get(h.item_id);
    if (t !== undefined && !inScope(t, scope)) continue;
    if (t === undefined && scope.pdIds !== null) continue;
    historyRowEvent(tracked, h, inWin, scan);
  }

  // An item that is ended now, whose provider end time is in the window and that has no history row
  // for it (history begins at the V94 upgrade): read the provider's own time.
  for (const t of tracked.values()) {
    if (!inScope(t, scope) || !t.ended || t.endedAtMs === null || !inWin(t.endedAtMs)) continue;
    if (scan.resolvedSeen.has(t.itemId)) continue;
    events.push(
      itemEvent(tracked, t.itemId, t.source, {
        kind: "resolved",
        atMs: t.endedAtMs,
        atBasis: "provider",
        key: "status",
        to: t.status,
      }),
    );
  }

  events.sort((a, b) => a.atMs - b.atMs || codeUnitCompare(a.itemId, b.itemId));
  return { events, byItem: scan.byItem };
}

export function watchFlags(
  tracked: ReadonlyMap<string, Tracked>,
  byItem: ReadonlyMap<string, readonly HistoryRow[]>,
  win: HandoffWindow,
): HandoffWatchItem[] {
  const out: HandoffWatchItem[] = [];
  for (const [itemId, rows] of byItem) {
    const status = rows.filter(
      (r) => r.key === "status" && r.observed_at_ms >= win.fromMs && r.observed_at_ms <= win.toMs,
    );
    if (status.length === 0) continue;
    const t = tracked.get(itemId);
    const source = status[0] === undefined ? "pagerduty" : sourceOf(status[0].service);
    const base = { source, itemId, title: t?.title ?? itemId, url: t?.url ?? null };
    const reopened = status.find(
      (r) =>
        r.old_value !== null &&
        ENDED_VALUES.has(r.old_value.toLowerCase()) &&
        (r.new_value === null || !ENDED_VALUES.has(r.new_value.toLowerCase())),
    );
    if (reopened !== undefined) {
      out.push({
        ...base,
        reason: "reopened",
        detail: `status went ${reopened.old_value ?? "?"} -> ${reopened.new_value ?? "unknown"} at ${utcMinute(reopened.observed_at_ms)} (observed)`,
      });
    } else if (status.length >= FLAP_MIN_STATUS_CHANGES) {
      out.push({
        ...base,
        reason: "changed_state_repeatedly",
        detail: `status changed ${String(status.length)} times: ${status
          .map((r) => `${r.old_value ?? "?"} -> ${r.new_value ?? "unknown"}`)
          .join(", ")}`,
      });
    }
  }
  return out.sort((a, b) => codeUnitCompare(a.itemId, b.itemId));
}
