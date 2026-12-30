// What each built-in connector IS, in words a person choosing one can read: a product name, a
// category, and one sentence about the SERVICE (never about what Nimbus indexes from it).
//
// Presentation only, like `agent-catalog.ts` beside it. The record is keyed by the same id unions
// the connector catalog (minus the unbundled and retired ids) and the gateway-side syncables use, so a connector
// added to either fails the build until it is described here.

import type {
  ConnectorServiceId,
  UNBUNDLED_CONNECTOR_IDS,
} from "../connectors/connector-catalog.ts";
import type { GatewaySyncableServiceId } from "../connectors/gateway-syncable-ids.ts";
import type { RetiredConnectorId } from "../connectors/retired-connectors.ts";

export type ConnectorCategory =
  | "storage"
  | "email"
  | "calendar"
  | "chat"
  | "meetings"
  | "code"
  | "ci-cd"
  | "issues"
  | "docs"
  | "cloud"
  | "observability"
  | "security"
  | "feature-flags"
  | "gitops"
  | "data"
  | "ml"
  | "deploy"
  | "finance"
  | "support"
  | "sales"
  | "design"
  | "hr"
  | "reading"
  | "research"
  | "local";

/**
 * A connector the gateway bundles: every catalog id except the unbundled ones (each of those ships
 * as a signed extension and is listed as an installed extension, never as built in; a retired one
 * is not listed at all), plus the
 * gateway-side syncables.
 */
export type BuiltinConnectorId =
  | Exclude<ConnectorServiceId, (typeof UNBUNDLED_CONNECTOR_IDS)[number] | RetiredConnectorId>
  | GatewaySyncableServiceId;

export type ConnectorMeta = {
  readonly displayName: string;
  readonly category: ConnectorCategory;
  readonly description: string;
};

function m(displayName: string, category: ConnectorCategory, description: string): ConnectorMeta {
  return Object.freeze({ displayName, category, description });
}

