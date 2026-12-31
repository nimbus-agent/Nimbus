// Which sync may read another service's credential. `getSharedSecret` (`sync-capabilities.ts`) refuses the rest.

import type { ConnectorServiceId } from "../connectors/connector-catalog.ts";

/**
 * The ONLY cross-service credential reads in the codebase, enumerated rather than inferred: a named,
 * checked grant, so a NEW one is a deliberate edit here. `isConnectorConfigured`'s
 * DERIVED_CONFIGURED_CHECKS encodes the same relationships for I29's egress gating.
 */
export const SHARED_CREDENTIAL_GRANTS = {
  bigquery: ["gcp"],
  cloud_logging: ["gcp"],
  vertex_ai: ["gcp"],
  github_actions: ["github"],
  github_billing: ["github"],
  github_security: ["github"],
  supply_chain: ["github"],
  gitlab_billing: ["gitlab"],
  bitbucket_billing: ["bitbucket"],
  jenkins_billing: ["jenkins"],
  aws_billing: ["aws"],
  aws_access: ["aws"],
  guardduty: ["aws"],
  securityhub: ["aws"],
  azure_billing: ["azure"],
  gcp_billing: ["gcp"],
  bigquery_jobs: ["gcp"],
  snowflake_usage: ["snowflake"],
  databricks_usage: ["databricks"],
  athena: ["aws"],
  cloudwatch: ["aws"],
  sagemaker: ["aws"],
  aws: ["aws"],
} as const satisfies Partial<Record<ConnectorServiceId, readonly ConnectorServiceId[]>>;

export function grantsFor(serviceId: ConnectorServiceId): readonly ConnectorServiceId[] {
  return (
    (
      SHARED_CREDENTIAL_GRANTS as Partial<Record<ConnectorServiceId, readonly ConnectorServiceId[]>>
    )[serviceId] ?? []
  );
}
