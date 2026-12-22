/**
 * The budgeted, resumable understanding pass (spec § 8).
 *
 * Owner-invoked, never scheduled and never agent-callable in this slice. Shaped after
 * `nimbus index rebody`, which solved the same problem: a large recovery pass over an existing
 * index that must survive interruption.
 *
 * Two properties the tests pin, because both are easy to lose:
 *  - a per-artifact failure the gate CATEGORIZES (any `SkipReason`) never aborts the pass; it is
 *    recorded so a re-run retries exactly it. This is narrower than "nothing aborts the pass": an
 *    UNCAUGHT throw from a collaborator — e.g. `MediaGateDeps.understanderFor` itself, which
 *    `understandArtifact` does not wrap in try/catch the way it wraps `provider.understand()` —
 *    propagates out of `runMediaPass` and DOES abort the run. The per-iteration `finally` below
 *    still runs on that path (a cloud scratch file is still released), but no `SkipReason` is
 *    recorded and no later candidate is attempted;
 *  - the summary discloses skips BY REASON. "understood 42 of 108" with no breakdown is the
 *    disclosure failure this pass exists not to commit.
 *
 * PR 3 adds a THIRD property, just as easy to lose: a budget stop is not a drained queue. The
 * short-page rule below (`candidates.length < deps.limit` -> clear the cursor) means "discovery
 * reached the end"; an early stop mid-page means the opposite, and clearing there would restart
 * the next run from the top and re-fetch everything this run already understood.
 */

import { findCandidates } from "./media-discovery.ts";
import { understandArtifact } from "./media-gate.ts";
import { releaseCloudScratch, resolveCandidateSource } from "./media-pass/cloud-source.ts";
import type {
  MediaPassDeps,
  MediaPassSummary,
  PassAccumulator,
  RunPricing,
} from "./media-pass/types.ts";
import { clearCursor, readCursor, writeCursor } from "./media-pass-state.ts";
import type { MediaCandidate, SkipReason } from "./media-types.ts";
import { pruneOrphanedMedia } from "./orphan-prune.ts";
import { sweepStaleScratchFiles } from "./stt/ffmpeg-bin.ts";
import { writeUnderstanding } from "./understanding-item.ts";

export type {
  MediaCloudDeps,
  MediaPassDeps,
  MediaPassStopReason,
  MediaPassSummary,
  PreflightRefusal,
  RunPricing,
} from "./media-pass/types.ts";

function emptyReasons(): Record<SkipReason, number> {
  return {
    over_byte_cap: 0,
    no_local_model: 0,
    no_remote_grant: 0,
    unresolvable_modality: 0,
    fetch_miss: 0,
    path_outside_roots: 0,
    transcode_failed: 0,
    transcribe_failed: 0,
    describe_failed: 0,
    not_configured: 0,
    rate_limited: 0,
    unsupported_image_format: 0,
  };
}

/**
 * A pure fold over `sourceBytes` — no network, no db, no clock. `google_photos` indexes no byte
 * size at all (`media-source-registry.ts`'s `SOURCE_BYTES_KEY` has no entry for it), so folding a
 * `null` into the total as `0` would present an ESTIMATE as a MEASUREMENT: a batch of ten unsized
 * Photos items would price as "0 bytes", not "unknown". `knownCount`/`unknownCount` are reported
 * separately from the byte total for the same reason — a caller must be able to say "priced N of M
 * candidates" rather than silently treating the unpriced ones as free (spec § 16.9).
 */
export function priceRun(candidates: readonly MediaCandidate[]): RunPricing {
  let knownBytes = 0;
  let knownCount = 0;
  let unknownCount = 0;
  for (const candidate of candidates) {
    if (candidate.sourceBytes === null) {
      unknownCount += 1;
    } else {
      knownBytes += candidate.sourceBytes;
      knownCount += 1;
    }
  }
  return { knownBytes, knownCount, unknownCount };
}

