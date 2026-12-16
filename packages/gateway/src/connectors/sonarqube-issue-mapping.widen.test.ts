import { expect, test } from "bun:test";
import { ProviderRateLimiter } from "../sync/rate-limiter.ts";
import {
  createMemoryIndexDb,
  createStubVault,
  describeWithFetchRestore,
  type SyncTestFetchParams,
  syncTestContext,
  urlFromFetchInput,
} from "./connector-sync-test-helpers.ts";
import { mapSonarIssueToItem } from "./sonarqube-issue-mapping.ts";
import { createSonarqubeSyncable } from "./sonarqube-sync.ts";

const BASE = { baseUrl: "https://sonarcloud.io", organization: "", syncedAt: 1 };

test("sonarqube carries resolution and scm_url", () => {
  const row = mapSonarIssueToItem(
    { key: "K", project: "pa", status: "RESOLVED", resolution: "FALSE-POSITIVE" },
    { ...BASE, scmUrlByProjectKey: new Map([["pa", "https://github.com/acme/a"]]) },
  );
  expect(row?.metadata["resolution"]).toBe("FALSE-POSITIVE");
  expect(row?.metadata["scm_url"]).toBe("https://github.com/acme/a");
});

test("sonarqube without a link or resolution gives nulls", () => {
  const row = mapSonarIssueToItem({ key: "K", project: "pa" }, BASE);
  expect(row?.metadata["resolution"]).toBeNull();
  expect(row?.metadata["scm_url"]).toBeNull();
});

test("sonarqube maps scm_url per issue project across a 2-project batch", () => {
  const ctx = {
    ...BASE,
    scmUrlByProjectKey: new Map([
      ["pa", "https://github.com/acme/a"],
      ["pb", "https://github.com/acme/b"],
    ]),
  };
  expect(mapSonarIssueToItem({ key: "1", project: "pa" }, ctx)?.metadata["scm_url"]).toBe(
    "https://github.com/acme/a",
  );
  expect(mapSonarIssueToItem({ key: "2", project: "pb" }, ctx)?.metadata["scm_url"]).toBe(
    "https://github.com/acme/b",
  );
});

