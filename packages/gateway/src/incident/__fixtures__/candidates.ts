import type { ChangeCandidate } from "../incident-record-types.ts";
import type { RecordCandidates } from "../record-candidates.ts";

const MIN = 60_000;
export const CANDIDATES_OPEN = Date.UTC(2026, 10, 10, 12, 0);

/** One candidate; `minutes` before the alert. */
export function buildCandidate(
  id: string,
  minutes: number,
  over: Partial<ChangeCandidate> = {},
): ChangeCandidate {
  return {
    group: "own",
    service: "payment-service",
    deployment: {
      id: `deployment:${id}`,
      title: `Deploy ${id}`,
      url: `https://ci.test/${id}`,
      provider: "github-actions",
      environment: "prod",
      sha: "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678",
      ref: "main",
      startedAtMs: CANDIDATES_OPEN - minutes * MIN,
      finishedAtMs: null,
      conclusion: "success",
      minutesBeforeOpen: minutes,
    },
    runIdKnown: true,
    pr: null,
    ci: null,
    reasons: [{ code: "earlier_in_window", minutes }],
    ...over,
  };
}

/** One entry under each heading, with every kind of line. */
export function buildRecordCandidates(over: Partial<RecordCandidates> = {}): RecordCandidates {
  const last = buildCandidate("last", 5, {
    pr: {
      id: "github:pr1",
      title: "Faster charge",
      url: "https://git.test/1",
      service: "github",
      mergedAtMs: null,
      additions: 1,
      deletions: 1,
      changedFiles: 1,
      rule: "merge_commit_sha",
    },
    ci: {
      id: "github_actions:r1",
      title: "Release",
      url: "https://ci.test/run",
      service: "github_actions",
      conclusion: "timed_out",
      atMs: CANDIDATES_OPEN,
      rule: "graph:built_by",
    },
    reasons: [
      { code: "last_before_alert", minutes: 5 },
      {
        code: "new_errors_after_start",
        total: 3,
        errors: [
          { id: "sentry:1", title: "Boom", url: "https://sentry.test/1", firstSeenMs: 1 },
          { id: "sentry:2", title: "Bang", url: null, firstSeenMs: 2 },
        ],
      },
      { code: "ci_run_failed", ciRunId: "github_actions:r1", conclusion: "timed_out" },
      { code: "same_commit_as_before", deploymentId: "deployment:first" },
    ],
  });
  const first = buildCandidate("first", 40);
  const other = buildCandidate("other", 20, { group: "dependency", service: "ledger" });
  return {
    status: "stored",
    openedAtMs: CANDIDATES_OPEN,
    list: { items: [last, first, other], ownTotal: 4, dependencyTotal: 1 },
    undone: {
      "deployment:first": [
        {
          by: "redeployment",
          atMs: CANDIDATES_OPEN + 12 * MIN,
          deploymentId: "deployment:back",
          title: "Deploy back",
          url: "https://ci.test/back",
        },
      ],
      "deployment:last": [
        { by: "nimbus_rollback", atMs: CANDIDATES_OPEN - 2 * MIN, proposalId: "prp_1" },
      ],
    },
    gaps: [],
    mark: null,
    ...over,
  };
}
