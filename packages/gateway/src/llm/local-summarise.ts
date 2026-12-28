import type { LlmRouter } from "./router.ts";

/**
 * One summarisation by a LOCAL model, or `null` when there is none. `selectProvider` only expresses
 * a preference (it returns the remote provider when no local one answers), so locality is checked
 * here, before the prompt is dispatched: checking the result afterwards would report egress that
 * had already happened.
 */
export async function summariseLocally(router: LlmRouter, prompt: string): Promise<string | null> {
  const provider = await router.selectProvider("summarisation", { preferLocal: true });
  if (provider === undefined) return null;
  if (!provider.isLocal) return null;
  const result = await provider.generate({ task: "summarisation", prompt, temperature: 0 });
  return result.text;
}
