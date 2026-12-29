/**
 * Keeps one issue open while CI is red on `main`, and closes it on the next green run.
 *
 *   bun scripts/ci/report-ci-health.ts <main|desktop|weekly>
 *
 * Two jobs at the end of `.github/workflows/ci.yml` run it, with the `needs` context as JSON in
 * `NEEDS`. The desktop build has an issue of its own, because it runs only when a push changed
 * `packages/ui/`, and at night. The third watch belongs to `org-drift-sweep.yml`: its 22 scheduled
 * runs from August to December 2026 were all red, and nobody knew.
 *
 * Runs can end in another order than they began, so the issue's text holds the number of the newest
 * red run. GitHub counts that number up for each run of a workflow, so on `main` a higher one is a
 * later push or a later night. A run whose number is lower than the recorded one does nothing: a
 * slow green run of an older push must not close what a newer one opened.
 *
 * Known limits. A red run of an older push that ends after a newer green one opens an issue that
 * stays until the next green run. Of three runs that end within the same half minute the middle one
 * can lose its say, because GitHub keeps one waiting job per concurrency group. The next push
 * corrects both; for the desktop build, the next push that changes the UI or the next night.
 */
import { createGitHubApi, type GitHubApi } from "../release/gh-api.ts";
import {
  closeHealthIssue,
  HEALTH_LABEL,
  openOrUpdateHealthIssue,
  selectExistingIssue,
} from "../release/open-health-issue.ts";

const AFTER_A_PUSH =
  "Open the run and look for its first red job. Then compare the time of the merge with the start of the required check on its pull request: a merge before that check was green is a common reason.";

const WATCHES = {
  main: { key: "ci-main", title: "CI is red on main", what: "CI", advice: AFTER_A_PUSH },
  desktop: {
    key: "ci-desktop",
    title: "The desktop build is red on main",
    what: "the desktop build",
    advice: AFTER_A_PUSH,
  },
  weekly: {
    key: "org-drift",
    title: "The weekly check of the organization is red",
    what: "the weekly check of the organization",
    advice:
      "Each red job is a check of its own, and the end of its log names what differs: a setting of a repository, an old action pin, a job that became slower. Correct it, or accept it in the file that the check reads. Then start the workflow by hand, or wait for Monday.",
  },
} as const;

export type Watch = (typeof WATCHES)[keyof typeof WATCHES];

export function watchNamed(name: string | undefined): Watch | undefined {
  return Object.entries(WATCHES).find(([known]) => known === name)?.[1];
}

export type Verdict =
  | { readonly kind: "red"; readonly failed: readonly string[] }
  | { readonly kind: "green" }
  | { readonly kind: "none"; readonly skipped: readonly string[] };

/** GitHub ends a job this way when no computer was free for it in time. The macOS jobs wait longest. */
const NEVER_STARTED = "abandoned";
const RESULTS: readonly unknown[] = ["success", "failure", "cancelled", NEVER_STARTED, "skipped"];

/**
 * What the jobs in a `needs` context say together. Red comes before "no verdict": on a nightly run a
 * failed `ci-rust` leaves the desktop build skipped, and that is a red desktop build. `cancelled`
 * is red, because a job that runs out of time ends that way (a run that somebody cancelled does not
 * get here: every reporting job runs only when `!cancelled()`). A job that never started is red too,
 * because nothing was tested; its name says what to do.
 *
 * Throws on a context it does not understand, so that a renamed job or a changed format is a red job
 * and not a green report.
 */
export function verdictOf(needs: unknown): Verdict {
  const jobs = typeof needs === "object" && needs !== null ? Object.entries(needs) : [];
  if (jobs.length === 0) throw new Error("no job results in NEEDS");
  const results = jobs.map(([job, value]) => {
    const { result } = (value ?? {}) as { result?: unknown };
    if (!RESULTS.includes(result)) {
      throw new Error(`job ${job} has the unknown result ${JSON.stringify(result)}`);
    }
    const name = result === NEVER_STARTED ? `${job} (no computer was free: run it again)` : job;
    return { name, result };
  });
  const withResult = (...wanted: string[]): string[] =>
    results.filter((r) => wanted.includes(String(r.result))).map((r) => r.name);
  const failed = withResult("failure", "cancelled", NEVER_STARTED);
  if (failed.length > 0) return { kind: "red", failed };
  const skipped = withResult("skipped");
  return skipped.length > 0 ? { kind: "none", skipped } : { kind: "green" };
}

export interface Run {
  readonly number: number;
  readonly event: string;
  readonly sha: string;
  readonly url: string;
}

const newestRedRun = (number: number): string => `<!-- newest red run: ${String(number)} -->`;
const NEWEST_RED_RUN = /<!-- newest red run: (\d+) -->/;

function redText(watch: Watch, failed: readonly string[], run: Run): string {
  return [
    newestRedRun(run.number),
    `The \`${run.event}\` run of ${watch.what} on \`main\` @ \`${run.sha.slice(0, 12)}\` is red: **${failed.join(", ")}**.`,
    `Run: ${run.url}`,
    "",
    watch.advice,
    "",
    `This issue closes itself on the next green run of ${watch.what} on \`main\`.`,
  ].join("\n");
}

/** Opens, rewrites or closes the watch's issue, and says in one line what it did. */
export async function reportCiHealth(
  api: GitHubApi,
  watch: Watch,
  verdict: Verdict,
  run: Run,
): Promise<string> {
  if (verdict.kind === "none") return `no verdict, skipped: ${verdict.skipped.join(", ")}`;
  const open = selectExistingIssue(await api.listOpenIssues(HEALTH_LABEL), watch.key);
  const recorded = Number(NEWEST_RED_RUN.exec(open?.body ?? "")?.[1] ?? 0);
  if (recorded > run.number) {
    return `run ${String(recorded)} is newer than this one (${String(run.number)}): nothing to do`;
  }
  if (verdict.kind === "red") {
    const { key, title } = watch;
    const body = redText(watch, verdict.failed, run);
    await openOrUpdateHealthIssue(api, { key, title, body, state: verdict.failed.join(",") });
    return `red: ${verdict.failed.join(", ")}`;
  }
  const where = `\`${run.event}\` run @ \`${run.sha.slice(0, 12)}\`: ${run.url}`;
  await closeHealthIssue(api, watch.key, `Green again, ${where}`);
  return open === null ? "green, and no issue is open" : `green: closed #${String(open.number)}`;
}

if (import.meta.main) {
  const env = (name: string): string => {
    const value = process.env[name];
    if (value === undefined || value === "")
      throw new Error(`report-ci-health: ${name} is not set`);
    return value;
  };
  const watch = watchNamed(process.argv[2]);
  if (watch === undefined) {
    throw new Error(`usage: report-ci-health.ts <${Object.keys(WATCHES).join("|")}>`);
  }
  const repo = env("GITHUB_REPOSITORY");
  const run: Run = {
    number: Number(env("GITHUB_RUN_NUMBER")),
    event: env("GITHUB_EVENT_NAME"),
    sha: env("GITHUB_SHA"),
    url: `${env("GITHUB_SERVER_URL")}/${repo}/actions/runs/${env("GITHUB_RUN_ID")}`,
  };
  const api = createGitHubApi({ token: env("GITHUB_TOKEN"), repo });
  console.log(await reportCiHealth(api, watch, verdictOf(JSON.parse(env("NEEDS"))), run));
}
