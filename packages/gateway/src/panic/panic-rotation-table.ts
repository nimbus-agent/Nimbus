/**
 * Where the owner rotates each credential Nimbus holds (`nimbus panic` rotation list, spec § Rotation
 * list). Panic never rotates a provider credential itself; it lists it, with this page.
 *
 * A link appears only where it is the provider's own page for that credential. Every other entry says
 * exactly {@link GENERIC_ROTATE_AT}: a wrong link is worse than none (spec anti-goal). The test holds
 * every connector service and every OAuth provider to an entry, and every link to a provider host.
 */
import type { OAuthProvider } from "../auth/oauth-registry.ts";
import type { ConnectorServiceId } from "../connectors/connector-catalog.ts";

export interface RotationInfo {
  readonly credential: string;
  readonly rotateAt: string;
}

export const GENERIC_ROTATE_AT = "the provider's token or app settings";

/** The credential label of a service whose Vault keys are only local settings (a path, a flag). */
export const NO_CREDENTIAL = "none (local settings only)";

const NOTHING_TO_ROTATE = "nothing to rotate";

const GITHUB = "https://github.com/settings/tokens";
const GITLAB = "https://docs.gitlab.com/user/profile/personal_access_tokens/";
const SLACK = "https://api.slack.com/apps";
const GOOGLE_GRANTS = "https://myaccount.google.com/linkedapps?filters=3";
const GCP_KEYS = "https://docs.cloud.google.com/iam/docs/keys-create-delete";
const AWS_KEYS = "https://docs.aws.amazon.com/IAM/latest/UserGuide/id_credentials_access-keys.html";
const AZURE_SECRETS =
  "https://learn.microsoft.com/en-us/entra/identity-platform/howto-create-service-principal-portal";
const ATLASSIAN = "https://id.atlassian.com/manage-profile/security/api-tokens";
const LINEAR = "https://linear.app/settings/account/security";
const MONDAY = "https://developer.monday.com/api-reference/docs/authentication";
const AZURE_DEVOPS =
  "https://learn.microsoft.com/azure/devops/organizations/accounts/use-personal-access-tokens-to-authenticate";
const OPENAI_ADMIN = "https://platform.openai.com/settings/organization/admin-keys";
const ANTHROPIC_ADMIN = "https://platform.claude.com/docs/en/manage-claude/admin-api-keys";
const G = GENERIC_ROTATE_AT;

const row = (credential: string, rotateAt: string): RotationInfo => ({ credential, rotateAt });
const generic = (credential: string): RotationInfo => row(credential, G);
const local: RotationInfo = row(NO_CREDENTIAL, NOTHING_TO_ROTATE);

const PAT = "personal access token";
const API_KEY = "API key";
const API_TOKEN = "API token";
const TOKEN = "access token";
const OAUTH = "OAuth grant";
const CLIENT_SECRET = "OAuth client secret";
const PASSWORD = "username and password";
const GOOGLE_GRANT = row("Google OAuth grant", GOOGLE_GRANTS);
const MICROSOFT_GRANT = generic("Microsoft OAuth grant");
const AWS_SHARED = row("shared AWS access key", AWS_KEYS);
const GCP_SHARED = row("shared GCP service account key", GCP_KEYS);

