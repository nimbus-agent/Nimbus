// A BigQuery query read whole or not at all, through the REST API (jobs.query, getQueryResults, jobs.cancel) with the
// owner's `gcloud` access token. Extracted from `gcp-billing-query.ts` (Phase 7 slice 13) for Phase 8 S4a, which
// reads `INFORMATION_SCHEMA.JOBS` the same way; every message is unchanged for `gcp_billing` (its noun is "billing").
//
// A reply is read whole or not at all: an incomplete job after the poll cap, a page token that does not advance, a
// row count that differs from `totalRows`, missing columns or too many pages is a retry or a `month_gap`, never a
// partial result. Every query sets `maximumBytesBilled`, so a scan past the caller's cap fails and bills nothing.
import type { Provider } from "../../sync/rate-limiter.ts";
import type { SyncContext } from "../../sync/types.ts";
import type { CostMonthOutcome } from "../cost-month-sync.ts";
import type { fetchSameOriginOnly } from "../same-origin-fetch.ts";

export const BQ_BASE = "https://bigquery.googleapis.com/bigquery/v2";
export const BQ_QUERY_PAGE_SIZE = 10_000;
/** Pages of one result; a longer result is a `month_gap`, never a partial write. */
export const BQ_QUERY_MAX_PAGES = 40;
/** Polls of an unfinished job (each waits up to `POLL_WAIT_MS` server side); then the month is retried. */
export const BQ_QUERY_MAX_POLLS = 6;
const POLL_WAIT_MS = 10_000;
const FIRST_WAIT_MS = 20_000;

/**
 * A failed read. `scanned` is true once BigQuery accepted the job (a scan may have been billed), so a retry would
 * bill another scan: the sync records it and does not rescan every day.
 */
export type BqFail = Exclude<CostMonthOutcome, { kind: "ok" }> & { readonly scanned?: boolean };

export interface BqDeps {
  readonly fetch: typeof fetchSameOriginOnly;
  readonly token: string;
}

/** Who is asking: the service id its logs name, the limiter it draws on, its noun, and its refusal texts. */
export interface BqCall {
  readonly serviceId: string;
  readonly limiter: Provider;
  /** The word in the result messages ("billing" for `gcp_billing`: "the 2026-11 billing query ..."). */
  readonly noun: string;
  readonly gaps: {
    readonly access: string;
    readonly notFound: string;
    readonly refused: string;
    readonly bytes: string;
  };
}

export type BqReply = { readonly kind: "json"; readonly body: Record<string, unknown> } | BqFail;

export const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

function errorReasons(body: unknown): { reasons: string[]; message: string } {
  const e = isRecord(body) && isRecord(body["error"]) ? body["error"] : {};
  const errors = Array.isArray(e["errors"]) ? (e["errors"] as unknown[]) : [];
  const reasons = errors.flatMap((x) =>
    isRecord(x) && typeof x["reason"] === "string" ? [x["reason"]] : [],
  );
  if (typeof e["status"] === "string") reasons.push(e["status"]);
  return { reasons, message: typeof e["message"] === "string" ? e["message"] : "" };
}

function penalise(ctx: SyncContext, call: BqCall, res: Response): void {
  const sec = Number.parseInt(res.headers.get("retry-after") ?? "60", 10);
  ctx.rateLimiter.penalise(call.limiter, Number.isFinite(sec) && sec > 0 ? sec * 1000 : 60_000);
}

/** Maps one failing HTTP answer to its outcome (no write in any of them). */
function failureOf(
  ctx: SyncContext,
  call: BqCall,
  res: Response,
  body: unknown,
  notFoundIsGap: boolean,
): BqFail {
  const { reasons, message } = errorReasons(body);
  const has = (...r: string[]): boolean => r.some((x) => reasons.includes(x));
  if (has("bytesBilledLimitExceeded") || (res.status === 400 && /bytes billed/i.test(message))) {
    return { kind: "gap", reason: call.gaps.bytes };
  }
  if (res.status === 429 || has("rateLimitExceeded", "quotaExceeded", "RESOURCE_EXHAUSTED")) {
    penalise(ctx, call, res);
    return { kind: "retry" };
  }
  if (res.status === 401 || res.status === 403) return { kind: "gap", reason: call.gaps.access };
  // Only the table (tables.get) or the query itself can be "not found"; a poll or page that 404s is an expired job
  // or a wrong location, which a retry sorts out.
  if (res.status === 404 && notFoundIsGap) return { kind: "gap", reason: call.gaps.notFound };
  if (res.status === 404) return { kind: "retry" };
  if (res.status === 400) return { kind: "gap", reason: call.gaps.refused };
  return { kind: "retry" };
}

