import { existsSync } from "node:fs";

import type { ExtensionManifest } from "../../extensions/manifest.ts";
import { BUSINESS_FIRST_PARTY_MANIFESTS } from "./business-manifests.ts";
import { CLOUD_FIRST_PARTY_MANIFESTS } from "./cloud-manifests.ts";
import { DATA_FIRST_PARTY_MANIFESTS } from "./data-manifests.ts";
import { FINOPS_FIRST_PARTY_MANIFESTS } from "./finops-manifests.ts";
import { FLAG_FIRST_PARTY_MANIFESTS } from "./flag-manifests.ts";
import { MAIL_FIRST_PARTY_MANIFESTS } from "./mail-manifests.ts";
import { baseManifest } from "./manifest-builder.ts";
import { SECURITY_FIRST_PARTY_MANIFESTS } from "./security-manifests.ts";
import {
  isValidRuntimeEntry,
  warnDroppedEntries,
  withoutTrailingDot,
} from "./stored-network-entries.ts";

export {
  manifestRefusals,
  networkEntryFromUrl,
  siteUrlWithScheme,
  storedUrlHosts,
  warnRegionRefused,
} from "./stored-network-entries.ts";

const DEFAULT_DENY: ExtensionManifest["permissions"] = {
  network: [],
  filesystem: { read: [], write: [] },
};