/**
 * Pre-flight pricing (spec § 16.9): refuse the WHOLE batch before fetching a single byte when its
 * known cost already exceeds the run budget, or `null` to proceed. Scoped to the cloud-backed
 * subset only — a local-only batch has nothing to price against a byte budget that exists to bound
 * cloud transfer, and must never be refused for one. Returning a summary here returns before the
 * cursor is touched at all, and an untouched cursor is not a cleared one.
 */
function refuseOnPreflight(
  candidates: readonly MediaCandidate[],
  fetchBudgetBytes: number,
): MediaPassSummary | null {
  const cloudCandidates = candidates.filter((c) => c.sourcePath === null);
  if (cloudCandidates.length === 0) return null;
  const priced = priceRun(cloudCandidates);
  if (priced.knownBytes <= fetchBudgetBytes) return null;
  return {
    understood: 0,
    skipped: 0,
    skippedByReason: emptyReasons(),
    lastItemId: null,
    stopReason: "budget_exhausted",
    cloudBytesFetched: 0,
    // Carried out, not discarded. See {@link PreflightRefusal}: this refusal repeats every run
    // until a human acts, and these are the numbers that say which knob to move.
    preflightRefusal: {
      candidateCount: candidates.length,
      cloudCount: cloudCandidates.length,
      knownBytes: priced.knownBytes,
      knownCount: priced.knownCount,
      unknownCount: priced.unknownCount,
      budgetBytes: fetchBudgetBytes,
    },
  };
}

/**
 * The cursor advances on a SKIP as well as a success (see {@link advance}), so every skip arm goes
 * through here rather than repeating the same four lines — which is how one of them ends up
 * forgetting the advance and pinning the next resume on the same unprocessable artifact.
 */
function recordSkip(
  acc: PassAccumulator,
  deps: MediaPassDeps,
  candidate: MediaCandidate,
  reason: SkipReason,
): void {
  acc.reasons[reason] += 1;
  acc.skipped += 1;
  acc.lastItemId = candidate.itemId;
  advance(deps, acc.lastItemId, acc.understood + acc.skipped);
}

/**
 * The page of candidates this run will walk. An explicit afterItemId always wins (a caller
 * override); otherwise resume from the stored cursor for this passId, which is what makes an
 * interrupted run resumable at all (spec § 6.2).
 */
function discoverPage(deps: MediaPassDeps): MediaCandidate[] {
  const afterItemId = deps.afterItemId ?? readCursor(deps.db, deps.passId) ?? undefined;
  return findCandidates(deps.db, {
    limit: deps.limit,
    ...(deps.service === undefined ? {} : { service: deps.service }),
    ...(deps.modality === undefined ? {} : { modality: deps.modality }),
    ...(deps.sinceMs === undefined ? {} : { sinceMs: deps.sinceMs }),
    ...(afterItemId === undefined ? {} : { afterItemId }),
    ...(deps.remoteVendor === undefined ? {} : { remoteVendor: deps.remoteVendor }),
  });
}

