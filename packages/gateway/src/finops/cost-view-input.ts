// Phase 7 (the Cost Pack): gathers what the cost views read - the stored cost lines, the adapted Vantage rows,
// freshness and the currencies in use - and applies the authoritative-source rule per provider.
//
// Confined by static rule D48 (no network, no connector, no model). Read only.
//
// Overlap rule (spec, Resolved 6): when `[cost] authoritative` names a source for a provider, only that source's
// lines are used for it. Otherwise, when raw lines (a FOCUS import or a direct source) exist for a provider in the
// range, its cost-platform rows (Vantage, CloudHealth, Flexera One; `AGGREGATOR_SOURCES`) are excluded, and with only
// platforms present the first by precedence is kept (Phase 8 S5a-4). Every exclusion is listed, so the output says
// which source it set aside.

import type { Database } from "bun:sqlite";
import type { JenkinsAgentCost } from "../config/cost-jenkins-toml.ts";
import { codeUnitCompare } from "../util/code-unit-compare.ts";
import { CCF_SOURCE } from "./carbon-lines.ts";
import { CLIMATIQ_SOURCE } from "./climatiq-lines.ts";
import { splitAgentMachineCost } from "./cost-agent-split.ts";
import { adaptCostAllocationItems, VANTAGE_SOURCE } from "./cost-allocation-adapter.ts";
import type { CostLine } from "./cost-line.ts";
import { readCostLineCurrencies, readCostLineFreshness, readCostLines } from "./cost-line-store.ts";
import type { CostRule } from "./cost-rules.ts";
import { readCostSourceGaps } from "./cost-source-gaps.ts";
import type { CostViewInput, CostViewResult, CostWindow } from "./cost-views.ts";
import { FOCUS_SOURCE } from "./focus-csv.ts";
import { WATERSHED_SOURCE } from "./watershed-export.ts";

export interface CostViewConfig {
  readonly rules: readonly CostRule[];
  readonly authoritative: Readonly<Record<string, string>>;
  readonly error: string | null;
  /** Slice 15: `[cost.jenkins] agent_cost`; absent = no agent is priced from a cloud machine. */
  readonly jenkins?: { readonly agentCost: readonly JenkinsAgentCost[] };
}

type Excluded = CostViewResult["excludedSources"][number];

function sourcesByProvider(lines: readonly CostLine[]): [string, Set<string>][] {
  const m = new Map<string, Set<string>>();
  for (const l of lines) {
    const s = m.get(l.provider) ?? new Set<string>();
    s.add(l.source);
    m.set(l.provider, s);
  }
  return [...m.entries()].sort(([a], [b]) => a.localeCompare(b));
}

/** One provider's source rule: which sources stay, and the exclusions to report. */
function chooseSources(
  provider: string,
  sources: ReadonlySet<string>,
  chosen: string | undefined,
): { keep: ((source: string) => boolean) | null; excluded: Excluded[] } {
  if (chosen !== undefined) {
    const excluded = [...sources]
      .sort(codeUnitCompare)
      .filter((s) => s !== chosen)
      .map((source) => ({
        source,
        provider,
        reason: `[cost] authoritative names ${chosen} for ${provider}`,
      }));
    return { keep: (s) => s === chosen, excluded };
  }
  const present = AGGREGATOR_SOURCES.filter((a) => sources.has(a));
  if (present.length === 0) return { keep: null, excluded: [] };
  const hasRaw = [...sources].some((s) => !AGGREGATOR_SET.has(s));
  if (hasRaw) {
    return {
      keep: (s) => !AGGREGATOR_SET.has(s),
      excluded: [...present].sort(codeUnitCompare).map((source) => ({
        source,
        provider,
        reason: "raw cost lines exist for this provider (set [cost] authoritative to choose)",
      })),
    };
  }
  const [kept, ...others] = present as [string, ...string[]];
  if (others.length === 0) return { keep: null, excluded: [] };
  return {
    keep: (s) => s === kept,
    excluded: [...others].sort(codeUnitCompare).map((source) => ({
      source,
      provider,
      reason: `another cost platform (${kept}) already reports this provider (set [cost] authoritative to choose)`,
    })),
  };
}

/**
 * Phase 8 S5a-4: cost platforms that aggregate the cloud bills Nimbus also reads directly, in precedence order.
 * For one provider: any raw source (a cloud sync, a FOCUS import, an owner import) sets every platform aside, and
 * with no raw source only the first platform present is kept, so no bill is counted twice.
 */
export const AGGREGATOR_SOURCES: readonly string[] = [VANTAGE_SOURCE, "cloudhealth", "flexera"];
const AGGREGATOR_SET: ReadonlySet<string> = new Set(AGGREGATOR_SOURCES);

/** The cloud billing syncs (C4): each reads a cloud's own export or cost API, the same bill a FOCUS file holds. */
/**
 * Phase 8 S4a: sources of quantity-only ATTRIBUTION lines (which pipeline or user ran a warehouse's queries). Their
 * money is already on a billing source's lines, so they never reach a cost view: `gatherCostViewInput` drops them
 * from the lines, freshness, currencies and gaps it reads. `cost why`'s attribution block reads them on its own.
 */
export const ATTRIBUTION_SOURCES: ReadonlySet<string> = new Set([
  "bigquery_jobs",
  "snowflake_usage",
  "databricks_usage",
]);

