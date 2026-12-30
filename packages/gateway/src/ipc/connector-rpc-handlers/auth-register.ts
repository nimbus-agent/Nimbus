import type { ConnectorServiceId } from "../../connectors/connector-catalog.ts";
import { defaultSyncIntervalMsForService } from "../../connectors/connector-catalog.ts";
import type { LocalIndex } from "../../index/local-index.ts";

/**
 * Cost syncs registered with their connector's credentials (each idle until its `[cost.*]` table exists). Without
 * this they would wait for a restart: `ensureGithubCircleCiSchedulerCompanions` registers the same ones at boot.
 * GitHub's own tail registers its family.
 */
const COST_COMPANIONS: Partial<Record<ConnectorServiceId, readonly ConnectorServiceId[]>> = {
  gitlab: ["gitlab_billing"],
  bitbucket: ["bitbucket_billing"],
  jenkins: ["jenkins_billing"],
  aws: ["aws_billing"],
  azure: ["azure_billing"],
  gcp: ["gcp_billing", "bigquery_jobs"],
};

/** Registers a connector with the scheduler, after its cost companions when it has any. */
export function registerConnectorWithCompanions(
  localIndex: LocalIndex,
  id: ConnectorServiceId,
): void {
  for (const service of [...(COST_COMPANIONS[id] ?? []), id]) {
    localIndex.ensureConnectorSchedulerRegistration(
      service,
      defaultSyncIntervalMsForService(service),
      Date.now(),
    );
  }
}
