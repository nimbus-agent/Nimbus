import { pointInTimeInstruction } from "./point-in-time.ts";

/** How a turn's question, context and prior turns become the one prompt both execution paths share. */

/** The instant the model answers for, ahead of the question; identity on an ordinary turn. */
export function withPointInTimeInstruction(prompt: string, atMs: number | undefined): string {
  return atMs === undefined ? prompt : `${pointInTimeInstruction(atMs)}\n\n${prompt}`;
}

// @mastra/core ≥1.40 types agent.generate/stream via MessageListInput, which only
// accepts properly-discriminated model messages (a `tool` role can no longer carry
// plain string content). Prior turns are only ever persisted as user/assistant
// (see persistConversationTurn), so we narrow to those two roles here.
type ConversationMessage =
  | { role: "user"; content: string }
  | { role: "assistant"; content: string };

export type PromptArg = string | ConversationMessage[];

/** Recalled memory first, then the indexed context; either may be absent. */
export function joinContext(
  recall: string | undefined,
  local: string | undefined,
): string | undefined {
  const parts = [recall, local].filter((x): x is string => x !== undefined && x.trim() !== "");
  return parts.length === 0 ? undefined : parts.join("\n\n");
}

/**
 * Build the prompt text, optionally prefixed with a relational-traversal nudge and local context.
 * The nudge names tools, so it is only for a model that has them: one that has none writes the call
 * out as its answer.
 */
export function buildPromptText(
  trimmed: string,
  localContext: string | undefined,
  hasTools: boolean,
): string {
  const relational =
    /\b(connected to|related to|linked to|what caused|who is involved|knowledge graph)\b/i.test(
      trimmed,
    );
  const incidentOrGraph =
    relational ||
    /\b(incident|outage|sev-?[12]|on-?call|page(d|ing)?|pagerduty|firefight|rollback|post-?mortem)\b/i.test(
      trimmed,
    );
  const prompt =
    hasTools && incidentOrGraph
      ? `The user may be asking about relationships between indexed items (including incidents). If you have a concrete item id from searchLocalIndex, call traverseGraph before answering.\n\n${trimmed}`
      : trimmed;
  if (localContext === undefined || localContext.trim() === "") {
    return prompt;
  }
  return `${localContext.trim()}\n\nUser question:\n${prompt}`;
}

/** Fold prior turns + the current prompt into the agent/router prompt argument. */
export function buildPromptArg(
  promptWithContext: string,
  priorTurns: ReadonlyArray<{ role: "user" | "assistant" | "tool"; text: string }>,
): PromptArg {
  if (priorTurns.length === 0) {
    return promptWithContext;
  }
  return [
    ...priorTurns.map(
      (t): ConversationMessage =>
        t.role === "assistant"
          ? { role: "assistant", content: t.text }
          : { role: "user", content: t.text },
    ),
    { role: "user" as const, content: promptWithContext },
  ];
}
