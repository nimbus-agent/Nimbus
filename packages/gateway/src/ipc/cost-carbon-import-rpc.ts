// `cost.carbonImport` (Phase 8 S5a-3): the owner's Watershed footprint export import, or the removal of one import.
// It reads a local PATH and the owner's own data, so, like `cost.import`, it serves only a connection that DECLARED
// the `cli` kind (`requireCliOwner`), never the renderer, an MCP client or an agent, and never a demo gateway (I41).
// The whole `cost` namespace is LAN-forbidden (I5) and it is not renderer-callable (I7).
import { isAbsolute } from "node:path";

import type { WatershedBasis } from "../finops/watershed-export.ts";
import {
  importWatershedExport,
  removeWatershedImport,
  WatershedImportError,
  type WatershedImportReport,
} from "../finops/watershed-import.ts";
import {
  type CostImportRpcCtx,
  CostImportRpcError,
  objectParams,
  requireCliOwner,
} from "./cost-import-rpc.ts";

const METHOD = "cost.carbonImport";
const BASES: ReadonlySet<string> = new Set<WatershedBasis>(["location", "market"]);

function removeArm(
  ctx: CostImportRpcCtx,
  importId: unknown,
): { importId: string; removed: number } {
  if (typeof importId !== "string") {
    throw new CostImportRpcError(-32602, `${METHOD}: remove must be an import id string`);
  }
  try {
    return removeWatershedImport(ctx.db, importId);
  } catch (e) {
    if (e instanceof WatershedImportError)
      throw new CostImportRpcError(-32602, `${METHOD}: ${e.message}`);
    throw e;
  }
}

export function handleCostCarbonImport(
  params: unknown,
  ctx: CostImportRpcCtx,
): WatershedImportReport | { importId: string; removed: number } {
  requireCliOwner(ctx, METHOD);
  const p = objectParams(params, METHOD, ["path", "basis", "dryRun", "remove"]);
  if (p["remove"] !== undefined) {
    if (p["path"] !== undefined || p["basis"] !== undefined || p["dryRun"] !== undefined) {
      throw new CostImportRpcError(-32602, `${METHOD}: remove takes no other parameter`);
    }
    return removeArm(ctx, p["remove"]);
  }
  const path = p["path"];
  if (typeof path !== "string" || path.length === 0 || path.length > 4096 || !isAbsolute(path)) {
    throw new CostImportRpcError(
      -32602,
      `${METHOD}: path must be the export directory's absolute path`,
    );
  }
  const basis = p["basis"] ?? "location";
  if (!BASES.has(basis as WatershedBasis)) {
    throw new CostImportRpcError(-32602, `${METHOD}: basis must be location or market`);
  }
  const dryRun = p["dryRun"] ?? false;
  if (typeof dryRun !== "boolean")
    throw new CostImportRpcError(-32602, `${METHOD}: dryRun must be a boolean`);
  try {
    return importWatershedExport(ctx.db, path, {
      basis: basis as WatershedBasis,
      dryRun,
      now: (ctx.now ?? Date.now)(),
    });
  } catch (e) {
    if (e instanceof WatershedImportError) {
      throw new CostImportRpcError(-32000, `ERR_COST_IMPORT: ${e.message}`);
    }
    throw e;
  }
}
