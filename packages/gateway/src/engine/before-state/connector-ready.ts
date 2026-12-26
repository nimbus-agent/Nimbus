// packages/gateway/src/engine/before-state/connector-ready.ts

/** How long a prompt may wait for its connector to start, on top of the time its read then gets. */
export const CONNECTOR_START_WAIT_MS = 20_000;

export interface ReadyTimers {
  set(fn: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

/**
 * Waits for the connectors to be running before a before-state read's own clock starts. A connector
 * started for the read used to spend that clock starting up, so the first approval after an idle
 * period showed `unavailable (timeout)`. Starting a connector reads nothing from its service. A
 * start that fails or takes longer than the wait is left to the read that follows, which reports it.
 */
export async function waitForConnectors(
  ready: (() => Promise<void> | undefined) | undefined,
  timers: ReadyTimers,
): Promise<void> {
  if (ready === undefined) return;
  let handle: unknown;
  const waited = new Promise<void>((resolve) => {
    handle = timers.set(resolve, CONNECTOR_START_WAIT_MS);
  });
  try {
    const started = (async () => ready())().catch(() => undefined);
    await Promise.race([started, waited]);
  } finally {
    timers.clear(handle);
  }
}
