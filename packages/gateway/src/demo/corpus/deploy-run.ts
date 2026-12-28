import { buildCiRunMetadata } from "../../connectors/ci-run-meta.ts";
import type { DemoDeployment, DemoItem } from "./types.ts";

/** The "Deploy production" run behind a deployment: the same run id, commit and time. */
export const deployRun = (repo: string, deploy: DemoDeployment): DemoItem => ({
  service: "github_actions",
  type: "ci_run",
  externalId: `${repo}#run-${deploy.runId}`,
  title: "Deploy production",
  body: deploy.status,
  offsetMs: deploy.offsetMs,
  metadata: () =>
    buildCiRunMetadata(
      {
        workflowName: "Deploy production",
        runId: deploy.runId,
        event: "push",
        headSha: deploy.sha,
        headBranch: "main",
        status: "completed",
      },
      {
        conclusion: deploy.status,
        conclusionRaw: deploy.status,
        branch: "main",
        repo,
        workflowName: "Deploy production",
        headSha: deploy.sha,
      },
    ),
});
