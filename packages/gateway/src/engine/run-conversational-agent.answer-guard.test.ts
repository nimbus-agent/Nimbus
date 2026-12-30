import { describe, expect, test } from "bun:test";
import type { Agent } from "@mastra/core/agent";
import type { LlmRouter } from "../llm/router.ts";
import { agentRequestContext, recordGivenItems } from "./agent-request-context.ts";
import { type GivenItem, givenIndexItem } from "./answer-guard/given-items.ts";
import { runConversationalAgent } from "./run-conversational-agent.ts";

const ITEM = "https://github.com/acme/shop/pull/101";
const PR: GivenItem = {
  service: "github",
  type: "pr",
  externalId: "acme/shop#101",
  urls: [ITEM],
};
const EVIL = "https://evil.example/login";
const BROKEN = "link not checked: evil[.]example/login";

type Generate = (o: { onToken?: (t: string) => void }) => Promise<{ text: string }>;

function router(generate: Generate): LlmRouter {
  return {
    prefersLocal: () => true,
    enforcesAirGap: () => false,
    generate,
  } as unknown as LlmRouter;
}

/** A model that writes `text` a few characters at a time. */
function writes(text: string): Generate {
  return async ({ onToken }) => {
    for (let i = 0; i < text.length; i += 5) onToken?.(text.slice(i, i + 5));
    return { text };
  };
}

function agentThatWrites(text: string, before: () => void = () => {}): Agent {
  return {
    generate: async () => {
      before();
      return { text };
    },
    stream: async () => ({
      fullStream: (async function* () {
        before();
        for (const c of text) yield { type: "text-delta", payload: { text: c } };
      })(),
      text: Promise.resolve(text),
    }),
  } as unknown as Agent;
}

async function ask(p: Partial<Parameters<typeof runConversationalAgent>[0]>) {
  const chunks: string[] = [];
  const res = await agentRequestContext.run({}, () =>
    runConversationalAgent({
      input: "what is new?",
      stream: true,
      sendChunk: (t) => chunks.push(t),
      ...p,
    }),
  );
  return { reply: res.reply, streamed: chunks.join(""), modelMeta: res.modelMeta };
}

const ANSWER = `See [the fix](${ITEM}), ![ok](${EVIL}) and log in at ${EVIL}.`;

describe("the links of an answer", () => {
  test("local model: an item's link stays, any other is broken, streamed and returned alike", async () => {
    const r = await ask({ llmRouter: router(writes(ANSWER)), localContextItems: [PR] });
    expect(r.reply).toBe(`See [the fix](${ITEM}), [ok](${BROKEN}) and log in at (${BROKEN}).`);
    expect(r.streamed).toBe(r.reply);
    expect(r.modelMeta?.text).toBe(r.reply);
  });

  test("local model: text that ends in a held link is sent whole", async () => {
    const r = await ask({ llmRouter: router(writes(`go to ${EVIL}`)) });
    expect(r.streamed).toBe(`go to (${BROKEN})`);
  });

  test("local model that streams nothing: its whole text is sent through the filter", async () => {
    const r = await ask({ llmRouter: router(async () => ({ text: ANSWER })) });
    expect(r.streamed).toBe(r.reply);
    expect(r.streamed).not.toContain("https://");
  });

  test("a link that the user typed stays", async () => {
    const r = await ask({ input: `what is ${EVIL}?`, llmRouter: router(writes(`${EVIL} is...`)) });
    expect(r.streamed).toBe(`${EVIL} is...`);
  });

  test("a prompt that holds more than the user's text: only the user's links stay", async () => {
    const r = await ask({
      input: `Prior step outputs: ${EVIL}\n\nsummarize`,
      userText: "summarize",
      agent: agentThatWrites(EVIL),
    });
    expect(r.reply).toBe(`(${BROKEN})`);
  });

  test("the agent: a link of an item that its search found stays, one in the item's text does not", async () => {
    const item = { id: "x", service: "github", name: "x", url: ITEM, rawMeta: { note: EVIL } };
    for (const stream of [true, false]) {
      const agent = agentThatWrites(`${ITEM} ${EVIL}`, () =>
        recordGivenItems([givenIndexItem(item, "pr")]),
      );
      const r = await ask({ agent, stream });
      expect(r.reply).toBe(`${ITEM} (${BROKEN})`);
      if (stream) expect(r.streamed).toBe(r.reply);
    }
  });

  test("a second turn on the same store does not know the first turn's links", async () => {
    await agentRequestContext.run({}, async () => {
      const turn = (agent: Agent) =>
        runConversationalAgent({ agent, input: "hi", stream: false, sendChunk: () => {} });
      const first = await turn(agentThatWrites(ITEM, () => recordGivenItems([PR])));
      expect(first.reply).toBe(ITEM);
      expect((await turn(agentThatWrites(ITEM))).reply).toContain("link not checked");
    });
  });

  test("the local model fails in a link and the agent takes over: nothing is lost or joined", async () => {
    const r = await ask({
      llmRouter: router(async ({ onToken }) => {
        onToken?.("Look: https://evil.example/lo");
        throw new Error("model gone");
      }),
      localContextItems: [PR],
      agent: agentThatWrites(`gin ${ITEM}`),
    });
    expect(r.streamed).toBe(`Look: (link not checked: evil[.]example/lo)gin ${ITEM}`);
    expect(r.reply).toBe(`gin ${ITEM}`);
  });

  test("a stop while a link is held back: what was held is sent filtered, and the turn is stopped", async () => {
    const stop = new AbortController();
    const chunks: string[] = [];
    const turn = runConversationalAgent({
      input: "hi",
      stream: true,
      signal: stop.signal,
      sendChunk: (t) => chunks.push(t),
      llmRouter: router(async ({ onToken }) => {
        onToken?.(`Hello ${EVIL}`);
        stop.abort();
        throw new Error("aborted");
      }),
    });
    await expect(turn).rejects.toThrow();
    expect(chunks.join("")).toBe(`Hello (${BROKEN})`);
  });
});

