// Phase 12 slice 3 (T6): which repositories a Trivy pass scans, and the forge URN of each.
// Roots are `mergeRoots([[filesystem.roots]], registered roots)`, as filesystem v2 reads them. Each
// root is itself a repository (when it holds `.git`) or is walked to depth 3 for repositories, never
// following a link, skipping dependency/build directories and the root's own `exclude`, and never
// descending into a repository (Trivy scans a repository's whole tree, so a nested one would be
// reported twice). The paths are sorted by code unit BEFORE the caps, so the same tree always yields
// the same capped set. One repository reached under two spellings (a symlinked root, a different case
// on Windows or macOS) is scanned once. The facts the pass needs before it may delete a vanished repository's
// findings (a config read error, a cap hit, a missing root, a root that resolved to nothing or found
// no repository, an unreadable directory) are counted here.
import { type Dirent, existsSync, lstatSync, readdirSync, realpathSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  loadNimbusFilesystemRootsChecked,
  type NimbusFilesystemRootToml,
} from "../../config/filesystem-toml.ts";
import { loadRegisteredRootsChecked, mergeRoots } from "../../index/registered-roots-store.ts";
import { parseForgeRepoUrn, repoUrnFromUrl } from "../../security/findings/normalize.ts";
import { codeUnitCompare } from "../../util/code-unit-compare.ts";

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
  /**
   * Set when either root source could not be read (an unreadable config layer, a corrupt
   * `registered-roots.json`): its roots then read as none, which must not look like an emptied list.
   */
  readonly readError?: string;
}

/** The roots as the pass reads them: both sources, with a read error kept apart from "none". */
export function loadTrivyRootInputs(configDir: string): TrivyRootInputs {
  const toml = loadNimbusFilesystemRootsChecked(configDir);
  const registered = loadRegisteredRootsChecked(configDir);
  const readError = toml.error ?? registered.error;
  return {
    toml: toml.roots,
    registered: registered.roots,
    ...(readError === undefined ? {} : { readError }),
  };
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
  /** Roots `mergeRoots` resolved (existing folders, deduplicated). */
  readonly resolvedRoots: number;
  /** Resolved roots in which no repository was found (an empty mount point, say). */
  readonly emptyRoots: readonly string[];
}

export interface TrivyDiscoveryOptions {
  /** Test seam; production lists with `readdirSync(dir, { withFileTypes: true })`. */
  readonly readDir?: (dir: string) => Dirent[];
  /** Test seam for the `.git` probe; production: `lstatSync`. */
  readonly lstat?: (path: string) => GitProbeFacts;
  readonly maxWalkedDirs?: number;
}

interface GitProbeFacts {
  isDirectory(): boolean;
  isFile(): boolean;
}

const REPO_CAP = "repository cap";
const WALK_CAP = "directory walk cap";

/** Only these mean "no `.git` here"; any other probe failure is a read error. */
const ABSENT_CODES: ReadonlySet<string> = new Set(["ENOENT", "ENOTDIR"]);

/**
 * Whether `dir` holds `.git`. A probe that fails for another reason (EACCES, EIO, ...) is `"error"`:
 * an unreadable repository must not read as "no repository", which would let the orphan sweep
 * delete its findings.
 */
function probeRepository(
  dir: string,
  lstat: (path: string) => GitProbeFacts,
): "repo" | "none" | "error" {
  try {
    const s = lstat(join(dir, ".git"));
    return s.isDirectory() || s.isFile() ? "repo" : "none";
  } catch (err) {
    const code = (err as { code?: unknown } | null)?.code;
    return typeof code === "string" && ABSENT_CODES.has(code) ? "none" : "error";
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

interface WalkIo {
  readonly readDir: (dir: string) => Dirent[];
  readonly lstat: (path: string) => GitProbeFacts;
  readonly maxWalkedDirs: number;
}

function walkRoot(root: NimbusFilesystemRootToml, io: WalkIo): RootWalk {
  const { readDir, maxWalkedDirs } = io;
  const state: RootWalk = { found: [], readErrors: 0, listed: 0, walkCapHit: false };
  const skipped = new Set([...ALWAYS_SKIPPED, ...root.exclude]);
  const visit = (dir: string, depth: number): void => {
    const probe = probeRepository(dir, io.lstat);
    if (probe === "error") {
      state.readErrors += 1;
      return;
    }
    if (probe === "repo") {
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
  const sorted = [...paths].sort(codeUnitCompare);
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
  const io: WalkIo = {
    readDir,
    lstat: options.lstat ?? lstatSync,
    maxWalkedDirs: options.maxWalkedDirs ?? TRIVY_MAX_WALKED_DIRS,
  };
  const all: string[] = [];
  const emptyRoots: string[] = [];
  let readErrors = 0;
  let truncated: string | undefined;
  const roots = mergeRoots(inputs.toml, inputs.registered);
  for (const root of roots) {
    const walk = walkRoot(root, io);
    readErrors += walk.readErrors;
    if (walk.walkCapHit) truncated ??= WALK_CAP;
    if (walk.found.length === 0) emptyRoots.push(root.path);
    const perRoot = sortAndCap(walk.found, TRIVY_MAX_REPOS_PER_ROOT);
    if (perRoot.cut) truncated ??= REPO_CAP;
    all.push(...perRoot.kept);
  }
  const overall = sortAndCap(uniqueRepos(all), TRIVY_MAX_REPOS);
  if (overall.cut) truncated ??= REPO_CAP;
  return {
    repos: overall.kept,
    truncated,
    missingRoots: countMissing(inputs),
    readErrors,
    resolvedRoots: roots.length,
    emptyRoots,
  };
}

/**
 * The identity of a repository directory: its NATIVE real path (the on-disk case; the JS
 * `realpathSync` keeps the caller's spelling on a case-insensitive volume), case-folded on Windows
 * and macOS, whose default volumes (NTFS, APFS) fold case.
 */
function repoIdentity(path: string): string {
  let real = path;
  try {
    real = realpathSync.native(path);
  } catch {
    // An unresolvable path keeps its own spelling.
  }
  return CASE_FOLDING_PLATFORMS.has(process.platform) ? real.toLowerCase() : real;
}

const CASE_FOLDING_PLATFORMS: ReadonlySet<NodeJS.Platform> = new Set(["win32", "darwin"]);

/** One spelling per repository: the first in code-unit order. */
function uniqueRepos(paths: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const p of [...paths].sort(codeUnitCompare)) {
    const id = repoIdentity(p);
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(p);
  }
  return out;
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
