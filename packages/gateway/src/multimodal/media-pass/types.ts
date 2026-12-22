/** What a media pass needs and what it reports. Types only. */

import type { Database } from "bun:sqlite";
import type { CloudBytesDeps } from "../cloud-bytes.ts";
import type { MediaGateDeps } from "../media-gate.ts";
import type { MediaModality, MediaSource, RenditionMode, SkipReason } from "../media-types.ts";

/**
 * The collaborators `resolveCloudByteUrl` and `fetchCloudBytes` need, shared by both since a
 * bearer-carrying URL round-trip and the byte fetch itself both go through the same transport, the
 * same credential resolver and the same `sync`-class ledger appender — two REAL outbound requests
 * per Photos/OneDrive candidate, each of which appends its own row before it fires (I29), under
 * distinct `method`s (`media.resolveByteUrl` and `media.fetchBytes`).
 * Named for its OWN module rather than re-exporting `CloudBytesDeps`
 * unchanged: `scratchDir`/`maxBytes`/`remainingBudget` vary PER CANDIDATE (the last two per CHUNK,
 * inside `fetchCloudBytes` itself), so they cannot live on a pass-wide deps object — only the
 * PICK below is pass-wide.
 */
export type MediaCloudDeps = Pick<
  CloudBytesDeps,
  "bearerFor" | "fetchFn" | "appendEgress" | "sleep"
>;

export interface MediaPassDeps {
  readonly db: Database;
  readonly roots: readonly string[];
  readonly limit: number;
  readonly maxBytes: number;
  readonly nowMs: () => number;
  readonly passId: string;
  readonly gate: MediaGateDeps;
  readonly service?: string;
  readonly modality?: MediaModality;
  readonly sinceMs?: number;
  readonly afterItemId?: string;
  /** The vendor named by `[multimodal] remote_vlm`, when configured. See spec § 19.1. */
  readonly remoteVendor?: string | undefined;
  readonly scheduleEmbedding?: (itemId: string) => void;
  /**
   * Where transcodes AND cloud downloads land. Omitted, no start-of-pass sweep runs (unit tests
   * that never transcode) — but a cloud candidate reaching `fetchCloudBytes` with no scratchDir is
   * a genuine caller error (production always supplies one, since it is required on
   * `BuildMediaPassDepsInput`), so `runMediaPass` throws rather than guessing a directory.
   */
  readonly scratchDir?: string;
  /** Bytes still permitted THIS RUN, across every cloud fetch (spec § 16.9). */
  readonly fetchBudgetBytes: number;
  /** Ask a cloud provider for a downsized rendition rather than the original (spec § 16.8). */
  readonly preferRenditions: boolean;
  /** The cloud arm's shared collaborators. See {@link MediaCloudDeps}. */
  readonly cloudBytes: MediaCloudDeps;
}

export type MediaPassStopReason = "completed" | "budget_exhausted" | "rate_limited";

export interface MediaPassSummary {
  readonly understood: number;
  readonly skipped: number;
  readonly skippedByReason: Readonly<Record<SkipReason, number>>;
  readonly lastItemId: string | null;
  /**
   * Why the run ended. Without this a truncated pass is indistinguishable from a finished one,
   * and the CLI cannot print resume guidance (spec § 17.3).
   *
   * `budget_exhausted` is deliberately NOT a `SkipReason`: a budget stop ends the run, and
   * recording it per-item would report artifacts that were never attempted as artifacts that
   * failed (spec § 16.10).
   */
  readonly stopReason: MediaPassStopReason;
  /** Bytes actually fetched from a connected service this run. Always 0 for a local-only pass. */
  readonly cloudBytesFetched: number;
  /**
   * The numbers behind a PRE-FLIGHT refusal, or `null` when the run was not refused up front.
   *
   * NOT optional, and that is deliberate: the pre-flight refusal is a permanent wedge by design —
   * it touches neither the cursor nor a single byte, so the SAME page is refused on every
   * subsequent run until a human raises the budget or asks for renditions. The numbers that tell
   * them which knob to move are exactly `priceRun`'s output, and until this field existed they were
   * computed and thrown away: the CLI printed generic guidance over an all-zero summary, so the one
   * screen a user sees when the pass wedges carried none of the evidence for the decision it was
   * asking them to make. An optional field would let a caller forget it and silently reproduce
   * that, which is why every disclosure field on this pass is required (spec § 16.9).
   */
  readonly preflightRefusal: PreflightRefusal | null;
}

/**
 * What a pre-flight budget refusal priced, and against what.
 *
 * `candidateCount` covers the WHOLE page, not just its cloud subset, because the refusal blocks
 * every candidate in it — a local file that needs no network at all is refused alongside the cloud
 * ones, since the pass returns before the loop starts. Reporting only the cloud count would let a
 * reader conclude their local media was still being processed.
 */
export interface PreflightRefusal {
  /** Every candidate in the refused page, local ones included. */
  readonly candidateCount: number;
  /** How many of those are cloud-backed (`sourcePath === null`) — the only ones that cost bytes. */
  readonly cloudCount: number;
  /** Summed `sourceBytes` over the cloud candidates that declare one. */
  readonly knownBytes: number;
  /** How many cloud candidates declared a size. */
  readonly knownCount: number;
  /** How many did not — priced as UNKNOWN, never folded into `knownBytes` as zero. */
  readonly unknownCount: number;
  /** The budget `knownBytes` exceeded (`[multimodal] fetch_budget_bytes`, or `--budget`). */
  readonly budgetBytes: number;
}

export interface RunPricing {
  readonly knownBytes: number;
  readonly knownCount: number;
  readonly unknownCount: number;
}

/**
 * What resolving a CLOUD candidate's bytes produced — a usable source, a per-item skip, or a
 * run-ending stop. Pulled out of {@link runMediaPass}'s loop so the cognitive load of the
 * resolve-then-fetch-then-classify sequence lives in one place, in the order it actually runs.
 */
export type CloudResolution =
  | {
      readonly kind: "source";
      readonly source: MediaSource;
      readonly rendition: RenditionMode;
      readonly cloudScratch?: string;
    }
  | { readonly kind: "skip"; readonly reason: SkipReason }
  | { readonly kind: "stop"; readonly reason: MediaPassStopReason };

/**
 * Everything one candidate's processing may change, in ONE mutable record rather than seven
 * closures. The `finally` that unlinks a cloud scratch file must run whichever arm the candidate
 * took, and a per-arm copy of this bookkeeping is how one arm quietly stops updating it.
 */
export type PassAccumulator = {
  reasons: Record<SkipReason, number>;
  understood: number;
  skipped: number;
  lastItemId: string | null;
  cloudBytesFetched: number;
  remainingBudget: number;
  stopReason: MediaPassStopReason;
};
