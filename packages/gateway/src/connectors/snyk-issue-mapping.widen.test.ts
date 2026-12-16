import { expect, test } from "bun:test";
import {
  createMemoryIndexDb,
  createStubVault,
  describeWithFetchRestore,
  type SyncTestFetchParams,
  syncTestContext,
  urlFromFetchInput,
} from "./connector-sync-test-helpers.ts";
import { mapSnykAggregatedIssueToItem } from "./snyk-issue-mapping.ts";
import { createSnykSyncable } from "./snyk-sync.ts";

const CTX = { orgId: "o1", projectId: "p1", syncedAt: 1 };

function issue(extra: Record<string, unknown>, issueData: Record<string, unknown> = {}) {
  return { id: "SNYK-JS-X-1", issueData: { title: "t", severity: "high", ...issueData }, ...extra };
}

test("snyk maps every identifier into advisory_ids", () => {
  const row = mapSnykAggregatedIssueToItem(
    issue({}, { identifiers: { CVE: ["CVE-1", "cve-2"], CWE: ["CWE-79"], GHSA: ["GHSA-x"] } }),
    CTX,
  );
  expect(row?.metadata["advisory_ids"]).toEqual(["CVE-1", "CVE-2", "GHSA-X"]);
  expect(row?.metadata["cve_id"]).toBe("CVE-1");
});

test("snyk with only CWE identifiers falls back to the issue id", () => {
  const row = mapSnykAggregatedIssueToItem(issue({}, { identifiers: { CWE: ["CWE-79"] } }), CTX);
  expect(row?.metadata["advisory_ids"]).toEqual(["SNYK-JS-X-1"]);
});

test("snyk carries project origin, repo url and ecosystem from context", () => {
  const row = mapSnykAggregatedIssueToItem(issue({}, { exploitMaturity: "mature" }), {
    ...CTX,
    projectName: "acme/pay:package.json",
    projectOrigin: "github",
    remoteRepoUrl: "https://github.com/acme/pay",
    ecosystem: "npm",
  });
  expect(row?.metadata).toMatchObject({
    project_name: "acme/pay:package.json",
    project_origin: "github",
    remote_repo_url: "https://github.com/acme/pay",
    ecosystem: "npm",
    exploit_maturity: "mature",
  });
});

test("snyk isIgnored true gives ignored true, otherwise false", () => {
  expect(mapSnykAggregatedIssueToItem(issue({ isIgnored: true }), CTX)?.metadata["ignored"]).toBe(
    true,
  );
  expect(mapSnykAggregatedIssueToItem(issue({}), CTX)?.metadata["ignored"]).toBe(false);
});

describeWithFetchRestore("snyk sync widening", () => {
  test("snyk sync no longer filters ignored issues and carries the project fields", async () => {
    const db = createMemoryIndexDb();
    let aggBody: { filters?: Record<string, unknown> } = {};
    globalThis.fetch = ((input: SyncTestFetchParams[0], init?: SyncTestFetchParams[1]) => {
      const url = urlFromFetchInput(input);
      if (url.endsWith("/v1/orgs")) return Promise.resolve(Response.json({ orgs: [{ id: "o1" }] }));
      if (url.endsWith("/projects")) {
        return Promise.resolve(
          Response.json({
            projects: [
              {
                id: "p1",
                name: "n",
                origin: "github",
                type: "npm",
                remoteRepoUrl: "https://github.com/acme/pay",
              },
            ],
          }),
        );
      }
      aggBody = JSON.parse(String(init?.body)) as typeof aggBody;
      return Promise.resolve(Response.json({ issues: [issue({ isIgnored: true })] }));
    }) as unknown as typeof fetch;
    await createSnykSyncable({ ensureSnykMcpRunning: async () => {} }).sync(
      syncTestContext(db, createStubVault({ "snyk.token": "tok" }), "snyk"),
      null,
    );
    expect(aggBody.filters).toBeDefined();
    expect("ignored" in (aggBody.filters ?? {})).toBe(false);
    const meta = db.query("SELECT metadata FROM item WHERE service = 'snyk'").get() as {
      metadata: string;
    };
    expect(JSON.parse(meta.metadata)).toMatchObject({
      ignored: true,
      project_origin: "github",
      ecosystem: "npm",
      remote_repo_url: "https://github.com/acme/pay",
    });
  });
});
