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

/**
 * How far behind the newest event read another may still turn up. GitLab stamps an event before the change that
 * made it is saved, so one can appear after a newer one was read.
 */
const LATE_EVENT_MS = 10 * 60_000;

/** Event id to its time, for the events of the last `LATE_EVENT_MS` before the newest one read. */
export type SeenGitlabEvents = ReadonlyMap<number, number>;

/** What earlier syncs read. `through` undefined: nothing yet. `seen` undefined: ids were not recorded. */
export type GitlabEventsRead = {
  readonly through?: string | undefined;
  readonly seen?: SeenGitlabEvents | undefined;
};

/** The page's events that no earlier sync read, a late one among them. */
export function unseenEvents(
  items: readonly unknown[],
  { through, seen }: GitlabEventsRead,
): Record<string, unknown>[] {
  const throughMs = through === undefined ? Number.NaN : Date.parse(through);
  return items.flatMap((item) => {
    const ev = asRecord(item);
    if (ev === undefined) return [];
    const id = numberField(ev, "id");
    if (id !== undefined && seen?.has(id) === true) return [];
    const ms = Date.parse(stringField(ev, "created_at") ?? "");
    // False also when either time cannot be read, and when nothing was read yet: then it is kept.
    const notNewer = ms <= throughMs;
    if (!notNewer) return [ev];
    // Older than the newest one read. Without an id, or a record of the ids, it may have been read before.
    return id !== undefined && seen !== undefined && ms > throughMs - LATE_EVENT_MS ? [ev] : [];
  });
}

/** `seen` with `events` added, less what is too old to turn up late behind `newest`. */
export function withSeenEvents(
  seen: SeenGitlabEvents,
  events: readonly Record<string, unknown>[],
  newest: string,
): SeenGitlabEvents {
  const out = new Map(seen);
  for (const ev of events) {
    const id = numberField(ev, "id");
    if (id !== undefined && becomesRow(ev)) {
      out.set(id, Date.parse(stringField(ev, "created_at") ?? ""));
    }
  }
  const from = Date.parse(newest) - LATE_EVENT_MS;
  return new Map([...out].filter(([, ms]) => ms > from));
}

/** The later of two times; `current` when `candidate` is not a time. Offsets may differ, so never as text. */
export function laterIso(current: string, candidate: string | undefined): string {
  return candidate !== undefined && Date.parse(candidate) > Date.parse(current)
    ? candidate
    : current;
}

function becomesRow(ev: Record<string, unknown>): boolean {
  const type = stringField(ev, "target_type");
  return type === "MergeRequest" || type === "Issue";
}

/** The projects of the events that will become rows; no other event is worth a lookup. */
export function projectIdsOf(events: readonly Record<string, unknown>[]): Set<number> {
  const ids = new Set<number>();
  for (const ev of events) {
    const id = numberField(ev, "project_id");
    if (id !== undefined && becomesRow(ev)) ids.add(id);
  }
  return ids;
}
