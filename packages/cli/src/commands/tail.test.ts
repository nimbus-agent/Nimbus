// packages/cli/src/commands/tail.test.ts
import { describe, expect, test } from "bun:test";
import type { IPCClient } from "../ipc-client/index.ts";
import { parseTailArgs, renderEvent, runTailCommand, type TailCommandDeps } from "./tail.ts";

describe("parseTailArgs", () => {
  test("defaults to every category and human output", () => {
    const a = parseTailArgs([]);
    expect(a.categories).toEqual([
      "connector",
      "watcher",
      "sync",
      "extension",
      "hitl",
      "oncall",
      "briefing",
      "incident",
    ]);
    expect(a.json).toBe(false);
  });

  test("accepts a COMMA-SEPARATED list", () => {
    expect(parseTailArgs(["--filter", "connector,sync"]).categories).toEqual(["connector", "sync"]);
  });

  test("is REPEATABLE and unions the results", () => {
    expect(parseTailArgs(["--filter", "watcher", "--filter", "hitl"]).categories).toEqual([
      "watcher",
      "hitl",
    ]);
  });

  test("an unknown category FAILS FAST naming the valid set", () => {
    // A filter that silently matches nothing is indistinguishable from a quiet system — the exact
    // failure this command exists to prevent.
    expect(() => parseTailArgs(["--filter", "foobar"])).toThrow(/connector, watcher, sync/);
  });

  test("a --filter that resolves to ZERO categories FAILS FAST naming the valid set", () => {
    // The same failure class as the unknown-category check above, arrived at from the other
    // side: nothing was rejected by name, but nothing was selected either. Before this, both
    // `,` and `" , "` split into all-blank parts, `picked` stayed empty, and empty `picked` fell
    // back to ALL_CATEGORIES — a script assembling the flag value programmatically and landing on
    // an empty/comma-only string got an unfiltered firehose with no signal anything went wrong.
    expect(() => parseTailArgs(["--filter", ","])).toThrow(/connector, watcher, sync/);
    expect(() => parseTailArgs(["--filter", " , "])).toThrow(/connector, watcher, sync/);
  });

  test("a --filter with no value at all still fails as before (unchanged by the zero-category check)", () => {
    // `flagValue` already rejects a missing/blank value before the zero-category check is ever
    // reached, on a DIFFERENT message — pinning that this fix didn't change what a bare `--filter`
    // or `--filter ""` does.
    expect(() => parseTailArgs(["--filter"])).toThrow(/requires a value/);
    expect(() => parseTailArgs(["--filter", ""])).toThrow(/requires a value/);
  });

  test("--help throws the usage text, which states follow-only", () => {
    expect(() => parseTailArgs(["--help"])).toThrow(/follow-only/);
  });

  test("-h is a synonym for --help", () => {
    expect(() => parseTailArgs(["-h"])).toThrow(/follow-only/);
  });

  test("--json sets the json flag without changing the default categories", () => {
    const a = parseTailArgs(["--json"]);
    expect(a.json).toBe(true);
    expect(a.categories).toEqual([
      "connector",
      "watcher",
      "sync",
      "extension",
      "hitl",
      "oncall",
      "briefing",
      "incident",
    ]);
  });

  test("an unknown --flag fails fast naming it", () => {
    expect(() => parseTailArgs(["--foo"])).toThrow(/Unknown flag: --foo/);
  });

  test("a bare positional argument fails fast naming it", () => {
    expect(() => parseTailArgs(["extra"])).toThrow(/Unexpected argument: extra/);
  });

  test("a duplicate category within one --filter value is deduped, not appended twice", () => {
    expect(parseTailArgs(["--filter", "connector,connector"]).categories).toEqual(["connector"]);
  });
});

