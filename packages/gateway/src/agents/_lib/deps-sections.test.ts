import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";

import {
  bump,
  codeImport,
  DAY,
  dependencyItem,
  finding,
  freshDb,
  linkRoot,
  NOW,
  ownFile,
  pr,
  service,
} from "./__fixtures__/deps-seed.ts";
import { DEPS_DECLARED_SCAN_CAP, type DepsReaders, sqlDepsReaders } from "./deps-queries.ts";
import {
  bumpMatchesPkg,
  fixesSection,
  importModuleMatches,
  importsSection,
  selectDepsScope,
  targetSection,
} from "./deps-sections.ts";
import type { DepsBump } from "./deps-types.ts";

const readers = (db: Database): DepsReaders => sqlDepsReaders(db, { projectRepos: {} });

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

describe("selectDepsScope (U6)", () => {
  test("open bot PRs only, newest first; human, merged and closed PRs are not in scope", () => {
    const db = freshDb();
    pr(db, { id: "old", number: 1, modifiedAt: NOW - 2 * DAY });
    pr(db, { id: "new", number: 2, modifiedAt: NOW });
    pr(db, { id: "human", number: 3, bot: null });
    pr(db, { id: "merged", number: 4, state: "merged", mergedAt: NOW - DAY });
    pr(db, { id: "closed", number: 5, state: "closed" });
    const s = selectDepsScope(readers(db), {});
    expect(s.ok).toBe(true);
    if (!s.ok) return;
    expect(s.prs.map((p) => p.number)).toEqual([2, 1]);
    expect(s.matched).toBe(2);
  });

  test("<pkg> matches an older PR behind 25 newer unrelated ones (filters before the cap)", () => {
    const db = freshDb();
    for (let i = 0; i < 30; i++) {
      pr(db, {
        id: `r${i}`,
        number: 100 + i,
        modifiedAt: NOW - i,
        bumps: [bump({ package: `pkg-${i}` })],
      });
    }
    pr(db, {
      id: "target",
      number: 7,
      modifiedAt: NOW - 10 * DAY,
      bumps: [bump({ package: "Lodash" })],
    });
    const all = selectDepsScope(readers(db), {});
    expect(all.ok && all.prs.length).toBe(25);
    expect(all.ok && all.matched).toBe(31);
    expect(all.ok && all.prs.some((p) => p.number === 7)).toBe(false);
    const only = selectDepsScope(readers(db), { pkg: "lodash" });
    expect(only.ok && only.prs.map((p) => p.number)).toEqual([7]);
  });

  test("--service keeps PRs on that service's repos, case-insensitively; an unknown service is an error", () => {
    const db = freshDb();
    service(db, "pay", ["github:Acme/Pay"]);
    pr(db, { id: "a", repo: "acme/pay", number: 1 });
    pr(db, { id: "b", repo: "acme/web", number: 2 });
    const s = selectDepsScope(readers(db), { service: "pay" });
    expect(s.ok && s.prs.map((p) => p.repo)).toEqual(["acme/pay"]);
    expect(s.ok && s.service).toBe("pay");
    const bad = selectDepsScope(readers(db), { service: "nope" });
    expect(bad.ok).toBe(false);
    expect(!bad.ok && bad.message).toContain("unknown service");
  });

  test("an open bot PR with no parsed bumps is listed in Gaps by repo and number; maintenance PRs are kept", () => {
    const db = freshDb();
    pr(db, { id: "unparsed", number: 8, bumps: null });
    pr(db, { id: "empty", number: 9, bumps: [] });
    pr(db, { id: "maint", number: 10, bumps: null, kind: "maintenance" });
    const s = selectDepsScope(readers(db), {});
    expect(s.ok && s.prs.map((p) => p.number)).toEqual([10]);
    expect(s.ok && s.gaps.map((g) => [g.code, g.subject])).toEqual([
      // Same modified_at: item id order (`…empty` before `…unparsed`).
      ["pr_unparsed", "acme/pay#9"],
      ["pr_unparsed", "acme/pay#8"],
    ]);
    // A maintenance PR names no package, so `<pkg>` never matches it.
    const only = selectDepsScope(readers(db), { pkg: "lodash" });
    expect(only.ok && only.prs).toEqual([]);
  });

  test("bumpMatchesPkg: normalized per the bump's ecosystem; a null ecosystem compares names case-insensitively", () => {
    expect(
      bumpMatchesPkg(b({ ecosystem: "pip", package: "Typing_Extensions" }), "typing-extensions"),
    ).toBe(true);
    expect(bumpMatchesPkg(b({ ecosystem: "npm", package: "Lodash" }), "lodash")).toBe(true);
    expect(bumpMatchesPkg(b({ ecosystem: "npm", package: "lodash-es" }), "lodash")).toBe(false);
    expect(
      bumpMatchesPkg(b({ ecosystem: "gomod", package: "example.com/M" }), "example.com/m"),
    ).toBe(false);
    expect(bumpMatchesPkg(b({ ecosystem: null, package: "Foo" }), "foo")).toBe(true);
  });
});

