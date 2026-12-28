import { describe, expect, test } from "bun:test";
import { type AgentRequestContext, agentRequestContext } from "./agent-request-context.ts";
import { COMPUTER_USE_TURN_REFUSALS } from "./computer-use-turn-error.ts";
import { runAsk } from "./run-ask.ts";
import { fakeRouter, params, paths, seed } from "./testing/run-ask.point-in-time.test-helpers.ts";

describe("runAsk and the generated-tool approval slot (I60)", () => {
  const SEEDED = (async () => ({ approved: true, auditId: 1 })) as never;
  async function slotAfter(
    over: Record<string, unknown>,
    seeded = true,
  ): Promise<AgentRequestContext> {
    const idx = seed();
    const store: AgentRequestContext = seeded ? { toolgenModelAsk: SEEDED } : {};
    await agentRequestContext.run(store, async () => {
      await runAsk(params(idx, { llmRouter: fakeRouter([]), ...over }));
    });
    idx.close();
    return store;
  }

  test("the local owner's non-demo cli/ui turn carries the owner-only approval", async () => {
    // Started empty, so the assignment itself is what makes this pass.
    const store = await slotAfter({ offerConnectorWriteTools: true }, false);
    expect(typeof store.toolgenModelAsk).toBe("function");
    // A reused store gets a fresh approval, not the earlier turn's.
    const reused = await slotAfter({ offerConnectorWriteTools: true });
    expect(reused.toolgenModelAsk).not.toBe(SEEDED);
  });

  test("any other turn clears a reused store's approval", async () => {
    expect((await slotAfter({ offerConnectorWriteTools: false })).toolgenModelAsk).toBeUndefined();
    expect((await slotAfter({})).toolgenModelAsk).toBeUndefined();
  });

  test("a demo-rooted gateway never carries it, even on an owner turn", async () => {
    const store = await slotAfter({
      offerConnectorWriteTools: true,
      paths: { ...paths, demo: true },
    });
    expect(store.toolgenModelAsk).toBeUndefined();
  });
});

describe("runAsk and the computer-use binding (I35, OR-MCU-1)", () => {
  const BINDING = {
    session: { sessionId: "cu-1", lane: "browser" as const },
    gateDeps: {} as never,
  };
  const resolver = (id: string) => (id === "cu-1" ? BINDING : undefined);
  /** A remote-agent turn: the agent is there and the router does not prefer local. */
  function agentTurn(seen: { bound?: unknown }) {
    return {
      llmRouter: { ...fakeRouter([]), prefersLocal: () => false, enforcesAirGap: () => false },
      conversationalAgent: {
        generate: async () => {
          seen.bound = agentRequestContext.getStore()?.computerUse;
          return { text: "done" };
        },
      } as never,
    };
  }
  async function turn(over: Record<string, unknown>): Promise<{ store: AgentRequestContext }> {
    const idx = seed();
    const store: AgentRequestContext = { computerUse: BINDING };
    try {
      await agentRequestContext.run(store, async () => {
        await runAsk(params(idx, over));
      });
    } finally {
      idx.close();
    }
    return { store };
  }

  test("the owner's cli turn that names an open session reaches the agent with it bound", async () => {
    const seen: { bound?: unknown } = {};
    await turn({
      ...agentTurn(seen),
      offerComputerUse: true,
      computerSessionId: "cu-1",
      computerUseFor: resolver,
    });
    expect(seen.bound).toBe(BINDING);
  });

  test("an action-looking task still reaches the agent, never plan dispatch", async () => {
    const seen: { bound?: unknown } = {};
    await turn({
      ...agentTurn(seen),
      input: "move the deploy file",
      // A confident action intent: without the forced route this turn would plan-dispatch.
      classify: async () => ({
        intent: "file_organize",
        entities: {},
        requiresHITL: true,
        confidence: 1,
      }),
      offerComputerUse: true,
      computerSessionId: "cu-1",
      computerUseFor: resolver,
    });
    expect(seen.bound).toBe(BINDING);
  });

  test.each([
    [
      "a session this gateway does not hold open",
      { offerComputerUse: true, computerSessionId: "gone" },
      COMPUTER_USE_TURN_REFUSALS.notOpen,
    ],
    [
      "a caller that is not the terminal",
      { offerComputerUse: false, computerSessionId: "cu-1" },
      COMPUTER_USE_TURN_REFUSALS.notTerminal,
    ],
    [
      "a demo root",
      { offerComputerUse: true, computerSessionId: "cu-1", paths: { ...paths, demo: true } },
      COMPUTER_USE_TURN_REFUSALS.demo,
    ],
  ])("%s fails explicitly, and nothing is bound", async (_label, over, message) => {
    const seen: { bound?: unknown } = {};
    await expect(turn({ ...agentTurn(seen), computerUseFor: resolver, ...over })).rejects.toThrow(
      message,
    );
    expect(seen.bound).toBeUndefined();
  });

  test("a turn the local model would answer (no tools) fails explicitly instead of answering without the session", async () => {
    for (const router of [
      { ...fakeRouter([]), prefersLocal: () => true, enforcesAirGap: () => false },
      { ...fakeRouter([]), prefersLocal: () => false, enforcesAirGap: () => true },
    ]) {
      await expect(
        turn({
          llmRouter: router,
          conversationalAgent: { generate: async () => ({ text: "x" }) } as never,
          offerComputerUse: true,
          computerSessionId: "cu-1",
          computerUseFor: resolver,
        }),
      ).rejects.toThrow(COMPUTER_USE_TURN_REFUSALS.noAgent);
    }
  });

  test("a turn that names no session clears a reused store's binding", async () => {
    const { store } = await turn({ llmRouter: fakeRouter([]) });
    expect(store.computerUse).toBeUndefined();
  });
});
