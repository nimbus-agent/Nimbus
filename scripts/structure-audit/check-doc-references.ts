#!/usr/bin/env bun

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Glob } from "bun";
import {
  extractMarkdownLinks,
  type Issue,
  looksLikePathTarget,
  offsetToLine,
  type Reference,
  resolveMarkdownTarget,
  sectionIssues,
  sectionReferences,
  splitTargetParts,
} from "./doc-links.ts";
import { REPO_ROOT } from "./lib.ts";

type Mode = "check" | "report";

const KNOWN_EXTENSIONS = new Set([
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".json",
  ".jsonc",
  ".md",
  ".toml",
  ".yml",
  ".yaml",
  ".rs",
  ".sh",
  ".ps1",
  ".py",
  ".sql",
  ".css",
  ".html",
  ".lock",
  ".properties",
  ".env",
  ".cfg",
  ".ini",
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".svg",
  ".webp",
  ".pdf",
  ".txt",
]);

const REPO_ROOT_ENTRIES = new Set([
  "packages",
  "docs",
  "scripts",
  ".github",
  ".claude",
  "package.json",
  "bun.lock",
  "tsconfig.json",
  "biome.json",
  "sonar-project.properties",
  ".dependency-cruiser.cjs",
  ".gitleaksignore",
  "CLAUDE.md",
  "GEMINI.md",
  "LICENSE",
]);

const DOCS_FILES = [
  "CLAUDE.md",
  "GEMINI.md",
  "docs/architecture.md",
  "docs/infrastructure-roadmap.md",
  "docs/SECURITY.md",
  "docs/SECURITY-INVARIANTS.md",
  "docs/security-hardening.md",
  "docs/sonar-local.md",
  "docs/cli-reference.md",
  "docs/CONTRIBUTING.md",
  "docs/CODE_OF_CONDUCT.md",
  "docs/README.md",
  "docs/install-macos-unsigned.md",
  "docs/install-windows-unsigned.md",
  "docs/verify-release-integrity.md",
  "docs/license-policy.md",
];

/**
 * Globbed doc sources, in ADDITION to the explicit list above.
 *
 * These live under a dot-directory, and `Bun.Glob.scan` skips dot-directories
 * unless `dot: true` is passed — so for as long as this glob has existed it
 * matched ZERO files and every skill went unchecked. Measured:
 * `new Glob(".claude/commands/*.md").scanSync({cwd})` yields 0, the same call
 * with `{dot: true}` yields 21. The gate reported "all resolve" across 16 docs
 * — the hardcoded list — while the 21 files it was added to cover were never
 * opened. See `gatherDocs`, which now passes `dot: true`.
 */
export const DOCS_GLOBS = [".claude/commands/*.md", ".claude/agents/*.md"];

/**
 * The rest of `docs/`, in ADDITION to `DOCS_FILES` above.
 *
 * `DOCS_FILES` is a hand-maintained list of 16 paths, and a doc only joins it
 * when someone remembers to add it — so `docs/testing.md`, `docs/sandbox.md`,
 * `docs/schema-reference.md`, `docs/internals/**` and ~30 others were never
 * opened by this gate at all. `docs/internals/test-fixtures.md` pointed at
 * `packages/gateway/test/unit/engine/`, a directory that does not exist,
 * for as long as nobody read it.
 *
 * Kept separate from `DOCS_GLOBS` because that constant carries its own
 * regression test asserting every pattern is a dot-directory (the `dot: true`
 * defect); folding a `docs/` pattern in would make those assertions false for
 * an unrelated reason.
 */
export const DOCS_TREE_GLOBS = ["docs/**/*.md"];

/**
 * Pages of the documentation site. Its build checks the links between them and lychee reads only `.md` files, so nothing
 * looked at their `OWN_FILE_URL` links; those are the only ones read here.
 */
export const SITE_GLOBS = ["packages/docs/src/content/docs/**/*.mdx"];

/** A dated record keeps the links it was written with: neither its paths nor its sections are checked. */
const DATED_RECORDS = ["docs/CHANGELOG.md", "docs/changelog.d/"];

