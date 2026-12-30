import { describe, expect, test } from "bun:test";
import { synthBound } from "./bound-fixtures.test-helpers.ts";
import { offerableWritesEnabledBy, writesEnabledBy } from "./enablement-store.ts";
import { CONNECTOR_WRITE_ROWS } from "./index.ts";
import { isModelOfferableRow } from "./model-offerable.ts";
import type { BeforeStateReader, ConnectorWriteRow } from "./types.ts";

const template = { target: "t", summary: "s", fields: [] };
const reader: BeforeStateReader = {
  tool: "x_get",
  argKeys: ["id"],
  args: (input) => ({ id: input["id"] }),
  select: () => [],
};
const row = (over: Partial<ConnectorWriteRow>): ConnectorWriteRow => ({
  toolId: "x_y",
  actionType: "x.y",
  transport: "write",
  wave: 2,
  ...over,
});

describe("isModelOfferableRow (M1)", () => {
  test("needs a preview template", () => {
    expect(isModelOfferableRow(row({ wave: 2 }))).toBe(false);
    expect(isModelOfferableRow(row({ wave: 2, preview: template }))).toBe(true);
    expect(isModelOfferableRow(row({ wave: 3, preview: template }))).toBe(true);
  });
  test("wave 4 needs a before reader and a confirm target as well", () => {
    const confirm = { template: "{id}" };
    expect(isModelOfferableRow(row({ wave: 4, preview: template }))).toBe(false);
    expect(isModelOfferableRow(row({ wave: 4, preview: template, before: reader }))).toBe(false);
    expect(isModelOfferableRow(row({ wave: 4, preview: template, confirm }))).toBe(false);
    expect(isModelOfferableRow(row({ wave: 4, preview: template, before: reader, confirm }))).toBe(
      true,
    );
    expect(isModelOfferableRow(row({ wave: 4, before: reader, confirm }))).toBe(false);
  });
  test("a wave 4 bound write counts like a before reader, and still needs a confirm target (D0b)", () => {
    const confirm = { template: "{id}" };
    const bound = synthBound();
    expect(isModelOfferableRow(row({ wave: 4, preview: template, bound, confirm }))).toBe(true);
    expect(isModelOfferableRow(row({ wave: 4, preview: template, bound }))).toBe(false);
    expect(isModelOfferableRow(row({ wave: 4, bound, confirm }))).toBe(false);
  });
  test("a wave 2 or 3 row needs no confirm target", () => {
    expect(isModelOfferableRow(row({ wave: 3, preview: template }))).toBe(true);
  });
  test("exactly the 173 rows are offerable: the five Azure DevOps ticket writes (0.41.0), the five monday.com writes (0.39.0), the 38 B1-B4b rows, the Bitbucket pull request comment (connectors PR 106), the ten 0.19.0 issue, label and review writes, the three 0.20.0 Google Calendar writes, the ten wave-3 refreshes and data-quality rows (C0) the eight wave-3 file, PR and incident rows (C1) the six wave-3 branch, pull request and merge request rows (C2), the five wave-3 flag and alert rows (C3) the three wave-3 Unleash and Split flag rows (0.22.0) the 27 Wave 4 rows with a before-state (D1) the two bound multi-file commits (D1c) and the Terraform apply and CloudFormation deploy (D2) the seven deploy-trigger and mobile-release rows (D3b) the Kubernetes apply (D3a) the Kubernetes restart and scale (D3c) the Gmail thread archive (SA2) the four wave-3 security triage rows (0.25.0) the seven AWS cost updates, deletes and tag update (0.28.0) the five Azure budget updates, deletes and Advisor rows (0.29.0) the six GCP budget updates, deletes and recommendation marks (0.30.0) the Vantage budget update and delete (0.31.0) the Kubecost budget update and delete (0.32.0) the CloudZero budget update and delete and two status writes (0.33.0)", () => {
    expect(
      CONNECTOR_WRITE_ROWS.filter(isModelOfferableRow)
        .map((r) => r.toolId)
        .sort((a, b) => a.localeCompare(b)),
    ).toEqual(
      [
        "apple_calendar_event_create",
        "apple_mail_draft_create",
        "bigeye_issue_acknowledge",
        "bigeye_issue_resolve",
        "bitbucket_pr_comment_create",
        // Connectors 0.19.0 (Wave 2).
        "github_issue_labels_remove",
        "github_issue_assignees_remove",
        "github_issue_update",
        "github_pr_review_create",
        "gitlab_issue_labels_remove",
        "gitlab_issue_assignees_remove",
        "gitlab_issue_update",
        "jira_issue_assign",
        "linear_issue_labels_add",
        "linear_issue_labels_remove",
        // Connectors 0.20.0 (the create and update Wave 2, the delete Wave 4).
        "gcal_event_create",
        "gcal_event_update",
        "gcal_event_delete",
        "bitrise_build_trigger",
        "looker_datagroup_trigger",
        "looker_schedule_run_once",
        "montecarlo_incident_acknowledge",
        "montecarlo_incident_resolve",
        "netlify_build_trigger",
        "powerbi_dataflow_refresh",
        "powerbi_dataset_refresh",
        "tableau_datasource_refresh",
        "tableau_workbook_refresh",
        "confluence_comment_add",
        "confluence_page_append",
        "confluence_page_create",
        "confluence_page_update",
        "codemagic_build_trigger",
        "discord_message_post",
        "firebase_app_distribution_distribute",
        "flagsmith_feature_state_set",
        "unleash_feature_toggle",
        "split_kill",
        "split_restore",
        "gdrive_file_create",
        "gdrive_file_move",
        "gdrive_file_rename",
        "gdrive_file_trash",
        "github_branch_create",
        "github_issue_assignees_add",
        "github_issue_comment_create",
        "github_issue_create",
        "github_issue_labels_add",
        "github_issue_state_set",
        "github_pr_close",
        "github_pr_create",
        "github_pr_update",
        "gitlab_branch_create",
        "gitlab_issue_assignees_add",
        "gitlab_issue_create",
        "gitlab_issue_labels_add",
        "gitlab_issue_note_create",
        "gitlab_issue_state_set",
        "gitlab_mr_create",
        "gitlab_mr_note_create",
        "gitlab_mr_update",
        "gmail_draft_create",
        "gmail_thread_archive",
        "jira_comment_add",
        "jira_issue_create",
        "jira_issue_transition",
        "jira_issue_update",
        "jira_ops_alert_acknowledge",
        "jira_ops_alert_close",
        "launchdarkly_flag_rollout_set",
        "launchdarkly_flag_toggle",
        "linear_comment_create",
        "linear_issue_create",
        "linear_issue_update",
        "monday_comment_add",
        "monday_item_assign",
        "monday_item_create",
        "monday_item_status_set",
        "monday_item_update",
        "notion_block_append",
        "notion_comment_create",
        "notion_page_create",
        "notion_page_update",
        "obsidian_append_to_daily_note",
        "onedrive_item_move",
        "outlook_calendar_create",
        "outlook_draft_create",
        "pd_incident_acknowledge",
        "pd_incident_escalate",
        "pd_incident_resolve",
        "slack_message_post",
        "slack_message_post_dm",
        "teams_message_post",
        "teams_message_post_chat",
        "testflight_build_distribute",
        "vercel_deployment_promote",
        "vercel_deployment_redeploy",
        // D1: Wave 4, each with a before-state and a typed confirmation.
        "argocd_app_rollback",
        "argocd_app_sync",
        "apple_calendar_event_delete",
        "aws_ec2_instance_start",
        "aws_ec2_instance_stop",
        "aws_ecs_service_update",
        // Connectors 0.28.0: the six AWS cost updates and deletes (Wave 4, a before-state and a typed
        // confirmation) and the Wave 3 cost-allocation tag update.
        "aws_budget_delete",
        "aws_budget_update",
        "aws_cost_anomaly_monitor_delete",
        "aws_cost_anomaly_monitor_update",
        "aws_cost_anomaly_subscription_delete",
        "aws_cost_anomaly_subscription_update",
        "aws_cost_allocation_tag_update",
        // Connectors 0.29.0: the Azure budget update and delete (Wave 4, a before-state and a typed
        // confirmation) and the three Wave 3 Advisor rows.
        "azure_budget_update",
        "azure_budget_delete",
        "azure_advisor_recommendation_dismiss",
        "azure_advisor_recommendation_postpone",
        "azure_advisor_recommendation_reactivate",
        "azure_devops_ticket_assign",
        "azure_devops_ticket_comment_add",
        "azure_devops_ticket_create",
        "azure_devops_ticket_state_set",
        "azure_devops_ticket_update",
        // Connectors 0.30.0: the GCP budget update and delete (Wave 4) and the four Wave 3 marks.
        "gcp_budget_update",
        "gcp_budget_delete",
        "gcp_recommendation_mark_claimed",
        "gcp_recommendation_mark_dismissed",
        "gcp_recommendation_mark_failed",
        "gcp_recommendation_mark_succeeded",
        // Connectors 0.31.0: the Vantage budget update and delete (Wave 4).
        "vantage_budget_update",
        "vantage_budget_delete",
        // Connectors 0.32.0: the Kubecost budget update and delete (Wave 4).
        "kubecost_budget_update",
        "kubecost_budget_delete",
        // Connectors 0.33.0: the CloudZero budget update and delete (Wave 4) and status writes (Wave 3).
        "cloudzero_budget_update",
        "cloudzero_budget_delete",
        "cloudzero_insight_update",
        "cloudzero_recommendation_update",
        // Connectors 0.36.0: the Datadog, CloudHealth and Flexera budget updates and deletes (Wave 4) and
        // the Flexera recommendation status (Wave 3).
        "datadog_budget_delete",
        "datadog_budget_update",
        "cloudhealth_budget_delete",
        "cloudhealth_budget_update",
        "flexera_budget_delete",
        "flexera_budget_update",
        "flexera_recommendation_update",
        "aws_lambda_invoke",
        "circleci_job_cancel",
        "circleci_pipeline_trigger",
        "flux_helmrelease_reconcile",
        "flux_kustomization_reconcile",
        "gha_run_cancel",
        "gha_run_trigger",
        "iac_cloudformation_deploy",
        "iac_terraform_apply",
        "k8s_manifest_apply",
        "k8s_rollout_restart",
        "k8s_deployment_scale",
        "github_branch_delete",
        "github_file_commit",
        "github_pr_merge",
        "github_tag_create",
        "gitlab_commit_create",
        "gitlab_mr_merge",
        "gitlab_pipeline_cancel",
        "gitlab_pipeline_retry",
        "jenkins_build_abort",
        "jenkins_build_trigger",
        "mlflow_model_promote",
        "mlflow_model_transition_stage",
        "onedrive_item_delete",
        "outlook_calendar_delete",
        "snowflake_comment_set",
        "snowflake_tag_set",
        // 0.25.0: the four Wave 3 security triage rows (never offered to an agent, I58).
        "semgrep_finding_triage",
        "sonarqube_issue_transition",
        "sonarqube_hotspot_review",
        "gitguardian_incident_set_status",
      ].sort((a, b) => a.localeCompare(b)),
    );
    expect(CONNECTOR_WRITE_ROWS.filter(isModelOfferableRow)).toHaveLength(173);
    // Wave 4 needs a before reader: argocd's two rows are offered at wave 4 and not before.
    expect(offerableWritesEnabledBy("argocd", 4)).toHaveLength(2);
    expect(offerableWritesEnabledBy("argocd", 3)).toEqual([]);
    expect(writesEnabledBy("argocd", 4)).toHaveLength(2);
    expect(offerableWritesEnabledBy("slack", 2)).toHaveLength(2);
    expect(offerableWritesEnabledBy("github", 2)).toHaveLength(9);
    expect(offerableWritesEnabledBy("gitlab", 2)).toHaveLength(9);
    expect(offerableWritesEnabledBy("jira", 2)).toHaveLength(5);
    expect(offerableWritesEnabledBy("linear", 2)).toHaveLength(5);
    expect(offerableWritesEnabledBy("notion", 2)).toHaveLength(4);
    expect(offerableWritesEnabledBy("confluence", 2)).toHaveLength(4);
    expect(offerableWritesEnabledBy("gmail", 2)).toHaveLength(2);
    expect(offerableWritesEnabledBy("outlook", 2)).toHaveLength(2);
    expect(offerableWritesEnabledBy("apple", 2)).toHaveLength(2);
    expect(offerableWritesEnabledBy("google_drive", 2)).toHaveLength(1);
    expect(offerableWritesEnabledBy("obsidian", 2)).toHaveLength(1);
  });
});
