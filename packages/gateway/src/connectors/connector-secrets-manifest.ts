import type { NimbusVault } from "../vault/nimbus-vault.ts";
import type { ConnectorServiceId } from "./connector-catalog.ts";

export const CONNECTOR_VAULT_SECRET_KEYS = {
  google_drive: [],
  gmail: [],
  google_photos: [],
  google_meet: [],
  google_calendar: [],
  onedrive: [],
  outlook: [],
  teams: ["teams.bot_app_id", "teams.bot_app_password"],
  slack: ["slack.oauth", "slack.bot_token", "slack.app_token"],
  // `github.api_base` is OPTIONAL: a GitHub Enterprise Server API root (see github-api-base.ts).
  github: ["github.pat", "github.api_base"],
  github_actions: [],
  // Phase 7 slice 5: the billing usage sync reads `github.pat` through its shared-credential grant.
  github_billing: [],
  github_security: [],
  supply_chain: [],
  // Phase 7 slice 6: dedicated organization admin keys, used only for the cost read (never the
  // embeddings key `openai.api_key`).
  openai_billing: ["openai_billing.admin_key"],
  anthropic_billing: ["anthropic_billing.admin_key"],
  backstage: ["backstage.base_url", "backstage.token"],
  statsig: ["statsig.api_key"],
  prometheus: [
    "prometheus.base_url",
    "prometheus.token",
    "prometheus.username",
    "prometheus.password",
    "prometheus.alertmanager_url",
    "prometheus.alertmanager_token",
    "prometheus.alertmanager_username",
    "prometheus.alertmanager_password",
  ],
  gitlab: ["gitlab.pat", "gitlab.api_base"],
  // Phase 7 slice 8: the compute-minute cost sync reads `gitlab.pat` and `gitlab.api_base` through its grant.
  gitlab_billing: [],
  // Phase 7 slice 11a: the AWS cost sync reads the shared `aws.*` credentials through its grant.
  aws_billing: [],
  aws_access: [],
  guardduty: [],
  securityhub: [],
  // Phase 7 slice 12a: the Azure cost sync reads the shared `azure.*` service principal through its grant.
  azure_billing: [],
  // Phase 7 slice 13: the GCP cost sync reads the shared `gcp.*` credentials through its grant.
  gcp_billing: [],
  bigquery_jobs: [],
  snowflake_usage: [],
  databricks_usage: [],
  cloudhealth: ["cloudhealth.api_key"],
  flexera: ["flexera.refresh_token", "flexera.org_id", "flexera.region"],
  // Phase 8 S5a-1: CCF has no auth; the address of the owner's instance is the only key.
  cloud_carbon_footprint: ["cloud_carbon_footprint.base_url"],
  // Phase 8 S5a-2: Climatiq's API key (a calculator over the owner's own spend).
  climatiq: ["climatiq.api_key"],
  // API token pair first; `username` + `app_password` are the deprecated fallback (Atlassian removed app passwords 2026-07-28).
  bitbucket: [
    "bitbucket.email",
    "bitbucket.api_token",
    "bitbucket.username",
    "bitbucket.app_password",
  ],
  // Phase 7 slice 9: the Pipelines-minutes cost sync reads the `bitbucket` credential through its grant.
  bitbucket_billing: [],
  // Phase 7 slice 10: the Jenkins build-minutes cost sync reads the `jenkins` credential through its grant.
  jenkins_billing: [],
  linear: ["linear.api_key"],
  // `jira.cloud_id` is OPTIONAL and non-secret in effect (the Atlassian site UUID the Operations alert
  // tools need); it is a Vault key so `connector.remove jira` clears it.
  jira: ["jira.api_token", "jira.email", "jira.base_url", "jira.cloud_id"],
  // The token, plus the account it belongs to, both learned from monday.com at sign-in.
  monday: ["monday.api_token", "monday.user_id", "monday.base_url"],
  // The token, its organization, and the id of the person it belongs to, learned at sign-in.
  azure_devops: ["azure_devops.token", "azure_devops.org", "azure_devops.user_id"],
  notion: ["notion.oauth"],
  confluence: ["confluence.api_token", "confluence.email", "confluence.base_url"],
  discord: ["discord.bot_token", "discord.enabled"],
  jenkins: ["jenkins.base_url", "jenkins.username", "jenkins.api_token"],
  circleci: ["circleci.api_token"],
  pagerduty: ["pagerduty.api_token", "pagerduty.from_email"],
  kubernetes: ["kubernetes.kubeconfig", "kubernetes.context"],
  aws: ["aws.access_key_id", "aws.secret_access_key", "aws.default_region", "aws.profile"],
  azure: ["azure.tenant_id", "azure.client_id", "azure.client_secret"],
  // `gcp.region` is an OPTIONAL non-secret config key (Vertex AI is regional;
  // default us-central1). It is listed here so it is a known/allowed gcp vault
  // key and is cleared when the gcp connector is removed — it is never required.
  // `gcp.auth_source` is non-secret (a value of `gcloud` means: use the owner's gcloud login
  // instead of a key file); it is on this list so `connector.remove gcp` clears
  // it and the D11 vault-key rule knows it.
  gcp: ["gcp.credentials_json_path", "gcp.project_id", "gcp.region", "gcp.auth_source"],
  iac: ["iac.enabled"],
  grafana: ["grafana.url", "grafana.api_token"],
  sentry: ["sentry.auth_token", "sentry.org_slug", "sentry.url"],
  newrelic: ["newrelic.api_key", "newrelic.account_id"],
  datadog: ["datadog.api_key", "datadog.app_key", "datadog.site"],
  snyk: ["snyk.token"],
  bitrise: ["bitrise.token"],
  codemagic: ["codemagic.token"],
  testflight: ["testflight.issuer_id", "testflight.key_id", "testflight.private_key"],
  firebase: ["firebase.service_account_json", "firebase.app_ids"],
  sonarqube: ["sonarqube.token", "sonarqube.url", "sonarqube.organization"],
  semgrep: ["semgrep.token", "semgrep.deployment_slug"],
  wiz: ["wiz.client_id", "wiz.client_secret", "wiz.api_url", "wiz.auth_url"],
  gitguardian: ["gitguardian.api_key", "gitguardian.api_url"],
  okta: ["okta.org_url", "okta.token"],
  firehydrant: ["firehydrant.token"],
  launchdarkly: ["launchdarkly.token", "launchdarkly.base_url", "launchdarkly.project_key"],
  flagsmith: ["flagsmith.token", "flagsmith.api_base"],
  // Unleash is self-hosted: the instance URL is required (no default), beside the admin or personal
  // access token. Split is SaaS only (api.split.io): its Admin API key alone.
  unleash: ["unleash.api_url", "unleash.token"],
  split: ["split.api_key"],
  argocd: ["argocd.url", "argocd.token"],
  flux: ["flux.api_url", "flux.token"],
  dbt: ["dbt.token", "dbt.api_base", "dbt.account_id"],
  metabase: ["metabase.url", "metabase.api_key"],
  superset: ["superset.url", "superset.username", "superset.password"],
  databricks: ["databricks.host", "databricks.token"],
  mlflow: ["mlflow.host", "mlflow.token"],
  vercel: ["vercel.token", "vercel.team_id"],
  netlify: ["netlify.token"],
  stripe: ["stripe.api_key"],
  mercury: ["mercury.token"],
  readwise: ["readwise.token"],
  raindrop: ["raindrop.token"],
  intercom: ["intercom.token"],
  zendesk: ["zendesk.url", "zendesk.email", "zendesk.api_token"],
  lever: ["lever.api_key"],
  greenhouse: ["greenhouse.api_key"],
  pipedrive: ["pipedrive.token"],
  stackoverflow: ["stackoverflow.token", "stackoverflow.team"],
  zotero: ["zotero.api_key", "zotero.library"],
  // Mendeley (Elsevier) reference manager. Uses the OAuth2 authorization-code
  // flow (api.mendeley.com); the access/refresh token bundle is stored under
  // the single `mendeley.oauth` vault key, mirroring the other OAuth connectors.
  mendeley: ["mendeley.oauth"],
  dependencytrack: ["dependencytrack.base_url", "dependencytrack.api_key"],
  elasticsearch: ["elasticsearch.url", "elasticsearch.api_key"],
  airflow: ["airflow.base_url", "airflow.username", "airflow.password"],
  prefect: ["prefect.api_url", "prefect.api_key"],
  dagster: ["dagster.base_url", "dagster.api_token"],
  ramp: ["ramp.client_id", "ramp.client_secret"],
  vantage: [
    "vantage.api_token",
    "vantage.cost_report_token",
    "vantage.workspace_token",
    "vantage.group_by",
  ],
  // OpenCost and Kubecost run in the owner's own cluster: the URL is the one required key. `token` (an
  // ingress that wants a bearer token), `cluster` (a label for the series scope) and `aggregate`
  // (`namespace` or `controller`) are optional.
  opencost: ["opencost.url", "opencost.token", "opencost.cluster", "opencost.aggregate"],
  kubecost: ["kubecost.url", "kubecost.token", "kubecost.cluster", "kubecost.aggregate"],
  // CloudZero (connectors 0.33.0, tools only): the API key, and an optional test key that runs the
  // view, budget and insight requests in CloudZero's isolated test mode.
  cloudzero: ["cloudzero.api_key", "cloudzero.test_key"],
  zoom: ["zoom.oauth"],
  hubspot: ["hubspot.oauth"],
  miro: ["miro.oauth"],
  canva: ["canva.oauth"],
  figma: ["figma.oauth", "figma.team_id"],
  salesforce: ["salesforce.oauth"],
  // BigQuery (Tier-3 no-row-data warehouse) reuses the existing GCP credentials —
  // `gcp.credentials_json_path` + `gcp.project_id` — via the gcloud CLI. It has no
  // BigQuery-specific vault secret, so its own key list is intentionally empty.
  bigquery: [],
  // Athena (Tier-3 no-row-data warehouse) reuses the existing AWS credentials —
  // `aws.access_key_id` + `aws.secret_access_key` + `aws.default_region`/`aws.profile`
  // — via the aws CLI. It has no Athena-specific vault secret, so its own key list
  // is intentionally empty.
  athena: [],
  // CloudWatch (Tier-3 no-row-data logging) reuses the existing AWS credentials —
  // `aws.access_key_id` + `aws.secret_access_key` + `aws.default_region`/`aws.profile`
  // — via the aws CLI. It has no CloudWatch-specific vault secret, so its own key
  // list is intentionally empty.
  cloudwatch: [],
  // SageMaker (Tier-3 no-row-data ML registry) reuses the existing AWS credentials —
  // `aws.access_key_id` + `aws.secret_access_key` + `aws.default_region`/`aws.profile`
  // — via the aws CLI. It has no SageMaker-specific vault secret, so its own key
  // list is intentionally empty.
  sagemaker: [],
  // Cloud Logging (Tier-3 no-row-data logging) reuses the existing GCP credentials —
  // `gcp.credentials_json_path` + `gcp.project_id` — via the gcloud CLI. It has no
  // Cloud-Logging-specific vault secret, so its own key list is intentionally empty.
  cloud_logging: [],
  // Vertex AI (Tier-3 no-row-data ML model registry) reuses the existing GCP
  // credentials — `gcp.credentials_json_path` + `gcp.project_id` — via the gcloud
  // CLI. Region is an OPTIONAL non-secret `gcp.region` config key (default
  // us-central1), NOT a Vertex-AI-specific secret, so its own key list is empty.
  vertex_ai: [],
  // Great Expectations (Tier-3 no-row-data) has NO network and NO live
  // credential — it reads GX validation-result JSON artefacts from a configured
  // local directory. `great_expectations.results_dir` is a non-secret PATH, not
  // a credential, but it is listed here so it is a known/allowed vault key
  // (D11), is cleared on connector removal, and gates the sync/spawn when unset.
  great_expectations: ["great_expectations.results_dir"],
  imap: [
    "imap.host",
    "imap.port",
    "imap.username",
    "imap.password",
    "imap.mailbox",
    "imap.smtp_host",
    "imap.smtp_port",
    "imap.smtp_username",
    "imap.smtp_password",
  ],
  // Fastmail JMAP: a secret API token + an optional non-secret base URL
  // (listed so it is a known/allowed vault key (D11) and is cleared on removal).
  fastmail: ["fastmail.api_token", "fastmail.base_url"],
  // ProtonMail Bridge: Bridge-generated IMAP/SMTP credentials. Host/port default
  // to the Bridge loopback listener (127.0.0.1:1143 / :1025); SMTP is optional.
  protonmail: [
    "protonmail.username",
    "protonmail.password",
    "protonmail.imap_host",
    "protonmail.imap_port",
    "protonmail.mailbox",
    "protonmail.smtp_host",
    "protonmail.smtp_port",
    "protonmail.smtp_username",
    "protonmail.smtp_password",
  ],
  // Local DB Schema Indexing: a single non-secret PATH to the local DB-tool
  // scripts dir (listed so it is a known/allowed vault key (D11) + cleared on
  // removal + gates the sync/spawn when unset). No live credential.
  localdb: ["localdb.scripts_dir"],
  // Storybook: a single non-secret PATH to the local Storybook output dir
  // (containing index.json / stories.json). No live credential.
  storybook: ["storybook.dir"],
  // Local data profiling: a single non-secret PATH to the dir holding local data
  // files (.parquet/.csv/.jsonl/.json) to schema-profile. No live credential.
  dataprofile: ["dataprofile.dir"],
  // Snowflake (Tier-3 no-row-data warehouse). Uses OAuth token or key-pair JWT
  // for auth against the Snowflake SQL REST API. Indexes schema/table metadata
  // (column names + tags, row-count estimates) only — NEVER row data.
  snowflake: [
    "snowflake.account",
    "snowflake.oauth_token",
    "snowflake.key_pair_jwt",
    // Phase 8 S4b: the key pair `snowflake_usage` signs its own JWT with (never the MCP connector's).
    "snowflake.user",
    "snowflake.private_key",
  ],
  // Tableau (Tier-3 no-row-data BI). Uses a Personal Access Token (PAT name +
  // secret) against the Tableau REST API. Indexes dashboards/views as metadata
  // only — NEVER row data or underlying cell values.
  tableau: ["tableau.url", "tableau.pat_name", "tableau.pat_secret"],
  // Looker (Tier-3 no-row-data BI). Uses OAuth2 client-credentials
  // (client_id + client_secret) against the Looker API 4.0. Indexes dashboards
  // and LookML views as metadata only — NEVER row data or underlying cell values.
  // LookML view sql_table_name fields are normalized via normalizeDataModelKey
  // to produce cross-connector lineage edges (Looker→dbt).
  looker: ["looker.base_url", "looker.client_id", "looker.client_secret"],
  // Power BI (Tier-3 no-row-data BI). Uses Azure AD client-credentials
  // (tenant_id + client_id + client_secret) against the Power BI REST API.
  // Indexes reports/dashboards as metadata only — NEVER row data or cell values.
  // Dataset table names are normalized via normalizeDataModelKey to produce
  // cross-connector lineage edges (Power BI → data warehouse).
  powerbi: ["powerbi.tenant_id", "powerbi.client_id", "powerbi.client_secret"],
  // Monte Carlo (Tier-3 data-quality observability). Uses an API key pair
  // (api_id + api_token) against the Monte Carlo GraphQL API at the fixed static
  // host api.getmontecarlo.com. Indexes data-quality incidents as
  // data_quality_test items with monitoredDataModelKeys lineage edges.
  montecarlo: ["montecarlo.api_id", "montecarlo.api_token"],
  // Bigeye (Tier-3 data-quality observability). Uses an API key (Bearer token)
  // against a per-tenant Bigeye instance (base_url + api_key). Indexes
  // data-quality issues as data_quality_test items with monitoredDataModelKeys
  // lineage edges. base_url is per-tenant (like Looker/Tableau).
  bigeye: ["bigeye.base_url", "bigeye.api_key"],
  // Workday HR. OAuth2 authorization-code flow against the tenant-specific
  // /ccx/oauth2/<tenant>/token endpoint; only the token bundle is vaulted.
  // Tenant host/name + client id/secret are env vars (see config.ts).
  workday: ["workday.oauth"],
  // Apple iCloud Mail + iCloud Calendar. The single app-specific password
  // (generated under Apple ID → Sign-In & Security → App-Specific Passwords)
  // authenticates IMAP + SMTP + CalDAV. Endpoints are fixed constants.
  // `apple.mailbox` + the `apple.cal_*` keys are OPTIONAL non-secret config keys
  // (mailbox default INBOX; calendar window/selection defaults in apple-caldav-fetch.ts);
  // listed so they are known/allowed vault keys (D11) and are cleared on connector removal.
  apple: [
    "apple.icloud_email",
    "apple.icloud_app_password",
    "apple.mailbox",
    "apple.cal_window_past_days",
    "apple.cal_window_future_days",
    "apple.cal_max_instances",
    "apple.cal_include_calendars",
    "apple.cal_exclude_calendars",
  ],
} as const satisfies {
  readonly [K in ConnectorServiceId]: readonly string[];
};

