import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  forgetLayeredConfigForTests,
  getLayeredConfig,
  initLayeredConfig,
} from "../config/layered-config.ts";
import { parseNimbusTomlLlmSection } from "../config/nimbus-toml.ts";
import type { LlmRegistry } from "../llm/registry.ts";
import { LlmRouter } from "../llm/router.ts";
import { dispatchLlmRpc, type LlmRpcContext, LlmRpcError } from "./llm-rpc.ts";
import type { ServerCtx } from "./server/context.ts";
import { tryDispatchLlmRpc } from "./server/dispatchers.ts";

// TEST-DATA SAFETY: every `tomlPath` below lives under a fresh `os.tmpdir()` directory,
// never the real per-machine config dir — `llm.use` writes files, and this suite must never
// touch a real `nimbus.toml`.
function makeTempTomlPath(initialContent = ""): { tomlPath: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "nimbus-llm-rpc-test-"));
  const tomlPath = join(dir, "nimbus.toml");
  writeFileSync(tomlPath, initialContent, "utf8");
  return { tomlPath, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

function makeFakeProviderForRouter(id: string, reportedModels: string[]) {
  return {
    providerId: id,
    isLocal: true,
    isAvailable: async () => true,
    listModels: async () => reportedModels.map((modelName) => ({ provider: id, modelName })),
    generate: async () => {
      throw new Error("generate() not used by this test");
    },
  };
}

describe("llm.setDefault", () => {
  // #1383: this endpoint was WRITE-ONLY. It persisted to `llm_task_defaults` (V20) and nothing
  // read that table — the desktop control appeared to work and changed nothing about routing.
  // It now writes the SAME store `nimbus llm use` writes, `[llm.tasks]`, which is what the
  // router actually honours. The wire shape is unchanged, because the renderer calls it.
  test("writes the pin into [llm.tasks] and updates the live router", async () => {
    const { tomlPath, cleanup } = makeTempTomlPath();
    try {
      const router = new LlmRouter({
        preferLocal: true,
        localModel: "llama3.2:latest",
        minReasoningParams: 0,
        enforceAirGap: false,
      });
      router.registerRoute(
        makeFakeProviderForRouter("ollama", ["llama3.2:latest"]),
        "llama3.2:latest",
      );
      const registry = {
        llmRouter: router,
        markRequested: () => undefined,
      } as unknown as LlmRegistry;
      const ctx: LlmRpcContext = { registry, notify: () => {}, tomlPath };

      const r = await dispatchLlmRpc(
        "llm.setDefault",
        { taskType: "classification", provider: "ollama", modelName: "llama3.2:latest" },
        ctx,
      );
      expect(r.kind).toBe("hit");
      expect((r as { kind: "hit"; value: { taskType: string } }).value.taskType).toBe(
        "classification",
      );

      // Round-tripped through the SAME parser boot uses — "a file was touched" is not the claim.
      const reparsed = parseNimbusTomlLlmSection(readFileSync(tomlPath, "utf8"));
      expect(reparsed.taskPins?.get("classification")).toBe("ollama/llama3.2:latest");
      // AND live, without a restart — the half that was missing entirely before.
      expect((await router.selectRoute("classification"))?.routeId).toBe("ollama/llama3.2:latest");
    } finally {
      cleanup();
    }
  });

  // Fail-CLOSED, matching `llm.use`. Persisting a pin to a route that does not exist is the
  // orphaned-config shape #1383 is itself an instance of.
  test("REFUSES a provider/model that is not a registered route, and writes nothing", async () => {
    const { tomlPath, cleanup } = makeTempTomlPath("[llm]\nprefer_local = true\n");
    try {
      const before = readFileSync(tomlPath, "utf8");
      const router = new LlmRouter({
        preferLocal: true,
        localModel: "llama3.2:latest",
        minReasoningParams: 0,
        enforceAirGap: false,
      });
      router.registerRoute(makeFakeProviderForRouter("ollama", ["big"]), "big");
      const registry = {
        llmRouter: router,
        markRequested: () => undefined,
      } as unknown as LlmRegistry;
      const ctx: LlmRpcContext = { registry, notify: () => {}, tomlPath };

      await expect(
        dispatchLlmRpc(
          "llm.setDefault",
          { taskType: "reasoning", provider: "ollama", modelName: "ghost" },
          ctx,
        ),
      ).rejects.toThrow(/not a registered route/);
      expect(readFileSync(tomlPath, "utf8")).toBe(before);
    } finally {
      cleanup();
    }
  });

  // The question #1383 was blocked on: what should the UI do with no writable config path?
  // Answered the same way `llm.use` already answers it — refuse, loudly. A silent success that
  // persists nothing is precisely the bug being fixed.
  test("refuses when there is no configured toml path", async () => {
    const router = new LlmRouter({
      preferLocal: true,
      localModel: "llama3.2:latest",
      minReasoningParams: 0,
      enforceAirGap: false,
    });
    router.registerRoute(
      makeFakeProviderForRouter("ollama", ["llama3.2:latest"]),
      "llama3.2:latest",
    );
    const registry = {
      llmRouter: router,
      markRequested: () => undefined,
    } as unknown as LlmRegistry;
    await expect(
      dispatchLlmRpc(
        "llm.setDefault",
        { taskType: "classification", provider: "ollama", modelName: "llama3.2:latest" },
        { registry, notify: () => {} },
      ),
    ).rejects.toThrow(/configDir/);
  });

  // `makeRouteId` throws a RAW Error on a slash in the provider, and the dispatcher does not
  // convert handler errors into `LlmRpcError` — so this input escaped as an internal-error shape
  // instead of invalid-params. Verified before fixing: the thrown value had no `code` at all.
  test("rejects a provider containing a slash with invalid-params, not a raw Error", async () => {
    const router = new LlmRouter({
      preferLocal: true,
      localModel: "llama3.2:latest",
      minReasoningParams: 0,
      enforceAirGap: false,
    });
    const registry = {
      llmRouter: router,
      markRequested: () => undefined,
    } as unknown as LlmRegistry;
    const err = await dispatchLlmRpc(
      "llm.setDefault",
      { taskType: "classification", provider: "foo/bar", modelName: "m" },
      { registry, notify: () => {}, tomlPath: "/nonexistent/nimbus.toml" },
    ).then(
      () => undefined,
      (e: unknown) => e as { rpcCode?: number; name?: string },
    );
    // Asserted on `rpcCode`, the field `LlmRpcError` actually carries — not `code`, which is
    // undefined on BOTH a raw Error and an LlmRpcError and so would pass for the wrong reason.
    expect(err?.name).toBe("LlmRpcError");
    expect(err?.rpcCode).toBe(-32602);
  });

  test("rejects invalid taskType", async () => {
    const registry = {
      llmRouter: new LlmRouter({
        preferLocal: true,
        localModel: "x",
        minReasoningParams: 0,
        enforceAirGap: false,
      }),
    } as unknown as LlmRegistry;
    await expect(
      dispatchLlmRpc(
        "llm.setDefault",
        { taskType: "bogus", provider: "ollama", modelName: "x" },
        { registry, notify: () => {} },
      ),
    ).rejects.toThrow();
  });

  test("rejects empty provider", async () => {
    const registry = {
      llmRouter: new LlmRouter({
        preferLocal: true,
        localModel: "x",
        minReasoningParams: 0,
        enforceAirGap: false,
      }),
    } as unknown as LlmRegistry;
    await expect(
      dispatchLlmRpc(
        "llm.setDefault",
        { taskType: "classification", provider: "", modelName: "x" },
        { registry, notify: () => {} },
      ),
    ).rejects.toThrow();
  });
});

describe("llm.use", () => {
  test("writes the pin into [llm.tasks] and updates the live router", async () => {
    const { tomlPath, cleanup } = makeTempTomlPath();
    try {
      const router = new LlmRouter({
        preferLocal: true,
        localModel: "llama3.2:latest",
        minReasoningParams: 0,
        enforceAirGap: false,
      });
      router.registerRoute(
        makeFakeProviderForRouter("ollama", ["llama3.2:latest"]),
        "llama3.2:latest",
      );
      const registry = {
        llmRouter: router,
        markRequested: () => undefined,
      } as unknown as LlmRegistry;
      const ctx: LlmRpcContext = { registry, notify: () => {}, tomlPath };

      const result = await dispatchLlmRpc(
        "llm.use",
        { task: "classification", routeId: "ollama/llama3.2:latest" },
        ctx,
      );
      expect(result.kind).toBe("hit");

      // Persisted: survives a restart, because boot re-reads exactly this table.
      const written = readFileSync(tomlPath, "utf8");
      expect(written).toContain('classification = "ollama/llama3.2:latest"');
      // Round trip, not just "a file was touched": re-parse with the SAME parser boot uses.
      const reparsed = parseNimbusTomlLlmSection(written);
      expect(reparsed.taskPins?.get("classification")).toBe("ollama/llama3.2:latest");

      // AND live: the running router honours it without a restart.
      expect((await router.selectRoute("classification"))?.routeId).toBe("ollama/llama3.2:latest");
    } finally {
      cleanup();
    }
  });

  test("REFUSES a route id that is not registered, and writes nothing", async () => {
    const { tomlPath, cleanup } = makeTempTomlPath("[llm]\nprefer_local = true\n");
    try {
      const before = readFileSync(tomlPath, "utf8");
      const router = new LlmRouter({
        preferLocal: true,
        localModel: "llama3.2:latest",
        minReasoningParams: 0,
        enforceAirGap: false,
      });
      router.registerRoute(makeFakeProviderForRouter("ollama", ["big"]), "big");
      const registry = {
        llmRouter: router,
        markRequested: () => undefined,
      } as unknown as LlmRegistry;
      const ctx: LlmRpcContext = { registry, notify: () => {}, tomlPath };

      await expect(
        dispatchLlmRpc("llm.use", { task: "reasoning", routeId: "ollama/ghost" }, ctx),
      ).rejects.toThrow(/not a registered route/);
      expect(readFileSync(tomlPath, "utf8")).toBe(before);
    } finally {
      cleanup();
    }
  });

  test("REFUSES an unknown task type", async () => {
    const { tomlPath, cleanup } = makeTempTomlPath();
    try {
      const router = new LlmRouter({
        preferLocal: true,
        localModel: "llama3.2:latest",
        minReasoningParams: 0,
        enforceAirGap: false,
      });
      router.registerRoute(makeFakeProviderForRouter("ollama", ["x"]), "x");
      const registry = {
        llmRouter: router,
        markRequested: () => undefined,
      } as unknown as LlmRegistry;
      const ctx: LlmRpcContext = { registry, notify: () => {}, tomlPath };

      await expect(
        dispatchLlmRpc("llm.use", { task: "teleportation", routeId: "ollama/x" }, ctx),
      ).rejects.toThrow(/classification|reasoning|summarisation|agent_step/);
      // Nothing was written — the task check runs before the route/persist steps.
      expect(readFileSync(tomlPath, "utf8")).toBe("");
    } finally {
      cleanup();
    }
  });

  test("refuses when the gateway has no resolved configDir (tomlPath absent)", async () => {
    const router = new LlmRouter({
      preferLocal: true,
      localModel: "llama3.2:latest",
      minReasoningParams: 0,
      enforceAirGap: false,
    });
    router.registerRoute(makeFakeProviderForRouter("ollama", ["x"]), "x");
    const registry = {
      llmRouter: router,
      markRequested: () => undefined,
    } as unknown as LlmRegistry;
    const ctx: LlmRpcContext = { registry, notify: () => {} }; // no tomlPath

    await expect(
      dispatchLlmRpc("llm.use", { task: "classification", routeId: "ollama/x" }, ctx),
    ).rejects.toThrow(LlmRpcError);
  });
});

describe("llm.use through the server dispatcher", () => {
  test("llm.use writes the active profile file and the next read sees it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nimbus-llm-use-profile-"));
    try {
      writeFileSync(join(dir, "nimbus.toml"), "[llm]\nprefer_local = true\n", "utf8");
      const baseBefore = readFileSync(join(dir, "nimbus.toml"));
      initLayeredConfig(dir, { explicitProfile: "work" });
      expect(existsSync(join(dir, "nimbus.work.toml"))).toBe(false);

      const router = new LlmRouter({
        preferLocal: true,
        localModel: "llama3.2:latest",
        minReasoningParams: 0,
        enforceAirGap: false,
      });
      router.registerRoute(
        makeFakeProviderForRouter("ollama", ["llama3.2:latest"]),
        "llama3.2:latest",
      );
      const ctx = {
        options: {
          llmRegistry: { llmRouter: router, markRequested: () => undefined },
          configDir: dir,
        },
        broadcastNotification: () => {},
      } as unknown as ServerCtx;

      await tryDispatchLlmRpc(ctx, "llm.use", {
        task: "classification",
        routeId: "ollama/llama3.2:latest",
      });

      const profileFile = join(dir, "nimbus.work.toml");
      expect(existsSync(profileFile)).toBe(true);
      expect(readFileSync(profileFile, "utf8")).toContain("[llm.tasks]");
      expect(readFileSync(join(dir, "nimbus.toml")).equals(baseBefore)).toBe(true);
      const text = getLayeredConfig(dir).snapshot().text ?? "";
      expect(text).toContain("[llm.tasks]");
      expect(text).toContain("ollama/llama3.2:latest");
    } finally {
      forgetLayeredConfigForTests(dir);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
