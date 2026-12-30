/**
 * What a service needs for `nimbus connector auth <service>`: the text of its `--help`, and its part of
 * `nimbus connector help`. A service with sign-in flags cannot be left out: the compiler asks for its entry.
 */
import {
  GOOGLE_OAUTH_CLIENT_ID_HELP,
  MICROSOFT_OAUTH_CLIENT_ID_HELP,
  NOTION_OAUTH_ENV_HELP,
  SLACK_OAUTH_CLIENT_ID_HELP,
} from "../../lib/connector-oauth-env-help.ts";
import { type FlagSignInService, hasSignInFlags } from "./auth-appliers.ts";

const BROWSER_SIGN_IN_HELP: ReadonlyMap<string, string> = new Map([
  ["google_drive", GOOGLE_OAUTH_CLIENT_ID_HELP],
  ["gmail", GOOGLE_OAUTH_CLIENT_ID_HELP],
  ["google_meet", GOOGLE_OAUTH_CLIENT_ID_HELP],
  ["google_calendar", GOOGLE_OAUTH_CLIENT_ID_HELP],
  ["onedrive", MICROSOFT_OAUTH_CLIENT_ID_HELP],
  ["outlook", MICROSOFT_OAUTH_CLIENT_ID_HELP],
  ["teams", MICROSOFT_OAUTH_CLIENT_ID_HELP],
  ["slack", SLACK_OAUTH_CLIENT_ID_HELP],
  ["notion", NOTION_OAUTH_ENV_HELP],
]);

