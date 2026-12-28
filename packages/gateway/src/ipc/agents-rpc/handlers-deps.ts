// `agents.depsUpdate` (Phase 12 slice 7, U10): what each open dependency-bot PR changes for the owner, scored. Served
// only to the owner's own surfaces (`cli`, `ui`); every other kind, and a call with no caller, is refused before any
// work. An unknown or ambiguous `--service` is `-32602` here, before the brief starts (`emitBriefWithSynthesis`
// reports a later failure only as `depsUpdate.briefError`). Local socket only: in `EXTERNAL_EXCLUDED_AGENT_METHODS`
// and `FORBIDDEN_OVER_LAN`, and its notifications go to the caller alone (`UNICAST_AGENT_METHODS`).
//
// The upstream read (invariant I66) runs only through the deps-read slot's executor. A demo gateway, `--offline` and
// an unbound slot each make no call, and the brief says which: `demo`, `offline`, `unavailable`.

import { loadDepsProjectRepos } from "../../agents/_lib/deps-queries.ts";
import { resolveDepsService } from "../../agents/_lib/deps-sections.ts";
import { type DepsUpstreamSource, emitDepsUpdateBrief } from "../../agents/deps-update.ts";
import { listOwnGithubRepos } from "../../servicecatalog/github-watched-repos.ts";
import { buildServiceViews } from "../../servicecatalog/service-view.ts";
import { isOwnerWriteKind } from "../_lib/owner-kinds.ts";
import { type AgentsRpcContext, AgentsRpcError, newSessionId } from "./_shared.ts";
import { requireDepsUpdateParams } from "./params-deps.ts";

/** Where section 6 comes from, in order of precedence: demo, the owner's `--offline`, an unbound slot, live. */
function upstreamSource(ctx: AgentsRpcContext, offline: boolean): DepsUpstreamSource {
  if (ctx.demo === true) return { mode: "demo" };
  if (offline) return { mode: "offline" };
  const handle = ctx.depsRead?.current();
  if (handle === undefined) return { mode: "unavailable" };
  const { db, configDir } = ctx;
  return {
    mode: "live",
    deps: {
      execute: (action) => handle.executor.execute(action),
      githubIsDotcom: handle.githubIsDotcom,
      // The reader calls this for every request, so a repository indexed or watched since the brief started is refused too.
      ownRepos: () => listOwnGithubRepos(db, configDir),
    },
  };
}

export async function handleDepsUpdate(
  params: unknown,
  ctx: AgentsRpcContext,
): Promise<{ sessionId: string }> {
  if (ctx.caller === undefined || !isOwnerWriteKind(ctx.caller.kind)) {
    throw new AgentsRpcError(
      -32000,
      "ERR_AGENT_FORBIDDEN_CLIENT: agents.depsUpdate is served only to the owner's own surfaces (the CLI and the desktop), on a connection that declared its kind",
    );
  }
  const { offline, ...input } = requireDepsUpdateParams(params);
  if (input.service !== undefined) {
    const resolved = resolveDepsService(buildServiceViews(ctx.db), input.service);
    if (!resolved.ok) throw new AgentsRpcError(-32602, `agents.depsUpdate: ${resolved.message}`);
  }
  return emitDepsUpdateBrief(input, {
    db: ctx.db,
    projectRepos: loadDepsProjectRepos(ctx.configDir),
    upstream: upstreamSource(ctx, offline),
    notify: ctx.notify,
    sessionId: newSessionId("deps"),
    ...(ctx.runner === undefined ? {} : { runner: ctx.runner }),
  });
}
