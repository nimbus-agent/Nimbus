/** The markdown of the report issue and of the comment that closes it. */

import type { FlakyRow } from "./aggregate.ts";
import { oneLine } from "./annotations.ts";
import type { Collected } from "./collect-legs.ts";

/** Rows shown in the issue table; the rest are counted, not listed. */
export const TOP_ROWS = 40;
/** GitHub rejects an issue body longer than this many characters. */
const BODY_LIMIT = 65_536;

// ── Rendering ─────────────────────────────────────────────────────────────────────────────────

export interface ReportContext {
  readonly repo: string;
  readonly days: number;
  readonly since: string;
  readonly until: string;
  readonly runs: Collected["runs"];
  readonly legsRan: number;
  readonly legsRead: number;
  readonly legsRetried: number;
  readonly legsMasked: number;
  /** Leg runs that counted at least one flaky test. */
  readonly legsFlaky: number;
  readonly unverified: number;
  readonly apiCalls: number;
  /** This workflow run; `undefined` for a local dry run. */
  readonly runUrl: string | undefined;
}

export function plural(n: number, word: string): string {
  return `${String(n)} ${word}${n === 1 ? "" : "s"}`;
}

/** `2026-10-16T09:30:00Z` → `2026-10-16 09:30`. */
function minute(iso: string): string {
  return `${iso.slice(0, 10)} ${iso.slice(11, 16)}`;
}

/**
 * An inline code span that survives a GFM table cell: the fence outgrows any backtick run inside,
 * and `|` is escaped (GFM honours `\|` even inside a code span). Code spans also keep a test name
 * from @-mentioning anyone or auto-linking an issue number.
 */
function code(text: string): string {
  const flat = oneLine(text);
  const longest = Math.max(0, ...[...flat.matchAll(/`+/g)].map((m) => m[0].length));
  const fence = "`".repeat(longest + 1);
  const pad = flat.startsWith("`") || flat.endsWith("`") ? " " : "";
  return `${fence}${pad}${flat.replaceAll("|", "\\|")}${pad}${fence}`;
}

/** A repo path as a URL path: every segment encoded, parentheses too (they would end the link). */
function urlPath(file: string): string {
  return file
    .split("/")
    .map((s) => encodeURIComponent(s).replaceAll("(", "%28").replaceAll(")", "%29"))
    .join("/");
}

function renderRow(n: number, r: FlakyRow, repo: string): string {
  const types = r.failureTypes.map(code).join(", ");
  const test = types === "" ? code(r.name) : `${code(r.name)}<br>${types}`;
  let file = "—";
  if (r.file !== undefined) {
    const where = r.line === undefined ? r.file : `${r.file}:${String(r.line)}`;
    const anchor = r.line === undefined ? "" : `#L${String(r.line)}`;
    file = `[${code(where)}](https://github.com/${repo}/blob/main/${urlPath(r.file)}${anchor})`;
  }
  const legs = r.legs.map((l) => `${code(l.leg)} ×${String(l.jobs)}`).join("<br>");
  const examples = r.examples.map((e) => `[${e.at.slice(5, 10)}](${e.url})`).join(" ");
  const split = `${String(r.pullRequestJobs)} / ${String(r.pushJobs)}`;
  return `| ${String(n)} | ${test} | ${file} | ${String(r.jobs)} | ${split} | ${legs} | ${r.lastSeen.slice(0, 10)} | ${r.firstSeen.slice(0, 10)} | ${examples} |`;
}

function composeBody(rows: readonly FlakyRow[], shown: number, ctx: ReportContext): string {
  const window = `${minute(ctx.since)} → ${minute(ctx.until)} UTC (${plural(ctx.days, "day")})`;
  const lines = [
    `Tests that **failed on a CI leg's first attempt and passed on its retry**, from \`CI\` runs created ${window}. The retry turned each of those legs green, so nothing went red: this issue is the only place the failures add up. Fix the test, or the code under it, rather than relying on the retry.`,
    "",
  ];
  if (rows.length === 0) {
    lines.push("No test failed on a first attempt and passed on its retry in this window.", "");
  } else {
    const more = rows.length - shown;
    const tail =
      more > 0 ? ` Showing the top ${String(shown)}; ${String(more)} more are not listed.` : "";
    lines.push(
      `**${plural(rows.length, "flaky test")}** across ${plural(ctx.legsFlaky, "leg run")}.${tail}`,
      "",
      "| # | Test | File | Leg runs | PR / push | Legs | Last seen | First seen | Examples |",
      "|--:|------|------|--:|:-:|------|------|------|------|",
      ...rows.slice(0, shown).map((r, i) => renderRow(i + 1, r, ctx.repo)),
      "",
    );
  }
  const source =
    ctx.runUrl === undefined
      ? "a local dry run of `scripts/ci/flaky-tests-report.ts`"
      : `[workflow run](${ctx.runUrl}) of \`.github/workflows/flaky-tests.yml\``;
  const scanned = ctx.runs.pullRequest + ctx.runs.push;
  lines.push(
    "### How this is measured",
    "",
    `- **Window:** \`CI\` runs created ${window}.`,
    `- **Runs:** ${String(scanned)} \`CI\` runs (${String(ctx.runs.pullRequest)} pull_request, ${String(ctx.runs.push)} push); ${String(ctx.runs.skipped)} cancelled or unfinished runs skipped.`,
    `- **Legs:** ${String(ctx.legsRan)} macOS/Windows test legs ran (the PR \`Cross-platform\` legs and the push \`Unit + Coverage\` legs), and the ${String(ctx.legsRead)} with annotations were read: ${String(ctx.legsRetried)} retried, and ${String(ctx.legsMasked)} were green only because of the retry.`,
    `- **Counting:** a test counts once per leg run in which it failed on the first attempt and passed on the retry. A flaky-test annotation is not counted when the retry gave no verdict on it — a leg from before \`scripts/ci/test-with-retry.ts\` whose retry also failed, or a retry that was killed or crashed: ${plural(ctx.unverified, "such annotation")} ${ctx.unverified === 1 ? "was" : "were"} not counted. Legs from before that script name no file (—).`,
    "- **Cap:** GitHub keeps at most 10 warning annotations per step, so a leg with more flaky tests than that names only the first few; before `scripts/ci/test-with-retry.ts` the suite's own output shared the cap and could crowd them out entirely.",
    `- **Source:** ${source}, ${String(ctx.apiCalls)} GitHub API requests. Rewritten nightly: edits to this body are overwritten.`,
    "",
  );
  return lines.join("\n");
}

/** The issue body: the top rows, fewer if that is what fits under GitHub's body limit. */
export function renderIssueBody(rows: readonly FlakyRow[], ctx: ReportContext): string {
  let shown = Math.min(rows.length, TOP_ROWS);
  let body = composeBody(rows, shown, ctx);
  while (body.length > BODY_LIMIT && shown > 0) {
    shown -= 1;
    body = composeBody(rows, shown, ctx);
  }
  return body;
}

export function renderCloseComment(ctx: ReportContext): string {
  const runs = ctx.runs.pullRequest + ctx.runs.push;
  const link = ctx.runUrl === undefined ? "." : `: ${ctx.runUrl}`;
  return `No test failed on a first attempt and passed on its retry in the last ${plural(ctx.days, "day")} of CI (${String(runs)} runs, ${String(ctx.legsRan)} legs scanned), so this is closed. The nightly job opens a new issue when one does${link}`;
}
