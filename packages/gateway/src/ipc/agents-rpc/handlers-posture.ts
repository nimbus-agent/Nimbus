// `agents.posture`: the open risks of a cloud account, a cluster or a declared target. As for `agents.security`, the target
// is resolved here so an unknown one is `-32602` before any work, and only a `cli` or `ui` caller is served: the method is
// in `EXTERNAL_EXCLUDED_AGENT_METHODS` and `FORBIDDEN_OVER_LAN`, and its notifications are unicast.

import { awsSecuritySettingOf } from "../../agents/_lib/aws-security-coverage.ts";
import { resolvePostureScope } from "../../agents/_lib/posture-scope.ts";
import { indexedAccounts } from "../../agents/_lib/posture-sources.ts";
import type { PostureService } from "../../agents/_lib/posture-types.ts";
import { emitPostureBrief } from "../../agents/posture.ts";
import {
  loadNimbusSecurityFromConfigDir,
  loadNimbusServiceConfigsFromConfigDir,
} from "../../config/nimbus-toml.ts";
import { loadPostureTargetsFromConfigDir, type PostureTarget } from "../../config/posture-toml.ts";
import { loadNimbusTrivyFromConfigDir } from "../../config/trivy-toml.ts";
import { forgeRepoUrns } from "../../security/findings/normalize.ts";
import { isOwnerWriteKind } from "../_lib/owner-kinds.ts";
import { type AgentsRpcContext, AgentsRpcError, newSessionId } from "./_shared.ts";
import { requirePostureParams } from "./params-posture.ts";

function targetsOf(configDir: string | undefined): PostureTarget[] {
  if (configDir === undefined) return [];
  try {
    return loadPostureTargetsFromConfigDir(configDir);
  } catch (e) {
    const why = e instanceof Error ? e.message : String(e);
    throw new AgentsRpcError(-32602, `agents.posture: ${why}`);
  }
}

/** The declared services, or `null` when a block is malformed: the brief then says no blast radius is known. */
function servicesOf(configDir: string | undefined): PostureService[] | null {
  if (configDir === undefined) return [];
  try {
    return [...loadNimbusServiceConfigsFromConfigDir(configDir).values()].map((c) => ({
      id: c.serviceId,
      repos: forgeRepoUrns(c.repos.map((r) => `${r.provider}:${r.providerId}`)),
      dependsOn: c.dependsOn,
    }));
  } catch {
    return null;
  }
}

export async function handlePosture(
  params: unknown,
  ctx: AgentsRpcContext,
): Promise<{ sessionId: string }> {
  if (ctx.caller === undefined || !isOwnerWriteKind(ctx.caller.kind)) {
    throw new AgentsRpcError(
      -32000,
      "ERR_AGENT_FORBIDDEN_CLIENT: agents.posture is served only to the owner's own surfaces (the CLI and the desktop), on a connection that declared its kind",
    );
  }
  const input = requirePostureParams(params);
  const { configDir } = ctx;
  const resolved = resolvePostureScope(ctx.db, targetsOf(configDir), input.target);
  if (!resolved.ok) throw new AgentsRpcError(-32602, `agents.posture: ${resolved.message}`);
  const { scope } = resolved;
  const named =
    scope.kind === "account" ? indexedAccounts(ctx.db).filter((a) => a.name === scope.name) : [];
  return emitPostureBrief(input, {
    db: ctx.db,
    scope,
    services: servicesOf(configDir),
    projectRepos:
      configDir === undefined
        ? {}
        : loadNimbusSecurityFromConfigDir(configDir).securityProjectRepos,
    trivyEnabled: configDir === undefined || loadNimbusTrivyFromConfigDir(configDir).enabled,
    guardduty: awsSecuritySettingOf(configDir, "guardduty"),
    securityHub: awsSecuritySettingOf(configDir, "security_hub"),
    accountsNamed: new Set(named.map((a) => a.id)).size,
    notify: ctx.notify,
    sessionId: newSessionId("posture"),
    ...(ctx.runner === undefined ? {} : { runner: ctx.runner }),
  });
}
