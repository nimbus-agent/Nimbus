/** Every project and issue is read over one or more runs, and what is left out is said. */
import { expect, test } from "bun:test";
import pino from "pino";

import { upsertIndexedItem } from "../index/item-store.ts";
import type { ProviderRateLimiter } from "../sync/rate-limiter.ts";
import {
  createMemoryIndexDb,
  createStubVault,
  describeWithFetchRestore,
  type SyncTestFetchParams,
  syncTestContext,
  urlFromFetchInput,
} from "./connector-sync-test-helpers.ts";
import { encodeNimbusJsonCursor } from "./nimbus-json-cursor.ts";
import { createSonarqubeSyncable } from "./sonarqube-sync.ts";

const VAULT = createStubVault({
  "sonarqube.token": "sqp",
  "sonarqube.url": null,
  "sonarqube.organization": "acme",
});

type Db = ReturnType<typeof createMemoryIndexDb>;
type Listing = { readonly rows: unknown[]; readonly total: number } | Response;
interface Answers {
  /** The whole project list; it is served in the pages asked for. */
  readonly projects: readonly string[];
  /** The list from the second list request on, when it changes during the walk. */
  readonly projectsLater?: readonly string[];
  readonly issues?: (keys: string, open: boolean, page: number) => Listing;
}

const all = (rows: unknown[]): Listing => ({ rows, total: rows.length });
/** A page of entries without keys: they are paged over but not stored, which keeps a test quick. */
const hollow = (total: number): Listing => ({ rows: new Array(500).fill({}), total });
const issue = (project: string, key: string) => ({
  key,
  message: key,
  component: `${project}:src/a.ts`,
  project,
  type: "CODE_SMELL",
  status: "OPEN",
});

function reply(field: string, listing: Listing): Response {
  if (listing instanceof Response) return listing;
  return Response.json({ [field]: listing.rows, paging: { total: listing.total } });
}

function serve(a: Answers): URL[] {
  const urls: URL[] = [];
  globalThis.fetch = (async (input: SyncTestFetchParams[0]): Promise<Response> => {
    const u = new URL(urlFromFetchInput(input));
    urls.push(u);
    const q = u.searchParams;
    const page = Number(q.get("p"));
    switch (u.pathname) {
      case "/api/components/search": {
        const size = Number(q.get("ps"));
        const first = asked(urls, u.pathname, "p").length === 1;
        const listed = first ? a.projects : (a.projectsLater ?? a.projects);
        const rows = listed.slice((page - 1) * size, page * size).map((key) => ({ key }));
        return reply("components", { rows, total: listed.length });
      }
      case "/api/issues/search": {
        const open = q.get("statuses")?.startsWith("OPEN") === true;
        return reply("issues", a.issues?.(q.get("componentKeys") ?? "", open, page) ?? all([]));
      }
      case "/api/hotspots/search":
        return reply("hotspots", all([]));
      default:
        return Response.json({ links: [] });
    }
  }) as typeof fetch;
  return urls;
}

async function run(db: Db, a: Answers, cursor: string | null = null) {
  const urls = serve(a);
  const logLines: string[] = [];
  const ctx = {
    ...syncTestContext(db, VAULT, "sonarqube"),
    // Hundreds of requests: the real limiter would take minutes.
    rateLimiter: { acquire: async () => {} } as unknown as ProviderRateLimiter,
    logger: pino({ level: "info" }, { write: (s: string) => logLines.push(s) }),
  };
  const sync = createSonarqubeSyncable({ ensureSonarqubeMcpRunning: async () => {} });
  const result = await sync.sync(ctx, cursor);
  return { result, urls, logLines };
}

const asked = (urls: URL[], path: string, param: string): string[] =>
  urls.filter((u) => u.pathname === path).map((u) => u.searchParams.get(param) ?? "");
const linked = (urls: URL[]): string[] => asked(urls, "/api/project_links/search", "projectKey");
/** `<open|resolved> <componentKeys>` of each issue request. */
const issueCalls = (urls: URL[]): string[] =>
  urls
    .filter((u) => u.pathname === "/api/issues/search")
    .map((u) => {
      const kind = u.searchParams.get("statuses")?.startsWith("OPEN") ? "open" : "resolved";
      return `${kind} ${u.searchParams.get("componentKeys") ?? ""}`;
    });

