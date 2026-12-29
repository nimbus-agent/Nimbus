import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dispatchLlmRpc } from "../../ipc/llm-rpc.ts";
import { createMemoryVault } from "../../testing/bun-test-support.ts";
import { buildLlmRegistryFromToml } from "./llm-registry.ts";

let dir: string;
let db: Database;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "nimbus-llm-registry-"));
  db = new Database(":memory:");
});
afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

function configWith(body: string): string {
  writeFileSync(join(dir, "nimbus.toml"), body, "utf8");
  return dir;
}

function warnings() {
  const messages: string[] = [];
  return { warn: (m: string) => messages.push(m), messages };
}

describe("buildLlmRegistryFromToml", () => {
  test("no [llm] section registers the default model, then the previous default, all local", async () => {
    const registry = await buildLlmRegistryFromToml(db, configWith(""), createMemoryVault());
    const routes = registry.llmRouter.routes();
    expect(routes.map((r) => r.routeId)).toEqual([
      "ollama/llama3.1",
      "ollama/llama3.2",
      "llamacpp/llama3.2",
    ]);
    expect(routes.every((r) => r.provider.isLocal)).toBe(true);
  });

  test("on a fresh install the two Ollama routes are one server: listed once, and never ambiguous", async () => {
    // Since the second built-in route came (12.17.0) every model was listed twice, and every pull,
    // load and unload was refused as "registered on 2 distinct endpoints".
    const asked: string[] = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      const path = new URL(url).pathname;
      if (init?.method === "POST") asked.push(`${path} ${String(init.body)}`);
      if (path === "/api/tags") return Response.json({ models: [{ name: "a:1b" }, { name: "b" }] });
      if (path === "/api/ps") return Response.json({ models: [{ name: "b" }] });
      return new Response('{"status":"success","done":true}\n');
    }) as unknown as typeof fetch;
    try {
      const registry = await buildLlmRegistryFromToml(db, configWith(""), createMemoryVault());
      const ollama = (await registry.listAllModels()).filter((m) => m.provider === "ollama");
      expect(ollama).toEqual([
        { provider: "ollama", modelName: "a:1b", loaded: false },
        { provider: "ollama", modelName: "b", loaded: true },
      ]);
      await registry.pullModel("ollama", "c:1b");
      await registry.loadModel("ollama", "a:1b");
      await registry.unloadModel("ollama", "a:1b");
      expect(asked).toEqual([
        '/api/pull {"model":"c:1b","stream":true}',
        '/api/generate {"model":"a:1b","options":{"num_ctx":8192},"stream":false}',
        '/api/generate {"model":"a:1b","keep_alive":0,"stream":false}',
      ]);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  test("a configured local_model is the only Ollama route, even when it names the default", async () => {
    for (const model of ["llama3.1", "qwen3:8b"]) {
      const registry = await buildLlmRegistryFromToml(
        db,
        configWith(`[llm]\nlocal_model = "${model}"\n`),
        createMemoryVault(),
      );
      expect(registry.llmRouter.routes().map((r) => r.routeId)).toEqual([
        `ollama/${model}`,
        `llamacpp/${model}`,
      ]);
    }
  });

  test("the llama.cpp route is unrequested only while the config never names it", async () => {
    const cases: [string, boolean][] = [
      ["", true],
      [`[llm]\nlocal_model = "llama3.2"\n`, true],
      [`[llm]\nllamacpp_server_path = "http://127.0.0.1:9090"\n`, false],
      [`[llm]\nroute_priority = ["llamacpp/llama3.2"]\n`, false],
      [`[llm.tasks]\nreasoning = "llamacpp/llama3.2"\n`, false],
      [`[llm.local.mine]\nruntime = "llamacpp"\nmodel = "llama3.2"\n`, false],
    ];
    for (const [toml, unrequested] of cases) {
      const registry = await buildLlmRegistryFromToml(db, configWith(toml), createMemoryVault());
      expect(registry.llmRouter.routes().some((r) => r.routeId === "llamacpp/llama3.2")).toBe(true);
      expect([toml, registry.isUnrequested("llamacpp/llama3.2")]).toEqual([toml, unrequested]);
      expect(registry.isUnrequested("ollama/llama3.2")).toBe(false);
    }
  });

  test("a pin set while running makes the llama.cpp route a requested one", async () => {
    const routeId = "llamacpp/llama3.2";
    const calls: [string, Record<string, string>][] = [
      ["llm.use", { task: "reasoning", routeId }],
      ["llm.setDefault", { taskType: "reasoning", provider: "llamacpp", modelName: "llama3.2" }],
    ];
    for (const [method, params] of calls) {
      const configDir = configWith("");
      const registry = await buildLlmRegistryFromToml(db, configDir, createMemoryVault());
      expect(registry.isUnrequested(routeId)).toBe(true);
      const tomlPath = join(configDir, "nimbus.toml");
      await dispatchLlmRpc(method, params, { registry, notify: () => {}, tomlPath });
      expect([method, registry.isUnrequested(routeId)]).toEqual([method, false]);
    }
  });

  test("route_priority and pins naming the previous default routes still resolve", async () => {
    const log = warnings();
    await buildLlmRegistryFromToml(
      db,
      configWith(`[llm]\nroute_priority = ["llamacpp/llama3.2", "ollama/llama3.2"]\n`),
      createMemoryVault(),
      log,
    );
    expect(log.messages).toEqual([]);
  });

  test("with only the previous default pulled, small tasks stay local and a hosted model answers questions", async () => {
    const realFetch = globalThis.fetch;
    // Ollama reports llama3.2 alone; anything else, llama.cpp included, is down.
    globalThis.fetch = Object.assign(
      async (input: string | URL | Request) => {
        const url = input instanceof Request ? input.url : String(input);
        if (!url.endsWith(":11434/api/tags")) throw new Error("connection refused");
        return Response.json({
          models: [{ name: "llama3.2:latest", details: { parameter_size: "3.2B" } }],
        });
      },
      { preconnect: realFetch.preconnect },
    );
    try {
      const vault = createMemoryVault();
      await vault.set("anthropic.api_key", "sk-ant");
      const registry = await buildLlmRegistryFromToml(
        db,
        configWith(`[llm.remote.anthropic]\nenabled = true\nmodel = "claude-x"\n`),
        vault,
      );
      await registry.refreshProviderMeta();
      const router = registry.llmRouter;
      expect((await router.selectRoute("classification"))?.routeId).toBe("ollama/llama3.2");
      expect((await router.selectRoute("summarisation"))?.routeId).toBe("ollama/llama3.2");
      expect((await router.selectRoute("reasoning"))?.routeId).toBe("anthropic/claude-x");
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  test("a malformed route_priority entry is dropped and named, and an unregistered one too", async () => {
    const log = warnings();
    await buildLlmRegistryFromToml(
      db,
      configWith(`[llm]\nroute_priority = ["no-slash", "ollama/not-registered"]\n`),
      createMemoryVault(),
      log,
    );
    expect(log.messages.some((m) => m.includes('"no-slash"') && m.includes("malformed"))).toBe(
      true,
    );
    expect(
      log.messages.some(
        (m) =>
          m.includes('"ollama/not-registered"') && m.includes("does not name a registered route"),
      ),
    ).toBe(true);
  });

  test("a remote vendor with no key in the Vault is dropped by name, not registered", async () => {
    const log = warnings();
    const registry = await buildLlmRegistryFromToml(
      db,
      configWith(`[llm.remote.openai]\nenabled = true\nmodel = "gpt-x"\n`),
      createMemoryVault(),
      log,
    );
    expect(registry.llmRouter.routes().some((r) => !r.provider.isLocal)).toBe(false);
    expect(
      log.messages.some((m) => m.includes("[llm.remote.openai]") && m.includes("openai.api_key")),
    ).toBe(true);
  });

  test("a failing Vault read for a vendor key rejects the build rather than registering a keyless route", async () => {
    const vault = createMemoryVault();
    const broken = { ...vault, get: async () => Promise.reject(new Error("vault locked")) };
    await expect(
      buildLlmRegistryFromToml(
        db,
        configWith(`[llm.remote.openai]\nenabled = true\nmodel = "gpt-x"\n`),
        broken,
      ),
    ).rejects.toThrow("vault locked");
  });

  test("a keyed vendor is registered as a non-local route", async () => {
    const vault = createMemoryVault();
    await vault.set("anthropic.api_key", "sk-ant");
    const registry = await buildLlmRegistryFromToml(
      db,
      configWith(`[llm.remote.anthropic]\nenabled = true\nmodel = "claude-x"\n`),
      vault,
    );
    const remote = registry.llmRouter.routes().filter((r) => !r.provider.isLocal);
    expect(remote.map((r) => r.routeId)).toEqual(["anthropic/claude-x"]);
  });
});
