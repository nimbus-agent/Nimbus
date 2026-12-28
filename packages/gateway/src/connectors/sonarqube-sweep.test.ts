/** What SonarQube no longer lists as open leaves the index, and nothing else does. */
import { expect, test } from "bun:test";

import { upsertIndexedItem } from "../index/item-store.ts";
import {
  createMemoryIndexDb,
  createStubVault,
  describeWithFetchRestore,
  type SyncTestFetchParams,
  syncTestContext,
  urlFromFetchInput,
} from "./connector-sync-test-helpers.ts";
import { StrayIds, sweepGoneProjects, WalkTally } from "./sonarqube-sweep.ts";
import { createSonarqubeSyncable } from "./sonarqube-sync.ts";

type Row = Record<string, unknown>;
type Page = { rows?: unknown; total?: unknown } | Response;
type Answers = {
  projects?: () => Page;
  open?: (page: number) => Page;
  resolved?: () => Page;
  hotspots?: (project: string) => Page;
};

const VAULT = createStubVault({
  "sonarqube.token": "sqp",
  "sonarqube.url": null,
  "sonarqube.organization": "acme",
});

const issue = (key: string, over: Row = {}): Row => ({
  key,
  message: key,
  component: "web:src/a.ts",
  project: "web",
  type: "CODE_SMELL",
  status: "OPEN",
  ...over,
});
const vulnerability = (key: string, over: Row = {}): Row =>
  issue(key, { type: "VULNERABILITY", ...over });
const hotspot = (key: string, over: Row = {}): Row => ({
  key,
  message: key,
  component: "web:src/b.ts",
  project: "web",
  status: "TO_REVIEW",
  ...over,
});
const all = (rows: unknown[]): Page => ({ rows, total: rows.length });
const projects = (...keys: string[]): Page => all(keys.map((key) => ({ key })));

function reply(field: string, page: Page): Response {
  if (page instanceof Response) return page;
  return Response.json({ [field]: page.rows, paging: { total: page.total } });
}

function serve(a: Answers): void {
  globalThis.fetch = (async (input: SyncTestFetchParams[0]): Promise<Response> => {
    const u = new URL(urlFromFetchInput(input));
    const q = u.searchParams;
    switch (u.pathname) {
      case "/api/components/search":
        return reply("components", a.projects?.() ?? projects("web"));
      case "/api/issues/search":
        return q.get("statuses")?.startsWith("OPEN") === true
          ? reply("issues", a.open?.(Number(q.get("p"))) ?? all([]))
          : reply("issues", a.resolved?.() ?? all([]));
      case "/api/hotspots/search":
        return reply("hotspots", a.hotspots?.(q.get("projectKey") ?? "") ?? all([]));
      default:
        return Response.json({ links: [] });
    }
  }) as typeof fetch;
}

type Db = ReturnType<typeof createMemoryIndexDb>;

async function run(db: Db, a: Answers) {
  serve(a);
  const sync = createSonarqubeSyncable({ ensureSonarqubeMcpRunning: async () => {} });
  return await sync.sync(syncTestContext(db, VAULT, "sonarqube"), null);
}

function ids(db: Db, service = "sonarqube"): string[] {
  return db
    .query<{ external_id: string }, [string]>(
      "SELECT external_id FROM item WHERE service = ? ORDER BY external_id",
    )
    .all(service)
    .map((r) => r.external_id);
}

function statusOf(db: Db, id: string): unknown {
  const row = db
    .query<{ metadata: string }, [string]>("SELECT metadata FROM item WHERE external_id = ?")
    .get(id);
  return row === null ? undefined : (JSON.parse(row.metadata) as Row)["status"];
}

