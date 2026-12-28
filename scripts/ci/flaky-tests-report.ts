#!/usr/bin/env bun
// scripts/ci/flaky-tests-report.ts — keep ONE GitHub issue listing the tests that are flaky on CI.
//
// The macOS and Windows test legs retry a failed suite once. When the retry passes, the leg goes
// green and the failure survives only as a warning annotation on that one job, which nobody
// aggregates — so a test can fail on half the runs of a week, cost a re-run every time, and never
// once turn anything red. This script reads those annotations across the window and keeps a
// single issue (`Flaky tests on CI`, label `flaky-tests`) listing them, worst first. It runs
// nightly from `.github/workflows/flaky-tests.yml`.
//
// THE SIGNAL is check-run annotations, not the JUnit artifacts: those are 5–9 MB per leg and
// reading them nightly would cost gigabytes a day, while an annotation list is one small request.
// Two formats are read:
//   - structured, from `scripts/ci/test-with-retry.ts`: a `Retry masked a failure` or
//     `Retry did not help` warning first, then one `Flaky test` warning per test that failed on
//     attempt 1 and passed on the retry (`file=`, `line=`, message `<describe > … > name> (<Type>)`),
//     and on a final failure one `Test failed` error per test still failing (or `Test run failed`);
//   - legacy, from the shell loop it replaced: `Flaky test` warnings whose message is Bun's raw
//     `(fail) <name> [<ms>ms]` line, no file, printed after attempt 1 failed — BEFORE the retry
//     ran, so on their own they say "failed once", not "flaky".
//
// WHAT COUNTS: a test counts once per leg run whose retry passed it. A structured `Flaky test`
// already means that — unless the retry failed without naming a single failing test (killed by
// the time cap, crashed, or an error outside any test), when the emitter still lists every
// attempt-1 failure as flaky although nothing says the retry passed them; those are not counted.
// A legacy one counts only on a leg that ended green, the one case where every attempt-1 failure
// is known to have passed the retry (the leg's own `Retry masked a failure` warning is no help: it
// was printed last, where GitHub's 10-warnings-per-step cap often dropped it — job 117125931902).
// Neither kind of skipped annotation is lost silently: the issue footer counts them.
//
// API BUDGET (GITHUB_TOKEN: ~1,000 requests per hour per repository): one paginated list of the
// window's `CI` runs, one check-run list per finished run, and one annotation list per macOS/
// Windows leg that ran and has annotations — about 350 requests for a busy week. The count is
// printed, and stated in the issue footer.
//
// Usage: bun scripts/ci/flaky-tests-report.ts [--days <1-30>] [--write-issue]
//   Without --write-issue it is a DRY RUN: it prints the issue body and writes nothing.
//   REPO (default nimbus-agent/Nimbus) names the repository; `gh` must be authenticated.

import { appendFile } from "node:fs/promises";
import { aggregateFlakyTests } from "./flaky-tests-report/aggregate.ts";
import { oneLine } from "./flaky-tests-report/annotations.ts";
import { collectLegs } from "./flaky-tests-report/collect-legs.ts";
import { createGh, type Gh, type SpawnResult } from "./flaky-tests-report/github-api.ts";
import {
  plural,
  type ReportContext,
  renderCloseComment,
  renderIssueBody,
} from "./flaky-tests-report/render.ts";
import {
  applyIssueAction,
  ISSUE_TITLE,
  parseOpenIssues,
  planIssueAction,
} from "./flaky-tests-report/report-issue.ts";

export { aggregateFlakyTests, type FlakyRow } from "./flaky-tests-report/aggregate.ts";
export {
  type Annotation,
  type FlakyObservation,
  flakyTestsForLeg,
  type LegRetry,
  parseAnnotations,
  parseFlakyAnnotation,
} from "./flaky-tests-report/annotations.ts";
export {
  type Collected,
  collectLegs,
  type LegResult,
  legLabel,
} from "./flaky-tests-report/collect-legs.ts";
export {
  type CheckRun,
  createGh,
  type Gh,
  parseCheckRuns,
  parseWorkflowRuns,
  type Spawn,
  type SpawnResult,
  selectRuns,
  type WorkflowRun,
} from "./flaky-tests-report/github-api.ts";
export {
  type ReportContext,
  renderCloseComment,
  renderIssueBody,
  TOP_ROWS,
} from "./flaky-tests-report/render.ts";
export {
  applyIssueAction,
  ISSUE_LABEL,
  ISSUE_TITLE,
  type IssueAction,
  type OpenIssue,
  parseOpenIssues,
  planIssueAction,
} from "./flaky-tests-report/report-issue.ts";

const DEFAULT_REPO = "nimbus-agent/Nimbus";
const DEFAULT_DAYS = 7;
const MAX_DAYS = 30;
const DAY_MS = 86_400_000;
const USAGE = "usage: bun scripts/ci/flaky-tests-report.ts [--days <1-30>] [--write-issue]";

// ── CLI ───────────────────────────────────────────────────────────────────────────────────────

