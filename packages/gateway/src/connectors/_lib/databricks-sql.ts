// Phase 8 S4c: one Databricks SQL Statement Execution API 2.0 statement, read whole or not at all
// (https://docs.databricks.com/api/workspace/statementexecution).
//
// POST /api/2.0/sql/statements with `wait_timeout: 50s` and `on_wait_timeout: CONTINUE`, INLINE + JSON_ARRAY (25 MiB
// a statement; EXTERNAL_LINKS would point cross-origin and is never used). PENDING/RUNNING is polled after an
// explicit wait, at most 12 times, then cancelled. A SUCCEEDED result is refused when `manifest.truncated`, when the
// chunks or rows do not add up, or when a column the caller reads is missing; chunk 0 is `result.data_array`, chunks
// 1..n-1 come from `.../result/chunks/{n}` with `data_array` at the top level. A FAILED/CANCELED/CLOSED statement is
// named by a well-formed `error_code` (or its state), never by its message, which can echo the SQL. Everything after
// Databricks accepted the statement is marked `scanned` (it used warehouse time). The token is sent and never logged.
import type { Provider } from "../../sync/rate-limiter.ts";
import type { SyncContext } from "../../sync/types.ts";
import type { CostMonthOutcome } from "../cost-month-sync.ts";

export const DATABRICKS_MAX_POLLS = 12;
/**
 * Polls while the statement is PENDING (a stopped Pro or Classic warehouse is still starting, which takes minutes):
 * 10 minutes at the poll delay, counted apart from the RUNNING polls so a cold start never cancels a daily run.
 */
export const DATABRICKS_MAX_PENDING_POLLS = 120;
export const DATABRICKS_POLL_DELAY_MS = 5_000;
export const DATABRICKS_MAX_CHUNKS = 64;
const ID_RE = /^[A-Za-z0-9-]{1,128}$/;
const CODE_RE = /^[A-Z0-9_]{1,64}$/;

export type DatabricksFail = Exclude<CostMonthOutcome, { kind: "ok" }> & {
  readonly scanned?: boolean;
};

export interface DatabricksDeps {
  readonly fetch: (url: string, init?: RequestInit) => Promise<Response>;
  readonly sleep: (ms: number) => Promise<void>;
}

export interface DatabricksCall {
  readonly serviceId: string;
  readonly limiter: Provider;
  /** The word in result messages ("the 2026-11 usage statement ..."). */
  readonly noun: string;
  readonly gaps: {
    /** HTTP 401/403: the token or the warehouse. */
    readonly access: string;
    /** A FAILED/CANCELED/CLOSED statement, by its error code or state. */
    readonly failed: (codeOrState: string) => string;
    /** Any other HTTP status. */
    readonly http: (status: number) => string;
  };
}

export interface DatabricksStatementArgs {
  /** `https://<hostname>`, from `databricksHost` (already checked). */
  readonly origin: string;
  readonly token: string;
  readonly statement: string;
  /** Named `DATE` parameters (`:name` in the statement). */
  readonly params: readonly { readonly name: string; readonly value: string }[];
  readonly warehouseId: string;
  /** The columns the caller reads (lowercase); a result without one is a `month_gap`. */
  readonly columns: readonly string[];
  readonly label: string;
}

type Rows = { kind: "ok"; rows: Record<string, string | null>[] };
type Body = Record<string, unknown>;
type Sent = { status: number; body: Body | null; res: Response };

const isRecord = (v: unknown): v is Body =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const recordAt = (b: Body | null | undefined, k: string): Body | null => {
  const v = b?.[k];
  return isRecord(v) ? v : null;
};

