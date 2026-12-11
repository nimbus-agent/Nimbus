// packages/cli/src/commands/tail.egress.test.ts
import { describe, expect, test } from "bun:test";
import type { IPCClient } from "../ipc-client/index.ts";
import { parseTailArgs, renderEvent, runTailCommand, type TailCommandDeps } from "./tail.ts";

const TS = 1_789_300_000_000;

function harness() {
  const out: string[] = [];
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
    writeErr: () => {},
    onExit: () => {},
  };
  return { deps, out, handlers };
}

const nextMacrotask = (): Promise<void> => new Promise((r) => setImmediate(r));

describe("nimbus tail: egress.appended", () => {
  test("egress.appended renders head and row count", () => {
    const line = renderEvent("gateway.event", {
      kind: "egress.appended",
      ts: TS,
      payload: { headId: 4812, rowCount: 3 },
    });
    expect(line).toContain("[egress]    head 4812 (3 rows)");
  });

  test("a malformed egress.appended payload falls back to the raw line", () => {
    const line = renderEvent("gateway.event", {
      kind: "egress.appended",
      ts: TS,
      payload: { headId: "x" },
    });
    expect(line).toContain("[unknown: egress.appended]");
    expect(line).toContain('"headId":"x"');
  });

  test("--filter egress keeps egress.appended and drops other kinds", async () => {
    const h = harness();
    const done = runTailCommand(["--filter", "egress"], h.deps);
    await nextMacrotask();
    h.handlers["gateway.event"]?.({
      kind: "sync.completed",
      ts: TS,
      payload: { serviceId: "slack", itemsUpserted: 1, itemsDeleted: 0, durationMs: 5 },
    });
    h.handlers["gateway.event"]?.({
      kind: "egress.appended",
      ts: TS,
      payload: { headId: 9, rowCount: 1 },
    });
    expect(h.out).toHaveLength(1);
    expect(h.out[0]).toContain("[egress]");
    expect(h.out.join("")).not.toContain("[sync]");
    process.emit("SIGINT");
    await done;
  });

  test("egress appears in the usage text's category list", () => {
    expect(parseTailArgs([]).categories).toContain("egress");
    expect(() => parseTailArgs(["--help"])).toThrow(/egress/);
  });
});
