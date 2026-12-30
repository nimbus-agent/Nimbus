// `agents.securityIncident`: what is known around one security incident. As for `agents.posture`, the id is resolved
// here so an unknown one is `-32602` before any work, and only a `cli` or `ui` caller is served: the method is in
// `EXTERNAL_EXCLUDED_AGENT_METHODS` and `FORBIDDEN_OVER_LAN`, and its notifications are unicast (I73).

import { awsSecuritySettingOf } from "../../agents/_lib/aws-security-coverage.ts";
import { DEFAULT_SINCE_MS } from "../../agents/_lib/security-incident-queries.ts";
import { resolveSecurityIncident } from "../../agents/_lib/security-incident-ref.ts";
import type { DeclaredService } from "../../agents/_lib/security-incident-services.ts";
import { emitSecurityIncidentBrief } from "../../agents/security-incident.ts";
import {
  loadNimbusServiceConfigsFromConfigDir,
  readSecurityProjectRepos,
} from "../../config/nimbus-toml.ts";
import { matchingRunbooks } from "../../runbook/runbook-run.ts";
import { buildServiceViews } from "../../servicecatalog/service-view.ts";
import { isOwnerWriteKind } from "../_lib/owner-kinds.ts";
import { type AgentsRpcContext, AgentsRpcError, newSessionId } from "./_shared.ts";
import { requireSecurityIncidentParams } from "./params-security-incident.ts";

/** The declared services, or `null` when a block is malformed: the brief then says services may be missing. */
function declaredOf(configDir: string | undefined): DeclaredService[] | null {
  if (configDir === undefined) return [];
  try {
    return [...loadNimbusServiceConfigsFromConfigDir(configDir).values()].map((c) => ({
      id: c.serviceId,
      pagerdutyServices: c.pagerdutyServices,
    }));
  } catch {
    return null;
  }
}

/** The owner's map of scanner projects to repositories, or why it cannot be read: the brief then says so. */
function projectReposOf(configDir: string | undefined) {
  if (configDir === undefined) return { projectRepos: {} };
  try {
    return { projectRepos: readSecurityProjectRepos(configDir) };
  } catch (err) {
    return {
      projectRepos: {},
      projectReposError: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function handleSecurityIncident(
  params: unknown,
  ctx: AgentsRpcContext,
): Promise<{ sessionId: string }> {
  if (ctx.caller === undefined || !isOwnerWriteKind(ctx.caller.kind)) {
    throw new AgentsRpcError(
      -32000,
      "ERR_AGENT_FORBIDDEN_CLIENT: agents.securityIncident is served only to the owner's own surfaces (the CLI and the desktop), on a connection that declared its kind",
    );
  }
  const { id, sinceMs } = requireSecurityIncidentParams(params);
  const { db, configDir } = ctx;
  const found = resolveSecurityIncident(db, id);
  if (!found.ok) throw new AgentsRpcError(-32602, `agents.securityIncident: ${found.message}`);
  return emitSecurityIncidentBrief({
    db,
    subject: found.subject,
    event: found.event,
    sinceMs: sinceMs ?? DEFAULT_SINCE_MS,
    views: buildServiceViews(db),
    declared: declaredOf(configDir),
    ...projectReposOf(configDir),
    guardduty: awsSecuritySettingOf(configDir, "guardduty"),
    runbooksFor: (record) => matchingRunbooks(configDir, record),
    now: Date.now(),
    notify: ctx.notify,
    sessionId: newSessionId("secincident"),
  });
}
