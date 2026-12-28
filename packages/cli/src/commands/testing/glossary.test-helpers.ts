import type { IPCClient } from "../../ipc-client/index.ts";

interface RecordedCall {
  method: string;
  params: unknown;
}

/**
 * Duck-typed fake matching the handful of `IPCClient` members `glossary.ts`
 * actually calls. DI, not `mock.module` — no module is intercepted, so this
 * cannot leak into other files in the combined `bun test packages/cli/src` run.
 */
export function makeFakeIpcClient(
  callImpl?: (method: string, params: unknown) => Promise<unknown>,
): {
  client: IPCClient;
  calls: RecordedCall[];
  fire: (method: string, params: unknown) => void;
  fireClose: (err: Error) => void;
  liveHandlers: () => number;
} {
  const calls: RecordedCall[] = [];
  // Sets, not a single handler per method — the real `IPCClient` keeps a Set,
  // and a fake that silently replaced a second registration would hide exactly
  // the leak `liveHandlers` exists to catch.
  const handlers = new Map<string, Set<(params: unknown) => void>>();
  const closeHandlers = new Set<(err: Error) => void>();
  const fake = {
    call: async (method: string, params: unknown): Promise<unknown> => {
      calls.push({ method, params });
      return callImpl === undefined ? { sessionId: "s1" } : callImpl(method, params);
    },
    onNotification: (method: string, handler: (params: unknown) => void): void => {
      const set = handlers.get(method) ?? new Set<(params: unknown) => void>();
      set.add(handler);
      handlers.set(method, set);
    },
    offNotification: (method: string, handler: (params: unknown) => void): void => {
      handlers.get(method)?.delete(handler);
    },
    onClose: (handler: (err: Error) => void): void => {
      closeHandlers.add(handler);
    },
    offClose: (handler: (err: Error) => void): void => {
      closeHandlers.delete(handler);
    },
  };
  const fire = (method: string, params: unknown): void => {
    for (const handler of [...(handlers.get(method) ?? [])]) handler(params);
  };
  /** Simulate the transport dying — what `IPCClient.onClose` reports. */
  const fireClose = (err: Error): void => {
    for (const handler of [...closeHandlers]) handler(err);
  };
  /** Total live handlers, so a test can prove teardown actually removed them. */
  const liveHandlers = (): number => {
    let n = closeHandlers.size;
    for (const set of handlers.values()) n += set.size;
    return n;
  };
  return { client: fake as unknown as IPCClient, calls, fire, fireClose, liveHandlers };
}

/** The `glossary.briefReady` payload that answers the call {@link makeFakeIpcClient} gave session `s1`. */
export function previewReady(findings: unknown): {
  sessionId: string;
  brief: string;
  findings: unknown;
} {
  return { sessionId: "s1", brief: "# Glossary", findings };
}
