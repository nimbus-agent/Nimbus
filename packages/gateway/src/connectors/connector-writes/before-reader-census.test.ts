// The census of the production before-state readers (spec § 5.4): which rows read, which take a
// second read and which carry a guard. Moved out of `before-reader.test.ts` unchanged except for
// the connectors 0.19.0 and 0.20.0 rows, since that file's size is locked by `audit:file-size`.
import { describe, expect, test } from "bun:test";

import { beforeReaderProblems } from "./before-reader.ts";
import { CONNECTOR_WRITE_ROWS } from "./index.ts";

describe("BeforeStateReader (spec § 5.4): the production census", () => {
  test("the rows with readers are exactly the 146 (the five monday.com writes, the five Azure DevOps ticket writes, seven B1 comments, the Bitbucket PR comment, nine B2 issue writes, the ten 0.19.0 issue, label and review writes, the 0.20.0 Google Calendar update, five B3 page writes, the B4a Drive create, the B4b Obsidian append, the eight C1 file, PR and incident writes, the four C2 branch, PR and MR rows with a reader, the five C3 flag and alert rows, the three 0.22.0 Unleash and Split flag rows, the 28 D1 Wave 4 rows and the 0.20.0 Google Calendar delete, the seven D3b deploy and mobile rows, the two D3c Kubernetes rows, the SA2 Gmail archive, and the four 0.25.0 security triage rows, and the seven 0.28.0 AWS cost rows with a reader, and the five 0.29.0 Azure cost rows with a reader, and the six 0.30.0 GCP cost rows with a reader, and the 0.31.0 Vantage budget update and delete, and the 0.32.0 Kubecost budget update and delete, and the 0.33.0 CloudZero budget update and delete and two status writes), and every reader passes", () => {
    const withReader = CONNECTOR_WRITE_ROWS.filter((r) => r.before !== undefined)
      .map((r) => r.toolId)
      .sort((a, b) => a.localeCompare(b));
    expect(withReader).toEqual(
      [
        "confluence_comment_add",
        "azure_devops_ticket_assign",
        "azure_devops_ticket_comment_add",
        "azure_devops_ticket_create",
        "azure_devops_ticket_state_set",
        "azure_devops_ticket_update",
        "monday_comment_add",
        "monday_item_assign",
        "monday_item_create",
        "monday_item_status_set",
        "monday_item_update",
        "confluence_page_append",
        "confluence_page_update",
        "gdrive_file_create",
        "gdrive_file_move",
        "gdrive_file_rename",
        "gdrive_file_trash",
        "github_issue_assignees_add",
        "github_issue_comment_create",
        "github_issue_labels_add",
        "github_issue_state_set",
        "github_branch_create",
        "github_pr_close",
        "github_pr_create",
        "github_pr_update",
        "flagsmith_feature_state_set",
        "unleash_feature_toggle",
        "split_kill",
        "split_restore",
        "gitlab_issue_assignees_add",
        "gitlab_issue_labels_add",
        "gitlab_issue_note_create",
        "gitlab_issue_state_set",
        "gitlab_mr_note_create",
        "bitbucket_pr_comment_create",
        "gitlab_mr_update",
        "gmail_thread_archive",
        "jira_comment_add",
        "jira_issue_transition",
        "jira_issue_update",
        "jira_ops_alert_acknowledge",
        "jira_ops_alert_close",
        "k8s_deployment_scale",
        "k8s_rollout_restart",
        "launchdarkly_flag_rollout_set",
        "launchdarkly_flag_toggle",
        "linear_comment_create",
        "linear_issue_update",
        "notion_block_append",
        "notion_comment_create",
        "notion_page_create",
        "notion_page_update",
        "obsidian_append_to_daily_note",
        "onedrive_item_move",
        "pd_incident_acknowledge",
        "pd_incident_escalate",
        "pd_incident_resolve",
        // Connectors 0.19.0: the nine Wave 2 issue and label writes and the pull request review.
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
        // Connectors 0.20.0: the Google Calendar update (Wave 2) and delete (Wave 4).
        "gcal_event_update",
        "gcal_event_delete",
        // D1: the 31 Wave 4 rows (27 offerable, plus the never-offered Bitbucket merge).
        "argocd_app_rollback",
        "argocd_app_sync",
        "apple_calendar_event_delete",
        "aws_ec2_instance_start",
        "aws_ec2_instance_stop",
        "aws_ecs_service_update",
        // Connectors 0.28.0: the six AWS cost updates and deletes and the cost-allocation tag update.
        "aws_budget_delete",
        "aws_budget_update",
        "aws_cost_anomaly_monitor_delete",
        "aws_cost_anomaly_monitor_update",
        "aws_cost_anomaly_subscription_delete",
        "aws_cost_anomaly_subscription_update",
        "aws_cost_allocation_tag_update",
        "aws_lambda_invoke",
        // Connectors 0.29.0: the Azure budget update and delete.
        "azure_budget_delete",
        "azure_budget_update",
        // The three Wave 3 Azure Advisor rows.
        "azure_advisor_recommendation_dismiss",
        "azure_advisor_recommendation_postpone",
        "azure_advisor_recommendation_reactivate",
        // Connectors 0.30.0: the GCP budget update and delete, and the four Wave 3 marks.
        "gcp_budget_delete",
        "gcp_budget_update",
        "gcp_recommendation_mark_claimed",
        "gcp_recommendation_mark_dismissed",
        "gcp_recommendation_mark_failed",
        "gcp_recommendation_mark_succeeded",
        // Connectors 0.31.0: the Vantage budget update and delete.
        "vantage_budget_delete",
        "vantage_budget_update",
        // Connectors 0.32.0: the Kubecost budget update and delete.
        "kubecost_budget_delete",
        "kubecost_budget_update",
        // Connectors 0.33.0: the CloudZero budget update and delete, and the two Wave 3 status writes.
        "cloudzero_budget_delete",
        "cloudzero_budget_update",
        "cloudzero_insight_update",
        "cloudzero_recommendation_update",
        // Connectors 0.36.0: the Datadog, CloudHealth and Flexera budget updates and deletes, the anomaly
        // feedback and the recommendation status.
        "datadog_budget_delete",
        "datadog_budget_update",
        "cloudhealth_budget_delete",
        "cloudhealth_budget_update",
        "flexera_budget_delete",
        "flexera_budget_update",
        "cloudhealth_cost_anomaly_feedback_update",
        "flexera_recommendation_update",
        "bitbucket_pr_merge",
        "circleci_job_cancel",
        "circleci_pipeline_trigger",
        "flux_helmrelease_reconcile",
        "flux_kustomization_reconcile",
        "gha_run_cancel",
        "gha_run_trigger",
        "github_branch_delete",
        "github_pr_merge",
        "github_tag_create",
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
        // D3b: the seven deploy-trigger and mobile-release rows.
        "vercel_deployment_redeploy",
        "vercel_deployment_promote",
        "netlify_build_trigger",
        "bitrise_build_trigger",
        "codemagic_build_trigger",
        "testflight_build_distribute",
        "firebase_app_distribution_distribute",
        // Connectors 0.25.0: the four security triage rows.
        "semgrep_finding_triage",
        "sonarqube_issue_transition",
        "sonarqube_hotspot_review",
        "gitguardian_incident_set_status",
        // Connectors 0.36.0: the Okta suspension and its lifting, the FireHydrant resolve and close.
        "okta_user_suspend",
        "okta_user_unsuspend",
        "firehydrant_incident_resolve",
        "firehydrant_incident_close",
      ].sort((a, b) => a.localeCompare(b)),
    );
    expect(withReader).toHaveLength(146);
    for (const r of CONNECTOR_WRITE_ROWS) expect(beforeReaderProblems(r)).toEqual([]);
  });

  test("in production only the Jira transition, the two file moves (Drive, OneDrive) and three D3b rows (the Vercel promote, the Netlify build, the TestFlight distribute) take a second read, and the rows with a guard are exactly twenty-four (B2, B3, C2, C3, D1, D3b, five 0.19.0 rows, the 0.20.0 Google Calendar update, the 0.41.0 Azure DevOps update and the 0.25.0 SonarQube issue transition)", () => {
    expect(
      CONNECTOR_WRITE_ROWS.filter((r) => r.before?.also !== undefined).map((r) => r.toolId),
    ).toEqual([
      "jira_issue_transition",
      "gdrive_file_move",
      "onedrive_item_move",
      "vercel_deployment_promote",
      "netlify_build_trigger",
      "testflight_build_distribute",
    ]);
    const guarded = CONNECTOR_WRITE_ROWS.filter((r) => r.before?.guard !== undefined);
    expect(guarded.map((r) => r.toolId).sort((a, b) => a.localeCompare(b))).toEqual([
      "argocd_app_rollback",
      "aws_cost_allocation_tag_update",
      "azure_devops_ticket_update",
      "circleci_pipeline_trigger",
      "confluence_page_append",
      "confluence_page_update",
      "gcal_event_update",
      "github_issue_update",
      "github_pr_merge",
      "github_pr_review_create",
      "github_pr_update",
      "github_tag_create",
      "gitlab_issue_assignees_remove",
      "gitlab_issue_update",
      "gitlab_mr_merge",
      "gitlab_mr_update",
      "jira_issue_assign",
      "launchdarkly_flag_rollout_set",
      "linear_issue_update",
      "netlify_build_trigger",
      "notion_block_append",
      "notion_page_update",
      "sonarqube_issue_transition",
      "testflight_build_distribute",
    ]);
    for (const r of guarded) {
      const reason = r.before?.guard?.reason ?? "";
      expect(reason.trim(), r.toolId).not.toBe("");
      expect(/\{\w+\}/.test(reason), r.toolId).toBe(false);
    }
  });
});