/**
 * Paths under `DOCS_TREE_GLOBS` this gate does NOT open, each for a reason that
 * is about the document's job, not about it being inconvenient. A file is
 * skipped when its path references are legitimately expected not to resolve
 * against the CURRENT tree:
 *
 * - `docs/CHANGELOG.md` — a dated record. Every path in it was true on the day
 *   it was written; `packages/mcp-launcher` really did exist before the
 *   satellite extraction, and rewriting history to keep a link-checker happy
 *   would be the actual error. (`docs/superpowers/` sat here for the same
 *   reason until 2026-09-11, when the delivered plans and specs were pruned
 *   from HEAD; the prefix is gone rather than left behind naming nothing.)
 * - `docs/changelog.d/` — entries waiting to move into `docs/CHANGELOG.md`, so the same applies.
 * - `docs/roadmap.md` and its pages — forward-looking. Naming `docs/compliance/samples/` in an
 *   acceptance criterion for unbuilt work is the criterion doing its job.
 * - `docs/ci-secrets.md` — its workflow paths are inside the upstream
 *   `microsoft/winget-pkgs` repository, not this one.
 * - `docs/structure-audit/baseline.md` — cites generated audit artifacts
 *   (`file-loc.json`, `knip-report.json`, …) that are produced on demand and
 *   deliberately not committed.
 *
 * Everything else in `docs/` describes the tree as it is now and is gated. The links to SECTIONS are checked in all of them
 * but the dated record: a heading that is not there is a mistake in a forward-looking document too.
 */
export const DOCS_EXCLUDED_PREFIXES = [
  ...DATED_RECORDS,
  "docs/roadmap.md",
  "docs/roadmap/",
  "docs/ci-secrets.md",
  "docs/structure-audit/baseline.md",
];

function isUnder(rel: string, prefixes: readonly string[]): boolean {
  return prefixes.some((p) => (p.endsWith("/") ? rel.startsWith(p) : rel === p));
}

/** True when `rel` is inside the stated-reason exclusion set above. */
export function isExcludedDoc(rel: string): boolean {
  return isUnder(rel, DOCS_EXCLUDED_PREFIXES);
}

function getExtension(s: string): string {
  const dot = s.lastIndexOf(".");
  if (dot < 0) return "";
  return s.slice(dot).toLowerCase();
}

