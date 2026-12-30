import { parseAzureRepoName } from "../util/azure-repo-name.ts";

export type DoraProvider =
  "github" | "gitlab" | "bitbucket" | "azure_devops" | "jenkins" | "circleci";

export type ParsedDoraRepoUrn = {
  readonly provider: DoraProvider;
  readonly providerId: string;
};

export type ServiceConfig = {
  readonly serviceId: string;
  readonly repos: readonly ParsedDoraRepoUrn[];
  readonly pagerdutyServices: readonly string[];
  readonly deployWorkflowPattern: RegExp;
  readonly incidentWindowMinutes: number;
  readonly excludePrLabels: readonly string[];
  readonly deployEnvironments: readonly string[];
  readonly severityP1Aliases: readonly string[];
  /** JSM Operations alert tags bound to this service (case-insensitive match, Phase 10 IC2). */
  readonly jsmAlertTags: readonly string[];
  /** What monitoring alerts call this service in their label, besides its id (case-insensitive match). */
  readonly alertServices: readonly string[];
  /** CloudWatch alarms bound to this service: names, `*` for any run of characters (case-sensitive). */
  readonly cloudwatchAlarms: readonly string[];
  /** Sentry project slugs bound to this service (exact match). */
  readonly sentryProjects: readonly string[];
  /** Warehouse data-model globs bound to this service (`*` only, lower-cased). */
  readonly dataModels: readonly string[];
  /** Service ids this service directly depends on (IC4's cascade reads it; IC2 only stores it). */
  readonly dependsOn: readonly string[];
  /**
   * Chat search terms for this service's incident records (Phase 10 IC3). When non-empty they REPLACE the
   * derived terms (service id, Sentry slugs, repo basenames) entirely.
   */
  readonly chatAliases: readonly string[];
  /**
   * Argo CD application names bound to this service (Phase 10 IC5a). The remediation proposals roll one of
   * them back; nothing else reads the key. Exact names, at most `MAX_BINDING_ENTRIES`.
   */
  readonly argocdApps: readonly string[];
  /**
   * Feature-flag bindings (Phase 7 slice 14). Only `nimbus cost why` reads them, and only the LaunchDarkly
   * ones produce a flag list; the other three services parse so a config is not rejected (owner ruling D8).
   */
  readonly featureFlags: readonly FeatureFlagBinding[];
  /**
   * The Backstage entity this service is, when its name there differs (Phase 8 S1c), normalized to
   * `kind:namespace/name`; null matches by name. Only the service view reads it.
   */
  readonly catalogRef: string | null;
};

export type FeatureFlagService = "launchdarkly" | "unleash" | "split" | "flagsmith" | "statsig";
export interface FeatureFlagBinding {
  readonly service: FeatureFlagService;
  /** The project (workspace for Split; for Statsig the kind, `gate` or `dynamic_config`). */
  readonly project: string;
  /** One flag key, or null for every flag of the project. */
  readonly flag: string | null;
}

/** The binding fields, empty, for a literal to spread. */
export const NO_INCIDENT_BINDINGS: Pick<
  ServiceConfig,
  | "jsmAlertTags"
  | "alertServices"
  | "cloudwatchAlarms"
  | "sentryProjects"
  | "dataModels"
  | "dependsOn"
  | "chatAliases"
  | "argocdApps"
  | "featureFlags"
  | "catalogRef"
> = Object.freeze({
  jsmAlertTags: [],
  alertServices: [],
  cloudwatchAlarms: [],
  sentryProjects: [],
  dataModels: [],
  dependsOn: [],
  chatAliases: [],
  argocdApps: [],
  featureFlags: [],
  catalogRef: null,
});

export const DEFAULT_DEPLOY_WORKFLOW_PATTERN = "^[Dd]eploy";
export const DEFAULT_INCIDENT_WINDOW_MINUTES = 60;
export const DEFAULT_EXCLUDE_PR_LABELS: readonly string[] = ["revert"];
export const DEFAULT_DEPLOY_ENVIRONMENTS: readonly string[] = ["prod"];

