import type { NimbusFleetJobToml } from "../config/fleet-toml.ts";
import { codeUnitCompare } from "../util/code-unit-compare.ts";
import { type BriefPairOutcome, classifyBriefPair } from "./fleet-digest/compare.ts";
import { renderFleetDigest } from "./fleet-digest/render.ts";
import { buildSweepDigest } from "./fleet-digest/sweep-digest.ts";
import type {
  FleetDigestNotCompared,
  FleetDigestResult,
  FleetJobDigest,
} from "./fleet-digest-types.ts";
import type { FleetStore } from "./fleet-store.ts";

export { compareSummaries } from "./fleet-digest/compare.ts";
export { renderFleetDigest } from "./fleet-digest/render.ts";

/**
 * The four `notCompared` populations while the job walk fills them. Derived from
 * `FleetDigestNotCompared` rather than restated — that type is the single definition of these
 * shapes; structural checking where the result is returned catches drift either way, but there is
 * no reason to keep a second copy of it here.
 */
type NotComparedTally = {
  readonly [K in keyof FleetDigestNotCompared]: FleetDigestNotCompared[K][number][];
};

/** Files one config-named job's classified brief pair into the job list or a `notCompared` population. */
function recordJobOutcome(
  acc: { readonly jobs: FleetJobDigest[]; readonly notCompared: NotComparedTally },
  outcome: BriefPairOutcome,
  ctx: {
    readonly jobId: string;
    readonly cfg: NimbusFleetJobToml | undefined;
    readonly minDelta: number;
  },
): void {
  const { jobId, cfg, minDelta } = ctx;
  const configured = cfg !== undefined;
  const nc = acc.notCompared;
  switch (outcome.kind) {
    case "no_brief":
      // Configured but no brief landed in the window at all — reported with the CONFIGURED agent
      // name, since there is no brief to read one from.
      nc.noBriefInWindow.push({ jobId, agent: cfg?.agent ?? "unknown", configured });
      return;
    case "first_observation":
      nc.firstObservation.push({
        jobId,
        briefId: outcome.current.id,
        createdAt: outcome.current.createdAt,
        configured,
      });
      return;
    case "agent_changed":
      nc.agentChanged.push({
        jobId,
        from: outcome.predecessor.agentMethod,
        to: outcome.current.agentMethod,
        configured,
      });
      return;
    case "not_summarizable":
      if (outcome.currentUnreadable) {
        nc.notSummarizable.push({
          jobId,
          briefId: outcome.current.id,
          role: "current",
          reason: `unreadable ${outcome.current.agentMethod} brief`,
          configured,
        });
      }
      if (outcome.predecessorUnreadable) {
        nc.notSummarizable.push({
          jobId,
          briefId: outcome.predecessor.id,
          role: "predecessor",
          reason: `unreadable ${outcome.predecessor.agentMethod} brief`,
          configured,
        });
      }
      return;
    case "compared": {
      const { current, predecessor } = outcome;
      acc.jobs.push({
        jobId,
        agentMethod: current.agentMethod,
        configured,
        minDelta,
        currentBriefId: current.id,
        currentCreatedAt: current.createdAt,
        predecessorBriefId: predecessor.id,
        predecessorCreatedAt: predecessor.createdAt,
        // The PAIR's span, not the window — those differ per job (spec § 2.1).
        comparisonSpanMs: current.createdAt - predecessor.createdAt,
        ...outcome.compared,
      });
    }
  }
}

/**
 * Walks the UNION of configured jobs and jobs with a live brief in the window (spec § 5.1) — not
 * either half alone: config-only drops overnight work when a job block is deleted in the morning,
 * briefs-only drops the "configured but never ran" fact. Sorts every outcome into a job digest or
 * one of four `notCompared` populations; never drops a job silently.
 *
 * A sweep job (spec § 8.1) is pulled out of that walk entirely — one job maps to MANY subjects,
 * so it cannot land in `jobs` or `notCompared`, which are both per-job-id. `sweepIds` decides
 * membership before the loop runs, from config when the job is still configured, or from a live
 * brief's subject key (non-self) once it is not — the same union-not-either-half rule as `ids`
 * above, just evaluated per job rather than globally.
 */
export function buildFleetDigest(deps: {
  store: FleetStore;
  jobs: readonly NimbusFleetJobToml[];
  windowMs: number;
  now: number;
  retentionDays: number;
}): FleetDigestResult {
  const windowStartMs = deps.now - deps.windowMs;
  const configured = new Map(deps.jobs.map((j) => [j.name, j]));
  const ids = [
    ...new Set([
      ...configured.keys(),
      ...deps.store.jobIdsWithBriefsInWindow({ windowStartMs, now: deps.now }),
    ]),
  ].sort(codeUnitCompare);

  // A job is a sweep when its config says so, OR when a live brief in the window carries a
  // subject key other than its own job id — checked for EVERY id, not only an unconfigured one.
  // A job demoted to config-named mid-window (its `sweep` key just removed) still has sweep-keyed
  // briefs sitting in the window, and short-circuiting on `cfg !== undefined` would read those
  // briefs through `briefPairForSubject({ subjectKey: jobId })`, which finds none of them and
  // reports "configured, produced nothing" — a false negative, not an absence of data.
  const sweepIds = new Set(
    ids.filter((id) => {
      const cfg = configured.get(id);
      if (cfg?.sweep !== undefined && cfg.sweep !== null) return true;
      return deps.store
        .subjectKeysWithBriefsInWindow({ jobId: id, windowStartMs, now: deps.now })
        .some((k) => k !== id);
    }),
  );

  const jobs: FleetJobDigest[] = [];
  const notCompared: NotComparedTally = {
    firstObservation: [],
    notSummarizable: [],
    noBriefInWindow: [],
    agentChanged: [],
  };

  for (const jobId of ids) {
    if (sweepIds.has(jobId)) continue;
    const cfg = configured.get(jobId);
    const minDelta = cfg?.digestMinDelta ?? 1;
    const pair = deps.store.briefPairForSubject({
      jobId,
      subjectKey: jobId,
      windowStartMs,
      now: deps.now,
    });
    recordJobOutcome({ jobs, notCompared }, classifyBriefPair(pair, minDelta), {
      jobId,
      cfg,
      minDelta,
    });
  }

  // `ids` is already `codeUnitCompare`-sorted, so `sweeps` is too.
  const sweeps = [...sweepIds].map((id) =>
    buildSweepDigest(deps, id, configured.get(id), windowStartMs),
  );

  const result = {
    windowMs: deps.windowMs,
    generatedAt: deps.now,
    jobs,
    notCompared,
    sweeps,
  };
  // One computation, two shapes. Rendering from `result` rather than from the locals is what makes
  // it impossible for `--json` and the printed digest to disagree about what moved.
  return { ...result, markdown: renderFleetDigest(result) };
}
