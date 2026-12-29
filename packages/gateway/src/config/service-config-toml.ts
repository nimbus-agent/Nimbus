import { existsSync, readFileSync } from "node:fs";
import {
  DEFAULT_DEPLOY_ENVIRONMENTS,
  DEFAULT_DEPLOY_WORKFLOW_PATTERN,
  DEFAULT_EXCLUDE_PR_LABELS,
  DEFAULT_INCIDENT_WINDOW_MINUTES,
  type FeatureFlagBinding,
  type FeatureFlagService,
  isValidDeployEnvironmentName,
  parseDoraRepoUrn,
  type ServiceConfig,
} from "../metrics/dora-config.ts";
import { normalizeCatalogRef } from "../servicecatalog/catalog-ref.ts";
import { assertLayersReadable, layeredConfigText } from "./layered-config.ts";
import {
  isTableHeader,
  parseIntDec,
  parseString,
  parseStringArray,
  splitKeyValue,
  stripComment,
} from "./toml-primitives.ts";

const DORA_TABLE_PREFIX = "[metrics.dora.";
const SERVICE_CONFIG_KNOWN_KEYS: ReadonlySet<string> = new Set([
  "repos",
  "pagerduty_services",
  "deploy_workflow_pattern",
  "incident_window_minutes",
  "exclude_pr_labels",
  "deploy_environments",
  "jsm_alert_tags",
  "alert_services",
  "cloudwatch_alarms",
  "sentry_projects",
  "data_models",
  "depends_on",
  "chat_aliases",
  "argocd_apps",
  "feature_flags",
  "catalog_ref",
]);

function materializeDeployWorkflowPattern(
  kv: Record<string, string>,
  blockLabel: string,
  serviceId: string,
): RegExp {
  const patternSrc =
    kv["deploy_workflow_pattern"] === undefined
      ? DEFAULT_DEPLOY_WORKFLOW_PATTERN
      : parseString(kv["deploy_workflow_pattern"]);
  try {
    return new RegExp(patternSrc);
  } catch (e) {
    throw new Error(
      `[${blockLabel}.${serviceId}].deploy_workflow_pattern is not a valid regex: ${
        e instanceof Error ? e.message : String(e)
      }`,
    );
  }
}

function materializeIncidentWindowMinutes(
  kv: Record<string, string>,
  blockLabel: string,
  serviceId: string,
): number {
  const windowRaw = kv["incident_window_minutes"];
  const windowMins =
    windowRaw === undefined ? DEFAULT_INCIDENT_WINDOW_MINUTES : parseIntDec(windowRaw);
  if (windowMins === undefined || windowMins < 1 || windowMins > 1440) {
    throw new Error(
      `[${blockLabel}.${serviceId}].incident_window_minutes must be 1..1440, got '${windowRaw}'`,
    );
  }
  return windowMins;
}

function materializeDeployEnvironments(
  kv: Record<string, string>,
  blockLabel: string,
  serviceId: string,
): string[] {
  const raw = kv["deploy_environments"];
  const deployEnvironments =
    raw === undefined ? Array.from(DEFAULT_DEPLOY_ENVIRONMENTS) : parseStringArray(raw);
  if (deployEnvironments.length === 0) {
    throw new Error(
      `[${blockLabel}.${serviceId}].deploy_environments must be a non-empty array of names`,
    );
  }
  for (const env of deployEnvironments) {
    if (!isValidDeployEnvironmentName(env)) {
      throw new Error(
        `[${blockLabel}.${serviceId}].deploy_environments entry '${env}' is invalid: ` +
          `must match /^[a-z0-9][a-z0-9._-]*$/`,
      );
    }
  }
  return deployEnvironments;
}

const MAX_BINDING_ENTRIES = 50;
/** As long as a label a monitoring alert keeps. */
const MAX_ALERT_SERVICE_CHARS = 200;
/** The longest name AWS accepts. */
const MAX_CLOUDWATCH_ALARM_CHARS = 255;
const MAX_JSM_TAG_CHARS = 128;
const MAX_DATA_MODEL_GLOB_CHARS = 200;
const MIN_CHAT_ALIAS_CHARS = 3;
const MAX_CHAT_ALIAS_CHARS = 64;
function hasControlCharacter(text: string): boolean {
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    if (cp < 0x20 || (cp >= 0x7f && cp <= 0x9f) || cp === 0x2028 || cp === 0x2029) return true;
  }
  return false;
}
const SENTRY_SLUG_PATTERN = /^[a-z0-9][a-z0-9_-]{0,99}$/;
const WHITESPACE_PATTERN = /\s/;
/** An Argo CD application name is a Kubernetes object name: lower-case alphanumerics, `-` and `.`. */
const ARGOCD_APP_PATTERN = /^[a-z0-9][a-z0-9.-]{0,252}$/;

