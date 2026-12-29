import { describe, expect, test } from "bun:test";

import { createFakeApi } from "../release/gh-api.test-helpers.ts";
import type { GitHubApi, IssueRef } from "../release/gh-api.ts";
import { markerFor } from "../release/open-health-issue.ts";
import {
  type Run,
  reportCiHealth,
  type Verdict,
  verdictOf,
  type Watch,
  watchNamed,
} from "./report-ci-health.ts";

function watch(name: string): Watch {
  const found = watchNamed(name);
  if (found === undefined) throw new Error(`no watch ${name}`);
  return found;
}
const MAIN = watch("main");
const DESKTOP = watch("desktop");
const WEEKLY = watch("weekly");

const run = (number: number): Run => ({
  number,
  event: "push",
  sha: "0123456789abcdef0123456789abcdef01234567",
  url: `https://github.example/runs/${String(number)}`,
});
const red = (...failed: string[]): Verdict => ({ kind: "red", failed });
const GREEN: Verdict = { kind: "green" };

const needs = (...results: string[]): Record<string, { result: string }> =>
  Object.fromEntries(results.map((result, i) => [`job-${String(i)}`, { result }]));

describe("verdictOf", () => {
  test.each([
    [["success"], GREEN],
    [["success", "success"], GREEN],
    [["failure"], red("job-0")],
    [["cancelled"], red("job-0")],
    [["skipped"], { kind: "none", skipped: ["job-0"] }],
    [["success", "skipped"], { kind: "none", skipped: ["job-1"] }],
    // A nightly run whose Rust job failed leaves the desktop build skipped.
    [["failure", "skipped"], red("job-0")],
    [["cancelled", "skipped"], red("job-0")],
    [["success", "failure", "cancelled"], red("job-1", "job-2")],
    // GitHub gave up on a job that waited too long for a computer: nothing was tested.
    [["abandoned", "skipped"], red("job-0 (no computer was free: run it again)")],
    [["failure", "abandoned"], red("job-0", "job-1 (no computer was free: run it again)")],
  ] as Array<[string[], Verdict]>)("%p is %p", (results, verdict) => {
    expect(verdictOf(needs(...results))).toEqual(verdict);
  });

  test.each([[{}], [null], ["success"], [[]]])("%p holds no job, so it throws", (context) => {
    expect(() => verdictOf(context)).toThrow("no job results");
  });

  test.each([
    [{ a: { result: "timed_out" } }],
    [{ a: { result: "failure" }, b: { result: "neutral" } }],
    [{ a: {} }],
    [{ a: null }],
    [{ a: "success" }],
  ])("%p has a result that is not known, so it throws", (context) => {
    expect(() => verdictOf(context)).toThrow("unknown result");
  });
});

describe("watchNamed", () => {
  test("knows the three watches, each with its own key and title", () => {
    const watches = [MAIN, DESKTOP, WEEKLY];
    expect(new Set(watches.map((w) => w.key)).size).toBe(3);
    expect(new Set(watches.map((w) => w.title)).size).toBe(3);
  });

  test.each([undefined, "", "toString", "develop"])("%p is none of them", (name) => {
    expect(watchNamed(name)).toBeUndefined();
  });
});

