// `agents.excellence` (Phase 8 S6). Config is read HERE (the agent keeps no config-file dependency):
// the declared services and `[flags] stale_after_days`, re-read per call. An unknown or catalog-only
// `--service` is refused with -32602 before the brief starts, because `emitBriefWithSynthesis`
// reports failures only as `excellence.briefError`. The `security` lane (Phase 12 slice 9) is filled
// only for the owner's local CLI or desktop app (`excellenceSecurityAllowed`, owner ruling X1): only then
// does the agent get `security`, and with it `[security.project_repos]`; every other caller gets the
// lane's refusal and no security read runs.

import { matchDeclaredService } from "../../agents/_lib/excellence-queries.ts";
import type { ExcellenceSecurityAccess } from "../../agents/_lib/excellence-security.ts";
import { emitExcellenceBrief } from "../../agents/excellence.ts";
import {
  DEFAULT_NIMBUS_FLAGS_TOML,
  loadNimbusFlagsFromConfigDir,
} from "../../config/flags-toml.ts";
import { loadNimbusSecurityFromConfigDir } from "../../config/nimbus-toml.ts";
import { excellenceSecurityAllowed } from "../_lib/excellence-security-caller.ts";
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

/** The security lane's access for an allowed caller; `undefined` (the lane refuses) for every other. */
function securityAccess(ctx: AgentsRpcContext): ExcellenceSecurityAccess | undefined {
  if (!excellenceSecurityAllowed(ctx.caller)) return undefined;
  const { configDir } = ctx;
  return {
    // Loaded inside the lane's guard, so a throw degrades the security lane alone.
    loadProjectRepos: () =>
      configDir === undefined
        ? {}
        : loadNimbusSecurityFromConfigDir(configDir).securityProjectRepos,
  };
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
  const security = securityAccess(ctx);
  return emitExcellenceBrief(input, {
    db: ctx.db,
    serviceConfigs,
    staleAfterDays: staleAfterDays(ctx),
    notify: ctx.notify,
    sessionId: newSessionId("excellence"),
    ...(ctx.runner === undefined ? {} : { runner: ctx.runner }),
    ...(security === undefined ? {} : { security }),
  });
}
