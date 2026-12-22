/** Fetching a cloud artifact into the run's scratch directory, and removing it afterwards. */

import { rmSync } from "node:fs";
import { type CloudBytes, fetchCloudBytes } from "../cloud-bytes.ts";
import { type CloudUrlResolverDeps, resolveCloudByteUrl } from "../cloud-url-resolver.ts";
import { resolveLocalMediaPath } from "../media-bytes.ts";
import type { MediaCandidate, RenditionMode } from "../media-types.ts";
import type { CloudResolution, MediaPassDeps, PassAccumulator } from "./types.ts";

/**
 * What rendition a cloud fetch actually used. Only a Google Photos fetch with `preferRenditions`
 * on ever differs from `"original"` — Drive and OneDrive always serve the original regardless of
 * this flag, since `cloud-renditions.ts`'s `driveByteUrl`/`onedriveByteUrl` take no rendition
 * argument at all. Deriving this per-service (rather than from `preferRenditions` alone) is what
 * keeps the recorded value honest: claiming a downsized rendition for a service that never offers
 * one would misstate what was actually fetched.
 */
function renditionModeFor(candidate: MediaCandidate, preferRenditions: boolean): RenditionMode {
  if (!preferRenditions || candidate.service !== "google_photos") {
    return "original";
  }
  return candidate.modality === "image" ? "w2048-h2048" : "dv";
}

/**
 * A cloud candidate reaching `fetchCloudBytes` with no `scratchDir` is a caller-configuration
 * error, not a per-artifact skip: production always supplies one (`scratchDir` is required on
 * `BuildMediaPassDepsInput`), so only a test that exercises the cloud arm without setting it up
 * could reach this, and it should fail loudly rather than guess a directory.
 */
function requireCloudScratchDir(deps: MediaPassDeps): string {
  if (deps.scratchDir === undefined) {
    throw new Error("runMediaPass: a cloud candidate needs deps.scratchDir, but none was supplied");
  }
  return deps.scratchDir;
}

/**
 * Re-resolves a cloud candidate's provider URL, then fetches it under the run's remaining byte
 * budget. `budget` is mutated in place — `cloudBytesFetched`/`remainingBudget` must be debited
 * from EVERY arm (ok, per-item skip, AND run-stop alike), since an artifact refused at a cap
 * still pulled bytes down the wire before the refusal (spec § 16.9).
 */
