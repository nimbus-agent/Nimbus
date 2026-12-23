// `agents.accessReview` params: one optional target, unknown keys refused.

import { AgentsRpcError } from "./_shared.ts";
import { optionalBoundedString, requireObjectPayload } from "./params-common.ts";

const MAX_TARGET_LEN = 800;

export function requireAccessReviewParams(params: unknown): { target: string | undefined } {
  const raw: unknown = params ?? {};
  requireObjectPayload(raw, "agents.accessReview");
  const p = raw as Record<string, unknown>;
  for (const key of Object.keys(p)) {
    if (key !== "target") {
      throw new AgentsRpcError(-32602, `agents.accessReview does not accept '${key}'`);
    }
  }
  return { target: optionalBoundedString(p["target"], "target", MAX_TARGET_LEN, "characters") };
}
