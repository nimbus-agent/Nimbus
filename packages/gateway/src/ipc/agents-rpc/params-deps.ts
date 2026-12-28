// `agents.depsUpdate` params (Phase 12 slice 7, U10): every field optional, unknown keys refused. `pkg` is a package
// name as a manifest writes it (npm's 214-character ceiling); `service` is a service-catalog id, resolved by the
// handler before any work; `offline` makes no upstream call.

import type { DepsUpdateInput } from "../../agents/deps-update.ts";
import { AgentsRpcError } from "./_shared.ts";
import { optionalBoundedString, requireObjectPayload } from "./params-common.ts";

export const MAX_DEPS_PKG_LEN = 214;
const MAX_DEPS_SERVICE_LEN = 256;

const KNOWN_KEYS: ReadonlySet<string> = new Set(["pkg", "service", "offline"]);

export type DepsUpdateParams = DepsUpdateInput & { readonly offline: boolean };

export function requireDepsUpdateParams(params: unknown): DepsUpdateParams {
  // `agents.depsUpdate` with no params at all is every open bot PR, with the upstream read.
  const raw: unknown = params ?? {};
  requireObjectPayload(raw, "agents.depsUpdate");
  for (const key of Object.keys(raw)) {
    if (!KNOWN_KEYS.has(key)) {
      throw new AgentsRpcError(-32602, `agents.depsUpdate does not accept '${key}'`);
    }
  }
  const p = raw as Record<string, unknown>;
  const pkg = optionalBoundedString(p["pkg"], "pkg", MAX_DEPS_PKG_LEN, "characters");
  const service = optionalBoundedString(
    p["service"],
    "service",
    MAX_DEPS_SERVICE_LEN,
    "characters",
  );
  const offline = p["offline"];
  if (offline !== undefined && typeof offline !== "boolean") {
    throw new AgentsRpcError(-32602, "offline must be a boolean");
  }
  return {
    ...(pkg === undefined ? {} : { pkg }),
    ...(service === undefined ? {} : { service }),
    offline: offline === true,
  };
}
