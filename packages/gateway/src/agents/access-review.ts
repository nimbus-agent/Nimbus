// `nimbus access unused` (Phase 12 Wave 4, I72): which AWS permissions nobody used. Read-only and from the index
// alone; no model ever sees it, so there is no synthesis runner to pass.

import { buildAccessReviewBrief } from "./_lib/access-review-queries.ts";
import type { AccessReviewBrief, AccessReviewBuildContext } from "./_lib/access-review-types.ts";
import { emitBriefWithSynthesis } from "./_lib/emit-brief.ts";

export interface AccessReviewContext extends AccessReviewBuildContext {
  readonly notify: (method: string, params: unknown) => void;
  readonly sessionId: string;
}

export function runAccessReview(ctx: AccessReviewBuildContext): AccessReviewBrief {
  const start = performance.now();
  const brief = buildAccessReviewBrief(ctx);
  return { ...brief, latencyMs: Math.round(performance.now() - start) };
}

export function emitAccessReviewBrief(ctx: AccessReviewContext): Promise<{ sessionId: string }> {
  return emitBriefWithSynthesis({
    sessionId: ctx.sessionId,
    briefReadyMethod: "accessReview.briefReady",
    briefErrorMethod: "accessReview.briefError",
    notify: ctx.notify,
    buildBrief: () => runAccessReview(ctx),
  });
}
