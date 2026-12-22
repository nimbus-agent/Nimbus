import type { IPCClient } from "../../ipc-client/index.ts";
import type { TailCommandDeps } from "../tail.ts";

export function harness(over: Partial<TailCommandDeps> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const exits: number[] = [];
  const handlers: Record<string, (p: unknown) => void> = {};
  const client = {
    onNotification: (m: string, h: (p: unknown) => void) => {
      handlers[m] = h;
    },
    onClose: (_h: () => void) => {},
    disconnect: async () => {},
  } as unknown as IPCClient;
  const deps: TailCommandDeps = {
    connect: async () => client,
    readState: async () => ({ socketPath: "/tmp/fake.sock" }),
    writeOut: (l) => out.push(l),
    writeErr: (l) => err.push(l),
    onExit: (c) => exits.push(c),
    ...over,
  };
  return { deps, out, err, exits, handlers };
}

/**
 * `runTailCommand` genuinely awaits `readState()` then `connect()` before it registers any
 * handler — real production behavior against a real Gateway socket. A caller that calls it and
 * inspects side effects on the very next synchronous line (no `await` in between) is checking
 * before that registration has had a chance to run: an `await`/`.then()` continuation, even on
 * an already-settled promise, is never visible to code still running in the same tick. A single
 * macrotask yield (`setImmediate`, not `Promise.resolve()` — a microtask-only yield is coupled
 * to exactly how many `await`s the implementation happens to have today) drains whatever is
 * pending regardless, so it stays correct if that chain grows a third `await` later.
 */
export function nextMacrotask(): Promise<void> {
  return new Promise((r) => setImmediate(r));
}
