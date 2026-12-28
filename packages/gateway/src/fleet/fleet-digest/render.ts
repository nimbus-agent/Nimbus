/** The Markdown rendering of a digest. Titles come from indexed content, so every cell is neutralised. */

import { codeUnitCompare } from "../../util/code-unit-compare.ts";
import type {
  FleetDigestNotCompared,
  FleetDigestResult,
  FleetJobDigest,
  FleetMetricDelta,
  FleetSweepDigest,
} from "../fleet-digest-types.ts";

/** Why a metric row shows no delta: it exists on only one side of the comparison. */
function oneSidedNote(d: FleetMetricDelta): string {
  if (d.before === null) return " (new metric)";
  if (d.after === null) return " (no longer reported)";
  return "";
}
/** First-observation keys shown in Markdown before "… and N more". JSON carries all of them. */
const FIRST_OBSERVATION_SHOWN = 10;

/**
 * Hours up to two days, days beyond. The 24h boundary belongs on the HOURS side: the default
 * window is exactly 24h and "the last 1.0d" is a worse way to say "the last 24h". Whole values
 * drop the decimal, so a weekly job reads "7d" rather than "7.0d".
 */
function humanDuration(ms: number): string {
  const h = ms / 3_600_000;
  if (h < 1) return `${String(Math.round(ms / 60_000))}m`;
  if (h < 48) return Number.isInteger(h) ? `${String(h)}h` : `${h.toFixed(1)}h`;
  const d = h / 24;
  return Number.isInteger(d) ? `${String(d)}d` : `${d.toFixed(1)}d`;
}

function cell(v: number | null): string {
  return v === null ? "—" : String(v);
}

/**
 * The `[unconfigured]` marker (spec § 5.1), shared by every job section AND all four
 * `notCompared` populations — a job removed from config can land in any of them, and the marker
 * is what stops a reader inferring it will run again tonight.
 */
function unconfiguredMarker(configured: boolean): string {
  return configured ? "" : " [unconfigured]";
}

/**
 * Neutralise Markdown structure in a value that came from config or from indexed content.
 *
 * Finding keys embed titles from real items (`conflicts` keys on `…:title`), so a pipe breaks the
 * table row it lands in and a newline forges a heading or a bullet outright — a digest claiming a
 * section it does not have. Reachable by an ordinary PR title, not just by an attacker.
 *
 * Deliberately minimal: collapse the line breaks that let a value escape its row, and escape the
 * pipe that lets it escape its CELL. Not a general Markdown sanitiser — emphasis or a stray
 * backtick renders oddly at worst and cannot forge structure.
 */
function mdSafe(s: string): string {
  // The backslash must be escaped along with the pipe — that is the whole correctness of this function. Escaping the
  // pipe alone turns an input of `a\|b` into `a\\|b`, where Markdown reads `\\` as one literal
  // backslash and the pipe after it is LIVE, so the row breaks anyway. Escaping the escape
  // character first makes that input `a\\\|b`: a literal backslash, then an escaped pipe.
  //
  // CodeQL flagged this as "incomplete string escaping or encoding" and was right — the earlier
  // fix here escaped the delimiter but not the mechanism that escapes it, which is the classic
  // shape of this defect rather than an exotic edge case.
  //
  // STATED BOUND, and the condition that would change it. This handles STRUCTURAL forgery only —
  // a value escaping its row, its cell, or its bullet. It deliberately does NOT escape link
  // syntax, raw HTML, backticks or emphasis, because the digest's only two sinks are a terminal
  // (`sink.out`, plain text) and `--json`. In a terminal none of those render, so escaping them
  // buys nothing and costs real legibility: an ordinary PR title like `Fix [NIM-123] parser`
  // would print as `Fix \[NIM-123\] parser` for every reader, to guard a renderer that does not
  // exist.
  //
  // Revisit the moment the digest gains a sink that RENDERS Markdown — the ChatOps digest § 7 of
  // the design spec puts out of scope is the likely one. Finding keys embed titles from indexed
  // content, so `[click](http://…)` in a PR title becomes a live link the moment something
  // renders it, and that is the point at which this function needs the wider escape set.
  // One pass escapes the backslash AND the pipe: each match gains a leading backslash. A single
  // pass has no order to get wrong (escaping the pipe first would put a backslash into the string
  // that a later backslash pass would double, turning `\|` into `\\|` — an escaped backslash
  // followed by a LIVE pipe, the cell break this function exists to prevent). Two chained
  // `replaceAll` string calls cannot be written without tripping S7780 or S7781, so the class
  // regex is also the form that satisfies both. Pinned by the `a BACKSLASH before a pipe does not
  // smuggle a live delimiter through the escape` test.
  return s.replaceAll(/\r\n|\r|\n/g, " ").replaceAll(/[\\|]/g, String.raw`\$&`);
}

