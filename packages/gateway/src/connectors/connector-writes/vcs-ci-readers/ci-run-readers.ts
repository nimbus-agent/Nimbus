// The before-state readers of the CI writes: Jenkins, GitHub Actions, CircleCI and GitLab pipelines.

import {
  arrayAt,
  type BeforeInput,
  type BeforePicked,
  beforeReplyJson,
  boolAt,
  excerptHead,
  nonEmptyString,
  positiveIntegerArg,
  presentFields,
  requiredStringAt,
  shownHead,
  stringAt,
  yesNo,
} from "../before-select.ts";
import type { BeforeStateField, BeforeStateGuard } from "../types.ts";

/**
 * The CircleCI trigger guard: the connector sends `tag` ALONE whenever a tag is set and drops
 * `branch`, so a trigger that sets both would show a branch the pipeline never runs on. Refused,
 * with a fixed reason, when both are set (a null counts as unset).
 */
export const CIRCLECI_BRANCH_AND_TAG_GUARD: BeforeStateGuard = {
  reason: "set either branch or tag, not both: the pipeline runs on the tag alone",
  appliesTo: (picked) => {
    const set = (v: unknown): boolean => v !== undefined && v !== null;
    return set(picked["branch"]) && set(picked["tag"]);
  },
  allows: () => false,
};

/** `jenkins_job_get` / `jenkins_build_get` input: the job name, and the build number when given. */
export function jenkinsReadArgs(
  input: BeforeInput,
  withBuild: boolean,
): Record<string, unknown> | undefined {
  const jobName = nonEmptyString(input["jobName"]);
  if (jobName === undefined) return undefined;
  if (!withBuild) return { jobName };
  const buildNumber = positiveIntegerArg(input["buildNumber"]);
  return buildNumber === undefined ? undefined : { jobName, buildNumber };
}

/** The build number inside a Jenkins `lastBuild`-style reference. */
function buildRef(j: unknown, key: string): string | undefined {
  const n = stringAt(j, [key, "number"]);
  return n === undefined ? undefined : `#${n}`;
}

/** Jenkins `jenkins_job_get` (before-state) for a trigger: the job and its recent builds. */
export function selectJenkinsJob(reply: unknown): readonly BeforeStateField[] {
  const j = beforeReplyJson(reply);
  const name = stringAt(j, ["fullName"]) ?? requiredStringAt(j, ["name"]);
  return [
    { label: "Job", value: excerptHead(name) },
    ...presentFields([
      ["Buildable", yesNo(boolAt(j, ["buildable"]))],
      ["In queue", yesNo(boolAt(j, ["inQueue"]))],
      ["Last build", buildRef(j, "lastBuild")],
      ["Last successful", buildRef(j, "lastSuccessfulBuild")],
      ["Last failed", buildRef(j, "lastFailedBuild")],
      ["Status", shownHead(stringAt(j, ["color"]))],
    ]),
  ];
}

/** An ISO time from a millisecond timestamp, else `undefined`. */
function isoOfMillis(ms: string | undefined): string | undefined {
  if (ms === undefined) return undefined;
  const d = new Date(Number(ms));
  return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
}

/** Jenkins `jenkins_build_get` (before-state) for an abort: whether the build is running at all. */
export function selectJenkinsBuild(reply: unknown): readonly BeforeStateField[] {
  const j = beforeReplyJson(reply);
  const name = requiredStringAt(j, ["fullDisplayName"]);
  const building = boolAt(j, ["building"]);
  let buildingValue: string | undefined;
  if (building === true) buildingValue = "yes";
  else if (building === false) buildingValue = "no: it is not running, so aborting does nothing";
  const duration = stringAt(j, ["duration"]);
  return [
    { label: "Build", value: excerptHead(name) },
    ...presentFields([
      ["Building", buildingValue],
      ["Result", shownHead(stringAt(j, ["result"]))],
      ["Started", isoOfMillis(stringAt(j, ["timestamp"]))],
      ["Duration", duration === undefined ? undefined : `${duration} ms`],
    ]),
  ];
}

