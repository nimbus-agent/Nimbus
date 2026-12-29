// Phase 12 slice 8, task C review fixes: null-manifest timelines, removed and no-longer-seen local entries, the
// package-filtered merged-PR read, grouped gaps and the pinned current version.

import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";

import { upsertGraphEntityNamespaced } from "../../graph/relationship-graph.ts";
import { upsertIndexedItem } from "../../index/item-store.ts";
import { rootKey } from "../../util/root-key.ts";
import { bump, DAY, freshDb, linkRoot, NOW, pr, service } from "./__fixtures__/deps-seed.ts";
import { assembleDepsAuditHistory } from "./deps-audit-history.ts";
import { sqlDepsAuditLocalReaders } from "./deps-audit-queries.ts";
import { parseDependencyId } from "./deps-audit-removed.ts";
import type { DepsAuditHistory, DepsAuditVersion } from "./deps-audit-types.ts";
import { DEPS_PR_SCAN_CAP, mergedBotPrsForPackage, sqlDepsReaders } from "./deps-queries.ts";
import { renderDepsAuditHistory } from "./render.ts";

function run(db: Database, pkg = "lodash"): DepsAuditHistory {
  const r = assembleDepsAuditHistory(
    {
      deps: sqlDepsReaders(db, { projectRepos: {} }),
      mergedBumps: (p) => mergedBotPrsForPackage(db, p),
      local: sqlDepsAuditLocalReaders(db),
    },
    { pkg, readAtMs: NOW },
  );
  if (!r.ok) throw new Error(r.message);
  return r;
}

function merged(db: Database, n: number, at: number, manifest: string | null, pkg = "lodash") {
  pr(db, {
    id: `m-${String(n)}`,
    number: n,
    state: "merged",
    mergedAt: at,
    title: `Bump ${pkg} #${String(n)}`,
    bumps: [bump({ package: pkg, to: `4.${String(n)}.0`, manifest_path: manifest })],
  });
}

function localDep(db: Database, root: string, manifest: string, version: string, at: number) {
  upsertIndexedItem(db, {
    service: "filesystem",
    type: "dependency",
    externalId: `dep:${rootKey(root)}:${manifest}:lodash:dependency`,
    title: `lodash@${version}`,
    modifiedAt: at,
    syncedAt: at,
    metadata: {
      packageName: "lodash",
      version,
      kind: "dependency",
      manifestPath: manifest,
      repoRoot: root,
    },
  });
}

const timeline = (vs: readonly DepsAuditVersion[]) =>
  vs.map((v) => [v.version, v.manifestPath, v.departedAtMs]);

describe("1. null-manifest merged bumps", () => {
  test("join the repository's only named manifest", () => {
    const db = freshDb();
    merged(db, 1, NOW - 40 * DAY, null);
    merged(db, 2, NOW - 20 * DAY, "package.json");
    expect(timeline(run(db).repos[0]?.versions ?? [])).toEqual([
      ["4.2.0", "package.json", null],
      ["4.1.0", null, NOW - 20 * DAY],
    ]);
  });

  test("stay their own timeline when the repository names several manifests, and the bounds say so", () => {
    const db = freshDb();
    merged(db, 1, NOW - 40 * DAY, null);
    merged(db, 2, NOW - 20 * DAY, "a/package.json");
    merged(db, 3, NOW - 10 * DAY, "b/package.json");
    const h = run(db);
    expect(timeline(h.repos[0]?.versions ?? [])).toEqual([
      ["4.3.0", "b/package.json", null],
      ["4.2.0", "a/package.json", null],
      ["4.1.0", null, null],
    ]);
    expect(renderDepsAuditHistory(h)).toContain("it is a timeline of its own");
  });
});