const DEPLOY_ENV_NAME_PATTERN = /^[a-z0-9][a-z0-9._-]*$/;
export function isValidDeployEnvironmentName(name: string): boolean {
  return DEPLOY_ENV_NAME_PATTERN.test(name);
}

const KNOWN_PROVIDERS: readonly DoraProvider[] = [
  "github",
  "gitlab",
  "bitbucket",
  "azure_devops",
  "jenkins",
  "circleci",
];

function azureProviderId(raw: string, providerId: string): string {
  const name = parseAzureRepoName(providerId);
  if (name === null) {
    throw new Error(
      `invalid URN '${raw}': an Azure repository is written azure_devops:<organization>/<project>/<repository>`,
    );
  }
  return name;
}

export function parseDoraRepoUrn(raw: string): ParsedDoraRepoUrn {
  const colon = raw.indexOf(":");
  if (colon <= 0) {
    throw new Error(`invalid URN '${raw}': missing 'provider:id' separator`);
  }
  const provider = raw.slice(0, colon);
  const providerId = raw.slice(colon + 1);
  if (!(KNOWN_PROVIDERS as readonly string[]).includes(provider)) {
    throw new Error(
      `unknown provider '${provider}' in URN '${raw}'. Known: ${KNOWN_PROVIDERS.join(", ")}`,
    );
  }
  if (providerId.length === 0) {
    throw new Error(`invalid URN '${raw}': empty provider-specific id`);
  }
  return provider === "azure_devops"
    ? { provider, providerId: azureProviderId(raw, providerId) }
    : { provider: provider as DoraProvider, providerId };
}

export function providerServiceColumns(provider: DoraProvider): {
  prServices: readonly string[];
  ciServices: readonly string[];
} {
  switch (provider) {
    case "github":
      // Azure Pipelines builds code on GitHub too.
      return { prServices: ["github"], ciServices: ["github_actions", "azure_devops"] };
    case "gitlab":
      return { prServices: ["gitlab"], ciServices: ["gitlab"] };
    case "bitbucket":
      return { prServices: ["bitbucket"], ciServices: ["bitbucket"] };
    case "azure_devops":
      return { prServices: ["azure_devops"], ciServices: ["azure_devops"] };
    case "jenkins":
      return { prServices: [], ciServices: ["jenkins"] };
    case "circleci":
      return { prServices: [], ciServices: ["circleci"] };
  }
}

const FORGE_BY_SERVICE: ReadonlyMap<string, DoraProvider> = new Map([
  ["github", "github"],
  ["github_actions", "github"],
  ["gitlab", "gitlab"],
  ["bitbucket", "bitbucket"],
]);

/**
 * The host of the repository a row names; undefined for a service that says nothing about it (Vercel). A build of
 * Azure Pipelines may be of code on GitHub: that name has two parts, one in Azure Repos has three.
 */
export function forgeOf(service: string, repo: unknown): DoraProvider | undefined {
  if (service !== "azure_devops") return FORGE_BY_SERVICE.get(service);
  const parts = typeof repo === "string" ? repo.split("/").length : 0;
  return parts === 2 ? "github" : "azure_devops";
}

/** Whether a row's repository is the configured one. A pipeline keeps the spelling it was made with. */
export function isSameRepo(service: string, repo: unknown, providerId: string): boolean {
  if (repo === providerId) return true;
  return (
    service === "azure_devops" &&
    typeof repo === "string" &&
    repo.toLowerCase() === providerId.toLowerCase()
  );
}

export function distinctCiServiceColumns(repos: readonly ParsedDoraRepoUrn[]): string[] {
  const out = new Set<string>();
  for (const r of repos) {
    for (const s of providerServiceColumns(r.provider).ciServices) out.add(s);
  }
  return Array.from(out);
}

export function distinctPrServiceColumns(repos: readonly ParsedDoraRepoUrn[]): string[] {
  const out = new Set<string>();
  for (const r of repos) {
    for (const s of providerServiceColumns(r.provider).prServices) out.add(s);
  }
  return Array.from(out);
}
