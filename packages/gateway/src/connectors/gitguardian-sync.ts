// The GitGuardian secret-incident sync (Phase 12 slice 4, G3–G6). The gateway calls the REST API itself
// (the MCP server serves the model's tools only), walks `GET <base>/incidents/secrets` by its `Link`
// cursor, newest first and with no status filter so a resolve or ignore upstream reaches the index, and
// adds each incident's first occurrence (repo, path, commit) within a per-cycle call budget. The mapping
// (`gitguardian-incident-mapping.ts`) is the index guard: no secret, match or hash is ever read.

import { itemPrimaryKey } from "../index/item-key.ts";
import {
  httpFailed,
  redirectRefused,
  unexpectedAnswer,
  unreachable,
} from "../sync/request-failed.ts";
import {
  type Syncable,
  type SyncContext,
  type SyncRequestFailedError,
  type SyncResult,
  syncNoopResult,
} from "../sync/types.ts";
import {
  cursorFromLink,
  GITGUARDIAN_DEFAULT_API_URL,
  GITGUARDIAN_SERVICE_ID,
  type GitguardianFetch,
  type GitguardianGetOutcome,
  gitguardianGet,
  incidentsUrl,
  occurrencesUrl,
  pathOf,
} from "./gitguardian-api.ts";
import {
  type GitguardianIncidentRow,
  type GitguardianOccurrenceFields,
  mapGitguardianIncidentToItem,
  shapeOccurrence,
} from "./gitguardian-incident-mapping.ts";
import { decodeNimbusJsonCursorObject, encodeNimbusJsonCursor } from "./nimbus-json-cursor.ts";
import { safeBase } from "./safe-base-url.ts";
import { asRecord } from "./unknown-record.ts";

const CURSOR_PREFIX = "nimbus-gitguardian1:";
export const MAX_INCIDENT_PAGES = 10;
export const MAX_OCCURRENCE_CALLS = 50;
const CLOSED_STATUSES: ReadonlySet<string> = new Set(["RESOLVED", "IGNORED"]);
/** A status on a RESUMED first page that means the stored cursor itself was refused (G3 ruling). */
const RESUME_REJECTED_STATUSES: ReadonlySet<number> = new Set([400, 404, 410]);
/** An occurrence-call status that stops occurrence calls for the rest of the cycle (G4). */
const STOPPING_STATUSES: ReadonlySet<number> = new Set([401, 403, 429]);
/**
 * Of those, the one that also ends the incident walk after the current page: the same rate limit covers
 * the incident list. A 401 or 403 does not (controller ruling): the list still answers, and ending the
 * walk on page 1 every cycle would leave every incident past the newest page unindexed.
 */
const WALK_ENDING_STATUS = 429;

export type GitguardianSyncableOptions = {
  readonly ensureGitguardianMcpRunning: () => Promise<void>;
  /** Injected in tests; production uses the global fetch. */
  readonly fetch?: GitguardianFetch;
  /** Injected in tests; production uses `Date.now`. */
  readonly now?: () => number;
};

export function encodeGitguardianCursor(resume: string | null): string {
  return encodeNimbusJsonCursor(CURSOR_PREFIX, { pass: 1, resume });
}

/** The stored `resume` value, or null (start from the top) for anything unreadable. */
export function decodeGitguardianResume(cursor: string | null): string | null {
  const obj = decodeNimbusJsonCursorObject(cursor, CURSOR_PREFIX);
  const resume = obj?.["resume"];
  return typeof resume === "string" && resume !== "" ? resume : null;
}

interface Stored {
  readonly occurrence: GitguardianOccurrenceFields | null;
  readonly syncedCount: number | null;
}

const NOTHING_STORED: Stored = { occurrence: null, syncedCount: null };

/** The stored item's occurrence fields and synced count; unparseable or absent counts as none. */
function readStored(ctx: SyncContext, id: number): Stored {
  const raw = ctx.itemMetadata(itemPrimaryKey(GITGUARDIAN_SERVICE_ID, String(id)));
  if (raw === null) {
    return NOTHING_STORED;
  }
  let meta: unknown;
  try {
    meta = JSON.parse(raw) as unknown;
  } catch {
    return NOTHING_STORED;
  }
  const m = asRecord(meta);
  if (m === undefined) {
    return NOTHING_STORED;
  }
  const count = m["occurrence_synced_count"];
  return {
    occurrence: shapeOccurrence({
      filepath: m["file_path"],
      sha: m["commit_sha"],
      url: m["occurrence_url"],
      date: m["occurrence_date"],
      source: { type: m["source_type"], full_name: m["source_full_name"], url: m["source_url"] },
    }),
    syncedCount: typeof count === "number" && Number.isInteger(count) ? count : null,
  };
}

function incidentId(row: Record<string, unknown>): number | null {
  const id = row["id"];
  return typeof id === "number" && Number.isSafeInteger(id) && id > 0 ? id : null;
}

