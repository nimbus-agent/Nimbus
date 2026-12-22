import type { Database } from "bun:sqlite";
import type { SyncResult } from "../../sync/types.ts";
import {
  createMemoryIndexDb,
  createStubVault,
  syncTestContext,
  urlFromFetchInput,
} from "../connector-sync-test-helpers.ts";
import { createPagerdutySyncable } from "../pagerduty-sync.ts";

type IncidentMetadata = {
  status: string | null;
  incidentId: string;
  opened_at_ms?: number;
  pagerduty_service_id?: string;
  severity?: string;
  urgency?: string;
  assignee_emails?: string[];
  resolved_by_email?: string | null;
  unattributed_actors?: number;
  meta_v?: number;
  resolved_at_ms?: number;
  status_changed_at_ms?: number;
};

export function readIncidentMetadata(db: Database, externalId: string): IncidentMetadata {
  const row = db
    .prepare("SELECT metadata FROM item WHERE service = ? AND external_id = ?")
    .get("pagerduty", externalId) as { metadata: string };
  return JSON.parse(row.metadata) as IncidentMetadata;
}

// Cursor assertions need fixtures INSIDE the 30-day backfill window: a fresh
// sync floors maxUpdated at now - initialSyncDepthDays, so a hardcoded
// updated_at silently loses the lexicographic max once it ages past the floor.
export function isoHoursAgo(hours: number): string {
  return new Date(Date.now() - hours * 3_600_000).toISOString();
}

export function stubPagerdutyIncidents(incidents: unknown[]): void {
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
    const url = urlFromFetchInput(input);
    if (!url.startsWith("https://api.pagerduty.com/incidents")) {
      throw new Error(`unexpected fetch: ${url}`);
    }
    return new Response(JSON.stringify({ incidents }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;
}

type PdPageResponse = { incidents: unknown[]; more: boolean };

export function stubPagerdutyPages(pages: readonly PdPageResponse[]): { calls: string[] } {
  const calls: string[] = [];
  let i = 0;
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
    const url = urlFromFetchInput(input);
    if (!url.startsWith("https://api.pagerduty.com/incidents")) {
      // The on-call refresh (MB3) also runs on a cursor-less sync; it fails soft on this throw.
      throw new Error(`unexpected fetch: ${url}`);
    }
    calls.push(url);
    const page = pages[i];
    i += 1;
    if (page === undefined) {
      throw new Error(`stubPagerdutyPages: call ${i} exceeds ${pages.length} configured pages`);
    }
    return new Response(JSON.stringify(page), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;
  return { calls };
}

/**
 * Serves the incident list once, then answers /users/{id} lookups from `users`.
 * An id absent from `users` gets the given status, so a 403/404 can be aimed at
 * exactly one actor.
 */
export function stubPagerdutyWithUsers(
  incidents: unknown[],
  users: Record<string, { email?: string; status?: number }>,
): { userCalls: string[] } {
  const userCalls: string[] = [];
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
    const url = urlFromFetchInput(input);
    if (url.startsWith("https://api.pagerduty.com/incidents")) {
      return new Response(JSON.stringify({ incidents, more: false }), { status: 200 });
    }
    if (
      url.startsWith("https://api.pagerduty.com/users/") &&
      url !== "https://api.pagerduty.com/users/me"
    ) {
      userCalls.push(url);
      const id = url.slice("https://api.pagerduty.com/users/".length);
      const u = users[id];
      if (u?.status !== undefined) return new Response("{}", { status: u.status });
      return new Response(JSON.stringify({ user: { id, email: u?.email } }), { status: 200 });
    }
    throw new Error(`unexpected fetch: ${url}`);
  }) as typeof fetch;
  return { userCalls };
}

export function resolvedIncident(id: string, resolverId: string): unknown {
  return {
    id,
    title: `Incident ${id}`,
    status: "resolved",
    updated_at: isoHoursAgo(1),
    created_at: isoHoursAgo(2),
    last_status_change_by: { id: resolverId, type: "user_reference" },
  };
}

export async function runOneSync(incidents: unknown[]): Promise<Database> {
  stubPagerdutyIncidents(incidents);
  const db = createMemoryIndexDb();
  const sync = createPagerdutySyncable({ ensurePagerdutyMcpRunning: async () => {} });
  const vault = createStubVault({ "pagerduty.api_token": "test-token" });
  await sync.sync(syncTestContext(db, vault, "pagerduty"), null);
  return db;
}

export async function runOneSyncWithResult(
  incidents: unknown[],
): Promise<{ db: Database; result: SyncResult }> {
  stubPagerdutyIncidents(incidents);
  const db = createMemoryIndexDb();
  const sync = createPagerdutySyncable({ ensurePagerdutyMcpRunning: async () => {} });
  const vault = createStubVault({ "pagerduty.api_token": "test-token" });
  const result = await sync.sync(syncTestContext(db, vault, "pagerduty"), null);
  return { db, result };
}
