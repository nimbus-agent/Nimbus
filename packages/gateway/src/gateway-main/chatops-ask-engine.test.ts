import { describe, expect, test } from "bun:test";

import type { RunAskParams } from "../engine/run-ask.ts";
import { createChatOpsAskEngine } from "./chatops-ask-engine.ts";

describe("createChatOpsAskEngine", () => {
  test("builds the parameters per query, only when a question arrives", async () => {
    const built: string[] = [];
    const build = (query: string): RunAskParams => {
      built.push(query);
      return { query } as unknown as RunAskParams;
    };
    createChatOpsAskEngine(build);
    expect(built).toEqual([]);

    const ask = createChatOpsAskEngine(build, async () => ({ reply: "answer" }));
    expect(await ask("what broke?", "team")).toBe("answer");
    expect(built).toEqual(["what broke?"]);
  });
});
