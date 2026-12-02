// `cost.carbon` (Phase 8 S5a-1): the local carbon series for `nimbus cost carbon`. Read-only, owner-only (the CLI
// and the desktop), never renderer-exposed. It gathers the carbon sources' lines, freshness and sync gaps and which
// carbon sources have a Vault key, so the view can tell "not configured" from "configured, nothing yet" from a gap.
// Carbon never reaches a cost view (`CARBON_SOURCES` in `finops/cost-view-input.ts`); this is its only reader.
import type { Database } from "bun:sqlite";

import { type CarbonView, carbonView } from "../finops/carbon-view.ts";
import { readCostLineFreshness, readCostLines } from "../finops/cost-line-store.ts";
import { readCostSourceGaps } from "../finops/cost-source-gaps.ts";
import { CARBON_SOURCES } from "../finops/cost-view-input.ts";
import { periodWindow } from "../finops/cost-views.ts";
import { isConnectorConfigured } from "../sync/connector-configured.ts";
import { codeUnitCompare } from "../util/code-unit-compare.ts";
import type { NimbusVault } from "../vault/nimbus-vault.ts";
import { type CostViewsRpcCtx, CostViewsRpcError, params, requireOwner } from "./cost-views-rpc.ts";

export const CARBON_WINDOWS = ["7d", "30d", "90d"] as const;
const WINDOWS: ReadonlySet<string> = new Set(CARBON_WINDOWS);

export type CostCarbonRpcCtx = CostViewsRpcCtx & { readonly vault?: NimbusVault };

/** The carbon sources with a Vault key; without a vault (a test seam), those holding a line or a gap. */
async function configuredSources(ctx: CostCarbonRpcCtx, db: Database): Promise<string[]> {
  const sources = [...CARBON_SOURCES].sort(codeUnitCompare);
  const vault = ctx.vault;
  if (vault === undefined) {
    const seen = new Set([
      ...readCostLineFreshness(db).map((d) => d.source),
      ...readCostSourceGaps(db).keys(),
    ]);
    return sources.filter((s) => seen.has(s));
  }
  const out: string[] = [];
  for (const s of sources) {
    if (await isConnectorConfigured(vault, s)) out.push(s); // NOSONAR S9382: Vault reads, one at a time
  }
  return out;
}

export async function handleCostCarbon(raw: unknown, ctx: CostCarbonRpcCtx): Promise<CarbonView> {
  requireOwner(ctx, "cost.carbon");
  const p = params(raw, "cost.carbon", ["since"]);
  const since = p["since"] ?? "30d";
  const nowMs = (ctx.now ?? Date.now)();
  const range =
    typeof since === "string" && WINDOWS.has(since) ? periodWindow(since, nowMs) : undefined;
  if (range === undefined) {
    throw new CostViewsRpcError(
      -32602,
      `cost.carbon: since must be one of ${CARBON_WINDOWS.join(", ")}`,
    );
  }
  const db = ctx.db;
  return carbonView({
    lines: readCostLines(db, { fromDay: range.fromDay, toDay: range.toDay }).filter((l) =>
      CARBON_SOURCES.has(l.source),
    ),
    range,
    nowMs,
    lastDays: readCostLineFreshness(db).filter((d) => CARBON_SOURCES.has(d.source)),
    sourceGaps: new Map([...readCostSourceGaps(db)].filter(([s]) => CARBON_SOURCES.has(s))),
    configured: await configuredSources(ctx, db),
  });
}
