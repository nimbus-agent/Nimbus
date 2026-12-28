/** Fitting a prompt into a route's context window: truncate it, or move to a route it fits. */

import type { LlmGenerateOptions, ModelRoute } from "../types.ts";

/** The share of a context window a prompt may fill before it counts as overflowing. */
export const CONTEXT_OVERFLOW_THRESHOLD = 0.85;
export const TOKENS_PER_CHAR = 4;

export function midTruncate(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const keep = Math.floor(maxChars / 2);
  return `${text.slice(0, keep)}\n[...truncated...]\n${text.slice(-keep)}`;
}

export async function fitPromptOrFallback(
  opts: LlmGenerateOptions,
  route: ModelRoute,
  enforceAirGap: boolean,
  findFallback: (estimatedTokens: number) => Promise<ModelRoute | undefined>,
): Promise<
  | { kind: "opts"; opts: LlmGenerateOptions }
  | { kind: "route"; route: ModelRoute; opts: LlmGenerateOptions }
> {
  const contextWindow = route.meta.contextWindow;
  if (contextWindow === undefined) {
    return { kind: "opts", opts };
  }
  const estimatedTokens = Math.ceil(opts.prompt.length / TOKENS_PER_CHAR);
  const tokenLimit = Math.floor(contextWindow * CONTEXT_OVERFLOW_THRESHOLD);
  if (estimatedTokens <= tokenLimit) {
    return { kind: "opts", opts };
  }
  const truncated = {
    ...opts,
    prompt: midTruncate(opts.prompt, tokenLimit * TOKENS_PER_CHAR),
  };
  if (opts.task === "summarisation" || opts.task === "classification") {
    return { kind: "opts", opts: truncated };
  }
  // Defensive, unreachable via `generate()` today (the walk already drops non-local routes under
  // air-gap). Truncating a NON-local prompt would still send it off the machine, so that case is
  // refused; a local overflowing route with no fitting fallback truncates instead (below).
  if (enforceAirGap && !route.provider.isLocal) {
    throw new Error(
      `Prompt exceeds provider context window and air-gap mode prevents remote fallback`,
    );
  }
  const fallback = await findFallback(estimatedTokens);
  if (fallback !== undefined) {
    return { kind: "route", route: fallback, opts };
  }
  return { kind: "opts", opts: truncated };
}
