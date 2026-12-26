import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { listEgress } from "../../egress/egress-verify.ts";
import { CURRENT_SCHEMA_VERSION } from "../../index/local-index.ts";
import { runIndexedSchemaMigrations } from "../../index/migrations/runner.ts";
import { asTransport, LlmProviderError, NoLlmProviderError } from "../../llm/provider-error.ts";
import { LlmRegistry } from "../../llm/registry.ts";
import { FAILOVER_NOTE_PREFIX } from "../../llm/route-failover.ts";
import type { LlmRouter, LlmRouterConfig } from "../../llm/router.ts";
import type { LlmGenerateResult, LlmProvider } from "../../llm/types.ts";
import {
  agentErrorFromCaughtError,
  GatewayAgentUnavailableError,
  routeFailureError,
} from "../gateway-agent-error.ts";
import { runConversationalAgent } from "../run-conversational-agent.ts";
import { classifyIntentForAskWithLocalFallback } from "./classify.ts";
import { withClassifierFailoverNote } from "./failover-note.ts";

const CLASSIFIED = '{"intent":"unknown","entities":{},"requiresHITL":false,"confidence":1}';

type Behaviour = { up: boolean; throwTransport?: boolean; text?: string };

function provider(id: string, isLocal: boolean, model: string, b: Behaviour): LlmProvider {
  return {
    providerId: id,
    isLocal,
    isAvailable: async () => b.up,
    listModels: async () => (b.up ? [{ provider: id, modelName: model }] : []),
    generate: async (opts): Promise<LlmGenerateResult> => {
      if (b.throwTransport === true) {
        throw new LlmProviderError(`${id}: connection refused`, "transport");
      }
      return {
        text: opts.task === "classification" ? CLASSIFIED : (b.text ?? `answer from ${id}`),
        tokensIn: 1,
        tokensOut: 1,
        modelUsed: model,
        isLocal,
        provider: id,
      };
    },
  };
}

const ROUTES = ["ollama/qwen3:14b", "ollama/llama3.2:latest", "gemini/gemini-3.5-flash"];

const idle = { stream: false, sendChunk: (_t: string): void => {} };

describe("ask failover along [llm].route_priority (OR-P2-FAILOVER)", () => {
  let db: Database;
  beforeEach(() => {
    db = new Database(":memory:");
    runIndexedSchemaMigrations(db, CURRENT_SCHEMA_VERSION);
  });
  afterEach(() => db.close());

  function build(opts: { ollama: Behaviour; gemini?: Behaviour; airGap?: boolean }): LlmRouter {
    const config: LlmRouterConfig = {
      preferLocal: true,
      localModel: "qwen3:14b",
      minReasoningParams: 7,
      enforceAirGap: opts.airGap === true,
      routePriority: ROUTES,
    };
    const registry = new LlmRegistry({ config, db });
    const ollama = provider("ollama", true, "qwen3:14b", opts.ollama);
    registry.addRoute(ollama, "qwen3:14b");
    registry.addRoute(ollama, "llama3.2:latest");
    if (opts.gemini !== undefined) {
      registry.addRoute(
        provider("gemini", false, "gemini-3.5-flash", opts.gemini),
        "gemini-3.5-flash",
      );
    }
    return registry.llmRouter;
  }

  async function caughtMessage(router: LlmRouter): Promise<string> {
    try {
      await runConversationalAgent({ llmRouter: router, input: "hi", ...idle });
    } catch (e) {
      return (e as Error).message;
    }
    throw new Error("expected the turn to fail");
  }

  test("classification falls over to the remote route and the call is in the egress ledger", async () => {
    const router = build({ ollama: { up: false }, gemini: { up: true } });
    const r = await classifyIntentForAskWithLocalFallback({
      input: "What is 2+2?",
      llmRouter: router,
    });
    expect(r.classifierRoute?.provider).toBe("gemini");
    expect(r.classifierRoute?.fallbackFrom).toContain(
      "ollama (qwen3:14b, llama3.2:latest) unreachable",
    );
    const rows = listEgress(db, {}).filter((x) => x.sourceType === "model");
    expect(rows.map((x) => x.destination)).toEqual(["gemini"]);
  });

  test("the answer comes from the remote route with a note, streamed and in the reply", async () => {
    const router = build({ ollama: { up: false }, gemini: { up: true, text: "4" } });
    const chunks: string[] = [];
    const res = await runConversationalAgent({
      llmRouter: router,
      input: "What is 2+2?",
      stream: true,
      sendChunk: (t) => chunks.push(t),
    });
    expect(res.reply.startsWith("4")).toBe(true);
    expect(res.reply).toContain(FAILOVER_NOTE_PREFIX);
    expect(res.reply).toContain("ollama (qwen3:14b, llama3.2:latest) unreachable");
    expect(res.reply).toContain("answered remotely");
    expect(res.reply).toContain("gemini/gemini-3.5-flash");
    expect(chunks.join("")).toContain(FAILOVER_NOTE_PREFIX);
    expect(res.modelMeta?.provider).toBe("gemini");
    expect(
      listEgress(db, {}).some((x) => x.sourceType === "model" && x.destination === "gemini"),
    ).toBe(true);
  });

  test("a local daemon that dies AFTER its probe fails over instead of aborting the ask", async () => {
    const router = build({
      ollama: { up: true, throwTransport: true },
      gemini: { up: true, text: "4" },
    });
    const res = await runConversationalAgent({ llmRouter: router, input: "2+2?", ...idle });
    expect(res.modelMeta?.provider).toBe("gemini");
    expect(res.reply).toContain(FAILOVER_NOTE_PREFIX);
    expect(res.reply).toContain("request failed");
  });

  test("local route available: no note, no remote call", async () => {
    const router = build({ ollama: { up: true, text: "4" }, gemini: { up: true } });
    const res = await runConversationalAgent({ llmRouter: router, input: "2+2?", ...idle });
    expect(res.reply).toBe("4");
    expect(res.reply).not.toContain(FAILOVER_NOTE_PREFIX);
    expect(listEgress(db, {})).toHaveLength(0);
  });

  test("air-gap: the remote route is never called and the error says it is blocked", async () => {
    const router = build({ ollama: { up: false }, gemini: { up: true }, airGap: true });
    const msg = await caughtMessage(router);
    expect(msg).toContain("blocked by air-gap");
    expect(msg).toContain("ollama");
    expect(listEgress(db, {})).toHaveLength(0);
  });

  test("nothing available: the error names every unreachable provider, not the network", async () => {
    const router = build({ ollama: { up: false }, gemini: { up: false } });
    const msg = await caughtMessage(router);
    expect(msg).toContain("no LLM route is available");
    expect(msg).toContain("ollama (qwen3:14b, llama3.2:latest) unreachable");
    expect(msg).toContain("gemini (gemini-3.5-flash) not configured");
    expect(msg).not.toContain("network connection");
  });

  test("every route failing transport reports each provider, not 'check your network'", async () => {
    const router = build({
      ollama: { up: true, throwTransport: true },
      gemini: { up: true, throwTransport: true },
    });
    const msg = await caughtMessage(router);
    expect(msg).toContain("No LLM route answered");
    expect(msg).toContain("ollama");
    expect(msg).toContain("gemini");
    expect(msg).not.toContain("Check your network connection");
  });

  test("a NoLlmProviderError with no route detail keeps the original guidance", () => {
    const e = agentErrorFromCaughtError(new NoLlmProviderError("agent_step"));
    expect(e?.reason).toBe("no_api_key");
  });

  test("a local daemon's connection failure is a transport failure the router can move past", async () => {
    await expect(
      asTransport("ollama", async () => {
        throw new TypeError("fetch failed");
      }),
    ).rejects.toMatchObject({ kind: "transport" });
  });

  test("the plan path (no model reply) still discloses a classifier that fell back", () => {
    const sent: string[] = [];
    const route = { provider: "gemini", model: "m", isLocal: false };
    const out = withClassifierFailoverNote(
      { stream: true, sendChunk: (t) => sent.push(t) },
      { ...route, fallbackFrom: "ollama (q) unreachable" },
      { reply: "OK: file.search" },
    );
    expect(out.reply).toContain(FAILOVER_NOTE_PREFIX);
    expect(sent.join("")).toContain("ollama (q) unreachable");
    const again = withClassifierFailoverNote(
      idle,
      { ...route, fallbackFrom: "ollama (q) unreachable" },
      out,
    );
    expect(again.reply).toBe(out.reply);
    expect(withClassifierFailoverNote(idle, route, { reply: "r" }).reply).toBe("r");
  });
});

