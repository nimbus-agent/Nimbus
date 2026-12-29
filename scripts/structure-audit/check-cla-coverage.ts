#!/usr/bin/env bun

/**
 * audit:cla-coverage — asserts every public repo has `.github/workflows/cla.yml`,
 * that its CLA signature-version string is identical across all of them, that it
 * checks the commits' authors the way Nimbus's does, AND that the check it reports
 * is required on `main`. So a missing workflow, a partial version bump, a repo left
 * behind, or a check that nobody has to pass goes red. The repos come from
 * GitHub; the few without a CLA are named in `_org-repos.ts`. Same fail-soft-local /
 * strict-in-CI contract as the other org-drift-sweep gates.
 */

import { isDeepStrictEqual } from "node:util";

import { parse } from "yaml";

import {
  classifyReadFailure,
  type GhResult,
  isRecord,
  isStrict,
  runGh,
  strictSkip,
} from "./_gh-audit.ts";
import { listActiveRepos, outputLines, reposToAudit, WITHOUT_CLA_CHECK } from "./_org-repos.ts";

export interface AuditResult {
  ok: boolean;
  errors: string[];
}

/** Classify one per-repo contents read into read / absent / indeterminate. */
export function classifyRepoRead(res: GhResult): { kind: "read" | "absent" | "indeterminate" } {
  if (res.ok) return { kind: "read" };
  return { kind: classifyReadFailure(res.httpStatus) };
}

/**
 * Pure diff. `live[repo]` is the repo's observed CLA signature-version
 * (e.g. "version1"), "" if a cla.yml exists but no version could be parsed, or
 * `null` if cla.yml is absent. Flags absent workflows, unparseable versions, and
 * any version differing from the first repo's.
 */
export function diffClaCoverage(repos: string[], live: Record<string, string | null>): AuditResult {
  const errors: string[] = [];
  let expected: string | undefined;
  for (const repo of repos) {
    const v = live[repo];
    if (v === null || v === undefined) {
      errors.push(`${repo}: no cla.yml workflow`);
      continue;
    }
    if (v === "") {
      errors.push(`${repo}: cla.yml has no parseable signature version`);
      continue;
    }
    if (expected === undefined) expected = v;
    else if (v !== expected) {
      errors.push(`${repo}: cla version ${v} != ${expected} (partial bump?)`);
    }
  }
  return { ok: errors.length === 0, errors };
}

const CLA_ACTION = "contributor-assistant/github-action@";
const AUTHORS_ACTION = "nimbus-agent/.github/actions/cla-authors@";

/** The step of a job that runs the action, or `undefined`. */
function stepWith(job: unknown, action: string): unknown {
  const steps = isRecord(job) && Array.isArray(job["steps"]) ? job["steps"] : [];
  return steps.find((step: unknown) => isRecord(step) && String(step["uses"]).startsWith(action));
}

/** The job of a cla.yml that runs the CLA action, with its id, or `undefined` where no job does. */
function claJob(yaml: string): [id: string, job: unknown] | undefined {
  let workflow: unknown;
  try {
    workflow = parse(yaml);
  } catch {
    return undefined;
  }
  const jobs = isRecord(workflow) && isRecord(workflow["jobs"]) ? workflow["jobs"] : {};
  return Object.entries(jobs).find(([, job]) => stepWith(job, CLA_ACTION) !== undefined);
}

/**
 * The name of the check a cla.yml reports: that of the job that runs the CLA action, or "" where no
 * job does. Read from the file, because the repos do not all call it the same.
 */
export function claCheckName(yaml: string): string {
  const found = claJob(yaml);
  if (found === undefined) return "";
  const [id, job] = found;
  return isRecord(job) && typeof job["name"] === "string" ? job["name"] : id;
}

/**
 * The repos whose CLA job does not check who wrote the commits, or does it in another way than
 * Nimbus's: at another commit of the action, under another condition, with other exceptions or
 * against another signatures file. `workflows[repo]` is the text of its cla.yml.
 */
export function diffAuthorChecks(workflows: Readonly<Record<string, string>>): string[] {
  const authorStep = (yaml: string): unknown => stepWith(claJob(yaml)?.[1], AUTHORS_ACTION);
  const model = authorStep(workflows["Nimbus"] ?? "");
  return Object.entries(workflows).flatMap(([repo, yaml]) => {
    const step = authorStep(yaml);
    if (step === undefined) return [`${repo}: cla.yml does not check who wrote the commits`];
    if (isDeepStrictEqual(step, model)) return [];
    return [`${repo}: cla.yml checks who wrote the commits in another way than Nimbus's`];
  });
}

