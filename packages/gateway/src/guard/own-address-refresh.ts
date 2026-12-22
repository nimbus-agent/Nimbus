import type { Database } from "bun:sqlite";
import { fromAddress } from "./customer-mark.ts";
import { markGuardStaleAndRepair, refreshStoredItemFingerprints } from "./fingerprints.ts";

/** Candidate rows read per page. */
const PAGE = 200;
/** Longest the refresh runs before it yields to the event loop. */
export const OWN_ADDRESS_REFRESH_SLICE_MS = 250;

const yieldToEventLoop = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

interface CandidateRow {
  id: string;
  metadata: string | null;
  by_author: number;
}

function parsedMetadata(raw: string | null): Record<string, unknown> | undefined {
  try {
    const v: unknown = JSON.parse(raw ?? "{}");
    return v !== null && typeof v === "object" && !Array.isArray(v)
      ? (v as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

export interface OwnAddressRefreshOptions {
  pageSize?: number;
  sliceMs?: number;
  /** Called each time the refresh yields (tests). */
  onYield?: () => void;
}

/**
 * After a new own address was recorded (and the context reloaded), re-fingerprints the stored mail SENT
 * from it: `gmail`/`outlook` email items whose `From` header (parsed with `customer-mark.ts`'s own parser)
 * is the address, or whose author is the person with that canonical email. A cheap `instr` over the
 * metadata only pre-filters; a To or Cc mention alone is not refreshed. Pages by item id and yields to the
 * event loop once it has run `sliceMs`. Returns how many items were refreshed.
 */
export async function refreshItemsFromOwnAddress(
  db: Database,
  address: string,
  opts: OwnAddressRefreshOptions = {},
): Promise<number> {
  const needle = address.trim().toLowerCase();
  if (needle === "") return 0;
  const pageSize = opts.pageSize ?? PAGE;
  const sliceMs = opts.sliceMs ?? OWN_ADDRESS_REFRESH_SLICE_MS;
  // canonical_email is written lower-cased (`normalizeEmail`); lower() keeps a stray writer from missing.
  const page = db.query(
    `SELECT id, metadata,
            (author_id IS NOT NULL AND author_id IN
              (SELECT id FROM person WHERE lower(canonical_email) = ?)) AS by_author
       FROM item
      WHERE id > ? AND service IN ('gmail', 'outlook') AND type = 'email'
        AND (instr(lower(coalesce(metadata, '')), ?) > 0
             OR author_id IN (SELECT id FROM person WHERE lower(canonical_email) = ?))
      ORDER BY id LIMIT ?`,
  );
  let cursor = "";
  let refreshed = 0;
  let sliceStart = performance.now();
  for (;;) {
    const rows = page.all(needle, cursor, needle, needle, pageSize) as CandidateRow[];
    const last = rows.at(-1);
    if (last === undefined) return refreshed;
    const ids = rows
      .filter((r) => r.by_author === 1 || fromAddress(parsedMetadata(r.metadata)) === needle)
      .map((r) => r.id);
    refreshStoredItemFingerprints(db, ids);
    refreshed += ids.length;
    cursor = last.id;
    if (performance.now() - sliceStart >= sliceMs) {
      opts.onYield?.();
      await yieldToEventLoop();
      sliceStart = performance.now();
    }
  }
}

/**
 * Fire-and-forget form for the sync path, which never waits on it: a failure (the index closing under
 * it, say) is reported to `onError` and marks the guard stale so the next boot rebuilds.
 */
export function scheduleOwnAddressRefresh(
  db: Database,
  address: string,
  onError: (message: string) => void = () => {},
): Promise<void> {
  return refreshItemsFromOwnAddress(db, address).then(
    () => undefined,
    (e: unknown) => {
      onError(
        `guard: re-fingerprinting mail from a new own address failed: ${e instanceof Error ? e.message : String(e)}`,
      );
      markGuardStaleAndRepair(db);
    },
  );
}
