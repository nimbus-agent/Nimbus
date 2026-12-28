import { describe, expect, test } from "bun:test";
import { CONNECTOR_WRITE_ROWS } from "../connectors/connector-writes/index.ts";
import { LINEAR_ASSIGNEE_REFUSAL } from "../connectors/connector-writes/model-write-refusals.ts";
import type {
  BeforeGuardContext,
  BeforeStateGuard,
  BeforeStateReader,
} from "../connectors/connector-writes/types.ts";
import {
  BEFORE_READ_HITL_REFUSAL,
  BEFORE_STATE_TIMEOUT_MS,
  type BeforeReadOps,
  createBeforeStateRunner,
} from "./before-state.ts";
import {
  deferred,
  fakeClock,
  GUARD_REASON,
  guarded,
  KB_CTX,
  mcpReply,
  opsByTool,
  opsReturning,
  READER,
  READS_OK,
  REFUSED,
  rowWith,
  TRANSITION,
  throwing,
  WRITE,
} from "./testing/before-state.test-helpers.ts";
import type { PlannedAction } from "./types.ts";

const withoutTransition: PlannedAction = {
  ...TRANSITION,
  payload: { mcpToolId: "jira_jira_issue_transition", input: { issueKey: "NIM-1" } },
};

describe("the before-state guard (B2a)", () => {
  test("not applicable: the normal before, whatever allows says", async () => {
    const runner = createBeforeStateRunner({ rows: [guarded(() => false)] });
    const out = await runner.read(withoutTransition, opsByTool(READS_OK));
    expect(out?.status).toBe("ok");
  });

  test("not applicable and a read fails: unavailable, never refused", async () => {
    const runner = createBeforeStateRunner({ rows: [guarded(() => false)] });
    const out = await runner.read(
      withoutTransition,
      opsByTool({ ...READS_OK, jira_jira_issue_get: throwing("x") }),
    );
    expect(out).toEqual({ status: "unavailable", reason: "failed" });
  });

  test("applicable and allows returns exactly true: the normal before; allows saw both replies and the pick", async () => {
    const seen: unknown[][] = [];
    const runner = createBeforeStateRunner({
      rows: [
        guarded((...a) => {
          seen.push(a);
          return true;
        }),
      ],
    });
    const out = await runner.read(TRANSITION, opsByTool(READS_OK));
    expect(out?.status).toBe("ok");
    expect(seen).toHaveLength(1);
    expect(seen[0]?.[0]).toEqual({ to: "Done" });
    expect({ ...(seen[0]?.[1] as object) }).toEqual({ issueKey: "NIM-1", transitionId: "31" });
    expect(seen[0]?.[2]).toEqual({ status: "In Progress" });
  });

  test("applicable: allows false, a throw, or a truthy non-true value refuses", async () => {
    const answers: Array<BeforeStateGuard["allows"]> = [
      () => false,
      throwing("allows boom"),
      () => 1 as unknown as boolean,
      () => "true" as unknown as boolean,
    ];
    for (const allows of answers) {
      const runner = createBeforeStateRunner({ rows: [guarded(allows)] });
      expect(await runner.read(TRANSITION, opsByTool(READS_OK))).toEqual(REFUSED);
    }
  });

  test("applicable: every failed or missing read refuses (fail closed), never unavailable", async () => {
    const cases: Array<readonly [string, BeforeReadOps]> = [
      [
        "first read throws",
        opsByTool({ ...READS_OK, jira_jira_issue_transitions_list: throwing("x") }),
      ],
      ["second read throws", opsByTool({ ...READS_OK, jira_jira_issue_get: throwing("x") })],
      [
        "second read not found",
        opsByTool({ ...READS_OK, jira_jira_issue_get: throwing("Tool not found") }),
      ],
      [
        "a read policy-refused",
        opsByTool(READS_OK, [], () => ({ status: "rejected", reason: BEFORE_READ_HITL_REFUSAL })),
      ],
    ];
    for (const [name, ops] of cases) {
      const runner = createBeforeStateRunner({ rows: [guarded(() => true)] });
      expect(await runner.read(TRANSITION, ops), name).toEqual(REFUSED);
    }
  });

  test("applicable: a read that times out refuses", async () => {
    const clock = fakeClock();
    const runner = createBeforeStateRunner({ rows: [guarded(() => true)], timers: clock.timers });
    const pending = runner.read(TRANSITION, {
      gate: async () => "proceed",
      dispatch: () => new Promise(() => {}),
    });
    await Bun.sleep(0);
    clock.advance(BEFORE_STATE_TIMEOUT_MS);
    expect(await pending).toEqual(REFUSED);
  });

  test("applicable: the reader unlisted refuses, and no read runs", async () => {
    const gated: PlannedAction[] = [];
    const runner = createBeforeStateRunner({ rows: [guarded(() => true)] });
    expect(
      await runner.read(TRANSITION, opsByTool(READS_OK, gated), { readerUnlisted: true }),
    ).toEqual(REFUSED);
    expect(gated).toEqual([]);
  });

  test("applicable: args or also.args failing (undefined or a throw) refuses, and no read runs", async () => {
    const failing = [() => undefined, throwing("args boom")];
    for (const args of failing) {
      for (const over of [
        { args },
        { also: { tool: "jira_issue_get", argKeys: ["issueKey"], args } },
      ] as const) {
        const gated: PlannedAction[] = [];
        const runner = createBeforeStateRunner({ rows: [guarded(() => true, over)] });
        expect(await runner.read(TRANSITION, opsByTool(READS_OK, gated))).toEqual(REFUSED);
        expect(gated).toEqual([]);
      }
    }
  });

  test("applicable: select failing after the guard allowed refuses (no half-shown before)", async () => {
    const runner = createBeforeStateRunner({
      rows: [guarded(() => true, { select: throwing("select boom") })],
    });
    expect(await runner.read(TRANSITION, opsByTool(READS_OK))).toEqual(REFUSED);
  });

  test("a non-object write input refuses when the reader has a guard (nothing to decide from)", async () => {
    const runner = createBeforeStateRunner({ rows: [guarded(() => true)] });
    const odd: PlannedAction = {
      ...TRANSITION,
      payload: { mcpToolId: "jira_jira_issue_transition", input: "nope" },
    };
    expect(await runner.read(odd, opsByTool(READS_OK))).toEqual(REFUSED);
  });

  test("appliesTo throwing, or returning anything but false, applies (fail closed)", async () => {
    for (const appliesTo of [
      throwing("applies boom"),
      () => undefined as unknown as boolean,
      () => 0 as unknown as boolean,
    ]) {
      const runner = createBeforeStateRunner({
        rows: [guarded(() => false, {}, appliesTo)],
      });
      expect(await runner.read(withoutTransition, opsByTool(READS_OK))).toEqual(REFUSED);
    }
  });

  test("a one-read reader with a guard refuses the same way", async () => {
    const reader: BeforeStateReader = {
      ...READER,
      guard: { reason: GUARD_REASON, appliesTo: () => true, allows: () => false },
    };
    const runner = createBeforeStateRunner({ rows: [rowWith(reader)] });
    expect(await runner.read(WRITE, opsReturning({ summary: "old" }))).toEqual(REFUSED);
  });
});

