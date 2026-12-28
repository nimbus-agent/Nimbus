/**
 * The before-state reader (spec § 5.4) on its own and through the real `ToolExecutor`. The rows
 * are SYNTHETIC except the last two blocks, which run B2's real `linear_issue_update` guard and
 * `jira_issue_transition` two-read reader; the production selectors are tested in
 * `before-reader.test.ts`.
 */

import { describe, expect, test } from "bun:test";
import { CONNECTOR_WRITE_ROWS } from "../connectors/connector-writes/index.ts";
import type { BeforeStateReader, ConnectorWriteRow } from "../connectors/connector-writes/types.ts";
import {
  BEFORE_READ_HITL_REFUSAL,
  BEFORE_STATE_TIMEOUT_MS,
  type BeforeReadOps,
  classifyBeforeStateError,
  createBeforeStateRunner,
  isBeforeReadActionType,
  throwIfWave4WithoutPreview,
} from "./before-state.ts";
import {
  manualTimers,
  opsReturning,
  READER,
  REPLY_MARK,
  rowWith,
  W4_REFUSED,
  WRITE,
} from "./testing/before-state.test-helpers.ts";
import type { PlannedAction } from "./types.ts";

describe("before-state runner", () => {
  test("a before-read type is recognised (the runner's own type is asserted below)", () => {
    expect(isBeforeReadActionType("jira.before.read")).toBe(true);
    expect(isBeforeReadActionType("jira.issue.update")).toBe(false);
    expect(BEFORE_STATE_TIMEOUT_MS).toBe(5000);
  });

  test("reads through the ops with the row's own read key and the argKeys only", async () => {
    const seen: PlannedAction[] = [];
    let argsSaw: unknown;
    const runner = createBeforeStateRunner({
      rows: [
        rowWith({
          ...READER,
          args: (input) => {
            argsSaw = { ...input };
            return { issueKey: input["issueKey"] };
          },
        }),
      ],
    });
    const out = await runner.read(WRITE, opsReturning({ summary: "old" }, seen));
    expect(out).toEqual({ status: "ok", fields: [{ label: "Summary", value: "old" }] });
    expect(seen).toEqual([
      {
        type: "jira.before.read",
        payload: { mcpToolId: "jira_jira_issue_get", input: { issueKey: "NIM-1" } },
      },
    ]);
    // `summary` (a new value the model sent) never reaches args.
    expect(argsSaw).toEqual({ issueKey: "NIM-1" });
  });

  test("no row, no reader, or not a model action: no before-state at all", async () => {
    const runner = createBeforeStateRunner({ rows: [rowWith(READER)] });
    const ops = opsReturning({ summary: "old" });
    expect(await runner.read({ ...WRITE, type: "jira.comment.add" }, ops)).toBeUndefined();
    const { origin: _o, ...notModel } = WRITE;
    expect(await runner.read(notModel, ops)).toBeUndefined();
    const { before: _b, ...noReader } = rowWith(READER);
    const plain = createBeforeStateRunner({ rows: [noReader] });
    expect(await plain.read(WRITE, ops)).toBeUndefined();
  });

  test("readsEveryOrigin (the workflow write step's runner) reads an action with no origin; the door's runner does not", async () => {
    const { origin: _o, ...ownerAction } = WRITE;
    const ops = opsReturning({ summary: "old" });
    const workflow = createBeforeStateRunner({ rows: [rowWith(READER)], readsEveryOrigin: true });
    expect(await workflow.read(ownerAction, ops)).toEqual({
      status: "ok",
      fields: [{ label: "Summary", value: "old" }],
    });
    // A row with no reader is still not read, whatever the origin.
    expect(await workflow.read({ ...ownerAction, type: "jira.comment.add" }, ops)).toBeUndefined();
    const door = createBeforeStateRunner({ rows: [rowWith(READER)] });
    expect(await door.read(ownerAction, ops)).toBeUndefined();
  });

  test("a reader tool the door found unlisted: failed, and no read runs", async () => {
    const seen: PlannedAction[] = [];
    const runner = createBeforeStateRunner({ rows: [rowWith(READER)] });
    const out = await runner.read(WRITE, opsReturning({}, seen), { readerUnlisted: true });
    expect(out).toEqual({ status: "unavailable", reason: "failed" });
    expect(seen).toEqual([]);
  });

  test("args or select throwing, args returning undefined, or a malformed select: failed", async () => {
    const cases: BeforeStateReader[] = [
      {
        ...READER,
        args: () => {
          throw new Error("args boom");
        },
      },
      { ...READER, args: () => undefined },
      {
        ...READER,
        select: () => {
          throw new Error("select boom");
        },
      },
      { ...READER, select: () => "nope" as unknown as [] },
      { ...READER, select: () => ["not an object"] as unknown as [] },
      { ...READER, select: () => [{ label: "x", value: 1 as unknown as string }] },
    ];
    for (const reader of cases) {
      const runner = createBeforeStateRunner({ rows: [rowWith(reader)] });
      expect(await runner.read(WRITE, opsReturning({ summary: "old" }))).toEqual({
        status: "unavailable",
        reason: "failed",
      });
    }
  });

  test("a non-object write input: failed, nothing read", async () => {
    const seen: PlannedAction[] = [];
    const runner = createBeforeStateRunner({ rows: [rowWith(READER)] });
    const odd: PlannedAction = {
      ...WRITE,
      payload: { mcpToolId: "jira_jira_issue_update", input: 7 },
    };
    expect(await runner.read(odd, opsReturning({}, seen))).toEqual({
      status: "unavailable",
      reason: "failed",
    });
    expect(seen).toEqual([]);
  });

  test("values are sanitised and kept whole; fields past 20 are counted, not shown", async () => {
    const esc = String.fromCodePoint(0x1b);
    const long = "v".repeat(5000);
    const reader: BeforeStateReader = {
      ...READER,
      select: () =>
        Array.from({ length: 23 }, (_, i) => ({
          label: i === 0 ? `L${esc}[31m` : `L${i}`,
          value: i === 0 ? long : `v${i}`,
        })),
    };
    const runner = createBeforeStateRunner({ rows: [rowWith(reader)] });
    const out = await runner.read(WRITE, opsReturning({}));
    if (out?.status !== "ok") throw new Error("expected ok");
    expect(out.fields).toHaveLength(20);
    expect(out.notShown).toBe(3);
    expect(out.fields[0]?.label).toBe(String.raw`L\u{001B}[31m`);
    expect(out.fields[0]?.value).toBe(long);
  });

  test("a gate refusal is 'policy requires approval'", async () => {
    const runner = createBeforeStateRunner({ rows: [rowWith(READER)] });
    const ops: BeforeReadOps = {
      gate: async () => ({ status: "rejected", reason: BEFORE_READ_HITL_REFUSAL }),
      dispatch: async () => {
        throw new Error("must not dispatch");
      },
    };
    expect(await runner.read(WRITE, ops)).toEqual({
      status: "unavailable",
      reason: "policy requires approval",
    });
  });

  test("a dispatch failure maps to a fixed reason, never its text", async () => {
    expect(classifyBeforeStateError(new Error("Tool not found"))).toBe("not configured");
    expect(classifyBeforeStateError(new Error("secret upstream text"))).toBe("failed");
    expect(classifyBeforeStateError("not an error")).toBe("failed");
    for (const [msg, reason] of [
      ["Tool not found", "not configured"],
      ["ECONNRESET token=abc", "failed"],
    ] as const) {
      const runner = createBeforeStateRunner({ rows: [rowWith(READER)] });
      const ops: BeforeReadOps = {
        gate: async () => "proceed",
        dispatch: async () => {
          throw new Error(msg);
        },
      };
      expect(await runner.read(WRITE, ops)).toEqual({ status: "unavailable", reason });
    }
  });

  test("the timer is cleared whichever wins (success and failure)", async () => {
    const t = manualTimers();
    const runner = createBeforeStateRunner({ rows: [rowWith(READER)], timers: t.timers });
    await runner.read(WRITE, opsReturning({ summary: "old" }));
    expect(t.active.size).toBe(0);
    const failing: BeforeReadOps = {
      gate: async () => "proceed",
      dispatch: async () => {
        throw new Error("x");
      },
    };
    await runner.read(WRITE, failing);
    expect(t.active.size).toBe(0);
  });

  test("timeout: the prompt is not held, a late reply is dropped, a late failure is handled", async () => {
    const t = manualTimers();
    const runner = createBeforeStateRunner({ rows: [rowWith(READER)], timers: t.timers });
    let resolveReply: (v: unknown) => void = () => {};
    let rejectReply: (e: unknown) => void = () => {};
    const replies = [
      new Promise<unknown>((res) => {
        resolveReply = res;
      }),
      new Promise<unknown>((_res, rej) => {
        rejectReply = rej;
      }),
    ];
    const unhandled: unknown[] = [];
    const onUnhandled = (e: unknown): void => {
      unhandled.push(e);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      for (const [i, reply] of replies.entries()) {
        const pending = runner.read(WRITE, {
          gate: async () => "proceed",
          dispatch: () => reply,
        });
        // Let the read reach dispatch, then fire the cap.
        await Bun.sleep(0);
        t.fire();
        expect(await pending).toEqual({ status: "unavailable", reason: "timeout" });
        if (i === 0) resolveReply({ summary: REPLY_MARK });
        else rejectReply(new Error("late"));
        await Bun.sleep(0);
      }
      await Bun.sleep(5);
      expect(unhandled).toEqual([]);
      expect(t.active.size).toBe(0);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  test("the time a connector takes to start is not taken from the read's own", async () => {
    const runner = createBeforeStateRunner({ rows: [rowWith(READER)], timeoutMs: 30 });
    let started = false;
    let startedAtDispatch = false;
    const waitedFor: PlannedAction[] = [];
    const out = await runner.read(WRITE, {
      gate: async () => "proceed",
      dispatch: async (read) => {
        startedAtDispatch = started && read === waitedFor[0];
        return { summary: "old" };
      },
      ready: async (read) => {
        waitedFor.push(read);
        await Bun.sleep(80);
        started = true;
      },
    });
    expect(out?.status).toBe("ok");
    expect(startedAtDispatch).toBe(true);
  });

  test("with no options the runner previews over the production write table", () => {
    expect(createBeforeStateRunner().rows).toBe(CONNECTOR_WRITE_ROWS);
  });

  test("production defaults: the real timer resolves a fast read with nothing left scheduled", async () => {
    const runner = createBeforeStateRunner({ rows: [rowWith(READER)], timeoutMs: 50 });
    const out = await runner.read(WRITE, opsReturning({ summary: "old" }));
    expect(out?.status).toBe("ok");
    const slow = await runner.read(WRITE, {
      gate: async () => "proceed",
      dispatch: () => new Promise(() => {}),
    });
    expect(slow).toEqual({ status: "unavailable", reason: "timeout" });
  });
});

// ---- Phase 28 AD1: the agent origin is an outside origin, exactly like the model's -------------

describe("before-state runner — origin agent (AD1)", () => {
  const AGENT: PlannedAction = { ...WRITE, origin: "agent" };
  const ok = { summary: "old" };

  test("the door's runner reads for an agent action, as for a model action", async () => {
    const runner = createBeforeStateRunner({ rows: [rowWith(READER)] });
    const seen: PlannedAction[] = [];
    expect(await runner.read(AGENT, opsReturning(ok, seen))).toEqual({
      status: "ok",
      fields: [{ label: "Summary", value: "old" }],
    });
    // The read action carries no origin of the proposer's: it is the runner's own read.
    expect(seen).toHaveLength(1);
    expect(seen[0]?.type).toBe("jira.before.read");
    expect(seen[0]?.origin).toBeUndefined();
  });

  test("an action with no origin is still not read by the door's runner", async () => {
    const { origin: _o, ...none } = AGENT;
    const runner = createBeforeStateRunner({ rows: [rowWith(READER)] });
    expect(await runner.read(none, opsReturning(ok))).toBeUndefined();
  });

  test("a Wave 4 agent action with no reader or no preview is refused, as the model's is", async () => {
    const { before: _b, ...noReader } = rowWith(READER, 4);
    const { preview: _p, ...noPreview } = rowWith(READER, 4);
    for (const r of [noReader as ConnectorWriteRow, noPreview as ConnectorWriteRow]) {
      const seen: PlannedAction[] = [];
      const runner = createBeforeStateRunner({ rows: [r] });
      expect(await runner.read(AGENT, opsReturning(ok, seen))).toEqual(W4_REFUSED);
      expect(seen).toEqual([]);
    }
  });

  test("throwIfWave4WithoutPreview throws for an agent action of a Wave 4 type, not for others", () => {
    const rows = [rowWith(READER, 4)];
    expect(() => throwIfWave4WithoutPreview(AGENT, rows)).toThrow();
    expect(() => throwIfWave4WithoutPreview({ ...WRITE }, rows)).toThrow();
    const { origin: _o, ...none } = AGENT;
    expect(() => throwIfWave4WithoutPreview(none, rows)).not.toThrow();
    expect(() => throwIfWave4WithoutPreview(AGENT, [rowWith(READER, 3)])).not.toThrow();
    expect(() =>
      throwIfWave4WithoutPreview({ ...AGENT, type: "jira.comment.add" }, rows),
    ).not.toThrow();
  });
});
