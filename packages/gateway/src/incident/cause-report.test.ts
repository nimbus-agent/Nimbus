import { describe, expect, test } from "bun:test";
import { buildCandidate } from "./__fixtures__/candidates.ts";
import { type CauseCase, causeReport, type Truth, truthOf } from "./cause-report.ts";
import type { CandidateReason, ChangeCandidate } from "./incident-record-types.ts";

const FAILED: CandidateReason = { code: "marked_unsuccessful", conclusion: "failure" };
const SAME: CandidateReason = { code: "same_commit_as_before", deploymentId: "x" };
const LAST = buildCandidate("last", 5);
const OLDER = buildCandidate("older", 20);
const OTHER = buildCandidate("other", 9, { group: "dependency", service: "ledger" });

const is = (...ids: string[]): Truth => ({
  deploymentIds: ids.map((id) => `deployment:${id}`),
  none: false,
});
const NONE: Truth = { deploymentIds: [], none: true };
const marked = (
  truth: Truth | null,
  candidates: readonly ChangeCandidate[] = [LAST, OLDER, OTHER],
): CauseCase => ({
  origin: "stored",
  candidates,
  truth: { marked: truth, undone_by_people: null, undone_by_nimbus: null },
});
const times = (n: number, c: CauseCase): CauseCase[] => Array.from({ length: n }, () => c);
const of = (cases: readonly CauseCase[]) => causeReport(cases).marked;

describe("how often each answer was right", () => {
  test("a planted set with known answers", () => {
    const failedLast = { ...LAST, reasons: [FAILED] };
    const sameLast = { ...LAST, reasons: [SAME] };
    const report = of([
      ...times(5, marked(is("last"))),
      ...times(2, marked(is("older"), [failedLast, OLDER])),
      marked(is("older"), [sameLast, OLDER]),
      marked(is("other")),
      marked(NONE),
    ]);
    expect(report).toEqual({
      known: 10,
      unlisted: 0,
      outdated: 0,
      severalUndone: 0,
      comparable: 10,
      was: { last: 5, earlier: 3, dependency: 1, none: 1 },
      rules: { newest: 5, skip_unsuccessful: 7, skip_same_commit: 6 },
    });
  });

  test("rules are compared from 10 incidents on", () => {
    expect(of(times(9, marked(is("last")))).rules).toBeNull();
    expect(of(times(9, marked(is("last")))).was.last).toBe(9);
    expect(of(times(10, marked(is("last")))).rules).toMatchObject({ newest: 10 });
  });

  test("a rule that picks nothing, or anything when it was none, is not right", () => {
    const allFailed = marked(is("last"), [
      { ...LAST, reasons: [FAILED] },
      { ...OLDER, reasons: [FAILED] },
    ]);
    expect(of(times(10, allFailed)).rules).toEqual({
      newest: 10,
      skip_unsuccessful: 0,
      skip_same_commit: 10,
    });
    expect(of(times(10, marked(NONE))).rules).toEqual({
      newest: 0,
      skip_unsuccessful: 0,
      skip_same_commit: 0,
    });
    const onlyOthers = marked(is("other"), [OTHER, { ...OTHER, deployment: LAST.deployment }]);
    expect(of(times(10, onlyOthers)).rules?.newest).toBe(0);
  });

  test("one deployment alone compares nothing; several answers and an unlisted one neither", () => {
    expect(of([marked(is("last"), [LAST])])).toMatchObject({ known: 1, comparable: 0 });
    expect(of([marked(is("last", "older"))])).toMatchObject({
      known: 1,
      severalUndone: 1,
      comparable: 0,
    });
    expect(of([marked(is("gone"))])).toMatchObject({ known: 1, unlisted: 1, comparable: 0 });
    expect(of([marked(null)])).toMatchObject({ known: 0, comparable: 0 });
  });

  test("the three kinds of truth stay apart", () => {
    const both: CauseCase = {
      origin: "stored",
      candidates: [LAST, OLDER],
      truth: { marked: is("last"), undone_by_people: is("older"), undone_by_nimbus: null },
    };
    const report = causeReport([both]);
    expect(report.marked.was).toMatchObject({ last: 1, earlier: 0 });
    expect(report.undone_by_people.was).toMatchObject({ last: 0, earlier: 1 });
    expect(report.undone_by_nimbus.known).toBe(0);
  });
});

describe("what counts as undone", () => {
  const [OPEN, CLOSED] = [1_000, 2_000];
  const people = (atMs: number) =>
    ({ by: "redeployment", atMs, deploymentId: "d", title: "t", url: null }) as const;
  const revert = (atMs: number) =>
    ({ by: "revert", atMs, prId: "p", title: "t", url: null }) as const;
  const nimbus = (atMs: number) => ({ by: "nimbus_rollback", atMs, proposalId: "p" }) as const;
  const truth = (undone: Parameters<typeof truthOf>[0]["undone"], closedAtMs: number | null) =>
    truthOf({ mark: null, openedAtMs: OPEN, undone }, closedAtMs);

  test("from the alert until the incident closed, both ends included", () => {
    for (const [atMs, counts] of [
      [999, false],
      [1_000, true],
      [2_000, true],
      [2_001, false],
    ] as const) {
      const got = truth({ a: [people(atMs)] }, CLOSED).undone_by_people;
      expect(got, String(atMs)).toEqual(counts ? { deploymentIds: ["a"], none: false } : null);
    }
    expect(truth({ a: [people(1_500)] }, null).undone_by_people).toBeNull();
  });

  test("the earlier commit that Nimbus's own rollback brought back is not people's doing", () => {
    expect(truth({ a: [nimbus(1_100), people(1_200)] }, CLOSED)).toMatchObject({
      undone_by_people: null,
      undone_by_nimbus: { deploymentIds: ["a"] },
    });
    // Neither a revert after it, nor what people deployed before it.
    for (const all of [
      [nimbus(1_100), revert(1_200)],
      [people(1_050), nimbus(1_100)],
    ]) {
      expect(truth({ a: all }, CLOSED).undone_by_people).not.toBeNull();
    }
  });

  test("a deployment undone in two ways is one; Nimbus's own rollback is another kind", () => {
    const got = truth({ a: [people(1_100), revert(1_200), nimbus(1_300)], b: [] }, CLOSED);
    expect(got).toEqual({
      marked: null,
      undone_by_people: { deploymentIds: ["a"], none: false },
      undone_by_nimbus: { deploymentIds: ["a"], none: false },
    });
  });

  test("the owner's mark, whatever was undone", () => {
    const at = { recordVersion: 1, decidedAtMs: 1, olderVersion: false };
    const read = { openedAtMs: OPEN, undone: {} };
    const none = { ...at, verdict: "none" } as const;
    expect(truthOf({ ...read, mark: none }, null).marked).toEqual(NONE);
    // "None of these" was said of a list that may be another one by now.
    const older = truthOf({ ...read, mark: { ...none, olderVersion: true } }, null).marked;
    expect(older).toEqual({ ...NONE, outdated: true });
    expect(of([marked(older)])).toMatchObject({ known: 1, outdated: 1, comparable: 0 });
    const one = { ...at, verdict: "deployment", deploymentId: "a" } as const;
    expect(truthOf({ ...read, mark: one }, null).marked).toEqual({
      deploymentIds: ["a"],
      none: false,
    });
  });
});
