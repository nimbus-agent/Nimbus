/** The model router's per-task routes (`llm.getRouterStatus`, gateway `LlmTaskStatus`). */

export interface RouterDecision {
  /** The preferred route's provider (`ollama`, `llamacpp`, or a remote provider's id). */
  readonly providerId: string;
  readonly modelName: string;
  readonly reason: string;
  /** Whether the preferred route answers its availability probe (gateway `LlmTaskStatus`). */
  readonly isAvailable?: boolean;
  /** When it does not: the route `generate()` actually falls back to. */
  readonly fallback?: { readonly providerId: string; readonly modelName: string };
}

export type LlmTaskType = "classification" | "reasoning" | "summarisation" | "agent_step";

export interface RouterStatusResult {
  readonly decisions: Readonly<Partial<Record<LlmTaskType, RouterDecision | undefined>>>;
}
