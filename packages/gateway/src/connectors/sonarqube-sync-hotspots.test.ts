import { expect, test } from "bun:test";

import {
  createMemoryIndexDb,
  createStubVault,
  describeWithFetchRestore,
  type SyncTestFetchParams,
  syncTestContext,
  urlFromFetchInput,
} from "./connector-sync-test-helpers.ts";
import { createSonarqubeSyncable } from "./sonarqube-sync.ts";

const VAULT = createStubVault({
  "sonarqube.token": "sqp",
  "sonarqube.url": null,
  "sonarqube.organization": "acme",
});

const ISSUE = {
  key: "ISS-1",
  message: "SQL injection",
  rule: "ts:S3649",
  component: "web:src/a.ts",
  project: "web",
  severity: "CRITICAL",
  type: "VULNERABILITY",
  status: "OPEN",
};

const HOTSPOT = {
  key: "HOT-1",
  component: "web:src/b.ts",
  project: "web",
  vulnerabilityProbability: "HIGH",
  status: "TO_REVIEW",
  message: "Review this regex",
  ruleKey: "ts:S5852",
};

/** Answers the SonarQube walk; `hotspots` decides the hotspot endpoint's reply. */
function serve(hotspots: (u: URL) => Response): URL[] {
  const urls: URL[] = [];
  globalThis.fetch = (async (input: SyncTestFetchParams[0]): Promise<Response> => {
    const u = new URL(urlFromFetchInput(input));
    urls.push(u);
    switch (u.pathname) {
      case "/api/components/search":
        return Response.json({ components: [{ key: "web" }, { key: "api" }] });
      case "/api/project_links/search":
        return Response.json({
          links: [
            { type: "scm", url: `https://github.com/acme/${u.searchParams.get("projectKey")}` },
          ],
        });
      case "/api/issues/search": {
        const open = u.searchParams.get("statuses")?.startsWith("OPEN") === true;
        const issues = open ? [ISSUE] : [];
        return Response.json({ issues, paging: { total: issues.length } });
      }
      case "/api/hotspots/search":
        return hotspots(u);
      default:
        return new Response("not found", { status: 404 });
    }
  }) as typeof fetch;
  return urls;
}

function rows(db: ReturnType<typeof createMemoryIndexDb>) {
  return db
    .query(
      "SELECT type, external_id, metadata FROM item WHERE service = 'sonarqube' ORDER BY type, external_id",
    )
    .all() as { type: string; external_id: string; metadata: string }[];
}

function syncable() {
  return createSonarqubeSyncable({ ensureSonarqubeMcpRunning: async () => {} });
}

describeWithFetchRestore("sonarqube sync: the hotspot pass", () => {
  test("indexes hotspots after the issues, reusing the batch's project links", async () => {
    const db = createMemoryIndexDb();
    const urls = serve((u) => {
      const project = u.searchParams.get("projectKey") ?? "";
      const hotspot = { ...HOTSPOT, key: `HOT-${project}`, project };
      return Response.json({ hotspots: [hotspot], paging: { total: 1 } });
    });
    const r = await syncable().sync(syncTestContext(db, VAULT, "sonarqube"), null);
    expect(r.itemsUpserted).toBe(3);
    expect(rows(db).map((x) => `${x.type}:${x.external_id}`)).toEqual([
      "code_issue:ISS-1",
      "security_hotspot:HOT-api",
      "security_hotspot:HOT-web",
    ]);
    const hot = rows(db).find((x) => x.external_id === "HOT-api");
    expect((JSON.parse(hot?.metadata ?? "{}") as Record<string, unknown>)["scm_url"]).toBe(
      "https://github.com/acme/api",
    );
    const paths = urls.map((u) => u.pathname);
    // One project_links call per project, never a second for the hotspot pass.
    expect(paths.filter((p) => p === "/api/project_links/search")).toHaveLength(2);
    // Each project of the walk is asked once for its hotspots, after the batch's issue queries.
    const hotspotCalls = urls.filter((u) => u.pathname === "/api/hotspots/search");
    expect(hotspotCalls.map((u) => u.searchParams.get("projectKey"))).toEqual(["web", "api"]);
    expect(paths.lastIndexOf("/api/issues/search")).toBeLessThan(
      paths.indexOf("/api/hotspots/search"),
    );
  });

  test("a 403 on the hotspot endpoint leaves the issue walk's result alone", async () => {
    const db = createMemoryIndexDb();
    const urls = serve(() => new Response("scoped token refused", { status: 403 }));
    const r = await syncable().sync(syncTestContext(db, VAULT, "sonarqube"), null);
    expect(r.itemsUpserted).toBe(1);
    expect(r.cursor).toContain("nimbus-sonarqube1:");
    expect(rows(db).map((x) => x.type)).toEqual(["code_issue"]);
    expect(urls.filter((u) => u.pathname === "/api/hotspots/search")).toHaveLength(1);
  });

  test("a network error on the hotspot endpoint does not fail the sync", async () => {
    const db = createMemoryIndexDb();
    const urls = serve(() => {
      throw new TypeError("fetch failed");
    });
    const r = await syncable().sync(syncTestContext(db, VAULT, "sonarqube"), null);
    expect(r.itemsUpserted).toBe(1);
    expect(r.cursor).toContain("nimbus-sonarqube1:");
    expect(rows(db).map((x) => x.type)).toEqual(["code_issue"]);
    expect(urls.filter((u) => u.pathname === "/api/hotspots/search")).toHaveLength(1);
  });
});