/** `gha_run_list` input for a workflow dispatch: the latest run on the branch the dispatch will use. */
export function ghaLatestRunReadArgs(input: BeforeInput): Record<string, unknown> | undefined {
  const owner = nonEmptyString(input["owner"]);
  const repo = nonEmptyString(input["repo"]);
  if (owner === undefined || repo === undefined) return undefined;
  const ref = input["ref"];
  // Unset: the connector dispatches on `main`. Present but not a non-empty string: no read.
  const branch = ref === undefined ? "main" : nonEmptyString(ref);
  return branch === undefined ? undefined : { owner, repo, branch, perPage: 1 };
}

/** GitHub Actions `gha_run_list` (before-state) for a dispatch: the latest run on the branch, ANY workflow. */
export function selectGhaLatestRun(
  reply: unknown,
  picked: BeforePicked,
): readonly BeforeStateField[] {
  const j = beforeReplyJson(reply);
  const runs = arrayAt(j, ["workflow_runs"]);
  if (runs === undefined) throw new Error("before reply: no workflow_runs");
  const ref = picked["ref"];
  const branch = typeof ref === "string" ? ref : "main";
  const branchField: BeforeStateField = {
    label: "Branch (latest run of ANY workflow)",
    value: excerptHead(branch),
  };
  const run: unknown = runs[0];
  if (run === undefined) {
    return [branchField, { label: "Latest run", value: "(none on this branch)" }];
  }
  return [
    branchField,
    ...presentFields([
      ["Workflow", shownHead(stringAt(run, ["name"]))],
      ["Run number", stringAt(run, ["run_number"])],
      ["Status", shownHead(stringAt(run, ["status"]))],
      ["Conclusion", shownHead(stringAt(run, ["conclusion"]))],
      ["Event", shownHead(stringAt(run, ["event"]))],
      ["Commit", shownHead(stringAt(run, ["head_sha"]))],
      ["Started", shownHead(stringAt(run, ["run_started_at"]))],
      ["Actor", shownHead(stringAt(run, ["actor", "login"]))],
    ]),
  ];
}

/** `gha_run_get` input for a cancel. */
export function ghaRunReadArgs(input: BeforeInput): Record<string, unknown> | undefined {
  const owner = nonEmptyString(input["owner"]);
  const repo = nonEmptyString(input["repo"]);
  const runId = positiveIntegerArg(input["runId"]);
  return owner === undefined || repo === undefined || runId === undefined
    ? undefined
    : { owner, repo, runId };
}

/** GitHub Actions `gha_run_get` (before-state) for a cancel; a completed run says cancelling does nothing. */
export function selectGhaRun(reply: unknown): readonly BeforeStateField[] {
  const j = beforeReplyJson(reply);
  const name = stringAt(j, ["name"]) ?? requiredStringAt(j, ["display_title"]);
  const status = stringAt(j, ["status"]);
  const shownStatus =
    status === "completed"
      ? "completed: it has already finished, so cancelling does nothing"
      : status;
  return [
    { label: "Workflow", value: excerptHead(name) },
    ...presentFields([
      ["Run number", stringAt(j, ["run_number"])],
      ["Branch", shownHead(stringAt(j, ["head_branch"]))],
      ["Status", shownHead(shownStatus)],
      ["Conclusion", shownHead(stringAt(j, ["conclusion"]))],
      ["Event", shownHead(stringAt(j, ["event"]))],
      ["Commit", shownHead(stringAt(j, ["head_sha"]))],
    ]),
  ];
}

/** `circleci_pipeline_list` input for a trigger: the project slug (the list cannot filter by branch). */
export function circleciPipelineReadArgs(input: BeforeInput): Record<string, unknown> | undefined {
  const projectSlug = nonEmptyString(input["projectSlug"]);
  return projectSlug === undefined ? undefined : { projectSlug };
}

