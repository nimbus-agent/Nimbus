import { describe, expect, test } from "bun:test";
import { SHA, T0 } from "./__fixtures__/index-writers.ts";
import { type ReasonFacts, reasonsFor, UNSUCCESSFUL } from "./candidate-reasons.ts";
import { reasonWords } from "./candidate-words.ts";
import type { CandidateReason, CiView } from "./incident-record-types.ts";

const MIN = 60_000;
const OPEN = T0 + 30 * MIN;
const CI: CiView = {
  id: "github_actions:r1",
  title: "Deploy",
  url: null,
  service: "github_actions",
  conclusion: "success",
  atMs: T0,
  rule: "graph:built_by",
};
const ERROR = { id: "sentry:1", title: "Boom", url: null, firstSeenMs: T0 + MIN };

type Over = Partial<Omit<ReasonFacts, "deployment">> & {
  readonly deployment?: Partial<ReasonFacts["deployment"]>;
};

function codes(over: Over = {}): string[] {
  return reasons(over).map((r) => r.code);
}

function reasons({ deployment, ...over }: Over): readonly CandidateReason[] {
  return reasonsFor({
    openedAtMs: OPEN,
    deployment: {
      id: "deployment:1",
      title: "payment-service",
      url: null,
      provider: "github-actions",
      environment: "prod",
      sha: SHA,
      ref: "main",
      startedAtMs: T0,
      finishedAtMs: null,
      conclusion: "success",
      minutesBeforeOpen: 30,
      ...deployment,
    },
    newest: true,
    before: null,
    ci: null,
    errors: { total: 0, items: [] },
    ...over,
  });
}

describe("when it was", () => {
  test("the last one before the alert, or an earlier one", () => {
    expect(reasons({})).toEqual([{ code: "last_before_alert", minutes: 30 }]);
    expect(reasons({ newest: false })).toEqual([{ code: "earlier_in_window", minutes: 30 }]);
  });

  test.each<[string, number | null, boolean]>([
    ["finished after the alert", OPEN + 1, true],
    ["finished exactly at the alert", OPEN, false],
    ["finished before it", OPEN - 1, false],
    ["no finish time", null, false],
  ])("still rolling out: %s", (_name, finishedAtMs, expected) => {
    expect(codes({ deployment: { finishedAtMs } }).includes("alert_during_rollout")).toBe(expected);
  });
});

test("new errors, with how many there were in all", () => {
  expect(codes()).not.toContain("new_errors_after_start");
  expect(reasons({ errors: { total: 4, items: [ERROR] } })).toContainEqual({
    code: "new_errors_after_start",
    total: 4,
    errors: [ERROR],
  });
});

test.each<[string | null, boolean]>([
  ["failure", true],
  ["TIMED_OUT", true],
  ["success", false],
  ["skipped", false],
  ["", false],
  [null, false],
])("a CI run that ended as %p", (conclusion, expected) => {
  expect(codes({ ci: { ...CI, conclusion } }).includes("ci_run_failed")).toBe(expected);
});

test.each([...[...UNSUCCESSFUL].map((c) => [c, true] as const), ["success", false], ["", false]])(
  "a deployment reported as %p",
  (conclusion, expected) => {
    expect(codes({ deployment: { conclusion } }).includes("marked_unsuccessful")).toBe(expected);
  },
);

test.each<[string, string | null, boolean]>([
  ["the same", SHA, true],
  ["the same, cut", SHA.slice(0, 8), true],
  ["another", "b".repeat(40), false],
  ["an unknown one", "", false],
  ["none before it", null, false],
])("the commit before it: %s", (_name, sha, expected) => {
  const before = sha === null ? null : { id: "deployment:0", sha };
  expect(codes({ before }).includes("same_commit_as_before")).toBe(expected);
});

describe("the words", () => {
  const all: CandidateReason[] = [
    { code: "last_before_alert", minutes: 30 },
    { code: "earlier_in_window", minutes: 45 },
    { code: "alert_during_rollout" },
    { code: "new_errors_after_start", total: 1, errors: [ERROR] },
    { code: "new_errors_after_start", total: 4, errors: [ERROR] },
    { code: "ci_run_failed", ciRunId: "x", conclusion: "failure" },
    { code: "marked_unsuccessful", conclusion: "cancelled" },
    { code: "same_commit_as_before", deploymentId: "deployment:0" },
  ];

  test("one text each, and what speaks against it is marked", () => {
    expect(all.map(reasonWords)).toEqual([
      {
        text: "the last deployment of its service before the alert, 30 min before it",
        against: false,
      },
      { text: "45 min before the alert", against: false },
      { text: "the alert came while it was still rolling out", against: false },
      { text: "1 new error first seen after it started and before the alert", against: false },
      { text: "4 new errors first seen after it started and before the alert", against: false },
      { text: "its CI run ended as failure", against: false },
      { text: "it was reported as cancelled, so it may not have gone live", against: true },
      { text: "it shipped the same commit as the deployment before it", against: true },
    ]);
  });

  test("no percentage, and nothing is said to be the cause", () => {
    for (const { text } of all.map(reasonWords)) expect(text).not.toMatch(/%|caus/i);
  });
});
