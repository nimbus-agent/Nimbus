/** Walks the scanned runs and reads every cross-platform leg's annotations. */

import { flakyTestsForLeg, type LegRetry, parseAnnotations } from "./annotations.ts";
import { type Gh, parseCheckRuns, parseWorkflowRuns, selectRuns } from "./github-api.ts";

/** Parallel `gh` processes. Low enough to stay clear of GitHub's secondary rate limits. */
const CONCURRENCY = 4;

// ── Runs, legs and check runs ─────────────────────────────────────────────────────────────────

const PR_LEG = /^PR quality — Cross-platform \(([^(){}]+)\)$/;
/** The push legs, `windows-2025, 1/2` or `macos-15`; the Linux one never retries, so it is not read. */
const PUSH_LEG = /(?:^|\/ )Unit \+ Coverage — ((?:macos|windows)-[\w.-]+(?:, \d+\/\d+)?)$/;

/** The leg a check run is, by its name — or `undefined` when it is not a retrying test leg. */
export function legLabel(checkRunName: string): string | undefined {
  const pr = PR_LEG.exec(checkRunName)?.[1];
  if (pr !== undefined) return pr;
  const push = PUSH_LEG.exec(checkRunName)?.[1];
  return push === undefined ? undefined : `${push} (push)`;
}

async function mapConcurrent<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const i = next;
      next += 1;
      out[i] = await fn(items[i] as T);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

// ── Collection ────────────────────────────────────────────────────────────────────────────────

export interface LegResult extends LegRetry {
  /** The job page. */
  readonly url: string;
  /** `windows-2025, 2/2`, `macos-15`, `windows-2025, 1/2 (push)`, … */
  readonly leg: string;
  readonly event: string;
  readonly runCreatedAt: string;
}

export interface Collected {
  readonly runs: { readonly pullRequest: number; readonly push: number; readonly skipped: number };
  /** Retrying test legs that ran to a conclusion. */
  readonly legsRan: number;
  /** One per leg whose annotations were read. */
  readonly legs: readonly LegResult[];
}

/**
 * The window's `CI` runs → their retrying test legs → the annotations of each leg that ran to a
 * conclusion and has any. `filter=all` keeps the legs of every attempt of a re-run workflow, each
 * a real run of the suite; a job that a re-run merely copied carries no annotations and is skipped.
 */
export async function collectLegs(gh: Gh, repo: string, since: string): Promise<Collected> {
  const created = encodeURIComponent(`>=${since}`);
  const runsPath = `repos/${repo}/actions/workflows/ci.yml/runs?created=${created}&per_page=100&exclude_pull_requests=true`;
  const { kept, skipped } = selectRuns(parseWorkflowRuns(await gh.pages(runsPath)), since);

  const perRun = await mapConcurrent(kept, CONCURRENCY, async (run) => {
    const path = `repos/${repo}/check-suites/${String(run.checkSuiteId)}/check-runs?per_page=100&filter=all`;
    return parseCheckRuns(await gh.pages(path)).flatMap((checkRun) => {
      const leg = legLabel(checkRun.name);
      return leg === undefined ? [] : [{ run, checkRun, leg }];
    });
  });
  const ran = perRun
    .flat()
    .filter((l) => l.checkRun.conclusion === "success" || l.checkRun.conclusion === "failure");

  const legs = await mapConcurrent(
    ran.filter((l) => l.checkRun.annotationsCount > 0),
    CONCURRENCY,
    async ({ run, checkRun, leg }): Promise<LegResult> => {
      const path = `repos/${repo}/check-runs/${String(checkRun.id)}/annotations?per_page=100`;
      const annotations = parseAnnotations(await gh.pages(path));
      return {
        url: checkRun.url,
        leg,
        event: run.event,
        runCreatedAt: run.createdAt,
        ...flakyTestsForLeg(annotations, checkRun.conclusion),
      };
    },
  );

  return {
    runs: {
      pullRequest: kept.filter((r) => r.event === "pull_request").length,
      push: kept.filter((r) => r.event === "push").length,
      skipped,
    },
    legsRan: ran.length,
    legs,
  };
}
