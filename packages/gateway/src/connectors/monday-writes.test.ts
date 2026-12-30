import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  spyOn,
  test,
} from "bun:test";
import { classifyDoorRejection } from "../engine/door-rejection.ts";
import { PINNED_CHANGED_REFUSAL, PINNED_UNREAD_REFUSAL } from "../engine/pinned-state.ts";
import type { ConnectorDispatcher, PlannedAction } from "../engine/types.ts";
import { ineligibleReason } from "../standing/standing-rule-derive.ts";
import { MONDAY_ROWS } from "./connector-writes/monday-rows.ts";
import { dispatchMonday, MAY_HAVE_APPLIED } from "./monday-dispatch.ts";
import { installedTools, writeHarness } from "./testing/connector-write-harness.test-helpers.ts";
import { fakeMonday } from "./testing/monday-writes.test-helpers.ts";

const INPUTS: Readonly<Record<string, Record<string, unknown>>> = {
  monday_item_create: { boardId: "42", name: "New", groupId: "topics" },
  monday_comment_add: { itemId: "555", body: "<p>done</p>" },
  monday_item_update: { itemId: "555", columnId: "text", value: "new note" },
  monday_item_status_set: { itemId: "555", columnId: "status", labelId: 1 },
  monday_item_assign: { itemId: "555", columnId: "people", userIds: ["12"] },
};
const PINNED = ["monday_item_update", "monday_item_status_set", "monday_item_assign"];

function write(toolId: string, input = INPUTS[toolId]): PlannedAction {
  const row = MONDAY_ROWS.find((r) => r.toolId === toolId);
  if (row === undefined) throw new Error(`no row ${toolId}`);
  return {
    type: row.actionType,
    origin: "model",
    payload: { mcpToolId: `monday_${toolId}`, input },
  };
}

let connector: ConnectorDispatcher;
let monday: ReturnType<typeof fakeMonday>;
let restore: () => void;
const held = process.env["MONDAY_API_TOKEN"];

beforeAll(async () => {
  connector = await installedTools("monday");
});
beforeEach(() => {
  process.env["MONDAY_API_TOKEN"] = "invented-token";
  monday = fakeMonday();
  const spy = spyOn(globalThis, "fetch").mockImplementation(monday.fetch as typeof fetch);
  restore = () => spy.mockRestore();
});
afterEach(() => restore());
afterAll(() => {
  if (held === undefined) delete process.env["MONDAY_API_TOKEN"];
  else process.env["MONDAY_API_TOKEN"] = held;
});