const FLAG_SERVICES: ReadonlySet<string> = new Set([
  "statsig",
  "launchdarkly",
  "unleash",
  "split",
  "flagsmith",
]);
const FLAG_PART_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/** `<service>:<project>[:<flag>]`; the service is one of the four flag services. */
function parseFeatureFlagBinding(entry: string, label: string): FeatureFlagBinding {
  const parts = entry.split(":");
  const [service, project, flag] = parts;
  if (
    parts.length < 2 ||
    parts.length > 3 ||
    service === undefined ||
    !FLAG_SERVICES.has(service) ||
    project === undefined ||
    !FLAG_PART_PATTERN.test(project) ||
    (flag !== undefined && !FLAG_PART_PATTERN.test(flag))
  ) {
    throw new Error(
      `${label}.feature_flags entry '${entry}' must be <launchdarkly|unleash|split|flagsmith|statsig>:<project>[:<flag>], ` +
        `each part matching ${String(FLAG_PART_PATTERN)}`,
    );
  }
  // A Statsig Console key is one project, so its stored ids are gate:<id> / dynamic_config:<id>: the
  // binding's second part is that kind, or the binding could match no row (and say nothing).
  if (service === "statsig" && project !== "gate" && project !== "dynamic_config") {
    throw new Error(
      `${label}.feature_flags entry '${entry}': a Statsig binding is statsig:<gate|dynamic_config>[:<id>]`,
    );
  }
  return { service: service as FeatureFlagService, project, flag: flag ?? null };
}

/**
 * One binding list (`jsm_alert_tags`, `alert_services`, `cloudwatch_alarms`, `sentry_projects`, `data_models`,
 * `depends_on`): an array of non-empty trimmed strings, at most `MAX_BINDING_ENTRIES`, each entry checked by `checkEntry` (which
 * returns the stored form or throws a message). Absent means `[]`.
 */
function materializeBindingList(
  kv: Record<string, string>,
  key: string,
  label: string,
  checkEntry: (entry: string) => string,
): string[] {
  const raw = kv[key];
  if (raw === undefined) return [];
  const entries = parseStringArray(raw).map((e) => e.trim());
  if (entries.length > MAX_BINDING_ENTRIES) {
    throw new Error(`${label}.${key} has more than ${String(MAX_BINDING_ENTRIES)} entries`);
  }
  return entries.map((entry) => {
    if (entry === "") throw new Error(`${label}.${key} has an empty entry`);
    return checkEntry(entry);
  });
}

/**
 * The binding keys (Phase 10 IC2). They bind other systems' items to this service:
 * `jsm_alert_tags` (JSM Operations alert tags), `alert_services` (what monitoring alerts call it),
 * `cloudwatch_alarms` (names of CloudWatch alarms, `*` only),
 * `sentry_projects` (Sentry project slugs), `data_models`
 * (warehouse model globs, `*` only) and `depends_on` (a direct list of service ids this one depends on;
 * IC4's cascade reads it, IC2 only stores it). A dangling `depends_on` target is not an error here: the two
 * tables are merged later, and the merge warns.
 */
/** An entry check: as written, up to `max` characters. */
function notLongerThan(max: number, what: string): (entry: string) => string {
  return (entry) => {
    if (entry.length > max) {
      throw new Error(`${what} entry is longer than ${String(max)} characters`);
    }
    return entry;
  };
}

function refuseOnlyStars(pattern: string, what: string): void {
  if (!pattern.split("").some((c) => c !== "*")) {
    throw new Error(`${what} entry '${pattern}' must contain a non-'*' character`);
  }
}

/** `catalog_ref = "[kind:][namespace/]name"` (Phase 8 S1c), normalized; absent is null. */
function materializeCatalogRef(kv: Record<string, string>, label: string): string | null {
  const raw = kv["catalog_ref"];
  if (raw === undefined) return null;
  const ref = normalizeCatalogRef(parseString(raw));
  if (ref === null) throw new Error(`${label}.catalog_ref must be [kind:][namespace/]name`);
  return ref;
}

