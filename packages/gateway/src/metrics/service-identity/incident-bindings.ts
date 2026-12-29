/**
 * Which service an incident-shaped item belongs to through its own binding keys: an alert's tags,
 * its service label, a CloudWatch alarm's name, a Sentry project, a data model.
 */

import { alarmNameLabel } from "../../connectors/monitoring/cloudwatch-alarms.ts";
import { MONITORING_SERVICES } from "../../connectors/monitoring/monitoring-services.ts";
import type { ServiceConfig } from "../dora-config.ts";
import { matchesStarGlob } from "../star-glob.ts";
import type {
  AmbiguousBindingWarner,
  AmbiguousBindingWarning,
  ServiceIdentityItem,
} from "./types.ts";

export function stringField(meta: Record<string, unknown>, key: string): string | undefined {
  const v = meta[key];
  return typeof v === "string" && v.trim() !== "" ? v : undefined;
}

/**
 * Phase 10 IC2: items bound by the incident-engine binding keys instead of a repo or a PagerDuty id.
 * Each rule is keyed on `(service, type)` so a stray `tags` or `project` key on an unrelated item (a Prefect
 * deployment carries `tags`) never binds, and `unknown` is the answer when nothing claims the item (the
 * graph populator then falls back to `metadata.service`, which these items do not carry).
 */
type IncidentBindingIndex = {
  /** lower-cased alert tag -> claimant configs, in config order (each config once). */
  readonly tags: ReadonlyMap<string, readonly ServiceConfig[]>;
  /** lower-cased service id or `alert_services` name -> claimant configs, in config order. */
  readonly alertServices: ReadonlyMap<string, readonly ServiceConfig[]>;
  readonly projects: ReadonlyMap<string, readonly ServiceConfig[]>;
  readonly configs: readonly ServiceConfig[];
};

function indexClaimants(
  configs: readonly ServiceConfig[],
  keysFor: (cfg: ServiceConfig) => readonly string[],
): Map<string, ServiceConfig[]> {
  const out = new Map<string, ServiceConfig[]>();
  for (const cfg of configs) {
    for (const key of new Set(keysFor(cfg))) {
      const claimants = out.get(key);
      if (claimants === undefined) out.set(key, [cfg]);
      else claimants.push(cfg);
    }
  }
  return out;
}

export function buildIncidentBindingIndex(
  configs: ReadonlyMap<string, ServiceConfig>,
): IncidentBindingIndex {
  const all = [...configs.values()];
  return {
    tags: indexClaimants(all, (cfg) => cfg.jsmAlertTags.map((t) => t.trim().toLowerCase())),
    alertServices: indexClaimants(all, (cfg) =>
      [cfg.serviceId, ...cfg.alertServices].map((name) => name.trim().toLowerCase()),
    ),
    projects: indexClaimants(all, (cfg) => cfg.sentryProjects),
    configs: all,
  };
}

function stringList(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
}

/** The claimants of an item through the binding keys, or null when the item is not of a bound kind. */
type BindingClaim =
  | {
      readonly kind: "exact";
      readonly bindingKind: AmbiguousBindingWarning["bindingKind"];
      readonly key: string;
      readonly claimants: readonly ServiceConfig[];
    }
  | {
      readonly kind: "glob";
      readonly claimants: readonly ServiceConfig[];
      readonly keys: readonly string[];
    }
  | null;

// lane-census: scope=alert service=jira
function alertTagClaim(index: IncidentBindingIndex, item: ServiceIdentityItem): BindingClaim {
  for (const tag of stringList(item.metadata["tags"])) {
    const key = tag.trim().toLowerCase();
    const claimants = index.tags.get(key);
    if (claimants !== undefined) {
      return { kind: "exact", bindingKind: "jsm_alert_tag", key, claimants };
    }
  }
  return null;
}

// lane-census: scope=alert service=prometheus,grafana,datadog
function alertServiceClaim(index: IncidentBindingIndex, item: ServiceIdentityItem): BindingClaim {
  const raw = item.metadata["alert_service"];
  const key = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  const claimants = index.alertServices.get(key);
  return claimants === undefined
    ? null
    : { kind: "exact", bindingKind: "alert_service", key, claimants };
}

