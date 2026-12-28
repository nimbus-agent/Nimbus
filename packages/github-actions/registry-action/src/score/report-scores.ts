/** What a score run tells the person reading the log. */

import { type ActionIo, code } from "../report.ts";
import { baselineFact } from "../score-baseline.ts";
import { FAILED_REMEDY, MAINTAIN_ADD_REMEDY } from "./score-version.ts";
import type { ScoreEntry, ScoreMode, ScoreRun } from "./types.ts";

/** Says what the summary must say when a version's result reads `no-listing`. */
const NO_LISTING_NOTICE: Record<Exclude<ScoreMode, "check">, string> = {
  score:
    "A `no-listing` baseline can also mean that no sandboxed child could start on this runner. Check the job's sandbox setup before trusting it: the result is signed into the version.",
  "score-package":
    "A `no-listing` baseline can also mean that no sandboxed child could start on this runner. Check the job's sandbox setup before trusting it: `maintain add` signs the result into the version.",
};

/** The line for a version's eval suite result; the version's baseline, when it has one, follows. */
function suiteText(e: ScoreEntry): string | undefined {
  if ("quality" in e) {
    const q = e.quality;
    return `${String(q.score)}/100 (${String(q.passed)} of ${String(q.cases)} cases passed)`;
  }
  if ("error" in e) return `not scored, ${code(e.error.code)} ${code(e.error.message)}`;
  return undefined;
}

/** The line for a version's baseline: the fact, or why it has none; nothing for no attempt. */
function baselineText(e: ScoreEntry, why: string | undefined): string | undefined {
  if (e.baseline !== undefined) return `baseline: ${baselineFact(e.baseline)}`;
  return why === undefined ? undefined : `no baseline check (${code(why)})`;
}

/** The versions that ended with no entry, each with why. */
function noEntryLines(r: ScoreRun): string[] {
  const lines: string[] = [];
  for (const ref of r.starterPacks) {
    lines.push(`- ${code(ref)}: a starter pack never runs, so nothing is recorded`);
  }
  for (const [ref, why] of r.noBaseline) {
    if (r.scores[ref] === undefined) lines.push(`- ${code(ref)}: no baseline check (${code(why)})`);
  }
  return lines;
}

const remedyFor = (mode: Exclude<ScoreMode, "check">): string =>
  mode === "score" ? FAILED_REMEDY : MAINTAIN_ADD_REMEDY;

const isNoListing = (e: ScoreEntry): boolean =>
  e.baseline?.passed === false && e.baseline.failure === "no-listing";

/** One summary line per entry, appended to `lines`; annotates each failed eval. Returns their refs. */
function entryLines(
  io: ActionIo,
  r: ScoreRun,
  mode: Exclude<ScoreMode, "check">,
  lines: string[],
): string[] {
  const consequence = mode === "score" ? "sign will not sign it" : "there is no score to publish";
  const failed: string[] = [];
  for (const [ref, e] of Object.entries(r.scores)) {
    if ("error" in e) {
      io.annotate(
        "warning",
        `eval of ${ref} failed (${e.error.code}): ${e.error.message}; ${consequence}. ${remedyFor(mode)}`,
      );
      failed.push(ref);
    }
    const parts = [suiteText(e), baselineText(e, r.noBaseline.get(ref))];
    lines.push(`- ${code(ref)}: ${parts.filter((p) => p !== undefined).join("; ")}`);
  }
  return failed;
}

/** The versions with a failed eval, listed apart, with the remedy; nothing when there are none. */
function failedLines(failed: readonly string[], mode: Exclude<ScoreMode, "check">): string[] {
  if (failed.length === 0) return [];
  const heading = mode === "score" ? "**Not signed** (no score):" : "**No score:**";
  return ["", heading, "", ...failed.map((ref) => `- ${code(ref)}`), "", remedyFor(mode)];
}

/**
 * The job summary of a score run. A version with a failed eval is listed apart; a baseline is a
 * stated fact (`baselineFact`) beside the version and never a reason to list it there. Every
 * version seen is named, with or without an entry. `score-package` has no sign run and no default
 * branch, so its wording names neither.
 */
export function reportScores(
  io: ActionIo,
  r: ScoreRun,
  mode: Exclude<ScoreMode, "check"> = "score",
): void {
  const lines = ["## Registry score", ""];
  const entries = Object.entries(r.scores);
  const noEntry = noEntryLines(r);
  if (entries.length === 0 && noEntry.length === 0 && r.skipped.length === 0) {
    lines.push("No unsigned version to score.");
  }
  const failed = entryLines(io, r, mode, lines);
  if (noEntry.length > 0) lines.push("", "**No entry recorded:**", "", ...noEntry);
  lines.push(...failedLines(failed, mode));
  if (entries.some(([, e]) => isNoListing(e))) lines.push("", NO_LISTING_NOTICE[mode]);
  if (r.skipped.length > 0) {
    lines.push("", "**Not scored** (fails validation; `sign` skips it too):", "");
    for (const s of r.skipped) lines.push(`- ${code(s.dir)}: ${code(s.reason)}`);
  }
  io.summary(lines.join("\n"));
  io.log(`scored ${String(entries.length)} version(s); ${String(r.skipped.length)} not valid`);
}
