import type { PlanResult } from "../planner.ts";
import type { ExplainPartial } from "./explain.ts";
import { runAskLog } from "./log.ts";

/** The registry's "no such tool" failure: the planned connector tool is not listed (its server never came up). */
export function isToolUnavailableError(e: unknown): boolean {
  return e instanceof Error && e.message === "Tool not found";
}

/**
 * Planned action types the fallback may stand in for: read-only searches only. A write (`file.move`,
 * owner-approved through the gate) that fails must surface as a failure — answering "from your
 * indexed data instead" would hide that the approved action never ran.
 */
const READ_ONLY_FALLBACK_TYPES: ReadonlySet<string> = new Set(["filesystem_search_files"]);

function isReadOnlyPlan(plan: PlanResult): boolean {
  return (
    plan.kind === "actions" &&
    plan.actions.length > 0 &&
    plan.actions.every((a) => READ_ONLY_FALLBACK_TYPES.has(a.type))
  );
}

/** What the fallback needs from `run-ask.ts` (injected: this module must not import the facade). */
export type ToolFallbackDeps<R extends { reply: string }> = {
  readonly canConverse: boolean;
  readonly answer: () => Promise<R>;
};

/**
 * Runs `dispatch`; when a planned action's tool cannot be resolved (typically the filesystem
 * connector's child exited on start) it falls back to the existing read-only conversational/index
 * path for the SAME question and says so in one line, so the user gets an answer instead of an
 * exit 1. Only the "Tool not found" failure is caught: a HITL denial returns a reply and any other
 * connector error still propagates, as does this one when no conversational path exists.
 */
export async function dispatchWithToolFallback<R extends { reply: string }>(
  plan: PlanResult,
  partial: ExplainPartial,
  p: { readonly stream: boolean; readonly sendChunk: (text: string) => void },
  dispatch: () => Promise<{ reply: string }>,
  deps: ToolFallbackDeps<R>,
): Promise<{ reply: string } | R> {
  try {
    return await dispatch();
  } catch (e) {
    if (!isToolUnavailableError(e) || !deps.canConverse || !isReadOnlyPlan(plan)) {
      throw e;
    }
    const tool = plan.kind === "actions" ? (plan.actions[0]?.type ?? "the tool") : "the tool";
    const note = `Note: file search was unavailable (the filesystem connector did not list ${tool}); answering from your indexed data instead.`;
    runAskLog.warn({ tool }, "planned tool not found; falling back to the conversational answer");
    if (p.stream) {
      p.sendChunk(`\n${note}\n\n`);
    }
    partial.stage = "model";
    const result = await deps.answer();
    return { ...result, reply: `${note}\n\n${result.reply}` };
  }
}