function metricRow(name: string, d: FleetMetricDelta): string {
  // A one-sided metric names WHY it is one-sided rather than showing a delta it does not have.
  const note = oneSidedNote(d);
  return `| ${mdSafe(name)}${note} | ${cell(d.before)} | ${cell(d.after)} | ${cell(d.delta)} |`;
}

/**
 * Renders a `FleetDigestResult` (markdown field aside — it is the argument to this function, not
 * an input to it) as plain Markdown: no ANSI colour, since both `nimbus fleet` printing to a
 * terminal (Task 11) and a future IPC/HTTP consumer read the same string.
 */
export function renderFleetDigest(d: Omit<FleetDigestResult, "markdown">): string {
  const out: string[] = ["# Fleet digest", ""];
  // The preamble qualifies EVERY count below it, so it sits above all of them rather than beside
  // one — the placement I31 requires of `negotiate`'s window clause, for the same reason.
  out.push(
    `Window: the last ${humanDuration(d.windowMs)}. Each job is compared against its own previous brief, ` +
      `which may be older than the window above; the comparison span is given per job.`,
    "",
  );

  for (const j of d.jobs) out.push(...jobSection(j));
  for (const s of d.sweeps) out.push(...sweepSection(s));
  out.push(...notComparedSection(d.notCompared));

  return out.join("\n");
}

/** `Appeared (n):` / `Resolved (n):` and their bullets — omitted entirely when the list is empty. */
function keyChurnLines(label: string, keys: readonly string[]): string[] {
  if (keys.length === 0) return [];
  return [`${label} (${String(keys.length)}):`, ...keys.map((k) => `- ${mdSafe(k)}`), ""];
}

/** One job's `## <id>` section: the heading, a blank line, then the shared body. Output unchanged. */
function jobSection(j: FleetJobDigest): string[] {
  return [`## ${mdSafe(j.jobId)}${unconfiguredMarker(j.configured)}`, "", ...jobBody(j)];
}

/** Everything under a job OR sweep-subject heading: summary line, withheld disclosure, table, churn. */
function jobBody(j: FleetJobDigest): string[] {
  const status =
    j.status === "unchanged_within_threshold"
      ? `unchanged within threshold (digest_min_delta = ${String(j.minDelta)})`
      : j.status;
  const out: string[] = [
    `${mdSafe(j.agentMethod)} · compared over ${humanDuration(j.comparisonSpanMs)} · ${status}`,
    "",
  ];
  if (j.metricsSuppressed > 0) {
    // Distinct from `status`: a job reported "changed" can STILL have withheld a metric below
    // the threshold, and that must not vanish just because something else cleared the bar
    // (spec § 6). Reads alongside `unchanged_within_threshold` too, without repeating it — that
    // status names the threshold's involvement in general; this line names how many metrics and
    // the same threshold value, which the status text alone does not disclose.
    const n = j.metricsSuppressed;
    out.push(
      `${String(n)} metric${n === 1 ? "" : "s"} withheld below digest_min_delta = ${String(j.minDelta)}`,
      "",
    );
  }

  if (Object.keys(j.metrics).length > 0) {
    out.push("| metric | before | after | delta |", "| --- | --- | --- | --- |");
    // `Object.entries`, not `names[i]`: indexing a Record under noUncheckedIndexedAccess yields
    // `FleetMetricDelta | undefined` and would need a cast that hides a real absence. Sorted
    // explicitly rather than trusted from insertion order: `compareSummaries` inserts in
    // `codeUnitCompare` order today, but JS objects hoist integer-like string keys ahead of
    // insertion order, so a metric literally named `"5"` would silently defeat that guarantee.
    const entries = Object.entries(j.metrics).sort((a, b) => codeUnitCompare(a[0], b[0]));
    for (const [n, delta] of entries) out.push(metricRow(n, delta));
    out.push("");
  }
  out.push(
    ...keyChurnLines("Appeared", j.keysAppeared),
    ...keyChurnLines("Resolved", j.keysResolved),
  );
  return out;
}

