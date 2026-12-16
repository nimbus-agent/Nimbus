/** Shared harness for the `pdf-fetch` suites: a real ledger db, and injected `lookup`/`fetch`. */
import { Database } from "bun:sqlite";

import type { PdfHostEntry } from "../../config/clips-toml.ts";
import { runIndexedSchemaMigrations } from "../../index/migrations/runner.ts";
import { ensureFullSqlite } from "../../platform/sqlite-runtime.ts";
import type { PdfFetchDeps } from "./pdf-fetch.ts";

export type Row = {
  id: number;
  source_type: string;
  source_id: string | null;
  destination: string;
  method: string;
  payload_summary: string;
  result_status: string;
};

export type Reply =
  | { readonly status: number; readonly headers?: Record<string, string>; readonly body?: string }
  | "hang"
  | "throw";

export const PDF = "%PDF-1.7\n1 0 obj\n";
export const UA = "Nimbus/1.2.3 (clip-pdf)";

const dbs: Database[] = [];

/** Close every harness db a test opened; call from `afterEach`. */
export function closeHarnessDbs(): void {
  for (const db of dbs.splice(0)) {
    try {
      db.close();
    } catch {
      // already closed by the test
    }
  }
}

const NULL_BODY_STATUSES: ReadonlySet<number> = new Set([101, 204, 205, 304]);

export function body(text: string): ReadableStream<Uint8Array> {
  const bytes = new TextEncoder().encode(text);
  return new ReadableStream<Uint8Array>({
    start(controller) {
      if (bytes.byteLength > 0) controller.enqueue(bytes);
      controller.close();
    },
  });
}

export function redirect(location: string): Reply {
  return { status: 302, headers: { location }, body: "moved" };
}

export function pdf(contentType = "application/pdf"): Reply {
  return { status: 200, headers: { "content-type": contentType }, body: PDF };
}

export interface Harness {
  readonly deps: PdfFetchDeps;
  readonly db: Database;
  readonly events: string[];
  readonly lookups: string[];
  readonly inits: RequestInit[];
  readonly bodies: ReadableStream<Uint8Array>[];
  /** Every Response the fake fetch built, in order (a reply it failed to build is absent). */
  readonly responses: Response[];
  rows(): Row[];
}

export function harness(opts: {
  readonly routes: Record<string, Reply>;
  readonly dns?: Record<string, readonly string[] | "throw">;
  readonly hosts?: readonly PdfHostEntry[];
  readonly env?: Record<string, string | undefined>;
  readonly timeoutMs?: number;
}): Harness {
  ensureFullSqlite();
  const db = new Database(":memory:");
  dbs.push(db);
  runIndexedSchemaMigrations(db, 71);
  const events: string[] = [];
  const lookups: string[] = [];
  const inits: RequestInit[] = [];
  const bodies: ReadableStream<Uint8Array>[] = [];
  const responses: Response[] = [];
  const rows = (): Row[] => db.query("SELECT * FROM egress_ledger ORDER BY id").all() as Row[];
  let seen = 0;
  let fetches = 0;
  const flushRows = (): void => {
    for (const r of rows().slice(seen)) {
      seen += 1;
      events.push(`row:${seen}:${r.destination}`);
    }
  };
  const deps: PdfFetchDeps = {
    db,
    label: "laptop",
    hosts: opts.hosts ?? [],
    env: opts.env ?? {},
    userAgent: UA,
    now: () => 1_000,
    ...(opts.timeoutMs === undefined ? {} : { timeoutMs: opts.timeoutMs }),
    lookup: async (host) => {
      lookups.push(host);
      const a = opts.dns?.[host] ?? [[93, 184, 216, 34].join(".")];
      if (a === "throw") throw new Error("ENOTFOUND");
      return a.map((address) => ({ address }));
    },
    fetch: (url, init) => {
      flushRows();
      fetches += 1;
      events.push(`fetch:${fetches}`);
      inits.push(init);
      const reply = opts.routes[url.href];
      if (reply === undefined) throw new Error(`unexpected fetch ${url.href}`);
      if (reply === "hang") return new Promise<Response>(() => {});
      if (reply === "throw") return Promise.reject(new Error("ECONNRESET"));
      // A real fetch gives a null-body status (101, 204, 205, 304) a null body, and the WHATWG
      // constructor refuses any other (Bun does not enforce it; the fixture stays faithful anyway).
      const b = NULL_BODY_STATUSES.has(reply.status) ? null : body(reply.body ?? "");
      if (b !== null) bodies.push(b);
      const res = new Response(b, { status: reply.status, headers: reply.headers ?? {} });
      responses.push(res);
      return Promise.resolve(res);
    },
  };
  return { deps, db, events, lookups, inits, bodies, responses, rows };
}

export function statuses(h: Harness): string[] {
  return h.rows().map((r) => r.result_status);
}

export function destinations(h: Harness): string[] {
  return h.rows().map((r) => r.destination);
}
