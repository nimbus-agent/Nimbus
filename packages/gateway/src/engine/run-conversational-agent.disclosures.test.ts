import { describe, expect, mock, test } from "bun:test";
import type { Agent } from "@mastra/core/agent";
import type { LlmRouter } from "../llm/router.ts";
import { agentRequestContext } from "./agent-request-context.ts";
import { recordNegationDisclosure } from "./negation-disclosure.ts";
import { runConversationalAgent } from "./run-conversational-agent.ts";
import { mockAgentTextDeltaStream } from "./testing/run-conversational-agent.test-helpers.ts";

describe("negation disclosures", () => {
  test("non-stream: the disclosure is appended to the reply", async () => {
    const agent = { generate: mock(async () => ({ text: "ok" })) } as unknown as Agent;
    const r = await agentRequestContext.run({}, async () => {
      recordNegationDisclosure("findPrsNotTouching could not be verified: no data. sync it.");
      return runConversationalAgent({ agent, input: "hi", stream: false, sendChunk: () => {} });
    });
    expect(r.reply).toContain("ok");
    expect(r.reply).toContain("findPrsNotTouching could not be verified");
  });

  test("stream: the SAME text is streamed and returned — the UI cannot show less than the CLI", async () => {
    const chunks: string[] = [];
    const agent = {
      stream: mock(async () => ({
        fullStream: mockAgentTextDeltaStream(),
        text: Promise.resolve("full"),
      })),
    } as unknown as Agent;
    const r = await agentRequestContext.run({}, async () => {
      recordNegationDisclosure("D1");
      return runConversationalAgent({
        agent,
        input: "hi",
        stream: true,
        sendChunk: (t) => chunks.push(t),
      });
    });
    expect(chunks.join("")).toContain("D1");
    expect(r.reply).toContain("D1");
  });

  test("identity when nothing was recorded — a default turn's reply must not move", async () => {
    const agent = { generate: mock(async () => ({ text: "ok" })) } as unknown as Agent;
    const r = await agentRequestContext.run({}, async () =>
      runConversationalAgent({ agent, input: "hi", stream: false, sendChunk: () => {} }),
    );
    expect(r.reply).toBe("ok");
  });

  test("the local-router fallback still fires — appending must not change which turns survive", async () => {
    const llmRouter = {
      prefersLocal: () => true,
      generate: mock(async () => {
        throw new Error("router down");
      }),
      enforcesAirGap: () => false,
    } as unknown as LlmRouter;
    const agent = { generate: mock(async () => ({ text: "from agent" })) } as unknown as Agent;
    const r = await runConversationalAgent({
      agent,
      llmRouter,
      input: "hi",
      stream: false,
      sendChunk: () => {},
    });
    expect(r.reply).toBe("from agent");
  });

  test("a disclosure recorded before a throw is cleared, not left for the next turn in the same store (MINOR 6)", async () => {
    // `workflow.run` shares ONE request store across every step of a workflow. If a step
    // records a disclosure and then throws, the array must not survive into the next step's
    // drain — else that step's reply would carry a disclosure that belongs to a DIFFERENT
    // (and failed) turn.
    const throwingAgent = {
      generate: mock(async () => {
        recordNegationDisclosure("from-the-failed-step");
        throw new Error("boom");
      }),
    } as unknown as Agent;

    await agentRequestContext.run({}, async () => {
      await expect(
        runConversationalAgent({
          agent: throwingAgent,
          input: "first",
          stream: false,
          sendChunk: () => {},
        }),
      ).rejects.toThrow();

      // Same store, second (successful) turn: must not see the first turn's disclosure.
      const okAgent = {
        generate: mock(async () => ({ text: "second-reply" })),
      } as unknown as Agent;
      const r = await runConversationalAgent({
        agent: okAgent,
        input: "second",
        stream: false,
        sendChunk: () => {},
      });
      expect(r.reply).toBe("second-reply");
      expect(r.reply).not.toContain("from-the-failed-step");
    });
  });
});