const LINEAR_ID = "8f2b0a1c-0000-4000-8000-000000000001";

function linearGet(assignee: unknown, over: Record<string, unknown> = {}) {
  return mcpReply({
    issue: {
      id: LINEAR_ID,
      identifier: "ENG-12",
      title: "Flaky test",
      state: { name: "Todo" },
      priority: 2,
      assignee,
      ...over,
    },
  });
}

function linearUpdate(input: Record<string, unknown>): PlannedAction {
  return {
    type: "linear.issue.update",
    origin: "model",
    payload: { mcpToolId: "linear_linear_issue_update", input: { issueId: LINEAR_ID, ...input } },
  };
}

const LINEAR_REFUSED = { status: "refused", reason: LINEAR_ASSIGNEE_REFUSAL } as const;

describe("the real linear_issue_update guard (OR-B2-3, plan R5)", () => {
  const runner = () => createBeforeStateRunner({ rows: CONNECTOR_WRITE_ROWS });

  test("assigneeId while the read proves the issue unassigned: the normal before", async () => {
    const gated: PlannedAction[] = [];
    const out = await runner().read(
      linearUpdate({ assigneeId: "user-1" }),
      opsByTool({ linear_linear_issue_get: linearGet(null) }, gated),
    );
    expect(out).toEqual({
      status: "ok",
      fields: [
        { label: "Issue", value: "ENG-12" },
        { label: "Title", value: "Flaky test" },
        { label: "State", value: "Todo" },
        { label: "Priority", value: "2" },
        { label: "Assignee", value: "(none)" },
      ],
    });
    // The read is the issue id only: the write's assigneeId is never sent to it.
    expect(gated).toEqual([
      {
        type: "linear.before.read",
        payload: { mcpToolId: "linear_linear_issue_get", input: { issueId: LINEAR_ID } },
      },
    ]);
  });

  test("assigneeId with anything but a proven null: refused with the fixed reason", async () => {
    const cases: Array<readonly [string, unknown]> = [
      ["assigned", linearGet({ id: "u", displayName: "Carol" })],
      ["assignee {}", linearGet({})],
      ["assignee omitted", mcpReply({ issue: { id: LINEAR_ID, title: "t" } })],
      ["issue null", mcpReply({ issue: null })],
      ["isError", { ...linearGet(null), isError: true }],
      // Proven null but the selection fails (no title): fail closed, refused.
      ["select throws", linearGet(null, { title: undefined })],
    ];
    for (const [name, reply] of cases) {
      const out = await runner().read(
        linearUpdate({ assigneeId: "user-1" }),
        opsByTool({ linear_linear_issue_get: reply }),
      );
      expect(out, name).toEqual(LINEAR_REFUSED);
    }
  });

  test("assigneeId with a failed, unlisted, policy-refused or slow read: refused", async () => {
    const write = linearUpdate({ assigneeId: "user-1" });
    expect(
      await runner().read(write, opsByTool({ linear_linear_issue_get: throwing("boom") })),
    ).toEqual(LINEAR_REFUSED);
    expect(
      await runner().read(
        write,
        opsByTool({ linear_linear_issue_get: throwing("Tool not found") }),
      ),
    ).toEqual(LINEAR_REFUSED);
    const unlistedGated: PlannedAction[] = [];
    expect(
      await runner().read(
        write,
        opsByTool({ linear_linear_issue_get: linearGet(null) }, unlistedGated),
        { readerUnlisted: true },
      ),
    ).toEqual(LINEAR_REFUSED);
    expect(unlistedGated).toEqual([]);
    expect(
      await runner().read(
        write,
        opsByTool({ linear_linear_issue_get: linearGet(null) }, [], () => ({
          status: "rejected",
          reason: BEFORE_READ_HITL_REFUSAL,
        })),
      ),
    ).toEqual(LINEAR_REFUSED);

    const clock = fakeClock();
    const slow = deferred<unknown>();
    const timed = createBeforeStateRunner({ rows: CONNECTOR_WRITE_ROWS, timers: clock.timers });
    const pending = timed.read(write, {
      gate: async () => "proceed",
      dispatch: () => slow.promise,
    });
    await Bun.sleep(0);
    clock.advance(BEFORE_STATE_TIMEOUT_MS);
    expect(await pending).toEqual(LINEAR_REFUSED);
    slow.resolve(linearGet(null));
  });

  test("assigneeId null applies the guard: refused when assigned or unreadable, allowed when unassigned", async () => {
    const input = { title: "x", assigneeId: null };
    expect(
      await runner().read(
        linearUpdate(input),
        opsByTool({ linear_linear_issue_get: linearGet({ id: "u", displayName: "Carol" }) }),
      ),
    ).toEqual(LINEAR_REFUSED);
    expect(
      await runner().read(
        linearUpdate(input),
        opsByTool({ linear_linear_issue_get: throwing("boom") }),
      ),
    ).toEqual(LINEAR_REFUSED);
    expect(
      (
        await runner().read(
          linearUpdate(input),
          opsByTool({ linear_linear_issue_get: linearGet(null) }),
        )
      )?.status,
    ).toBe("ok");
  });

  test("no assigneeId: never refused by the guard, even when assigned or failing", async () => {
    for (const input of [{ title: "x" }]) {
      const assigned = await runner().read(
        linearUpdate(input),
        opsByTool({ linear_linear_issue_get: linearGet({ id: "u", displayName: "Carol" }) }),
      );
      expect(assigned?.status, JSON.stringify(input)).toBe("ok");
      const failed = await runner().read(
        linearUpdate(input),
        opsByTool({ linear_linear_issue_get: throwing("boom") }),
      );
      expect(failed, JSON.stringify(input)).toEqual({ status: "unavailable", reason: "failed" });
    }
  });
});

