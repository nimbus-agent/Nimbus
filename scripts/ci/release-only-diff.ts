#!/usr/bin/env bun
// scripts/ci/release-only-diff.ts — is a release-please PR a version bump and nothing else?
//
// Every merge to `main` makes release-please rewrite its release PR, and every rewrite ran the
// whole PR gate: 137 of the 446 PR runs in the 30 days to 2026-10-16 (31%) were the release PR,
// re-testing code `main`'s own push run had just tested on three OSes. In those 137 runs not one
// red was caused by the release diff — all 8 were flaky tests (6 on the macOS/Windows legs). The
// tag's own Release workflow runs the full Ubuntu suite again before it builds anything.
//
// So `ci.yml` lets a release PR skip the test jobs when, and only when, this says its diff touches
// nothing but release-please's own files, and in those files changes nothing but version strings
// (plus whatever it writes into the changelog). Everything else — any other file, a new, deleted,
// renamed or binary file, any line whose change is more than a version string, an empty diff, an
// unreadable config — is a full run. Fail-safe, not fail-open: an error prints `false`.
//
// The workflow runs THIS FILE AS IT IS ON THE PR's BASE, and reads the config from the base too,
// so the PR being judged cannot edit the judge or widen what counts as release-managed. That is
// why this file imports nothing relative: it is executed from a temporary copy.
//
// Usage: bun release-only-diff.ts <base-sha> <head-sha>
//   prints `release-only=true|false` (a `$GITHUB_OUTPUT` line); the reason goes to stderr.

export interface ManagedFiles {
  /** Files whose changes must be version strings only. */
  readonly versionFiles: ReadonlySet<string>;
  /** Files release-please writes prose into; any change is accepted. */
  readonly changelogs: ReadonlySet<string>;
  /** `type: "json"` extra-files: release-please rewrites only their top-level `"version"` line. */
  readonly jsonVersionFiles?: ReadonlySet<string>;
}

export interface Classification {
  readonly releaseOnly: boolean;
  readonly reason: string;
}

const MANIFEST = ".release-please-manifest.json";
const VERSION = /\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?/g;

/**
 * Which LINES of a release-managed file release-please itself rewrites. Masking version strings
 * alone is not enough: a dependency range in a managed `package.json` is version-shaped too, and
 * `"zod": "^4.6.5"` → `"^4.6.6"` would read as a bump and skip the tests (CodeRabbit on #1677).
 * - a package's `package.json`: its own top-level `"version"` line, and nothing else;
 * - the manifest: `"<package path>": "<version>"` entries;
 * - every `extra-files` entry: lines carrying release-please's `x-release-please-version` marker,
 *   which is exactly the set of lines its generic updater rewrites.
 */
