// Phase 12 slice 3 (T6): which repositories a Trivy pass scans, and the forge URN of each.
// Roots are `mergeRoots([[filesystem.roots]], registered roots)`, as filesystem v2 reads them. Each
// root is itself a repository (when it holds `.git`) or is walked to depth 3 for repositories, never
// following a link, skipping dependency/build directories and the root's own `exclude`, and never
// descending into a repository (Trivy scans a repository's whole tree, so a nested one would be
// reported twice). The paths are sorted by code unit BEFORE the caps, so the same tree always yields
// the same capped set. The facts the pass needs before it may delete a vanished repository's findings
// (a cap hit, a missing root, an unreadable directory) are counted here.
import { type Dirent, existsSync, lstatSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import type { NimbusFilesystemRootToml } from "../../config/filesystem-toml.ts";
import { mergeRoots } from "../../index/registered-roots-store.ts";
import {
  compareCodeUnits,
  parseForgeRepoUrn,
  repoUrnFromUrl,
} from "../../security/findings/normalize.ts";

export const TRIVY_MAX_REPOS_PER_ROOT = 50;
export const TRIVY_MAX_REPOS = 200;
/** Directories below a root that are checked for `.git` (the root is depth 0). */
export const TRIVY_WALK_DEPTH = 3;
/** A bound on the directories one root's walk lists. */
export const TRIVY_MAX_WALKED_DIRS = 5_000;
const ALWAYS_SKIPPED: ReadonlySet<string> = new Set([
  "node_modules",
  ".git",
  "vendor",
  "dist",
  "build",
]);

export interface TrivyRootInputs {
  readonly toml: readonly NimbusFilesystemRootToml[];
  readonly registered: readonly NimbusFilesystemRootToml[];
}

export interface TrivyDiscovery {
  /** Absolute repository paths, code-unit sorted, after both caps. */
  readonly repos: readonly string[];
  /** A fixed reason when a cap cut the set short. */
  readonly truncated: string | undefined;
  /** Configured or registered roots whose folder does not exist (an unmounted disk, say). */
  readonly missingRoots: number;
  /** Directories the walk could not list. */
  readonly readErrors: number;
}

export interface TrivyDiscoveryOptions {
  /** Test seam; production lists with `readdirSync(dir, { withFileTypes: true })`. */
  readonly readDir?: (dir: string) => Dirent[];
  readonly maxWalkedDirs?: number;
}

const REPO_CAP = "repository cap";
const WALK_CAP = "directory walk cap";

function isRepository(dir: string): boolean {
  try {
    const s = lstatSync(join(dir, ".git"));
    return s.isDirectory() || s.isFile();
  } catch {
    return false;
  }
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

interface RootWalk {
  readonly found: string[];
  readErrors: number;
  listed: number;
  walkCapHit: boolean;
}

function walkRoot(
  root: NimbusFilesystemRootToml,
  readDir: (dir: string) => Dirent[],
  maxWalkedDirs: number,
): RootWalk {
  const state: RootWalk = { found: [], readErrors: 0, listed: 0, walkCapHit: false };
  const skipped = new Set([...ALWAYS_SKIPPED, ...root.exclude]);
  const visit = (dir: string, depth: number): void => {
    if (isRepository(dir)) {
      state.found.push(dir);
      return;
    }
    if (depth >= TRIVY_WALK_DEPTH || state.walkCapHit) return;
    if (state.listed >= maxWalkedDirs) {
      state.walkCapHit = true;
      return;
    }
    state.listed += 1;
    let entries: Dirent[];
    try {
      entries = readDir(dir);
    } catch {
      state.readErrors += 1;
      return;
    }
    // `Dirent.isDirectory()` is false for a symlink or junction: a link is never followed.
    for (const ent of entries) {
      const name = String(ent.name);
      if (ent.isDirectory() && !skipped.has(name)) visit(join(dir, name), depth + 1);
    }
  };
  if (isDirectory(root.path)) visit(root.path, 0);
  return state;
}

/** Sorts by code unit and keeps the first `cap`; reports whether anything was cut. */
function sortAndCap(paths: Iterable<string>, cap: number): { kept: string[]; cut: boolean } {
  const sorted = [...paths].sort(compareCodeUnits);
  return { kept: sorted.slice(0, cap), cut: sorted.length > cap };
}

function countMissing(inputs: TrivyRootInputs): number {
  let missing = 0;
  for (const r of [...inputs.toml, ...inputs.registered]) {
    if (!existsSync(r.path)) missing += 1;
  }
  return missing;
}

export function discoverTrivyRepos(
  inputs: TrivyRootInputs,
  options: TrivyDiscoveryOptions = {},
): TrivyDiscovery {
  const readDir = options.readDir ?? ((dir: string) => readdirSync(dir, { withFileTypes: true }));
  const maxWalkedDirs = options.maxWalkedDirs ?? TRIVY_MAX_WALKED_DIRS;
  const all = new Set<string>();
  let readErrors = 0;
  let truncated: string | undefined;
  for (const root of mergeRoots(inputs.toml, inputs.registered)) {
    const walk = walkRoot(root, readDir, maxWalkedDirs);
    readErrors += walk.readErrors;
    if (walk.walkCapHit) truncated ??= WALK_CAP;
    const perRoot = sortAndCap(walk.found, TRIVY_MAX_REPOS_PER_ROOT);
    if (perRoot.cut) truncated ??= REPO_CAP;
    for (const repo of perRoot.kept) all.add(repo);
  }
  const overall = sortAndCap(all, TRIVY_MAX_REPOS);
  if (overall.cut) truncated ??= REPO_CAP;
  return {
    repos: overall.kept,
    truncated,
    missingRoots: countMissing(inputs),
    readErrors,
  };
}

/**
 * The checked forge URN of a repository's remote, or null (no remote, an ambiguous remote set, a
 * non-forge host). The remote URL can carry a token: it goes straight into `repoUrnFromUrl` and is
 * dropped here, never logged, returned or stored.
 */
export async function trivyRepoUrn(
  repo: string,
  remoteUrl: (repo: string) => Promise<string | null>,
): Promise<string | null> {
  let urn: string | null;
  try {
    urn = repoUrnFromUrl(await remoteUrl(repo));
  } catch {
    return null;
  }
  return urn === null ? null : parseForgeRepoUrn(urn);
}