describe("the guard context snapshot (B3, R11)", () => {
  /** A guarded fixture row that records the context each function receives. */
  function recording() {
    const applied: Array<BeforeGuardContext | undefined> = [];
    const allowed: Array<BeforeGuardContext | undefined> = [];
    const r = guarded(
      (_reply, _picked, _also, ctx) => {
        allowed.push(ctx);
        return true;
      },
      {},
      (_picked, ctx) => {
        applied.push(ctx);
        return true;
      },
    );
    return { r, applied, allowed };
  }

  test("the accessor is called once per read; appliesTo and allows get the SAME frozen snapshot", async () => {
    const h = recording();
    let calls = 0;
    const runner = createBeforeStateRunner({
      rows: [h.r],
      guardContext: () => {
        calls += 1;
        return structuredClone(KB_CTX);
      },
    });
    expect((await runner.read(TRANSITION, opsByTool(READS_OK)))?.status).toBe("ok");
    expect(calls).toBe(1);
    expect(h.applied).toHaveLength(1);
    expect(h.allowed).toHaveLength(1);
    const ctx = h.applied[0];
    expect(h.allowed[0]).toBe(ctx);
    expect(ctx).toEqual(KB_CTX);
    expect(Object.isFrozen(ctx)).toBe(true);
    expect(Object.isFrozen(ctx?.kb)).toBe(true);
    expect(Object.isFrozen(ctx?.kb?.notion)).toBe(true);
    expect(Object.isFrozen(ctx?.kb?.confluence)).toBe(true);
    await runner.read(TRANSITION, opsByTool(READS_OK));
    expect(calls).toBe(2);
  });

  test("mutating the accessor's object after the snapshot changes nothing allows sees", async () => {
    const source = structuredClone(KB_CTX);
    const h = recording();
    const runner = createBeforeStateRunner({ rows: [h.r], guardContext: () => source });
    const ops = opsByTool(READS_OK);
    const mutatingOps: BeforeReadOps = {
      gate: ops.gate,
      dispatch: async (a) => {
        // The config changes while the read is in flight, between appliesTo and allows.
        source.kb.notion.databaseId = "changed";
        source.kb = { notion: { databaseId: "other" }, confluence: source.kb.confluence };
        return ops.dispatch(a);
      },
    };
    await runner.read(TRANSITION, mutatingOps);
    expect(h.allowed[0]).toEqual(KB_CTX);
    expect(h.allowed[0]).not.toBe(source);
  });

  test("an accessor that throws, returns null or a non-object, cannot be copied, or is absent: undefined", async () => {
    const accessors: Array<(() => BeforeGuardContext) | undefined> = [
      () => {
        throw new Error("config");
      },
      () => null as unknown as BeforeGuardContext,
      () => "kb" as unknown as BeforeGuardContext,
      // A `kb` that is present but not a plain object: unreadable too, so the guard applies.
      () => ({ kb: null }) as unknown as BeforeGuardContext,
      () => ({ kb: "x" }) as unknown as BeforeGuardContext,
      () => ({ kb: [] }) as unknown as BeforeGuardContext,
      // A value that cannot be copied (a function inside): unreadable, never passed through.
      () => ({ kb: { notion: { databaseId: (() => "x") as unknown as string } } }),
      undefined,
    ];
    for (const guardContext of accessors) {
      const h = recording();
      const runner = createBeforeStateRunner(
        guardContext === undefined ? { rows: [h.r] } : { rows: [h.r], guardContext },
      );
      await runner.read(TRANSITION, opsByTool(READS_OK));
      expect(h.applied).toEqual([undefined]);
      expect(h.allowed).toEqual([undefined]);
    }
  });

  test("a cyclic config is copied and frozen without hanging", async () => {
    const h = recording();
    const kb: Record<string, unknown> = { notion: { databaseId: "d" } };
    kb["self"] = kb;
    const runner = createBeforeStateRunner({
      rows: [h.r],
      guardContext: () => ({ kb }) as unknown as BeforeGuardContext,
    });
    await runner.read(TRANSITION, opsByTool(READS_OK));
    const seen = h.applied[0]?.kb as Record<string, unknown> | undefined;
    expect(Object.isFrozen(seen)).toBe(true);
    expect(seen?.["self"]).toBe(seen);
  });

  test("a row without a guard never calls the accessor", async () => {
    let calls = 0;
    const runner = createBeforeStateRunner({
      rows: [rowWith(READER)],
      guardContext: () => {
        calls += 1;
        return KB_CTX;
      },
    });
    await runner.read(WRITE, opsReturning({ summary: "s" }));
    expect(calls).toBe(0);
  });

  test("B2's Linear guard ignores the context: refused when assigned, allowed when not, whatever the KB", async () => {
    for (const guardContext of [() => KB_CTX, () => ({ kb: undefined }), undefined]) {
      const runner = createBeforeStateRunner(
        guardContext === undefined
          ? { rows: CONNECTOR_WRITE_ROWS }
          : { rows: CONNECTOR_WRITE_ROWS, guardContext },
      );
      expect(
        await runner.read(
          linearUpdate({ assigneeId: "user-1" }),
          opsByTool({ linear_linear_issue_get: linearGet({ id: "u", displayName: "C" }) }),
        ),
      ).toEqual(LINEAR_REFUSED);
      const unassigned = await runner.read(
        linearUpdate({ assigneeId: "user-1" }),
        opsByTool({ linear_linear_issue_get: linearGet(null) }),
      );
      expect(unassigned?.status).toBe("ok");
    }
  });
});
