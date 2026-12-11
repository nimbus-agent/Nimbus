// Phase 8 S4b: one Snowflake SQL API v2 statement, read whole or not at all
// (https://docs.snowflake.com/en/developer-guide/sql-api/submitting-requests, .../handling-responses).
//
// POST /api/v2/statements?requestId=<uuid> without `async`, so Snowflake waits up to 45 s server side; a 202 is
// polled after an explicit wait (the limiter is a token bucket and returns at once while it has burst, so it is
// never the back-off), at most BQ-style 12 polls, then the statement is cancelled. Column names are matched
// case-insensitively (Snowflake folds unquoted aliases to uppercase). Partition 0 is the first body's `data`;
// partitions 1..n-1 are fetched in order and the total checked against `numRows`. A refusal names Snowflake's error
// CODE only, never its message (which can echo the SQL). The JWT is sent and never logged.
import type { Provider } from "../../sync/rate-limiter.ts";
import type { SyncContext } from "../../sync/types.ts";
import type { CostMonthOutcome } from "../cost-month-sync.ts";

export const SNOWFLAKE_MAX_POLLS = 12;
export const SNOWFLAKE_POLL_DELAY_MS = 5_000;
/** The statement's own server-side limit, so a runaway scan stops on Snowflake's side too. */
const STATEMENT_TIMEOUT_S = 600;

export type SnowflakeFail = Exclude<CostMonthOutcome, { kind: "ok" }> & {
  readonly scanned?: boolean;
};

export interface SnowflakeDeps {
  readonly fetch: (url: string, init?: RequestInit) => Promise<Response>;
  readonly sleep: (ms: number) => Promise<void>;
  readonly requestId: () => string;
}

export interface SnowflakeCall {
  readonly serviceId: string;
  readonly limiter: Provider;
  /** The word in result messages ("the 2026-11 usage statement ..."). */
  readonly noun: string;
  readonly gaps: {
    readonly access: string;
    /** A 422: the statement failed; the reason is built from Snowflake's error code only. */
    readonly refused: (code: string) => string;
  };
}

export interface SnowflakeStatementArgs {
  /** `https://<host>.snowflakecomputing.com`, from `snowflakeHost` (already checked). */
  readonly host: string;
  readonly jwt: string;
  readonly statement: string;
  /** Positional TEXT bindings (`?` in order). */
  readonly bindings: readonly string[];
  readonly warehouse: string;
  readonly role?: string;
  /** The columns the caller reads (lowercase); a result without one is a `month_gap`. */
  readonly columns: readonly string[];
  readonly label: string;
}

type Rows = { kind: "ok"; rows: Record<string, string | null>[] };
type Body = Record<string, unknown>;

const isRecord = (v: unknown): v is Body =>
  typeof v === "object" && v !== null && !Array.isArray(v);

async function send(
  ctx: SyncContext,
  deps: SnowflakeDeps,
  call: SnowflakeCall,
  url: string,
  jwt: string,
  json?: unknown,
): Promise<{ status: number; body: Body | null; res: Response } | null> {
  await ctx.rateLimiter.acquire(call.limiter);
  try {
    const res = await deps.fetch(url, {
      method: json === undefined ? "GET" : "POST",
      headers: {
        Authorization: `Bearer ${jwt}`,
        "X-Snowflake-Authorization-Token-Type": "KEYPAIR_JWT",
        Accept: "application/json",
        ...(json === undefined ? {} : { "Content-Type": "application/json" }),
      },
      ...(json === undefined ? {} : { body: JSON.stringify(json) }),
    });
    let body: unknown = null;
    try {
      body = JSON.parse(await res.text());
    } catch {
      body = null;
    }
    return { status: res.status, body: isRecord(body) ? body : null, res };
  } catch (e) {
    ctx.logger.warn(
      { serviceId: call.serviceId, err: e instanceof Error ? e.name : "error" },
      `${call.serviceId} sync: the request failed; retrying next run`,
    );
    return null;
  }
}

/** A non-200/202 answer as an outcome; no Snowflake message text is ever carried. */
function failureOf(
  ctx: SyncContext,
  call: SnowflakeCall,
  status: number,
  body: Body | null,
  res: Response,
): SnowflakeFail {
  if (status === 401 || status === 403) return { kind: "gap", reason: call.gaps.access };
  if (status === 422) {
    const code =
      typeof body?.["code"] === "string" && /^\d{1,8}$/.test(body["code"])
        ? body["code"]
        : "unknown";
    return { kind: "gap", reason: call.gaps.refused(code) };
  }
  if (status === 429) {
    const sec = Number.parseInt(res.headers.get("retry-after") ?? "60", 10);
    ctx.rateLimiter.penalise(call.limiter, Number.isFinite(sec) && sec > 0 ? sec * 1000 : 60_000);
  }
  return { kind: "retry" };
}

function handleOf(body: Body | null): string | null {
  const h = body?.["statementHandle"];
  return typeof h === "string" && /^[A-Za-z0-9-]{1,128}$/.test(h) ? h : null;
}

/** The rows of the partitions after the first, in order; or the outcome that stopped the read. */
async function morePartitions(
  ctx: SyncContext,
  deps: SnowflakeDeps,
  call: SnowflakeCall,
  args: SnowflakeStatementArgs,
  first: Body,
  partitions: number,
): Promise<unknown[] | SnowflakeFail> {
  const collected: unknown[] = [];
  const handle = handleOf(first);
  for (let p = 1; p < partitions; p++) {
    if (handle === null) return { kind: "retry", scanned: true } as SnowflakeFail;
    const r = await send(
      ctx,
      deps,
      call,
      `${args.host}/api/v2/statements/${handle}?partition=${String(p)}`,
      args.jwt,
    ); // NOSONAR S9382: partitions in order through the limiter
    if (r === null) return { kind: "retry", scanned: true } as SnowflakeFail;
    if (r.status !== 200)
      return { ...failureOf(ctx, call, r.status, r.body, r.res), scanned: true };
    collected.push(...(Array.isArray(r.body?.["data"]) ? (r.body["data"] as unknown[]) : []));
  }
  return collected;
}

