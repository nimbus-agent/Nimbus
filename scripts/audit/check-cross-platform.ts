#!/usr/bin/env bun
/**
 * Narrow cross-platform audit with two rules.
 *
 * 1. In production code under a package's `src`: `maxRetries`. Bun ignores it (and `retryDelay`) in
 * `rmSync` and `fs/promises` `rm`, so a remove that Windows refuses fails at once. Use
 * `rm-dir-with-retry.ts` (the gateway's in `util/`, the CLI's in `lib/`).
 *
 * 2. **Windows-separator** path literals (backslash / drive-letter / UNC) inside test assertions. A Windows path
 * hardcoded in a test is the canonical "passes on my Windows machine, fails on
 * the Ubuntu PR gate" footgun — build paths with path.join()/os.tmpdir() instead.
 *
 * SCOPE — Windows separators only, on purpose. POSIX forward-slash absolute
 * strings (`/tmp/...`, `/home/...`) are intentionally NOT flagged: in this
 * codebase they are overwhelmingly legitimate *data values* (socket-path
 * fixtures, env-var pass-throughs like KUBECONFIG/PATH, HTTP/API URL routes,
 * router routes) that a regex provably cannot distinguish from a constructed
 * path — an empirical first pass produced 52 false positives and 0 real bugs.
 * Backslash separators have no such collision (they never appear in URLs/routes/
 * POSIX fixtures), so this scope is high-precision. Detecting POSIX-absolute
 * hardcoding reliably needs data-flow analysis — that is the AST v2 escalation.
 *
 * Suppress a genuinely-intentional line with `// cross-platform-ok`.
 */
import { readFileSync } from "node:fs";
import { Glob } from "bun";
import { REPO_ROOT, stripComments } from "../structure-audit/lib.ts";

export interface CrossPlatformIssue {
  readonly file: string;
  readonly line: number;
  readonly text: string;
}

const ASSERTION_RE = /\.(toBe|toEqual|toStrictEqual|toContain)\(\s*(['"`])((?:\\.|(?!\2).)*)\2/g;

function looksLikeWindowsPath(literal: string): boolean {
  if (!literal.includes("\\\\")) return false;
  if (/^[A-Za-z]:\\\\/.test(literal)) return true;
  if (literal.startsWith(String.raw`\\\\`)) return true;
  if (/^\.\.?\\\\/.test(literal)) return true;
  if (/\\\\[\w.-]+\.[A-Za-z0-9]{1,6}$/.test(literal)) return true;
  return false;
}

export function findCrossPlatformIssues(source: string, file: string): CrossPlatformIssue[] {
  const issues: CrossPlatformIssue[] = [];
  const lines = source.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (line.includes("// cross-platform-ok")) continue;
    ASSERTION_RE.lastIndex = 0;
    for (const m of line.matchAll(ASSERTION_RE)) {
      const literal = m[3] ?? "";
      if (looksLikeWindowsPath(literal)) {
        issues.push({ file, line: i + 1, text: literal });
      }
    }
  }
  return issues;
}

const TEST_SUPPORT_RE = /\.(test|spec|test-helpers)\.|(^|\/)(testing|__fixtures__)\//;

export function isProductionSource(file: string): boolean {
  return !TEST_SUPPORT_RE.test(file);
}

export function findIgnoredRmRetryIssues(source: string, file: string): CrossPlatformIssue[] {
  const lines = source.split("\n");
  const issues: CrossPlatformIssue[] = [];
  // `stripComments` keeps every newline, so an index is the same line in both.
  for (const [i, code] of stripComments(source).split("\n").entries()) {
    const line = lines[i] ?? "";
    if (/\bmaxRetries\b/.test(code) && !line.includes("// cross-platform-ok")) {
      issues.push({ file, line: i + 1, text: line.trim() });
    }
  }
  return issues;
}

async function scan(
  pattern: string,
  find: (source: string, file: string) => CrossPlatformIssue[],
  include: (file: string) => boolean = () => true,
): Promise<CrossPlatformIssue[]> {
  const found: CrossPlatformIssue[] = [];
  for await (const rel of new Glob(pattern).scan({ cwd: REPO_ROOT })) {
    const file = rel.replaceAll("\\", "/");
    if (file.includes("/node_modules/") || !include(file)) continue;
    found.push(...find(readFileSync(`${REPO_ROOT}/${rel}`, "utf8"), file));
  }
  return found;
}

async function main(): Promise<void> {
  const paths = await scan("packages/**/*.test.{ts,tsx}", findCrossPlatformIssues);
  const retries = await scan(
    "packages/*/src/**/*.{ts,tsx}",
    findIgnoredRmRetryIssues,
    isProductionSource,
  );
  if (paths.length === 0 && retries.length === 0) {
    console.log(
      "cross-platform audit: no hardcoded Windows-separator path assertions in test files, no ignored rm retry options.",
    );
    return;
  }
  for (const i of paths) {
    console.error(
      `::error file=${i.file},line=${i.line}::hardcoded Windows path separator in assertion: "${i.text}" — use path.join()/os.tmpdir(), or add \`// cross-platform-ok\` if intentional`,
    );
  }
  for (const i of retries) {
    console.error(
      `::error file=${i.file},line=${i.line}::Bun ignores maxRetries: "${i.text}" — use rmDirWithRetry (rm-dir-with-retry.ts), or add \`// cross-platform-ok\` if intentional`,
    );
  }
  console.error(`\n${paths.length + retries.length} cross-platform issue(s).`);
  process.exit(1);
}

if (import.meta.main) await main();
