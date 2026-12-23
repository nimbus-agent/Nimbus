// `nimbus supply-chain <target>` (Phase 12 Wave 4, I70): what changed since the last release, who vouches for what is
// shipped, and which licence breaks the owner's rule. Read-only and from the index alone; no model ever sees it, so
// there is no synthesis runner to pass.

import type { Database } from "bun:sqlite";

import { emitBriefWithSynthesis } from "./_lib/emit-brief.ts";
import { buildSupplyChainBrief } from "./_lib/supply-chain-queries.ts";
import type { SupplyChainBrief, SupplyChainBuildContext } from "./_lib/supply-chain-types.ts";

export interface SupplyChainContext extends Omit<SupplyChainBuildContext, "now"> {
  readonly db: Database;
  readonly notify: (method: string, params: unknown) => void;
  readonly sessionId: string;
  readonly now?: () => number;
}

export function runSupplyChain(ctx: SupplyChainContext): SupplyChainBrief {
  const start = performance.now();
  const brief = buildSupplyChainBrief(ctx.db, { ...ctx, now: (ctx.now ?? Date.now)() });
  return { ...brief, latencyMs: Math.round(performance.now() - start) };
}

export function emitSupplyChainBrief(ctx: SupplyChainContext): Promise<{ sessionId: string }> {
  return emitBriefWithSynthesis({
    sessionId: ctx.sessionId,
    briefReadyMethod: "supplyChain.briefReady",
    briefErrorMethod: "supplyChain.briefError",
    notify: ctx.notify,
    buildBrief: () => runSupplyChain(ctx),
  });
}
