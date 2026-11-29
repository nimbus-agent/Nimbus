import type { SynthInput } from "./brief-kinds.ts";
import {
  deterministicRenderForTest,
  type SynthesisOutcome,
  type SynthesizeOpts,
  synthesize,
  synthesizeWithRendererForTest,
} from "./synthesize.ts";

export { reservedExtractionFailed } from "./synthesize.ts";

/** One line of real prose, so a test's EMPTY-state fixture still has something for a model to rewrite. */
export const PROSE_LINE = "Findings were located in the index for this request.";

/** The real deterministic renderer plus one prose line: `synthesize` skips a brief with none (BUG-08). */
export function renderWithProse(brief: SynthInput, opts?: { omitReserved?: boolean }): string {
  const base = deterministicRenderForTest(brief, opts);
  return `${base}\n\n${PROSE_LINE}`;
}

/**
 * `synthesize` for tests that exercise the RUNNER plumbing (prompt, footers, provenance, contract
 * guard) against the empty-state fixtures this suite is built on. The production guard declines to
 * prompt a model for a brief with no prose, so these fixtures are given one line. With no runner
 * this is the real `synthesize`, byte for byte.
 */
export function synthesizeWithProse(
  brief: SynthInput,
  opts: SynthesizeOpts = {},
): Promise<SynthesisOutcome> {
  if (opts.runner === undefined) return synthesize(brief, opts);
  return synthesizeWithRendererForTest(brief, opts, renderWithProse);
}

/** The name `synthesize.test.ts` imports it under, so its call sites read as they always did. */
export { synthesizeWithProse as synthesize };