// Bound: this matches a "version" line at ANY nesting depth, because a context-free
// `--unified=0` diff cannot tell depth. Safe today: tauri.conf.json has no other "version" key.
const PACKAGE_VERSION_LINE = /^\s*"version":\s*"[^"]*",?\s*$/;
const MANIFEST_ENTRY_LINE = /^\s*"[^"]*":\s*"[^"]*",?\s*$/;
const VERSION_MARKER = "x-release-please-version";

function releaseOwnsLine(path: string, line: string, managed: ManagedFiles): boolean {
  if (path === MANIFEST) return MANIFEST_ENTRY_LINE.test(line);
  if (
    path === "package.json" ||
    path.endsWith("/package.json") ||
    managed.jsonVersionFiles?.has(path) === true
  ) {
    return PACKAGE_VERSION_LINE.test(line);
  }
  return line.includes(VERSION_MARKER);
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** The files release-please manages, from its config (`.release-please-config.json`). */
export function releaseManagedFiles(config: unknown): ManagedFiles {
  const versionFiles = new Set<string>([MANIFEST]);
  const changelogs = new Set<string>();
  const jsonVersionFiles = new Set<string>();
  const packages = isRecord(config) && isRecord(config["packages"]) ? config["packages"] : {};
  for (const [path, raw] of Object.entries(packages)) {
    const pkg = isRecord(raw) ? raw : {};
    const prefix = path === "." ? "" : `${path.replace(/\/+$/, "")}/`;
    versionFiles.add(`${prefix}package.json`);
    const changelog = pkg["changelog-path"];
    changelogs.add(`${prefix}${typeof changelog === "string" ? changelog : "CHANGELOG.md"}`);
    const extras = Array.isArray(pkg["extra-files"]) ? pkg["extra-files"] : [];
    for (const extra of extras) {
      const file = typeof extra === "string" ? extra : isRecord(extra) ? extra["path"] : undefined;
      if (typeof file !== "string") continue;
      versionFiles.add(`${prefix}${file}`);
      if (isRecord(extra) && extra["type"] === "json" && extra["jsonpath"] === "$.version") {
        jsonVersionFiles.add(`${prefix}${file}`);
      }
    }
  }
  return { versionFiles, changelogs, jsonVersionFiles };
}

/** True when the removed and added lines are the same lines once every version string is masked. */
export function isVersionOnlyChange(removed: readonly string[], added: readonly string[]): boolean {
  if (removed.length !== added.length) return false;
  const mask = (lines: readonly string[]) => lines.map((l) => l.replaceAll(VERSION, "<v>")).sort();
  const a = mask(removed);
  const b = mask(added);
  return a.every((line, i) => line === b[i]);
}

/**
 * The Nix flake's per-release file (Phase 9 slice 7c-2), bumped by the release bot after each
 * release. Accepted only as the SOLE file of a diff, and only when every changed line is one of the
 * three shapes below with 1:1 parity: a version, a release URL on this repository naming one of
 * the two headless archives the flake uses, an SRI hash. A URL to any other host, an extra key, or a
 * second file is a full run. The archive names are inlined (this file imports nothing relative);
 * `release-only-diff.test.ts` holds them equal to `scripts/install/lib/release-assets.ts`.
 */
export const NIX_RELEASE_FILE = "nix/release.json";
const SEMVER = String.raw`\d+\.\d+\.\d+`;
export const NIX_ASSET_PATTERNS: readonly string[] = [
  String.raw`nimbus-headless-linux-amd64-v<v>\.tar\.gz`,
  String.raw`nimbus-headless-macos-arm64\.tar\.gz`,
];
const NIX_LINES: readonly RegExp[] = [
  new RegExp(`^\\s*"version":\\s*"(${SEMVER})",?\\s*$`),
  new RegExp(
    `^\\s*"url":\\s*"https://github\\.com/nimbus-agent/Nimbus/releases/download/v(${SEMVER})/(?:${NIX_ASSET_PATTERNS.map((p) => p.replaceAll("<v>", `(${SEMVER})`)).join("|")})",?\\s*$`,
  ),
  /^\s*"hash":\s*"sha256-[A-Za-z0-9+/]{43}=",?\s*$/,
];
const SRI = /sha256-[A-Za-z0-9+/]{43}=/g;

/** True when a `nix/release.json` change is a version + URL + hash bump and nothing else. */
export function isNixReleaseBump(removed: readonly string[], added: readonly string[]): boolean {
  // A bump rewrites every value: the version, and each platform's URL and hash. A platform left
  // on the old release is not a bump.
  const lines = 1 + 2 * NIX_ASSET_PATTERNS.length;
  if (removed.length !== lines || added.length !== lines) return false;
  // Each side names ONE version everywhere: the version key, every URL's tag and the Linux
  // archive name. One platform's URL left on (or moved to) another release is a full run.
  const oneVersion = (lines: readonly string[]): boolean => {
    const versions = new Set<string>();
    for (const line of lines) {
      const m = NIX_LINES.map((re) => re.exec(line)).find((x) => x !== null);
      if (m === undefined) return false;
      for (const v of m.slice(1)) if (v !== undefined) versions.add(v);
    }
    return versions.size === 1;
  };
  if (!oneVersion(removed) || !oneVersion(added)) return false;
  // Line i of the old file pairs with line i of the new one, in order, so a moved line or two
  // platforms' URLs swapped is not a bump.
  const mask = (l: string) => l.replaceAll(VERSION, "<v>").replaceAll(SRI, "<h>");
  return removed.every((line, i) => mask(line) === mask(added[i] ?? ""));
}

interface FileChange {
  path: string | undefined;
  unsafe: string | undefined;
  removed: string[];
  added: string[];
  /** The old file's line number of each removed line, and the new file's of each added one. */
  removedAt: number[];
  addedAt: number[];
}

const UNSAFE_MARKERS = [
  "new file mode",
  "deleted file mode",
  "rename from",
  "rename to",
  "copy from",
  "copy to",
  "old mode",
  "new mode",
  "Binary files",
  "GIT binary patch",
];

function parseDiff(diff: string): FileChange[] {
  const files: FileChange[] = [];
  let current: FileChange | undefined;
  // Line counters from the latest hunk header (`--unified=0`: no context lines to count).
  let oldAt = Number.NaN;
  let newAt = Number.NaN;
  for (const line of diff.split("\n")) {
    if (line.startsWith("diff --git ")) {
      const m = /^diff --git a\/(\S+) b\/(\S+)$/.exec(line);
      current = {
        path: m !== null && m[1] === m[2] ? m[1] : undefined,
        unsafe: m === null ? "a path git had to quote" : m[1] !== m[2] ? "a rename" : undefined,
        removed: [],
        added: [],
        removedAt: [],
        addedAt: [],
      };
      files.push(current);
    } else if (current === undefined) {
    } else if (UNSAFE_MARKERS.some((marker) => line.startsWith(marker))) {
      current.unsafe ??= line;
    } else if (line.startsWith("--- ") || line.startsWith("+++ ")) {
    } else if (line.startsWith("@@")) {
      const h = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
      [oldAt, newAt] = h === null ? [Number.NaN, Number.NaN] : [Number(h[1]), Number(h[2])];
    } else if (line.startsWith("-")) {
      current.removed.push(line.slice(1));
      current.removedAt.push(oldAt++);
    } else if (line.startsWith("+")) {
      current.added.push(line.slice(1));
      current.addedAt.push(newAt++);
    }
  }
  return files;
}

/** Which release branch is judged: release-please's, or the release bot's Nix bump. */
export type ReleaseKind = "release-please" | "nix";

/** Whether a `git diff --unified=0` touches only release-managed files, and only their versions. */
export function classifyDiff(
  diff: string,
  managed: ManagedFiles,
  kind: ReleaseKind = "release-please",
): Classification {
  const files = parseDiff(diff);
  if (files.length === 0) return { releaseOnly: false, reason: "the diff is empty" };
  const nix = files.find((f) => f.path === NIX_RELEASE_FILE);
  // A Nix branch may change nix/release.json and nothing else; release-please's never changes it.
  if (kind === "nix" && nix === undefined) {
    return { releaseOnly: false, reason: `a Nix release branch changes only ${NIX_RELEASE_FILE}` };
  }
  if (kind === "release-please" && nix !== undefined) {
    return { releaseOnly: false, reason: `release-please never changes ${NIX_RELEASE_FILE}` };
  }
  if (nix !== undefined) {
    if (files.length !== 1 || nix.unsafe !== undefined) {
      return {
        releaseOnly: false,
        reason: `${NIX_RELEASE_FILE} must be the only, plainly changed file`,
      };
    }
    // A bump rewrites each value where it stands: every changed line keeps its line number, so a
    // value moved into another JSON object (same lines, same order) is not a bump.
    const inPlace =
      nix.removedAt.length === nix.addedAt.length &&
      nix.removedAt.every((n, i) => Number.isInteger(n) && n === nix.addedAt[i]);
    return inPlace && isNixReleaseBump(nix.removed, nix.added)
      ? { releaseOnly: true, reason: `${NIX_RELEASE_FILE}: a version, URL and hash bump` }
      : { releaseOnly: false, reason: `${NIX_RELEASE_FILE} changes more than a release bump` };
  }
  for (const f of files) {
    const name = f.path ?? "(unparseable path)";
    if (f.unsafe !== undefined) return { releaseOnly: false, reason: `${name}: ${f.unsafe}` };
    if (f.path === undefined) return { releaseOnly: false, reason: "an unparseable diff header" };
    if (managed.changelogs.has(f.path)) continue;
    if (!managed.versionFiles.has(f.path)) {
      return { releaseOnly: false, reason: `${f.path} is not a release-managed file` };
    }
    const path = f.path;
    if (![...f.removed, ...f.added].every((line) => releaseOwnsLine(path, line, managed))) {
      return { releaseOnly: false, reason: `${path} changes a line release-please does not own` };
    }
    if (!isVersionOnlyChange(f.removed, f.added)) {
      return { releaseOnly: false, reason: `${f.path} changes more than a version string` };
    }
  }
  return {
    releaseOnly: true,
    reason: `${String(files.length)} file(s), every change a version bump or a changelog entry`,
  };
}

function git(args: readonly string[]): string {
  const r = Bun.spawnSync(["git", ...args], { stdout: "pipe", stderr: "pipe" });
  if (r.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} exited ${String(r.exitCode)}: ${r.stderr.toString()}`);
  }
  return r.stdout.toString();
}

function main(argv: readonly string[]): void {
  const [base, head, kindFlag, kindValue] = argv;
  let result: Classification;
  try {
    if (base === undefined || head === undefined) {
      throw new Error("usage: <base-sha> <head-sha> [--kind release-please|nix]");
    }
    let kind: ReleaseKind = "release-please";
    if (kindFlag !== undefined) {
      if (kindFlag !== "--kind" || (kindValue !== "release-please" && kindValue !== "nix")) {
        throw new Error("--kind must be release-please or nix");
      }
      kind = kindValue;
    }
    const config: unknown = JSON.parse(git(["show", `${base}:.release-please-config.json`]));
    const diff = git([
      "diff",
      "--unified=0",
      "--no-color",
      "--no-ext-diff",
      "--no-renames",
      base,
      head,
    ]);
    result = classifyDiff(diff, releaseManagedFiles(config), kind);
  } catch (err) {
    result = {
      releaseOnly: false,
      reason: `error: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  console.log(`release-only=${String(result.releaseOnly)}`);
  console.error(`release-only-diff: ${String(result.releaseOnly)} — ${result.reason}`);
}

if (import.meta.main) {
  main(process.argv.slice(2));
}
