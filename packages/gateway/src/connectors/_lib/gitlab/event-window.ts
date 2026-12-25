import { asRecord, numberField, stringField } from "../../unknown-record.ts";

/**
 * GitLab reads `after` as a DAY and answers with events created after the END of that day, in the server's own
 * time zone. Two days before the floor's UTC day therefore never hides a newer event, in any zone; the ones
 * already seen are dropped here (`unseenEvents`).
 */
export function gitlabAfterDay(floorAfter: string): string {
  const ms = Date.parse(floorAfter);
  return Number.isFinite(ms)
    ? new Date(ms - 2 * 86_400_000).toISOString().slice(0, 10)
    : floorAfter;
}

/** The page's events newer than `seenThrough`; all of them on a first sync (undefined). */
export function unseenEvents(
  items: readonly unknown[],
  seenThrough: string | undefined,
): Record<string, unknown>[] {
  const seenMs = seenThrough === undefined ? Number.NaN : Date.parse(seenThrough);
  return items.flatMap((item) => {
    const ev = asRecord(item);
    if (ev === undefined) return [];
    return Date.parse(stringField(ev, "created_at") ?? "") <= seenMs ? [] : [ev];
  });
}

/** The projects of the events that will become rows; no other event is worth a lookup. */
export function projectIdsOf(events: readonly Record<string, unknown>[]): Set<number> {
  const ids = new Set<number>();
  for (const ev of events) {
    const type = stringField(ev, "target_type");
    const id = numberField(ev, "project_id");
    if ((type === "MergeRequest" || type === "Issue") && id !== undefined) ids.add(id);
  }
  return ids;
}