describe("§1 imports (U7)", () => {
  test("files under the roots linked to the PR's repo, each with its first owner; capped at 20, total counted", () => {
    const db = freshDb();
    linkRoot(db, "/src/pay", "github:acme/pay");
    for (let i = 0; i < 23; i++)
      codeImport(db, "/src/pay", `src/f${String(i).padStart(2, "0")}.ts`, ["lodash"]);
    codeImport(db, "/src/pay", "src/other.ts", ["lodash-es"]);
    ownFile(db, "/src/pay", "src/f00.ts", "Dana");
    const { section, gaps } = importsSection(readers(db), b(), "Acme/Pay");
    expect(gaps).toEqual([]);
    expect(section.status === "searched" && section.scope).toBe("linked");
    expect(section.status === "searched" && section.total).toBe(23);
    expect(section.status === "searched" && section.files.length).toBe(20);
    expect(section.status === "searched" && section.files[0]).toEqual({
      repoRoot: "/src/pay",
      path: "src/f00.ts",
      owner: "Dana",
    });
    expect(section.status === "searched" && section.linkedRootsHaveImportData).toBe(true);
  });

  test("no root linked to the repo: every root is searched, headed as elsewhere, plus a Gap", () => {
    const db = freshDb();
    linkRoot(db, "/src/web", "github:acme/web");
    codeImport(db, "/src/web", "a.ts", ["lodash"]);
    const { section, gaps } = importsSection(readers(db), b(), "acme/pay");
    expect(section.status === "searched" && section.scope).toBe("all_roots");
    expect(section.status === "searched" && section.files.map((f) => f.path)).toEqual(["a.ts"]);
    expect(gaps.map((g) => g.code)).toEqual(["imports_no_linked_root"]);
  });

  test("npm with no import found: declared in the linked roots' manifests", () => {
    const db = freshDb();
    linkRoot(db, "/src/pay", "github:acme/pay");
    codeImport(db, "/src/pay", "a.ts", ["react"]);
    dependencyItem(db, "/src/pay", "packages/api/package.json", "lodash");
    dependencyItem(db, "/src/other", "package.json", "lodash");
    const { section } = importsSection(readers(db), b(), "acme/pay");
    expect(section.status === "searched" && section.total).toBe(0);
    expect(section.status === "searched" && section.declaredIn).toEqual([
      "packages/api/package.json",
    ]);
  });

  test("linked roots with no code_import item at all are marked (the factor is unknown)", () => {
    const db = freshDb();
    linkRoot(db, "/src/pay", "github:acme/pay");
    const { section } = importsSection(readers(db), b(), "acme/pay");
    expect(section.status === "searched" && section.linkedRootsHaveImportData).toBe(false);
  });

  test("pip normalizes [-_.]+ on both sides; the PEP 440 import-name bound (PIL is not pillow)", () => {
    expect(importModuleMatches("pip", "typing_extensions", "typing-extensions")).toBe(true);
    expect(importModuleMatches("pip", "Ruamel.Yaml", "ruamel-yaml")).toBe(true);
    expect(importModuleMatches("pip", "PIL", "pillow")).toBe(false);
    expect(importModuleMatches("npm", "@scope/pkg", "@scope/pkg")).toBe(true);
    expect(importModuleMatches("npm", "Lodash", "lodash")).toBe(false);
    const db = freshDb();
    linkRoot(db, "/py", "github:acme/pay");
    codeImport(db, "/py", "app.py", ["PIL", "typing_extensions"]);
    const pillow = importsSection(
      readers(db),
      b({ ecosystem: "pip", package: "pillow" }),
      "acme/pay",
    );
    expect(pillow.section.status === "searched" && pillow.section.total).toBe(0);
    const te = importsSection(
      readers(db),
      b({ ecosystem: "pip", package: "typing-extensions" }),
      "acme/pay",
    );
    expect(te.section.status === "searched" && te.section.total).toBe(1);
  });

  test("an overflowing import read is partial: a Gap with the count found, files listed as at least", () => {
    const db = freshDb();
    linkRoot(db, "/src/pay", "github:acme/pay");
    const r: DepsReaders = {
      ...readers(db),
      codeImports: () => ({
        rows: [{ repoRoot: "/src/pay", file: "a.ts", modules: ["lodash"] }],
        truncated: true,
      }),
    };
    const { section, gaps } = importsSection(r, b(), "acme/pay");
    expect(section.status === "searched" && [section.total, section.partial]).toEqual([1, true]);
    expect(gaps.map((g) => [g.code, g.count])).toEqual([["imports_truncated", 1]]);
  });

  test("the real import read detects overflow past an injected cap (all roots and linked roots)", () => {
    const db = freshDb();
    for (const f of ["x.ts", "y.ts", "z.ts"]) codeImport(db, "/a", f, ["lodash"]);
    const at = (cap: number) => sqlDepsReaders(db, { projectRepos: {}, codeImportCap: cap });
    expect(at(3).codeImports(null)).toMatchObject({ truncated: false });
    const over = at(2).codeImports(null);
    expect([over.rows.length, over.truncated]).toEqual([2, true]);
    const linked = at(2).codeImports(["/a"]);
    expect([linked.rows.length, linked.truncated]).toEqual([2, true]);
    expect(at(3).codeImports(["/a"])).toMatchObject({ truncated: false });
    linkRoot(db, "/a", "github:acme/pay");
    const { section, gaps } = importsSection(at(2), b(), "acme/pay");
    expect(section.status === "searched" && [section.total, section.partial]).toEqual([2, true]);
    expect(gaps.map((g) => [g.code, g.count])).toEqual([["imports_truncated", 2]]);
  });

  test("an overflowing manifest read is marked partial, with a Gap", () => {
    const db = freshDb();
    linkRoot(db, "/src/pay", "github:acme/pay");
    for (let i = 0; i <= DEPS_DECLARED_SCAN_CAP; i++) {
      dependencyItem(db, "/src/pay", `p${String(i).padStart(3, "0")}/package.json`, "lodash");
    }
    const { section, gaps } = importsSection(readers(db), b(), "acme/pay");
    expect(section.status === "searched" && section.declaredInPartial).toBe(true);
    expect(section.status === "searched" && section.declaredIn.length).toBe(DEPS_DECLARED_SCAN_CAP);
    expect(gaps.map((g) => g.code)).toContain("declared_truncated");
  });

  test("gomod and every other ecosystem: no import data, a Gap", () => {
    const db = freshDb();
    for (const ecosystem of ["gomod", "cargo", "maven", null]) {
      const { section, gaps } = importsSection(readers(db), b({ ecosystem }), "acme/pay");
      expect(section).toEqual({ status: "no_import_data" });
      expect(gaps.map((g) => g.code)).toEqual(["imports_no_data"]);
    }
  });
});

