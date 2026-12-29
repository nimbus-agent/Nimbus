/**
 * How a question to a person ends when nobody answers it: its time is over, or whoever asked is gone
 * (their connection closed), whichever comes first. Every broker that asks a person ends its question
 * here, so each of them ends it as silence and never as a no.
 */
export interface QuestionEnd {
  /** How long the person has, in milliseconds. */
  readonly ms: number;
  /** Fires when whoever asked is gone; absent when the question is this computer's own. */
  readonly gone?: AbortSignal | undefined;
}

/** True when nobody is there to use an answer, or no time is left to give one: then do not ask. */
export function pointlessToAsk(end: QuestionEnd): boolean {
  return end.ms <= 0 || end.gone?.aborted === true;
}

/**
 * Call `over` once, when the question ends unanswered. The returned function calls that off, for the
 * moment an answer arrives. The timer is deliberately not `unref`'d: a promise that only an `unref`'d
 * timer settles makes `bun test` hang on Windows, and the gateway ends its process explicitly.
 */
export function armQuestionEnd(end: QuestionEnd, over: () => void): () => void {
  const off = (): void => {
    clearTimeout(timer);
    end.gone?.removeEventListener("abort", ends);
  };
  const ends = (): void => {
    off();
    over();
  };
  const timer = setTimeout(ends, end.ms);
  end.gone?.addEventListener("abort", ends, { once: true });
  return off;
}
