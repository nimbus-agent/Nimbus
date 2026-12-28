/** Reads files of the audited repository by their repo-relative paths. */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export function read(repoRoot: string, rel: string): string {
  return readFileSync(join(repoRoot, rel), "utf8");
}

/**
 * Read every path, or return undefined if ANY is absent.
 *
 * The derived checks below compare a doc against code, so they are meaningless unless both sides
 * are present — and this module's own unit tests build minimal fixture repos containing only the
 * status surfaces. Returning undefined lets a derived check opt out on such a tree instead of
 * throwing ENOENT and taking the ceiling checks down with it. The real repo has every file, and
 * `audit:doc-refs` independently fails if a cited path stops existing, so opting out here cannot
 * silently disable the check in production.
 */
export function readAll(repoRoot: string, rels: readonly string[]): string[] | undefined {
  const out: string[] = [];
  for (const rel of rels) {
    if (!existsSync(join(repoRoot, rel))) return undefined;
    out.push(read(repoRoot, rel));
  }
  return out;
}