function isOpen(row: Record<string, unknown>): boolean {
  const status = row["status"];
  return !(typeof status === "string" && CLOSED_STATUSES.has(status.toUpperCase()));
}

/** What one cycle shares across its pages: the occurrence budget and whether calls have stopped. */
interface CycleState {
  readonly ctx: SyncContext;
  readonly key: string;
  readonly root: string;
  readonly fetchImpl: GitguardianFetch;
  readonly syncedAt: number;
  occurrenceCallsLeft: number;
  occurrenceCallsStopped: boolean;
  /** Set by an occurrence 429: the walk ends after the current page. */
  walkEndsAfterPage: boolean;
  bytes: number;
}

type OccurrenceOutcome =
  | { readonly kind: "fetched"; readonly occurrence: GitguardianOccurrenceFields }
  | { readonly kind: "carry" }
  | { readonly kind: "refused" };

async function fetchFirstOccurrence(state: CycleState, id: number): Promise<OccurrenceOutcome> {
  const out = await gitguardianGet(
    state.ctx,
    state.key,
    occurrencesUrl(state.root, id),
    state.fetchImpl,
  );
  state.bytes += out.bytes;
  if (out.kind === "ok") {
    return { kind: "fetched", occurrence: shapeOccurrence(out.parsed[0] ?? null) };
  }
  if (out.kind === "redirect_refused") {
    return { kind: "refused" };
  }
  if (out.kind === "http_error" && STOPPING_STATUSES.has(out.status)) {
    state.occurrenceCallsStopped = true;
    state.walkEndsAfterPage ||= out.status === WALK_ENDING_STATUS;
  }
  return { kind: "carry" };
}

/** The mapping context for one incident: carried forward, or freshly fetched within the budget (G4). */
async function occurrenceFor(
  state: CycleState,
  row: Record<string, unknown>,
  id: number,
): Promise<{ occurrence: GitguardianOccurrenceFields | null; count: number | null } | "refused"> {
  const stored = readStored(state.ctx, id);
  const carried = { occurrence: stored.occurrence, count: stored.syncedCount };
  const count = row["occurrences_count"];
  const newCount = typeof count === "number" && Number.isInteger(count) ? count : null;
  if (stored.syncedCount !== null && newCount !== null && stored.syncedCount === newCount) {
    return carried;
  }
  if (state.occurrenceCallsStopped || state.occurrenceCallsLeft <= 0) {
    return carried;
  }
  state.occurrenceCallsLeft -= 1;
  const out = await fetchFirstOccurrence(state, id);
  if (out.kind === "refused") {
    return "refused";
  }
  return out.kind === "fetched" ? { occurrence: out.occurrence, count: newCount } : carried;
}

/**
 * Maps one page, open incidents first for the occurrence budget. Returns the rows to upsert, or
 * "refused" when an occurrence call was redirected off-origin (the cycle ends as an http error).
 */
async function mapPage(
  state: CycleState,
  page: readonly Record<string, unknown>[],
): Promise<GitguardianIncidentRow[] | "refused"> {
  const ordered = [...page.filter(isOpen), ...page.filter((r) => !isOpen(r))];
  const rows: GitguardianIncidentRow[] = [];
  for (const row of ordered) {
    const id = incidentId(row);
    if (id === null) {
      continue;
    }
    const occ = await occurrenceFor(state, row, id);
    if (occ === "refused") {
      return "refused";
    }
    const mapped = mapGitguardianIncidentToItem(row, {
      syncedAt: state.syncedAt,
      apiBase: state.root,
      occurrence: occ.occurrence,
      occurrenceSyncedCount: occ.count,
    });
    if (mapped !== null) {
      rows.push(mapped);
    }
  }
  return rows;
}

function upsertRows(ctx: SyncContext, rows: readonly GitguardianIncidentRow[]): number {
  if (rows.length > 0) {
    ctx.writeBatch(() => {
      for (const row of rows) {
        ctx.upsertItem(row);
      }
    });
  }
  return rows.length;
}

function result(
  t0: number,
  state: CycleState,
  cursor: string | null,
  upserted: number,
): SyncResult {
  return {
    cursor,
    itemsUpserted: upserted,
    itemsDeleted: 0,
    hasMore: false,
    durationMs: Math.round(performance.now() - t0),
    bytesTransferred: state.bytes,
  };
}

/**
 * Whether a resumed walk's first request was refused for its stored cursor (400, 404 or 410), logged.
 * An expired or invalid stored cursor would otherwise be retried forever: the walk restarts from the top.
 */
function resumeRejected(state: CycleState, out: GitguardianGetOutcome, url: string): boolean {
  if (out.kind !== "http_error" || !RESUME_REJECTED_STATUSES.has(out.status)) {
    return false;
  }
  state.ctx.logger.warn(
    {
      serviceId: GITGUARDIAN_SERVICE_ID,
      status: out.status,
      reason: "resume cursor rejected",
      path: pathOf(url),
    },
    "gitguardian: the stored resume cursor was refused; the walk restarts from the top next cycle",
  );
  return true;
}

