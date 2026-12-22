import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NULL_EGRESS_SINK } from "../egress/egress-ledger.ts";
import { ToolExecutor } from "./index.ts";
import { createMocks } from "./testing/engine.test-helpers.ts";

const HITL_TEST_IAC_TF_DIR = mkdtempSync(join(tmpdir(), "nimbus-engine-iac-tf-"));
const HITL_TEST_IAC_PU_DIR = mkdtempSync(join(tmpdir(), "nimbus-engine-iac-pu-"));

function hitlFileRejectPayload(
  fileAction: "file.create" | "file.move" | "file.rename",
): Record<string, unknown> {
  if (fileAction === "file.create") {
    return { mcpToolId: "google_drive_gdrive_file_create", input: { name: "n.txt" } };
  }
  if (fileAction === "file.move") {
    return {
      mcpToolId: "google_drive_gdrive_file_move",
      input: { fileId: "x", newParentId: "y" },
    };
  }
  return {
    mcpToolId: "google_drive_gdrive_file_rename",
    input: { fileId: "x", newName: "z" },
  };
}

function hitlJenkinsRejectPayload(
  jenkinsAction: "jenkins.build.trigger" | "jenkins.build.abort",
): Record<string, unknown> {
  if (jenkinsAction === "jenkins.build.trigger") {
    return {
      mcpToolId: "jenkins_jenkins_build_trigger",
      input: { jobName: "folder/job" },
    };
  }
  return {
    mcpToolId: "jenkins_jenkins_build_abort",
    input: { jobName: "folder/job", buildNumber: 42 },
  };
}

function hitlGithubActionsRejectPayload(
  ghaAction: "github_actions.run.trigger" | "github_actions.run.cancel",
): Record<string, unknown> {
  if (ghaAction === "github_actions.run.trigger") {
    return {
      mcpToolId: "github_actions_gha_run_trigger",
      input: { owner: "acme", repo: "app", workflowId: "ci.yml", ref: "main" },
    };
  }
  return {
    mcpToolId: "github_actions_gha_run_cancel",
    input: { owner: "acme", repo: "app", runId: 99 },
  };
}

function hitlCircleciRejectPayload(
  cciAction: "circleci.pipeline.trigger" | "circleci.job.cancel",
): Record<string, unknown> {
  if (cciAction === "circleci.pipeline.trigger") {
    return {
      mcpToolId: "circleci_circleci_pipeline_trigger",
      input: { projectSlug: "gh/acme/app", branch: "main" },
    };
  }
  return {
    mcpToolId: "circleci_circleci_job_cancel",
    input: { projectSlug: "gh/acme/app", jobNumber: 42 },
  };
}

function hitlGitlabCiRejectPayload(
  glAction: "gitlab.pipeline.retry" | "gitlab.pipeline.cancel",
): Record<string, unknown> {
  if (glAction === "gitlab.pipeline.retry") {
    return {
      mcpToolId: "gitlab_gitlab_pipeline_retry",
      input: { projectPath: "acme/app", pipelineId: 9001 },
    };
  }
  return {
    mcpToolId: "gitlab_gitlab_pipeline_cancel",
    input: { projectPath: "acme/app", pipelineId: 9002 },
  };
}

function hitlKubernetesRejectPayload(
  k8sAction: "kubernetes.rollout.restart" | "kubernetes.pod.delete" | "kubernetes.deployment.scale",
): Record<string, unknown> {
  if (k8sAction === "kubernetes.rollout.restart") {
    return {
      mcpToolId: "kubernetes_k8s_rollout_restart",
      input: { namespace: "default", resourceType: "deployment", name: "api" },
    };
  }
  if (k8sAction === "kubernetes.pod.delete") {
    return {
      mcpToolId: "kubernetes_k8s_pod_delete",
      input: { namespace: "default", podName: "p1" },
    };
  }
  return {
    mcpToolId: "kubernetes_k8s_deployment_scale",
    input: { namespace: "default", deploymentName: "api", replicas: 2 },
  };
}

function hitlAwsRejectPayload(
  awsAction:
    | "aws.ecs.service.update"
    | "aws.lambda.invoke"
    | "aws.ec2.instance.stop"
    | "aws.ec2.instance.start",
): Record<string, unknown> {
  if (awsAction === "aws.ecs.service.update") {
    return {
      mcpToolId: "aws_aws_ecs_service_update",
      input: { cluster: "c1", service: "svc1", taskDefinition: "td:1" },
    };
  }
  if (awsAction === "aws.lambda.invoke") {
    return {
      mcpToolId: "aws_aws_lambda_invoke",
      input: { functionName: "fn1", payloadJson: "{}" },
    };
  }
  if (awsAction === "aws.ec2.instance.stop") {
    return { mcpToolId: "aws_aws_ec2_instance_stop", input: { instanceIds: "i-1" } };
  }
  return { mcpToolId: "aws_aws_ec2_instance_start", input: { instanceIds: "i-1" } };
}