/**
 * Phase 8 S5a: carbon sources write quantity-only kgCO2e lines (no money), so they never reach a cost view either:
 * `gatherCostViewInput` drops them from the lines, freshness, currencies and gaps it reads, exactly as it drops
 * `ATTRIBUTION_SOURCES`. The carbon view (`carbon-view.ts`) reads them on its own.
 */
export const CARBON_SOURCES: ReadonlySet<string> = new Set([
  CCF_SOURCE,
  CLIMATIQ_SOURCE,
  WATERSHED_SOURCE,
]);

/** Every source whose lines carry no money for a cost view: attribution and carbon. */
const NON_COST_SOURCES: ReadonlySet<string> = new Set([...ATTRIBUTION_SOURCES, ...CARBON_SOURCES]);

export const CLOUD_SYNC_SOURCES: ReadonlySet<string> = new Set([
  "aws_billing",
  "azure_billing",
  "gcp_billing",
]);

/**
 * C4 (Phase 7 slice 11a): on a day a cloud sync has lines for a provider, a FOCUS file import's lines of that
 * provider and day are the same bill and are set aside, so the two are never added together. A day only the file
 * covers (history from before the sync, or a day the sync has not read) keeps the file's lines. A provider
 * `[cost] authoritative` names is left to the authoritative rule.
 */
function setAsideFocusDays(
  all: readonly CostLine[],
  chosenFor: (provider: string) => string | undefined,
): { drop: (l: CostLine) => boolean; excluded: Excluded[] } {
  const cloudDays = new Map<string, Set<string>>();
  for (const l of all) {
    if (!CLOUD_SYNC_SOURCES.has(l.source) || chosenFor(l.provider) !== undefined) continue;
    const days = cloudDays.get(l.provider) ?? new Set<string>();
    days.add(l.chargeDay);
    cloudDays.set(l.provider, days);
  }
  const dropped = new Map<string, Set<string>>();
  for (const l of all) {
    if (l.source !== FOCUS_SOURCE || cloudDays.get(l.provider)?.has(l.chargeDay) !== true) continue;
    const days = dropped.get(l.provider) ?? new Set<string>();
    days.add(l.chargeDay);
    dropped.set(l.provider, days);
  }
  const excluded: Excluded[] = [...dropped]
    .sort(([x], [y]) => codeUnitCompare(x, y))
    .map(([provider, days]) => ({
      source: FOCUS_SOURCE,
      provider,
      reason: `cloud sync active for this provider on ${String(days.size)} day${days.size === 1 ? "" : "s"} (set [cost] authoritative to choose)`,
    }));
  return {
    drop: (l) => l.source === FOCUS_SOURCE && (dropped.get(l.provider)?.has(l.chargeDay) ?? false),
    excluded,
  };
}

export function gatherCostViewInput(
  db: Database,
  cfg: CostViewConfig,
  range: CostWindow,
  nowMs: number,
): CostViewInput {
  const raw = readCostLines(db, { fromDay: range.fromDay, toDay: range.toDay }).filter(
    (l) => !NON_COST_SOURCES.has(l.source),
  );
  const adapted = adaptCostAllocationItems(db, range);
  const all: CostLine[] = [...raw, ...adapted.lines];
  const excluded: Excluded[] = [];
  const keep = new Map<string, (source: string) => boolean>();
  for (const [provider, sources] of sourcesByProvider(all)) {
    const chosen = cfg.error === null ? cfg.authoritative[provider] : undefined;
    const c = chooseSources(provider, sources, chosen);
    if (c.keep !== null) keep.set(provider, c.keep);
    excluded.push(...c.excluded);
  }
  const focus = setAsideFocusDays(all, (p) =>
    cfg.error === null ? cfg.authoritative[p] : undefined,
  );
  excluded.push(...focus.excluded);
  const kept = all.filter((l) => !focus.drop(l) && (keep.get(l.provider)?.(l.source) ?? true));
  // Slice 15: the money of a mapped Jenkins agent is on its cloud machine's line; split it over the builds here, so
  // every view (products, internal, why, rules check, report) shares one split.
  const split = splitAgentMachineCost(
    kept,
    cfg.error === null ? (cfg.jenkins?.agentCost ?? []) : [],
  );
  const lines = split.lines;
  const lastDays = readCostLineFreshness(db).filter((d) => !NON_COST_SOURCES.has(d.source));
  if (adapted.lastDay !== null) lastDays.push({ source: VANTAGE_SOURCE, lastDay: adapted.lastDay });
  const currencies = new Set([
    ...readCostLineCurrencies(db, NON_COST_SOURCES),
    ...adapted.currencies,
  ]);
  const notes = [
    ...(adapted.supersededDays > 0
      ? [
          `${String(adapted.supersededDays)} days had Vantage rows from more than one report configuration; only the newest synced one was used`,
        ]
      : []),
    ...split.notes,
  ];
  return {
    lines,
    rules: cfg.rules,
    range,
    nowMs,
    empty: lastDays.length === 0,
    lastDays,
    knownCurrencies: [...currencies].sort(codeUnitCompare),
    excludedSources: excluded,
    notes,
    configError: cfg.error,
    presentDays: new Set(all.map((l) => l.chargeDay)),
    sourceGaps: new Map(
      [...readCostSourceGaps(db)].filter(([source]) => !NON_COST_SOURCES.has(source)),
    ),
  };
}
