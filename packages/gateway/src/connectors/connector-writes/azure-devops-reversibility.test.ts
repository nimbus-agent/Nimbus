/** Undoing an Azure DevOps change: what is kept from the answer before it, and what puts it back. */
import { afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import type { ConnectorDispatcher } from "../../engine/types.ts";
import { AZURE_ENV, fakeTickets } from "../testing/azure-devops-writes.test-helpers.ts";
import { installedTools, writeHarness } from "../testing/connector-write-harness.test-helpers.ts";
import { CONNECTOR_WRITE_ROWS } from "./index.ts";

type Input = Readonly<Record<string, unknown>>;

let connector: ConnectorDispatcher;
let azure: ReturnType<typeof fakeTickets>;
let restore: () => void;

beforeAll(async () => {
  connector = await installedTools("azure-devops");
});
beforeEach(() => {
  for (const [key, value] of Object.entries(AZURE_ENV)) process.env[key] = value;
  azure = fakeTickets();
  const spy = spyOn(globalThis, "fetch").mockImplementation(azure.fetch as typeof fetch);
  restore = () => spy.mockRestore();
});
afterEach(() => {
  restore();
  for (const key of Object.keys(AZURE_ENV)) delete process.env[key];
});

const rowOf = (name: string) => {
  const row = CONNECTOR_WRITE_ROWS.find((r) => r.toolId === `azure_devops_ticket_${name}`);
  if (row === undefined) throw new Error(`no row ${name}`);
  return row;
};

async function change(name: string, input: Input) {
  const { toolId, actionType } = rowOf(name);
  const payload = { mcpToolId: `azure_devops_${toolId}`, input };
  const { executor } = writeHarness(connector);
  expect(await executor.execute({ type: actionType, origin: "model", payload })).toMatchObject({
    status: "ok",
  });
}

async function undoOf(name: string, input: Input) {
  const { before, reversibility } = rowOf(name);
  const reply = await connector.dispatch({
    type: "azure_devops.before.read",
    payload: { mcpToolId: String(before?.tool), input: { ticketId: 7 } },
  });
  const captured = before?.captures?.pick(reply, {}, undefined) ?? {};
  const undo =
    reversibility?.class === "reversible" ? reversibility.invert(input, captured) : undefined;
  return { captured, undo, inverse: reversibility };
}

const now = () => {
  const { title, state, assignee, description } = azure.state;
  return structuredClone({ title, state, assignee: assignee?.["uniqueName"], description });
};

describe("undoing an Azure DevOps change", () => {
  test.each([
    ["state_set", { state: "Active" }],
    ["assign", { assignee: "bo@example.com" }],
    ["assign", { assignee: "" }],
    ["update", { title: "Fix the cart" }],
    ["update", { description: "a **new** text" }],
    ["update", { title: "Fix the cart", description: "<b>new</b>", format: "html" }],
  ])("%s: %j is put back", async (name, values) => {
    const input = { ticketId: 7, ...values };
    const before = now();
    const { undo, inverse } = await undoOf(name, input);
    await change(name, input);
    expect(now()).not.toEqual(before);
    expect(inverse).toMatchObject({ inverse: rowOf(name).toolId });
    await change(name, undo ?? {});
    expect(now()).toEqual(before);
  });

  test("a ticket nobody had, and one without a description", async () => {
    Object.assign(azure.state, { assignee: null, description: null });
    const given = { ticketId: 7, assignee: "bo@example.com" };
    expect((await undoOf("assign", given)).undo).toEqual({ ticketId: 7, assignee: "" });
    const text = { ticketId: 7, description: "new" };
    expect((await undoOf("update", text)).undo).toEqual({ ticketId: 7, description: "" });
  });

  test.each([
    ["state_set", { state: "New" }],
    ["assign", { assignee: "ADA@example.com" }],
    ["update", { title: "Fix the checkout" }],
  ])("%s: %j changed nothing, so there is nothing to undo", async (name, values) => {
    expect((await undoOf(name, { ticketId: 7, ...values })).undo).toBeUndefined();
  });

  test("only what the change named is put back", async () => {
    const input = { ticketId: 7, title: "Fix the checkout", description: "new" };
    expect((await undoOf("update", input)).undo).toEqual({
      ticketId: 7,
      description: "<p>It hangs</p>",
      format: "html",
    });
  });

  test("a description too long to keep has no undo, but a title beside it has", async () => {
    azure.state.description = { text: '"'.repeat(300), format: "markdown" };
    const { captured, undo } = await undoOf("update", {
      ticketId: 7,
      title: "x",
      description: "y",
    });
    expect(captured).toEqual({ title: "Fix the checkout", description: "long" });
    expect(undo).toBeUndefined();
    expect((await undoOf("update", { ticketId: 7, title: "x" })).undo).toEqual({
      ticketId: 7,
      title: "Fix the checkout",
    });
  });

  test("somebody Azure DevOps names without an address has no undo", async () => {
    for (const uniqueName of [undefined, "CONTOSO\\ada", "Build\\8f1c"]) {
      azure.state.assignee = { displayName: "Ada", uniqueName };
      expect((await undoOf("assign", { ticketId: 7, assignee: "" })).undo).toBeUndefined();
    }
  });

  test("a new ticket and a comment stay", () => {
    for (const name of ["create", "comment_add"]) {
      expect(rowOf(name).reversibility).toEqual({
        class: "irreversible",
        reason: expect.stringContaining("Nimbus deletes no"),
      });
    }
  });
});