/** Maps raw rows to the caller's columns; null when any row cannot be read. */
function toRows(
  collected: unknown[],
  names: string[],
  columns: readonly string[],
): Record<string, string | null>[] | null {
  const index = new Map(names.map((n, i) => [n, i] as const));
  const rows: Record<string, string | null>[] = [];
  for (const row of collected) {
    if (!Array.isArray(row) || row.length !== names.length) return null;
    const out: Record<string, string | null> = {};
    for (const c of columns) {
      const v: unknown = row[index.get(c) as number];
      if (v !== null && typeof v !== "string") return null;
      out[c] = v;
    }
    rows.push(out);
  }
  return rows;
}

/** Reads every partition of a finished result into rows by the caller's columns. */
async function readResult(
  ctx: SyncContext,
  deps: SnowflakeDeps,
  call: SnowflakeCall,
  args: SnowflakeStatementArgs,
  first: Body,
): Promise<Rows | SnowflakeFail> {
  const gap = (reason: string): SnowflakeFail => ({ kind: "month_gap", reason, scanned: true });
  const meta = isRecord(first["resultSetMetaData"]) ? first["resultSetMetaData"] : {};
  const rowType = Array.isArray(meta["rowType"]) ? (meta["rowType"] as unknown[]) : [];
  const names = rowType.map((f) =>
    isRecord(f) && typeof f["name"] === "string" ? f["name"].toLowerCase() : "",
  );
  if (!args.columns.every((c) => names.includes(c))) {
    return gap(
      `Snowflake returned the ${args.label} ${call.noun} rows without the columns the sync reads; that month was not updated`,
    );
  }
  const partitions = Array.isArray(meta["partitionInfo"]) ? meta["partitionInfo"].length : 1;
  const numRows = typeof meta["numRows"] === "number" ? meta["numRows"] : null;
  const more = await morePartitions(ctx, deps, call, args, first, partitions);
  if (!Array.isArray(more)) return more;
  const firstRows = Array.isArray(first["data"]) ? (first["data"] as unknown[]) : [];
  const collected = [...firstRows, ...more];
  if (numRows !== null && numRows !== collected.length) {
    return gap(
      `Snowflake returned ${String(collected.length)} of ${String(numRows)} ${call.noun} rows`,
    );
  }
  const rows = toRows(collected, names, args.columns);
  if (rows === null) {
    return gap(
      `Snowflake returned ${call.noun} rows that could not be read; that month was not updated`,
    );
  }
  return { kind: "ok", rows };
}

export async function runSnowflakeStatement(
  ctx: SyncContext,
  deps: SnowflakeDeps,
  call: SnowflakeCall,
  args: SnowflakeStatementArgs,
): Promise<Rows | SnowflakeFail> {
  const bindings = Object.fromEntries(
    args.bindings.map((value, i) => [String(i + 1), { type: "TEXT", value }] as const),
  );
  const first = await send(
    ctx,
    deps,
    call,
    `${args.host}/api/v2/statements?requestId=${encodeURIComponent(deps.requestId())}`,
    args.jwt,
    {
      statement: args.statement,
      timeout: STATEMENT_TIMEOUT_S,
      warehouse: args.warehouse,
      ...(args.role === undefined ? {} : { role: args.role }),
      bindings,
      parameters: { TIMEZONE: "UTC" },
    },
  );
  if (first === null) return { kind: "retry" };
  if (first.status === 200 && first.body !== null)
    return readResult(ctx, deps, call, args, first.body);
  if (first.status !== 202) {
    const f = failureOf(ctx, call, first.status, first.body, first.res);
    // A 422 is a statement that ran (and may have billed): the back-off applies.
    return first.status === 422 ? { ...f, scanned: true } : f;
  }
  const handle = handleOf(first.body);
  if (handle === null) return { kind: "retry", scanned: true } as SnowflakeFail;
  const polled = await pollStatement(ctx, deps, call, args, handle);
  if (polled !== null) return polled;
  await send(ctx, deps, call, `${args.host}/api/v2/statements/${handle}/cancel`, args.jwt, {});
  return {
    kind: "month_gap",
    reason: `the ${args.label} ${call.noun} statement did not finish in time and was cancelled`,
    scanned: true,
  };
}

/** Polls an accepted statement until it finishes; null when the poll budget ran out. */
async function pollStatement(
  ctx: SyncContext,
  deps: SnowflakeDeps,
  call: SnowflakeCall,
  args: SnowflakeStatementArgs,
  handle: string,
): Promise<Rows | SnowflakeFail | null> {
  for (let poll = 0; poll < SNOWFLAKE_MAX_POLLS; poll++) {
    await deps.sleep(SNOWFLAKE_POLL_DELAY_MS); // NOSONAR S9382: each poll waits for the statement
    const r = await send(ctx, deps, call, `${args.host}/api/v2/statements/${handle}`, args.jwt); // NOSONAR S9382: each poll depends on the previous
    if (r === null) return { kind: "retry", scanned: true } as SnowflakeFail;
    if (r.status === 200 && r.body !== null) return readResult(ctx, deps, call, args, r.body);
    if (r.status !== 202)
      return { ...failureOf(ctx, call, r.status, r.body, r.res), scanned: true };
  }
  return null;
}