export interface Options {
  readonly days: number;
  readonly writeIssue: boolean;
}

/** The options, or a message saying what was wrong. */
export function parseArgs(argv: readonly string[]): Options | string {
  let days = DEFAULT_DAYS;
  let writeIssue = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? "";
    if (arg === "--write-issue") {
      writeIssue = true;
      continue;
    }
    let value: string | undefined;
    if (arg === "--days") {
      i += 1;
      value = argv[i];
    } else if (arg.startsWith("--days=")) {
      value = arg.slice("--days=".length);
    } else {
      return `unknown argument: ${arg}`;
    }
    const n = Number(value);
    if (
      value === undefined ||
      value.trim() === "" ||
      !Number.isInteger(n) ||
      n < 1 ||
      n > MAX_DAYS
    ) {
      return `--days takes a whole number from 1 to ${String(MAX_DAYS)}`;
    }
    days = n;
  }
  return { days, writeIssue };
}

export interface MainDeps {
  readonly gh: Gh;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly now: Date;
  readonly print: (text: string) => void;
  readonly appendSummary: (markdown: string) => Promise<void>;
}

function nonEmpty(value: string | undefined): string | undefined {
  return value === undefined || value === "" ? undefined : value;
}

/** Second precision: GitHub's search date syntax takes `2026-10-10T05:41:00Z`. */
function isoSeconds(d: Date): string {
  return d.toISOString().replace(/\.\d{3}Z$/, "Z");
}

function workflowRunUrl(env: MainDeps["env"]): string | undefined {
  const server = nonEmpty(env["GITHUB_SERVER_URL"]);
  const repo = nonEmpty(env["GITHUB_REPOSITORY"]);
  const id = nonEmpty(env["GITHUB_RUN_ID"]);
  if (server === undefined || repo === undefined || id === undefined) return undefined;
  return `${server}/${repo}/actions/runs/${id}`;
}

export async function main(argv: readonly string[], deps: MainDeps): Promise<number> {
  const opts = parseArgs(argv);
  if (typeof opts === "string") {
    deps.print(`flaky-tests-report: ${opts}\n${USAGE}`);
    return 2;
  }
  const repo = nonEmpty(deps.env["REPO"]) ?? DEFAULT_REPO;
  const until = isoSeconds(deps.now);
  const since = isoSeconds(new Date(deps.now.getTime() - opts.days * DAY_MS));
  try {
    const collected = await collectLegs(deps.gh, repo, since);
    const rows = aggregateFlakyTests(collected.legs);
    const legs = collected.legs;
    const ctx: ReportContext = {
      repo,
      days: opts.days,
      since,
      until,
      runs: collected.runs,
      legsRan: collected.legsRan,
      legsRead: legs.length,
      legsRetried: legs.filter((l) => l.retried).length,
      legsMasked: legs.filter((l) => l.masked).length,
      legsFlaky: legs.filter((l) => l.tests.length > 0).length,
      unverified: legs.reduce((sum, l) => sum + l.unverified, 0),
      apiCalls: deps.gh.calls(),
      runUrl: workflowRunUrl(deps.env),
    };
    const body = renderIssueBody(rows, ctx);
    deps.print(body);
    await deps.appendSummary(body);
    if (opts.writeIssue) {
      const listed = await deps.gh.run([
        "issue",
        "list",
        "--repo",
        repo,
        "--state",
        "open",
        "--search",
        `"${ISSUE_TITLE}" in:title`,
        "--json",
        "number,title",
        "--limit",
        "100",
      ]);
      const action = planIssueAction(parseOpenIssues(JSON.parse(listed)), rows.length > 0);
      const done = await applyIssueAction(deps.gh, repo, action, body, renderCloseComment(ctx));
      deps.print(`flaky-tests-report: ${done}`);
    } else {
      deps.print(
        "flaky-tests-report: dry run, nothing written (pass --write-issue to update the issue)",
      );
    }
    deps.print(
      `flaky-tests-report: ${plural(rows.length, "flaky test")} in ${String(ctx.runs.pullRequest + ctx.runs.push)} runs and ${String(ctx.legsRan)} legs; ${String(deps.gh.calls())} GitHub API requests in total.`,
    );
    return 0;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    deps.print(`::error title=Flaky-tests report failed::${oneLine(message)}`);
    return 1;
  }
}

async function spawnGh(args: readonly string[], stdin: string | undefined): Promise<SpawnResult> {
  const proc = Bun.spawn(["gh", ...args], {
    stdin: stdin === undefined ? "ignore" : new Blob([stdin]),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, stdout, stderr };
}

if (import.meta.main) {
  const code = await main(process.argv.slice(2), {
    gh: createGh(spawnGh, (ms) => Bun.sleep(ms)),
    env: process.env,
    now: new Date(),
    print: (text) => console.log(text),
    appendSummary: async (markdown) => {
      const target = nonEmpty(process.env["GITHUB_STEP_SUMMARY"]);
      if (target !== undefined) await appendFile(target, `${markdown}\n`);
    },
  });
  process.exit(code);
}
