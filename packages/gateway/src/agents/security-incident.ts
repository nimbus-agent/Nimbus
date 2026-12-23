// `nimbus incident security <id>` (Phase 12 Wave 3): what is known around one security incident. Read-only: no write, no
// egress, no model outside the shared synthesis step, which may reword only `## Summary` and only with a local model.

import { emitBriefWithSynthesis } from "./_lib/emit-brief.ts";
import {
  buildSecurityIncidentBrief,
  type SecurityIncidentBuildContext,
} from "./_lib/security-incident-queries.ts";
import type { SecurityIncidentBrief } from "./_lib/security-incident-types.ts";
import type { SynthesisRunner } from "./_lib/synthesis-llm.ts";

export interface SecurityIncidentContext extends SecurityIncidentBuildContext {
  readonly notify: (method: string, params: unknown) => void;
  readonly sessionId: string;
  readonly runner?: SynthesisRunner;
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
    ...(ctx.runner === undefined ? {} : { runner: ctx.runner }),
    buildBrief: () => runSecurityIncident(ctx),
  });
}
