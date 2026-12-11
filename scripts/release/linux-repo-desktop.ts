#!/usr/bin/env bun
/**
 * The desktop app's `.deb` and `.rpm` in the apt/dnf repositories (Phase 9 slice 4b-2).
 *
 * `publish-linux-repo.yml` builds the whole Pages tree from release assets on every run, so it is
 * the only publisher, and this module only finds, downloads and verifies the desktop packages it
 * adds. It never builds metadata: reprepro and createrepo_c do that in the workflow.
 *
 * The desktop packages reach a release after its headless ones (`release-desktop.yml` runs after
 * Release), so the run Release triggers never finds the current tag's. It takes the newest release
 * that has them; `publish-desktop` then dispatches the publish again once its files are attached.
 *
 * Both packages are named `nimbus`, while their files are named `nimbus-desktop*`, which the
 * headless yum prune (`^nimbus-headless-…`) never matches.
 */
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assetSha256,
  type GhRunner,
  listReleaseTags,
  normalizeRetain,
  parseRetainArg,
  runGh,
  stableVersionsNewestFirst,
} from "./linux-repo-config.ts";

/**
 * The first version whose release could carry desktop packages. Nothing older has them, so the
 * search stops here instead of asking gh about every release since 0.1.0.
 */
export const FIRST_DESKTOP_VERSION = "12.4.0";

/** The checksum file `publish-desktop` writes beside the desktop files. */
export const DESKTOP_SUMS = "SHA256SUMS-desktop";

/** `nimbus-desktop_<v>_amd64.deb`, as `publish-desktop` names it (desktop-release-assets.ts). */
export function desktopDebName(version: string): string {
  return `nimbus-desktop_${version}_amd64.deb`;
}

/** `nimbus-desktop-<v>-x86_64.rpm`, as `publish-desktop` names it (desktop-release-assets.ts). */
export function desktopRpmName(version: string): string {
  return `nimbus-desktop-${version}-x86_64.rpm`;
}

/** What one release holds of the files that were asked for. */
export interface DesktopFound {
  deb: boolean;
  rpm: boolean;
}

export interface DesktopPlanInput {
  /** Release tags, in any order. */
  tags: readonly string[];
  /** How many desktop rpms yum keeps; the same number and override as the headless rpms. */
  retain?: number | undefined;
  /** Stages one release's verified files: the deb only while apt has none, an rpm only while yum has room. */
  fetch: (version: string, want: DesktopFound) => DesktopFound;
}

export interface DesktopPlan {
  /** The release whose deb apt carries, or null when no release has one. */
  deb: string | null;
  /** The releases whose rpm yum carries, newest first. */
  rpms: string[];
}

function atLeastFirst(version: string): boolean {
  try {
    return Bun.semver.order(version, FIRST_DESKTOP_VERSION) >= 0;
  } catch {
    return false;
  }
}

/**
 * Stage the newest desktop deb for apt and the newest `retain` desktop rpms for yum. A release
 * with no desktop files takes no slot (an abandoned release, or the release being published before
 * its desktop build has finished). The newest overall, not the tag being published: apt carries one
 * deb, and a re-publish of an older tag must not take a newer desktop package away from its users.
 */
export function planDesktopPackages(input: DesktopPlanInput): DesktopPlan {
  const retain = normalizeRetain(input.retain);
  const plan: DesktopPlan = { deb: null, rpms: [] };
  for (const version of stableVersionsNewestFirst(input.tags).filter(atLeastFirst)) {
    if (plan.deb !== null && plan.rpms.length >= retain) break;
    const want: DesktopFound = { deb: plan.deb === null, rpm: plan.rpms.length < retain };
    const found = input.fetch(version, want);
    if (want.deb && found.deb) plan.deb = version;
    if (want.rpm && found.rpm) plan.rpms.push(version);
  }
  return plan;
}

export interface DesktopDirs {
  /** Where the deb goes; the workflow hands it to reprepro. */
  debDir: string;
  /** The yum tree, which createrepo_c reads after the headless prune. */
  yumDir: string;
}

