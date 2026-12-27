import { describe, expect, test } from "bun:test";
import pino from "pino";

import type { FetchOutcome } from "./_lib/fetch-outcome.ts";
import {
  createMemoryIndexDb,
  createStubVault,
  expectServiceItemCount,
  syncTestContext,
} from "./connector-sync-test-helpers.ts";
import { createHotspotPass, hotspotProjectParam } from "./sonarqube-hotspot-sync.ts";
import { Truncation } from "./sonarqube-limits.ts";
import { StrayIds } from "./sonarqube-sweep.ts";

const VAULT = createStubVault({ "sonarqube.token": "t" });

function hotspot(project: string, n: number) {
  return {
    key: `${project}-h${n}`,
    component: `${project}:src/f${n}.ts`,
    project,
    vulnerabilityProbability: "MEDIUM",
    status: "TO_REVIEW",
    message: "Review this",
    ruleKey: "ts:S1",
  };
}

function okPage(project: string, start: number, count: number, total: number): FetchOutcome {
  const hotspots = Array.from({ length: count }, (_, i) => hotspot(project, start + i));
  return {
    kind: "ok",
    bytes: 10,
    parsed: { paging: { pageIndex: 1, pageSize: 500, total }, hotspots, components: [] },
  };
}

interface Harness {
  readonly requested: URL[];
  readonly logLines: string[];
  readonly db: ReturnType<typeof createMemoryIndexDb>;
  readonly pass: ReturnType<typeof createHotspotPass>;
  readonly truncation: Truncation;
}

/** A pass whose GETs are answered by `answer(project, page)`; records every URL and log line. */
function harness(
  answer: (project: string, page: number) => FetchOutcome,
  base = "https://sonarcloud.io",
): Harness {
  const requested: URL[] = [];
  const logLines: string[] = [];
  const db = createMemoryIndexDb();
  const ctx = {
    ...syncTestContext(db, VAULT, "sonarqube"),
    logger: pino({ level: "info" }, { write: (s: string) => logLines.push(s) }),
  };
  const truncation = new Truncation(ctx.logger);
  const pass = createHotspotPass({
    ctx,
    base,
    organization: "acme",
    now: 1_000,
    strays: new StrayIds([]),
    truncation,
    get: async (path) => {
      const u = new URL(`${base}${path}`);
      requested.push(u);
      const project = u.searchParams.get("projectKey") ?? u.searchParams.get("project") ?? "";
      return answer(project, Number(u.searchParams.get("p")));
    },
  });
  return { requested, logLines, db, pass, truncation };
}

const NO_SCM: ReadonlyMap<string, string> = new Map();