/** CircleCI `circleci_pipeline_list` (before-state) for a trigger: the latest pipeline of the project, ANY branch. */
export function selectCircleciLatestPipeline(reply: unknown): readonly BeforeStateField[] {
  const j = beforeReplyJson(reply);
  const items = arrayAt(j, ["items"]);
  if (items === undefined) throw new Error("before reply: no items");
  const latest: unknown = items[0];
  if (latest === undefined) {
    return [{ label: "Latest pipeline (ANY branch)", value: "(none)" }];
  }
  const ref = stringAt(latest, ["vcs", "tag"]) ?? stringAt(latest, ["vcs", "branch"]);
  return [
    { label: "Latest pipeline (ANY branch)", value: `#${requiredStringAt(latest, ["number"])}` },
    ...presentFields([
      ["State", shownHead(stringAt(latest, ["state"]))],
      ["Branch or tag", shownHead(ref)],
      ["Trigger", shownHead(stringAt(latest, ["trigger", "type"]))],
      ["Created", shownHead(stringAt(latest, ["created_at"]))],
    ]),
  ];
}

/** `circleci_job_get` input for a cancel. */
export function circleciJobReadArgs(input: BeforeInput): Record<string, unknown> | undefined {
  const projectSlug = nonEmptyString(input["projectSlug"]);
  const jobNumber = positiveIntegerArg(input["jobNumber"]);
  return projectSlug === undefined || jobNumber === undefined
    ? undefined
    : { projectSlug, jobNumber };
}

/** CircleCI `circleci_job_get` (before-state) for a cancel; a stopped job says cancelling does nothing. */
export function selectCircleciJob(reply: unknown): readonly BeforeStateField[] {
  const j = beforeReplyJson(reply);
  const name = stringAt(j, ["name"]) ?? `job ${requiredStringAt(j, ["number"])}`;
  const status = stringAt(j, ["status"]);
  const stopped = stringAt(j, ["stoppedAt"]);
  const shownStatus =
    status !== undefined && stopped !== undefined
      ? `${status}: it has already finished, so cancelling does nothing`
      : status;
  return [
    { label: "Name", value: excerptHead(name) },
    ...presentFields([
      ["Status", shownHead(shownStatus)],
      ["Started", shownHead(stringAt(j, ["startedAt"]))],
      ["Stopped", shownHead(stopped)],
      ["Pipeline id", shownHead(stringAt(j, ["pipelineId"]))],
    ]),
  ];
}

/** `gitlab_pipeline_get` input for a retry or cancel. */
export function gitlabPipelineReadArgs(input: BeforeInput): Record<string, unknown> | undefined {
  const projectPath = nonEmptyString(input["projectPath"]);
  const pipelineId = positiveIntegerArg(input["pipelineId"]);
  return projectPath === undefined || pipelineId === undefined
    ? undefined
    : { projectPath, pipelineId };
}

/** The GitLab pipeline statuses in which a cancel still has something to cancel. */
const GITLAB_PIPELINE_ACTIVE = new Set([
  "created",
  "waiting_for_resource",
  "preparing",
  "pending",
  "running",
  "scheduled",
]);

function gitlabPipelineFields(j: unknown, status: string | undefined): BeforeStateField[] {
  return presentFields([
    ["Status", shownHead(status)],
    ["Ref", shownHead(stringAt(j, ["ref"]))],
    ["Commit", shownHead(stringAt(j, ["sha"]))],
    ["Source", shownHead(stringAt(j, ["source"]))],
    ["Created", shownHead(stringAt(j, ["created_at"]))],
    ["Finished", shownHead(stringAt(j, ["finished_at"]))],
    ["User", shownHead(stringAt(j, ["user", "username"]) ?? stringAt(j, ["user", "name"]))],
  ]);
}

/** GitLab `gitlab_pipeline_get` (before-state) for a retry. */
export function selectGitlabPipelineRetry(reply: unknown): readonly BeforeStateField[] {
  const j = beforeReplyJson(reply);
  return gitlabPipelineFields(j, requiredStringAt(j, ["status"]));
}

/** GitLab `gitlab_pipeline_get` (before-state) for a cancel; a pipeline that is not running says so. */
export function selectGitlabPipelineCancel(reply: unknown): readonly BeforeStateField[] {
  const j = beforeReplyJson(reply);
  const status = requiredStringAt(j, ["status"]);
  const note = GITLAB_PIPELINE_ACTIVE.has(status)
    ? status
    : `${status}: it is not running, so cancelling does nothing`;
  return gitlabPipelineFields(j, note);
}
