/**
 * Phase 9 slice 4b-1: give a new stable release the previous release's `desktop-latest.json`.
 *
 * The desktop app checks `releases/latest/download/desktop-latest.json`. The moment release.yml
 * publishes `vX.Y.Z`, "latest" is that release, which has no desktop manifest until
 * release-desktop.yml's publish-desktop uploads one (about an hour later, or never if a desktop leg
 * fails). Copying the previous manifest in keeps every app's check answering "no newer version"
 * instead of failing: the copy names the older version and its own `/download/v<prev>/` files.
 * publish-desktop then replaces it with `--clobber`.
 *
 * Never overwrites: a release that already has a manifest (publish-desktop ran, or this step is
 * re-run) is left alone. Never carries a newer version's manifest backwards. Runs with
 * `continue-on-error` in release.yml: the headless release never fails on it (owner decision 9).
 *
 *   bun scripts/release/carry-desktop-manifest.ts --tag vX.Y.Z [--repo owner/name]
 */

import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const MANIFEST = "desktop-latest.json";
const STABLE_TAG = /^v(\d+)\.(\d+)\.(\d+)$/;
/** Releases looked at, newest first; a manifest further back than this is not worth carrying. */
const MAX_CANDIDATES = 5;

export interface GhResult {
  readonly status: number;
  readonly stdout: string;
  readonly stderr: string;
}
export type Gh = (args: readonly string[]) => GhResult;

function versionOf(tag: string): [number, number, number] | null {
  const m = STABLE_TAG.exec(tag);
  return m === null ? null : [Number(m[1]), Number(m[2]), Number(m[3])];
}

function compare(a: readonly number[], b: readonly number[]): number {
  for (let i = 0; i < 3; i++) {
    const d = (a[i] ?? 0) - (b[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

/** Stable `v*` tags older than `current`, newest first. Other releases (`sdk-*`, rc) are skipped. */
export function earlierStableTags(current: string, tags: readonly string[]): string[] {
  const cur = versionOf(current);
  if (cur === null) throw new Error(`not a stable release tag: ${current}`);
  return tags
    .map((t) => ({ t, v: versionOf(t) }))
    .filter((x): x is { t: string; v: [number, number, number] } => x.v !== null)
    .filter((x) => compare(x.v, cur) < 0)
    .sort((a, b) => compare(b.v, a.v))
    .map((x) => x.t);
}

function assetNames(gh: Gh, repo: string, tag: string): string[] {
  const r = gh([
    "release",
    "view",
    tag,
    "--repo",
    repo,
    "--json",
    "assets",
    "--jq",
    ".assets[].name",
  ]);
  if (r.status !== 0) throw new Error(`gh release view ${tag}: ${r.stderr.trim()}`);
  return r.stdout.split("\n").filter((l) => l.length > 0);
}

/** A carried manifest must name the release it came from and list at least one platform. */
export function validManifestFor(text: string, tag: string): boolean {
  try {
    const m = JSON.parse(text) as { version?: unknown; platforms?: unknown };
    return (
      m.version === tag.slice(1) &&
      typeof m.platforms === "object" &&
      m.platforms !== null &&
      Object.keys(m.platforms).length > 0
    );
  } catch {
    return false;
  }
}

export type CarryOutcome =
  | { readonly kind: "present" }
  | { readonly kind: "none" }
  | { readonly kind: "carried"; readonly from: string };

export function carry(gh: Gh, repo: string, tag: string, workDir: string): CarryOutcome {
  if (assetNames(gh, repo, tag).includes(MANIFEST)) return { kind: "present" };
  const list = gh([
    "release",
    "list",
    "--repo",
    repo,
    "--exclude-pre-releases",
    "--exclude-drafts",
    "--limit",
    "50",
    "--json",
    "tagName",
    "--jq",
    ".[].tagName",
  ]);
  if (list.status !== 0) throw new Error(`gh release list: ${list.stderr.trim()}`);
  const candidates = earlierStableTags(
    tag,
    list.stdout.split("\n").filter((l) => l.length > 0),
  ).slice(0, MAX_CANDIDATES);
  for (const from of candidates) {
    if (!assetNames(gh, repo, from).includes(MANIFEST)) continue;
    const dir = join(workDir, from);
    const dl = gh([
      "release",
      "download",
      from,
      "--repo",
      repo,
      "--pattern",
      MANIFEST,
      "--dir",
      dir,
    ]);
    if (dl.status !== 0) throw new Error(`gh release download ${from}: ${dl.stderr.trim()}`);
    const path = join(dir, MANIFEST);
    if (!validManifestFor(readFileSync(path, "utf8"), from)) {
      throw new Error(`${from}'s ${MANIFEST} does not describe ${from}; not carried`);
    }
    // No --clobber: publish-desktop's own manifest must never be replaced by an older one.
    const up = gh(["release", "upload", tag, path, "--repo", repo]);
    if (up.status !== 0) throw new Error(`gh release upload ${tag}: ${up.stderr.trim()}`);
    return { kind: "carried", from };
  }
  return { kind: "none" };
}

function arg(argv: readonly string[], name: string): string | undefined {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
}

export function main(argv: readonly string[], gh: Gh, repoFromEnv: string | undefined): number {
  const tag = arg(argv, "--tag");
  const repo = arg(argv, "--repo") ?? repoFromEnv;
  if (tag === undefined || repo === undefined) {
    console.error("usage: carry-desktop-manifest.ts --tag vX.Y.Z [--repo owner/name]");
    return 2;
  }
  const work = mkdtempSync(join(tmpdir(), "carry-desktop-manifest-"));
  try {
    const out = carry(gh, repo, tag, work);
    if (out.kind === "present") console.log(`${tag} already has ${MANIFEST}; left alone`);
    else if (out.kind === "none")
      console.log(`no earlier release has ${MANIFEST}; nothing to carry`);
    else console.log(`carried ${out.from}'s ${MANIFEST} to ${tag}`);
    return 0;
  } catch (e) {
    console.error(`::warning::${(e as Error).message}`);
    return 1;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const gh: Gh = (args) => {
    const r = Bun.spawnSync(["gh", ...args], { stdout: "pipe", stderr: "pipe" });
    return { status: r.exitCode ?? 1, stdout: r.stdout.toString(), stderr: r.stderr.toString() };
  };
  process.exit(main(process.argv.slice(2), gh, process.env["GITHUB_REPOSITORY"]));
}