/**
 * Download the desktop packages one release is asked for and verify each against that release's
 * `SHA256SUMS-desktop` before it goes anywhere. A release without them is `{deb: false, rpm:
 * false}`. A package with no checksum file, no line in it or a wrong hash throws, and so does any
 * other gh failure: an unverified package is never published, and a channel never quietly loses one.
 */
export function downloadVerifiedDesktop(
  version: string,
  want: DesktopFound,
  dirs: DesktopDirs,
  gh: GhRunner = runGh,
  repo: string = process.env["GITHUB_REPOSITORY"] ?? "nimbus-agent/Nimbus",
): DesktopFound {
  const rpm = desktopRpmName(version);
  const deb = desktopDebName(version);
  const wanted = [...(want.rpm ? [rpm] : []), ...(want.deb ? [deb] : [])];
  if (wanted.length === 0) return { deb: false, rpm: false };
  const tmp = mkdtempSync(join(tmpdir(), "nimbus-linux-repo-desktop-"));
  try {
    const args = ["release", "download", `v${version}`, "--repo", repo, "--dir", tmp];
    for (const name of [...wanted, DESKTOP_SUMS]) args.push("--pattern", name);
    const { status, stderr } = gh(args);
    if (status !== 0) {
      if (stderr.includes("no assets to download") || stderr.includes("no assets match")) {
        return { deb: false, rpm: false };
      }
      throw new Error(`linux-repo-desktop: gh release download failed for ${version}: ${stderr}`);
    }
    const present = wanted.filter((name) => existsSync(join(tmp, name)));
    if (present.length === 0) return { deb: false, rpm: false };
    const sumsPath = join(tmp, DESKTOP_SUMS);
    if (!existsSync(sumsPath)) {
      throw new Error(`linux-repo-desktop: ${version} has desktop packages but no ${DESKTOP_SUMS}`);
    }
    const sums = readFileSync(sumsPath, "utf8");
    for (const name of present) {
      const actual = new Bun.CryptoHasher("sha256")
        .update(readFileSync(join(tmp, name)))
        .digest("hex");
      if (actual !== assetSha256(sums, name)) {
        throw new Error(`linux-repo-desktop: checksum mismatch for ${name}`);
      }
    }
    // Copied only once every file checked out, so a failure leaves both trees as they were.
    for (const name of present) {
      const to = name === deb ? dirs.debDir : dirs.yumDir;
      mkdirSync(to, { recursive: true });
      copyFileSync(join(tmp, name), join(to, name));
    }
    return { deb: present.includes(deb), rpm: present.includes(rpm) };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

function parseArg(argv: readonly string[], flag: string): string | undefined {
  const idx = argv.indexOf(flag);
  return idx >= 0 ? argv[idx + 1] : undefined;
}

/** `--deb-dir <dir> --yum-dir <dir> [--retain <n>]`; NIMBUS_LINUX_REPO_RETAIN as the headless run. */
export function main(argv: readonly string[]): number {
  const debDir = parseArg(argv, "--deb-dir");
  const yumDir = parseArg(argv, "--yum-dir");
  if (!debDir || !yumDir) {
    console.error(
      "Usage: bun scripts/release/linux-repo-desktop.ts --deb-dir <dir> --yum-dir <dir> [--retain <n>]",
    );
    return 1;
  }
  try {
    // First, so a misconfigured override fails before gh is asked anything.
    const retain = parseRetainArg();
    const repo = process.env["GITHUB_REPOSITORY"] ?? "nimbus-agent/Nimbus";
    const plan = planDesktopPackages({
      tags: listReleaseTags(repo),
      retain,
      fetch: (version, want) => downloadVerifiedDesktop(version, want, { debDir, yumDir }),
    });
    console.log(
      plan.deb === null ? "no desktop deb: apt carries none" : `apt: ${desktopDebName(plan.deb)}`,
    );
    for (const v of plan.rpms) console.log(`yum: ${desktopRpmName(v)}`);
    if (plan.rpms.length === 0) console.log("no desktop rpm: yum carries none");
    return 0;
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    return 1;
  }
}

if (import.meta.main) process.exit(main(process.argv));
