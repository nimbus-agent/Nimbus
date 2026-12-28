import { describe, expect, test } from "bun:test";
import type { BeforeStateReader, ConnectorWriteRow } from "../connectors/connector-writes/types.ts";
import {
  BEFORE_READ_HITL_REFUSAL,
  BEFORE_STATE_TIMEOUT_MS,
  createBeforeStateRunner,
} from "./before-state.ts";
import {
  deferred,
  fakeClock,
  type GateAnswer,
  guarded,
  newSeen,
  opsByTool,
  opsReturning,
  READER,
  READS_OK,
  REFUSED,
  REPLY_MARK,
  rowWith,
  TRANSITION,
  throwing,
  transitionRow,
  twoReadReader,
  WRITE,
} from "./testing/before-state.test-helpers.ts";
import type { PlannedAction } from "./types.ts";

/** Resolves to `"pending"` when `p` has not settled within a few ticks (a test never hangs). */
async function settledOrPending<T>(p: Promise<T>): Promise<T | "pending"> {
  return Promise.race([p, Bun.sleep(20).then(() => "pending" as const)]);
}

describe("a before-state reader may take a second read (B2a)", () => {
  test("two gated reads in order, then select gets (first reply, the union pick, second reply)", async () => {
    const seen = newSeen();
    const gated: PlannedAction[] = [];
    const runner = createBeforeStateRunner({ rows: [transitionRow(twoReadReader(seen))] });
    const out = await runner.read(TRANSITION, opsByTool(READS_OK, gated));
    expect(gated).toEqual([
      {
        type: "jira.before.read",
        payload: { mcpToolId: "jira_jira_issue_transitions_list", input: { issueKey: "NIM-1" } },
      },
      {
        type: "jira.before.read",
        payload: { mcpToolId: "jira_jira_issue_get", input: { issueKey: "NIM-1" } },
      },
    ]);
    expect(out).toEqual({
      status: "ok",
      fields: [
        { label: "From", value: "In Progress" },
        { label: "To", value: "Done via 31" },
      ],
    });
    expect(seen.selectCalls).toHaveLength(1);
    const call = seen.selectCalls[0];
    expect(call?.reply).toEqual({ to: "Done" });
    expect(call?.also).toEqual({ status: "In Progress" });
    // The pick: frozen, null-prototype, the declared keys the input has (`expand` is absent), and
    // never an undeclared one (`comment`).
    const picked = call?.picked ?? {};
    expect(Object.isFrozen(picked)).toBe(true);
    expect(Object.getPrototypeOf(picked)).toBeNull();
    expect({ ...picked }).toEqual({ issueKey: "NIM-1", transitionId: "31" });
    // Each read's args received only its OWN argKeys.
    expect(seen.firstArgs).toEqual([{ issueKey: "NIM-1", transitionId: "31" }]);
    expect(seen.alsoArgs).toEqual([{ issueKey: "NIM-1" }]);
  });

  test("the first read throws: the second is never gated, and the whole before is failed", async () => {
    const gated: PlannedAction[] = [];
    const runner = createBeforeStateRunner({ rows: [transitionRow(twoReadReader(newSeen()))] });
    const out = await runner.read(
      TRANSITION,
      opsByTool({ ...READS_OK, jira_jira_issue_transitions_list: throwing("boom") }, gated),
    );
    expect(out).toEqual({ status: "unavailable", reason: "failed" });
    expect(gated.map((a) => a.payload?.["mcpToolId"])).toEqual([
      "jira_jira_issue_transitions_list",
    ]);
  });

  test("the second read is not found: not configured, and no field of the first is shown", async () => {
    const gated: PlannedAction[] = [];
    const seen = newSeen();
    const runner = createBeforeStateRunner({ rows: [transitionRow(twoReadReader(seen))] });
    const out = await runner.read(
      TRANSITION,
      opsByTool({ ...READS_OK, jira_jira_issue_get: throwing("Tool not found") }, gated),
    );
    expect(out).toEqual({ status: "unavailable", reason: "not configured" });
    expect(gated).toHaveLength(2);
    expect(seen.selectCalls).toEqual([]);
  });

  test("the second read refused by the gate (policy): policy requires approval", async () => {
    const gated: PlannedAction[] = [];
    const runner = createBeforeStateRunner({ rows: [transitionRow(twoReadReader(newSeen()))] });
    const out = await runner.read(
      TRANSITION,
      opsByTool(READS_OK, gated, (a) =>
        a.payload?.["mcpToolId"] === "jira_jira_issue_get"
          ? { status: "rejected", reason: BEFORE_READ_HITL_REFUSAL }
          : "proceed",
      ),
    );
    expect(out).toEqual({ status: "unavailable", reason: "policy requires approval" });
    expect(gated).toHaveLength(2);
  });

  test("the first read refused by the gate: the second is never gated", async () => {
    const gated: PlannedAction[] = [];
    const runner = createBeforeStateRunner({ rows: [transitionRow(twoReadReader(newSeen()))] });
    const out = await runner.read(
      TRANSITION,
      opsByTool(READS_OK, gated, () => ({ status: "rejected", reason: BEFORE_READ_HITL_REFUSAL })),
    );
    expect(out).toEqual({ status: "unavailable", reason: "policy requires approval" });
    expect(gated).toHaveLength(1);
  });

  test("also.args failing (undefined or a throw): failed, and no read runs", async () => {
    for (const args of [() => undefined, throwing("also args boom")]) {
      const gated: PlannedAction[] = [];
      const reader = twoReadReader(newSeen());
      const runner = createBeforeStateRunner({
        rows: [
          transitionRow({
            ...reader,
            also: { tool: "jira_issue_get", argKeys: ["issueKey"], args },
          }),
        ],
      });
      expect(await runner.read(TRANSITION, opsByTool(READS_OK, gated))).toEqual({
        status: "unavailable",
        reason: "failed",
      });
      expect(gated).toEqual([]);
    }
  });

  test("one budget: the timer is set ONCE for both reads; 3 s + 3 s of fake time is a timeout", async () => {
    const clock = fakeClock();
    const first = deferred<unknown>();
    const second = deferred<unknown>();
    const runner = createBeforeStateRunner({
      rows: [transitionRow(twoReadReader(newSeen()))],
      timers: clock.timers,
    });
    const pending = runner.read(TRANSITION, {
      gate: async () => "proceed",
      dispatch: (a) =>
        a.payload?.["mcpToolId"] === "jira_jira_issue_get" ? second.promise : first.promise,
    });
    await Bun.sleep(0);
    clock.advance(3000);
    first.resolve({ to: "Done" });
    await Bun.sleep(0);
    clock.advance(3000);
    const out = await settledOrPending(pending);
    expect(out).toEqual({ status: "unavailable", reason: "timeout" });
    // The late second reply is ignored.
    second.resolve({ status: REPLY_MARK });
    await Bun.sleep(0);
    expect(JSON.stringify(out)).not.toContain(REPLY_MARK);
    expect(clock.counts).toEqual({ set: 1, clear: 1 });
    expect(clock.pending.size).toBe(0);
  });

  test("the budget spent during the first read: the second read is never gated", async () => {
    const clock = fakeClock();
    const first = deferred<unknown>();
    const gated: PlannedAction[] = [];
    const runner = createBeforeStateRunner({
      rows: [transitionRow(twoReadReader(newSeen()))],
      timers: clock.timers,
    });
    const pending = runner.read(TRANSITION, {
      gate: async (a) => {
        gated.push(a);
        return "proceed";
      },
      dispatch: () => first.promise,
    });
    await Bun.sleep(0);
    clock.advance(BEFORE_STATE_TIMEOUT_MS);
    expect(await pending).toEqual({ status: "unavailable", reason: "timeout" });
    first.resolve({ to: "Done" });
    await Bun.sleep(5);
    expect(gated).toHaveLength(1);
  });

  test("both reads inside the budget: one timer, cleared once, and the fields shown", async () => {
    const clock = fakeClock();
    const runner = createBeforeStateRunner({
      rows: [transitionRow(twoReadReader(newSeen()))],
      timers: clock.timers,
    });
    const out = await runner.read(TRANSITION, opsByTool(READS_OK));
    expect(out?.status).toBe("ok");
    expect(clock.counts).toEqual({ set: 1, clear: 1 });
  });

  test("a one-read reader is unchanged: its select gets the pick and alsoReply undefined", async () => {
    const calls: unknown[][] = [];
    const reader: BeforeStateReader = {
      ...READER,
      select: (...a) => {
        calls.push(a);
        return [{ label: "Summary", value: "old" }];
      },
    };
    const gated: PlannedAction[] = [];
    const runner = createBeforeStateRunner({ rows: [rowWith(reader)] });
    const out = await runner.read(WRITE, opsReturning({ summary: "old" }, gated));
    expect(out).toEqual({ status: "ok", fields: [{ label: "Summary", value: "old" }] });
    expect(gated).toHaveLength(1);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toHaveLength(3);
    expect(calls[0]?.[2]).toBeUndefined();
    expect({ ...(calls[0]?.[1] as object) }).toEqual({ issueKey: "NIM-1" });
  });
});