describe("sonarqube hotspot pass", () => {
  test("walks every project with projectKey, ps=500 and p, and no status filter", async () => {
    const h = harness((project) => okPage(project, 0, 2, 2));
    const r = await h.pass.run(["a", "b"], NO_SCM);
    expect(h.requested.map((u) => u.pathname)).toEqual([
      "/api/hotspots/search",
      "/api/hotspots/search",
    ]);
    expect(h.requested.map((u) => u.searchParams.get("projectKey"))).toEqual(["a", "b"]);
    for (const u of h.requested) {
      expect(u.searchParams.get("ps")).toBe("500");
      expect(u.searchParams.get("p")).toBe("1");
      expect(u.searchParams.has("status")).toBe(false);
      expect(u.searchParams.has("resolution")).toBe(false);
    }
    expect(r.upserted).toBe(4);
    expect(r.bytes).toBe(20);
    expectServiceItemCount(h.db, "sonarqube", 4);
  });

  test("pages until a short page, and stops when the total is reached", async () => {
    const h = harness((project, p) =>
      project === "a"
        ? okPage("a", (p - 1) * 500, p < 3 ? 500 : 7, 1_007)
        : okPage("b", 0, 500, 500),
    );
    const r = await h.pass.run(["a", "b"], NO_SCM);
    const pagesOf = (project: string) =>
      h.requested
        .filter((u) => u.searchParams.get("projectKey") === project)
        .map((u) => u.searchParams.get("p"));
    expect(pagesOf("a")).toEqual(["1", "2", "3"]);
    // A full page whose total is reached ends the walk without asking for an empty page.
    expect(pagesOf("b")).toEqual(["1"]);
    expect(r.upserted).toBe(1_507);
    expect(h.truncation.reason).toBeUndefined();
  });

  test("stops at 20 pages per project and says what it left out", async () => {
    // Entries without a key are counted by the paging but not stored, which keeps this quick.
    const h = harness(() => ({
      kind: "ok",
      bytes: 1,
      parsed: { paging: { total: 12_000 }, hotspots: new Array(500).fill({}) },
    }));
    await h.pass.run(["a"], NO_SCM);
    expect(h.requested).toHaveLength(20);
    expect(h.requested.at(-1)?.searchParams.get("p")).toBe("20");
    expect(h.truncation.reason).toBe("project_hotspot_limit");
    const warned = h.logLines.find((l) => l.includes("project_hotspot_limit"));
    expect(JSON.parse(warned ?? "{}")).toMatchObject({
      projectKeys: ["a"],
      total: 12_000,
      readLimit: 10_000,
    });
  });

  for (const status of [403, 400]) {
    test(`a ${status} ends the hotspot pass for the cycle, with one log line`, async () => {
      const h = harness((project) =>
        project === "b" ? { kind: "http_error", bytes: 3, status } : okPage(project, 0, 1, 1),
      );
      const first = await h.pass.run(["a", "b", "c"], NO_SCM);
      expect(h.requested.map((u) => u.searchParams.get("projectKey"))).toEqual(["a", "b"]);
      expect(first.upserted).toBe(1);
      expect(first.bytes).toBe(13);
      // A later batch in the same cycle asks nothing.
      const second = await h.pass.run(["d"], NO_SCM);
      expect(second).toEqual({ upserted: 0, deleted: 0, bytes: 0 });
      expect(h.requested).toHaveLength(2);
      const ended = h.logLines.filter((l) => l.includes("hotspot pass ended"));
      expect(ended).toHaveLength(1);
      expect(ended[0]).toContain(String(status));
    });
  }

  test("a thrown network error ends the hotspot pass for the cycle, with one log line", async () => {
    const h = harness((project) => {
      if (project === "b") throw new Error("ECONNRESET");
      return okPage(project, 0, 1, 1);
    });
    const first = await h.pass.run(["a", "b", "c"], NO_SCM);
    expect(h.requested.map((u) => u.searchParams.get("projectKey"))).toEqual(["a", "b"]);
    expect(first.upserted).toBe(1);
    expect(await h.pass.run(["d"], NO_SCM)).toEqual({ upserted: 0, deleted: 0, bytes: 0 });
    expect(h.requested).toHaveLength(2);
    const ended = h.logLines.filter((l) => l.includes("hotspot pass ended"));
    expect(ended).toHaveLength(1);
    expect(ended[0]).toContain("ECONNRESET");
  });

  test("another failure ends only that project's walk", async () => {
    const h = harness((project) =>
      project === "a" ? { kind: "http_error", bytes: 0, status: 500 } : okPage(project, 0, 1, 1),
    );
    const r = await h.pass.run(["a", "b"], NO_SCM);
    expect(h.requested.map((u) => u.searchParams.get("projectKey"))).toEqual(["a", "b"]);
    expect(r.upserted).toBe(1);
  });

  test("a parse error ends only that project's walk", async () => {
    const h = harness((project) =>
      project === "a" ? { kind: "parse_error", bytes: 4 } : okPage(project, 0, 1, 1),
    );
    const r = await h.pass.run(["a", "b"], NO_SCM);
    expect(r.upserted).toBe(1);
    expect(r.bytes).toBe(14);
  });

  test("a reply without a hotspots array indexes nothing and ends the walk", async () => {
    const h = harness(() => ({ kind: "ok", bytes: 1, parsed: { paging: { total: 9 } } }));
    const r = await h.pass.run(["a"], NO_SCM);
    expect(h.requested).toHaveLength(1);
    expect(r.upserted).toBe(0);
  });

  test("the batch's scm links reach the items", async () => {
    const h = harness((project) => okPage(project, 0, 1, 1));
    await h.pass.run(["a"], new Map([["a", "https://github.com/acme/a"]]));
    const row = h.db.query("SELECT metadata FROM item WHERE service = 'sonarqube'").get() as {
      metadata: string;
    };
    expect((JSON.parse(row.metadata) as Record<string, unknown>)["scm_url"]).toBe(
      "https://github.com/acme/a",
    );
  });

  test("a hotspot reply without `project` keeps the walked project, its link and its scm url", async () => {
    const h = harness((project) => {
      const { project: _drop, ...noProject } = hotspot(project, 1);
      return { kind: "ok", bytes: 1, parsed: { hotspots: [noProject], paging: { total: 1 } } };
    });
    await h.pass.run(["a"], new Map([["a", "https://github.com/acme/a"]]));
    const row = h.db.query("SELECT url, metadata FROM item WHERE service = 'sonarqube'").get() as {
      url: string;
      metadata: string;
    };
    const meta = JSON.parse(row.metadata) as Record<string, unknown>;
    expect(meta["project_key"]).toBe("a");
    expect(meta["scm_url"]).toBe("https://github.com/acme/a");
    expect(row.url).toBe("https://sonarcloud.io/project/security_hotspots?id=a&hotspots=a-h1");
  });

  test("a SonarQube Server base sends `project`", async () => {
    const h = harness((project) => okPage(project, 0, 1, 1), "https://sonar.internal.example");
    await h.pass.run(["a"], NO_SCM);
    expect(h.requested[0]?.searchParams.get("project")).toBe("a");
    expect(h.requested[0]?.searchParams.has("projectKey")).toBe(false);
  });
});

describe("hotspotProjectParam", () => {
  test("SonarQube Cloud's three regions take projectKey", () => {
    for (const base of [
      "https://sonarcloud.io",
      "https://sonarqube.us",
      "https://sonarqube.au/",
      "https://SONARCLOUD.IO",
    ]) {
      expect(hotspotProjectParam(base)).toBe("projectKey");
    }
  });

  test("any other base is SonarQube Server, which takes project", () => {
    for (const base of [
      "https://sonar.example.com",
      "http://localhost:9000",
      "https://sonarcloud.io.evil.example",
      "not a url",
    ]) {
      expect(hotspotProjectParam(base)).toBe("project");
    }
  });
});
