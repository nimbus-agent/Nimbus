#!/usr/bin/env bun

import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { medianBaseline } from "./baseline-median.ts";
import { takeFlag } from "./bench-args.ts";
import { GhCli } from "./bench-ci-gh.ts";
import type { HistoryLine } from "./history-line.ts";
import { COMMENT_MARKER_PREFIX, composePrCommentBody } from "./pr-comment-formatter.ts";
import { SLO_THRESHOLDS, thresholdsBySurface } from "./slo-thresholds.ts";
import {
  compareAgainstHistory,
  isFailingComparison,
  type SurfaceComparison,
} from "./threshold-comparator.ts";
import type { RunnerKind } from "./types.ts";

export interface RunBenchCiDeps {
  gh: GhCli;
  env?: Record<string, string | undefined>;
  stdout?: (s: string) => void;
  stderr?: (s: string) => void;
  tmpDir?: string;
}

interface ParsedArgs {
  current: string;
  runner: RunnerKind;
  prevDir?: string;
}

function parseArgs(args: string[]): ParsedArgs {
  const current = takeFlag(args, "--current");
  const runner = takeFlag(args, "--runner");
  const prevDir = takeFlag(args, "--prev-dir");
  if (current === undefined) throw new Error("--current <path> is required");
  if (runner === undefined) throw new Error("--runner <runner-id> is required");
  return { current, runner: runner as RunnerKind, ...(prevDir !== undefined && { prevDir }) };
}

function parseHistoryFile(path: string): HistoryLine {
  const raw = readFileSync(path, "utf8");
  const lines = raw.split("\n").filter((s) => s.trim() !== "");
  const last = lines.at(-1);
  if (last === undefined) throw new Error(`history file is empty: ${path}`);
  return JSON.parse(last) as HistoryLine;
}

function readPullRequestNumber(env: Record<string, string | undefined>): number | null {
  const ref = env["GITHUB_REF"];
  if (ref === undefined) return null;
  const m = /^refs\/pull\/(\d+)\//.exec(ref);
  return m === null ? null : Number.parseInt(m[1] ?? "", 10);
}

/**
 * How many recent successful `main` runs to median the baseline over. Comparing the current run
 * against the run-over-run median (rather than a single previous run) makes the delta gate robust
 * to a lone lucky-fast/unlucky-slow baseline — the root cause of the no-code-change perf flapping
 * observed on `main`.
 */
const BASELINE_RUN_COUNT = 5;

/**
 * Which `main` runs can hold a baseline for this runner. A push to `main` benches on Ubuntu only
 * (`_perf.yml`: the macOS and Windows benches held the macOS runners PR legs queue for), so for
 * macOS and Windows only the nightly `schedule` runs carry a `perf-<runner>-<sha>` artifact.
 * Listing every event there would fill the five slots with Ubuntu-only push runs and leave the
 * PR with no baseline at all.
 */
export function baselineEventFor(runner: RunnerKind): "schedule" | undefined {
  return runner === "gha-macos" || runner === "gha-windows" ? "schedule" : undefined;
}

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** The median of recent `main` runs, or null. What could not be read is said on `stderr`. */
export async function resolveBaseline(
  gh: GhCli,
  runner: RunnerKind,
  prevDir: string,
  stderr: (s: string) => void,
): Promise<HistoryLine | null> {
  let runs: { databaseId: number; headSha: string }[];
  const event = baselineEventFor(runner);
  try {
    runs = await gh.runListRecentSuccesses({
      workflow: "_perf.yml",
      branch: "main",
      limit: BASELINE_RUN_COUNT,
      ...(event !== undefined && { event }),
    });
  } catch (err) {
    stderr(`bench-ci: gh run list failed: ${errMsg(err)}; treating as first-run`);
    return null;
  }
  if (runs.length === 0) return null;

  // A folder per RUN: nightly runs of a quiet `main` share a headSha, and `gh` refuses to overwrite.
  const lines = await Promise.all(
    runs.map(async ({ databaseId, headSha }): Promise<HistoryLine | null> => {
      const dir = join(prevDir, String(databaseId));
      try {
        mkdirSync(dir, { recursive: true });
        const name = `perf-${runner}-${headSha}`;
        if (!(await gh.runDownloadArtifact({ runId: databaseId, name, dir }))) return null;
      } catch (err) {
        stderr(`bench-ci: gh run download (${headSha}) failed: ${errMsg(err)}; skipping`);
        return null;
      }
      try {
        return parseHistoryFile(join(dir, "run-history.jsonl"));
      } catch (err) {
        stderr(`bench-ci: baseline artifact (${headSha}) unreadable: ${errMsg(err)}; skipping`);
        return null;
      }
    }),
  );
  return medianBaseline(lines.filter((l) => l !== null));
}