// lane-census: scope=alert service=cloudwatch
function cloudwatchAlarmClaim(
  index: IncidentBindingIndex,
  item: ServiceIdentityItem,
): BindingClaim {
  const key = item.metadata["alert_name"];
  if (typeof key !== "string") return null;
  const claimants = index.configs.filter((cfg) =>
    cfg.cloudwatchAlarms.some((pattern) => matchesStarGlob(alarmNameLabel(pattern), key)),
  );
  return claimants.length === 0
    ? null
    : { kind: "exact", bindingKind: "cloudwatch_alarm", key, claimants };
}

// lane-census: scope=error_issue service=sentry
function sentryProjectClaim(index: IncidentBindingIndex, item: ServiceIdentityItem): BindingClaim {
  const raw = item.metadata["project"];
  const project = typeof raw === "string" ? raw : undefined;
  const claimants = project === undefined ? undefined : index.projects.get(project);
  return project === undefined || claimants === undefined
    ? null
    : { kind: "exact", bindingKind: "sentry_project", key: project, claimants };
}

// lane-census: scope=data_quality_test service=montecarlo,bigeye
function dataModelClaim(index: IncidentBindingIndex, item: ServiceIdentityItem): BindingClaim {
  const keys = stringList(item.metadata["monitoredDataModelKeys"]);
  const claimants = index.configs.filter((cfg) =>
    keys.some((k) => cfg.dataModels.some((g) => matchesStarGlob(g, k))),
  );
  return claimants.length === 0 ? null : { kind: "glob", claimants, keys };
}

export function isMonitoringAlert(item: ServiceIdentityItem): boolean {
  return item.type === "alert" && MONITORING_SERVICES.has(item.service);
}

export function incidentBindingClaim(
  index: IncidentBindingIndex,
  item: ServiceIdentityItem,
): BindingClaim {
  if (item.service === "jira" && item.type === "alert") return alertTagClaim(index, item);
  if (item.service === "cloudwatch" && item.type === "alert") {
    return cloudwatchAlarmClaim(index, item);
  }
  if (isMonitoringAlert(item)) return alertServiceClaim(index, item);
  if (item.service === "sentry" && item.type === "error_issue") {
    return sentryProjectClaim(index, item);
  }
  const isDataQuality = item.service === "montecarlo" || item.service === "bigeye";
  return isDataQuality && item.type === "data_quality_test" ? dataModelClaim(index, item) : null;
}

/**
 * Reports the ambiguity of a binding-key claim at most once per key for the resolver's lifetime. Tags and
 * slugs are exact keys, so their ambiguity is the claimant count; a glob overlap cannot be precomputed, so
 * it is judged per matched model key as items arrive.
 */
export function reportBindingAmbiguity(
  claim: NonNullable<BindingClaim>,
  index: IncidentBindingIndex,
  warned: Set<string>,
  onAmbiguousBinding: AmbiguousBindingWarner | undefined,
): void {
  if (onAmbiguousBinding === undefined) return;
  const report = (
    bindingKind: AmbiguousBindingWarning["bindingKind"],
    key: string,
    claimants: readonly ServiceConfig[],
  ): void => {
    const id = `${bindingKind}:${key}`;
    if (claimants.length < 2 || warned.has(id)) return;
    warned.add(id);
    onAmbiguousBinding({
      bindingKind,
      key,
      chosenServiceId: (claimants[0] as ServiceConfig).serviceId,
      candidateServiceIds: claimants.map((c) => c.serviceId),
    });
  };
  if (claim.kind === "exact") {
    report(claim.bindingKind, claim.key, claim.claimants);
    return;
  }
  for (const key of claim.keys) {
    const matching = index.configs.filter((cfg) =>
      cfg.dataModels.some((g) => matchesStarGlob(g, key)),
    );
    report("data_model_glob", key, matching);
  }
}
