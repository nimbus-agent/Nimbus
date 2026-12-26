/**
 * Syncs made only of parts: one failed part is a warning and the run succeeds; the run fails when
 * every attempted part failed; no part to attempt is a success.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { DEFAULT_NIMBUS_WORKDAY_TOML } from "../config/nimbus-toml-workday.ts";
import type { Syncable, SyncContext } from "../sync/types.ts";
import { createCircleciSyncable } from "./circleci-sync.ts";
import {
  createMemoryIndexDb,
  createStubVault,
  syncTestContext,
  urlFromFetchInput,
} from "./connector-sync-test-helpers.ts";
import { createFirebaseSyncable } from "./firebase-sync.ts";
import { createFluxSyncable } from "./flux-sync.ts";
import { createGithubActionsSyncable } from "./github-actions-sync.ts";
import { createWorkdaySyncable } from "./workday-sync.ts";

const originalFetch = globalThis.fetch;
/** URL fragments whose requests are refused with HTTP 500. */
let refused: (url: string) => boolean = () => false;
let requests = 0;

const answer = async (input: Parameters<typeof fetch>[0]): Promise<Response> => {
  requests += 1;
  const url = urlFromFetchInput(input);
  if (refused(url)) return new Response("PLANT-BODY", { status: 500 });
  return Response.json({ releases: [], items: [], workflow_runs: [], data: [] });
};

beforeEach(() => {
  refused = () => false;
  requests = 0;
  globalThis.fetch = answer as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

function ctxFor(
  service: Parameters<typeof syncTestContext>[2],
  secrets: Record<string, string>,
  repos: string[] = [],
): SyncContext {
  return {
    ...syncTestContext(createMemoryIndexDb(), createStubVault(secrets), service),
    listIndexedMetadataValuesForOrigin: () => repos,
  };
}

interface PartsCase {
  readonly name: string;
  readonly syncable: () => Syncable;
  readonly ctx: () => SyncContext;
  /** Refuses exactly one of the two or more parts. */
  readonly one: (url: string) => boolean;
  readonly message: string;
}

const CASES: PartsCase[] = [
  {
    name: "firebase apps",
    syncable: () =>
      createFirebaseSyncable({
        ensureFirebaseMcpRunning: async () => {},
        mintToken: async () => "tok",
      }),
    ctx: () =>
      ctxFor("firebase", {
        "firebase.service_account_json": JSON.stringify({ client_email: "a@b", private_key: "k" }),
        "firebase.app_ids": "1:1:android:a,1:2:android:b",
      }),
    one: (url) => url.includes("/projects/1/"),
    message: "firebase releases: HTTP 500",
  },
  {
    name: "flux kinds",
    syncable: () => createFluxSyncable({ ensureFluxMcpRunning: async () => {} }),
    ctx: () =>
      ctxFor("flux", {
        "flux.api_url": "https://k8s.example.invalid",
        "flux.token": "tok",
      }),
    one: (url) => url.endsWith("/kustomizations"),
    message: "flux resources: HTTP 500",
  },
  {
    name: "circleci repos",
    syncable: () => createCircleciSyncable({ ensureCircleciMcpRunning: async () => {} }),
    ctx: () => ctxFor("circleci", { "circleci.api_token": "tok" }, ["acme/a", "acme/b"]),
    one: (url) => url.includes("/acme/a/"),
    message: "circleci pipelines: HTTP 500",
  },
  {
    name: "github_actions repos",
    syncable: () => createGithubActionsSyncable({ ensureGithubMcpRunning: async () => {} }),
    ctx: () => ctxFor("github_actions", { "github.pat": "tok" }, ["acme/a", "acme/b"]),
    one: (url) => url.includes("/acme/a/"),
    message: "github_actions runs: HTTP 500",
  },
  {
    name: "workday lists",
    syncable: () =>
      createWorkdaySyncable({
        ensureWorkdayMcpRunning: async () => {},
        loadAccessToken: async () => "tok",
        loadWorkdayConfig: () => DEFAULT_NIMBUS_WORKDAY_TOML,
      }),
    ctx: () => ctxFor("workday", {}),
    one: (url) => url.includes("/workers"),
    message: "workday list: HTTP 500",
  },
];

describe.each(CASES)("$name", (c) => {
  test("one failed part leaves the run a success", async () => {
    refused = c.one;
    const result = await c.syncable().sync(c.ctx(), null);
    expect(result.cursor).not.toBeNull();
    expect(requests).toBeGreaterThan(1);
  });

  test("every part failing fails the run, without the answer's body", async () => {
    refused = () => true;
    const run = c.syncable().sync(c.ctx(), null);
    await expect(run).rejects.toThrow(c.message);
    await expect(run).rejects.not.toThrow("PLANT-BODY");
  });
});

describe("no part to attempt", () => {
  test.each([
    ["circleci", () => createCircleciSyncable({ ensureCircleciMcpRunning: async () => {} })],
    [
      "github_actions",
      () => createGithubActionsSyncable({ ensureGithubMcpRunning: async () => {} }),
    ],
  ])("%s with no indexed repository sends nothing and does not fail", async (service, make) => {
    refused = () => true;
    const ctx = ctxFor(service as "circleci" | "github_actions", {
      "circleci.api_token": "tok",
      "github.pat": "tok",
    });
    await make().sync(ctx, "kept");
    expect(requests).toBe(0);
  });
});

describe("workday RaaS reports are parts too", () => {
  const HOST = "https://wd5.workday.com";
  const report = (label: string) => ({
    label,
    url: `${HOST}/ccx/service/customreport2/x/${label}`,
  });
  const run = (bad: (url: string) => Promise<Response> | null) => {
    const syncable = createWorkdaySyncable({
      ensureWorkdayMcpRunning: async () => {},
      loadAccessToken: async () => "tok",
      loadWorkdayConfig: () => ({ timeOffHistoryDays: 365, reports: [report("R")] }),
      tenantHost: HOST,
      fetchFn: (async (input: string | URL) => {
        const url = String(input);
        return (await bad(url)) ?? Response.json({ data: [] });
      }) as typeof fetch,
    });
    return syncable.sync(ctxFor("workday", {}), null);
  };
  const lists = (url: string): boolean => !url.includes("/customreport2/");

  test("a report that answers keeps the run a success when all three lists fail", async () => {
    const res = await run((url) =>
      lists(url) ? Promise.resolve(new Response("x", { status: 500 })) : null,
    );
    expect(res).toMatchObject({ itemsUpserted: 0, hasMore: false });
  });

  test.each([
    ["an HTTP error", () => Promise.resolve(new Response("x", { status: 503 }))],
    ["a body that is not JSON", () => Promise.resolve(new Response("<html>"))],
  ])("a report with %s and three failed lists fails the run", async (_n, reportAnswer) => {
    await expect(
      run((url) =>
        lists(url) ? Promise.resolve(new Response("x", { status: 500 })) : reportAnswer(),
      ),
    ).rejects.toThrow("workday list: HTTP 500");
  });

  test("when nothing gets an answer the original network error is what is thrown", async () => {
    await expect(run(() => Promise.reject(new Error("ECONNRESET")))).rejects.toThrow("ECONNRESET");
  });
});
