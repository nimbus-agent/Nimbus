import type { Database } from "bun:sqlite";
import type { GapNote } from "@nimbus-dev/sdk";

import { distinctPrServiceColumns, type ServiceConfig } from "../metrics/dora-config.ts";
import {
  selectChangeForDeployment,
  selectCiRunForDeployment,
  whyNoCiRun,
} from "./_lib/deployment-links.ts";
import { emitBriefWithSynthesis } from "./_lib/emit-brief.ts";
import {
  readPagerdutySyncFreshness,
  selectLastDeploymentBefore,
  selectPriorIncidents,
  selectServiceMessages,
  type Window,
} from "./_lib/oncall-queries.ts";
import type {
  OncallBrief,
  OncallIncident,
  OncallOtherIncident,
  OncallSelection,
} from "./_lib/oncall-types.ts";
import type { SynthesisRunner } from "./_lib/synthesis-llm.ts";
import { resolveBinding } from "./oncall/binding.ts";
import {
  noCiRunGap,
  noOpenTimeGap,
  noShiftDataGap,
  runtimeGaps,
  substrateGaps,
} from "./oncall/gaps.ts";
import { onCallNowFor } from "./oncall/on-call-now.ts";
import { type SelectIncidentOpts, selectIncident } from "./oncall/select-incident.ts";

export {
  OncallIdentityUnresolvedError,
  OncallIncidentNotFoundError,
  OncallNoActiveIncidentError,
} from "./oncall/refusals.ts";

/**
 * Display cap for the chat lane, matching `standup`'s.
 *
 * `counts` keeps the true pre-cap total either way, so `counts.messages - messages.length`
 * recovers exactly how many were dropped and nothing is hidden.
 */
export const ONCALL_MESSAGE_CAP = 50;

/**
 * How many earlier incidents on the same service to list.
 *
 * Far lower than the message cap and deliberately so: this lane answers "does this keep
 * happening", and the answer is legible at ten and noise at fifty. `counts.priorIncidents` still
 * carries the true total, so a service with forty prior incidents reports forty beside a
 * ten-entry list — which is the number that actually matters here.
 */
export const ONCALL_PRIOR_INCIDENT_CAP = 10;

/**
 * The default chat lookback, matching the roadmap row's "Slack threads … in the last 24 h".
 *
 * Scoped to chat ALONE, not to the brief. The deploy, change and prior-incident lanes are
 * anchored to the incident's own open time and are not windowed by this at all — a deploy six
 * hours before the alert is the whole point of that lane, and a prior incident from March is the
 * whole point of the other.
 */
export const ONCALL_DEFAULT_CHAT_LOOKBACK_MS = 86_400_000;

export type BuildOncallArgs = {
  readonly db: Database;
  readonly nowMs: number;
  /** A lookback DURATION for the CHAT lane only — see `ONCALL_DEFAULT_CHAT_LOOKBACK_MS`. */
  readonly chatLookbackMs: number;
  readonly incident: OncallIncident;
  readonly selection: OncallSelection;
  readonly otherActiveIncidents: readonly OncallOtherIncident[];
  readonly serviceConfigs: readonly ServiceConfig[];
  /**
   * A `performance.now()` ORIGIN, not an elapsed duration — `latencyMs` is computed at the END of
   * the builder, exactly as `standup.ts` and `changelog.ts` do. Taking the elapsed time as an
   * INPUT is the defect this shape prevents, and it shipped on `changelog` once: an expression
   * written in the caller's object literal is evaluated BEFORE the function body runs, so it
   * times argument resolution and publishes ~0 ms.
   */
  readonly startedAtMs: number;
};

/**
 * Assemble the brief around an already-selected incident.
 *
 * **Sequential, not `AgentCoordinator`.** `bun:sqlite` is a SYNCHRONOUS binding, so wrapping
 * these lanes in `Promise.all` would execute them one after another on the same thread exactly as
 * they run here while adding sub-agent bookkeeping for zero concurrency. `standup.ts` and
 * `changelog.ts` are sequential for the same reason.
 *
 * The lanes are also genuinely ORDERED rather than merely co-located: the change and CI lanes
 * read fields of the deployment the lane above them found, so there is nothing to parallelise
 * even in principle.
 */
