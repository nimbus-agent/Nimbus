// The mocks have to be in place before the command module below is loaded.
import "../../../test/helpers/cli-mocks.ts";

import { afterAll } from "bun:test";
import { captureOutput } from "../../../test/helpers/cli-output.ts";

const connectorMod = await import("../connector.ts");
export const { runConnector } = connectorMod;

/** Yield a macrotask so every pending microtask chain (connect → call → handler) settles. */
export const flush = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

export const AUTH_ENV_KEYS: string[] = [
  "NIMBUS_LINEAR_API_KEY",
  "NIMBUS_MONDAY_API_TOKEN",
  "NIMBUS_GITHUB_PAT",
  "NIMBUS_CIRCLECI_API_TOKEN",
  "CIRCLECI_TOKEN",
  "NIMBUS_PAGERDUTY_API_TOKEN",
  "PAGERDUTY_API_TOKEN",
  "NIMBUS_PAGERDUTY_FROM_EMAIL",
  "PAGERDUTY_FROM_EMAIL",
  "NIMBUS_JIRA_CLOUD_ID",
  "NIMBUS_JIRA_EMAIL",
  "NIMBUS_JIRA_API_TOKEN",
  "NIMBUS_JIRA_BASE_URL",
  "ATLASSIAN_EMAIL",
  "JIRA_BASE_URL",
  "NIMBUS_KUBECONFIG",
  "KUBECONFIG",
  "NIMBUS_AWS_ACCESS_KEY_ID",
  "AWS_ACCESS_KEY_ID",
  "NIMBUS_AWS_SECRET_ACCESS_KEY",
  "AWS_SECRET_ACCESS_KEY",
  "NIMBUS_AWS_DEFAULT_REGION",
  "AWS_DEFAULT_REGION",
  "NIMBUS_AWS_PROFILE",
  "AWS_PROFILE",
  "NIMBUS_AZURE_TENANT_ID",
  "AZURE_TENANT_ID",
  "NIMBUS_AZURE_CLIENT_ID",
  "AZURE_CLIENT_ID",
  "NIMBUS_AZURE_CLIENT_SECRET",
  "AZURE_CLIENT_SECRET",
  "NIMBUS_GCP_CREDENTIALS_JSON",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "NIMBUS_GCP_PROJECT_ID",
  "GOOGLE_CLOUD_PROJECT",
  "NIMBUS_GRAFANA_URL",
  "GRAFANA_URL",
  "NIMBUS_GRAFANA_API_TOKEN",
  "GRAFANA_API_TOKEN",
  "NIMBUS_SENTRY_AUTH_TOKEN",
  "SENTRY_AUTH_TOKEN",
  "NIMBUS_SENTRY_ORG",
  "SENTRY_ORG",
  "NIMBUS_SENTRY_URL",
  "NIMBUS_NEW_RELIC_API_KEY",
  "NEW_RELIC_API_KEY",
  "NIMBUS_NEW_RELIC_ACCOUNT_ID",
  "NIMBUS_DATADOG_API_KEY",
  "DD_API_KEY",
  "NIMBUS_DATADOG_APP_KEY",
  "DD_APP_KEY",
  "NIMBUS_DATADOG_SITE",
  "DD_SITE",
  "NIMBUS_GITLAB_PAT",
  "NIMBUS_BITBUCKET_USERNAME",
  "BITBUCKET_USERNAME",
  "NIMBUS_BITBUCKET_APP_PASSWORD",
  "NIMBUS_DISCORD_BOT_TOKEN",
  "NIMBUS_JIRA_EMAIL",
  "ATLASSIAN_EMAIL",
  "NIMBUS_JIRA_API_TOKEN",
  "NIMBUS_JIRA_BASE_URL",
  "JIRA_BASE_URL",
  "NIMBUS_CONFLUENCE_EMAIL",
  "NIMBUS_CONFLUENCE_API_TOKEN",
  "NIMBUS_CONFLUENCE_BASE_URL",
  "CONFLUENCE_BASE_URL",
  "NIMBUS_JENKINS_USERNAME",
  "JENKINS_USERNAME",
  "NIMBUS_JENKINS_API_TOKEN",
  "JENKINS_API_TOKEN",
  "NIMBUS_JENKINS_BASE_URL",
  "JENKINS_BASE_URL",
];

/** One test file's own state and hooks. Call it once, at the top of the file. */
export function setupConnectorTests() {
  const out = captureOutput();

  afterAll(() => {
    out.restore();
  });

  return { out };
}
