import { describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { RunAskParams } from "../run-ask.ts";
import { conversationalAgentParams } from "./conversational.ts";

// `agent.invoke`'s chosen agent reaches the turn as `agentName`; dropping it here would put the
// local router back on the default prompt whatever the request asked for.

const noContext = {
  priorTurns: [],
  localContext: undefined,
  memoryBlock: undefined,
  countLine: undefined,
  sourceScopeLine: undefined,
  atMs: undefined,
  searchedFacts: [],
  countDb: undefined,
} as const;

function params(extra: Partial<RunAskParams>): RunAskParams {
  return {
    input: "what deployed?",
    stream: false,
    sendChunk: () => undefined,
    paths: { configDir: join(tmpdir(), "nimbus-agent-choice-no-config") },
    ...extra,
  } as unknown as RunAskParams;
}

describe("conversationalAgentParams carries the chosen agent", () => {
  test("a named agent reaches the turn", () => {
    expect(conversationalAgentParams(params({ agentName: "devops" }), noContext).agentName).toBe(
      "devops",
    );
  });

  test("nothing found inside the question's limit: the model is told, not left to its own memory", () => {
    const limited = { ...noContext, sourceScopeLine: "_No GitLab item matched._" };
    const out = conversationalAgentParams(params({}), limited);
    expect(out.localContext).toContain("found nothing");
    expect(out.sourceScopeLine).toBe("_No GitLab item matched._");
    expect(conversationalAgentParams(params({}), noContext)).not.toHaveProperty("localContext");
  });

  test("no agent named, no agentName", () => {
    expect(conversationalAgentParams(params({}), noContext)).not.toHaveProperty("agentName");
  });
});
