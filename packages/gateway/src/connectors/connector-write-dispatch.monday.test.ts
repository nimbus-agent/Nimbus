/** A monday.com write runs its own row's tool or nothing. */
import { describe, expect, test } from "bun:test";
import { createConnectorWriteDispatcher } from "./connector-write-dispatch.ts";
import type { ConnectorWriteContext } from "./connector-write-transport.ts";
import { MONDAY_ROWS } from "./connector-writes/monday-rows.ts";

function harness() {
  const sent: string[] = [];
  let counted = 0;
  const inner = {
    dispatch: async (action: { type: string }) => {
      sent.push(action.type);
      return { confirmed: true };
    },
  };
  const deps = {
    countApiCall: () => {
      counted += 1;
    },
  } as unknown as ConnectorWriteContext;
  const dispatcher = createConnectorWriteDispatcher(inner, deps);
  return { dispatcher, sent, counted: () => counted };
}

describe.each(MONDAY_ROWS.map((r) => [r.actionType, r.toolId] as const))("%s", (type, toolId) => {
  test.each(["monday_board_get", "monday_monday_board_get", "jira_issue_create", ""])(
    "naming %p is refused: nothing sent, no call counted",
    async (mcpToolId) => {
      const h = harness();
      await expect(
        h.dispatcher.dispatch({ type, payload: { mcpToolId, input: {} } }),
      ).rejects.toThrow("mcpToolId does not name its tool");
      expect(h.sent).toEqual([]);
      expect(h.counted()).toBe(0);
    },
  );

  test.each([toolId, `monday_${toolId}`, undefined])("naming %p is sent", async (mcpToolId) => {
    const h = harness();
    const payload = { ...(mcpToolId === undefined ? {} : { mcpToolId }), input: {} };
    await h.dispatcher.dispatch({ type, payload });
    expect(h.sent).toEqual([type]);
    expect(h.counted()).toBeGreaterThan(0);
  });
});