function* extractBacktickPaths(text: string): Generator<{ raw: string; offset: number }> {
  const re = /`([^`\n]+)`/g;
  for (const m of text.matchAll(re)) {
    const inner = m[1];
    if (inner === undefined || m.index === undefined) continue;
    if (!looksLikePathTarget(inner)) continue;
    const { path } = splitTargetParts(inner);
    if (!path) continue;
    const firstSeg = path.split("/")[0] ?? "";
    if (!REPO_ROOT_ENTRIES.has(firstSeg)) continue;
    const ext = getExtension(path);
    const isKnownFile = KNOWN_EXTENSIONS.has(ext);
    const isDirPath = path.includes("/") && ext === "";
    if (!isKnownFile && !isDirPath) continue;
    yield { raw: inner, offset: m.index + 1 };
  }
}

async function scanDoc(docRel: string): Promise<Reference[]> {
  const abs = join(REPO_ROOT, docRel);
  if (!existsSync(abs)) return [];
  const text = await Bun.file(abs).text();
  const refs: Reference[] = [];

  for (const { raw, offset } of extractMarkdownLinks(text)) {
    const target = resolveMarkdownTarget(raw, docRel);
    if (target === null) continue;
    const { lineHint } = splitTargetParts(raw);
    refs.push({
      source: docRel,
      sourceLine: offsetToLine(text, offset),
      raw,
      target,
      ...(lineHint !== undefined ? { lineHint } : {}),
    });
  }

  for (const { raw, offset } of extractBacktickPaths(text)) {
    const { path, lineHint } = splitTargetParts(raw);
    if (!path) continue;
    refs.push({
      source: docRel,
      sourceLine: offsetToLine(text, offset),
      raw,
      target: path,
      ...(lineHint !== undefined ? { lineHint } : {}),
    });
  }

  return refs;
}

async function lineCount(absPath: string): Promise<number> {
  const text = await Bun.file(absPath).text();
  return text.split("\n").length;
}

const RUNTIME_PATH_FRAGMENTS = ["/dist", "/build", "/node_modules", "/coverage", "/.astro"];

function isRuntimeArtifactPath(target: string): boolean {
  const slashed = `/${target}`;
  for (const frag of RUNTIME_PATH_FRAGMENTS) {
    if (slashed.includes(frag)) return true;
  }
  return false;
}

async function validate(refs: readonly Reference[]): Promise<Issue[]> {
  const issues: Issue[] = [];
  const lineCache = new Map<string, number>();
  for (const ref of refs) {
    if (isRuntimeArtifactPath(ref.target)) continue;
    const abs = join(REPO_ROOT, ref.target);
    if (!existsSync(abs)) {
      issues.push({ ref, reason: "file does not exist" });
      continue;
    }
    if (ref.lineHint === undefined) continue;
    let lc = lineCache.get(abs);
    if (lc === undefined) {
      lc = await lineCount(abs);
      lineCache.set(abs, lc);
    }
    if (ref.lineHint < 1 || ref.lineHint > lc) {
      issues.push({
        ref,
        reason: `line ${ref.lineHint} out of range (file has ${lc} lines)`,
      });
    }
  }
  return issues;
}

function parseArgs(argv: readonly string[]): { mode: Mode } {
  let mode: Mode = "check";
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--check") mode = "check";
    else if (a === "--report") mode = "report";
    else {
      console.error(`unknown arg: ${a}`);
      process.exit(2);
    }
  }
  return { mode };
}

async function gatherDocs(): Promise<string[]> {
  const docs: string[] = [];
  for (const d of DOCS_FILES) {
    if (existsSync(join(REPO_ROOT, d))) docs.push(d);
  }
  for (const pattern of DOCS_GLOBS) {
    // `dot: true` is load-bearing: every DOCS_GLOBS pattern is under `.claude/`,
    // and without it Glob.scan silently matches nothing.
    for await (const rel of new Glob(pattern).scan({ cwd: REPO_ROOT, dot: true })) {
      docs.push(rel.replaceAll("\\", "/"));
    }
  }
  const seen = new Set(docs);
  for (const pattern of DOCS_TREE_GLOBS) {
    for await (const raw of new Glob(pattern).scan({ cwd: REPO_ROOT })) {
      const rel = raw.replaceAll("\\", "/");
      if (isExcludedDoc(rel) || seen.has(rel)) continue;
      seen.add(rel);
      docs.push(rel);
    }
  }
  return docs;
}

/** Every document whose links to sections are checked: the ones above, the ones left out for their paths, the site. */
export function gatherSectionDocs(docs: readonly string[]): string[] {
  const all = new Set(docs);
  for (const pattern of [...DOCS_TREE_GLOBS, ...SITE_GLOBS]) {
    for (const raw of new Glob(pattern).scanSync({ cwd: REPO_ROOT })) {
      const rel = raw.replaceAll("\\", "/");
      if (!isUnder(rel, DATED_RECORDS)) all.add(rel);
    }
  }
  return [...all];
}

function readRepoFile(rel: string): string | undefined {
  const abs = join(REPO_ROOT, rel);
  return existsSync(abs) ? readFileSync(abs, "utf8") : undefined;
}

async function run(): Promise<void> {
  const { mode } = parseArgs(Bun.argv);
  const docs = await gatherDocs();
  const allRefs: Reference[] = [];
  for (const doc of docs) {
    const refs = await scanDoc(doc);
    allRefs.push(...refs);
  }
  const sectionRefs = gatherSectionDocs(docs).flatMap((d) =>
    sectionReferences(readRepoFile(d) ?? "", d),
  );
  const issues = [...(await validate(allRefs)), ...sectionIssues(sectionRefs, readRepoFile)];

  if (mode === "report") {
    console.log(
      `Scanned ${docs.length} docs, ${allRefs.length} refs, ${sectionRefs.length} links to sections`,
    );
    for (const issue of issues) {
      console.log(
        `BROKEN  ${issue.ref.source}:${issue.ref.sourceLine}  → \`${issue.ref.raw}\`  (${issue.reason})`,
      );
    }
    console.log(`${issues.length} broken refs`);
    process.exit(issues.length === 0 ? 0 : 1);
  }

  if (issues.length === 0) {
    console.log(
      `Doc-reference check: ${allRefs.length} refs across ${docs.length} docs and ${sectionRefs.length} links to sections — all resolve.`,
    );
    return;
  }
  for (const issue of issues) {
    console.error(
      `::error file=${issue.ref.source},line=${issue.ref.sourceLine}::broken doc reference \`${issue.ref.raw}\`: ${issue.reason}`,
    );
  }
  console.error(`\n${issues.length} broken doc references across ${docs.length} docs.`);
  process.exit(1);
}

// Guarded so the module can be imported by tests. Without it, `import` runs the
// whole audit as a side effect — and `run()` calls `process.exit(1)` on a broken
// reference, which would kill the importing test process. `bun run audit:doc-refs`
// still executes it: `import.meta.main` is true when the file is the entry point.
if (import.meta.main) await run();
