/** A search's time limit and cancel signal, as one thing a slow listing can be raced against. */

export const STOPPED = Symbol("search stopped");

export type SearchStop = {
  aborted(): boolean;
  expired(): boolean;
  /** `work`, or {@link STOPPED} when the search is cancelled or out of time first. */
  race<T>(work: Promise<T>): Promise<T | typeof STOPPED>;
  dispose(): void;
};

export function createSearchStop(
  millis: number,
  signal: AbortSignal | undefined,
  now: () => number = () => performance.now(),
): SearchStop {
  const deadline = now() + millis;
  const stopped = Promise.withResolvers<typeof STOPPED>();
  let timedOut = false;
  const fire = (): void => stopped.resolve(STOPPED);
  // A timer can fire a little before the clock says so: once it has, the search is out of time.
  const timer = setTimeout(() => {
    timedOut = true;
    fire();
  }, millis);
  signal?.addEventListener("abort", fire, { once: true });
  return {
    aborted: () => signal?.aborted === true,
    expired: () => timedOut || now() >= deadline,
    race: (work) => Promise.race([work, stopped.promise]),
    dispose: () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", fire);
    },
  };
}
