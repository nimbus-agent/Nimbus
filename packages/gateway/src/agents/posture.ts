// `nimbus posture <target>` (Phase 12 Wave 2): the open cloud, runtime and infrastructure-as-code risks of one target,
// ranked by severity x exploitability x blast radius x criticality. Read-only: no write, no egress, no model outside the
// shared synthesis step, which may rewrite only `## Summary` and only with a local model.

import type { Database } from "bun:sqlite";

import { emitBriefWithSynthesis } from "./_lib/emit-brief.ts";
import { buildPostureBrief, type PostureBuildContext } from "./_lib/posture-queries.ts";
import type { PostureBrief, PostureInput } from "./_lib/posture-types.ts";
import type { SynthesisRunner } from "./_lib/synthesis-llm.ts";

export type PostureContext = Omit<PostureBuildContext, "now"> & {
  readonly db: Database;
  /** How many indexed accounts have the name asked for. */
  readonly accountsNamed: number;
  readonly notify: (method: string, params: unknown) => void;
  readonly sessionId: string;
  readonly runner?: SynthesisRunner;
  readonly now?: () => number;
};

export function runPosture(input: PostureInput, ctx: PostureContext): Promise<PostureBrief> {
  const start = performance.now();
  const now = (ctx.now ?? Date.now)();
  const brief = buildPostureBrief(ctx.db, input, { ...ctx, now }, ctx.accountsNamed);
  return Promise.resolve({ ...brief, latencyMs: Math.round(performance.now() - start) });
}

export function emitPostureBrief(
  input: PostureInput,
  ctx: PostureContext,
): Promise<{ sessionId: string }> {
  return emitBriefWithSynthesis({
    sessionId: ctx.sessionId,
    briefReadyMethod: "posture.briefReady",
    briefErrorMethod: "posture.briefError",
    notify: ctx.notify,
    ...(ctx.runner === undefined ? {} : { runner: ctx.runner }),
    buildBrief: () => runPosture(input, ctx),
  });
}