export const FIRST_PARTY_MANIFESTS: Record<string, ExtensionManifest> = {
  filesystem: baseManifest("com.nimbus.filesystem", DEFAULT_DENY),

  github: baseManifest("com.nimbus.github", {
    network: ["api.github.com", "uploads.github.com", "raw.githubusercontent.com"],
    filesystem: { read: [], write: [] },
  }),
  github_actions: baseManifest("com.nimbus.github-actions", {
    network: ["api.github.com"],
    filesystem: { read: [], write: [] },
  }),
  gitlab: baseManifest("com.nimbus.gitlab", {
    network: ["gitlab.com"],
    filesystem: { read: [], write: [] },
  }),
  bitbucket: baseManifest("com.nimbus.bitbucket", {
    network: ["api.bitbucket.org", "bitbucket.org"],
    filesystem: { read: [], write: [] },
  }),

  slack: baseManifest("com.nimbus.slack", {
    network: ["slack.com", "api.slack.com", "wss-primary.slack.com", "wss-backup.slack.com"],
    filesystem: { read: [], write: [] },
  }),
  discord: baseManifest("com.nimbus.discord", {
    network: ["discord.com", "gateway.discord.gg", "cdn.discordapp.com"],
    filesystem: { read: [], write: [] },
  }),

  linear: baseManifest("com.nimbus.linear", {
    network: ["api.linear.app"],
    filesystem: { read: [], write: [] },
  }),
  jira: baseManifest("com.nimbus.jira", {
    network: ["api.atlassian.com"],
    filesystem: { read: [], write: [] },
  }),
  notion: baseManifest("com.nimbus.notion", {
    network: ["api.notion.com"],
    filesystem: { read: [], write: [] },
  }),
  confluence: baseManifest("com.nimbus.confluence", {
    network: ["api.atlassian.com"],
    filesystem: { read: [], write: [] },
  }),

  google_drive: baseManifest("com.nimbus.google-drive", {
    network: ["www.googleapis.com", "oauth2.googleapis.com", "accounts.google.com"],
    filesystem: { read: [], write: [] },
  }),
  gmail: baseManifest("com.nimbus.gmail", {
    network: ["www.googleapis.com", "gmail.googleapis.com", "oauth2.googleapis.com"],
    filesystem: { read: [], write: [] },
  }),
  google_photos: baseManifest("com.nimbus.google-photos", {
    network: ["www.googleapis.com", "photoslibrary.googleapis.com", "oauth2.googleapis.com"],
    filesystem: { read: [], write: [] },
  }),
  google_meet: baseManifest("com.nimbus.google-meet", {
    network: ["www.googleapis.com", "meet.googleapis.com", "oauth2.googleapis.com"],
    filesystem: { read: [], write: [] },
  }),
  // Handed a ready access token by the gateway, so it names only the Calendar API host (no token host).
  google_calendar: baseManifest("com.nimbus.google-calendar", {
    network: ["www.googleapis.com"],
    filesystem: { read: [], write: [] },
  }),

  onedrive: baseManifest("com.nimbus.onedrive", {
    network: ["graph.microsoft.com", "login.microsoftonline.com"],
    filesystem: { read: [], write: [] },
  }),
  outlook: baseManifest("com.nimbus.outlook", {
    network: ["graph.microsoft.com", "login.microsoftonline.com"],
    filesystem: { read: [], write: [] },
  }),
  teams: baseManifest("com.nimbus.teams", {
    network: ["graph.microsoft.com", "login.microsoftonline.com"],
    filesystem: { read: [], write: [] },
  }),

  jenkins: baseManifest("com.nimbus.jenkins", {
    network: [],
    filesystem: { read: [], write: [] },
  }),
  circleci: baseManifest("com.nimbus.circleci", {
    network: ["circleci.com", "api.circleci.com"],
    filesystem: { read: [], write: [] },
  }),
  pagerduty: baseManifest("com.nimbus.pagerduty", {
    network: ["api.pagerduty.com", "events.pagerduty.com"],
    filesystem: { read: [], write: [] },
  }),

  ...CLOUD_FIRST_PARTY_MANIFESTS,
  iac: baseManifest("com.nimbus.iac", DEFAULT_DENY),

  grafana: baseManifest("com.nimbus.grafana", {
    network: [],
    filesystem: { read: [], write: [] },
  }),
  sentry: baseManifest("com.nimbus.sentry", {
    network: ["sentry.io"],
    filesystem: { read: [], write: [] },
  }),
  newrelic: baseManifest("com.nimbus.newrelic", {
    network: ["api.newrelic.com", "api.eu.newrelic.com"],
    filesystem: { read: [], write: [] },
  }),
  datadog: baseManifest("com.nimbus.datadog", {
    network: ["api.datadoghq.com"],
    filesystem: { read: [], write: [] },
  }),

  snyk: baseManifest("com.nimbus.snyk", {
    network: ["api.snyk.io"],
    filesystem: { read: [], write: [] },
  }),

  bitrise: baseManifest("com.nimbus.bitrise", {
    network: ["api.bitrise.io"],
    filesystem: { read: [], write: [] },
  }),

  codemagic: baseManifest("com.nimbus.codemagic", {
    network: ["api.codemagic.io"],
    filesystem: { read: [], write: [] },
  }),

  testflight: baseManifest("com.nimbus.testflight", {
    network: ["api.appstoreconnect.apple.com"],
    filesystem: { read: [], write: [] },
  }),

  firebase: baseManifest("com.nimbus.firebase", {
    network: ["firebaseappdistribution.googleapis.com", "oauth2.googleapis.com"],
    filesystem: { read: [], write: [] },
  }),

  sonarqube: baseManifest("com.nimbus.sonarqube", {
    network: ["sonarcloud.io"],
    filesystem: { read: [], write: [] },
  }),

  ...SECURITY_FIRST_PARTY_MANIFESTS,
  ...FLAG_FIRST_PARTY_MANIFESTS,

  argocd: baseManifest("com.nimbus.argocd", {
    network: [],
    filesystem: { read: [], write: [] },
  }),

  flux: baseManifest("com.nimbus.flux", {
    network: [],
    filesystem: { read: [], write: [] },
  }),

  ...FINOPS_FIRST_PARTY_MANIFESTS,
  ...DATA_FIRST_PARTY_MANIFESTS,

  vercel: baseManifest("com.nimbus.vercel", {
    network: ["api.vercel.com"],
    filesystem: { read: [], write: [] },
  }),

  netlify: baseManifest("com.nimbus.netlify", {
    network: ["api.netlify.com"],
    filesystem: { read: [], write: [] },
  }),

  ...BUSINESS_FIRST_PARTY_MANIFESTS,

  mendeley: baseManifest("com.nimbus.mendeley", {
    network: ["api.mendeley.com"],
    filesystem: { read: [], write: [] },
  }),

  dependencytrack: baseManifest("com.nimbus.dependencytrack", {
    network: [],
    filesystem: { read: [], write: [] },
  }),

  elasticsearch: baseManifest("com.nimbus.elasticsearch", {
    network: [],
    filesystem: { read: [], write: [] },
  }),

  airflow: baseManifest("com.nimbus.airflow", {
    network: [],
    filesystem: { read: [], write: [] },
  }),

  prefect: baseManifest("com.nimbus.prefect", {
    network: [],
    filesystem: { read: [], write: [] },
  }),

  dagster: baseManifest("com.nimbus.dagster", {
    network: [],
    filesystem: { read: [], write: [] },
  }),

  ramp: baseManifest("com.nimbus.ramp", {
    network: ["api.ramp.com"],
    filesystem: { read: [], write: [] },
  }),

  kubernetes: baseManifest("com.nimbus.kubernetes", {
    network: [],
    filesystem: { read: [], write: [] },
  }),

  zoom: baseManifest("com.nimbus.zoom", {
    network: ["api.zoom.us", "zoom.us"],
    filesystem: { read: [], write: [] },
  }),

  hubspot: baseManifest("com.nimbus.hubspot", {
    network: ["api.hubapi.com"],
    filesystem: { read: [], write: [] },
  }),

  miro: baseManifest("com.nimbus.miro", {
    network: ["api.miro.com"],
    filesystem: { read: [], write: [] },
  }),

  canva: baseManifest("com.nimbus.canva", {
    network: ["api.canva.com"],
    filesystem: { read: [], write: [] },
  }),

  figma: baseManifest("com.nimbus.figma", {
    network: ["api.figma.com"],
    filesystem: { read: [], write: [] },
  }),

  salesforce: baseManifest("com.nimbus.salesforce", {
    // The per-tenant instance host (e.g. acme.my.salesforce.com) is discovered
    // at OAuth time and added to this manifest at spawn via
    // manifestWithExtraNetworkHosts. login.salesforce.com is the fixed
    // authorize/token host base.
    network: ["login.salesforce.com"],
    filesystem: { read: [], write: [] },
  }),

  // The static base stays read-nothing, write-nothing. `startObsidianMcp` (connector-spawns/obsidian.ts)
  // adds the configured roots to filesystem.read at spawn, and, only while the owner's Obsidian
  // opt-in approved the daily-note append, the vaults `obsidianWriteGrantPaths` keeps to
  // filesystem.write (I15, Phase 9.7 B4b).
  obsidian: baseManifest("com.nimbus.obsidian", {
    network: [],
    filesystem: { read: [], write: [] },
  }),

  // Great Expectations (Tier-3, no-row-data). NO network and NO live credential —
  // reads GX validation-result JSON artefacts from a configured local directory.
  // The results dir is added to filesystem.read at spawn time, mirroring obsidian's
  // per-path manifest extension; the static base has empty read/write.
  great_expectations: baseManifest("com.nimbus.great-expectations", {
    network: [],
    filesystem: { read: [], write: [] },
  }),

  ...MAIL_FIRST_PARTY_MANIFESTS,

  // Local DB Schema Indexing (Tier-5 local). No network; reads saved `.sql`
  // files from the configured scripts dir, which is added to filesystem.read at
  // spawn time by phase3AddLocaldbMcp (mirroring Great Expectations / Obsidian).
  localdb: baseManifest("com.nimbus.localdb", {
    network: [],
    filesystem: { read: [], write: [] },
  }),

  // Storybook (Tier-5 local). No network; reads the local Storybook manifest
  // from the configured output dir, which is added to filesystem.read at spawn
  // time by phase3AddStorybookMcp (mirroring Great Expectations / localdb).
  storybook: baseManifest("com.nimbus.storybook", {
    network: [],
    filesystem: { read: [], write: [] },
  }),

  // Local data profiling (Tier-5 local, no-row-data). No network; reads local
  // data-file SCHEMAS (parquet footer / csv header / jsonl-json keys) from the
  // configured dir, added to filesystem.read at spawn by phase3AddDataprofileMcp.
  dataprofile: baseManifest("com.nimbus.dataprofile", {
    network: [],
    filesystem: { read: [], write: [] },
  }),
};

