// `nimbus security <target>`: the ranked open findings of one service, repo, team or the whole index,
// read from the local `security_finding` projection. Read-only: no write, no egress, no model outside the
// shared synthesis step (which may rewrite only `## Summary`). The scope is resolved by the IPC handler
// before the brief starts; a scope that does not resolve here throws, so `briefError` reports it.

import type { Database } from "bun:sqlite";

import type { ServiceView } from "../servicecatalog/service-view.ts";
import type { AwsSecuritySetting } from "./_lib/aws-security-coverage.ts";
import { emitBriefWithSynthesis } from "./_lib/emit-brief.ts";
import { buildSecurityBrief } from "./_lib/security-queries.ts";
import type { SecurityBrief, SecurityInput } from "./_lib/security-types.ts";
import type { SynthesisRunner } from "./_lib/synthesis-llm.ts";

export type SecurityContext = {
  readonly db: Database;
  readonly views: readonly ServiceView[];
  /** `[security.project_repos]`: `<source>:<id>` to `<forge>:<owner>/<repo>`. */
  readonly projectRepos: Readonly<Record<string, string>>;
  readonly securityHub: AwsSecuritySetting;
  readonly notify: (method: string, params: unknown) => void;
  readonly sessionId: string;
  readonly runner?: SynthesisRunner;
  readonly now?: () => number;
};

export function runSecurity(input: SecurityInput, ctx: SecurityContext): Promise<SecurityBrief> {
  const start = performance.now();
  const now = (ctx.now ?? Date.now)();
  const brief = buildSecurityBrief(ctx.db, input, {
    views: ctx.views,
    projectRepos: ctx.projectRepos,
    securityHub: ctx.securityHub,
    now,
  });
  return Promise.resolve({ ...brief, latencyMs: Math.round(performance.now() - start) });
}

export function emitSecurityBrief(
  input: SecurityInput,
  ctx: SecurityContext,
): Promise<{ sessionId: string }> {
  return emitBriefWithSynthesis({
    sessionId: ctx.sessionId,
    briefReadyMethod: "security.briefReady",
    briefErrorMethod: "security.briefError",
    notify: ctx.notify,
    ...(ctx.runner === undefined ? {} : { runner: ctx.runner }),
    buildBrief: () => runSecurity(input, ctx),
  });
}
