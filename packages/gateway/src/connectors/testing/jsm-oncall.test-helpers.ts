import type { Database } from "bun:sqlite";
import { ProviderRateLimiter } from "../../sync/rate-limiter.ts";
import type { SyncContext } from "../../sync/types.ts";
import {
  createStubVault,
  syncTestContext,
  urlFromFetchInput,
} from "../connector-sync-test-helpers.ts";
import { JSM_OPS_ROOT, type JsmCreds } from "../jsm-oncall.ts";

export const NOW = Date.UTC(2026, 10, 11, 9, 0);
export const CID = "0123abcd-0123-4abc-8abc-0123456789ab";
export const SITE = "https://acme.atlassian.net";
export const CREDS: JsmCreds = { token: "tok", email: "me@acme.com", baseUrl: SITE };
export const OPS = `${JSM_OPS_ROOT}/${CID}/v1`;

export type Reply = { status?: number; body?: unknown; text?: string };
type Call = { url: string; init?: RequestInit };

export function install(handler: (url: string) => Reply | undefined): { calls: Call[] } {
  const calls: Call[] = [];
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = urlFromFetchInput(input);
    calls.push({ url, ...(init === undefined ? {} : { init }) });
    const r = handler(url);
    if (r === undefined) throw new Error(`unexpected fetch: ${url}`);
    return new Response(r.text ?? JSON.stringify(r.body ?? {}), { status: r.status ?? 200 });
  }) as typeof fetch;
  return { calls };
}

export function ctxFor(db: Database, secrets: Record<string, string> = {}): SyncContext {
  return {
    ...syncTestContext(db, createStubVault(secrets), "jira"),
    rateLimiter: new ProviderRateLimiter({ jira: { requestsPerMinute: 60_000, burstSize: 100 } }),
  };
}

export function happy(over: Record<string, Reply> = {}): (url: string) => Reply | undefined {
  return (url) => {
    const hit = over[url];
    if (hit !== undefined) return hit;
    if (url === `${SITE}/rest/api/3/myself`) return { body: { accountId: "acc-1" } };
    if (url === `${OPS}/schedules`) {
      return { body: { values: [{ id: "sch1", name: "Primary rotation" }] } };
    }
    if (url === `${OPS}/schedules/sch1/on-calls`) {
      return {
        body: {
          data: {
            onCallParticipants: [
              { id: "acc-1", name: "Alice Ng", type: "user" },
              { id: "t1", name: "Team", type: "team" },
            ],
          },
        },
      };
    }
    if (url === `${OPS}/schedules/sch1/next-on-calls`) {
      return {
        body: { nextOnCallParticipants: [{ id: "acc-2", name: "bob@acme.com", type: "user" }] },
      };
    }
    return undefined;
  };
}

export function rows(
  db: Database,
): Array<{ external_id: string; title: string; meta: Record<string, unknown> }> {
  return (
    db
      .query(
        "SELECT external_id, title, metadata FROM item WHERE service = 'jira' AND type = 'oncall_shift' ORDER BY external_id",
      )
      .all() as Array<{ external_id: string; title: string; metadata: string }>
  ).map((r) => ({
    external_id: r.external_id,
    title: r.title,
    meta: JSON.parse(r.metadata) as Record<string, unknown>,
  }));
}
