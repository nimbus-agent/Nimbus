import { describe, expect, test } from "bun:test";
import { createTool } from "@mastra/core/tools";
import { z } from "zod";
import { createConnectorDispatcher } from "./registry.ts";
import { runToolCall } from "./run-tool-call.ts";

/** A REAL Mastra tool, so the test breaks if the library changes how it reports refused input. */
function noteTool(onRun: () => void) {
  return createTool({
    id: "obsidian_note_append",
    description: "append",
    inputSchema: z.object({ vault_id: z.string(), content: z.string() }),
    execute: async () => {
      onRun();
      return { ok: true };
    },
  });
}

describe("a tool that refuses its input", () => {
  test("the dispatch rejects and names the missing fields, without echoing the arguments", async () => {
    let ran = 0;
    const tool = noteTool(() => {
      ran++;
    });
    const dispatcher = createConnectorDispatcher({
      listTools: async () => ({
        obsidian_note_append: {
          execute: (input: unknown, context?: unknown) =>
            (tool.execute as (i: unknown, c?: unknown) => Promise<unknown>)(input, context),
        },
      }),
    });
    const err = await dispatcher
      .dispatch({ type: "obsidian_note_append", payload: { text: "private words" } })
      .then(
        () => undefined,
        (e: unknown) => e as Error,
      );
    expect(err).toBeInstanceOf(Error);
    expect(err?.message).toContain("vault_id");
    expect(err?.message).toContain("content");
    expect(err?.message).not.toContain("private words");
    expect(ran).toBe(0);
  });

  test("a refusal with no message still rejects", async () => {
    const refused = async () => ({ error: true, validationErrors: {} });
    await expect(runToolCall("t", refused, {}, 1_000)).rejects.toThrow("Tool t refused its input");
  });

  test("a result that merely has an error field is returned as it is", async () => {
    const result = { error: true, detail: "from the service" };
    expect(await runToolCall("t", async () => result, {}, 1_000)).toBe(result);
  });
});
