/** Reads a version out of each distribution channel's own file format. */

import {
  compareSemver,
  type PublishedRelease,
  type ReleaseInfo,
  stripV,
} from "../_release-train-core.ts";

/** `version "X.Y.Z"` from a Homebrew Formula .rb. */
export function parseBrewVersion(rb: string): string | null {
  return rb.match(/version\s+"([^"]+)"/)?.[1] ?? null;
}

/** `.version` from a Scoop JSON manifest. */
export function parseScoopVersion(json: string): string | null {
  try {
    const parsed: unknown = JSON.parse(json);
    if (typeof parsed === "object" && parsed !== null && "version" in parsed) {
      const v = (parsed as { version: unknown }).version;
      return typeof v === "string" ? v : null;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * The upstream version of `pkgName` from an apt Packages index. The index lists
 * every package as a double-newline-separated block, so we scope to the block
 * whose `Package:` field equals `pkgName` (a future second package must not be
 * read by position). The Debian `Version:` field may carry an epoch (`N:`) and a
 * revision (`-N`); both are stripped to the core upstream version so it compares
 * as semver.
 */
export function parseLinuxVersion(packages: string, pkgName = "nimbus-headless"): string | null {
  for (const block of packages.split(/\n\n+/)) {
    if (block.match(new RegExp(`^Package:\\s*${pkgName}\\s*$`, "m"))) {
      const raw = block.match(/^Version:\s*(.+)$/m)?.[1]?.trim();
      if (!raw) return null;
      // strip epoch "N:" prefix and "-revision" suffix -> core upstream version
      return raw.replace(/^\d+:/, "").replace(/-.*$/, "");
    }
  }
  return null;
}

/**
 * Highest stable `vX.Y.Z` release whose `asset` is attached. Skips drafts,
 * prereleases, non-`vX.Y.Z` tags (e.g. component tags), and asset-less phantom
 * releases. Returns null when nothing qualifies.
 */
export function selectPublished(releases: ReleaseInfo[], asset: string): PublishedRelease | null {
  const stable = /^v\d+\.\d+\.\d+$/;
  const eligible = releases.filter(
    (r) => !r.draft && !r.prerelease && stable.test(r.tag) && r.assets.includes(asset),
  );
  if (eligible.length === 0) return null;
  // Tags are pre-filtered to `vX.Y.Z`, so compareSemver never returns null here;
  // `?? 0` keeps the comparator total-typed for the sort.
  eligible.sort((a, b) => compareSemver(b.tag, a.tag) ?? 0);
  const top = eligible[0];
  return top ? { version: stripV(top.tag), publishedAt: top.publishedAt } : null;
}

/**
 * winget-pkgs manifests path. Every dot-segment of the package id becomes its
 * own directory: `NimbusAgent.Nimbus` -> `manifests/n/NimbusAgent/Nimbus/<ver>`,
 * `Acme.Tools.Cli` -> `manifests/a/Acme/Tools/Cli/<ver>`. The first segment's
 * lowercased first letter is the top bucket.
 */
export function wingetDirPath(packageId: string, version: string): string {
  const segments = packageId.split(".");
  const letter = (segments[0] ?? "").charAt(0).toLowerCase();
  return `manifests/${letter}/${segments.join("/")}/${version}`;
}

/**
 * winget is "caught up" if the version dir is merged OR an open PR exists.
 * `dir`/`pr` are true (known present), false (known absent), or null (the read
 * failed transiently). Covered if either is true; genuinely not covered only
 * when both are known-false; otherwise indeterminate.
 */
export function resolveWingetCoverage(
  dir: boolean | null,
  pr: boolean | null,
): { status: "read" | "indeterminate"; covered: boolean } {
  if (dir === true || pr === true) return { status: "read", covered: true };
  if (dir === false && pr === false) return { status: "read", covered: false };
  return { status: "indeterminate", covered: false };
}