function hitlAzureRejectPayload(
  azAction: "azure.app_service.restart" | "azure.aks.node_pool.scale",
): Record<string, unknown> {
  if (azAction === "azure.app_service.restart") {
    return {
      mcpToolId: "azure_azure_app_service_restart",
      input: { subscriptionId: "sub", resourceGroup: "rg", name: "app" },
    };
  }
  return {
    mcpToolId: "azure_azure_aks_node_pool_scale",
    input: {
      subscriptionId: "sub",
      resourceGroup: "rg",
      clusterName: "aks",
      poolName: "default",
      nodeCount: 2,
    },
  };
}

function hitlGcpRejectPayload(
  gcpAction: "gcp.cloud_run.deploy" | "gcp.gke.workload.restart",
): Record<string, unknown> {
  if (gcpAction === "gcp.cloud_run.deploy") {
    return {
      mcpToolId: "gcp_gcp_cloud_run_deploy",
      input: { projectId: "p", region: "us-central1", service: "svc", image: "gcr.io/x/img:1" },
    };
  }
  return {
    mcpToolId: "gcp_gcp_gke_workload_restart",
    input: {
      projectId: "p",
      location: "zone",
      cluster: "c",
      namespace: "default",
      deployment: "d",
    },
  };
}

function hitlIacRejectPayload(
  iacAction:
    | "iac.terraform.apply"
    | "iac.terraform.destroy"
    | "iac.cloudformation.deploy"
    | "iac.pulumi.up",
): Record<string, unknown> {
  if (iacAction === "iac.terraform.apply") {
    return {
      mcpToolId: "iac_iac_terraform_apply",
      input: { workingDirectory: HITL_TEST_IAC_TF_DIR },
    };
  }
  if (iacAction === "iac.terraform.destroy") {
    return {
      mcpToolId: "iac_iac_terraform_destroy",
      input: { workingDirectory: HITL_TEST_IAC_TF_DIR },
    };
  }
  if (iacAction === "iac.cloudformation.deploy") {
    return {
      mcpToolId: "iac_iac_cloudformation_deploy",
      input: { stackName: "s", templateBody: "{}" },
    };
  }
  return { mcpToolId: "iac_iac_pulumi_up", input: { workingDirectory: HITL_TEST_IAC_PU_DIR } };
}

function hitlPagerdutyRejectPayload(
  pdAction:
    | "pagerduty.incident.acknowledge"
    | "pagerduty.incident.resolve"
    | "pagerduty.incident.escalate",
): Record<string, unknown> {
  if (pdAction === "pagerduty.incident.acknowledge") {
    return {
      mcpToolId: "pagerduty_pd_incident_acknowledge",
      input: { incidentId: "Q123" },
    };
  }
  if (pdAction === "pagerduty.incident.resolve") {
    return {
      mcpToolId: "pagerduty_pd_incident_resolve",
      input: { incidentId: "Q123" },
    };
  }
  return {
    mcpToolId: "pagerduty_pd_incident_escalate",
    input: { incidentId: "Q123" },
  };
}

describe("ToolExecutor — rejected consent (jenkins)", () => {
  for (const jenkinsAction of ["jenkins.build.trigger", "jenkins.build.abort"] as const) {
    test(`rejected consent for ${jenkinsAction} does not call the connector; audit rejected`, async () => {
      const m = createMocks(true);
      m.approveNext = false;
      const exec = new ToolExecutor(m.consent, m.audit, m.connectors, undefined, NULL_EGRESS_SINK);
      const payload = hitlJenkinsRejectPayload(jenkinsAction);
      const out = await exec.execute({ type: jenkinsAction, payload });
      expect(out.status).toBe("rejected");
      expect(m.dispatchCalls).toHaveLength(0);
      expect(m.auditCalls).toHaveLength(1);
      expect(m.auditCalls[0]?.hitlStatus).toBe("rejected");
      expect(m.auditCalls[0]?.actionType).toBe(jenkinsAction);
    });
  }
});

