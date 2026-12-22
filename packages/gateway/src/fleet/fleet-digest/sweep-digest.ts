/** The digest of one sweep job: each subject compared, and how the rotation stands against retention. */

import { type NimbusFleetJobToml, SWEEP_KINDS, type SweepKind } from "../../config/fleet-toml.ts";
import type {
  FleetDigestSubjectRef,
  FleetSweepDigest,
  FleetSweepSubjectDigest,
} from "../fleet-digest-types.ts";
import type { FleetStore } from "../fleet-store.ts";
import { type BriefPairOutcome, classifyBriefPair } from "./compare.ts";

const DAY_MS = 86_400_000;

function kindFromKey(key: string): SweepKind | null {
  const prefix = key.slice(0, key.indexOf(":"));
  return (SWEEP_KINDS as readonly string[]).includes(prefix) ? (prefix as SweepKind) : null;
}

/** A sweep job's per-subject populations, in ONE record the subject walk fills. */
interface SweepTally {
  agentMethod: string;
  readonly moved: FleetSweepSubjectDigest[];
  readonly firstObservationKeys: string[];
  readonly notSummarizable: FleetDigestSubjectRef[];
  readonly agentChanged: FleetDigestSubjectRef[];
  unchangedCount: number;
  unchangedWithinThresholdCount: number;
}

interface SweepSubjectCtx {
  readonly jobId: string;
  readonly subjectKey: string;
  readonly configured: boolean;
  readonly minDelta: number;
}

/** Files one subject's classified brief pair into the sweep's tally. */
function recordSweepSubject(
  tally: SweepTally,
  outcome: BriefPairOutcome,
  ctx: SweepSubjectCtx,
): void {
  if (outcome.kind === "no_brief") return;
  tally.agentMethod = outcome.current.agentMethod;
  const { subjectKey } = ctx;
  switch (outcome.kind) {
    case "first_observation":
      tally.firstObservationKeys.push(subjectKey);
      return;
    case "agent_changed":
      tally.agentChanged.push({
        subjectKey,
        briefId: outcome.current.id,
        reason: `${outcome.predecessor.agentMethod} → ${outcome.current.agentMethod}, not comparable`,
      });
      return;
    case "not_summarizable":
      if (outcome.currentUnreadable) {
        tally.notSummarizable.push({
          subjectKey,
          briefId: outcome.current.id,
          reason: `unreadable ${outcome.current.agentMethod} brief (current)`,
        });
      }
      if (outcome.predecessorUnreadable) {
        tally.notSummarizable.push({
          subjectKey,
          briefId: outcome.predecessor.id,
          reason: `unreadable ${outcome.predecessor.agentMethod} brief (predecessor)`,
        });
      }
      return;
    case "compared":
      recordSweepComparison(tally, outcome, ctx);
  }
}

/** A compared subject is counted when it did not move, and reported in full when it did. */
function recordSweepComparison(
  tally: SweepTally,
  outcome: Extract<BriefPairOutcome, { kind: "compared" }>,
  ctx: SweepSubjectCtx,
): void {
  const { current, predecessor, compared } = outcome;
  if (compared.status === "unchanged") {
    tally.unchangedCount += 1;
    return;
  }
  if (compared.status === "unchanged_within_threshold") {
    tally.unchangedWithinThresholdCount += 1;
    return;
  }
  tally.moved.push({
    jobId: ctx.jobId,
    subjectKey: ctx.subjectKey,
    agentMethod: current.agentMethod,
    configured: ctx.configured,
    minDelta: ctx.minDelta,
    currentBriefId: current.id,
    currentCreatedAt: current.createdAt,
    predecessorBriefId: predecessor.id,
    predecessorCreatedAt: predecessor.createdAt,
    comparisonSpanMs: current.createdAt - predecessor.createdAt,
    ...compared,
  });
}

/**
 * Spec § 8.1's rotation-vs-retention estimate: how many runs (and how long) one full pass over the
 * job's subjects takes, against how long a brief is kept. Null wherever an input is unknown.
 */
function rotationVsRetention(
  subjectsTotal: number | null,
  cfg: NimbusFleetJobToml | undefined,
  retentionDays: number,
): Pick<
  FleetSweepDigest,
  "rotationRunsEstimate" | "rotationMsEstimate" | "retentionMs" | "rotationExceedsRetention"
> {
  const sweep = cfg?.sweep ?? null;
  const rotationRunsEstimate =
    subjectsTotal === null || sweep === null ? null : Math.ceil(subjectsTotal / sweep.maxSubjects);
  const rotationMsEstimate =
    rotationRunsEstimate === null || cfg === undefined
      ? null
      : rotationRunsEstimate * cfg.intervalSeconds * 1000;
  const retentionMs = retentionDays * DAY_MS;
  return {
    rotationRunsEstimate,
    rotationMsEstimate,
    retentionMs,
    rotationExceedsRetention: rotationMsEstimate !== null && rotationMsEstimate > retentionMs,
  };
}

/**
 * One sweep job's grouped outcomes across every subject with a live brief in the window (spec
 * § 8.1). Mirrors `buildFleetDigest`'s per-job loop, scoped to subjects rather than job ids, and
 * shares the same four-way classification (moved / unchanged / first observation / not
 * summarizable / agent changed) plus the rotation-vs-retention estimate from sweep state.
 */
export function buildSweepDigest(
  deps: { store: FleetStore; now: number; retentionDays: number },
  jobId: string,
  cfg: NimbusFleetJobToml | undefined,
  windowStartMs: number,
): FleetSweepDigest {
  const keys = deps.store.subjectKeysWithBriefsInWindow({ jobId, windowStartMs, now: deps.now });
  const configured = cfg !== undefined;
  const minDelta = cfg?.digestMinDelta ?? 1;
  const tally: SweepTally = {
    agentMethod: cfg === undefined ? "unknown" : `agents.${cfg.agent}`,
    moved: [],
    firstObservationKeys: [],
    notSummarizable: [],
    agentChanged: [],
    unchangedCount: 0,
    unchangedWithinThresholdCount: 0,
  };

  for (const subjectKey of keys) {
    const pair = deps.store.briefPairForSubject({
      jobId,
      subjectKey,
      windowStartMs,
      now: deps.now,
    });
    recordSweepSubject(tally, classifyBriefPair(pair, minDelta), {
      jobId,
      subjectKey,
      configured,
      minDelta,
    });
  }

  const subjectsTotal = deps.store.loadSweepState(jobId)?.subjectsTotal ?? null;
  const rotation = rotationVsRetention(subjectsTotal, cfg, deps.retentionDays);
  const firstKey = keys.find((k) => k !== jobId);
  return {
    jobId,
    agentMethod: tally.agentMethod,
    sweepKind: cfg?.sweep?.kind ?? (firstKey === undefined ? null : kindFromKey(firstKey)),
    configured,
    subjectsTotal,
    subjectsSweptInWindow: keys.length,
    rotationRunsEstimate: rotation.rotationRunsEstimate,
    rotationMsEstimate: rotation.rotationMsEstimate,
    retentionMs: rotation.retentionMs,
    rotationExceedsRetention: rotation.rotationExceedsRetention,
    moved: tally.moved,
    unchangedCount: tally.unchangedCount,
    unchangedWithinThresholdCount: tally.unchangedWithinThresholdCount,
    firstObservationKeys: tally.firstObservationKeys,
    notSummarizable: tally.notSummarizable,
    agentChanged: tally.agentChanged,
    noBriefInWindow: keys.length === 0,
  };
}