export const CONNECTOR_CATALOG_META = Object.freeze({
  google_drive: m("Google Drive", "storage", "Google's cloud file storage and document service"),
  gmail: m("Gmail", "email", "Google's email service"),
  google_meet: m("Google Meet", "meetings", "Google's video meeting service"),
  google_calendar: m("Google Calendar", "calendar", "Google's calendar service"),
  onedrive: m("OneDrive", "storage", "Microsoft's cloud file storage service"),
  outlook: m("Outlook", "email", "Microsoft's email and calendar service"),
  teams: m("Microsoft Teams", "chat", "Microsoft's team chat and meeting service"),
  slack: m("Slack", "chat", "A team chat and messaging platform"),
  github: m("GitHub", "code", "A code hosting and collaboration platform built on Git"),
  github_actions: m(
    "GitHub Actions",
    "ci-cd",
    "GitHub's built-in workflow automation and CI service",
  ),
  openai_billing: m(
    "OpenAI costs",
    "cloud",
    "OpenAI's daily organization cost report, per project and model",
  ),
  anthropic_billing: m(
    "Anthropic costs",
    "cloud",
    "Anthropic's daily organization cost report, per workspace and model",
  ),
  statsig: m(
    "Statsig",
    "feature-flags",
    "Statsig feature gates, dynamic configs and experiments (read-only)",
  ),
  prometheus: m(
    "Prometheus",
    "observability",
    "Alerts from your Prometheus server, and from Alertmanager which of them are muted (read-only)",
  ),
  backstage: m(
    "Backstage",
    "code",
    "Your Backstage software catalog: components, systems and teams (read-only)",
  ),
  github_billing: m(
    "GitHub billing",
    "cloud",
    "GitHub's metered usage report for an organization (Actions, Packages, Copilot and more)",
  ),
  github_security: m(
    "GitHub security alerts",
    "security",
    "GitHub's own security alerts: Dependabot, code scanning and leaked secrets",
  ),
  supply_chain: m(
    "Supply chain",
    "security",
    "What changed since a release, who built its files, and where its npm and PyPI packages come from",
  ),
  gitlab: m("GitLab", "code", "A code hosting and DevOps platform built on Git"),
  gitlab_billing: m(
    "GitLab compute minutes",
    "cloud",
    "GitLab CI compute minutes per group and project, priced at the rate you configure",
  ),
  aws_billing: m(
    "AWS cost",
    "cloud",
    "AWS cost lines from a FOCUS Data Export you create in S3, per billing account and service",
  ),
  aws_access: m(
    "AWS access review",
    "cloud",
    "What AWS IAM grants in your account and when each permission was last used (read only)",
  ),
  guardduty: m(
    "Amazon GuardDuty",
    "security",
    "Threats GuardDuty found in your AWS accounts (read only; off until you switch it on)",
  ),
  securityhub: m(
    "AWS Security Hub",
    "security",
    "Failed checks and vulnerabilities in your AWS accounts (read only; off until you switch it on)",
  ),
  azure_billing: m(
    "Azure cost",
    "cloud",
    "Azure cost lines from a FOCUS Cost Management export in Blob Storage, per account and service",
  ),
  gcp_billing: m(
    "GCP cost",
    "cloud",
    "GCP cost lines from the Cloud Billing export to BigQuery, per project and service",
  ),
  climatiq: m(
    "Climatiq",
    "cloud",
    "Spend-based carbon estimates (kgCO2e) for your own cloud spend, closed months (never money)",
  ),
  cloud_carbon_footprint: m(
    "Cloud Carbon Footprint",
    "cloud",
    "Carbon (kgCO2e, kWh) per provider, service and day from your own Cloud Carbon Footprint",
  ),
  flexera: m(
    "Flexera One",
    "cloud",
    "Cloud cost lines from Flexera One, per provider, account and service",
  ),
  cloudhealth: m(
    "CloudHealth",
    "cloud",
    "AWS cost lines from your CloudHealth daily cost report, per account and service",
  ),
  databricks_usage: m(
    "Databricks usage attribution",
    "cloud",
    "Which dbt model, Airflow task, job, notebook or user used your Databricks DBUs (never money)",
  ),
  snowflake_usage: m(
    "Snowflake usage attribution",
    "cloud",
    "Which dbt model, Airflow task, query tag or user used your Snowflake credits (never money)",
  ),
  bigquery_jobs: m(
    "BigQuery query attribution",
    "cloud",
    "Which dbt model, Airflow task or user ran your BigQuery queries (TiB billed per job, never money)",
  ),
  bitbucket: m("Bitbucket", "code", "Atlassian's Git code hosting service"),
  bitbucket_billing: m(
    "Bitbucket Pipelines minutes",
    "cloud",
    "Bitbucket Pipelines build minutes per workspace and repository, priced at the rate you configure",
  ),
  linear: m("Linear", "issues", "An issue and project tracker for software teams"),
  jira: m("Jira", "issues", "Atlassian's issue and project tracker"),
  monday: m("monday.com", "issues", "Work boards, items and subitems"),
  azure_devops: m("Azure DevOps", "issues", "Microsoft's tickets, code and pipelines for teams"),
  notion: m("Notion", "docs", "A workspace for notes, documents and databases"),
  confluence: m("Confluence", "docs", "Atlassian's team wiki and documentation tool"),
  discord: m("Discord", "chat", "A chat platform for communities and teams"),
  jenkins: m("Jenkins", "ci-cd", "An open-source automation server for builds and pipelines"),
  jenkins_billing: m(
    "Jenkins build minutes",
    "cloud",
    "Jenkins build minutes per job and agent, priced at the rates you configure",
  ),
  circleci: m("CircleCI", "ci-cd", "A hosted continuous integration and delivery service"),
  pagerduty: m("PagerDuty", "observability", "An incident response and on-call alerting service"),
  kubernetes: m("Kubernetes", "cloud", "An open-source system for running containerised workloads"),
  aws: m("AWS", "cloud", "Amazon's cloud computing platform"),
  vantage: m("Vantage", "cloud", "A cloud cost management and reporting platform"),
  opencost: m("OpenCost", "cloud", "An open-source Kubernetes cost monitoring tool"),
  kubecost: m("Kubecost", "cloud", "A Kubernetes cost monitoring and allocation tool"),
  cloudzero: m("CloudZero", "cloud", "A cloud cost management and unit economics platform"),
  azure: m("Microsoft Azure", "cloud", "Microsoft's cloud computing platform"),
  gcp: m("Google Cloud", "cloud", "Google's cloud computing platform"),
  iac: m(
    "Infrastructure as Code",
    "cloud",
    "Terraform and similar tools that define infrastructure in files",
  ),
  grafana: m(
    "Grafana",
    "observability",
    "Dashboards, and the alerts Grafana evaluates itself (read-only)",
  ),
  sentry: m("Sentry", "observability", "An application error and performance monitoring service"),
  newrelic: m("New Relic", "observability", "An application performance monitoring platform"),
  datadog: m("Datadog", "observability", "Monitors, and the alerts they raise (read-only)"),
  snyk: m("Snyk", "security", "A scanner for vulnerabilities in code and dependencies"),
  bitrise: m("Bitrise", "ci-cd", "A CI/CD service for mobile apps"),
  codemagic: m("Codemagic", "ci-cd", "A CI/CD service for mobile apps"),
  testflight: m("TestFlight", "deploy", "Apple's beta testing service for iOS and macOS apps"),
  firebase: m("Firebase", "deploy", "Google's app development and hosting platform"),
  sonarqube: m("SonarQube", "security", "A code quality and security analysis tool"),
  semgrep: m("Semgrep", "security", "A static analysis tool that finds bugs and security issues"),
  wiz: m("Wiz", "security", "A cloud security platform that finds risks across cloud accounts"),
  gitguardian: m("GitGuardian", "security", "A service that finds secrets leaked in source code"),
  okta: m("Okta", "security", "A service that signs people in to their work apps"),
  firehydrant: m("FireHydrant", "security", "A service for running and reviewing incidents"),
  launchdarkly: m("LaunchDarkly", "feature-flags", "A feature flag and rollout management service"),
  flagsmith: m(
    "Flagsmith",
    "feature-flags",
    "An open-source feature flag and remote config service",
  ),
  unleash: m("Unleash", "feature-flags", "An open-source, self-hosted feature flag service"),
  split: m("Split", "feature-flags", "A feature flag and experimentation service"),
  argocd: m("Argo CD", "gitops", "A GitOps continuous delivery tool for Kubernetes"),
  flux: m("Flux", "gitops", "A GitOps toolkit that syncs Kubernetes clusters from Git"),
  dbt: m("dbt", "data", "A tool for transforming data in a warehouse with SQL models"),
  metabase: m("Metabase", "data", "An open-source business intelligence and dashboard tool"),
  superset: m("Apache Superset", "data", "An open-source data exploration and dashboard platform"),
  databricks: m("Databricks", "data", "A data and analytics platform built around Apache Spark"),
  mlflow: m("MLflow", "ml", "An open-source platform for tracking machine learning experiments"),
  vercel: m("Vercel", "deploy", "A hosting and deployment platform for web frontends"),
  netlify: m("Netlify", "deploy", "A hosting and deployment platform for web sites"),
  stripe: m("Stripe", "finance", "An online payment processing platform"),
  mercury: m("Mercury", "finance", "A banking service for startups"),
  raindrop: m("Raindrop.io", "reading", "A bookmark manager for saving web pages"),
  intercom: m("Intercom", "support", "A customer messaging and support platform"),
  zendesk: m("Zendesk", "support", "A customer support ticketing platform"),
  lever: m("Lever", "hr", "A recruiting and applicant tracking system"),
  greenhouse: m("Greenhouse", "hr", "A recruiting and applicant tracking system"),
  pipedrive: m("Pipedrive", "sales", "A sales pipeline and CRM tool"),
  stackoverflow: m("Stack Overflow", "research", "A question and answer site for programmers"),
  zotero: m("Zotero", "research", "A reference manager for research papers and sources"),
  mendeley: m("Mendeley", "research", "Elsevier's reference manager for research papers"),
  dependencytrack: m(
    "Dependency-Track",
    "security",
    "An open-source tracker of software component vulnerabilities",
  ),
  airflow: m("Apache Airflow", "data", "An open-source scheduler for data pipelines"),
  prefect: m("Prefect", "data", "A workflow orchestration platform for data pipelines"),
  dagster: m("Dagster", "data", "A data orchestration platform for building data pipelines"),
  ramp: m("Ramp", "finance", "A corporate card and spend management platform"),
  zoom: m("Zoom", "meetings", "A video meeting and webinar service"),
  hubspot: m("HubSpot", "sales", "A CRM and marketing platform"),
  miro: m("Miro", "design", "An online whiteboard for team collaboration"),
  canva: m("Canva", "design", "An online graphic design tool"),
  figma: m("Figma", "design", "A collaborative interface design tool"),
  salesforce: m("Salesforce", "sales", "A cloud CRM platform"),
  bigquery: m("BigQuery", "data", "Google Cloud's data warehouse"),
  athena: m("Amazon Athena", "data", "AWS's service for running SQL queries on data in S3"),
  cloudwatch: m("Amazon CloudWatch", "observability", "AWS's alarms and log groups (read-only)"),
  sagemaker: m(
    "Amazon SageMaker",
    "ml",
    "AWS's service for building and deploying machine learning models",
  ),
  cloud_logging: m(
    "Google Cloud Logging",
    "observability",
    "Google Cloud's log storage and search service",
  ),
  vertex_ai: m("Vertex AI", "ml", "Google Cloud's machine learning platform"),
  elasticsearch: m("Elasticsearch", "data", "A search and analytics engine"),
  great_expectations: m(
    "Great Expectations",
    "data",
    "An open-source framework for testing data quality",
  ),
  imap: m("IMAP Email", "email", "Any email account reachable over the standard IMAP protocol"),
  fastmail: m("Fastmail", "email", "A paid email, calendar and contacts service"),
  protonmail: m("Proton Mail", "email", "An end-to-end encrypted email service"),
  localdb: m("Local Database", "local", "A database file on this machine, such as SQLite"),
  storybook: m("Storybook", "design", "A workshop for building and documenting UI components"),
  dataprofile: m("Data Profile", "data", "A tool that profiles the contents and shape of datasets"),
  snowflake: m("Snowflake", "data", "A cloud data warehouse"),
  tableau: m("Tableau", "data", "A business intelligence and data visualisation platform"),
  looker: m("Looker", "data", "Google's business intelligence platform"),
  powerbi: m("Power BI", "data", "Microsoft's business intelligence and reporting platform"),
  montecarlo: m("Monte Carlo", "data", "A data observability platform"),
  bigeye: m("Bigeye", "data", "A data quality monitoring platform"),
  workday: m("Workday", "hr", "A cloud platform for HR and finance"),
  apple: m("Apple iCloud", "email", "Apple's iCloud Mail and Calendar services"),
  blame: m("Git Blame", "local", "Git blame history of code repositories on this machine"),
  filesystem: m("Local Files", "local", "Folders and files on this machine"),
  obsidian: m("Obsidian", "local", "A local Obsidian note vault on this machine"),
  openapi: m("OpenAPI Specs", "local", "OpenAPI specification files on this machine"),
  trivy: m(
    "Trivy",
    "security",
    "Vulnerability and misconfiguration findings from sandboxed Trivy scans of local repositories",
  ),
}) satisfies Readonly<Record<BuiltinConnectorId, ConnectorMeta>>;
