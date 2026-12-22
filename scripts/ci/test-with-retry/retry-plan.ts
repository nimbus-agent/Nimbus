/** Decides from a failed attempt whether to re-run only the failed files, and builds that command. */

import type { FailingCase } from "./junit.ts";

export interface BunSummary {
  readonly pass: number;
  readonly fail: number;
  readonly errors: number;
  readonly ran: number;
  /** A "# Unhandled error between tests" block anywhere in the log. */
  readonly unhandled: boolean;
}

export type RetryPlan =
  | { readonly kind: "targeted"; readonly files: readonly string[] }
  | { readonly kind: "full"; readonly reason: string };

// ── Bun's own summary ──────────────────────────────────────────────────────────────────────────

/** ANSI colour codes, in case a run ever prints them; built from the code point, not a literal. */
const ANSI_SGR = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g");

function lastCount(text: string, word: RegExp): number | undefined {
  const re = new RegExp(String.raw`^\s*(\d+) ${word.source}\s*$`, "gm");
  let found: number | undefined;
  for (const m of text.matchAll(re)) found = Number(m[1]);
  return found;
}

/** The totals Bun prints at the end of a run — or `undefined` when the run never printed them. */
export function parseBunSummary(log: string): BunSummary | undefined {
  const text = log.replaceAll(ANSI_SGR, "");
  let ran: number | undefined;
  for (const m of text.matchAll(/^Ran (\d+) tests? across \d+ files?\./gm)) ran = Number(m[1]);
  if (ran === undefined) return undefined;
  return {
    pass: lastCount(text, /pass/) ?? 0,
    fail: lastCount(text, /fail/) ?? 0,
    errors: lastCount(text, /errors?/) ?? 0,
    ran,
    unhandled: /^# Unhandled error between tests/m.test(text),
  };
}

// ── The retry decision ────────────────────────────────────────────────────────────────────────

/** Targeted only when the JUnit accounts for every failure Bun counted; otherwise a full re-run. */
export function planRetry(
  cases: readonly FailingCase[] | undefined,
  summary: BunSummary | undefined,
): RetryPlan {
  if (summary === undefined) {
    return {
      kind: "full",
      reason: "the run printed no summary — killed by the time cap, crashed or hung",
    };
  }
  if (cases === undefined) {
    return { kind: "full", reason: "no JUnit report to attribute the failures" };
  }
  if (summary.unhandled || summary.errors > 0) {
    return {
      kind: "full",
      reason:
        "an error outside any test (a file that failed to load, or an unhandled error between tests) — the JUnit cannot name it",
    };
  }
  if (cases.length === 0) {
    return { kind: "full", reason: "the run failed but no test failed" };
  }
  if (summary.fail !== cases.length) {
    return {
      kind: "full",
      reason: `Bun counted ${String(summary.fail)} failures but the JUnit names ${String(cases.length)}`,
    };
  }
  return { kind: "targeted", files: [...new Set(cases.map((c) => c.file))].sort() };
}

const DROPPED_WITH_VALUE = new Set(["--shard", "--timings"]);

/**
 * The attempt-1 command with its positional path list replaced by `files` (each `./`-prefixed, so
 * Bun reads it as a path rather than a substring filter), and the flags that must not apply to a
 * handful of re-run files removed: sharding, and reading/writing the per-file timings table.
 */
export function retryArgv(cmd: readonly string[], files: readonly string[]): string[] {
  const rest = cmd.slice(2);
  let i = 0;
  while (i < rest.length && !(rest[i] ?? "").startsWith("-")) i += 1;
  const flags: string[] = [];
  for (let j = i; j < rest.length; j += 1) {
    const f = rest[j] ?? "";
    if (DROPPED_WITH_VALUE.has(f)) {
      j += 1;
      continue;
    }
    if (f === "--update-timings" || f.startsWith("--shard=") || f.startsWith("--timings=")) {
      continue;
    }
    flags.push(f);
  }
  return [...cmd.slice(0, 2), ...files.map((f) => `./${f}`), ...flags];
}