async function send(
  ctx: SyncContext,
  deps: DatabricksDeps,
  call: DatabricksCall,
  url: string,
  token: string,
  json?: unknown,
): Promise<Sent | null> {
  await ctx.rateLimiter.acquire(call.limiter);
  try {
    const res = await deps.fetch(url, {
      method: json === undefined ? "GET" : "POST",
      headers: {
        Authorization: `Bearer ${token}`,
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

/** A non-200 answer as an outcome; no Databricks message text is ever carried. */
function httpFailure(ctx: SyncContext, call: DatabricksCall, sent: Sent): DatabricksFail {
  if (sent.status === 401 || sent.status === 403) return { kind: "gap", reason: call.gaps.access };
  if (sent.status === 429) {
    const sec = Number.parseInt(sent.res.headers.get("retry-after") ?? "60", 10);
    ctx.rateLimiter.penalise(call.limiter, Number.isFinite(sec) && sec > 0 ? sec * 1000 : 60_000);
    return { kind: "retry" };
  }
  if (sent.status >= 500) return { kind: "retry" };
  return { kind: "gap", reason: call.gaps.http(sent.status) };
}

const scanned = (f: DatabricksFail): DatabricksFail => ({ ...f, scanned: true });

function stateOf(body: Body | null): string {
  const s = recordAt(body, "status")?.["state"];
  return typeof s === "string" ? s : "";
}

function failedState(call: DatabricksCall, body: Body | null, st: string): DatabricksFail {
  const code = recordAt(recordAt(body, "status"), "error")?.["error_code"];
  const named = typeof code === "string" && CODE_RE.test(code) ? code : st;
  return scanned({ kind: "gap", reason: call.gaps.failed(named) });
}

function count(v: unknown): number | null {
  if (v === undefined) return 0;
  if (typeof v === "number" && Number.isSafeInteger(v) && v >= 0) return v;
  return null;
}

type Shape = { names: string[]; total: number; chunks: number };

/** Checks the manifest: not truncated, the columns the sync reads, sane counts. */
function readShape(
  call: DatabricksCall,
  args: DatabricksStatementArgs,
  first: Body,
  gap: (reason: string) => DatabricksFail,
  unreadable: DatabricksFail,
): Shape | DatabricksFail {
  const manifest = recordAt(first, "manifest");
  if (manifest?.["truncated"] === true) {
    return gap(
      `Databricks truncated the ${args.label} ${call.noun} result; that month was not updated`,
    );
  }
  const columns = recordAt(manifest, "schema")?.["columns"];
  const names = (Array.isArray(columns) ? columns : []).map((c) =>
    isRecord(c) && typeof c["name"] === "string" ? c["name"].toLowerCase() : "",
  );
  if (!args.columns.every((c) => names.includes(c))) {
    return gap(
      `Databricks returned the ${args.label} ${call.noun} rows without the columns the sync reads; that month was not updated`,
    );
  }
  const total = count(manifest?.["total_row_count"]);
  const chunks = count(manifest?.["total_chunk_count"]);
  if (total === null || chunks === null || chunks > DATABRICKS_MAX_CHUNKS) return unreadable;
  return { names, total, chunks };
}

/** The first chunk's rows; a manifest that contradicts them is unreadable. */
function firstChunkRows(first: Body, shape: Shape): unknown[] | null {
  const data = recordAt(first, "result")?.["data_array"];
  // Rows with no (or a zero) chunk count contradict the manifest: never read as an empty month.
  if (shape.chunks === 0) return Array.isArray(data) && data.length > 0 ? null : [];
  // An empty result may carry a chunk with no `data_array`; only a NON-empty one must have rows.
  if (!Array.isArray(data)) return shape.total > 0 ? null : [];
  return data as unknown[];
}

/** Reads every chunk of a SUCCEEDED result into rows by the caller's columns. */
async function readResult(
  ctx: SyncContext,
  deps: DatabricksDeps,
  call: DatabricksCall,
  args: DatabricksStatementArgs,
  first: Body,
): Promise<Rows | DatabricksFail> {
  const gap = (reason: string): DatabricksFail => scanned({ kind: "month_gap", reason });
  const unreadable = gap(
    `Databricks returned ${call.noun} rows that could not be read; the ${args.label} month was not updated`,
  );
  const shape = readShape(call, args, first, gap, unreadable);
  if ("kind" in shape) return shape;
  const collected = firstChunkRows(first, shape);
  if (collected === null) return unreadable;
  const id = first["statement_id"];
  for (let n = 1; n < shape.chunks; n++) {
    if (typeof id !== "string" || !ID_RE.test(id)) return unreadable;
    const r = await send(
      ctx,
      deps,
      call,
      `${args.origin}/api/2.0/sql/statements/${id}/result/chunks/${String(n)}`,
      args.token,
    ); // NOSONAR S9382: chunks in order through the limiter
    if (r === null) return scanned({ kind: "retry" });
    if (r.status !== 200) return scanned(httpFailure(ctx, call, r));
    const data = r.body?.["data_array"];
    if (!Array.isArray(data)) return unreadable;
    collected.push(...(data as unknown[]));
  }
  if (collected.length !== shape.total) {
    return gap(
      `Databricks returned ${String(collected.length)} of ${String(shape.total)} ${call.noun} rows; the ${args.label} month was not updated`,
    );
  }
  const rows = toRows(collected, shape.names, args.columns);
  return rows === null ? unreadable : { kind: "ok", rows };
}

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

/** One answer that carries a statement state: read it, or say what to do next. */
async function settle(
  ctx: SyncContext,
  deps: DatabricksDeps,
  call: DatabricksCall,
  args: DatabricksStatementArgs,
  body: Body | null,
): Promise<Rows | DatabricksFail | "pending" | "running"> {
  const st = stateOf(body);
  if (st === "SUCCEEDED" && body !== null) return readResult(ctx, deps, call, args, body);
  if (st === "FAILED" || st === "CANCELED" || st === "CLOSED") return failedState(call, body, st);
  if (st === "PENDING") return "pending";
  if (st === "RUNNING") return "running";
  return scanned({ kind: "retry" });
}

export async function runDatabricksStatement(
  ctx: SyncContext,
  deps: DatabricksDeps,
  call: DatabricksCall,
  args: DatabricksStatementArgs,
): Promise<Rows | DatabricksFail> {
  const first = await send(ctx, deps, call, `${args.origin}/api/2.0/sql/statements`, args.token, {
    statement: args.statement,
    warehouse_id: args.warehouseId,
    parameters: args.params.map((p) => ({ name: p.name, value: p.value, type: "DATE" })),
    wait_timeout: "50s",
    on_wait_timeout: "CONTINUE",
    disposition: "INLINE",
    format: "JSON_ARRAY",
  });
  if (first === null) return { kind: "retry" };
  if (first.status !== 200) return httpFailure(ctx, call, first);
  const now = await settle(ctx, deps, call, args, first.body);
  if (now !== "running" && now !== "pending") return now;
  const id = first.body?.["statement_id"];
  if (typeof id !== "string" || !ID_RE.test(id)) return scanned({ kind: "retry" });
  const statementUrl = `${args.origin}/api/2.0/sql/statements/${id}`;
  const polled = await pollStatement(ctx, deps, call, args, statementUrl);
  if (polled !== null) return polled;
  await send(ctx, deps, call, `${statementUrl}/cancel`, args.token, {});
  return scanned({
    kind: "month_gap",
    reason: `the ${args.label} ${call.noun} statement did not finish in time and was cancelled`,
  });
}

/** Polls a running statement until it settles; null when the poll budget ran out. */
async function pollStatement(
  ctx: SyncContext,
  deps: DatabricksDeps,
  call: DatabricksCall,
  args: DatabricksStatementArgs,
  statementUrl: string,
): Promise<Rows | DatabricksFail | null> {
  let running = 0;
  let pending = 0;
  while (running < DATABRICKS_MAX_POLLS && pending < DATABRICKS_MAX_PENDING_POLLS) {
    await deps.sleep(DATABRICKS_POLL_DELAY_MS); // NOSONAR S9382: each poll waits for the statement
    const r = await send(ctx, deps, call, statementUrl, args.token); // NOSONAR S9382: each poll depends on the previous
    if (r === null) return scanned({ kind: "retry" });
    if (r.status !== 200) return scanned(httpFailure(ctx, call, r));
    const next = await settle(ctx, deps, call, args, r.body);
    if (next === "pending") pending += 1;
    else if (next === "running") running += 1;
    else return next;
  }
  return null;
}
