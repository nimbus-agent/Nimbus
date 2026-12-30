/** A write whose reader declares `pinAs`: the gateway puts the ticket's revision into the request itself. */
import { describe, expect, test } from "bun:test";
import type { BeforeStateReader } from "../connectors/connector-writes/types.ts";
import { row, textField, withBefore, withPreview } from "../connectors/connector-writes/types.ts";
import { createBeforeStateRunner, isBeforeReadActionType } from "./before-state.ts";
import { classifyDoorRejection } from "./door-rejection.ts";
import { NO_POLICY_OVERLAY, ToolExecutor } from "./executor.ts";
import {
  gatewayFields,
  PINNED_DOOR_REFUSAL,
  PINNED_FIELD_REFUSAL,
  PINNED_UNREAD_REFUSAL,
  withPinnedField,
} from "./pinned-state.ts";
import type { ActionResult, PlannedAction } from "./types.ts";

const TYPE = "linear.issue.update";
const READER: BeforeStateReader = {
  tool: "linear_issue_get",
  argKeys: ["issueId"],
  args: (i) => ({ issueId: i["issueId"] }),
  select: () => [{ label: "Title", value: "as it was" }],
  pin: (reply) => String((reply as { revision: unknown }).revision),
  pinAs: "revision",
};
const PREVIEWED = withPreview(row("linear_issue_update", TYPE, "write", 2), {
  target: "{issueId}",
  summary: "Update {issueId}",
  fields: [textField("issueId"), textField("title")],
});
const ROW = withBefore(PREVIEWED, READER);
const INPUT = { issueId: "7", title: "new" };
const NESTED: PlannedAction = {
  type: TYPE,
  origin: "model",
  payload: { mcpToolId: "linear_issue_update", input: INPUT },
};

function harness(
  o: {
    readonly revision?: unknown;
    readonly unreadable?: boolean;
    readonly noRunner?: boolean;
    readonly type?: string;
    readonly approve?: boolean;
  } = {},
) {
  const seen = { reads: 0, prompts: 0, shown: "", writes: [] as PlannedAction[] };
  const target = o.type === undefined ? ROW : { ...ROW, actionType: o.type };
  const exec = new ToolExecutor(
    {
      requestApproval: async (prompt: string) => {
        seen.prompts += 1;
        seen.shown = prompt;
        return { approved: o.approve ?? true, answerSource: "human" as const };
      },
    },
    { recordAudit: () => {} },
    {
      dispatch: async (a) => {
        if (!isBeforeReadActionType(a.type)) {
          seen.writes.push(a);
          return { done: true };
        }
        seen.reads += 1;
        if (o.unreadable === true) throw new Error("no answer");
        return { revision: "revision" in o ? o.revision : 6 + seen.reads };
      },
    },
    undefined,
    { append: () => {} },
    NO_POLICY_OVERLAY,
    undefined,
    o.noRunner === true ? {} : { beforeState: createBeforeStateRunner({ rows: [target] }) },
    { rows: [target], prepareToolIds: new Set<string>() },
  );
  return { exec, seen };
}

const rejected = (r: ActionResult | "proceed", reason: string) =>
  expect(r).toMatchObject({ status: "rejected", reason });

