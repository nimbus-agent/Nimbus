/** Jobs across config layers: a bad one is dropped or disabled and named, never fatal to the rest. */

import type { EffectiveSection, LayerRef } from "../layered-merge.ts";
import {
  type FleetJobBlock,
  type FleetJobDraft,
  isEmptyDraft,
  readJobDraft,
  validateJobDraft,
} from "./job-blocks.ts";
import { FleetConfigError, type NimbusFleetJobToml } from "./schema.ts";

export type FleetJobOrigin = { readonly layer: LayerRef; readonly replaces: readonly LayerRef[] };
export type FleetDisabledJob = {
  readonly name: string;
  readonly agent: string | null;
  readonly origin: FleetJobOrigin;
};
export type FleetDroppedJob = {
  readonly name: string | null;
  readonly layer: LayerRef;
  readonly reason: string;
};
/** The check config/ cannot do itself (agent eligibility, sweep support). A reason string drops the job. */
export type FleetJobChecker = (job: NimbusFleetJobToml) => string | undefined;
export type FleetJobsResolved = {
  /** Enabled and valid: what the scheduler runs. */
  readonly jobs: NimbusFleetJobToml[];
  /** One per entry in `jobs`. */
  readonly origins: ReadonlyMap<string, FleetJobOrigin>;
  readonly disabled: FleetDisabledJob[];
  readonly dropped: FleetDroppedJob[];
};

/** `FleetJobsResolved` while it is being built: `origins` still writable. */
type FleetJobsResolving = FleetJobsResolved & { origins: Map<string, FleetJobOrigin> };

/**
 * Resolve each effective `[[fleet.job]]` block ON ITS OWN into scheduled, disabled or dropped, so
 * one bad job no longer takes the whole fleet down. A dropped higher-layer job does not bring back
 * the lower one it replaced: the merge already removed it, and an override the owner wrote is not
 * silently swapped for the one they meant to replace.
 */
export function resolveFleetJobs(
  sections: readonly EffectiveSection[],
  check?: FleetJobChecker,
): FleetJobsResolved {
  const out: FleetJobsResolving = {
    jobs: [],
    origins: new Map(),
    disabled: [],
    dropped: [],
  };
  const seen = new Set<string>();
  for (const s of sections) {
    const layer = s.blockLayer;
    if (!s.isArray || s.header !== "fleet.job" || layer === undefined) continue;
    const draft = readJobDraft(s.entries);
    if (isEmptyDraft(draft)) continue;
    const name = draft.name ?? null;
    // After the merge only same-layer copies can share a name, so the LATER one is dropped even
    // when the first copy was itself dropped.
    if (name !== null) {
      if (seen.has(name)) {
        out.dropped.push({ name, layer, reason: `[[fleet.job]] duplicate name: ${name}` });
        continue;
      }
      seen.add(name);
    }
    const parsed = validateOrDrop(draft, name, layer, out.dropped);
    if (parsed !== undefined)
      placeJobBlock(parsed, { layer, replaces: s.replaces ?? [] }, check, out);
  }
  return out;
}

/** A draft validated, or its `FleetConfigError` recorded in `dropped` (then `undefined`). */
function validateOrDrop(
  draft: FleetJobDraft,
  name: string | null,
  layer: LayerRef,
  dropped: FleetDroppedJob[],
): FleetJobBlock | undefined {
  try {
    return validateJobDraft(draft);
  } catch (err) {
    if (!(err instanceof FleetConfigError)) throw err;
    dropped.push({ name, layer, reason: err.message });
    return undefined;
  }
}

/** A valid block into disabled (a stub, or `enabled = false`), dropped (by `check`) or scheduled. */
function placeJobBlock(
  parsed: FleetJobBlock,
  origin: FleetJobOrigin,
  check: FleetJobChecker | undefined,
  out: FleetJobsResolving,
): void {
  if ("stub" in parsed) {
    out.disabled.push({ name: parsed.stub.name, agent: parsed.stub.agent, origin });
    return;
  }
  if (!parsed.enabled) {
    out.disabled.push({ name: parsed.job.name, agent: parsed.job.agent, origin });
    return;
  }
  const reason = check?.(parsed.job);
  if (reason !== undefined) {
    out.dropped.push({ name: parsed.job.name, layer: origin.layer, reason });
    return;
  }
  out.jobs.push(parsed.job);
  out.origins.set(parsed.job.name, origin);
}
