import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { dbRun } from "../../db/write.ts";
import { CURRENT_SCHEMA_VERSION } from "../../index/local-index.ts";
import { runIndexedSchemaMigrations } from "../../index/migrations/runner.ts";
import { listFindingGroups } from "./finding-query.ts";

function freshDb(): Database {
  const db = new Database(":memory:");
  runIndexedSchemaMigrations(db, CURRENT_SCHEMA_VERSION);
  return db;
}

interface Seed {
  readonly id: string;
  readonly source?: string;
  readonly kind?: string;
  readonly severity?: string;
  readonly status?: string;
  readonly pkg?: string | null;
  readonly repo?: string | null;
  readonly project?: string | null;
  readonly dedupe?: string | null;
  readonly firstSeen?: number;
  readonly advisories?: readonly string[];
}

function seed(db: Database, s: Seed): void {
  dbRun(
    db,
    `INSERT INTO security_finding (item_id, source, kind, severity, status, package, repo_urn, project_ref, dedupe_key, first_seen, last_seen)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      s.id,
      s.source ?? "snyk",
      s.kind ?? "vuln",
      s.severity ?? "high",
      s.status ?? "open",
      s.pkg === undefined ? "pip:django" : s.pkg,
      s.repo === undefined ? "github.com/o/r" : s.repo,
      s.project ?? null,
      s.dedupe ?? null,
      s.firstSeen ?? 100,
      200,
    ],
  );
  for (const a of s.advisories ?? []) {
    dbRun(db, "INSERT INTO security_finding_advisory (item_id, advisory_id) VALUES (?, ?)", [
      s.id,
      a,
    ]);
  }
}

const none = {} as Record<string, string>;

test("a CVE reported by snyk and trivy on the same package and repo is one group", () => {
  const db = freshDb();
  seed(db, {
    id: "t1",
    source: "trivy",
    severity: "critical",
    firstSeen: 50,
    advisories: ["CVE-1"],
  });
  seed(db, { id: "s1", source: "snyk", severity: "medium", advisories: ["CVE-1"] });
  const groups = listFindingGroups(db, { projectRepos: none });
  expect(groups).toHaveLength(1);
  expect(groups[0]?.sources).toEqual(["snyk", "trivy"]);
  expect(groups[0]?.severity).toBe("critical");
  expect(groups[0]?.firstSeen).toBe(50);
  expect(groups[0]?.groupKey).toBe("CVE-1|pip:django|github.com/o/r");
  expect(groups[0]?.members.map((m) => m.itemId)).toEqual(["s1", "t1"]);
  db.close();
});

test("merging is order independent", () => {
  const keys: string[] = [];
  for (const order of [
    ["A", "B"],
    ["B", "A"],
  ]) {
    const db = freshDb();
    for (const id of order)
      seed(db, { id, advisories: id === "A" ? ["CVE-1", "CVE-2"] : ["CVE-2"] });
    const groups = listFindingGroups(db, { projectRepos: none });
    expect(groups).toHaveLength(1);
    keys.push(groups[0]?.groupKey ?? "");
    db.close();
  }
  expect(keys[0]).toBe(keys[1]);
  const db = freshDb();
  seed(db, { id: "A", advisories: ["CVE-1", "CVE-2"] });
  seed(db, { id: "B", advisories: ["CVE-2"] });
  seed(db, { id: "C", advisories: ["CVE-1"] });
  expect(listFindingGroups(db, { projectRepos: none })).toHaveLength(1);
  db.close();
});

test("a NULL repo never merges with an attributed finding", () => {
  const db = freshDb();
  seed(db, { id: "A", advisories: ["CVE-1"] });
  seed(db, { id: "B", repo: null, advisories: ["CVE-1"] });
  seed(db, { id: "C", repo: null, advisories: ["CVE-1"] });
  const groups = listFindingGroups(db, { projectRepos: none });
  expect(groups.map((g) => g.groupKey).sort()).toEqual([
    "CVE-1|pip:django|github.com/o/r",
    "item:B",
    "item:C",
  ]);
  db.close();
});

test("rows with different CVEs sharing only a GHSA id do not merge", () => {
  const db = freshDb();
  seed(db, { id: "A", advisories: ["CVE-1", "GHSA-x"] });
  seed(db, { id: "B", advisories: ["CVE-2", "GHSA-x"] });
  expect(listFindingGroups(db, { projectRepos: none })).toHaveLength(2);
  db.close();
  const db2 = freshDb();
  seed(db2, { id: "A", advisories: ["CVE-1", "GHSA-x"] });
  seed(db2, { id: "B", advisories: ["GHSA-x"] });
  expect(listFindingGroups(db2, { projectRepos: none })).toHaveLength(2);
  db2.close();
  const db3 = freshDb();
  seed(db3, { id: "A", advisories: ["GHSA-x"] });
  seed(db3, { id: "B", advisories: ["GHSA-x"] });
  const g = listFindingGroups(db3, { projectRepos: none });
  expect(g).toHaveLength(1);
  expect(g[0]?.groupKey).toBe("GHSA-x|pip:django|github.com/o/r");
  db3.close();
});

test("a NULL package never merges, nor does a row with no advisory ids", () => {
  const db = freshDb();
  seed(db, { id: "A", pkg: null, advisories: ["CVE-1"] });
  seed(db, { id: "B", pkg: null, advisories: ["CVE-1"] });
  seed(db, { id: "C" });
  seed(db, { id: "D" });
  expect(listFindingGroups(db, { projectRepos: none })).toHaveLength(4);
  db.close();
});

test("two wiz issues with the same rule on different entities stay two groups", () => {
  const db = freshDb();
  seed(db, { id: "w1", source: "wiz", kind: "misconfig", pkg: null, dedupe: "wiz:rule:ent1" });
  seed(db, { id: "w2", source: "wiz", kind: "misconfig", pkg: null, dedupe: "wiz:rule:ent2" });
  seed(db, { id: "w3", source: "wiz", kind: "misconfig", pkg: null, dedupe: "wiz:rule:ent2" });
  const groups = listFindingGroups(db, { projectRepos: none });
  expect(groups.map((g) => g.groupKey)).toEqual(["wiz:rule:ent1", "wiz:rule:ent2"]);
  expect(groups[1]?.members).toHaveLength(2);
  db.close();
});

test("project_repos attributes a snyk row and enables the merge", () => {
  const db = freshDb();
  seed(db, { id: "s1", repo: null, project: "snyk:p1", advisories: ["CVE-1"] });
  seed(db, { id: "t1", source: "trivy", advisories: ["CVE-1"] });
  expect(listFindingGroups(db, { projectRepos: none })).toHaveLength(2);
  const groups = listFindingGroups(db, { projectRepos: { "snyk:p1": "github.com/o/r" } });
  expect(groups).toHaveLength(1);
  expect(groups[0]?.effectiveRepoUrn).toBe("github.com/o/r");
  expect(groups[0]?.members.find((m) => m.itemId === "s1")?.effectiveRepoUrn).toBe(
    "github.com/o/r",
  );
  db.close();
});

test("suppressed rows are excluded unless includeSuppressed, resolved always excluded", () => {
  const db = freshDb();
  seed(db, { id: "o", pkg: null });
  seed(db, { id: "s", pkg: null, status: "suppressed" });
  seed(db, { id: "r", pkg: null, status: "resolved" });
  expect(listFindingGroups(db, { projectRepos: none }).map((g) => g.groupKey)).toEqual(["item:o"]);
  expect(
    listFindingGroups(db, { projectRepos: none, includeSuppressed: true }).map((g) => g.groupKey),
  ).toEqual(["item:o", "item:s"]);
  db.close();
});

test("repoUrns filters on the effective repo", () => {
  const db = freshDb();
  seed(db, { id: "a", pkg: null, repo: "github.com/o/a" });
  seed(db, { id: "b", pkg: null, repo: null, project: "snyk:p" });
  seed(db, { id: "c", pkg: null, repo: "github.com/o/c" });
  const g = listFindingGroups(db, {
    projectRepos: { "snyk:p": "github.com/o/b" },
    repoUrns: ["GitHub.com/o/b", "github.com/o/a"],
  });
  expect(g.map((x) => x.groupKey)).toEqual(["item:a", "item:b"]);
  db.close();
});

test("transitive merge is order independent: C before A and B", () => {
  const db = freshDb();
  // Rows are read ORDER BY item_id, so C="a" is read first, then B="b", then A="c" (the bridge).
  seed(db, { id: "a", advisories: ["CVE-1"] });
  seed(db, { id: "b", advisories: ["CVE-2"] });
  seed(db, { id: "c", advisories: ["CVE-1", "CVE-2"] });
  const g = listFindingGroups(db, { projectRepos: none });
  expect(g).toHaveLength(1);
  expect(g[0]?.members.map((m) => m.itemId)).toEqual(["a", "b", "c"]);
  expect(g[0]?.groupKey).toBe("CVE-1|pip:django|github.com/o/r");
  db.close();
});

test("a mixed-case repo_urn merges with a lower-cased one", () => {
  const db = freshDb();
  seed(db, { id: "A", repo: "GitHub.com/O/R", advisories: ["CVE-1"] });
  seed(db, { id: "B", repo: "github.com/o/r", advisories: ["CVE-1"] });
  expect(listFindingGroups(db, { projectRepos: none })).toHaveLength(1);
  db.close();
});

test("license rows merge as one group", () => {
  const db = freshDb();
  seed(db, { id: "L1", kind: "license", advisories: ["GHSA-l"] });
  seed(db, { id: "L2", kind: "license", source: "trivy", advisories: ["GHSA-l"] });
  const g = listFindingGroups(db, { projectRepos: none });
  expect(g).toHaveLength(1);
  expect(g[0]?.members).toHaveLength(2);
  db.close();
});

test("a singleton vuln row keys as CVE|pkg|repo", () => {
  const db = freshDb();
  seed(db, { id: "A", advisories: ["CVE-9", "CVE-3"] });
  expect(listFindingGroups(db, { projectRepos: none })[0]?.groupKey).toBe(
    "CVE-3|pip:django|github.com/o/r",
  );
  db.close();
});

test("a dedupe-keyed group takes the lowest non-null repo of its members", () => {
  const db = freshDb();
  seed(db, { id: "a", kind: "code", pkg: null, repo: "github.com/o/z", dedupe: "k" });
  seed(db, { id: "b", kind: "code", pkg: null, repo: "github.com/o/b", dedupe: "k" });
  seed(db, { id: "c", kind: "code", pkg: null, repo: null, dedupe: "k" });
  const g = listFindingGroups(db, { projectRepos: none });
  expect(g).toHaveLength(1);
  expect(g[0]?.effectiveRepoUrn).toBe("github.com/o/b");
  db.close();
});

test("20,000 mergeable rows in distinct packages group quickly", () => {
  const db = freshDb();
  db.run("BEGIN");
  for (let i = 0; i < 20000; i++) {
    seed(db, { id: `p${i}`, pkg: `npm:pkg-${i}`, advisories: [`CVE-${i}`] });
  }
  db.run("COMMIT");
  const t0 = performance.now();
  const g = listFindingGroups(db, { projectRepos: none });
  const ms = performance.now() - t0;
  expect(g).toHaveLength(20000);
  expect(ms).toBeLessThan(5000);
  db.close();
});

test("2,000 rows in one package and repo with distinct CVEs stay separate and quick", () => {
  const db = freshDb();
  db.run("BEGIN");
  for (let i = 0; i < 2000; i++) seed(db, { id: `q${i}`, advisories: [`CVE-${i}`] });
  db.run("COMMIT");
  const t0 = performance.now();
  const g = listFindingGroups(db, { projectRepos: none });
  const ms = performance.now() - t0;
  expect(g).toHaveLength(2000);
  expect(ms).toBeLessThan(5000);
  db.close();
});
