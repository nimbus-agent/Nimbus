import { expect, test } from "bun:test";
import {
  createMemoryIndexDb,
  createStubVault,
  describeWithFetchRestore,
  type SyncTestFetchParams,
  syncTestContext,
  urlFromFetchInput,
} from "./connector-sync-test-helpers.ts";
import { mapWizIssueToItem } from "./wiz-issue-mapping.ts";
import { createWizSyncable } from "./wiz-sync.ts";

const CTX = { apiBaseUrl: "https://api.app.wiz.io/graphql", syncedAt: 1 };

test("wiz carries repo_url only when present", () => {
  const withRepo = mapWizIssueToItem(
    { id: "i1", entitySnapshot: { id: "e1", repoUrl: "https://github.com/acme/pay" } },
    CTX,
  );
  expect(withRepo?.metadata["repo_url"]).toBe("https://github.com/acme/pay");
  expect(withRepo?.metadata["entity_id"]).toBe("e1");
  const without = mapWizIssueToItem({ id: "i1", entitySnapshot: { id: "e1" } }, CTX);
  expect("repo_url" in (without?.metadata ?? {})).toBe(false);
});

test("wiz maps a RESOLVED issue through with its status and resolved_at", () => {
  const row = mapWizIssueToItem(
    {
      id: "i2",
      status: "RESOLVED",
      updatedAt: "2026-12-01T00:00:00Z",
      entitySnapshot: { id: "e1" },
    },
    CTX,
  );
  expect(row?.metadata["status"]).toBe("RESOLVED");
  expect(row?.metadata["resolved_at"]).toBe("2026-12-01T00:00:00Z");
});

describeWithFetchRestore("wiz sync widening", () => {
  test("wiz sync requests resolved, rejected and in-progress issues too", async () => {
    const db = createMemoryIndexDb();
    const statuses: string[] = [];
    globalThis.fetch = ((input: SyncTestFetchParams[0], init?: SyncTestFetchParams[1]) => {
      const url = urlFromFetchInput(input);
      if (new URL(url).hostname === "auth.app.wiz.io") {
        return Promise.resolve(Response.json({ access_token: "at" }));
      }
      const body = JSON.parse(String(init?.body)) as {
        variables: { filterBy: { status: string[] } };
      };
      statuses.push(...body.variables.filterBy.status);
      return Promise.resolve(
        Response.json({
          data: {
            issues: {
              nodes: [{ id: "i2", status: "RESOLVED" }],
              pageInfo: { hasNextPage: false, endCursor: null },
            },
          },
        }),
      );
    }) as unknown as typeof fetch;
    await createWizSyncable({ ensureWizMcpRunning: async () => {} }).sync(
      syncTestContext(
        db,
        createStubVault({ "wiz.client_id": "c", "wiz.client_secret": "s" }),
        "wiz",
      ),
      null,
    );
    expect(statuses).toEqual(["OPEN", "IN_PROGRESS", "RESOLVED", "REJECTED"]);
    const row = db.query("SELECT metadata FROM item WHERE service = 'wiz'").get() as {
      metadata: string;
    };
    expect(JSON.parse(row.metadata).status).toBe("RESOLVED");
  });
});