/** In the order of `nimbus connector help`. Each entry starts with the name to type. */
export const FLAG_SIGN_IN_HELP: Readonly<Record<FlagSignInService, string>> = {
  github: `GitHub: use --token or env NIMBUS_GITHUB_PAT (stored as vault key github.pat). Also registers GitHub Actions sync (service id github_actions) and GitHub's security alerts (service id github_security) with the same PAT.
  GitHub Enterprise Server: add --api-base https://ghe.example.com (stored as github.api_base; https only, one instance at a time, GHE.com is not supported). Re-running without --api-base returns to github.com.`,
  gitlab: `GitLab: use --token or env NIMBUS_GITLAB_PAT (gitlab.pat). Self-hosted: --api-base https://git.example.com/api/v4 (gitlab.api_base).`,
  bitbucket: `Bitbucket: --username <Atlassian email> --token <Atlassian API token> or env NIMBUS_BITBUCKET_EMAIL, NIMBUS_BITBUCKET_API_TOKEN. App passwords stopped working on 2026-07-28.`,
  linear: `Linear: use --token or env NIMBUS_LINEAR_API_KEY (linear.api_key).`,
  monday: `monday.com (monday): use --token or env NIMBUS_MONDAY_API_TOKEN (a personal API token; it can do everything its user can).`,
  azure_devops: `Azure DevOps (azure_devops): --org <organization> --token <personal access token>, or env NIMBUS_AZURE_DEVOPS_ORG, NIMBUS_AZURE_DEVOPS_TOKEN.
  Make the token for that one organization, with the rights Work Items (Read) and Project and Team (Read), and also Code (Read) for pull requests and Build (Read) for builds, at https://dev.azure.com/<organization>/_usersSettings/tokens. To change tickets, each time with your approval, give it Work Items (Read & write) instead. Azure DevOps Server is not supported.`,
  jira: `Jira: use --username (Atlassian email), --token (API token), --api-base https://your-domain.atlassian.net
  or env NIMBUS_JIRA_EMAIL, NIMBUS_JIRA_API_TOKEN, NIMBUS_JIRA_BASE_URL (jira.email, jira.api_token, jira.base_url).
  --cloud-id <uuid> (or env NIMBUS_JIRA_CLOUD_ID; vault key jira.cloud_id): your Atlassian cloud id, needed by the Jira Service Management alert tools
  (acknowledge and close). Optional on a *.atlassian.net site (found by asking https://<site>.atlassian.net/_edge/tenant_info, which also shows it);
  REQUIRED for a Data Center or proxied site. Leaving the flag off keeps a stored id while the site URL is unchanged; it is cleared when the site changes, or by "nimbus connector remove jira".`,
  confluence: `Confluence: use --username (Atlassian email), --token (API token), --api-base https://your-domain.atlassian.net
  or env NIMBUS_CONFLUENCE_EMAIL, NIMBUS_CONFLUENCE_API_TOKEN, NIMBUS_CONFLUENCE_BASE_URL (confluence.email, confluence.api_token, confluence.base_url).`,
  discord: `Discord: --token <bot token> --enable or env NIMBUS_DISCORD_BOT_TOKEN and --enable. It is off until you pass --enable.`,
  jenkins: `Jenkins: --username, --token (API token), --api-base https://ci.example/  or env NIMBUS_JENKINS_USERNAME, NIMBUS_JENKINS_API_TOKEN, NIMBUS_JENKINS_BASE_URL (jenkins.username, jenkins.api_token, jenkins.base_url).`,
  circleci: `CircleCI: --token (personal API token) or env NIMBUS_CIRCLECI_API_TOKEN / CIRCLECI_TOKEN (vault key circleci.api_token). Indexes pipelines for GitHub repos already in the local index (project slug gh/owner/repo).`,
  pagerduty: `PagerDuty: --token (REST API token) or env NIMBUS_PAGERDUTY_API_TOKEN / PAGERDUTY_API_TOKEN (vault key pagerduty.api_token). Indexes open incidents for search.
  --username <email> (or env NIMBUS_PAGERDUTY_FROM_EMAIL; vault key pagerduty.from_email): the e-mail of a valid PagerDuty user. PagerDuty requires it as the From header on every incident write (acknowledge, resolve, escalate); without it incidents are read and indexed but those writes are not offered to the model.`,
  grafana: `Grafana: --api-base https://grafana.example.com --token <API token> or env NIMBUS_GRAFANA_URL, NIMBUS_GRAFANA_API_TOKEN.`,
  prometheus: `Prometheus: --api-base https://prometheus.example.com, with --token <token> or --username <user> --password <password> if the server asks for one.
  Alertmanager says which alerts are muted: --alertmanager-url <url> [--alertmanager-token <token> | --alertmanager-username <user> --alertmanager-password <password>].
  An http:// address works only without a token or password, and Nimbus asks first (--allow-http answers yes). Signing in again replaces all of it.
  Or env NIMBUS_PROMETHEUS_URL, NIMBUS_PROMETHEUS_TOKEN, NIMBUS_PROMETHEUS_USERNAME, NIMBUS_PROMETHEUS_PASSWORD,
  NIMBUS_ALERTMANAGER_URL, NIMBUS_ALERTMANAGER_TOKEN, NIMBUS_ALERTMANAGER_USERNAME, NIMBUS_ALERTMANAGER_PASSWORD.`,
  sentry: `Sentry: --token <auth token> --sentry-org <slug> [--sentry-url <url of your own server>]
  or env NIMBUS_SENTRY_AUTH_TOKEN, NIMBUS_SENTRY_ORG, NIMBUS_SENTRY_URL. Without the event:read scope the token finds no issues.`,
  newrelic: `New Relic (newrelic): --token <user API key> [--newrelic-account-id <id>] or env NIMBUS_NEW_RELIC_API_KEY, NIMBUS_NEW_RELIC_ACCOUNT_ID.`,
  datadog: `Datadog: --datadog-api-key <key> --datadog-app-key <key> [--datadog-site <site>]
  or env NIMBUS_DATADOG_API_KEY, NIMBUS_DATADOG_APP_KEY, NIMBUS_DATADOG_SITE.`,
  statsig: `Statsig: --token <Console API key> or env NIMBUS_STATSIG_API_KEY.`,
  backstage: `Backstage: --api-base https://backstage.example.com --token <token> or env NIMBUS_BACKSTAGE_URL, NIMBUS_BACKSTAGE_TOKEN.`,
  aws: `AWS: --aws-profile <name> (a profile of the aws CLI; the shortest form), or a key pair:
  --aws-access-key <id> --aws-secret-key <key> with --aws-region <region> or --aws-profile <name>;
  or env NIMBUS_AWS_PROFILE, NIMBUS_AWS_ACCESS_KEY_ID, NIMBUS_AWS_SECRET_ACCESS_KEY, NIMBUS_AWS_DEFAULT_REGION.`,
  azure: `Azure: --azure-tenant-id <id> --azure-client-id <id> --azure-client-secret <secret>, of an app that has a role on your subscription;
  or env NIMBUS_AZURE_TENANT_ID, NIMBUS_AZURE_CLIENT_ID, NIMBUS_AZURE_CLIENT_SECRET.`,
  gcp: `Google Cloud (gcp): --gcp-credentials-json <path of a key file> [--gcp-project-id <id>]
  or env NIMBUS_GCP_CREDENTIALS_JSON, NIMBUS_GCP_PROJECT_ID. Without a project id, the project the key file names is used.`,
  kubernetes: `Kubernetes: --kubeconfig <path> [--context <name>] or env NIMBUS_KUBECONFIG / KUBECONFIG (vault keys kubernetes.kubeconfig, optional kubernetes.context). Indexes cluster deployments.`,
  iac: `Infrastructure as code (iac): --enable. It runs the terraform and aws commands you have installed, and is off until you pass --enable.`,
  snowflake: `Snowflake usage attribution: --account <account identifier> --user <name> --private-key-file <unencrypted RSA key>
  (vault keys snowflake.account, snowflake.user, snowflake.private_key; the user needs the SNOWFLAKE.USAGE_VIEWER
  database role and USAGE on the [cost.snowflake] warehouse). The MCP snowflake connector still needs its own
  snowflake.oauth_token or snowflake.key_pair_jwt (nimbus vault set).`,
  flexera: `Flexera One (flexera): --token <refresh_token> --org-id <id> [--region us|eu|au] (or env NIMBUS_FLEXERA_REFRESH_TOKEN; vault keys
  flexera.refresh_token, flexera.org_id, flexera.region). A daily sync of the org's cost data, per provider, account
  and service, in the org's currency. Re-running without --region sets it back to us.`,
  cloudhealth: `CloudHealth: --token <API key> or env NIMBUS_CLOUDHEALTH_API_KEY. A daily sync of its AWS cost report, per account and service.`,
  cloud_carbon_footprint: `Cloud Carbon Footprint (cloud_carbon_footprint): --api-base <url> (or env NIMBUS_CCF_URL; vault key cloud_carbon_footprint.base_url). The
  address of your self-hosted CCF API (https, or http only to this machine); a daily sync of its kgCO2e and kWh
  estimates per provider, service and day, shown by nimbus cost carbon.`,
  climatiq: `Climatiq: --token <api_key> (or env NIMBUS_CLIMATIQ_API_KEY; vault key climatiq.api_key). Spend-based carbon
  estimates for your own cost data, closed months only, one billed Climatiq call per (provider, service, currency)
  group; [cost.climatiq] sets activity_id, region and max_items. Shown by nimbus cost carbon, never summed with CCF.`,
};

export function signInHelp(service: string): string {
  if (hasSignInFlags(service)) return FLAG_SIGN_IN_HELP[service];
  return (
    BROWSER_SIGN_IN_HELP.get(service) ??
    // The CLI has no list of what the other services need; the gateway has (#1531).
    `With the gateway running, \`nimbus connector auth ${service}\` says what ${service} needs: the OAuth app to create for a sign-in
in your browser, or the exact \`nimbus vault set\` commands (most token and API-key connectors are set up that way).`
  );
}
