import type { runComputer } from "../computer.ts";

export function deps(over: Partial<Parameters<typeof runComputer>[1]> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const codes: number[] = [];
  const calls: Array<{ method: string; params: unknown }> = [];
  const notifs = new Map<string, (params: unknown) => unknown>();
  const signal: { handlers: Array<() => void>; fire: () => void } = {
    handlers: [],
    fire: () => {
      for (const h of [...signal.handlers]) h();
    },
  };
  const client = {
    onNotification: (m: string, h: (p: unknown) => unknown) => {
      notifs.set(m, h);
    },
    call: async (method: string, params: unknown) => {
      calls.push({ method, params });
      if (method === "computer.sessionOpen") {
        return { status: "open", sessionId: "sess-1" };
      }
      if (method === "computer.sessionStatus") {
        // Already closed on the FIRST poll (a clean, owner-initiated close) so a test that does
        // not care about the watch loop's own behaviour resolves immediately with exit code 0,
        // without ever needing `sleep` to be called.
        return {
          sessions: [
            {
              sessionId: "sess-1",
              lane: "browser",
              openedAt: 0,
              closedAt: 1,
              closeReason: "owner",
              taintedAt: null,
              actionsUsed: 0,
              open: false,
            },
          ],
        };
      }
      return { matched: true };
    },
  };
  const base = {
    runWithClient: async <T>(fn: (c: typeof client) => Promise<T>) => fn(client),
    ask: async () => true,
    sink: { out: (s: string) => out.push(s), err: (s: string) => err.push(s) },
    setExitCode: (c: number) => codes.push(c),
    sleep: async () => {},
    tty: () => ({ stdin: true, stdout: true }),
    // Captured, never attached to the real process: a listener left on `process` after a test
    // would change how the TEST RUNNER itself responds to Ctrl-C. `signal.fire()` raises it.
    onSignal: (handler: () => void) => {
      signal.handlers.push(handler);
      return () => {
        signal.handlers = signal.handlers.filter((h) => h !== handler);
      };
    },
    ...over,
  };
  return {
    out,
    err,
    codes,
    calls,
    notifs,
    signal,
    d: base as never,
  };
}
