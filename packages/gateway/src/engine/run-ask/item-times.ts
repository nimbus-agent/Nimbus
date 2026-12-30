import type { Database } from "bun:sqlite";
import { parseJsonObject } from "../../util/json-object.ts";
import { wallOfInstant } from "../../util/zoned-time.ts";
import type { LocalContextItem } from "./context-item.ts";

/**
 * When things happened, as the model reads it: `opened`, `merged`, `resolved`, each with its own word.
 *
 * `modified_at` alone would be a false fact for many sources, which store the time of the SYNC there. So the times come
 * from metadata keys that hold the time of an event and never fall back to the sync, and only for the types listed here.
 */

/** Metadata keys (epoch ms) by item type, with the word for each, in the order things happen. */
const EVENT_KEYS: Readonly<Record<string, readonly (readonly [key: string, word: string])[]>> = {
  pr: [
    ["opened_at_ms", "opened"],
    ["merged_at", "merged"],
  ],
  issue: [
    ["created_at_ms", "opened"],
    ["resolved_at_ms", "resolved"],
  ],
  deployment: [
    ["started_at_ms", "started"],
    ["finished_at_ms", "finished"],
  ],
  // PagerDuty.
  incident: [
    ["opened_at_ms", "opened"],
    ["resolved_at_ms", "resolved"],
  ],
  // FireHydrant.
  response_incident: [
    ["started_at", "started"],
    ["resolved_at", "resolved"],
    ["closed_at", "closed"],
  ],
};

/** The metadata key of an event of a type. FireHydrant's incidents are "started", PagerDuty's "opened": one event. */
export function eventKey(type: string, word: string): string | undefined {
  const keys = EVENT_KEYS[type] ?? [];
  const named = (w: string) => keys.find(([, of]) => of === w)?.[0];
  if (word === "started" || word === "opened") return named("started") ?? named("opened");
  return named(word);
}

/** Types whose `modified_at` is the last change at the source; the fallback to the sync time shows as `synced_at`. */
const CHANGED_TYPES: ReadonlySet<string> = new Set(["pr", "issue"]);

/** A clock at the source may run ahead; anything later than this is not a time something happened. */
export const AHEAD_MS = 3_600_000;

const two = (n: number): string => String(n).padStart(2, "0");

/** `2026-12-29 18:04` in `zone`; undefined for what is no instant. */
export function contextTime(ms: number, zone: string): string | undefined {
  const wall = wallOfInstant(ms, zone);
  if (wall === undefined) return undefined;
  return `${String(wall.y)}-${two(wall.mo)}-${two(wall.d)} ${two(wall.h)}:${two(wall.mi)}`;
}

export type StoredTimes = {
  readonly service: string;
  readonly type: string;
  readonly modified_at: number;
  readonly synced_at: number;
  readonly metadata: string | null;
};

/** The times of one stored row, by their word; empty when none is known. */
export function itemTimes(
  row: StoredTimes,
  clock: { readonly nowMs: number; readonly zone: string },
): Record<string, string> {
  const times: Record<string, string> = {};
  const add = (word: string, value: unknown): void => {
    if (typeof value !== "number" || !(value > 0) || value > clock.nowMs + AHEAD_MS) return;
    const text = contextTime(value, clock.zone);
    if (text !== undefined) times[word] = text;
  };
  const metadata = parseJsonObject(row.metadata);
  const keys = Object.hasOwn(EVENT_KEYS, row.type) ? (EVENT_KEYS[row.type] ?? []) : [];
  for (const [key, word] of keys) add(word, metadata?.[key]);
  // The committer time of a local repository's commit (`connectors/filesystem-v2-sync/history.ts`).
  if (row.service === "filesystem" && row.type === "git_commit") add("committed", row.modified_at);
  if (CHANGED_TYPES.has(row.type) && row.modified_at !== row.synced_at) {
    add("changed", row.modified_at);
  }
  return times;
}

type Item = Omit<LocalContextItem, "rank">;

/** The items with their times, read from the CURRENT rows: not for a point-in-time turn. */
export function withTimes<T extends Item>(
  db: Database,
  items: readonly T[],
  clock: { readonly nowMs: number; readonly zone: string },
): T[] {
  if (items.length === 0) return [];
  const rows = db
    .query(
      `SELECT id, service, type, modified_at, synced_at, metadata
       FROM item
       WHERE id IN (${items.map(() => "?").join(", ")})`,
    )
    .all(...items.map((item) => item.sourceId)) as Array<StoredTimes & { readonly id: string }>;
  const byId = new Map(rows.map((row) => [row.id, itemTimes(row, clock)]));
  return items.map((item) => {
    const times = byId.get(item.sourceId);
    return times === undefined || Object.keys(times).length === 0 ? item : { ...item, times };
  });
}

/** A line above the items when one carries a time: "last week" means nothing without the present one. */
export function nowNote(
  items: readonly Pick<LocalContextItem, "times">[],
  clock: { readonly nowMs: number; readonly zone: string },
): string {
  if (!items.some((item) => item.times !== undefined)) return "";
  const now = contextTime(clock.nowMs, clock.zone);
  return now === undefined
    ? ""
    : `It is now ${now} (${clock.zone}). The times of the items are in this zone.\n`;
}
