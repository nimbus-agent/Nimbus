import { describe, expect, test } from "bun:test";
import { Glob } from "bun";
import {
  DOCS_EXCLUDED_PREFIXES,
  DOCS_GLOBS,
  DOCS_TREE_GLOBS,
  gatherSectionDocs,
  isExcludedDoc,
} from "./check-doc-references.ts";

const REPO_ROOT = new URL("../..", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");

/**
 * The bug this file exists for: every `DOCS_GLOBS` pattern lives under
 * `.claude/`, and `Bun.Glob.scan` skips dot-directories unless `dot: true` is
 * passed. The glob was declared, matched nothing, and the gate reported "all
 * resolve" over only its hardcoded list — so 21 skill files went unchecked for
 * as long as the glob existed.
 */
describe("DOCS_GLOBS — dot-directory scanning", () => {
  test("every glob targets a dot-directory, which is why dot:true is required", () => {
    expect(DOCS_GLOBS.length).toBeGreaterThan(0);
    for (const pattern of DOCS_GLOBS) expect(pattern.startsWith(".")).toBe(true);
  });

  test("a dot:true scan finds every file a default scan does — the gate never depends on the runtime's dot default", () => {
    // The original defect: on Bun 1.3 a default scan of an explicit `.claude/...` pattern matched
    // NOTHING, so the gate silently read zero files. Bun 1.4 matches those (the pattern names the
    // dot segment), so asserting "default finds nothing" now fails for a reason unrelated to the
    // gate. What the gate needs is that its own `dot: true` scan never sees LESS than a default
    // scan, whichever behaviour the runtime has.
    for (const pattern of DOCS_GLOBS) {
      const withDot = new Set(new Glob(pattern).scanSync({ cwd: REPO_ROOT, dot: true }));
      // Without this, two empty scans would satisfy the subset check vacuously.
      expect(withDot.size).toBeGreaterThan(0);
      for (const hit of new Glob(pattern).scanSync({ cwd: REPO_ROOT })) {
        expect(withDot.has(hit)).toBe(true);
      }
    }
  });

  test("scanning WITH dot:true finds the skill files", () => {
    let total = 0;
    for (const pattern of DOCS_GLOBS) {
      total += [...new Glob(pattern).scanSync({ cwd: REPO_ROOT, dot: true })].length;
    }
    // Deliberately a floor, not an equality: skills get added and removed, and a
    // brittle count would fail for the wrong reason. Zero is the failure mode
    // that matters.
    expect(total).toBeGreaterThan(10);
  });
});

/**
 * `DOCS_FILES` was a hand-maintained list of 16 paths, so ~40 files under
 * `docs/` were never opened by this gate — long enough for
 * `docs/internals/test-fixtures.md` to point at a directory that does not
 * exist. `DOCS_TREE_GLOBS` closes that; `DOCS_EXCLUDED_PREFIXES` is the small,
 * reasoned set that stays out.
 */
describe("DOCS_TREE_GLOBS — the rest of docs/", () => {
  test("scans the docs tree, which is NOT a dot-directory", () => {
    expect(DOCS_TREE_GLOBS.length).toBeGreaterThan(0);
    for (const pattern of DOCS_TREE_GLOBS) expect(pattern.startsWith("docs/")).toBe(true);
  });

  test("finds substantially more than the 16 hand-listed docs", () => {
    // A floor, not an equality: docs come and go. The failure mode that
    // matters is the glob silently matching nothing, as DOCS_GLOBS once did.
    let total = 0;
    for (const pattern of DOCS_TREE_GLOBS) {
      total += [...new Glob(pattern).scanSync({ cwd: REPO_ROOT })].length;
    }
    expect(total).toBeGreaterThan(40);
  });

  test("excludes exactly the reasoned set, by exact path or directory prefix", () => {
    expect(isExcludedDoc("docs/CHANGELOG.md")).toBe(true);
    expect(isExcludedDoc("docs/roadmap.md")).toBe(true);
    expect(isExcludedDoc("docs/roadmap/phase-12-security-engineering.md")).toBe(true);
    expect(isExcludedDoc("docs/structure-audit/baseline.md")).toBe(true);
    // The delivered plans and specs were pruned from HEAD on 2026-09-11, and the exclusion went
    // with them: a prefix naming a directory that does not exist silences nothing and misleads
    // the next reader about what this gate covers.
    expect(isExcludedDoc("docs/superpowers/plans/anything.md")).toBe(false);
    // Not excluded: a sibling of an excluded file must not be swept in with it.
    expect(isExcludedDoc("docs/structure-audit/sonarqube-rule-tuning.md")).toBe(false);
    expect(isExcludedDoc("docs/testing.md")).toBe(false);
    expect(isExcludedDoc("docs/internals/test-fixtures.md")).toBe(false);
  });

  test("an exact-path exclusion does not act as a prefix", () => {
    // "docs/roadmap.md" must not silence a hypothetical "docs/roadmap.md.bak".
    expect(isExcludedDoc("docs/roadmap.md.bak")).toBe(false);
  });

  test("the exclusion set stays small — every entry needs a stated reason", () => {
    expect(DOCS_EXCLUDED_PREFIXES.length).toBeLessThanOrEqual(8);
  });
});

describe("gatherSectionDocs — the documents whose links to sections are checked", () => {
  const docs = gatherSectionDocs([]);

  test("reads the forward-looking documents too: only their paths may name what is not there yet", () => {
    expect(isExcludedDoc("docs/roadmap.md")).toBe(true);
    expect(docs).toContain("docs/roadmap.md");
    expect(docs).toContain("docs/architecture.md");
  });

  test("reads the documentation site", () => {
    expect(docs).toContain("packages/docs/src/content/docs/authors/start.mdx");
  });

  test("leaves the dated record alone", () => {
    expect(docs).not.toContain("docs/CHANGELOG.md");
    expect(docs.filter((d) => d.startsWith("docs/changelog.d/"))).toEqual([]);
  });
});