export async function bqRequest(
  ctx: SyncContext,
  call: BqCall,
  deps: BqDeps,
  url: string,
  json?: unknown,
  notFoundIsGap = true,
): Promise<BqReply> {
  await ctx.rateLimiter.acquire(call.limiter);
  const headers: Record<string, string> = {
    Authorization: `Bearer ${deps.token}`,
    Accept: "application/json",
  };
  let res: Response;
  let text: string;
  try {
    res =
      json === undefined
        ? await deps.fetch(url, { headers })
        : await deps.fetch(url, {
            method: "POST",
            headers: { ...headers, "Content-Type": "application/json" },
            body: JSON.stringify(json),
          });
    text = await res.text();
  } catch (e) {
    // A refused redirect or a network failure: nothing was read, so nothing is written.
    ctx.logger.warn(
      { serviceId: call.serviceId, err: e instanceof Error ? e.name : "error" },
      `${call.serviceId} sync: the request failed; retrying next run`,
    );
    return { kind: "retry" };
  }
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    body = null;
  }
  if (!res.ok) return failureOf(ctx, call, res, body, notFoundIsGap);
  return isRecord(body) ? { kind: "json", body } : { kind: "retry" };
}

export interface BqQueryArgs {
  /** The project the job runs (and is billed) in. */
  readonly project: string;
  /** The job location; absent lets BigQuery infer it from the tables read. */
  readonly location?: string;
  readonly sql: string;
  /** Named STRING parameters (cast in SQL where another type is needed). */
  readonly params: readonly { readonly name: string; readonly value: string }[];
  /** The columns the caller reads; a result without one of them is a `month_gap`. */
  readonly columns: readonly string[];
  readonly maxBytesBilled: number;
  /** Names the read in messages (the month, `YYYY-MM`). */
  readonly label: string;
}

type Page = {
  readonly names: string[];
  readonly rows: unknown[];
  readonly pageToken: string | null;
  readonly complete: boolean;
  readonly totalRows: number | null;
  readonly job: { readonly project: string; readonly id: string; readonly location: string | null };
};

function fieldNames(body: Record<string, unknown>): string[] {
  const schema = isRecord(body["schema"]) ? body["schema"] : {};
  const fields = Array.isArray(schema["fields"]) ? (schema["fields"] as unknown[]) : [];
  const names: string[] = [];
  for (const f of fields) {
    if (isRecord(f) && typeof f["name"] === "string") names.push(f["name"]);
  }
  return names;
}

/** The job's own project and location: a poll in another project or location would not find it. */
function jobOf(ref: Record<string, unknown>, id: string, project: string): Page["job"] {
  return {
    project: typeof ref["projectId"] === "string" ? ref["projectId"] : project,
    id,
    location:
      typeof ref["location"] === "string" && ref["location"] !== "" ? ref["location"] : null,
  };
}

function readPage(body: Record<string, unknown>, project: string): Page | null {
  const ref = isRecord(body["jobReference"]) ? body["jobReference"] : {};
  const id = ref["jobId"];
  if (typeof id !== "string" || id === "") return null;
  const token = body["pageToken"];
  const total = body["totalRows"];
  return {
    names: fieldNames(body),
    rows: Array.isArray(body["rows"]) ? (body["rows"] as unknown[]) : [],
    pageToken: typeof token === "string" && token !== "" ? token : null,
    complete: body["jobComplete"] === true,
    totalRows: typeof total === "string" && /^\d+$/.test(total) ? Number(total) : null,
    job: jobOf(ref, id, project),
  };
}

function decodeRow(
  row: unknown,
  columns: readonly string[],
  index: ReadonlyMap<string, number>,
  width: number,
): Record<string, string | null> | null {
  const cells = isRecord(row) && Array.isArray(row["f"]) ? (row["f"] as unknown[]) : null;
  if (cells?.length !== width) return null;
  const r: Record<string, string | null> = {};
  for (const c of columns) {
    const cell = cells[index.get(c) as number];
    const v = isRecord(cell) ? cell["v"] : undefined;
    if (v !== null && typeof v !== "string") return null;
    r[c] = v;
  }
  return r;
}

function decodeRows(
  columns: readonly string[],
  names: readonly string[],
  rows: readonly unknown[],
): Record<string, string | null>[] | null {
  const index = new Map(names.map((n, i) => [n, i] as const));
  const out: Record<string, string | null>[] = [];
  for (const row of rows) {
    const r = decodeRow(row, columns, index, names.length);
    if (r === null) return null;
    out.push(r);
  }
  return out;
}

function pollUrl(job: Page["job"], token: string | null): string {
  const q = new URLSearchParams({
    maxResults: String(BQ_QUERY_PAGE_SIZE),
    timeoutMs: String(POLL_WAIT_MS),
  });
  if (job.location !== null) q.set("location", job.location);
  if (token !== null) q.set("pageToken", token);
  return `${BQ_BASE}/projects/${encodeURIComponent(job.project)}/queries/${encodeURIComponent(job.id)}?${q.toString()}`;
}