describeWithFetchRestore("sonarqube: what is not open any more", () => {
  test("a fixed smell goes; an open one, a closed vulnerability and a reviewed hotspot stay", async () => {
    const db = createMemoryIndexDb();
    const closed = vulnerability("V1", { status: "CLOSED", resolution: "FIXED" });
    const reviewed = hotspot("H1", { status: "REVIEWED", resolution: "SAFE" });
    await run(db, {
      open: () => all([issue("S1"), issue("S2")]),
      resolved: () => all([closed]),
      hotspots: () => all([reviewed, hotspot("H2")]),
    });
    expect(ids(db)).toEqual(["H1", "H2", "S1", "S2", "V1"]);
    // SonarQube has forgotten the closed vulnerability and the reviewed hotspot too.
    const second = await run(db, { open: () => all([issue("S2")]) });
    expect(ids(db)).toEqual(["H1", "S2", "V1"]);
    expect(second.itemsDeleted).toBe(2);
  });

  test("a vulnerability resolved between the two queries stays, as resolved", async () => {
    const db = createMemoryIndexDb();
    await run(db, { open: () => all([vulnerability("V1")]) });
    const done = vulnerability("V1", { status: "RESOLVED", resolution: "FIXED" });
    await run(db, { open: () => all([vulnerability("V1")]), resolved: () => all([done]) });
    expect(ids(db)).toEqual(["V1"]);
    expect(statusOf(db, "V1")).toBe("RESOLVED");
  });

  const fullPage = Array.from({ length: 500 }, (_, i) => issue(`N${String(i)}`));
  test.each<[string, NonNullable<Answers["open"]>]>([
    ["the total and the count differ", () => ({ rows: [issue("S2")], total: 2 })],
    ["the total is missing", () => ({ rows: [] })],
    ["the total is not a whole number", () => ({ rows: [], total: "0" })],
    ["the list is missing", () => ({ total: 0 })],
    ["a key comes twice", () => ({ rows: [issue("S2"), issue("S2")], total: 2 })],
    ["an entry has no key", () => ({ rows: [{ message: "x" }], total: 1 })],
    [
      "the total changes between the pages",
      (p) => (p === 1 ? { rows: fullPage, total: 502 } : { rows: [issue("S2")], total: 501 }),
    ],
  ])("nothing is removed when %s", async (_name, open) => {
    const db = createMemoryIndexDb();
    await run(db, { open: () => all([issue("S1")]) });
    const second = await run(db, { open });
    expect(ids(db)).toContain("S1");
    expect(second.itemsDeleted).toBe(0);
  });

  test("a listing cut off by the page cap is not complete", () => {
    const tally = new WalkTally("issues");
    for (const page of [1, 2]) {
      const issues = fullPage
        .slice(0, 100)
        .map((row) => ({ key: `${String(page)}-${String(row["key"])}` }));
      tally.page({ issues, paging: { total: 201 } });
    }
    expect(tally.completeKeys()).toBeNull();
    tally.page({ issues: [{ key: "last" }], paging: { total: 201 } });
    expect(tally.completeKeys()).toHaveLength(201);
  });

  test("a second page that is complete counts", async () => {
    const db = createMemoryIndexDb();
    await run(db, { open: () => all([issue("S1")]) });
    const second = await run(db, {
      open: (p) => ({ rows: p === 1 ? fullPage : [issue("S2")], total: 501 }),
    });
    expect(second.itemsDeleted).toBe(1);
    expect(ids(db)).not.toContain("S1");
  });

  test("a resolved query that fails removes nothing and fails the run", async () => {
    const db = createMemoryIndexDb();
    await run(db, { open: () => all([issue("S1")]) });
    const down = () => new Response("down", { status: 502 });
    await expect(run(db, { open: () => all([issue("S2")]), resolved: down })).rejects.toThrow(
      "sonarqube issues: HTTP 502",
    );
    expect(ids(db)).toEqual(["S1", "S2"]);
  });

  test("a hotspot walk that ended early removes nothing", async () => {
    const db = createMemoryIndexDb();
    await run(db, { hotspots: () => all([hotspot("H1")]) });
    for (const status of [403, 500]) {
      await run(db, { hotspots: () => new Response("no", { status }) });
    }
    expect(ids(db)).toEqual(["H1"]);
  });

  test("a project that is gone loses its open rows only; other rows are not touched", async () => {
    const db = createMemoryIndexDb();
    const api = { project: "api", component: "api:src/a.ts" };
    await run(db, {
      projects: () => projects("web", "api"),
      open: () => all([issue("W1"), issue("A1", api)]),
      resolved: () => all([vulnerability("A2", { ...api, status: "CLOSED" })]),
      hotspots: (p) => (p === "api" ? all([hotspot("A3", api)]) : all([])),
    });
    for (const [service, id, project] of [
      ["semgrep", "X1", "api"],
      ["sonarqube", "P1", null],
      ["sonarqube", "P2", ""],
    ] as const) {
      upsertIndexedItem(db, {
        service,
        type: "code_issue",
        externalId: id,
        title: id,
        modifiedAt: 1,
        syncedAt: 1,
        metadata: { status: "OPEN", project_key: project },
      });
    }
    const second = await run(db, { open: () => all([issue("W1")]) });
    expect(ids(db)).toEqual(["A2", "P1", "P2", "W1"]);
    expect(ids(db, "semgrep")).toEqual(["X1"]);
    expect(second.itemsDeleted).toBe(2);
  });

  test.each<[string, Page]>([
    ["empty", projects()],
    ["incomplete", { rows: [{ key: "web" }], total: 3 }],
  ])("an %s project list removes no project's rows", async (_name, listing) => {
    const db = createMemoryIndexDb();
    const api = issue("A1", { project: "api", component: "api:src/a.ts" });
    await run(db, { projects: () => projects("api"), open: () => all([api]) });
    await run(db, { projects: () => listing });
    expect(ids(db)).toEqual(["A1"]);
  });

  test("an issue just returned under a project that is not listed is kept", async () => {
    const db = createMemoryIndexDb();
    const moved = issue("M1", { project: "old", component: "old:src/a.ts" });
    await run(db, { open: () => all([moved]) });
    expect(ids(db)).toEqual(["M1"]);
  });

  test("too many ids to keep skips that type instead of failing the run", () => {
    const strays = new StrayIds(["web"]);
    strays.issues.push(...Array.from({ length: 20_001 }, (_, i) => String(i)));
    const swept: string[] = [];
    const ctx = {
      replaceItemSet: (type: string) => {
        swept.push(type);
        return 1;
      },
    } as unknown as Parameters<typeof sweepGoneProjects>[0];
    expect(sweepGoneProjects(ctx, ["web"], strays)).toBe(1);
    expect(swept).toEqual(["security_hotspot"]);
  });
});
