/** The five Azure DevOps ticket changes: the installed connector behind the gateway's own gate. */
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
import { PINNED_FIELD_REFUSAL, PINNED_UNREAD_REFUSAL } from "../engine/pinned-state.ts";
import type { ConnectorDispatcher, PlannedAction } from "../engine/types.ts";
import { ineligibleReason } from "../standing/standing-rule-derive.ts";
import { AZURE_EMPTY_UPDATE_GUARD } from "./connector-writes/azure-devops-readers.ts";
import { AZURE_DEVOPS_ROWS } from "./connector-writes/azure-devops-rows.ts";
import { AZURE_ENV, fakeTickets } from "./testing/azure-devops-writes.test-helpers.ts";
import { installedTools, writeHarness } from "./testing/connector-write-harness.test-helpers.ts";

const T = "azure_devops_ticket_";
const INPUTS: Readonly<Record<string, Record<string, unknown>>> = {
  create: { project: "Web Shop", type: "Task", title: "New one", description: "a **word**" },
  comment_add: { ticketId: 7, body: "done" },
  update: { ticketId: 7, title: "Fix the cart" },
  state_set: { ticketId: 7, state: "Active" },
  assign: { ticketId: 7, assignee: "bo@example.com" },
};
const NAMES = Object.keys(INPUTS);
const REWRITE = { ticketId: 7, description: "a new text" };
const CHANGES = ["update", "state_set", "assign"];

function write(name: string, input = INPUTS[name]): PlannedAction {
  const row = AZURE_DEVOPS_ROWS.find((r) => r.toolId === T + name);
  if (row === undefined) throw new Error(`no row ${name}`);
  const payload = { mcpToolId: `azure_devops_${T}${name}`, input };
  return { type: row.actionType, origin: "model", payload };
}

let connector: ConnectorDispatcher;
let azure: ReturnType<typeof fakeTickets>;
let restore: () => void;
const held = Object.keys(AZURE_ENV).map((key) => [key, process.env[key]] as const);

