import { describe, expect, test } from "bun:test";

import { routeFailureError } from "../engine/gateway-agent-error.ts";
import { AllRoutesFailedError, LlmProviderError, NoLlmProviderError } from "./provider-error.ts";
import { watchStreaming } from "./route-failover.ts";
import { LlmRouter, type LlmRouterConfig } from "./router.ts";
import type { LlmGenerateOptions, LlmGenerateResult, LlmProvider } from "./types.ts";

type Gen = (opts: LlmGenerateOptions) => Promise<LlmGenerateResult>;

function provider(id: string, up: boolean, generate: Gen): LlmProvider {
  return {
    providerId: id,
    isLocal: true,
    isAvailable: async () => up,
    listModels: async () => (up ? [{ provider: id, modelName: `m-${id}` }] : []),
    generate,
  };
}

const answer =
  (id: string): Gen =>
  async () => ({
    text: `answer from ${id}`,
    tokensIn: 1,
    tokensOut: 1,
    modelUsed: `m-${id}`,
    isLocal: true,
    provider: id,
  });

const transport =
  (id: string): Gen =>
  async () => {
    throw new LlmProviderError(`${id}: connection reset`, "transport");
  };

function router(ids: readonly string[]): LlmRouter {
  const cfg: LlmRouterConfig = {
    preferLocal: true,
    localModel: "m-a",
    minReasoningParams: 0,
    enforceAirGap: false,
    routePriority: ids.map((id) => `${id}/m-${id}`),
  };
  return new LlmRouter(cfg);
}

describe("a route that already streamed tokens is not failed over", () => {
  test("a transport failure AFTER a token ends the walk with that error; the next route is never called", async () => {
    const tokens: string[] = [];
    let bCalls = 0;
    const r = router(["a", "b"]);
    r.registerRoute(
      provider("a", true, async (opts) => {
        opts.onToken?.("partial ");
        throw new LlmProviderError("a: stream dropped", "transport");
      }),
      "m-a",
    );
    r.registerRoute(
      provider("b", true, async (opts) => {
        bCalls += 1;
        return answer("b")(opts);
      }),
      "m-b",
    );
    const call = r.generate({
      task: "reasoning",
      prompt: "hi",
      stream: true,
      onToken: (t) => tokens.push(t),
    });
    await expect(call).rejects.toThrow("a: stream dropped");
    expect(bCalls).toBe(0);
    expect(tokens).toEqual(["partial "]);
  });

  test("a transport failure BEFORE any token still fails over, and the answer says so", async () => {
    const tokens: string[] = [];
    const r = router(["a", "b"]);
    r.registerRoute(provider("a", true, transport("a")), "m-a");
    r.registerRoute(
      provider("b", true, async (opts) => {
        opts.onToken?.("from b");
        return answer("b")(opts);
      }),
      "m-b",
    );
    const out = await r.generate({
      task: "reasoning",
      prompt: "hi",
      stream: true,
      onToken: (t) => tokens.push(t),
    });
    expect(out.text).toBe("answer from b");
    expect(tokens).toEqual(["from b"]);
    expect(out.failover?.skipped.map((s) => [s.providerId, s.reason])).toEqual([
      ["a", "call_failed"],
    ]);
  });
});

describe("the overflow-fallback search discloses the routes it passes over", () => {
  // `a` is up but its window is too small for the prompt; `b` would fit but is down; `c` fits.
  const LONG = "x".repeat(40_000);

  function build(cGen: Gen): LlmRouter {
    const r = router(["a", "b", "c"]);
    r.registerRoute(provider("a", true, answer("a")), "m-a", { contextWindow: 8192 });
    r.registerRoute(provider("b", false, answer("b")), "m-b", { contextWindow: 32_768 });
    r.registerRoute(provider("c", true, cGen), "m-c", { contextWindow: 32_768 });
    return r;
  }

  test("a down route skipped by the search is in the failover record", async () => {
    const out = await build(answer("c")).generate({ task: "agent_step", prompt: LONG });
    expect(out.provider).toBe("c");
    expect(out.failover?.skipped.map((s) => [s.providerId, s.reason])).toEqual([
      ["b", "provider_unreachable"],
    ]);
  });

  test("a search that finds no fallback discloses nothing: the route it probed is BEHIND the answer", async () => {
    // `a` answers with a truncated prompt; `b` was only examined as a possible redirect.
    const r = router(["a", "b"]);
    r.registerRoute(provider("a", true, answer("a")), "m-a", { contextWindow: 8192 });
    r.registerRoute(provider("b", false, answer("b")), "m-b", { contextWindow: 32_768 });
    const out = await r.generate({ task: "agent_step", prompt: LONG });
    expect(out.provider).toBe("a");
    expect(out.failover).toBeUndefined();
  });

  test("a route the search and the walk both pass over is recorded once", async () => {
    const err = await build(transport("c"))
      .generate({ task: "agent_step", prompt: LONG })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AllRoutesFailedError);
    const skipped = (err as AllRoutesFailedError).skipped.map((s) => [s.providerId, s.reason]);
    expect(skipped).toEqual([
      ["b", "provider_unreachable"],
      ["c", "call_failed"],
    ]);
  });
});

describe("watchStreaming", () => {
  test("without a token sink the options pass through untouched and nothing counts as streamed", () => {
    const opts: LlmGenerateOptions = { task: "reasoning", prompt: "p" };
    const w = watchStreaming(opts);
    expect(w.opts).toBe(opts);
    expect(w.streamed()).toBe(false);
  });

  test("with a sink, tokens still reach it and the first one marks the attempt streamed", () => {
    const got: string[] = [];
    const w = watchStreaming({ onToken: (t: string) => got.push(t) });
    expect(w.streamed()).toBe(false);
    w.opts.onToken?.("t1");
    expect(w.streamed()).toBe(true);
    expect(got).toEqual(["t1"]);
  });
});

describe("a running local model under the reasoning floor", () => {
  const small = (): LlmRouter => {
    const r = new LlmRouter({
      preferLocal: true,
      localModel: "m-a",
      minReasoningParams: 7,
      enforceAirGap: false,
    });
    r.registerRoute(provider("a", true, answer("a")), "m-a", { parameterCount: 3.2 });
    return r;
  };

  test("the no-route error says it is too small, not that nothing is configured", async () => {
    const err = await small()
      .generate({ task: "reasoning", prompt: "hi" })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NoLlmProviderError);
    expect(routeFailureError(err)?.message).toContain("a (m-a) is too small to answer questions");
  });

  test("a task without a floor still uses it", async () => {
    const out = await small().generate({ task: "classification", prompt: "hi" });
    expect(out.text).toBe("answer from a");
  });
});