/** `service.*` on both AWS DNS suffixes, for each service. */
function awsWildcards(...services: string[]): string[] {
  return services.flatMap((s) => [`${s}.*.amazonaws.com`, `${s}.*.amazonaws.com.cn`]);
}

/**
 * Hosts a first-party tool calls that no exact list can name: a redirect to a per-tenant host, or a
 * region chosen per call. Keyed like {@link FIRST_PARTY_MANIFESTS} (`github_actions`, `vertex_ai`).
 * Only the Linux runner reads them; macOS and Windows ignore the field and need none of it, since
 * neither limits hosts and every connector here declares a 443 host. `*.blob.core.windows.net` covers every Azure storage account, not only
 * GitHub's: the owner accepted that.
 */
export const FIRST_PARTY_WILDCARD_HOSTS: Readonly<Record<string, readonly string[]>> = {
  github_actions: ["*.blob.core.windows.net"],
  onedrive: ["*.sharepoint.com"],
  gcp: ["*-run.googleapis.com"],
  vertex_ai: ["*-aiplatform.googleapis.com"],
  apple: ["p*-caldav.icloud.com"],
  aws: awsWildcards("ecs", "lambda", "ec2", "sts"),
  athena: awsWildcards("athena", "sts"),
  cloudwatch: awsWildcards("logs", "sts"),
  sagemaker: awsWildcards("api.sagemaker", "sts"),
  // The iac connector's Terraform children (D2): the services a typical AWS configuration calls,
  // and the Azure and GCP endpoints that carry a per-account or per-service label. Selected by the
  // clouds the owner granted (`iacWildcardHosts`). UNVERIFIED completeness: no credentialed plan was
  // run; a host missing here is refused on Linux and the owner adds it with `--net`.
  iac_aws: [
    ...awsWildcards(
      "ec2",
      "sts",
      "kms",
      "logs",
      "rds",
      "sns",
      "sqs",
      "ssm",
      "ecs",
      "ecr",
      "eks",
      "lambda",
      "dynamodb",
      "autoscaling",
      "elasticloadbalancing",
      "secretsmanager",
      "apigateway",
      "events",
      "cloudwatch",
      "monitoring",
    ),
    "*.s3.amazonaws.com",
  ],
  iac_azure: ["*.blob.core.windows.net", "*.vault.azure.net"],
  iac_gcp: ["*.googleapis.com"],
};

