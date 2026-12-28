// packages/gateway/src/connectors/connector-writes/model-offerable.ts
import type { ConnectorWriteRow } from "./types.ts";

/** The reason of the two Google Cloud rows whose only before-state readers are CLI reads (OR-97-1). */
const CLI_READ_ONLY =
  "the only readers are `gcloud` reads, which are code-execution class (OR-D1-1), and a Wave 4 model write needs a before-state: a stated exclusion at the Phase 9.7 close (OR-97-1)";

/** The reason of the two Azure rows: the same ruling, whose readers no longer run `az` (0.39.1). */
const AZURE_READ_REFUSED =
  "the only readers ran `az` when they were put in the code-execution class (OR-D1-1), and a Wave 4 model write needs a before-state: a stated exclusion at the Phase 9.7 close (OR-97-1), which holds although they call Azure's API since connectors 0.39.1";

/** The reason of the three AWS cost creates (owner ruling, connectors 0.28.0). */
const AWS_COST_CREATE =
  "a create has no before-state to show (nothing exists yet to read), and a Wave 4 model write needs one: a new budget, monitor or subscription stays the owner's to make (connectors 0.28.0 ruling)";

/** The reason of the Azure budget create (owner ruling, connectors 0.29.0). */
const AZURE_COST_CREATE =
  "a create has no before-state to show (nothing exists yet to read), and a Wave 4 model write needs one: a new budget stays the owner's to make (connectors 0.29.0 ruling)";

/** The reason of the GCP budget create (owner ruling, connectors 0.30.0). */
const GCP_COST_CREATE =
  "a create has no before-state to show (nothing exists yet to read), and a Wave 4 model write needs one: a new budget stays the owner's to make (connectors 0.30.0 ruling)";

/** The reason of the Vantage budget create (owner ruling, connectors 0.31.0). */
const VANTAGE_COST_CREATE =
  "a create has no before-state to show (nothing exists yet to read), and a Wave 4 model write needs one: a new budget stays the owner's to make (connectors 0.31.0 ruling)";

/** The reason of the Kubecost budget create (owner ruling, connectors 0.32.0). */
const KUBECOST_COST_CREATE =
  "a create has no before-state to show (nothing exists yet to read), and a Wave 4 model write needs one: a new budget stays the owner's to make (connectors 0.32.0 ruling)";

/** The reason of the CloudZero budget create (owner ruling, connectors 0.33.0). */
const CLOUDZERO_COST_CREATE =
  "a create has no before-state to show (nothing exists yet to read), and a Wave 4 model write needs one: a new budget stays the owner's to make (connectors 0.33.0 ruling)";

/** The reason of the Datadog, CloudHealth and Flexera budget creates (owner ruling, connectors 0.36.0). */
const COST_CREATE_0_36 =
  "a create has no before-state to show (nothing exists yet to read), and a Wave 4 model write needs one: a new budget stays the owner's to make (connectors 0.36.0 ruling)";

const CLOUDHEALTH_FEEDBACK =
  "whether a cost anomaly was expected is the owner's judgement, and CloudHealth has no way to take the answer back (connectors 0.36.0 ruling)";

const OKTA_ACCOUNT =
  "taking a colleague's access away, or giving it back, stays the owner's own act (Phase 12 security incident)";
const FIREHYDRANT_END =
  "declaring an incident over stays the owner's own act (Phase 12 security incident)";

/**
 * Why a row is never offered to the model, keyed by tool id (a row's identity). The seven mail
 * sends are owner ruling OR-W34-1 (spec § 15, 2026-11-06; OR-B3w-1 for Outlook): no mail send is
 * ever offered, whatever template or reader it later gets. The model writes drafts; the owner
 * sends. The sends stay reachable on the other doors. `bitbucket_pr_merge` is D1 round-1 fix 8.
 * The four cloud rows and the pod delete were closed out of the model door at the Phase 9.7 close
 * (owner ruling OR-97-1, 2026-11-10): listed here so a later reader or template cannot make them
 * offerable without a new ruling. All five stay reachable on the owner's own doors.
 */
