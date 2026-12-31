import type { Database } from "bun:sqlite";
import { azureRepoNote } from "../agents/_lib/azure-gaps.ts";
import { computeDoraMetrics, type DoraMetricValue } from "../metrics/dora.ts";
import type { ServiceConfig } from "../metrics/dora-config.ts";
import { codeUnitCompare } from "../util/code-unit-compare.ts";
import { gatherIncidents } from "./statuspage-model/incidents.ts";
import { gatherOnCall } from "./statuspage-model/on-call.ts";
import { norm } from "./statuspage-model/public-text.ts";
import type {
  ServiceFilter,
  StatuspageDoraCell,
  StatuspageModel,
  StatuspageOptions,
} from "./statuspage-model/types.ts";

export {
  STATUSPAGE_MAX_INCIDENTS,
  STATUSPAGE_STALE_MS,
  STATUSPAGE_TITLE_MAX,
} from "./statuspage-model/incidents.ts";
export { STATUSPAGE_MAX_NEXT_SHIFTS } from "./statuspage-model/on-call.ts";
export { scrubPublicText } from "./statuspage-model/public-text.ts";
export type {
  StatuspageDoraCell,
  StatuspageDoraRow,
  StatuspageIncident,
  StatuspageIncidentKind,
  StatuspageIncidentsStatus,
  StatuspageModel,
  StatuspageOnCallSource,
  StatuspageOptions,
  StatuspageShift,
  StatuspageSource,
} from "./statuspage-model/types.ts";

/**
 * The model behind `nimbus statuspage draft` (Phase 17, Wave 4): what a PUBLISHABLE status page says,
 * built from the local index only. Pure over the database and the already-loaded service configs: no
 * network, no connector, no model, no write.
 *
 * The page is meant to leave the machine (the owner publishes it), so this model is where the leak rules
 * are enforced, once, before any renderer sees a value: an e-mail address never appears anywhere (a person
 * is a display name, in the on-call section only), an incident carries its short id, status, severity,
 * service and open time and NOTHING else unless the owner asked for it (`titles`, `links`), an incident's
 * assignees and description are never read into it, and a repository is never named (a DORA row is keyed
 * by the configured service id).
 */

export const STATUSPAGE_DORA_WINDOW_DAYS = 30;
export const STATUSPAGE_MAX_SERVICES = 50;

function selectConfigs(
  all: ReadonlyMap<string, ServiceConfig>,
  requested: readonly string[],
): { chosen: ServiceConfig[]; unknown: string[] } {
  const list = [...all.values()].sort((a, b) => codeUnitCompare(a.serviceId, b.serviceId));
  if (requested.length === 0) return { chosen: list, unknown: [] };
  const chosen = new Map<string, ServiceConfig>();
  const unknown: string[] = [];
  for (const term of requested) {
    const hit = list.find((c) => norm(c.serviceId) === norm(term));
    if (hit === undefined) unknown.push(term);
    else chosen.set(hit.serviceId, hit);
  }
  return { chosen: [...chosen.values()], unknown };
}

function cell(m: DoraMetricValue): StatuspageDoraCell {
  return { value: m.value, unit: m.unit, sample: m.sample, gap: m.gap };
}

/**
 * That a number misses something, without the note's own words: they name repositories and projects, which this page
 * never does. Code on GitHub is left out: that Azure DevOps might build it too is no news for the public.
 */
function incomplete(db: Database, cfg: ServiceConfig): string[] {
  const azure = cfg.repos.filter((repo) => repo.provider === "azure_devops");
  const told: string[] = [];
  const prs = azureRepoNote(db, azure, { pullRequests: true, builds: false }) !== null;
  const builds = azureRepoNote(db, azure, { pullRequests: false, builds: true }) !== null;
  if (builds) {
    told.push(
      `The deployment numbers of "${cfg.serviceId}" may be incomplete: not all of its builds could be read.`,
    );
  }
  const missing = [...(prs ? ["pull requests"] : []), ...(builds ? ["builds"] : [])];
  if (missing.length > 0) {
    told.push(
      `The lead time of "${cfg.serviceId}" may be incomplete: not all of its ${missing.join(" and ")} could be read.`,
    );
  }
  return told;
}

function gatherDora(
  db: Database,
  opts: StatuspageOptions,
  chosen: readonly ServiceConfig[],
  gaps: string[],
): StatuspageModel["dora"] {
  const windowDays = STATUSPAGE_DORA_WINDOW_DAYS;
  if (opts.configError === true) return { status: "config_error", windowDays, rows: [] };
  if (chosen.length === 0) return { status: "no_services", windowDays, rows: [] };
  const rows = chosen.slice(0, STATUSPAGE_MAX_SERVICES).map((cfg) => {
    const r = computeDoraMetrics(db, cfg, opts.nowMs, windowDays * 86_400_000);
    gaps.push(...incomplete(db, cfg));
    return {
      service: cfg.serviceId,
      deployment_frequency: cell(r.metrics.deployment_frequency),
      lead_time_for_changes: cell(r.metrics.lead_time_for_changes),
      change_failure_rate: cell(r.metrics.change_failure_rate),
      mttr: cell(r.metrics.mttr),
    };
  });
  return { status: "ok", windowDays, rows };
}

/** The gaps that come from the service configuration itself, before anything is read. */
function pushConfigGaps(gaps: string[], opts: StatuspageOptions, unknown: readonly string[]): void {
  for (const u of unknown)
    gaps.push(`Service "${u}" is not configured, so it is not on this page.`);
  if (opts.configError === true) {
    gaps.push(
      "The service configuration in nimbus.toml could not be read, so no services are listed.",
    );
  } else if (opts.serviceConfigs.size === 0) {
    gaps.push(
      "No services are configured ([metrics.dora.<id>] or [ci.service.<id>] in nimbus.toml).",
    );
  }
}

export function buildStatuspageModel(db: Database, opts: StatuspageOptions): StatuspageModel {
  const gaps: string[] = [];
  const requested = opts.services ?? [];
  const { chosen, unknown } = selectConfigs(opts.serviceConfigs, requested);
  pushConfigGaps(gaps, opts, unknown);
  const scoped = requested.length > 0;
  const filter: ServiceFilter | null = scoped
    ? {
        pd: new Set(chosen.flatMap((c) => [...c.pagerdutyServices])),
        tags: new Set(chosen.flatMap((c) => c.jsmAlertTags.map(norm))),
      }
    : null;
  const incidents = gatherIncidents(db, opts, filter, gaps);
  if (chosen.length > STATUSPAGE_MAX_SERVICES) {
    gaps.push(`Only the first ${String(STATUSPAGE_MAX_SERVICES)} services are scored.`);
  }
  const onCall = gatherOnCall(db, opts, chosen, scoped, gaps);
  if (onCall.status === "no_data") gaps.push("No on-call shifts are indexed.");
  if (onCall.sources.some((s) => s.stale)) {
    gaps.push("On-call data is more than an hour old; the shift may have changed.");
  }
  return {
    generatedAtMs: opts.nowMs,
    generatedAt: new Date(opts.nowMs).toISOString(),
    options: {
      services: chosen.map((c) => c.serviceId),
      titles: opts.titles === true,
      links: opts.links === true,
    },
    incidents,
    onCall,
    dora: gatherDora(db, opts, chosen, gaps),
    gaps,
  };
}