describeWithFetchRestore("sonarqube sync widening", () => {
  test("sonarqube sync requests resolved issues and one scm link per project", async () => {
    const db = createMemoryIndexDb();
    const queries: string[] = [];
    const linkCalls: string[] = [];
    globalThis.fetch = ((input: SyncTestFetchParams[0]) => {
      const url = new URL(urlFromFetchInput(input));
      if (url.pathname === "/api/components/search") {
        return Promise.resolve(Response.json({ components: [{ key: "pa" }, { key: "pb" }] }));
      }
      if (url.pathname === "/api/project_links/search") {
        const k = url.searchParams.get("projectKey") ?? "";
        linkCalls.push(k);
        return Promise.resolve(
          Response.json({
            links: [
              { type: "homepage", url: "https://example.com" },
              { type: "scm", url: `https://github.com/acme/${k}` },
            ],
          }),
        );
      }
      if (url.pathname === "/api/hotspots/search") {
        return Promise.resolve(Response.json({ hotspots: [], paging: { total: 0 } }));
      }
      const statuses = url.searchParams.get("statuses") ?? "";
      queries.push(`${url.searchParams.get("types")}|${statuses}`);
      const resolved = statuses.includes("RESOLVED");
      return Promise.resolve(
        Response.json({
          issues: resolved
            ? [
                {
                  key: "1",
                  project: "pa",
                  type: "VULNERABILITY",
                  status: "RESOLVED",
                  resolution: "FIXED",
                },
              ]
            : [{ key: "2", project: "pb" }],
          paging: { total: 1 },
        }),
      );
    }) as unknown as typeof fetch;
    await createSonarqubeSyncable({ ensureSonarqubeMcpRunning: async () => {} }).sync(
      syncTestContext(db, createStubVault({ "sonarqube.token": "t" }), "sonarqube"),
      null,
    );
    // Open issues of every type exactly as before; resolved/closed only for VULNERABILITY (own page cap).
    expect(queries).toEqual([
      "BUG,VULNERABILITY,CODE_SMELL|OPEN,CONFIRMED,REOPENED",
      "VULNERABILITY|RESOLVED,CLOSED",
    ]);
    expect(linkCalls).toEqual(["pa", "pb"]);
    const rows = db
      .query("SELECT external_id AS id, metadata FROM item WHERE service = 'sonarqube' ORDER BY 1")
      .all() as { id: string; metadata: string }[];
    expect(rows.map((r) => JSON.parse(r.metadata).scm_url)).toEqual([
      "https://github.com/acme/pa",
      "https://github.com/acme/pb",
    ]);
  });

  test("a resolved vulnerability lands as an item with its resolution", async () => {
    const db = createMemoryIndexDb();
    globalThis.fetch = ((input: SyncTestFetchParams[0]) => {
      const url = new URL(urlFromFetchInput(input));
      if (url.pathname === "/api/components/search") {
        return Promise.resolve(Response.json({ components: [{ key: "pa" }] }));
      }
      if (url.pathname === "/api/project_links/search") {
        return Promise.resolve(Response.json({ links: [] }));
      }
      const resolved = (url.searchParams.get("statuses") ?? "").includes("RESOLVED");
      return Promise.resolve(
        Response.json({
          issues: resolved
            ? [
                {
                  key: "rv",
                  project: "pa",
                  type: "VULNERABILITY",
                  status: "CLOSED",
                  resolution: "FIXED",
                },
              ]
            : [],
          paging: { total: resolved ? 1 : 0 },
        }),
      );
    }) as unknown as typeof fetch;
    const r = await createSonarqubeSyncable({ ensureSonarqubeMcpRunning: async () => {} }).sync(
      syncTestContext(db, createStubVault({ "sonarqube.token": "t" }), "sonarqube"),
      null,
    );
    expect(r.itemsUpserted).toBe(1);
    const row = db.query("SELECT metadata FROM item WHERE service = 'sonarqube'").get() as {
      metadata: string;
    };
    expect(JSON.parse(row.metadata).resolution).toBe("FIXED");
  });

  test("a failed project_links call (403 and 500) leaves the issue sync intact with scm_url null", async () => {
    const db = createMemoryIndexDb();
    globalThis.fetch = ((input: SyncTestFetchParams[0]) => {
      const url = new URL(urlFromFetchInput(input));
      if (url.pathname === "/api/components/search") {
        return Promise.resolve(Response.json({ components: [{ key: "pa" }, { key: "pb" }] }));
      }
      if (url.pathname === "/api/project_links/search") {
        const status = url.searchParams.get("projectKey") === "pa" ? 403 : 500;
        return Promise.resolve(new Response("nope", { status }));
      }
      const resolved = (url.searchParams.get("statuses") ?? "").includes("RESOLVED");
      return Promise.resolve(
        Response.json({
          issues: resolved
            ? []
            : [
                { key: "1", project: "pa" },
                { key: "2", project: "pb" },
              ],
          paging: { total: resolved ? 0 : 2 },
        }),
      );
    }) as unknown as typeof fetch;
    const r = await createSonarqubeSyncable({ ensureSonarqubeMcpRunning: async () => {} }).sync(
      syncTestContext(db, createStubVault({ "sonarqube.token": "t" }), "sonarqube"),
      null,
    );
    expect(r.itemsUpserted).toBe(2);
    const rows = db.query("SELECT metadata FROM item WHERE service = 'sonarqube'").all() as {
      metadata: string;
    }[];
    expect(rows.map((x) => JSON.parse(x.metadata).scm_url)).toEqual([null, null]);
  });

  test("a project_links fetch that rejects leaves the issues synced and only that scm_url null", async () => {
    const db = createMemoryIndexDb();
    globalThis.fetch = ((input: SyncTestFetchParams[0]) => {
      const url = new URL(urlFromFetchInput(input));
      if (url.pathname === "/api/components/search") {
        return Promise.resolve(Response.json({ components: [{ key: "pa" }, { key: "pb" }] }));
      }
      if (url.pathname === "/api/project_links/search") {
        const k = url.searchParams.get("projectKey");
        return k === "pa"
          ? Promise.reject(new Error("socket hang up"))
          : Promise.resolve(
              Response.json({ links: [{ type: "scm", url: "https://github.com/acme/pb" }] }),
            );
      }
      const resolved = (url.searchParams.get("statuses") ?? "").includes("RESOLVED");
      return Promise.resolve(
        Response.json({
          issues: resolved
            ? []
            : [
                { key: "1", project: "pa" },
                { key: "2", project: "pb" },
              ],
          paging: { total: resolved ? 0 : 2 },
        }),
      );
    }) as unknown as typeof fetch;
    const warns: unknown[] = [];
    const base = syncTestContext(db, createStubVault({ "sonarqube.token": "t" }), "sonarqube");
    const ctx = { ...base, logger: { ...base.logger, warn: (o: unknown) => warns.push(o) } };
    const r = await createSonarqubeSyncable({ ensureSonarqubeMcpRunning: async () => {} }).sync(
      ctx as unknown as typeof base,
      null,
    );
    expect(warns).toHaveLength(1);
    expect(warns[0]).toMatchObject({ serviceId: "sonarqube", projectKey: "pa" });
    expect(r.itemsUpserted).toBe(2);
    const rows = db
      .query("SELECT external_id AS id, metadata FROM item WHERE service = 'sonarqube' ORDER BY 1")
      .all() as { id: string; metadata: string }[];
    expect(rows.map((x) => JSON.parse(x.metadata).scm_url)).toEqual([
      null,
      "https://github.com/acme/pb",
    ]);
  });

  test("51 projects across two batches make exactly one link call per project", async () => {
    const db = createMemoryIndexDb();
    const keys = Array.from({ length: 51 }, (_, i) => `p${i}`);
    const linkCalls: string[] = [];
    globalThis.fetch = ((input: SyncTestFetchParams[0]) => {
      const url = new URL(urlFromFetchInput(input));
      if (url.pathname === "/api/components/search") {
        return Promise.resolve(Response.json({ components: keys.map((key) => ({ key })) }));
      }
      if (url.pathname === "/api/project_links/search") {
        const k = url.searchParams.get("projectKey") ?? "";
        linkCalls.push(k);
        return Promise.resolve(
          Response.json({ links: [{ type: "scm", url: `https://github.com/acme/${k}` }] }),
        );
      }
      const batch = (url.searchParams.get("componentKeys") ?? "").split(",");
      return Promise.resolve(
        Response.json({
          issues: batch.map((k) => ({ key: `i-${k}`, project: k })),
          paging: { total: batch.length },
        }),
      );
    }) as unknown as typeof fetch;
    await createSonarqubeSyncable({ ensureSonarqubeMcpRunning: async () => {} }).sync(
      {
        ...syncTestContext(db, createStubVault({ "sonarqube.token": "t" }), "sonarqube"),
        // ~54 requests; the default 60/min limiter would pace them over most of a minute.
        rateLimiter: new ProviderRateLimiter({
          sonarqube: { requestsPerMinute: 60_000, burstSize: 100 },
        }),
      },
      null,
    );
    expect([...linkCalls].sort()).toEqual([...keys].sort());
    const rows = db
      .query("SELECT external_id AS id, metadata FROM item WHERE service = 'sonarqube'")
      .all() as {
      id: string;
      metadata: string;
    }[];
    expect(rows).toHaveLength(51);
    for (const r of rows) {
      expect(JSON.parse(r.metadata).scm_url).toBe(`https://github.com/acme/${r.id.slice(2)}`);
    }
  });
});