describe("a read whose gate resolves after the budget ran out is never dispatched (B2a review)", () => {
  async function expireDuringGate(
    rowToUse: ConnectorWriteRow,
    action: PlannedAction,
    pendingGateIndex: number,
  ) {
    const clock = fakeClock();
    const gateDone = deferred<GateAnswer>();
    const gated: PlannedAction[] = [];
    const dispatched: PlannedAction[] = [];
    const runner = createBeforeStateRunner({ rows: [rowToUse], timers: clock.timers });
    const pending = runner.read(action, {
      gate: (a) => {
        gated.push(a);
        return gated.length - 1 === pendingGateIndex
          ? gateDone.promise
          : Promise.resolve("proceed" as const);
      },
      dispatch: async (a) => {
        dispatched.push(a);
        return READS_OK[String(a.payload?.["mcpToolId"])] ?? { summary: "old" };
      },
    });
    await Bun.sleep(0);
    clock.advance(BEFORE_STATE_TIMEOUT_MS);
    const out = await pending;
    // The gate now resolves "proceed", after the cap: the read must not reach the connector.
    gateDone.resolve("proceed");
    await Bun.sleep(5);
    return { out, gated, dispatched };
  }

  test("one read: the gate pending past the cap -> unavailable (timeout), no dispatch", async () => {
    const { out, gated, dispatched } = await expireDuringGate(rowWith(READER), WRITE, 0);
    expect(out).toEqual({ status: "unavailable", reason: "timeout" });
    expect(gated).toHaveLength(1);
    expect(dispatched).toEqual([]);
  });

  test("the second read's gate pending past the cap -> timeout; only the first read was dispatched", async () => {
    const { out, gated, dispatched } = await expireDuringGate(
      transitionRow(twoReadReader(newSeen())),
      TRANSITION,
      1,
    );
    expect(out).toEqual({ status: "unavailable", reason: "timeout" });
    expect(gated).toHaveLength(2);
    expect(dispatched.map((a) => a.payload?.["mcpToolId"])).toEqual([
      "jira_jira_issue_transitions_list",
    ]);
  });

  test("under an applicable guard the same expiry refuses, and nothing more is dispatched", async () => {
    const { out, dispatched } = await expireDuringGate(
      guarded(() => true),
      TRANSITION,
      0,
    );
    expect(out).toEqual(REFUSED);
    expect(dispatched).toEqual([]);
  });
});