describe("the revision goes from the prompt's read into the request", () => {
  test("an approved write carries the number read before the prompt, and nothing is read again", async () => {
    const { exec, seen } = harness();
    expect((await exec.execute(NESTED)).status).toBe("ok");
    expect(seen.reads).toBe(1);
    expect(seen.writes).toEqual([
      { ...NESTED, payload: { ...NESTED.payload, input: { ...INPUT, revision: 7 } } },
    ]);
  });

  test("a flat payload gets it at its root", async () => {
    const { exec, seen } = harness();
    await exec.execute({ ...NESTED, payload: { ...INPUT } });
    expect(seen.writes.map((w) => w.payload)).toEqual([{ ...INPUT, revision: 7 }]);
  });

  test.each([
    ["inside the input", { mcpToolId: "linear_issue_update", input: { ...INPUT, revision: 3 } }],
    ["beside the input", { mcpToolId: "linear_issue_update", input: INPUT, revision: 3 }],
    ["as nothing", { mcpToolId: "linear_issue_update", input: { ...INPUT, revision: undefined } }],
  ])("a caller's own revision %s refuses before anything is read", async (_where, payload) => {
    const { exec, seen } = harness();
    rejected(await exec.execute({ ...NESTED, payload }), PINNED_FIELD_REFUSAL);
    expect(seen).toMatchObject({ reads: 0, prompts: 0, writes: [] });
  });

  test("a tool that is not the row's own evades nothing", async () => {
    const { exec, seen } = harness();
    const payload = { mcpToolId: "linear_something_else", input: INPUT };
    expect((await exec.execute({ ...NESTED, payload })).status).toBe("rejected");
    expect(seen).toMatchObject({ reads: 0, prompts: 0, writes: [] });
  });

  test.each([
    ["the read fails", { unreadable: true }],
    ["this executor cannot read", { noRunner: true }],
    ["the revision is no number", { revision: "abc" }],
    ["the revision is zero", { revision: 0 }],
    ["the revision is no whole number", { revision: 1.5 }],
    ["the revision is missing", { revision: undefined }],
  ])("nobody is asked when %s", async (_why, o) => {
    const { exec, seen } = harness(o);
    rejected(await exec.execute(NESTED), PINNED_UNREAD_REFUSAL);
    expect(seen).toMatchObject({ prompts: 0, writes: [] });
  });

  test("a decline sends nothing", async () => {
    const { exec, seen } = harness({ approve: false });
    expect((await exec.execute(NESTED)).status).toBe("rejected");
    expect(seen).toMatchObject({ prompts: 1, writes: [] });
  });

  test("the public gate, which puts nothing in, refuses the write", async () => {
    const { exec, seen } = harness();
    rejected(await exec.gate(NESTED), PINNED_DOOR_REFUSAL);
    expect(seen).toMatchObject({ reads: 0, prompts: 0 });
  });

  test("a type that needs no approval is refused", async () => {
    const type = "linear.issue.list";
    const { exec, seen } = harness({ type });
    rejected(await exec.execute({ ...NESTED, type }), PINNED_DOOR_REFUSAL);
    expect(seen.writes).toEqual([]);
  });

  test("the prompt does not show the revision", async () => {
    const { exec, seen } = harness();
    await exec.execute(NESTED);
    expect(seen.shown).toContain("as it was");
    expect(seen.shown).not.toContain("revision");
  });
});

describe("the parts", () => {
  test("dispatch without a revision throws", () => {
    expect(() => withPinnedField(NESTED, [ROW], undefined)).toThrow("without the state");
    expect(() => withPinnedField(NESTED, [ROW], "1e3")).toThrow("without the state");
  });

  test("a row without `pinAs` is left as it is", () => {
    expect(withPinnedField(NESTED, [PREVIEWED], undefined)).toBe(NESTED);
    expect(gatewayFields(PREVIEWED)).toEqual([]);
    expect(gatewayFields(ROW)).toEqual(["revision"]);
  });

  test("both doors call it refused, not declined", () => {
    expect(classifyDoorRejection(ROW, PINNED_FIELD_REFUSAL)).toBe("ERR_ACTION_GUARD_REFUSED");
  });

  test.each([
    ["without a pin", { pin: undefined }],
    ["a field the prompt shows", { pinAs: "title" }],
    ["a blank name", { pinAs: " " }],
    ["the tool's own key", { pinAs: "mcpToolId" }],
    ["the input itself", { pinAs: "input" }],
  ])("a reader with %s cannot be declared", (_what, change) => {
    const reader = { ...READER, ...change } as BeforeStateReader;
    expect(() => withBefore(PREVIEWED, reader)).toThrow("linear_issue_update pinAs");
  });
});