describe("reportCiHealth", () => {
  const onlyIssue = async (api: GitHubApi): Promise<IssueRef> => {
    const issues = await api.listOpenIssues("release-health");
    expect(issues).toHaveLength(1);
    return issues[0] as IssueRef;
  };

  test("red without an issue opens one that names the jobs, the commit and the run", async () => {
    const api = createFakeApi();
    expect(await reportCiHealth(api, MAIN, red("ci-ts", "ci-rust"), run(7))).toBe(
      "red: ci-ts, ci-rust",
    );
    expect(api.calls.createIssue).toHaveLength(1);
    expect(api.calls.createIssue[0]?.[0]).toBe("CI is red on main");
    const { body } = await onlyIssue(api);
    expect(body).toContain("**ci-ts, ci-rust**");
    expect(body).toContain("`0123456789ab`");
    expect(body).toContain("https://github.example/runs/7");
    expect(body).toContain("<!-- newest red run: 7 -->");
  });

  test("red again with the same jobs rewrites the text and does not comment", async () => {
    const api = createFakeApi();
    await reportCiHealth(api, MAIN, red("ci-ts"), run(7));
    await reportCiHealth(api, MAIN, red("ci-ts"), run(8));
    expect(api.calls.createIssue).toHaveLength(1);
    expect(api.calls.commentIssue).toHaveLength(0);
    expect((await onlyIssue(api)).body).toContain("<!-- newest red run: 8 -->");
  });

  test("red again with other jobs comments", async () => {
    const api = createFakeApi();
    await reportCiHealth(api, MAIN, red("ci-ts"), run(7));
    await reportCiHealth(api, MAIN, red("ci-rust"), run(8));
    expect(api.calls.createIssue).toHaveLength(1);
    expect(api.calls.commentIssue).toHaveLength(1);
  });

  test.each([
    ["red", red("ci-rust")],
    ["green", GREEN],
  ])("an older %s run changes nothing", async (_name, verdict) => {
    const api = createFakeApi();
    await reportCiHealth(api, MAIN, red("ci-ts"), run(8));
    const before = await onlyIssue(api);
    expect(await reportCiHealth(api, MAIN, verdict, run(7))).toBe(
      "run 8 is newer than this one (7): nothing to do",
    );
    expect(await onlyIssue(api)).toEqual(before);
    expect(api.calls.updateIssue).toHaveLength(0);
    expect(api.calls.commentIssue).toHaveLength(0);
  });

  test.each([8, 9])("a green run %p closes what run 8 opened", async (number) => {
    const api = createFakeApi();
    await reportCiHealth(api, MAIN, red("ci-ts"), run(8));
    const { number: issue } = await onlyIssue(api);
    expect(await reportCiHealth(api, MAIN, GREEN, run(number))).toBe(
      `green: closed #${String(issue)}`,
    );
    expect(await api.listOpenIssues("release-health")).toEqual([]);
  });

  test("an issue whose text lost the number is closed by any green run", async () => {
    const body = `${markerFor(MAIN.key)}\nedited by hand`;
    const api = createFakeApi({
      existingIssues: [{ number: 5, body, createdAt: "2026-12-28T00:00:00Z" }],
    });
    expect(await reportCiHealth(api, MAIN, GREEN, run(1))).toBe("green: closed #5");
  });

  test("green without an issue does nothing", async () => {
    const api = createFakeApi();
    expect(await reportCiHealth(api, MAIN, GREEN, run(1))).toBe("green, and no issue is open");
    expect(api.calls.closeIssue).toHaveLength(0);
  });

  test("a run without a verdict does not even look at the issues", async () => {
    const api = createFakeApi();
    await reportCiHealth(api, MAIN, red("ci-ts"), run(7));
    const looked = api.calls.listOpenIssues.length;
    const verdict: Verdict = { kind: "none", skipped: ["e2e-desktop"] };
    expect(await reportCiHealth(api, MAIN, verdict, run(8))).toBe(
      "no verdict, skipped: e2e-desktop",
    );
    expect(api.calls.listOpenIssues).toHaveLength(looked);
    await onlyIssue(api);
  });

  test("the text tells what to do about this watch", async () => {
    const afterAPush = createFakeApi();
    await reportCiHealth(afterAPush, MAIN, red("ci-ts"), run(7));
    expect((await onlyIssue(afterAPush)).body).toContain("the time of the merge");

    const weekly = createFakeApi();
    await reportCiHealth(weekly, WEEKLY, red("pin-freshness"), run(7));
    const { body } = await onlyIssue(weekly);
    expect(body).toContain("run of the weekly check of the organization on `main`");
    expect(body).toContain("**pin-freshness**");
    expect(body).toContain("an old action pin");
    expect(body).not.toContain("the time of the merge");
  });

  test("the watches do not touch each other's issue", async () => {
    const api = createFakeApi();
    await reportCiHealth(api, MAIN, red("ci-rust"), run(7));
    await reportCiHealth(api, DESKTOP, red("ci-rust"), run(7));
    await reportCiHealth(api, WEEKLY, red("ci-latency"), run(7));
    expect(api.calls.createIssue).toHaveLength(3);
    await reportCiHealth(api, DESKTOP, GREEN, run(8));
    await reportCiHealth(api, WEEKLY, GREEN, run(8));
    expect((await onlyIssue(api)).body).toContain(markerFor(MAIN.key));
  });

  test("a call that fails is an error, and nothing is closed", async () => {
    const api = createFakeApi();
    await reportCiHealth(api, MAIN, red("ci-ts"), run(7));
    api.listOpenIssues = () => Promise.reject(new Error("listOpenIssues: HTTP 502"));
    await expect(reportCiHealth(api, MAIN, GREEN, run(8))).rejects.toThrow("HTTP 502");
    expect(api.calls.closeIssue).toHaveLength(0);
  });
});
