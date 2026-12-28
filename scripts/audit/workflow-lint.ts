#!/usr/bin/env bun

/**
 * audit:workflow-lint — every GitHub Actions workflow in this repo must be
 * structurally valid and contain only syntactically valid shell. Every job
 * needs a time limit, and every app token names its permissions.
 *
 * WHY THIS EXISTS. A heredoc body inside a `run: |` block has to start at
 * column 0, and doing so TERMINATES the YAML block scalar — which makes the
 * whole workflow file invalid. GitHub's response to an invalid workflow is
 * uniquely hard to read: it records a run with **zero jobs** and a `failure`
 * conclusion, so the PR goes red with no job, no log, and no annotation. It is
 * easily mistaken for a product failure. This cost a full CI round trip on
 * `install-smoke.yml`.
 *
 * Crucially, `js-yaml` parses that file WITHOUT complaint, so "it parses" is
 * not sufficient validation — hence the explicit column-0 check, which is the
 * real point of this gate.
 *
 * Local + deterministic (checked-in files only, no network, no token), so it
 * runs in the preflight fast tier. `--root <path>` aims it at another checkout.
 *
 * KNOWN GAP, stated rather than implied: `bash -n` is a *parser*, so it catches
 * syntax errors but NOT runtime faults. In particular an unbound variable under
 * `set -u` (e.g. a bare `$XDG_RUNTIME_DIR`) parses fine and still aborts the
 * step at run time. Catching that would need shellcheck-grade analysis.
 */

import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { load as loadYaml } from "js-yaml";

import { parseRootArg } from "../structure-audit/check-action-sha-pins.ts";
import { readWorkflowFiles } from "../structure-audit/check-workflow-run-triggers.ts";

/**
 * Keys allowed to start at column 0 in a workflow file. Anything else there
 * means a block scalar was terminated early — see the header.
 */
export const TOP_LEVEL_KEYS: readonly string[] = [
  "name",
  "on",
  "concurrency",
  "permissions",
  "jobs",
  "env",
  "defaults",
  "run-name",
];

export interface ColumnZeroEscape {
  readonly line: number;
  readonly content: string;
}

/** A step a finding points at. */
export interface StepRef {
  readonly job: string;
  readonly step: string;
}

export interface BashBody extends StepRef {
  readonly script: string;
}

type Fields = Record<string, unknown>;

