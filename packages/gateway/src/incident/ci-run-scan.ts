/** Which `ci_run` rows a scan with a limit looks at. */

import type { ServiceConfig } from "../metrics/dora-config.ts";

/**
 * Azure DevOps stores the builds of every project the token can see. Those of code that no service names bind to none,
 * so they are left out before the limit is applied; one parameter, the configured repositories as JSON.
 */
export const CONFIGURED_CI_RUNS_SQL = `type = 'ci_run' AND (service != 'azure_devops' OR
  CASE WHEN json_valid(metadata) THEN LOWER(json_extract(metadata, '$.repo')) IN (SELECT value FROM json_each(?)) END)`;

export function configuredRepos(configs: ReadonlyMap<string, ServiceConfig>): string {
  return JSON.stringify(
    [...configs.values()].flatMap(({ repos }) => repos.map((r) => r.providerId.toLowerCase())),
  );
}