function materializeBindings(
  kv: Record<string, string>,
  blockLabel: string,
  serviceId: string,
): Pick<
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
> {
  const label = `[${blockLabel}.${serviceId}]`;
  return {
    catalogRef: materializeCatalogRef(kv, label),
    jsmAlertTags: materializeBindingList(
      kv,
      "jsm_alert_tags",
      label,
      notLongerThan(MAX_JSM_TAG_CHARS, `${label}.jsm_alert_tags`),
    ),
    alertServices: materializeBindingList(
      kv,
      "alert_services",
      label,
      notLongerThan(MAX_ALERT_SERVICE_CHARS, `${label}.alert_services`),
    ),
    cloudwatchAlarms: materializeBindingList(kv, "cloudwatch_alarms", label, (pattern) => {
      const what = `${label}.cloudwatch_alarms`;
      refuseOnlyStars(pattern, what);
      return notLongerThan(MAX_CLOUDWATCH_ALARM_CHARS, what)(pattern);
    }),
    sentryProjects: materializeBindingList(kv, "sentry_projects", label, (slug) => {
      if (!SENTRY_SLUG_PATTERN.test(slug)) {
        throw new Error(
          `${label}.sentry_projects entry '${slug}' is not a Sentry project slug: ` +
            `must match ${String(SENTRY_SLUG_PATTERN)}`,
        );
      }
      return slug;
    }),
    dataModels: materializeBindingList(kv, "data_models", label, (glob) => {
      if (glob.length > MAX_DATA_MODEL_GLOB_CHARS || WHITESPACE_PATTERN.test(glob)) {
        throw new Error(
          `${label}.data_models entry '${glob}' must be at most ` +
            `${String(MAX_DATA_MODEL_GLOB_CHARS)} characters with no whitespace`,
        );
      }
      refuseOnlyStars(glob, `${label}.data_models`);
      return glob.toLowerCase();
    }),
    dependsOn: materializeBindingList(kv, "depends_on", label, (dep) => {
      if (dep === serviceId)
        throw new Error(`${label}.depends_on must not name the service itself`);
      return dep;
    }),
    argocdApps: materializeBindingList(kv, "argocd_apps", label, (app) => {
      if (!ARGOCD_APP_PATTERN.test(app)) {
        throw new Error(
          `${label}.argocd_apps entry '${app}' is not an Argo CD application name: ` +
            `must match ${String(ARGOCD_APP_PATTERN)}`,
        );
      }
      return app;
    }),
    featureFlags: materializeBindingList(kv, "feature_flags", label, (entry) => entry).map(
      (entry) => parseFeatureFlagBinding(entry, label),
    ),
    chatAliases: materializeBindingList(kv, "chat_aliases", label, (alias) => {
      if (alias.length < MIN_CHAT_ALIAS_CHARS || alias.length > MAX_CHAT_ALIAS_CHARS) {
        throw new Error(
          `${label}.chat_aliases entry must be ${String(MIN_CHAT_ALIAS_CHARS)} to ${String(MAX_CHAT_ALIAS_CHARS)} characters`,
        );
      }
      if (hasControlCharacter(alias)) {
        throw new Error(
          `${label}.chat_aliases entry must not hold a control character or line break`,
        );
      }
      return alias;
    }),
  };
}

function materializeOneServiceConfig(
  serviceId: string,
  kv: Record<string, string>,
  blockLabel: string,
): ServiceConfig {
  const reposRaw = kv["repos"];
  if (reposRaw === undefined) {
    throw new Error(`[${blockLabel}.${serviceId}] missing required 'repos'`);
  }
  return {
    serviceId,
    repos: parseStringArray(reposRaw).map(parseDoraRepoUrn),
    pagerdutyServices:
      kv["pagerduty_services"] === undefined ? [] : parseStringArray(kv["pagerduty_services"]),
    deployWorkflowPattern: materializeDeployWorkflowPattern(kv, blockLabel, serviceId),
    incidentWindowMinutes: materializeIncidentWindowMinutes(kv, blockLabel, serviceId),
    excludePrLabels:
      kv["exclude_pr_labels"] === undefined
        ? Array.from(DEFAULT_EXCLUDE_PR_LABELS)
        : parseStringArray(kv["exclude_pr_labels"]),
    deployEnvironments: materializeDeployEnvironments(kv, blockLabel, serviceId),
    severityP1Aliases: [], // attached by loadNimbusServiceConfigsFromConfigDir
    ...materializeBindings(kv, blockLabel, serviceId),
  };
}