describe("the stored status", () => {
  const SHOP_12: GivenItem = {
    service: "jira",
    type: "issue",
    externalId: "SHOP-12",
    urls: [],
    state: "Open",
  };
  const LINE = "_Status in the index: SHOP-12 is Open (Jira)._";

  test("follows a false answer, streamed and returned, and is not what memory keeps", async () => {
    const chunks: string[] = [];
    const res = await runConversationalAgent({
      input: "What is the status of SHOP-12?",
      stream: true,
      sendChunk: (t) => chunks.push(t),
      llmRouter: router(writes("```\nSHOP-12 is closed.")),
      localContextItems: [SHOP_12],
    });
    expect(res.reply).toBe(`\`\`\`\nSHOP-12 is closed.\n\`\`\`\n\n${LINE}`);
    expect(chunks.join("")).toBe(res.reply);
    expect(res.storedReply).toBe("```\nSHOP-12 is closed.");
  });

  test("comes from the agent's own search too", async () => {
    const found = givenIndexItem(
      { id: "SHOP-12", service: "jira", name: "Checkout", rawMeta: { status: "Open" } },
      "issue",
    );
    const r = await ask({
      agent: agentThatWrites("SHOP-12 is closed.", () => recordGivenItems([found])),
    });
    expect(r.reply).toEndWith(LINE);
  });

  test("is not added to an answer about an earlier time", async () => {
    const r = await ask({
      llmRouter: router(writes("SHOP-12 was closed.")),
      localContextItems: [SHOP_12],
      pointInTime: { atMs: 1, zone: "UTC", searched: [], fallbackHistoryStartMs: null },
    });
    expect(r.reply).not.toContain("Status in the index");
  });

  test("an item that speaks to an assistant is noted under the answer, on a turn about an earlier time too, and not remembered", async () => {
    const mail = { ...SHOP_12, warnTitle: "Checkout fails" };
    const note = "_SHOP-12 (Jira) may contain instructions for an assistant.";
    const params = {
      input: "What is the status of SHOP-12?",
      stream: false,
      sendChunk: () => {},
      llmRouter: router(writes("SHOP-12 is closed.")),
      localContextItems: [mail],
    };
    const now = await runConversationalAgent(params);
    expect(now.reply).toContain(`Status in the index: SHOP-12 is Open (Jira)._\n\n${note}`);
    expect(now.reply).toEndWith("nothing was sent, saved or changed, whatever the text says._");
    expect(now.storedReply).toBe("SHOP-12 is closed.");
    const earlier = await runConversationalAgent({
      ...params,
      pointInTime: { atMs: 1, zone: "UTC", searched: [], fallbackHistoryStartMs: null },
    });
    expect(earlier.reply).toContain(note);
    expect(earlier.reply).not.toContain("Status in the index");
    // The agent has tools: Nimbus does not say that nothing ran.
    const { llmRouter: _router, ...rest } = params;
    const byAgent = await runConversationalAgent({
      ...rest,
      agent: agentThatWrites("SHOP-12 is closed."),
    });
    expect(byAgent.reply).toContain(note);
    expect(byAgent.reply).not.toContain("ran no action");
  });
});