describe("monday.com writes through the gate", () => {
  test.each(Object.keys(INPUTS))("%s: nothing is sent when the owner declines", async (id) => {
    const { executor, seen } = writeHarness(connector, { approve: false });
    expect((await executor.execute(write(id))).status).toBe("rejected");
    expect(seen.prompts).toHaveLength(1);
    expect(monday.state.mutations).toEqual([]);
  });

  test.each(Object.keys(INPUTS))("%s: one mutation after approval", async (id) => {
    const { executor, seen } = writeHarness(connector);
    expect((await executor.execute(write(id))).status).toBe("ok");
    expect(monday.state.mutations).toHaveLength(1);
    expect(seen.egress.every((e) => e === "monday authorized")).toBe(true);
    expect(JSON.stringify(seen)).not.toContain("invented-token");
    expect(JSON.stringify(seen.details)).not.toContain('"pin"');
  });

  test("the prompt shows the item as it is, by name", async () => {
    const { executor, seen } = writeHarness(connector);
    await executor.execute(write("monday_item_status_set"));
    expect(seen.details[0]).toMatchObject({
      before: {
        status: "ok",
        fields: [
          { label: "Item", value: "Fix checkout" },
          { label: "Board", value: "Delivery (42)" },
          { label: "Column", value: "Status (status)" },
          { label: "Current status", value: "Working on it (label id 0)" },
          { label: "New status", value: "Done" },
        ],
      },
    });
  });

  test("a create shows the board and group by name, an assign who is replaced", async () => {
    const created = writeHarness(connector);
    await created.executor.execute(write("monday_item_create"));
    expect(created.seen.details[0]).toMatchObject({
      before: {
        fields: [
          { label: "Board", value: "Delivery (42)" },
          { label: "Group", value: "This week" },
        ],
      },
    });
    const assigned = writeHarness(connector);
    await assigned.executor.execute(write("monday_item_assign"));
    expect(JSON.stringify(assigned.seen.details[0])).toContain("User 11 (person 11)");
  });

  const CHANGES: ReadonlyArray<readonly [string, () => void]> = [
    [
      "monday_item_update",
      () => {
        monday.state.text = "someone else's note";
      },
    ],
    [
      "monday_item_status_set",
      () => {
        monday.state.status = 1;
      },
    ],
    [
      "monday_item_assign",
      () => {
        monday.state.owners.push(13);
      },
    ],
  ];
  test.each(CHANGES)("%s: refused when the column changed after the prompt", async (id, change) => {
    const { executor, seen } = writeHarness(connector, { whileAsked: change });
    expect(await executor.execute(write(id))).toMatchObject({
      status: "rejected",
      reason: PINNED_CHANGED_REFUSAL,
    });
    expect(monday.state.mutations).toEqual([]);
    expect(seen.audits.at(-1)).toEndWith(" rejected");
    expect(seen.egress.at(-1)).toBe("monday blocked");
  });

  test("a rename is refused when the name changed after the prompt", async () => {
    const { executor } = writeHarness(connector, {
      whileAsked: () => {
        monday.state.name = "Renamed meanwhile";
      },
    });
    const input = { itemId: "555", columnId: "name", value: "Better" };
    expect(await executor.execute(write("monday_item_update", input))).toMatchObject({
      reason: PINNED_CHANGED_REFUSAL,
    });
    expect(monday.state.mutations).toEqual([]);
  });

  test.each(PINNED)("%s: refused with no prompt when the item cannot be read", async (id) => {
    monday.state.unreadable = true;
    const { executor, seen } = writeHarness(connector);
    expect(await executor.execute(write(id))).toMatchObject({ reason: PINNED_UNREAD_REFUSAL });
    expect(seen.prompts).toEqual([]);
    expect(monday.state.mutations).toEqual([]);
  });

  test("a second read that fails refuses the write, and does not say the item changed", async () => {
    const { executor, seen } = writeHarness(connector, {
      whileAsked: () => {
        monday.state.unreadable = true;
      },
    });
    expect(await executor.execute(write("monday_item_update"))).toMatchObject({
      status: "rejected",
      reason: PINNED_UNREAD_REFUSAL,
    });
    expect(seen.prompts).toHaveLength(1);
    expect(monday.state.mutations).toEqual([]);
  });

  test.each(PINNED)("%s: refused by an executor that cannot read", async (id) => {
    const { executor, seen } = writeHarness(connector, { withRunner: false });
    expect(await executor.execute(write(id))).toMatchObject({ reason: PINNED_UNREAD_REFUSAL });
    expect(seen.prompts).toEqual([]);
    expect(seen.dispatched).toEqual([]);
  });

  test("a column the item does not have is refused before the prompt", async () => {
    const { executor, seen } = writeHarness(connector);
    const input = { itemId: "555", columnId: "nope", value: "x" };
    // The fake answers any asked column; the gateway's read asks for all and finds no `nope`.
    expect(await executor.execute(write("monday_item_update", input))).toMatchObject({
      reason: PINNED_UNREAD_REFUSAL,
    });
    expect(seen.prompts).toEqual([]);
  });

  test.each(["monday_item_create", "monday_comment_add"])(
    "%s: a lost reply is never resent, and says it may have been applied",
    async (id) => {
      monday.state.mode = "lost";
      const { executor } = writeHarness(connector);
      await expect(executor.execute(write(id))).rejects.toThrow(MAY_HAVE_APPLIED);
      expect(monday.state.mutations).toHaveLength(1);
    },
  );

  test.each(PINNED)("%s: an unconfirmed result is not reported as done", async (id) => {
    monday.state.mode = "ignored";
    const { executor } = writeHarness(connector);
    await expect(executor.execute(write(id))).rejects.toThrow("confirmed: false");
  });

  test("the calls a write makes are counted: its reads and its own", async () => {
    const column = writeHarness(connector);
    await column.executor.execute(write("monday_item_update"));
    // The prompt's read, the read after the answer, and the connector's read and write.
    expect(column.seen.calls).toBe(4);
    const added = writeHarness(connector);
    await added.executor.execute(write("monday_comment_add"));
    expect(added.seen.calls).toBe(2);
    const declined = writeHarness(connector, { approve: false });
    await declined.executor.execute(write("monday_item_update"));
    expect(declined.seen.calls).toBe(1);
  });

  test("a gateway time limit on a write says it may have been applied; on a read it does not", async () => {
    const late: ConnectorDispatcher = {
      dispatch: async () => {
        throw new Error("Tool monday_item_create exceeded 60000ms timeout");
      },
    };
    await expect(dispatchMonday(late, {}, write("monday_item_create"))).rejects.toThrow(
      MAY_HAVE_APPLIED,
    );
    const read = { type: "monday.before.read", payload: {} };
    await expect(dispatchMonday(late, {}, read)).rejects.toThrow(/timeout$/);
  });

  test("the owner's own step is read and checked too, where the executor reads every origin", async () => {
    const { origin: _model, ...own } = write("monday_item_update");
    const door = writeHarness(connector);
    expect(await door.executor.execute(own)).toMatchObject({ reason: PINNED_UNREAD_REFUSAL });
    const step = writeHarness(connector, { readsEveryOrigin: true });
    expect((await step.executor.execute(own)).status).toBe("ok");
    expect(monday.state.mutations).toHaveLength(1);
  });

  test.each(["model", "agent"] as const)(
    "a delegate never answers a write of %s origin",
    async (origin) => {
      const { executor, seen } = writeHarness(connector, { delegate: true });
      const proposer = {
        door: "agent" as const,
        captureId: "cap_0123456789abcdef0123456789abcdef",
        label: null,
        labelSource: "declared" as const,
        summary: "s",
        createdAt: 0,
        expiresAt: 1,
      };
      const action = { ...write("monday_item_update"), origin };
      await executor.execute(origin === "agent" ? { ...action, proposer } : action);
      expect(seen.delegateAsked).toBe(0);
      expect(seen.prompts).toHaveLength(1);
    },
  );

  test("a delegate's approval is held to the same second read", async () => {
    const { origin: _model, ...own } = write("monday_item_status_set");
    const { executor, seen } = writeHarness(connector, {
      delegate: true,
      readsEveryOrigin: true,
      whileAsked: () => {
        monday.state.status = 1;
      },
    });
    expect(await executor.execute(own)).toMatchObject({ reason: PINNED_CHANGED_REFUSAL });
    expect(seen.delegateAsked).toBe(1);
    expect(monday.state.mutations).toEqual([]);
  });

  test("the doors are told a refused write was not declined", () => {
    for (const row of MONDAY_ROWS) {
      const want = PINNED.includes(row.toolId) ? "ERR_ACTION_GUARD_REFUSED" : undefined;
      expect(classifyDoorRejection(row, PINNED_CHANGED_REFUSAL), row.toolId).toBe(want);
      expect(classifyDoorRejection(row, PINNED_UNREAD_REFUSAL), row.toolId).toBe(want);
      expect(classifyDoorRejection(row, "User declined consent gate.")).toBeUndefined();
    }
  });

  test("a standing rule may cover them, as it may Jira's ticket writes", () => {
    for (const row of MONDAY_ROWS) expect(ineligibleReason(row, true), row.toolId).toBeUndefined();
  });
});
