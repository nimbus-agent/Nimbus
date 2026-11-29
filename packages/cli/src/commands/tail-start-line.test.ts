import { describe, expect, it } from "bun:test";

import { runTailCommand, type TailClient, type TailCommandDeps } from "./tail.ts";

// P2-25: a follow-only stream is silent until an event arrives; the start line says it is live.
describe("nimbus tail start line", () => {
  it("writes a 'Following gateway events' line to stderr, nothing extra to stdout", async () => {
    const out: string[] = [];
    const err: string[] = [];
    let onClose: ((e: Error) => void) | undefined;
    const client: TailClient = {
      onNotification: () => {},
      onClose: (h) => {
        onClose = h;
      },
      disconnect: async () => {},
    };
    const deps: TailCommandDeps = {
      connect: async () => client,
      readState: async () => ({ socketPath: "/tmp/x.sock" }),
      writeOut: (l) => out.push(l),
      writeErr: (l) => err.push(l),
      onExit: () => {},
    };
    const done = runTailCommand([], deps);
    await new Promise((r) => setTimeout(r, 0));
    onClose?.(new Error("closed"));
    await done;
    process.exitCode = 0;
    expect(err[0]).toBe("Following gateway events (Ctrl-C to stop)…\n");
    expect(out).toEqual([]);
  });
});
