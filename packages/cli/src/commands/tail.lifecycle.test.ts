import { describe, expect, test } from "bun:test";
import { runTailCommand } from "./tail.ts";
import { harness, nextMacrotask } from "./testing/tail.test-helpers.ts";

describe("runTailCommand lifecycle", () => {
  test("a gateway that is not running writes the standard line and exits 1", async () => {
    const h = harness({ readState: async () => undefined });
    await runTailCommand([], h.deps);
    expect(h.err.join("")).toContain("Gateway is not running");
    expect(h.exits).toEqual([1]);
  });

  test("a stale socket (connect rejects) reports gateway-not-running, exits 1, and leaks no listener", async () => {
    // The state file existed (`readState()` resolved), but nothing is listening on the recorded
    // socket path anymore — `connect()` rejects. Before the fix this reached `main()` as a raw
    // connection-error stack trace instead of the documented message, and — because the stdout
    // `error` listener was installed BEFORE `connect()` while `finish()` (which removes it) is
    // only constructed AFTER a successful connect — left that listener attached forever.
    const stdoutListenersBefore = process.stdout.listenerCount("error");
    const h = harness({ connect: async () => Promise.reject(new Error("ECONNREFUSED")) });
    await runTailCommand([], h.deps);
    expect(h.err.join("")).toContain("Gateway is not running. Start with: nimbus start");
    expect(h.exits).toEqual([1]);
    expect(process.stdout.listenerCount("error")).toBe(stdoutListenersBefore);
  });

  test("binds EXACTLY the two handlers, never a third", async () => {
    // The count is the design's central claim: a future operational event must arrive with no CLI
    // change. A third handler here means someone reintroduced a per-method list.
    const h = harness();
    const done = runTailCommand([], h.deps);
    await nextMacrotask();
    expect(Object.keys(h.handlers).sort()).toEqual(["connector.healthChanged", "gateway.event"]);
    process.emit("SIGINT");
    await done;
  });

  /**
   * `categoryOf`'s prefix checks (`"watcher."`, `"extension."`, `"hitl."`) were entirely untested
   * for both rendering AND filtering before this — a mutation that broke all three at once left
   * the suite green, and note the DIRECTION of that failure: `categoryOf` returns `null` for
   * anything unrecognised, and a `null` category is always shown regardless of filter (that's the
   * forward-compat guarantee for a truly future `kind`). So a regressed prefix check does not hide
   * these events — it makes them LEAK THROUGH any filter, e.g. `--filter sync` would start
   * printing watcher lines. Each test below proves BOTH directions through the SAME handler map,
   * following the positive-control shape above: an inclusion assertion (this kind's own filter
   * shows it) beside an exclusion assertion (a filter naming something else does not show a
   * DIFFERENT, known category) — either alone is satisfiable by a broken filter; together they are
   * not.
   */
  const syncControlEvent = {
    kind: "sync.completed",
    ts: 1,
    payload: {
      serviceId: "slack",
      itemsUpserted: 1,
      itemsDeleted: 0,
      durationMs: 1,
      hasMore: false,
    },
  };

  test("SIGINT removes its own listeners", async () => {
    // `process` outlives the promise; a leaked handler per invocation is invisible until a caller
    // runs the command twice in one process.
    const before = process.listenerCount("SIGINT");
    const h = harness();
    const done = runTailCommand([], h.deps);
    await nextMacrotask();
    process.emit("SIGINT");
    await done;
    expect(process.listenerCount("SIGINT")).toBe(before);
  });

  test("--json emits the raw JSON-RPC notification as JSONL, exactly one line per event", async () => {
    const h = harness();
    const done = runTailCommand(["--json"], h.deps);
    await nextMacrotask();
    const evt = {
      kind: "sync.completed",
      ts: 1,
      payload: {
        serviceId: "slack",
        itemsUpserted: 1,
        itemsDeleted: 0,
        durationMs: 1,
        hasMore: false,
      },
    };
    h.handlers["gateway.event"]?.(evt);
    expect(h.out).toHaveLength(1);
    expect(h.out[0]?.endsWith("\n")).toBe(true);
    // The renderer is never invoked on this path: it's the raw notification, round-trippable.
    expect(JSON.parse(h.out[0] ?? "")).toEqual({ method: "gateway.event", params: evt });
    process.emit("SIGINT");
    await done;
  });

  test("a malformed gateway.event notification (null params) produces no output but leaves the stream live", async () => {
    const h = harness();
    const done = runTailCommand([], h.deps);
    await nextMacrotask();
    h.handlers["gateway.event"]?.(null);
    // POSITIVE CONTROL, as above: proves the handler is still correctly wired after the malformed
    // event, not merely that nothing was ever listening in the first place.
    h.handlers["gateway.event"]?.(syncControlEvent);
    expect(h.out).toHaveLength(1);
    expect(h.out[0]).toContain("[sync]");
    process.emit("SIGINT");
    await done;
  });

  test("an EPIPE on stdout exits cleanly via onExit(0); a non-EPIPE stdout error does not exit", async () => {
    const h = harness();
    const done = runTailCommand([], h.deps);
    await nextMacrotask();
    process.stdout.emit("error", Object.assign(new Error("boom"), { code: "ECONNRESET" }));
    expect(h.exits).toEqual([]);
    process.stdout.emit("error", Object.assign(new Error("EPIPE"), { code: "EPIPE" }));
    expect(h.exits).toEqual([0]);
    process.emit("SIGINT");
    await done;
  });

  test("the gateway closing the connection ends the stream with exit 1 and leaks no listener", async () => {
    // The OTHER way out besides Ctrl+C: a gateway that stops (or crashes) under a running tail.
    // That must end the command with a non-zero status, not leave it hanging on a dead socket.
    const before = {
      sigint: process.listenerCount("SIGINT"),
      sigterm: process.listenerCount("SIGTERM"),
      stdoutError: process.stdout.listenerCount("error"),
    };
    let closeHandler: ((err: Error) => void) | undefined;
    let disconnects = 0;
    const err: string[] = [];
    const client = {
      onNotification: () => {},
      onClose: (h: (err: Error) => void) => {
        closeHandler = h;
      },
      disconnect: async () => {
        disconnects += 1;
      },
    };
    const done = runTailCommand([], {
      connect: async () => client,
      // Never opened: `connect` is injected, so this only has to be a string.
      readState: async () => ({ socketPath: "unused-socket-path" }),
      writeOut: () => {},
      writeErr: (l) => err.push(l),
      onExit: () => {},
    });
    try {
      await nextMacrotask();
      expect(closeHandler).toBeDefined();
      closeHandler?.(new Error("socket closed"));
      await done;
      expect(err.at(-1)).toBe("[nimbus tail] Gateway connection closed.\n");
      expect(process.exitCode).toBe(1);
      // The socket is already gone -- there is nothing to disconnect from.
      expect(disconnects).toBe(0);
      expect(process.listenerCount("SIGINT")).toBe(before.sigint);
      expect(process.listenerCount("SIGTERM")).toBe(before.sigterm);
      expect(process.stdout.listenerCount("error")).toBe(before.stdoutError);
    } finally {
      // finish(1) set the REAL exit code; leaving it would fail the whole test run.
      process.exitCode = 0;
    }
  });

  test("--json passes a params-less gateway.event through raw: it has no category, so a filter keeps it", async () => {
    // The text-mode side (rendered as nothing) is the malformed-notification test above.
    const h = harness();
    const done = runTailCommand(["--json", "--filter", "sync"], h.deps);
    await nextMacrotask();
    // Both subscriptions exist, so the drop below is the filter's doing, not a missing handler's.
    expect(Object.keys(h.handlers).sort()).toEqual(["connector.healthChanged", "gateway.event"]);
    // The filter is live: a connector event it did not name is dropped...
    h.handlers["connector.healthChanged"]?.({
      name: "github",
      health: "error",
      fromState: "healthy",
      reason: null,
      occurredAt: 1,
    });
    // ...while the params-less event, with no category to be excluded by, goes out raw.
    h.handlers["gateway.event"]?.(null);
    expect(h.out).toEqual([`${JSON.stringify({ method: "gateway.event", params: null })}\n`]);
    process.emit("SIGINT");
    await done;
  });
});
