// `agents.security`: the ranked open findings of a service, repo, team or the whole index. The scope
// is resolved HERE, before the brief starts (as `handleExcellence` does): `emitBriefWithSynthesis`
// reports a failure only as `security.briefError`, so an unknown target must be `-32602` up front.
// Local socket only: `agents.security` is in `EXTERNAL_EXCLUDED_AGENT_METHODS` and `FORBIDDEN_OVER_LAN`,
// and the handler itself serves only a `cli` or `ui` caller (the owner-write kinds; `editor`, `mcp`,
// `unknown` and the rest are refused before any work, and so is a call with no caller).

import { awsSecuritySettingOf } from "../../agents/_lib/aws-security-coverage.ts";
import { resolveSecurityScope } from "../../agents/_lib/security-queries.ts";
import { emitSecurityBrief } from "../../agents/security.ts";
import { loadNimbusSecurityFromConfigDir } from "../../config/nimbus-toml.ts";
import { buildServiceViews } from "../../servicecatalog/service-view.ts";
import { isOwnerWriteKind } from "../_lib/owner-kinds.ts";
import { type AgentsRpcContext, AgentsRpcError, newSessionId } from "./_shared.ts";
import { requireSecurityParams } from "./params-security.ts";

export async function handleSecurity(
  params: unknown,
  ctx: AgentsRpcContext,
): Promise<{ sessionId: string }> {
  if (ctx.caller === undefined || !isOwnerWriteKind(ctx.caller.kind)) {
    throw new AgentsRpcError(
      -32000,
      "ERR_AGENT_FORBIDDEN_CLIENT: agents.security is served only to the owner's own surfaces (the CLI and the desktop), on a connection that declared its kind",
    );
  }
  const input = requireSecurityParams(params);
  const views = buildServiceViews(ctx.db);
  const resolved = resolveSecurityScope(views, input);
  if (!resolved.ok) throw new AgentsRpcError(-32602, `agents.security: ${resolved.message}`);
  const projectRepos =
    ctx.configDir === undefined
      ? {}
      : loadNimbusSecurityFromConfigDir(ctx.configDir).securityProjectRepos;
  return emitSecurityBrief(input, {
    db: ctx.db,
    views,
    projectRepos,
    securityHub: awsSecuritySettingOf(ctx.configDir, "security_hub"),
    notify: ctx.notify,
    sessionId: newSessionId("security"),
    ...(ctx.runner === undefined ? {} : { runner: ctx.runner }),
  });
}
