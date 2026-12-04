// `flags.list` / `flags.show` (Phase 8 S2a): the indexed feature flags and the stale rule
// (`flags/stale-flags.ts`, owner ruling P8-6), read-only from the local index. CLI-only:
// LAN-forbidden by the `flags` namespace entry (I5) and absent from the Tauri allowlist (I7).
//
//   flags.list { stale?, service?, environment?, limit? } -> { flags, report, staleAfterDays, note? }
//   flags.show { key }                                     -> { flag | null }

import type { Database } from "bun:sqlite";

import { DEFAULT_NIMBUS_FLAGS_TOML, loadNimbusFlagsFromConfigDir } from "../config/flags-toml.ts";
import { loadServiceConfigsOrEmpty } from "../config/service-configs.ts";
import {
  buildFlagsReport,
  type FlagRow,
  type FlagVerdict,
  flagUpdatedAt,
  judgeFlag,
  type StaleRule,
  selectFlagRows,
} from "../flags/stale-flags.ts";
import type { FeatureFlagBinding } from "../metrics/dora-config.ts";
import { dispatchByMethod, type RpcMissOrHit } from "./_lib/dispatch-by-method.ts";

export class FlagsRpcError extends Error {
  constructor(
    readonly rpcCode: number,
    message: string,
  ) {
    super(message);
  }
}

export interface FlagsRpcCtx {
  readonly db: Database;
  readonly configDir?: string;
  readonly now?: () => number;
  readonly warn?: (message: string) => void;
}

export const FLAGS_LIST_DEFAULT_LIMIT = 100;
export const FLAGS_LIST_MAX_LIMIT = 500;
const MAX_TEXT = 256;

export type FlagView = {
  readonly id: string;
  readonly service: string;
  readonly key: string;
  readonly title: string;
  readonly url: string | null;
  readonly environments: readonly string[];
  readonly updatedAt: number | null;
  readonly verdict: FlagVerdict["kind"];
  readonly rules: readonly StaleRule[];
};

export type FlagsListResult = {
  readonly flags: readonly FlagView[];
  /** How many flags matched before `limit` cut the list. */
  readonly matched: number;
  readonly report: {
    readonly stale: number;
    readonly fresh: number;
    readonly unverifiable: number;
    readonly cannotJudge: Readonly<Record<string, number>>;
    readonly archived: number;
    readonly notApplicable: number;
  };
  readonly staleAfterDays: number;
  readonly note?: string;
};

function bad(message: string): FlagsRpcError {
  return new FlagsRpcError(-32602, message);
}

function objectParams(method: string, params: unknown, allowed: readonly string[]) {
  if (params === undefined) return {} as Record<string, unknown>;
  if (params === null || typeof params !== "object" || Array.isArray(params)) {
    throw bad(`${method} requires an object payload`);
  }
  const p = params as Record<string, unknown>;
  for (const key of Object.keys(p)) {
    if (!allowed.includes(key)) throw bad(`${method}: unknown parameter "${key}"`);
  }
  return p;
}

function optText(method: string, p: Record<string, unknown>, name: string): string | undefined {
  const raw = p[name];
  if (raw === undefined) return undefined;
  if (typeof raw !== "string" || raw.trim() === "" || raw.length > MAX_TEXT) {
    throw bad(`${method}: ${name} must be a non-empty string up to ${String(MAX_TEXT)} characters`);
  }
  return raw.trim();
}

function staleAfterDays(ctx: FlagsRpcCtx): number {
  return (
    ctx.configDir === undefined
      ? DEFAULT_NIMBUS_FLAGS_TOML
      : loadNimbusFlagsFromConfigDir(ctx.configDir)
  ).staleAfterDays;
}

function warnOf(ctx: FlagsRpcCtx): (m: string) => void {
  return (
    ctx.warn ??
    ((m: string): void => {
      process.stderr.write(`flags: ${m}\n`);
    })
  );
}

function toView(row: FlagRow, verdict: FlagVerdict): FlagView {
  // lane-census: scope=feature_flag service=launchdarkly,flagsmith,split,unleash
  const envs = row.metadata["environments"];
  return {
    id: row.id,
    service: row.service,
    key: row.externalId,
    title: row.title,
    url: row.url,
    environments: Array.isArray(envs) ? envs.filter((e): e is string => typeof e === "string") : [],
    updatedAt: flagUpdatedAt(row),
    verdict: verdict.kind,
    rules: verdict.kind === "stale" ? verdict.rules : [],
  };
}

