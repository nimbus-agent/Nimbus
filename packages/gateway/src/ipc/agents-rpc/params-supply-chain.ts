// `agents.supplyChain` params: one required target, unknown keys refused.

import { AgentsRpcError } from "./_shared.ts";
import { optionalBoundedString, requireObjectPayload } from "./params-common.ts";

const MAX_TARGET_LEN = 256;

export function requireSupplyChainParams(params: unknown): { target: string } {
  const raw: unknown = params ?? {};
  requireObjectPayload(raw, "agents.supplyChain");
  const p = raw as Record<string, unknown>;
  for (const key of Object.keys(p)) {
    if (key !== "target") {
      throw new AgentsRpcError(-32602, `agents.supplyChain does not accept '${key}'`);
    }
  }
  const target = optionalBoundedString(p["target"], "target", MAX_TARGET_LEN, "characters");
  if (target === undefined) {
    throw new AgentsRpcError(
      -32602,
      "agents.supplyChain needs a target: a listed repository, a service or a release file",
    );
  }
  return { target };
}
