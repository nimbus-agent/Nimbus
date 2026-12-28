/**
 * The Okta System Log sync (Phase 12 Wave 3, I73). It reads the security events of one fixed filter into
 * `identity_event`, a table of its own, and indexes no item. Okta's polling query answers in the order the events
 * were stored and always names a next page, so the cursor is that page's address and a pass ends on an empty one.
 * A request that fails is a failed sync; no event is ever logged.
 */
import { ErasedDuringRunError } from "../db/erasure-watch.ts";
import type { IdentityEventStore } from "../identity-events/store.ts";
import {
  IDENTITY_EVENT_KEEP_MS,
  IDENTITY_EVENT_SERVICE_ID as SERVICE_ID,
} from "../identity-events/types.ts";
import {
  RateLimitError,
  retryAfterDateFromHeader,
  type Syncable,
  type SyncContext,
  type SyncResult,
  syncNoopResult,
  UnauthenticatedError,
} from "../sync/types.ts";
import { nextPageUrl } from "./link-header.ts";
import { decodeNimbusJsonCursorObject, encodeNimbusJsonCursor } from "./nimbus-json-cursor.ts";
import { mapOktaEvent, OKTA_LOG_FILTER } from "./okta-events.ts";
import { oktaOrgOrigin } from "./okta-org.ts";

const CURSOR_PREFIX = "nimbus-okta1:";
const LOG_PATH = "/api/v1/logs";
const PAGE_SIZE = 1000;
export const OKTA_MAX_PAGES = 20;
const DAY_MS = 86_400_000;
const FIRST_RUN_MS = 7 * DAY_MS;
/** An event can be stored a little after it happened. */
const OVERLAP_MS = 3_600_000;
const REQUEST_TIMEOUT_MS = 60_000;
/** Of a resumed first page: Okta no longer takes the stored address. */
const CURSOR_REFUSED: ReadonlySet<number> = new Set([400, 404, 410]);

interface OktaCursor {
  /** The address of the next page, or null when the next pass starts by time. */
  readonly next: string | null;
  readonly origin: string;
  /** When everything up to that page had been read. */
  readonly readTo: number;
  /** The last pass stopped with more to read. */
  readonly cut: boolean;
}

export interface OktaSyncableOptions {
  readonly ensureOktaMcpRunning: () => Promise<void>;
  readonly openStore: (signal: AbortSignal) => IdentityEventStore;
  readonly fetch?: (url: string, init: RequestInit) => Promise<Response>;
  readonly now?: () => number;
}

function decodeCursor(raw: string | null): OktaCursor | null {
  const c = decodeNimbusJsonCursorObject(raw, CURSOR_PREFIX);
  const { next, origin, readTo, cut } = c ?? {};
  if (typeof origin !== "string" || typeof readTo !== "number") return null;
  return { next: typeof next === "string" ? next : null, origin, readTo, cut: cut === true };
}

/** Whether the stored events stop short of now because the last pass was cut. */
export function oktaLogIsBehind(cursor: string | null): boolean {
  return decodeCursor(cursor)?.cut ?? false;
}

/** `address` when it is a page of this org's log, else null: the token goes nowhere else. */
function ownPage(address: string | null, origin: string): string | null {
  if (address === null || !URL.canParse(address)) return null;
  const u = new URL(address);
  const bare = u.username === "" && u.password === "";
  return bare && u.origin === origin && u.pathname === LOG_PATH ? u.href : null;
}

function firstPage(origin: string, since: number): string {
  const query = new URLSearchParams({
    since: new Date(since).toISOString(),
    sortOrder: "ASCENDING",
    limit: String(PAGE_SIZE),
    filter: OKTA_LOG_FILTER,
  });
  return `${origin}${LOG_PATH}?${query.toString()}`;
}

/** Okta says when its limit resets as an epoch second. */
function resetOf(res: Response): Date {
  const at = Number(res.headers.get("x-rate-limit-reset")) * 1000;
  const inAnHour = at > Date.now() && at < Date.now() + 3_600_000;
  return inAnHour ? new Date(at) : retryAfterDateFromHeader(res.headers.get("retry-after"), 60);
}

function failureOf(res: Response): Error {
  const { status } = res;
  if (status === 401 || status === 403) {
    return new UnauthenticatedError(`okta: the system log was refused (HTTP ${String(status)})`);
  }
  if (status === 429) return new RateLimitError(resetOf(res), "okta: rate limited");
  return new Error(`okta: the system log could not be read (HTTP ${String(status)})`);
}

interface Page {
  readonly events: readonly unknown[];
  readonly next: string;
  readonly bytes: number;
}

interface Run {
  readonly ctx: SyncContext;
  readonly origin: string;
  readonly token: string;
  readonly store: IdentityEventStore;
  readonly fetch: NonNullable<OktaSyncableOptions["fetch"]>;
  readonly now: () => number;
  readonly signal: AbortSignal;
}

