/**
 * The FireHydrant incident sync (Phase 12 Wave 3). FireHydrant documents neither the order of its list nor an update
 * time on an incident, so a pass asks for everything updated in one closed window of time and moves on only when all
 * of it was read. A window with too many pages is halved and asked for again; at the smallest one it moves on and says
 * that the pass was cut. A request that fails is a failed sync.
 */
import {
  RateLimitError,
  retryAfterDateFromHeader,
  type Syncable,
  type SyncContext,
  type SyncResult,
  syncNoopResult,
  UnauthenticatedError,
} from "../sync/types.ts";
import { connectorFetch, type FetchOutcome } from "./_lib/fetch-outcome.ts";
import { upsertMapped } from "./_lib/paginated-sync.ts";
import { FIREHYDRANT_SERVICE_ID, mapFirehydrantIncident } from "./firehydrant-incident-mapping.ts";
import { decodeNimbusJsonCursorObject, encodeNimbusJsonCursor } from "./nimbus-json-cursor.ts";
import { asRecord, numberField } from "./unknown-record.ts";

const API = "https://api.firehydrant.io/v1/incidents";
const CURSOR_PREFIX = "nimbus-firehydrant1:";
const PAGE_SIZE = 200;
export const FIREHYDRANT_MAX_PAGES = 20;
const FIRST_RUN_MS = 90 * 86_400_000;
const OVERLAP_MS = 10 * 60_000;
const MIN_WINDOW_MS = 3_600_000;

interface FirehydrantCursor {
  /** Every change up to here was read. */
  readonly readTo: number;
  /** The longest window to ask for, after one had too many pages; null asks up to now. */
  readonly windowMs: number | null;
  /** When a window was last left before all of it was read: what was missed does not come back by itself. */
  readonly cutAt: number | null;
}

export interface FirehydrantSyncableOptions {
  readonly ensureFirehydrantMcpRunning: () => Promise<void>;
  readonly fetch?: typeof connectorFetch;
  readonly now?: () => number;
}

function decodeCursor(raw: string | null): FirehydrantCursor | null {
  const { readTo, windowMs, cutAt } = decodeNimbusJsonCursorObject(raw, CURSOR_PREFIX) ?? {};
  if (typeof readTo !== "number") return null;
  return {
    readTo,
    windowMs: typeof windowMs === "number" ? windowMs : null,
    cutAt: typeof cutAt === "number" ? cutAt : null,
  };
}

/** Whether incidents may be missing: a window was left early in the time a first run reads, or the last pass did not reach the present. */
export function firehydrantIsBehind(cursor: string | null, now: number): boolean {
  const c = decodeCursor(cursor);
  if (c === null) return false;
  return c.windowMs !== null || (c.cutAt !== null && c.cutAt > now - FIRST_RUN_MS);
}

function failureOf(outcome: Exclude<FetchOutcome, { kind: "ok" }>): Error {
  if (outcome.kind === "parse_error") {
    return new Error("firehydrant: the answer could not be read");
  }
  const { status } = outcome;
  if (status === 401 || status === 403) {
    return new UnauthenticatedError(`firehydrant: the key was refused (HTTP ${String(status)})`);
  }
  if (status === 429) {
    const retryAt = retryAfterDateFromHeader(outcome.retryAfter ?? null, 60);
    return new RateLimitError(retryAt, "firehydrant: rate limited");
  }
  return new Error(`firehydrant: the incidents could not be read (HTTP ${String(status)})`);
}

interface Run {
  readonly ctx: SyncContext;
  readonly token: string;
  readonly fetch: typeof connectorFetch;
  readonly now: number;
}

interface Window {
  readonly from: number;
  readonly to: number;
}

interface Read {
  readonly upserted: number;
  readonly bytes: number;
  /** All pages of the window were read, and none moved meanwhile. */
  readonly whole: boolean;
  readonly pages: number;
}