describe("2. local entries no longer declared", () => {
  test("a row the root's latest sync did not write is no longer declared, last seen at its sync", () => {
    const db = freshDb();
    localDep(db, "/w", "package.json", "^4.0.0", NOW - 30 * DAY);
    // Another manifest of the same root, written by a later sync.
    upsertIndexedItem(db, {
      service: "filesystem",
      type: "dependency",
      externalId: "dep:x:other/package.json:react:dependency",
      title: "react",
      modifiedAt: NOW - DAY,
      syncedAt: NOW - DAY,
      metadata: {
        packageName: "react",
        version: "1",
        kind: "dependency",
        manifestPath: "other/package.json",
        repoRoot: "/w",
      },
    });
    const v = run(db).repos[0]?.versions[0];
    expect(v?.ongoing).toBe(false);
    expect(v?.noLongerDeclared).toBe(true);
    expect(v?.lastSeenAtMs).toBe(NOW - 30 * DAY);
    expect(renderDepsAuditHistory(run(db))).toContain(
      "not seen at its root's latest sync (removed from the manifest, or the manifest was not read); last seen at the sync of 2026-11-01",
    );
  });

  test("a still-declared entry shows its last sync", () => {
    const db = freshDb();
    localDep(db, "/w", "package.json", "^4.0.0", NOW - DAY);
    const v = run(db).repos[0]?.versions[0];
    expect([v?.ongoing, v?.noLongerDeclared, v?.lastSeenAtMs]).toEqual([true, false, NOW - DAY]);
  });

  test("an entry whose row is gone is recovered from its history, under its root when the root is known", () => {
    const db = freshDb();
    const id = `filesystem:dep:${rootKey("/w")}:package.json:lodash:dependency`;
    const lost = `filesystem:dep:${"f".repeat(16)}:package.json:lodash:dependency`;
    const ins = db.prepare(
      `INSERT INTO item_history (item_id, service, type, key, old_value, new_value, observed_at_ms)
       VALUES (?, 'filesystem', 'dependency', ?, ?, ?, ?)`,
    );
    for (const item of [id, lost]) {
      ins.run(item, "__created", null, null, NOW - 30 * DAY);
      ins.run(item, "version", "^4.0.0", "^4.1.0", NOW - 20 * DAY);
      ins.run(item, "__deleted", null, null, NOW - 10 * DAY);
      ins.run(item, "version", "^4.1.0", null, NOW - 10 * DAY);
    }
    ins.finalize();
    upsertGraphEntityNamespaced(db, {
      type: "workspace",
      externalId: "filesystem:/w",
      label: "/w",
      service: "filesystem",
      writer: "symbols",
      metadata: {},
    });
    const h = run(db);
    expect(h.repos.map((r) => r.root)).toEqual([
      "/w",
      `a local root no longer indexed (key ${"f".repeat(16)})`,
    ]);
    const vs = h.repos[0]?.versions ?? [];
    expect(vs.map((v) => [v.version, v.departedAtMs, v.noLongerDeclared])).toEqual([
      ["^4.1.0", NOW - 10 * DAY, true],
      ["^4.0.0", NOW - 20 * DAY, false],
    ]);
    expect(renderDepsAuditHistory(h)).toContain(", then its index entry was deleted");
  });

  test("parseDependencyId splits an id and refuses another package or shape", () => {
    expect(
      parseDependencyId("filesystem:dep:abc:a/b/package.json:LoDash:devDependency", "lodash"),
    ).toEqual({
      rootKey: "abc",
      manifestPath: "a/b/package.json",
      packageName: "LoDash",
      kind: "devDependency",
    });
    expect(
      parseDependencyId("filesystem:dep:abc:package.json:react:dependency", "lodash"),
    ).toBeNull();
    expect(parseDependencyId("filesystem:sym:abc:x:lodash:dependency", "lodash")).toBeNull();
    expect(parseDependencyId("filesystem:dep:lodash:dependency", "lodash")).toBeNull();
  });
});