describe("context-truncation disclosure reaches the reply (F14)", () => {
  /**
   * The line builder is unit-tested next door; what is asserted here is the WIRE. `ask` served
   * a numbered list of 8 CloudWatch log groups to a user who has 16, with no ellipsis and no
   * caveat — an answer no reader can distinguish from a correct one. The disclosure is only
   * worth anything if it survives the same path the model's text takes.
   */
  const agentReplying = (text: string): Agent =>
    ({ generate: mock(async () => ({ text })) }) as unknown as Agent;

  test("a truncated context appends the note to the returned reply", async () => {
    const r = await runConversationalAgent({
      agent: agentReplying("1. alpha\n2. beta"),
      input: "list my log groups",
      stream: false,
      sendChunk: () => {},
      localContext: "Indexed Nimbus context: ...",
      localContextTruncation: { shown: 8, total: 16, atLeast: false },
    });
    expect(r.reply).toContain("1. alpha");
    expect(r.reply).toContain("given 8 indexed items");
    expect(r.reply).toContain("16 match");
  });

  test("a streaming turn gets the note as a chunk, not only in the return value", async () => {
    // A streaming client renders chunks and never reads the returned string, so appending only
    // to `reply` would leave exactly the interactive path — the one a human reads — undisclosed.
    const chunks: string[] = [];
    const streamingAgent = {
      stream: mock(async () => ({ fullStream: mockAgentTextDeltaStream() })),
    } as unknown as Agent;
    await runConversationalAgent({
      agent: streamingAgent,
      input: "list my log groups",
      stream: true,
      sendChunk: (t) => chunks.push(t),
      localContext: "Indexed Nimbus context: ...",
      localContextTruncation: { shown: 8, total: 16, atLeast: false },
    });
    expect(chunks.join("")).toContain("sample, not the complete set");
  });

  test("an untruncated context appends nothing", async () => {
    const r = await runConversationalAgent({
      agent: agentReplying("1. alpha"),
      input: "list my log groups",
      stream: false,
      sendChunk: () => {},
      localContext: "Indexed Nimbus context: ...",
      localContextTruncation: { shown: 3, total: 3, atLeast: false },
    });
    expect(r.reply).toBe("1. alpha");
  });

  test("no context at all appends nothing", async () => {
    const r = await runConversationalAgent({
      agent: agentReplying("plain answer"),
      input: "hello",
      stream: false,
      sendChunk: () => {},
    });
    expect(r.reply).toBe("plain answer");
  });
});