function isRecord(value: unknown): value is Fields {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The workflow and its jobs. Nothing for a file that does not parse: `lintWorkflow` reports that itself. */
function readWorkflow(text: string): { doc: Fields; jobs: [string, Fields][] } {
  let doc: unknown;
  try {
    doc = loadYaml(text);
  } catch {
    doc = undefined;
  }
  if (!isRecord(doc)) return { doc: {}, jobs: [] };
  const jobs = isRecord(doc["jobs"]) ? Object.entries(doc["jobs"]) : [];
  return { doc, jobs: jobs.filter((entry): entry is [string, Fields] => isRecord(entry[1])) };
}

/** The steps of a job, each with the name a finding calls it by. */
function stepsOf(job: Fields): { label: string; step: Fields }[] {
  const steps: unknown[] = Array.isArray(job["steps"]) ? job["steps"] : [];
  return steps.flatMap((step, i) => {
    if (!isRecord(step)) return [];
    const name = step["name"];
    return [{ label: typeof name === "string" ? name : `step #${String(i + 1)}`, step }];
  });
}

/**
 * Lines starting at column 0 that are not a recognised top-level key.
 *
 * Deliberately textual rather than AST-based: the whole failure mode is that
 * the parser accepts the file, so an AST walk cannot see the problem.
 */
export function findColumnZeroEscapes(text: string): ColumnZeroEscape[] {
  const out: ColumnZeroEscape[] = [];
  text.split(/\r?\n/).forEach((line, i) => {
    if (line === "" || /^\s/.test(line)) return;
    // Column-0 comments and document markers are ordinary YAML. 13 of this
    // repo's workflows open with a comment block (156 such lines), so treating
    // them as escapes would fail the gate on a completely valid tree. The
    // trade-off is a comment line inside a heredoc body being skipped — but a
    // heredoc that is ALL comments is not a shape worth chasing.
    if (line.startsWith("#") || line === "---" || line === "...") return;
    const key = /^([A-Za-z_-]+):/.exec(line)?.[1];
    if (key !== undefined && TOP_LEVEL_KEYS.includes(key)) return;
    out.push({ line: i + 1, content: line });
  });
  return out;
}

function shellOf(step: Record<string, unknown>, jobDefault: string | undefined): string {
  const explicit = step["shell"];
  if (typeof explicit === "string") return explicit;
  // GitHub's default `run:` shell is bash on Linux/macOS and pwsh on Windows.
  // We cannot know the runner OS statically (it is often a matrix value), so
  // treat an unspecified shell as bash: this repo always marks its Windows
  // steps `shell: pwsh` explicitly, so the residual false-positive risk is a
  // Windows step that omits `shell:` — which would be a bug regardless.
  return jobDefault ?? "bash";
}

function defaultShell(container: unknown): string | undefined {
  if (!isRecord(container)) return undefined;
  const defaults = container["defaults"];
  if (!isRecord(defaults)) return undefined;
  const run = defaults["run"];
  if (!isRecord(run)) return undefined;
  const shell = run["shell"];
  return typeof shell === "string" ? shell : undefined;
}

/** Every `run:` body that GitHub will execute with bash. */
export function bashRunBodies(text: string): BashBody[] {
  const { doc, jobs } = readWorkflow(text);
  const workflowShell = defaultShell(doc);
  return jobs.flatMap(([job, fields]) => {
    const jobShell = defaultShell(fields) ?? workflowShell;
    return stepsOf(fields).flatMap(({ label, step }) => {
      const script = step["run"];
      if (typeof script !== "string") return [];
      const shell = shellOf(step, jobShell);
      return shell === "bash" || shell === "sh" ? [{ job, step: label, script }] : [];
    });
  });
}

/**
 * Jobs that run steps on a runner without declaring `timeout-minutes`.
 *
 * WHY THIS IS A GATE. A job with no `timeout-minutes` inherits GitHub's
 * 360-minute default, so a step that wedges rather than fails holds a runner
 * slot for six hours and, when downstream jobs `needs:` it, holds the whole
 * workflow with it. That is not hypothetical here: on 2026-08-19 the Sandbox
 * leg of `coverage-gates-pal` wedged in its apt step on two concurrent runs —
 * a job that normally finishes in 1-4 minutes — and the fix (`_test-suite.yml`,
 * see the comment above its `timeout-minutes: 30`) capped that one job while
 * seven others across the tree still had no cap at all.
 *
 * Reusable-workflow callers (`uses:` at job level) are skipped, not exempted:
 * GitHub rejects `timeout-minutes` on them outright, and the timeout belongs
 * on the jobs inside the called workflow.
 */
export function jobsWithoutTimeout(text: string): string[] {
  return readWorkflow(text)
    .jobs.filter(([, job]) => typeof job["uses"] !== "string")
    .filter(([, job]) => job["timeout-minutes"] === undefined)
    .map(([name]) => name);
}

/** The one app that can only read (names of secrets, for the weekly health check): its token needs no narrowing. */
const READ_ONLY_APP = /\bsecrets\.SECRET_AUDITOR_CLIENT_ID\b/;

function mintsWithoutPermissions(step: Fields): boolean {
  const uses = step["uses"];
  if (typeof uses !== "string") return false;
  if (!uses.startsWith("actions/create-github-app-token@")) return false;
  const inputs = isRecord(step["with"]) ? step["with"] : {};
  const app = inputs["client-id"];
  if (typeof app === "string" && READ_ONLY_APP.test(app)) return false;
  return !Object.keys(inputs).some((key) => key.startsWith("permission-"));
}

/**
 * Steps that mint a GitHub App token without naming its permissions.
 *
 * WHY THIS IS A GATE. Without a `permission-*` input the token carries every permission of the app, and an app has what
 * its most demanding workflow needs. Until 2026-12-28 `cla.yml` handed such a token to a third-party action, on a
 * workflow that any outsider's pull request starts.
 */
export function appTokensWithoutPermissions(text: string): StepRef[] {
  return readWorkflow(text).jobs.flatMap(([job, fields]) =>
    stepsOf(fields)
      .filter(({ step }) => mintsWithoutPermissions(step))
      .map(({ label }) => ({ job, step: label })),
  );
}

/**
 * `checkScript` returns an error message, or null when the script is valid.
 * Injected so the pure lint logic is testable without a shell on PATH; the CLI
 * passes a `bash -n` implementation. Omitting it skips the shell check.
 */
export function lintWorkflow(
  file: string,
  text: string,
  checkScript?: (script: string) => string | null,
): string[] {
  const findings: string[] = [];

  try {
    loadYaml(text);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    findings.push(`${file}: could not be parsed as YAML (${message})`);
    // A file that does not parse cannot be walked for steps, but the column-0
    // check below is textual and still applies — and is usually the cause.
  }

  for (const esc of findColumnZeroEscapes(text)) {
    findings.push(
      `${file}:${String(esc.line)}: line starts at column 0 but is not a top-level key ` +
        `(${esc.content.slice(0, 60)}) — this terminates the enclosing block scalar and ` +
        `makes the workflow invalid; GitHub will record a run with zero jobs. If this is a ` +
        `heredoc body, use printf and keep every line indented.`,
    );
  }

  for (const job of jobsWithoutTimeout(text)) {
    findings.push(
      `${file}: job "${job}" declares no \`timeout-minutes\`, so it inherits GitHub's ` +
        `360-minute default — a wedged step holds a runner slot for six hours instead of ` +
        `failing. Add a cap a few times the job's normal runtime.`,
    );
  }

  for (const { job, step } of appTokensWithoutPermissions(text)) {
    findings.push(
      `${file}: step "${step}" in job "${job}" mints an app token without a \`permission-*\` input, so it ` +
        `carries every permission of the app. Name the ones the job needs.`,
    );
  }

  if (checkScript !== undefined) {
    for (const body of bashRunBodies(text)) {
      const err = checkScript(body.script);
      if (err !== null) {
        findings.push(
          `${file}: bash syntax error in job "${body.job}" step "${body.step}": ${err}`,
        );
      }
    }
  }

  return findings;
}

/** `bash -n` over a temp file; null when the script parses. */
export function makeBashChecker(): ((script: string) => string | null) | null {
  const dir = mkdtempSync(join(tmpdir(), "nimbus-wf-lint-"));
  const scratch = join(dir, "body.sh");
  try {
    writeFileSync(scratch, "true\n");
    execFileSync("bash", ["-n", scratch], { stdio: "pipe" });
  } catch {
    return null;
  }
  return (script: string): string | null => {
    writeFileSync(scratch, script);
    try {
      execFileSync("bash", ["-n", scratch], { stdio: "pipe" });
      return null;
    } catch (e) {
      const err = e as { stderr?: Buffer };
      return String(err.stderr ?? e)
        .replaceAll(scratch, "<step>")
        .trim();
    }
  };
}

if (import.meta.main) {
  const label = "audit:workflow-lint";
  const root = parseRootArg(process.argv.slice(2));
  const files = readWorkflowFiles(root);
  const checker = makeBashChecker();

  const findings: string[] = [];
  for (const f of files) {
    findings.push(...lintWorkflow(f.path, f.text, checker ?? undefined));
  }

  for (const finding of findings) {
    const [file] = finding.split(":");
    console.error(`::error file=${file}::${finding}`);
  }
  if (findings.length > 0) {
    console.error(`${label}: FAILED — ${String(findings.length)} finding(s)`);
    process.exit(1);
  }
  // Say plainly when the shell half did not run, so a green line never
  // overstates what was actually checked.
  const shellNote =
    checker === null
      ? "bash unavailable — YAML + column-0 checks only"
      : `${String(files.reduce((n, f) => n + bashRunBodies(f.text).length, 0))} bash body(ies) parsed`;
  console.log(`${label}: OK (${String(files.length)} workflow(s), ${shellNote})`);
}
