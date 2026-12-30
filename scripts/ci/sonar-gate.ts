#!/usr/bin/env bun
// scripts/ci/sonar-gate.ts — the step that fails a build over new bugs, vulnerabilities, unreviewed hotspots or
// uncovered new code. It reads what the scan step left behind, waits for SonarCloud to finish the analysis, and asks for
// the verdict.
//
//   verdict ERROR                          fails the job
//   verdict OK                             passes
//   no report, or none of its address      fails: the scanner crashed or did not upload, so nothing was scored
//   SonarCloud fails, is late or unclear   passes with a warning: the upload happened, the fault is on their side
//
// SonarCloud now and then answers with an error page in place of JSON. Such an answer is asked for again. Until
// 2026-12-30 this was a shell step, and one page of that sort failed a run on `main` whose verdict was OK.
//
// Usage: SONAR_TOKEN=… SCAN_OUTCOME=… bun scripts/ci/sonar-gate.ts   (from the repository root)

import { existsSync, readFileSync } from "node:fs";

const REPORT = ".scannerwork/report-task.txt";
const VERDICT_URL = "https://sonarcloud.io/api/qualitygates/project_status?analysisId=";
const TASK_LOOKS = 40;
const VERDICT_TRIES = 5;
const PAUSE_MS = 3000;
const REQUEST_MS = 30_000;

export interface SonarGateDeps {
  /** The scanner's report, or null when it left none. */
  readonly report: string | null;
  readonly scanOutcome: string;
  /** The body of an answer, whatever its status. */
  readonly get: (url: string) => Promise<string>;
  readonly sleep: (ms: number) => Promise<void>;
}

export interface SonarGateResult {
  readonly exitCode: 0 | 1;
  readonly lines: readonly string[];
}

interface Verdict {
  readonly status?: string;
  readonly conditions?: readonly Readonly<Record<string, string>>[];
}

interface Answer {
  readonly task?: { readonly status?: string; readonly analysisId?: string };
  readonly projectStatus?: Verdict;
}

const fail = (...lines: string[]): SonarGateResult => ({ exitCode: 1, lines });
const passWithWarning = (why: string): SonarGateResult => ({
  exitCode: 0,
  lines: [`::warning::${why} Skipping gate (fail-open).`],
});

/** Null for an answer that is no JSON object, and for none at all. */
async function ask(deps: SonarGateDeps, url: string): Promise<Answer | null> {
  try {
    const body: unknown = JSON.parse(await deps.get(url));
    return typeof body === "object" && body !== null ? body : null;
  } catch {
    return null;
  }
}

async function analysisOf(
  deps: SonarGateDeps,
  taskUrl: string,
): Promise<{ readonly id: string } | { readonly why: string }> {
  for (let look = 0; look < TASK_LOOKS; look++) {
    const task = (await ask(deps, taskUrl))?.task;
    const status = task?.status ?? "";
    if (status === "SUCCESS" && task?.analysisId) return { id: task.analysisId };
    if (status === "FAILED" || status === "CANCELED") return { why: `Sonar CE task ${status}.` };
    await deps.sleep(PAUSE_MS);
  }
  return { why: "Sonar CE task did not finish in time." };
}

async function verdictOf(deps: SonarGateDeps, analysisId: string): Promise<Verdict | null> {
  let last: Verdict | null = null;
  for (let attempt = 0; attempt < VERDICT_TRIES; attempt++) {
    if (attempt > 0) await deps.sleep(PAUSE_MS);
    last = (await ask(deps, VERDICT_URL + encodeURIComponent(analysisId)))?.projectStatus ?? last;
    if (last?.status === "OK" || last?.status === "ERROR") return last;
  }
  return last;
}

export async function sonarGate(deps: SonarGateDeps): Promise<SonarGateResult> {
  if (deps.report === null) {
    return fail(
      `::error::No Sonar report-task.txt: the scan did not upload (scan step outcome: ${deps.scanOutcome}), so nothing was scored. Read the 'SonarQube Cloud analysis' step log: an out-of-memory crash needs a larger sonar.javascript.node.maxspace in sonar-project.properties; a network or SonarCloud failure is a rerun.`,
    );
  }
  const taskUrl = /^ceTaskUrl=(.+)$/m.exec(deps.report)?.[1]?.trim() ?? "";
  if (taskUrl === "") {
    return fail(
      "::error::report-task.txt has no ceTaskUrl: the scan did not complete an upload, so nothing was scored.",
    );
  }
  const analysis = await analysisOf(deps, taskUrl);
  if ("why" in analysis) return passWithWarning(analysis.why);
  const verdict = await verdictOf(deps, analysis.id);
  if (verdict?.status === "OK") {
    return { exitCode: 0, lines: ["::notice::SonarQube quality gate passed."] };
  }
  if (verdict?.status !== "ERROR") {
    const said = verdict?.status ?? "unknown";
    return passWithWarning(`Sonar gate status '${said}' is not a definitive verdict.`);
  }
  const failed = (verdict.conditions ?? [])
    .filter((c) => c["status"] === "ERROR")
    .map(
      (c) =>
        `  FAILED: ${c["metricKey"]} actual=${c["actualValue"]} ${c["comparator"]} ${c["errorThreshold"]}`,
    );
  return fail(
    ...failed,
    "::error::SonarQube quality gate FAILED — see the failing conditions above and the SonarCloud dashboard.",
  );
}

if (import.meta.main) {
  const headers = { Authorization: `Bearer ${process.env["SONAR_TOKEN"] ?? ""}` };
  const { exitCode, lines } = await sonarGate({
    report: existsSync(REPORT) ? readFileSync(REPORT, "utf8") : null,
    scanOutcome: process.env["SCAN_OUTCOME"] || "unknown",
    get: async (url) =>
      (await fetch(url, { headers, signal: AbortSignal.timeout(REQUEST_MS) })).text(),
    sleep: Bun.sleep,
  });
  for (const line of lines) console.log(line);
  process.exitCode = exitCode;
}
