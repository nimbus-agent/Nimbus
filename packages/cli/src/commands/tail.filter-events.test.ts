import { describe, expect, test } from "bun:test";
import { runTailCommand } from "./tail.ts";
import { harness, nextMacrotask } from "./testing/tail.test-helpers.ts";

describe("runTailCommand lifecycle", () => {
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

  test("watcher.fired: included by a filter naming it, excluded from one that does not", async () => {
    const h = harness();
    const done = runTailCommand(["--filter", "watcher"], h.deps);
    await nextMacrotask();
    h.handlers["gateway.event"]?.({
      kind: "watcher.fired",
      ts: 1,
      payload: {
        watcherId: "w1",
        name: "release watcher",
        summary: "3 commits landed",
        firedAt: 1,
      },
    });
    h.handlers["connector.healthChanged"]?.({
      name: "github",
      health: "error",
      fromState: "healthy",
      reason: null,
      occurredAt: 1,
    });
    expect(h.out).toHaveLength(1);
    expect(h.out[0]).toContain("[watcher]");
    expect(h.out[0]).toContain("release watcher");
    expect(h.out[0]).toContain("3 commits landed");
    expect(h.out.join("")).not.toContain("[connector]");
    process.emit("SIGINT");
    await done;
  });

  // The critical direction: a filter that does NOT name `watcher` must exclude a `watcher.fired`
  // event specifically (not just fail to include it — `categoryOf` returning `null` for a broken
  // prefix check would ALSO leave this event showing, since an uncategorised event is always
  // shown. Only a correctly-derived "watcher" category gets it excluded here). Paired with the
  // `sync.completed` positive control so the run is proven live.
  test("watcher.fired IS excluded (not merely uncategorised) by a filter that does not name it", async () => {
    const h = harness();
    const done = runTailCommand(["--filter", "sync"], h.deps);
    await nextMacrotask();
    h.handlers["gateway.event"]?.({
      kind: "watcher.fired",
      ts: 1,
      payload: {
        watcherId: "w1",
        name: "release watcher",
        summary: "3 commits landed",
        firedAt: 1,
      },
    });
    h.handlers["gateway.event"]?.(syncControlEvent);
    expect(h.out).toHaveLength(1);
    expect(h.out[0]).toContain("[sync]");
    expect(h.out.join("")).not.toContain("watcher");
    process.emit("SIGINT");
    await done;
  });

  test("extension.stateChanged: included by a filter naming it, excluded from one that does not", async () => {
    const h = harness();
    const done = runTailCommand(["--filter", "extension"], h.deps);
    await nextMacrotask();
    h.handlers["gateway.event"]?.({
      kind: "extension.stateChanged",
      ts: 1,
      payload: {
        extensionId: "nimbus-web-clipper",
        action: "update",
        ok: false,
        error: "signature_failed",
      },
    });
    h.handlers["connector.healthChanged"]?.({
      name: "github",
      health: "error",
      fromState: "healthy",
      reason: null,
      occurredAt: 1,
    });
    expect(h.out).toHaveLength(1);
    expect(h.out[0]).toContain("[extension]");
    expect(h.out[0]).toContain("nimbus-web-clipper");
    expect(h.out[0]).toContain("failed: signature_failed");
    expect(h.out.join("")).not.toContain("[connector]");
    process.emit("SIGINT");
    await done;
  });

  test("extension.stateChanged IS excluded (not merely uncategorised) by a filter that does not name it", async () => {
    const h = harness();
    const done = runTailCommand(["--filter", "sync"], h.deps);
    await nextMacrotask();
    h.handlers["gateway.event"]?.({
      kind: "extension.stateChanged",
      ts: 1,
      payload: {
        extensionId: "nimbus-web-clipper",
        action: "update",
        ok: false,
        error: "signature_failed",
      },
    });
    h.handlers["gateway.event"]?.(syncControlEvent);
    expect(h.out).toHaveLength(1);
    expect(h.out[0]).toContain("[sync]");
    expect(h.out.join("")).not.toContain("extension");
    process.emit("SIGINT");
    await done;
  });

  test("hitl.requested: included by a filter naming it, excluded from one that does not", async () => {
    const h = harness();
    const done = runTailCommand(["--filter", "hitl"], h.deps);
    await nextMacrotask();
    h.handlers["gateway.event"]?.({
      kind: "hitl.requested",
      ts: 1,
      payload: { requestId: "req-9", actionType: "slack.message.post" },
    });
    h.handlers["connector.healthChanged"]?.({
      name: "github",
      health: "error",
      fromState: "healthy",
      reason: null,
      occurredAt: 1,
    });
    expect(h.out).toHaveLength(1);
    expect(h.out[0]).toContain("[hitl]");
    expect(h.out[0]).toContain("req-9");
    expect(h.out[0]).toContain("slack.message.post");
    expect(h.out.join("")).not.toContain("[connector]");
    process.emit("SIGINT");
    await done;
  });

  test("hitl.requested IS excluded (not merely uncategorised) by a filter that does not name it", async () => {
    const h = harness();
    const done = runTailCommand(["--filter", "sync"], h.deps);
    await nextMacrotask();
    h.handlers["gateway.event"]?.({
      kind: "hitl.requested",
      ts: 1,
      payload: { requestId: "req-9", actionType: "slack.message.post" },
    });
    h.handlers["gateway.event"]?.(syncControlEvent);
    expect(h.out).toHaveLength(1);
    expect(h.out[0]).toContain("[sync]");
    expect(h.out.join("")).not.toContain("req-9");
    process.emit("SIGINT");
    await done;
  });

  test("hitl.resolved: included by a filter naming it, excluded from one that does not", async () => {
    const h = harness();
    const done = runTailCommand(["--filter", "hitl"], h.deps);
    await nextMacrotask();
    h.handlers["gateway.event"]?.({
      kind: "hitl.resolved",
      ts: 1,
      payload: { requestId: "req-9", approved: false, reason: "owner denied" },
    });
    h.handlers["connector.healthChanged"]?.({
      name: "github",
      health: "error",
      fromState: "healthy",
      reason: null,
      occurredAt: 1,
    });
    expect(h.out).toHaveLength(1);
    expect(h.out[0]).toContain("[hitl]");
    expect(h.out[0]).toContain("req-9");
    expect(h.out[0]).toContain("rejected");
    expect(h.out[0]).toContain("owner denied");
    expect(h.out.join("")).not.toContain("[connector]");
    process.emit("SIGINT");
    await done;
  });

  test("hitl.resolved IS excluded (not merely uncategorised) by a filter that does not name it", async () => {
    const h = harness();
    const done = runTailCommand(["--filter", "sync"], h.deps);
    await nextMacrotask();
    h.handlers["gateway.event"]?.({
      kind: "hitl.resolved",
      ts: 1,
      payload: { requestId: "req-9", approved: false, reason: "owner denied" },
    });
    h.handlers["gateway.event"]?.(syncControlEvent);
    expect(h.out).toHaveLength(1);
    expect(h.out[0]).toContain("[sync]");
    expect(h.out.join("")).not.toContain("req-9");
    process.emit("SIGINT");
    await done;
  });
});
