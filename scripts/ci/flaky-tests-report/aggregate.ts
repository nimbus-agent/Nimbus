/** Groups the per-leg observations into one ranked row per flaky test. */

import { type FlakyObservation, keyOf } from "./annotations.ts";
import type { LegResult } from "./collect-legs.ts";

const EXAMPLES_PER_ROW = 3;

// ── Aggregation ───────────────────────────────────────────────────────────────────────────────

export interface FlakyRow {
  readonly file: string | undefined;
  readonly line: number | undefined;
  readonly name: string;
  readonly failureTypes: readonly string[];
  /** Leg runs in which the test was flaky. */
  readonly jobs: number;
  readonly pullRequestJobs: number;
  readonly pushJobs: number;
  /** Most flaky first. */
  readonly legs: readonly { readonly leg: string; readonly jobs: number }[];
  readonly firstSeen: string;
  readonly lastSeen: string;
  /** Newest first. */
  readonly examples: readonly { readonly url: string; readonly at: string }[];
}

interface Sighting {
  readonly leg: LegResult;
  readonly test: FlakyObservation;
}

interface Group {
  readonly file: string | undefined;
  readonly name: string;
  readonly sightings: Sighting[];
}

/** Code-unit order: deterministic, unlike `localeCompare`'s treatment of punctuation. */
function compareText(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

/**
 * A legacy annotation names no file, so one test seen both before and after test-with-retry.ts
 * would split into two rows. When exactly one file has a flaky test of that name, it is that test;
 * when several do, the no-file row is left on its own rather than guessed.
 */
function foldNamelessRows(groups: Map<string, Group>): void {
  const withFile = new Map<string, string[]>();
  for (const [key, g] of groups) {
    if (g.file !== undefined) withFile.set(g.name, [...(withFile.get(g.name) ?? []), key]);
  }
  for (const [key, g] of [...groups]) {
    if (g.file !== undefined) continue;
    const targets = withFile.get(g.name);
    const target = targets?.length === 1 ? groups.get(targets[0] ?? "") : undefined;
    if (target === undefined) continue;
    target.sightings.push(...g.sightings);
    groups.delete(key);
  }
}

function toRow(g: Group): FlakyRow {
  // One count per leg run, however many times the run listed the test.
  const runs = [...new Map(g.sightings.map((s) => [s.leg.url, s])).values()].sort(
    (a, b) =>
      compareText(b.leg.runCreatedAt, a.leg.runCreatedAt) || compareText(a.leg.url, b.leg.url),
  );
  const perLeg = new Map<string, number>();
  for (const s of runs) perLeg.set(s.leg.leg, (perLeg.get(s.leg.leg) ?? 0) + 1);
  const types = new Set<string>();
  for (const s of runs) if (s.test.failureType !== undefined) types.add(s.test.failureType);
  return {
    file: g.file,
    line: runs.find((s) => s.test.line !== undefined)?.test.line,
    name: g.name,
    failureTypes: [...types].sort(compareText),
    jobs: runs.length,
    pullRequestJobs: runs.filter((s) => s.leg.event === "pull_request").length,
    pushJobs: runs.filter((s) => s.leg.event === "push").length,
    legs: [...perLeg]
      .map(([leg, jobs]) => ({ leg, jobs }))
      .sort((a, b) => b.jobs - a.jobs || compareText(a.leg, b.leg)),
    firstSeen: runs.at(-1)?.leg.runCreatedAt ?? "",
    lastSeen: runs[0]?.leg.runCreatedAt ?? "",
    examples: runs
      .slice(0, EXAMPLES_PER_ROW)
      .map((s) => ({ url: s.leg.url, at: s.leg.runCreatedAt })),
  };
}

/** One row per (file-or-unknown, test name), most flaky first, then most recently seen. */
export function aggregateFlakyTests(legs: readonly LegResult[]): FlakyRow[] {
  const groups = new Map<string, Group>();
  for (const leg of legs) {
    for (const test of leg.tests) {
      const key = keyOf(test);
      const group = groups.get(key) ?? { file: test.file, name: test.name, sightings: [] };
      group.sightings.push({ leg, test });
      groups.set(key, group);
    }
  }
  foldNamelessRows(groups);
  return [...groups.values()]
    .map(toRow)
    .sort(
      (a, b) =>
        b.jobs - a.jobs || compareText(b.lastSeen, a.lastSeen) || compareText(a.name, b.name),
    );
}
