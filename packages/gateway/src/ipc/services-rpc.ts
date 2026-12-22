// `services.list` / `services.show` (Phase 8 S1d-1): the read-time service view
// (`servicecatalog/service-view.ts`) over the declared services and the fetched repo files, read-only
// from the local index. CLI-only: LAN-forbidden by the `services` namespace entry (I5) and absent from
// the Tauri allowlist (I7).
//
//   services.list { ownedBy?, declared?, source?, limit? } -> { services, matched, notFetched }
//   services.show { id }                                   -> { service | null }

import type { Database } from "bun:sqlite";
import {
  buildServiceViews,
  filterServiceViews,
  SERVICE_SOURCES,
  type ServiceSource,
  type ServiceView,
} from "../servicecatalog/service-view.ts";
import { dispatchByMethod, type RpcMissOrHit } from "./_lib/dispatch-by-method.ts";
import { namedParamReaders } from "./_lib/named-params.ts";

export class ServicesRpcError extends Error {
  constructor(
    readonly rpcCode: number,
    message: string,
  ) {
    super(message);
  }
}

export interface ServicesRpcCtx {
  readonly db: Database;
}

export const SERVICES_LIST_DEFAULT_LIMIT = 200;
export const SERVICES_LIST_MAX_LIMIT = 1000;

export type ServicesListResult = {
  readonly services: readonly ServiceView[];
  /** How many services matched before `limit` cut the list. */
  readonly matched: number;
  /** Declared services none of whose repos has fetched files yet (all of them, not just the matches). */
  readonly notFetched: number;
};

function bad(message: string): ServicesRpcError {
  return new ServicesRpcError(-32602, message);
}

const { objectParams, optText } = namedParamReaders(bad);

function parseLimit(p: Record<string, unknown>): number {
  const raw = p["limit"];
  if (raw === undefined) return SERVICES_LIST_DEFAULT_LIMIT;
  if (
    typeof raw !== "number" ||
    !Number.isInteger(raw) ||
    raw < 1 ||
    raw > SERVICES_LIST_MAX_LIMIT
  ) {
    throw bad(`services.list: limit must be an integer 1..${String(SERVICES_LIST_MAX_LIMIT)}`);
  }
  return raw;
}

function parseSource(p: Record<string, unknown>): ServiceSource | undefined {
  const raw = p["source"];
  if (raw === undefined) return undefined;
  const found = SERVICE_SOURCES.find((s) => s === raw);
  if (found === undefined) {
    throw bad(`services.list: source must be one of ${SERVICE_SOURCES.join(", ")}`);
  }
  return found;
}

function handleList(params: unknown, ctx: ServicesRpcCtx): ServicesListResult {
  const p = objectParams("services.list", params, ["ownedBy", "declared", "source", "limit"]);
  const ownedBy = optText("services.list", p, "ownedBy");
  const declared = p["declared"];
  if (declared !== undefined && typeof declared !== "boolean") {
    throw bad("services.list: declared must be a boolean");
  }
  const source = parseSource(p);
  const limit = parseLimit(p);
  const all = buildServiceViews(ctx.db);
  const matches = filterServiceViews(all, {
    ...(ownedBy === undefined ? {} : { ownedBy }),
    ...(declared === undefined ? {} : { declared }),
    ...(source === undefined ? {} : { source }),
  });
  return {
    services: matches.slice(0, limit),
    matched: matches.length,
    notFetched: all.filter((v) => v.declared && v.codeowners === "not fetched").length,
  };
}

function handleShow(
  params: unknown,
  ctx: ServicesRpcCtx,
): { readonly service: ServiceView | null } {
  const p = objectParams("services.show", params, ["id"]);
  const id = optText("services.show", p, "id");
  if (id === undefined) throw bad("services.show: id is required");
  const want = id.toLowerCase();
  const views = buildServiceViews(ctx.db);
  // The exact id first: two declared ids may differ only by case.
  const exact = views.find((v) => v.id === id);
  return { service: exact ?? views.find((v) => v.id.toLowerCase() === want) ?? null };
}

export async function dispatchServicesRpc(
  method: string,
  params: unknown,
  ctx: ServicesRpcCtx,
): Promise<RpcMissOrHit> {
  return dispatchByMethod<ServicesRpcCtx, unknown>(method, params, ctx, {
    "services.list": handleList,
    "services.show": handleShow,
  });
}