async function upsertComment(
  gh: GhCli,
  pr: number,
  runner: RunnerKind,
  body: string,
  tmpDir: string,
  env: Record<string, string | undefined>,
): Promise<void> {
  const scratchDir = mkdtempSync(join(tmpDir, `bench-ci-comment-${runner}-`));
  const bodyFile = join(scratchDir, "body.md");
  writeFileSync(bodyFile, body, "utf8");

  const marker = `<!-- ${COMMENT_MARKER_PREFIX}:${runner} -->`;
  const existing = await gh.prCommentList({ pr });
  const ours = existing.find((c) => c.body.startsWith(marker));
  const repo = env["GITHUB_REPOSITORY"];
  if (ours !== undefined && repo !== undefined) {
    await gh.prCommentEdit({ commentId: ours.id, bodyFile, repo });
  } else {
    await gh.prCommentCreate({ pr, bodyFile });
  }
}

function writeStepSummary(env: Record<string, string | undefined>, body: string): void {
  const path = env["GITHUB_STEP_SUMMARY"];
  if (path === undefined) return;
  writeFileSync(path, `${body}\n`, { flag: "a" });
}

function decideExit(comparisons: readonly SurfaceComparison[]): number {
  const lookup = thresholdsBySurface();
  for (const c of comparisons) {
    const slo = lookup.get(c.surfaceId);
    if (slo === undefined) continue;
    if (isFailingComparison(c, slo)) return 1;
  }
  return 0;
}

export async function runBenchCiMain(args: string[], deps: RunBenchCiDeps): Promise<number> {
  const env = deps.env ?? process.env;
  const stdout = deps.stdout ?? ((s: string) => process.stdout.write(`${s}\n`));
  const stderr = deps.stderr ?? ((s: string) => process.stderr.write(`${s}\n`));
  const tmpRoot = deps.tmpDir ?? tmpdir();

  const { current: currentPath, runner, prevDir } = parseArgs(args);
  const current = parseHistoryFile(currentPath);

  const previous = await resolveBaseline(
    deps.gh,
    runner,
    prevDir ?? join(tmpRoot, `bench-ci-prev-${runner}`),
    stderr,
  );

  const comparisons = compareAgainstHistory(current, previous, SLO_THRESHOLDS, runner);
  const body = composePrCommentBody(comparisons, current, previous);
  stdout(body);
  writeStepSummary(env, body);

  if (env["GITHUB_EVENT_NAME"] === "pull_request") {
    const pr = readPullRequestNumber(env);
    if (pr !== null) {
      try {
        await upsertComment(deps.gh, pr, runner, body, tmpRoot, env);
      } catch (err) {
        stderr(
          `bench-ci: comment upsert failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }

  // Push-to-main publishes the baseline + feeds the trend; it has no PR to
  // attribute a regression to, so it never gates. Only pull_request events gate
  // (gate-class only, via isFailingComparison inside decideExit).
  if (env["GITHUB_EVENT_NAME"] !== "pull_request") return 0;

  return decideExit(comparisons);
}

if (import.meta.main) {
  const code = await runBenchCiMain(process.argv.slice(2), { gh: new GhCli() });
  process.exit(code);
}
