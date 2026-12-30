/** The CI runs that deployed something, with the two runs of one commit joined where two pipelines reported it. */

import { forgeOf } from "../dora-config.ts";
import type { Deploy } from "./types.ts";

const HOUR_MS = 3_600_000;

export type CiRun = {
  readonly deploy: Deploy;
  readonly service: string;
  readonly externalId: string;
  readonly address: string | null;
  readonly repo: string | null;
};

/** One deployment: one run, or the two that describe it, the earlier first. */
export type Rollout = readonly [CiRun, ...CiRun[]];

type Pair = { readonly runs: readonly [CiRun, CiRun]; readonly distance: number };

/** What GitHub Actions and Azure Pipelines both say of a deployment of code on GitHub. */
function codeOf({ service, repo, deploy }: CiRun): string | null {
  if (repo === null || deploy.sha === null || forgeOf(service, repo) !== "github") return null;
  return `${repo.toLowerCase()}@${deploy.sha}`;
}

const inOrder = (a: CiRun, b: CiRun): number =>
  a.deploy.startedAt - b.deploy.startedAt || (a.deploy.id < b.deploy.id ? -1 : 1);

/** Azure's runs by the code they deployed. */
function azureByCode(runs: readonly CiRun[]): Map<string, CiRun[]> {
  const byCode = new Map<string, CiRun[]>();
  for (const run of runs.filter((r) => r.service === "azure_devops")) {
    const code = codeOf(run);
    if (code !== null) byCode.set(code, [...(byCode.get(code) ?? []), run]);
  }
  return byCode;
}

function pairOf(run: CiRun, twin: CiRun): Pair {
  return {
    runs: inOrder(run, twin) < 0 ? [run, twin] : [twin, run],
    distance: Math.abs(run.deploy.startedAt - twin.deploy.startedAt),
  };
}

/** An hour, not a day: one commit may go to two environments on one day. */
function pairsOf(runs: readonly CiRun[]): Pair[] {
  const azure = azureByCode(runs);
  return runs
    .filter((run) => run.service === "github_actions")
    .flatMap((run) => (azure.get(codeOf(run) ?? "") ?? []).map((twin) => pairOf(run, twin)))
    .filter((pair) => pair.distance <= HOUR_MS);
}

/**
 * Each run once, alone or with its twin. The nearest two are joined first; of two pairs equally near, the one that
 * began earlier.
 */
export function rolloutsOf(runs: readonly CiRun[]): Rollout[] {
  const pairs = pairsOf(runs).sort(
    (a, b) =>
      a.distance - b.distance || inOrder(a.runs[0], b.runs[0]) || inOrder(a.runs[1], b.runs[1]),
  );
  const joined = new Set<CiRun>();
  const rollouts: Rollout[] = [];
  for (const pair of pairs) {
    if (pair.runs.some((run) => joined.has(run))) continue;
    rollouts.push(pair.runs);
    for (const run of pair.runs) joined.add(run);
  }
  return [...rollouts, ...runs.filter((run) => !joined.has(run)).map((run): Rollout => [run])];
}
