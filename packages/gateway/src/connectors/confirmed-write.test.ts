import { describe, expect, test } from "bun:test";
import type { ConnectorDispatcher, PlannedAction } from "../engine/types.ts";
import { type ConfirmedWrite, dispatchConfirmed } from "./confirmed-write.ts";

const WRITE: ConfirmedWrite = {
  label: "Tickets",
  confirms: new Set(["tickets.update"]),
  mayHaveApplied: "it may have been applied, look first",
};
const UPDATE: PlannedAction = { type: "tickets.update", payload: {} };
const COMMENT: PlannedAction = { type: "tickets.comment", payload: {} };
const READ: PlannedAction = { type: "tickets.before.read", payload: {} };

const answering = (reply: unknown): ConnectorDispatcher => ({ dispatch: async () => reply });
const failing = (message: string): ConnectorDispatcher => ({
  dispatch: async () => {
    throw new Error(message);
  },
});
const mcp = (value: unknown, isError = false) => ({
  content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value) }],
  ...(isError ? { isError } : {}),
});
const run = (inner: ConnectorDispatcher, action = UPDATE) =>
  dispatchConfirmed(inner, WRITE, action);

describe("a change is done only when the connector's answer says so", () => {
  test.each([[{ confirmed: true }], [mcp({ confirmed: true })]])(
    "a confirmed answer is passed on: %j",
    async (reply) => {
      expect(await run(answering(reply))).toBe(reply);
    },
  );

  test.each([
    [{ confirmed: false }],
    [{}],
    [mcp({ confirmed: "true" })],
    [mcp("no json")],
    [undefined],
  ])("an answer that does not confirm it is an error: %j", async (reply) => {
    await expect(run(answering(reply))).rejects.toThrow(
      "Tickets: not confirmed (confirmed: false). its answer does not show the change",
    );
  });

  test("the connector's own note is kept", async () => {
    const reply = mcp({ confirmed: false, note: "look at ticket 7" });
    await expect(run(answering(reply))).rejects.toThrow("(confirmed: false). look at ticket 7");
  });

  test("a type whose answer carries no confirmation is not asked for one", async () => {
    const reply = mcp({ ok: true });
    expect(await run(answering(reply), COMMENT)).toBe(reply);
  });

  test.each([UPDATE, COMMENT])(
    "an answer marked as an error keeps its own words",
    async (action) => {
      const text = `${"x".repeat(300)}; nothing was changed`;
      await expect(run(answering(mcp(text, true)), action)).rejects.toThrow(new Error(text));
      await expect(run(answering({ isError: true, content: [] }), action)).rejects.toThrow(
        "Tickets: the connector reported an error without a text; it may have been applied",
      );
    },
  );
});

describe("an answer that never came", () => {
  test.each([
    "Tool ticket_update exceeded 60000ms timeout",
    "MCP error -32000: Connection closed",
    "MCP error -32001: Request timed out",
    'The connection to MCP server "tickets" failed before tool "ticket_update" returned a result. The tool may have run on the server, so it was not called again.',
    "write EPIPE",
  ])("%s: the change may have been applied", async (message) => {
    for (const action of [UPDATE, COMMENT]) {
      await expect(run(failing(message), action)).rejects.toThrow(
        new Error(`${message}; it may have been applied, look first`),
      );
    }
    await expect(run(failing(message), READ)).rejects.toThrow(new Error(message));
  });

  test.each(["Not connected", "Azure 412: Request timed out before; nothing was changed"])(
    "%s: passed on as it is",
    async (message) => {
      await expect(run(failing(message))).rejects.toThrow(new Error(message));
    },
  );

  test("something thrown that is no error is passed on", async () => {
    const inner: ConnectorDispatcher = { dispatch: () => Promise.reject("odd") };
    await expect(run(inner)).rejects.toBe("odd");
  });

  test("a read's answer is passed on unread", async () => {
    const reply = mcp("no ticket", true);
    expect(await run(answering(reply), READ)).toBe(reply);
  });
});
