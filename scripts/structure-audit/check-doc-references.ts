#!/usr/bin/env bun

import { existsSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { Glob } from "bun";
import { REPO_ROOT } from "./lib.ts";

type Mode = "check" | "report";

type Reference = {
  source: string;
  sourceLine: number;
  raw: string;
  target: string;
  lineHint?: number;
};

type Issue = {
  ref: Reference;
  reason: string;
};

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

const PATH_REJECT_CHARS = ["<", ">", "*", "?", "{", "}", "[", "]", "$", "(", ")", "|", " "];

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
 * - `docs/roadmap.md` — forward-looking. Naming `docs/compliance/samples/` in an
 *   acceptance criterion for unbuilt work is the criterion doing its job.
 * - `docs/ci-secrets.md` — its workflow paths are inside the upstream
 *   `microsoft/winget-pkgs` repository, not this one.
 * - `docs/structure-audit/baseline.md` — cites generated audit artifacts
 *   (`file-loc.json`, `knip-report.json`, …) that are produced on demand and
 *   deliberately not committed.
 *
 * Everything else in `docs/` describes the tree as it is now and is gated.
 */
export const DOCS_EXCLUDED_PREFIXES = [
  "docs/CHANGELOG.md",
  "docs/changelog.d/",
  "docs/roadmap.md",
  "docs/ci-secrets.md",
  "docs/structure-audit/baseline.md",
];

/** True when `rel` is inside the stated-reason exclusion set above. */
export function isExcludedDoc(rel: string): boolean {
  return DOCS_EXCLUDED_PREFIXES.some((p) => (p.endsWith("/") ? rel.startsWith(p) : rel === p));
}

function hasRejectChar(s: string): boolean {
  for (const ch of PATH_REJECT_CHARS) if (s.includes(ch)) return true;
  return false;
}

function getExtension(s: string): string {
  const dot = s.lastIndexOf(".");
  if (dot < 0) return "";
  return s.slice(dot).toLowerCase();
}

function looksLikePathTarget(s: string): boolean {
  if (!s) return false;
  if (s.startsWith("http://") || s.startsWith("https://")) return false;
  if (s.startsWith("mailto:")) return false;
  if (s.startsWith("#")) return false;
  if (s.startsWith("@")) return false;
  if (s.startsWith("~")) return false;
  if (hasRejectChar(s)) return false;
  return true;
}

function splitTargetParts(raw: string): { path: string; lineHint?: number } {
  const anchorIx = raw.indexOf("#");
  const noAnchor = anchorIx >= 0 ? raw.slice(0, anchorIx) : raw;
  const m = /^(.*?):(\d+)$/.exec(noAnchor);
  if (m) return { path: m[1] ?? "", lineHint: Number(m[2]) };
  return { path: noAnchor };
}

function offsetToLine(text: string, offset: number): number {
  let line = 1;
  for (let i = 0; i < offset && i < text.length; i++) {
    if (text[i] === "\n") line += 1;
  }
  return line;
}

/**
 * Blank the CONTENTS of inline code spans, preserving length (and therefore
 * every byte offset, which the line reporter depends on).
 *
 * A doc that documents link syntax writes it in backticks — this gate's own
 * entry in `nimbus-file-map.md` describes itself as catching "broken
 * `[text](path)` and backtick path refs". Read literally, that is a link to a
 * file named `path`, and the gate reported it as broken. Quoted syntax is not
 * a reference.
 *
 * Only the markdown-LINK pass masks: `extractBacktickPaths` deliberately reads
 * inside backticks, since a backticked path IS a reference there.
 */
export function maskInlineCode(text: string): string {
  return text.replace(/`([^`\n]*)`/g, (whole) => " ".repeat(whole.length));
}

export function* extractMarkdownLinks(text: string): Generator<{ raw: string; offset: number }> {
  const re = /\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
  const masked = maskInlineCode(text);
  for (const m of masked.matchAll(re)) {
    if (m[1] !== undefined && m.index !== undefined) {
      yield { raw: m[1], offset: m.index };
    }
  }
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

function resolveMarkdownTarget(rawTarget: string, sourceDoc: string): string | null {
  const { path } = splitTargetParts(rawTarget);
  if (!path) return null;
  if (!looksLikePathTarget(path)) return null;
  if (isAbsolute(path)) return null;
  const docDir = dirname(sourceDoc);
  const resolved = resolve(REPO_ROOT, docDir, path);
  const rel = relative(REPO_ROOT, resolved).replaceAll("\\", "/");
  if (rel.startsWith("..") || rel.startsWith("/")) return null;
  return rel;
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

async function run(): Promise<void> {
  const { mode } = parseArgs(Bun.argv);
  const docs = await gatherDocs();
  const allRefs: Reference[] = [];
  for (const doc of docs) {
    const refs = await scanDoc(doc);
    allRefs.push(...refs);
  }
  const issues = await validate(allRefs);

  if (mode === "report") {
    console.log(`Scanned ${docs.length} docs, ${allRefs.length} refs`);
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
      `Doc-reference check: ${allRefs.length} refs across ${docs.length} docs — all resolve.`,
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
