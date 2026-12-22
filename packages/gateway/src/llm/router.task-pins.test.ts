import { describe, expect, test } from "bun:test";
import { LlmRouter, type LlmRouterConfig } from "./router.ts";
import { DEFAULT_CONFIG, makeFakeProvider, REMOTE_MODEL } from "./testing/router.test-helpers.ts";

describe("LlmRouter task pins ([llm.tasks])", () => {
  test("a pinned task uses its route even when preferLocal would order differently", async () => {
    const router = new LlmRouter({
      ...DEFAULT_CONFIG,
      preferLocal: true,
      taskPins: new Map([["classification", "ollama/small"]]),
    });
    router.registerRoute(makeFakeProvider("ollama", true), "big");
    router.registerRoute(makeFakeProvider("ollama", true), "small");
    const route = await router.selectRoute("classification");
    expect(route?.routeId).toBe("ollama/small");
  });

  test("a pin that names an UNREGISTERED route falls back to normal ordering", async () => {
    // Fail-OPEN here, deliberately, and this is the one place in the egress work where that is
    // right: a stale pin must degrade to a working answer, not an outage. The pin selects among
    // routes that are already registered and already ledgered -- it cannot widen egress.
    const router = new LlmRouter({
      ...DEFAULT_CONFIG,
      taskPins: new Map([["classification", "ollama/gone"]]),
    });
    router.registerRoute(makeFakeProvider("ollama", true), "big");
    expect((await router.selectRoute("classification"))?.routeId).toBe("ollama/big");
  });

  test("a pinned route that is UNAVAILABLE falls through to the next eligible route", async () => {
    const router = new LlmRouter({
      ...DEFAULT_CONFIG,
      taskPins: new Map([["reasoning", "ollama/down"]]),
    });
    // `makeFakeProvider(id, available)` -- two args; the fake derives `isLocal` from `id`.
    router.registerRoute(makeFakeProvider("ollama", false), "down");
    router.registerRoute(makeFakeProvider("ollama", true), "up");
    expect((await router.selectRoute("reasoning"))?.routeId).toBe("ollama/up");
  });

  test("a pin does NOT override air-gap", async () => {
    // enforce_air_gap is a refusal, not a preference. A pin naming a remote route under air-gap
    // must not resurrect it -- even when that route is otherwise fully eligible: AVAILABLE
    // (`makeFakeProvider("anthropic", true)`) and naming a model the fake actually advertises
    // ("up", in its `listModels`). Both of those are load-bearing: an unavailable route or an
    // unadvertised model would be rejected by the availability probe regardless of air-gap, which
    // is exactly how this test previously passed for two reasons that had nothing to do with the
    // air-gap check -- deleting `if (this.config.enforceAirGap && !route.provider.isLocal)
    // continue;` from `router.ts` left it green. With an eligible-but-for-air-gap route pinned,
    // only the air-gap check can produce `undefined` here.
    const router = new LlmRouter({
      ...DEFAULT_CONFIG,
      enforceAirGap: true,
      taskPins: new Map([["reasoning", "anthropic/up"]]),
    });
    router.registerRoute(makeFakeProvider("anthropic", true), "up");
    expect(await router.selectRoute("reasoning")).toBeUndefined();
  });

  // `reasonFor` (feeding `nimbus llm status`) used to ignore pins entirely, deriving a reason
  // from `preferLocal` alone -- so a pin overriding `preferLocal`'s normal choice produced a
  // reason that CONTRADICTED the route it was attached to: both routes below are registered and
  // available, so the "no-*-provider" reasons the buggy code reported were false, not just
  // imprecise.
  test("reason is task-pin, not no-remote-provider, when preferLocal=false pins a LOCAL route", async () => {
    const router = new LlmRouter({
      ...DEFAULT_CONFIG,
      preferLocal: false,
      taskPins: new Map([["classification", `ollama/${DEFAULT_CONFIG.localModel}`]]),
    });
    router.registerRoute(makeFakeProvider("ollama", true), DEFAULT_CONFIG.localModel);
    router.registerRoute(makeFakeProvider("remote", true), REMOTE_MODEL);
    const status = await router.getStatus();
    expect(status.classification?.providerId).toBe("ollama");
    expect(status.classification?.reason).toBe("task-pin");
  });

  test("reason is task-pin, not no-local-provider, when preferLocal=true pins a REMOTE route", async () => {
    const router = new LlmRouter({
      ...DEFAULT_CONFIG,
      preferLocal: true,
      taskPins: new Map([["classification", `remote/${REMOTE_MODEL}`]]),
    });
    router.registerRoute(makeFakeProvider("ollama", true), DEFAULT_CONFIG.localModel);
    router.registerRoute(makeFakeProvider("remote", true), REMOTE_MODEL);
    const status = await router.getStatus();
    expect(status.classification?.providerId).toBe("remote");
    expect(status.classification?.reason).toBe("task-pin");
  });
});

describe("LlmRouter.setTaskPin", () => {
  test("re-pins a task at runtime without touching the config object it was constructed with", async () => {
    const config: LlmRouterConfig = { ...DEFAULT_CONFIG, preferLocal: true };
    const router = new LlmRouter(config);
    router.registerRoute(makeFakeProvider("ollama", true), "big");
    router.registerRoute(makeFakeProvider("ollama", true), "small");
    // No pin yet: normal preferLocal ordering picks registration order among locals.
    expect((await router.selectRoute("classification"))?.routeId).toBe("ollama/big");

    router.setTaskPin("classification", "ollama/small");
    expect((await router.selectRoute("classification"))?.routeId).toBe("ollama/small");

    // The immutable config snapshot this router was built with is untouched.
    expect(config.taskPins).toBeUndefined();
  });

  test("overrides a pin that came from [llm.tasks] config at construction", async () => {
    const router = new LlmRouter({
      ...DEFAULT_CONFIG,
      taskPins: new Map([["reasoning", "ollama/big"]]),
    });
    router.registerRoute(makeFakeProvider("ollama", true), "big");
    router.registerRoute(makeFakeProvider("ollama", true), "small");
    expect((await router.selectRoute("reasoning"))?.routeId).toBe("ollama/big");

    router.setTaskPin("reasoning", "ollama/small");
    expect((await router.selectRoute("reasoning"))?.routeId).toBe("ollama/small");
  });
});
