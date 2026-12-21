import type { Database } from "bun:sqlite";
import { markGuardStale, refreshStoredItemFingerprints } from "./fingerprints.ts";

/** Items read per page; the event loop runs between pages. */
const PAGE = 200;

const yieldToEventLoop = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

/**
 * After a new own address was recorded (and the context reloaded), re-fingerprints the stored mail that
 * could be FROM it: `gmail`/`outlook` email items whose metadata mentions the address (the `From` header
 * lives there) or whose author is the person with that canonical email. Each candidate is simply
 * re-fingerprinted under the live context, which re-decides its mark, so a wider candidate set costs time,
 * never correctness. Pages by item id and yields between pages. Returns how many items were refreshed.
 */
export async function refreshItemsFromOwnAddress(
  db: Database,
  address: string,
  pageSize: number = PAGE,
): Promise<number> {
  const needle = address.trim().toLowerCase();
  if (needle === "") return 0;
  const page = db.query(
    `SELECT id FROM item
      WHERE id > ? AND service IN ('gmail', 'outlook') AND type = 'email'
        AND (instr(lower(coalesce(metadata, '')), ?) > 0
             OR author_id IN (SELECT id FROM person WHERE canonical_email = ?))
      ORDER BY id LIMIT ?`,
  );
  let cursor = "";
  let refreshed = 0;
  for (;;) {
    const ids = (page.all(cursor, needle, needle, pageSize) as Array<{ id: string }>).map(
      (r) => r.id,
    );
    const last = ids.at(-1);
    if (last === undefined) return refreshed;
    refreshStoredItemFingerprints(db, ids);
    refreshed += ids.length;
    cursor = last;
    await yieldToEventLoop();
  }
}

/**
 * Fire-and-forget form for the sync path: a failure (the index closing under it, say) marks the guard
 * stale so the next boot rebuilds, and is never thrown into the sync.
 */
export function scheduleOwnAddressRefresh(db: Database, address: string): Promise<void> {
  return refreshItemsFromOwnAddress(db, address).then(
    () => undefined,
    () => markGuardStale(db),
  );
}
