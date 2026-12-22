#!/usr/bin/env bun
// scripts/ci/test-with-retry.ts — run one `bun test` suite with ONE retry that re-runs only the
// files that failed, whenever the failures can all be attributed to files.
//
// Both macOS/Windows legs (the PR cross-platform legs in `ci.yml` and the push leg in
// `_test-suite.yml`) used to retry by re-running the WHOLE suite: ~13 minutes on a Windows shard,
// ~25 on the push leg, to recover one test that timed out on a starved runner. Over the 41
// windows-2025 2/2 shards measured 2026-10-10 → 10-16, 14 needed that retry.
//
// The retry is targeted only when the report accounts for every failure. Bun leaves a file that
// throws while LOADING out of the JUnit entirely (measured on 1.4.3) and prints it as an
// "Unhandled error between tests" block, so a JUnit-only retry could go green while that file
// stayed broken. Any of these therefore forces the old full re-run: no JUnit report, no Bun summary
// (killed by the time cap, crashed, hung), an `N error` line or an unhandled-error block, or a fail
// count the JUnit cannot match test for test.
//
// The test output is fenced with `::stop-commands::`. GitHub keeps only 10 warnings and 10 errors
// per step, and the suite's own output (Bun's `::error` lines, fixtures that print workflow
// commands) used to spend that quota before the retry warnings were printed, so the warnings that
// said a retry had masked a failure were mostly lost. The annotations are now this script's own,
// built from the JUnit, at most 10 of each kind, the most important first.
//
// An attempt is killed at `--cap-seconds` of wall clock, and, with `--silence-seconds`, once it has
// printed nothing for that long. Under `--parallel`, Bun prints a file's results when the file
// finishes, so a long silence means no worker finished anything. A HUNG worker is not stopped by
// Bun's per-test `--timeout`: on macOS a `node:child_process` child spawned inside a `--parallel`
// worker can exit without Bun ever noticing (oven-sh/bun#41024), and the attempt then idled until
// the cap — three macOS PR legs on 2026-10-16/17 sat 19–22 minutes on one file each. Either kill
// exits 124 and gets a full re-run.
//
// Usage:
//   bun scripts/ci/test-with-retry.ts --label=<l> --cap-seconds=<n> --report-dir=<dir>
//     [--silence-seconds=<n>] [--final-junit=<path>] -- bun test <paths…> <flags…>
//
// Writes `<dir>/junit-attempt-<N>.xml` and `<dir>/attempt-<N>.log` per attempt, appends a block to
// `$GITHUB_STEP_SUMMARY` when a retry ran, and exits with the final attempt's code (2 on misuse).
// `--final-junit` receives the report of record: attempt 1's, or attempt 1's with the retried
// files' suites replaced by the retry's, or the full re-run's. Flags that take a value must be
// written `--flag=value`, except `--timeout <n>` style pairs, which are carried through intact.

