// packages/gateway/src/connectors/connector-writes/iac-change-names.ts
/**
 * The runner's tools that change infrastructure, as a person reads them: a plain `nimbus stop` is refused while
 * one runs, and names it (`lazy-mesh/iac-runner/iac-changes.ts`). Two writes are missing on purpose:
 * `iac_terraform_init` writes local files and can be run again, and `iac_cloudformation_changeset_discard` is the
 * gateway's own clean-up.
 */
export const IAC_CHANGE_NAMES: Readonly<Record<string, string>> = Object.freeze({
  iac_terraform_apply: "Terraform apply",
  iac_terraform_destroy: "Terraform destroy",
  iac_terraform_apply_refresh_only: "Terraform refresh-only apply",
  iac_cloudformation_deploy: "CloudFormation deploy",
  k8s_manifest_apply: "Kubernetes manifest apply",
  k8s_rollout_restart: "Kubernetes rollout restart",
  k8s_deployment_scale: "Kubernetes deployment scale",
  k8s_pod_delete: "Kubernetes pod delete",
});
