import { describe, expect, test } from "bun:test";
import { runTailCommand } from "./tail.ts";
import { harness, nextMacrotask } from "./testing/tail.test-helpers.ts";

describe("runTailCommand lifecycle", () => {
  test("--filter excludes a known category it did not name", async () => {
    const h = harness();
    const done = runTailCommand(["--filter", "sync"], h.deps);
    await nextMacrotask();
    h.handlers["connector.healthChanged"]?.({
      name: "github",
      health: "error",
      fromState: "healthy",
      reason: null,
      occurredAt: 1,
    });
    // POSITIVE CONTROL, in the same test and deliberately so. Asserting only that the excluded
    // event produced no output proves nothing: that assertion passes identically if the handler
    // was never registered at all, so on its own it cannot tell "the filter excluded it" from
    // "nothing was listening". Driving an INCLUDED event through the same handler map makes a live
    // registration a precondition of the pass, which is what gives the negative its meaning.
    h.handlers["gateway.event"]?.({
      kind: "sync.completed",
      ts: 1_789_300_000_000,
      payload: {
        serviceId: "slack",
        itemsUpserted: 14,
        itemsDeleted: 0,
        durationMs: 182,
        hasMore: false,
      },
    });
    expect(h.out).toHaveLength(1);
    expect(h.out[0]).toContain("[sync]");
    expect(h.out[0]).toContain("slack");
    expect(h.out.join("")).not.toContain("[connector]");
    process.emit("SIGINT");
    await done;
  });

  test("--filter oncall is accepted, and an oncall.briefPushed event renders its pointer line", async () => {
    const h = harness();
    const done = runTailCommand(["--filter", "oncall"], h.deps);
    await nextMacrotask();
    h.handlers["gateway.event"]?.({
      kind: "oncall.briefPushed",
      ts: 1_789_300_000_000,
      payload: { incidentId: "pagerduty:A", status: "ok" },
    });
    h.handlers["gateway.event"]?.({
      kind: "oncall.briefPushed",
      ts: 1_789_300_000_000,
      payload: { incidentId: "pagerduty:B", status: "failed" },
    });
    expect(h.out).toHaveLength(2);
    expect(h.out[0]).toContain(
      "[oncall] brief ready for pagerduty:A — nimbus oncall pushed pagerduty:A",
    );
    expect(h.out[1]).toContain("[oncall] brief FAILED for pagerduty:B");
    process.emit("SIGINT");
    await done;
  });

  test("--filter briefing renders briefing.ready; a future briefing.* kind is still shown", async () => {
    const h = harness();
    const done = runTailCommand(["--filter", "briefing"], h.deps);
    await nextMacrotask();
    h.handlers["gateway.event"]?.({
      kind: "briefing.ready",
      ts: 1_789_300_000_000,
      payload: {
        runId: "r1",
        firedBy: "schedule",
        headline: "3 meetings\nsecond line",
        counts: {},
      },
    });
    h.handlers["gateway.event"]?.({
      kind: "briefing.ready",
      ts: 1_789_300_000_000,
      payload: { runId: "r2" },
    });
    h.handlers["gateway.event"]?.({ kind: "briefing.futureThing", ts: 1, payload: { a: 1 } });
    expect(h.out).toHaveLength(3);
    expect(h.out[0]).toContain("[briefing] 3 meetings second line - nimbus briefing");
    expect(h.out[1]).toContain("[unknown: briefing.ready]");
    expect(h.out[2]).toContain("[unknown: briefing.futureThing]");
    process.emit("SIGINT");
    await done;
  });

  test("--filter incident renders incident.assembled with control characters stripped; a malformed one is shown as unknown", async () => {
    const h = harness();
    const done = runTailCommand(["--filter", "incident"], h.deps);
    await nextMacrotask();
    h.handlers["gateway.event"]?.({
      kind: "incident.assembled",
      ts: 1_789_300_000_000,
      payload: { recordId: "inc_ab12\n[forged]", version: 2, status: "open" },
    });
    h.handlers["gateway.event"]?.({
      kind: "incident.assembled",
      ts: 1,
      payload: { recordId: "x" },
    });
    expect(h.out).toHaveLength(2);
    expect(h.out[0]).toContain("[incident] inc_ab12 [forged] v2 open - nimbus incident show");
    expect(h.out[0]?.trimEnd().includes(String.fromCharCode(10))).toBe(false);
    expect(h.out[1]).toContain("[unknown: incident.assembled]");
    process.emit("SIGINT");
    await done;
  });

  test("--filter incident renders incident.finding counts; a malformed one is shown as unknown", async () => {
    const h = harness();
    const done = runTailCommand(["--filter", "incident"], h.deps);
    await nextMacrotask();
    h.handlers["gateway.event"]?.({
      kind: "incident.finding",
      ts: 1,
      payload: { opened: 2, cleared: 0 },
    });
    h.handlers["gateway.event"]?.({ kind: "incident.finding", ts: 1, payload: { opened: "2" } });
    expect(h.out).toHaveLength(2);
    expect(h.out[0]).toContain(
      "[incident] findings: 2 opened, 0 cleared - nimbus incident findings",
    );
    expect(h.out[1]).toContain("[unknown: incident.finding]");
    process.emit("SIGINT");
    await done;
  });

  test("--filter incident renders incident.updateDrafted with its count and the queue command", async () => {
    const h = harness();
    const done = runTailCommand(["--filter", "incident"], h.deps);
    await nextMacrotask();
    h.handlers["gateway.event"]?.({
      kind: "incident.updateDrafted",
      ts: 1_789_300_000_000,
      payload: { recordId: "inc_ab12\n[forged]", version: 3, queued: 2 },
    });
    h.handlers["gateway.event"]?.({
      kind: "incident.updateDrafted",
      ts: 1,
      payload: { recordId: "x" },
    });
    expect(h.out).toHaveLength(2);
    expect(h.out[0]).toContain(
      "[incident] update drafted for inc_ab12 [forged] v3 (2 waiting) - nimbus incident update --queued",
    );
    expect(h.out[1]).toContain("[unknown: incident.updateDrafted]");
    process.emit("SIGINT");
    await done;
  });

  test("incident.assembled is suppressed under --filter sync", async () => {
    const h = harness();
    const done = runTailCommand(["--filter", "sync"], h.deps);
    await nextMacrotask();
    h.handlers["gateway.event"]?.({
      kind: "incident.assembled",
      ts: 1,
      payload: { recordId: "inc_1", version: 1, status: "open" },
    });
    expect(h.out).toHaveLength(0);
    process.emit("SIGINT");
    await done;
  });

  test("briefing.ready is suppressed under --filter sync", async () => {
    const h = harness();
    const done = runTailCommand(["--filter", "sync"], h.deps);
    await nextMacrotask();
    h.handlers["gateway.event"]?.({
      kind: "briefing.ready",
      ts: 1,
      payload: { headline: "x" },
    });
    expect(h.out).toHaveLength(0);
    process.emit("SIGINT");
    await done;
  });

  test("oncall.briefPushed is suppressed under --filter sync (positive control included)", async () => {
    const h = harness();
    const done = runTailCommand(["--filter", "sync"], h.deps);
    await nextMacrotask();
    h.handlers["gateway.event"]?.({
      kind: "oncall.briefPushed",
      ts: 1,
      payload: { incidentId: "pagerduty:A", status: "ok" },
    });
    h.handlers["gateway.event"]?.({
      kind: "sync.completed",
      ts: 1,
      payload: {
        serviceId: "slack",
        itemsUpserted: 1,
        itemsDeleted: 0,
        durationMs: 1,
        hasMore: false,
      },
    });
    expect(h.out).toHaveLength(1);
    expect(h.out[0]).toContain("[sync]");
    process.emit("SIGINT");
    await done;
  });

  test("an UNKNOWN kind is shown even under a filter", async () => {
    // Deliberate: a stream that silently discards what it does not recognise is the failure this
    // design rejects. The plan review read this as "filtered out" — it is not.
    const h = harness();
    const done = runTailCommand(["--filter", "sync"], h.deps);
    await nextMacrotask();
    h.handlers["gateway.event"]?.({ kind: "some.future.kind", ts: 1, payload: {} });
    expect(h.out.join("")).toContain("unknown: some.future.kind");
    process.emit("SIGINT");
    await done;
  });
});