/** One way to satisfy a group: a single key, or several that only work together. */
export type TeamSecretAlternative = string | readonly string[];

/**
 * Alternative-auth groups for the I19 team-secret presence check (`team-tool-invoke.ts`). A connector
 * listed here accepts ANY ONE of the keys in each group in place of requiring them all — mirroring what
 * the connector spawner actually consumes. Snowflake authenticates with `account` plus EITHER an OAuth
 * token OR a key-pair JWT, never both (see `phase3AddSnowflakeMcp`), so requiring all three keys would
 * make every real Snowflake team entry fail closed with `team_secret_missing`. Keys NOT in any group
 * stay individually required (AND). All keys remain in `CONNECTOR_VAULT_SECRET_KEYS` (D11 + redaction).
 */
export const TEAM_SECRET_ANYOF_GROUPS: Partial<
  Record<ConnectorServiceId, readonly (readonly TeamSecretAlternative[])[]>
> = {
  snowflake: [["snowflake.oauth_token", "snowflake.key_pair_jwt"]],
  // Phase 6 Slice 9 W1 — the bearer token is the team-shareable auth secret for the GitOps/ML write
  // connectors (the endpoint url/host stays AND-required alongside it). Enrolling marks the token as
  // the credential a team entry must carry for the I19 team-write path.
  // The API token pair, or the older user name and app password (a mixed pair starts nothing).
  bitbucket: [
    [
      ["bitbucket.email", "bitbucket.api_token"],
      ["bitbucket.username", "bitbucket.app_password"],
    ],
  ],
  argocd: [["argocd.token"]],
  flux: [["flux.token"]],
  mlflow: [["mlflow.token"]],
};