function seed(db: Db, project: string, id: string): void {
  upsertIndexedItem(db, {
    service: "sonarqube",
    type: "code_issue",
    externalId: id,
    title: id,
    modifiedAt: 1,
    syncedAt: 1,
    metadata: { status: "OPEN", project_key: project },
  });
}

function ids(db: Db): string[] {
  return db
    .query<{ external_id: string }, []>(
      "SELECT external_id FROM item WHERE service = 'sonarqube' ORDER BY external_id",
    )
    .all()
    .map((r) => r.external_id);
}

const names = (from: number, to: number): string[] =>
  Array.from({ length: to - from }, (_, i) => `p${String(from + i).padStart(5, "0")}`);

describeWithFetchRestore("sonarqube: all projects and issues", () => {
  test("every search asks for 500 per page", async () => {
    const { urls } = await run(createMemoryIndexDb(), { projects: ["a"] });
    for (const path of ["/api/components/search", "/api/issues/search", "/api/hotspots/search"]) {
      const sizes = asked(urls, path, "ps");
      expect(sizes.length).toBeGreaterThan(0);
      expect(new Set(sizes)).toEqual(new Set(["500"]));
    }
  });

  test("three runs read 250 projects in key order, and the next starts over", async () => {
    const db = createMemoryIndexDb();
    const projects = names(0, 250).reverse();
    const seen: string[][] = [];
    let cursor: string | null = null;
    for (let i = 0; i < 4; i += 1) {
      const { result, urls } = await run(db, { projects }, cursor);
      cursor = result.cursor;
      seen.push(linked(urls));
      expect(result.truncated).toBeUndefined();
    }
    expect(seen).toEqual([names(0, 100), names(100, 200), names(200, 250), names(0, 100)]);
  });

  test("an unfinished round is logged at info level", async () => {
    const { logLines } = await run(createMemoryIndexDb(), { projects: names(0, 101) });
    const line = logLines.find((l) => l.includes("next run"));
    expect(JSON.parse(line ?? "{}")).toMatchObject({ level: 30, projectsLeft: 1 });
  });

  test("the project list is read page by page and a repeated key is taken once", async () => {
    const projects = [...names(0, 500), "p00000", ...names(500, 600)];
    const db = createMemoryIndexDb();
    seed(db, "gone", "G1");
    const { urls } = await run(db, { projects });
    expect(asked(urls, "/api/components/search", "p")).toEqual(["1", "2"]);
    expect(linked(urls)).toEqual(names(0, 100));
    // The raw pages held a key twice, so the list is not complete.
    expect(ids(db)).toEqual(["G1"]);
  });

  test("a project removed at the cursor does not move the place", async () => {
    const db = createMemoryIndexDb();
    const first = await run(db, { projects: names(0, 250) });
    const projects = names(0, 250).filter((k) => k !== "p00099");
    const { urls } = await run(db, { projects }, first.result.cursor);
    expect(linked(urls)).toEqual(names(100, 200));
  });

  test("a cursor from before starts at the top", async () => {
    const old = encodeNimbusJsonCursor("nimbus-sonarqube1:", { pass: 1 });
    const { urls } = await run(createMemoryIndexDb(), { projects: names(0, 150) }, old);
    expect(linked(urls)).toEqual(names(0, 100));
  });

  test("a list of two pages is read twice, and then a project that is gone is removed", async () => {
    const db = createMemoryIndexDb();
    seed(db, "gone", "G1");
    seed(db, "p00550", "LIVE");
    const { urls } = await run(db, { projects: names(0, 600) });
    expect(asked(urls, "/api/components/search", "p")).toEqual(["1", "2", "1", "2"]);
    expect(ids(db)).toEqual(["LIVE"]);
  });

  test("a project skipped because the list moved between two pages keeps its issues", async () => {
    const db = createMemoryIndexDb();
    seed(db, "p00500", "LIVE");
    // p00000 goes and p00600 comes after page 1: page 2 then starts at p00501, with the same total.
    await run(db, { projects: names(0, 600), projectsLater: names(1, 601) });
    expect(ids(db)).toEqual(["LIVE"]);
  });

  test("a project list cut at its cap says so and removes no project", async () => {
    const db = createMemoryIndexDb();
    seed(db, "gone", "G1");
    const { result, urls } = await run(db, { projects: names(0, 10_001) });
    expect(asked(urls, "/api/components/search", "p")).toHaveLength(20);
    expect(result.truncated).toBe("project_list_limit");
    expect(ids(db)).toEqual(["G1"]);
  });

  test("a batch over 10,000 open issues is halved, and each half is swept", async () => {
    const db = createMemoryIndexDb();
    seed(db, "a", "A-old");
    seed(db, "b", "B-old");
    const { result, urls } = await run(db, {
      projects: ["a", "b"],
      issues: (keys, open) => {
        if (!open) return all([]);
        if (keys === "a,b") return { rows: [issue("a", "X1")], total: 10_001 };
        return all([issue(keys, `${keys}-new`)]);
      },
    });
    expect(issueCalls(urls)).toEqual(["open a,b", "open a", "resolved a", "open b", "resolved b"]);
    // Nothing of the first page of the whole batch was written.
    expect(ids(db)).toEqual(["a-new", "b-new"]);
    expect(result.itemsDeleted).toBe(2);
    expect(result.truncated).toBeUndefined();
    expect(linked(urls)).toEqual(["a", "b"]);
    expect(asked(urls, "/api/hotspots/search", "projectKey")).toEqual(["a", "b"]);
  });

  test("only the resolved query is halved when it alone is too large", async () => {
    const db = createMemoryIndexDb();
    seed(db, "a", "A-old");
    const { result, urls } = await run(db, {
      projects: ["a", "b"],
      issues: (keys, open) => {
        if (open) return all([issue("a", "A1"), issue("b", "B1")]);
        return keys === "a,b" ? { rows: [], total: 10_001 } : all([]);
      },
    });
    expect(issueCalls(urls)).toEqual(["open a,b", "resolved a,b", "resolved a", "resolved b"]);
    expect(ids(db)).toEqual(["A1", "B1"]);
    expect(result.itemsDeleted).toBe(1);
  });

  test.each<[string, (page: number) => number]>([
    ["is over 10,000 open issues", () => 10_001],
    ["grows past 10,000 while it is read", (page) => (page < 20 ? 10_000 : 10_001)],
  ])("a project that %s is said to be cut, and loses nothing", async (_name, total) => {
    const db = createMemoryIndexDb();
    seed(db, "a", "A-old");
    const { result, urls, logLines } = await run(db, {
      projects: ["a"],
      issues: (_keys, open, page) => (open ? hollow(total(page)) : all([])),
    });
    expect(issueCalls(urls).filter((c) => c === "open a")).toHaveLength(20);
    expect(result.truncated).toBe("project_issue_limit");
    expect(ids(db)).toEqual(["A-old"]);
    const warned = logLines.find((l) => l.includes("project_issue_limit"));
    expect(JSON.parse(warned ?? "{}")).toMatchObject({
      level: 40,
      projectKeys: ["a"],
      total: 10_001,
      readLimit: 10_000,
    });
  });

  test.each(["open", "resolved"])(
    "a batch whose %s issues grow past 10,000 while they are read is said to be cut",
    async (grows) => {
      const db = createMemoryIndexDb();
      seed(db, "a", "A-old");
      const { result, urls, logLines } = await run(db, {
        projects: ["a", "b"],
        issues: (_keys, open, page) =>
          open === (grows === "open") ? hollow(page < 20 ? 10_000 : 10_001) : all([]),
      });
      expect(issueCalls(urls).filter((c) => c === `${grows} a,b`)).toHaveLength(20);
      expect(result.truncated).toBe("project_issue_limit");
      expect(ids(db)).toEqual(["A-old"]);
      const warned = logLines.find((l) => l.includes("project_issue_limit"));
      expect(JSON.parse(warned ?? "{}")).toMatchObject({ projectKeys: ["a", "b"], total: 10_001 });
    },
  );

  test("a failed half fails the run, so the cursor stays where it was", async () => {
    const db = createMemoryIndexDb();
    seed(db, "a", "A-old");
    const issues: Answers["issues"] = (keys, open) => {
      if (keys === "a,b") return { rows: [], total: 10_001 };
      if (keys === "b" && open) return new Response("down", { status: 502 });
      return all([]);
    };
    await expect(run(db, { projects: ["a", "b"], issues })).rejects.toThrow(
      "sonarqube issues: HTTP 502",
    );
  });
});
