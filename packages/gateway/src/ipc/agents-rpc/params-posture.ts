// `agents.posture` params: every field optional, unknown keys refused.

import type { PostureInput } from "../../agents/_lib/posture-types.ts";
import type { FindingSeverity } from "../../security/findings/normalize.ts";
import { AgentsRpcError } from "./_shared.ts";
import { optionalBoundedString, requireObjectPayload } from "./params-common.ts";

const MAX_TARGET_LEN = 256;
export const MAX_POSTURE_LIMIT = 100;
const SEVERITIES: readonly FindingSeverity[] = ["critical", "high", "medium", "low", "info"];
const KNOWN_KEYS: ReadonlySet<string> = new Set(["target", "minSeverity", "limit"]);

export function requirePostureParams(params: unknown): PostureInput {
  const raw: unknown = params ?? {};
  requireObjectPayload(raw, "agents.posture");
  const p = raw as Record<string, unknown>;
  for (const key of Object.keys(p)) {
    if (!KNOWN_KEYS.has(key)) {
      throw new AgentsRpcError(-32602, `agents.posture does not accept '${key}'`);
    }
  }
  const out: PostureInput = {};
  const target = optionalBoundedString(p["target"], "target", MAX_TARGET_LEN, "characters");
  if (target !== undefined) out.target = target;
  if (p["minSeverity"] !== undefined) {
    const severity = SEVERITIES.find((s) => s === p["minSeverity"]);
    if (severity === undefined) {
      throw new AgentsRpcError(-32602, `minSeverity must be one of ${SEVERITIES.join(", ")}`);
    }
    out.minSeverity = severity;
  }
  const limit = p["limit"];
  if (limit !== undefined) {
    if (
      typeof limit !== "number" ||
      !Number.isInteger(limit) ||
      limit < 1 ||
      limit > MAX_POSTURE_LIMIT
    ) {
      throw new AgentsRpcError(-32602, `limit must be an integer 1..${String(MAX_POSTURE_LIMIT)}`);
    }
    out.limit = limit;
  }
  return out;
}
