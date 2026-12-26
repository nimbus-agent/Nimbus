// `nimbus incident security <id>` (Phase 12 Wave 3): what is known around one security incident. Read-only and from the
// index alone. It names colleagues, so no model ever sees it and there is no synthesis runner to pass (I73 (f)).

import { emitBriefWithSynthesis } from "./_lib/emit-brief.ts";
import {
  buildSecurityIncidentBrief,
  type SecurityIncidentBuildContext,
} from "./_lib/security-incident-queries.ts";
import type { SecurityIncidentBrief } from "./_lib/security-incident-types.ts";

export interface SecurityIncidentContext extends SecurityIncidentBuildContext {
  readonly notify: (method: string, params: unknown) => void;
  readonly sessionId: string;
}

export function runSecurityIncident(ctx: SecurityIncidentBuildContext): SecurityIncidentBrief {
  const start = performance.now();
  const brief = buildSecurityIncidentBrief(ctx);
  return { ...brief, latencyMs: Math.round(performance.now() - start) };
}

export function emitSecurityIncidentBrief(
  ctx: SecurityIncidentContext,
): Promise<{ sessionId: string }> {
  return emitBriefWithSynthesis({
    sessionId: ctx.sessionId,
    briefReadyMethod: "securityIncident.briefReady",
    briefErrorMethod: "securityIncident.briefError",
    notify: ctx.notify,
    buildBrief: () => runSecurityIncident(ctx),
  });
}
