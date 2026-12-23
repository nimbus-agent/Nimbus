import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { buildLlmRegistryFromToml } from "../../src/platform/assemble.ts";
import type { NimbusVault } from "../../src/vault/nimbus-vault.ts";

/**
 * An EMPTY Vault. Every case in this file exercises `[llm.local.*]` assembly only, and a
 * keyless Vault means any `[llm.remote.*]` entry would be dropped rather than registered —
 * so these assertions keep measuring local routes and nothing else.
 */
function emptyVault(): NimbusVault {
  return {
    get: async () => null,
    set: async () => undefined,
    delete: async () => undefined,
    listKeys: async () => [],
  };
}

// This tree is NOT loaded by `bun test packages/gateway/src` — run the CI command
// (`bun test packages/gateway packages/cli scripts`) to exercise it.

describe("buildLlmRegistryFromToml — route assembly from [llm.local.*]", () => {
  let dir: string | undefined;

  afterEach(() => {
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  function writeConfig(contents: string): { db: Database; tomlPath: string } {
    dir = mkdtempSync(join(tmpdir(), "nimbus-llm-routes-"));
    const tomlPath = join(dir, "nimbus.toml");
    writeFileSync(tomlPath, contents, "utf8");
    const db = new Database(":memory:");
    return { db, tomlPath };
  }

  function capturingLogger(): { warn: (msg: string) => void; messages: string[] } {
    const messages: string[] = [];
    return { warn: (msg) => messages.push(msg), messages };
  }

  test("two [llm.local.*] entries produce two routes", async () => {
    const { db, tomlPath } = writeConfig(`
[llm.local.qwen3]
runtime = "ollama"
model = "qwen3:8b"

[llm.local.llamacpp1]
runtime = "llamacpp"
model = "a.gguf"
base_url = "http://127.0.0.1:9090"
`);
    const registry = await buildLlmRegistryFromToml(db, dirname(tomlPath), emptyVault());
    const routes = registry.llmRouter.routes();
    expect(routes).toHaveLength(2);
    const ids = routes.map((r) => r.routeId).sort();
    expect(ids).toEqual(["llamacpp/a.gguf", "ollama/qwen3:8b"].sort());
  });

  test("only legacy local_model configured → exactly one ollama route plus the llama.cpp route", async () => {
    const { db, tomlPath } = writeConfig(`
[llm]
local_model = "llama3.2"
`);
    const registry = await buildLlmRegistryFromToml(db, dirname(tomlPath), emptyVault());
    const routes = registry.llmRouter.routes();
    expect(routes).toHaveLength(2);
    const providerIds = routes.map((r) => r.provider.providerId).sort();
    expect(providerIds).toEqual(["llamacpp", "ollama"]);
  });

  test("two llamacpp routes that BOTH omit base_url collide and one is dropped", async () => {
    // The case a raw-string comparison misses: both values are `undefined`.
    const { db, tomlPath } = writeConfig(`
[llm.local.a]
runtime = "llamacpp"
model = "a.gguf"

[llm.local.b]
runtime = "llamacpp"
model = "b.gguf"
`);
    const logger = capturingLogger();
    const registry = await buildLlmRegistryFromToml(db, dirname(tomlPath), emptyVault(), logger);
    const llamacpp = registry.llmRouter
      .routes()
      .filter((r) => r.provider.providerId === "llamacpp");
    expect(llamacpp).toHaveLength(1);
    // The drop must NAME the offending entry (never silent) — the dropped route "b", the
    // route it collided with "a", and the resolved URL both entries share.
    const dropMessage = logger.messages.find((m) => m.includes("dropping"));
    expect(dropMessage).toBeDefined();
    expect(dropMessage).toContain("llm.local.b");
    expect(dropMessage).toContain("llm.local.a");
    expect(dropMessage).toContain("http://127.0.0.1:8080");
  });

  test("many ollama routes on one base URL are all kept", async () => {
    // Ollama sends the model name per request, so sharing a daemon is correct.
    const { db, tomlPath } = writeConfig(`
[llm.local.qwen3]
runtime = "ollama"
model = "qwen3:8b"

[llm.local.gemma]
runtime = "ollama"
model = "gemma3:12b"
`);
    const registry = await buildLlmRegistryFromToml(db, dirname(tomlPath), emptyVault());
    expect(registry.llmRouter.routes()).toHaveLength(2);
  });

  test("an unresolvable route_priority entry is dropped, and the rest of [llm] survives", async () => {
    const { db, tomlPath } = writeConfig(`
[llm]
enforce_air_gap = true
route_priority = ["ollama/nope", "ollama/qwen3:8b"]

[llm.local.qwen3]
runtime = "ollama"
model = "qwen3:8b"
`);
    const logger = capturingLogger();
    const registry = await buildLlmRegistryFromToml(db, dirname(tomlPath), emptyVault(), logger);
    // The security-relevant key MUST survive a bad neighbour — this is the regression
    // guard for loadTomlSection's swallow-and-revert behaviour.
    expect(registry.llmRouter.enforcesAirGap()).toBe(true);
    expect(registry.llmRouter.routes()).toHaveLength(1);
    // The drop must NAME the offending entry — a vanished priority entry changes which
    // model answers with no outward sign, so silence here is not acceptable.
    const dropMessage = logger.messages.find((m) => m.includes("route_priority"));
    expect(dropMessage).toBeDefined();
    expect(dropMessage).toContain("ollama/nope");
  });

  test("two llamacpp routes at the SAME explicit base_url collide and one is dropped", async () => {
    const { db, tomlPath } = writeConfig(`
[llm.local.a]
runtime = "llamacpp"
model = "a.gguf"
base_url = "http://127.0.0.1:8099/"

[llm.local.b]
runtime = "llamacpp"
model = "b.gguf"
base_url = "http://127.0.0.1:8099"
`);
    const registry = await buildLlmRegistryFromToml(db, dirname(tomlPath), emptyVault());
    const llamacpp = registry.llmRouter
      .routes()
      .filter((r) => r.provider.providerId === "llamacpp");
    expect(llamacpp).toHaveLength(1);
    expect(llamacpp[0]?.modelName).toBe("a.gguf");
  });

  test("two llamacpp routes whose base_url differ only in MULTIPLE trailing slashes collide", async () => {
    const { db, tomlPath } = writeConfig(`
[llm.local.a]
runtime = "llamacpp"
model = "a.gguf"
base_url = "http://127.0.0.1:8080/proxy/"

[llm.local.b]
runtime = "llamacpp"
model = "b.gguf"
base_url = "http://127.0.0.1:8080/proxy//"
`);
    const registry = await buildLlmRegistryFromToml(db, dirname(tomlPath), emptyVault());
    const llamacpp = registry.llmRouter
      .routes()
      .filter((r) => r.provider.providerId === "llamacpp");
    expect(llamacpp).toHaveLength(1);
    expect(llamacpp[0]?.modelName).toBe("a.gguf");
  });

  test("two entries deriving the SAME route id keep the first and name the drop", async () => {
    // A plausible failover config: the same model on two daemons. The route id is
    // (runtime, model), so both entries derive "ollama/qwen3:8b" — last-wins on the
    // router's Map would keep the workstation and discard the laptop with no outward sign.
    const { db, tomlPath } = writeConfig(`
[llm.local.laptop]
runtime = "ollama"
model = "qwen3:8b"

[llm.local.workstation]
runtime = "ollama"
model = "qwen3:8b"
base_url = "http://192.168.1.50:11434"
`);
    const logger = capturingLogger();
    const registry = await buildLlmRegistryFromToml(db, dirname(tomlPath), emptyVault(), logger);
    const routes = registry.llmRouter.routes();
    expect(routes).toHaveLength(1);
    expect(routes[0]?.routeId).toBe("ollama/qwen3:8b");
    // FIRST wins, matching the llamacpp base-URL rule — the two drop rules must not
    // disagree about which entry survives.
    const dropMessage = logger.messages.find((m) => m.includes("route id"));
    expect(dropMessage).toBeDefined();
    expect(dropMessage).toContain("llm.local.workstation");
    expect(dropMessage).toContain("llm.local.laptop");
    expect(dropMessage).toContain("ollama/qwen3:8b");
  });

  test("an unknown runtime is dropped by name, never silently constructed as ollama", async () => {
    const { db, tomlPath } = writeConfig(`
[llm.local.mystery]
runtime = "vllm"
model = "mystery.gguf"

[llm.local.qwen3]
runtime = "ollama"
model = "qwen3:8b"
`);
    const logger = capturingLogger();
    const registry = await buildLlmRegistryFromToml(db, dirname(tomlPath), emptyVault(), logger);
    const routes = registry.llmRouter.routes();
    expect(routes).toHaveLength(1);
    expect(routes[0]?.provider.providerId).toBe("ollama");
    expect(routes[0]?.modelName).toBe("qwen3:8b");
    const dropMessage = logger.messages.find((m) => m.includes("unknown runtime"));
    expect(dropMessage).toBeDefined();
    expect(dropMessage).toContain("llm.local.mystery");
    expect(dropMessage).toContain("vllm");
  });

  test("a non-loopback [llm.local.*] entry is registered REMOTE, and named in the log", async () => {
    // The `[llm.local.<name>]` heading says local; the base URL says otherwise, and the base
    // URL wins. Registering it as local made `[llm] enforce_air_gap` skip its own exclusion
    // and sent prompts to that host — air-gap is a refusal, not a preference.
    const { db, tomlPath } = writeConfig(`
[llm.local.ws]
runtime = "llamacpp"
model = "big.gguf"
base_url = "http://192.168.1.50:8080"

[llm.local.here]
runtime = "ollama"
model = "qwen3:8b"
`);
    const logger = capturingLogger();
    const registry = await buildLlmRegistryFromToml(db, dirname(tomlPath), emptyVault(), logger);
    const routes = registry.llmRouter.routes();
    // Reclassified, not dropped: a deliberately-configured LAN box stays usable with
    // air-gap off.
    expect(routes).toHaveLength(2);
    expect(routes.find((r) => r.routeId === "llamacpp/big.gguf")?.provider.isLocal).toBe(false);
    expect(routes.find((r) => r.routeId === "ollama/qwen3:8b")?.provider.isLocal).toBe(true);
    // And it is never silent — the entry is named, so an air-gap exclusion is explicable.
    const warning = logger.messages.find((m) => m.includes("not loopback"));
    expect(warning).toBeDefined();
    expect(warning).toContain("llm.local.ws");
    expect(warning).toContain("192.168.1.50");
    // The loopback entry earns no warning.
    expect(logger.messages.filter((m) => m.includes("not loopback"))).toHaveLength(1);
  });

  test("a LAN llamacpp_server_path is reclassified remote on the legacy path too", async () => {
    const { db, tomlPath } = writeConfig(`
[llm]
local_model = "llama3.2"
llamacpp_server_path = "http://192.168.1.50:8080"
`);
    const logger = capturingLogger();
    const registry = await buildLlmRegistryFromToml(db, dirname(tomlPath), emptyVault(), logger);
    const routes = registry.llmRouter.routes();
    expect(routes.find((r) => r.provider.providerId === "llamacpp")?.provider.isLocal).toBe(false);
    expect(routes.find((r) => r.provider.providerId === "ollama")?.provider.isLocal).toBe(true);
    const warning = logger.messages.find((m) => m.includes("llamacpp_server_path"));
    expect(warning).toBeDefined();
    expect(warning).toContain("192.168.1.50");
  });

  test('local_model = "" keeps the default instead of aborting boot', async () => {
    // `makeRouteId` THROWS on an empty model name, and nothing sits between this function and
    // boot — so a one-character config typo took the whole Gateway down. Nothing in assembly
    // may abort boot.
    const { db, tomlPath } = writeConfig(`
[llm]
local_model = ""
`);
    const logger = capturingLogger();
    const registry = await buildLlmRegistryFromToml(db, dirname(tomlPath), emptyVault(), logger);
    const routes = registry.llmRouter.routes();
    expect(routes.map((r) => r.routeId)).toEqual([
      "ollama/llama3.1",
      "ollama/llama3.2",
      "llamacpp/llama3.2",
    ]);
    const warning = logger.messages.find((m) => m.includes("local_model is empty"));
    expect(warning).toBeDefined();
    expect(warning).toContain("llama3.1");
  });

  test("a whitespace-only local_model is treated the same as empty", async () => {
    const { db, tomlPath } = writeConfig(`
[llm]
local_model = "   "
`);
    const logger = capturingLogger();
    const registry = await buildLlmRegistryFromToml(db, dirname(tomlPath), emptyVault(), logger);
    expect(registry.llmRouter.routes()).toHaveLength(3);
    expect(logger.messages.some((m) => m.includes("local_model is empty"))).toBe(true);
  });
});
