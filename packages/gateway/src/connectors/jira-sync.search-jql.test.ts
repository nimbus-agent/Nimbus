import { expect, test } from "bun:test";

import {
  boundTestCapabilities,
  createMemoryIndexDb,
  createStubVault,
  describeWithFetchRestore,
  expectServiceItemCount,
  silentSyncContextExtras,
  urlFromFetchInput,
} from "./connector-sync-test-helpers.ts";
import { createJiraSyncable } from "./jira-sync.ts";
import { encodeNimbusJsonCursor } from "./nimbus-json-cursor.ts";

// Atlassian removed `POST /rest/api/3/search` (it answers 410 Gone) for the enhanced
// `POST /rest/api/3/search/jql`, which pages by `nextPageToken` and reports `isLast`; it has no
// `startAt` and no `total`, and may return fewer issues than `maxResults` on a page that is not the
// last. Every sync failed with HTTP 410 until the gateway moved.

type SearchBody = { jql: string; maxResults: number; nextPageToken?: string; startAt?: unknown };

function setup() {
  const db = createMemoryIndexDb();
  const vault = createStubVault({
    "jira.email": "u@example.com",
    "jira.api_token": "tok",
    "jira.base_url": "https://example.atlassian.net",
  });
  return {
    db,
    ctx: { db, vault, ...silentSyncContextExtras(), ...boundTestCapabilities(db, vault, "jira") },
  };
}

function issue(n: number): Record<string, unknown> {
  return {
    id: String(n),
    key: `NIM-${String(n)}`,
    fields: { summary: `s ${String(n)}`, updated: "2026-04-01T12:00:00.000+0000" },
  };
}

const issues = (from: number, count: number) =>
  Array.from({ length: count }, (_, i) => issue(from + i));

/** A cursor whose snapshot, on-call and alert passes ran just now: only the incremental search. */
function freshCursor(): string {
  return encodeNimbusJsonCursor("nimbus-jra1:", {
    v: 1,
    floorJql: null,
    snapAt: Date.now(),
    ocAt: Date.now(),
    alAt: Date.now(),
  });
}

/** Records every search request; `answer` gets the parsed body and the request's index. */
function searchFetch(
  answer: (body: SearchBody, i: number) => Record<string, unknown>,
  seen: Array<{ url: string; body: SearchBody }>,
): typeof fetch {
  return (async (input: unknown, init?: { body?: unknown }): Promise<Response> => {
    const body = JSON.parse(String(init?.body)) as SearchBody;
    seen.push({ url: urlFromFetchInput(input as Parameters<typeof fetch>[0]), body });
    return new Response(JSON.stringify(answer(body, seen.length - 1)), { status: 200 });
  }) as unknown as typeof fetch;
}

describeWithFetchRestore("jira sync on the enhanced JQL search", () => {
  test("searches POST /rest/api/3/search/jql and sends no startAt", async () => {
    const { ctx } = setup();
    const seen: Array<{ url: string; body: SearchBody }> = [];
    globalThis.fetch = searchFetch(() => ({ issues: [issue(1)], isLast: true }), seen);

    await createJiraSyncable({ ensureJiraMcpRunning: async () => {} }).sync(ctx, freshCursor());

    expect(seen).toHaveLength(1);
    expect(seen[0]?.url).toBe("https://example.atlassian.net/rest/api/3/search/jql");
    expect(seen[0]?.body.maxResults).toBe(50);
    expect(seen[0]?.body).not.toHaveProperty("startAt");
    expect(seen[0]?.body).not.toHaveProperty("nextPageToken");
  });

  test("pages by nextPageToken until isLast", async () => {
    const { db, ctx } = setup();
    const seen: Array<{ url: string; body: SearchBody }> = [];
    globalThis.fetch = searchFetch(
      (_b, i) =>
        i === 0
          ? { issues: issues(1, 50), nextPageToken: "tok-2", isLast: false }
          : { issues: issues(51, 1), isLast: true },
      seen,
    );

    const r = await createJiraSyncable({ ensureJiraMcpRunning: async () => {} }).sync(
      ctx,
      freshCursor(),
    );

    expect(seen.map((s) => s.body.nextPageToken)).toEqual([undefined, "tok-2"]);
    expect(r.itemsUpserted).toBe(51);
    expectServiceItemCount(db, "jira", 51);
  });

  test("a short page that is not the last does not end the sync", async () => {
    const { ctx } = setup();
    const seen: Array<{ url: string; body: SearchBody }> = [];
    globalThis.fetch = searchFetch(
      (_b, i) =>
        i === 0
          ? { issues: issues(1, 3), nextPageToken: "tok-2", isLast: false }
          : { issues: issues(4, 2), isLast: true },
      seen,
    );

    const r = await createJiraSyncable({ ensureJiraMcpRunning: async () => {} }).sync(
      ctx,
      freshCursor(),
    );

    expect(seen).toHaveLength(2);
    expect(r.itemsUpserted).toBe(5);
  });

  test("a page with no token ends the sync even without isLast", async () => {
    const { ctx } = setup();
    const seen: Array<{ url: string; body: SearchBody }> = [];
    globalThis.fetch = searchFetch(() => ({ issues: issues(1, 50) }), seen);

    await createJiraSyncable({ ensureJiraMcpRunning: async () => {} }).sync(ctx, freshCursor());

    expect(seen).toHaveLength(1);
  });

  test("a token that repeats ends the sync rather than loop", async () => {
    const { ctx } = setup();
    const seen: Array<{ url: string; body: SearchBody }> = [];
    globalThis.fetch = searchFetch(
      () => ({ issues: issues(1, 2), nextPageToken: "same", isLast: false }),
      seen,
    );

    await createJiraSyncable({ ensureJiraMcpRunning: async () => {} }).sync(ctx, freshCursor());

    expect(seen.map((s) => s.body.nextPageToken)).toEqual([undefined, "same"]);
  });
});
