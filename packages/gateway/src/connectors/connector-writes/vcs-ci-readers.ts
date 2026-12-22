// packages/gateway/src/connectors/connector-writes/vcs-ci-readers.ts
// The before-state readers of the Wave 4 VCS and CI writes (Phase 9.7 D1, group A): the merges, the
// branch delete, the tag create, the Jenkins, GitHub Actions, CircleCI and GitLab pipeline writes.
// Each reply shape is the one the installed connector produces (GitHub, GitLab and Bitbucket reads
// return the service's own JSON; the CircleCI job and the GitHub commit are the connector's own
// projections). Imported BY `vcs-ci.ts`, so it imports nothing from the row table.

export {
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
} from "./vcs-ci-readers/ci-run-readers.ts";
export {
  bitbucketPrReadArgs,
  GITHUB_MERGE_SHA_GUARD,
  GITHUB_TAG_SHA_GUARD,
  GITLAB_MERGE_SHA_GUARD,
  githubBranchDeleteReadArgs,
  githubCommitReadArgs,
  githubPrReadArgs,
  gitlabMrReadArgs,
  selectBitbucketPrMerge,
  selectGithubBranchDelete,
  selectGithubPrMerge,
  selectGithubTagCreate,
  selectGitlabMrMerge,
} from "./vcs-ci-readers/source-host-readers.ts";
