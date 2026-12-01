// `agents.excellence` (Phase 8 S6). Config is read HERE (the agent keeps no config-file dependency):
// the declared services and `[flags] stale_after_days`, re-read per call. An unknown or catalog-only
// `--service` is refused with -32602 before the brief starts, because `emitBriefWithSynthesis`
// reports failures only as `excellence.briefError`.

import { matchDeclaredService } from "../../agents/_lib/excellence-queries.ts";
import { emitExcellenceBrief } from "../../agents/excellence.ts";
import {
  DEFAULT_NIMBUS_FLAGS_TOML,
  loadNimbusFlagsFromConfigDir,
} from "../../config/flags-toml.ts";
import {
  type AgentsRpcContext,
  AgentsRpcError,
  agentServiceConfigs,
  newSessionId,
} from "./_shared.ts";
import { requireExcellenceParams } from "./params-people.ts";

/** `[flags] stale_after_days` (the loader itself falls back to the default on a missing or invalid value). */
function staleAfterDays(ctx: AgentsRpcContext): number {
  return ctx.configDir === undefined
    ? DEFAULT_NIMBUS_FLAGS_TOML.staleAfterDays
    : loadNimbusFlagsFromConfigDir(ctx.configDir).staleAfterDays;
}

export async function handleExcellence(
  params: unknown,
  ctx: AgentsRpcContext,
): Promise<{ sessionId: string }> {
  const input = requireExcellenceParams(params);
  const serviceConfigs = agentServiceConfigs(ctx, "agents.excellence");
  if (input.service !== undefined) {
    if (matchDeclaredService(serviceConfigs, input.service) === undefined) {
      throw new AgentsRpcError(
        -32602,
        `agents.excellence: "${input.service}" is not a declared service (declared services only: [ci.service.<id>] / [metrics.dora.<id>])`,
      );
    }
  }
  return emitExcellenceBrief(input, {
    db: ctx.db,
    serviceConfigs,
    staleAfterDays: staleAfterDays(ctx),
    notify: ctx.notify,
    sessionId: newSessionId("excellence"),
    ...(ctx.runner === undefined ? {} : { runner: ctx.runner }),
  });
}
