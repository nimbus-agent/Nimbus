// The small per-turn helpers `runAsk` uses around its route: whether the gateway is demo-rooted, the demo
// variant of the no-LLM error, and the latency record. Moved out of `run-ask.ts` unchanged (Phase 12 slice 5
// offsets that baselined file); `run-ask.ts` is the caller.
import { GatewayAgentUnavailableError } from "../gateway-agent-error.ts";
import { runAskLog } from "./log.ts";
import type { RunAskParams } from "./param-types.ts";

/**
 * Whether this turn runs on a demo-rooted gateway (I41). DERIVED from the required `paths` — never a second flag a
 * caller could set differently, and never the env var — so every `runAsk` caller (the IPC handler and ChatOps alike)
 * is demo-aware without having to remember to be. In the demo, connector auth/sync are refused and the org is seeded
 * by `nimbus demo`, so the real-install empty-index and no-LLM guidance are both wrong there.
 */
export function isDemo(p: RunAskParams): boolean {
  return p.paths.demo === true;
}

/**
 * On a demo gateway, every `no_api_key` refusal — whichever route raised it (the classifier, the
 * conversational turn, or `--devil`'s own guard) — is re-raised as the demo variant of the no-LLM
 * guidance. Done in `runAsk`, the one exit every ask client shares, rather than in any client: the
 * CLI's `ask`, the REPL, the TUI (`engine.askStream`) and `nimbus prove "<q>"` all reach `runAsk`,
 * and a per-client swap had already missed three of those four.
 */
export function demoAwareAskError(p: RunAskParams, e: unknown): unknown {
  return isDemo(p) && e instanceof GatewayAgentUnavailableError ? e.asDemo() : e;
}

/**
 * Records this call's wall-clock duration for telemetry. Best-effort exactly like `recordExplainSafely`: a
 * recorder failure must never change what the caller receives or throws.
 */
export function recordLatencySafely(p: RunAskParams, startedAt: number): void {
  if (p.agentLatencyRecorder === undefined) {
    return;
  }
  try {
    p.agentLatencyRecorder.record(Date.now() - startedAt);
  } catch (e) {
    runAskLog.warn(
      { err: e },
      "failed to record agent-invocation latency; the answer is unaffected",
    );
  }
}

/** Why this turn skips the classifier and answers conversationally, or `undefined` when it does not. */
export function forcedConversationalReason(
  p: Pick<RunAskParams, "devil" | "pointInTimeMs" | "computerSessionId">,
): string | undefined {
  if (p.devil === true) return "devil mode bypasses the classifier";
  if (p.pointInTimeMs !== undefined) return "point-in-time mode bypasses the classifier";
  // A turn that named a computer-use session must reach the agent that drives it, never a plan.
  if (p.computerSessionId !== undefined) return "a computer-use turn bypasses the classifier";
  return undefined;
}

/** Whether anything here can hold a conversation: an agent, or a preferred local model. */
export function canUseConversation(p: RunAskParams): boolean {
  return p.conversationalAgent !== undefined || p.llmRouter?.prefersLocal() === true;
}
