import { describe, expect, test } from "bun:test";

import {
  describeNoRoute,
  describeSkippedRoutes,
  FAILOVER_NOTE_PREFIX,
  failoverNote,
  failoverNoteForResult,
  type SkippedRoute,
  skippedRoute,
} from "./route-failover.ts";

const route = (providerId: string, modelName: string, isLocal: boolean) => ({
  routeId: `${providerId}:${modelName}`,
  modelName,
  provider: { providerId, isLocal },
});

const skip = (
  providerId: string,
  modelName: string,
  reason: SkippedRoute["reason"],
  detail?: string,
): SkippedRoute =>
  skippedRoute(route(providerId, modelName, providerId === "ollama"), reason, detail);

describe("describeSkippedRoutes", () => {
  test("each reason has its own wording", () => {
    expect(describeSkippedRoutes([skip("ollama", "a", "provider_unreachable")])).toBe(
      "ollama (a) unreachable",
    );
    expect(describeSkippedRoutes([skip("ollama", "a", "model_absent")])).toBe(
      "ollama (a) reachable but the model is not pulled",
    );
    expect(describeSkippedRoutes([skip("gemini", "g", "not_configured")])).toBe(
      "gemini (g) not configured (no API key)",
    );
  });

  test("a failed call names its message only when there is one", () => {
    expect(describeSkippedRoutes([skip("openai", "o", "call_failed")])).toBe(
      "openai (o) request failed",
    );
    expect(describeSkippedRoutes([skip("openai", "o", "call_failed", "")])).toBe(
      "openai (o) request failed",
    );
    expect(describeSkippedRoutes([skip("openai", "o", "call_failed", "HTTP 500")])).toBe(
      "openai (o) request failed (HTTP 500)",
    );
  });

  test("routes of one provider with the same reason share a group, each model once", () => {
    const text = describeSkippedRoutes([
      skip("ollama", "qwen3:14b", "provider_unreachable"),
      skip("ollama", "llama3.2:latest", "provider_unreachable"),
      skip("ollama", "qwen3:14b", "provider_unreachable"),
      skip("gemini", "g", "not_configured"),
    ]);
    expect(text).toBe(
      "ollama (qwen3:14b, llama3.2:latest) unreachable; gemini (g) not configured (no API key)",
    );
  });
});

describe("describeNoRoute", () => {
  test("names the down providers and the air-gap-blocked routes", () => {
    expect(
      describeNoRoute({
        skipped: [skip("ollama", "a", "provider_unreachable")],
        airGapBlocked: ["anthropic", "openai"],
      }),
    ).toBe(
      "no LLM route is available: ollama (a) unreachable; remote route anthropic, openai blocked by air-gap mode",
    );
  });

  test("either half may be empty", () => {
    expect(describeNoRoute({ skipped: [], airGapBlocked: ["anthropic"] })).toBe(
      "no LLM route is available: remote route anthropic blocked by air-gap mode",
    );
    expect(
      describeNoRoute({
        skipped: [skip("ollama", "a", "provider_unreachable")],
        airGapBlocked: [],
      }),
    ).toBe("no LLM route is available: ollama (a) unreachable");
  });
});

describe("a route the capability floor held back", () => {
  test("is named with both sizes and the setting", () => {
    expect(
      describeNoRoute({
        skipped: [],
        airGapBlocked: [],
        belowFloor: [
          { providerId: "ollama", modelName: "llama3.2", parameterCount: 3.2, minimum: 7 },
        ],
      }),
    ).toBe(
      "no LLM route is available: ollama (llama3.2) is too small to answer questions: it has 3.2B parameters and [llm] min_reasoning_params is 7",
    );
  });
});

describe("the failover note", () => {
  test("says whether the answer left the machine", () => {
    const remote = failoverNote("ollama (a) unreachable", {
      provider: "anthropic",
      model: "m",
      isLocal: false,
    });
    expect(remote.startsWith(FAILOVER_NOTE_PREFIX)).toBe(true);
    expect(remote).toContain("answered remotely (the prompt left this machine) by anthropic/m");
    const local = failoverNote("ollama (a) unreachable", {
      provider: "llamacpp",
      model: "l",
      isLocal: true,
    });
    expect(local).toContain("answered locally by llamacpp/l");
    expect(local).not.toContain("left this machine");
  });

  test("a result from the first choice has no note; a failed-over one names the skipped routes", () => {
    expect(
      failoverNoteForResult({ provider: "ollama", modelUsed: "a", isLocal: true }),
    ).toBeUndefined();
    const note = failoverNoteForResult({
      provider: "anthropic",
      modelUsed: "m",
      isLocal: false,
      failover: { skipped: [skip("ollama", "a", "provider_unreachable")] },
    });
    expect(note).toBe(
      `${FAILOVER_NOTE_PREFIX}ollama (a) unreachable; answered remotely (the prompt left this machine) by anthropic/m from [llm].route_priority.`,
    );
  });
});

describe("skippedRoute", () => {
  test("copies the route's identity and carries a detail only when given", () => {
    const s = skippedRoute(route("openai", "o", false), "call_failed", "boom");
    expect(s).toEqual({
      routeId: "openai:o",
      providerId: "openai",
      modelName: "o",
      isLocal: false,
      reason: "call_failed",
      detail: "boom",
    });
    expect("detail" in skippedRoute(route("openai", "o", false), "not_configured")).toBe(false);
  });

  test("a probe that said ok but was then skipped is recorded as unreachable", () => {
    expect(skippedRoute(route("ollama", "a", true), "ok").reason).toBe("provider_unreachable");
  });
});