const TABLE = {
  google_drive: GOOGLE_GRANT,
  gmail: GOOGLE_GRANT,
  google_photos: GOOGLE_GRANT,
  google_meet: GOOGLE_GRANT,
  google_calendar: GOOGLE_GRANT,
  onedrive: MICROSOFT_GRANT,
  outlook: MICROSOFT_GRANT,
  teams: row("bot app password (Azure app registration)", AZURE_SECRETS),
  slack: row("bot and app tokens", SLACK),
  github: row(PAT, GITHUB),
  github_actions: row(`shared GitHub ${PAT}`, GITHUB),
  github_billing: row(`shared GitHub ${PAT}`, GITHUB),
  github_security: row(`shared GitHub ${PAT}`, GITHUB),
  supply_chain: row(`shared GitHub ${PAT}`, GITHUB),
  openai_billing: row("admin API key", OPENAI_ADMIN),
  anthropic_billing: row("admin API key", ANTHROPIC_ADMIN),
  backstage: generic(TOKEN),
  statsig: generic(API_KEY),
  prometheus: generic("access token or password"),
  gitlab: row(PAT, GITLAB),
  gitlab_billing: row(`shared GitLab ${PAT}`, GITLAB),
  aws_billing: AWS_SHARED,
  aws_access: AWS_SHARED,
  guardduty: AWS_SHARED,
  securityhub: AWS_SHARED,
  azure_billing: row("shared Azure client secret", AZURE_SECRETS),
  gcp_billing: GCP_SHARED,
  bigquery_jobs: GCP_SHARED,
  snowflake_usage: generic("shared Snowflake key pair"),
  databricks_usage: generic("shared Databricks token"),
  cloudhealth: generic(API_KEY),
  flexera: generic("refresh token"),
  cloud_carbon_footprint: local,
  climatiq: generic(API_KEY),
  bitbucket: row("Atlassian API token", ATLASSIAN),
  bitbucket_billing: row("shared Atlassian API token", ATLASSIAN),
  jenkins_billing: generic("shared Jenkins API token"),
  linear: row(API_KEY, LINEAR),
  jira: row("Atlassian API token", ATLASSIAN),
  monday: row("monday.com personal API token", MONDAY),
  azure_devops: row("Azure DevOps personal access token", AZURE_DEVOPS),
  notion: generic(OAUTH),
  confluence: row("Atlassian API token", ATLASSIAN),
  discord: row("bot token", "https://discord.com/developers/applications"),
  jenkins: generic(API_TOKEN),
  circleci: row(API_TOKEN, "https://app.circleci.com/settings/user/tokens"),
  pagerduty: generic(API_TOKEN),
  kubernetes: generic("kubeconfig credentials"),
  aws: row("access key", AWS_KEYS),
  azure: row("client secret", AZURE_SECRETS),
  gcp: row("service account key", GCP_KEYS),
  iac: local,
  grafana: generic(API_TOKEN),
  sentry: generic("auth token"),
  newrelic: generic(API_KEY),
  datadog: generic("API and application keys"),
  snyk: generic(API_TOKEN),
  bitrise: generic(TOKEN),
  codemagic: generic(TOKEN),
  testflight: generic("App Store Connect API key"),
  firebase: row("service account key", GCP_KEYS),
  sonarqube: generic(TOKEN),
  semgrep: generic(API_TOKEN),
  wiz: generic("service account client secret"),
  gitguardian: generic(API_KEY),
  okta: generic("API token"),
  firehydrant: generic(API_KEY),
  launchdarkly: generic(TOKEN),
  flagsmith: generic(TOKEN),
  unleash: generic(TOKEN),
  split: generic("Admin API key"),
  argocd: generic(TOKEN),
  flux: generic(TOKEN),
  dbt: generic(API_TOKEN),
  metabase: generic(API_KEY),
  superset: generic(PASSWORD),
  databricks: generic(TOKEN),
  mlflow: generic(TOKEN),
  vercel: row(TOKEN, "https://vercel.com/account/tokens"),
  netlify: row(PAT, "https://app.netlify.com/user/applications"),
  stripe: row(API_KEY, "https://dashboard.stripe.com/apikeys"),
  mercury: generic(API_TOKEN),
  readwise: row(TOKEN, "https://readwise.io/access_token"),
  raindrop: generic(TOKEN),
  intercom: generic(TOKEN),
  zendesk: generic(API_TOKEN),
  lever: generic(API_KEY),
  greenhouse: generic(API_KEY),
  pipedrive: generic(API_TOKEN),
  stackoverflow: generic(TOKEN),
  zotero: row(API_KEY, "https://www.zotero.org/settings/keys"),
  mendeley: generic(OAUTH),
  dependencytrack: generic(API_KEY),
  elasticsearch: generic(API_KEY),
  airflow: generic(PASSWORD),
  prefect: generic(API_KEY),
  dagster: generic(API_TOKEN),
  ramp: generic(CLIENT_SECRET),
  vantage: generic(API_TOKEN),
  opencost: generic("ingress bearer token"),
  kubecost: generic("ingress bearer token"),
  cloudzero: generic(API_KEY),
  zoom: generic(OAUTH),
  hubspot: generic(OAUTH),
  miro: generic(OAUTH),
  canva: generic(OAUTH),
  figma: generic(OAUTH),
  salesforce: generic(OAUTH),
  bigquery: GCP_SHARED,
  athena: AWS_SHARED,
  cloudwatch: AWS_SHARED,
  sagemaker: AWS_SHARED,
  cloud_logging: GCP_SHARED,
  vertex_ai: GCP_SHARED,
  great_expectations: local,
  imap: generic("mail password"),
  fastmail: generic(API_TOKEN),
  protonmail: generic("Bridge password"),
  localdb: local,
  storybook: local,
  dataprofile: local,
  snowflake: generic("OAuth token or key pair"),
  tableau: generic(PAT),
  looker: generic(CLIENT_SECRET),
  powerbi: row("client secret", AZURE_SECRETS),
  montecarlo: generic(API_TOKEN),
  bigeye: generic(API_KEY),
  workday: generic(OAUTH),
  apple: row("app-specific password", "https://account.apple.com"),
} satisfies Record<ConnectorServiceId, RotationInfo>;

/** Keyed by connector service id (`CONNECTOR_VAULT_SECRET_KEYS`); the compiler holds it complete. */
export const ROTATION_TABLE: Readonly<Record<string, RotationInfo>> = TABLE;

/** Keyed by OAuth provider (`OAUTH_PROVIDERS`); the compiler holds it complete. */
export const OAUTH_ROTATION_TABLE: Readonly<Record<OAuthProvider, RotationInfo>> = {
  google: row(OAUTH, GOOGLE_GRANTS),
  microsoft: generic(OAUTH),
  slack: generic(OAUTH),
  notion: generic(OAUTH),
  zoom: generic(OAUTH),
  hubspot: generic(OAUTH),
  miro: generic(OAUTH),
  canva: generic(OAUTH),
  figma: generic(OAUTH),
  salesforce: generic(OAUTH),
  mendeley: generic(OAUTH),
  workday: generic(OAUTH),
};
