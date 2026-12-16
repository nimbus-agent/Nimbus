// The test harness shared by the GitGuardian sync tests: a recording fake API, a context whose rate
// limiter counts acquires without waiting, and a logger that keeps every line it was given.
import type { Database } from "bun:sqlite";
import { expect } from "bun:test";
import pino from "pino";

import { ProviderRateLimiter } from "../sync/rate-limiter.ts";
import type { SyncContext, SyncResult } from "../sync/types.ts";
import {
  createMemoryIndexDb,
  createStubVault,
  syncTestContext,
} from "./connector-sync-test-helpers.ts";
import type { GitguardianFetch } from "./gitguardian-api.ts";
import { incident } from "./gitguardian-incident-fixtures.ts";
import { createGitguardianSyncable } from "./gitguardian-sync.ts";

export const KEY = "gg-test-key";
export const ROOT = "https://api.gitguardian.com/v1";

export interface RecordedCall {
  readonly url: string;
  readonly auth: string | null;
  readonly redirect: string | undefined;
}

export type Handler = (url: URL) => Response | Promise<Response>;

/** A fetch that records every call and answers through `handler`. */
export function recordingFetch(handler: Handler): {
  fetch: GitguardianFetch;
  calls: RecordedCall[];
} {
  const calls: RecordedCall[] = [];
  const fetch: GitguardianFetch = async (url, init) => {
    const headers = new Headers(init?.headers);
    calls.push({ url, auth: headers.get("authorization"), redirect: init?.redirect });
    return handler(new URL(url));
  };
  return { fetch, calls };
}

export interface Harness {
  readonly db: Database;
  readonly ctx: SyncContext;
  readonly logs: string[];
  /** `acquire` and `fetch`, in the order they happened (see `ordered`). */
  readonly events: string[];
  acquires(): number;
}

export function harness(
  vaultEntries: Readonly<Record<string, string | null>>,
  db: Database = createMemoryIndexDb(),
): Harness {
  const logs: string[] = [];
  const logger = pino(
    { level: "debug" },
    {
      write: (line: string) => {
        logs.push(line);
      },
    },
  );
  let acquired = 0;
  const events: string[] = [];
  const limiter = new ProviderRateLimiter();
  limiter.acquire = (provider) => {
    if (provider === "gitguardian") {
      acquired += 1;
      events.push("acquire");
    }
    return Promise.resolve();
  };
  const base = syncTestContext(db, createStubVault(vaultEntries), "gitguardian");
  const ctx: SyncContext = { ...base, logger, rateLimiter: limiter };
  return { db, ctx, logs, events, acquires: () => acquired };
}

/** `fetch` that also records each call into the harness's shared event log. */
export function ordered(h: Harness, fetch: GitguardianFetch): GitguardianFetch {
  return (url, init) => {
    h.events.push("fetch");
    return fetch(url, init);
  };
}

/** Every fetch is immediately preceded by its own acquire, and there is no other acquire. */
export function expectAcquireBeforeEachFetch(events: readonly string[]): void {
  const fetches = events.filter((e) => e === "fetch").length;
  expect(fetches).toBeGreaterThan(0);
  expect(events).toEqual(Array.from({ length: fetches }, () => ["acquire", "fetch"]).flat());
}

export async function runSync(
  h: Harness,
  fetch: GitguardianFetch,
  cursor: string | null = null,
  now = 1_700_000_000_000,
): Promise<SyncResult> {
  const sync = createGitguardianSyncable({
    ensureGitguardianMcpRunning: async () => {},
    fetch,
    now: () => now,
  });
  return sync.sync(h.ctx, cursor);
}

/** An incident page response, with an optional raw `Link` header. */
export function page(rows: readonly unknown[], link?: string): Response {
  return new Response(JSON.stringify(rows), {
    status: 200,
    headers: link === undefined ? {} : { Link: link },
  });
}

export function nextLink(target: string): string {
  return `<${target}>; rel="next"`;
}

export function inc(id: number, over: Record<string, unknown> = {}): Record<string, unknown> {
  return incident({ id, ...over });
}

/** One occurrence list: the first occurrence carries the given repo. */
export function occurrence(fullName = "acme/pay"): Response {
  return Response.json([
    {
      source: { type: "github", full_name: fullName, url: `https://github.com/${fullName}` },
      filepath: "src/config.ts",
      sha: "abc123",
      url: `https://github.com/${fullName}/blob/abc123/src/config.ts`,
      date: "2026-11-30T09:00:00Z",
      matches: [{ name: "PLANT-OCC-MATCH" }],
    },
  ]);
}

export function storedMeta(db: Database, id: number): Record<string, unknown> | null {
  const row = db
    .query("SELECT metadata FROM item WHERE service = 'gitguardian' AND external_id = ?")
    .get(String(id)) as { metadata: string } | null;
  return row === null ? null : (JSON.parse(row.metadata) as Record<string, unknown>);
}

export { encodeGitguardianCursor as cursorFor } from "./gitguardian-sync.ts";

export function isIncidentList(url: URL): boolean {
  return url.pathname.endsWith("/incidents/secrets");
}

export function isOccurrenceList(url: URL): boolean {
  return url.pathname.endsWith("/occurrences/secrets");
}
