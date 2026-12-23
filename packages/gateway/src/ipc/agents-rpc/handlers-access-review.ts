// `agents.accessReview`: which AWS permissions and Okta applications nobody used (I72, I74). Only a `cli` or `ui` caller is served, checked before
// any work: the method is in `EXTERNAL_EXCLUDED_AGENT_METHODS` and `FORBIDDEN_OVER_LAN`, and its notifications are
// unicast. No synthesis runner is passed on, so no model sees it, whatever `[agents].synthesis` says.

import type { Database } from "bun:sqlite";
import { readAccessState } from "../../access/read.ts";
import { ACCESS_SERVICE_ID, type AccessState } from "../../access/types.ts";
import { oktaKnowsTarget } from "../../agents/_lib/access-review-okta.ts";
import { knowsTarget } from "../../agents/_lib/access-review-queries.ts";
import { hardenedPlain } from "../../agents/_lib/render.ts";
import { emitAccessReviewBrief } from "../../agents/access-review.ts";
import {
  type AccessReviewConfig,
  loadAccessReviewConfig,
} from "../../config/access-review-toml.ts";
import { getConnectorHealth } from "../../connectors/health.ts";
import { readOktaAccess } from "../../okta-access/read.ts";
import { OKTA_ACCESS_SERVICE_ID, type OktaAccessState } from "../../okta-access/types.ts";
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
  if (!loaded.config.aws && !loaded.config.okta) {
    throw refuse(
      "set `aws = true` or `okta = true` under [access_review] in nimbus.toml and restart the gateway",
    );
  }
  return loaded.config;
}

interface Source {
  readonly serviceId: string;
  readonly name: string;
  readonly connector: string;
}
const AWS: Source = { serviceId: ACCESS_SERVICE_ID, name: "AWS", connector: "aws" };
const OKTA: Source = { serviceId: OKTA_ACCESS_SERVICE_ID, name: "Okta", connector: "okta" };

function syncProblemOf(db: Database, { serviceId, name, connector }: Source): string | null {
  if (loadSchedulerState(db, serviceId) === null) {
    return `The read of ${name} has not started: it needs a stored ${name} credential and a gateway restart.`;
  }
  const { state, lastError } = getConnectorHealth(db, serviceId);
  const why = lastError === undefined ? "." : `: ${hardenedPlain(lastError, 300)}`;
  switch (state) {
    case "paused":
      return `The read of ${name} is paused${why}`;
    case "unauthenticated":
    case "degraded":
    case "error":
      return `The last read of ${name} failed${why}`;
    case "rate_limited":
      return `${name} asked for a wait during the last read; a later one goes on from there.`;
    case "not_configured":
      return `No ${name} credential is stored, so nothing is read (run \`nimbus connector auth ${connector}\`).`;
    case "healthy":
      return null;
  }
}

interface Stored {
  /** Undefined when AWS is off or was never read. */
  readonly aws: AccessState | undefined;
  readonly okta: OktaAccessState | undefined;
}

/** Which parts answer: those turned on, without one that does not know a target the other does. */
function partsFor(
  target: string | undefined,
  on: Pick<AccessReviewConfig, "aws" | "okta">,
  { aws, okta }: Stored,
): Pick<AccessReviewConfig, "aws" | "okta"> {
  if (target === undefined) return on;
  const inAws = aws !== undefined && knowsTarget(aws, target);
  const inOkta = okta !== undefined && oktaKnowsTarget(okta, target);
  if (inAws || inOkta) return { aws: inAws, okta: inOkta };
  const awsRead = !on.aws || (aws !== undefined && aws.run.inventoryAt !== null);
  const oktaRead = !on.okta || (okta !== undefined && okta.run.appsAt !== null);
  if (!awsRead || !oktaRead) return on;
  const places = [
    on.aws ? `no policy, user, role or group in AWS account ${aws?.run.account ?? ""}` : null,
    on.okta ? "no judged application or person in Okta" : null,
  ].filter((p) => p !== null);
  throw refuse(`${places.join(" and ")} is called ${hardenedPlain(target)}`);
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
  const stored: Stored = {
    aws: config.aws ? readAccessState(ctx.db) : undefined,
    okta: config.okta ? readOktaAccess(ctx.db) : undefined,
  };
  const parts = partsFor(target, config, stored);
  return emitAccessReviewBrief({
    aws: parts.aws,
    state: parts.aws ? stored.aws : undefined,
    okta: parts.okta ? { state: stored.okta, syncProblem: syncProblemOf(ctx.db, OKTA) } : null,
    rules: config,
    terraformRepoOf: (account) => config.terraform.find((t) => t.account === account)?.repo ?? null,
    target,
    syncProblem: parts.aws ? syncProblemOf(ctx.db, AWS) : null,
    now: Date.now(),
    notify: ctx.notify,
    sessionId: newSessionId("access"),
  });
}
