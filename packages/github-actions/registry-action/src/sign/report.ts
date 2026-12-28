/** What a signing run tells the person reading the log. */

import { PAGES_BRANCH } from "../registry-state.ts";
import { type ActionIo, code } from "../report.ts";
import { baselineFact } from "../score-baseline.ts";
import { versionRef } from "./attempt.ts";
import type { Added, Attempt } from "./types.ts";

/** `, quality N/100 (…)` for a version signed with a quality; empty otherwise. */
function qualityNote(x: Added): string {
  if (x.quality === undefined) return "";
  const q = x.quality;
  return `, quality ${String(q.score)}/100 (${String(q.passed)} of ${String(q.cases)} cases passed)`;
}

/** `, baseline: …` for a version signed with a baseline, as a stated fact; empty otherwise. */
function baselineNote(x: Added): string {
  return x.baseline === undefined ? "" : `, baseline: ${baselineFact(x.baseline)}`;
}

export function report(io: ActionIo, a: Attempt, pushed: boolean): void {
  warnSkipped(io, a);
  const lines = ["## Registry sign", ""];
  if (a.added.length === 0 && a.statements.length === 0) {
    lines.push("Nothing new to sign.");
  } else {
    lines.push(`Signed index sequence ${String(a.sequence)}:`, "");
    for (const x of a.added)
      lines.push(`- ${code(versionRef(x))} (${x.channel})${qualityNote(x)}${baselineNote(x)}`);
    for (const id of a.statements) lines.push(`- statement ${code(id)}`);
  }
  if (a.skipped.length > 0) {
    lines.push(
      "",
      "**Skipped** (not signed; fix the directory or statement file and it is signed on a later run):",
      "",
    );
    for (const s of a.skipped) lines.push(`- ${code(s.dir)}: ${code(s.reason)}`);
  }
  lines.push("", pushed ? `Pushed to ${code(PAGES_BRANCH)}.` : "No change: nothing was committed.");
  io.summary(lines.join("\n"));
  io.log(
    pushed
      ? `signed ${String(a.added.length)} version(s) and ${String(a.statements.length)} statement(s), skipped ${String(a.skipped.length)}; pushed ${PAGES_BRANCH}`
      : `nothing to sign; skipped ${String(a.skipped.length)}; no commit`,
  );
}

export function warnSkipped(io: ActionIo, a: Attempt): void {
  for (const s of a.skipped) io.annotate("warning", `skipped ${s.dir}: ${s.reason}`);
}
