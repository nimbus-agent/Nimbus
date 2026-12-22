/** Reads each repo's `General` ruleset from GitHub and collects the bypass actors it reports. */

import { classifyReadFailure, isRecord, runGh } from "../_gh-audit.ts";
import type { BypassActor } from "./declared-bypass.ts";

export interface ObservedRulesets {
  /** Bypass actors per repo, for every repo that could be read. */
  readonly observed: Record<string, BypassActor[]>;
  /** Repos whose read failed for a reason that says nothing about the repo. */
  readonly unreachable: string[];
  /** Repos GitHub says do not exist: a finding, not a skip. */
  readonly absentErrors: string[];
  readonly queried: number;
}

export function observeRulesets(
  repos: readonly string[],
  gh: typeof runGh = runGh,
): ObservedRulesets {
  const observed: Record<string, BypassActor[]> = {};
  const unreachable: string[] = [];
  // A confirmed 404 on the repo itself is NOT "unreachable" — that bucket is for
  // transient/indeterminate failures (5xx, rate-limit, network) that must never
  // be read as a finding. A 404 means the repo is genuinely absent (renamed or
  // deleted), which is real drift: it must exit 1, never a soft "could not
  // query" warning that leaves the gate green. Mirrors check-cla-coverage.ts's
  // classifyReadFailure handling.
  const absentErrors: string[] = [];
  let queried = 0;

  for (const repo of repos) {
    const listResult = gh([
      "gh",
      "api",
      `repos/nimbus-agent/${repo}/rulesets`,
      "--jq",
      '.[] | select(.name=="General") | .id',
    ]);
    if (!listResult.ok) {
      if (classifyReadFailure(listResult.httpStatus) === "absent") {
        absentErrors.push(
          `${repo}: repository not found (HTTP 404 on rulesets) — likely renamed or deleted; update bypass.by_repo if intentional`,
        );
      } else {
        unreachable.push(repo);
      }
      continue;
    }
    const id = listResult.stdout.trim();
    if (id === "") {
      // gh succeeded and simply found no matching ruleset — real drift, not a skip.
      queried += 1;
      observed[repo] = [];
      continue;
    }

    const detail = gh(["gh", "api", `repos/nimbus-agent/${repo}/rulesets/${id}`]);
    if (!detail.ok) {
      if (classifyReadFailure(detail.httpStatus) === "absent") {
        absentErrors.push(
          `${repo}: repository not found (HTTP 404 on rulesets/${id}) — likely renamed or deleted; update bypass.by_repo if intentional`,
        );
      } else {
        unreachable.push(repo);
      }
      continue;
    }

    queried += 1;
    const live: unknown = JSON.parse(detail.stdout);
    const actors =
      isRecord(live) && Array.isArray(live["bypass_actors"]) ? live["bypass_actors"] : [];
    observed[repo] = actors.filter(isRecord) as unknown as BypassActor[];
  }

  return { observed, unreachable, absentErrors, queried };
}