/** The next page's cursor from a committed page's `Link`, or null when the walk ends (a refusal is logged). */
function nextCursor(state: CycleState, link: string | null, url: string): string | null {
  const next = cursorFromLink(link, url, state.root);
  if (next.kind === "end") {
    return null;
  }
  if (next.kind === "rejected") {
    state.ctx.logger.warn(
      {
        serviceId: GITGUARDIAN_SERVICE_ID,
        reason: next.reason,
        ...(next.origin === null ? {} : { origin: next.origin }),
      },
      "gitguardian: next page link refused; the walk restarts from the top next cycle",
    );
    return null;
  }
  return next.cursor;
}

/** Why the first page of incidents was not read. */
function incidentsFailed(
  out: Exclude<GitguardianGetOutcome, { readonly kind: "ok" }>,
): SyncRequestFailedError {
  const what = "gitguardian incidents";
  switch (out.kind) {
    case "http_error":
      return httpFailed(what, out.status);
    case "parse_error":
      return unexpectedAnswer(what);
    case "redirect_refused":
      return redirectRefused(what);
    case "network_error":
      return unreachable(what);
  }
}

/** One page's rows, or null when a later page could not be read; the first page fails the run. */
async function readRows(
  state: CycleState,
  out: GitguardianGetOutcome,
  page: number,
): Promise<Exclude<Awaited<ReturnType<typeof mapPage>>, "refused"> | null> {
  if (out.kind !== "ok") {
    if (page === 0) throw incidentsFailed(out);
    return null;
  }
  const rows = await mapPage(state, out.parsed);
  if (rows !== "refused") return rows;
  if (page === 0) throw redirectRefused("gitguardian occurrences");
  return null;
}

/** The walk (G3): up to `MAX_INCIDENT_PAGES` pages from the stored `resume`. */
async function walk(state: CycleState, incoming: string | null, t0: number): Promise<SyncResult> {
  let pageCursor = decodeGitguardianResume(incoming);
  let upserted = 0;
  for (let page = 0; page < MAX_INCIDENT_PAGES; page += 1) {
    // A failed page: page 1 keeps the incoming cursor verbatim; a later page resumes from itself.
    const failed = (): SyncResult =>
      result(t0, state, page === 0 ? incoming : encodeGitguardianCursor(pageCursor), upserted);
    const url = incidentsUrl(state.root, pageCursor);
    const out = await gitguardianGet(state.ctx, state.key, url, state.fetchImpl);
    state.bytes += out.bytes;
    if (page === 0 && pageCursor !== null && resumeRejected(state, out, url)) {
      return result(t0, state, encodeGitguardianCursor(null), upserted);
    }
    const rows = await readRows(state, out, page);
    if (rows === null || out.kind !== "ok") return failed();
    upserted += upsertRows(state.ctx, rows);
    if (state.walkEndsAfterPage) {
      // The skipped incidents are retried next cycle from this same page (page 1: the incoming cursor).
      return failed();
    }
    const next = nextCursor(state, out.link, url);
    if (next === null) {
      return result(t0, state, encodeGitguardianCursor(null), upserted);
    }
    pageCursor = next;
  }
  // The page budget is spent with a valid next cursor: the next cycle continues from it.
  return result(t0, state, encodeGitguardianCursor(pageCursor), upserted);
}

export function createGitguardianSyncable(options: GitguardianSyncableOptions): Syncable {
  return {
    serviceId: GITGUARDIAN_SERVICE_ID,
    defaultIntervalMs: 10 * 60 * 1000,
    initialSyncDepthDays: 30,
    async sync(ctx: SyncContext, cursor: string | null): Promise<SyncResult> {
      const t0 = performance.now();
      await options.ensureGitguardianMcpRunning();
      const key = (await ctx.getSecret("api_key"))?.trim() ?? "";
      if (key === "") {
        return syncNoopResult(cursor, t0);
      }
      const rawUrl = (await ctx.getSecret("api_url"))?.trim() ?? "";
      const base = safeBase(rawUrl === "" ? GITGUARDIAN_DEFAULT_API_URL : rawUrl);
      if (base === null) {
        ctx.logger.warn(
          { serviceId: GITGUARDIAN_SERVICE_ID, reason: "unsafe base" },
          "gitguardian: gitguardian.api_url is not an https (or loopback http) URL without userinfo, query or fragment; sync skipped",
        );
        return syncNoopResult(cursor, t0);
      }
      const state: CycleState = {
        ctx,
        key,
        root: base.root,
        fetchImpl: options.fetch ?? ((u, init) => globalThis.fetch(u, init)),
        syncedAt: (options.now ?? Date.now)(),
        occurrenceCallsLeft: MAX_OCCURRENCE_CALLS,
        occurrenceCallsStopped: false,
        walkEndsAfterPage: false,
        bytes: 0,
      };
      return walk(state, cursor, t0);
    },
  };
}