describe("renderEvent", () => {
  test("renders a health change in the desktop's field names", () => {
    const line = renderEvent("connector.healthChanged", {
      name: "github",
      health: "degraded",
      fromState: "healthy",
      reason: "rate limited",
      occurredAt: 1_789_300_000_000,
    });
    expect(line).toContain("[connector]");
    expect(line).toContain("github");
    expect(line).toContain("healthy -> degraded");
    expect(line).toContain("rate limited");
  });

  test("renders a sync completion with item deltas", () => {
    const line = renderEvent("gateway.event", {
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
    expect(line).toContain("[sync]");
    expect(line).toContain("slack");
    expect(line).toContain("+14");
  });

  test("renders a watcher firing with its name and summary", () => {
    const line = renderEvent("gateway.event", {
      kind: "watcher.fired",
      ts: 1_789_300_000_000,
      payload: {
        watcherId: "w-42",
        name: "release branch watcher",
        summary: "3 new commits on release/7.22",
        firedAt: 1_789_300_000_000,
      },
    });
    expect(line).toContain("[watcher]");
    expect(line).toContain("release branch watcher");
    expect(line).toContain("3 new commits on release/7.22");
  });

  test("renders a failed extension action WITH its error", () => {
    // The reason this field exists at all: `extension.update` has ten non-applied outcomes
    // (signature check failed, downgrade refused, an update already in flight, ...) that read as
    // one indistinguishable `ok:false` without it.
    const line = renderEvent("gateway.event", {
      kind: "extension.stateChanged",
      ts: 1_789_300_000_000,
      payload: {
        extensionId: "nimbus-web-clipper",
        action: "update",
        ok: false,
        error: "signature_failed",
      },
    });
    expect(line).toContain("[extension]");
    expect(line).toContain("nimbus-web-clipper");
    expect(line).toContain("update");
    expect(line).toContain("failed: signature_failed");
  });

  test("renders a failed extension action with NO error cleanly", () => {
    const line = renderEvent("gateway.event", {
      kind: "extension.stateChanged",
      ts: 1_789_300_000_000,
      payload: { extensionId: "nimbus-web-clipper", action: "install", ok: false },
    });
    expect(line).toContain("(failed)");
    expect(line).not.toContain("(failed:");
  });

  test("renders a successful extension action with no failure suffix at all", () => {
    const line = renderEvent("gateway.event", {
      kind: "extension.stateChanged",
      ts: 1_789_300_000_000,
      payload: { extensionId: "nimbus-web-clipper", action: "enable", ok: true },
    });
    expect(line).not.toContain("failed");
  });

  test("renders a hitl request with its action type, never the rendered prompt", () => {
    // The broadcast carries `{requestId, actionType}` — never `prompt`, which would hand every
    // connected session the redacted action arguments of a request nobody has approved yet. A
    // `prompt` field on the payload (were one ever to appear there again) must not leak through.
    const line = renderEvent("gateway.event", {
      kind: "hitl.requested",
      ts: 1_789_300_000_000,
      payload: {
        requestId: "req-9",
        actionType: "slack.message.post",
        prompt: "Approve deleting 3 stale branches?",
      },
    });
    expect(line).toContain("[hitl]");
    expect(line).toContain("req-9");
    expect(line).toContain("requested");
    expect(line).toContain("slack.message.post");
    expect(line).not.toContain("Approve deleting 3 stale branches?");
  });

  test("collapses a genuinely multi-line hitl resolution reason onto one line", () => {
    // Mirrors a real, multi-line reason string reaching `hitl.resolved`. Interpolated raw, this
    // printed multiple lines with the `[hitl]` prefix on only the first — breaking `grep`,
    // `head -n`, `wc -l` and any log shipper reading this line-oriented stream.
    const realShapedReason =
      "Action requires your approval\n\nType: connector.remove\n\nDetails: " +
      '{"serviceId":"jira","reason":"stale credential"}';
    const line = renderEvent("gateway.event", {
      kind: "hitl.resolved",
      ts: 1_789_300_000_000,
      payload: { requestId: "req-9", approved: false, reason: realShapedReason },
    });
    expect(line).not.toBeNull();
    expect(line).not.toContain("\n");
    expect(line).toContain("[hitl]");
    expect(line).toContain("req-9");
    // Collapsed, not dropped: the substance of the reason survives on the single line.
    expect(line).toContain("Type: connector.remove");
    expect(line).toContain('"serviceId":"jira"');
  });

  test("truncates an overlong free-text field with an ellipsis rather than printing it in full", () => {
    const longReason = `Action requires your approval\n\nDetails: ${"x".repeat(400)}`;
    const line = renderEvent("gateway.event", {
      kind: "hitl.resolved",
      ts: 1_789_300_000_000,
      payload: { requestId: "req-9", approved: false, reason: longReason },
    });
    expect(line).not.toBeNull();
    expect(line).not.toContain("\n");
    expect(line).toContain("…");
    // Bounded well under the untruncated length (400+ chars of "x" alone).
    expect((line ?? "").length).toBeLessThan(300);
  });

  test("renders a rejected hitl resolution WITH its reason", () => {
    const line = renderEvent("gateway.event", {
      kind: "hitl.resolved",
      ts: 1_789_300_000_000,
      payload: { requestId: "req-9", approved: false, reason: "owner denied" },
    });
    expect(line).toContain("[hitl]");
    expect(line).toContain("req-9");
    expect(line).toContain("rejected");
    expect(line).toContain("owner denied");
  });

  test("renders an approved hitl resolution with NO reason cleanly", () => {
    const line = renderEvent("gateway.event", {
      kind: "hitl.resolved",
      ts: 1_789_300_000_000,
      payload: { requestId: "req-9", approved: true },
    });
    expect(line).toContain("approved");
    expect(line).not.toContain(" — ");
  });

  test("an UNKNOWN future kind still prints rather than being dropped", () => {
    // A stream that silently discards what it does not recognise is the same failure class as a
    // brief rendering a missing section as empty.
    const line = renderEvent("gateway.event", {
      kind: "some.future.kind",
      ts: 1_789_300_000_000,
      payload: { a: 1 },
    });
    expect(line).toContain("unknown: some.future.kind");
  });

  test("a malformed notification returns null instead of throwing", () => {
    expect(renderEvent("gateway.event", null)).toBeNull();
    expect(renderEvent("gateway.event", { kind: 7 })).toBeNull();
  });

  test("an unrecognised method (neither connector.healthChanged nor gateway.event) returns null", () => {
    expect(renderEvent("some.other.method", {})).toBeNull();
  });

  test("connector.healthChanged with no name returns null", () => {
    expect(renderEvent("connector.healthChanged", { health: "degraded" })).toBeNull();
  });

  test("connector.healthChanged with no health returns null", () => {
    expect(renderEvent("connector.healthChanged", { name: "github" })).toBeNull();
  });

  test("connector.healthChanged falls back fromState to 'unknown', drops the reason suffix, and falls back the timestamp to now when all three are absent", () => {
    const line = renderEvent("connector.healthChanged", { name: "gh", health: "ok" });
    expect(line).not.toBeNull();
    // `at` is the real current time (occurredAt was absent), so only its SHAPE is checked; the
    // rest of the line is otherwise deterministic and asserted verbatim.
    expect(line).toMatch(/^\S+ \[connector\] gh: unknown -> ok$/);
  });

  test("sync.completed with no payload at all falls every field back to its placeholder", () => {
    const at = new Date(1).toISOString();
    const line = renderEvent("gateway.event", { kind: "sync.completed", ts: 1 });
    expect(line).toBe(`${at} [sync]      ?: +undefined items, -undefined (undefinedms)`);
  });

  test("watcher.fired with an empty payload falls name and summary back to their placeholders", () => {
    const at = new Date(1).toISOString();
    const line = renderEvent("gateway.event", { kind: "watcher.fired", ts: 1, payload: {} });
    expect(line).toBe(`${at} [watcher]   ?: `);
  });

  test("extension.stateChanged with a bare payload falls extensionId and action back to their placeholders", () => {
    const at = new Date(1).toISOString();
    const line = renderEvent("gateway.event", {
      kind: "extension.stateChanged",
      ts: 1,
      payload: { ok: true },
    });
    expect(line).toBe(`${at} [extension] ?: ?`);
  });

  test("hitl.requested with an empty payload falls requestId and actionType back to their placeholders", () => {
    const at = new Date(1).toISOString();
    const line = renderEvent("gateway.event", { kind: "hitl.requested", ts: 1, payload: {} });
    expect(line).toBe(`${at} [hitl]      ?: requested — ?`);
  });

  test("hitl.resolved with no requestId falls back to the placeholder", () => {
    const at = new Date(1).toISOString();
    const line = renderEvent("gateway.event", {
      kind: "hitl.resolved",
      ts: 1,
      payload: { approved: true },
    });
    expect(line).toBe(`${at} [hitl]      ?: approved`);
  });
});

describe("runTailCommand lifecycle", () => {
  function harness(over: Partial<TailCommandDeps> = {}) {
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
  function nextMacrotask(): Promise<void> {
    return new Promise((r) => setImmediate(r));
  }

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

describe("renderEvent -- oncall.briefPushed without an incident id", () => {
  test("is shown raw as an unknown event, never as a brief 'for null'", () => {
    const line = renderEvent("gateway.event", {
      kind: "oncall.briefPushed",
      ts: 0,
      payload: { status: "ok" },
    });
    expect(line).toBe('1970-01-01T00:00:00.000Z [unknown: oncall.briefPushed] {"status":"ok"}');
  });
});