export function buildOncallBrief(args: BuildOncallArgs): OncallBrief {
  const w: Window = { fromMs: args.nowMs - args.chatLookbackMs, toMs: args.nowMs };
  const { binding, cfg } = resolveBinding(args.incident, args.serviceConfigs);
  const freshness = readPagerdutySyncFreshness(args.db, args.nowMs);
  const onCallNow = onCallNowFor(args.db, args.nowMs, binding.pagerdutyServiceId);

  // Anchored on the incident's OPEN time, never on `now`: "the last deploy before the alert" is
  // the question, and anchoring on now would return a deploy that shipped DURING the incident —
  // quite possibly the fix — presented as its likely cause.
  const anchorMs = args.incident.openedAtMs;

  const deployment =
    cfg === null || anchorMs === null
      ? null
      : selectLastDeploymentBefore(args.db, cfg.serviceId, cfg.deployEnvironments, anchorMs);

  const change =
    deployment === null || cfg === null
      ? null
      : (selectChangeForDeployment(args.db, deployment, distinctPrServiceColumns(cfg.repos))
          ?.change ?? null);

  const ciRun =
    deployment === null ? null : (selectCiRunForDeployment(args.db, deployment)?.ciRun ?? null);

  // Keyed on the NIMBUS service name rather than the PagerDuty id: an engineer types "checkout"
  // in Slack, never "PXXXXXX". With no binding there is no name to search for and the lane is
  // correctly empty — `runtimeGaps` says so.
  const allMessages =
    binding.nimbusServiceId === null
      ? []
      : selectServiceMessages(args.db, w, binding.nimbusServiceId);

  const allPrior =
    binding.pagerdutyServiceId === null || anchorMs === null
      ? []
      : selectPriorIncidents(
          args.db,
          binding.pagerdutyServiceId,
          anchorMs,
          args.incident.id,
          // Over-fetch by one so the true total is known to be "more than the cap" without a
          // second COUNT query — `counts` reports the pre-cap figure, so it must be able to
          // exceed the cap. See `OncallCounts`.
          ONCALL_PRIOR_INCIDENT_CAP + 1,
        );

  const messages = allMessages.slice(0, ONCALL_MESSAGE_CAP);
  const priorIncidents = allPrior.slice(0, ONCALL_PRIOR_INCIDENT_CAP);

  const gaps: GapNote[] = [
    ...substrateGaps(),
    ...runtimeGaps({
      binding,
      cfg,
      hasDeployment: deployment !== null,
      hasChange: change !== null,
    }),
    ...(deployment === null || ciRun !== null
      ? []
      : [noCiRunGap(whyNoCiRun(args.db, deployment), deployment.provider)]),
    ...(onCallNow?.status === "no_data" ? [noShiftDataGap()] : []),
    ...(anchorMs === null ? [noOpenTimeGap()] : []),
  ];

  return {
    kind: "oncall",
    agentVersion: 1,
    generatedAt: args.nowMs,
    // Computed HERE, after the lanes — see `BuildOncallArgs.startedAtMs`.
    latencyMs: Math.round(performance.now() - args.startedAtMs),
    gaps,
    query: { sinceMs: w.fromMs, nowMs: args.nowMs },
    selection: args.selection,
    incident: args.incident,
    otherActiveIncidents: args.otherActiveIncidents,
    syncFreshness: freshness,
    onCallNow,
    binding,
    deployment,
    change,
    ciRun,
    messages,
    priorIncidents,
    // TRUE, pre-cap totals — deliberately NOT the listed lengths. `allPrior` is itself capped at
    // `CAP + 1`, so this saturates rather than reporting an exact forty; that is disclosed by the
    // truncation line rather than overstated as a precise count the query did not make.
    counts: { messages: allMessages.length, priorIncidents: allPrior.length },
    truncatedCount:
      allMessages.length - messages.length + (allPrior.length - priorIncidents.length),
  };
}

export type EmitOncallOpts = SelectIncidentOpts & {
  readonly sessionId: string;
  readonly chatLookbackMs?: number;
  readonly notify: (method: string, params: unknown) => void;
  readonly runner?: SynthesisRunner;
};

/**
 * Select the incident, then build and emit the brief.
 *
 * Selection happens BEFORE `emitBriefWithSynthesis`, so a refusal is a JSON-RPC error the CLI
 * exits on rather than an `oncall.briefError` notification carrying an empty brief — the same
 * ordering `standup.ts` uses for its identity refusal, and for the same reason.
 */
export async function emitOncallBrief(opts: EmitOncallOpts): Promise<{ sessionId: string }> {
  // The ORIGIN the builder measures against, taken before any work begins — including identity
  // resolution, which spawns `git` and is a real part of the latency the footer reports.
  // `performance.now()` rather than `Date.now()`: a monotonic clock cannot be walked backwards by
  // an NTP step mid-brief.
  const startedAtMs = performance.now();
  const picked = await selectIncident(opts);

  return await emitBriefWithSynthesis<OncallBrief>({
    sessionId: opts.sessionId,
    briefReadyMethod: "oncall.briefReady",
    briefErrorMethod: "oncall.briefError",
    notify: opts.notify,
    ...(opts.runner === undefined ? {} : { runner: opts.runner }),
    buildBrief: () =>
      buildOncallBrief({
        db: opts.db,
        nowMs: Date.now(),
        chatLookbackMs: opts.chatLookbackMs ?? ONCALL_DEFAULT_CHAT_LOOKBACK_MS,
        incident: picked.incident,
        selection: picked.selection,
        otherActiveIncidents: picked.others,
        serviceConfigs: opts.serviceConfigs,
        startedAtMs,
      }),
  });
}