async function readPage(run: Run, { from, to }: Window, page: number) {
  const query = new URLSearchParams({
    updated_after: new Date(from).toISOString(),
    updated_before: new Date(to).toISOString(),
    page: String(page),
    per_page: String(PAGE_SIZE),
  });
  const outcome = await run.fetch(run.ctx, FIREHYDRANT_SERVICE_ID, `${API}?${query.toString()}`, {
    headers: { Authorization: `Bearer ${run.token}`, Accept: "application/json" },
    redirect: "manual",
  });
  if (outcome.kind !== "ok") throw failureOf(outcome);
  const incidents = asRecord(outcome.parsed)?.["data"];
  if (!Array.isArray(incidents)) throw new Error("firehydrant: the answer has no incident list");
  const pagination = asRecord(asRecord(outcome.parsed)?.["pagination"]) ?? {};
  const pages = numberField(pagination, "pages");
  // Without the count, a full page may have another one behind it.
  const more = pages === undefined ? incidents.length === PAGE_SIZE : page < pages;
  return { incidents, more, bytes: outcome.bytes, count: numberField(pagination, "count") };
}

async function readWindow(run: Run, window: Window): Promise<Read> {
  let upserted = 0;
  let bytes = 0;
  let count: number | undefined;
  for (let page = 1; page <= FIREHYDRANT_MAX_PAGES; page += 1) {
    const got = await readPage(run, window, page);
    bytes += got.bytes;
    upserted += upsertMapped(run.ctx, got.incidents, (i) => mapFirehydrantIncident(i, run.now));
    // An incident updated in mid-read leaves the window, and one behind it moves to a page already read.
    if (page > 1 && got.count !== count) return { upserted, bytes, whole: false, pages: page };
    count = got.count;
    if (!got.more) return { upserted, bytes, whole: true, pages: page };
  }
  return { upserted, bytes, whole: false, pages: FIREHYDRANT_MAX_PAGES };
}

/** Where the next pass starts, and how long a window it asks for. */
function nextCursor(
  { from, to }: Window,
  { whole, pages }: Read,
  now: number,
  was: FirehydrantCursor | null,
): FirehydrantCursor {
  const length = to - from;
  const cutAt = was?.cutAt ?? null;
  if (!whole && length > MIN_WINDOW_MS) {
    const half = Math.max(Math.floor(length / 2), MIN_WINDOW_MS);
    return { readTo: from + OVERLAP_MS, windowMs: half, cutAt };
  }
  // A quiet window: the next one may be longer again.
  const next = pages * 4 <= FIREHYDRANT_MAX_PAGES ? length * 2 : length;
  return { readTo: to, windowMs: to === now ? null : next, cutAt: whole ? cutAt : now };
}

export function createFirehydrantSyncable(options: FirehydrantSyncableOptions): Syncable {
  return {
    serviceId: FIREHYDRANT_SERVICE_ID,
    defaultIntervalMs: 10 * 60 * 1000,
    initialSyncDepthDays: 90,
    async sync(ctx, cursor): Promise<SyncResult> {
      const t0 = performance.now();
      await options.ensureFirehydrantMcpRunning();
      const token = (await ctx.getSecret("token"))?.trim() ?? "";
      if (token === "") return syncNoopResult(cursor, t0);
      const now = (options.now ?? Date.now)();
      const was = decodeCursor(cursor);
      const from = was === null ? now - FIRST_RUN_MS : was.readTo - OVERLAP_MS;
      const window = { from, to: Math.min(now, from + (was?.windowMs ?? now - from)) };
      const run: Run = { ctx, token, fetch: options.fetch ?? connectorFetch, now };
      const read = await readWindow(run, window);
      const next = nextCursor(window, read, now, was);
      return {
        cursor: encodeNimbusJsonCursor(CURSOR_PREFIX, next),
        itemsUpserted: read.upserted,
        itemsDeleted: 0,
        hasMore: next.windowMs !== null,
        durationMs: Math.round(performance.now() - t0),
        bytesTransferred: read.bytes,
        ...(read.whole ? {} : { truncated: "firehydrant_page_cap" }),
      };
    },
  };
}