const ROTATION_EXCEEDS_RETENTION =
  "A full rotation takes longer than retention, so a subject's previous brief expires before it is " +
  "revisited — this sweep cannot report movement. Raise max_subjects, shorten interval_seconds, " +
  "or raise [fleet] retention_days.";

function coverageLine(s: FleetSweepDigest): string {
  const total = s.subjectsTotal === null ? "an unknown number of" : String(s.subjectsTotal);
  const rotation =
    s.rotationRunsEstimate === null || s.rotationMsEstimate === null
      ? "full rotation unknown"
      : `full rotation ≈ ${String(s.rotationRunsEstimate)} runs ≈ ${humanDuration(s.rotationMsEstimate)}`;
  return (
    `${mdSafe(s.agentMethod)} · swept ${String(s.subjectsSweptInWindow)} of ${total} subjects this window · ` +
    `${rotation} · retention ${humanDuration(s.retentionMs)}`
  );
}

/**
 * A sweep job's ONE section (spec § 8.1). Every outcome line is always written, including as an
 * explicit zero — the 2a rule that a section vanishing when empty trains a reader to stop looking.
 */
function sweepSection(s: FleetSweepDigest): string[] {
  const out: string[] = [
    `## ${mdSafe(s.jobId)} (sweep: ${s.sweepKind ?? "unknown"})${unconfiguredMarker(s.configured)}`,
    "",
    coverageLine(s),
    "",
  ];
  if (s.rotationExceedsRetention) out.push(ROTATION_EXCEEDS_RETENTION, "");
  const hidden = s.firstObservationKeys.length - FIRST_OBSERVATION_SHOWN;
  out.push(
    `Moved: ${String(s.moved.length)}`,
    `Unchanged: ${String(s.unchangedCount)}`,
    `Unchanged within digest_min_delta: ${String(s.unchangedWithinThresholdCount)}`,
    `First observation: ${String(s.firstObservationKeys.length)}`,
    ...s.firstObservationKeys.slice(0, FIRST_OBSERVATION_SHOWN).map((k) => `- ${mdSafe(k)}`),
    ...(hidden > 0 ? [`- … and ${String(hidden)} more`] : []),
    `Not summarizable: ${String(s.notSummarizable.length)}`,
    ...s.notSummarizable.map((e) => `- ${mdSafe(e.subjectKey)} — ${mdSafe(e.reason)}`),
    `Agent changed: ${String(s.agentChanged.length)}`,
    ...s.agentChanged.map((e) => `- ${mdSafe(e.subjectKey)} — ${mdSafe(e.reason)}`),
    `No brief in window: ${s.noBriefInWindow ? "yes" : "no"}`,
    "",
  );
  for (const m of s.moved) out.push(`### ${mdSafe(m.subjectKey)}`, "", ...jobBody(m));
  return out;
}

/**
 * All four subsections are ALWAYS written, including as an explicit zero: a section that vanishes
 * when it has nothing to say trains a reader to stop looking for it.
 */
function notComparedSection(nc: FleetDigestNotCompared): string[] {
  return [
    "## Not compared",
    "",
    `First observation: ${String(nc.firstObservation.length)}`,
    ...nc.firstObservation.map(
      (e) =>
        `- ${mdSafe(e.jobId)}${unconfiguredMarker(e.configured)} — one brief so far, nothing to compare`,
    ),
    `Not summarizable: ${String(nc.notSummarizable.length)}`,
    ...nc.notSummarizable.map(
      (e) =>
        `- ${mdSafe(e.jobId)}${unconfiguredMarker(e.configured)} (${e.role}) — ${mdSafe(e.reason)}`,
    ),
    `No brief in window: ${String(nc.noBriefInWindow.length)}`,
    ...nc.noBriefInWindow.map(
      (e) =>
        `- ${mdSafe(e.jobId)}${unconfiguredMarker(e.configured)} (${mdSafe(e.agent)}) — configured, produced nothing`,
    ),
    `Agent changed: ${String(nc.agentChanged.length)}`,
    ...nc.agentChanged.map(
      (e) =>
        `- ${mdSafe(e.jobId)}${unconfiguredMarker(e.configured)} — ${mdSafe(e.from)} → ${mdSafe(e.to)}, not comparable`,
    ),
    "",
  ];
}
