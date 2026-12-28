// Phase 9.7 D1: the minimal and the fully-set input of each D1 row with a typed preview. The owner's
// preview lines for each are in `d1-golden.test-helpers.ts`. Test data only.
export const D1_SHA = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

/** Only the required keys: every optional field shows the connector's real default. */
export const MIN_INPUT: Readonly<Record<string, Readonly<Record<string, unknown>>>> = {
  github_pr_merge: { owner: "acme", repo: "api", pullNumber: 42 },
  github_branch_delete: { owner: "acme", repo: "api", branch: "fix-x" },
  github_tag_create: { owner: "acme", repo: "api", tag: "v1.2.0", sha: "abc1234" },
  gitlab_mr_merge: { projectPath: "grp/app", mergeRequestIid: 7 },
  bitbucket_pr_merge: { repoFull: "ws/app", pullRequestId: 9 },
  jenkins_build_trigger: { jobName: "deploy-prod" },
  jenkins_build_abort: { jobName: "deploy-prod", buildNumber: 118 },
  gha_run_trigger: { owner: "acme", repo: "api", workflowId: "ci.yml" },
  gha_run_cancel: { owner: "acme", repo: "api", runId: 9912 },
  circleci_pipeline_trigger: { projectSlug: "gh/acme/api" },
  circleci_job_cancel: { projectSlug: "gh/acme/api", jobNumber: 31 },
  gitlab_pipeline_retry: { projectPath: "grp/app", pipelineId: 55 },
  gitlab_pipeline_cancel: { projectPath: "grp/app", pipelineId: 55 },
  aws_ecs_service_update: { cluster: "prod", service: "web", taskDefinition: "web:12" },
  aws_lambda_invoke: { functionName: "charge-card" },
  aws_ec2_instance_stop: { instanceIds: "i-0a1b2c3d" },
  aws_ec2_instance_start: { instanceIds: "i-0a1b2c3d" },
  azure_app_service_restart: { subscriptionId: "sub-1", resourceGroup: "rg1", name: "web" },
  azure_aks_node_pool_scale: {
    subscriptionId: "sub-1",
    resourceGroup: "rg1",
    clusterName: "aks1",
    poolName: "np2",
    nodeCount: 5,
  },
  gcp_cloud_run_deploy: {
    projectId: "p1",
    region: "us-east1",
    service: "api",
    image: "gcr.io/p1/api:v2",
  },
  argocd_app_sync: { name: "web" },
  argocd_app_rollback: { name: "web", id: 12 },
  flux_kustomization_reconcile: { namespace: "infra", name: "apps" },
  flux_helmrelease_reconcile: { namespace: "infra", name: "apps" },
  mlflow_model_promote: { name: "fraud", version: "4" },
  mlflow_model_transition_stage: { name: "fraud", version: "4", stage: "Production" },
  snowflake_tag_set: { object: "DB.S.T", tag: "PII" },
  snowflake_comment_set: { object: "DB.S.T", comment: "Customer table" },
  onedrive_item_delete: { itemId: "01ABCDEFGH12345678" },
  outlook_calendar_delete: { eventId: "AAMkAGI2THVSAAA1B2c3D4" },
  apple_calendar_event_delete: { href: "/123/calendars/home/ev1.ics" },
};

/** Every optional key set, for the rows that have one. */
export const FULL_INPUT: Readonly<Record<string, Readonly<Record<string, unknown>>>> = {
  github_pr_merge: {
    owner: "acme",
    repo: "api",
    pullNumber: 42,
    sha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    mergeMethod: "squash",
    commitTitle: "Fix the thing",
  },
  gitlab_mr_merge: {
    projectPath: "grp/app",
    mergeRequestIid: 7,
    sha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    squash: true,
    shouldRemoveSourceBranch: false,
    mergeCommitMessage: "Merge it",
  },
  bitbucket_pr_merge: {
    repoFull: "ws/app",
    pullRequestId: 9,
    mergeStrategy: "squash",
    message: "m",
  },
  gha_run_trigger: {
    owner: "acme",
    repo: "api",
    workflowId: "ci.yml",
    ref: "release",
    inputs: { env: "prod" },
  },
  circleci_pipeline_trigger: {
    projectSlug: "gh/acme/api",
    branch: "dev",
    tag: "v1",
    parameters: { a: "b" },
  },
  aws_lambda_invoke: { functionName: "charge-card", payloadJson: '{"id":1}' },
  argocd_app_sync: { name: "web", revision: "HEAD", prune: true },
  mlflow_model_promote: { name: "fraud", version: "4", archiveExisting: false },
  mlflow_model_transition_stage: {
    name: "fraud",
    version: "4",
    stage: "Production",
    archiveExisting: true,
  },
  snowflake_tag_set: { object: "DB.S.T", tag: "PII", value: "high" },
};
