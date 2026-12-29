import { describe, expect, test } from "bun:test";
import type { Agent } from "@mastra/core/agent";

import type { LlmRouter } from "../llm/router.ts";
import { runConversationalAgent } from "./run-conversational-agent.ts";

// "page" makes this a question about incidents, for which the agent is told to call traverseGraph. A
// local model was told the same, has no tools, and answered with the text of the call.
const QUESTION = "Why is the search page slow in acme/shop#88?";

/** What each path was asked, the router first. */
async function promptsFor(paths: { router?: "answers" | "fails"; agent?: true }) {
  const asked: Record<string, string> = {};
  const llmRouter = {
    prefersLocal: () => true,
    enforcesAirGap: () => false,
    generate: async (o: { prompt: string }) => {
      asked["router"] = o.prompt;
      if (paths.router === "fails") throw new Error("model is gone");
      return { text: "It takes 9 seconds.", modelUsed: "m", isLocal: true, provider: "ollama" };
    },
  } as unknown as LlmRouter;
  const agent = {
    generate: async (prompt: string) => {
      asked["agent"] = prompt;
      return { text: "It takes 9 seconds." };
    },
  } as unknown as Agent;
  await runConversationalAgent({
    ...(paths.router === undefined ? {} : { llmRouter }),
    ...(paths.agent === undefined ? {} : { agent }),
    input: QUESTION,
    localContext: "Indexed Nimbus context: []",
    stream: false,
    sendChunk: () => {},
  });
  return asked;
}

describe("the sentence that asks for a traverseGraph call", () => {
  test("is not in the prompt of the local router, which has no tools", async () => {
    expect(await promptsFor({ router: "answers" })).toEqual({
      router: `Indexed Nimbus context: []\n\nUser question:\n${QUESTION}`,
    });
  });

  test("is in the agent's, also when the agent stands in for a router that failed", async () => {
    expect((await promptsFor({ agent: true }))["agent"]).toContain("call traverseGraph");
    const both = await promptsFor({ router: "fails", agent: true });
    expect(both["router"]).not.toContain("traverseGraph");
    expect(both["agent"]).toContain("call traverseGraph");
  });
});
