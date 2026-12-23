// `agents.supplyChain`: what a listed repository ships and who vouches for it. The target is resolved here, so an unknown
// one is `-32602` before any work, and only a `cli` or `ui` caller is served (I70): the method is in
// `EXTERNAL_EXCLUDED_AGENT_METHODS` and `FORBIDDEN_OVER_LAN`, and its notifications are unicast. No synthesis runner is
// passed on, so no model sees it, whatever `[agents].synthesis` says.

import { hardenedPlain } from "../../agents/_lib/render.ts";
import { resolveSupplyChainTarget } from "../../agents/_lib/supply-chain-target.ts";
import type { SupplyChainSyncProblem } from "../../agents/_lib/supply-chain-types.ts";
import { emitSupplyChainBrief } from "../../agents/supply-chain.ts";
import { loadSupplyChainConfig, type SupplyChainConfig } from "../../config/supply-chain-toml.ts";
import { getConnectorHealth } from "../../connectors/health.ts";
import { SUPPLY_CHAIN_SERVICE_ID } from "../../supplychain/types.ts";
import { loadSchedulerState } from "../../sync/scheduler-store.ts";
import { isOwnerWriteKind } from "../_lib/owner-kinds.ts";
import { type AgentsRpcContext, AgentsRpcError, newSessionId } from "./_shared.ts";
import { requireSupplyChainParams } from "./params-supply-chain.ts";

function configOf(configDir: string | undefined): SupplyChainConfig {
  if (configDir === undefined) {
    throw new AgentsRpcError(-32602, "agents.supplyChain: this gateway has no configuration");
  }
  const loaded = loadSupplyChainConfig(configDir);
  if (loaded.kind === "error") {
    throw new AgentsRpcError(-32602, `agents.supplyChain: ${loaded.message}`);
  }
  return loaded.config;
}

async function syncProblemOf(ctx: AgentsRpcContext): Promise<SupplyChainSyncProblem> {
  const host = (await ctx.githubHost?.()) ?? "dotcom";
  if (host === "enterprise") {
    return "The stored GitHub token is for an Enterprise Server. Only github.com is read, so nothing new comes in.";
  }
  if (host === "unreadable") {
    return "The stored GitHub address cannot be read, so the token is sent nowhere and nothing new comes in.";
  }
  const schedule = loadSchedulerState(ctx.db, SUPPLY_CHAIN_SERVICE_ID);
  if (schedule === null) {
    return "The daily read has not started: the first listed repository needs a GitHub token and a gateway restart.";
  }
  const { state, lastError } = getConnectorHealth(ctx.db, SUPPLY_CHAIN_SERVICE_ID);
  const why = lastError === undefined ? "." : `: ${hardenedPlain(lastError, 300)}`;
  // A run asked for by hand leaves the health "healthy" and the schedule paused.
  if (schedule.paused === 1 && state !== "paused") return "The daily read is paused.";
  switch (state) {
    case "paused":
      return `The daily read is paused${why}`;
    case "unauthenticated":
      return "GitHub refused the stored token at the last read (run `nimbus connector auth github`).";
    case "rate_limited":
      return "GitHub asked for a wait during the last read; a later one goes on from there.";
    case "degraded":
    case "error":
      return `The last read failed${why}`;
    case "not_configured":
      return "No GitHub token is stored, so nothing is read (run `nimbus connector auth github`).";
    case "healthy":
      return null;
  }
}

export async function handleSupplyChain(
  params: unknown,
  ctx: AgentsRpcContext,
): Promise<{ sessionId: string }> {
  if (ctx.caller === undefined || !isOwnerWriteKind(ctx.caller.kind)) {
    throw new AgentsRpcError(
      -32000,
      "ERR_AGENT_FORBIDDEN_CLIENT: agents.supplyChain is served only to the owner's own surfaces (the CLI and the desktop), on a connection that declared its kind",
    );
  }
  const { target } = requireSupplyChainParams(params);
  const config = configOf(ctx.configDir);
  // Waited for first: between finding a file by its digest and reading its row nothing may change it.
  const syncProblem = await syncProblemOf(ctx);
  const resolved = resolveSupplyChainTarget(ctx.db, config.repos, target);
  if (!resolved.ok) throw new AgentsRpcError(-32602, `agents.supplyChain: ${resolved.message}`);
  return emitSupplyChainBrief({
    db: ctx.db,
    scope: resolved.scope,
    config,
    syncProblem,
    notify: ctx.notify,
    sessionId: newSessionId("supply"),
  });
}
