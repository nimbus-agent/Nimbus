/**
 * The owner stopped this answer (`engine.cancelStream`). Its own class, so no layer takes the aborted model call
 * for a failed one: a failure moves on to the next model or falls back to the agent, a stop ends the turn.
 */
export class AskStoppedError extends Error {
  override readonly name = "AskStoppedError";
  constructor() {
    super("Stream cancelled");
  }
}

/** Called between the steps of a turn, so a stop also holds back the step that would come next. */
export function throwIfAskStopped(signal: AbortSignal | undefined): void {
  if (signal?.aborted === true) throw new AskStoppedError();
}
