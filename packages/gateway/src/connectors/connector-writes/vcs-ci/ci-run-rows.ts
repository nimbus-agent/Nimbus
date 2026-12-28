// The rows that start, cancel or retry a CI run: Jenkins, GitHub Actions, CircleCI and GitLab.

import {
  type ConnectorWriteRow,
  row,
  textField,
  withBefore,
  withConfirm,
  withPreview,
} from "../types.ts";
import {
  CIRCLECI_BRANCH_AND_TAG_GUARD,
  circleciJobReadArgs,
  circleciPipelineReadArgs,
  ghaLatestRunReadArgs,
  ghaRunReadArgs,
  gitlabPipelineReadArgs,
  jenkinsReadArgs,
  selectCircleciJob,
  selectCircleciLatestPipeline,
  selectGhaLatestRun,
  selectGhaRun,
  selectGitlabPipelineCancel,
  selectGitlabPipelineRetry,
  selectJenkinsBuild,
  selectJenkinsJob,
} from "../vcs-ci-readers.ts";

export const CI_RUN_ROWS: readonly ConnectorWriteRow[] = [
  withConfirm(
    withBefore(
      withPreview(row("jenkins_build_trigger", "jenkins.build.trigger", "mesh", 4), {
        target: "{jobName}",
        summary:
          "Start a new build of Jenkins job {jobName}; the connector sends no build parameters",
        fields: [textField("jobName", "Job")],
      }),
      {
        tool: "jenkins_job_get",
        argKeys: ["jobName"],
        args: (input) => jenkinsReadArgs(input, false),
        select: selectJenkinsJob,
      },
    ),
    { template: "trigger {jobName}" },
  ),
  withConfirm(
    withBefore(
      withPreview(row("jenkins_build_abort", "jenkins.build.abort", "mesh", 4), {
        target: "{jobName}#{buildNumber}",
        summary: "Abort build {buildNumber} of Jenkins job {jobName}",
        fields: [textField("jobName", "Job"), textField("buildNumber", "Build number")],
      }),
      {
        tool: "jenkins_build_get",
        argKeys: ["jobName", "buildNumber"],
        args: (input) => jenkinsReadArgs(input, true),
        select: selectJenkinsBuild,
      },
    ),
    { template: "abort {jobName}#{buildNumber}" },
  ),
  // `inputs` is shown in full and not scanned; the read shows the latest run on the branch the
  // dispatch will use (any workflow), the nearest the connector's reads come to "what is running".
  withConfirm(
    withBefore(
      withPreview(row("gha_run_trigger", "github_actions.run.trigger", "mesh", 4), {
        target: "{owner}/{repo}:{workflowId}",
        summary: "Dispatch GitHub Actions workflow {workflowId} in {owner}/{repo}",
        fields: [
          textField("owner"),
          textField("repo"),
          textField("workflowId", "Workflow (id or file name)"),
          textField("ref", "Branch or tag", "(not set: main)"),
          textField("inputs", "Workflow inputs", "(not set: none)"),
        ],
      }),
      {
        tool: "gha_run_list",
        // `ref` is read for the branch the dispatch uses (the connector defaults it to main).
        argKeys: ["owner", "repo", "ref"],
        args: ghaLatestRunReadArgs,
        select: selectGhaLatestRun,
      },
    ),
    { template: "trigger {owner}/{repo}:{workflowId}" },
  ),
  withConfirm(
    withBefore(
      withPreview(row("gha_run_cancel", "github_actions.run.cancel", "mesh", 4), {
        target: "{owner}/{repo}#{runId}",
        summary: "Cancel GitHub Actions run {runId} in {owner}/{repo}",
        fields: [textField("owner"), textField("repo"), textField("runId", "Run id")],
      }),
      {
        tool: "gha_run_get",
        argKeys: ["owner", "repo", "runId"],
        args: ghaRunReadArgs,
        select: selectGhaRun,
      },
    ),
    { template: "cancel {owner}/{repo}#{runId}" },
  ),
  // The connector sends `tag` when one is set and `branch` (default main) otherwise; `parameters`
  // is shown in full and not scanned.
  withConfirm(
    withBefore(
      withPreview(row("circleci_pipeline_trigger", "circleci.pipeline.trigger", "mesh", 4), {
        target: "{projectSlug}",
        summary: "Start a CircleCI pipeline on project {projectSlug}",
        fields: [
          textField("projectSlug", "Project"),
          textField("branch", "Branch", "(not set: main, unless a tag is given)"),
          textField("tag", "Tag", "(not set: none)"),
          textField("parameters", "Pipeline parameters", "(not set: none)"),
        ],
      }),
      {
        tool: "circleci_pipeline_list",
        // `branch` and `tag` are declared for the guard, never sent to the read.
        argKeys: ["projectSlug", "branch", "tag"],
        args: circleciPipelineReadArgs,
        select: selectCircleciLatestPipeline,
        guard: CIRCLECI_BRANCH_AND_TAG_GUARD,
      },
    ),
    { template: "trigger {projectSlug}" },
  ),
  withConfirm(
    withBefore(
      withPreview(row("circleci_job_cancel", "circleci.job.cancel", "mesh", 4), {
        target: "{projectSlug}#{jobNumber}",
        summary: "Cancel job {jobNumber} of CircleCI project {projectSlug}",
        fields: [textField("projectSlug", "Project"), textField("jobNumber", "Job number")],
      }),
      {
        tool: "circleci_job_get",
        argKeys: ["projectSlug", "jobNumber"],
        args: circleciJobReadArgs,
        select: selectCircleciJob,
      },
    ),
    { template: "cancel {projectSlug}#{jobNumber}" },
  ),
  withConfirm(
    withBefore(
      withPreview(row("gitlab_pipeline_retry", "gitlab.pipeline.retry", "mesh", 4), {
        target: "{projectPath}#{pipelineId}",
        summary: "Retry the failed jobs of GitLab pipeline {pipelineId} in {projectPath}",
        fields: [textField("projectPath"), textField("pipelineId", "Pipeline id")],
      }),
      {
        tool: "gitlab_pipeline_get",
        argKeys: ["projectPath", "pipelineId"],
        args: gitlabPipelineReadArgs,
        select: selectGitlabPipelineRetry,
      },
    ),
    { template: "retry {projectPath}#{pipelineId}" },
  ),
  withConfirm(
    withBefore(
      withPreview(row("gitlab_pipeline_cancel", "gitlab.pipeline.cancel", "mesh", 4), {
        target: "{projectPath}#{pipelineId}",
        summary: "Cancel GitLab pipeline {pipelineId} in {projectPath}",
        fields: [textField("projectPath"), textField("pipelineId", "Pipeline id")],
      }),
      {
        tool: "gitlab_pipeline_get",
        argKeys: ["projectPath", "pipelineId"],
        args: gitlabPipelineReadArgs,
        select: selectGitlabPipelineCancel,
      },
    ),
    { template: "cancel {projectPath}#{pipelineId}" },
  ),
];