export async function runMediaPass(deps: MediaPassDeps): Promise<MediaPassSummary> {
  // Reclaim scratch WAVs a previous gateway process died mid-write and never unwound (spec § 5.4).
  // Age-bounded, so a concurrently running pass's file is never removed under it.
  if (deps.scratchDir !== undefined) {
    sweepStaleScratchFiles(deps.scratchDir, deps.nowMs());
  }

  // Reclaim derived rows whose source has left the index (spec § 4.2). Cheap, indexed, and it
  // self-heals rows orphaned before this shipped.
  pruneOrphanedMedia(deps.db, deps.nowMs());

  const candidates = discoverPage(deps);

  const refused = refuseOnPreflight(candidates, deps.fetchBudgetBytes);
  if (refused !== null) return refused;

  const acc: PassAccumulator = {
    reasons: emptyReasons(),
    understood: 0,
    skipped: 0,
    lastItemId: null,
    cloudBytesFetched: 0,
    remainingBudget: deps.fetchBudgetBytes,
    stopReason: "completed",
  };

  for (const candidate of candidates) {
    // Ownership of a cloud scratch file passes to THIS loop on success: `fetchCloudBytes` removes
    // it on its own failure paths but *returns* the path when it succeeds, since the understanding
    // step below is what actually consumes it. Without this `finally`, every successfully
    // understood cloud video would sit on disk until the next pass's hour-old sweep — one run over
    // twenty videos could hold twenty full downloads at once. Covers the throwing path too, not
    // just `continue`/`break`: a `finally` always runs before control leaves the `try`.
    let cloudScratch: string | undefined;
    try {
      const resolution = await resolveCandidateSource(candidate, deps, acc);
      if (resolution.kind === "stop") {
        acc.stopReason = resolution.reason;
        // The STOPPING candidate was never fetched to completion — it must be RETRIED on the next
        // run, not skipped past. So `lastItemId`/the cursor are deliberately left at whatever the
        // previous iteration (or the resumed-from cursor, if this was the first candidate this
        // run) already set them to; neither is advanced onto this candidate.
        break;
      }
      if (resolution.kind === "skip") {
        recordSkip(acc, deps, candidate, resolution.reason);
        continue;
      }
      cloudScratch = resolution.cloudScratch;

      const result = await understandArtifact(candidate, resolution.source, deps.gate); // NOSONAR S9382: cursor-ordered pass - each item spends the budget the previous ones left and advances the resume cursor, and a stop must not start later items
      if (!result.ok) {
        recordSkip(acc, deps, candidate, result.reason);
        continue;
      }

      writeUnderstanding(
        deps.db,
        candidate,
        result.outcome,
        deps.nowMs(),
        deps.scheduleEmbedding,
        resolution.rendition,
      );
      acc.understood += 1;
      acc.lastItemId = candidate.itemId;
      advance(deps, acc.lastItemId, acc.understood + acc.skipped);
    } finally {
      releaseCloudScratch(cloudScratch);
    }
  }

  // Fewer candidates than the limit means discovery reached the end of the queue: nothing more
  // sorts after this point. Clear the cursor so the NEXT run starts from the top rather than
  // resuming forward forever — that is what gives a SKIPPED artifact (as opposed to one already
  // understood, which discovery's version comparison filters out cheaply) another chance. Do
  // this at the END, after the loop: clearing before drain-completion would let an interruption
  // mid-drain lose the cursor a resume still needs.
  //
  // Guarded on `stopReason === "completed"`: a budget or rate-limit stop is NOT a drained queue —
  // clearing here would restart the next run from the top and re-fetch everything this run already
  // understood, even though a short page (fewer candidates than the limit) can coincide with an
  // early stop when the stopping item is near the end of what discovery returned.
  if (acc.stopReason === "completed" && candidates.length < deps.limit) {
    clearCursor(deps.db, deps.passId);
  }

  return {
    understood: acc.understood,
    skipped: acc.skipped,
    skippedByReason: acc.reasons,
    lastItemId: acc.lastItemId,
    stopReason: acc.stopReason,
    cloudBytesFetched: acc.cloudBytesFetched,
    // A run that actually ran was not refused up front, whatever else stopped it — a MID-RUN
    // `budget_exhausted` has different guidance (it leaves the cursor on the last completed item
    // and resumes) and must not borrow the pre-flight refusal's numbers.
    preflightRefusal: null,
  };
}

/**
 * The cursor advances on a SKIP as well as a success. A skip that did not advance would make the
 * next resume start on the same unprocessable artifact forever.
 */
function advance(deps: MediaPassDeps, lastItemId: string, processedCount: number): void {
  writeCursor(deps.db, deps.passId, {
    lastItemId,
    processedCount,
    nowMs: deps.nowMs(),
  });
}