/** The wildcard patterns of the iac Terraform children for the clouds the owner granted. */
export function iacWildcardHosts(clouds: readonly string[]): string[] {
  const out: string[] = [];
  for (const c of clouds) out.push(...(FIRST_PARTY_WILDCARD_HOSTS[`iac_${c}`] ?? []));
  return [...new Set(out)];
}

/**
 * Where a connector's CLI really lives, when that is outside what every sandbox binds. Microsoft's
 * Linux package puts `az` at `/usr/bin/az`, a script over `/opt/az/bin/python3`, so the connector got
 * exit 127 from every `az`. Added only where it exists, since binding a missing path refuses the
 * whole spawn, and only on Linux, the only system whose package installs it there.
 */
const INSTALLED_CLI_TREES: Readonly<Record<string, readonly string[]>> = {
  azure: ["/opt/az"],
};

export function withInstalledCliTrees(
  manifest: ExtensionManifest,
  serviceId: string,
  exists: (path: string) => boolean = existsSync,
  platform: NodeJS.Platform = process.platform,
): ExtensionManifest {
  const trees = platform === "linux" ? (INSTALLED_CLI_TREES[serviceId] ?? []).filter(exists) : [];
  if (trees.length === 0) return manifest;
  const { filesystem } = manifest.permissions;
  return {
    ...manifest,
    permissions: {
      ...manifest.permissions,
      filesystem: { ...filesystem, read: [...filesystem.read, ...trees] },
    },
  };
}