describe("§2 fixes and §3 target (U7)", () => {
  const groups = (db: Database) => readers(db).findingGroups();

  test("an open finding at `from` on this repo whose fix is in range is fixed; others not fixed; scope is the repo", () => {
    const db = freshDb();
    finding(db, { id: "1", version: "4.17.20", fix: "4.17.21", severity: "Critical" });
    finding(db, { id: "2", version: "4.17.20", fix: "5.0.0" });
    finding(db, { id: "3", version: "4.17.20" });
    finding(db, { id: "4", version: "4.17.19", fix: "4.17.21" });
    finding(db, { id: "5", version: "4.17.20", fix: "4.17.21", repo: "acme/web" });
    const s = fixesSection(groups(db), b(), "Acme/Pay");
    expect(s.status).toBe("matched");
    if (s.status !== "matched") return;
    expect(s.fixed.map((f) => [f.advisoryIds, f.severity])).toEqual([[["CVE-2026-1"], "critical"]]);
    expect(s.notFixed.map((f) => f.advisoryIds[0]).sort()).toEqual(["CVE-2026-2", "CVE-2026-3"]);
    expect(s.notComparable).toBe(0);
  });

  test("a Trivy-style comma list counts as fixed when any listed version is in range", () => {
    const db = freshDb();
    finding(db, { id: "1", version: "4.17.20", fix: "3.9.0, 4.17.21" });
    const s = fixesSection(groups(db), b(), "acme/pay");
    expect(s.status === "matched" && s.fixed.length).toBe(1);
  });

  test("versions that cannot be compared are counted, never fixed or unfixed", () => {
    const db = freshDb();
    finding(db, { id: "1", version: ">=4.0.0 <4.17.21", fix: "4.17.21" });
    finding(db, { id: "2", version: "4.17.20", fix: "not-a-version" });
    const s = fixesSection(groups(db), b(), "acme/pay");
    expect(s).toEqual({
      status: "matched",
      fixed: [],
      notFixed: [],
      notComparable: 2,
      fromComparable: true,
      complete: false,
    });
  });

  test("a null ecosystem or a null `from` is not matched (a Gap), never 'fixes nothing'", () => {
    const db = freshDb();
    finding(db, { id: "1", version: "4.17.20", fix: "4.17.21" });
    expect(fixesSection(groups(db), b({ ecosystem: null }), "acme/pay")).toEqual({
      status: "not_matched",
      why: "ecosystem_unknown",
    });
    expect(fixesSection(groups(db), b({ from: null }), "acme/pay")).toEqual({
      status: "not_matched",
      why: "from_unknown",
    });
    expect(targetSection(groups(db), b({ ecosystem: null }))).toEqual({
      status: "not_matched",
      why: "ecosystem_unknown",
    });
  });

  test("§3: findings at `to` in any repo; none is 'no finding indexed', not clean", () => {
    const db = freshDb();
    finding(db, { id: "1", version: "4.17.21", repo: "other/repo" });
    finding(db, { id: "2", version: "4.17.20" });
    finding(db, { id: "3", version: "4.17.21", pkg: "lodash-es" });
    const s = targetSection(groups(db), b());
    expect(s.status === "matched" && s.findings.map((f) => f.repoUrn)).toEqual([
      "github:other/repo",
    ]);
    const none = targetSection(groups(db), b({ to: "4.17.22" }));
    expect(none).toEqual({
      status: "matched",
      findings: [],
      notComparable: 0,
      toComparable: true,
      complete: true,
    });
  });

  test("pip findings match through the normalized package key", () => {
    const db = freshDb();
    finding(db, { id: "1", eco: "pip", pkg: "Typing_Extensions", version: "4.0.0", fix: "4.1.0" });
    const s = fixesSection(
      groups(db),
      b({ ecosystem: "pip", package: "typing-extensions", from: "4.0", to: "4.1.0" }),
      "acme/pay",
    );
    expect(s.status === "matched" && s.fixed.length).toBe(1);
  });
});
