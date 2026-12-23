// `agents.securityIncident` params: `id`, and how long before the incident to look. Unknown keys are refused.

import { AgentsRpcError } from "./_shared.ts";
import { requireObjectPayload } from "./params-common.ts";

const METHOD = "agents.securityIncident";
const MAX_ID = 256;
const MIN_SINCE_MS = 3_600_000;
const MAX_SINCE_MS = 90 * 86_400_000;
const KNOWN_KEYS: ReadonlySet<string> = new Set(["id", "sinceMs"]);

export function requireSecurityIncidentParams(params: unknown): { id: string; sinceMs?: number } {
  requireObjectPayload(params, METHOD);
  const p = params as Record<string, unknown>;
  for (const key of Object.keys(p)) {
    if (!KNOWN_KEYS.has(key))
      throw new AgentsRpcError(-32602, `${METHOD} does not accept '${key}'`);
  }
  const { id } = p as { id?: unknown };
  if (typeof id !== "string" || id.trim() === "" || id.length > MAX_ID) {
    throw new AgentsRpcError(-32602, `${METHOD}: id must be 1 to ${String(MAX_ID)} characters`);
  }
  const sinceMs = p["sinceMs"];
  if (sinceMs === undefined) return { id: id.trim() };
  if (
    typeof sinceMs !== "number" ||
    !Number.isInteger(sinceMs) ||
    sinceMs < MIN_SINCE_MS ||
    sinceMs > MAX_SINCE_MS
  ) {
    throw new AgentsRpcError(
      -32602,
      `${METHOD}: sinceMs must be a whole number, 1 hour to 90 days`,
    );
  }
  return { id: id.trim(), sinceMs };
}
