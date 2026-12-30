// packages/gateway/src/connectors/connector-writes/index.ts
// The one row table for every connector write. Must not import the chatops or tribal gates: the
// structure audit imports this module.
import { AWS_COST_ROWS } from "./aws-cost-rows.ts";
import { AZURE_COST_ROWS } from "./azure-cost-rows.ts";
import { AZURE_DEVOPS_ROWS } from "./azure-devops-rows.ts";
import { BITBUCKET_COMMENT_ROWS } from "./bitbucket-comment-rows.ts";
import { CLOUD_INFRA_ROWS } from "./cloud-infra.ts";
import { CLOUDHEALTH_COST_ROWS } from "./cloudhealth-cost.ts";
import { CLOUDZERO_COST_ROWS } from "./cloudzero-cost-rows.ts";
import { DATADOG_COST_ROWS } from "./datadog-cost.ts";
import { DEPLOY_MOBILE_ROWS } from "./deploy-mobile.ts";
import { FILES_ROWS } from "./files.ts";
import { FLAGS_ROWS } from "./flags.ts";
import { FLEXERA_COST_ROWS } from "./flexera-cost.ts";
import { GCP_COST_ROWS } from "./gcp-cost-rows.ts";
import { GITHUB_PR_REVIEW_ROWS } from "./github-pr-review-rows.ts";
import { GITOPS_ML_ROWS } from "./gitops-ml.ts";
import { GOOGLE_CALENDAR_ROWS } from "./google-calendar-rows.ts";
import { INCIDENT_ROWS } from "./incident.ts";
import { ISSUE_EDIT_ROWS } from "./issue-edit-rows.ts";
import { KNOWLEDGE_ROWS } from "./knowledge.ts";
import { KUBECOST_COST_ROWS } from "./kubecost-cost-rows.ts";
import { MAIL_CALENDAR_ROWS } from "./mail-calendar.ts";
import { MESSAGING_ROWS } from "./messaging.ts";
import { MONDAY_ROWS } from "./monday-rows.ts";
import { applyReversibility } from "./reversibility.ts";
import { SECURITY_ROWS } from "./security.ts";
import { SECURITY_RESPONSE_ROWS } from "./security-response.ts";
import { TICKETS_ROWS } from "./tickets.ts";
import type { ConnectorWriteRow } from "./types.ts";
import { UNLEASH_SPLIT_ROWS } from "./unleash-split-rows.ts";
import { VANTAGE_COST_ROWS } from "./vantage-cost-rows.ts";
import { VCS_CI_ROWS } from "./vcs-ci.ts";
import { WAREHOUSE_BI_ROWS } from "./warehouse-bi.ts";

export const CONNECTOR_WRITE_ROWS: readonly ConnectorWriteRow[] = applyReversibility([
  ...MESSAGING_ROWS,
  ...TICKETS_ROWS,
  ...ISSUE_EDIT_ROWS,
  ...MONDAY_ROWS,
  ...AZURE_DEVOPS_ROWS,
  ...KNOWLEDGE_ROWS,
  ...MAIL_CALENDAR_ROWS,
  ...GOOGLE_CALENDAR_ROWS,
  ...FILES_ROWS,
  ...VCS_CI_ROWS,
  ...BITBUCKET_COMMENT_ROWS,
  ...GITHUB_PR_REVIEW_ROWS,
  ...INCIDENT_ROWS,
  ...FLAGS_ROWS,
  ...UNLEASH_SPLIT_ROWS,
  ...CLOUD_INFRA_ROWS,
  ...AWS_COST_ROWS,
  ...AZURE_COST_ROWS,
  ...GCP_COST_ROWS,
  ...VANTAGE_COST_ROWS,
  ...KUBECOST_COST_ROWS,
  ...CLOUDZERO_COST_ROWS,
  ...DATADOG_COST_ROWS,
  ...CLOUDHEALTH_COST_ROWS,
  ...FLEXERA_COST_ROWS,
  ...DEPLOY_MOBILE_ROWS,
  ...WAREHOUSE_BI_ROWS,
  ...GITOPS_ML_ROWS,
  ...SECURITY_ROWS,
  ...SECURITY_RESPONSE_ROWS,
]);