/** The service's bindings, or `{ none }` when it binds no flags. Throws on an unknown service. */
function serviceBindings(
  ctx: FlagsRpcCtx,
  serviceId: string,
): { readonly bindings: readonly FeatureFlagBinding[] } {
  const svc = loadServiceConfigsOrEmpty(ctx.configDir, warnOf(ctx)).find(
    (c) => c.serviceId === serviceId,
  );
  if (svc === undefined) {
    throw bad(
      `ERR_FLAGS_UNKNOWN_SERVICE: "${serviceId}" is not a [ci.service.<id>] or [metrics.dora.<id>] in nimbus.toml`,
    );
  }
  return { bindings: svc.featureFlags };
}

function parseLimit(p: Record<string, unknown>): number {
  const raw = p["limit"];
  if (raw === undefined) return FLAGS_LIST_DEFAULT_LIMIT;
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 1 || raw > FLAGS_LIST_MAX_LIMIT) {
    throw bad(`flags.list: limit must be an integer 1..${String(FLAGS_LIST_MAX_LIMIT)}`);
  }
  return raw;
}

function handleList(params: unknown, ctx: FlagsRpcCtx): FlagsListResult {
  const p = objectParams("flags.list", params, ["stale", "service", "environment", "limit"]);
  const staleOnly = p["stale"];
  if (staleOnly !== undefined && typeof staleOnly !== "boolean") {
    throw bad("flags.list: stale must be a boolean");
  }
  const service = optText("flags.list", p, "service");
  const environment = optText("flags.list", p, "environment");
  const limit = parseLimit(p);
  const days = staleAfterDays(ctx);
  const nowMs = (ctx.now ?? Date.now)();
  const bindings = service === undefined ? undefined : serviceBindings(ctx, service).bindings;
  const rows = selectFlagRows(ctx.db, {
    ...(bindings === undefined ? {} : { bindings }),
    ...(environment === undefined ? {} : { environment }),
  });
  const full = buildFlagsReport(rows, nowMs, days);
  const report = {
    stale: full.stale.length,
    fresh: full.fresh,
    unverifiable: full.unverifiable,
    cannotJudge: full.cannotJudge,
    archived: full.archived,
    notApplicable: full.notApplicable,
  };
  const views =
    staleOnly === true
      ? full.stale.map((s) => toView(s, { kind: "stale", rules: s.rules }))
      : rows.map((r) => toView(r, judgeFlag(r, nowMs, days)));
  const note =
    bindings !== undefined && bindings.length === 0
      ? `service ${String(service)} binds no feature flags ([ci.service.${String(service)}] feature_flags)`
      : undefined;
  return {
    flags: views.slice(0, limit),
    matched: views.length,
    report,
    staleAfterDays: days,
    ...(note === undefined ? {} : { note }),
  };
}

function handleShow(params: unknown, ctx: FlagsRpcCtx): { readonly flag: unknown } {
  const p = objectParams("flags.show", params, ["key"]);
  const key = optText("flags.show", p, "key");
  if (key === undefined) throw bad("flags.show: key is required");
  const rows = selectFlagRows(ctx.db, {});
  const qualified = rows.filter((r) => `${r.service}:${r.externalId}` === key);
  const matches = qualified.length > 0 ? qualified : rows.filter((r) => r.externalId === key);
  if (matches.length > 1) {
    throw bad(
      `ERR_FLAGS_AMBIGUOUS: "${key}" matches ${matches.map((r) => `${r.service}:${r.externalId}`).join(", ")}; pass <service>:<key>`,
    );
  }
  const row = matches[0];
  if (row === undefined) return { flag: null };
  const view = toView(row, judgeFlag(row, (ctx.now ?? Date.now)(), staleAfterDays(ctx)));
  const m = row.metadata;
  return {
    flag: {
      ...view,
      ...(m["env_states"] === undefined ? {} : { envStates: m["env_states"] }),
      ...(m["temporary"] === undefined ? {} : { temporary: m["temporary"] }),
      ...(m["stale"] === undefined ? {} : { stale: m["stale"] }),
      ...(m["tags"] === undefined ? {} : { tags: m["tags"] }),
    },
  };
}

export async function dispatchFlagsRpc(
  method: string,
  params: unknown,
  ctx: FlagsRpcCtx,
): Promise<RpcMissOrHit> {
  return dispatchByMethod<FlagsRpcCtx, unknown>(method, params, ctx, {
    "flags.list": handleList,
    "flags.show": handleShow,
  });
}