describe("the no-route refusal keeps the no-LLM guidance clients key on", () => {
  const noRoute = (): GatewayAgentUnavailableError =>
    new GatewayAgentUnavailableError({
      reason: "no_route",
      detail: "no LLM route is available: ollama (llama3.2) unreachable",
    });

  test("a real install: the sentinel first, then the named providers", () => {
    const msg = noRoute().message;
    expect(msg.startsWith("Nimbus needs an LLM for this command.")).toBe(true);
    expect(msg).toContain("ollama (llama3.2) unreachable");
    expect(msg).toContain("ollama pull llama3.1");
    expect(msg).toContain("nimbus vault set anthropic.api_key");
    expect(msg).not.toContain("network connection");
  });

  test("a configured local model that is down gets its own steps, not the first-time setup", () => {
    const of = (reason: "provider_unreachable" | "model_absent"): string => {
      const skipped = [
        { routeId: "r", providerId: "ollama", modelName: "qwen3:14b", isLocal: true, reason },
        // The llama.cpp route the gateway registers by itself.
        {
          routeId: "l",
          providerId: "llamacpp",
          modelName: "qwen3:14b",
          isLocal: true,
          reason: "provider_unreachable" as const,
        },
      ];
      const e = new NoLlmProviderError("reasoning", { skipped, airGapBlocked: [] });
      return routeFailureError(e)?.message ?? "";
    };
    expect(of("provider_unreachable")).toContain("ollama serve");
    expect(of("model_absent")).toContain("ollama pull qwen3:14b");
    for (const msg of [of("provider_unreachable"), of("model_absent")]) {
      expect(msg.startsWith("Nimbus needs an LLM for this command.")).toBe(true);
      expect(msg).not.toContain("llama3.1");
      expect(msg).not.toContain("vault set");
      expect(msg).not.toContain("llamacpp server");
    }
  });

  test("a demo root: the demo guidance (never nimbus.toml / nimbus stop) plus the named providers", () => {
    const msg = noRoute().asDemo().message;
    expect(msg).toContain("Nimbus needs an LLM for this command. The demo does not configure one.");
    expect(msg).toContain("ollama (llama3.2) unreachable");
    expect(msg).not.toContain("nimbus.toml");
    expect(msg).not.toContain("nimbus stop");
  });

  test("asDemo leaves an unrelated refusal unchanged", () => {
    const e = new GatewayAgentUnavailableError({ reason: "rate_limited" });
    expect(e.asDemo()).toBe(e);
  });
});
