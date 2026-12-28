/**
 * The `deps_update` brief from the assembled data (U9): the assembler's result plus the run's facts (when, how long,
 * how section 6 was read). The typed gaps are kept raw in `dataGaps` and rendered once into the shared `GapNote` shape
 * `## Gaps` prints, with each subject (a repository, a PR number, a package name: untrusted) hardened here, once.
 * Pure; slice 8's deps-watch builds its brief through the same function (D22(d)).
 */
import type { DepsGap, DepsUpdateBrief, DepsUpdateResult, DepsUpstreamMode } from "./deps-types.ts";
import type { GapNote } from "./findings.ts";
import { depsPlain } from "./render.ts";

const SUBJECT_MAX = 160;

/** `<subject>: <reason> (<count>)`; the reason is fixed text, the subject hardened. */
export function depsGapNote(g: DepsGap): GapNote {
  const subject = g.subject === null ? "" : `${depsPlain(g.subject, SUBJECT_MAX)}: `;
  const count = g.count === null ? "" : ` (${String(g.count)})`;
  return {
    category: g.code === "upstream" ? "missing_connector" : "missing_relation_emit",
    detail: `${subject}${g.reason}${count}`,
  };
}

export interface DepsBriefRun {
  readonly generatedAt: number;
  readonly latencyMs: number;
  readonly upstreamMode: DepsUpstreamMode;
}

export function buildDepsUpdateBrief(
  result: Extract<DepsUpdateResult, { ok: true }>,
  run: DepsBriefRun,
): DepsUpdateBrief {
  return {
    kind: "deps_update",
    agentVersion: 1,
    generatedAt: run.generatedAt,
    latencyMs: run.latencyMs,
    gaps: result.gaps.map(depsGapNote),
    scope: result.scope,
    upstreamMode: run.upstreamMode,
    prs: result.prs,
    dataGaps: result.gaps,
  };
}