beforeAll(async () => {
  connector = await installedTools("azure-devops");
});
beforeEach(() => {
  Object.assign(process.env, AZURE_ENV);
  azure = fakeTickets();
  const spy = spyOn(globalThis, "fetch").mockImplementation(azure.fetch as typeof fetch);
  restore = () => spy.mockRestore();
});
afterEach(() => restore());
afterAll(() => {
  for (const [key, value] of held) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

const shown = (details: unknown) =>
  Object.fromEntries(
    (details as { before: { fields: { label: string; value: string }[] } }).before.fields.map(
      ({ label, value }) => [label, value],
    ),
  );

describe("ticket changes through the gate", () => {
  test.each(NAMES)("%s: nothing is sent when the owner declines", async (name) => {
    const { executor, seen } = writeHarness(connector, { approve: false });
    expect((await executor.execute(write(name))).status).toBe("rejected");
    expect(seen.prompts).toHaveLength(1);
    expect(azure.state.changes).toEqual([]);
  });

  test.each(NAMES)("%s: one change after the approval", async (name) => {
    const { executor, seen } = writeHarness(connector);
    expect((await executor.execute(write(name))).status).toBe("ok");
    expect(azure.state.changes).toHaveLength(1);
    expect(seen.egress.every((e) => e === "azure_devops authorized")).toBe(true);
    expect(JSON.stringify(seen)).not.toContain(AZURE_ENV.AZURE_DEVOPS_TOKEN);
    expect(JSON.stringify(seen.details)).not.toContain('"pin"');
  });

  test.each(CHANGES)("%s: Azure tests the revision the prompt was made from", async (name) => {
    const { executor, seen } = writeHarness(connector);
    await executor.execute(write(name));
    expect(azure.state.changes[0]?.body).toContainEqual({ op: "test", path: "/rev", value: 8 });
    expect(seen.dispatched.filter((t) => t === "azure_devops.before.read")).toHaveLength(1);
  });

  test.each(CHANGES)(
    "%s: a ticket changed while the prompt is open stays as it is",
    async (name) => {
      const { executor } = writeHarness(connector, {
        whileAsked: () => {
          azure.state.revision = 9;
          azure.state.title = "Changed by somebody else";
        },
      });
      await expect(executor.execute(write(name))).rejects.toThrow("nothing was changed");
      expect(azure.state).toMatchObject({
        revision: 9,
        title: "Changed by somebody else",
        state: "New",
      });
    },
  );

  test.each(CHANGES)("%s: a revision of the caller's own is refused unread", async (name) => {
    const { executor, seen } = writeHarness(connector);
    const action = write(name, { ...INPUTS[name], revision: 8 });
    expect(await executor.execute(action)).toMatchObject({ reason: PINNED_FIELD_REFUSAL });
    expect(seen).toMatchObject({ prompts: [], dispatched: [] });
  });

  test.each(CHANGES)("%s: a ticket that cannot be read is not asked about", async (name) => {
    azure.state.unreadable = true;
    const { executor, seen } = writeHarness(connector);
    expect(await executor.execute(write(name))).toMatchObject({ reason: PINNED_UNREAD_REFUSAL });
    expect(seen.prompts).toEqual([]);
  });

  test.each([{}, { format: "html" }, { title: "New", format: "html" }])(
    "an edit of nothing (%j) is not asked about",
    async (extra) => {
      const { executor, seen } = writeHarness(connector);
      const outcome = await executor.execute(write("update", { ticketId: 7, ...extra }));
      expect(outcome).toMatchObject({ reason: AZURE_EMPTY_UPDATE_GUARD.reason });
      expect(seen.prompts).toEqual([]);
      expect(azure.state.changes).toEqual([]);
    },
  );

  test("a create and a comment are asked about without what could not be read", async () => {
    azure.state.unreadable = true;
    for (const name of ["create", "comment_add"]) {
      const { executor, seen } = writeHarness(connector, { approve: false });
      await executor.execute(write(name));
      expect(seen.details[0]).toMatchObject({ before: { status: "unavailable" } });
    }
  });
});

describe("what the prompt shows", () => {
  const detailsOf = async (name: string, input = INPUTS[name]) => {
    const { executor, seen } = writeHarness(connector, { approve: false });
    await executor.execute(write(name, input));
    return shown(seen.details[0]);
  };

  test("the ticket, its project and the value that is replaced", async () => {
    const ticket = { Ticket: "Task 7: Fix the checkout", Project: "Web Shop" };
    expect(await detailsOf("comment_add")).toEqual(ticket);
    expect(await detailsOf("state_set")).toEqual({ ...ticket, "State now": "New" });
    expect(await detailsOf("assign")).toEqual({
      ...ticket,
      "Assigned now": "Ada (ada@example.com)",
    });
    expect(await detailsOf("update")).toEqual(ticket);
    expect(await detailsOf("update", REWRITE)).toEqual({
      ...ticket,
      "Description now (15 characters, HTML)": "<p>It hangs</p>",
    });
  });

  test("a bug's repro steps, which are its description", async () => {
    Object.assign(azure.state, { type: "Bug", steps: { text: "1. open", format: "markdown" } });
    expect(await detailsOf("update", REWRITE)).toMatchObject({
      "Repro steps now (7 characters, Markdown)": "1. open",
    });
  });

  test("a long text up to 500 characters, with its whole length", async () => {
    azure.state.description = { text: "é".repeat(900), format: "markdown" };
    expect(await detailsOf("update", REWRITE)).toMatchObject({
      "Description now (900 characters, Markdown)": `${"é".repeat(500)}…`,
    });
  });

  test("nobody, no description, and somebody without an address", async () => {
    Object.assign(azure.state, { assignee: null, description: null });
    expect(await detailsOf("assign")).toMatchObject({ "Assigned now": "(nobody)" });
    expect(await detailsOf("update", REWRITE)).toMatchObject({ "Description now": "(none)" });
    azure.state.assignee = { displayName: "Build Service" };
    expect(await detailsOf("assign")).toMatchObject({
      "Assigned now": "Build Service (no address)",
    });
  });

  test("whether the project has the type a new ticket gets", async () => {
    expect(await detailsOf("create")).toEqual({ Type: "Task" });
    expect(await detailsOf("create", { ...INPUTS["create"], type: "Nope" })).toEqual({
      Type: "this project has no such type in use",
    });
  });
});

describe("what became of a change", () => {
  test.each(["create", ...CHANGES])(
    "%s: an answer that does not show it is an error",
    async (name) => {
      azure.state.mode = "ignored";
      const { executor } = writeHarness(connector);
      await expect(executor.execute(write(name))).rejects.toThrow(
        "Azure DevOps: not confirmed (confirmed: false)",
      );
    },
  );

  test.each(NAMES)(
    "%s: a lost answer is never sent again, and may have been applied",
    async (name) => {
      azure.state.mode = "lost";
      const { executor } = writeHarness(connector);
      await expect(executor.execute(write(name))).rejects.toThrow("may have been applied");
      expect(azure.state.changes).toHaveLength(1);
    },
  );

  test.each(NAMES)("%s: a refused token says that nothing was changed", async (name) => {
    azure.state.mode = "signed_out";
    const { executor } = writeHarness(connector);
    await expect(executor.execute(write(name))).rejects.toThrow("nothing was changed");
  });

  test("our own time limit leaves it open", async () => {
    const late: ConnectorDispatcher = {
      dispatch: async (action) => {
        if (action.type.endsWith(".before.read")) return connector.dispatch(action);
        throw new Error("Tool azure_devops_ticket_assign exceeded 60000ms timeout");
      },
    };
    const { executor } = writeHarness(late);
    await expect(executor.execute(write("assign"))).rejects.toThrow("may have been applied");
  });

  test("a tool that is not the change's own is refused", async () => {
    const { executor, seen } = writeHarness(connector);
    const action = write("comment_add");
    const payload = { ...action.payload, mcpToolId: `${T}get` };
    await expect(executor.execute({ ...action, payload })).rejects.toThrow("nothing sent");
    expect(seen.dispatched).toEqual([]);
  });
});

describe("the rows", () => {
  test("a refused change was not declined by anyone", () => {
    for (const row of AZURE_DEVOPS_ROWS) {
      const pinned = CHANGES.includes(row.toolId.slice(T.length));
      const want = pinned ? "ERR_ACTION_GUARD_REFUSED" : undefined;
      expect(classifyDoorRejection(row, PINNED_UNREAD_REFUSAL), row.toolId).toBe(want);
    }
  });

  test("a standing rule may cover them, as it may Jira's", () => {
    for (const row of AZURE_DEVOPS_ROWS) {
      expect(ineligibleReason(row, true), row.toolId).toBeUndefined();
    }
  });
});