/**
 * Keys of `CONNECTOR_VAULT_SECRET_KEYS` that a credential never NEEDS: absent means the default
 * (github.com). They stay in the manifest so `connector remove` clears them and the vault-key rule
 * knows them, but they are not required for a team entry (I19 presence check) and do not by
 * themselves make a connector "configured". A team entry may carry its own `github.api_base`; it
 * cannot set github.com (the validator refuses that), so absent is the only way to say github.com.
 */
export const OPTIONAL_SECRET_KEYS: Partial<Record<ConnectorServiceId, readonly string[]>> = {
  github: ["github.api_base"],
  // Only the server's address makes Prometheus "configured": many run without a sign-in.
  prometheus: [
    "prometheus.token",
    "prometheus.username",
    "prometheus.password",
    "prometheus.alertmanager_url",
    "prometheus.alertmanager_token",
    "prometheus.alertmanager_username",
    "prometheus.alertmanager_password",
  ],
  // Only the token makes Vantage "configured"; the report, workspace and grouping keys select what to read.
  vantage: ["vantage.cost_report_token", "vantage.workspace_token", "vantage.group_by"],
  // Only the URL makes OpenCost or Kubecost "configured".
  opencost: ["opencost.token", "opencost.cluster", "opencost.aggregate"],
  kubecost: ["kubecost.token", "kubecost.cluster", "kubecost.aggregate"],
  // Only the API key makes CloudZero "configured"; the test key selects its test mode.
  cloudzero: ["cloudzero.test_key"],
  // The MCP connector needs the account plus a token; the key pair is `snowflake_usage`'s (Phase 8 S4b).
  snowflake: ["snowflake.user", "snowflake.private_key"],
  // Absent means `us` (Phase 8 S5a-4b).
  flexera: ["flexera.region"],
  // Only the API key makes GitGuardian "configured"; an absent URL means the SaaS API (US region).
  gitguardian: ["gitguardian.api_url"],
};