/** One read: the first `jobs.query`, the polls of an unfinished job, then every result page. */
export async function runBqQuery(
  ctx: SyncContext,
  deps: BqDeps,
  call: BqCall,
  args: BqQueryArgs,
): Promise<{ kind: "ok"; rows: Record<string, string | null>[] } | BqFail> {
  const first = await bqRequest(
    ctx,
    call,
    deps,
    `${BQ_BASE}/projects/${encodeURIComponent(args.project)}/queries`,
    {
      query: args.sql,
      useLegacySql: false,
      maximumBytesBilled: String(args.maxBytesBilled),
      parameterMode: "NAMED",
      queryParameters: args.params.map((p) => ({
        name: p.name,
        parameterType: { type: "STRING" },
        parameterValue: { value: p.value },
      })),
      timeoutMs: FIRST_WAIT_MS,
      maxResults: BQ_QUERY_PAGE_SIZE,
      ...(args.location === undefined ? {} : { location: args.location }),
    },
  );
  if (first.kind !== "json") return first;
  const rest = await finishQuery(ctx, deps, call, args, first.body);
  // The job was accepted: a failure from here on may have billed a scan.
  return rest.kind === "ok" ? rest : { ...rest, scanned: true };
}

/** Cancels a job that did not finish in time (best effort: the answer is not needed). */
async function cancelJob(
  ctx: SyncContext,
  call: BqCall,
  deps: BqDeps,
  job: Page["job"],
): Promise<void> {
  const q = job.location === null ? "" : `?location=${encodeURIComponent(job.location)}`;
  await bqRequest(
    ctx,
    call,
    deps,
    `${BQ_BASE}/projects/${encodeURIComponent(job.project)}/jobs/${encodeURIComponent(job.id)}/cancel${q}`,
    {},
    false,
  );
}

type Okay = { kind: "ok"; rows: Record<string, string | null>[] };

/** Polls an unfinished job until it completes, or says why it did not. */
async function awaitJob(
  ctx: SyncContext,
  deps: BqDeps,
  call: BqCall,
  args: BqQueryArgs,
  first: Page,
): Promise<Page | BqFail> {
  let page = first;
  let polls = 0;
  while (!page.complete) {
    if (++polls > BQ_QUERY_MAX_POLLS) {
      await cancelJob(ctx, call, deps, page.job);
      return {
        kind: "month_gap",
        reason: `the ${args.label} ${call.noun} query did not finish in time and was cancelled`,
      };
    }
    const r = await bqRequest(ctx, call, deps, pollUrl(page.job, null), undefined, false); // NOSONAR S9382: each poll depends on the previous reply
    if (r.kind !== "json") return r;
    const next = readPage(r.body, args.project);
    if (next === null) return { kind: "retry" };
    page = next;
  }
  return page;
}

/** Follows the page tokens of a complete first page; every row, or the outcome that stopped it. */
async function readPages(
  ctx: SyncContext,
  deps: BqDeps,
  call: BqCall,
  args: BqQueryArgs,
  first: Page,
): Promise<{ rows: unknown[]; total: number | null } | BqFail> {
  const names = first.names;
  const collected: unknown[] = [...first.rows];
  const seen = new Set<string>();
  let page = first;
  let total = page.totalRows;
  let pages = 1;
  while (page.pageToken !== null) {
    if (seen.has(page.pageToken)) {
      // a token that does not advance
      return { kind: "month_gap", reason: "BigQuery repeated a result page token" };
    }
    seen.add(page.pageToken);
    if (++pages > BQ_QUERY_MAX_PAGES) {
      return {
        kind: "month_gap",
        reason: `the ${args.label} ${call.noun} result is longer than ${String(BQ_QUERY_MAX_PAGES * BQ_QUERY_PAGE_SIZE)} rows; that month was not updated`,
      };
    }
    const r = await bqRequest(
      ctx,
      call,
      deps,
      pollUrl(first.job, page.pageToken),
      undefined,
      false,
    ); // NOSONAR S9382: each page token comes from the previous page
    if (r.kind !== "json") return r;
    const next = readPage(r.body, args.project);
    if (!next?.complete) return { kind: "retry" };
    if (next.names.length > 0 && next.names.join() !== names.join()) return { kind: "retry" };
    collected.push(...next.rows);
    total = next.totalRows ?? total;
    page = next;
  }
  return { rows: collected, total };
}

async function finishQuery(
  ctx: SyncContext,
  deps: BqDeps,
  call: BqCall,
  args: BqQueryArgs,
  firstBody: Record<string, unknown>,
): Promise<Okay | BqFail> {
  const start = readPage(firstBody, args.project);
  if (start === null) return { kind: "retry" };
  const page = await awaitJob(ctx, deps, call, args, start);
  if (!("complete" in page)) return page;
  const names = page.names;
  if (!args.columns.every((c) => names.includes(c))) {
    return {
      kind: "month_gap",
      reason: `BigQuery returned the ${call.noun} rows without the columns the sync reads; that month was not updated`,
    };
  }
  const read = await readPages(ctx, deps, call, args, page);
  if (!("rows" in read)) return read;
  if (read.total !== null && read.total !== read.rows.length) {
    return {
      kind: "month_gap",
      reason: `BigQuery returned ${String(read.rows.length)} of ${String(read.total)} ${call.noun} rows`,
    };
  }
  const rows = decodeRows(args.columns, names, read.rows);
  if (rows === null) {
    return {
      kind: "month_gap",
      reason: `BigQuery returned ${call.noun} rows that could not be read; that month was not updated`,
    };
  }
  return { kind: "ok", rows };
}
