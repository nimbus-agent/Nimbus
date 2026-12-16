// `agents.security` params: every field optional, unknown keys refused. The "at most one of target,
// service, repo, team" rule and the target resolution are the gateway's (`resolveSecurityScope`).

import type { SecurityInput } from "../../agents/_lib/security-types.ts";
import type { FindingSeverity } from "../../security/findings/normalize.ts";
import { AgentsRpcError } from "./_shared.ts";
import { optionalBoundedString, requireObjectPayload } from "./params-common.ts";

const MAX_SECURITY_FIELD_LEN = 256;
export const MAX_SECURITY_LIMIT = 100;

const SEVERITIES: readonly FindingSeverity[] = ["critical", "high", "medium", "low", "info"];

const KNOWN_KEYS: ReadonlySet<string> = new Set([
  "target",
  "service",
  "repo",
  "team",
  "minSeverity",
  "limit",
  "includeSuppressed",
]);

function isSeverity(v: unknown): v is FindingSeverity {
  return typeof v === "string" && (SEVERITIES as readonly string[]).includes(v);
}

export function requireSecurityParams(params: unknown): SecurityInput {
  // `agents.security` with no params at all is the whole index.
  const raw: unknown = params ?? {};
  requireObjectPayload(raw, "agents.security");
  for (const key of Object.keys(raw)) {
    if (!KNOWN_KEYS.has(key)) {
      throw new AgentsRpcError(-32602, `agents.security does not accept '${key}'`);
    }
  }
  const p = raw as Record<string, unknown>;
  const out: SecurityInput = {};
  for (const name of ["target", "service", "repo", "team"] as const) {
    const v = optionalBoundedString(p[name], name, MAX_SECURITY_FIELD_LEN, "characters");
    if (v !== undefined) out[name] = v;
  }
  const minSeverity = p["minSeverity"];
  if (minSeverity !== undefined) {
    if (!isSeverity(minSeverity)) {
      throw new AgentsRpcError(-32602, `minSeverity must be one of ${SEVERITIES.join(", ")}`);
    }
    out.minSeverity = minSeverity;
  }
  const limit = p["limit"];
  if (limit !== undefined) {
    if (
      typeof limit !== "number" ||
      !Number.isInteger(limit) ||
      limit < 1 ||
      limit > MAX_SECURITY_LIMIT
    ) {
      throw new AgentsRpcError(-32602, `limit must be an integer 1..${String(MAX_SECURITY_LIMIT)}`);
    }
    out.limit = limit;
  }
  const includeSuppressed = p["includeSuppressed"];
  if (includeSuppressed !== undefined) {
    if (typeof includeSuppressed !== "boolean") {
      throw new AgentsRpcError(-32602, "includeSuppressed must be a boolean");
    }
    out.includeSuppressed = includeSuppressed;
  }
  return out;
}
