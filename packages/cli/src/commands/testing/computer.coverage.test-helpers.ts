import type { ComputerClient, RunComputerDeps } from "../computer.ts";

/**
 * Branches `computer.test.ts` leaves unexercised: duration rendering without a zero unit, the
 * fallbacks a malformed broadcast renders, the respond wiring of both prompt kinds, a second
 * interrupt landing in the poll SLEEP, the `sessions`/`close` failure and non-closed paths, and the
 * production signal registrar. Everything except the two production-default checks at the end runs
 * through injected deps; nothing reaches a gateway and no real signal is raised.
 */

interface StatusEntry {
  readonly sessionId: string;
  readonly lane: string;
  readonly closedAt: number | null;
  readonly closeReason: string | null;
  readonly actionsUsed: number;
  readonly open: boolean;
}

export function entry(over: Partial<StatusEntry> = {}): StatusEntry {
  return {
    sessionId: "sess-c",
    lane: "browser",
    closedAt: 1,
    closeReason: null,
    actionsUsed: 0,
    open: false,
    ...over,
  };
}

type Notify = (method: string, params: unknown) => Promise<unknown>;
type CallImpl = (method: string, params: unknown, notify: Notify) => unknown;

interface Controls {
  readonly out: string[];
  readonly err: string[];
  readonly codes: number[];
  readonly calls: Array<{ method: string; params: unknown }>;
  readonly fireSignal: () => void;
}

/**
 * A fake gateway client plus every injected seam. `callImpl` answers each RPC and may raise a
 * broadcast through `notify`, which runs the handler the command registered for it.
 */
export function harness(
  callImpl: CallImpl,
  over: (c: Controls) => Partial<RunComputerDeps> = () => ({}),
): Controls & { deps: RunComputerDeps } {
  const out: string[] = [];
  const err: string[] = [];
  const codes: number[] = [];
  const calls: Array<{ method: string; params: unknown }> = [];
  const handlers = new Map<string, (params: unknown) => unknown>();
  const signalHandlers = new Set<() => void>();
  const notify: Notify = async (method, params) => handlers.get(method)?.(params);
  const client: ComputerClient = {
    onNotification: (method, handler) => {
      handlers.set(method, handler);
    },
    call: async (method, params) => {
      calls.push({ method, params });
      return callImpl(method, params, notify);
    },
  };
  const controls: Controls = {
    out,
    err,
    codes,
    calls,
    fireSignal: () => {
      for (const h of [...signalHandlers]) h();
    },
  };
  const deps: RunComputerDeps = {
    runWithClient: async <T>(fn: (c: ComputerClient) => Promise<T>) => fn(client),
    ask: async () => true,
    sink: { out: (s) => out.push(s), err: (s) => err.push(s) },
    setExitCode: (c) => codes.push(c),
    sleep: async () => {},
    tty: () => ({ stdin: true, stdout: true }),
    onSignal: (handler) => {
      signalHandlers.add(handler);
      return () => {
        signalHandlers.delete(handler);
      };
    },
    ...over(controls),
  };
  return { ...controls, deps };
}

/** A gateway that opens `sess-c` and reports `status(poll)` for each status poll. */
export function openThen(status: (poll: number) => StatusEntry): CallImpl {
  let polls = 0;
  return (method) => {
    if (method === "computer.sessionOpen") return { status: "open", sessionId: "sess-c" };
    if (method === "computer.sessionStatus") {
      polls += 1;
      return { sessions: [status(polls)] };
    }
    return { status: "closed" };
  };
}

export const methods = (c: Controls): string[] => c.calls.map((x) => x.method);