export const MODEL_NEVER_OFFERED_REASONS: Readonly<Record<string, string>> = Object.freeze({
  gmail_message_send: "mail sends are never offered to agents or the model (OR-W34-1)",
  gmail_draft_send: "mail sends are never offered to agents or the model (OR-W34-1)",
  fastmail_mail_send: "mail sends are never offered to agents or the model (OR-W34-1)",
  imap_mail_send: "mail sends are never offered to agents or the model (OR-W34-1)",
  protonmail_mail_send: "mail sends are never offered to agents or the model (OR-W34-1)",
  apple_mail_send: "mail sends are never offered to agents or the model (OR-W34-1)",
  outlook_mail_send: "mail sends are never offered to agents or the model (OR-B3w-1)",
  bitbucket_pr_merge:
    "the Bitbucket merge exposes no head-commit precondition the connector can send, so a merge cannot be tied to the commit the owner reviewed (D1 round-1 fix 8)",
  iac_terraform_destroy:
    "irreversible deletion of every resource in a configuration stays an owner action (OR-D2-2)",
  iac_terraform_apply_refresh_only:
    "accepting drift into state makes a change made outside Terraform stop showing in later plans, so whether it was benign is the owner's call (OR-S4-DRIFT: owner action by default, model access a design point awaiting a ruling)",
  iac_pulumi_up:
    "no plan-bound Pulumi apply exists (saved update plans are experimental): refused on every door",
  iac_cloudformation_changeset_discard:
    "only the gateway's own cleanup of a change set it created may discard one",
  iac_terraform_init:
    "an init fetches and runs remote provider and module code into the working directory, so which code is trusted there stays the owner's call (connectors 0.21.0 ruling)",
  azure_app_service_restart: AZURE_READ_REFUSED,
  azure_aks_node_pool_scale: AZURE_READ_REFUSED,
  gcp_cloud_run_deploy: CLI_READ_ONLY,
  gcp_gke_workload_restart: CLI_READ_ONLY,
  k8s_pod_delete: "a pod delete stays an owner action (destroy-class, OR-D2-2 spirit; OR-97-1)",
  aws_budget_create: AWS_COST_CREATE,
  aws_cost_anomaly_monitor_create: AWS_COST_CREATE,
  aws_cost_anomaly_subscription_create: AWS_COST_CREATE,
  azure_budget_create: AZURE_COST_CREATE,
  gcp_budget_create: GCP_COST_CREATE,
  vantage_budget_create: VANTAGE_COST_CREATE,
  kubecost_budget_create: KUBECOST_COST_CREATE,
  cloudzero_budget_create: CLOUDZERO_COST_CREATE,
  datadog_budget_create: COST_CREATE_0_36,
  cloudhealth_budget_create: COST_CREATE_0_36,
  flexera_budget_create: COST_CREATE_0_36,
  cloudhealth_cost_anomaly_feedback_update: CLOUDHEALTH_FEEDBACK,
  okta_user_suspend: OKTA_ACCOUNT,
  okta_user_unsuspend: OKTA_ACCOUNT,
  firehydrant_incident_resolve: FIREHYDRANT_END,
  firehydrant_incident_close: FIREHYDRANT_END,
});

/** The tool ids of {@link MODEL_NEVER_OFFERED_REASONS}: a row in this set is never offered. */
export const MODEL_NEVER_OFFERED_TOOL_IDS: ReadonlySet<string> = Object.freeze(
  new Set(Object.keys(MODEL_NEVER_OFFERED_REASONS)),
);

/**
 * M1: whether the MODEL may be offered this write now. A row in {@link MODEL_NEVER_OFFERED_TOOL_IDS}
 * never is. Otherwise the row must have a typed preview template AND (be in wave 2-3, or have a
 * `before` reader OR a `bound` prepare step, AND a `confirm` target: spec § 5.4 makes the current
 * state mandatory on a wave-4 prompt, a bound write's prepared facts stand in for it, and § 15.4
 * makes type-to-confirm mandatory on every door). The door's
 * listing, its per-call recheck, `status` and the enable prompt all use this one function.
 */
export function isModelOfferableRow(row: ConnectorWriteRow): boolean {
  if (MODEL_NEVER_OFFERED_TOOL_IDS.has(row.toolId)) return false;
  return (
    row.preview !== undefined &&
    (row.wave < 4 ||
      ((row.before !== undefined || row.bound !== undefined) && row.confirm !== undefined))
  );
}