/** The manifest keys a credential for `service` must hold: the full list minus the optional keys. */
export function requiredSecretKeysFor(service: string): readonly string[] | undefined {
  if (!Object.hasOwn(CONNECTOR_VAULT_SECRET_KEYS, service)) return undefined;
  const all = (CONNECTOR_VAULT_SECRET_KEYS as Record<string, readonly string[]>)[service];
  const optional: readonly string[] = Object.hasOwn(OPTIONAL_SECRET_KEYS, service)
    ? ((OPTIONAL_SECRET_KEYS as Record<string, readonly string[]>)[service] ?? [])
    : [];
  return all?.filter((k) => !optional.includes(k));
}

export async function clearConnectorVaultSecretKeys(
  vault: NimbusVault,
  id: ConnectorServiceId,
): Promise<string[]> {
  const keys = CONNECTOR_VAULT_SECRET_KEYS[id];
  await Promise.all(keys.map((k) => vault.delete(k)));
  return [...keys];
}

/**
 * Phase 8 S4b: removing `snowflake_usage` deletes the key pair it signs with, and the account too unless the MCP
 * `snowflake` connector still holds a token (it shares the account). Its own manifest list is empty (a companion), so
 * without this its keys would stay and boot would register it again.
 */
export async function clearSnowflakeUsageVaultKeys(vault: NimbusVault): Promise<string[]> {
  const removed = ["snowflake.user", "snowflake.private_key"];
  await Promise.all(removed.map((k) => vault.delete(k)));
  const tokens = await Promise.all(
    ["snowflake.oauth_token", "snowflake.key_pair_jwt"].map((k) => vault.get(k)),
  );
  if (!tokens.some((t) => t !== null && t.trim() !== "")) {
    await vault.delete("snowflake.account");
    removed.push("snowflake.account");
  }
  return removed;
}

