import { afterEach, describe, expect, test } from "bun:test";
import { agentRequestContext, askStreamIdFor } from "../engine/agent-request-context.ts";
import { ConsentCoordinatorImpl } from "./consent.ts";
import { setGatewayEventBroadcast } from "./gateway-events.ts";
import type { ServerCtx } from "./server/context.ts";
import { dispatchEngineAskStream } from "./server/inline-handlers.ts";
import { makeCtx, makeSession } from "./server/testing/inline-handlers.test-helpers.ts";

afterEach(() => setGatewayEventBroadcast(undefined));

type Sent = { method: string; params: Record<string, unknown> };

function coordinator(): { c: ConsentCoordinatorImpl; sent: Sent[] } {
  const sent: Sent[] = [];
  return { c: new ConsentCoordinatorImpl(() => (n) => sent.push(n as Sent)), sent };
}

const turn = { askStream: { streamId: "s-1", clientId: "client-a" } };

describe("consent.request names the engine.askStream run it interrupts", () => {
  test("a plain and a type-to-confirm request both carry the id", () => {
    const { c, sent } = coordinator();
    agentRequestContext.run(turn, () => {
      void c.requestConsent("client-a", { requestId: "r1", prompt: "p" });
      void c.requestConfirmedConsent("client-a", {
        requestId: "r2",
        prompt: "p",
        confirmText: "github/merge acme/api#1",
      });
    });
    expect(sent.map((n) => n.params["streamId"])).toEqual(["s-1", "s-1"]);
  });

  test("a request to another connection, or outside a stream, has no such key", () => {
    const { c, sent } = coordinator();
    agentRequestContext.run(turn, () => {
      expect(askStreamIdFor("client-b")).toBeUndefined();
      void c.requestConsent("client-b", { requestId: "r3", prompt: "p" });
    });
    agentRequestContext.run({ sessionId: "s" }, () => {
      void c.requestConsent("client-a", { requestId: "r4", prompt: "p" });
    });
    void c.requestConsent("client-a", { requestId: "r5", prompt: "p" });
    expect(sent).toHaveLength(3);
    for (const n of sent) expect("streamId" in n.params).toBe(false);
  });

  test("the broadcasts never carry it: engine.cancelStream takes a bare id from anyone", () => {
    const seen: unknown[] = [];
    setGatewayEventBroadcast((method, params) => seen.push({ method, params }));
    const { c } = coordinator();
    agentRequestContext.run(turn, () => {
      void c.requestConsent("client-a", { requestId: "r6", prompt: "p" });
      c.handleRespond("client-a", { requestId: "r6", approved: true });
    });
    expect(seen).toHaveLength(2);
    expect(JSON.stringify(seen)).not.toContain("s-1");
  });
});

describe("engine.askStream, end to end", () => {
  test("two streams on one connection each get their own id on their own prompt", async () => {
    const { c, sent } = coordinator();
    const handler = async (p: unknown): Promise<{ reply: string }> => {
      const { clientId, input } = p as { clientId: string; input: string };
      // The second stream starts before the first one asks.
      await new Promise((r) => setTimeout(r, 5));
      await c.requestConsent(clientId, { requestId: `ask-${input}`, prompt: input });
      return { reply: "ok" };
    };
    const ctx: ServerCtx = {
      ...makeCtx({ agentInvokeHandler: handler, clientKind: "editor" }),
      consentImpl: c,
    };
    const { session } = makeSession();
    const one = await dispatchEngineAskStream(ctx, session, "client-a", { input: "one" });
    const two = await dispatchEngineAskStream(ctx, session, "client-a", { input: "two" });
    while (sent.length < 2) await new Promise((r) => setTimeout(r, 1));
    expect(one.streamId).not.toBe(two.streamId);
    expect(Object.fromEntries(sent.map((n) => [n.params["prompt"], n.params["streamId"]]))).toEqual(
      { one: one.streamId, two: two.streamId },
    );
    c.handleRespond("client-a", { requestId: "ask-one", approved: true });
    c.handleRespond("client-a", { requestId: "ask-two", approved: false });
  });
});
