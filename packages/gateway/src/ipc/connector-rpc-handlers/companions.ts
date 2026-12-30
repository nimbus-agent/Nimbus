import type { SyncScheduler } from "../../sync/scheduler.ts";

/**
 * The syncs that run on another connector's credentials. They are removed with it, and come back when it is
 * connected again.
 */
const COMPANION_SYNCS: ReadonlyMap<string, readonly string[]> = new Map(
  Object.entries({
    github: ["github_actions", "github_billing", "github_security", "supply_chain"],
    gitlab: ["gitlab_billing"],
    bitbucket: ["bitbucket_billing"],
    jenkins: ["jenkins_billing"],
    aws: ["aws_billing", "aws_access", "guardduty", "securityhub"],
    azure: ["azure_billing"],
    gcp: ["gcp_billing", "bigquery_jobs"],
    snowflake: ["snowflake_usage"],
    databricks: ["databricks_usage"],
  }),
);

/** The companions of `id`, then `id` itself. */
export function withCompanions(id: string): readonly string[] {
  return [...(COMPANION_SYNCS.get(id) ?? []), id];
}

/** After a sign-in: what `connector remove` took off the schedule in this process syncs again, without a restart. */
export function reinstateConnectorSync(scheduler: SyncScheduler | undefined, id: string): void {
  for (const service of withCompanions(id)) scheduler?.reinstate(service);
}
