import { describe, expect, mock, test } from "bun:test";

import type { LlmRouter } from "../llm/router.ts";
import { localRouterSystemPrompt } from "./agent-choice.ts";
import { runConversationalAgent } from "./run-conversational-agent.ts";

// The local router answers with no tools and used one fixed "You are Nimbus" prompt, so on a
// `prefer_local` or air-gapped gateway the devops and research agents answered as the default.

function routerMock() {
  return mock(async (_opts: { prompt: string; systemPrompt?: string }) => ({
    text: "local answer",
    modelUsed: "m",
    isLocal: true,
    provider: "ollama" as const,
  }));
}

async function systemPromptFor(agentName?: "nimbus" | "devops" | "research"): Promise<unknown> {
  const generate = routerMock();
  await runConversationalAgent({
    llmRouter: { generate, prefersLocal: () => true } as unknown as LlmRouter,
    input: "what deployed today?",
    stream: false,
    sendChunk: () => undefined,
    ...(agentName === undefined ? {} : { agentName }),
  });
  return generate.mock.calls[0]?.[0]?.systemPrompt;
}

describe("the local router answers as the chosen agent", () => {
  test("devops gets its own system prompt", async () => {
    expect(await systemPromptFor("devops")).toBe(localRouterSystemPrompt("devops", false));
  });

  test("research gets its own system prompt", async () => {
    expect(await systemPromptFor("research")).toBe(localRouterSystemPrompt("research", false));
  });

  test("with no agent named, the prompt is the default one, as before", async () => {
    expect(await systemPromptFor()).toBe(localRouterSystemPrompt("nimbus", false));
  });
});
