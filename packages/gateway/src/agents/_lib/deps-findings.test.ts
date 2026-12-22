import type { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { finding, freshDb } from "./__fixtures__/deps-seed.ts";
import { loadDepsProjectRepos, sqlDepsReaders } from "./deps-queries.ts";
import { findingGaps, fixesSection, targetSection } from "./deps-sections.ts";
import type { DepsBump } from "./deps-types.ts";

const b = (over: Partial<DepsBump> = {}): DepsBump => ({
  bot: "dependabot",
  ecosystem: "npm",
  package: "lodash",
  from: "4.17.20",
  to: "4.17.21",
  manifestPath: "package.json",
  sourceRepoUrl: "https://github.com/lodash/lodash",
  ...over,
});

const groups = (db: Database, projectRepos: Record<string, string> = {}) =>
  sqlDepsReaders(db, { projectRepos }).findingGroups();

describe("§3 completeness (controller ruling I3)", () => {
  test("an existing finding with an unreadable version: not complete, counted, never 'no finding'", () => {
    const db = freshDb();
    finding(db, { id: "1", version: ">=4.0.0 <4.17.21" });
    const s = targetSection(groups(db), b());
    expect(s).toEqual({
      status: "matched",
      findings: [],
      notComparable: 1,
      toComparable: true,
      complete: false,
    });
  });

  test("a target that is a range or a SHA: not complete even with no finding, and a Gap", () => {
    const db = freshDb();
    finding(db, { id: "1", version: "4.17.21" });
    for (const to of [">= 4, < 5", "0123456789abcdef0123456789abcdef01234567"]) {
      const s = targetSection(groups(db), b({ to }));
      expect(s.status === "matched" && [s.toComparable, s.complete]).toEqual([false, false]);
      const fixes = fixesSection(groups(db), b({ to }), "acme/pay");
      expect(findingGaps("acme/pay#1 lodash", fixes, s).map((g) => g.code)).toContain(
        "target_not_comparable",
      );
    }
    const empty = targetSection(groups(freshDb()), b({ to: "latest" }));
    expect(empty.status === "matched" && empty.complete).toBe(false);
  });

  test("complete only when to and every finding compared", () => {
    const db = freshDb();
    finding(db, { id: "1", version: "4.17.21" });
    const s = targetSection(groups(db), b());
    expect(s.status === "matched" && [s.findings.length, s.complete]).toEqual([1, true]);
  });
});

describe("§2 completeness (the I3 rule)", () => {
  test("complete only when `from` and every finding compared", () => {
    const db = freshDb();
    finding(db, { id: "1", version: "4.17.20", fix: "5.0.0" });
    const s = fixesSection(groups(db), b(), "acme/pay");
    expect(s.status === "matched" && [s.fixed.length, s.complete]).toEqual([0, true]);
  });

  test("an uncomparable finding leaves §2 incomplete: no 'fixes nothing'", () => {
    const db = freshDb();
    finding(db, { id: "1", version: "4.17.20", fix: "not-a-version" });
    const s = fixesSection(groups(db), b(), "acme/pay");
    expect(s.status === "matched" && [s.fixed.length, s.notComparable, s.complete]).toEqual([
      0,
      1,
      false,
    ]);
  });

  test("a `from` that is a range: not comparable, incomplete, and a Gap, even with no finding", () => {
    const s = fixesSection(groups(freshDb()), b({ from: "^4.0.0" }), "acme/pay");
    expect(s).toEqual({
      status: "matched",
      fixed: [],
      notFixed: [],
      notComparable: 0,
      fromComparable: false,
      complete: false,
    });
    const t = targetSection(groups(freshDb()), b());
    expect(findingGaps("acme/pay#1 lodash", s, t).map((g) => g.code)).toEqual([
      "from_not_comparable",
    ]);
  });
});

describe("§2/§3 per member (scanners can disagree)", () => {
  test("a merged group is judged on the member at `from`, not on the first member", () => {
    const db = freshDb();
    // One advisory, two items: a stale one at 4.17.10 (sorts first) and a current one at 4.17.20.
    finding(db, { id: "a", cve: "CVE-2026-9", version: "4.17.10", fix: "4.17.11" });
    finding(db, { id: "b", cve: "CVE-2026-9", version: "4.17.20", fix: "4.17.21" });
    const g = groups(db);
    expect(g).toHaveLength(1);
    const s = fixesSection(g, b(), "acme/pay");
    expect(
      s.status === "matched" && s.fixed.map((f) => [f.packageVersion, f.fixedVersion]),
    ).toEqual([["4.17.20", "4.17.21"]]);
    const t = targetSection(g, b({ to: "4.17.10" }));
    expect(t.status === "matched" && t.findings.map((f) => f.packageVersion)).toEqual(["4.17.10"]);
  });
});

describe("[security.project_repos] (G13)", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  test("a project finding with no repo URL matches the PR's repo through projectRepos", () => {
    const db = freshDb();
    finding(db, { id: "1", repo: null, project: "p1", version: "4.17.20", fix: "4.17.21" });
    const none = fixesSection(groups(db), b(), "acme/pay");
    expect(none.status === "matched" && none.fixed.length).toBe(0);
    const mapped = fixesSection(groups(db, { "snyk:p1": "github:acme/pay" }), b(), "acme/pay");
    expect(mapped.status === "matched" && mapped.fixed.length).toBe(1);
  });

  test("loadDepsProjectRepos: {} with no config dir; the table from nimbus.toml otherwise", () => {
    expect(loadDepsProjectRepos(undefined)).toEqual({});
    const dir = mkdtempSync(join(tmpdir(), "deps-project-repos-"));
    dirs.push(dir);
    writeFileSync(
      join(dir, "nimbus.toml"),
      '[security.project_repos]\n"snyk:p1" = "github:Acme/Pay"\n',
    );
    expect(loadDepsProjectRepos(dir)).toEqual({ "snyk:p1": "github:acme/pay" });
  });
});