async function resolveCloudSource(
  candidate: MediaCandidate,
  deps: MediaPassDeps,
  budget: { remainingBudget: number; cloudBytesFetched: number },
): Promise<CloudResolution> {
  // A cloud candidate has no usable URL until re-resolved: a Photos `baseUrl` expires in about an
  // hour, and OneDrive's download URL is never indexed at all. Runs BEFORE fetchCloudBytes for
  // exactly that reason.
  const resolvedUrl = await resolveCloudByteUrl(candidate, deps.preferRenditions, {
    bearerFor: deps.cloudBytes.bearerFor,
    fetchFn: deps.cloudBytes.fetchFn,
    appendEgress: deps.cloudBytes.appendEgress,
  } satisfies CloudUrlResolverDeps);
  if ("error" in resolvedUrl) {
    // A 429 at RESOLVE is the same provider-wide signal as a 429 at FETCH, and must end the run
    // the same way — treating it as an ordinary per-item skip is how a rate limit burns a whole
    // page, since every remaining candidate would resolve to the same 429.
    if (resolvedUrl.error === "rate_limited") return { kind: "stop", reason: "rate_limited" };
    return { kind: "skip", reason: resolvedUrl.error };
  }

  // Captured BEFORE the call, and before this fetch's own debit below: this is the budget as it
  // stood walking INTO this artifact, which is what "nothing spent yet this run" means below.
  const budgetBeforeThisFetch = budget.remainingBudget;
  const fetched: CloudBytes = await fetchCloudBytes(candidate, resolvedUrl, {
    scratchDir: requireCloudScratchDir(deps),
    maxBytes: deps.maxBytes,
    remainingBudget: budget.remainingBudget,
    bearerFor: deps.cloudBytes.bearerFor,
    appendEgress: deps.cloudBytes.appendEgress,
    fetchFn: deps.cloudBytes.fetchFn,
    sleep: deps.cloudBytes.sleep,
  });

  budget.cloudBytesFetched += fetched.fetched;
  budget.remainingBudget -= fetched.fetched;

  if (!fetched.ok) {
    if ("stop" in fetched) {
      // TWO DIFFERENT SHAPES hide behind one `CloudBytes` stop, and treating them alike is how a
      // single oversized artifact wedges the pass PERMANENTLY:
      //
      //  - TRANSIENT: some EARLIER candidate this run already spent part of the budget, and THIS
      //    artifact simply didn't fit in what was left. A future run, starting with a fresh
      //    budget, may well get past it — so the caller stops here and leaves the cursor on the
      //    last COMPLETED item.
      //  - PERMANENT: `budgetBeforeThisFetch === deps.fetchBudgetBytes` means NOTHING was spent
      //    before this attempt — the artifact was offered the ENTIRE run budget and still could
      //    not fit (an unknown-size candidate, e.g. Google Photos, is the reachable case:
      //    `priceRun`'s pre-flight admits it since it contributes nothing to `knownBytes`). No
      //    FUTURE run using this same budget can ever do better, so stopping here would make
      //    `runMediaPass` return the identical page and stop on the identical candidate forever —
      //    starving every artifact that sorts after it. So this case is a PER-ITEM refusal
      //    instead: skip it, `over_byte_cap` (the same reason the local arm uses for the same
      //    shape of problem), and keep going.
      //
      // Scoped to `budget_exhausted` only — a `rate_limited` stop says nothing about the
      // artifact's SIZE, so applying the same reasoning to it would record a dishonest skip
      // reason for an artifact that may fetch fine on the very next attempt.
      if (fetched.stop === "budget_exhausted" && budgetBeforeThisFetch === deps.fetchBudgetBytes) {
        return { kind: "skip", reason: "over_byte_cap" };
      }
      return { kind: "stop", reason: fetched.stop };
    }
    return { kind: "skip", reason: fetched.reason };
  }

  const rendition = renditionModeFor(candidate, deps.preferRenditions);
  if (fetched.kind === "path") {
    return {
      kind: "source",
      source: { kind: "path", path: fetched.path },
      rendition,
      cloudScratch: fetched.path,
    };
  }
  return {
    kind: "source",
    source: { kind: "bytes", bytes: fetched.bytes, mime: candidate.sourceMime },
    rendition,
  };
}

/**
 * Phase 2 of one candidate: where its bytes come from. The cloud and local arms answer the same
 * three-way question — a source, a per-item skip, or a run-ending stop — so they share one return
 * shape and the caller branches once instead of twice.
 */
export async function resolveCandidateSource(
  candidate: MediaCandidate,
  deps: MediaPassDeps,
  acc: PassAccumulator,
): Promise<CloudResolution> {
  if (candidate.sourcePath !== null) {
    const resolved = resolveLocalMediaPath(candidate, deps.roots, deps.maxBytes);
    return resolved.ok
      ? { kind: "source", source: resolved.source, rendition: "original" }
      : { kind: "skip", reason: resolved.reason };
  }
  const budget = {
    remainingBudget: acc.remainingBudget,
    cloudBytesFetched: acc.cloudBytesFetched,
  };
  const resolution = await resolveCloudSource(candidate, deps, budget);
  // Debited from EVERY arm — ok, per-item skip, AND run-stop alike — by resolveCloudSource
  // itself; copy its result back regardless of which arm this turned out to be.
  acc.remainingBudget = budget.remainingBudget;
  acc.cloudBytesFetched = budget.cloudBytesFetched;
  return resolution;
}

/**
 * Unlinks a cloud scratch file this pass took ownership of (see the loop in {@link runMediaPass}).
 * A no-op when there is none: a local candidate, a cloud artifact fetched into memory rather than
 * to a scratch file, or an iteration that ended before its source was resolved.
 */
export function releaseCloudScratch(cloudScratch: string | undefined): void {
  if (cloudScratch === undefined) return;
  try {
    rmSync(cloudScratch, { force: true });
  } catch {
    // A failed unlink must not end the pass — best-effort, matching fetchCloudBytes's own
    // cleanup paths.
  }
}