describe("3. the merged-PR read is filtered by package", () => {
  test("an old bump survives more newer unrelated bot PRs than the scan cap", () => {
    const db = freshDb();
    merged(db, 1, NOW - 400 * DAY, "package.json");
    db.run("BEGIN");
    for (let i = 0; i <= DEPS_PR_SCAN_CAP; i++) {
      merged(db, 1000 + i, NOW - DAY, "package.json", `noise-${String(i)}`);
    }
    db.run("COMMIT");
    expect(sqlDepsReaders(db, { projectRepos: {} }).mergedBotPrs().truncated).toBe(true);
    const h = run(db);
    expect(h.mergedScanTruncated).toBe(false);
    expect(h.repos[0]?.versions.map((v) => v.version)).toEqual(["4.1.0"]);
  });

  test("a string or number element in dependency_bumps neither fails the read nor hides the real bump", () => {
    const db = freshDb();
    pr(db, {
      id: "odd",
      number: 6,
      state: "merged",
      mergedAt: NOW - 30 * DAY,
      bumps: ["lodash", 5, bump({ to: "4.9.0" })] as unknown as Record<string, unknown>[],
    });
    expect(run(db).repos[0]?.versions.map((v) => v.version)).toEqual(["4.9.0"]);
  });

  test("a whitespace-padded package name passes the SQL pre-filter", () => {
    const db = freshDb();
    pr(db, {
      id: "pad",
      number: 8,
      state: "merged",
      mergedAt: NOW - 30 * DAY,
      bumps: [bump({ package: "  lodash ", to: "4.8.0" })],
    });
    expect(run(db).repos[0]?.versions.map((v) => v.version)).toEqual(["4.8.0"]);
  });

  test("a tab- and newline-padded package name passes the SQL pre-filter", () => {
    const db = freshDb();
    pr(db, {
      id: "tab",
      number: 9,
      state: "merged",
      mergedAt: NOW - 30 * DAY,
      bumps: [bump({ package: "\tlodash\r\n", to: "4.7.0" })],
    });
    expect(run(db).repos[0]?.versions.map((v) => v.version)).toEqual(["4.7.0"]);
  });

  test("the loose SQL match keeps pip spellings for the exact match in code", () => {
    const db = freshDb();
    pr(db, {
      id: "py",
      number: 5,
      state: "merged",
      mergedAt: NOW - 30 * DAY,
      bumps: [bump({ ecosystem: "pip", package: "Foo_Bar", to: "2.0" })],
    });
    expect(run(db, "foo-bar").repos[0]?.versions[0]?.version).toBe("2.0");
    expect(run(db, "foobar").repos).toEqual([]);
  });
});

describe("4. repeated gap reasons are one line", () => {
  test("a reason seen per version prints once, with its count and at most five subjects", () => {
    const db = freshDb();
    service(db, "pay", ["github:acme/pay"]);
    for (let n = 1; n <= 7; n++) merged(db, n, NOW - n * 3_600_000, `m${String(n)}/package.json`);
    const md = renderDepsAuditHistory(run(db));
    const lines = md.split("\n").filter((l) => l.includes("merged less than 7 days ago"));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("(7 times)");
    expect(lines[0]).toContain("and 2 more");
  });
});

describe("5. the current local version is never capped out", () => {
  test("a still-declared version with an unknown arrival is kept past 55 newer merged versions", () => {
    const db = freshDb();
    linkRoot(db, "/w", "github:acme/pay");
    db.run("BEGIN");
    for (let n = 1; n <= 55; n++) merged(db, n, NOW - (100 - n) * DAY, "package.json");
    db.run("COMMIT");
    localDep(db, "/w", "package.json", "^4.0.0", NOW);
    // The local entry predates history: drop its __created row so its arrival is unknown (sorted last).
    db.run("DELETE FROM item_history WHERE service = 'filesystem'");
    const h = run(db);
    expect(h.repos).toHaveLength(1);
    const vs = h.repos[0]?.versions ?? [];
    expect(vs).toHaveLength(50);
    expect(h.repos[0]?.versionsTotal).toBe(56);
    expect(vs.at(-1)?.source).toBe("local_manifest");
    expect(vs.at(-1)?.ongoing).toBe(true);
    expect(vs[0]?.version).toBe("4.55.0");
  });
});
