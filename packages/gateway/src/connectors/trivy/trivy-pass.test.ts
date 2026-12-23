// The Trivy sync pass (Task 3.3): discovery -> URN -> one exclusive runner session -> items, the
// per-repository replace and the guarded orphan deletion. Real SQLite, a temp workspace, a fake runner.
import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Dirent } from "node:fs";
import { mkdirSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { defaultTrivyConfig } from "../../config/trivy-toml.ts";
import { LocalIndex } from "../../index/local-index.ts";
import { openMemoryIndexDatabase } from "../../testing/bun-test-support.ts";
import { EMPTY_NIMBUS_VAULT, syncTestContext } from "../connector-sync-test-helpers.ts";
import { TRIVY_NESTED_CALL_ERROR } from "../lazy-mesh/trivy-runner.ts";
import type { TrivyDiscoveryOptions } from "./trivy-discovery.ts";
import {
  dumpDatabase,
  type FakeRunner,
  fakeRunner,
  itemRows,
  nestedCallRefusingRunner,
  repoPathsOf,
  type Workspace,
  workspace,
} from "./trivy-pass.test-helpers.ts";
import { decodeTrivyRepoReads } from "./trivy-read-repos.ts";
import { trivyFixtureReport } from "./trivy-report.test-helpers.ts";
import { createTrivySyncable } from "./trivy-syncable.ts";

let db: Database;
let w: Workspace;
let runner: FakeRunner;
let pay = "";
let web = "";

beforeEach(() => {
  db = openMemoryIndexDatabase();
  w = workspace();
  runner = fakeRunner();
  pay = w.repo("pay");
  web = w.repo("web");
  runner.scripts.set(pay, { ok: true, report: clean() });
  runner.scripts.set(web, { ok: true, report: clean() });
});
afterEach(() => {
  db.close();
  w.cleanup();
});

/** A report as Trivy writes it (no malformed entries), so a read report is a whole set. */
const clean = (o: { lodashFixed?: boolean } = {}) => trivyFixtureReport({ wellFormed: true, ...o });

const REMOTES: Record<string, string> = {};

function syncable(
  over: {
    roots?: string[];
    registered?: string[];
    discovery?: TrivyDiscoveryOptions;
    maxFindingsPerRepo?: number;
  } = {},
) {
  return createTrivySyncable({
    config: () => ({ ...defaultTrivyConfig(), enabled: true }),
    cacheDir: join(w.base, "cache"),
    sandbox: { canConfine: () => null },
    resolveBinary: () => "/opt/trivy",
    runner: nestedCallRefusingRunner(runner),
    roots: () => ({
      toml: (over.roots ?? [w.ws]).map((p) => w.root(p)),
      registered: (over.registered ?? []).map((p) => w.root(p)),
    }),
    remoteUrl: (repo) => Promise.resolve(REMOTES[repo] ?? null),
    ...(over.discovery === undefined ? {} : { discovery: over.discovery }),
    ...(over.maxFindingsPerRepo === undefined
      ? {}
      : { maxFindingsPerRepo: over.maxFindingsPerRepo }),
  });
}

const run = (s = syncable()) => s.sync(syncTestContext(db, EMPTY_NIMBUS_VAULT, "trivy"), null);

describe("a full pass", () => {
  test("each repository's findings become trivy:finding items with an empty body, scanned through the session", async () => {
    const r = await run();
    expect(runner.scanned).toEqual([pay, web]);
    expect(repoPathsOf(db)).toEqual([pay, web]);
    const rows = itemRows(db);
    expect(rows).toHaveLength(8);
    for (const row of rows) {
      expect(row.body).toBe("");
      expect(row.body_preview).toBe("");
    }
    expect(r.itemsUpserted).toBe(8);
    expect(r.itemsDeleted).toBe(0);
    expect(r.hasMore).toBe(false);
    expect(r.truncated).toBeUndefined();
    expect(r.dropped?.malformed).toBe(0);
  });

  test("a remote URL carrying a token: repo_urn only, and no PLANT- value anywhere in the database", async () => {
    REMOTES[pay] = "https://user:PLANT-TOKEN@github.com/acme/pay.git";
    REMOTES[web] = "git@gitlab.com:grp/sub/web.git";
    // The full fixture: PLANT- values in every unread field, malformed entries included.
    runner.scripts.set(pay, { ok: true, report: trivyFixtureReport() });
    runner.scripts.set(web, { ok: true, report: trivyFixtureReport() });
    try {
      await run();
    } finally {
      delete REMOTES[pay];
      delete REMOTES[web];
    }
    const urns = itemRows(db).map(
      (x) => (JSON.parse(x.metadata) as { repo_urn: unknown }).repo_urn,
    );
    expect(new Set(urns)).toEqual(new Set(["github:acme/pay", "gitlab:grp/sub/web"]));
    const dump = dumpDatabase(db);
    expect(dump).toContain("CVE-2020-8203");
    expect(dump).not.toContain("PLANT-");
    expect(dump).not.toContain("PLANT-TOKEN");
    // The trivy projector is registered, so the findings store holds rows the dump above covered.
    const findings = db
      .query("SELECT * FROM security_finding WHERE source = 'trivy'")
      .all() as Record<string, unknown>[];
    expect(findings.length).toBeGreaterThan(0);
    expect(findings).toHaveLength(itemRows(db).length);
    const advisories = db.query("SELECT * FROM security_finding_advisory").all();
    expect(advisories.length).toBeGreaterThan(0);
    expect(JSON.stringify([findings, advisories])).not.toContain("PLANT-");
    expect(new Set(findings.map((f) => f["repo_urn"]))).toEqual(
      new Set(["github:acme/pay", "gitlab:grp/sub/web"]),
    );
  });

  test("the cursor says which repositories were read whole: not one that failed, was cut or was never reached", async () => {
    REMOTES[pay] = "https://github.com/acme/pay.git";
    try {
      const whole = [
        { name: "github:acme/pay", whole: true },
        { name: `trivy:${web}`, whole: true },
      ];
      expect(decodeTrivyRepoReads((await run()).cursor)).toEqual(whole);
      runner.scripts.delete(web);
      expect(decodeTrivyRepoReads((await run()).cursor)[1]?.whole).toBe(false);
      const cut = await run(syncable({ maxFindingsPerRepo: 1 }));
      expect(decodeTrivyRepoReads(cut.cursor).map((r) => r.whole)).toEqual([false, false]);
      runner.afterScan = (_repo, stop) => stop();
      expect(decodeTrivyRepoReads((await run()).cursor).map((r) => r.whole)).toEqual([true, false]);
    } finally {
      delete REMOTES[pay];
    }
  });

  test.each([null, "", "nimbus-wiz1:e30", "nimbus-trivy1:e30"])(
    "cursor %j names no repository",
    (c) => {
      expect(decodeTrivyRepoReads(c)).toEqual([]);
    },
  );

  test("a repository with no forge remote stores repo_urn null", async () => {
    await run();
    const urns = itemRows(db).map(
      (x) => (JSON.parse(x.metadata) as { repo_urn: unknown }).repo_urn,
    );
    expect(urns.every((u) => u === null)).toBe(true);
  });

  test("the runner's own scan is never called inside the pass (it would throw the nested-call error)", async () => {
    const refusing = nestedCallRefusingRunner(runner);
    await expect(refusing.scan(pay)).rejects.toThrow(TRIVY_NESTED_CALL_ERROR);
    await expect(refusing.updateDatabase()).rejects.toThrow(TRIVY_NESTED_CALL_ERROR);
    await expect(refusing.killAll()).resolves.toBeUndefined();
    await expect(run()).resolves.toBeDefined();
    expect(runner.scanned).toEqual([pay, web]);
  });
});

describe("the per-repository replace", () => {
  test("a rescan after a fix removes that finding and keeps the rest", async () => {
    await run();
    const before = itemRows(db).length;
    runner.scripts.set(pay, { ok: true, report: clean({ lodashFixed: true }) });
    const r = await run();
    expect(r.itemsDeleted).toBe(1);
    expect(itemRows(db)).toHaveLength(before - 1);
    const lodashRepos = itemRows(db)
      .map((x) => JSON.parse(x.metadata) as { repo_path: string; vulnerability_id?: string })
      .filter((m) => m.vulnerability_id === "CVE-2020-8203")
      .map((m) => m.repo_path);
    expect(lodashRepos).toEqual([web]);
  });

  test("external ids are stable: a second identical pass changes nothing", async () => {
    await run();
    const ids = itemRows(db).map((x) => x.external_id);
    const r = await run();
    expect(r.itemsDeleted).toBe(0);
    expect(itemRows(db).map((x) => x.external_id)).toEqual(ids);
  });

  for (const [name, result] of [
    ["a corrupt report", { ok: true as const, report: "not json at all" }],
    [
      "a report of another schema",
      { ok: true as const, report: { SchemaVersion: 9, Results: [] } },
    ],
    ["a timed-out scan", { ok: false as const, reason: "Trivy did not finish in time" }],
    ["an over-cap report", { ok: false as const, reason: "the report is larger than 64 MiB" }],
  ] as const) {
    test(`${name} deletes nothing for that repository`, async () => {
      await run();
      const before = itemRows(db).length;
      runner.scripts.set(pay, result);
      const r = await run();
      expect(r.itemsDeleted).toBe(0);
      expect(itemRows(db)).toHaveLength(before);
    });
  }

  test("a report cut by the per-repository finding cap upserts what it holds but deletes nothing there", async () => {
    await run();
    runner.scripts.set(pay, { ok: true, report: clean({ lodashFixed: true }) });
    const r = await run(syncable({ maxFindingsPerRepo: 1 }));
    expect(r.itemsDeleted).toBe(0);
    expect(r.truncated).toBe("finding cap");
  });
});

describe("a repository no longer discovered", () => {
  async function seedThenDropWeb(): Promise<void> {
    await run();
    expect(repoPathsOf(db)).toEqual([pay, web]);
    rmSync(join(web, ".git"), { recursive: true, force: true });
  }

  test("is deleted after a complete, untruncated pass with every root present and no read error", async () => {
    await seedThenDropWeb();
    const r = await run();
    expect(repoPathsOf(db)).toEqual([pay]);
    expect(r.itemsDeleted).toBe(4);
  });

  test("is kept when discovery was truncated", async () => {
    await seedThenDropWeb();
    mkdirSync(join(w.ws, "misc"), { recursive: true });
    const r = await run(syncable({ discovery: { maxWalkedDirs: 1 } }));
    expect(r.truncated).toBe("directory walk cap");
    expect(repoPathsOf(db)).toEqual([pay, web]);
  });

  test("is kept when a configured or registered root is missing", async () => {
    await seedThenDropWeb();
    await run(syncable({ registered: [join(w.base, "unmounted")] }));
    expect(repoPathsOf(db)).toEqual([pay, web]);
    await run(syncable({ roots: [w.ws, join(w.base, "unmounted")] }));
    expect(repoPathsOf(db)).toEqual([pay, web]);
  });

  test("is kept when the walk met a read error", async () => {
    await seedThenDropWeb();
    const misc = join(w.ws, "misc");
    mkdirSync(misc, { recursive: true });
    const readDir = (dir: string): Dirent[] => {
      if (dir === misc) throw Object.assign(new Error("EACCES"), { code: "EACCES" });
      return readdirSync(dir, { withFileTypes: true });
    };
    await run(syncable({ discovery: { readDir } }));
    expect(repoPathsOf(db)).toEqual([pay, web]);
  });

  test("is kept when the pass was stopped (killAll), and the unscanned rest is untouched", async () => {
    await run();
    rmSync(join(web, ".git"), { recursive: true, force: true });
    const third = w.repo("zeta");
    runner.scripts.set(third, { ok: true, report: clean() });
    runner.afterScan = (_repo, stop) => stop();
    runner.scripts.set(pay, { ok: true, report: clean({ lodashFixed: true }) });
    const r = await run();
    // pay was re-scanned before the stop: its own replace still applies.
    expect(runner.scanned.slice(-1)).toEqual([pay]);
    expect(r.itemsDeleted).toBe(1);
    expect(repoPathsOf(db)).toEqual([pay, web]);
  });
});

describe("the database and failures", () => {
  test("no database: the pass throws its reason, scans nothing and deletes nothing", async () => {
    await run();
    const before = itemRows(db).length;
    runner.database = {
      outcome: "failed",
      databaseReady: false,
      reason: "Trivy's database is missing",
    };
    rmSync(join(web, ".git"), { recursive: true, force: true });
    const scansBefore = runner.scanned.length;
    await expect(run()).rejects.toThrow("Trivy's database is missing");
    expect(runner.scanned).toHaveLength(scansBefore);
    expect(itemRows(db)).toHaveLength(before);
  });

  test("a stale database (download failed, old one present): the scans still run", async () => {
    runner.database = {
      outcome: "failed",
      databaseReady: true,
      reason: "Trivy exited with code 1",
    };
    const r = await run();
    expect(r.itemsUpserted).toBe(8);
  });

  test("one repository failing: the pass succeeds with the rest", async () => {
    runner.scripts.delete(web);
    const r = await run();
    expect(r.itemsUpserted).toBe(4);
    expect(runner.scanned).toEqual([pay, web]);
  });

  test("every repository failing: the pass throws the first reason and changes nothing", async () => {
    await run();
    const before = itemRows(db).map((x) => x.external_id);
    expect(before).toHaveLength(8);
    runner.scripts.set(pay, { ok: false, reason: "Trivy exited with code 2" });
    runner.scripts.set(web, { ok: true, report: [] });
    await expect(run()).rejects.toThrow("no repository could be scanned");
    expect(itemRows(db).map((x) => x.external_id)).toEqual(before);
  });

  test("no root resolved at all: an empty pass that deletes nothing", async () => {
    await run();
    const before = itemRows(db).length;
    expect(before).toBe(8);
    const r = await run(syncable({ roots: [] }));
    expect(r.itemsUpserted).toBe(0);
    expect(r.itemsDeleted).toBe(0);
    expect(itemRows(db)).toHaveLength(before);
  });
});

describe("connector remove trivy", () => {
  test("deletes the items and their findings", async () => {
    await run();
    // The projector wrote one finding per item, with its advisories.
    const count = (sql: string) => (db.query(sql).get() as { n: number }).n;
    expect(count("SELECT COUNT(*) AS n FROM security_finding")).toBe(itemRows(db).length);
    expect(count("SELECT COUNT(*) AS n FROM security_finding_advisory")).toBeGreaterThan(0);
    new LocalIndex(db).removeConnectorIndexData("trivy");
    expect(itemRows(db)).toHaveLength(0);
    expect((db.query("SELECT COUNT(*) AS n FROM security_finding").get() as { n: number }).n).toBe(
      0,
    );
    expect(
      (db.query("SELECT COUNT(*) AS n FROM security_finding_advisory").get() as { n: number }).n,
    ).toBe(0);
  });
});