describe("ToolExecutor — rejected consent (github_actions)", () => {
  for (const ghaAction of ["github_actions.run.trigger", "github_actions.run.cancel"] as const) {
    test(`rejected consent for ${ghaAction} does not call the connector; audit rejected`, async () => {
      const m = createMocks(true);
      m.approveNext = false;
      const exec = new ToolExecutor(m.consent, m.audit, m.connectors, undefined, NULL_EGRESS_SINK);
      const payload = hitlGithubActionsRejectPayload(ghaAction);
      const out = await exec.execute({ type: ghaAction, payload });
      expect(out.status).toBe("rejected");
      expect(m.dispatchCalls).toHaveLength(0);
      expect(m.auditCalls).toHaveLength(1);
      expect(m.auditCalls[0]?.hitlStatus).toBe("rejected");
      expect(m.auditCalls[0]?.actionType).toBe(ghaAction);
    });
  }
});

describe("ToolExecutor — rejected consent (circleci)", () => {
  for (const cciAction of ["circleci.pipeline.trigger", "circleci.job.cancel"] as const) {
    test(`rejected consent for ${cciAction} does not call the connector; audit rejected`, async () => {
      const m = createMocks(true);
      m.approveNext = false;
      const exec = new ToolExecutor(m.consent, m.audit, m.connectors, undefined, NULL_EGRESS_SINK);
      const payload = hitlCircleciRejectPayload(cciAction);
      const out = await exec.execute({ type: cciAction, payload });
      expect(out.status).toBe("rejected");
      expect(m.dispatchCalls).toHaveLength(0);
      expect(m.auditCalls).toHaveLength(1);
      expect(m.auditCalls[0]?.hitlStatus).toBe("rejected");
      expect(m.auditCalls[0]?.actionType).toBe(cciAction);
    });
  }
});

describe("ToolExecutor — rejected consent (gitlab)", () => {
  for (const glAction of ["gitlab.pipeline.retry", "gitlab.pipeline.cancel"] as const) {
    test(`rejected consent for ${glAction} does not call the connector; audit rejected`, async () => {
      const m = createMocks(true);
      m.approveNext = false;
      const exec = new ToolExecutor(m.consent, m.audit, m.connectors, undefined, NULL_EGRESS_SINK);
      const payload = hitlGitlabCiRejectPayload(glAction);
      const out = await exec.execute({ type: glAction, payload });
      expect(out.status).toBe("rejected");
      expect(m.dispatchCalls).toHaveLength(0);
      expect(m.auditCalls).toHaveLength(1);
      expect(m.auditCalls[0]?.hitlStatus).toBe("rejected");
      expect(m.auditCalls[0]?.actionType).toBe(glAction);
    });
  }
});

describe("ToolExecutor — rejected consent (pagerduty)", () => {
  for (const pdAction of [
    "pagerduty.incident.acknowledge",
    "pagerduty.incident.resolve",
    "pagerduty.incident.escalate",
  ] as const) {
    test(`rejected consent for ${pdAction} does not call the connector; audit rejected`, async () => {
      const m = createMocks(true);
      m.approveNext = false;
      const exec = new ToolExecutor(m.consent, m.audit, m.connectors, undefined, NULL_EGRESS_SINK);
      const payload = hitlPagerdutyRejectPayload(pdAction);
      const out = await exec.execute({ type: pdAction, payload });
      expect(out.status).toBe("rejected");
      expect(m.dispatchCalls).toHaveLength(0);
      expect(m.auditCalls).toHaveLength(1);
      expect(m.auditCalls[0]?.hitlStatus).toBe("rejected");
      expect(m.auditCalls[0]?.actionType).toBe(pdAction);
    });
  }
});

describe("ToolExecutor — rejected consent (kubernetes)", () => {
  for (const k8sAction of [
    "kubernetes.rollout.restart",
    "kubernetes.pod.delete",
    "kubernetes.deployment.scale",
  ] as const) {
    test(`rejected consent for ${k8sAction} does not call the connector; audit rejected`, async () => {
      const m = createMocks(true);
      m.approveNext = false;
      const exec = new ToolExecutor(m.consent, m.audit, m.connectors, undefined, NULL_EGRESS_SINK);
      const payload = hitlKubernetesRejectPayload(k8sAction);
      const out = await exec.execute({ type: k8sAction, payload });
      expect(out.status).toBe("rejected");
      expect(m.dispatchCalls).toHaveLength(0);
      expect(m.auditCalls).toHaveLength(1);
      expect(m.auditCalls[0]?.hitlStatus).toBe("rejected");
      expect(m.auditCalls[0]?.actionType).toBe(k8sAction);
    });
  }
});