export function manifestForFirstParty(
  serviceId: string,
  extraWildcardKeys: readonly string[] = [],
): ExtensionManifest {
  const known = FIRST_PARTY_MANIFESTS[serviceId];
  const own = FIRST_PARTY_WILDCARD_HOSTS[serviceId];
  const extra = extraWildcardKeys.flatMap((k) => FIRST_PARTY_WILDCARD_HOSTS[k] ?? []);
  const wildcards =
    own === undefined && extra.length === 0 ? undefined : [...(own ?? []), ...extra];
  // The only place `firstPartyPolicy` and `firstPartyWildcardHosts` are set, including for the
  // default-deny fallback: this code wrote the manifest, so its entries get the first-party address
  // rules, and only this table can name a wildcard.
  return {
    ...withInstalledCliTrees(
      known ?? baseManifest(`com.nimbus.${serviceId}`, DEFAULT_DENY),
      serviceId,
    ),
    firstPartyPolicy: true,
    ...(wildcards === undefined ? {} : { firstPartyWildcardHosts: [...wildcards] }),
  };
}

/**
 * `ownerConfigured` names the entries of `extraNetworkHosts` the owner typed: a host taken from a
 * value the owner stored for this connector. A default written in code, a host derived from a
 * region, or one a vendor returned is NOT owner-configured, even when it passes through here. The
 * argument is required so every call site has to decide.
 *
 * The one door for a run-time entry into a first-party policy, so the check lives here. These
 * manifests skip `validateAndNormalizePermissions`, so a `"` or a newline in a stored value would
 * otherwise reach the consent prompt, the audit label and the Linux forwarder's host list. `new URL`
 * does not stop this: it keeps a `"` in a hostname. `darwin.ts` writes only a validated port into
 * the SBPL profile, so a host can no longer inject there. A bad entry is dropped, from the
 * label too, and reported by service and count. Never by value: it came from the Vault.
 */
export function manifestWithExtraNetworkHosts(
  serviceId: string,
  extraNetworkHosts: readonly string[],
  opts: {
    readonly ownerConfigured: readonly string[];
    readonly onDropped?: (fields: { readonly serviceId: string; readonly dropped: number }) => void;
  },
): ExtensionManifest {
  const base = manifestForFirstParty(serviceId);
  if (extraNetworkHosts.length === 0) return base;
  const normalized = extraNetworkHosts
    .map((h) => withoutTrailingDot(h.toLowerCase().trim()))
    .filter((h) => h !== "");
  const valid = normalized.filter(isValidRuntimeEntry);
  if (valid.length !== normalized.length) {
    (opts.onDropped ?? warnDroppedEntries)({
      serviceId,
      dropped: normalized.length - valid.length,
    });
  }
  const existing = new Set(base.permissions.network);
  const merged = [...base.permissions.network];
  for (const host of valid) {
    if (existing.has(host)) continue;
    existing.add(host);
    merged.push(host);
  }
  const extras = new Set(valid);
  const owned = [
    ...new Set(
      opts.ownerConfigured
        .map((h) => withoutTrailingDot(h.toLowerCase().trim()))
        .filter((h) => extras.has(h)),
    ),
  ];
  return {
    ...base,
    ...(owned.length === 0 ? {} : { ownerConfiguredNetwork: owned }),
    permissions: {
      network: merged,
      filesystem: {
        read: [...base.permissions.filesystem.read],
        write: [...base.permissions.filesystem.write],
      },
    },
  };
}