/**
 * The repos where the CLA check runs without counting. `checks[repo]` is what its cla.yml reports
 * ({@link claCheckName}), `required[repo]` the checks the rules of its main branch ask for.
 */
export function diffRequiredClaChecks(
  checks: Readonly<Record<string, string>>,
  required: Readonly<Record<string, readonly string[]>>,
): string[] {
  return Object.entries(checks).flatMap(([repo, check]) => {
    if (check === "") return [`${repo}: no job in cla.yml runs the CLA action`];
    if (required[repo]?.includes(check)) return [];
    return [
      `${repo}: the check "${check}" is not required on main, so an unsigned pull request can be merged`,
    ];
  });
}

/** Extract the `version<N>` segment from a `path-to-signatures` line in cla.yml. */
function parseVersion(yaml: string): string {
  const m = yaml.match(/path-to-signatures:\s*['"]?signatures\/(version\d+)\//);
  return m?.[1] ?? "";
}

if (import.meta.main) {
  const strict = isStrict(process.argv.slice(2), process.env);
  const label = "audit:cla-coverage";

  const stop: (reason?: string) => never = (reason) => {
    const outcome = strictSkip(label, strict, reason);
    if (outcome.code === 1) console.error(outcome.message);
    else console.warn(outcome.message);
    process.exit(outcome.code);
  };
  const stopAtFailedRead = (repo: string, res: GhResult): never =>
    stop(
      `cla-coverage indeterminate — ${repo} read failed transiently (HTTP ${res.httpStatus ?? "?"})`,
    );

  // The list is the reachability probe too. The repos are PUBLIC, so reading
  // their contents needs no auth and a per-repo 404 unambiguously means "cla.yml
  // absent" — a real finding, not an auth question. The only fail-soft case is
  // `gh`/network being unavailable at all, which this one call detects. (This is
  // why we do NOT reuse ruleset-drift's queried===0 heuristic: there, a 404 could
  // mean unauthorized; here it cannot.)
  const active = listActiveRepos();
  if (active === null) stop();

  const { repos, errors } = reposToAudit(active, WITHOUT_CLA_CHECK);
  const live: Record<string, string | null> = {};
  const workflows: Record<string, string> = {};
  const checks: Record<string, string> = {};
  const required: Record<string, string[]> = {};
  for (const repo of repos) {
    const res = runGh([
      "gh",
      "api",
      `repos/nimbus-agent/${repo}/contents/.github/workflows/cla.yml`,
      "--jq",
      ".content",
    ]);
    // Only a 404 means "cla.yml absent" (a real finding). A transient failure
    // (5xx, 403 rate-limit, network) must NOT be recorded as absence — that
    // would turn a blip into a fake "repo lost its CLA gate" red. The list
    // above proves reachability at one instant; it cannot vouch for every
    // subsequent call, so each read is classified on its own status.
    const cls = classifyRepoRead(res);
    if (cls.kind === "indeterminate") stopAtFailedRead(repo, res);
    if (cls.kind === "absent") {
      live[repo] = null;
      continue;
    }
    // `.replace(/\s/g, "")` strips the newlines GitHub inserts into the base64
    // *envelope* of the contents API response — NOT the decoded YAML. Do not
    // "simplify" it away: without it, Buffer decoding of the wrapped base64 fails.
    const yaml = Buffer.from(res.stdout.replace(/\s/g, ""), "base64").toString("utf8");
    live[repo] = parseVersion(yaml);
    workflows[repo] = yaml;
    checks[repo] = claCheckName(yaml);

    // A branch without rules answers with an empty list, so any failure here is transient.
    const rules = runGh([
      "gh",
      "api",
      "--paginate",
      `repos/nimbus-agent/${repo}/rules/branches/main`,
      "--jq",
      '.[] | select(.type == "required_status_checks") | .parameters.required_status_checks[].context',
    ]);
    if (!rules.ok) stopAtFailedRead(repo, rules);
    required[repo] = outputLines(rules.stdout);
  }

  errors.push(
    ...diffClaCoverage(repos, live).errors,
    ...diffAuthorChecks(workflows),
    ...diffRequiredClaChecks(checks, required),
  );
  if (errors.length > 0) {
    for (const err of errors) console.error(`${label}: ${err}`);
    process.exit(1);
  }
  console.log(`${label}: OK (${repos.length} repos)`);
}
