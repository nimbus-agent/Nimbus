/** The live reads of the intended and published heads, and of a consumer's bump. */

import { classifyReadFailure, isRecord, runGh } from "../_gh-audit.ts";
import { ageHours, type PublishedRelease, type ReleaseInfo } from "../_release-train-core.ts";
import {
  type ConsumerReading,
  matchesBumpPr,
  type NpmLatest,
  type PrRef,
  parseNpmLatest,
  parseReleaseList,
  type ReleaseListStatus,
  resolvedFromBunLock,
  selectTaggedRelease,
} from "../_release-train-dep.ts";
import { decodeContents } from "./channel-reads.ts";
import { selectPublished } from "./channel-versions.ts";
import type { ConsumerSpec, PackageSpec, TrainSpec } from "./train-manifest.ts";

/** The intended head: the version release-please claims on main, + its bump age. */
export function readIntended(train: TrainSpec): { intended: string; intendedBumpAgeHours: number } {
  const manRes = runGh([
    "gh",
    "api",
    `repos/${train.source.manifestRepo}/contents/${train.source.manifestFile}?ref=main`,
    "--jq",
    ".content",
  ]);
  const intendedJson = manRes.ok ? decodeContents(manRes.stdout) : "{}";
  const intendedParsed: unknown = JSON.parse(intendedJson);
  const intended =
    isRecord(intendedParsed) && typeof intendedParsed[train.source.manifestKey] === "string"
      ? (intendedParsed[train.source.manifestKey] as string)
      : "";

  const bumpRes = runGh([
    "gh",
    "api",
    `repos/${train.source.manifestRepo}/commits?path=${train.source.manifestFile}&per_page=1`,
    "--jq",
    ".[0].commit.committer.date",
  ]);
  const intendedBumpAgeHours =
    bumpRes.ok && bumpRes.stdout.trim()
      ? ageHours(bumpRes.stdout.trim())
      : Number.POSITIVE_INFINITY;
  return { intended, intendedBumpAgeHours };
}

/**
 * The published head: the latest stable Release that actually carries assets.
 *
 * Shares `readReleaseList` with the package edges. It previously ran its own
 * single-page read with a bare `JSON.parse` OUTSIDE a try — a malformed body
 * would have thrown out of the gate rather than degrading to null.
 */
export function readPublished(train: TrainSpec): PublishedRelease | null {
  const { releases } = readReleaseList(train.source.manifestRepo);
  return releases === null ? null : selectPublished(releases, train.source.releaseAsset);
}

/**
 * npm `@latest` + its publish time. Bounded by an explicit 5s timeout: the
 * registry is the only dependency here that is neither GitHub nor local, and an
 * unbounded fetch would hang the sweep job (and a local run, which is worse).
 * Any timeout, non-200, or malformed body degrades to null -> indeterminate.
 */
export async function readNpmLatest(pkg: string): Promise<NpmLatest | null> {
  try {
    const res = await fetch(`https://registry.npmjs.org/${pkg}`, {
      signal: AbortSignal.timeout(5000),
      headers: { accept: "application/json" },
    });
    if (!res.ok) return null;
    return parseNpmLatest(await res.text());
  } catch {
    return null;
  }
}

/**
 * EVERY release in `repo`, with how the read went.
 *
 * The single release-list reader for this gate — both the train's published head
 * and each package's tagged release come through here, so neither can drift into
 * reading one page or trusting an unvalidated cast while the other does not.
 *
 * `--paginate` because a repo that releases several components from one tree
 * (`nimbus-sdk`: `typescript-v*`, `python-v*`, `sdks/go/v*`) can push the newest
 * tag of one component off a single page. `--slurp` instead of the old `--jq`
 * reshape because the two are mutually exclusive in `gh`, and doing the shaping
 * in TypeScript is what lets `parseReleaseList` VALIDATE rather than cast.
 */
function readReleaseList(repo: string): {
  releases: ReleaseInfo[] | null;
  status: ReleaseListStatus;
} {
  const res = runGh(["gh", "api", "--paginate", "--slurp", `repos/${repo}/releases?per_page=100`]);
  // A 404 is `absent` -- the repo is gone or misnamed, a real finding -- while
  // anything else is transient. `classifyReadFailure` is the one place that call
  // is made across this audit family.
  if (!res.ok) return { releases: null, status: classifyReadFailure(res.httpStatus) };
  const releases = parseReleaseList(res.stdout);
  return releases === null
    ? { releases: null, status: "indeterminate" }
    : { releases, status: "read" };
}

/**
 * The upstream repo's highest release whose tag matches the package pattern.
 *
 * `status` is what lets the caller tell a transient read failure from a repo that
 * is not there from a `tagPattern` that matched nothing in a perfectly good list.
 * The last two are manifest bugs; all three used to surface as a bare `null`, and
 * the sdk train sat on an unmatchable pattern for the life of the gate as a result.
 */
export function readTaggedRelease(pkg: PackageSpec): {
  release: PublishedRelease | null;
  status: ReleaseListStatus;
} {
  const { releases, status } = readReleaseList(pkg.repo);
  return {
    release: releases === null ? null : selectTaggedRelease(releases, pkg.tagPattern),
    status,
  };
}

/**
 * How many open PRs we ask for. Named so the truncation guard below can compare
 * against the exact same number.
 */
const PR_LIST_LIMIT = 100;

/**
 * Is there an open PR in `repo` that looks like a bump of `npm`?
 * `null` means "cannot tell" — the caller must degrade to indeterminate rather
 * than concluding "no bump PR", which would turn an unknown into a `stale`.
 *
 * Deliberately NOT `gh pr list --search`: matching happens in memory (see
 * `matchesBumpPr`) so the gate does not depend on GitHub's opaque relevance
 * ranker, per the design review. The cost of that choice is the page limit
 * below, which is why truncation is detected instead of ignored.
 */
function readBumpPrOpen(repo: string, npm: string): boolean | null {
  const res = runGh([
    "gh",
    "pr",
    "list",
    "--repo",
    repo,
    "--state",
    "open",
    "--limit",
    String(PR_LIST_LIMIT),
    "--json",
    "title,headRefName",
  ]);
  if (!res.ok) return null;
  try {
    const prs: unknown = JSON.parse(res.stdout);
    if (!Array.isArray(prs)) return null;
    if (matchesBumpPr(prs as PrRef[], npm)) return true;
    // A full page means the list may have been cut off, so "not found" is not
    // trustworthy — report unknown rather than a false negative that would
    // present as staleness.
    return prs.length >= PR_LIST_LIMIT ? null : false;
  } catch {
    return null;
  }
}

/** One consumer's lockfile-resolved version of `npm`. */
export function readConsumer(c: ConsumerSpec, npm: string): ConsumerReading {
  const res = runGh(["gh", "api", `repos/${c.repo}/contents/${c.lockfile}`, "--jq", ".content"]);
  if (!res.ok) {
    // 404 => the lockfile itself is missing (a real finding). Anything else is
    // transient and must not be reported as staleness.
    const kind = classifyReadFailure(res.httpStatus);
    return { repo: c.repo, status: kind, resolved: null, bumpPrOpen: false };
  }
  const resolved = resolvedFromBunLock(decodeContents(res.stdout), npm);
  if (resolved === null) {
    // Parsed fine, no entry for the package => the manifest is wrong, not the repo.
    return { repo: c.repo, status: "not-a-dependency", resolved: null, bumpPrOpen: false };
  }
  return { repo: c.repo, status: "read", resolved, bumpPrOpen: readBumpPrOpen(c.repo, npm) };
}