function materializeServiceConfigs(
  accum: Map<string, Record<string, string>>,
  blockLabel: string,
): Map<string, ServiceConfig> {
  const out: Map<string, ServiceConfig> = new Map();
  for (const [serviceId, kv] of accum.entries()) {
    out.set(serviceId, materializeOneServiceConfig(serviceId, kv, blockLabel));
  }
  return out;
}

/**
 * Resolves a `[<tablePrefix><id>]` table-header line to its `id`, registering an
 * (initially empty) bucket for it in `accum`. Returns `undefined` when `trimmed`
 * does not start with `tablePrefix` at all (a different section's header).
 *
 * Throws on an empty `id` (`[<tablePrefix>]`) — deliberately, for THIS module's two
 * callers (`[metrics.dora.*]` / `[ci.service.*]`), which is why `platform/assemble.ts`
 * wraps `loadNimbusServiceConfigsFromConfigDir` in a try/catch and degrades rather than
 * aborting startup. Exported (pure, already covered by this module's own tests) so
 * `nimbus-toml.ts`'s `[llm.local.<name>]` scan can reuse the same id-resolution logic
 * for its OWN table prefix; that caller has a stricter "never throw" contract (a throw
 * would be swallowed by `loadTomlSection`'s bare catch and silently revert the whole
 * `[llm]` section to defaults, including `enforce_air_gap`), so it wraps this call in
 * its own local try/catch and treats the throw as "skip this one malformed block"
 * rather than letting it propagate.
 */
export function resolveServiceTableId(
  trimmed: string,
  tablePrefix: string,
  blockLabel: string,
  accum: Map<string, Record<string, string>>,
): string | undefined {
  if (!trimmed.startsWith(tablePrefix)) return undefined;
  const id = trimmed.slice(tablePrefix.length, -1);
  if (id.length === 0) throw new Error(`empty service id in [${blockLabel}.<id>]`);
  if (!accum.has(id)) accum.set(id, {});
  return id;
}

function applyServiceConfigLine(
  trimmed: string,
  currentId: string,
  blockLabel: string,
  accum: Map<string, Record<string, string>>,
): void {
  const kv = splitKeyValue(trimmed);
  if (kv === undefined) return;
  if (!SERVICE_CONFIG_KNOWN_KEYS.has(kv.key)) {
    throw new Error(`unknown key '${kv.key}' in [${blockLabel}.${currentId}]`);
  }
  const bucket = accum.get(currentId);
  if (bucket !== undefined) {
    bucket[kv.key] = kv.valRaw;
  }
}

function accumulateServiceTables(
  raw: string,
  tablePrefix: string,
  blockLabel: string,
): Map<string, Record<string, string>> {
  const accum: Map<string, Record<string, string>> = new Map();
  let currentId: string | undefined;
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = stripComment(line).trim();
    if (trimmed === "") continue;
    if (isTableHeader(trimmed)) {
      currentId = resolveServiceTableId(trimmed, tablePrefix, blockLabel, accum);
      continue;
    }
    // An unclosed `[<prefix><id>` is not a header, so it would be skipped and its keys attached to
    // the previous table or dropped — silently losing the service. Reject it like any malformed
    // block (the service catalog relies on a throw, never a quietly shorter service list).
    if (trimmed.startsWith(tablePrefix)) {
      throw new Error(`[${blockLabel}.*]: unclosed table header: ${trimmed}`);
    }
    if (currentId !== undefined) {
      applyServiceConfigLine(trimmed, currentId, blockLabel, accum);
    }
  }
  return accum;
}

export function parseNimbusDoraToml(raw: string): Map<string, ServiceConfig> {
  return materializeServiceConfigs(
    accumulateServiceTables(raw, DORA_TABLE_PREFIX, "metrics.dora"),
    "metrics.dora",
  );
}

export function loadNimbusDoraFromPath(tomlPath: string): Map<string, ServiceConfig> {
  if (!existsSync(tomlPath)) return new Map();
  const raw = readFileSync(tomlPath, "utf8");
  return parseNimbusDoraToml(raw);
}

export function loadNimbusDoraFromConfigDir(configDir: string): Map<string, ServiceConfig> {
  assertLayersReadable(configDir);
  const raw = layeredConfigText(configDir);
  if (raw === null) return new Map();
  return parseNimbusDoraToml(raw);
}

const CI_SERVICE_TABLE_PREFIX = "[ci.service.";

export function parseNimbusCiServiceToml(raw: string): Map<string, ServiceConfig> {
  return materializeServiceConfigs(
    accumulateServiceTables(raw, CI_SERVICE_TABLE_PREFIX, "ci.service"),
    "ci.service",
  );
}
