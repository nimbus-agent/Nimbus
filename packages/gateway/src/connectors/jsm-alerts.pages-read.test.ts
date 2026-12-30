import { expect, test } from "bun:test";

import { pagesReadMs } from "../index/paging-read-store.ts";
import { ProviderRateLimiter } from "../sync/rate-limiter.ts";
import {
  createMemoryIndexDb,
  createStubVault,
  describeWithFetchRestore,
  syncTestContext,
  urlFromFetchInput,
} from "./connector-sync-test-helpers.ts";
import { jiraAlertsIfDue } from "./jira-sync/side-passes.ts";
import { JSM_ALERT_MAX_PAGES, JSM_ALERT_PAGE_SIZE, runJsmAlerts } from "./jsm-alerts.ts";

const NOW = Date.parse("2026-11-12T12:00:00.000Z");
const CREDS = { token: "tok", email: "u@acme.com", baseUrl: "https://acme.atlassian.net" };

function setup(answer: (query: string | null, offset: number) => Response) {
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
    const url = new URL(urlFromFetchInput(input));
    return answer(url.searchParams.get("query"), Number(url.searchParams.get("offset")));
  }) as typeof fetch;
  const db = createMemoryIndexDb();
  const vault = createStubVault({ "jira.cloud_id": "0123abcd-0123-4abc-8abc-0123456789ab" });
  const ctx = {
    ...syncTestContext(db, vault, "jira"),
    rateLimiter: new ProviderRateLimiter({ jira: { requestsPerMinute: 60_000, burstSize: 1000 } }),
  };
  return { db, ctx };
}

const alerts = (status: string, count: number, from = 0): Response =>
  new Response(
    JSON.stringify({
      values: Array.from({ length: count }, (_, i) => ({
        id: `${status}-${from + i}`,
        message: "m",
        status,
        createdAt: new Date(NOW - 3_600_000).toISOString(),
        updatedAt: new Date(NOW - 60_000).toISOString(),
        tags: [],
      })),
    }),
  );
const failed = (status = 500): Response => new Response("{}", { status });

async function readAfter(answer: Parameters<typeof setup>[0]): Promise<number | null> {
  const { db, ctx } = setup(answer);
  await runJsmAlerts(ctx, CREDS, {}, NOW);
  const read = pagesReadMs(db, "jira");
  db.close();
  return read;
}

describeWithFetchRestore("jira: when the pages were last read", () => {
  test("both lists read: the start of the pass", async () => {
    expect(await readAfter((q) => alerts(q === "status:open" ? "open" : "closed", 1))).toBe(NOW);
  });

  test("one list lost: nothing", async () => {
    expect(await readAfter((q) => (q === "status:open" ? alerts("open", 1) : failed()))).toBeNull();
    expect(
      await readAfter((q) => (q === "status:open" ? failed() : alerts("closed", 1))),
    ).toBeNull();
    const laterPage = await readAfter((q, offset) =>
      q === "status:open" && offset > 0 ? failed() : alerts("open", JSM_ALERT_PAGE_SIZE),
    );
    expect(laterPage).toBeNull();
  });

  test("more than the newest pages: noted, because the lists begin with the newest", async () => {
    let calls = 0;
    const read = await readAfter((q, offset) => {
      calls += 1;
      return q === "status:open"
        ? alerts("open", JSM_ALERT_PAGE_SIZE, offset)
        : alerts("closed", 0);
    });
    expect(calls).toBeGreaterThan(JSM_ALERT_MAX_PAGES);
    expect(read).toBe(NOW);
  });

  test("the unfiltered list counts too, and not when it was lost", async () => {
    expect(await readAfter((q) => (q === null ? alerts("open", 1) : failed(400)))).toBe(NOW);
    expect(await readAfter((q) => (q === null ? failed() : failed(400)))).toBeNull();
  });

  test("a run in which the alerts were not due: nothing", async () => {
    const { db, ctx } = setup(() => alerts("open", 1));
    await jiraAlertsIfDue(ctx, CREDS, { alAt: Date.now() - 1_000 });
    expect(pagesReadMs(db, "jira")).toBeNull();
    db.close();
  });
});