async function request(run: Run, url: string): Promise<Response> {
  await run.ctx.rateLimiter.acquire(SERVICE_ID, 1, run.signal);
  return run.fetch(url, {
    headers: { Authorization: `SSWS ${run.token}`, Accept: "application/json" },
    redirect: "manual",
    signal: AbortSignal.any([run.signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
  });
}

async function pageOf(res: Response, origin: string): Promise<Page> {
  if (!res.ok) {
    await res.body?.cancel();
    throw failureOf(res);
  }
  const body = await res.text();
  let events: unknown;
  try {
    events = JSON.parse(body);
  } catch {
    events = undefined;
  }
  if (!Array.isArray(events)) throw new Error("okta: the system log answer could not be read");
  const next = ownPage(nextPageUrl(res.headers.get("link")), origin);
  if (next === null) throw new Error("okta: the system log names no next page of its own");
  return { events, next, bytes: body.length };
}

const sinceOf = (from: OktaCursor | null, now: number): number =>
  from === null
    ? now - FIRST_RUN_MS
    : Math.max(from.readTo - OVERLAP_MS, now - IDENTITY_EVENT_KEEP_MS + DAY_MS);

/** The first page of a pass: the stored one, or by time when there is none that Okta still takes. */
async function openFirst(run: Run, from: OktaCursor | null): Promise<Page> {
  const stored = ownPage(from?.next ?? null, run.origin);
  if (stored !== null) {
    const res = await request(run, stored);
    if (!CURSOR_REFUSED.has(res.status)) return pageOf(res, run.origin);
    await res.body?.cancel();
    run.ctx.logger.warn(
      { serviceId: SERVICE_ID, status: res.status },
      "okta: the stored place in the system log was refused; reading again from the last pass",
    );
  }
  return pageOf(await request(run, firstPage(run.origin, sinceOf(from, run.now()))), run.origin);
}

interface Pass {
  readonly cursor: OktaCursor;
  readonly bytes: number;
}

async function readPass(run: Run, from: OktaCursor | null): Promise<Pass> {
  const startedAt = run.now();
  let page = await openFirst(run, from);
  let bytes = page.bytes;
  const { origin } = run;
  let read = 0;
  while (page.events.length > 0) {
    read += 1;
    run.store.save(page.events.flatMap((e) => mapOktaEvent(e) ?? []));
    if (read === OKTA_MAX_PAGES) {
      const readTo = from?.readTo ?? startedAt - FIRST_RUN_MS;
      return { cursor: { next: page.next, origin, readTo, cut: true }, bytes };
    }
    page = await pageOf(await request(run, page.next), origin);
    bytes += page.bytes;
  }
  return { cursor: { next: page.next, origin, readTo: startedAt, cut: false }, bytes };
}

export function createOktaSyncable(options: OktaSyncableOptions): Syncable {
  let stopRun = new AbortController();
  let running: Promise<unknown> = Promise.resolve();

  const run = async (
    ctx: SyncContext,
    cursor: string | null,
    signal: AbortSignal,
  ): Promise<SyncResult> => {
    const t0 = performance.now();
    // Opened before the first wait: rows erased from here on do not come back.
    const store = options.openStore(signal);
    await options.ensureOktaMcpRunning();
    const url = (await ctx.getSecret("org_url"))?.trim() ?? "";
    const token = (await ctx.getSecret("token"))?.trim() ?? "";
    if (url === "" || token === "") return syncNoopResult(cursor, t0);
    const origin = oktaOrgOrigin(url);
    if (origin === null) {
      throw new Error("okta: okta.org_url is not the bare https address of an Okta organisation");
    }
    const now = options.now ?? Date.now;
    const stored = decodeCursor(cursor);
    const from = stored?.origin === origin ? stored : null;
    if (stored !== null && from === null) store.clear();
    const fetchLog = options.fetch ?? ((u, init) => globalThis.fetch(u, init));
    const pass = await readPass({ ctx, origin, token, store, fetch: fetchLog, now, signal }, from);
    store.prune(now());
    return {
      cursor: encodeNimbusJsonCursor(CURSOR_PREFIX, pass.cursor),
      itemsUpserted: 0,
      itemsDeleted: 0,
      hasMore: pass.cursor.cut,
      durationMs: Math.round(performance.now() - t0),
      bytesTransferred: pass.bytes,
      ...(pass.cursor.cut ? { truncated: "okta_page_cap" } : {}),
    };
  };

  return {
    serviceId: SERVICE_ID,
    defaultIntervalMs: 10 * 60 * 1000,
    initialSyncDepthDays: 7,
    sync(ctx, cursor) {
      const t0 = performance.now();
      const current = run(ctx, cursor, stopRun.signal).catch((e: unknown) => {
        // The owner erased the events in mid-run: the next run begins as the first one did.
        if (e instanceof ErasedDuringRunError) return syncNoopResult(null, t0);
        throw e;
      });
      running = current.catch(() => {});
      return current;
    },
    async abortForRemoval() {
      stopRun.abort();
      await running;
      stopRun = new AbortController();
    },
  };
}