describe("ToolExecutor — rejected consent (aws)", () => {
  for (const awsAction of [
    "aws.ecs.service.update",
    "aws.lambda.invoke",
    "aws.ec2.instance.stop",
    "aws.ec2.instance.start",
  ] as const) {
    test(`rejected consent for ${awsAction} does not call the connector; audit rejected`, async () => {
      const m = createMocks(true);
      m.approveNext = false;
      const exec = new ToolExecutor(m.consent, m.audit, m.connectors, undefined, NULL_EGRESS_SINK);
      const payload = hitlAwsRejectPayload(awsAction);
      const out = await exec.execute({ type: awsAction, payload });
      expect(out.status).toBe("rejected");
      expect(m.dispatchCalls).toHaveLength(0);
      expect(m.auditCalls).toHaveLength(1);
      expect(m.auditCalls[0]?.hitlStatus).toBe("rejected");
      expect(m.auditCalls[0]?.actionType).toBe(awsAction);
    });
  }
});

describe("ToolExecutor — rejected consent (azure)", () => {
  for (const azAction of ["azure.app_service.restart", "azure.aks.node_pool.scale"] as const) {
    test(`rejected consent for ${azAction} does not call the connector; audit rejected`, async () => {
      const m = createMocks(true);
      m.approveNext = false;
      const exec = new ToolExecutor(m.consent, m.audit, m.connectors, undefined, NULL_EGRESS_SINK);
      const payload = hitlAzureRejectPayload(azAction);
      const out = await exec.execute({ type: azAction, payload });
      expect(out.status).toBe("rejected");
      expect(m.dispatchCalls).toHaveLength(0);
      expect(m.auditCalls).toHaveLength(1);
      expect(m.auditCalls[0]?.hitlStatus).toBe("rejected");
      expect(m.auditCalls[0]?.actionType).toBe(azAction);
    });
  }
});

describe("ToolExecutor — rejected consent (gcp)", () => {
  for (const gcpAction of ["gcp.cloud_run.deploy", "gcp.gke.workload.restart"] as const) {
    test(`rejected consent for ${gcpAction} does not call the connector; audit rejected`, async () => {
      const m = createMocks(true);
      m.approveNext = false;
      const exec = new ToolExecutor(m.consent, m.audit, m.connectors, undefined, NULL_EGRESS_SINK);
      const payload = hitlGcpRejectPayload(gcpAction);
      const out = await exec.execute({ type: gcpAction, payload });
      expect(out.status).toBe("rejected");
      expect(m.dispatchCalls).toHaveLength(0);
      expect(m.auditCalls).toHaveLength(1);
      expect(m.auditCalls[0]?.hitlStatus).toBe("rejected");
      expect(m.auditCalls[0]?.actionType).toBe(gcpAction);
    });
  }
});

describe("ToolExecutor — rejected consent (iac)", () => {
  for (const iacAction of [
    "iac.terraform.apply",
    "iac.terraform.destroy",
    "iac.cloudformation.deploy",
    "iac.pulumi.up",
  ] as const) {
    test(`rejected consent for ${iacAction} does not call the connector; audit rejected`, async () => {
      const m = createMocks(true);
      m.approveNext = false;
      const exec = new ToolExecutor(m.consent, m.audit, m.connectors, undefined, NULL_EGRESS_SINK);
      const payload = hitlIacRejectPayload(iacAction);
      const out = await exec.execute({ type: iacAction, payload });
      expect(out.status).toBe("rejected");
      expect(m.dispatchCalls).toHaveLength(0);
      expect(m.auditCalls).toHaveLength(1);
      expect(m.auditCalls[0]?.hitlStatus).toBe("rejected");
      expect(m.auditCalls[0]?.actionType).toBe(iacAction);
    });
  }
});

describe("ToolExecutor — rejected consent (filesystem writes)", () => {
  for (const fileAction of ["file.create", "file.move", "file.rename"] as const) {
    test(`rejected consent for ${fileAction} does not call the connector; audit rejected`, async () => {
      const m = createMocks(true);
      m.approveNext = false;
      const exec = new ToolExecutor(m.consent, m.audit, m.connectors, undefined, NULL_EGRESS_SINK);
      const payload = hitlFileRejectPayload(fileAction);
      const out = await exec.execute({ type: fileAction, payload });
      expect(out.status).toBe("rejected");
      expect(m.dispatchCalls).toHaveLength(0);
      expect(m.auditCalls).toHaveLength(1);
      expect(m.auditCalls[0]?.hitlStatus).toBe("rejected");
      expect(m.auditCalls[0]?.actionType).toBe(fileAction);
    });
  }
});