/**
 * Keys that a TEAM entry may leave out, beside the manifest's own optional ones: the connector starts
 * without them and uses the service's default, or a sign-in has another complete form. A key belongs
 * here only when leaving it out can never make the tool use the owner's OWN sign-in or programs (I19): an
 * AWS entry without a profile still needs its access key, a Google one its key file, a Proton Mail one its
 * server, because the default is the Bridge on the owner's own computer.
 * `connector-secrets-manifest.team.test.ts` starts every connector without each required key to keep this true.
 */
const TEAM_OPTIONAL: Partial<Record<ConnectorServiceId, readonly string[]>> = {
  gitlab: ["gitlab.api_base"],
  jira: ["jira.cloud_id"],
  pagerduty: ["pagerduty.from_email"],
  kubernetes: ["kubernetes.context"],
  aws: ["aws.profile"],
  gcp: ["gcp.project_id", "gcp.region", "gcp.auth_source"],
  sentry: ["sentry.url"],
  newrelic: ["newrelic.account_id"],
  datadog: ["datadog.site"],
  sonarqube: ["sonarqube.url", "sonarqube.organization"],
  semgrep: ["semgrep.deployment_slug"],
  wiz: ["wiz.api_url", "wiz.auth_url"],
  launchdarkly: ["launchdarkly.base_url", "launchdarkly.project_key"],
  flagsmith: ["flagsmith.api_base"],
  dbt: ["dbt.api_base", "dbt.account_id"],
  vercel: ["vercel.team_id"],
  imap: [
    "imap.port",
    "imap.mailbox",
    "imap.smtp_host",
    "imap.smtp_port",
    "imap.smtp_username",
    "imap.smtp_password",
  ],
  fastmail: ["fastmail.base_url"],
  protonmail: [
    "protonmail.imap_port",
    "protonmail.mailbox",
    "protonmail.smtp_host",
    "protonmail.smtp_port",
    "protonmail.smtp_username",
    "protonmail.smtp_password",
  ],
};

/** The keys a team entry for `service` must hold (I19): without one of them its tools do not run. */
export function teamRequiredSecretKeysFor(service: string): readonly string[] | undefined {
  const optional: readonly string[] = Object.hasOwn(TEAM_OPTIONAL, service)
    ? (TEAM_OPTIONAL[service as ConnectorServiceId] ?? [])
    : [];
  return requiredSecretKeysFor(service)?.filter((key) => !optional.includes(key));
}