import { randomUUID } from "node:crypto";
import { appendFile, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { writeAll } from "../lib/write-all.ts";
import {
  type AttemptResult,
  annotationLines,
  describeAttempt,
  describePlan,
  type Outcome,
  summaryMarkdown,
} from "./test-with-retry/annotations.ts";
import { failingCases, mergeJunit } from "./test-with-retry/junit.ts";
import {
  type BunSummary,
  parseBunSummary,
  planRetry,
  type RetryPlan,
  retryArgv,
} from "./test-with-retry/retry-plan.ts";
import { type Limits, spawnWithLimits } from "./test-with-retry/spawn-attempt.ts";

export {
  type AttemptResult,
  annotationLines,
  type Outcome,
  summaryMarkdown,
} from "./test-with-retry/annotations.ts";
export { type FailingCase, failingCases, mergeJunit } from "./test-with-retry/junit.ts";
export {
  type BunSummary,
  parseBunSummary,
  planRetry,
  type RetryPlan,
  retryArgv,
} from "./test-with-retry/retry-plan.ts";
export { killReason, type Limits } from "./test-with-retry/spawn-attempt.ts";

export interface Deps {
  readonly run: (
    argv: readonly string[],
    limits: Limits,
    logPath: string,
  ) => Promise<{ code: number; output: string }>;
  readonly readText: (path: string) => Promise<string | undefined>;
  readonly writeText: (path: string, text: string) => Promise<void>;
  readonly removeFile: (path: string) => Promise<void>;
  readonly appendSummary: (markdown: string) => Promise<void>;
  readonly emit: (line: string) => void;
}
const EXIT_USAGE = 2;

// ── Running it ────────────────────────────────────────────────────────────────────────────────

interface Options extends Limits {
  readonly label: string;
  readonly reportDir: string;
  readonly finalJunit: string | undefined;
}

function parseOptions(args: readonly string[]): Options | undefined {
  const get = (name: string): string | undefined =>
    args.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
  const positive = (raw: string | undefined): number | undefined => {
    const n = Number(raw);
    return raw !== undefined && Number.isFinite(n) && n > 0 ? n : undefined;
  };
  const label = get("label");
  const capSeconds = positive(get("cap-seconds"));
  const silenceRaw = get("silence-seconds");
  const silenceSeconds = positive(silenceRaw);
  const reportDir = get("report-dir")?.replace(/[\\/]+$/, "");
  if (label === undefined || reportDir === undefined || reportDir === "") return undefined;
  if (capSeconds === undefined) return undefined;
  // Given but unusable is a mistake to report, not a watchdog to silently drop.
  if (silenceRaw !== undefined && silenceSeconds === undefined) return undefined;
  return { label, capSeconds, silenceSeconds, reportDir, finalJunit: get("final-junit") };
}

interface Attempt extends AttemptResult {
  readonly xml: string | undefined;
  readonly summary: BunSummary | undefined;
}

async function runAttempt(
  n: number,
  cmd: readonly string[],
  opts: Options,
  deps: Deps,
): Promise<Attempt> {
  // Removed first, so a report left behind by anything earlier can never stand in for this
  // attempt's — a stale report would make an attempt that wrote none look attributable.
  const outfile = `${opts.reportDir}/junit-attempt-${String(n)}.xml`;
  await deps.removeFile(outfile);
  const token = randomUUID().replaceAll("-", "");
  deps.emit(`::stop-commands::${token}`);
  const { code, output } = await deps.run(
    [...cmd, "--reporter=junit", `--reporter-outfile=${outfile}`],
    { capSeconds: opts.capSeconds, silenceSeconds: opts.silenceSeconds },
    `${opts.reportDir}/attempt-${String(n)}.log`,
  );
  deps.emit(`::${token}::`);
  const xml = await deps.readText(outfile);
  return {
    code,
    xml,
    cases: xml === undefined ? undefined : failingCases(xml),
    summary: parseBunSummary(output),
  };
}

function reportOfRecord(plan: RetryPlan, first: Attempt, second: Attempt): string | undefined {
  if (plan.kind === "full") return second.xml;
  if (first.xml !== undefined && second.xml !== undefined) return mergeJunit(first.xml, second.xml);
  return second.xml ?? first.xml;
}

export async function main(argv: readonly string[], deps: Deps = realDeps()): Promise<number> {
  const sep = argv.indexOf("--");
  const opts = sep < 0 ? undefined : parseOptions(argv.slice(0, sep));
  const cmd = sep < 0 ? [] : argv.slice(sep + 1);
  const usable =
    opts !== undefined &&
    cmd[0] === "bun" &&
    cmd[1] === "test" &&
    !cmd.some((a) => a.startsWith("--reporter"));
  if (!usable) {
    console.error(
      "usage: test-with-retry.ts --label=<l> --cap-seconds=<n> --report-dir=<dir> [--silence-seconds=<n>] [--final-junit=<path>] -- bun test <paths…> <flags…> (no --reporter flags: this script owns them)",
    );
    return EXIT_USAGE;
  }

  const first = await runAttempt(1, cmd, opts, deps);
  if (first.code === 0) {
    if (opts.finalJunit !== undefined && first.xml !== undefined) {
      await deps.writeText(opts.finalJunit, first.xml);
    }
    return 0;
  }

  const plan = planRetry(first.cases, first.summary);
  deps.emit(
    `[test-with-retry] ${opts.label}: attempt 1 ${describeAttempt(first)}; retrying with ${describePlan(plan)}.`,
  );
  const second = await runAttempt(
    2,
    plan.kind === "targeted" ? retryArgv(cmd, plan.files) : cmd,
    opts,
    deps,
  );
  const outcome: Outcome = { label: opts.label, attempt1: first, plan, final: second };
  for (const line of annotationLines(outcome)) deps.emit(line);
  await deps.appendSummary(summaryMarkdown(outcome));
  const record = reportOfRecord(plan, first, second);
  if (opts.finalJunit !== undefined && record !== undefined) {
    await deps.writeText(opts.finalJunit, record);
  }
  return second.code;
}

function realDeps(): Deps {
  return {
    run: spawnWithLimits,
    readText: async (path) => {
      try {
        return await readFile(path, "utf8");
      } catch {
        return undefined;
      }
    },
    writeText: async (path, text) => {
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, text);
    },
    removeFile: async (path) => {
      await rm(path, { force: true });
    },
    appendSummary: async (markdown) => {
      const target = process.env["GITHUB_STEP_SUMMARY"];
      if (markdown !== "" && target !== undefined && target !== "") {
        await appendFile(target, markdown);
      }
    },
    emit: (line) => {
      writeAll(`${line}\n`);
    },
  };
}

if (import.meta.main) {
  process.exit(await main(process.argv.slice(2)));
}