describe("the tool-less local path discloses that predicates never ran (F21)", () => {
  /**
   * The audit's sharpest row: `nimbus query --type deployment --no-downstream-incident` REFUSES
   * with exit 1 because the substrate to answer it is not indexed, while `nimbus ask` replied
   * "No downstream incidents found for any deployment" — the same product answering the same
   * question two opposite ways, one of them a confident assertion nobody checked.
   *
   * The old suite could not catch this: every negation-disclosure test exercises the TOOL path,
   * which this branch never enters.
   */
  const localRouter = (text: string): LlmRouter =>
    ({
      generate: mock(async () => ({
        text,
        modelUsed: "llama3.2",
        isLocal: true,
        provider: "ollama" as const,
      })),
      prefersLocal: () => true,
    }) as unknown as LlmRouter;

  test("a negation question answered locally carries the disclosure", async () => {
    const r = await runConversationalAgent({
      llmRouter: localRouter("No downstream incidents found for any deployment."),
      input: "which deployments had no downstream incident?",
      stream: false,
      sendChunk: () => undefined,
    });
    expect(r.reply).toContain("No downstream incidents found");
    expect(r.reply).toContain("negation predicates were NOT consulted");
  });

  test("an ordinary question answered locally does NOT", async () => {
    // A disclosure on every local answer would be noise, and noise is what gets skimmed past on
    // the one answer where it mattered.
    const r = await runConversationalAgent({
      llmRouter: localRouter("Three files changed."),
      input: "what changed in packages/gateway last week?",
      stream: false,
      sendChunk: () => undefined,
    });
    expect(r.reply).toBe("Three files changed.");
  });

  test("a negation question answered by the TOOL-capable agent does NOT", async () => {
    // The agent has the negation tools registered, so claiming they were unavailable would be
    // false. This is why the flag tracks which path produced the answer rather than which
    // branch was entered — the local branch can fall back to the agent.
    const agent = {
      generate: mock(async () => ({ text: "Two deployments had none." })),
    } as unknown as Agent;
    const r = await runConversationalAgent({
      agent,
      input: "which deployments had no downstream incident?",
      stream: false,
      sendChunk: () => undefined,
    });
    expect(r.reply).toBe("Two deployments had none.");
  });

  test("a local turn that FALLS BACK to the agent does not claim tools were missing", async () => {
    // The fallback path is the subtle one: the turn starts local, the router throws, and the
    // Mastra agent — which has the tools — produces the answer. Keying on "took the local
    // branch" instead of "answered without tools" would attach a false disclosure here.
    const throwingRouter = {
      generate: mock(async () => {
        throw new Error("ollama down");
      }),
      prefersLocal: () => true,
      enforcesAirGap: () => false,
    } as unknown as LlmRouter;
    const agent = {
      generate: mock(async () => ({ text: "Two deployments had none." })),
    } as unknown as Agent;

    const r = await runConversationalAgent({
      agent,
      llmRouter: throwingRouter,
      input: "which deployments had no downstream incident?",
      stream: false,
      sendChunk: () => undefined,
    });

    expect(r.reply).toBe("Two deployments had none.");
  });

  test("air-gap refuses the Mastra fallback when the local router throws", async () => {
    // #1334's shape: `enforce_air_gap` is a REFUSAL setting, so a local model dying
    // mid-turn must surface the failure, never downgrade to a cloud vendor. Counting
    // agent invocations is the assertion that matters -- "an error was returned" would
    // also pass if the agent ran first and then something else threw.
    const throwingRouter = {
      generate: mock(async () => {
        throw new Error("ollama down");
      }),
      prefersLocal: () => true,
      enforcesAirGap: () => true,
    } as unknown as LlmRouter;
    const agentGenerate = mock(async () => ({ text: "leaked to the cloud" }));
    const agent = { generate: agentGenerate } as unknown as Agent;

    await expect(
      runConversationalAgent({
        agent,
        llmRouter: throwingRouter,
        input: "which deployments had no downstream incident?",
        stream: false,
        sendChunk: () => undefined,
      }),
    ).rejects.toThrow("ollama down");

    expect(agentGenerate).toHaveBeenCalledTimes(0);
  });

  test("air-gap forces the local router even when prefer_local is false", async () => {
    // The SECOND door. The test above closes the fallback AFTER the router throws; this
    // one closes the case where the router is never consulted at all. With
    // `prefer_local = false`, `shouldUseLocalRouter()` used to return false and `runTurn`
    // went straight to the Mastra agent -- a cloud-backed model resolved through
    // `@mastra/core`, outside the route table and so outside the I29 wrapper: no air-gap
    // check, no ledger row. `enforce_air_gap` is a REFUSAL, so it must not be conditional
    // on a PREFERENCE being set a particular way.
    const routerGenerate = mock(async () => ({
      text: "answered locally",
      tokensIn: 1,
      tokensOut: 1,
      modelUsed: "qwen3:8b",
      isLocal: true,
      provider: "ollama",
    }));
    const localRouter = {
      generate: routerGenerate,
      prefersLocal: () => false,
      enforcesAirGap: () => true,
    } as unknown as LlmRouter;
    const agentGenerate = mock(async () => ({ text: "leaked to the cloud" }));
    const agent = { generate: agentGenerate } as unknown as Agent;

    const r = await runConversationalAgent({
      agent,
      llmRouter: localRouter,
      input: "which deployments had no downstream incident?",
      stream: false,
      sendChunk: () => undefined,
    });

    expect(routerGenerate).toHaveBeenCalledTimes(1);
    expect(agentGenerate).toHaveBeenCalledTimes(0);
    // `toContain`, not `toBe`: this describe block's whole subject is that the tool-less
    // local path APPENDS an F21 disclosure to the model's text. The point here is only that
    // the answer came from the local router.
    expect(r.reply).toContain("answered locally");
  });

  test("without air-gap the Mastra fallback still runs", async () => {
    // The guard must be air-gap-specific, not a blanket removal of the fallback.
    const throwingRouter = {
      generate: mock(async () => {
        throw new Error("ollama down");
      }),
      prefersLocal: () => true,
      enforcesAirGap: () => false,
    } as unknown as LlmRouter;
    const agentGenerate = mock(async () => ({ text: "answered by the agent" }));
    const agent = { generate: agentGenerate } as unknown as Agent;

    const r = await runConversationalAgent({
      agent,
      llmRouter: throwingRouter,
      input: "which deployments had no downstream incident?",
      stream: false,
      sendChunk: () => undefined,
    });

    expect(r.reply).toBe("answered by the agent");
    expect(agentGenerate).toHaveBeenCalledTimes(1);
  });

  test("a streaming local turn gets the disclosure as a chunk", async () => {
    const chunks: string[] = [];
    await runConversationalAgent({
      llmRouter: localRouter("No one."),
      input: "who has never reviewed anything?",
      stream: true,
      sendChunk: (t) => chunks.push(t),
    });
    expect(chunks.join("")).toContain("negation predicates were NOT consulted");
  });
});
