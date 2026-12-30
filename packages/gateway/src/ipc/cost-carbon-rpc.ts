// `cost.carbon` (Phase 8 S5a-1): the local carbon series for `nimbus cost carbon`. Read-only, owner-only (the CLI
// and the desktop), never renderer-exposed. It gathers the carbon sources' lines, freshness and sync gaps and which
// carbon sources have a Vault key, so the view can tell "not configured" from "configured, nothing yet" from a gap.
// Carbon never reaches a cost view (`CARBON_SOURCES` in `finops/cost-view-input.ts`); this is its only reader.

import type { Database } from "bun:sqlite";
import { weekStartFor } from "../config/nimbus-toml.ts";

import { type CarbonView, carbonView } from "../finops/carbon-view.ts";
import { readCostLineFreshness, readCostLines } from "../finops/cost-line-store.ts";
import { readCostSourceGaps } from "../finops/cost-source-gaps.ts";
import { CARBON_SOURCES } from "../finops/cost-view-input.ts";
import { periodWindow } from "../finops/cost-views.ts";
import { WATERSHED_SOURCE } from "../finops/watershed-export.ts";
import { isConnectorConfigured } from "../sync/connector-configured.ts";
import { codeUnitCompare } from "../util/code-unit-compare.ts";
import type { NimbusVault } from "../vault/nimbus-vault.ts";
import {
  type CostViewsRpcCtx,
  CostViewsRpcError,
  params,
  requireOwnerReader,
} from "./cost-views-rpc.ts";

export const CARBON_WINDOWS = ["7d", "30d", "90d"] as const;
const WINDOWS: ReadonlySet<string> = new Set(CARBON_WINDOWS);

export type CostCarbonRpcCtx = CostViewsRpcCtx & { readonly vault?: NimbusVault };

/** Phase 8 S5a-3: carbon sources the owner imports (no Vault key): set up once they hold a line. */
const IMPORT_ONLY_SOURCES: ReadonlySet<string> = new Set([WATERSHED_SOURCE]);

/**
 * The carbon sources set up: a connector with its Vault key, an import-only source holding a line. Without a vault
 * (a test seam), every source holding a line or a gap.
 */
async function configuredSources(ctx: CostCarbonRpcCtx, db: Database): Promise<string[]> {
  const sources = [...CARBON_SOURCES].sort(codeUnitCompare);
  const stored = new Set(readCostLineFreshness(db).map((d) => d.source));
  const vault = ctx.vault;
  if (vault === undefined) {
    const seen = new Set([...stored, ...readCostSourceGaps(db).keys()]);
    return sources.filter((s) => seen.has(s));
  }
  const out: string[] = [];
  for (const s of sources) {
    const setUp = IMPORT_ONLY_SOURCES.has(s)
      ? stored.has(s)
      : await isConnectorConfigured(vault, s); // NOSONAR S9382: Vault reads, one at a time
    if (setUp) out.push(s);
  }
  return out;
}

export async function handleCostCarbon(raw: unknown, ctx: CostCarbonRpcCtx): Promise<CarbonView> {
  requireOwnerReader(ctx, "cost.carbon");
  const p = params(raw, "cost.carbon", ["since"]);
  const since = p["since"] ?? "30d";
  const nowMs = (ctx.now ?? Date.now)();
  const range =
    typeof since === "string" && WINDOWS.has(since)
      ? periodWindow(since, nowMs, weekStartFor(ctx.configDir))
      : undefined;
  if (range === undefined) {
    throw new CostViewsRpcError(
      -32602,
      `cost.carbon: since must be one of ${CARBON_WINDOWS.join(", ")}`,
    );
  }
  const db = ctx.db;
  const view = carbonView({
    // From the first month's 1st: a month-grain line (Watershed) is dated on its month's first day and belongs
    // to every window that overlaps that month; the view keeps a daily line only inside the window.
    lines: readCostLines(db, {
      fromDay: `${range.fromDay.slice(0, 7)}-01`,
      toDay: range.toDay,
    }).filter((l) => CARBON_SOURCES.has(l.source)),
    range,
    nowMs,
    lastDays: readCostLineFreshness(db).filter((d) => CARBON_SOURCES.has(d.source)),
    sourceGaps: new Map([...readCostSourceGaps(db)].filter(([s]) => CARBON_SOURCES.has(s))),
    configured: await configuredSources(ctx, db),
  });
  return { ...view, freshness: view.freshness.map(monthGrainFreshness) };
}

/** An import-only month-grain source is current to its newest month, and an owner import is never provisional. */
function monthGrainFreshness(f: CarbonView["freshness"][number]): CarbonView["freshness"][number] {
  if (!IMPORT_ONLY_SOURCES.has(f.source) || f.lastDay === null) return f;
  // The month (`YYYY-MM`), never a day: the import does not establish how much of the month the export covers.
  return { ...f, lastDay: f.lastDay.slice(0, 7), provisionalFrom: null };
}
