#!/usr/bin/env bun

import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { resolveBaseline } from "../../packages/gateway/src/perf/bench-ci.ts";
import { GhCli } from "../../packages/gateway/src/perf/bench-ci-gh.ts";
import { SLO_THRESHOLDS } from "../../packages/gateway/src/perf/slo-thresholds.ts";
import {
  compareAgainstHistory,
  isFailingComparison,
  type SurfaceComparison,
} from "../../packages/gateway/src/perf/threshold-comparator.ts";
import type { RunnerKind } from "../../packages/gateway/src/perf/types.ts";
import { parseLastHistoryLine } from "./history-jsonl.ts";

/**
 * Judges the nightly macOS bench, which no PR runs (`_perf.yml`). The rule is the PR gate's own:
 * gate-class surfaces against their absolute limit and the median of the last five nightly runs.
 *
 * A slowdown opens one issue per surface and leaves the run GREEN: baselines come from successful
 * runs only, so a red run would freeze the baseline and stay red for ever. What it could not judge
 * or report throws, because a green run must not mean "nobody looked".
 */
const RUNNER: RunnerKind = "gha-macos";
const LABEL = "perf-drift";

export interface NightlyGateDeps {
  readonly gh: GhCli;
  readonly log: (line: string) => void;
  /** Where this run is, for the issue. */
  readonly runUrl: string;
}

function describeFailure(c: SurfaceComparison): string | null {
  const { status } = c;
  if (status.kind === "absolute-fail") {
    return `${c.metric} measured ${status.measured.toFixed(1)}, past its limit of ${String(status.threshold)}`;
  }
  if (status.kind === "delta-fail") {
    return `${c.metric} went from ${status.previous.toFixed(1)} (median of recent nights) to ${status.current.toFixed(1)}, ${Math.abs(status.deltaPct).toFixed(1)}% worse; the noise floor is ${status.floorPct.toFixed(1)}%`;
  }
  return null;
}

/** Opens the issues and returns the slower surfaces. */
export async function runNightlyGate(
  currentPath: string,
  deps: NightlyGateDeps,
): Promise<readonly string[]> {
  const current = parseLastHistoryLine(readFileSync(currentPath, "utf8"));
  const scratch = mkdtempSync(join(tmpdir(), "nightly-gate-"));
  const problems: string[] = [];
  const baseline = await resolveBaseline(deps.gh, RUNNER, scratch, (s) => problems.push(s));
  for (const p of problems) deps.log(p);
  if (baseline === null) {
    if (problems.length > 0) throw new Error("nightly-gate: the earlier nights could not be read");
    deps.log(
      "::warning::nightly-gate: no earlier nightly run, so only absolute limits are checked",
    );
  }

  const slo = new Map(SLO_THRESHOLDS.map((s) => [s.surfaceId, s]));
  const slower = compareAgainstHistory(current, baseline, SLO_THRESHOLDS, RUNNER).filter((c) => {
    const row = slo.get(c.surfaceId);
    return row !== undefined && isFailingComparison(c, row);
  });
  if (slower.length === 0) {
    deps.log("nightly-gate: no macOS slowdown");
    return [];
  }

  const open = new Set((await deps.gh.issueList({ label: LABEL })).map((i) => i.title));
  const toOpen: { title: string; label: string; bodyFile: string }[] = [];
  for (const c of slower) {
    const why = describeFailure(c) ?? c.status.kind;
    deps.log(`nightly-gate: ${c.surfaceId}: ${why}`);
    const title = `perf: nightly slowdown on ${c.surfaceId} (${RUNNER})`;
    // One open issue stands for the slowdown; a new one every night would be noise.
    if (open.has(title)) continue;
    const bodyFile = join(scratch, `${c.surfaceId}.md`);
    writeFileSync(
      bodyFile,
      `The nightly macOS benchmark of \`${c.surfaceId}\` failed the check a PR gets on the other systems: ${why}.\n\n` +
        `Run: ${deps.runUrl}\n\n` +
        "PRs are not benchmarked on macOS, so the cause is in the merges since the last good night. One slow runner can cause this too: look at the next night before you search.\n",
    );
    toOpen.push({ title, label: LABEL, bodyFile });
  }
  await Promise.all(toOpen.map((issue) => deps.gh.issueCreate(issue)));
  return slower.map((c) => c.surfaceId);
}

if (import.meta.main) {
  const [current] = process.argv.slice(2);
  if (current === undefined) throw new Error("usage: nightly-gate.ts <run-history.jsonl>");
  const { GITHUB_SERVER_URL, GITHUB_REPOSITORY, GITHUB_RUN_ID } = process.env;
  await runNightlyGate(current, {
    gh: new GhCli(),
    log: (line) => console.log(line),
    runUrl: `${GITHUB_SERVER_URL}/${GITHUB_REPOSITORY}/actions/runs/${GITHUB_RUN_ID}`,
  });
}
