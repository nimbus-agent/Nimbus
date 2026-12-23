// `agents.accessReview`: which AWS permissions nobody used (I71). Only a `cli` or `ui` caller is served, checked before
// any work: the method is in `EXTERNAL_EXCLUDED_AGENT_METHODS` and `FORBIDDEN_OVER_LAN`, and its notifications are
// unicast. No synthesis runner is passed on, so no model sees it, whatever `[agents].synthesis` says.

import type { Database } from "bun:sqlite";
import { readAccessState } from "../../access/read.ts";
import { ACCESS_SERVICE_ID } from "../../access/types.ts";
import { knowsTarget } from "../../agents/_lib/access-review-queries.ts";
import { hardenedPlain } from "../../agents/_lib/render.ts";
import { emitAccessReviewBrief } from "../../agents/access-review.ts";
import {
  type AccessReviewConfig,
  loadAccessReviewConfig,
} from "../../config/access-review-toml.ts";
import { getConnectorHealth } from "../../connectors/health.ts";
import { loadSchedulerState } from "../../sync/scheduler-store.ts";
import { isOwnerWriteKind } from "../_lib/owner-kinds.ts";
import { type AgentsRpcContext, AgentsRpcError, newSessionId } from "./_shared.ts";
import { requireAccessReviewParams } from "./params-access-review.ts";

const refuse = (message: string): AgentsRpcError =>
  new AgentsRpcError(-32602, `agents.accessReview: ${message}`);

function configOf(configDir: string | undefined): AccessReviewConfig {
  if (configDir === undefined) throw refuse("this gateway has no configuration");
  const loaded = loadAccessReviewConfig(configDir);
  if (loaded.kind === "error") throw refuse(loaded.message);
  if (!loaded.config.aws) {
    throw refuse("set `aws = true` under [access_review] in nimbus.toml and restart the gateway");
  }
  return loaded.config;
}

function syncProblemOf(db: Database): string | null {
  if (loadSchedulerState(db, ACCESS_SERVICE_ID) === null) {
    return "The read of AWS has not started: it needs a stored AWS credential and a gateway restart.";
  }
  const { state, lastError } = getConnectorHealth(db, ACCESS_SERVICE_ID);
  const why = lastError === undefined ? "." : `: ${hardenedPlain(lastError, 300)}`;
  switch (state) {
    case "paused":
      return `The read of AWS is paused${why}`;
    case "unauthenticated":
    case "degraded":
    case "error":
      return `The last read of AWS failed${why}`;
    case "rate_limited":
      return "AWS asked for a wait during the last read; a later one goes on from there.";
    case "not_configured":
      return "No AWS credential is stored, so nothing is read (run `nimbus connector auth aws`).";
    case "healthy":
      return null;
  }
}

export async function handleAccessReview(
  params: unknown,
  ctx: AgentsRpcContext,
): Promise<{ sessionId: string }> {
  if (ctx.caller === undefined || !isOwnerWriteKind(ctx.caller.kind)) {
    throw new AgentsRpcError(
      -32000,
      "ERR_AGENT_FORBIDDEN_CLIENT: agents.accessReview is served only to the owner's own surfaces (the CLI and the desktop), on a connection that declared its kind",
    );
  }
  const { target } = requireAccessReviewParams(params);
  const config = configOf(ctx.configDir);
  const state = readAccessState(ctx.db);
  const known = state !== undefined && state.run.inventoryAt !== null;
  if (target !== undefined && known && !knowsTarget(state, target)) {
    throw refuse(
      `no policy, user, role or group called ${hardenedPlain(target)} is known in AWS account ${state.run.account}`,
    );
  }
  return emitAccessReviewBrief({
    state,
    rules: config,
    terraformRepoOf: (account) => config.terraform.find((t) => t.account === account)?.repo ?? null,
    target,
    syncProblem: syncProblemOf(ctx.db),
    now: Date.now(),
    notify: ctx.notify,
    sessionId: newSessionId("access"),
  });
}
